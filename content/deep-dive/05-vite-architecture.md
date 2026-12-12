---
title: 05 · Vite 8：从双 bundler 到统一 Rust 工具链
slug: 05-vite-architecture
num: "V1"
order: 5
level: 基础
summary: 从依赖清单看 Vite 8 的真实架构：Rolldown 统一内核、Oxc 转换、Environment API，以及 dev 与 build 两条链的工具落点。
digest: Vite 8 是 Vite 历史上最大的一次架构改动——它把过去 esbuild + Rollup 两套内核合并成一套 Rolldown。本文以 8.4.2 为准，从 package.json 的依赖变化出发，讲清 Vite 现在到底由哪些层组成、dev 和 build 两条链分别调用谁、Environment 是什么，以及为什么这次迁移能带来 10–30 倍的构建提速。这是后两篇源码细读的地图。
demo: demos/12-vite-lab.html
demoTitle: Vite 工具链实验室：三条链与各层工具
group: build-tool
---

# 05 · Vite 8：从双 bundler 到统一 Rust 工具链

Vite 在很长一段时间里是个"两条腿走路"的构建工具：开发期用 esbuild 做依赖预构建和 TS/JSX 转换，生产期用 Rollup 打包。这个组合让它同时拿到了快的开发体验和成熟的产物优化，代价是两套转换管线、两套插件系统，以及大量用来对齐两者行为的胶水代码。

Vite 8 结束了这个局面。它把内核换成了一个统一的 Rust bundler——**Rolldown**，编译层换成同团队的 **Oxc**。本文先把这套新架构的全貌画出来：有哪些层、每条链调用谁、哪些旧工具还留在兼容层里。后两篇再逐行读源码。

## 一、先看依赖清单：架构写在 package.json 里

判断一个构建工具"到底用了谁"，最可靠的信号不是文档里的宣传语，而是它发布包的运行时依赖。Vite 8.4.2 的 `dependencies` 只有五个：

```json
{
  "dependencies": {
    "postcss": "^8.5.34",
    "rolldown": "~1.4.0",
    "picomatch": "^4.0.7",
    "tinyglobby": "^0.2.17",
    "lightningcss": "^1.33.0"
  },
  "peerDependencies": {
    "esbuild": "^0.27.0 || ^0.28.0",
    "@types/node": "^20.19.0 || >=22.12.0",
    "less": "^4.0.0",
    "sass": "^1.70.0",
    "terser": "^5.16.0"
  },
  "engines": {
    "node": "^20.19.0 || >=22.12.0"
  }
}
```

对比 Vite 7 就能看出变化有多大：

| 角色 | Vite 7 | Vite 8 | 变化 |
| --- | --- | --- | --- |
| 生产打包 | Rollup（运行时依赖） | **Rolldown**（运行时依赖） | 换内核 |
| 依赖预构建 | esbuild | **Rolldown** | 换内核 |
| TS / JSX 转换 | esbuild | **Oxc** | 换编译器 |
| JS 压缩 | esbuild | **Oxc minifier** | 换压缩器 |
| CSS 压缩 | esbuild | **Lightning CSS** | 默认内置，安装体积增加约 10 MB |
| 配置加载 | esbuild 打包配置 | **Rolldown**（`rolldown.config.ts` 构建自身） | — |
| esbuild | 核心依赖 | **可选 peer** | 只为兼容 `transformWithEsbuild` 的用户 |

两个值得注意的点：

1. **esbuild 从核心退成可选 peer**。Vite 本体已经不 import 它了，只是保留了 `transformWithEsbuild` 这个公开 API 给生态；插件如果还在用，得自己把 esbuild 加进依赖。官方推荐迁移到新导出的 `transformWithOxc`。
2. **Rollup 只剩兼容层的名字**。你现在还能写 `build.rollupOptions`，但它是 `rolldownOptions` 的 alias；类型也全部从 `rolldown` 包导出，`RollupError`、`RollupLog` 这些名字只是沿用了旧称。

再看一条容易被忽略的证据——Vite 用 `rolldown.config.ts` 构建自己：

```json
"scripts": {
  "build-bundle": "rolldown --config rolldown.config.ts",
  "lint": "oxlint src",
  "format": "oxfmt"
}
```

从构建产物到 lint 到格式化，整条自举链都在 VoidZero 自家工具上。

## 二、三层模型：整机、bundler、编译器

Vite 8 第一次让"整机—内核—编译器"三层由同一个团队维护，这也是这次整合最本质的收益：

```text
整机  Vite          dev server、插件系统、配置、HMR、API 编排
  │
  ├─ 依赖解析    Vite 自己的 resolver（支持 tsconfigPaths、条件导出…）
  │
内核  Rolldown      打包、chunk 拆分、Tree Shaking、codegen
  │
编译器 Oxc         parser、semantic、transformer、minifier
```

