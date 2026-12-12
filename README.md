# 前端构建体系指南

一份从全局概念到源码架构的中文教程：先建立构建系统的心智模型，再横向对比代表工具，最后逐个深入源码架构。

站点已通过 GitHub Pages 发布：`https://pengqinping.github.io/Blog-build-system/`

## 内容结构

- **构建体系概览（5 篇）**：从源码到产物的链路、内核与整机的分层、模块图与 Tree Shaking、AST 与编译层、插件体系
- **代表工具横评（4 篇）**：工具地图、八维评分、Rust 内核三巨头（Rspack/Rolldown/Oxc）、整机对比（Vite 8/Rsbuild 2/Webpack 5）
- **工具深度解析（32 篇）**：按构建栈三层角色分为三组——编译器 Compiler（9 篇：通用算法 C1–C5 与 esbuild E1/E2、Oxc O1/O2）、打包器 Bundler（5 篇：Rollup RU1/RU2、Rolldown RD1/RD2、Webpack W1）、构建工具 Build Tool（18 篇：Vite V1–V3、Rsbuild 入门 R1–R6 与源码 S0–S8）。编译器组开头五篇抽掉具体工具，只讲通用算法：分词与语法分析、AST 遍历与改写、作用域与符号解析、代码生成与 Source Map、压缩与混淆；先用这五篇建立算法底座，再看 esbuild 与 Oxc 的工程实现。每组有独立导航锚点，文章上一篇/下一篇在组内导航、组末导流到下一组。Rolldown 讲透 scan/link/generate 三阶段，Webpack 以 Compiler/Compilation/Tapable 作为参照系。

交互 Demo 目前 17 个：工具地图与八维评分、迷你编译器实验室（分词 → AST → 作用域 → 压缩输出）、Oxc 编译流水线、Rolldown 三阶段流水线、Webpack 生命周期时间线、Vite 工具链实验室、Rollup 双阶段实验室、esbuild 流水线实验室、构建链路播放器、工具层级定位器、配置实验台、插件实验室、源码地图、Hook 实验台、构建流水线、Vant CLI 实验台、AST 层级探测器。

## 本地构建

站点构建器零依赖，直接运行：

```bash
node blog/build.mjs
```

产物输出到 `docs/`，并带 `.nojekyll`，可由 GitHub Pages 从 `main` 分支 `/docs` 目录发布。

本地预览：

```bash
python3 -m http.server 8080 --directory docs
```

然后打开 `http://localhost:8080/`。

## 目录约定

```text
blog.config.mjs       # 站点标题、三个系列、输出目录
blog/build.mjs        # 零依赖静态站构建器
content/foundation/   # 构建体系概览
content/comparison/   # 代表工具横评
content/deep-dive/    # 工具深度解析（含原有 Rsbuild 文章）
demos/                # 交互 Demo（构建时复制到 docs/demos）
docs/                 # 构建产物，Pages 发布目录
```

新增文章只需在对应系列的目录放一个带 frontmatter 的 `.md`。要配 Demo，在 frontmatter 写 `demo: demos/xx.html` 即可。深挖卷的文章应包含「源码架构」小节，说明仓库结构、核心模块与调用链。
