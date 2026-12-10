// 轻量 Markdown 渲染器（零依赖）
// 支持：frontmatter、# 标题、``` 代码块（带语言标记，配合 highlight.js）、**加粗**、
//       `行内码`、> 引用、- / 1. 列表、| 表格、![图片](url)、[链接](url)、--- 分隔线、段落

export function parseFrontmatter(raw) {
  const m = raw.match(/^---\s*\n([\s\S]*?)\n---\s*\n?/);
  if (!m) return { front: {}, body: raw };
  const front = {};
  for (const line of m[1].split("\n")) {
    const i = line.indexOf(":");
    if (i < 0) continue;
    const key = line.slice(0, i).trim();
    let val = line.slice(i + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    front[key] = val;
  }
  return { front, body: raw.slice(m[0].length) };
}

function esc(s) {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function inline(text) {
  let s = esc(text);
  // 行内代码
  s = s.replace(/`([^`]+)`/g, (_, c) => `<code class="inline">${c}</code>`);
  // 图片 ![alt](src)
  s = s.replace(/!\[([^\]]*)\]\(([^)]+)\)/g, (_, alt, src) => `<img src="${src}" alt="${alt}" loading="lazy">`);
  // 链接 [text](url)
  s = s.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_, t, href) => `<a href="${href}" target="_blank" rel="noopener">${t}</a>`);
  // 加粗
  s = s.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  // 斜体
  s = s.replace(/(^|[^*])\*([^*]+)\*/g, "$1<em>$2</em>");
  return s;
}

function slug(text, seen) {
  let base = text.toLowerCase().replace(/[^\w\u4e00-\u9fa5]+/g, "-").replace(/^-|-$/g, "") || "sec";
  let out = base, n = 2;
  while (seen.has(out)) out = `${base}-${n++}`;
  seen.add(out);
  return out;
}

export function renderMarkdown(md, opts = {}) {
  // imageRewrite: [{ from: "../diagrams/", to: "assets/diagrams/" }, ...]
  // 用于把 md 里指向仓库原始目录的图片，重写到站点 assets 下
  const { imageRewrite = [] } = opts;
  const lines = md.replace(/\r\n/g, "\n").split("\n");
  const out = [];
  const headings = [];
  const seen = new Set();
  let i = 0;
  let listType = null;

  const closeList = () => { if (listType) { out.push(`</${listType}>`); listType = null; } };

  while (i < lines.length) {
    const line = lines[i];

    // 代码块
    if (/^```/.test(line)) {
      closeList();
      const lang = line.slice(3).trim() || "text";
      const buf = [];
      i++;
      while (i < lines.length && !/^```/.test(lines[i])) { buf.push(lines[i]); i++; }
      i++; // 跳过结束 ```
      const label = lang && lang !== "text" ? `<div class="code-lang">${esc(lang)}</div>` : "";
      // highlight.js 用的语言名（md 里常写简写，需映射）
      const langAlias = {
        js: "javascript", ts: "typescript", jsx: "javascript", tsx: "typescript",
        sh: "bash", shell: "bash", zsh: "bash", console: "bash",
        html: "xml", htm: "xml", vue: "xml", svg: "xml",
        yml: "yaml", md: "markdown", text: "",
      };
      const hlLang = lang in langAlias ? langAlias[lang] : lang;
      const cls = hlLang ? ` class="language-${esc(hlLang)}"` : "";
      out.push(`<div class="code-block">${label}<pre><code${cls}>${esc(buf.join("\n"))}</code></pre></div>`);
      continue;
    }

    // 标题
    const hm = line.match(/^(#{1,4})\s+(.+)$/);
    if (hm) {
      closeList();
      const level = hm[1].length;
      const text = hm[2].trim();
      const id = slug(text, seen);
      headings.push({ level, text, id });
      out.push(`<h${level} id="${id}">${inline(text)}</h${level}>`);
      i++;
      continue;
    }

    // 分隔线
    if (/^---+\s*$/.test(line)) { closeList(); out.push("<hr>"); i++; continue; }

    // 引用
    if (/^>\s?/.test(line)) {
      closeList();
      const buf = [];
      while (i < lines.length && /^>\s?/.test(lines[i])) { buf.push(lines[i].replace(/^>\s?/, "")); i++; }
      out.push(`<blockquote>${inline(buf.join(" "))}</blockquote>`);
      continue;
    }

    // 表格
    if (/^\|.*\|$/.test(line) && i + 1 < lines.length && /^\|[\s:|-]+\|$/.test(lines[i + 1])) {
      closeList();
      const head = line.split("|").slice(1, -1).map((c) => c.trim());
      i += 2;
      const rows = [];
      while (i < lines.length && /^\|.*\|$/.test(lines[i])) {
        rows.push(lines[i].split("|").slice(1, -1).map((c) => c.trim()));
        i++;
      }
      const th = head.map((c) => `<th>${inline(c)}</th>`).join("");
      const tb = rows.map((r) => `<tr>${r.map((c) => `<td>${inline(c)}</td>`).join("")}</tr>`).join("");
      out.push(`<div class="table-wrap"><table><thead><tr>${th}</tr></thead><tbody>${tb}</tbody></table></div>`);
      continue;
    }

    // 有序列表
    const om = line.match(/^\s*\d+\.\s+(.+)$/);
    if (om) {
      if (listType !== "ol") { closeList(); out.push("<ol>"); listType = "ol"; }
      out.push(`<li>${inline(om[1])}</li>`);
      i++;
      continue;
    }

    // 无序列表
    const um = line.match(/^\s*[-*+]\s+(.+)$/);
    if (um) {
      if (listType !== "ul") { closeList(); out.push("<ul>"); listType = "ul"; }
      out.push(`<li>${inline(um[1])}</li>`);
      i++;
      continue;
    }

    // 空行
    if (!line.trim()) { closeList(); i++; continue; }

    // 段落：合并连续普通行
    closeList();
    const buf = [line.trim()];
    i++;
    while (i < lines.length) {
      const nx = lines[i];
      if (!nx.trim() || /^(#{1,4}\s|```|>|\||\s*\d+\.\s|\s*[-*+]\s|---)/.test(nx)) break;
      buf.push(nx.trim());
      i++;
    }
    out.push(`<p>${inline(buf.join(" "))}</p>`);
  }
  closeList();

  let html = out.join("\n");
  // 图片路径重写：按配置把 md 中的原始路径映射到站点资源目录
  for (const rule of imageRewrite) {
    if (!rule || !rule.from || !rule.to) continue;
    html = html.split(`src="${rule.from}`).join(`src="${rule.to}`);
  }
  return { html, headings };
}
