---
title: 06 · Vite dev server 与 HMR：从请求到热更新
slug: 06-vite-dev-server-hmr
num: "V2"
order: 6
level: 进阶
summary: 逐行读 server/index.ts、moduleGraph.ts、hmr.ts 与 client.ts，讲清 Vite 的请求管线、模块图失效和 HMR 边界传播算法。
digest: Vite 的开发体验几乎是"理所当然"的快，但这份快背后是一套精密的编排：Connect 中间件顺序、模块图的软/硬失效、从变更点向上寻找 HMR 边界的传播算法、以及客户端如何拼接带时间戳的 URL。这一篇按真实调用链把这些代码走一遍，你会明白一次保存到底触发了什么。
group: build-tool
---

# 06 · Vite dev server 与 HMR：从请求到热更新

这一篇读四条源码链：`createServer()` 怎么把服务器搭起来、一次模块请求怎么被转换、文件保存后模块图怎么失效、以及 HMR 更新怎么传播到浏览器。所有代码来自 `vitejs/vite` 的 `main` 分支，对应 Vite 8.x。

## 一、createServer：服务器是怎么搭起来的

对外入口是个很薄的包装：

```ts
export function createServer(inlineConfig: InlineConfig = {}): Promise<ViteDevServer> {
  return _createServer(inlineConfig, { listen: true })
}
```

真正的逻辑在 `_createServer()`。按执行顺序拆成六段：

### 1. 配置与环境校验

```ts
disableCache()

const config = isResolvedConfig(inlineConfig)
  ? inlineConfig
  : await resolveConfig(inlineConfig, 'serve')

if (usedConfigs.has(config)) {
  throw new Error(`There is already a server associated with the config.`)
}
if (config.command !== 'serve') {
  throw new Error(`Config was resolved for a "build", expected a "serve" command.`)
}
usedConfigs.add(config)
```

`disableCache()` 来自任务客户端——dev server 是长驻进程，网络响应和 HMR 更新不能被缓存重放。一个 config 对象只能关联一个 server，这是防止重复初始化的硬约束。

### 2. 容器、HTTP、WebSocket

```ts
const middlewares = connect() as Connect.Server
const httpServer = middlewareMode
  ? null
  : await resolveHttpServer(middlewares, httpsOptions)
const ws = createWebSocketServer(httpServer, config, httpsOptions)

let hot = ws
```

注意 **WebSocket server 的创建早于 Environment**。随后 `initEnvironments()` 创建各环境时会把 `ws` 传进去：

```ts
await Promise.all(
  Object.entries(config.environments).map(async ([name, environmentOptions]) => {
    const environment = await environmentOptions.dev.createEnvironment(name, config, { ws })
    environments[name] = environment
    await environment.init({ watcher, previousInstance })
  }),
)
```

`middlewareMode` 下没有 httpServer，server 会被嵌进别的 Node 服务里。

### 3. 兼容层代理

server 上的 `moduleGraph`、`pluginContainer`、`transformRequest` 全是要废弃的兼容入口，真实能力在 environment 上：

```ts
transformRequest(url, options) {
  warnFutureDeprecation(config, 'removeServerTransformRequest')
  const environment = server.environments[options?.ssr ? 'ssr' : 'client']
  return environment.transformRequest(url)
}
```

还有一个关键的 `reflexServer`：

```ts
const reflexServer = new Proxy(server, {
  get: (_, property) => server[property],
  set: (_, property, value) => { server[property] = value; return true },
})
```

 restart 时内部 `server` 变量会被整个替换，但已经注册的 watcher 和中间件回调持有的是旧引用。`reflexServer` 让这些回调永远读到最新实例——这是 Vite restart 能"原地换芯"的关键技巧。

### 4. 中间件顺序

`applyMiddlewares()` 里的注册顺序直接决定请求命运，值得完整抄下来：

```text
0.  timeMiddleware                    [调试开关]
1.  rejectInvalidRequestMiddleware
2.  corsMiddleware                    [配置开启]
3.  hostValidationMiddleware          [防 DNS rebinding，HTTPS 跳过]

4.  configureServer hooks             ← 用户中间件插在这里（pre）

5.  cachedTransformMiddleware          [非 bundledDev]
6.  proxyMiddleware                    [配置开启]
7.  baseMiddleware                     [base ≠ '/']
8.  launchEditorMiddleware             /__open-in-editor
9.  viteHMRPingMiddleware
10. servePublicMiddleware              /public 原样服务，不转换

11a. bundledDev: triggerLazyBundling → memoryFiles
11b. 常规:     transformMiddleware → serveRawFs → serveStatic

12. htmlFallbackMiddleware
13. configureServer postHooks          ← hook 返回的函数在这里执行
14. indexHtmlMiddleware
15. notFoundMiddleware
16. errorMiddleware
```

