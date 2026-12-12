---
title: 01 · 实例诞生：createRsbuild 与 Context
slug: 01-create-rsbuild
num: "S1"
order: 21
summary: 逐段拆解 createRsbuild：环境变量、配置加载、context 创建、插件初始化和方法组装。
digest: createRsbuild 是 Rsbuild 的总装配线。本文按真实源码顺序拆解它做了哪些事，并解释 context 中每个字段的用途以及只读 Proxy 的设计意图。
group: build-tool
---

# 01 · 实例诞生：createRsbuild 与 Context

## 入口函数

`packages/core/src/createRsbuild.ts` 中，导出函数是：

```ts
export async function createRsbuild(
  options: CreateRsbuildOptions = {},
): Promise<RsbuildInstance>
```

它接收 `cwd`、`config`、`rsbuildConfig`、`loadEnv`、`callerName`、`environment` 等选项，返回一个 Rsbuild 实例。

## 第一步：加载环境变量

```ts
const envs = options.loadEnv
  ? loadEnv({ cwd: options.cwd, ...(typeof options.loadEnv === 'boolean' ? {} : options.loadEnv) })
  : null;
```

`loadEnv.ts` 负责读取 `.env` 系列文件，区分公开变量。随后 `applyEnvsToConfig` 把它们写入配置：

```ts
config.source.define = {
  ...envs.publicVars,
  ...config.source.define,
};
```

注意合并顺序：**用户显式定义的 `source.define` 优先级更高**。

同时，env 文件路径会被加入：

- `dev.watchFiles`，类型为 `restart`；
- `performance.buildCache.buildDependencies`。

这就解释了为什么改 `.env` 会重启 dev server，以及缓存为什么不会错误命中。

## 第二步：处理配置来源

```ts
const configOrFactory = options.config ?? options.rsbuildConfig;
let config = isFunction(configOrFactory) ? await configOrFactory() : configOrFactory;

if (isLoadConfigResult(config)) {
  loadConfigResult = config;
  config = config.content;
}
config ||= {};
```

配置可以是：

- 普通对象；
- 返回对象的函数（异步也支持）；
- `loadConfig()` 的结果对象（含 `content`、`filePath`、`dependencies`）。

CLI 走的是最后一种，因为它还要知道配置文件依赖了哪些文件，以便监听重启。

## 第三步：创建 logger

```ts
const logger = config.customLogger ??
  createLogger({ ...defaultLogger.options, level: defaultLogger.level });

if (config.logLevel && !isDebug()) {
  logger.level = config.logLevel;
}
```

每个实例有独立 logger，避免多个 Rsbuild 实例之间日志级别互相污染。

## 第四步：创建 context

```ts
const pluginManager = createPluginManager(logger);
const context = await createContext(
  resolvedOptions, config, logger, loadConfigResult,
);
const getPluginAPI = initPluginAPI({ context, pluginManager });
context.getPluginAPI = getPluginAPI;
const globalPluginAPI = getPluginAPI();
```

`createContext.ts` 里做了这些事：

```ts
const rootPath = userConfig.root
  ? ensureAbsolutePath(cwd, userConfig.root)
  : cwd;

const rsbuildConfig = await withDefaultConfig(rootPath, userConfig);
const cachePath = join(rootPath, 'node_modules', '.cache');
const hooks = initHooks();

return {
  version: RSBUILD_VERSION,
  rootPath,
  configFile,
  configFileDependencies,
  distPath: '',
  cachePath,
  logger,
  callerName: options.callerName,
  bundlerType: 'rspack',
  environments: {},
  environmentList: [],
  hooks,
  restartManager: createRestartManager({ ... }),
  config: { ...rsbuildConfig },
  originalConfig: userConfig,
  buildState: { stats: null, status: 'idle', hasErrors: false, time: {} },
};
```

几个值得注意的字段：

