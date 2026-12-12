---
title: 09 · Oxc 源码细读：parser、semantic、transformer 与 minifier
slug: 09-oxc-internals
num: "O2"
order: 31
summary: 沿真实源码走一遍 Oxc 的核心链路：Parser::parse 的单遍流程、Scoping 的索引化符号表、Traverse 的分发机制与 transform 顺序依赖。
digest: 这一篇不再讲概念，直接读源码。我们从 oxc_parser 的 parse() 入口出发，看它如何用 arena 和单遍扫描产出 AST；再进 oxc_semantic 看 Scoping 怎样用 ID 索引组织符号与引用；然后钻进 oxc_transformer，理解「一次遍历、多 transform 分发」的具体实现与顺序依赖；最后看 minifier 与 codegen 的职责。所有代码片段均对照 oxc 仓库 main 分支。
group: compiler
---

# 09 · Oxc 源码细读：parser、semantic、transformer 与 minifier

## 一、oxc_parser：从 parse() 到 ParserReturn

### 入口链路

公共入口非常薄：

```rust
#[inline]
pub fn parse(self) -> ParserReturn<'a> {
    let Self { allocator, source_text, source_type, options, config } = self;
    match ValidSource::from_str(source_text, source_type, allocator) {
        Ok(source) => Source::parse_valid_source(source, options, config),
        Err(error) => invalid_parser_return(error, source_type, allocator),
    }
}
```

它先校验源码有效性，成功交给 `parse_valid_source`，最终进入内部 `ParserImpl::parse_impl`：

```rust
fn parse_impl(source, options, config, brand_origin) -> ParserReturn<'a> {
    let mut parser = Self::new(source, options, config, brand_origin);
    let mut program = parser.parse_program();
    // ...
}
```

### parse_program：单遍扫描的骨架

```rust
fn parse_program(&mut self) -> Program<'a> {
    // Initialize by moving onto the first token.
    self.token = self.lexer.first_token();
    let hashbang = self.parse_hashbang();
    self.ctx |= Context::TopLevel;
    let (directives, statements) = self.parse_directives_and_statements(false);
    let span = Span::new(0, self.source_text.len() as u32);
    Program::new(span, self.source_type, self.source_text, [], hashbang,
                 directives, statements, &AstBuilder::new(self.allocator()))
}
```

几个细节：

- `self.token = self.lexer.first_token()` —— lexer 与 parser 共享同一个当前 token，同步推进。
- `Context::TopLevel` —— 用位标志记录解析上下文（是否允许 await、return、new.target 等）。
- comments 一开始传空数组 `[]`，在 `parse_impl` 末尾才从 lexer 的 `trivia_builder` 取回赋值。

### ParserReturn：一次解析的全部产出

```rust
#[non_exhaustive]
pub struct ParserReturn<'a> {
    pub program: Program<'a>,
    pub module_record: ModuleRecord<'a>,
    pub diagnostics: Diagnostics,
    pub irregular_whitespaces: Box<[Span]>,
    pub tokens: ArenaVec<'a, Token>,
    pub fatal_error: bool,
    pub is_flow_language: bool,
}
```

注意几个设计：

1. **即使有语法错误，AST 也是完整的**。注释说 `program` "will always contain a structurally valid AST, even if there are syntax errors"——只是可能语义无效。只有 fatal error 时 program 才为空。
2. **token 默认不收集**。结构体泛型默认是 `NoTokensParserConfig`，`tokens` 为空。需要时传 `TokensParserConfig` 才会收集。
3. **trivia 由 lexer 收集**。在 parse_impl 末尾：

```rust
program.comments = parser.lexer.trivia_builder.comments.take_vec(&parser.ast);
```

4. **节点 ID 有空洞**。注释说明：Program 是 0，其他 ID 按构造顺序分配，被丢弃的节点会留下空洞；semantic analysis 会用自己紧凑的 ID 替换它们。这又是一处 parser 与 semantic 职责分离的证据。

### unambiguous：唯一的「多次决策」例外

`SourceType::unambiguous()` 表示"先不确定是 script 还是 module"：

```rust
if source_type.is_unambiguous() {
    if module_record.has_module_syntax {
        program.source_type = source_type.with_module(true);
        errors.extend(parser.lexer.deferred_module_errors.drain(..)...);
    } else {
        program.source_type = source_type.with_script(true);
        errors.extend(parser.deferred_script_errors.into_iter()...);
    }
}
```

这里保存了两组"延迟错误"，解析后根据 module record 决定启用哪一组。测试里有个场景叫 `tokens_after_unambiguous_await_reparse`——`await /x/u; export {};` 这类代码需要对 token 做重解析合并，确保结果和明确 module 模式一致。这是单遍架构里为数不多的折中。

### parser 明确不做的

源码注释直接写明：

> Scope binding, symbol resolution and complicated syntax errors are not done in the parser, they are delegated to the semantic analyzer.

所以别在 parser 里找符号表——它不在这一层。

## 二、oxc_semantic：索引化的语义层

### Semantic 结构

