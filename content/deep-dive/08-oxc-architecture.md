---
title: 08 · Oxc：Rust 编译工具箱的架构全景
slug: 08-oxc-architecture
num: "O1"
order: 30
summary: Oxc 不是打包器，而是一组可组合的 Rust crate：parser、semantic、transformer、minifier、codegen 各司其职，是 Rolldown 与 Vite 8 的编译底座。
digest: 要理解 2026 年的前端工具链，绕不开 Oxc。它是 VoidZero「统一高性能工具链」愿景的底座，也是 Rolldown 的 parser / transformer / minifier。本文以 oxc-parser 0.162.0 为准，从 40+ 个 crate 中理出主线，讲清 Oxc 到底是做什么的、核心 crate 如何分层、arena 分配与索引化符号表为什么是性能关键，以及它与 Babel、SWC 的定位差异。下一篇再逐层钻进源码。
demo: demos/14-oxc-lab.html
demoTitle: Oxc 编译流水线实验室：六步与 transform 分发
group: compiler
---

# 08 · Oxc：Rust 编译工具箱的架构全景

## 先纠正一个定位问题

Oxc 的全名是 **Oxidation Compiler**（oxidation 是「氧化」，呼应 Rust）。官方 README 的第一句话是：

> Oxc is a collection of high-performance tools for JavaScript and TypeScript written in Rust.

关键词是 **a collection of tools**——它是一组工具的集合，不是一个打包器，也不是一个像 Vite 那样的整机。

它的官方定位分两组：

- **直接使用**：Oxlint（lint）、Oxfmt（format）
- **作为构建基石**：Parser、Transformer、Minifier、Resolver

而它最重要的「岗位」，是成为 **Rolldown 的 parser / transformer / minifier**，进而成为 Vite 8 的编译底座。README 明确写着：

