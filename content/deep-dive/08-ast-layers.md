---
title: 08 · Rsbuild 与 AST：语法树到底发生在哪一层
slug: 08-ast-layers
num: "S8"
order: 28
summary: Rsbuild core 自己不写 AST 遍历；AST 解析分布在 jiti、Rspack/SWC Next、PostCSS 和 Babel 插件中。逐层给出源码证据。
digest: 很多人以为「构建工具一定会解析 AST」。放到 Rsbuild 里，答案要分层看：core 是配置编排器，处理的是普通对象和 hook 链；真正的 JS/TS AST 在 Rspack 的 Rust 侧，CSS AST 在 PostCSS，HTML 则是标签对象数组。这篇文章把每一层的真实代码和扩展入口对齐。
demo: demos/07-ast-lab.html
demoTitle: AST 层级探测器：同一份输入，不同层看到什么
group: build-tool
---

# 08 · Rsbuild 与 AST：语法树到底发生在哪一层

## 结论先行

**Rsbuild 的 `packages/core` 本身几乎不直接解析 AST。** 它更像一个「配置编排器」：加载配置、归一化、跑插件 hooks、生成 Rspack 配置、控制 build / dev 生命周期。它处理的主要是普通 JavaScript 对象、数组和字符串。

AST 解析确实存在于整条构建链里，但不是 core 自己写的：

| 层 | 谁在解析 | 输入形态 | 是否 AST |
| --- | --- | --- | --- |
| 配置加载 | jiti（经 `@rstackjs/load-config`） | `rsbuild.config.ts` 源码 | 间接，第三方内部转译 |
| 核心编排 | Rsbuild core | 配置对象、chain 对象 | 否 |
| JS / TS 转换 | Rspack + SWC Next | `.ts/.tsx/.jsx` 源码 | 是，Rust 侧 JS/TS AST |
| CSS 处理 | PostCSS + Lightning CSS | `.css/.scss/.less` 产物 | 是，CSS AST |
| HTML 处理 | `html-rspack-plugin` + Rsbuild 包装 | EJS 模板 + Tag 数组 | 否 |
| 自定义 JS 转换 | `@rsbuild/plugin-babel` | JS/TS 源码 | 是，Babel AST |

下面按这个顺序拆源码。

## 一、配置加载：jiti 在背后转译，core 只拿对象

`packages/core/src/loadConfig.ts` 没有 parser 代码，它把工作委托给 `@rstackjs/load-config`：

```ts
import {
  loadConfig as baseImpl,
  type LoadConfigOptions as BaseOptions,
} from '@rstackjs/load-config';

export async function loadConfig({ cwd = process.cwd(), ... }: LoadConfigOptions = {}) {
  const result = await baseImpl({
    cwd,
    path,
    configFileNames,
    loader,      // 'auto'
    exportName,  // 'default'
    configParams: [configParams],
    fresh: true,
  });
  // 检查 result.content 是 object / function，然后挂上 _privateMeta
}
```

`@rsbuild/core/package.json` 把 jiti 预打包进产物并暴露了子路径：

```json
"exports": {
  ".": "./dist/index.js",
  "./jiti": {
    "types": "./compiled/jiti/lib/jiti.d.mts",
    "default": "./compiled/jiti/lib/jiti.mjs"
  }
}
```

所以 `rsbuild.config.ts` 能被 Node 加载，是因为 jiti 在第三方内部做了 TS → JS 的转译（这一步内部当然会解析源码）。但 Rsbuild 自己拿到的只是 `result.content` 这个**配置对象**。

这也是为什么 `defineConfig` 可以只是一个零成本的类型辅助：

```ts
export function defineConfig(config: RsbuildConfigDefinition) {
  return config;
}
```

没有 parse，没有 transform，只是原样返回。

## 二、核心编排层：全是对象图，不是语法树

打开 `createRsbuild.ts`、`initConfigs.ts`、`rspackConfig.ts`、`hooks.ts`，你会看到这些操作：

- `deepmerge` / `mergeRsbuildConfig`：深合并配置对象；
- `rspack-chain`：用链式 API 构造 Rspack 配置对象；
- `createHooks`：创建一个 hook 容器，插件用 `tap` 注册、`callChain` / `callBatch` 触发；
- `inspectConfig`：把最终配置序列化成字符串给人看。

它们操作的是 **plain object / array**。例如插件里最常写的：

