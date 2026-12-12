---
title: 07 · 实战案例：Vant CLI 如何用 Rsbuild 打造组件库文档站
slug: 07-vant-cli-case
num: "S7"
order: 27
summary: 拆解 Vant CLI 的 compile-site：编程式 createRsbuild、插件组合、Markdown loader、虚拟模块与配置合并。
digest: Vant CLI 是把 Rsbuild 当构建内核嵌进 CLI 的典型案例。它没有使用 rsbuild CLI，而是用 JavaScript API 组装配置，再用 tools.bundlerChain 注册 Markdown loader、用 tools.rspack 注入虚拟模块，把「约定式目录」变成可运行的文档站。
demo: demos/06-vant-cli-lab.html
demoTitle: Vant CLI 实验台：虚拟模块与配置合并
group: build-tool
---

# 07 · 实战案例：Vant CLI 如何用 Rsbuild 打造组件库文档站

## 先纠正一个常见误解

Vant CLI 的 README 写着「基于 Rsbuild 实现」，但源码里其实有**两条构建链**：

| 构建对象 | 使用的工具 | 关键文件 |
| --- | --- | --- |
| 组件库代码（`es/`、`lib/`、`umd/`） | **Vite** | `src/compiler/compile-bundles.ts` |
| 文档站（`site-dist/`） | **Rsbuild** | `src/compiler/compile-site.ts` |

这不是偷懒，而是分工：库代码需要 es/cjs/umd 多格式、external 与 minify 组合，Vite 的 library mode 很直接；文档站需要 Vue SFC、Markdown 即页面、双端入口、动态路由与 HTML 模板参数，这恰好是 Rsbuild 的强项。

`@vant/cli` 的 `package.json` 同时依赖 `@rsbuild/core ^2.3.8` 与 `vite ^5.4.20`，以及 `@rsbuild/plugin-vue`、`plugin-vue-jsx`、`plugin-babel`、`plugin-sass`、`plugin-less` 和 `rspack-plugin-virtual-module`。依赖列表本身就是这条双链架构的证据。

## 入口：compileSite 做了什么

`vant-cli dev` 与 `vant-cli build-site` 最终都调到同一个函数：

```ts
// src/commands/dev.ts
export async function dev() {
  setNodeEnv('development');
  await compileSite();
}

// src/commands/build-site.ts
export async function buildSite() {
  setNodeEnv('production');
  await fse.emptyDir(SITE_DIST_DIR);
  await compileSite(true);
}
```

`compileSite` 的结构非常清晰：

```ts
export async function compileSite(isProd = false) {
  setBuildTarget('site');

  const { createRsbuild } = await import('@rsbuild/core');
  const { pluginVue } = await import('@rsbuild/plugin-vue');
  const { pluginVueJsx } = await import('@rsbuild/plugin-vue-jsx');
  const { pluginBabel } = await import('@rsbuild/plugin-babel');
  const { pluginSass } = await import('@rsbuild/plugin-sass');
  const { pluginLess } = await import('@rsbuild/plugin-less');

  await genSiteEntry();

  const vantConfig = getVantConfig();
  const assetPrefix = vantConfig.build?.site?.publicPath || '/';

  const rsbuildConfig: RsbuildConfig = {
    plugins: [
      pluginBabel({
        include: /\.(jsx|tsx)$/,
        exclude: /[\\/]node_modules[\\/]/,
      }),
      pluginVue(),
      pluginVueJsx(),
      pluginSass(),
      pluginLess(),
    ],
    source: {
      entry: {
        index: join(SITE_SRC_DIR, 'desktop/main.js'),
        mobile: join(SITE_SRC_DIR, 'mobile/main.js'),
      },
    },
    dev: { assetPrefix },
    output: {
      assetPrefix,
      sourceMap: { js: false, css: false },
      distPath: { root: vantConfig.build?.site?.outputDir || SITE_DIST_DIR },
      cleanDistPath: true,
    },
    html: {
      template: ({ entryName }) => join(SITE_SRC_DIR, `${entryName}.html`),
      templateParameters: getTemplateParams(),
    },
    tools: {
      bundlerChain(chain) {
        chain.module.rule('md').test(/\.md$/).use('md').loader(MD_LOADER);
      },
      rspack: {
        plugins: [
          new RspackVirtualModulePlugin({
            'site-mobile-shared': genSiteMobileShared(),
            'site-desktop-shared': genSiteDesktopShared(),
            [`package-style.${CSS_LANG}`]: genPackageStyle() || '',
          }),
        ],
      },
    },
  };

  const userRsbuildConfig = await loadConfig({ cwd: process.cwd() });
  const rsbuild = await createRsbuild({
    cwd: SITE_SRC_DIR,
    rsbuildConfig: mergeRsbuildConfig(rsbuildConfig, userRsbuildConfig.content),
  });

  if (isProd) {
    await rsbuild.build();
    genSiteLlmsTxt(rsbuild.context.distPath);
  } else {
    await rsbuild.startDevServer();
  }
}
```

