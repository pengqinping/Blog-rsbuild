---
title: 01 · 认识 Rsbuild：它到底解决了什么问题
slug: 01-what-is-rsbuild
num: "R1"
order: 11
level: 基础
summary: 从 Rspack 到 Rstack，理解 Rsbuild 的定位、能力边界与适用场景。
digest: Rsbuild 是基于 Rspack 的现代构建工具。它把底层 bundler 的复杂度封装成语义化配置，同时保留插件系统的扩展性。读完这篇你会知道它和 Vite、webpack、CRA 的区别，以及什么时候该选它。
group: build-tool
---

# 01 · 认识 Rsbuild：它到底解决了什么问题

## 一句话定位

Rsbuild 是**基于 Rspack 的 Web 构建工具**：提供开发服务器、命令行、合理的默认配置和插件系统，让你开箱即用地构建前端应用。

它位于 Rstack 工具链的中层：

| 层次 | 工具 | 职责 |
| --- | --- | --- |
| 底层打包器 | Rspack | Rust 实现的 bundler，负责模块解析、依赖图、产物生成 |
| 构建工具 | **Rsbuild** | 封装 Rspack，提供配置、插件、dev server、CLI |
| 上层框架工具 | Rslib / Rspress / Rsdoctor | 库构建、静态站点、构建分析 |

`@rsbuild/core` 的 `package.json` 里只有一个运行时核心依赖：`@rspack/core`。这说明 Rsbuild 自身并不实现打包算法，它做的是**配置编排与生命周期管理**。

> 教程基准：`@rsbuild/core` 2.3.10，要求 Node.js `^20.19.0 || >=22.12.0`。

## 为什么会出现 Rsbuild

使用原生 Rspack 或 webpack 时，一个能跑的项目通常需要自己拼装：

- loader：处理 TS/JSX、CSS、图片、字体；
- plugin：生成 HTML、压缩、Source Map、资源内联；
- 配置：devtool、target、browserslist、dev server、HMR；
- 还要保证开发环境与生产环境行为一致。

Rsbuild 把这些工作做成**默认配置 + 内置插件**。例如源码中 `createRsbuild.ts` 的 `applyDefaultPlugins` 一次性注册了三十多个内置插件：

```ts
function applyDefaultPlugins(pluginManager, context) {
  pluginManager.addPlugins([
    pluginBasic(),
    pluginEntry(),
    pluginSourceMap(),
    pluginCache(),
    pluginTarget(),
    pluginOutput(),
    pluginResolve(),
    pluginFileSize(context),
    pluginCleanOutput(),
    pluginAsset(),
    pluginHtml(context),
    pluginDefine(),
    pluginCss(),
    pluginMinimize(),
    pluginSwc(),
    pluginSplitChunks(),
    pluginServer(),
    // ...还有更多
  ]);
}
```

所以你写五行配置就能得到完整能力，而需要定制时又可以通过插件修改内部生成的 Rspack 配置。

## 核心特性

### 1. 语义化配置

你写的是 `source.entry`、`output.minify`、`html.title`、`server.proxy` 这类**面向意图**的配置，而不是直接操作 `module.rules` 与 `optimization`。

```ts
export default {
  source: { entry: { main: './src/index.ts' } },
  output: { distPath: { root: 'dist' }, minify: true },
  html: { title: '我的应用' },
};
```

这些配置最终会被转换成 Rspack 的 `entry`、`output`、`module.rules`、`plugins`。转换链路会在源码解析篇详细展开。

### 2. 开发/生产一致性

Rsbuild 在开发和生产环境都使用 Rspack 打包，不像 Vite 开发期用原生 ESM、生产期用 Rollup。好处是**你在开发时看到的就是接近产物的行为**，少见「本地好好的，线上炸了」。

### 3. 生态兼容

- 兼容大多数 webpack 插件；
- 兼容所有 Rspack 插件；
- 通过官方插件支持 React、Vue、Preact、Svelte、Solid；
- 也支持 Sass、Less、Tailwind CSS、Babel、ESLint、类型检查等。

### 4. 性能

底层 Rspack 是 Rust 实现，配合 SWC 做转译、Lightning CSS 做样式处理。官方 benchmark 中，大型 React 项目的冷启动、构建与 HMR 都明显快于基于 JS 的 bundler。

### 5. 多环境与微前端

`environments` 允许一次构建产出多份配置（比如 web 与 SSR node 产物）；Rsbuild 团队与 Module Federation 团队协作，提供一等公民支持。

## 和 Vite / webpack / CRA 怎么选

| 维度 | Rsbuild | Vite | webpack | CRA / Vue CLI |
| --- | --- | --- | --- | --- |
| 底层 | Rspack | Rollup + ESM | webpack | webpack |
| 默认配置 | 丰富 | 精简 | 需自行拼装 | 丰富但固化 |
| 开发/生产一致性 | 高 | 中 | 高 | 高 |
| 插件生态 | webpack/Rspack 兼容 | Rollup | 最丰富 | 受限 |
| 框架耦合 | 无，靠插件 | 无 | 无 | 与框架绑定 |
| 适合场景 | 中大型应用、迁移 webpack | 轻量应用、快速原型 | 复杂定制 | 旧项目维护 |

一个简单的判断：

- 追求极简上手、项目较新且插件需求少 → Vite 也很好；
- 已有大量 webpack 插件/loader，想提速 → **Rsbuild 迁移成本最低**；
- 需要微前端、多环境产物、企业级构建规范 → Rsbuild 更从容。

## 接下来读什么

建议按这个顺序继续：

1. **快速上手**：跑通 dev / build / preview；
2. **核心配置详解**：理解配置分组与合并规则，动手玩配置实验台；
3. **插件与框架接入**：写第一个自己的插件；
4. **高级能力**：多环境、模块联邦、性能优化；
5. 然后进入「源码解析」系列，看这些能力是怎么实现的。