```ts
api.modifyBundlerChain((chain) => {
  chain.module.rule('md').test(/\.md$/).use('md').loader(MD_LOADER);
});
```

这行代码在 chain 对象上加了一条 rule，并没有把 `.md` 文件解析成 AST。真正把 Markdown 变成 Vue 组件的是 loader 里的 `markdown-it`，而且它产出的是 **token 流**，不是 JS AST。

理解这一点很重要：**Rsbuild 的插件 hooks 是"配置钩子"，不是"语法树钩子"**。想在编译阶段改语法树，要下沉到 loader / bundler 层。

## 三、JS / TS 转换：AST 在 Rspack 的 Rust 侧

`packages/core/src/plugins/swc.ts` 是默认脚本处理插件。它先定义 loader 名：

```ts
const builtinSwcLoaderName = 'builtin:swc-loader';
```

然后在 `modifyBundlerChain` 里注册规则，最后只做一件事：

```ts
mainRule
  .use(CHAIN_ID.USE.SWC)
  .loader(builtinSwcLoaderName)
  .options(mergedConfig);
```

`mergedConfig` 是 Rsbuild 生成的 SWC 选项，例如：

```ts
{
  detectSyntax: 'auto',
  jsc: {
    externalHelpers: true,
    parser: { decorators: true },
    experimental: { cacheRoot, keepImportAttributes: true },
    output: { charset: config.output.charset },
  },
  isModule: 'unknown',
  env: { targets: browserslist },
  collectTypeScriptInfo: { typeExports: true, exportedEnum: isProd },
}
```

这里能看到 Rsbuild 做了什么：**根据配置算参数、做合并、处理 decorators 版本、注入 core-js polyfill**。它没有 `parse()` 源码。

真正的 parse → transform → generate 在 `builtin:swc-loader` 内部，由 Rust 实现。一个很新的细节值得记住：

> Rspack 2.3 起接入 SWC Next parser，采用扁平化、基于 ESTree 的 AST 设计，解析更快、内存更紧凑；后续还计划让开发者用 JavaScript 写基于 SWC Next AST 的 transform 插件。

而 `@rsbuild/core 2.3.10` 依赖 `@rspack/core ~2.3.7`，正好落在这一代解析架构上。

因此：

- `source.transformImport` 改的是 SWC 的 `transformImport` 选项；
- `tools.swc` 改的是传给内置 loader 的 options；
- 想真正 visit JS AST，要么写 SWC Wasm 插件，要么启用 Babel 插件（下一节）。

## 四、CSS 处理：PostCSS 是标准的 CSS AST

`packages/core/src/plugins/css.ts` 里注释直接写明了 loader 顺序：

```ts
// Order: style-loader/CssExtractRspackPlugin -> css-loader -> postcss-loader
```

代码里依次注册：

```ts
mainRule.use(CHAIN_ID.USE.STYLE).loader(getCompiledPath('style-loader'));
// 或 CssExtractRspackPlugin.loader
mainRule.use(CHAIN_ID.USE.CSS).loader(cssLoaderPath);
await applyCSSTransforms(...); // postcss-loader + builtin:lightningcss-loader
```

`tools.postcss` 文档确认：Rsbuild 默认集成 **PostCSS v8**，并把 `postcss-loader` 打开；用户可以用 `addPlugins()` 插入任意 PostCSS 插件：

```ts
export default {
  tools: {
    postcss: (opts, { addPlugins }) => {
      addPlugins(require('postcss-px-to-viewport'));
    },
  },
};
```

PostCSS 插件拿到的就是 CSS AST：`Root` → `Rule` → `Declaration` → `Value`。这是 Rsbuild 体系里**最直接、最标准的 AST 扩展点**。

另一条线是 `builtin:lightningcss-loader`：它在 Rust 侧解析 CSS，做语法降级和压缩，但通常不暴露给普通用户写 visitor。

## 五、HTML 处理：Tag 对象数组，不是 AST

`packages/core/src/plugins/html.ts` 用两个插件：

```ts
import { RsbuildHtmlPlugin } from '../rspack-plugins/RsbuildHtmlPlugin';
// ...
chain.plugin(`${CHAIN_ID.PLUGIN.HTML}-${entryName}`).use(HtmlPlugin, [...]);
chain.plugin('rsbuild-html-plugin').use(RsbuildHtmlPlugin, [...]);
```

模板通过 EJS 渲染，参数是普通对象：

