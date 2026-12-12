---
title: 03 · Rust 内核三巨头：Rspack、Rolldown、Oxc
slug: 03-rust-kernels
num: "C3"
order: 3
summary: Rspack 兼容 Webpack、Rolldown 兼容 Rollup、Oxc 做编译层——三个 Rust 项目目标不同、架构不同，逐层拆开看。
digest: 2026 年前端构建的性能跃迁，本质是内核层的 Rust 化。但 Rspack、Rolldown、Oxc 并不是「三个做同一件事的 Rust 工具」：一个兼容 Webpack、一个兼容 Rollup、一个只做编译层。本文基于三个仓库的真实源码目录与关键文件，讲清各自的架构重心、兼容策略与性能来源，并回答一个关键问题——为什么 Vite 8 选择 Rolldown 而不是 Rspack。
---

# 03 · Rust 内核三巨头：Rspack、Rolldown、Oxc

## 先把三者放在正确的层

这是最容易被搞混的一点：

| 项目 | 层级 | 兼容目标 | 维护方 | 当前版本 |
| --- | --- | --- | --- | --- |
| **Rspack** | bundler 内核 | Webpack | 字节 web-infra-dev | ~1.x（Rsbuild 依赖 ~2.3.7 线） |
| **Rolldown** | bundler 内核 | Rollup | VoidZero | **1.5.0** |
| **Oxc** | 编译层工具集 | Babel/SWC 能力 | VoidZero | **0.162.0**（parser） |

Rspack 和 Rolldown 是**同层竞争者**（都是 bundler），Oxc 是它们的下游依赖或独立编译工具，**不在同一层**。实际上 Rolldown 直接用 Oxc 做 parser / transformer / minifier——两者是上下游，不是竞品。

## Rspack：兼容 Webpack 的 Rust 内核

### 架构重心

Rspack 的核心目标是**让 Webpack 项目几乎不改配置就能获得 Rust 级性能**。这决定了它的架构必须围绕「Webpack 语义兼容」展开：

- 兼容 Webpack 的 loader / plugin API
- 兼容 Webpack 的配置结构（entry / output / module.rules / resolve 等）
- 兼容 Webpack 的 chunk graph、runtime 语义
- 用 Rust 重写编译核心，用 NAPI 暴露给 JS 插件生态

### 为什么兼容是最大难点

Webpack 的灵活性来自它的 Tapable hook 系统和 JS 插件可以任意修改内部状态。Rust 是静态类型、所有权模型，要让 JS 插件在运行时干预 Rust 内部流程，需要大量桥接设计。这是 Rspack 架构里最重的部分，也是它区别于纯 Rust 内核（如 esbuild）的地方。

### 与 Rsbuild 的关系

Rsbuild 站在 Rspack 之上，负责：配置归一化、环境（environment）模型、插件系统、dev server、HTML 处理。Rspack 只负责把这些配置变成真正的编译与打包。可以这样理解：

```
Rsbuild（整机）：配置、插件、dev server、多环境
        ↓ 生成 Rspack 配置
Rspack（内核）：编译、打包、chunk 生成
        ↓ 调用内置 SWC
SWC（编译层）：TS/JSX 转换
```

Rspack 2.3 已接入 **SWC Next parser**，使用扁平化的 ESTree 风格 AST。这也是它与 Rolldown（用 Oxc）在编译层上的分野。

## Rolldown：兼容 Rollup 的 Rust 内核

### 三阶段架构

Rolldown 的主线源码在 `crates/rolldown/src/stages/`，清楚地分成三段：

```
scan_stage.rs  →  link_stage/  →  generate_stage/
  扫描与解析        链接与分析         代码生成
```

**1. ScanStage（扫描阶段）**

核心结构 `ScanStage` 持有 options、plugin_driver、fs、resolver、persistent_cache。它的 `scan()` 方法：

```rust
pub async fn scan(
    &self,
    mode: ScanMode,
    cache: &mut ScanStageCache,
    scan_warnings_mode: ScanWarningsMode,
) -> BuildResult<ScanStageOutput>
```

