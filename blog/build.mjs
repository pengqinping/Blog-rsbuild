#!/usr/bin/env node
// static-blog-builder 通用构建器
// 用法：node build.mjs [--config ./blog.config.mjs]
//
// 设计要点：
// 1. 所有页面元数据来自 Markdown frontmatter，新增文章只写 md，不改配置
// 2. 输出全部使用相对路径，任意子路径部署（GitHub Pages 项目站）都能直接工作
// 3. 零依赖：只用到 node 内置模块 + 同目录 lib/markdown.mjs

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseFrontmatter, renderMarkdown } from "./lib/markdown.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SKILL_ROOT = path.resolve(__dirname, "..");

// ---------- 参数 ----------
const argv = process.argv.slice(2);
let configPath = path.join(process.cwd(), "blog.config.mjs");
for (let i = 0; i < argv.length; i++) {
  if ((argv[i] === "--config" || argv[i] === "-c") && argv[i + 1]) configPath = path.resolve(argv[++i]);
}
if (!fs.existsSync(configPath)) {
  console.error(`✗ 找不到配置文件：${configPath}`);
  console.error(`  请先创建 blog.config.mjs，或在命令行用 --config 指定路径。`);
  process.exit(1);
}

const cfg = (await import(pathToFileURL(configPath).href)).default;
const ROOT = path.dirname(configPath);
const OUT = path.resolve(ROOT, cfg.outDir || "dist");
const ASSETS_SRC = path.resolve(ROOT, cfg.assetsDir || path.join(SKILL_ROOT, "assets"));

const SITE = {
  title: "我的博客",
  subtitle: "",
  description: "",
  footer: "",
  lang: "zh-CN",
  ...(cfg.site || {}),
};

const LEVEL_COLORS = cfg.levelColors || { 基础: "green", 进阶: "blue", 高级: "purple" };

function esc(s) {
  return String(s == null ? "" : s)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

// ---------- 目录准备 ----------
fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });
fs.writeFileSync(path.join(OUT, ".nojekyll"), "");

function copyDir(src, dst, ext) {
  if (!fs.existsSync(src)) return 0;
  fs.mkdirSync(dst, { recursive: true });
  let n = 0;
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dst, entry.name);
    if (entry.isDirectory()) n += copyDir(s, d, ext);
    else {
      if (ext && !ext.some((e) => entry.name.toLowerCase().endsWith(e))) continue;
      fs.copyFileSync(s, d);
      n++;
    }
  }
  return n;
}

// ---------- 基础资源 ----------
fs.mkdirSync(path.join(OUT, "assets"), { recursive: true });
for (const f of ["style.css", "app.js", "highlight.min.js", "favicon.svg"]) {
  const src = path.join(ASSETS_SRC, f);
  if (fs.existsSync(src)) fs.copyFileSync(src, path.join(OUT, "assets", f));
  else console.warn(`  ! 缺少基础资源: ${f}`);
}

// 附带资源目录：copyDirs: [{ from: "images", to: "assets/images", ext: [".png", ".jpg", ".svg"] }]
for (const d of cfg.copyDirs || []) {
  const n = copyDir(path.resolve(ROOT, d.from), path.resolve(OUT, d.to), d.ext);
  if (n) console.log(`  复制 ${d.from} → ${d.to}（${n} 个文件）`);
}

// demo 目录：整目录复制到 outDir/demos
if (cfg.demosDir) {
  const n = copyDir(path.resolve(ROOT, cfg.demosDir), path.join(OUT, "demos"));
  if (n) console.log(`  复制 demo（${n} 个文件）`);
}

// ---------- 读取文章 ----------
function readCollection(col) {
  const dir = path.resolve(ROOT, col.dir);
  if (!fs.existsSync(dir)) {
    console.warn(`  ! collection "${col.id}" 目录不存在: ${col.dir}`);
    return [];
  }
  const items = [];
  for (const f of fs.readdirSync(dir)) {
    if (!/\.md$/i.test(f)) continue;
    const raw = fs.readFileSync(path.join(dir, f), "utf8");
    const { front, body } = parseFrontmatter(raw);
    const slug = (front.slug || f.replace(/\.md$/i, "")).trim();
    items.push({
      file: f,
      slug,
      front,
      body,
      title: front.title || f.replace(/\.md$/i, ""),
      // 卡片摘要只取显式 summary；digest 是文章页头部的长摘要，不用于卡片
      summary: front.summary || "",
      level: front.level || "",
      group: front.group || "",
      order: front.order !== undefined ? Number(front.order) : null,
      demo: front.demo || "",
      demoTitle: front.demoTitle || "",
    });
  }
  items.sort((a, b) => {
    if (a.order !== null && b.order !== null && a.order !== b.order) return a.order - b.order;
    if (a.order !== null && b.order === null) return -1;
    if (a.order === null && b.order !== null) return 1;
    return a.file.localeCompare(b.file, "zh-CN", { numeric: true });
  });
  return items;
}

