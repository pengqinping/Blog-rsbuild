---
title: 04 · 整机对比：Vite 8、Rsbuild 2 与 Webpack 5
slug: 04-build-tools
num: "C4"
order: 4
summary: 三款面向用户的构建工具，在 dev server、生产构建、配置体系、插件生态与迁移路径上的逐项对比。
digest: 整机层是开发者真正每天打交道的一层。Vite 8 用 Rolldown 统一了内核，Rsbuild 2 基于 Rspack 主打开箱即用，Webpack 5 是生态最全的参照系。本文不比参数，而是从三条真实链路（dev、build、插件）切入，讲清三者设计哲学的差异，并给出一张按场景选型的决策表。
---

# 04 · 整机对比：Vite 8、Rsbuild 2 与 Webpack 5

## 三者代表三种设计哲学

| 工具 | 设计哲学 | 一句话 |
| --- | --- | --- |
| **Vite 8** | 开发体验优先，按需编译 | dev 不打包，靠浏览器原生 ESM |
| **Rsbuild 2** | 开箱即用，兼容优先 | 基于 Rspack，把最佳实践内置 |
| **Webpack 5** | 极致灵活，生态为王 | 一切皆可配置，代价是复杂度 |

这个差异会贯穿到 dev、build、插件的每一处设计。下面逐条拆开。

## 开发链路对比

### Vite 8：按需编译 + 原生 ESM

Vite 的 dev server 不预先打包应用代码。浏览器请求哪个模块，server 就实时转换哪个模块返回。核心链路：

```
浏览器请求 /src/App.tsx
  → dev server 中间件
  → transformRequest
  → Oxc 转换 TS/JSX
  → importAnalysis 改写 import（加 ?t= 时间戳、指向预构建依赖）
  → 返回 ESM 给浏览器
```

依赖（node_modules 里的包）则走另一条：启动时用 Rolldown 预构建成优化后的 ESM，缓存在 `node_modules/.vite/deps`。这样做是因为依赖通常是稳定的 ESM/CJS 大包，逐个请求太慢。

HMR 靠 WebSocket：服务端算出更新边界（哪些模块失效、影响到谁），客户端收到 `js-update` / `css-update` / `full-reload` 消息后按需更新。Vite 8 的模块图有软失效机制——改一个模块时保留 transformResult，只换 `?t=` 时间戳。

### Rsbuild 2：Rspack 内核 + 完整 dev server

Rsbuild 的 dev server 基于 Rspack 编译，链路更接近传统打包器：

```
文件变化
  → Rsbuild 监听
  → Rspack 增量编译
  → dev middleware 提供产物
  → HMR runtime 更新
```

Rsbuild 的优势在于**它替你做完了所有配置**：TS、JSX、CSS Modules、Less/Sass、图片处理、多环境构建，开箱即用。你不需要像 Webpack 那样自己配一堆 loader。它的插件系统围绕「配置修改 + 生命周期 hook」，比 Webpack 轻。

### Webpack 5：dev server 是编译器的包装

Webpack 的 `watch` 模式核心在 Compiler：`watch()` 创建 `Watching` 实例，文件变化触发重新 `compile()`，产物通过 dev middleware 提供。

```js
watch(watchOptions, handler) {
  this.running = true;
  this.watchMode = true;
  const Watching = getWatching();  // 按需加载
  this.watching = new Watching(this, watchOptions, handler);
  return this.watching;
}
```

Webpack 的编译核心是 `compile()`：

```
beforeCompile → compile → newCompilation
  → make → finishMake → compilation.finish()
  → compilation.seal() → afterCompile
```

`make` 阶段构建模块图，`seal` 阶段做优化和 chunk 生成。HMR 通过 compilation 里的 hot module replacement 插件实现。

### 开发链路小结

| 维度 | Vite 8 | Rsbuild 2 | Webpack 5 |
| --- | --- | --- | --- |
| dev 是否打包应用代码 | 否（按需） | 是（增量编译） | 是（增量编译） |
| 首屏冷启动 | 最快 | 快 | 较慢（大项目明显） |
| HMR 粒度 | 模块级，软失效 | 模块级 | 模块级 |
| dev/build 一致性 | 有差异（两套链历史上） | 一致（同内核） | 一致 |

> Vite 8 统一到 Rolldown 后，dev 预构建和生产构建用同一内核，历史上「dev 和 build 行为不一致」的问题大幅缓解。这是理解 Vite 8 价值的关键。

## 生产构建链路对比

### Vite 8 → Rolldown

Vite 8 的 `build()` 核心从过去的 `rollup(inputOptions)` 变成：

```js
const { rolldown } = await import('rolldown');
const bundler = await rolldown(resolveRolldownOptions(...));
const result = await bundler.write();
```

配置兼容层 `nativeConfigCompat.ts` 负责把 `build.rollupOptions` 转成 `rolldownOptions`，把 `esbuild` 选项转成 Oxc 选项。生产链现在完全是 Rust 栈：Rolldown 打包 + Oxc 转换/压缩 + Lightning CSS。

### Rsbuild 2 → Rspack

