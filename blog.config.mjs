// 站点配置：改这里就能改整站外观与结构
export default {
  site: {
    title: "Rsbuild 深入指南",
    subtitle: "从零上手到源码解析 · 每篇配可交互 Demo",
    description:
      "一份系统学习 Rsbuild 的中文教程：覆盖安装配置、插件开发、多环境构建，以及 createRsbuild、配置系统、插件系统、Rspack 编译链路的源码解析。",
    logo: "RB",
    footer: "Rsbuild 深入指南 · 基于 @rsbuild/core 2.x",
    lang: "zh-CN",
  },

  // 构建输出目录。GitHub Pages 从 main 分支 /docs 发布最省事
  outDir: "docs",

  // 基础资源目录（主题样式、高亮库、favicon）
  assetsDir: "blog/assets",

  // demo 目录：整目录复制到 <outDir>/demos
  demosDir: "demos",

  // 图片路径重写：md 里写 ../images/x.png，构建后指向 assets/images/x.png
  imageRewrite: [{ from: "../images/", to: "assets/images/" }],
  copyDirs: [{ from: "images", to: "assets/images" }],

  levelColors: {
    基础: "green",
    进阶: "blue",
    高级: "purple",
  },

  // 系列（collection）：每个系列一个目录、一个列表页
  // 文章元数据全部来自 md 的 frontmatter，新增文章不需要改这里
  collections: [
    {
      id: "guide",
      title: "入门实战",
      subtitle: "从创建第一个项目开始，逐步掌握配置、插件与高级能力",
      intro:
        "按推荐顺序阅读：先跑起来，再理解配置项，最后写自己的插件。每篇都给出可直接复制的命令和代码，关键知识点配浏览器内可操作的实验。",
      dir: "content/guide",
      badge: { type: "level" },
      tocLevels: [2, 3],
      cardLabel: "开始阅读 →",
      cardLabelDemo: "阅读 + 动手实验 →",
    },
    {
      id: "source",
      title: "源码解析",
      subtitle: "沿着 createRsbuild → 配置 → 插件 → Compiler 的调用链读源码",
      intro:
        "基于 web-infra-dev/rsbuild 的 packages/core/src 展开。每篇聚焦一条主线，引用真实函数与代码结构，告诉你「为什么这样设计」而不只是「代码长什么样」。",
      dir: "content/source",
      badge: { type: "fixed", text: "源码", style: "dark" },
      tocLevels: [2, 3],
      cardLabel: "进入源码 →",
      cardLabelDemo: "阅读 + 交互 Demo →",
    },
  ],
};