关键点：
- 创建 `ModuleLoader` 调用 `fetch_modules(fetch_mode)` 拉取模块
- 用 `HybridIndexVec` 存模块表（可在 IndexVec 与 Map 间切换，为增量/HMR 服务）
- 用 rayon 的 `par_iter()` 并行处理 AST
- 独立的 sourcemap 生成线程：通过 mpsc channel 把 sourcemap 生成放到 OS 线程，避免阻塞 JS 侧执行器
- 支持 `ScanMode::Partial(changed_ids)`  —— 这是 HMR 增量扫描的基础

**2. LinkStage（链接阶段）**

`LinkStage::link()` 是一个 29 步的固定流水线，顺序极其讲究：

```rust
pub fn link(mut self) -> (LinkStageOutput, IndexEcmaAst, UsedSymbolRefsBuilder) {
    self.sort_modules();
    self.determine_module_exports_kind();
    self.determine_safely_merge_cjs_ns();
    let (deferred_esm_targets, dominated_modules) = self.wrap_modules();
    // ...
    self.determine_side_effects();
    self.bind_imports_and_exports();
    self.create_exports_for_ecma_modules();
    // ...
    let unreachable = self.cross_module_optimization();
    self.reference_needed_symbols();
    self.prune_constant_branches();
    let dominator_refs = self.reference_tracked_dominators(&dominated_modules);
    self.include_statements(&unreachable);   // tree shaking
    self.unreference_tracked_dominators(dominator_refs);
    self.patch_module_dependencies();
    // ...
}
```

几个值得注意的设计：
- **副作用分析先行**：`determine_side_effects()` 必须在 `reference_needed_symbols()` 之前，因为后者要根据模块副作用推导 import 标记。
- **dominator 临时引用**：`wrap_modules()` 返回的 dominated modules 会在 tree shaking 期间被临时引用保护，分析完再取消——避免过早删除。
- **跨模块常量优化**：`promote_deferred_write_constants()` / `prune_constant_branches()` 做常量内联与分支裁剪，这是 Rolldown 相比 Rollup 更强的优化。

**3. GenerateStage（生成阶段）**

`generate_stage/` 目录有 28 个文件，是三阶段里最复杂的。核心包括：
- `code_splitting.rs`（82KB）：chunk 分配
- `compute_cross_chunk_links.rs`（168KB）：跨 chunk 引用
- `order_wrapping.rs`（83KB）：模块执行顺序与包装
- `chunk_optimizer.rs`（105KB）：chunk 优化
- `render_chunk_to_assets.rs`：渲染成产物

这里也内置了 HMR（`hmr/` 目录）、懒编译（`rolldown_plugin_lazy_compilation`）、import defer 等实验特性，体现了它作为 Vite 内核的定位。

### 为什么 Vite 8 选 Rolldown 而不是 Rspack

这是很多人会问的问题。答案在于**兼容目标不同**：

- Vite 的插件系统建立在 Rollup 的 hook 契约上（build hooks / output hooks）。Rolldown 兼容 Rollup API，迁移成本低；Rspack 兼容 Webpack API，插件模型完全不同。
- Vite 7 用 Rollup 做生产构建，Rolldown 是「把同一个内核换快的自然演进」；换 Rspack 等于重写整个插件体系。
- Rolldown 从设计之初就把 Vite 的需求（dev 预构建、HMR、Environment API、CSS 处理）作为一等公民，crates 里有大量 `rolldown_plugin_vite_*` 专用插件。

一句话：**Vite 选 Rolldown 是因为它要兼容 Rollup 生态，而不是 Webpack 生态**。

## Oxc：编译层的 Rust 工具箱

### crate 结构

Oxc 的 `crates/` 下有 40+ 个 crate，核心的几个：

| crate | 职责 |
| --- | --- |
| `oxc_lexer` | 词法分析 |
| `oxc_parser` | 语法分析，生成 AST |
| `oxc_ast` / `oxc_allocator` | AST 定义与 arena 内存分配 |
| `oxc_semantic` | 作用域、符号、引用、控制流图 |
| `oxc_traverse` | AST 遍历与变换框架 |
| `oxc_transformer` | 语法降级（TS / JSX / ES 各版本） |
| `oxc_minifier` | 压缩 |
| `oxc_codegen` | 代码生成 |
| `oxc_linter` / `oxc_formatter` | lint 与格式化 |

### parser：单遍 + arena

`oxc_parser` 的入口很清楚：

