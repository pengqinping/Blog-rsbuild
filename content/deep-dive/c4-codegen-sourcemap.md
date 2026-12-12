---
title: C4 · 代码生成与 Source Map 算法：从 AST 回到文本
slug: c4-codegen-sourcemap
num: "C4"
order: 0.4
level: 进阶
summary: printer 不只是字符串拼接。这篇讲括号与优先级的判定规则、ASI 危险换行、输出缓冲策略，以及 Source Map 的增量编码与 VLQ 算法的完整实现。
digest: 把树打回文本，看起来是最没技术含量的一步，实际上有两个硬约束：输出必须和输入语义完全一致（括号、分号、换行都能改变语义），并且要能映射回原始位置（否则调试器、错误堆栈全废）。前者靠优先级表与结合性判断，后者靠一套增量编码 + VLQ。这篇把两边都写成可运行的代码。
group: compiler
demo: demos/17-compiler-lab.html
demoTitle: 迷你编译器实验室：一份代码走完五个阶段
---

# C4 · 代码生成与 Source Map 算法：从 AST 回到文本

AST 在手，最后一步是**打印**。很多人以为这一步就是字符串拼接，实际上它同时承担两个正确性责任：

1. **语义等价**：同一棵树，打印出来的代码必须和原来跑起来一样。括号少一个、换行多一个，语义就可能变。
2. **位置可追溯**：产物里的每个位置都要能映射回源码，否则 source map 失效，线上报错只剩一行压缩后的乱码。

## 一、printer 的基本形态

```ts
class Printer {
  out: string[] = [];
  mappings: Mapping[] = [];

  print(node, ctx: Ctx) {
    const fn = this[node.type];       // 每种节点一个方法
    fn.call(this, node, ctx);
  }

  write(s: string, node?: Node) {
    this.out.push(s);
    if (node) this.mark(node);        // 记录「这段输出来自哪个节点」
    this.column += s.length;
  }
}
```

两个状态必须一直维护：**当前列号**（给 source map 用）与**当前行的起始偏移**（换行时重置列号）。这两个值一旦算错，映射就整体偏移。

## 二、括号：不是「看着需要就加」

括号的唯一作用是改变结合方式。判定规则可以写成一句话：

> 子表达式的优先级低于父表达式要求的优先级时，加括号；优先级相同但结合方向冲突时，也加括号。

### 2.1 优先级表

```ts
const PREC = {
  Sequence: 1, Assignment: 2, Conditional: 3,
  LogicalOr: 4, LogicalAnd: 5, BitOr: 6, BitXor: 7, BitAnd: 8,
  Equality: 9, Relational: 10, Shift: 11,
  Additive: 12, Multiplicative: 13, Exponent: 14,
  Unary: 15, Update: 16, Call: 17, Member: 18, Primary: 19,
};
```

### 2.2 判定：三个输入

```ts
function needsParens(child: Expr, parentPrec: number, side: "left" | "right", parentOp?: string) {
  const cp = PREC[child.type] ?? PREC.Primary;

  // 1) 优先级更低 → 必须括号
  if (cp < parentPrec) return true;

  // 2) 优先级相同 → 看结合性
  if (cp === parentPrec) {
    // 左结合运算符：右侧同优先级要括号，左侧不用
    // a - (b - c)  ≠  (a - b) - c
    if (side === "right") return true;
  }

  // 3) 特例：一元与幂
  // (-a) ** b 合法，-a ** b 是语法错误
  if (parentOp === "**" && side === "left" && child.type === "UnaryExpression") return true;

  return false;
}
```

几个必须记在脑子里的例子：

| 原始 | 不加括号的输出 | 结果 |
|---|---|---|
| `(a + b) * c` | `a + b * c` | 错，语义变了 |
| `a - (b - c)` | `a - b - c` | 错，右结合被破坏 |
| `(a, b)` 作为参数 | `f(a, b)` | 错，变成两个参数 |
| `(a = b) + c` | `a = b + c` | 错，赋值优先级低 |
| `(-a) ** b` | `-a ** b` | 语法错误 |
| `(a || b) && c` | `a || b && c` | 错 |

### 2.3 括号还取决于「位置」

同样是 `Assignment`，出现在**语句开头**时要额外加括号：

```js
({ a } = obj);    // 语句开头不能是 {
(function () {})(); // 语句开头不能是 function
```

