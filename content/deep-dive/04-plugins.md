---
title: 04 · 插件与框架接入：写第一个 Rsbuild 插件
slug: 04-plugins
num: "R4"
order: 14
level: 进阶
summary: 掌握官方插件的用法、插件结构、生命周期 hook 与环境插件，并写出自己的第一个插件。
digest: Rsbuild 的大部分能力都由插件实现。本文从注册官方插件开始，逐步写出一个自定义插件，讲清 name/setup/api 三件套、hook 分类、执行顺序和环境插件的注意事项。
demo: demos/02-plugin-lab.html
demoTitle: 插件实验室：框架插件往编译链里加了什么
group: build-tool
---

# 04 · 插件与框架接入：写第一个 Rsbuild 插件

## 为什么需要插件

Rsbuild 的核心保持轻量，大部分功能由插件实现。源码中 `createRsbuild.ts` 会先注册三十多个内置插件（HTML、CSS、Asset、SWC、SplitChunks、Server 等），然后才注册用户配置里的插件。

官方文档把插件分为：

- **框架插件**：`@rsbuild/plugin-react`、`@rsbuild/plugin-vue`、`@rsbuild/plugin-preact`、`@rsbuild/plugin-svelte`、`@rsbuild/plugin-solid`；
- **通用插件**：Sass、Less、Tailwind CSS、Babel、ESLint、类型检查、图片压缩、MDX、UMD 等；
- **自定义插件**：你自己写的函数。

## 注册官方插件

以 React 为例：

```bash
pnpm add @rsbuild/plugin-react
```

```ts
import { defineConfig } from '@rsbuild/core';
import { pluginReact } from '@rsbuild/plugin-react';

export default defineConfig({
  plugins: [pluginReact()],
});
```

Vue 同理：

```ts
import { pluginVue } from '@rsbuild/plugin-vue';

export default defineConfig({
  plugins: [pluginVue()],
});
```

插件做的核心事情是往构建链里加入 loader / rule / plugin，比如识别 `.tsx`、处理 Vue SFC、注入 React Refresh。

## 插件的结构

Rsbuild 插件是一个函数，返回带 `name` 和 `setup` 的对象：

```ts
import type { RsbuildPlugin } from '@rsbuild/core';

export const pluginHello = (options: { message?: string } = {}): RsbuildPlugin => ({
  name: 'plugin-hello',

  setup(api) {
    api.onAfterBuild(() => {
      console.log(options.message ?? 'hello!');
    });
  },
});
```

三个部分：

| 部分 | 作用 |
| --- | --- |
| 工厂函数 | 接收 options，用闭包保存插件状态 |
| `name` | 插件标识，用于去重与报错定位；推荐 `scope:foo` 或 `plugin-foo` |
| `setup(api)` | 注册 hook、修改配置、调用工具方法 |

注册方式：

```ts
export default defineConfig({
  plugins: [pluginHello({ message: '构建完成' })],
});
```

用 JavaScript API 也可以：

```ts
const rsbuild = await createRsbuild();
rsbuild.addPlugins([pluginHello()]);
```

## 常用的 api 方法

### 修改配置

```ts
api.modifyRsbuildConfig((config) => {
  config.html ||= {};
  config.html.title = '由插件设置';
});

api.modifyEnvironmentConfig((config, { name }) => {
  if (name === 'web') config.output.target = 'web';
});

api.modifyBundlerChain((chain, { isProd }) => {
  chain.devtool(isProd ? false : 'eval-cheap-module-source-map');
});

api.modifyRspackConfig((config, utils) => {
  config.plugins?.push(new MyRspackPlugin());
});
```

执行顺序是：

```
modifyRsbuildConfig → modifyEnvironmentConfig → modifyBundlerChain → modifyRspackConfig → tools.rspack
```

注意两个限制：

1. `modifyRsbuildConfig` 是全局 hook，不能在其中注册新插件（那时插件已初始化完毕）；
2. `modifyRspackConfig` 早于 `tools.rspack`，拿不到后者做的修改。

### 监听生命周期

```ts
api.onBeforeBuild(({ isWatch, bundlerConfigs }) => {
  console.log('开始构建', isWatch, bundlerConfigs.length);
});

api.onAfterBuild(({ stats }) => {
  console.log('构建结束', stats?.hash);
});

api.onAfterStartDevServer(({ port, routes }) => {
  console.log('dev server 就绪', port, routes);
});
```

hook 分为两类：

- **全局 hook**：`onBeforeBuild`、`onAfterBuild`、`onBeforeDevCompile`、`onAfterDevCompile`、`onBeforeStartDevServer`、`onAfterStartDevServer`、`onExit` 等；
- **环境 hook**：`modifyEnvironmentConfig`、`modifyBundlerChain`、`modifyRspackConfig`、`modifyHTMLTags`、`modifyHTML`、`onBeforeEnvironmentCompile`、`onAfterEnvironmentCompile`。

环境 hook 会按 `environments` 中的环境分别触发。回调参数里通常能拿到 `environment` 上下文。

### 扩展能力

```ts
api.transform({ test: /\.custom$/ }, ({ code }) => ({
  code: code.replace('__VERSION__', '1.0.0'),
}));

api.processAssets(
  { stage: 'additional' },
  ({ assets, sources }) => {
    // 读写最终产物
  },
);

api.expose('my-toolkit', { getState() {} });
const toolkit = api.useExposed('my-toolkit');
```

`api.transform` 和 `api.processAssets` 会被桥接到 Rspack 的 loader 与 compilation hook，这是写 Rsbuild 插件比直接写 Rspack 插件更简洁的关键。

## Hook 的 pre / default / post 顺序

注册 hook 时可以指定顺序：

```ts
api.onBeforeBuild({ order: 'pre', handler: () => console.log('pre') });
api.onBeforeBuild(() => console.log('default'));
api.onBeforeBuild({ order: 'post', handler: () => console.log('post') });
```

源码 `hooks.ts` 中的 `createAsyncHook` 用三个数组分别保存 `preGroup`、`defaultGroup`、`postGroup`，调用时拼接成 `[...pre, ...default, ...post]`。同组内按注册先后执行。

修改型 hook 使用 `callChain`：上一个回调的返回值会成为下一个回调的第一个参数；事件型 hook 使用 `callBatch`：所有回调都会执行，互不影响返回值。

## 环境插件

插件可以注册到指定环境：

```ts
export default defineConfig({
  environments: {
    web: {
      plugins: [pluginReact()],
    },
    ssr: {
      plugins: [pluginServerOnly()],
    },
  },
});
```

在插件内部通过 `api.modifyEnvironmentConfig((config, { name }) => ...)` 区分环境，或通过 `environment.config` 读取当前环境的归一化配置。

## 写插件时的注意事项

- `onExit` 只能执行**同步**代码；
- `onBeforeStartDevServer` 中注册的 middleware 默认在内置 middleware 之前，若要在之后注册，返回一个 callback；
- 发布插件时把 `@rsbuild/core` 放进 `peerDependencies`；
- 如果 Rsbuild hook 不够用，用 `api.modifyRspackConfig` 注入 Rspack 插件。

## 实验台

下面的 Demo 模拟了 hook 的注册、排序与调用过程。试着把某个 hook 改成 `post`，或者切换 `callChain` / `callBatch`，观察日志顺序和参数变化。