Rsbuild 的 `build()` 最终调用 `createCompiler` 生成 Rspack compiler，然后执行。它把 Rsbuild 配置翻译成 Rspack 配置：

```
Rsbuild config
  → 归一化（default → merge → environment config）
  → modifyBundlerChain
  → modifyRspackConfig
  → Rspack compiler
  → build()
```

Rsbuild 的多环境（environment）模型是独特优势——一份配置可以产出 web / node / worker 等多套产物。

### Webpack 5 → 自己的编译器

Webpack 的生产链就是 `run()`：

```
beforeRun → run → readRecords → compile
  → shouldEmit → emitAssets → done → afterDone
```

`emitAssets` 阶段有大量产物优化：immutable 文件跳过写入、`compareBeforeEmit` 内容比对、`SizeOnlySource` 降低内存。这些细节体现了 Webpack 多年打磨的成熟度。

### 生产构建小结

| 维度 | Vite 8 (Rolldown) | Rsbuild 2 (Rspack) | Webpack 5 |
| --- | --- | --- | --- |
| 内核语言 | Rust | Rust | JS |
| 构建速度 | 很快（官方称 10–30x 提升） | 快 | 中等（靠缓存改善） |
| Tree Shaking | 精准（Rollup 血统） | 强（Rspack） | 强 |
| 分包策略 | 继承 Rollup | 多环境 + 灵活 | 最丰富（splitChunks） |
| 配置兼容 | Rollup 配置兼容层 | Webpack 配置兼容 | 原生 |

## 插件生态对比

### Webpack：Tapable hook 的集大成

Webpack 的插件通过 `compiler.hooks.xxx.tap()` 挂载到生命周期。hook 类型丰富（Sync / AsyncSeries / AsyncParallel / Bail / Waterfall / Loop），能力极强，但要理解 compiler、compilation、module factory 等多个对象。

```js
compiler.hooks.emit.tapAsync('MyPlugin', (compilation, callback) => {
  // 修改产物
  callback();
});
```

### Vite：Rollup 契约 + 兼容层

Vite 插件复用 Rollup 的 hook 契约（build hooks / output hooks），再加 Vite 专属 hook（`config`、`configureServer`、`transformIndexHtml` 等）。unplugin 这类适配层能让一份插件同时支持 Vite / Webpack / Rsbuild。

但要注意：Vite 8 换 Rolldown 后，**自定义 Rollup 插件需要检查兼容性**——虽然大部分能跑，但依赖 Rollup 内部行为的插件可能要改。

### Rsbuild：配置编排型插件

Rsbuild 插件更偏向「修改配置 + 注册生命周期 hook」：

```js
export default {
  name: 'my-plugin',
  setup(api) {
    api.modifyRspackConfig(config => { /* ... */ });
    api.onBeforeBuild(() => { /* ... */ });
  }
}
```

它的心智负担比 Webpack 小，因为大多数需求就是改配置。深度定制时则暴露 `tools.bundlerChain` 和 `tools.rspack` 两级逃生舱。

## 迁移路径对比

| 从 → 到 | 难度 | 关键点 |
| --- | --- | --- |
| Webpack → Rsbuild | 低 | 配置结构相近，Rspack 兼容 loader/plugin |
| Webpack → Vite | 中高 | 配置体系完全不同，插件要换 |
| Vite 7 → Vite 8 | 低到中 | 大部分配置无感，检查自定义 Rollup 插件 |
| CRA / Vue CLI → Vite / Rsbuild | 低 | 官方提供迁移指南 |
| 任意 → Webpack | 高 | 通常只在有强兼容需求时才这样迁 |

## 场景决策表

| 你的情况 | 推荐 | 理由 |
| --- | --- | --- |
| 新项目，追求开发体验 | Vite 8 | 冷启动与 HMR 最快，配置简洁 |
| 大型 C 端应用，要稳定 | Rsbuild 或 Webpack | 生态成熟，多环境与产物优化强 |
| 存量 Webpack 项目想提速 | Rsbuild / Rspack | 兼容优先，改动最小 |
| 组件库 / SDK | Rollup / Rsbuild | 产物精准，Tree Shaking 强 |
| 复杂 monorepo，多目标产物 | Rsbuild | 多环境模型是独特优势 |
| 需要大量现成 loader/plugin | Webpack | 生态最全 |

## 一个务实建议

如果你是 2026 年新立项目，决策可以简化成两步：

1. **默认选 Vite 8**。它在开发体验、构建速度、社区活跃度上综合最强，Rolldown 迁移后生产构建也不再是短板。
2. **如果有强 Webpack 兼容需求**（存量插件、团队熟悉度、企业规范），选 Rsbuild。它让你用接近 Webpack 的方式拿到 Rust 级性能。

Webpack 5 在 2026 年更多是「参照系」和「存量维护」的角色——新项目很少主动选它，但理解它对理解整个构建体系依然必要。

## 本卷文章

1. 一张地图看清前端构建工具生态
2. 横评的八个维度
3. Rust 内核三巨头：Rspack、Rolldown、Oxc
4. **整机对比**（本文）

下一卷进入工具深度解析，逐个钻进源码。
