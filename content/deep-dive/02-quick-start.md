---
title: 02 · 快速上手：五分钟跑通第一个项目
slug: 02-quick-start
num: "R2"
order: 12
level: 基础
summary: 用 create-rsbuild 初始化项目，认识目录结构、配置文件和 dev/build/preview 三条命令。
digest: 从零创建 Rsbuild 项目，写第一份 rsbuild.config.ts，理解 npm scripts 背后的命令，并知道产物在哪里、怎么预览。
group: build-tool
---

# 02 · 快速上手：五分钟跑通第一个项目

## 环境要求

先确认 Node.js 版本：

```bash
node -v
# 需要 ^20.19.0 或 >= 22.12.0
```

## 创建项目

官方脚手架会让你选框架（Vanilla / React / Vue / Svelte 等）和包管理器：

```bash
npm create rsbuild@latest
# 或
pnpm create rsbuild@latest
```

按提示完成后进入目录安装依赖：

```bash
cd my-rsbuild-app
pnpm install
```

## 目录结构

一个最小化项目长这样：

```
my-rsbuild-app/
├── package.json
├── rsbuild.config.ts
├── src/
│   ├── index.ts        # 默认入口
│   └── index.css
└── tsconfig.json       # TS 项目可选
```

注意：Rsbuild **不强制** `src/index.ts` 这个路径，入口由 `source.entry` 决定，默认值可以在源码的 `defaultConfig.ts` 中找到。

## package.json 的脚本

脚手架生成的核心是三条命令：

```json
{
  "scripts": {
    "dev": "rsbuild dev",
    "build": "rsbuild build",
    "preview": "rsbuild preview"
  },
  "devDependencies": {
    "@rsbuild/core": "^2.3.10"
  }
}
```

| 命令 | 作用 | 典型端口 |
| --- | --- | --- |
| `rsbuild dev` | 启动 dev server，带 HMR | 3000 |
| `rsbuild build` | 生产构建，写入 `dist/` | - |
| `rsbuild preview` | 本地预览 `dist/` 产物 | 3000 |

## 第一份配置文件

`rsbuild.config.ts`：

```ts
import { defineConfig } from '@rsbuild/core';

export default defineConfig({
  html: {
    title: '我的第一个 Rsbuild 应用',
  },
  source: {
    entry: {
      main: './src/index.ts',
    },
  },
});
```

`defineConfig` 只做类型推导，运行时返回原对象。配置文件还支持 `.js`、`.mjs`、`.cjs` 和函数形式：

```ts
export default defineConfig(({ env, mode }) => ({
  html: { title: env === 'production' ? '正式版' : '开发版' },
  source: { define: { __MODE__: JSON.stringify(mode) } },
}));
```

## 跑起来

```bash
pnpm dev
```

你会看到类似输出：

```
  ➜  Local:   http://localhost:3000/
  ➜  Network: http://192.168.1.8:3000/
```

改一下 `src/index.ts` 或 CSS，浏览器会自动热更新——这背后是 dev server 与 HMR client 的配合，源码篇会展开。

## 构建与预览

```bash
pnpm build
```

产物默认写入 `dist/`：

```
dist/
├── index.html
└── static/js/
    └── index.[hash].js
```

再执行 `pnpm preview`，Rsbuild 会用本地静态服务器托管 `dist/`，验证产物是否可用。

## 不写配置文件可以吗

可以。如果根目录没有 `rsbuild.config.*`，Rsbuild 会用默认配置启动，入口默认是 `src/index.ts`，HTML 模板是内置模板。对于快速验证非常方便：

```bash
npx rsbuild dev
```

## 常见第一步踩坑

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| `Cannot find module '@rsbuild/core'` | 未安装依赖 | `pnpm install` |
| Node 版本报错 | Node < 20.19 | 升级 Node |
| 页面 404 | 入口路径不对 | 检查 `source.entry` |
| 改文件没反应 | HMR 被关闭或文件不在监听范围 | 检查 `dev.hmr` / `source.include` |
| 构建后样式丢失 | 样式未从入口 import | 在入口 `import './index.css'` |

## 下一步

现在项目已经能跑了。下一篇我们系统梳理配置项：哪些配置最常用、它们如何合并、改一个配置会影响构建链路的哪一步。