```rust
#[derive(Default)]
pub struct Semantic<'a> {
    source_text: &'a str,
    source_type: SourceType,
    nodes: AstNodes<'a>,
    node_count: u32,
    scoping: Scoping,
    classes: ClassTable<'a>,
    comments: &'a [Comment],
    irregular_whitespaces: Box<[Span]>,
    #[cfg(feature = "jsdoc")]
    jsdoc: JSDocFinder<'a>,
    unused_labels: Vec,
    #[cfg(feature = "cfg")]
    cfg: Option,
}
```

通过 `SemanticBuilder` 构建：

```rust
let semantic = SemanticBuilder::new()
    .with_build_nodes(true)
    .build(allocator.alloc(parse.program));
let semantic = semantic.semantic;
```

builder 有几个关键开关：`with_build_nodes`（是否建 parent pointers）、`with_cfg`（是否建控制流图）、`new_compiler()`（编译器场景配置）。这些都是按需启用——不需要的能力不付成本。

### Scoping：符号表的核心

`Scoping` 管理四类 ID（都从 `oxc_syntax` re-export）：

| ID | 指向 |
| --- | --- |
| `ScopeId` | 作用域 |
| `SymbolId` | 符号 |
| `ReferenceId` | 引用 |
| `NodeId` | AST 节点 |

`Semantic` 提供的高级查询：

```rust
pub fn symbol_scope(&self, symbol_id: SymbolId) -> ScopeId
pub fn symbol_references(&self, id: SymbolId) -> impl Iterator + '_
pub fn symbol_declaration(&self, id: SymbolId) -> &AstNode<'a>
pub fn is_unresolved_reference(&self, node_id: NodeId) -> bool
```

这些底层都委托给 `Scoping`：`symbol_scope_id()`、`get_resolved_references()`、`symbol_declaration()`。

关联关系可以概括成：

```
ScopeId  → bindings: name → SymbolId
SymbolId → declaration NodeId
SymbolId → ScopeId
SymbolId → resolved ReferenceId list
Reference → node_id → AstNode → IdentifierReference
NodeId   → AstNode → parent pointers
```

### ReferenceFlags：读/写/读写

引用带标志位，区分读和写：

```rust
ReferenceFlags::read()        // b = a 中的 a
ReferenceFlags::write()       // a = 2 中的 a
ReferenceFlags::read_write()  // a += 5、a++ 中的 a
```

这对 lint 和 tree shaking 都很关键——判断一个变量是否被真正使用、是否是纯写入。

### 全局引用的判断

测试里有个很好的例子：

```rust
// Promise.resolve()
assert!(semantic.is_unresolved_reference(global_promise.id()));

// function f(Promise) { Promise.resolve(); }
assert!(!semantic.is_unresolved_reference(local_promise.id()));
```

同样是 `Promise`，有没有被局部绑定，判定完全不同。这是语义层相对 parser 的核心价值。

## 三、oxc_transformer：一次 walk，多 transform 分发

### 核心入口

```rust
pub fn build_with_scoping(
    mut self,
    scoping: Scoping,
    program: &mut Program<'a>,
) -> TransformerReturn
```

流程：

1. 处理 JSX pragma（扫描首条语句前的注释，如 `/** @jsx ... */`）。
2. 构造 `TransformerImpl`，里面按顺序列出所有 transform。
3. 创建可复用上下文，执行遍历：

```rust
let mut reusable_ctx = ReusableTraverseCtx::new(self.state, scoping, allocator);
traverse_mut_with_ctx(&mut transformer, program, &mut reusable_ctx);
let (mut state, scoping) = reusable_ctx.into_state_and_scoping();
```

### TransformerImpl：顺序是硬约束

```rust
struct TransformerImpl<'a> {
    // NOTE: all callbacks must run in order.
    x0_typescript: Option<TypeScript<'a>>,
    decorator: Decorator<'a>,
    plugins: Plugins<'a>,
    x1_jsx: Jsx<'a>,
    x2_es2026: ES2026<'a>,
    x2_es2022: ES2022<'a>,
    x2_es2021: ES2021,
    x2_es2020: ES2020<'a>,
    x2_es2019: ES2019,
    x2_es2018: ES2018<'a>,
    x2_es2017: ES2017<'a>,
    x2_es2016: ES2016<'a>,
    x3_es2015: ES2015<'a>,
    x4_regexp: RegExp,
    common: Common<'a>,
}
```

前缀即执行顺序：`x0` TypeScript → `x1` JSX → `x2` ES 各版本 → `x3` ES2015 → `x4` RegExp。

### 分发示例：enter_expression

```rust
fn enter_expression(&mut self, expr: &mut Expression<'a>, ctx: &mut TraverseCtx<'a>) {
    self.common.enter_expression(expr, ctx);
    if let Some(typescript) = self.x0_typescript.as_mut() {
        typescript.enter_expression(expr, ctx);
    }
    self.plugins.enter_expression(expr, ctx);
    self.x2_es2022.enter_expression(expr, ctx);
    self.x2_es2021.enter_expression(expr, ctx);
    self.x2_es2020.enter_expression(expr, ctx);
    self.x2_es2018.enter_expression(expr, ctx);
    self.x2_es2016.enter_expression(expr, ctx);
    self.x4_regexp.enter_expression(expr, ctx);
}
```

