---
title: C5 · 压缩算法：副作用判定、常量折叠与符号混淆
slug: c5-minify
num: "C5"
order: 0.5
level: 高级
summary: 压缩不是「删空格」。这篇讲三层压缩的分工：AST 级的死代码与常量折叠、作用域级的符号混淆、输出级的字符选择，以及每一层各自的正确性前提。
digest: 一个压缩器要同时做三件事：让代码变短、让代码跑得一样、让 gzip 也能跟着变小。三者互相牵制。删掉一句「看起来没用」的代码可能删掉了副作用；把变量改成单字母可能撞上闭包；把换行去掉可能触发 ASI。这篇按「副作用 → 折叠 → 消除 → 改名 → 收敛」的顺序，把压缩器的算法骨架搭起来。
group: compiler
demo: demos/17-compiler-lab.html
demoTitle: 迷你编译器实验室：一份代码走完五个阶段
---

# C5 · 压缩算法：副作用判定、常量折叠与符号混淆

前面四篇建立了一条完整的编译链。这一篇给链条加最后一道工序：**在语义不变的前提下，让输出尽可能小**。

先破除一个误解：压缩不是后处理，它就是编译。terser、esbuild 的 minifier、Oxc 的 minifier，做的都是「解析 → 多轮 AST 变换 → 打印」，和 Babel 插件没有本质区别，只是变换的目标函数是「字节数」。

## 一、三层压缩，各管一段

| 层 | 手段 | 依赖 | 典型收益 |
|---|---|---|---|
| AST 级 | 常量折叠、死代码消除、表达式简化 | 语义分析 | 10%–30% |
| 作用域级 | 标识符改名（mangle） | binding 与引用（C3） | 10%–25% |
| 输出级 | 去空白、短属性名、字符选择 | printer（C4） | 5%–15% |

三层必须按顺序配合：**先折叠与消除，再改名**。反过来的话，你花力气给一批马上要被删掉的变量起了短名，纯属浪费。

## 二、一切的前提：副作用判定

压缩器每删一样东西，都要先回答一个问题：**删掉它，程序行为会变吗？**

```js
const a = 1;        // 可删（无副作用，且未被使用）
const b = f();      // 不可删：f 可能有副作用
const c = obj.x;    // 一般不可删：可能是 getter
"use strict";       // 不可删：指令序言
```

### 2.1 判定表

| 表达式 | 可安全删除？ | 原因 |
|---|---|---|
| 字面量 | 是 | 无副作用 |
| 标识符读取 | 一般可以 | 除非触发 TDZ 或全局 getter |
| 二元运算 | 操作数都安全则安全 | 除零不抛错，但 `+` 可能触发 valueOf |
| 函数调用 | 否 | 副作用未知 |
| `new X()` | 否 | 构造函数可能有副作用 |
| 属性读取 | 否 | getter |
| 赋值 | 否 | 改变状态 |
| 箭头函数/函数表达式 | 是（若不引用外部） | 创建函数本身无副作用 |

### 2.2 PURE 注解：把判定权交给作者

工具无法知道 `React.createElement` 有没有副作用，于是有了约定：

```js
const el = /*#__PURE__*/ React.createElement("div", null, "hi");
```

注释告诉压缩器：**如果这个调用的返回值没被使用，整个调用可以删掉**。Rollup、terser、esbuild、webpack 都识别这个标记；Babel 插件写 `/*#__PURE__*/` 也很常见。

同类标记还有 `/*#__NO_SIDE_EFFECTS__*/`（标记函数声明本身无副作用），用于 `import { x } from` 的摇树判断。

### 2.3 为什么这条最难

副作用判定是**不可判定问题**的近似。任何压缩器都会在某个 corner case 上做出错误判断，所以工程上的原则是：

> 宁可少优化，不可改语义。

terser 有一堆 `unsafe_*` 选项，正是因为「更激进 = 更可能改变行为」，需要用户显式承担风险。

## 三、常量折叠与传播

### 3.1 折叠

```js
1 + 2 * 3        →  7
"a" + "b"        →  "ab"
!true            →  false
1 < 2            →  true
`a${1}b`         →  "a1b"
```

实现就是在 `BinaryExpression` 的 exit 阶段：如果两个操作数都是字面量，算出来，替换成字面量节点。

```ts
function foldBinary(node) {
  if (!isLiteral(node.left) || !isLiteral(node.right)) return null;
  const v = evaluate(node.operator, node.left.value, node.right.value);
  return v === UNKNOWN ? null : literal(v);
}
```

### 3.2 陷阱：JS 的数值语义

折叠不能直接用宿主语言的运算符，否则会算错：