这段代码就是整篇案例的主干。下面逐块拆解它用到的 Rsbuild 能力。

## 定制点一：编程式 createRsbuild，而不是配置文件

Vant CLI 没有让用户去写 `rsbuild.config.ts` 再执行 `rsbuild dev`，而是：

```ts
const rsbuild = await createRsbuild({
  cwd: SITE_SRC_DIR,
  rsbuildConfig: mergeRsbuildConfig(builtinConfig, userConfig.content),
});
```

这带来三个好处：

1. **内置配置由代码生成**，可以读取 `vant.config.mjs`、`package.json`、组件目录等运行时信息；
2. **CLI 完全控制生命周期**，`dev` 走 `startDevServer()`，`build-site` 走 `build()`，构建完还能接着生成 `llms.txt`；
3. **仍然给用户留扩展口**，`rsbuild.config.mjs` 通过 `loadConfig()` 读进来，与内置配置合并。

注意 `cwd` 指向的是 `SITE_SRC_DIR`——也就是 `@vant/cli` 包自带的 `site/` 目录，而不是用户项目根目录。这样桌面端/移动端入口、HTML 模板、路由代码都能随 CLI 一起发布，用户只管写组件和文档。

插件全部用**动态 import**：

```ts
const { createRsbuild } = await import('@rsbuild/core');
const { pluginVue } = await import('@rsbuild/plugin-vue');
```

这让 CLI 在跑 `lint`、`release` 等与构建无关的命令时，不必把整套构建依赖加载进内存。

## 定制点二：插件组合——只把需要的编译能力打开

内置插件列表很克制：

```ts
plugins: [
  pluginBabel({
    include: /\.(jsx|tsx)$/,
    exclude: /[\\/]node_modules[\\/]/,
  }),
  pluginVue(),
  pluginVueJsx(),
  pluginSass(),
  pluginLess(),
]
```

几个细节：

- `pluginVue` 负责 `.vue` SFC；
- `pluginVueJsx` 负责 Vue 的 JSX/TSX 语法；
- `pluginBabel` 的 `include` 只圈定 `.jsx/.tsx`，因为 JSX 需要 Babel 的 Vue JSX 插件处理，普通 `.ts` 交给 Rsbuild 内置的 SWC 更快；
- Sass 与 Less 都注册，因为 `build.css.preprocessor` 允许用户在 `less` / `sass` 之间切换；
- `exclude node_modules` 避免转译第三方代码，这是构建速度的常见优化。

这就是「组件库 CLI 场景下的开箱即用」：用户不用知道要装哪些 loader、插件怎么排序，CLI 已经按目录约定配好了。

## 定制点三：多入口 + 动态 HTML 模板

```ts
source: {
  entry: {
    index: join(SITE_SRC_DIR, 'desktop/main.js'),
    mobile: join(SITE_SRC_DIR, 'mobile/main.js'),
  },
},
html: {
  template: ({ entryName }) => join(SITE_SRC_DIR, `${entryName}.html`),
  templateParameters: getTemplateParams(),
},
```

`index` 与 `mobile` 两个入口分别对应桌面文档站和手机模拟器。`html.template` 写成函数，按 `entryName` 选择 `index.html` 或 `mobile.html`。

`templateParameters` 则把 `vant.config.mjs` 里的站点信息注入 EJS 模板：

```ts
export function getTemplateParams() {
  const vantConfig = getVantConfig();
  const siteConfig = vantConfig.site.locales
    ? vantConfig.site.locales[vantConfig.site.defaultLang || 'en-US']
    : vantConfig.site;

  return {
    ...siteConfig,
    title: siteConfig.description
      ? `${siteConfig.title} - ${siteConfig.description}`
      : siteConfig.title,
    description: siteConfig.description,
    headHtml: vantConfig.site?.headHtml,
    baiduAnalytics: vantConfig.site?.baiduAnalytics,
    enableVConsole: isDev() && vantConfig.site?.enableVConsole,
    meta: getHTMLMeta(vantConfig),
  };
}
```

于是用户在 `vant.config.mjs` 里改 `site.title`、`site.logo`、`site.nav`、`htmlMeta`、`headHtml`，最终会变成 HTML 里的 `<title>`、`<meta>` 和统计脚本。**配置即站点**，不需要用户碰 HTML 模板。