```rust
pub struct Parser<'a, C: ParserConfig = NoTokensParserConfig> {
    allocator: &'a Allocator,
    source_text: &'a str,
    source_type: SourceType,
    options: ParseOptions,
    config: C,
}

pub fn parse(self) -> ParserReturn<'a>
```

几个关键设计：

- **源码不复制**：`source_text` 原地解析，AST 里的字符串直接引用原源码的切片。
- **arena 分配**：所有 AST 节点分配在 `oxc_allocator` 的 arena 里，释放时整块回收，避免逐节点 drop 的开销。
- **Span 用 u32**：偏移是 32 位，源码上限 4GiB。
- **单遍解析**：lexer 与 parser 同步推进，一次前向扫描同时产出 AST、token（按需）、trivia、module record。`unambiguous` 模式有少量延迟决策与 token 重解析。
- **不做语义分析**：scope binding、符号解析交给 `oxc_semantic`。这是明确的职责分离。

### semantic：索引化的符号表

`oxc_semantic` 的 `Semantic` 结构：

```rust
pub struct Semantic<'a> {
    nodes: AstNodes<'a>,        // parent pointers
    scoping: Scoping,           // scopes / symbols / references
    classes: ClassTable<'a>,
    cfg: Option<ControlFlowGraph>,
    // ...
}
```

核心是 `Scoping`：它用 `SymbolId` / `ReferenceId` / `ScopeId` / `NodeId` 这些轻量索引把符号表组织成一组平铺的向量，查询是 O(1) 的索引访问而非哈希查找。`Reference` 通过 `node_id` 关联回 AST。这跟 Babel 用对象引用关联节点完全不同——索引化是 Rust 侧性能和内存友好的关键。

### transformer：一次遍历，多 transform 分发

`oxc_transformer` 的核心不是「跑多个完整 pass」，而是实现 `oxc_traverse::Traverse`，在**一次 AST walk** 中把每个节点分发给按固定顺序排列的 transform：

```rust
fn enter_expression(&mut self, expr: &mut Expression<'a>, ctx: &mut TraverseCtx<'a>) {
    self.common.enter_expression(expr, ctx);
    if let Some(ts) = self.x0_typescript.as_mut() { ts.enter_expression(expr, ctx); }
    self.plugins.enter_expression(expr, ctx);
    self.x2_es2022.enter_expression(expr, ctx);
    self.x2_es2021.enter_expression(expr, ctx);
    self.x2_es2020.enter_expression(expr, ctx);
    self.x2_es2018.enter_expression(expr, ctx);
    self.x2_es2016.enter_expression(expr, ctx);
    self.x4_regexp.enter_expression(expr, ctx);
}
```

字段名的 `x0` / `x1` / `x2` 前缀就是执行优先级：TypeScript → JSX → ES 各版本 → RegExp。源码里有明确注释「all callbacks must run in order」——顺序错了语义就错。

## 三者对比表

| 维度 | Rspack | Rolldown | Oxc |
| --- | --- | --- | --- |
| 层级 | bundler | bundler | compiler |
| 兼容目标 | Webpack | Rollup | Babel/SWC 能力 |
| 核心语言 | Rust | Rust | Rust |
| AST 来源 | SWC Next | Oxc parser | 自研 |
| 主要消费方 | Rsbuild | Vite 8 | Rolldown、Nuxt、oxlint |
| 插件模型 | Webpack 兼容 | Rollup 兼容 | crate API |
| 增量构建 | 支持 | ScanStage::Partial | —（无模块概念） |
| 独特优势 | Webpack 生态无痛迁移 | Rollup 语义 + Rust 速度 | 全链路编译工具集 |

## 一句话总结

- **Rspack**：Rust 写的 Webpack，让存量 Webpack 项目提速。
- **Rolldown**：Rust 写的 Rollup，让 Vite 拥有统一内核。
- **Oxc**：Rust 写的编译层工具箱，是 Rolldown 的底座，也能独立做 lint/format/transform。

三者不是替代关系，而是分别在「兼容谁」和「在哪一层」上做了不同选择。理解了这个，再看它们的源码就不会迷路。

## 本卷文章

1. 一张地图看清前端构建工具生态
2. 横评的八个维度
3. **Rust 内核三巨头**（本文）
4. **整机对比**：Vite 8、Rsbuild 2 与 Webpack 5
