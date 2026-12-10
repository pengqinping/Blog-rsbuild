# Rsbuild 深入指南

一份从入门到源码解析的 Rsbuild 中文教程，每篇关键知识点都配了浏览器内可交互 Demo。

站点已通过 GitHub Pages 发布：`https://pengqinping.github.io/Blog-rsbuild/`

## 内容

- **入门实战**：认识 Rsbuild、快速上手、核心配置、插件与框架接入、高级能力、调试排错
- **源码解析**：源码地图、`createRsbuild`、配置系统、插件系统、编译链路、Dev Server、内置插件、Vant CLI 实战、AST 解析分层
- **交互 Demo**：配置实验台、插件实验室、源码地图、Hook 实验台、构建流水线、Vant CLI 实验台、AST 层级探测器

教程基于 `@rsbuild/core 2.3.10`，源码分析对照 `web-infra-dev/rsbuild` 仓库 `main` 分支。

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
blog.config.mjs   # 站点标题、系列、输出目录
blog/build.mjs    # 零依赖静态站构建器
content/guide/    # 入门系列 Markdown
content/source/   # 源码解析系列 Markdown
demos/            # 交互 Demo（构建时复制到 docs/demos）
docs/             # 构建产物，Pages 发布目录
```

新增文章只需在 `content/guide/` 或 `content/source/` 放一个带 frontmatter 的 `.md`。要配 Demo，在 frontmatter 写 `demo: demos/xx.html` 即可。
