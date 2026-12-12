---
title: 01 · 一张地图看清前端构建工具生态
slug: 01-tool-map
num: "C1"
order: 1
summary: 把 Vite、Rsbuild、Webpack、Rollup、esbuild、Rspack、Rolldown、Oxc 放进同一张三层地图，理顺谁基于谁、谁替代谁。
digest: 面对一大堆名字相近的工具，最容易犯的错是把它们当成同一类东西互相比较。本文先给出 compiler / bundler / build tool 的三层模型，再把八个代表工具逐一落位，讲清依赖与替代关系，并纠正几个最常见的误解——比如「Vite 用了 Rsbuild」「powered by Rspack 就是基于 Rsbuild」。这是后面所有横评与源码深挖的坐标系。
demo: demos/13-comparison-lab.html
demoTitle: 工具地图与八维评分交互实验室
---

# 01 · 一张地图看清前端构建工具生态

## 为什么需要先画地图

前端构建领域的名字实在太容易混淆了：esbuild、Rollup、Vite、Webpack、Rspack、Rsbuild、Rolldown、Oxc、Rslib、Rspress……它们经常被放在同一句话里讨论，但**并不处在同一个抽象层**。

把这批工具直接两两对比，就像拿「发动机」「整车」「4S 店」比谁更快——问题本身就问错了。真正有效的做法是先分层，再在层内比较。

## 三层模型：compiler、bundler、build tool

先看一张分层图（从下往上，越往上越靠近使用者）：

```
┌─────────────────────────────────────────────────────┐
│  整机 / Build Tool  ——  面向用户，管开发体验与流程      │
│  Vite · Rsbuild · Webpack · Rspress · Rslib          │
├─────────────────────────────────────────────────────┤
│  内核 / Bundler  ——  真正做打包、拆分、代码生成        │
│  Rollup · esbuild · Rspack · Rolldown                │
├─────────────────────────────────────────────────────┤
│  编译层 / Compiler  ——  解析源码、AST、转换、压缩       │
│  Oxc · SWC · Babel · Lightning CSS · PostCSS         │
└─────────────────────────────────────────────────────┘
```

三层的职责边界：

| 层 | 输入 | 输出 | 关心什么 | 代表 |
| --- | --- | --- | --- | --- |
| **编译层** | 单个源文件字符串 | AST / 转换后的代码 | 语法、作用域、语法降级、压缩 | Oxc、SWC、Babel |
| **内核层** | 模块图入口 | chunk / bundle | 依赖解析、Tree Shaking、分包、hash | Rollup、esbuild、Rspack、Rolldown |
| **整机层** | 项目配置 | dev server + 生产产物 | 开发体验、插件生态、配置体系、HMR | Vite、Rsbuild、Webpack |

一个关键判断：**上层可以调用下层，下层通常不知道上层存在**。Vite 调用 Rolldown，但 Rolldown 不依赖 Vite；Rsbuild 调用 Rspack，但 Rspack 不依赖 Rsbuild。

## 八个工具逐一落位

### 编译层

**Oxc** —— Rust 写的高性能 JS/TS 工具集合，属于 VoidZero 的统一工具链愿景。它不是一个 bundler，而是一组可组合的 crate：`oxc_parser`（解析）、`oxc_semantic`（作用域/引用分析）、`oxc_transformer`（语法降级）、`oxc_minifier`（压缩）、`oxc_codegen`（生成）、`oxc_linter`、`oxc_formatter`。它同时是 Rolldown 的 parser / transformer / minifier，也被 Nuxt 用于解析。当前 `oxc-parser` 版本是 **0.162.0**。

### 内核层

**esbuild** — Go 写的 "extremely fast bundler"，内置 transform / bundle / minify。它不是完整构建工具（只有很轻的 `serve` / `watch`），通常被上层当内核调用。Vite 7 及以前用它做依赖预构建与 TS/JSX 转换。

**Rollup** — JS 写的 bundler，插件 API 优雅、Tree Shaking 精准，长期是库打包的事实标准，也是 Vite 7 及以前的生产内核。Rollup 4 有个关键变化：parser 换成 Rust native（`oxc` 系），运行时依赖只剩 `@types/estree`。

**Rspack** — 字节 web-infra-dev 团队用 Rust 写的 bundler，核心目标是**兼容 Webpack 生态**（loader / plugin / 配置尽量对齐），性能大幅提升。它处在内核层。

**Rolldown** — VoidZero 的 Rust bundler，主打**兼容 Rollup API**，是 Vite 8 的统一内核。当前版本 **1.5.0**。它把模块加载、链接、代码生成都放进 Rust，底层复用 Oxc。