const COLLECTIONS = (cfg.collections || []).map((col) => ({ ...col, items: readCollection(col) }));

// ---------- 页面骨架 ----------
function nav(base) {
  // navLabel 可与列表页标题不同（如列表页叫"入门到高级"，导航叫"入门教程"）
  const links = COLLECTIONS.map((c) => `<a href="${base}${c.id}/index.html">${esc(c.navLabel || c.title)}</a>`).join("");
  const logo = SITE.logo || (SITE.title || "B").slice(0, 2);
  return `<header class="topbar">
  <a class="brand" href="${base}index.html"><span class="logo">${esc(logo)}</span><span>${esc(SITE.title)}</span></a>
  <nav>
    <a href="${base}index.html">首页</a>
    ${links}
  </nav>
</header>`;
}

function footer() {
  // footer 可为字符串、字符串数组或 HTML 片段；留空则用标题 + 副标题
  const raw = SITE.footer;
  const lines = Array.isArray(raw) ? raw : (raw ? [raw] : [`${SITE.title}${SITE.subtitle ? " · " + SITE.subtitle : ""}`]);
  const inner = lines
    .map((l) => `<p>${/^\s*</.test(String(l)) ? l : esc(l)}</p>`)
    .join("\n  ");
  return `<footer class="footer">
  ${inner}
</footer>`;
}

function page({ title, body, base = "", description = "" }) {
  return `<!DOCTYPE html>
<html lang="${esc(SITE.lang)}">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta name="description" content="${esc(description || SITE.description || SITE.subtitle)}">
<title>${esc(title)} · ${esc(SITE.title)}</title>
<link rel="icon" type="image/svg+xml" href="${base}assets/favicon.svg">
<link rel="stylesheet" href="${base}assets/style.css">
</head>
<body>
${nav(base)}
${body}
${footer()}
<script src="${base}assets/highlight.min.js"></script>
<script src="${base}assets/app.js"></script>
</body>
</html>`;
}

// ---------- 徽章 ----------
function badgeHtml(b, item) {
  if (!b) return "";
  if (b.type === "fixed") {
    return `<span class="badge ${esc(b.style || "")}">${esc(b.text || "")}</span>`;
  }
  if (!item.level) return "";
  return `<span class="badge ${esc(LEVEL_COLORS[item.level] || "")}">${esc(item.level)}</span>`;
}
// ---------- 分组辅助 ----------
// 文章所属分组定义（col.groups 中 id 匹配 frontmatter 的 group）
function groupOf(col, item) {
  if (!item.group || !Array.isArray(col.groups)) return null;
  return col.groups.find((g) => g.id === item.group) || null;
}
// 分组锚点：列表页与文章面包屑共用，保证跳转落到对应分组
function groupAnchor(col, g) {
  return `${col.id}-${g.id}`;
}

// 文章页徽章：有分组时用分组徽章（编译器 / 打包器 / 构建工具）
function badgeFor(col, item) {
  const g = groupOf(col, item);
  return badgeHtml(g ? g.badge : col.badge, item);
}
// 卡片徽章：有分组时用分组徽章；cardBadge 显式设为 null 表示卡片不显示徽章
function cardBadgeFor(col, item) {
  const g = groupOf(col, item);
  const b = g ? g.badge : ("cardBadge" in col ? col.cardBadge : col.badge);
  return badgeHtml(b, item);
}

// ---------- 卡片 ----------
// items 传入子集时只渲染该分组；不传则渲染整卷
function cardsFor(col, base, items) {
  const list = items || col.items;
  const extraClass = col.cardClass ? ` ${esc(col.cardClass)}` : "";
  return list.map((it, idx) => {
    const isDemo = /\.html?$/i.test(it.demo);
    const label = isDemo
      ? (col.cardLabelDemo || "阅读 + 交互 Demo →")
      : (it.demo ? (col.cardLabelExtra || "含配套代码 →") : (col.cardLabel || "阅读 →"));
    const num = it.front.num || String(idx + 1).padStart(2, "0");
    const cardTitle = it.front.cardTitle || it.title;
    return `<a class="card${extraClass}" href="${base}${col.id}/${it.slug}.html">
    <div class="card-top">${cardBadgeFor(col, it)}<span class="num">${esc(num)}</span></div>
    <h3>${esc(cardTitle)}</h3>
    ${it.summary ? `<p>${esc(it.summary)}</p>` : ""}
    <span class="card-link">${esc(label)}</span>
  </a>`;
  }).join("\n");
}