## 定制点四：用 tools.bundlerChain 注册 Markdown loader

Vant 的组件文档直接写在 `src/button/README.md`，但它要作为 Vue 路由组件被加载。Vant CLI 通过 chain API 加了一条规则：

```ts
tools: {
  bundlerChain(chain) {
    chain.module.rule('md').test(/\.md$/).use('md').loader(MD_LOADER);
  },
}
```

`MD_LOADER` 指向 CLI 自带的 `cjs/md-loader.cjs`。它的核心逻辑是：

```js
const md = new MarkdownIt({
  html: true,
  linkify: true,
  highlight: markdownHighlight,
});
md.use(markdownItAnchor, { level: 2, slugify });

const markdownToJs = (raw) => {
  let html = md.render(raw);
  html = markdownCardWrapper(html); // 用 h2/h3 切出 van-doc-card

  return `
  import { openBlock, createElementBlock } from 'vue';
  const html = ${JSON.stringify(html)};
  export default {
    setup() { return { html: '' }; },
    render() {
      return (openBlock(), createElementBlock('div', {
        class: 'van-doc-markdown-body',
        innerHTML: html,
      }, null, 8, ['innerHTML']));
    },
  }`;
};
```

也就是说，`.md` 被编译成一个**有 render 函数的 Vue 组件**：

- `markdown-it` 负责渲染 HTML；
- `highlight.js` 做代码高亮；
- `markdown-it-anchor` + `transliteration` 生成中文友好的锚点 id；
- 链接自动加 `target="_blank"`；
- `markdownCardWrapper` 按 h2/h3 把文档切成卡片区块。

这一步对应我们源码篇讲的 `modifyBundlerChain`：Vant CLI 选择的是 `tools.bundlerChain`（用户侧配置入口），效果等价于插件里的 `api.modifyBundlerChain`，但更适合「CLI 内置配置」这种场景。

## 定制点五：虚拟模块——不落临时文件的代码生成

这是整个案例里最巧妙的部分。

```ts
tools: {
  rspack: {
    plugins: [
      new RspackVirtualModulePlugin({
        'site-mobile-shared': genSiteMobileShared(),
        'site-desktop-shared': genSiteDesktopShared(),
        [`package-style.${CSS_LANG}`]: genPackageStyle() || '',
      }),
    ],
  },
}
```

`RspackVirtualModulePlugin` 注册了三个**内存中的模块**，业务代码可以直接 `import`，但磁盘上并不存在这些文件。

### site-desktop-shared

`genSiteDesktopShared()` 扫描 `src/*/README.md` 和 `docs/**/*.md`，生成：

```js
const ActionSheet = () => import('/path/src/action-sheet/README.md');
const Home = () => import('/path/docs/home.md');

export const config = {
  site: { title: 'Vant', nav: [...] }
};
export const documents = { Home, ActionSheet };
export const packageVersion = '4.x.x';
```

注意 `config` 的生成方式很有意思：它直接读取 `vant.config.mjs` 的文本，把 `export default` 替换成 `const config =`：

```ts
function genVantConfigContent() {
  const content = readFileSync(VANT_CONFIG_FILE, 'utf-8');
  return content.replace('export default', 'const config =');
}
```

这样用户写的配置对象原封不动变成运行时模块，函数类型的字段会在 `genSiteMobileShared` 里通过 `JSON.parse(JSON.stringify(...))` 剥掉——因为函数无法序列化，Nav 过滤只需要数据部分。

桌面端路由直接消费它：

```js
// site/desktop/router.js
import { config, documents } from 'site-desktop-shared';

function getRoutes() {
  const routes = [];
  Object.keys(documents).forEach((name) => {
    const { component, lang } = parseName(name);
    routes.push({
      name: lang ? `${lang}/${component}` : component,
      path: lang ? `/${lang}/${component}` : `/${component}`,
      component: documents[name],
      meta: { name: component, lang },
    });
  });
  return routes;
}
```

于是：**新增一个 `src/foo/README.md` → 虚拟模块多一条 import → 路由自动多一个页面**。约定式路由不需要用户配置。

### site-mobile-shared

`genSiteMobileShared()` 扫描 `src/*/demo/index.vue`，生成：

```js
import 'package-style.less';
const Button = () => import('/path/src/button/demo/index.vue');
export const demos = { Button };
export const config = { site: { nav: /* 只保留有 demo 的项 */ } };
```

手机端用 `$route.name` 从 `demos` 里取组件渲染，同时按 demo 列表过滤导航，避免点击后空白。

### package-style.\<cssLang\>

`genPackageStyle()` 读取预先生成的 `style-deps.json`，按依赖顺序拼出：

