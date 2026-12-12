---
title: 01 · esbuild：设计原则与两阶段流水线
slug: 01-esbuild-architecture
num: "E1"
order: 1
level: 基础
summary: 从 Go 源码看 esbuild 的定位、设计原则、API 形态与 scan / compile 两阶段流水线。
digest: esbuild 常被简单总结为"用 Go 写的、很快的打包器"，但这解释不了它为什么快。本文从官方架构文档和 bundler.go 的真实代码出发，讲清它的设计原则、四种 API 入口，以及 ScanBundle → Compile 这条所有能力共享的流水线。读完你会知道 esbuild 的内核边界在哪里。
demo: demos/10-esbuild-lab.html
demoTitle: esbuild 流水线实验室：走一遍 scan 与 compile
group: compiler
---

# 01 · esbuild：设计原则与两阶段流水线

## 一句话定位

esbuild 仓库 README 的原话是：

> An extremely fast bundler for the web

本文依据的版本是 **0.28.2**（仓库 `version.txt`），作者 Evan Wallace，仓库 `evanw/esbuild`，Go 编写，MIT 协议。它把三件事做进同一个二进制：

| 能力 | 对应入口 | 说明 |
| --- | --- | --- |
| Bundle | `build` / CLI | 输入入口文件，输出 bundle 与 chunk |
| Transform | `transform` | 输入一段字符串，输出转换后的代码，不读磁盘 |
| Minify | `minify` 选项 | 压缩 JS / CSS，包含符号重命名 |

它有 `serve`、`watch` 和插件 API，但**没有配置文件约定、HMR、框架插件生态**。用体系概览里的说法：esbuild 是**内核**，不是整机。它能被 Vite 这类整机当成发动机，但你自己拿它做完整开发工作流会缺很多东西。

## 为什么快：写进架构文档的三条原则

`docs/architecture.md` 开头直接列了设计原则，这几条比"因为用了 Go"更接近答案：

**1. Maximize parallelism（最大化并行）**

> Most of the time should be spent doing fully parallelizable work.

文档甚至给了验证方法：`--trace=[file]` 生成 trace，再用 `go tool trace [file]` 看 CPU 时间花在哪。后面你会看到：文件解析、模块 resolve、源文件打印、chunk 生成、sourcemap 拼接、输出文件写盘，全都是 goroutine 并行的。

**2. Avoid doing unnecessary work（不做无用功）**

传统工具链里常见一种浪费：工具 A 把 AST 打印成 JS 字符串，工具 B 再把它解析回 AST。esbuild 让各阶段共享同一套数据结构，避免中间代码的写出与读回。

**3. Transparently support both ES6 and CommonJS**

两种模块体系在同一条管线里共存：ESM 走作用域提升，CJS 走 wrapper 模拟 Node 的模块包装。代价是 linker 更复杂，收益是不要求生态统一迁移。

把这三原则翻译成实现层的取舍，还有几条很关键：

- **parser 只有两遍**。源码注释写得很直白：*So many things have been put in so few passes because we want to minimize the number of full-tree passes to improve performance.*
- **lexer 按需取 token**，不预先把整个文件 tokenize。因为 `/` 是除号还是正则开头、`<` 是小于号还是 JSX 开始，都依赖语义上下文；只有 TypeScript 类型参数需要任意前瞻，集中在 `trySkipTypeScript*WithBacktracking()` 里。
- **输出文件 hash 比对后跳过写盘**，dev server 短时间内复用最近一次构建结果（250ms），减少重复劳动。
- **sourcemap 以 chunk 为单位并行生成**，最后再 rebase 拼接，而不是等所有文件串行产出。

所以准确说法是：**Go 提供了低成本的并行原语，但快主要来自"把流程设计成能并行、并且少做遍历"**。换一门语言照搬 webpack 的 pass 结构，拿不到同样的结果。

## 四种入口，同一条内核

esbuild 的公开入口看着很多，实际上都汇聚到同一条管线上。

| 入口 | 文件 | 特点 |
| --- | --- | --- |
| CLI | `cmd/esbuild/main.go`、`pkg/cli/cli_impl.go` | 命令行参数解析，调用 API |
| JS / Go Build API | `pkg/api/api_impl.go` | `contextImpl` → `Rebuild` → `rebuildImpl` |
| Transform API | 同上 | 用 `fs.MockFS` 把输入当成单个 stdin 文件 |
| Context API | 同上 | `Watch` / `Cancel` / `Dispose` / `Rebuild` 复用同一个上下文 |