// ---------- 分组渲染 ----------
// 返回该集合按 groups 切分的 HTML 片段；无 groups 时返回 null
function groupedBlocks(col, base, opts = {}) {
  if (!Array.isArray(col.groups) || !col.groups.length) return null;
  const compact = !!opts.compact; // 首页用紧凑版
  return col.groups.map((g) => {
    const items = col.items.filter((it) => it.group === g.id);
    if (!items.length) return "";
    const anchor = groupAnchor(col, g);
    const badge = badgeHtml(g.badge, null);
    if (compact) {
      return `<div class="group-block compact" id="${esc(anchor)}">
    <div class="group-head"><h3>${badge} ${esc(g.title)} <span class="group-count">${items.length} 篇</span></h3>${g.subtitle ? `<p>${esc(g.subtitle)}</p>` : ""}</div>
    <div class="cards">${cardsFor(col, base, items)}</div>
  </div>`;
    }
    return `<section class="group-block" id="${esc(anchor)}">
    <div class="group-head">
      <h2>${badge} ${esc(g.title)} <span class="group-count">${items.length} 篇</span></h2>
      ${g.subtitle ? `<p>${esc(g.subtitle)}</p>` : ""}
      ${g.intro ? `<p class="group-intro">${esc(g.intro)}</p>` : ""}
    </div>
    <div class="cards">${cardsFor(col, base, items)}</div>
  </section>`;
  }).join("\n");
}

// ---------- 首页 ----------
const heroButtons = COLLECTIONS.slice(0, 2).map((c, i) =>
  `<a class="btn ${i === 0 ? "primary" : "ghost"}" href="${c.id}/index.html">${esc(c.cta || `${c.title} →`)}</a>`
).join("");

const sections = COLLECTIONS.map((c, i) => {
  const grouped = groupedBlocks(c, "", { compact: true });
  return `<section class="section${i % 2 ? " alt" : ""}">
  <div class="section-head">
    <h2>${esc(c.title)}${c.items.length ? ` · ${c.items.length} 篇` : ""}</h2>
    ${c.subtitle ? `<p>${esc(c.subtitle)}</p>` : ""}
  </div>
  ${grouped || `<div class="cards">${cardsFor(c, "")}</div>`}
</section>`;
}).join("\n");

// 统计项：cfg.stats 优先（全局自定义，可含 HTML），否则按 collection 篇数自动生成
const stats = (Array.isArray(cfg.stats) && cfg.stats.length)
  ? cfg.stats.map((s) => `<span>${s}</span>`).join("")
  : COLLECTIONS.map((c) => {
      if (Array.isArray(c.stats)) {
        return c.stats.map((s) => `<span><strong>${c.items.length}</strong> ${esc(s)}</span>`).join("");
      }
      return `<span><strong>${c.items.length}</strong> 篇${esc(c.title)}</span>`;
    }).join("");

const homeBody = `<main class="home">
  <section class="hero">
    <div class="hero-inner">
      <h1>${esc(SITE.title)}</h1>
      ${SITE.subtitle ? `<p class="hero-sub">${esc(SITE.subtitle)}</p>` : ""}
      <div class="hero-actions">${heroButtons}</div>
      <div class="hero-stats">${stats}</div>
    </div>
  </section>
  ${sections}
</main>`;
fs.writeFileSync(path.join(OUT, "index.html"), page({ title: "首页", body: homeBody, base: "", description: SITE.description || SITE.subtitle }));