| 表达式 | 直觉结果 | 实际结果 |
|---|---|---|
| `0.1 + 0.2` | `0.3` | `0.30000000000000004` |
| `1 / 0` | Infinity | 折叠成 `Infinity` 反而更长，通常不折 |
| `-0` | `0` | `Object.is(-0, 0)` 为 false，符号有意义 |
| `NaN` | `NaN` | 字面量 `NaN` 可能被局部变量遮蔽 |
| `2 ** 53 + 1` | 精确 | 精度丢失 |
| `"a".repeat(1e9)` | 能算 | 会撑爆内存，要设上限 |

所以成熟实现会：限定可折叠的运算符与数值范围、跳过 `NaN`/`Infinity` 这类「折了不划算」的结果、对字符串长度设阈值。

### 3.3 传播

```js
const PI = 3.14;
area(PI * r * r);     →   area(3.14 * r * r)
```

传播比折叠激进得多，因为它要把「值」带到使用点。前提是：

- 变量是 `const`（或从未被重新赋值）；
- 作用域内没有 `eval`；
- 使用点不跨越会改变值的边界（如循环里的闭包）。

### 3.4 常量条件与「环境折叠」

```js
if (process.env.NODE_ENV === "production") {
  enableProd();
} else {
  enableDev();
}
```

压缩器自己不知道 `process.env` 的值，这一步通常由**构建工具的 Define 替换**完成（webpack 的 DefinePlugin、Vite 的 `define`、Rsbuild 的 `source.define`）：先把 `process.env.NODE_ENV` 换成 `"production"`，再由压缩器折叠条件、删掉死分支。

这也解释了一个常见现象：**同一份代码，在不同 `define` 下体积差异巨大**。不是压缩器聪明，是死分支根本没被保留。

## 四、死代码消除（DCE）

### 4.1 三类死代码

```js
function f() {
  return 1;
  console.log("never");      // 1. 不可达代码
}

function g() {
  var unused = 1;            // 2. 未使用的声明
  var used = compute();      //    但初始化有副作用 → 保留调用
  return used;
}

if (false) { setup(); }      // 3. 常量条件为假的分支
```

### 4.2 消除顺序

一个可用的顺序是：

1. **折叠常量**（让条件变成字面量）
2. **简化条件**（`if (true) A else B` → `A`）
3. **删不可达语句**（`return`/`throw` 之后的兄弟节点）
4. **删未使用声明**（引用计数为 0，且初始化无副作用）
5. **简化块与序列**（单语句块去掉 `{}`，逗号表达式合并）

跑完一轮，新的可折叠结构会出现，所以要回到第 1 步——这就是 C2 讲的「不动点」。

### 4.3 DCE 与 tree shaking 不是一回事

| | DCE | Tree shaking |
|---|---|---|
| 粒度 | 语句 / 表达式 | 模块导出 |
| 依赖 | 局部副作用分析 | 跨模块引用图 |
| 代表 | terser、esbuild minify | Rollup、webpack、Rolldown |
| 典型效果 | 删掉 `if(false)` 分支 | 删掉整个未被 import 的模块 |

两者会叠加：tree shaking 决定「哪些模块进来」，DCE 决定「进来的模块里哪些语句留下」。打包器组（RU1、RD1）讲的模块图，就是 tree shaking 的输入。

### 4.4 一个常见误判

```js
class A { foo() {} bar() {} }
```

如果一个类被实例化但 `bar` 从未调用，能不能删 `bar`？静态分析通常**不敢**：方法可能被动态调用（`obj["b" + "ar"]()`）、可能被外部代码拿到、可能有装饰器。这类「方法级摇树」只在极少数工具里以 opt-in 形式存在。

## 五、符号混淆（mangle）

### 5.1 目标：用最短的名字装最多的引用

名字长度和可容纳数量：

- 1 个字符：`a-z A-Z $ _` 共 **54** 个
- 2 个字符：54 × 64 = **3456** 个（后续字符可用数字）
- 3 个字符：54 × 64 × 64 ≈ **22 万** 个

所以「出现次数最多的变量给最短的名字」是核心策略。terser 的做法分两步：

1. **统计字符频率**：扫一遍输出，统计每个字符出现次数，按频率排序得到字母表；
2. **按引用次数降序分配**：引用越多的 binding，越早拿到短名。

这不是严格最优（最优是带冲突约束的编码问题，接近 Huffman），但足够好且 O(n log n)。

### 5.2 名字分配算法

```ts
function mangleScope(scope) {
  // 1. 收集本层需要改名的 binding，按引用数降序
  const bindings = [...scope.bindings.values()]
    .filter((b) => canMangle(b))
    .sort((a, b) => b.references.length - a.references.length);

  // 2. 本层已被占用的名字（不能改的：导出、eval 作用域内、arguments…）
  const taken = new Set(scope.bindings.keys());

  for (const b of bindings) {
    for (const cand of generateNames()) {
      if (taken.has(cand)) continue;
      if (conflictsWithOuter(b, cand)) continue;    // C3 的冲突检查
      taken.add(cand);
      rename(b, cand);
      break;
    }
  }
}
```