### 整机层

**Webpack** — 元老级整机，配置最灵活、生态最庞大，也最复杂。当前 **5.113.0**。它的 compiler / compilation / Tapable 模型是很多后来者的参照系。

**Vite** — 开发体验优先的整机。Vite 8（当前 **8.4.2**）完成了一次历史性迁移：把过去的 esbuild + Rollup 双内核合并成 Rolldown 单内核，esbuild 退为可选 peer。

**Rsbuild** — 字节 web-infra-dev 基于 Rspack 封装的整机，提供开箱即用的配置、插件系统与 dev server。它**不是** Rspack 的别名，而是站在 Rspack 肩膀上的上层工具。当前 `@rsbuild/core` **2.3.10**。

## 依赖关系：谁基于谁

把上面这些点连成线，依赖关系是这样的：

```
Webpack ──────────────┐
                      │ (生态兼容)
Rspack ◄── Rsbuild ───┤
                      │
Rollup ──► Rolldown ◄─┤
   │           │      │
   │           ▼      │
   │         Vite 8 ──┘
   │
Vite 7 (Rollup + esbuild)

Oxc ──► Rolldown ──► Vite 8   (parser / transform / minify)
```

几条必须记牢的线：

- **Rsbuild 基于 Rspack**：Rsbuild 是整机，Rspack 是它的内核。
- **Vite 8 基于 Rolldown**：Rolldown 统一了 Vite 的 dev 预构建与生产打包。
- **Rolldown 基于 Oxc**：Oxc 提供 parser、transformer、minifier。
- **Rollup 4 也用 Rust parser**：但它是独立演进，跟 Rolldown 不是同一套代码。
- **Rspack 与 Webpack 是兼容关系**：Rspack 努力对齐 Webpack 的 loader/plugin API，而非依赖 Webpack 运行。

## 三个最常见的误解

### 误解一：「Vite 用了 Rsbuild」

没有。Vite 与 Rsbuild 是**同层整机**，是竞品/替代关系。Vite 8 的内核是 Rolldown，Vite 7 及以前是 Rollup + esbuild，两条链里都没有 Rsbuild。你在一个项目里同时看到两者，通常是项目自己引入了两套构建链（例如 Vant CLI：组件库用 Vite、文档站用 Rsbuild），不是 Vite 调用了 Rsbuild。

### 误解二：「powered by Rspack 就是基于 Rsbuild」

反了。Rsbuild 才是基于 Rspack 的那一个。很多项目写着 "powered by Rspack"（如 Rsdoctor、Re.Pack），只是用了 Rspack 这个内核，跟 Rsbuild 无关。Rspack 是 bundler，Rsbuild 是构建工具，这是两个层级。

### 误解三：「Oxc 是一个打包工具」

不是。Oxc 是**编译层工具集合**，没有 bundler 能力。它需要 Rolldown 这样的内核把模块拼起来。把它和 Vite/Rsbuild 放在一起比「谁打包快」，同样是错误的层级比较。

## 用一句话记住每个工具

| 工具 | 一句话定位 |
| --- | --- |
| Oxc | Rust 写的 JS/TS 编译工具箱（解析/转换/压缩/lint/format） |
| esbuild | Go 写的快bundler + transformer，常被当内核 |
| Rollup | JS 写的库打包之王，插件 API 优雅，Vite 7 的生产内核 |
| Rspack | Rust 写的 Webpack 兼容内核 |
| Rolldown | Rust 写的 Rollup 兼容内核，Vite 8 的统一内核 |
| Vite | 开发体验优先的整机，8 起统一到 Rolldown |
| Rsbuild | 基于 Rspack 的开箱即用整机 |
| Webpack | 生态最庞大的元老整机，兼容性的参照系 |

## 怎么读接下来的内容

理解了这个三层地图，后面两类文章就有了坐标系：

- **横向对比**（本卷后续）：在每一层内部建立比较维度，回答「什么时候选谁」。
- **源码深挖**（下一卷）：逐层钻进去——esbuild / Rollup / Vite 讲整机与内核的协作，Oxc 讲编译层，Rolldown 讲新内核，Webpack 讲兼容参照系。

配套的交互 Demo 可以让你把八个工具拖进这张地图，实时看到它们的层级、依赖与替代关系。

## 本卷文章

1. **一张地图看清前端构建工具生态**（本文）
2. **横评的八个维度**：怎么选适合自己的工具
3. **Rust 内核三巨头**：Rspack、Rolldown、Oxc 的架构对比
4. **整机对比**：Vite 8、Rsbuild 2 与 Webpack 5
