---
title: 06 · 调试、排错与构建产物分析
slug: 06-debug
num: "R6"
order: 16
level: 高级
summary: 用 inspect、日志与 Rsdoctor 看清构建过程，系统处理常见报错与产物问题。
digest: 构建工具出问题时最费时间的是「不知道哪一层出的错」。本文给你一套从配置、插件到产物的排查路径，并把常见错误信息对应到具体原因。
group: build-tool
---

# 06 · 调试、排错与构建产物分析

## 先看配置：rsbuild inspect

`rsbuild inspect` 会把Rsbuild 配置、环境配置和生成的 Rspack 配置输出出来，可写到磁盘：

```bash
npx rsbuild inspect
```

JavaScript API 也可以：

```ts
const rsbuild = await createRsbuild();
const { rsbuildConfig, environmentConfigs, bundlerConfigs } =
  await rsbuild.inspectConfig({ writeToDisk: true });
```

排查配置问题时，先问自己：

1. 我写的配置在归一化结果里出现了吗？
2. 插件的 `modifyRspackConfig` 改到的是哪一个环境的配置？
3. `tools.rspack` 的修改是否覆盖了插件的修改？

## 看日志：logLevel 与 DEBUG

```ts
export default defineConfig({
  logLevel: 'verbose',
});
```

Rsbuild 内部大量使用 `logger.debug`，调试模式下会打印插件注册、hook 调用等关键节点。源码里的 `logger.ts` 提供统一的 `info/warn/error/debug/ready/start` 输出。

## 看产物：Rsdoctor

Rsdoctor 是 Rstack 生态的构建分析工具，能可视化：

- 模块依赖图与重复依赖；
- loader / plugin 耗时；
- 产物体积构成；
- 构建时序。

安装后按官方指引接入，通常在 `plugins` 中加一个插件即可。对于「构建慢」「包太大」「依赖重复」三类问题，它比肉眼翻 stats 高效得多。

## 常见错误对照表

| 报错 / 现象 | 常见原因 | 排查方向 |
| --- | --- | --- |
| `Rspack build failed.` | 编译阶段有 error | 看上方 stats 中的模块错误；`context.buildState.hasErrors` 会触发这个顶层错误 |
| `"xxx" appears to be an Rsbuild plugin. It cannot be used as an Rspack plugin.` | 把 Rsbuild 插件放进了 Rspack 的 `plugins` | 用 `plugins` 配置注册；Rspack 插件才放进 `modifyRspackConfig` |
| `Find invalid Rspack config: "devServer"` | 在 Rspack 配置里写 `devServer` | 改用 Rsbuild 的 `server.*` 配置 |
| `Cannot access normalized config until modifyRsbuildConfig is called` | 过早调用 `getNormalizedConfig()` | 在 hook 回调里读取，例如 `onBeforeBuild` |
| `EnvironmentContext is readonly` | 试图修改环境上下文 | 用 `modifyEnvironmentConfig` 改配置 |
| `initConfigs() can only be called with the same action type` | 同一实例用不同 action 多次调用 `initConfigs` | 拆成不同实例或保持 action 一致 |
| 页面刷新正常但 HMR 不生效 | `dev.hmr` 关闭、WebSocket 被代理拦截 | 检查 `dev.hmr`、`server.host`、代理配置 |
| 构建产物 HTML 里脚本 404 | `output.assetPrefix` 与实际部署路径不符 | 改为相对路径或正确 CDN 前缀 |
| 新增插件没生效 | 插件未注册、环境不匹配 | 用 `rsbuild.getPlugins()` 检查 |

## 构建流程中的错误边界

源码 `build.ts` 的执行逻辑很清晰：

```ts
const { compiler, rspackConfigs } = await createCompiler(initOptions);
registerBuildHook({ context, rspackConfigs, compiler, isWatch, ... });

stats = await new Promise((resolve, reject) => {
  compiler.run((err, stats) => {
    compiler.close((closeErr) => {
      if (err) reject(err);
      else if (context.buildState.hasErrors) reject(new Error('Rspack build failed.'));
      else resolve(stats);
    });
  });
});
```

要点：

- `compiler.run` 的 `err` 和构建错误是两条路径；
- 构建错误通过 `context.buildState.hasErrors` 判断；
- 无论成功失败都会调用 `compiler.close()`；
- watch 模式使用 `compiler.watch()`，返回 `{ stats: undefined, close }`。

## CI 中的注意事项

- 缓存 `node_modules/.cache`；
- 用 `NODE_ENV=production` 或 CLI 的 `build` 命令确保生产模式；
- 构建失败时保留 stats 输出；
- 多环境构建注意产物目录不要互相覆盖。

## 一个排查心法

把问题定位到这五层中的一层，再动手：

```
配置文件 → 归一化结果 → Rspack 配置 → Compiler 编译 → 产物 / 浏览器
```

每一层都有对应工具：

| 层 | 工具 |
| --- | --- |
| 配置 | 直接读 `rsbuild.config.ts` |
| 归一化 | `rsbuild inspect` |
| Rspack 配置 | `inspectConfig().bundlerConfigs` |
| 编译 | stats、Rsdoctor、hook 日志 |
| 产物 | 打开 `dist/index.html`、检查资源 URL |

## 到这里你已掌握

入门篇走完了完整链路：创建项目 → 写配置 → 用插件 → 上高级能力 → 排错。接下来进入源码解析篇，看看这些能力在 `packages/core/src` 中是怎么落地的。