几个容易踩坑的细节：

- `configureServer` 的返回值会放进 `postHooks`，在 HTML fallback **之后**、`indexHtmlMiddleware` **之前**执行，所以用户中间件可以替换 `index.html` 的处理。
- `servePublicMiddleware` 在 transform 之前，`/public` 下的文件不经过任何转换。
- bundled dev 模式（`experimental.bundledDev`）走完全不同的 11a 分支：不再逐模块从磁盘转换，而是惰性打包到内存。

### 5. 启动前先初始化

```ts
httpServer.listen = (async (port, ...args) => {
  try {
    await initServer(true)   // buildStart + 各 environment.listen
  } catch (e) {
    httpServer.emit('error', e)
    return
  }
  return listen(port, ...args)
}) as any
```

Vite 重写了 `httpServer.listen`，在真正监听端口前先跑 `initServer()`：

```ts
if (!config.experimental.bundledDev) {
  // 兼容：只对 client 环境先跑 buildStart
  await environments.client.pluginContainer.buildStart()
}
if (onListen || options.listen) {
  await Promise.all(Object.values(environments).map((e) => e.listen(server)))
}
```

依赖预构建就是在 `buildStart()` 阶段被触发的——所以**服务器开始监听时，预构建已经启动**。

### 6. watcher 与文件事件

```ts
const onFileChange = async (file: string) => {
  file = normalizePath(file)
  reloadOnTsconfigChange(server, file)
  await Promise.all(
    Object.values(server.environments).map((environment) =>
      environment.pluginContainer.watchChange(file, { event: 'update' }),
    ),
  )
  for (const environment of Object.values(server.environments)) {
    environment.moduleGraph.onFileChange(file)
  }
  await onHMRUpdate('update', file)
}
```

一次 change 事件依次做三件事：通知插件、让每个环境的模块图失效、走 HMR。配置文件的变化不进这条链，而是单独判断后 `restartServerWithUrls()`。

## 二、模块图：软失效与硬失效

`EnvironmentModuleNode` 是核心数据结构：

```ts
export class EnvironmentModuleNode {
  environment: string
  url: string                          // 浏览器可见 URL，以 / 开头
  id: string | null = null             // 解析后的文件路径 + query
  file: string | null = null
  type: 'js' | 'css' | 'asset'
  importers = new Set<EnvironmentModuleNode>()
  importedModules = new Set<EnvironmentModuleNode>()
  acceptedHmrDeps = new Set<EnvironmentModuleNode>()
  acceptedHmrExports: Set<string> | null = null
  importedBindings: Map<string, Set<string>> | null = null
  isSelfAccepting?: boolean
  transformResult: TransformResult | null = null
  lastHMRTimestamp = 0
  invalidationState: TransformResult | 'HARD_INVALIDATED' | undefined
  staticImportedUrls?: Set<string>
}
```

`invalidationState` 是 Vite 8 里最值得注意的字段。它把失效分成两档：

```ts
invalidateModule(mod, seen = new Set(), timestamp, isHmr = false, softInvalidate = false) {
  const prevInvalidationState = mod.invalidationState

  if (softInvalidate) {
    // 软失效：保留旧的 transformResult，下次只替换 import 时间戳
    mod.invalidationState ??= mod.transformResult ?? 'HARD_INVALIDATED'
  } else {
    // 硬失效：整个清掉，下次必须重新 transform
    mod.invalidationState = 'HARD_INVALIDATED'
  }

  if (seen.has(mod) && prevInvalidationState === mod.invalidationState) return
  seen.add(mod)

  const etag = mod.transformResult?.etag
  if (etag) this.etagToModuleMap.delete(etag)
  mod.transformResult = null
  mod.ssrModule = null
  mod.ssrError = null

  mod.importers.forEach((importer) => {
    if (!importer.acceptedHmrDeps.has(mod)) {
      const shouldSoftInvalidateImporter =
        (importer.staticImportedUrls?.has(mod.url) || softInvalidate) &&
        importer.type === 'js'
      this.invalidateModule(importer, seen, timestamp, isHmr, shouldSoftInvalidateImporter)
    }
  })
}
```

这段递归揭示了一个重要优化：**HMR 链上的上游模块如果只是静态 import 了变更模块，它可以软失效——保留 transformResult，下次请求时只改 import 里的 `?t=` 时间戳，不用重新跑一遍插件转换**。而 watched 文件、glob 依赖这类非静态引用只能硬失效。

