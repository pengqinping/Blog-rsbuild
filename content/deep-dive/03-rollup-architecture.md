---
title: 03 · Rollup：架构总览与插件契约
slug: 03-rollup-architecture
num: "RU1"
order: 3
level: 基础
summary: 从版本与依赖看 Rollup 4 的真实架构：原生 parser、三阶段构建模型、五个核心类与双阶段插件契约。
digest: Rollup 常被称为"Tree Shaking 的发明者"，但很多人对它的印象还停留在 acorn 时代。本文以 4.70.2 为准，讲清 Rollup 4 把 parser 迁到 Rust 之后的结构、Graph/ModuleLoader/Module/Chunk 的职责边界，以及 build 与 output 两套 hook 为什么必须分开。这是读懂源码细节篇的前提。
demo: demos/11-rollup-lab.html
demoTitle: Rollup 双阶段实验室：Hook 时机与 chunk 分配
group: bundler
---

# 03 · Rollup：架构总览与插件契约

## 一句话定位

Rollup 的 npm 描述是 **Next-generation ES module bundler**，当前版本 **4.70.2**，作者 Rich Harris，MIT 协议。

它和 esbuild 一样是**内核**，不是整机：输入模块，输出 chunk；没有配置文件约定、dev server 或 HMR。它的价值集中在三点：

1. **基于 ESM 静态语义的深度 Tree Shaking**——官方说法是 "deep execution path analysis"；
2. **充分的插件 API**——Vite 的插件体系就是它的直接继承者；
3. **输出格式自由**——es / cjs / amd / umd / iife / system 都由 finaliser 生成。

Vite 7 及以前的生产构建交给 Rollup；Vite 8 换成了 Rolldown。但 Rolldown 刻意兼容 Rollup 插件 API，所以理解 Rollup 的契约并不会过期。

## 先纠正一个常见印象：Rollup 4 已经不用 acorn 了

直接看 4.70.2 的 `package.json`，`dependencies` 只有一项：

```json
"dependencies": {
  "@types/estree": "^1.0.11"
}
```

`acorn`、`magic-string`、`estree-walker` 都在 `devDependencies` 里。`acorn` 和 `acornInjectPlugin` 这两个选项在 Rollup 4 中已被移除——官方迁移文档写得很明确：

> we no longer have the `acorn` and `acornInjectPlugin` options available. This means, unfortunately, that you can no longer add plugins for unsupported syntax.

那解析谁来做？看 `src/utils/parseAst.ts`，只有几行：

```ts
import { parse, parseAsync } from '../../native';
import { convertProgram } from './bufferToAst';
import { getAstBuffer } from './getAstBuffer';

export const parseAst: ParseAst = (input, { allowReturnOutsideFunction = false, jsx = false } = {}) =>
  convertProgram(getAstBuffer(parse(input, allowReturnOutsideFunction, jsx)));
```

链路是：**native parser 返回 buffer → `getAstBuffer` 解包 → `convertProgram` 转成 Rollup 自己的节点对象**。

"native" 是平台相关的可选依赖 `@rollup/rollup-<platform>`（npm 包里列了 27 个目标），不支持的平台可以用 `@rollup/wasm-node` 或 `@rollup/browser`。官方安全文档也确认：

> Parsing runs in native code, or in WebAssembly for `@rollup/wasm-node` and `@rollup/browser`.

这意味着两件事：

- **Rollup 4 的 parser 是 Rust 原生的**（迁移文档提到未来恢复 JSX 时说的是 "the SWC parser would support that"），不再是 JS 里的 acorn；
- **解析器在 native 层，AST 对象在 JS 层**。后续所有 bind / include / render 逻辑都是 JS 实现，这是它和 Rspack / Rolldown 那种全链路 Rust 的关键区别。

顺带一个工程细节：native parser 对极端嵌套输入可能直接让操作系统终止进程，没有 JS 异常可捕获。把 Rollup 跑在不可信输入上时，文档要求用一次性进程 / 容器从外部监督，worker thread 不够。

## 三个构建阶段

`src/AGENTS.md` 第一句就给了全局模型：

> The build is phase-driven (`src/utils/buildPhase.ts`): `Graph.build()` runs LOAD_AND_PARSE → ANALYSE → GENERATE

`Graph.build()` 的代码把三段串起来：

```ts
async build(): Promise<void> {
  timeStart('generate module graph', 2);
  await this.generateModuleGraph();          // LOAD_AND_PARSE
  timeEnd('generate module graph', 2);

  timeStart('sort and bind modules', 2);
  this.phase = BuildPhase.ANALYSE;
  this.sortAndBindModules();                 // ANALYSE
  timeEnd('sort and bind modules', 2);

  timeStart('mark included statements', 2);
  this.includeStatements();                  // ANALYSE → 标记 tree shaking
  timeEnd('mark included statements', 2);

  this.phase = BuildPhase.GENERATE;
}
```