Build 路径的核心代码在 `rebuildImpl()` 里，只有两步：

```go
bundle := bundler.ScanBundle(
    config.BuildCall,
    log,
    realFS,
    args.caches,
    args.entryPoints,
    args.options,
    timer,
)
watchData = realFS.WatchData()

if !log.HasErrors() {
    results, metafile = bundle.Compile(log, timer, result.MangleCache, linker.Link)
}
```

Transform 路径也走这两个函数，只是参数换了：

```go
mockFS := fs.MockFS(make(map[string]string), fs.MockUnix, "/")
bundle := bundler.ScanBundle(config.TransformCall, log, mockFS, caches, nil, options, timer)
results, _ = bundle.Compile(log, timer, mangleCache, linker.Link)
```

区别是 `config.TransformCall`、`MockFS`、无入口点、结果不落盘。**所以 `transform` 不是另一套简化转换器，它就是 bundle 流程的一个特例**。

插件 hook 也挂在这条链上：`onStart` 在扫描开始前并行执行，`onResolve` 决定模块路径，`onLoad` 提供模块内容，`onEnd` 在输出写盘后执行，`onDispose` 在 context 销毁时执行。注意 esbuild 的插件是**进程级 Go 回调**，和 Vite / Rsbuild 那种"配置文件里声明、按构建生命周期触发"的插件不是一种东西——但它们解决的都是同一件事：把宿主的能力开个口子给用户。

## 两阶段流水线：Scan 与 Compile

`internal/bundler/bundler.go` 开头的注释定义了整个架构：

```go
// The bundler is the core of the "build" and "transform" API calls. Each
// operation has two phases. The first phase scans the module graph, and is
// represented by the "ScanBundle" function. The second phase generates the
// output files from the module graph, and is implemented by the "Compile"
// function.
```

画成流程：

```text
Build / Transform
      │
      ▼
ScanBundle()                     扫描阶段：发现模块
  ├─ applyOptionDefaults
  ├─ onStart 插件（goroutine 并行）
  ├─ NewResolver + scanner 初始化
  ├─ 并行 parse runtime 文件
  ├─ preprocessInjectedFiles
  ├─ addEntryPoints（并行 onResolve）
  ├─ scanAllDependencies（worklist + resultChannel）
  ├─ processScannedFiles（TLA 校验、CSS stub、资源文件）
      │
      ▼
   Bundle{ fs, res, files, entryPoints, uniqueKeyPrefix, options }
      │
      ▼
Compile()                        编译阶段：产出文件
  ├─ linker.Link
  │    ├─ CloneLinkerGraph
  │    ├─ scanImportsAndExports（六步）
  │    ├─ treeShakingAndCodeSplitting
  │    ├─ computeChunks / computeCrossChunkDependencies
  │    ├─ mangleProps / mangleLocalCSS
  │    └─ generateChunksInParallel
  └─ OutputFiles[]（含 sourcemap 与 metafile）
```

### 扫描阶段：并行 worklist

`ScanBundle` 是一个并行 worklist 算法：从入口点开始，每个文件在独立 goroutine 里被解析成 AST；如果 AST 里有 `import` / `import()` / `require()`，就把新文件加入 worklist；直到 worklist 为空。

几个实现细节值得品：

**结果汇总用 channel。** `scanner` 持有 `resultChannel chan parseResult` 和 `remaining int`，主 goroutine 不断消费：

```go
for s.remaining > 0 {
    if s.options.CancelFlag.DidCancel() {
        return
    }
    result := <-s.resultChannel
    s.remaining--
    // 从 AST 里取 import records，继续解析依赖
}
```

**resolve 放在 parse goroutine 里。** 源码注释说明了原因：

```go
// Run the resolver on the parse thread so it's not run on the main thread.
// That way the main thread isn't blocked if the resolver takes a while.
```

**插件点在扫描期间生效。** `parseFile()` 根据 loader 分派：