传播到 HMR boundary 就停：`if (!importer.acceptedHmrDeps.has(mod))`——接受该依赖的 importer 不会被连带失效。

模块图还有几个 map，`ensureEntryFromUrl()` 负责维护它们：

```ts
urlToModuleMap: Map<string, EnvironmentModuleNode>
idToModuleMap: Map<string, EnvironmentModuleNode>
etagToModuleMap: Map<string, EnvironmentModuleNode>
fileToModulesMap: Map<string, Set<EnvironmentModuleNode>>
_unresolvedUrlToModuleMap: Map<string, EnvironmentModuleNode | Promise<...>>
```

一个文件可能对应多个模块（不同 query，`?raw`、`?worker` 等），所以是 `fileToModulesMap`。`_unresolvedUrlToModuleMap` 存的是 Promise，让并发的同一 URL 解析只做一次。

## 三、HMR 服务端：从文件变更到更新消息

入口是 `handleHMRUpdate(type, file, server)`。第一层是三类"不按 HMR 处理"的判断：

```ts
const isConfig = file === config.configFile
const isConfigDependency = config.configFileDependencies.some((name) => file === name)
const isEnv = config.envDir !== false &&
  getEnvFilesForMode(config.mode, config.envDir).includes(file)

if (isConfig || isConfigDependency || isEnv) {
  await restartServerWithUrls(server)
  return
}

if (file.startsWith(withTrailingSlash(normalizedClientDir))) {
  environments.forEach(({ hot }) => hot.send({
    type: 'full-reload', path: '*', triggeredBy: path.resolve(config.root, file),
  }))
  return
}
```

配置 / 环境变量变化 → 重启；Vite client 自己变化 → 全量刷新。

接下来按环境准备模块集合，并跑插件的 `hotUpdate` hook（旧的 `handleHotUpdate` 已标废弃）：

```ts
for (const plugin of getSortedHotUpdatePlugins(clientEnvironment)) {
  if (plugin.hotUpdate) {
    const filteredModules = await getPluginHookHandler(plugin, 'hotUpdate')
      .call(clientContext, clientHotUpdateOptions)
    if (filteredModules) clientHotUpdateOptions.modules = filteredModules
  }
}
```

插件可以过滤、替换初始模块集合，直接决定 HMR 传播从哪里开始。然后所有环境并行处理：

```ts
const hotUpdateEnvironments =
  server.config.server.hotUpdateEnvironments ??
  ((server, hmr) => Promise.all(
    Object.values(server.environments).map((environment) => hmr(environment)),
  ))
```

### 传播算法：propagateUpdate

这是整个 HMR 最核心的函数。它从变更模块出发，沿 `importers` 向上找 boundary：

```ts
function propagateUpdate(node, traversedModules, boundaries, currentChain = [node]) {
  if (traversedModules.has(node)) return false
  traversedModules.add(node)

  // 没分析过的模块（浏览器没加载过）→ 停止传播
  if (node.id && node.isSelfAccepting === undefined) return false

  // 情况 1：模块自接受 import.meta.hot.accept()
  if (node.isSelfAccepting) {
    boundaries.push({ boundary: node, acceptedVia: node,
      isWithinCircularImport: isNodeWithinCircularImports(node, currentChain) })
    return false
  }

  // 情况 2：模块声明接受自己的某些导出
  if (node.acceptedHmrExports) {
    boundaries.push({ boundary: node, acceptedVia: node, ... })
  } else if (!node.importers.size) {
    return true   // dead end：既不自接受，也没人 import 它
  }

  // 情况 3：向上遍历每个 importer
  for (const importer of node.importers) {
    const subChain = [...currentChain, importer]

    // importer 显式接受当前依赖：import.meta.hot.accept('./dep', cb)
    if (importer.acceptedHmrDeps.has(node)) {
      boundaries.push({ boundary: importer, acceptedVia: node,
        isWithinCircularImport: isNodeWithinCircularImports(importer, subChain) })
      continue
    }

    // importer 导入的 bindings 全被上游的 acceptedHmrExports 覆盖 → 不用继续传播
    if (node.id && node.acceptedHmrExports && importer.importedBindings) {
      const imported = importer.importedBindings.get(node.id)
      if (imported && areAllImportsAccepted(imported, node.acceptedHmrExports)) continue
    }

    // 递归向上；上层 dead end 则整条链失败
    if (!currentChain.includes(importer) &&
        propagateUpdate(importer, traversedModules, boundaries, subChain)) {
      return true
    }
  }
  return false
}
```