这类规则不属于优先级，属于**语句边界**。所以 printer 的上下文里要带一个 `stmtStart` 标志，或者在 `ExpressionStatement` 打印时检查首字符。

## 三、ASI：换行也是语法

JS 的分号插入规则（ASI）意味着**换行位置会改变语义**：

```js
return
  { a: 1 }        // 实际是 return; 然后一个块

a
++b               // 实际是 a; ++b

x = y
(function(){})()  // 实际是 x = y(...)，不是两条语句
```

压缩器通常采取最简单策略：**不换行**（整文件一行）。这样既避免 ASI 问题，又省掉换行符的字节。但如果为了可读性或调试要换行，printer 必须检查下一行的首字符：

```ts
const RISKY_START = new Set(["(", "[", "`", "+", "-", "/", "*"]);

function safeNewline(next: string) {
  if (RISKY_START.has(next[0])) {
    // 要么补分号，要么不换行
    write(";");
  }
  write("\n");
}
```

反过来，`return` / `throw` / `yield` / `break` / `continue` 后面的换行是**语义断点**，printer 在这些关键字后不能随意换行。

## 四、输出缓冲：别小看字符串拼接

朴素实现是 `out += str`，在 V8 里会不断创建新字符串。成熟 printer 的做法有两种：

1. **数组 + join**：把片段 push 进数组，最后一次 join。内存翻倍，但只做一次大拷贝。
2. **预分配 + 写指针**：先估算大小，分配一块 `Uint8Array`，用偏移写。esbuild 的 printer 走这条路（Go 的 `[]byte` append 也类似）。

第三种是**并行打印**：每个 chunk 独立打印成字符串，最后按顺序拼接。esbuild 就是这么干的（见 E2），代价是要处理「chunk 之间的交叉引用」与文件名 hash 的确定性。

还有个细节：**缩进与换行会显著影响 gzip 效果**。压缩产物通常不缩进，因为重复的缩进空格对压缩器来说是额外熵；但适度换行有时反而让 gzip 更容易找到重复模式。这类判断只能靠实测，不能靠直觉。

## 五、Source Map：结构先讲清

一个 v3 source map 长这样：

```json
{
  "version": 3,
  "file": "bundle.js",
  "sources": ["../src/a.js", "../src/b.js"],
  "sourcesContent": ["...", "..."],
  "names": ["foo", "bar"],
  "mappings": "AAAA,SAASA;..."
}
```

字段含义：

| 字段 | 含义 |
|---|---|
| `sources` | 原始文件列表，索引即下文用到的 srcIdx |
| `sourcesContent` | 原始内容，便于调试器直接展示 |
| `names` | 标识符表，可选，用于「这个位置对应哪个变量名」 |
| `mappings` | 核心，按行、按段的增量编码 |

`mappings` 的语法只有三个符号：

- `;`：换到下一生成行
- `,`：同一行内的下一段
- Base64 字符串：一段映射

每一段的字段顺序固定：

```
[生成列, 源文件索引, 源行, 源列, 名字索引]
```

**除了第一个字段，其余都是「相对于上一段」的增量**；`生成列` 在换行时重置为 0，其余三个跨行累积。

## 六、VLQ：把整数编码成 Base64

### 6.1 编码规则

VLQ（Variable Length Quantity）用 5 位一组表示一个整数：

- 低 4 位 + 1 位「继续标志」
- 把符号位放在**最低位**：正数 `n << 1`，负数 `(-n << 1) | 1`

```js
const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

function encodeVlq(value) {
  let vlq = value < 0 ? ((-value) << 1) | 1 : value << 1;
  let out = "";
  do {
    let digit = vlq & 31;        // 取低 5 位
    vlq >>>= 5;                  // 剩下的高位
    if (vlq > 0) digit |= 32;    // 还有后续 → 置继续位
    out += B64[digit];
  } while (vlq > 0);
  return out;
}

