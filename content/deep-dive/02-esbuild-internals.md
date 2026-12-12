---
title: 02 · esbuild 源码细读：parser、linker 与 printer
slug: 02-esbuild-internals
num: "E2"
order: 2
level: 高级
summary: 逐文件拆开 esbuild：两遍 parser、part 级 tree shaking、跨 chunk hash、并行打印与符号压缩。
digest: 上一篇讲了 scan / compile 的骨架，这篇进肉里。你会看到 js_parser.go 为什么坚持只做两遍、scope tree 为什么不挂在 AST 上、linker 如何用 symbol link 实现作用域提升、tree shaking 为什么以 part 为单位，以及包含 hash 的文件名是怎么在并行生成中保持确定的。
group: compiler
---

# 02 · esbuild 源码细读：parser、linker 与 printer

这一篇按真实调用链走一遍源码。涉及的文件主要是 `pkg/api/api_impl.go`、`internal/bundler/bundler.go`、`internal/js_parser/js_parser.go`、`internal/linker/linker.go` 和 `internal/js_printer/`。

## 一、API 层：Build 其实是一个长期存在的 Context

`pkg/api/api_impl.go` 顶部注释说得很清楚：这个文件实现 `Build`、`Transform`、`FormatMessages`、`AnalyzeMetafile` 等公开 API。

`Build` 不像一个一次性函数，它先构造 context：

```go
func contextImpl(buildOpts BuildOptions) (*internalContext, []Message) {
    realFS, err := fs.RealFS(fs.RealFSOptions{...})
    onEndCallbacks, onDisposeCallbacks, finalizeBuildOptions := loadPlugins(&buildOpts, realFS, log, caches)
    options, entryPoints := validateBuildOptions(buildOpts, log, realFS)
    finalizeBuildOptions(&options)
    // args := rebuildArgs{ caches, onEndCallbacks, options, entryPoints, write, ... }
    return &internalContext{args: args, realFS: realFS, absWorkingDir: absWorkingDir}, nil
}
```

真正干活的是 `rebuildImpl(args, oldHashes)`：

```text
rebuildImpl
  → bundler.ScanBundle(config.BuildCall, ...)       // 扫描模块图
  → bundle.Compile(..., linker.Link)                // 链接 + 输出
  → 计算 OutputFile hash（xxhash）
  → 并发写文件（hash 相同且磁盘内容一致则跳过）
  → 执行 onEnd 回调
  → 返回 BuildResult + watchData
```

这里有几个容易被忽略的设计：

1. **同一时刻只有一个 active build。** 并发的 rebuild 请求会等待同一个 `buildInProgress`，而不是各跑一遍：

   ```go
   if build := ctx.activeBuild; build != nil {
       ctx.mutex.Unlock()
       build.waitGroup.Wait()
       return build.state
   }
   ```

2. **`recentBuild` 只保留 250ms。** dev server 每次请求理论上都该 rebuild（因为输出路径的 hash 可能变了），但一个页面同时请求 JS、CSS、sourcemap 会重复触发。于是有个 250ms 的短期复用窗口：

   ```go
   go func() {
       time.Sleep(250 * time.Millisecond)
       // 清理 recentBuild
   }()
   ```

3. **Watch 没有独立的构建逻辑。** `Watcher` 的回调就是 `ctx.rebuild()`：

   ```go
   rebuild: func() fs.WatchData {
       return ctx.rebuild().watchData
   }
   ```

4. **写文件先于 onEnd。** 源码注释明确：这样插件的 `onEnd` 才能假定产物已经在磁盘上，可以移动它。

`Transform` 则走 `transformImpl`：用 `fs.MockFS`、无入口点、`config.TransformCall`，最后返回 `TransformResult{Code, Map, LegalComments, MangleCache, Errors, Warnings}`。**它和 Build 共用 `ScanBundle` + `Compile`，不是一个简化版转换器。**

## 二、扫描阶段：ScanBundle 的真实执行顺序

`internal/bundler/bundler.go` 里 `ScanBundle` 的流程比概览图更细：

```text
ScanBundle
  1. timer.Begin("Scan phase")
  2. applyOptionDefaults(&options)          // loader 映射、输出扩展名、路径模板
  3. onStart 插件（每个 callback 一个 goroutine）
  4. generateUniqueKeyPrefix()              // 12 字节随机数 → base64
  5. resolver.NewResolver(...)
  6. 初始化 scanner：results / visited / resultChannel
  7. goroutine 解析 runtime 文件（不进 sourcemap 与 metafile）
  8. 等待 onStart 完成
  9. preprocessInjectedFiles()              // --define、inject
 10. addEntryPoints(entryPoints)            // 并行 onResolve、推导 outbase
 11. scanAllDependencies()                  // 并行 parse + worklist 消费
 12. processScannedFiles(entryPointMeta)    // 后处理
 13. 返回 Bundle
```

