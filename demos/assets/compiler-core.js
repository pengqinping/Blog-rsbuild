// MiniCompiler：教学用的极简编译器内核
// 覆盖 tokenize → parse → scope analyze → fold/DCE → mangle → codegen
// 只支持 JS 的一个子集：var/let/const、function、return、if/else、块、表达式
(function (global) {
  "use strict";

  // ---------- 词法 ----------
  const KEYWORDS = new Set(["var", "let", "const", "function", "return", "if", "else", "true", "false", "null"]);
  const PUNCTS = ["===", "!==", "==", "!=", "<=", ">=", "&&", "||", "=>",
    "+", "-", "*", "/", "%", "<", ">", "=", "(", ")", "{", "}", ";", ",", ".", "!", "?"];

  function tokenize(src) {
    const tokens = [];
    let i = 0, line = 1, col = 1;

    const adv = (n = 1) => {
      for (let k = 0; k < n; k++) {
        if (src[i] === "\n") { line++; col = 1; } else { col++; }
        i++;
      }
    };

    while (i < src.length) {
      const ch = src[i];

      if (ch === "\n" || ch === " " || ch === "\t" || ch === "\r") { adv(); continue; }

      // 注释
      if (ch === "/" && src[i + 1] === "/") {
        while (i < src.length && src[i] !== "\n") adv();
        continue;
      }
      if (ch === "/" && src[i + 1] === "*") {
        adv(2);
        while (i < src.length && !(src[i] === "*" && src[i + 1] === "/")) adv();
        adv(2);
        continue;
      }

      const start = i, sl = line, sc = col;

      // 字符串
      if (ch === '"' || ch === "'") {
        const quote = ch;
        adv();
        let out = "";
        while (i < src.length && src[i] !== quote) {
          if (src[i] === "\\") {
            const n = src[i + 1];
            out += n === "n" ? "\n" : n === "t" ? "\t" : n;
            adv(2);
          } else { out += src[i]; adv(); }
        }
        adv();
        tokens.push({ kind: "str", value: out, raw: src.slice(start, i), start, end: i, line: sl, col: sc });
        continue;
      }

      // 数字
      if (/[0-9]/.test(ch) || (ch === "." && /[0-9]/.test(src[i + 1] || ""))) {
        while (i < src.length && /[0-9._]/.test(src[i])) adv();
        const raw = src.slice(start, i);
        tokens.push({ kind: "num", value: Number(raw.replace(/_/g, "")), raw, start, end: i, line: sl, col: sc });
        continue;
      }

      // 标识符 / 关键字
      if (/[A-Za-z_$]/.test(ch)) {
        while (i < src.length && /[A-Za-z0-9_$]/.test(src[i])) adv();
        const raw = src.slice(start, i);
        tokens.push({
          kind: KEYWORDS.has(raw) ? "kw" : "ident",
          value: raw, raw, start, end: i, line: sl, col: sc,
        });
        continue;
      }

      // 标点：最长匹配
      const p = PUNCTS.find((x) => src.startsWith(x, i));
      if (!p) throw new SyntaxError(`第 ${line} 行第 ${col} 列出现无法识别的字符 "${ch}"`);
      adv(p.length);
      tokens.push({ kind: "punc", value: p, raw: p, start, end: i, line: sl, col: sc });
    }

    tokens.push({ kind: "eof", value: "<eof>", raw: "", start: i, end: i, line, col });
    return tokens;
  }

  // ---------- 语法 ----------
  function parse(tokens) {
    let i = 0;
    const peek = () => tokens[i];
    const next = () => tokens[i++];
    const isP = (v) => peek().kind === "punc" && peek().value === v;
    const eat = (v) => (isP(v) ? next() : null);

    function expect(v) {
      if (!isP(v)) {
        const t = peek();
        throw new SyntaxError(`第 ${t.line} 行：期望 "${v}"，实际是 "${t.raw || t.value}"`);
      }
      return next();
    }
    function expectIdent() {
      const t = peek();
      if (t.kind !== "ident" && t.kind !== "kw") {
        throw new SyntaxError(`第 ${t.line} 行：期望标识符，实际是 "${t.raw || t.value}"`);
      }
      return { type: "Identifier", name: next().value, line: t.line, col: t.col };
    }
    function semi() { eat(";"); }

    // ---- 语句 ----
    function program() {
      const body = [];
      while (peek().kind !== "eof") body.push(statement());
      return { type: "Program", body };
    }

    function statement() {
      const t = peek();
      if (t.kind === "kw") {
        if (t.value === "var" || t.value === "let" || t.value === "const") return varDecl();
        if (t.value === "function") return funcDecl();
        if (t.value === "return") return returnStmt();
        if (t.value === "if") return ifStmt();
      }
      if (isP("{")) return block();
      if (isP(";")) { next(); return { type: "EmptyStatement" }; }
      const expression = expression_(0);
      semi();
      return { type: "ExpressionStatement", expression };
    }

    function block() {
      expect("{");
      const body = [];
      while (!isP("}") && peek().kind !== "eof") body.push(statement());
      expect("}");
      return { type: "BlockStatement", body };
    }

    function varDecl() {
      const kind = next().value;
      const declarations = [];
      for (;;) {
        const id = expectIdent();
        let init = null;
        if (eat("=")) init = expression_(0);
        declarations.push({ type: "VariableDeclarator", id, init });
        if (!eat(",")) break;
      }
      semi();
      return { type: "VariableDeclaration", kind, declarations };
    }

    function funcDecl() {
      next(); // function
      const id = expectIdent();
      expect("(");
      const params = [];
      if (!isP(")")) {
        for (;;) {
          params.push(expectIdent());
          if (!eat(",")) break;
        }
      }
      expect(")");
      const body = block();
      return { type: "FunctionDeclaration", id, params, body };
    }

    function returnStmt() {
      next();
      let argument = null;
      if (!isP(";") && !isP("}") && peek().kind !== "eof") argument = expression_(0);
      semi();
      return { type: "ReturnStatement", argument };
    }

    function ifStmt() {
      next();
      expect("(");
      const test = expression_(0);
      expect(")");
      const consequent = statement();
      let alternate = null;
      if (peek().kind === "kw" && peek().value === "else") {
        next();
        alternate = statement();
      }
      return { type: "IfStatement", test, consequent, alternate };
    }

    // ---- 表达式：Pratt / 优先级爬升 ----
    const BP = {
      "=": [2, 1], "||": [3, 3], "&&": [4, 4],
      "==": [5, 5], "!=": [5, 5], "===": [5, 5], "!==": [5, 5],
      "<": [6, 6], ">": [6, 6], "<=": [6, 6], ">=": [6, 6],
      "+": [7, 7], "-": [7, 7], "*": [8, 8], "/": [8, 8], "%": [8, 8],
    };

    function expression_(minBp) {
      let left = unary();
      for (;;) {
        const t = peek();
        if (t.kind !== "punc" || !BP[t.value]) break;
        const [lbp, rbp] = BP[t.value];
        if (lbp <= minBp) break;
        next();
        const right = expression_(rbp);
        left = t.value === "="
          ? { type: "AssignmentExpression", operator: "=", left, right }
          : { type: "BinaryExpression", operator: t.value, left, right };
      }
      return left;
    }

    function unary() {
      const t = peek();
      if (t.kind === "punc" && (t.value === "!" || t.value === "-" || t.value === "+")) {
        next();
        return { type: "UnaryExpression", operator: t.value, argument: unary() };
      }
      return postfix();
    }

    function postfix() {
      let node = primary();
      for (;;) {
        if (isP("(")) {
          next();
          const args = [];
          if (!isP(")")) {
            for (;;) {
              args.push(expression_(0));
              if (!eat(",")) break;
            }
          }
          expect(")");
          node = { type: "CallExpression", callee: node, arguments: args };
          continue;
        }
        if (isP(".")) {
          next();
          const prop = expectIdent();
          node = { type: "MemberExpression", object: node, property: prop };
          continue;
        }
        break;
      }
      return node;
    }

    function primary() {
      const t = peek();
      if (t.kind === "num") { next(); return { type: "Literal", value: t.value, kind: "number", raw: t.raw }; }
      if (t.kind === "str") { next(); return { type: "Literal", value: t.value, kind: "string" }; }
      if (t.kind === "kw") {
        if (t.value === "true" || t.value === "false") {
          next();
          return { type: "Literal", value: t.value === "true", kind: "boolean" };
        }
        if (t.value === "null") { next(); return { type: "Literal", value: null, kind: "null" }; }
      }
      if (t.kind === "ident") { next(); return { type: "Identifier", name: t.value }; }
      if (isP("(")) {
        next();
        const e = expression_(0);
        expect(")");
        return e;
      }
      throw new SyntaxError(`第 ${t.line} 行：无法解析的表达式，遇到 "${t.raw || t.value}"`);
    }

    return program();
  }

  // ---------- 作用域分析 ----------
  function analyze(ast) {
    let sid = 0;
    const scopes = [];

    function newScope(kind, parent, node) {
      const s = { id: sid++, kind, parent, node, bindings: new Map(), children: [] };
      if (parent) parent.children.push(s);
      scopes.push(s);
      return s;
    }

    const root = newScope("global", null, ast);

    function declare(scope, name, kind, declNode) {
      let target = scope;
      if (kind === "var" || kind === "function") {
        while (target.kind === "block") target = target.parent;
      }
      const prev = target.bindings.get(name);
      if (prev) { prev.declNodes.push(declNode); declNode._binding = prev; return prev; }
      const b = { name, kind, scope: target, refs: [], declNodes: [declNode], newName: null, captured: false };
      target.bindings.set(name, b);
      declNode._binding = b;
      return b;
    }

    function declWalk(node, scope) {
      if (!node) return;
      switch (node.type) {
        case "Program":
          node.body.forEach((s) => declWalk(s, scope));
          break;
        case "VariableDeclaration":
          node.declarations.forEach((d) => {
            declare(scope, d.id.name, node.kind, d.id);
            declWalk(d.init, scope);
          });
          break;
        case "FunctionDeclaration": {
          declare(scope, node.id.name, "function", node.id);
          const fs = newScope("function", scope, node);
          node._scope = fs;
          node.params.forEach((p) => declare(fs, p.name, "param", p));
          node.body.body.forEach((s) => declWalk(s, fs));
          break;
        }
        case "BlockStatement": {
          const bs = newScope("block", scope, node);
          node._scope = bs;
          node.body.forEach((s) => declWalk(s, bs));
          break;
        }
        case "IfStatement":
          declWalk(node.test, scope);
          declWalk(node.consequent, scope);
          declWalk(node.alternate, scope);
          break;
        case "ReturnStatement":
          declWalk(node.argument, scope);
          break;
        case "ExpressionStatement":
          declWalk(node.expression, scope);
          break;
        case "BinaryExpression":
        case "AssignmentExpression":
          declWalk(node.left, scope);
          declWalk(node.right, scope);
          break;
        case "UnaryExpression":
          declWalk(node.argument, scope);
          break;
        case "CallExpression":
          declWalk(node.callee, scope);
          node.arguments.forEach((a) => declWalk(a, scope));
          break;
        case "MemberExpression":
          declWalk(node.object, scope); // property 不是变量引用
          break;
        default:
          break;
      }
    }

    function resolve(scope, name) {
      for (let s = scope; s; s = s.parent) {
        const b = s.bindings.get(name);
        if (b) return b;
      }
      return null;
    }

    const unresolved = [];

    function refWalk(node, scope) {
      if (!node) return;
      switch (node.type) {
        case "Program":
          node.body.forEach((s) => refWalk(s, scope));
          break;
        case "Identifier": {
          const b = resolve(scope, node.name);
          if (!b) { unresolved.push(node); return; }
          node._binding = b;
          b.refs.push(node);
          if (b.scope !== scope) b.captured = true;
          break;
        }
        case "VariableDeclaration":
          node.declarations.forEach((d) => refWalk(d.init, scope));
          break;
        case "FunctionDeclaration":
          node.body.body.forEach((s) => refWalk(s, node._scope));
          break;
        case "BlockStatement":
          node.body.forEach((s) => refWalk(s, node._scope));
          break;
        case "IfStatement":
          refWalk(node.test, scope);
          refWalk(node.consequent, scope);
          refWalk(node.alternate, scope);
          break;
        case "ReturnStatement":
          refWalk(node.argument, scope);
          break;
        case "ExpressionStatement":
          refWalk(node.expression, scope);
          break;
        case "BinaryExpression":
        case "AssignmentExpression":
          refWalk(node.left, scope);
          refWalk(node.right, scope);
          break;
        case "UnaryExpression":
          refWalk(node.argument, scope);
          break;
        case "CallExpression":
          refWalk(node.callee, scope);
          node.arguments.forEach((a) => refWalk(a, scope));
          break;
        case "MemberExpression":
          refWalk(node.object, scope);
          break;
        default:
          break;
      }
    }

    declWalk(ast, root);
    refWalk(ast, root);

    return { root, scopes, unresolved };
  }

  // ---------- 优化：常量折叠 + 死代码消除 ----------
  function isPure(node) {
    if (!node) return true;
    switch (node.type) {
      case "Literal": return true;
      case "Identifier": return true;
      case "UnaryExpression": return isPure(node.argument);
      case "BinaryExpression": return isPure(node.left) && isPure(node.right);
      default: return false;
    }
  }

  function fold(node) {
    if (!node) return node;
    switch (node.type) {
      case "BinaryExpression": {
        node.left = fold(node.left);
        node.right = fold(node.right);
        if (node.left.type === "Literal" && node.right.type === "Literal") {
          const v = evalBinary(node.operator, node.left.value, node.right.value);
          if (v !== undefined) {
            return {
              type: "Literal",
              value: v,
              kind: typeof v === "string" ? "string" : typeof v === "boolean" ? "boolean" : "number",
            };
          }
        }
        return node;
      }
      case "UnaryExpression": {
        node.argument = fold(node.argument);
        if (node.argument.type === "Literal") {
          if (node.operator === "!" && typeof node.argument.value === "boolean") {
            return { type: "Literal", value: !node.argument.value, kind: "boolean" };
          }
          if (node.operator === "-" && typeof node.argument.value === "number") {
            return { type: "Literal", value: -node.argument.value, kind: "number" };
          }
        }
        return node;
      }
      case "CallExpression":
        node.callee = fold(node.callee);
        node.arguments = node.arguments.map(fold);
        return node;
      case "MemberExpression":
        node.object = fold(node.object);
        return node;
      case "AssignmentExpression":
        node.left = fold(node.left);
        node.right = fold(node.right);
        return node;
      case "ExpressionStatement":
        node.expression = fold(node.expression);
        return node;
      case "VariableDeclaration":
        node.declarations.forEach((d) => { d.init = fold(d.init); });
        return node;
      case "FunctionDeclaration":
        node.body = fold(node.body);
        return node;
      case "ReturnStatement":
        node.argument = fold(node.argument);
        return node;
      case "IfStatement":
        node.test = fold(node.test);
        node.consequent = fold(node.consequent);
        node.alternate = fold(node.alternate);
        return node;
      case "BlockStatement":
        node.body = node.body.map(fold);
        return node;
      case "Program":
        node.body = node.body.map(fold);
        return node;
      default:
        return node;
    }
  }

  function evalBinary(op, a, b) {
    if (typeof a === "string" || typeof b === "string") {
      if (op === "+") {
        const s = String(a) + String(b);
        return s.length > 80 ? undefined : s;
      }
      return undefined;
    }
    if (typeof a !== "number" || typeof b !== "number") return undefined;
    let v;
    switch (op) {
      case "+": v = a + b; break;
      case "-": v = a - b; break;
      case "*": v = a * b; break;
      case "/": v = b === 0 ? undefined : a / b; break;
      case "%": v = b === 0 ? undefined : a % b; break;
      default: return undefined;
    }
    if (v === undefined || !Number.isFinite(v) || Object.is(v, -0)) return undefined;
    return v;
  }

  function eliminate(node) {
    if (!node) return node;
    switch (node.type) {
      case "Program":
        node.body = cleanBody(node.body.map(eliminate));
        return node;
      case "BlockStatement":
        node.body = cleanBody(node.body.map(eliminate));
        return node;
      case "FunctionDeclaration":
        node.body = eliminate(node.body);
        return node;
      case "IfStatement": {
        node.test = eliminate(node.test);
        node.consequent = eliminate(node.consequent);
        node.alternate = eliminate(node.alternate);
        if (node.test.type === "Literal" && node.test.kind === "boolean") {
          return node.test.value ? node.consequent : (node.alternate || { type: "BlockStatement", body: [] });
        }
        return node;
      }
      case "ExpressionStatement":
        node.expression = eliminate(node.expression);
        return node;
      case "ReturnStatement":
        node.argument = eliminate(node.argument);
        return node;
      case "VariableDeclaration":
        node.declarations.forEach((d) => { d.init = eliminate(d.init); });
        return node;
      default:
        return node;
    }
  }

  function isUnusedDecl(d) {
    const b = d.id._binding;
    if (!b) return false;
    if (b.refs.length > 0) return false;
    if (b.kind === "function") return false;
    return isPure(d.init);
  }

  function cleanBody(list) {
    const out = [];
    for (const stmt of list) {
      if (stmt.type === "VariableDeclaration" && stmt.declarations.every(isUnusedDecl)) continue;
      out.push(stmt);
      if (stmt.type === "ReturnStatement") break; // 其后不可达
    }
    return out;
  }

  // ---------- 符号混淆 ----------
  const FIRST = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ$_";
  const REST = FIRST + "0123456789";
  const RESERVED = new Set(["do", "if", "in", "for", "let", "new", "try", "var", "case", "else", "with",
    "await", "break", "catch", "class", "const", "super", "throw", "while", "yield", "delete", "export",
    "import", "public", "return", "static", "switch", "typeof", "default", "extends", "finally", "package",
    "private", "continue", "debugger", "function", "arguments", "interface", "protected", "implements", "instanceof"]);

  function* names() {
    for (let i = 0; ; i++) {
      let n = i;
      let s = FIRST[n % FIRST.length];
      n = Math.floor(n / FIRST.length);
      while (n > 0) {
        n -= 1;
        s += REST[n % REST.length];
        n = Math.floor(n / REST.length);
      }
      if (!RESERVED.has(s)) yield s;
    }
  }

  function collectNames(scope, set) {
    for (const [name, b] of scope.bindings) set.add(b.newName || name);
    scope.children.forEach((c) => collectNames(c, set));
  }

  function effectiveName(b) { return b.newName || b.name; }

  function conflict(scope, name, self) {
    for (const [, b] of scope.bindings) {
      if (b !== self && effectiveName(b) === name) return true;
    }
    for (let s = scope.parent; s; s = s.parent) {
      for (const [, b] of s.bindings) {
        if (effectiveName(b) === name) return true;
      }
    }
    const stack = [...scope.children];
    while (stack.length) {
      const c = stack.pop();
      for (const [, b] of c.bindings) {
        if (effectiveName(b) === name) return true;
      }
      stack.push(...c.children);
    }
    return false;
  }

  function mangle(ast, analysis) {
    const renamed = [];

    for (const scope of analysis.scopes) {
      if (scope.kind === "global") continue; // 顶层名字保守起见不改

      const bindings = [...scope.bindings.values()]
        .sort((a, b) => b.refs.length - a.refs.length);

      for (const b of bindings) {
        const gen = names();
        for (let step = 0; step < 20000; step++) {
          const cand = gen.next().value;
          if (RESERVED.has(cand)) continue;
          if (conflict(scope, cand, b)) continue;
          b.origName = b.name;
          b.newName = cand;
          renamed.push(b);
          break;
        }
      }
    }

    for (const b of renamed) {
      for (const d of b.declNodes) d.name = b.newName;
      for (const r of b.refs) r.name = b.newName;
    }

    return renamed;
  }

  // ---------- 代码生成 ----------
  const PREC = { AssignmentExpression: 2, UnaryExpression: 15, CallExpression: 17, MemberExpression: 18, Literal: 20, Identifier: 20 };
  const BIN_PREC = { "||": 3, "&&": 4, "==": 5, "!=": 5, "===": 5, "!==": 5, "<": 6, ">": 6, "<=": 6, ">=": 6, "+": 7, "-": 7, "*": 8, "/": 8, "%": 8 };

  function wrap(s, need) { return need ? "(" + s + ")" : s; }

  function genExpr(node, parentPrec, side) {
    if (!node) return "";
    switch (node.type) {
      case "Literal": {
        if (node.kind === "string") return JSON.stringify(node.value);
        if (node.kind === "null") return "null";
        return String(node.value);
      }
      case "Identifier":
        return node.name;
      case "UnaryExpression": {
        const p = PREC.UnaryExpression;
        let arg = genExpr(node.argument, p, "right");
        let op = node.operator;
        if ((op === "-" || op === "+") && arg[0] === op) arg = " " + arg;
        return wrap(op + arg, p < parentPrec);
      }
      case "BinaryExpression": {
        const p = BIN_PREC[node.operator] || 3;
        let left = genExpr(node.left, p, "left");
        let right = genExpr(node.right, p, "right");
        if ((node.operator === "-" || node.operator === "+") && right[0] === node.operator) right = " " + right;
        return wrap(left + node.operator + right, p < parentPrec || (p === parentPrec && side === "right"));
      }
      case "AssignmentExpression": {
        const p = PREC.AssignmentExpression;
        const left = genExpr(node.left, p, "right");
        const right = genExpr(node.right, p, "left");
        return wrap(left + "=" + right, p < parentPrec || (p === parentPrec && side === "right"));
      }
      case "CallExpression": {
        const p = PREC.CallExpression;
        const callee = genExpr(node.callee, p, "left");
        const args = node.arguments.map((a) => genExpr(a, 0, "right")).join(",");
        return wrap(callee + "(" + args + ")", p < parentPrec);
      }
      case "MemberExpression": {
        const p = PREC.MemberExpression;
        const obj = genExpr(node.object, p, "left");
        return wrap(obj + "." + node.property.name, p < parentPrec);
      }
      default:
        return "";
    }
  }

  function genBlock(node) {
    return "{" + node.body.map(genStmt).filter(Boolean).join(";") + "}";
  }

  function genStmt(node) {
    switch (node.type) {
      case "VariableDeclaration":
        return node.kind + " " + node.declarations
          .map((d) => d.id.name + (d.init ? "=" + genExpr(d.init, 0, "right") : ""))
          .join(",");
      case "FunctionDeclaration":
        return "function " + node.id.name + "(" + node.params.map((p) => p.name).join(",") + ")" + genBlock(node.body);
      case "ReturnStatement":
        return "return" + (node.argument ? " " + genExpr(node.argument, 0, "right") : "");
      case "IfStatement": {
        const cons = node.consequent.type === "BlockStatement" ? genBlock(node.consequent) : "{" + genStmt(node.consequent) + "}";
        let alt = "";
        if (node.alternate) {
          const inner = node.alternate.type === "BlockStatement" ? genBlock(node.alternate) : "{" + genStmt(node.alternate) + "}";
          alt = (inner.startsWith("if") ? "else " : "else") + inner;
        }
        return "if(" + genExpr(node.test, 0, "right") + ")" + cons + alt;
      }
      case "BlockStatement":
        return genBlock(node);
      case "ExpressionStatement":
        return genExpr(node.expression, 0, "right");
      case "EmptyStatement":
        return "";
      default:
        return "";
    }
  }

  function generate(ast) {
    return ast.body.map(genStmt).filter(Boolean).join(";");
  }

  function countNodes(node) {
    if (!node || typeof node !== "object") return 0;
    if (Array.isArray(node)) return node.reduce((n, x) => n + countNodes(x), 0);
    let n = 1;
    for (const k of Object.keys(node)) {
      if (k.startsWith("_") || k === "type") continue;
      if (typeof node[k] === "object") n += countNodes(node[k]);
    }
    return n;
  }

  function compile(src) {
    const tokens = tokenize(src);
    const ast = parse(tokens);

    // 顺序很重要：先折叠，再分析（引用数才准确），再按引用做 DCE
    const folded = fold(ast);
    const analysis1 = analyze(folded);
    const eliminated = eliminate(folded);
    // 删除节点后重建一份干净的作用域表，用于展示与改名
    const analysis = analyze(eliminated);
    const renamed = mangle(eliminated, analysis);
    const code = generate(eliminated);

    return {
      tokens: tokens.filter((t) => t.kind !== "eof"),
      ast: eliminated,
      scopes: analysis.scopes,
      unresolved: analysis.unresolved,
      renamed,
      code,
      stats: {
        sourceBytes: new TextEncoder().encode(src).length,
        minBytes: new TextEncoder().encode(code).length,
        tokenCount: tokens.length - 1,
        nodeCount: countNodes(eliminated),
      },
    };
  }

  global.MiniCompiler = { tokenize, parse, analyze, fold, eliminate, mangle, generate, compile };
})(typeof globalThis !== "undefined" ? globalThis : this);