注意这里的 `GENERATE` 是**构建阶段的终点**，表示模块图已经分析完、可以进入输出阶段了；真正生成产物是后面 `bundle.generate()` / `bundle.write()` 的事。两个阶段由 `rollup()` 返回的对象分开：

```text
rollup(inputOptions)
  → options / buildStart hooks
  → Graph.build()                       构建阶段
  → buildEnd hooks
  → 返回 RollupBuild { generate, write, watchFiles, cache, close }

bundle.generate(outputOptions)
  → outputOptions / renderStart / renderChunk / generateBundle hooks
  → OutputBundle                        输出阶段

bundle.write(outputOptions)
  → 同上 + 写盘 + writeBundle
```

**一份模块图可以对应多份输出**。这是双阶段设计最实在的理由：一次分析，分别产出 cjs、esm、压缩版 iife，而不需要重新解析源码。

## 五个核心类

| 类 | 文件 | 职责 |
| --- | --- | --- |
| `Graph` | `src/Graph.ts` | 全局状态：模块集合、入口、scope、插件 driver、tree shaking pass 循环 |
| `ModuleLoader` | `src/ModuleLoader.ts` | 入口解析、`resolveId` / `load` / `transform`、依赖递归、`moduleParsed` |
| `Module` | `src/Module.ts` | 单模块状态：源码、AST、MagicString、import/export 描述、included 标记、render |
| `Bundle` | `src/Bundle.ts` | 输出编排：chunk 分配、生成 facade、调用 renderChunks、generateBundle |
| `Chunk` | `src/Chunk.ts` | 输出块：依赖与 import/export 集合、facade、hash 占位符、finaliser |

还有两个"配角"其实很关键：

- **`PluginDriver`**（`src/utils/PluginDriver.ts`）：所有 hook 的调度中心，`hookFirst` / `hookSeq` / `hookParallel` / `hookReduceArg0` 决定执行语义；
- **AST 节点与变量体系**（`src/ast/nodes/`、`src/ast/variables/`）：`LocalVariable`、`ExternalVariable`、`NamespaceVariable`、`ExportDefaultVariable` 等，是 Tree Shaking 真正的分析对象。

`Module` 里有一个很容易忽略的桥梁叫 `astContext`。AST 节点不直接引用 `Module`，而是通过 `astContext` 回调：

```ts
this.astContext = {
  addDynamicImport: this.addDynamicImport.bind(this),
  addExport: this.addExport.bind(this),
  addImport: this.addImport.bind(this),
  addImportMeta: this.addImportMeta.bind(this),
  traceVariable: this.traceVariable.bind(this),
  includeVariableInModule: this.includeVariableInModule.bind(this),
  requestTreeshakingPass: () => { this.graph.needsTreeshakingPass = true; },
  // ...
};
```

`src/AGENTS.md` 把这条规则写成了硬约束：AST 节点只能通过 `Module.astContext` 拿到模块能力，**不许从 `ast/` 反向 import 模块内部**。这是整个代码库最重要的分层线。

## 插件契约：Build hooks 与 Output hooks

Rollup 插件开发文档把 hook 分成两大类，分类依据是"由哪个 API 触发"。

### Build hooks：`rollup.rollup(inputOptions)` 触发

| Hook | 类型 | 作用 |
| --- | --- | --- |
| `options` | async, sequential | 改输入选项，第一个执行 |
| `buildStart` | async, parallel | 构建开始 |
| `resolveId` | async, first | 自定义模块解析 |
| `resolveDynamicImport` | async, first | 自定义动态 import 解析 |
| `load` | async, first | 提供模块内容 |
| `shouldTransformCachedModule` | async, first | 决定是否放弃缓存重新 transform |
| `transform` | async, sequential | 转换单个模块源码 |
| `moduleParsed` | async, parallel | 模块完整解析后 |
| `buildEnd` | async, parallel | 构建阶段结束（出错时也执行） |

### Output hooks：`bundle.generate()` / `bundle.write()` 触发

| Hook | 类型 | 作用 |
| --- | --- | --- |
| `outputOptions` | sync, sequential | 改输出选项，第一个执行 |
| `renderStart` | async, parallel | 输出开始 |
| `renderDynamicImport` / `resolveFileUrl` / `resolveImportMeta` | sync, first | 精细控制渲染 |
| `banner` / `footer` / `intro` / `outro` | async, sequential | 添加包裹文本 |
| `renderChunk` | async, sequential | 转换单个 chunk |
| `augmentChunkHash` | sync, sequential | 干预 chunk hash |
| `generateBundle` | async, sequential | 产物写盘前最后修改机会 |
| `writeBundle` | async, parallel | 写盘完成后 |
| `renderError` | async, parallel | 输出阶段出错 |
| `closeBundle` | async, parallel | 最终清理（CLI 自动触发，JS API 需手动 `close()`） |