| 字段 | 用途 |
| --- | --- |
| `originalConfig` | 用户原始配置，供 `getRsbuildConfig('original')` 读取 |
| `config` | 合并默认值后、可被插件修改的当前配置 |
| `normalizedConfig` | 归一化后的完整配置，由 `initConfigs` 填充 |
| `environments` / `environmentList` | 按名称与索引访问环境上下文 |
| `buildState` | 记录 stats、状态、是否有错误、各环境耗时 |
| `hooks` | 所有生命周期 hook 实例 |
| `restartManager` | 管理配置变更后的重启 |

## Context 的只读保护

`createContext.ts` 提供两个 Proxy：

```ts
export function createPublicContext(context) {
  const exposedKeys = ['action', 'version', 'rootPath', 'configFile',
    'configFileDependencies', 'distPath', 'devServer', 'cachePath',
    'callerName', 'bundlerType'];

  return new Proxy(context, {
    get(target, prop) {
      if (exposedKeys.includes(prop)) return target[prop];
      return undefined;
    },
    set(target, prop, newValue) {
      target.logger.error(`Context is readonly...`);
      return true;
    },
  });
}
```

`api.context` 拿到的是这个 public context：只能读白名单字段，写入会被拦下并打印错误。环境上下文也用 Proxy 保护，唯一可写字段是 `manifest`。

这是典型的**核心状态受控暴露**：插件能读到必要的构建信息，但不能任意篡改内部状态。

## 第五步：注册插件

```ts
applyDefaultPlugins(pluginManager, context);
```

内置插件按严格顺序注册，源码注释里特别说明：`pluginCleanOutput()` 必须在 `pluginHtml()` 之前，否则清理目录时可能把刚生成的 HTML 删掉。

之后才处理用户配置中的插件：

```ts
if (config.plugins) {
  const plugins = await getFlattenedPlugins(config.plugins);
  rsbuild.addPlugins(plugins);
}

if (config.environments) {
  // 按环境注册 environmentConfig.plugins
}
```

`getFlattenedPlugins` 会递归 `flat(Infinity)` 并 `await` 所有 Promise，所以插件配置支持嵌套数组和异步插件。

## 第六步：组装实例方法

返回的 `rsbuild` 对象是几组方法的集合：

```ts
const rsbuild = {
  logger,
  build,
  preview,
  startDevServer,
  createCompiler,
  createDevServer,
  inspectConfig,
  initConfigs,
  ...pick(pluginManager, [
    'addPlugins', 'getPlugins', 'removePlugins', 'isPluginExists',
  ]),
  ...pick(globalPluginAPI, [
    'context', 'expose', 'getRsbuildConfig', 'getNormalizedConfig',
    'modifyEnvironmentConfig', 'modifyRsbuildConfig',
    'onBeforeBuild', 'onAfterBuild', 'onBeforeStartDevServer', ...
  ]),
};
```

也就是说，JavaScript API 上的 `rsbuild.onBeforeBuild()` 和插件里的 `api.onBeforeBuild()` 本质是**同一个 hook 的两个入口**。

## action 的设置

每个命令入口都会先设置 `context.action` 与 `NODE_ENV`：

```ts
const build = async (options = {}) => {
  context.action = 'build';
  if (!getNodeEnv()) setNodeEnv('production');
  return baseBuild({ context, pluginManager, rsbuildOptions }, options);
};

const startDevServer = async (options = {}) => {
  context.action = 'dev';
  if (!getNodeEnv()) setNodeEnv('development');
  // ...
};
```

`context.action` 会影响后续行为，比如 dev 模式下才生成 `webSocketToken`。

## 小结

`createRsbuild` 自己不实现任何构建逻辑，它做的是：

```
解析输入 → 建 context → 建插件系统 → 注册插件 → 把方法拼成实例
```

真正干活的是 `build()`、`startDevServer()` 里调用的 `initConfigs` 和 `createCompiler`，这就是后面两篇的主题。
