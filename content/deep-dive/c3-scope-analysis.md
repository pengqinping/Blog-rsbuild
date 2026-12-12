---
title: C3 · 作用域与符号解析算法：binding、引用与重命名安全
slug: c3-scope-analysis
num: "C3"
order: 0.3
level: 高级
summary: 从「这个名字属于谁」出发，讲作用域树的构建、声明提升与 TDZ 的静态表示、两阶段引用消解、闭包捕获，以及为什么 Oxc 用索引代替对象链。
digest: 遍历能走到每个节点，但走不到「语义」。compiler 真正需要知道的是：这个 `x` 是哪个声明、这个声明被谁引用、改名会不会冲突。这就是作用域分析。它看着简单，实则布满 JS 特有的坑：var 提升、TDZ、Annex B、eval、with、catch 参数。这篇把算法拆成可实现的步骤，并给出两套数据结构的取舍。
group: compiler
demo: demos/17-compiler-lab.html
demoTitle: 迷你编译器实验室：一份代码走完五个阶段
---

# C3 · 作用域与符号解析算法：binding、引用与重命名安全

C2 解决「怎么走」。但遍历本身只知道节点类型，不知道语义。真正让编译器能改名、能做 tree shaking、能判断死代码的，是**作用域与符号信息**。

一句话概括这一层要回答的三个问题：

1. 这个标识符**声明**在哪里？
2. 这个引用**指向**哪个声明？
3. 如果我要改它的名字，**会不会撞车**？

## 一、作用域的层次

JS 的作用域由语法结构决定，可以把它们分成「绑定 var 的」和「绑定 let/const 的」两类：

| 作用域 | 产生者 | 能绑定 var | 能绑定 let/const |
|---|---|---|---|
| Global | 模块顶层 / 脚本 | 是 | 是 |
| Function | 函数声明、函数表达式、箭头函数 | 是 | 是 |
| Block | `{}`、`if`、`for`、`switch` | 否（提升到外层函数） | 是 |
| Catch | `catch (e)` | 否 | 是（参数） |
| Class | `class {}` | 否 | 是（类名、静态块） |
| With | `with (obj)` | 是（且不可静态分析） | 是 |

关键差异只有一条：**`var` 和函数声明会提升到最近的函数作用域，`let`/`const`/`class` 留在最近的块作用域**。

```js
function f() {
  if (true) {
    var a = 1;      // 提升到 f
    let b = 2;      // 留在 if 块
  }
  console.log(a);   // 1
  console.log(b);   // ReferenceError
}
```

## 二、提升：声明位置与可见范围是两件事

静态分析里最容易搞混的一点：**提升改变的是「绑定登记的位置」，不是「代码执行的位置」**。

```js
f();                 // 能调用：函数声明整体提升
function f() {}

console.log(x);      // undefined：var 声明提升，赋值没提升
var x = 1;

console.log(y);      // ReferenceError：TDZ
let y = 1;
```

对应到算法上：

- `var x = 1` 在**进入函数作用域时**就登记 `x`，初始值 `undefined`；
- `function f(){}` 在进入作用域时登记并**立即初始化**；
- `let y = 1` 在进入块作用域时登记 `y`，但状态是「未初始化」，只有执行到声明语句才转为「已初始化」。

所以一个 binding 至少要有两个状态位：

```ts
type Binding = {
  name: string;
  kind: "var" | "let" | "const" | "function" | "class" | "param" | "import";
  scope: Scope;
  // 静态分析关心的是「是否在声明前被引用」
  declarationPos: number;
  references: Reference[];
  captured: boolean;      // 是否被内层函数引用
  exported: boolean;
};
```

TDZ 本身是运行期语义，静态分析不需要精确模拟执行顺序，它只需要知道：**引用的位置在声明位置之前，且 binding 是 let/const/class，就是一个 TDZ 风险**。压缩器据此决定能不能把声明合并或移动。

## 三、两阶段：先建树，再连引用

### 3.1 为什么不能一遍

直觉上，遍历时遇到声明就登记、遇到引用就查找，似乎够了。但 JS 允许先用后声明：

```js
function f() {
  return g();          // 引用在前
  function g() { ... } // 声明在后
}
```

一遍扫描到 `g()` 时，`g` 还没登记。可以有两种处理：

- **回填**：先记成 unresolved，离开作用域时再统一解析；
- **两遍**：第一遍只收集声明建树，第二遍解析引用。