返回值的语义是 `HasDeadEnd = string | boolean`：`false` 表示这条链可以局部更新；`true`（或带原因的字符串）表示无法恢复，必须整页刷新。

`lexAcceptedHmrDeps()` 在转换阶段就把 `import.meta.hot.accept()` 的参数静态解析出来，填进 `acceptedHmrDeps` / `acceptedHmrExports`。它只接受字符串字面量或字符串数组，动态表达式会直接报错。

循环依赖是专门的难题。`isNodeWithinCircularImports()` 用 `nodeChain` 和 `currentChain` 检测 boundary 是否落在环里：

```ts
const importerIndex = nodeChain.indexOf(importer)
if (importerIndex > -1) {
  debugHmr?.(colors.yellow(`circular imports detected: `) + ...)
  return true
}
```

因为环里的 accepted 模块无法恢复执行顺序，这个标记会一路传给客户端。

### updateModules：汇总成消息

```ts
export function updateModules(environment, file, modules, timestamp, firstInvalidatedBy?) {
  const updates: Update[] = []
  const invalidatedModules = new Set()
  const traversedModules = new Set()
  let needFullReload: HasDeadEnd = modules.length === 0

  for (const mod of modules) {
    const boundaries: PropagationBoundary[] = []
    const hasDeadEnd = propagateUpdate(mod, traversedModules, boundaries)

    environment.moduleGraph.invalidateModule(
      mod, invalidatedModules, timestamp, true,
    )

    if (needFullReload) continue
    if (hasDeadEnd) { needFullReload = hasDeadEnd; continue }

    updates.push(...boundaries.map(({ boundary, acceptedVia, isWithinCircularImport }) => ({
      type: `${boundary.type}-update`,   // js-update 或 css-update
      timestamp,
      path: boundary.url,
      acceptedPath: acceptedVia.url,
      explicitImportRequired: boundary.type === 'js'
        ? isExplicitImportRequired(acceptedVia.url) : false,
      isWithinCircularImport,
      firstInvalidatedBy,
    })))
  }

  if (needFullReload || isClientHtmlChange) {
    hot.send({ type: 'full-reload', triggeredBy, path: ... })
    return
  }
  hot.send({ type: 'update', updates })
}
```

`type` 来自 boundary 的类型：`js` → `js-update`，`css` → `css-update`。注意 WebSocket 顶层消息永远是 `update`，`js-update` / `css-update` 是 `updates[]` 数组项的类型。

触发 full reload 的条件有四类：

1. 完全没有匹配的模块
2. `propagateUpdate()` 返回 dead end（既不自接受，也没有接受它的 importer）
3. `firstInvalidatedBy` 与某个 `acceptedVia` 相同——`hot.invalidate()` 引发的循环更新
4. client 环境的 HTML 文件变化

错误路径也会发消息：插件 hook 抛错时发 `type: 'error'`；模块被裁剪时 `handlePrunedModules()` 发 `type: 'prune'`。

## 四、客户端：收到消息之后做什么

`src/client/client.ts` 里的 `handleMessage()` 是个完整的 switch：

```ts
async function handleMessage(payload: HotPayload) {
  const activeHmrClient = bundledDevClient ?? hmrClient
  switch (payload.type) {
    case 'connected': ...
    case 'update': ...
    case 'custom': ...       // 含 vite:ws:disconnect 的恢复逻辑
    case 'full-reload': ...
    case 'prune': ...
    case 'error': ...
    case 'ping': ...
    case 'bundled-dev-update': ...
  }
}
```

### js-update：拼接时间戳重新 import

客户端不做网络请求，而是用动态 `import()` 重新加载模块，关键在 URL 拼接：

```ts
const [acceptedPathWithoutQuery, query] = acceptedPath.split(`?`)
const moduleUrl =
  `${acceptedPathWithoutQuery}?${explicitImportRequired ? 'import&' : ''}` +
  `t=${timestamp}${query ? `&${query}` : ''}`
const browserUrl = moduleUrlToBrowserUrl(moduleUrl, base)
const importPromise = import(/* @vite-ignore */ browserUrl)
```

`?t=<timestamp>` 让浏览器把这次 import 当成全新资源。`explicitImportRequired` 会插入 `import&`，用于文件扩展名缺失的场景。

如果 boundary 在循环依赖里，更新失败时会降级：