```ts
const defaultOptions = {
  mountId,
  entryName,
  assetPrefix,
  compilation,
  htmlPlugin: { tags: assetTags, files: assets, options: pluginOptions },
  rspackConfig: compilation.options,
};
```

而 `modifyHTMLTags` hook 的 handler 签名是：

```ts
api.modifyHTMLTags({
  order: 'post',
  handler: ({ headTags, bodyTags }, { environment }) => {
    const allTags = [...headTags, ...bodyTags];
    for (const tag of allTags) {
      if (tag.tag === 'script' && tag.attrs?.src) {
        tag.attrs.crossorigin ??= formattedCrossorigin;
      }
    }
    return { headTags, bodyTags };
  },
});
```

看到 `tag.attrs.crossorigin ??= ...` 就应该明白：这里处理的是**结构化的标签描述对象**，不是 DOM AST，也不是 HTML parser 的树。想改 HTML，用 `html.tags`、`modifyHTMLTags`、`html.templateParameters` 就够了。

## 六、真正让你写 AST visitor 的入口：Babel 插件

`@rsbuild/plugin-babel` 的依赖暴露了它的本质：

```json
"dependencies": {
  "@babel/core": "catalog:",
  "@babel/plugin-proposal-decorators": "catalog:",
  "@babel/preset-typescript": "catalog:",
  "babel-loader": "catalog:"
}
```

启用它之后，你的 Babel 插件就能拿到 Babel AST：

```ts
export default {
  plugins: [
    pluginBabel({
      include: /\.(jsx|tsx)$/,
      babelLoaderOptions: {
        plugins: [myVisitorPlugin],
      },
    }),
  ],
};
```

这里才是 `Program` / `CallExpression` / `JSXElement` 这些节点名真正出现的地方。

## 七、对照上一篇文章：Vant CLI 碰 AST 了吗？

回头看 Vant CLI 的案例，会更清楚：

| Vant CLI 手法 | 底层机制 | 是否 AST |
| --- | --- | --- |
| `pluginBabel({ include: /\.(jsx|tsx)$/ })` | Babel AST | **是** |
| `tools.bundlerChain` 注册 `md-loader` | markdown-it token 流 | 否 |
| `tools.rspack` 注入 `site-desktop-shared` | Rspack 虚拟模块插件，字符串内容 | 否 |
| `html.templateParameters` 注入 title/nav | EJS 模板参数 | 否 |
| `mergeRsbuildConfig(内置, 用户)` | 对象深合并 | 否 |

所以它虽然做了大量定制，但真正操作语法树的只有 Babel 那一小块。这也解释了为什么 Vant CLI 只让 Babel 处理 JSX/TSX——其余 TS 交给更快的 SWC。

## 八、一张速查表：想改什么，去哪一层

| 你想做的事 | 正确入口 | 拿到的东西 |
| --- | --- | --- |
| 改 Rsbuild 配置 | `modifyRsbuildConfig` / `modifyEnvironmentConfig` | 配置对象 |
| 改 Rspack 规则与插件 | `modifyBundlerChain` / `tools.rspack` | chain / Rspack 配置对象 |
| 改 JS/TS 语法树 | `@rsbuild/plugin-babel` 的 Babel 插件，或 SWC Wasm 插件 | Babel / SWC AST |
| 调 SWC 转换参数 | `tools.swc`、`source.transformImport`、`source.decorators` | loader options |
| 改 CSS 语法树 | `tools.postcss` 插件 | PostCSS AST |
| 改 CSS 降级/压缩 | `tools.lightningcssLoader` | Lightning CSS options |
| 改 HTML 标签 | `html.tags`、`modifyHTMLTags` | TagConfig 数组 |
| 改 HTML 模板变量 | `html.templateParameters` | EJS 参数对象 |
| 改 Markdown 渲染 | 自定义 loader | token 流 / 字符串 |

## 小结

Rsbuild 的设计取舍很清晰：**core 保持在"配置层"，用对象与 hooks 编排构建；把语法解析交给更专业的下游**。

- 想要速度：用内置 SWC，别在 core 层做字符串替换；
- 想要 AST：明确目标语言，JS 走 Babel/SWC，CSS 走 PostCSS；
- 只想改构建行为：优先用 `modifyBundlerChain` / `modifyRspackConfig`，它们成本最低、最稳定。

配套 Demo 可以切换 JS/TS、CSS、配置对象、HTML 四种目标，直接看到同一份输入在不同层被表示成什么结构。