function decodeVlq(str, pos) {
  let result = 0, shift = 0, digit;
  do {
    digit = B64.indexOf(str[pos++]);
    result += (digit & 31) << shift;
    shift += 5;
  } while (digit & 32);
  const negative = result & 1;
  result >>>= 1;
  return { value: negative ? -result : result, pos };
}
```

### 6.2 手算一个例子

生成列从 0 开始，第一段在列 0，映射到源文件 0、行 0、列 0：

```
[0, 0, 0, 0] → 编码 0,0,0,0 → 每个 0 编码为 "A" → "AAAA"
```

这就是几乎所有 source map 都以 `AAAA` 开头的原因：第一段永远是原点。

如果下一段在生成列 5、源列 3（其余不变）：

```
[+5, 0, 0, +3] → "K" "A" "A" "G" → "K A A G"
```

（`5 << 1 = 10` → `K`；`3 << 1 = 6` → `G`。）

### 6.3 完整编码器

```js
function encodeMappings(segments /* 每行一个数组 */) {
  let prevSrc = 0, prevLine = 0, prevCol = 0, prevName = 0;
  const lines = [];

  for (const line of segments) {
    let prevGenCol = 0;
    const parts = [];
    for (const seg of line) {
      let s = encodeVlq(seg.genCol - prevGenCol);
      prevGenCol = seg.genCol;

      if (seg.src !== undefined) {
        s += encodeVlq(seg.src - prevSrc);   prevSrc = seg.src;
        s += encodeVlq(seg.line - prevLine); prevLine = seg.line;
        s += encodeVlq(seg.col - prevCol);   prevCol = seg.col;
        if (seg.name !== undefined) {
          s += encodeVlq(seg.name - prevName);
          prevName = seg.name;
        }
      }
      parts.push(s);
    }
    lines.push(parts.join(","));
  }
  return lines.join(";");
}
```

注意：`prevGenCol` 每行重置，`prevSrc/prevLine/prevCol/prevName` 跨行保留。这是最容易写错的地方——写成全部重置，映射会全乱。

## 七、拼接与合并

打包器把多个模块拼进一个文件时，每段产物的 source map 都要做偏移修正：

```js
function offsetMappings(map, lineOffset, colOffset) {
  // 第一行：生成列加上 colOffset
  // 后续行：生成列不变，但行号整体加 lineOffset
  // 同时把所有生成行号 + lineOffset
}
```

三个细节：

1. **只有第一行需要列偏移**，因为后续行都是从列 0 开始的完整行。
2. **`sources` / `names` 要重映射**：每个子 map 的索引是局部的，合并后要建立「子索引 → 全局索引」的映射表，避免重复项。
3. **`sourcesContent` 按新索引对齐**，否则调试器打开的是错的文件内容。

Rollup / Rolldown 的 `sourcemapChain` 做的就是这件事：每个 transform 产出一层 map，最后把整条链「compose」成一个 map。链式 compose 的算法本质是**函数复合**——先通过 A 的映射找到 B 的位置，再通过 B 的映射找到源位置。

## 八、精度与常见错误

### 8.1 列是按 UTF-16 code unit 算的

source map 的列号单位是 **UTF-16 码元**，不是字节，也不是 Unicode 码点。一个 emoji 占两个码元：

```js
"😀".length === 2   // 所以它之后的列号要 +2
```

这一点在 Rust / Go 实现里最容易踩坑，因为它们的字符串默认按字节或按码点遍历。

### 8.2 映射粒度

- **语句级**：每行一个映射，map 小，但断点只能停在行首。
- **token 级**：每个标识符/字面量一个映射，map 大，但断点精确、错误堆栈能指向具体列。
- **节点级**：折中，每个 AST 节点起点一个映射，是多数工具的选择。

esbuild 默认输出映射到 token 级别；terser 会保留更细的映射以便混淆后仍能定位。

### 8.3 验证方法

写完 encoder，用 decoder 反向解析一遍，检查每个映射能还原出原始 `(line, col)`。再加一个「随机生成 1000 个映射、编码后解码、比对」的测试，基本能保证不出错。这类算法不需要聪明，需要的是穷举验证。

## 九、小结

代码生成这一层，真正难的不是「怎么把节点打出来」，而是两个「一致性」：

- **语义一致性**：括号、分号、换行，每一处都在防止语义漂移；
- **位置一致性**：列号、行号、增量，每一处都要求增量基准不串。

这也解释了一个现象：手写 printer 的 bug 往往不是崩溃，而是**跑起来结果不对**，且只在特定嵌套下复现。所以要靠大量 case 对拍（原代码 vs 打印后再解析的代码，比较 AST 等价）。

下一篇是编译器组的最后一站：在保证语义一致的前提下，**怎么把输出压到最小**。
