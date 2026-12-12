---
title: 05 · 开发服务器与 HMR：一次热更新的旅程
slug: 05-dev-server
num: "S5"
order: 25
summary: 解析 server/、client/ 与 restart.ts：dev server 如何启动、HMR 客户端如何连接、配置变更如何触发重启。
digest: 开发体验和构建产物走的是同一条 Compiler 链路，但多了 server、middleware、WebSocket 与重启管理。本文沿着 startDevServer 的调用顺序拆解这些模块。
group: build-tool
---

# 05 · 开发服务器与 HMR：一次热更新的旅程

## startDevServer 的入口

`createRsbuild.ts` 中：

```ts
const startDevServer = async (options = {}) => {
  context.action = 'dev';
  if (!getNodeEnv()) setNodeEnv('development');

  const config = await initRsbuildConfig({ context, pluginManager });
  const server = await baseCreateDevServer(
    { context, pluginManager, rsbuildOptions },
    createCompiler,
    config,
    options,
  );
  return server.listen();
};
```

返回 `{ urls, port, server }`。`createDevServer` 则返回实例但不 `listen()`，适合嵌入自定义服务器。

## server 目录的职责

`packages/core/src/server/` 下主要处理：

| 模块 | 职责 |
| --- | --- |
| devServer.ts | 创建 dev server 实例，串联 middleware、WebSocket、Compiler |
| previewServer.ts | 预览生产产物 |
| middlewares/ | 静态资源、HTML fallback、proxy、CORS 等中间件 |
| ws 相关 | HMR WebSocket 服务端连接管理 |

`server` 配置（`port`、`host`、`proxy`、`headers`、`historyApiFallback`、`publicDir`、`base`、`compress`、`cors`、`https`）都在这一层生效。

## middleware 的注册时机

源码 hooks 文档里有个重要细节：

```ts
api.onBeforeStartDevServer(({ server }) => {
  // 此时默认 middleware 尚未注册，这里注册的会在默认 middleware 之前
  server.middlewares.use(myMiddleware);

  // 返回一个 callback，它会在默认 middleware 注册后执行
  return () => {
    server.middlewares.use(myAfterMiddleware);
  };
});
```

这个「返回 callback」的设计很少见，但很有用：插件既能抢占请求，也能在默认行为之后补充逻辑。

## HMR 客户端

`packages/core/src/client/` 是注入到浏览器的运行时代码。它负责：

- 与 dev server 建立 WebSocket 连接；
- 接收 `hash`、`still-ok`、`content-changed`、`reload`、`error` 等消息；
- 触发 HMR 模块更新或整页刷新；
- 在浏览器控制台打印构建状态。

连接地址由 `server.host`、`dev.assetPrefix`、`server.base` 共同决定；`environment.webSocketToken` 用于多环境场景下的连接隔离。

一次热更新大致是：

```
文件变化
  → Rspack watch 检测到变化
  → compiler.watch 触发重编译
  → onBeforeDevCompile / onBeforeEnvironmentCompile
  → compilation 生成 hot-update 文件
  → done hook → onAfterDevCompile → WebSocket 推送消息
  → 浏览器 client 收到消息 → 应用更新或刷新
```

## dev.hmr 与 dev.liveReload

- `dev.hmr: true`（默认）：模块热替换，保留页面状态；
- `dev.liveReload: true`：不做模块替换，直接刷新页面；
- 两者都关闭：需要手动刷新。

如果 HMR 不生效，优先检查：

1. `dev.hmr` 是否被关掉；
2. 反向代理是否正确转发 WebSocket；
3. `server.host` 与实际访问域名是否一致；
4. 文件是否在 `source.include` 范围内。

## restart.ts：配置变更后的重启

`createContext` 会创建：

```ts
restartManager: createRestartManager({
  onRestart: hooks.onRestart.callBatch,
  restart: options.restart,
})
```

`restart.ts` 中的 `watchFilesForRestart` 监听 `dev.watchFiles` 中 `type: 'restart'` 的路径。以下情况会触发 `onRestart`：

- 配置文件或其依赖变化；
- `dev.watchFiles` 中的 restart 类型文件变化；
- CLI 快捷键手动重启。

普通的源码变化只会触发重编译，不会触发 `onRestart`——这是写插件时要区分的。

JavaScript API 默认不会自动重启，需要传入 `restart` 选项来自行处理。

## dev.writeToDisk

默认 dev 模式下产物写在内存中，通过 middleware 提供访问。设置 `dev.writeToDisk: true` 会写入磁盘，适合：

- 调试产物；
- 需要被其他服务直接读取文件；
- Service Worker 等场景。

代价是额外的磁盘 IO，通常不建议长期开启。

## preview server

`preview` 流程比 dev 简单：

```
modifyRsbuildConfig
modifyEnvironmentConfig
onBeforeStartPreviewServer
onAfterStartPreviewServer
onClosePreviewServer
onExit
```

`createRsbuild.ts` 的 `preview()` 会先检查 `distPath` 是否存在且非空，否则提示先执行 build。

## 小结

dev server 与 build 共用配置生成和 Compiler 创建逻辑，差异集中在：

- 多了 server / middleware / WebSocket；
- `registerDevHook` 替代 `registerBuildHook`；
- 配置变更走 restart，源码变更走重编译；
- 产物默认在内存而非磁盘。
