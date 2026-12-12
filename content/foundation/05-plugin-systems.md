---
title: 05 · 插件体系：配置钩子、编译钩子与跨工具适配
slug: 05-plugin-systems
order: 5
summary: 讲清插件的两种形态：整机层的配置钩子和内核层的编译钩子，以及 unplugin 如何用适配层抹平差异。
digest: Vite 插件、Rsbuild 插件、Webpack loader 看起来都不一样，但本质只有两类：改配置的，和改模块/语法的。理解这一点，再写插件就不会选错入口。
---

# 05 · 插件体系：配置钩子、编译钩子与跨工具适配

## 插件不是一种东西

前端生态里「插件」至少指三种东西：

1. **整机插件**：`vite.config.ts` 里的 plugins、`rsbuild.config.ts` 里的 plugins
2. **内核插件**：Rollup plugin、Rspack plugin、Webpack plugin
3. **编译插件**：Babel plugin、PostCSS plugin

它们的共同点只是「可扩展」，但拿到的事物完全不同：

| 类型 | 操作对象 | 例子 |
| --- | --- | --- |
| 整机插件 | 配置对象、dev server、HTML | Vite plugin、Rsbuild plugin |
| 内核插件 | 模块图、chunk、产物 | Rollup plugin、Rspack plugin |
| 编译插件 | AST | Babel plugin、PostCSS plugin |

选错层级，就会出现「明明写了插件却改不动产物」的情况。

## 整机插件：主要改配置

Rsbuild 的插件形态：

```ts
export const myPlugin = {
  name: 'my-plugin',
  setup(api) {
    api.modifyBundlerChain((chain) => {
      chain.module.rule('md').test(/\.md$/).use('md').loader(MD_LOADER)
    })
    api.modifyHTMLTags(({ headTags }) => {
      headTags.push({ tag: 'meta', attrs: { name: 'x', content: '1' } })
    })
  },
}
```

它拿到的是 `api`，核心动作是：

- 改 Rsbuild 配置
- 改 Rspack chain
- 注册 HTML / dev server 行为
- 控制生命周期

注意：这里没有 AST。`modifyBundlerChain` 是在 chain 对象上加规则，`modifyHTMLTags` 是改标签数组。

Vite 插件也有类似的一面：

```ts
export function myPlugin() {
  return {
    name: 'my-plugin',
    config() {
      return { define: { __VERSION__: '1.0' } }
    },
    configResolved(config) {
      // 读取最终配置
    },
  }
}
```

## 内核插件：进入模块生命周期

Rollup / Vite 风格的核心 hooks：

```ts
{
  name: 'my-plugin',
  resolveId(id) { /* 解析模块 id */ },
  load(id) { /* 提供模块源码 */ },
  transform(code, id) { /* 改单个模块 */ },
  generateBundle() { /* 产物写出前 */ },
}
```

这些 hook 已经进入构建过程：

- `resolveId` / `load`：决定模块图里有什么
- `transform`：改的是模块源码字符串或返回 AST 友好结构
- `generateBundle`：操作最终产物

Webpack / Rspack 则是另一套：

```ts
class MyPlugin {
  apply(compiler) {
    compiler.hooks.compilation.tap('MyPlugin', (compilation) => {
      // 操作 compilation、module graph、assets
    })
  }
}
```

风格不同，但层级相同：**都在内核层。**

## 编译插件：真正的 AST visitor

Babel 插件：

```js
export default function plugin() {
  return {
    visitor: {
      CallExpression(path) {
        // path.node 就是 AST 节点
      },
    },
  }
}
```

PostCSS 插件：

```js
const plugin = (root) => {
  root.walkDecls('width', (decl) => {
    // decl 是 CSS AST 节点
  })
}
```

这一层才需要关心节点类型、作用域、遍历顺序。

##  Hook 设计的根本差异

| 维度 | Rollup / Vite 风格 | Webpack / Rspack 风格 |
| --- | --- | --- |
| 组织方式 | 插件对象 + hook 方法 | 插件类 + `apply(compiler)` |
| 配置时机 | `config` / `configResolved` | 初始化阶段读配置 |
| 模块处理 | `resolveId` / `load` / `transform` | loader + compilation hooks |
| 产物处理 | `generateBundle` / `writeBundle` | `processAssets` |
| 心智模型 | 流水线上的函数 | 事件系统上的订阅者 |

Rsbuild 做的是在 Webpack/Rspack 风格之上再包一层整机 API：

```text
Rsbuild plugin (整机层)
  → modifyBundlerChain / modifyRspackConfig
  → Rspack plugin / loader (内核层)
```

所以写 Rsbuild 插件时，大多数时候是在**生成正确的 Rspack 配置**，而不是自己实现打包逻辑。

## unplugin：跨工具适配层

`unplugin` 的思路是：

```ts
import { createUnplugin } from 'unplugin'

export const myPlugin = createUnplugin(() => ({
  name: 'my-plugin',
  transform(code, id) {
    // 一份逻辑
  },
}))

// 不同宿主取不同形态
myPlugin.vite
myPlugin.webpack
myPlugin.rspack
myPlugin.rollup
myPlugin.rsbuild
```

它把 Rollup 风格的 hook 翻译成各宿主的插件形态。新增 Rsbuild 适配时，本质是把 hook 接到 Rsbuild 的 `modifyRspackConfig` 上。

这说明两件事：

1. 各工具插件模型虽然不同，但核心能力可以抽象出公共子集
2. 适配层存在的意义，是让你不要重复写五份插件

## 怎么选入口

按需求判断：

| 需求 | 正确层级 | 入口 |
| --- | --- | --- |
| 改端口、别名、HTML 标题 | 整机层 | `vite.config` / `rsbuild.config` |
| 给 `.md` 文件加 loader | 整机 → 内核 | `modifyBundlerChain` / Vite `transform` |
| 改 JS 语法结构 | 编译层 | Babel plugin / SWC Wasm plugin |
| 改 CSS 声明 | 编译层 | PostCSS plugin |
| 改最终产物文件 | 内核层 | `generateBundle` / `processAssets` |
| 多个构建工具都要用 | 适配层 | unplugin |

## 小结

- 「插件」分三层：整机插件、内核插件、编译插件
- 整机层主要改配置对象，内核层进入模块图与产物，编译层操作 AST
- Rsbuild 插件的大部分工作，是生成正确的 Rspack 配置
- unplugin 这类适配层，是把同一份 hook 翻译到不同宿主

深挖卷会分别看 Rollup 的插件容器、Vite 的插件流水线、Rspack 的 hook 桥接，以及 unplugin 如何做多宿主适配。
