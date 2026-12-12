---
title: C2 · AST 遍历与变换算法：visitor、path 与树的改写
slug: c2-ast-traverse
num: "C2"
order: 0.2
level: 进阶
summary: 遍历是编译器的核心循环。这篇讲三种遍历实现、enter/exit 协议、path 为什么必须存在、改写时节点失效与重复访问的坑，以及分派成本如何影响性能。
digest: 树建好之后，transform、lint、minify、tree shaking 全都绕着「遍历」转。看起来只是一个递归，实际要回答四个问题：递归会不会爆栈、什么时候处理子树、改树之后游标还准不准、新插入的节点要不要再访问。Babel、ESLint、Oxc 对这些问题的答案不同，性能差出一个数量级，设计差异也就藏在这些细节里。
group: compiler
demo: demos/17-compiler-lab.html
demoTitle: 迷你编译器实验室：一份代码走完五个阶段
---

# C2 · AST 遍历与变换算法：visitor、path 与树的改写

C1 的终点是一棵树。这一篇从树开始：**怎么走完它，以及怎么在走的过程中安全地改它**。

先给一个直觉：如果你用的构建工具支持插件改代码，那它 80% 的工作量就在这个循环里。Babel 插件、ESLint 规则、PostCSS 插件、webpack loader，本质都是「注册一些访问者，等遍历来调用」。

## 一、三种遍历实现

### 1.1 递归：最直观，也最容易爆栈

```ts
function visit(node, visitors) {
  visitors[node.type]?.(node);
  for (const key of KEYS[node.type]) {
    const child = node[key];
    if (Array.isArray(child)) child.forEach((c) => c && visit(c, visitors));
    else if (child) visit(child, visitors);
  }
}
```

问题在于**递归深度等于树的深度**，而 JS 的表达式树可以很深：

```js
a + a + a + ... // 一万个加法，左结合 → 一万层左深树
```

`1+1+1+...` 这种由构建产物拼出来的长表达式在真实项目里并不罕见，Node 默认栈在几千层就到顶了。所以成熟实现要么加深度保护并给出明确报错，要么干脆改用显式栈。

### 1.2 显式栈：把递归改成状态机

用一个栈保存「节点 + 当前处理到第几个子节点 + 处于 enter 还是 exit」，就能避免爆栈：

```ts
type Frame = { node: any; keys: string[]; i: number; entered: boolean };

function traverse(root, visitors) {
  const stack: Frame[] = [];

  const enter = (node) => {
    visitors[node.type]?.enter?.(node);
    stack.push({ node, keys: KEYS[node.type] || [], i: 0, entered: true });
  };

  enter(root);
  while (stack.length) {
    const f = stack[stack.length - 1];
    if (f.i < f.keys.length) {
      const key = f.keys[f.i];
      const child = f.node[key];
      if (Array.isArray(child)) {
        // 数组要逐个推进，用一个小技巧：把数组展开成索引
        if (f.i >= 0 && !f.arrayMode) { f.arrayMode = true; f.arr = child; f.arrIdx = 0; }
        ...
      }
    }
  }
}
```

上面这段写全了会很啰嗦。工程上更常见的写法是**先把子节点列表算出来，再压栈**：

```ts
function traverse(root, visitors) {
  const stack = [{ node: root, phase: "enter" }];
  while (stack.length) {
    const { node, phase } = stack.pop();
    if (phase === "exit") {
      visitors[node.type]?.exit?.(node);
      continue;
    }
    visitors[node.type]?.enter?.(node);
    // exit 先入栈（后执行），子节点后入栈（先执行）
    stack.push({ node, phase: "exit" });
    const kids = childrenOf(node);
    for (let i = kids.length - 1; i >= 0; i--) stack.push({ node: kids[i], phase: "enter" });
  }
}
```

这就是「逆序压栈」技巧：栈是后进先出，所以要让子节点先处理、exit 最后处理，就得**倒着压**。一百行以内能写完，且深度只受内存限制。

### 1.3 索引化：Oxc 的选择

Oxc 的节点分配在 arena 里，同时维护一张节点表（`AstNodes`）记录每个节点的 parent。遍历仍然是深度优先，但**「何时退出当前节点」不再依赖递归函数的返回**，而是比较当前节点与目标的 parent 关系：

```text
示意（不是真实 API）
current = program
loop:
  enter(current)
  if 有未访问子节点: current = 第一个子节点; continue
  exit(current)
  while current != root 且 current 是最后一个子节点:
    current = parent(current); exit(current)
  current = 下一个兄弟节点
```

这样做的好处是控制流被展平：没有函数调用栈，内存访问更连续，也更容易把「按子树分段」的工作分给多个线程。Rolldown 的 scan 阶段就是把模块切成片段并行处理的。

坏处同样明显：**你必须先有一张完整的节点表**，也就是 parser 要把所有节点登记进去，不能像 Babel 那样随手造一个游离对象；改结构（插入、删除）之后表也要跟着重建。

### 1.4 三种实现对比