过去这三层来自三个团队（Vite / Rollup / esbuild），行为不一致需要胶水代码抹平；现在 Rolldown 用 Oxc 做 parser 和 transformer，Vite 直接调 Rolldown，跨层的语义可以直接对齐。官方给出的例子是：**用 Oxc 的 semantic 分析结果去做更好的 Tree Shaking**——这在两套内核的年代几乎不可能低成本实现。

性能收益用的是同一批真实项目在 preview / beta 阶段的数据：

| 项目 | 生产构建变化 |
| --- | --- |
| Linear | 46s → 6s |
| Ramp | 减少 57% |
| Mercedes-Benz.io | 最多减少 38% |
| Beehiiv | 减少 64% |

官方 benchmark 里 Rolldown 比 Rollup 快 10–30 倍，达到 esbuild 的量级。

## 三、dev 与 build：两条链，现在共用一套内核

理解 Vite 的关键，是把它想成**两条独立的流水线**，而不是一个"会打包的 dev server"。

### 3.1 开发链：原生 ESM + 按需转换

开发时 Vite 不做整体打包。浏览器直接请求源码模块，dev server 在中间件里逐个转换：

```text
浏览器请求 /src/main.ts
  → Connect 中间件链
  → transformMiddleware
  → environment.transformRequest(url)
  → 插件容器：resolveId → load → transform
  → Oxc 把 TS/JSX 降级成 JS
  → importAnalysis 改写裸模块 import 为 /node_modules/.vite/deps/xxx.js?v=hash
  → 返回浏览器可执行的 ESM
```

这里有两个 Vite 的标志性设计：

- **裸模块必须预构建**。浏览器不认识 `import React from 'react'` 这种裸 specifier，也不接受一个 CJS 包直接作为 ESM 加载。所以 `react` 这种依赖要提前打成 ESM 放到缓存目录。
- **`?v=hash` 时间戳**。预构建的产物 URL 带版本参数，依赖一变就换 hash，让浏览器缓存自然失效。

开发链上真正调用 Rolldown / Oxc 的地方有三处：

| 环节 | 工具 | 源码 |
| --- | --- | --- |
| 扫描入口，找出有哪些裸依赖 | `scan` from `rolldown/experimental` | `optimizer/scan.ts` |
| 把依赖打成 ESM 预构建产物 | `rolldown()` + `bundle.write()` | `optimizer/index.ts` |
| 把 TS / JSX 转成 JS | `transformSync`（rolldown/utils 暴露 Oxc） | `plugins/oxc.ts` |

也就是说，**开发期也没有 esbuild 了**，连"扫描 import"这一步都由 Rolldown 的 experimental scan 完成。

### 3.2 生产链：一次 Rolldown 构建

生产构建收敛成一次标准的 bundler 调用：

```text
build(inlineConfig)
  → createBuilder → resolveConfig（command='build'）
  → 遍历 config.environments，为每个环境建 BuildEnvironment
  → builder.build(environment)
  → resolveRolldownOptions（input、plugins、output、transform…）
  → const { rolldown } = await import('rolldown')
  → bundle = await rolldown(rolldownOptions)
  → bundle.write(output) / bundle.generate(output)
  → 给每个 chunk 注入 viteMetadata
  → bundle.close()
```

链的形态没变——依然是你熟悉的 `rollupOptions`、依然有 `renderChunk` / `generateBundle` 这些 hook 名——但底层 `bundle` 已经是 `RolldownBuild`。插件 hook 会被 `injectEnvironmentToHooks()` 逐个包装，注入 `environment` 上下文和 `chunk.viteMetadata`。

### 3.3 两条链的差异与统一

| 维度 | dev | build |
| --- | --- | --- |
| 模块交付 | 浏览器逐模块请求原生 ESM | 打包成 chunk |
| JS 转换 | Oxc（transform hook） | Rolldown 内置（走 Oxc） |
| 依赖 | 预构建到 `node_modules/.vite/deps` | 进 module graph，一起打包 |
| 默认压缩 | 无 | Oxc minifier |
| HMR | 有，WebSocket 推送 | 无 |
| 插件执行 | PluginContainer | Rolldown 插件桥 |

统一之处在于：两条链的插件 API 是同一套，配置是同一份，解析器和转换器来自同一个 Rust 工具链。

## 四、Environment API：Vite 8 的组织方式

如果你翻 Vite 8 的源码，会发现 `server.moduleGraph`、`server.pluginContainer`、`server.transformRequest` 都带一个未来废弃警告。原因是这些能力现在属于 **Environment**：

```ts
const environments: Record<string, DevEnvironment> = {}

// 兼容层：一个 ModuleGraph 代理到 client / ssr 各自的 graph
let moduleGraph = new ModuleGraph({
  client: () => environments.client.moduleGraph,
  ssr: () => environments.ssr.moduleGraph,
})

// 兼容层：pluginContainer 也按 environments 构造
let pluginContainer = createPluginContainer(environments)
```

默认情况下有两个环境：

- **client**：浏览器侧，走 ESM、HMR、依赖预构建
- **ssr**：服务端渲染侧，走 ModuleRunner

