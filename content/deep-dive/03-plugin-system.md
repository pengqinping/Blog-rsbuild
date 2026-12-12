---
title: 03 · 插件系统：hook 是怎么跑起来的
slug: 03-plugin-system
num: "S3"
order: 23
summary: 深入 hooks.ts、pluginManager.ts 与 initPluginAPI：hook 分组、chain/batch 语义和插件 API 的生成方式。
digest: Rsbuild 的插件系统由三块组成：hook 容器、插件管理器和插件 API。本文结合真实源码解释 pre/default/post 排序、callChain 与 callBatch 的区别，以及 api 方法如何映射到内部 hook。
demo: demos/04-hook-lab.html
demoTitle: Hook 实验室：pre/default/post 与 callChain / callBatch
group: build-tool
---

# 03 · 插件系统：hook 是怎么跑起来的

## 三个核心文件

| 文件 | 职责 |
| --- | --- |
| `hooks.ts` | 定义 hook 容器、创建所有 hook、把 hook 桥接到 Rspack compiler |
| `pluginManager.ts` | 插件注册、去重、环境匹配、查询 |
| `initPlugins.ts` | 创建插件 API（`initPluginAPI`），把 api 方法映射到 hook |

注意：`initPlugins.ts` 里最核心的导出是 `initPluginAPI`，而内置插件的注册发生在 `createRsbuild.ts` 的 `applyDefaultPlugins`。

## hook 的两种实现

`hooks.ts` 提供两个工厂函数。

### createAsyncHook：全局 hook

```ts
export function createAsyncHook() {
  const preGroup = [];
  const postGroup = [];
  const defaultGroup = [];

  const register = (cb, once) => {
    const { handler, order } = isFunction(cb) ? { handler: cb } : cb;
    let group = defaultGroup;
    if (order === 'pre') group = preGroup;
    else if (order === 'post') group = postGroup;
    if (!once) { group.push(handler); return; }
    // once 逻辑：执行后从数组移除
  };

  const callChain = async (...params) => {
    const callbacks = [...preGroup, ...defaultGroup, ...postGroup];
    for (const callback of callbacks) {
      const result = await callback(...params);
      if (result !== SKIP_CALLBACK && result !== undefined) {
        params[0] = result;
      }
    }
    return params;
  };

  const callBatch = async (...params) => {
    const callbacks = [...preGroup, ...defaultGroup, ...postGroup];
    const results = [];
    for (const callback of callbacks) results.push(await callback(...params));
    return results;
  };

  return { tap, tapOnce, callChain, callBatch };
}
```

关键点：

- 三组数组保证 `pre → default → post` 的顺序，同组内按注册顺序；
- `callChain` 会把非 `undefined` 的返回值写回第一个参数，形成链式修改；
- `callBatch` 收集所有返回值，用于事件通知；
- `tapOnce` 用 `SKIP_CALLBACK` Symbol 防止并发时的重复执行。

### createEnvironmentAsyncHook：环境 hook

环境 hook 多了 `tapEnvironment({ environment, handler })`，调用时用 `callChain({ environment, args })` 或 `callBatch({ environment, args })`，内部会跳过不匹配环境的 callback：

```ts
if (environment && callback.environment && callback.environment !== environment) {
  continue;
}
```

`initHooks()` 里定义了所有 hook 实例：

```ts
return {
  onExit: createAsyncHook(),
  onRestart: createAsyncHook(),
  // ...全局事件 hook
  modifyRsbuildConfig: createAsyncHook(),
  modifyHTML: createEnvironmentAsyncHook(),
  modifyHTMLTags: createEnvironmentAsyncHook(),
  modifyRspackConfig: createEnvironmentAsyncHook(),
  modifyBundlerChain: createEnvironmentAsyncHook(),
  modifyEnvironmentConfig: createEnvironmentAsyncHook(),
  onBeforeEnvironmentCompile: createEnvironmentAsyncHook(),
  onAfterEnvironmentCompile: createEnvironmentAsyncHook(),
};
```

## pluginManager.ts：插件注册与管理

插件管理器负责：