| 实现 | 代表 | 深度风险 | 内存局部性 | 改写友好度 |
|---|---|---|---|---|
| 递归 | Babel、ESLint | 有（几千层） | 差（对象分散） | 高（path 直接可用） |
| 显式栈 | 多数手写工具 | 无 | 中 | 中（要手动维护游标） |
| 索引化 | Oxc、Rolldown | 无 | 好 | 低（改结构要重建表） |

## 二、visitor 协议：enter 与 exit

访问者模式在编译器里的标准形态是**双阶段回调**：

```ts
const visitor = {
  CallExpression: {
    enter(path) { /* 进入节点，子节点还没处理 */ },
    exit(path)  { /* 离开节点，子节点已全部处理完 */ },
  },
};
```

为什么需要 exit？因为很多分析是**自底向上**的：

- 常量折叠：先算完子表达式，才能算父表达式
- 变量使用次数统计：子树遍历完才知道用了没有
- 类型推断：参数类型来自子节点

所以规则很简单：**向下传递信息用 enter，向上汇总信息用 exit**。

### 2.1 多个插件如何合并

一个工程里可能同时有 10 个 Babel 插件。如果每个插件单独遍历一次，树要被走 10 遍。Babel 的做法是**把所有插件的 visitor 合并成一个大 visitor**，一次遍历按类型分派：

```ts
// 合并后的结构大致是
merged = {
  Identifier: [pluginA_enter, pluginB_enter],  // 按插件顺序
  CallExpression: [pluginA_enter, pluginC_enter],
}
```

这带来一个必须记住的语义：**同一节点的多个访问者按插件注册顺序执行**，而 `enter` 与 `exit` 的执行顺序是镜像的（A.enter → B.enter → ... → B.exit → A.exit），类似洋葱。

Rolldown / Oxc 的 transformer 也是这个思路，只不过它把「插件」换成了「内置 transform」，顺序在源码里写死（O2 里讲过 `all callbacks must run in order`）。

### 2.2 遍历顺序

前序（enter 先于子节点）与后序（exit 后于子节点）是两棵不同的访问序列。判断某个工具的顺序，只要看它对 `a = b` 是先报 `AssignmentExpression` 还是先报 `Identifier`。

对改写来说，顺序决定「你看到的树是什么样」：

```js
// 插件 A 在 exit 时把 x 换成 y，插件 B 在 enter 时读 x
// 那么 B 看到的是 x 还是 y，取决于两者相对顺序与阶段
```

这类 bug 极难排查，所以成熟工具都会明确文档化顺序，甚至提供 `order: "pre" | "post"` 这样的显式声明（Rsbuild 的 hook 就有 `order: 'post'`，见 S8）。

## 三、path：为什么光有 node 不够

只把 node 传给访问者，会遇到一个硬问题：**你想替换它，但不知道它挂在哪**。

```ts
function visit(node) {
  node = newNode;   // 没用，父节点还指着旧对象
}
```

所以 Babel 引入了 `NodePath`，它同时持有：

| 字段 | 作用 |
|---|---|
| `node` | 当前节点 |
| `parent` | 父节点 |
| `parentPath` | 父 path（可向上找 scope） |
| `key` | 在父节点里的属性名 |
| `container` | 真正持有它的对象或数组 |
| `scope` | 最近的作用域 |
| `hub` | 工具注入的上下文（如 `addHelper`） |

有了 `container` 和 `key`，替换就是一次赋值：

```ts
path.replaceWith(t.identifier("y"));   // 内部做 container[key] = newNode
path.remove();                         // 数组里 splice，或对象属性置空
```

这就是 path 存在的唯一理由：**让「节点」知道自己「在哪」**。代价是每个节点都要额外包一层对象，内存和 GC 压力都上去了——这也是 Oxc 不走 path 路线、改用 parent 索引的原因。

### 3.1 path 的缓存会失效

Babel 的 path 上缓存了 `scope`、`parent`、`key` 等信息。一旦你移动或替换了节点，这些缓存就可能过期：

```ts
path.replaceWith(otherPath.node);  // 之后 path.scope 可能还是旧的
path.scope.crawl();                // 手动重算作用域
```

理解这一点，就能理解为什么 Babel 插件里经常出现 `path.scope.crawl()` 这种看起来「没必要」的调用。

## 四、改写时的四个坑

### 4.1 新插入的节点要不要再访问

```ts
// 把 a * 2 改写成 a + a
path.replaceWith(t.binaryExpression("+", left, right));
```

如果遍历器立刻访问新节点，可能会被同一个 visitor 再次匹配，造成**无限循环**（把 `a + a` 再改写一次……）。所以绝大多数实现规定：**替换后的新节点默认不再进入**，需要显式 `requeue` / `path.requeue()`。

反过来，如果你希望新节点被处理（比如插入了一段需要降级的新语法），就必须主动 requeue。

### 4.2 节点复用会造出 DAG

```ts
const id = t.identifier("x");
path.replaceWith(t.binaryExpression("+", id, id));  // 同一个对象出现两次
```