```ts
if (isWithinCircularImport) {
  importPromise.catch(() => {
    console.info(`[hmr] ${acceptedPath} failed to apply HMR as it's within a circular import. Reloading page...`)
    pageReload()
  })
}
```

`js-update` 交给 `hmrClient.queueUpdate(update)` 排队，`applyUpdate` / dispose 等回调逻辑在 `src/shared/hmr.ts` 的 `HMRClient` 里。

### css-update：克隆 link，避免 FOUC

CSS 不用 JS 模块那套，而是换 `<link>`：

```ts
const moduleUrl = `${searchUrl}${searchUrl.includes('?') ? '&' : '?'}t=${timestamp}`
const newLinkTag = el.cloneNode() as HTMLLinkElement
newLinkTag.href = new URL(browserUrl, el.href).href

const removeOldEl = () => { el.remove(); console.debug(`[vite] css hot updated: ${searchUrl}`); resolve() }
newLinkTag.addEventListener('load', removeOldEl)
newLinkTag.addEventListener('error', removeOldEl)
outdatedLinkTags.add(el)
el.after(newLinkTag)
```

先插入新 link、等它加载完成再移除旧的——直接改 `href` 会造成样式闪烁（FOUC）。

### full-reload：20ms 去抖

```ts
const debounceReload = (time: number) => {
  let timer: ReturnType<typeof setTimeout> | null
  return () => {
    if (timer) { clearTimeout(timer); timer = null }
    timer = setTimeout(() => location.reload(), time)
  }
}
export const pageReload = debounceReload(20)
```

一次保存可能触发多个更新消息，20ms 去抖避免重复刷新。

### WebSocket 断线恢复

连接用 `createWebSocketModuleRunnerTransport`，协议名 `vite-hmr`。如果连不上且端口是从页面推断的，会退回 `__HMR_DIRECT_TARGET__` 直连。

断线后不是简单重连，而是轮询等待服务恢复：

```ts
async function waitForSuccessfulPingInternal(socketUrl, visibilityManager, ms = 1000) {
  async function ping() {
    const socket = new WebSocket(socketUrl, 'vite-ping')
    // open → true，error → false
  }
  if (await ping()) return
  await wait(ms)
  while (true) {
    if (visibilityManager.currentState === 'visible') {
      if (await ping()) break
      await wait(ms)
    } else {
      await waitForWindowShow(visibilityManager)
    }
  }
}
```

协议名是 `vite-ping`，页面不可见时暂停主动探测。实现上优先用 SharedWorker 跑轮询（避免多标签页重复探测），不支持时才回退到主线程。恢复后 `location.reload()`。

### import.meta.hot 的注入

客户端只导出工厂：

```ts
export function createHotContext(moduleUrl: string): ViteHotContext {
  return new HMRContext(hmrClient, moduleUrl)
}
```

真正的注入发生在 `importAnalysis` 转换模块时，给每个模块加上：

```js
import { createHotContext as __vite__createHotContext } from "/@vite/client";
import.meta.hot = __vite__createHotContext("/src/foo.ts");
```

HMRContext 提供 `accept` / `dispose` / `prune` / `decline` / `invalidate` / `on`，实现在 `src/shared/hmr.ts`。

## 五、把一次保存串起来

```text
保存 src/Button.tsx
  → chokidar change 事件
  → 各环境 pluginContainer.watchChange()
  → 各环境 moduleGraph.onFileChange() → invalidateModule（软/硬失效）
  → handleHMRUpdate()
      ├─ 是配置/env？→ restart server
      ├─ hotUpdate 插件 hook 过滤模块
      └─ 所有环境并行 hmr()
          → updateModules()
              → propagateUpdate() 沿 importers 找 boundary
              → 找到：send { type: 'update', updates: [js-update...] }
              → 没找到：send { type: 'full-reload' }
  → 浏览器 handleMessage()
      ├─ js-update → import(url + '?t=' + timestamp)
      ├─ css-update → 克隆 <link>，加载后移除旧的
      └─ full-reload → pageReload()（20ms 去抖）
```

## 六、小结

- `createServer()` 的六段流程里，ws 早于 Environment 创建；中间件顺序决定请求命运；`reflexServer` 让 restart 保持实例身份
- 模块图用软/硬两档失效：软失效保留 transformResult，只换 import 时间戳；硬失效重跑整个转换链
- `propagateUpdate()` 沿 importers 找 boundary，三种 accept 形态（自接受、导出接受、依赖接受），找不到就 full reload
- 客户端用动态 `import()` + `?t=` 时间戳完成 JS 更新，用克隆 link 完成 CSS 更新，全量刷新做 20ms 去抖
- 断线后通过 `vite-ping` 协议轮询，SharedWorker 负责跨标签页去重

下一篇转到生产构建：读 `build.ts` 里 Rolldown 如何接管打包，以及兼容层怎么把 esbuild / Rollup 的旧配置翻译过去。
