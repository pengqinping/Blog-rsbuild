---
title: 03 · 核心配置详解与配置实验台
slug: 03-configuration
num: "R3"
order: 13
level: 基础
summary: 按 base / source / output / html / server / dev / performance / tools 分组梳理 Rsbuild 配置，并用交互实验台观察配置如何变成 Rspack 配置。
digest: Rsbuild 的配置是「语义化」的：你描述想要什么，而不是描述 loader 规则。本文逐组讲解高频配置项、合并规则，并配一个可交互的配置实验台。
demo: demos/01-config-lab.html
demoTitle: 配置实验台：从 Rsbuild 配置到 Rspack 配置
group: build-tool
---

# 03 · 核心配置详解与配置实验台

## 配置的分组

Rsbuild 的配置按职责分成若干顶层字段，官方文档的配置总览也是这样组织的：

| 分组 | 关注点 | 常见字段 |
| --- | --- | --- |
| base | 全局 | `root`、`mode`、`plugins`、`environments`、`splitChunks` |
| source | 源码输入 | `entry`、`include`、`exclude`、`define`、`decorators`、`transformImport` |
| output | 产物 | `distPath`、`assetPrefix`、`minify`、`sourceMap`、`filenameHash`、`polyfill`、`target` |
| html | HTML 生成 | `title`、`template`、`tags`、`inject`、`mountId`、`meta` |
| server | 开发/预览服务器 | `port`、`host`、`proxy`、`headers`、`publicDir`、`historyApiFallback` |
| dev | 开发体验 | `hmr`、`lazyCompilation`、`writeToDisk`、`watchFiles` |
| performance | 性能与资源加载 | `buildCache`、`prefetch`、`preload`、`removeConsole`、`printFileSize` |
| tools | 底层定制 | `rspack`、`bundlerChain`、`swc`、`postcss`、`htmlPlugin` |

## 高频配置逐组说明

### base

```ts
export default defineConfig({
  root: process.cwd(),   // 项目根目录
  mode: 'production',    // development | production | none
  plugins: [pluginReact()],
});
```

`mode` 决定内置的优化开关；通常不用手写，CLI 会按 `dev` / `build` 自动设置。

### source

```ts
export default defineConfig({
  source: {
    entry: {
      main: './src/index.tsx',
      admin: './src/admin/index.tsx',
    },
    define: {
      __APP_VERSION__: JSON.stringify('1.0.0'),
    },
    transformImport: [
      { libraryName: 'lodash-es', libraryDirectory: '', camel2DashComponentName: false },
    ],
  },
});
```

- `entry` 支持字符串、数组和对象；对象形式会为每个 key 生成一份 HTML（可通过 `html: false` 关闭）。
- `define` 做编译期常量替换，适合注入环境变量。
- `include` / `exclude` 控制哪些文件进入 SWC 转译，monorepo 中常需要补充 `include`。

### output

```ts
export default defineConfig({
  output: {
    distPath: { root: 'dist', js: 'static/js', css: 'static/css' },
    assetPrefix: '/assets/',
    minify: true,
    sourceMap: { js: 'source-map', css: true },
    filenameHash: true,
    target: 'web',
  },
});
```

- `assetPrefix` 决定静态资源 URL 前缀，部署到 CDN 时必配。
- `minify` 在 build 时开启；dev 默认关闭以保证调试速度。
- `sourceMap` 可以分别控制 JS 与 CSS。
- `target` 支持 `web`、`node`、`web-worker`，也是多环境构建的基础。

### html

```ts
export default defineConfig({
  html: {
    title: '管理后台',
    template: './src/index.html',
    inject: 'body',
    tags: [
      { tag: 'script', attrs: { src: 'https://example.com/sdk.js' }, append: false },
    ],
  },
});
```

`html.tags`、`modifyHTMLTags`、`modifyHTML` 都会影响最终 HTML，顺序是：

```
modifyHTMLTags → html.tags → modifyHTML
```

### server

```ts
export default defineConfig({
  server: {
    port: 3001,
    proxy: {
      '/api': 'http://localhost:8080',
    },
    headers: { 'X-Frame-Options': 'SAMEORIGIN' },
    publicDir: './public',
  },
});
```

`server.publicDir` 中的文件会原样拷贝到产物根目录，适合放 favicon、robots.txt。

### dev

```ts
export default defineConfig({
  dev: {
    hmr: true,
    lazyCompilation: true,
    watchFiles: [{ paths: ['./src/**/*.md'], type: 'reload' }],
  },
});
```

`lazyCompilation` 在大项目中能显著缩短首次启动时间：只编译当前访问的入口。

### performance

```ts
export default defineConfig({
  performance: {
    buildCache: true,
    prefetch: true,
    printFileSize: { detail: true },
    removeConsole: ['debug', 'log'],
  },
});
```

`buildCache` 会复用上一次构建的缓存，CI 中配合 `node_modules/.cache` 缓存目录效果明显。

### tools

当你真的需要操作底层 Rspack 时才用它：

```ts
export default defineConfig({
  tools: {
    rspack(config) {
      config.optimization ||= {};
      config.optimization.minimize = false;
    },
    bundlerChain(chain) {
      chain.module.rule('md').test(/\.md$/).use('raw').loader('raw-loader');
    },
  },
});
```

`tools.bundlerChain` 基于 rspack-chain，适合链式修改；`tools.rspack` 拿到的是最终配置对象。注意插件的 `modifyRspackConfig` hook 执行**早于** `tools.rspack`。

## 配置合并规则

Rsbuild 内部会按这个顺序得到最终配置：

```
默认配置（defaultConfig.ts）
  ← 用户配置（rsbuild.config.ts）
  ← modifyRsbuildConfig（插件）
  ← modifyEnvironmentConfig（插件，按环境）
  ← 环境变量注入（.env 中的公开变量并入 source.define）
```

数组字段（如 `plugins`、`dev.watchFiles`）通常是**追加**，对象字段是**深合并**。源码中的 `mergeConfig.ts` 使用 `rspack-merge` 实现这一点。

一个实用技巧：用 `rsbuild inspect` 查看合并后的结果，比反复猜配置生效没有生效快得多。

```bash
npx rsbuild inspect
```

## 下面这个实验台

下面的 Demo 把「用户配置 → 默认配置 → 归一化结果 → Rspack 配置」这条链路做成可操作的模拟器。切换开关，观察每一项配置如何改变右侧结果。

试试：

1. 打开 `minify`，看产物文件名和体积变化；
2. 切换 `target` 为 `node`，看 HTML 是否还生成；
3. 添加多个 entry，观察产物列表；
4. 修改 `assetPrefix`，看资源 URL 前缀。
