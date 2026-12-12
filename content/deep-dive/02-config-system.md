---
title: 02 · 配置系统：从文件到归一化配置
slug: 02-config-system
num: "S2"
order: 22
summary: 拆解 loadConfig、defaultConfig、mergeConfig、initConfigs 与多环境配置生成过程。
digest: 用户写的配置只是起点。Rsbuild 会加载默认值、注入环境变量、执行插件 hook、按环境拆分并归一化，最后才交给 Rspack。本文沿源码走完这条链路。
group: build-tool
---

# 02 · 配置系统：从文件到归一化配置

## 配置链路总览

```
rsbuild.config.ts
   │  loadConfig.ts（jiti 加载 TS/ESM）
   ▼
userConfig
   │  withDefaultConfig()（defaultConfig.ts）
   ▼
config（含默认值）
   │  modifyRsbuildConfig（全局 hook）
   ▼
initConfigs.ts
   ├─ 拆成 environments 配置
   ├─ modifyEnvironmentConfig（每个环境）
   └─ normalizeConfig → context.normalizedConfig
   ▼
generateRspackConfig()
```

## loadConfig.ts：加载配置文件

CLI 需要用 jiti 加载 TypeScript / ESM 配置，并返回：

```ts
type LoadConfigResult = {
  content: RsbuildConfig;
  filePath: string;
  dependencies: string[];
};
```

`filePath` 与 `dependencies` 会进入 `context`，供重启监听使用：配置文件 import 的其他文件变化时，dev server 也会重启。

## defaultConfig.ts：默认值从哪里来

`withDefaultConfig(rootPath, userConfig)` 把用户配置与内置默认值合并。默认值覆盖：

- `source.entry`：默认入口；
- `output.distPath`、`filename`、`assetPrefix`；
- `html.title`、`template`、`mountId`；
- `server.port`、`host`；
- `dev.hmr`；
- `performance` 相关开关。

读配置问题时，第一站应该是这个文件：很多你以为「自动发生」的行为，都是这里写死的默认值。

## mergeConfig.ts：合并规则

Rsbuild 使用 `rspack-merge` 做深合并。对象递归合并，数组拼接。插件可以用导出的 `mergeRsbuildConfig` 做同样的合并：

```ts
import { mergeRsbuildConfig } from '@rsbuild/core';

api.modifyRsbuildConfig((config) => {
  return mergeRsbuildConfig(config, {
    html: { title: '新标题' },
  });
});
```

源码里还有一个细节：`initPluginAPI` 暴露的 `getRsbuildConfig(type)` 支持三种视图：

| type | 返回 | 时机 |
| --- | --- | --- |
| `original` | `context.originalConfig` | 用户原始配置，无默认值 |
| `current` | `context.config` | 已合并默认值，可能被插件修改 |
| `normalized` | `context.normalizedConfig` | 完整归一化结果，填充完默认值 |

在 `modifyRsbuildConfig` 之前调用 `getNormalizedConfig()` 会抛错：

```ts
throw new Error('Cannot access normalized config until modifyRsbuildConfig is called.');
```

## initConfigs.ts：拆分与归一化

`createRsbuild.ts` 中的 `initConfigs` 包装了 `baseInitConfigs`：

```ts
const initConfigs = async (options?: InitConfigsOptions) => {
  if (context.action && options?.action && context.action !== options.action) {
    throw new Error('initConfigs() can only be called with the same action type.');
  }
  if (options?.action) context.action = options.action;

  const { rspackConfigs } = await baseInitConfigs({
    context, pluginManager, rsbuildOptions: resolvedOptions,
  });
  return rspackConfigs;
};
```

`baseInitConfigs` 内部做三件关键事：

1. 调用 hook 修改基础配置；
2. 为每个 `environment` 生成一份配置，并触发 `modifyEnvironmentConfig`；
3. 归一化配置，写入 `context.normalizedConfig`，并更新 `context.environments` / `environmentList`。

## createContext.ts 中的环境上下文

`updateEnvironmentContext` 为每个环境生成只读上下文：

```ts
const environmentContext = {
  index,
  name,
  distPath: getAbsoluteDistPath(context.rootPath, config),
  entry,
  browserslist,
  htmlPaths,
  tsconfigPath,
  config,
  webSocketToken,
};
```

其中几个字段的计算值得注意：

- `browserslist`：优先读项目中的 browserslist 配置，`target` 为 `web`/`web-worker` 时生效；否则用 `DEFAULT_BROWSERSLIST[target]`；
- `htmlPaths`：只有 `target === 'web'` 且 `htmlPlugin !== false` 时才生成，遍历 entry 计算 HTML 输出路径；
- `webSocketToken`：仅 dev 模式生成，值为 rootPath + 环境名的哈希，用于 HMR 连接隔离。

`updateContextByNormalizedConfig` 还会取所有环境 `distPath` 的公共父目录，作为 `context.distPath`。

## 环境变量的处理

`applyEnvsToConfig` 已在上一篇讲过，这里补一个细节：`loadEnv` 返回 `publicVars` 与 `filePaths`。公开变量进入 `source.define`，文件进入重启监听和构建缓存依赖。

## 配置检查：inspectConfig.ts

```ts
const { rsbuildConfig, environmentConfigs, bundlerConfigs } =
  await rsbuild.inspectConfig({ writeToDisk: true });
```

它内部复用 `baseInitConfigs`，因此 inspect 看到的是**真实参与构建**的配置，而不是你以为的配置。

## 常见困惑解答

**Q：为什么 `modifyRsbuildConfig` 里读不到最终配置？**

因为此时还没做环境拆分与归一化。要读最终值，用 `onBeforeBuild` 里的 `api.getNormalizedConfig()`。

**Q：插件改了配置但另一个环境也变了？**

说明你用了全局 hook。环境专属修改应该使用 `modifyEnvironmentConfig`，并判断 `name`。

**Q：`tools.rspack` 和 `modifyRspackConfig` 谁后执行？**

`tools.rspack` 后执行，所以它能覆盖前者。源码 `rspackConfig.ts` 中先调用 hook，再用 `reduceConfigsWithContext` 处理 `tools.rspack`。

## 小结

配置系统的设计目标很明确：**用户写简单配置，插件在受控节点修改，最终生成完整的 Rspack 配置**。理解这三个阶段，绝大多数「配置没生效」问题都能定位。