几个值得停下来的点：

**`onStart` 即使构建被取消也要跑完。** 源码注释解释了原因：插件可能依赖 `onStart` / `onEnd` 的配对不变量。

**`generateUniqueKeyPrefix()` 是随机前缀**，后面每个 chunk 的临时 key 都基于它：

```go
var data [12]byte
rand.Seed(time.Now().UnixNano())
rand.Read(data[:])
return base64.URLEncoding.EncodeToString(data[:]), nil
```

**`scanAllDependencies` 里的依赖遍历靠 resultChannel 驱动**。每个 parse 完的文件带着 `ImportRecords()` 回来，主循环把每条 import 交给 `maybeParseFile`，后者分配 source index 并启动新的 parse goroutine：

```go
sourceIndex := s.maybeParseFile(
    *resolveResult,
    resolver.MakePrettyPaths(s.fs, path),
    &result.file.inputFile.Source,
    record.Range, with, inputKindNormal, nil,
)
record.SourceIndex = ast.MakeIndex32(sourceIndex)
```

**`processScannedFiles` 是一堆正确性收尾**，不是简单的整理：

- 修正 dual package hazard：同时被 `import` 和 `require` 的包，把指向 `module` 字段的 import 改回 `main`；
- JS 里 import CSS 时生成 JS stub，保证 JS 只 import JS；
- `file` / `copy` loader 生成额外输出文件；
- `iterativelyValidateTLA()` 用 pass 编号迭代到固定点来处理模块图环，检查 `require()` 链上的 top-level await 是否合法。

## 三、parser：为什么正好是两遍

`internal/js_parser/js_parser.go` 开头把设计写在注释里：

```go
// This parser does two passes:
//
// 1. Parse the source into an AST, create the scope tree, and declare symbols.
//
// 2. Visit each node in the AST, bind identifiers to declared symbols, do
// constant folding, substitute compile-time variable definitions, and
// lower certain syntactic constructs as appropriate given the language target.
```

为什么要分开？注释也给了答案：

> ...to handle declaring a hoisted "var" symbol in a nested scope and binding a name to it in a parent or sibling scope.

第一遍必须先把所有声明（包括嵌套作用域里会被提升的 `var`）登记完，第二遍才能正确绑定父作用域或兄弟作用域里的引用。**这是标志语义决定的，不是随便定的 pass 数。**

### scope tree 不挂在 AST 上

这是最反直觉的一点。第一遍用 `pushScopeForParsePass` / `popScope` 记录顺序：

```go
type scopeOrder struct {
    scope *js_ast.Scope
    loc   logger.Loc
}
```

第二遍用 `pushScopeForVisitPass` / `popScope` 按相同顺序消费这份记录。源码解释了动机：

> This way the second pass can efficiently use the same scope tree as the first pass without having to attach the scope tree to the AST.

也就是说，scope 信息通过一个顺序数组在两遍之间传递，而不是给每个 AST 节点加一个 scope 字段。少一次树遍历、少一层间接访问，代价是两遍的 push/pop 必须严格配对。

### 两遍各自做什么

| | Parse pass | Visit pass |
| --- | --- | --- |
| 输入 | 源码 + lexer | AST + scope tree + symbol 表 |
| 主要工作 | 建 AST、建 scope、声明与合并 symbol、hoist | 绑定标识符、常量折叠、`define` 替换、按 target 降级语法 |
| 关键函数 | `parseXxx`、`declareSymbol`、`hoistSymbols` | `visitXxx`、`handleIdentifier`、lowering 逻辑 |

symbol 用 `ast.Ref{SourceIndex, InnerIndex}` 表示，`Link` 字段指向另一个 symbol——后面 linker 的作用域提升就是靠这条链。声明时 `declareSymbol` 会处理合并：`enum Foo {} enum Foo {}`、`namespace Foo { ... } function Foo() {}`、`var foo; function foo() {}` 等合法 TS / JS 场景由 `canMergeSymbols` 决定是替换、覆盖还是保留。

### lexer 与 TS / JSX 特例