每个环境有自己的 `moduleGraph`、`pluginContainer`、`transformRequest` 和 `hot` 通道。文件变更时，HMR 会对所有环境并行执行；预构建也为非 client 环境单独生成一份缓存（目录后缀 `_${environment.name}`）。

设计意图是让一个 Vite server 能同时服务多个"运行时"——浏览器、SSR、worker、测试环境——它们共享配置与插件，但各自维护模块状态和转换结果。这也是 `hotUpdateEnvironments` 这个可配置钩子存在的原因。

## 五、源码地图：从哪个文件开始读

`packages/vite/src` 分成五块：

```text
src/
├── node/                  服务端：config、build、server、optimizer、plugins
│   ├── config.ts             配置解析（所有兼容层在这里汇合）
│   ├── build.ts              生产构建 + 多环境构建
│   ├── environment.ts        Environment 抽象
│   ├── baseEnvironment.ts    环境共用基类
│   ├── server/
│   │   ├── index.ts          createServer、中间件顺序、listen/restart
│   │   ├── hmr.ts            HMR 传播算法
│   │   ├── moduleGraph.ts    模块图与失效逻辑
│   │   ├── pluginContainer.ts 插件 hook 执行器
│   │   ├── transformRequest.ts 转换管线
│   │   └── ws.ts             WebSocket 封装
│   ├── optimizer/
│   │   ├── scan.ts           Rolldown scan 找裸依赖
│   │   ├── optimizer.ts      createDepsOptimizer 编排
│   │   ├── index.ts          rolldown() 真正执行预构建
│   │   └── rolldownDepPlugin.ts 预构建专用插件
│   └── plugins/
│       ├── oxc.ts            Oxc 转换插件 + esbuild→oxc 兼容
│       ├── importAnalysis.ts import 改写 + HMR 边界识别
│       └── ...               27 个内建插件
├── client/
│   ├── client.ts             HMR 客户端、WebSocket、消息处理
│   └── overlay.ts            错误遮罩
├── module-runner/            SSR / 非浏览器环境的模块执行
├── shared/                   HMR 客户端与服务端共享的逻辑
└── types/                    公开类型
```

推荐阅读顺序（也是后两篇的顺序）：

1. `server/index.ts` → 搞清 dev server 怎么起来、请求怎么走
2. `server/moduleGraph.ts` + `server/hmr.ts` + `client/client.ts` → 搞清 HMR 怎么传播
3. `optimizer/scan.ts` + `optimizer/index.ts` → 搞清依赖预构建为什么用 Rolldown
4. `build.ts` + `plugins/oxc.ts` + `config.ts` → 搞清生产构建与兼容层

## 六、这次迁移的另一面：升级要改什么

Vite 8 做了一个相当周到的**兼容层**：大部分项目不改配置就能升级。它在三个地方工作：

1. **`esbuild.*` → `oxc.*`**：`convertEsbuildConfigToOxcConfig()` 转换 `jsx`、`jsxFactory`、`jsxImportSource`、`define` 等；`banner` / `footer` 不再支持，提示改用 transform 插件。
2. **`optimizeDeps.esbuildOptions` → `optimizeDeps.rolldownOptions`**：`minify`、`treeShaking`、`define`、`loader`、`mainFields`、`conditions`、`platform` 等都有对应映射。
3. **`build.rollupOptions` → `build.rolldownOptions`**：`rollupOptions` 作为 alias 保留；插件同时给两者时，`rollupOptions` 被忽略并告警。

但有几件事需要真的动手：

- `configLoader: 'runner'` 已废弃，Vite 9 会移除，改用 `bundle` 或 `native`
- 原生装饰器降级暂时不支持（Oxc 在等规范推进），需要 Babel 或 SWC
- 依赖 Vite 的框架（Astro、Nuxt、Vitest）要通过 overrides 覆盖 Vite 版本
- 安装体积增加约 15 MB：约 10 MB 来自新内置的 Lightning CSS，约 5 MB 来自 Rolldown 二进制

对复杂项目，官方建议两步走：先在 Vite 7 上换到 `rolldown-vite` 包隔离问题，再升 Vite 8。这样能分清问题来自 bundler 还是来自 Vite 8 本身。

## 七、小结

- Vite 8 的运行时依赖是 Rolldown + Oxc + Lightning CSS，esbuild 退为可选 peer、Rollup 只剩兼容别名
- 三层（Vite / Rolldown / Oxc）由同一团队维护，行为一致性和跨层优化空间是这次整合的核心收益
- dev 链逐模块转换 + 依赖预构建，build 链一次 Rolldown 打包；两条链共用插件 API 与解析器
- Environment API 让 client / ssr / 自定义环境共享配置但独立维护模块图
- 大部分配置通过兼容层自动转换，但原生装饰器、configLoader 等少数场景需要手动处理

下一篇进入源码细读：从 `createServer()` 开始，一路走到 HMR 传播算法和浏览器端的消息处理。