`generateNames()` 按 base54 的顺序产出：`a, b, c, ..., z, A, ..., Z, $, _, aa, ab, ...`。

### 5.3 绝对不能改的名字

| 情况 | 原因 |
|---|---|
| 导出名 `export function foo` | 是模块对外契约 |
| 导入名的本地绑定 | 可以改，但引用要一起改（工具通常保守不改） |
| 全局变量 `window.x` | 外部可能依赖 |
| `eval` 所在作用域内的变量 | 字符串可能引用 |
| `with` 块内的变量 | 动态作用域 |
| `arguments` | 隐式绑定 |
| 函数 `.name` 被读取时 | 改名会改变 `fn.name` |

最后一条常被忽略：`fn.name` 是可观测的，一些框架（依赖注入、序列化）真的会读它。terser 有 `keep_fnames` 选项正是为此。

### 5.4 作用域复用

```js
function f() {
  { let alpha = 1; console.log(alpha); }
  { let beta = 2; console.log(beta); }
}
```

两个块作用域不重叠，可以都叫 `a`。能否复用取决于「可见范围是否相交」，这是 C3 里 `conflicts()` 的另一面。terser 会做这种复用，这也是它通常比「只做全局唯一改名」的工具压得更狠的原因。

### 5.5 属性名混淆

变量名之外，属性名（`obj.longPropertyName`）往往占更多字节。但属性混淆风险极高：属性可能被外部访问、可能出现在 JSON、可能被字符串索引。所以：

- 默认**不混淆属性**；
- 需要显式开启（terser 的 `mangle.properties`），并配置保留名单；
- 更安全的做法是构建期用常量替代（如 `obj[PROP]` 配合 `define`）。

## 六、多轮与收敛

压缩器的 pass 顺序不是随意的，因为它决定了「一轮能走多远」：

```
fold → propagate → simplify → dce → inline → fold → ...
```

典型的多轮实现：

```ts
let prevSize = Infinity;
for (let round = 0; round < MAX_ROUNDS; round++) {
  const sizeBefore = measure(ast);
  foldConstants(ast);
  eliminateDeadCode(ast);
  simplifyExpressions(ast);
  const sizeAfter = measure(ast);
  if (sizeAfter >= sizeBefore) break;   // 不再变小就停
}
mangle(ast);
print(ast);
```

两个工程要点：

1. **收敛条件用「体积不再下降」比「结构不再变化」更实用**：前者直接对应目标函数，后者要写等价比对。
2. **必须设上限**：有些变换会来回震荡（A 简化成 B，B 又简化回 A），没有上限会死循环。

## 七、怎么衡量效果

```bash
# 原始
wc -c dist/app.js
# 压缩后
wc -c dist/app.min.js
# 传输体积
gzip -c dist/app.min.js | wc -c
brotli -c dist/app.min.js | wc -c
```

经验值：

- **minify 通常减 40%–60%**（取决于代码风格与注释量）；
- **gzip 在 minify 基础上再减 60%–70%**；
- **brotli 比 gzip 再小 10%–20%**。

一个反直觉的结论：**改名对 gzip 依然有效**。因为 gzip 靠「重复串」压缩，短名让同一变量的出现更一致，重复模式更容易命中；而长名会引入更多样的字节序列。所以「mangle 只对未压缩体积有用」是错的。

## 八、正确性怎么保证

压缩器是最容易「悄悄改坏语义」的环节，工程上有三道防线：

1. **对拍测试**：同一份输入，压缩前后各跑一遍测试套件，比较行为。
2. **幂等性**：`minify(minify(x))` 应当稳定，不应当越压越小或反复变化。
3. **差分模糊测试**：随机生成 AST，比较「解释执行结果」与「压缩后解释执行结果」。

terser、esbuild 都维护着大规模的 fixture 与 fuzz 流程。这也是为什么「自己写个正则删空格」的压缩器永远不能用在生产——它没有这三道防线。

## 九、编译器组收尾

到这里，编译器这条线走完了：

| 篇 | 阶段 | 核心问题 |
|---|---|---|
| C1 | 解析 | 字符怎么变成树 |
| C2 | 遍历 | 树怎么走、怎么改 |
| C3 | 语义 | 名字属于谁 |
| C4 | 生成 | 树怎么变回文本、怎么映射回去 |
| C5 | 优化 | 怎么在不改语义的前提下变小 |

接下来 E1/E2 与 O1/O2 回到具体实现：**esbuild 怎么把这五步做成两阶段流水线**，以及**Oxc 怎么用 Rust 重写这套算法**。你会发现，读完这五篇再看它们，源码里的很多「奇怪设计」都变得理所当然。