// ---------- 各系列：列表页 + 文章页 ----------
for (const col of COLLECTIONS) {
  fs.mkdirSync(path.join(OUT, col.id), { recursive: true });

  // 列表页
  const listTitle = col.pageTitle || col.title;
  const grouped = groupedBlocks(col, "../");
  const groupNav = Array.isArray(col.groups) && col.groups.length
    ? `<nav class="group-nav">${col.groups.map((g) => {
        const n = col.items.filter((it) => it.group === g.id).length;
        return `<a href="#${esc(groupAnchor(col, g))}">${esc(g.title)} · ${n} 篇</a>`;
      }).join("")}</nav>`
    : "";
  const listBody = `<main class="content">
  <div class="breadcrumb"><a href="../index.html">首页</a> / ${esc(col.title)}</div>
  <h1>${esc(listTitle)}${col.items.length ? ` · ${col.items.length} 篇` : ""}</h1>
  ${col.intro ? `<p class="lead">${esc(col.intro)}</p>` : (col.subtitle ? `<p class="lead">${esc(col.subtitle)}</p>` : "")}
  ${groupNav}
  ${grouped || `<div class="cards">${cardsFor(col, "../")}</div>`}
</main>`;
  fs.writeFileSync(
    path.join(OUT, col.id, "index.html"),
    // <title> 用短系列名，h1 可用 pageTitle 更长，避免标签页重复
    page({ title: col.title, body: listBody, base: "../", description: col.intro || col.subtitle })
  );

  // 文章页
  col.items.forEach((it, idx) => {
    const base = "../";
    const { html, headings } = renderMarkdown(it.body, {
      imageRewrite: (cfg.imageRewrite || []).map((r) => ({ from: r.from, to: `${base}${r.to}` })),
    });

    const tocLevels = col.tocLevels || [2];
    const toc = headings
      .filter((h) => tocLevels.includes(h.level))
      .map((h) => `<a href="#${h.id}">${esc(h.text)}</a>`)
      .join("");

    const isDemo = /\.html?$/i.test(it.demo);
    const demoTip = col.demoTip || "这是一个可以直接点击、输入的真实交互页面。";
    const demoBlock = isDemo ? `<section class="demo-section">
    <div class="demo-head"><h2>动手试试 · ${esc(it.demoTitle || "交互 Demo")}</h2><a class="demo-open" href="${base}${it.demo}" target="_blank" rel="noopener">全屏打开 ↗</a></div>
    <iframe class="demo-frame" src="${base}${it.demo}" title="${esc(it.demoTitle || "交互 Demo")}" loading="lazy"></iframe>
    <p class="demo-tip">${esc(demoTip)}</p>
  </section>` : "";

    // 组内翻页：有 groups 时只在同组相邻文章间导航，避免跨类跳转
    const curGroup = groupOf(col, it);
    const navItems = curGroup ? col.items.filter((x) => x.group === curGroup.id) : col.items;
    const navIdx = navItems.indexOf(it);
    const prev = navItems[navIdx - 1];
    let next = navItems[navIdx + 1];
    // 分组最后一篇：先导流到下一组的列表锚点，没有下一组再走跨系列链接
    let nextIsGroupJump = false;
    if (!next && curGroup && Array.isArray(col.groups)) {
      const gi = col.groups.indexOf(curGroup);
      const nextGroup = col.groups[gi + 1];
      if (nextGroup) { next = nextGroup; nextIsGroupJump = true; }
    }
    const nextLabel = nextIsGroupJump
      ? `${esc(next.title)} →`
      : (next ? `${esc(next.front.cardTitle || next.title)} →` : "");
    const nextHref = nextIsGroupJump
      ? `${base}${col.id}/index.html#${esc(groupAnchor(col, next))}`
      : (next ? `${base}${col.id}/${next.slug}.html` : "");
    const nextHtml = next
      ? `<a class="next" href="${nextHref}">${nextLabel}</a>`
      : (col.nextLink ? `<a class="next" href="${base}${col.nextLink.collection}/index.html">${esc(col.nextLink.label)}</a>` : "<span></span>");
    const groupCrumb = curGroup ? ` / <a href="${base}${col.id}/index.html#${esc(groupAnchor(col, curGroup))}">${esc(curGroup.title)}</a>` : "";
    const navLinks = `<div class="article-nav">
    ${prev ? `<a class="prev" href="${base}${col.id}/${prev.slug}.html">← ${esc(prev.front.cardTitle || prev.title)}</a>` : "<span></span>"}
    ${nextHtml}
  </div>`;

    const bodyHtml = `<main class="article">
  <div class="breadcrumb"><a href="${base}index.html">首页</a> / <a href="${base}${col.id}/index.html">${esc(col.title)}</a>${groupCrumb} / ${esc(it.front.cardTitle || it.title)}</div>
  <div class="article-head${col.headClass ? " " + esc(col.headClass) : ""}">
    ${badgeFor(col, it)}
    <h1>${esc(it.title)}</h1>
    ${it.front.digest ? `<p class="digest">${esc(it.front.digest)}</p>` : ""}
  </div>
  <div class="article-layout">
    <aside class="toc"><div class="toc-title">目录</div>${toc}</aside>
    <article class="markdown">${html}${demoBlock}${navLinks}</article>
  </div>
</main>`;

    fs.writeFileSync(
      path.join(OUT, col.id, `${it.slug}.html`),
      page({ title: it.title, body: bodyHtml, base, description: it.front.digest || it.summary })
    );
  });
}

// ---------- 结果 ----------
console.log(`✓ 构建完成 → ${path.relative(ROOT, OUT) || "."}`);
for (const c of COLLECTIONS) console.log(`  ${c.title}（${c.id}）: ${c.items.length} 篇`);
console.log(`  基础资源: ${ASSETS_SRC === path.join(SKILL_ROOT, "assets") ? "来自 skill" : path.relative(ROOT, ASSETS_SRC)}`);
