---
title: 01 · 构建系统到底是什么：从源码到产物
slug: 01-what-is-build-system
order: 1
summary: 用一条统一链路讲清构建系统做了什么：解析、转换、模块图、打包、优化与产物输出，以及 dev 与 build 为什么走两条路。
digest: 构建系统不是「把 JS 拼起来」这么简单。它要处理非 JS 资源、模块依赖、开发态按需服务、生产态打包优化，以及最终产物的可部署性。先建立这条统一链路，后面看任何工具都能对号入座。
demo: demos/08-build-pipeline.html
demoTitle: 构建链路播放器：dev 与 build 的分流
---

# 01 · 构建系统到底是什么：从源码到产物

## 先给一个不绕弯的定义

**构建系统 = 把开发者写的源码和资源，转换成浏览器/运行时可以直接执行的东西，并提供开发期反馈的一整套工具链。**

它至少要做两件事：

1. **开发态**：让你改一行代码后尽快看到结果（启动快、HMR 快）
2. **生产态**：产出体积小、加载快、可部署到静态托管或服务端的文件

所以「构建工具」通常不是一个函数，而是一组能力：

- 命令行与配置
- 开发服务器
- 转换器（TS / JSX / Sass / Less / Vue SFC…）
- 打包器（bundler）
- 优化器（minify / tree shaking / 分包）
- 插件系统
- 产物与 sourcemap

## 输入不只是 JavaScript

一个真实项目里，入口可能长这样：

```ts
import './style.scss'
import icon from './icon.svg'
import { Button } from '@/components'

export function App() {
  return <Button icon={icon} />
}
```

这里面至少有：

- `.ts`：需要类型擦除与语法转换
- `.tsx`：JSX 转换
- `.scss`：需要编译成 CSS
- `.svg`：需要变成 URL、内联字符串或 React 组件
- `@/components`：路径别名，需要解析
- `Button`：来自另一个模块，需要进入依赖图

构建系统的工作，就是把这些「浏览器不认识或不能高效直接使用」的东西，整理成浏览器认识的东西。

## 一条完整链路

不管是 Vite、Rsbuild、Webpack 还是纯 Rollup，底层都可以映射到下面这条链路：

| 阶段 | 做什么 | 典型工具 / 概念 |
| --- | --- | --- |
| 1. 读取入口 | 从 `entry` 开始找到第一批模块 | `entry`、`index.html` |
| 2. 解析依赖 | 处理相对路径、别名、包名、条件导出 | resolver、alias、`exports` |
| 3. 转换源码 | TS/JSX/Sass/Vue 等变成可处理模块 | esbuild、SWC、Babel、Lightning CSS |
| 4. 构建模块图 | 记录模块之间的依赖关系 | module graph |
| 5. 打包 / 服务 | dev 按需服务，build 合成 bundle | bundler、dev server |
| 6. 优化 | 摇树、压缩、分包、哈希 | tree shaking、minify、code splitting |
| 7. 输出产物 | 写 JS/CSS/HTML/资源与 sourcemap | `dist/`、`site-dist/` |

关键认知：**第 1–4 步几乎任何构建工具都要做；差异主要在第 5–6 步的实现，以及第 7 步的封装程度。**

## 开发与生产为什么分叉

早期 Vite 用 esbuild + Rollup 两套工具，本质原因就是 dev 和 build 的目标不同：

- **dev**：模块变化频繁，追求启动速度和热更新延迟。可以把模块保持独立，通过浏览器原生 ESM 按需加载。
- **build**：要上线，追求请求数少、缓存友好、体积小。必须打包、分包、压缩、加哈希。

于是出现两种开发服务器思路：

| 思路 | 代表 | 特点 |
| --- | --- | --- |
| Bundle-based dev | Webpack、Rsbuild、Rspack | 开发期也打包，dev/prod 产物一致性高 |
| Unbundled dev | 早期 Vite、Snowpack | 开发期不打包，按需转换，启动极快 |

这不是对错问题，而是取舍。Vite 8 换用 Rolldown 后，方向正是把两条链路统一成一套 Rust 工具链，减少 dev/prod 行为差异。

## 产物里到底有什么

以一次典型生产构建为例，`dist/` 里通常有：

```text
dist/
├── index.html          # 注入了带哈希的 script/link
├── assets/
│   ├── index-a1b2c3.js # 入口 chunk
│   ├── vendor-d4e5f6.js# 共享 chunk
│   ├── index-789abc.css
│   └── logo-123def.svg # 被 hash 过的静态资源
├── asset-manifest.json # 可选：资源映射
└── index.html.map      # 可选：sourcemap
```

几个概念后面会反复出现：

- **chunk**：打包后的一组模块集合，不一定等于入口
- **bundle**：可执行的输出文件，通常由多个 chunk 组成
- **asset**：JS/CSS 之外的输出，如图片、字体、WASM
- **sourcemap**：把产物位置映射回源码的位置信息
- **content hash**：根据内容生成的文件名片段，用于长期缓存

## 构建系统在工具链里的位置

```text
开发者
  ↓ 写源码
构建系统（Vite / Rsbuild / Webpack）
  ↓ 调用
内核（Rolldown / Rspack / Rollup / esbuild）
  ↓ 调用
编译器 / 解析器（Oxc / SWC / Babel / PostCSS）
  ↓ 输出
静态资源 → 浏览器 / CDN / 服务端
```

这张图先记住。**下一篇文章专门讲「内核」和「整机」的分层，以及为什么 esbuild、Rspack、Rolldown 不是同一层的东西。**

## 小结

- 构建系统解决的是「开发体验 + 生产产物」两件事，不是单纯拼 JS
- 所有构建工具都绕不开解析、转换、模块图、优化、输出这几步
- dev 与 build 的目标是冲突的，所以工具会在这一处分叉
- 判断一个构建工具，先看它在上面那张图的哪一层

配套 Demo 用时间轴播放同一份源码在 dev 与 build 下的不同路径，可以直观看到「分叉」发生在哪里。
