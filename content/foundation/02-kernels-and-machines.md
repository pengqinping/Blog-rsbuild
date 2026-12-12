---
title: 02 · 内核与整机：bundler、build tool、compiler 的分层
slug: 02-kernels-and-machines
order: 2
summary: 把 esbuild、Rollup、Rspack、Rolldown、Oxc、Vite、Rsbuild、Webpack 放到同一张分层图里，讲清谁调用谁。
digest: 很多争论源于把不同层的工具放在一起比较。esbuild 是内核，Vite 是整机；Rspack 是内核，Rsbuild 是整机；Oxc 更底层，是编译器和解析器。厘清层级后，工具关系会突然变得简单。
demo: demos/09-tool-layers.html
demoTitle: 工具层级定位器：把工具放回正确的层
---

# 02 · 内核与整机：bundler、build tool、compiler 的分层

## 为什么一定要分层

经常看到这类问题：

- 「Vite 和 esbuild 选哪个？」
- 「Rsbuild 是不是 Rspack 的别名？」
- 「Rolldown 要取代 Vite 吗？」

这些问题之所以难回答，是因为把不同层的东西放在了同一个维度比较。就像拿「发动机」和「整车」比谁更快——没有意义。

构建体系可以分成三层：

```text
整机层   Vite / Rsbuild / Webpack / CRA / Vue CLI
           ↓ 调用
内核层   Rollup / esbuild / Rspack / Rolldown
           ↓ 调用
编译层   Oxc / SWC / Babel / PostCSS / Lightning CSS
```

## 第三层：编译器 / 解析器

这一层最接近源码，负责把字符流变成结构，再做转换。

| 工具 | 语言 | 主要职责 |
| --- | --- | --- |
| Oxc | Rust | JS/TS parser、语义分析、transform、minifier |
| SWC | Rust | JS/TS 解析与转换，Rspack 默认使用 |
| Babel | JavaScript | JS AST 转换，插件生态最丰富 |
| PostCSS | JavaScript | CSS AST 转换 |
| Lightning CSS | Rust | CSS 解析、降级、压缩 |

它们通常不关心「入口在哪」「chunk 怎么切」，只关心「把这段代码变成另一段代码」。

**源码架构预告**：深挖卷会拆 Oxc 的 `parser → semantic → transformer → minifier` 流水线，以及 SWC Next 的扁平 ESTree AST 设计。那一层才是真正「碰 AST」的地方。

## 第二层：Bundler 内核

这一层负责把模块组织起来，处理依赖图、打包、分包、输出。

| 工具 | 语言 | 特点 |
| --- | --- | --- |
| Rollup | JavaScript | 插件 API 优雅，Tree Shaking 强，Vite 旧版生产构建用它 |
| esbuild | Go | 极快，内置 TS/JSX/CSS 转换与压缩，API 简单 |
| Rspack | Rust | 兼容 Webpack 生态，内置 SWC 与 Lightning CSS |
| Rolldown | Rust | Vite 8 的统一 bundler，兼容 Rollup/Vite 插件 API，底层用 Oxc |

注意 **esbuild 特殊**：它既是内核，又自带编译能力（TS/JSX/CSS 转换、minify），所以它比 Rollup 更"一体化"，但仍然不是整机。

**源码架构预告**：Rspack 的 `rspack_core` crate、Rolldown 的 module loader / linker / codegen 会在深挖卷逐层拆开。

## 第一层：整机（Build tool）

这一层把内核、编译能力、开发服务器、配置体系、插件生态封装成开箱即用的产品。

| 工具 | 底层内核 | 定位 |
| --- | --- | --- |
| Vite 8 | Rolldown + Oxc | 前端开发体验优先的构建工具 |
| Vite 7 及以前 | esbuild + Rollup | 双内核：dev 用 esbuild，build 用 Rollup |
| Rsbuild 2 | Rspack + SWC Next | 开箱即用、兼容 Webpack 生态的构建工具 |
| Webpack | 自身即内核 | 老牌整机，生态最大 |

整机之间才是可以正面比较的对象：**Vite vs Rsbuild vs Webpack**，而不是 Vite vs esbuild。

## 三层之间怎么调用

以 Rsbuild 为例：

```text
rsbuild build
  → createRsbuild() 读配置、跑 hooks
  → generateRspackConfig() 生成 Rspack 配置
  → rspack.build()
      → builtin:swc-loader 转换 TS/JSX
      → builtin:lightningcss-loader 处理 CSS
      → rspack_core 打包输出
```

以 Vite 8 为例：

```text
vite build
  → 读 vite.config.ts
  → Rolldown 统一打包
      → Oxc 解析与转换
      → Oxc minifier 压缩
      → codegen 输出
```

两者结构很像：**整机负责编排，内核负责打包，编译层负责语法。**

## 一个实用的判断方法

拿到一个工具，问三个问题：

1. 它有没有自己的 dev server 和配置文件体系？→ 整机层
2. 它的核心是不是「输入模块图，输出 chunk」？→ 内核层
3. 它是不是把源码变成 AST 再变回去？→ 编译层

按这个标准：

- `vite`：整机
- `rolldown`：内核
- `oxc`：编译层
- `rsbuild`：整机
- `rspack`：内核
- `esbuild`：内核 + 部分编译能力
- `postcss`：编译层（CSS）

## 为什么 Vite 换内核不改配置

Vite 8 从 esbuild + Rollup 换成 Rolldown + Oxc，但用户配置基本不变。原因就是**整机层和内核层之间有适配层**：

- 插件 API 保持 Rollup 风格，Rolldown 兼容它
- Vite 自己的配置字段是整机层的契约
- 内核替换发生在适配层以下

这也是分层最大的价值：**上层稳定，下层可替换。**

## 小结

- 不同层的工具不该直接比较
- 记住一条链：整机 → 内核 → 编译层
- esbuild 是「带编译能力的内核」，不是整机
- Vite 8 之所以能平滑换内核，是因为分层和适配层做得好

配套 Demo 可以输入任意工具名，立刻看到它被放到哪一层、调用谁、被谁调用。
