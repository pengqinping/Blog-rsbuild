// 站点配置：改这里就能改整站外观与结构
export default {
  site: {
    title: "前端构建体系指南",
    subtitle: "从全局概念到源码架构 · 讲透 Vite、Rsbuild、Rspack、Rolldown 与 Oxc",
    description:
      "一份系统学习前端构建体系的中文教程：先建立全局心智模型，再横向对比代表工具，最后逐个深入源码架构，覆盖 esbuild、Rollup、Vite、Rspack、Rsbuild、Rolldown 与 Oxc。",
    logo: "FB",
    footer: "前端构建体系指南 · 从概念到源码",
    lang: "zh-CN",
  },

  // 构建输出目录。GitHub Pages 从 main 分支 /docs 发布
  outDir: "docs",

  // 基础资源目录
  assetsDir: "blog/assets",

  // demo 目录：整目录复制到 <outDir>/demos
  demosDir: "demos",

  // 图片路径重写
  imageRewrite: [{ from: "../images/", to: "assets/images/" }],
  copyDirs: [{ from: "images", to: "assets/images" }],

  levelColors: {
    基础: "green",
    进阶: "blue",
    高级: "purple",
  },

  // 三个系列：先概念，再横评，最后逐工具深挖（含源码架构解析）
  collections: [
    {
      id: "foundation",
      title: "构建体系概览",
      navLabel: "体系概览",
      subtitle: "先建立共同的语言与心智模型",
      intro:
        "不绑定任何具体工具。先讲清从源码到产物的完整链路、内核与整机的分层、模块图与 AST 的作用，以及插件体系的设计差异。理解这一卷，后面看任何构建工具都会快很多。",
      dir: "content/foundation",
      badge: { type: "level" },
      tocLevels: [2, 3],
      cardLabel: "开始阅读 →",
      cardLabelDemo: "阅读 + 交互 Demo →",
      nextLink: { collection: "comparison", label: "进入代表工具横评 →" },
    },
    {
      id: "comparison",
      title: "代表工具横评",
      navLabel: "工具横评",
      subtitle: "用同一套维度看清工具之间的关系",
      intro:
        "把 Vite、Rsbuild、Webpack、Rollup、esbuild、Rspack、Rolldown、Oxc 放进同一张地图，从开发体验、生产构建、生态兼容、插件成本和底层架构几个维度逐一比较。",
      dir: "content/comparison",
      badge: { type: "fixed", text: "对比", style: "green" },
      tocLevels: [2, 3],
      cardLabel: "查看对比 →",
      cardLabelDemo: "阅读 + 交互 Demo →",
      nextLink: { collection: "deep-dive", label: "进入工具深度解析 →" },
    },
    {
      id: "deep-dive",
      title: "工具深度解析",
      navLabel: "工具深挖",
      subtitle: "每个工具都包含架构设计与源码级解析",
      intro:
        "路线：esbuild（E）→ Rollup（RU）→ Vite（V）→ Rspack / Rsbuild（R / S）→ Oxc（O）→ Rolldown（RD）→ Webpack（W）。每篇都包含架构设计与源码级解析：Oxc 讲透 parser / semantic / transformer / minifier，Rolldown 讲透 module loader / linker / IR / codegen。原有的 Rsbuild 入门与源码文章整体归入这一卷，编号 R / S 表示原入门 / 原源码系列。",
      dir: "content/deep-dive",
      badge: { type: "fixed", text: "源码", style: "dark" },
      tocLevels: [2, 3],
      cardLabel: "进入深挖 →",
      cardLabelDemo: "阅读 + 交互 Demo →",
    },
  ],
};
