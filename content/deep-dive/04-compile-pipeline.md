---
title: 04 · 编译链路：从 Rsbuild 配置到 Rspack Compiler
slug: 04-compile-pipeline
num: "S4"
order: 24
summary: 拆解 generateRspackConfig、createCompiler 与 build，看清 dev/build 两条生命周期的完整顺序。
digest: 这是源码阅读的主干：配置经过 modifyBundlerChain 与 modifyRspackConfig 变成 Rspack 配置，再创建 Compiler，最后 run/watch 触发各阶段 hook。本文按真实调用链逐段分析。
demo: demos/05-pipeline-lab.html
demoTitle: 构建流水线：逐步播放 dev / build 生命周期
group: build-tool
---

# 04 · 编译链路：从 Rsbuild 配置到 Rspack Compiler

## 总览

```
initConfigs()
   ↓
createCompiler()
   ├─ generateRspackConfig()  × N 个环境
   │    ├─ modifyBundlerChain()
   │    └─ modifyRspackConfig()
   ├─ onBeforeCreateCompiler
   ├─ rspack(configs) → Compiler / MultiCompiler
   └─ onAfterCreateCompiler
   ↓
build() 或 createDevServer().listen()
   ├─ onBeforeBuild / onBeforeDevCompile
   ├─ onBeforeEnvironmentCompile
   ├─ compiler.run() / compiler.watch()
   ├─ onAfterEnvironmentCompile
   └─ onAfterBuild / onAfterDevCompile
```

## generateRspackConfig：配置转换的核心

`rspackConfig.ts` 中的函数：

```ts
export async function generateRspackConfig({ target, context, environmentName }) {
  const chainUtils = getChainUtils(
    target,
    context.environments[environmentName],
    context.environments,
  );

  const chain = await modifyBundlerChain(context, { ...chainUtils, bundler: rspack });
  let rspackConfig = chain.toConfig();

  rspackConfig = await modifyRspackConfig(context, rspackConfig, chainUtils);
  validateRspackConfig(rspackConfig, context.logger);

  return rspackConfig;
}
```

三步很清楚：

1. `getChainUtils` 准备上下文：`rspack`、`environment`、`env`、`isDev`、`isProd`、`target`、`CHAIN_ID`、`HtmlPlugin`；
2. `modifyBundlerChain` 用 rspack-chain 生成配置并触发插件 hook；
3. `chain.toConfig()` 得到普通对象后，再触发 `modifyRspackConfig`。

`configChain.ts` 中的 `modifyBundlerChain` 会按固定顺序应用：

- 内置插件对 chain 的修改；
- `api.modifyBundlerChain` hook；
- 用户的 `tools.bundlerChain` 配置。

## modifyRspackConfig 与 tools.rspack 的顺序

源码里这一点写得很明确：

```ts
[currentConfig] = await context.hooks.modifyRspackConfig.callChain({ ... });

if (utils.environment.config.tools?.rspack) {
  currentConfig = await reduceConfigsWithContext({
    initial: currentConfig,
    config: toolsRspackConfig,
    ctx: utils,
    mergeFn: (...args) => { currentConfig = merge(...args); return currentConfig; },
  });
}
```

所以顺序是：`modifyRspackConfig` → `tools.rspack`。`tools.rspack` 可以覆盖 hook 的修改，反过来不行。

`validateRspackConfig` 还会拦两类常见错误：

- 把 Rsbuild 插件当成 Rspack 插件放进 `config.plugins`；
- 在 Rspack 配置里写 `devServer`（应该用 Rsbuild 的 `server.*`）。

## createCompiler.ts

`createCompiler` 会：

1. 调用 `initConfigs` 拿到 `rspackConfigs`；
2. 依次触发 `onBeforeCreateCompiler`；
3. 调用 `rspack(configs)` 创建 `Compiler` 或 `MultiCompiler`；
4. 触发 `onAfterCreateCompiler`；
5. 返回 `{ compiler, bundlerConfigs }`。

`createRsbuild.ts` 里的包装则是：

```ts
const createCompiler = async () => {
  initAction();
  const result = await baseCreateCompiler({ context, pluginManager, rsbuildOptions });
  return result.compiler;
};
```

## build.ts：执行生产构建

```ts
export const build = async (initOptions, buildOptions = {}) => {
  const { watch } = buildOptions;
  const { compiler, rspackConfigs } = await createCompiler(initOptions);

  registerBuildHook({ context, rspackConfigs, compiler, isWatch: Boolean(watch), ... });

  if (watch) {
    compiler.watch(watchOptions, (err) => { if (err) logger.error(err); });
    closeCompiler = () => new Promise((resolve) => compiler.close(() => resolve()));
  } else {
    stats = await new Promise((resolve, reject) => {
      compiler.run((err, stats) => {
        compiler.close((closeErr) => {
          if (err) reject(err);
          else if (context.buildState.hasErrors) reject(new Error('Rspack build failed.'));
          else resolve(stats);
        });
      });
    });
  }

  return { stats, close };
};
```

几个设计点：

- `registerBuildHook` 在 `createCompiler` 之后调用，挂接 `run` / `watchRun` / `done`；
- `compiler.close()` 在每次构建后调用，避免重复 `run` 破坏产物；
- 构建错误通过 `buildState.hasErrors` 转成顶层 reject；
- watch 模式注册 `watchFilesForRestart`，支持配置变更重启。

## dev 与 build 的 hook 顺序差异

`hooks.ts` 里 `registerDevHook` 与 `registerBuildHook` 结构几乎一样，只是把事件 hook 换成 dev 版本。

### build

```
modifyRsbuildConfig
modifyEnvironmentConfig
modifyBundlerChain
modifyRspackConfig
onBeforeCreateCompiler
onAfterCreateCompiler
onBeforeBuild
onBeforeEnvironmentCompile
modifyHTMLTags
modifyHTML
onAfterEnvironmentCompile
onAfterBuild
onCloseBuild
onExit
```

### dev

```
modifyRsbuildConfig
modifyEnvironmentConfig
onBeforeStartDevServer
modifyBundlerChain
modifyRspackConfig
onBeforeCreateCompiler
onAfterCreateCompiler
onBeforeDevCompile
onBeforeEnvironmentCompile
onAfterStartDevServer
modifyHTMLTags
modifyHTML
onAfterEnvironmentCompile
onAfterDevCompile
onCloseDevServer
onExit
```

热更新重编译时，只会重走后半段：

```
onBeforeDevCompile → onBeforeEnvironmentCompile → modifyHTMLTags → modifyHTML
→ onAfterEnvironmentCompile → onAfterDevCompile
```

这也是写插件时的一个重要判断依据：**初始化逻辑放在 setup，重编译相关的逻辑放在 hook 回调**。

## MultiCompiler 的竞态处理

多环境时，`onCompileDone` 用 `generation` 与 `compilationGeneration` 两个计数器：

- `invalid` / `watchRun` 时递增 `generation`，表示新一轮编译开始；
- `done` 回调中如果发现自己的 generation 已过期，就跳过异步环境 hook。

这避免 watch 模式下旧编译的异步回调污染新编译结果。

## 小结

编译链路可以记成四个动词：

```
归一化 → 生成配置 → 创建 Compiler → 执行并广播 hook
```

下一篇看 dev server 与 HMR 如何接入这条链路。