```css
@import "src/style/base.less";
@import "src/button/index.less";
@import "src/cell/index.less";
...
```

它作为虚拟模块被 `site-mobile-shared` 引入，保证每个 demo 都能看到完整组件样式，而不需要在每个 demo 文件里手动 import。

### 为什么用虚拟模块

| 方案 | 问题 |
| --- | --- |
| 生成临时文件到 `src/` | 需要清理、可能和用户文件冲突、触发额外 watch |
| 用 alias 指向生成文件 | 仍然要落盘 |
| **虚拟模块** | 内容在内存中，按需生成，Rspack 直接解析，无残留 |

这是「CLI 包装构建工具」时非常值得复用的模式：把构建时才知道的信息，通过虚拟模块注入到稳定的业务代码里。

## 定制点六：用户配置合并——保留扩展口

```ts
const userRsbuildConfig = await loadConfig({ cwd: process.cwd() });
const rsbuild = await createRsbuild({
  cwd: SITE_SRC_DIR,
  rsbuildConfig: mergeRsbuildConfig(rsbuildConfig, userRsbuildConfig.content),
});
```

`loadConfig()` 从**用户项目根目录**读 `rsbuild.config.mjs`（注意与 `cwd: SITE_SRC_DIR` 不同），`mergeRsbuildConfig` 做深合并。因此用户可以：

```js
// rsbuild.config.mjs
export default {
  plugins: [myPlugin()],
  dev: { port: 3001 },
  html: { title: 'Custom' },
  tools: { rspack(config) { /* ... */ } },
};
```

在保持 Vant CLI 默认能力的同时继续定制。这与 Vite 侧的 `mergeCustomViteConfig` 是同一思路：

```ts
export async function mergeCustomViteConfig(config, mode) {
  const configureVite = vantConfig.build?.configureVite;
  const userConfig = await loadConfigFromFile({ mode, command }, undefined, process.cwd());
  if (configureVite) config = configureVite(config) ?? config;
  if (userConfig) return mergeConfig(config, userConfig.config);
  return config;
}
```

两条链都遵循「内置配置 + 用户配置深合并」，只是工具不同。

## 定制点七：产物与部署细节

```ts
output: {
  assetPrefix,
  sourceMap: { js: false, css: false },
  distPath: { root: vantConfig.build?.site?.outputDir || SITE_DIST_DIR },
  cleanDistPath: true,
}
```

- `assetPrefix` 来自 `build.site.publicPath`，部署到 `https://user.github.io/vant/` 这类子路径时设为 `/vant/`，与 GitHub Pages 场景一致；
- 文档站关闭 Source Map，换取更快构建和更小产物；
- 输出目录可由 `build.site.outputDir` 覆盖；
- `cleanDistPath: true` 保证每次构建不残留旧文件；
- build 完成后调用 `genSiteLlmsTxt(rsbuild.context.distPath)`，利用 `context.distPath` 拿到真实输出路径生成 `llms.txt`。

这里用到了我们源码篇讲过的 **context**：`createRsbuild` 返回的实例上挂着只读的 `context`，插件和 CLI 都能拿到 `distPath`、`rootPath`、`version` 等信息。

## 一句话总结这套模式

Vant CLI 对 Rsbuild 的使用可以提炼成六步：

```
1. 用 createRsbuild 编程式创建实例，而不是调用 CLI
2. 按场景组合官方插件，用 include/exclude 控制编译范围
3. 用多入口 + 函数式 html.template 支撑双端站点
4. 用 tools.bundlerChain 注册自定义 loader，让 Markdown 成为 Vue 组件
5. 用 tools.rspack + 虚拟模块注入运行时代码，实现约定式路由与样式
6. 用 loadConfig + mergeRsbuildConfig 给用户留扩展口
```

如果你正在做一个组件库 CLI、文档生成工具或内部脚手架，这六步几乎可以直接照搬。

## 两个容易踩的点

1. **虚拟模块是 Rspack 插件，不是 Rsbuild 插件**，所以放在 `tools.rspack.plugins` 而不是 `plugins`。如果放在 Rsbuild 插件里，就得自己用 `api.modifyRspackConfig` 注入。
2. **`modifyRspackConfig` 早于 `tools.rspack`**。Vant CLI 选择 `tools.rspack` 注入虚拟模块插件，意味着它会覆盖同名字段——写自己的插件时要记住这个时机差异。

另外，`@vant/cli` 的 `engines` 声明是 `node >=16`，但它依赖的 `@rsbuild/core 2.x` 要求 `^20.19.0 || >= 22.12.0`，实际使用时以 Rsbuild 的要求为准。