一次遍历，每到一种节点就把所有相关的 transform 按顺序调一遍。这比"每个 transform 跑一遍完整 AST"的缓存局部性更好。

### 一个顺序依赖的精彩例子：class 处理

```rust
fn enter_class(&mut self, class: &mut Class<'a>, ctx: &mut TraverseCtx<'a>) {
    // Record ownership before decorators or TypeScript rewrite the class.
    if self.x0_typescript.is_some() || matches!(ctx.state.class_transform, ...) {
        ctx.state.record_class_lowering(class);
    }
    self.decorator.enter_class(class, ctx);
    if let Some(typescript) = self.x0_typescript.as_mut() {
        typescript.enter_class(class, ctx);
    }
}

fn exit_class(&mut self, class: &mut Class<'a>, ctx: &mut TraverseCtx<'a>) {
    self.decorator.exit_class(class, ctx);
    // Legacy decorators have taken the decorators off the fields they lowered,
    // so TypeScript can now remove those fields if they have no initializer.
    if let Some(typescript) = self.x0_typescript.as_mut() {
        typescript.exit_class(class, ctx);
    }
    self.x2_es2022.exit_class(class, ctx);
    // decorator 有些语句要插到 class-properties 之后
    self.decorator.exit_class_at_end(class, ctx);
}
```

这段注释把顺序依赖讲透了：

1. 装饰器和 TS 改写前，先记录 class 归属。
2. legacy decorator 先摘掉 field 上的装饰器。
3. TypeScript 才能安全删除无初始化的字段。
4. ES2022 做 class properties lowering。
5. decorator 最后插入必须在 class-properties 之后的语句。

这解释了为什么 transform 顺序不能随意调整——它不是性能问题，而是语义正确性问题。

### 性能优化：exit 阶段的短路

```rust
fn exit_expression(&mut self, expr: &mut Expression<'a>, ctx: &mut TraverseCtx<'a>) {
    if matches!(expr,
        Expression::ArrowFunctionExpression(_) | Expression::AwaitExpression(_)
        | Expression::CallExpression(_) | Expression::ClassExpression(_)
        | Expression::FunctionExpression(_) | Expression::JSXElement(_)
        | Expression::JSXFragment(_) | Expression::YieldExpression(_)
    ) {
        self.exit_expression_impl(expr, ctx);
    }
}
```

注释说：

> The exit plugins only act on these expression kinds. Keep the no-op path in the walker.

把类型判断放在 inline 的入口里，绝大多数表达式走 no-op 快路径，避免进入 `#[inline(never)]` 的实际处理函数。这是典型的 hot path 优化。

### Transform 后的结果

```rust
pub struct TransformerReturn {
    pub diagnostics: Diagnostics,
    pub scoping: Scoping,   // 更新后的作用域
    pub helpers_used: FxHashMap,
}
```

`Scoping` 进出 traverse context，变换过程中新增/删除的符号会同步更新——保证后续 minifier 拿到的是最新的符号表。

## 四、minifier 与 codegen

### oxc_minifier / oxc_mangler

minifier 操作的是同一棵 AST（变换后、语义最新的 AST），做常量折叠、死代码消除、表达式简化等；mangler 负责标识符混淆。因为符号信息来自 `Scoping`，混淆时能正确处理作用域遮蔽和引用关系，不会把不同作用域的同名变量混在一起。

### oxc_codegen

`oxc_codegen` 把优化后的 AST 打印成代码字符串，同时生成 sourcemap。它要精确处理括号、优先级、ASI（自动分号插入）等细节，还要尽量让输出对 gzip 友好（这也是 esbuild 和 Rolldown 都强调的优化点）。

## 五、把链路连起来看 Rolldown 怎么用 Oxc

回到上层：Rolldown 的 `ScanStage` 在扫描模块时调用 Oxc parser 得到 AST，`LinkStage` 的副作用分析和 tree shaking 依赖 AST 与符号信息，转换阶段调用 Oxc transformer，生成阶段调用 Oxc minifier + codegen。可以说：

```
Rolldown 负责「模块之间」（resolve / link / chunk / 跨模块优化）
Oxc     负责「模块内部」（parse / semantic / transform / minify / codegen）
```

这个分工是理解两者关系的关键。

## 版本与源码依据

- 版本：`oxc-parser` 0.162.0，`oxc_semantic` / `oxc_transformer` 同仓库 main 分支
- 关键文件：`crates/oxc_parser/src/lib.rs`、`crates/oxc_semantic/src/lib.rs`、`crates/oxc_transformer/src/lib.rs`
- crate 目录：`crates/`（40+ 子目录）

## 本系列

- **O1 · Oxc 架构全景**
- **O2 · Oxc 源码细读**（本文）
