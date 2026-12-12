---
title: 05 · 高级能力：多环境、模块联邦与性能优化
slug: 05-advanced
num: "R5"
order: 15
level: 进阶
summary: 用 environments 一次构建多份产物，配置模块联邦、构建缓存与资源加载策略，并了解常见迁移路径。
digest: 当项目变复杂，Rsbuild 的价值才真正显现：多环境产物、微前端、缓存与体积优化都有一等公民支持。本文给出可直接使用的配置骨架与迁移建议。
group: build-tool
---

# 05 · 高级能力：多环境、模块联邦与性能优化

## 多环境构建

`environments` 允许一次 Rsbuild 实例产出多份配置：

```ts
export default defineConfig({
  environments: {
    web: {
      source: { entry: { main: './src/client/index.tsx' } },
      output: { target: 'web' },
      html: { title: '客户端' },
      plugins: [pluginReact()],
    },
    ssr: {
      source: { entry: { index: './src/server/index.ts' } },
      output: { target: 'node' },
      plugins: [pluginReact()],
    },
  },
});
```

构建时会生成两个 Rspack 配置，Compiler 变成 `MultiCompiler`。源码中的 `hooks.ts` 对 `MultiCompiler` 做了特殊处理：等所有子 compiler 的 `done` hook 都触发后，才调用一次全局的 `onAfterBuild`。

环境之间共享基础配置，环境配置会与基础配置合并。插件若只作用于某个环境，应注册在 `environments.<name>.plugins` 中，或在 hook 里判断环境名。

## 模块联邦

Module Federation 适合大型应用拆分与微前端。Rsbuild 提供 `moduleFederation.options`：

```ts
export default defineConfig({
  moduleFederation: {
    options: {
      name: 'host',
      remotes: {
        remote: 'remote@http://localhost:3001/remoteEntry.js',
      },
      shared: {
        react: { singleton: true },
        'react-dom': { singleton: true },
      },
    },
  },
});
```

内部由 `pluginModuleFederation` 把配置传给 Module Federation 的 Rspack 插件。运行时远程模块加载依赖 `assetPrefix`，部署时要确保远程入口 URL 可达。

## 构建缓存

```ts
export default defineConfig({
  performance: {
    buildCache: {
      cacheDirectory: './node_modules/.cache/rsbuild',
      buildDependencies: ['./rsbuild.config.ts'],
    },
  },
});
```

缓存默认写入 `node_modules/.cache`。CI 中把该目录加入缓存即可。注意 `.env` 文件会被自动加入 `buildDependencies`，避免环境变量变了却命中旧缓存——这是源码 `createRsbuild.ts` 中 `applyEnvsToConfig` 的处理。

## 资源加载优化

| 配置 | 用途 |
| --- | --- |
| `performance.prefetch` | 预取其他路由可能用到的资源 |
| `performance.preload` | 预加载当前页面关键资源 |
| `performance.preconnect` | 提前建立第三方域名的连接 |
| `output.inlineScripts` / `inlineStyles` | 小资源内联到 HTML |
| `output.dataUriLimit` | 控制图片转 data URI 的阈值 |
| `output.assetPrefix` | CDN 资源前缀 |

示例：

```ts
export default defineConfig({
  output: {
    assetPrefix: 'https://cdn.example.com/app/',
    dataUriLimit: 2048,
  },
  performance: {
    preconnect: ['https://cdn.example.com'],
    removeConsole: ['debug', 'log'],
  },
});
```

## 拆包策略

`splitChunks` 是顶层配置，不是 `output` 的子项：

```ts
export default defineConfig({
  splitChunks: {
    groups: [
      {
        name: 'lib-react',
        test: /node_modules[\\/](react|react-dom)[\\/]/,
      },
    ],
  },
});
```

拆包不是越细越好：请求数增加会抵消并行下载收益。建议先用 Rsdoctor 观察产物构成，再决定拆哪些包。

## 环境变量

Rsbuild 支持 `.env`、`.env.local`、`.env.[mode]`、`.env.[mode].local`：

```bash
# .env
PUBLIC_API_BASE=https://api.example.com
```

只有公开变量会注入到 `source.define`，源码里通过 `import.meta.env.PUBLIC_API_BASE` 或对应名称访问。修改 `.env` 文件会触发 dev server 重启（配置中被加入 `dev.watchFiles` 且类型为 `restart`）。

## 迁移建议

### 从 webpack 迁移

1. 先把 `webpack.config.js` 的 loader/plugin 列表盘一遍，找到对应的 Rsbuild 配置或官方插件；
2. 无法对应的 webpack 插件，多数可以直接通过 `tools.rspack` 或 `api.modifyRspackConfig` 使用；
3. 用 `rsbuild inspect` 对比生成的 Rspack 配置；
4. 分阶段迁移：先迁 dev，再迁 build。

### 从 Vite 迁移

1. Vite 插件不能直接复用，需要按 Rsbuild 插件 API 重写；
2. `import.meta.env` 的用法有差异，注意公开变量前缀；
3. 开发期不再依赖浏览器原生 ESM，部分仅 ESM 的兼容逻辑可以删掉。

### 从 CRA 迁移

Rsbuild 的定位接近「现代化 CRA」：`@rsbuild/plugin-react` 覆盖 JSX、Fast Refresh，CSS、静态资源、Path Alias 都有对应配置项，迁移成本通常较低。

## 上线前检查清单

- `output.assetPrefix` 是否与部署路径一致；
- `sourceMap` 是否按环境区分；
- `removeConsole` 是否只在生产开启；
- `html.title` / meta 是否正确；
- `server.publicDir` 中是否放了 favicon 等静态文件；
- 多环境构建时各环境 `distPath` 是否冲突。