三种执行语义一定要分清：

- **`first`**：按插件顺序执行，第一个返回非 `null`/`undefined` 的插件胜出，`resolveId`、`load` 属于这类；
- **`sequential`**：全部执行，严格按插件顺序，async hook 会等待前一个 resolve；`transform`、`renderChunk`、`generateBundle` 属于这类；
- **`parallel`**：按插件顺序**启动**，但 async hook 之间不互相等待；`buildStart`、`moduleParsed`、`buildEnd`、`writeBundle` 属于这类。

Rollup 还支持 hook 的对象形式，把调度策略交给你：

```js
transform: {
  order: 'pre',                 // 'pre' | 'post' | 默认按插件顺序
  sequential: true,             // 仅 parallel hook 可用，强制串行
  filter: { id: /\.ts$/, code: /foo/ },  // 仅 resolveId / load / transform 可用
  handler(code, id) { /* ... */ }
}
```

`PluginDriver` 里对应的实现很直接：`getSortedValidatedPlugins()` 把插件按 pre / normal / post 分桶再拼起来；`hookParallel()` 遇到 `sequential: true` 的 hook 时先把已启动的 promise 全部 `await`，执行完这个再继续并行。

**output-only 插件**（比如 `@rollup/plugin-terser`）只实现输出阶段 hook，可以写在 `output.plugins` 里，不会影响模块图分析。这正是双阶段设计的直接收益。

## 和 esbuild 放一起看

| 维度 | esbuild | Rollup 4 |
| --- | --- | --- |
| 定位 | 内核，bundle + transform + minify | 内核，专注 ESM bundling |
| Parser | 自身 Go 实现 | Rust native / WASM，无 acorn 选项 |
| AST | 自有结构，两遍 parser | ESTree 风格 buffer → JS 节点对象 |
| 模块图 | `ScanBundle` 并行 worklist | `Graph` + `ModuleLoader` 异步递归 |
| Tree Shaking | part 级，偏编译优化 | 语句 / 变量 / 副作用路径级，多 pass 迭代 |
| 插件 | Go 回调，路径与内容级 | JS hook，build / output 双阶段，生态标准 |
| 并行 | goroutine 主导 | 异步 IO 与部分 hook 并行，分析阶段偏串行 |
| 输出格式 | esm / cjs / iife | es / cjs / amd / umd / iife / system |

简单说：**esbuild 用并行和少遍历换速度，Rollup 用细粒度语义分析和插件契约换表达力**。Vite 把两者组合起来用（开发期 esbuild，生产期 Rollup），正是看中这个互补。

## 源码地图与阅读顺序

```text
src/rollup/rollup.ts        rollup()、rollupInternal()、generate / write 入口
src/Graph.ts                构建阶段总控、includeStatements 多 pass 循环
src/ModuleLoader.ts         入口解析、resolveId / load / transform、依赖递归
src/Module.ts               模块状态、AST 生成、import/export 描述、included、render
src/ast/nodes/              每种语法节点的 bind / hasEffects / include / render
src/ast/variables/          LocalVariable / NamespaceVariable 等绑定实体
src/ast/scopes/             ModuleScope / ChildScope / GlobalScope
src/utils/PluginDriver.ts   五类 hook 的调度实现
src/utils/chunkAssignment.ts 按 dependent entries 拆 chunk 的算法
src/Bundle.ts               输出编排、facade、generateBundle
src/Chunk.ts                chunk import/export、hash 占位符、finaliser 调用
src/finalisers/             es / cjs / amd / umd / iife / system 输出格式
src/utils/parseAst.ts       native parser → JS AST 的入口
```

推荐顺序：`src/AGENTS.md`（先把仓库规则读一遍）→ `rollup.ts` → `Graph.build` → `ModuleLoader.fetchModule` → `Module.setSource` → `Graph.includeStatements` → `chunkAssignment.ts` → `Chunk.render`。

## 边界

Rollup 不做开发服务器、不做 HMR、不内置 TS / JSX / CSS 转换（全靠插件），也不做 Rust 全链路优化。下一篇进入源码细节，看它如何用一套"悲观默认 + 多 pass 迭代"的机制把 dead code 删到语句级，以及 chunk 分配里那个用 BigInt 位掩码实现的精巧算法。
