---
title: 03 · 模块图、依赖解析、Tree Shaking 与分包
slug: 03-module-graph
order: 3
summary: 从入口开始讲清模块图怎么建立、依赖怎么解析、Tree Shaking 怎么判定可删除代码、chunk 怎么切分。
digest: 模块图是构建系统的中枢。依赖解析决定图里有什么节点，Tree Shaking 决定哪些节点能删，分包决定节点怎么组合成产物。理解这三件事，就理解了生产构建的一半。
---

# 03 · 模块图、依赖解析、Tree Shaking 与分包

## 模块图是中枢

从入口开始，构建系统不断做同一件事：

```text
入口 → 解析依赖 → 找到新模块 → 再解析它的依赖 → ……
```

最终得到一张有向图：

```text
index.ts
├── style.scss
├── @/components/Button.tsx
│   ├── ./Button.module.scss
│   └── react
└── lodash-es/debounce
```

这张图就是 **module graph**。后面所有优化都基于它：

- Tree Shaking：图里哪些导出没人用
- Code Splitting：哪些模块可以单独成 chunk
- HMR：某个模块变了，影响哪些边界
- 缓存：哪些模块可以复用上次结果

## 依赖解析：从字符串到真实文件

`import { Button } from '@/components'` 里的字符串不能直接当文件路径用，需要经过 resolver：

| 写法 | 解析规则 |
| --- | --- |
| `./foo` | 相对当前文件 |
| `@/components` | 别名（alias）映射到源码目录 |
| `react` | 从 `node_modules` 查找 |
| `pkg/subpath` | 看 `package.json` 的 `exports` |
| `#internal` | package imports |

解析还要处理：

- 扩展名补全（`.js/.ts/.tsx/.json`）
- 目录入口（`index.js`）
- 条件导出（`import` / `require` / `browser`）
- ESM 与 CommonJS 互认

**为什么重要**：同一个包名在不同工具下解析到不同文件，是「构建结果不一致」的常见原因。整机层的配置（`resolve.alias`、`source.alias`）最终都会落到内核的 resolver 上。

## ESM 为什么让优化变简单

CommonJS 是运行时加载：

```js
const { foo } = require('./mod') // 运行时才知道 mod 导出什么
```

ESM 是静态结构：

```js
import { foo } from './mod' // 解析阶段就能确定
```

静态结构让构建系统可以在打包前就构建完整模块图，并确定：

- 谁依赖谁
- 哪些导出被使用
- 哪些副作用必须保留

这就是 Tree Shaking 的前提。

## Tree Shaking：删除未使用的代码

Tree Shaking 不是「字符串删除」，而是基于模块图的静态分析：

```js
// math.js
export function add(a, b) { return a + b }
export function mul(a, b) { return a * b } // 没人 import

// index.js
import { add } from './math'
console.log(add(1, 2))
```

如果 `mul` 没有副作用，就可以从产物中移除。

判定能不能删，主要看：

| 信号 | 作用 |
| --- | --- |
| `sideEffects: false` | package.json 声明整个包无副作用 |
| `/*#__PURE__*/` | 标注某次调用可安全删除 |
| 顶层副作用代码 | 阻止整个模块被删 |
| re-export 链 | 影响导出是否能被追踪 |

常见坑：

- 样式导入被当成副作用，不能随便删
- 某些库用 CommonJS 发布，Tree Shaking 效果差
- 动态属性访问让静态分析失效

## Code Splitting：把图切成 chunk

切分通常来自三种方式：

1. **多入口**：每个 entry 一个初始 chunk
2. **动态 import**：`import('./page')` 产生异步 chunk
3. **共享提取**：多个入口共用的模块抽成 vendor chunk

```js
const Page = () => import('./Page') // 这里产生一个异步 chunk
```

切分目标：

- 首屏只加载必要代码
- 公共依赖不重复打包
- chunk 文件名带 hash，便于长期缓存
- chunk 大小适中，避免过多请求

## dev 为什么不打包也能跑

早期 Vite 的开发服务器走 unbundled 路线：

```text
浏览器请求 /src/main.ts
  → dev server 转换 TS → JS
  → 浏览器解析 import，再逐个请求依赖
```

这要求浏览器原生支持 ESM，也要求依赖预构建（把 CommonJS 依赖提前处理成 ESM）。

Bundle-based dev server（Webpack / Rspack / Rsbuild）则相反：开发期也先打包到内存，再提供给浏览器。

两条路线的取舍：

| 维度 | Unbundled dev | Bundle-based dev |
| --- | --- | --- |
| 启动速度 | 极快 | 随项目变大变慢 |
| HMR 粒度 | 模块级 | 通常也是模块级，但依赖重新构建 |
| dev/prod 一致性 | 较弱 | 强 |
| 对浏览器要求 | 需要原生 ESM | 无特殊要求 |

Vite 8 用 Rolldown 统一内核，本质上是在保留整机层体验的同时，减少两条链路的行为差异。

## 产物里的 chunk 关系

一次多入口 + 动态导入的构建，产物可能像：

```text
dist/
├── index.html          → index.js + shared.js
├── admin.html          → admin.js + shared.js
├── index.js
├── admin.js
├── shared.js           → 两个入口共用
└── page-async.js       → 由动态 import 产生
```

理解模块图后，这张结构就不是 magic 了：入口决定初始 chunk，动态 import 决定异步 chunk，共享节点决定 shared chunk。

## 小结

- 模块图是构建系统的中枢，优化都建立在它之上
- resolver 决定图里有哪些节点，整机配置最终落到内核 resolver
- Tree Shaking 依赖 ESM 静态结构，副作用判断是关键
- Code Splitting 是图的切分，不是简单的文件复制
- dev 是否打包只是策略差异，模块图始终存在

深挖卷会从源码角度拆解 Rspack 和 Rolldown 如何构建 module graph、如何做 DCE 与 chunk 生成。