工程上两种都会用，但**两遍更常见**，因为它让「声明表」在解析引用时已经完整，逻辑简单、也方便并行。

### 3.2 第一遍：建作用域树 + 登记声明

```ts
class ScopeBuilder {
  cur: Scope;
  stack: Scope[] = [];

  push(kind) {
    const s = new Scope(kind, this.cur);
    this.cur.children.push(s);
    this.stack.push(this.cur);
    this.cur = s;
  }
  pop() { this.cur = this.stack.pop(); }

  declare(name, kind) {
    // var / function 提升到最近的 function/global
    let target = this.cur;
    if (kind === "var" || kind === "function") {
      while (target.kind === "block" || target.kind === "catch") target = target.parent;
    }
    // 重复声明处理：var 可以重复，let 不能
    const prev = target.bindings.get(name);
    if (prev && kind !== "var" && prev.kind !== "var") {
      this.errors.push(duplicate(name));
    }
    target.bindings.set(name, { name, kind, scope: target, references: [] });
  }
}
```

遍历时按节点类型决定 push/pop 的时机：

```ts
Program:            push("global") ... pop()
FunctionDeclaration: declare(id, "function"); push("function"); params.forEach(declareParam); body; pop()
BlockStatement:     push("block") ... pop()
VariableDeclaration: kind === "var" ? 提升 : declare 在当前块
CatchClause:        push("catch"); declare(param, "catch"); ...
```

注意 `FunctionDeclaration` 的处理顺序：**先在外层声明函数名，再进入函数作用域处理参数**。顺序反了，递归函数就找不到自己。

### 3.3 第二遍：解析引用

```ts
function resolve(scope, name) {
  for (let s = scope; s; s = s.parent) {
    const b = s.bindings.get(name);
    if (b) return b;
  }
  return null;   // 全局未声明：可能是 window 属性
}
```

每解析成功一次，就双向记录：

```ts
b.references.push(ref);
ref.binding = b;
```

如果引用发生在内层函数、binding 在外层函数，就标记 `b.captured = true`——这是闭包捕获，直接影响后面的改名策略。

### 3.4 顺序问题：函数声明与变量

```js
var a = 1;
function a() {}
```

按规范，`var` 只声明不覆盖已有函数声明；但 `var a = 1` 的赋值会覆盖。静态分析不必精确到值，但**登记时不能因为「已存在」就丢掉其中一个**。这就是 Annex B 相关的那堆边角规则存在的原因——工程实现里通常选择「宽松处理 + 只报确定错误」，避免误报。

## 四、闭包捕获：为什么它决定改名安全

```js
function outer() {
  let x = 1;
  return () => x;   // x 被捕获
}
```

`x` 被内层箭头函数引用，编译后这个引用要能访问到外层变量。如果压缩器把 `x` 改名成 `a`，内层引用的那个 `a` 必须同步改——这没问题，因为引用已经指向 binding。

真正的问题是**不能把外层变量改名成内层已经在用的名字**：

```js
function outer() {
  let longName = 1;
  return function inner() {
    let a = 2;          // 内层已有 a
    return longName + a;
  };
}
```

如果只按「当前作用域里没被占用」来选名字，`longName` 可能被改成 `a`，而 `a` 在内层已存在，内层的 `a` 就会遮蔽外层的 `a`，`longName + a` 的语义被破坏。

所以改名算法的约束是：

> 一个新名字，必须在「该 binding 可见的所有作用域」里都不冲突，而不只是它自己那一层。

这通常通过两层检查实现：向上查所有祖先作用域里有没有同名，向下查所有被捕获的子作用域里有没有同名。

## 五、两套数据结构：对象链 vs 索引

### 5.1 Babel 风格：对象链 + Map

```ts
class Scope {
  parent: Scope | null;
  bindings: Map<string, Binding>;
  children: Scope[];
}
```

- 查找：沿 `parent` 逐层查 Map，复杂度 O(深度)。
- 优点：插入即用，插件里 `path.scope.getBinding(name)` 很顺手。
- 缺点：对象分散、缓存差；深作用域链上查找会拖慢。

### 5.2 Oxc 风格：数组 + ID

O2 里已经看过 `Scoping` 的结构，这里补上算法视角：

```rust
struct Scoping {
  scopes: Vec<Scope>,          // ScopeId -> Scope
  symbols: Vec<Symbol>,        // SymbolId -> Symbol
  references: Vec<Reference>,  // ReferenceId -> Reference
  // 关键：scope 上挂「本层声明了哪些名字」
  // bindings: HashMap<Atom, SymbolId> 或排序数组
}
```