- `addPlugins`：扁平化、过滤 falsy、按名称去重、按 pre/default/post 排序；
- `getPlugins` / `removePlugins` / `isPluginExists`；
- `isEnvironmentMatch`：判断插件属于哪个环境。

排序规则与 hook 一致：带 `order: 'pre'` 的插件先 setup，`post` 最后。这很重要，因为插件 setup 时注册 hook，注册顺序直接决定同组 hook 的执行顺序。

## initPluginAPI：api 方法从哪来

`initPluginAPI({ context, pluginManager })` 返回一个函数 `(environment?) => RsbuildPluginAPI`。它会：

1. 用 `createPublicContext(context)` 生成只读 `api.context`；
2. 定义 `getRsbuildConfig`、`getNormalizedConfig`、`expose`、`useExposed`；
3. 定义 `transform`、`processAssets`、`resolve` 等扩展 API；
4. 把所有 hook 的 `tap` 包装成 api 方法。

包装方式很直接：

```ts
return (environment?: string) => ({
  context: publicContext,
  logger: context.logger,
  getRsbuildConfig,
  getNormalizedConfig,
  modifyRsbuildConfig: hooks.modifyRsbuildConfig.tap,
  onBeforeBuild: hooks.onBeforeBuild.tap,
  onAfterBuild: hooks.onAfterBuild.tap,
  modifyHTMLTags: (handler) => {
    hooks.modifyHTMLTags.tapEnvironment({ environment, handler });
  },
  modifyRspackConfig: (handler) => {
    hooks.modifyRspackConfig.tapEnvironment({ environment, handler });
  },
  // ...
});
```

所以：

- 全局 hook 的 api 方法就是 `hook.tap`；
- 环境 hook 的 api 方法会把当前插件注册时的 `environment` 一起传给 `tapEnvironment`；
- `rsbuild` 实例上的同名方法来自同一个 api 对象，行为完全一致。

## transform / processAssets 的桥接

`initPluginAPI` 中注册了一个 `modifyBundlerChain` hook，插入名为 `RsbuildCorePlugin` 的 Rspack 插件：

```ts
hooks.modifyBundlerChain.tap((chain, { target, environment }) => {
  class RsbuildCorePlugin {
    apply(compiler) {
      compiler.hooks.thisCompilation.tap(pluginName, (compilation) => {
        compilation.hooks.processAssets.tapPromise(
          { name: pluginName, stage: mapProcessAssetsStage(descriptor.stage) },
          async (assets) => handler({ assets, compiler, compilation, environment, sources }),
        );
      });
    }
  }
  chain.plugin(pluginName).use(RsbuildCorePlugin);
});
```

`api.transform` 则创建一条 module rule，使用包内的 `transformLoader.mjs`，并把 handler 存到 `compiler.__rsbuildTransformer` 中按 id 取用。

这就是 Rsbuild 插件 API 比直接写 Rspack 插件简洁的原因：**它替你处理了 rule、loader、compilation hook 的样板代码**。

## 一次 build 中的 hook 顺序

源码 `hooks.ts` 的 `registerBuildHook` 把 Rsbuild hook 接到 Rspack Compiler：

```ts
compiler.hooks.run.tapPromise(name, async () => {
  await beforeCompile();          // onBeforeBuild
  await beforeEnvironmentCompile(0); // onBeforeEnvironmentCompile
});

compiler.hooks.done.tapPromise('rsbuild:done', async (stats) => {
  await onEnvironmentDone(0, stats); // onAfterEnvironmentCompile
  await onDone(stats);               // onAfterBuild
});
```

对 `MultiCompiler`，`done` 通过每个子 compiler 的 `done` hook 收集 stats，全部完成后才调用一次 `onAfterBuild`，并用 generation 计数避免 watch 重编译时的异步竞态。

## 小结

插件系统的三个核心文件各司其职：

| 文件 | 职责 |
| --- | --- |
| `hooks.ts` | 定义 hook 数据结构与调用语义（pre/default/post、chain/batch） |
| `pluginManager.ts` | 管理插件生命周期与顺序 |
| `initPlugins.ts` | 生成插件 API，把高层 API 桥接到底层 Rspack hook |

下一篇看配置怎样变成 Rspack 配置，以及 Compiler 如何被创建和执行。
