---
title: 04 · AST 与编译层：parser、transformer、minifier
slug: 04-ast-and-compilation
order: 4
summary: 讲清 AST 在构建体系中的位置：谁解析、谁遍历、谁生成代码，以及为什么整机层通常不直接碰语法树。
digest: AST 是编译层的核心，但不是整机层的核心。理解 parse → traverse → transform → generate 这条流水线，就能判断哪些需求该写插件、哪些需求该下沉到 Oxc / SWC / Babel 层。
---

# 04 · AST 与编译层：parser、transformer、minifier

## 什么是 AST

AST（Abstract Syntax Tree，抽象语法树）是源码的结构化表示：

```js
const a = 1 + 2
```

会被解析成类似：

```text
VariableDeclaration
└─ VariableDeclarator a
   └─ BinaryExpression +
      ├─ NumericLiteral 1
      └─ NumericLiteral 2
```

有了结构，工具才能可靠地做：

- 语法降级（TS → JS，JSX → JS）
- 代码转换（装饰器、按路径自动导入）
- 静态分析（Tree Shaking、副作用判断）
- 压缩（重命名、常量折叠、死代码消除）

## 编译层的四步流水线

几乎所有编译器都遵循：

```text
parse → traverse → transform → generate
```

| 步骤 | 做什么 | 代表 |
| --- | --- | --- |
| parse | 字符流 → AST | Oxc parser、SWC parser、Babel parser |
| traverse | 遍历节点，收集信息 | visitor 模式 |
| transform | 改写节点 | Babel plugin、SWC transform、Oxc transformer |
| generate | AST → 代码字符串 | codegen、minifier |

以 TypeScript 转换为例：

```text
const a: number = 1
  → parse → TypeAnnotation 节点
  → transform → 移除类型节点
  → generate → const a = 1
```

## JS 生态里的几套 AST 实现

| 工具 | 语言 | AST 形态 | 生态位 |
| --- | --- | --- | --- |
| Babel | JavaScript | Babel AST（ESTree 派生） | 插件最灵活，速度相对慢 |
| SWC | Rust | SWC AST | Rspack 默认转换器 |
| SWC Next | Rust | 扁平 ESTree 风格 AST | Rspack 2.3 起接入 |
| Oxc | Rust | 自有 AST + semantic | Vite 8 / Rolldown 底层 |

几点值得注意：

- Babel 的强项是**用户插件**：写 visitor 改节点非常方便
- SWC / Oxc 的强项是**速度**：解析与转换在 Rust 侧完成
- SWC Next 采用扁平化 ESTree AST，目标是让 JS 也能高效写 transform 插件
- Oxc 不只是 parser，它还有语义分析、transformer、minifier

**深挖卷会讲透**：Oxc 的 parser 如何组织 token 与 trivia、semantic 如何构建符号表与作用域、transformer 如何做语法降级、minifier 如何做压缩；Rolldown 如何复用 Oxc 完成解析与代码生成。

## CSS 也有 AST

CSS 不是字符串拼接，也有完整语法树：

```css
.btn { width: 16px; }
```

在 PostCSS 里是：

```text
Root
└─ Rule selector=".btn"
   └─ Declaration prop="width"
      └─ Value "16px"
```

对应工具：

- **PostCSS**：JavaScript 实现，插件生态成熟
- **Lightning CSS**：Rust 实现，负责降级、压缩、CSS Modules 等

在 Rsbuild 里，`tools.postcss` 是可写 visitor 的入口；`builtin:lightningcss-loader` 则在 Rust 侧完成高性能处理。

## 谁真的在碰 AST

把构建体系三层重新拿出来：

```text
整机层   Vite / Rsbuild / Webpack   → 主要操作配置对象
  ↓
内核层   Rollup / Rspack / Rolldown → 操作模块图与 chunk
  ↓
编译层   Oxc / SWC / Babel / PostCSS → 操作 AST
```

结论：

- **整机层插件**（`modifyBundlerChain`、`vite.config.ts` 插件）多数在改配置对象或模块加载行为
- **内核层插件**（Rollup `transform`、Rspack loader）开始接近源码，但未必直接暴露 AST
- **编译层插件**（Babel plugin、PostCSS plugin）才真正拿到 AST

一个常见误区是用正则改源码。正则无法理解嵌套结构、字符串边界、注释和类型语法，容易出错。该写 AST visitor 的地方，就写 visitor。

## AST 与模块图的分工

两个阶段不要混淆：

| 阶段 | 处理对象 | 典型问题 |
| --- | --- | --- |
| 编译层 | 单个文件的语法结构 | TS 类型擦除、JSX 转换、语法降级 |
| 内核层 | 多个文件构成的模块图 | 依赖解析、Tree Shaking、分包 |

例如：

- 把 `import { Button } from '@/components'` 里的 `@/` 换成真实路径：通常在 resolver / 编译插件层
- 判断 `Button` 有没有被使用：模块图 + 静态分析层
- 把 `const a: number = 1` 的 `: number` 去掉：AST 转换层

## 为什么整机层不自己解析 AST

原因很实际：

1. **重复劳动**：每个整机都写 parser 没有意义
2. **性能**：Rust 解析器比 JS 快得多
3. **一致性**：dev 和 build 必须用同一套解析结果
4. **生态**：Babel / PostCSS 插件生态已经足够丰富

所以整机层的职责是**把正确的参数传给编译层**，而不是自己重写编译器。

## 小结

- AST 是编译层的对象，不是整机层的主要对象
- 流水线固定：parse → traverse → transform → generate
- 想改 JS 语法树：Babel / SWC / Oxc；想改 CSS：PostCSS / Lightning CSS
- 正则替换不是 AST 分析的替代品
- 深挖卷会把 Oxc、SWC Next、Rolldown 的源码架构逐层拆开

已经在深挖卷里的《Rsbuild 与 AST：语法树到底发生在哪一层》可以作为本文的具体案例继续阅读。