parser 持有 `lexer js_lexer.Lexer`，解析过程中按需取 token，大多数情况只前瞻一个 token。判断箭头函数时会保存 lexer 状态、试解析、再恢复：

```go
oldLexer := p.lexer
defer func() {
    if _, isLexerPanic := r.(js_lexer.LexerPanic); isLexerPanic {
        p.lexer = oldLexer
    }
}()
p.lexer.Next()
isArrowAfterThisToken := p.lexer.Token == js_lexer.TEqualsGreaterThan
p.lexer = oldLexer
```

TypeScript 类型参数需要任意前瞻，集中在 `trySkipTypeScript*WithBacktracking()` 系列方法里。TS / JSX 没有独立的 parser：通过 `p.options.ts.Parse`、`p.options.jsx.Parse` 和 `skipTypeScriptType()` 等函数与主流程共用一套代码。

JSX 转换helper 的导入也在这里完成，`importJSXSymbol` 根据 `jsx` 参数从 `react/jsx-runtime`（或 `jsxDEV`）导入 `jsx` / `jsxs` / `Fragment`，或者从 `react` 导入 `createElement`。

### 使用计数服务三件事

`recordUsage()` 会同时更新三份计数：

```go
p.symbols[ref.InnerIndex].UseCountEstimate++   // 给 minifier 决定名字长度
if part := p.currentPart; part != nil {
    use := part.SymbolUses[ref]
    use.CountEstimate++
    part.SymbolUses[ref] = use                 // 给 tree shaking 用
}
if p.options.ts.Parse {
    p.tsUseCounts[ref.InnerIndex]++            // 给 TS → JS 转换正确性用
}
```

一个计数，三个消费者——这也是"少做遍历"的体现。

## 四、linker：`Link()` 是一条严格有序的流水线

`internal/linker/linker.go` 的 `Link()` 是总调度器：

```go
c := linkerContext{
    graph: graph.CloneLinkerGraph(inputFiles, reachableFiles, entryPoints, options.CodeSplitting),
    // ...
}

c.scanImportsAndExports()
c.treeShakingAndCodeSplitting()
c.computeChunks()
c.computeCrossChunkDependencies()
c.mangleProps(mangleCache)
c.mangleLocalCSS(cssUsedLocalNames)
ast.FollowAllSymbols(c.graph.Symbols)       // 冻结符号链，避免并行读时并发写
return c.generateChunksInParallel(additionalFiles)
```

顺序不能乱，原因在源码注释里反复出现：

- `export * from` 的解析必须先于 import 匹配；
- CJS / ESM 模块形态必须先确定，才知道要插 `__toESM`、`__toCommonJS`、`__require`、`__reExport` 哪些 runtime helper；
- tree shaking 必须先于 chunk 分配；
- 中间 chunk 必须先生成，才能算 isolated hash；
- hash 必须先算完，才能把 `uniqueKey` 替换成最终路径。

所以整体是**多遍**，但每个阶段内部尽量**并行单遍**。例如 `scanImportsAndExports` 的 Step 5 为每个文件开 goroutine 创建 namespace exports；跨 chunk 依赖和 chunk 生成本身也是并行的。

### `scanImportsAndExports` 的六步

1. 判断哪些模块必须包装成 CommonJS（CSS import、ESM import CJS、无 splitting 时的动态 import）；
2. 传播动态导出状态，处理 `export * from` 的依赖递归；
3. 解析 `export * from`，为 JSON / CSS stub 生成 lazy export 代码；
4. 匹配 import 与 export，决定是否需要 `exports` 变量，创建 wrapper part；
5. **并行**过滤 ambiguous re-export / type-only re-export，生成排序后的 export aliases；
6. 用 `ast.MergeSymbols()` 把 import 绑定到 export，添加入口 part 和 runtime helper 依赖。

第 6 步创建的入口 part 是 tree shaking 的根：

```go
entryPointPartIndex := c.graph.AddPartToFile(sourceIndex, js_ast.Part{
    Dependencies:         dependencies,
    CanBeRemovedIfUnused: false,
})
```

### Tree shaking 的单位是 part，不是文件

一个 JS 文件在 parser 阶段就被拆成多个 `js_ast.Part`，每个 part 记录：

```go
Dependencies         []js_ast.Dependency
SymbolUses           map[ast.Ref]js_ast.SymbolUse
DeclaredSymbols      []js_ast.DeclaredSymbol
CanBeRemovedIfUnused bool
```

从入口 part 出发遍历两类边：

- **实线边**：有副作用的 part，无论符号是否被使用都必须保留；
- **虚线边**：符号引用 → 声明该符号的 part，只有符号被用到才保留。

