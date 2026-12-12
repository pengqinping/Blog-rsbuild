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
        "本卷按构建栈的三层角色分为三组：编译器负责把源码转换与优化（esbuild、Oxc），打包器负责模块图与产物拼装（Rollup、Rolldown、Webpack），构建工具负责把前两者封装成开箱即用的整机（Vite、Rsbuild）。每篇都包含架构设计与源码级解析：Oxc 讲透 parser / semantic / transformer / minifier，Rolldown 讲透 scan / link / generate。原有 Rsbuild 入门与源码文章归入「构建工具」组，编号 R / S 表示原入门 / 原源码系列。",
      dir: "content/deep-dive",
      badge: { type: "fixed", text: "源码", style: "dark" },
      tocLevels: [2, 3],
      cardLabel: "进入深挖 →",
      cardLabelDemo: "阅读 + 交互 Demo →",
      // 深挖卷按「编译器 / 打包器 / 构建工具」三层角色分组展示
      groups: [
        {
          id: "compiler",
          title: "编译器 · Compiler",
          subtitle: "把源码解析、转换、压缩成另一种形态，是构建栈的底座",
          intro:
            "这一组讲「代码如何被编译」。esbuild 用 Go 与两遍 parser 把编译做到极快，Oxc 用 Rust 的 arena AST 与索引化符号表重建整套编译工具箱。它们不负责拼装最终产物，却是上层 bundler 与 build tool 的性能引擎。",
          badge: { type: "fixed", text: "编译器", style: "purple" },
        },
        {
          id: "bundler",
          title: "打包器 · Bundler",
          subtitle: "以模块图为核心，做依赖解析、Tree Shaking 与 Chunk 拼装",
          intro:
            "这一组讲「模块如何变成产物」。Rollup 奠定 Tree Shaking 与插件契约，Rolldown 用 scan / link / generate 三阶段重建兼容 Rollup 内核，Webpack 则用 Compiler / Compilation / Tapable 提供最完整的参照系。",
          badge: { type: "fixed", text: "打包器", style: "blue" },
        },
        {
          id: "build-tool",
          title: "构建工具 · Build Tool",
          subtitle: "把内核封装成整机：dev server、HMR、语义化配置与插件生态",
          intro:
            "这一组讲「开发者如何被服务」。Vite 8 用 Rolldown 统一双内核，Rsbuild 在 Rspack 之上提供语义化配置与开发服务器。你还能看到 Vant CLI 如何把 Rsbuild 当内核嵌入 CLI、以及 AST 在整台机器里到底发生在哪一层。",
          badge: { type: "fixed", text: "构建工具", style: "green" },
        },
      ],
    },
  ],
};