树的定义是每个节点只有一个父亲。同一个对象挂两处，就变成了有向无环图。后续遍历会访问它两次、`parent` 指针会被覆盖、source map 的位置会错乱。**插入前必须 clone**：

```ts
const a = t.cloneNode(id);
const b = t.cloneNode(id);
```

Babel 在部分 API 里会自动 clone，但不要依赖它——手动 clone 是最稳的习惯。

### 4.3 遍历中修改数组

```ts
path.parent.body.forEach(...) // 如果回调里 remove 了元素，索引就乱了
```

安全做法是倒序遍历，或者收集起来批量处理：

```ts
for (let i = list.length - 1; i >= 0; i--) { /* remove 安全 */ }
```

### 4.4 arena 下的删除

Oxc / esbuild 的节点在 arena 里，**不能单独释放**。所以「删除」实际上是「从父节点的子节点列表里摘掉」，或者把节点改成 `EmptyStatement`。这带来一个反直觉的结论：

> 在 arena 模型里，改写不是「改对象」，而是「改引用关系」；能复用就复用，不能复用就新分配，旧节点留给整块 arena 一起释放。

## 五、一个可运行的迭代遍历

下面这段可以直接跑，是 C2 全部结论的最小实现：

```js
const KEYS = {
  Program: ["body"],
  VariableDeclaration: ["declarations"],
  VariableDeclarator: ["id", "init"],
  FunctionDeclaration: ["id", "params", "body"],
  BlockStatement: ["body"],
  ReturnStatement: ["argument"],
  ExpressionStatement: ["expression"],
  BinaryExpression: ["left", "right"],
  CallExpression: ["callee", "arguments"],
  Identifier: [],
  NumericLiteral: [],
};

function childrenOf(node) {
  const out = [];
  for (const k of KEYS[node.type] || []) {
    const v = node[k];
    if (Array.isArray(v)) for (const c of v) c && out.push(c);
    else if (v) out.push(v);
  }
  return out;
}

function traverse(root, visitor) {
  const stack = [{ node: root, phase: "enter" }];
  while (stack.length) {
    const { node, phase } = stack.pop();
    const h = visitor[node.type];
    if (phase === "exit") { h?.exit?.(node); continue; }
    h?.enter?.(node);
    stack.push({ node, phase: "exit" });
    const kids = childrenOf(node);
    for (let i = kids.length - 1; i >= 0; i--) {
      stack.push({ node: kids[i], phase: "enter" });
    }
  }
}

// 用法：统计所有标识符
const names = [];
traverse(ast, {
  Identifier: { enter: (n) => names.push(n.name) },
});
```

它没有 path、不能安全替换，但把「显式栈 + enter/exit + 逆序压栈」三件事讲全了。Babel 的 `traverse` 在这之上加了 path、scope、requeue 和错误处理，本质没变。

## 六、分派的成本

遍历里最热的操作是「根据节点类型找处理函数」。三种写法，性能差很多：

```ts
// 1. 字符串 switch：V8 会优化成跳转表，但类型多时退化
switch (node.type) { case "Identifier": ... }

// 2. 对象查找：一次 hash，命中率高时很快
visitor[node.type]?.enter?.(node);

// 3. 整数 tag + 跳转表：Rust / Go 里的 match，编译期生成跳转表
match node.tag { IDENT => ..., CALL => ... }
```

对于「只关心两三种节点」的插件，还有一层优化：**先判断有没有该类型的 visitor，没有就整棵子树跳过**。ESLint 的 `visitorKeys` 与 Babel 的 `shouldSkip` 都在做这件事。

## 七、不动点：改到不再变化为止

有些变换必须反复跑才能收敛：

- 常量折叠把 `1 + 2` 变成 `3` 后，`3 * 4` 才能继续折叠
- 死代码消除删掉一个分支后，新的死代码才暴露出来

所以压缩器普遍是「多轮 pass」结构：

```ts
let changed = true;
let round = 0;
while (changed && round++ < MAX_ROUNDS) {
  changed = false;
  changed = foldConstants(ast) || changed;
  changed = eliminateDeadCode(ast) || changed;
}
```

两个工程细节：

1. **必须设上限**。没有上界的收敛循环在畸形输入上会跑很久。
2. **变化要能廉价检测**。用一个 `dirty` 标志或节点版本号，比「深比较两棵树」便宜得多。

C5 会具体讲压缩器里 pass 的顺序，这里只需记住：遍历是骨架，收敛是策略。

## 八、把结论收成一张表

| 问题 | 递归 | 显式栈 | 索引化 |
|---|---|---|---|
| 深树 | 会爆栈 | 安全 | 安全 |
| 替换节点 | path 直接支持 | 要自己维护 container | 改子节点列表 |
| 插入后是否重访 | 由实现决定 | 显式控制 | 需重建节点表 |
| 多插件合并 | 一次遍历合并 visitor | 同 | 同 |
| 典型代表 | Babel、ESLint | 多数工具 | Oxc、Rolldown |

下一篇从「怎么走」转向「走的时候要知道什么」：**变量声明在哪、引用指向谁**——作用域与符号解析。