> It powers Rolldown (Vite's bundler) and enables the next generation of ultra-fast development tools.

## 一张 crate 地图

Oxc 仓库的 `crates/` 目录有 40+ 个子目录。全部列出来会淹没有效信息，先按职责分组抓主线：

| 职责 | 核心 crate | 作用 |
| --- | --- | --- |
| 词法 / 语法 | `oxc_lexer`、`oxc_parser` | token 化、生成 AST |
| AST 基础 | `oxc_ast`、`oxc_allocator`、`oxc_span`、`oxc_syntax` | AST 定义、arena 分配、跨度与语法常量 |
| 语义 | `oxc_semantic`、`oxc_cfg` | 作用域/符号/引用、控制流图 |
| 遍历 | `oxc_traverse`、`oxc_ast_visit` | AST 遍历与变换框架 |
| 转换 | `oxc_transformer`、`oxc_transformer_plugins`、`oxc_isolated_declarations` | 语法降级、d.ts 生成 |
| 优化 | `oxc_minifier`、`oxc_mangler` | 压缩、标识符混淆 |
| 生成 | `oxc_codegen`、`oxc_estree` | 代码生成、ESTree 兼容 |
| 工具 | `oxc_linter`、`oxc_formatter*`、`oxc_resolver` | lint、格式化、模块解析 |

完整目录里还有 `oxc_ecmascript`、`oxc_regular_expression`、`oxc_jsdoc`、`oxc_language_server`、`oxc_react_compiler`、`oxc_relay` 等，覆盖更专门的场景。

## 编译流水线：从源码到优化后的代码

把主线 crate 串起来，是一条典型的编译流水线：

```
source_text
   │
   ▼
oxc_lexer ────────► tokens + trivia(comments)
   │
   ▼
oxc_parser ───────► Program (AST) + ModuleRecord + diagnostics
   │
   ▼
oxc_semantic ─────► Scoping(scopes/symbols/refs) + AstNodes(parent) + CFG
   │
   ▼
oxc_transformer ──► 变换后的 AST（TS/JSX/ES 降级）
   │
   ▼
oxc_minifier ─────► 优化后的 AST（压缩/混淆）
   │
   ▼
oxc_codegen ──────► 代码字符串 + sourcemap
```

关键点：**这条链路里的每一步都在操作同一套 AST**，而这棵 AST 从创建到销毁都活在 arena 里。这正是 Oxc 快的结构性原因。

## 性能来源一：arena 分配

`oxc_parser::Parser` 的构造函数第一个参数就是 allocator：

```rust
pub fn new(
    allocator: &'a Allocator,
    source_text: &'a str,
    source_type: SourceType,
) -> Self
```

源码注释写得很直白：

> AST is allocated in a memory arena (oxc_allocator) for fast AST drop

arena（竞技场）分配的核心思想是：

1. 一次性向系统申请一大块内存。
2. 所有 AST 节点在这块内存里按序分配，几乎无碎片。
3. 销毁时整块释放，不逐个 drop 节点。

这对 AST 这种「海量小对象、生命周期一致」的数据结构极为契合。相比之下，Babel 的节点是分散在堆上的普通 JS 对象，分配和 GC 成本都高得多。

**源码不复制**是另一个关键设计。注释说：

> `source_text` is parsed in place. It is not copied into allocator. `Program::source_text` and strings in the AST refer to `source_text` itself.

也就是说 AST 里的标识符、字符串字面量都是指向原源码的切片（`&str`），不是复制出来的新字符串。Span 用 `u32` 存偏移（源码上限 4GiB），整个结构非常紧凑。

## 性能来源二：索引化的符号表

parser 不做语义分析——这是明确的职责划分。scope binding 和符号解析交给 `oxc_semantic`。

`Semantic` 结构持有的核心字段：

```rust
pub struct Semantic<'a> {
    nodes: AstNodes<'a>,      // parent pointers
    scoping: Scoping,         // scopes / symbols / references
    classes: ClassTable<'a>,
    cfg: Option<ControlFlowGraph>,
    // ...
}
```

`Scoping` 用一组轻量 ID 把符号表组织成平铺的向量：

- `ScopeId` → 作用域
- `SymbolId` → 符号
- `ReferenceId` → 引用
- `NodeId` → AST 节点

`Reference` 通过 `node_id` 关联回 AST，`Scoping` 提供 `symbol_scope_id()`、`get_resolved_references()`、`symbol_declaration()` 等 O(1) 查询。这跟 Babel 用 JS 对象互相引用完全不同——**索引化**是 Rust 侧性能和内存友好的关键。

`oxc_semantic` 还提供可选的 parent pointers（`with_build_nodes(true)`）和控制流图（`with_cfg`），让上层工具能按需取用，不为不需要的能力付费。

## 性能来源三：单遍解析 + 一次遍历多变换

### Parser 是单遍的

Oxc parser 的 `parse_program()` 里，lexer 与 parser 同步推进：

```rust
self.token = self.lexer.first_token();
let hashbang = self.parse_hashbang();
self.ctx |= Context::TopLevel;
let (directives, statements) = self.parse_directives_and_statements(false);
```

一次前向扫描同时产出 AST、token（按需收集）、comments（`trivia_builder`）、module record 和 diagnostics。默认配置下 token 都不收集（`NoTokensParserConfig`），进一步省开销。

只有 `unambiguous` 源文件（同时可能是 script 或 module）会做少量延迟决策和 token 重解析——这是必要的例外。

### Transformer 是一次 walk 分发多个 transform

这是架构上很巧的一点。Oxc transformer **不是**对整棵 AST 跑多个完整 pass，而是实现 `oxc_traverse::Traverse`，在一次遍历中把每个节点分发给按固定顺序排列的 transform：

```rust
fn enter_expression(&mut self, expr: &mut Expression<'a>, ctx: &mut TraverseCtx<'a>) {
    self.common.enter_expression(expr, ctx);
    if let Some(ts) = self.x0_typescript.as_mut() { ts.enter_expression(expr, ctx); }
    self.plugins.enter_expression(expr, ctx);
    self.x2_es2022.enter_expression(expr, ctx);
    self.x2_es2021.enter_expression(expr, ctx);
    // ...
}
```

字段名前缀 `x0` / `x1` / `x2` 表示优先级：TypeScript → JSX → ES 各版本 → RegExp。源码里有硬约束注释：

> all callbacks must run in order. Keep TransformOptions field order and docs in sync with this order.

顺序错了语义就错——比如装饰器和 class properties 的处理顺序，直接影响最终代码。

## 与 Babel、SWC 的定位对比

| 维度 | Oxc | Babel | SWC |
| --- | --- | --- | --- |
| 语言 | Rust | JavaScript | Rust |
| 形态 | 工具箱（多 crate） | 单一工具 + 插件生态 | 编译器 + 库 |
| AST 内存 | arena + 索引化符号 | 堆对象 + 对象引用 | Rust 结构 |
| 生态位 | Rolldown/Vite 底座 | 生态最大、插件最全 | Rspack/Next.js 使用 |
| 主要优势 | 全链路、性能、可组合 | 生态与灵活性 | 转换性能、成熟 |

三者不是简单的替代关系。Babel 的插件生态仍是最大的；SWC 在 Next.js、Rspack 里用得很广；Oxc 的优势在于**从 parser 到 codegen 全覆盖，且为组合使用而设计**。

## 谁在用 Oxc

README 列出的使用者：

- **Rolldown**：用 Oxc 做 parse、transform、minify
- **Nuxt**：用 Oxc 做解析
- **oxlint**：独立的 lint 工具（Preact、Shopify、字节、Shopee 等在用）
- **Nova / swc-node / knip**：用 `oxc_resolver` 做模块解析

## 版本与兼容性

本文依据的版本：

- `oxc-parser` **0.162.0**（Node API，NAPI 绑定，支持 WASM 回退）
- Rolldown 1.5.0 的 devDependency 里锁定了 `oxc-parser = 0.162.0`
- Node 要求：`^20.19.0 || >=22.12.0`

Oxc 的 AST 目标是 **ESTree 兼容**（有 `oxc_estree` crate），这也是它能被 Rollup 4、Rolldown 等工具消费的前提。

## 下一篇

本篇建立了 Oxc 的架构地图。下一篇《Oxc 源码细读》会逐层钻进真实源码：

- `oxc_parser`：`Parser::parse()` 的完整流程、`ParserReturn` 结构、trivia 与 module record 如何产出
- `oxc_semantic`：`SemanticBuilder` 如何构建作用域表、ReferenceFlags 如何标记读写
- `oxc_transformer`：`Traverse` 回调的分发机制、transform 顺序依赖
- `oxc_minifier`：压缩策略与 mangler
- `oxc_codegen`：代码生成与 sourcemap

## 本系列

- **O1 · Oxc 架构全景**（本文）
- **O2 · Oxc 源码细读**：parser → semantic → transformer → minifier → codegen