- 查找：`scope_id` 上查 `bindings`，命中即得 `SymbolId`；跨层仍要沿 parent 走，但每一步都是数组索引，缓存友好。
- 额外收益：引用是**扁平数组**，可以并行扫描、可以位图标记「被使用过」。
- 代价：改结构要重建索引，`parent_id` 需要额外维护。

### 5.3 复杂度对比

| 操作 | 对象链 | 索引化 |
|---|---|---|
| 单次查找 | O(d)，d 为作用域深度 | O(d)，但每步常数更小 |
| 全量引用统计 | 遍历所有 Binding 对象 | 顺序扫 references 数组 |
| 并行分析 | 难（对象图有环） | 容易（数组分段） |
| 增量修改 | 容易 | 需重建 |

这就是为什么「Babel 插件生态最丰富，但跑得慢」和「Oxc 快，但写插件没 Babel 舒服」是同一件事的两面。

## 六、边界情况：静态分析的敌人

### 6.1 eval

```js
function f() {
  var x = 1;
  eval("x");      // 字符串里的 x 无法静态解析
}
```

只要有直接 `eval`，函数作用域内的变量就**不能改名**，因为字符串可能引用它们。压缩器的处理是：检测到 `eval`，把整个作用域标记为「不可 mangle」。

### 6.2 with

```js
with (obj) { x = 1; }   // x 可能是 obj.x，也可能是外层变量
```

`with` 让作用域链变成动态的，静态分析直接失效。严格模式下 `with` 是语法错误，但 sloppy mode 里必须处理（保守：不优化、不改名）。

### 6.3 其他容易漏的点

| 情况 | 为什么要小心 |
|---|---|
| `arguments` | 函数内隐式绑定，改名会破坏 |
| 标签 `label:` | 与变量不同命名空间，但混淆时也要处理 |
| 私有字段 `#x` | 属于类作用域，不是普通 binding |
| `catch (e)` | 参数在 catch 块内是 let 语义 |
| 全局对象属性 | `window.x` 与裸 `x` 在 sloppy mode 下可能互通 |
| import/export | 导入名是外部契约，不能随便改 |

## 七、改名算法（为 C5 铺垫）

有了 binding 和引用，改名就是「选一个不冲突的新名字，替换所有引用」：

```ts
function rename(binding, newName) {
  for (const ref of binding.references) {
    ref.node.name = newName;
  }
  binding.scope.bindings.delete(binding.name);
  binding.name = newName;
  binding.scope.bindings.set(newName, binding);
}

function pickName(binding, alphabet) {
  for (const cand of generate(alphabet)) {          // a, b, c, ... aa, ab
    if (!conflicts(binding, cand)) return cand;
  }
  throw new Error("name space exhausted");
}

function conflicts(binding, name) {
  // 1) 祖先作用域里已有同名？会遮蔽
  for (let s = binding.scope.parent; s; s = s.parent) {
    if (s.bindings.has(name)) return true;
  }
  // 2) 被捕获的子作用域里已有同名？会遮蔽外层
  for (const child of capturedDescendants(binding.scope)) {
    if (child.bindings.has(name)) return true;
  }
  return false;
}
```

注意 `generate` 的命名空间大小：单字符有 54 个（`a-z`、`A-Z`、`$`、`_`），两个字符 2916 个。这决定了压缩器能压多狠，也决定了「名字分配」本质上是一个**带冲突约束的编码问题**——C5 会讲怎么按使用频率分配短名。

一个常被忽略的优化：**不同分支的作用域可以复用同一个短名**。

```js
function f() {
  { let alpha = 1; }   // 可以叫 a
  { let beta = 2; }    // 也可以叫 a，两者作用域不重叠
}
```

Babel 的 `scope.generateUid` 不做这种复用（它只管全局唯一），terser 的 mangle 会做——这就是压缩率差距的来源之一。

## 八、小结：这一层给后面提供了什么

作用域分析不是终点，它是三件事的地基：

1. **压缩**：只有知道 binding 与引用，才敢改名、才敢删「未使用变量」；
2. **tree shaking**：模块级导出是否被引用，本质是跨模块的 binding 引用统计（见打包器组）；
3. **语法降级**：把 `let` 转成 `var` 时，要判断有没有 TDZ、有没有循环闭包陷阱——全靠 binding 信息。

下一篇换方向：树有了语义，**怎么把它重新变回文本**，并且让调试器还能对上原始代码。
