// 站点轻量交互：代码高亮 + 代码复制按钮 + 目录高亮
(function () {
  // 代码语法高亮（highlight.js 本地文件，未注册的语言自动跳过）
  if (window.hljs) {
    document.querySelectorAll("pre code[class*='language-']").forEach((el) => {
      const m = el.className.match(/language-([\w-]+)/);
      const name = m && m[1];
      if (name && !window.hljs.getLanguage(name)) return;
      try { window.hljs.highlightElement(el); } catch (e) { /* 忽略 */ }
    });
  }

  // 给代码块加复制按钮
  document.querySelectorAll(".code-block").forEach((block) => {
    const btn = document.createElement("button");
    btn.className = "copy-btn";
    btn.type = "button";
    btn.textContent = "复制";
    btn.title = "复制代码";
    Object.assign(btn.style, {
      position: "absolute", top: "0", right: "0", margin: "0",
      padding: "4px 12px", background: "rgba(255,255,255,.05)",
      color: "#8b949e", border: "0", borderBottomLeftRadius: "8px",
      fontSize: "11px", cursor: "pointer", zIndex: "2",
    });
    const lang = block.querySelector(".code-lang");
    if (lang) lang.style.right = "56px";
    btn.addEventListener("click", async () => {
      const code = block.querySelector("code")?.textContent || "";
      try { await navigator.clipboard.writeText(code); btn.textContent = "已复制"; }
      catch { btn.textContent = "失败"; }
      setTimeout(() => { btn.textContent = "复制"; }, 1600);
    });
    block.appendChild(btn);
  });

  // 目录当前项高亮
  const links = [...document.querySelectorAll(".toc a")];
  if (links.length && "IntersectionObserver" in window) {
    const map = new Map();
    links.forEach((a) => {
      const el = document.getElementById(a.getAttribute("href")?.slice(1));
      if (el) map.set(el, a);
    });
    const obs = new IntersectionObserver((entries) => {
      entries.forEach((e) => {
        if (e.isIntersecting) {
          links.forEach((a) => { a.style.color = ""; a.style.borderLeftColor = ""; });
          const a = map.get(e.target);
          if (a) { a.style.color = "var(--green)"; a.style.borderLeftColor = "var(--green)"; }
        }
      });
    }, { rootMargin: "-80px 0px -70% 0px" });
    map.forEach((_, el) => obs.observe(el));
  }
})();