如果某个函数被判定为空函数或 identity function，其调用不计入 symbol use；TS enum、const value 能被 inline 的也会从 `SymbolUses` 里删掉。这就是 esbuild 的 tree shaking 比"删掉没人 import 的文件"强得多的原因：**它能删到一个文件内部的语句块级别**。

### 作用域提升靠 symbol link

ESM 模块之间不做 wrapper，而是把 import symbol 和 export symbol 合并：

```go
ast.MergeSymbols(c.graph.Symbols, importRef, importData.Ref)
```

symbol 的 `Link` 字段形成一条链，类似 union-find；printer 遇到符号引用时 `FollowSymbols()` 走到链尾，拿到最终名字。这样跨模块引用变成同一个变量名，既减少代码体积，也让运行时不再有属性查找开销。

并行打印前会调用 `ast.FollowAllSymbols()` 把链全部展平，注释说明是为了避免 goroutine 并发调用 `FollowSymbols()` 时踩到共享 symbol map 的并发写。

### Code splitting 与 hash 的两段式解法

Code splitting 可以看作"每个入口各跑一次 tree shaking"：每个 part 记录哪些入口可达它，可达集合决定它进哪个 chunk。

跨 chunk 引用的处理很有意思：

1. 先生成 export alias（必须一次性考虑全部 alias，否则会撞名）；
2. 再生成 import 语句；
3. chunk 间 import 按目标 chunk index 排序，alias 排序，保证输出确定性。

文件名带 hash 的难题用三步解决：

```text
中间 chunk 引用其他 chunk → 用 uniqueKey 占位
        ↓
按依赖汇总 isolated hash → 算最终 hash → 替换路径模板得到 finalRelPath
        ↓
substituteFinalPaths() 把 uniqueKey 换成真实路径，同时产出 sourcemap shift
```

最后按 chunk index 顺序合并结果，保证多次构建输出一致。

## 五、printer 与 minifier：仍在榨并行

`internal/js_printer/` 的任务是 AST → 源码字符串。设计要点：

- **每个文件独立打印**，可以并行；
- 打印时同步构造 VLQ 编码的 sourcemap chunk，假设输出从当前 AST 开始；
- 拼接时用 `AppendSourceMapChunk()` rebase 第一个条目，而不是重新生成整张 map；
- AST 的位置信息只存一个整数偏移（源文件内起始字节），所以**不能跨文件合并 AST 后还指望 sourcemap 正确**——好在打印本来就是按文件并行的。

符号压缩也不是简单"都改成 a、b、c"：

- 优先 ASCII：单字符标识符只有 54 个，双字符 3453 个；Unicode 字符虽然多，但 UTF-8 字节数更贵；
- 高频符号拿短名字；
- 兄弟作用域的符号可以重名，于是把它们的频率合并后再分配名字；
- 借鉴 Closure Compiler：兄弟函数的参数按顺序合并到同一个 "slot"，让 `a, b, c` 这样的字符序列重复出现，gzip 压缩率更高。

## 六、把整条链连起来

```text
CLI / JS API
  → contextImpl → internalContext.Rebuild → rebuildImpl
  → ScanBundle
      → onStart → parseFile（JS / CSS / JSON / ...）
      → onResolve / onLoad 插件
      → scanAllDependencies → processScannedFiles
  → Bundle.Compile → linker.Link
      → scanImportsAndExports（6 步）
      → treeShakingAndCodeSplitting（part 图）
      → computeChunks / crossChunkDependencies
      → mangle / FollowAllSymbols
      → generateChunksInParallel
      → printer + sourcemap + hash + 路径替换
  → 写盘（hash 相同则跳过）→ onEnd
```

一句话概括 esbuild 的源码气质：**正确性相关的步骤严格排序，能并行的步骤全部并行；能在同一遍里顺手做的统计绝不开新的一遍。**

## 边界与延伸

读到这里也能看出 esbuild 不做什么：

- 没有开发服务器层面的 HMR 协议与应用状态保持（serve 只是静态服务 + rebuild）；
- 没有配置文件的约定式目录与插件生态，插件 API 是底层的路径 / 内容 hook；
- 没有对 React、Vue 等框架的专属处理，这类工作交给整机或插件。

这些空缺正是 Vite / Rsbuild 这类整机要填的。下一篇我们看 Rollup：它同样是内核，但用一套影响深远的插件 API 和 Tree Shaking 模型，走了和 esbuild 完全不同的路。
