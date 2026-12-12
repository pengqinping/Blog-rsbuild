---
title: 00 · 源码地图：从哪里开始读 Rsbuild
slug: 00-source-map
num: "S0"
order: 20
summary: 一张地图看清 packages/core/src 的目录职责与推荐阅读顺序。
digest: Rsbuild 的源码不算大，但模块之间环环相扣。本文先建立整体地图：实例、上下文、配置、插件、编译器、服务器各在哪个文件，再给出一条不会迷路的阅读路径。
demo: demos/03-source-map.html
demoTitle: 源码地图：点击模块看职责与调用关系
group: build-tool
---

# 00 · 源码地图：从哪里开始读 Rsbuild

## 仓库布局

Rsbuild 是 monorepo。教程聚焦核心包：

```
rsbuild/
├── packages/
│   ├── core/                 # @rsbuild/core，本文主角
│   │   └── src/
│   │       ├── index.ts
│   │       ├── createRsbuild.ts
│   │       ├── createContext.ts
│   │       ├── defaultConfig.ts
│   │       ├── loadConfig.ts
│   │       ├── loadEnv.ts
│   │       ├── mergeConfig.ts
│   │       ├── configChain.ts
│   │       ├── initConfigs.ts
│   │       ├── initPlugins.ts
│   │       ├── pluginManager.ts
│   │       ├── pluginHelper.ts
│   │       ├── hooks.ts
│   │       ├── rspackConfig.ts
│   │       ├── createCompiler.ts
│   │       ├── build.ts
│   │       ├── inspectConfig.ts
│   │       ├── restart.ts
│   │       ├── logger.ts
│   │       ├── constants.ts
│   │       ├── cli/
│   │       ├── client/
│   │       ├── helpers/
│   │       ├── loader/
│   │       ├── plugins/
│   │       ├── rspack-plugins/
│   │       ├── server/
│   │       └── types/
│   ├── plugin-react/
│   ├── plugin-vue/
│   └── ...
```

## 按职责分组

| 分组 | 关键文件 | 职责 |
| --- | --- | --- |
| API 入口 | `index.ts`、`createRsbuild.ts` | 导出 API、组装 Rsbuild 实例 |
| 上下文 | `createContext.ts` | 创建 `context`、`environment` 上下文，Proxy 只读保护 |
| 配置系统 | `defaultConfig.ts`、`loadConfig.ts`、`loadEnv.ts`、`mergeConfig.ts`、`initConfigs.ts` | 默认配置、加载、合并、归一化 |
| 插件系统 | `initPlugins.ts`、`pluginManager.ts`、`hooks.ts`、`plugins/` | 注册内置/用户插件，创建插件 API，调度 hook |
| 编译链路 | `rspackConfig.ts`、`configChain.ts`、`createCompiler.ts`、`build.ts` | 生成 Rspack 配置、创建 Compiler、执行构建 |
| 开发服务 | `server/`、`client/`、`restart.ts` | dev/preview server、HMR 客户端、配置变更重启 |
| 辅助 | `helpers/`、`logger.ts`、`loader/`、`rspack-plugins/`、`types/` | 工具函数、日志、loader、Rspack 插件、类型 |

## 一条主线

所有命令都从 `createRsbuild()` 开始：

```
createRsbuild()
  ├─ loadEnv()              读取 .env
  ├─ createContext()        建立 context / hooks / restartManager
  ├─ initPluginAPI()        生成插件 api
  ├─ applyDefaultPlugins()  注册内置插件
  ├─ addPlugins(用户插件)
  │
  ├─ build()
  │    └─ createCompiler()
  │         ├─ initConfigs()
  │         │    └─ generateRspackConfig()
  │         │         ├─ modifyBundlerChain
  │         │         └─ modifyRspackConfig
  │         └─ rspack compiler
  │
  ├─ startDevServer()
  │    └─ createDevServer() + createCompiler() + listen()
  │
  └─ preview()
       └─ startPreviewServer()
```

记住这条主线，后面每篇只是把其中一段放大。

## 推荐阅读顺序

1. **本文**：建立地图；
2. **createRsbuild 与 Context**：看实例如何被组装、context 里有什么；
3. **配置系统**：从 `loadConfig` 到 `initConfigs`；
4. **插件系统**：hook 的实现与插件 API 的创建；
5. **Rspack 配置与编译链路**：`generateRspackConfig` → `createCompiler` → `build`；
6. **开发服务器与 HMR**：server 目录与 client 目录；
7. **内置插件与资源处理**：`plugins/`、`loader/`、`rspack-plugins/`。

## 读源码的方法

- 先读类型：`types/` 目录能快速建立词汇表；
- 顺着调用链读，不要按文件名字母序读；
- 遇到 `callChain` / `callBatch` 先看 `hooks.ts`；
- 遇到配置字段不知道从哪来，看 `defaultConfig.ts`；
- 用 `rsbuild inspect` 把抽象配置变成具体对象再对照。

## 交互地图

下面的 Demo 把这张地图做成了可点击的界面：选择模块，查看职责、关键文件和上下游关系。
