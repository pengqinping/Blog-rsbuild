---
title: 06 · 内置插件与资源处理：Rsbuild 的能力从哪来
slug: 06-builtin-plugins
num: "S6"
order: 26
summary: 盘点 plugins/、loader/ 与 rspack-plugins/ 目录，理解内置功能如何拆成插件以及自定义 transform 的落点。
digest: Rsbuild 的「开箱即用」来自三十多个内置插件。本文按功能分组盘点这些插件，并解释 loader、rspack plugin 与 Rsbuild 插件三层之间的关系。
group: build-tool
---

# 06 · 内置插件与资源处理：Rsbuild 的能力从哪来

## 内置插件全景

`createRsbuild.ts` 中的 `applyDefaultPlugins` 是一次性注册所有内置插件的地方。按职责分组：

| 分组 | 插件 | 职责 |
| --- | --- | --- |
| 基础 | `pluginBasic`、`pluginEntry`、`pluginTarget`、`pluginResolve` | 入口、目标、解析规则 |
| 输出 | `pluginOutput`、`pluginAsset`、`pluginWasm`、`pluginNodeAddons`、`pluginExternals` | 产物路径、静态资源、WASM、externals |
| 样式 | `pluginCss`、`pluginBuiltinCss` | CSS 处理与 CSS Modules |
| JS | `pluginSwc`、`pluginDefine`、`pluginMinimize`、`pluginSourceMap` | 转译、常量注入、压缩、Source Map |
| HTML | `pluginHtml`、`pluginAppIcon` | HTML 生成与注入 |
| 拆包 | `pluginSplitChunks`、`pluginInlineChunk` | chunk 策略与内联 |
| 性能 | `pluginCache`、`pluginFileSize`、`pluginProgress`、`pluginResourceHints`、`pluginRspackProfile` | 缓存、体积提示、进度、资源提示 |
| 功能 | `pluginServer`、`pluginManifest`、`pluginModuleFederation`、`pluginLazyCompilation`、`pluginSri`、`pluginNonce`、`pluginWorker`、`pluginCleanOutput` | 服务、清单、联邦、懒编译、安全、Worker、清理 |

源码中特别注明：`pluginCleanOutput()` 必须在 `pluginHtml()` 之前注册，否则清理产物目录时可能删掉刚生成的 HTML。这类顺序约束是阅读内置插件时最值得留意的信息。

## 三层扩展点的关系

```
Rsbuild 插件（api）
   ├─ 修改 Rsbuild 配置（modifyRsbuildConfig / modifyEnvironmentConfig）
   ├─ 修改 rspack-chain（modifyBundlerChain）
   ├─ 修改 Rspack 配置（modifyRspackConfig）
   ├─ api.transform   → loader/transformLoader.mjs + module rule
   ├─ api.processAssets → Rspack compilation.hooks.processAssets
   └─ api.resolve     → normalModuleFactory.hooks.resolve
```

所以：

- 想改「用户意图层」配置 → Rsbuild 配置 hook；
- 想加 loader/规则 → `api.transform` 或 `tools.bundlerChain`；
- 想处理最终产物 → `api.processAssets`；
- 想介入模块解析 → `api.resolve`；
- 想在打包过程深处动手 → Rspack 插件。

## loader 目录

包内自带的 loader 包括：

| loader | 用途 |
| --- | --- |
| `transformLoader.mjs` | 执行 `api.transform` 注册的 handler |
| `transformRawLoader.mjs` | 处理 Buffer 输入的 transform |
| 其他辅助 loader | 处理特定资源转换 |

`api.transform` 的实现在 `initPluginAPI.ts` 中：

```ts
const id = `rsbuild-transform-${transformId++}`;
transformer[id] = handler;

hooks.modifyBundlerChain.tapEnvironment({
  environment,
  handler: (chain, { target, environment: environmentContext }) => {
    const rule = chain.module.rule(id);
    if (descriptor.test) rule.test(descriptor.test);
    const use = rule.use(id)
      .loader(loaderPath)
      .options({ id, getEnvironment: () => environmentContext });
  },
});
```

handler 存在 `transformer` 对象中，loader 运行时通过 `compiler.__rsbuildTransformer[id]` 取回。

## rspack-plugins 目录

这里放的是 Rsbuild 自己实现的 Rspack 插件，用于完成那些必须深入 compilation 的事情，比如：

- 资源内联；
- HTML 相关处理；
- 模块联邦配置适配；
- Manifest 生成。

它们由内置 Rsbuild 插件通过 `api.modifyRspackConfig` 注入，最终出现在 Rspack 配置的 `plugins` 数组中。

## processAssets 的 stage 映射

`api.processAssets` 的 `stage` 是语义化字符串，`initPluginAPI.ts` 里映射到 Rspack 常量：

```ts
const mapProcessAssetsStage = (stage) => {
  switch (stage) {
    case 'additional': return Compilation.PROCESS_ASSETS_STAGE_ADDITIONAL;
    case 'pre-process': return Compilation.PROCESS_ASSETS_STAGE_PRE_PROCESS;
    case 'derived': return Compilation.PROCESS_ASSETS_STAGE_DERIVED;
    case 'additions': return Compilation.PROCESS_ASSETS_STAGE_ADDITIONS;
    case 'optimize': return Compilation.PROCESS_ASSETS_STAGE_OPTIMIZE;
    case 'optimize-size': return Compilation.PROCESS_ASSETS_STAGE_OPTIMIZE_SIZE;
    case 'summarize': return Compilation.PROCESS_ASSETS_STAGE_SUMMARIZE;
    case 'report': return Compilation.PROCESS_ASSETS_STAGE_REPORT;
    // ...
  }
};
```

写插件时选错 stage 会导致「代码执行了但产物没变」，因为那个阶段资产还没生成或已经被后续阶段覆盖。

## 实战：写一个处理 Markdown 的插件

```ts
import type { RsbuildPlugin } from '@rsbuild/core';

export const pluginMarkdown = (): RsbuildPlugin => ({
  name: 'plugin-markdown',
  setup(api) {
    api.transform({ test: /\.md$/ }, ({ code }) => ({
      code: `export default ${JSON.stringify(code)};`,
    }));
  },
});
```

这段代码背后发生的事：

1. `api.transform` 注册一个环境 hook；
2. 每次生成 Rspack 配置时，往 chain 加一条 rule；
3. `.md` 文件命中 rule 后进入 `transformLoader.mjs`；
4. loader 根据 id 找到你的 handler，拿到返回值作为最终模块代码。

## 小结

Rsbuild 的架构可以归纳为三层：

| 层 | 代表 | 特点 |
| --- | --- | --- |
| 语义配置层 | `source.*`、`output.*` | 用户友好，跨 bundler 稳定 |
| 插件 API 层 | `api.transform`、`api.processAssets` | 简洁，屏蔽底层样板代码 |
| Rspack 层 | `modifyRspackConfig`、Rspack 插件 | 强大，能控制打包每个细节 |

越往下能力越强，稳定性承诺越弱。优先用上层 API，必要时再下沉。

## 全系列完

从入门到源码，你已经走完一条完整路径：

```
创建项目 → 配置 → 插件 → 高级能力 → 排错
   ↓
createRsbuild → Context → 配置系统 → 插件系统 → 编译链路 → Dev Server → 内置插件
```

下一步建议： clone 仓库，按本系列的文件顺序断点调试一次 `rsbuild build`，把抽象调用链变成你自己的肌肉记忆。