```go
switch loader {
case config.LoaderJS, config.LoaderJSX, config.LoaderTS, config.LoaderTSX:
    ast, ok := args.caches.JSCache.Parse(...)
case config.LoaderCSS, config.LoaderGlobalCSS, config.LoaderLocalCSS:
    ast := args.caches.CSSCache.Parse(...)
case config.LoaderJSON:
    expr, ok := args.caches.JSONCache.Parse(...)
    ast := js_parser.LazyExportAST(...)
case config.LoaderText, config.LoaderBase64, config.LoaderBinary,
     config.LoaderDataURL, config.LoaderFile, config.LoaderCopy:
    // 构造虚拟 JS AST 或 CopyRepr
}
```

`onResolve` 按顺序尝试插件，没有命中才走默认 resolver；`onLoad` 同理，没有插件给内容才读文件系统。同一个文件里相同的 import 会被 `resolverCache` 去重。

### Bundle 是一个中间产物，不是最终输出

扫描结束后返回的结构体很精简：

```go
type Bundle struct {
    uniqueKeyPrefix string
    fs fs.FS
    res *resolver.Resolver
    files []scannerFile
    entryPoints []graph.EntryPoint
    options config.Options
}
```

注意 `uniqueKeyPrefix`：每次构建随机生成，作为 chunk 在 link 阶段的临时标识。因为最终文件名带内容 hash，而 hash 又依赖 chunk 之间的引用关系，所以必须先用一个临时 key 把关系建起来，最后再统一替换成真实路径。这是个很漂亮的"先连线、后编号"解法，下一篇会细讲。

## 源码地图：先读哪几个文件

| 路径 | 职责 |
| --- | --- |
| `docs/architecture.md` | **官方架构文档，先读它**；设计原则、两阶段、tree shaking、code splitting、minify 都在这 |
| `internal/bundler/bundler.go` | `ScanBundle`、`Bundle.Compile`、`parseFile`、插件调用点 |
| `internal/js_lexer/` | JS token；按需前瞻，不预先全量 tokenize |
| `internal/js_parser/js_parser.go` | 两遍 parser：建 AST / 绑符号；TS、JSX、常量折叠 |
| `internal/js_ast/`、`internal/ast/` | AST 节点、scope、symbol、part、import record |
| `internal/js_printer/` | AST → 源码字符串；括号、缩进、sourcemap chunk |
| `internal/linker/linker.go` | 模块链接、tree shaking、code splitting、hash 与路径替换 |
| `internal/css_lexer/`、`css_parser/`、`css_ast/`、`css_printer/` | CSS 侧的对应实现 |
| `internal/resolver/`、`internal/fs/`、`internal/graph/` | 模块解析、文件系统抽象、模块图 |
| `internal/renamer/`、`internal/sourcemap/` | 符号重命名、VLQ sourcemap |
| `pkg/api/api_impl.go` | Build / Transform / Context / Watch 的公开 API 实现 |
| `cmd/esbuild/`、`pkg/cli/` | CLI 与 service 桥接 |

推荐阅读顺序：`architecture.md` → `bundler.go` 的 `ScanBundle` → `js_parser.go` 开头关于两遍的注释 → `linker.go` 的 `Link` → `api_impl.go` 的 `rebuildImpl`。不要一开始就扎进 `js_parser.go` 的具体语法分支，那个文件很大，没有全局视角很容易迷路。

## 它在构建体系里的位置

回到你已经在体系概览里建立的分层：

- **Vite 7 及以前**：esbuild 负责依赖预构建与 TS / JSX 转换，生产打包交给 Rollup。
- **Vite 8**：换用 Rolldown（bundler）+ Oxc（parser / transformer），esbuild 不再是核心。
- **Rsbuild**：基于 Rspack，脚本转换走 `builtin:swc-loader`，与 esbuild 是两条独立技术栈。
- **同一个项目里两条链并存**很常见（例如 Vant CLI：组件库用 Vite，文档站用 Rsbuild），这不构成"谁用了谁"的关系。

## 下一篇

这篇讲的是骨架：为什么这样设计、入口怎么汇聚、扫描和编译怎么分。下一篇进源码细节：parser 的两遍分别做什么、tree shaking 为什么以 part 为单位、code splitting 怎么处理跨 chunk 的 hash 与副作用，以及 printer 为什么按文件并行打印。

配套 Demo 在下面，可以先把 `transform` 和 `bundle` 两种模式各走一遍，再读源码会更 concretely。
