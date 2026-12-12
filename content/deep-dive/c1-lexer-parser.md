---
title: C1 · 词法与语法分析算法：从字符流到 AST
slug: c1-lexer-parser
num: "C1"
order: 0.1
level: 进阶
summary: 抽掉具体工具，只讲前端编译器共用的解析算法：手写 tokenizer 的状态机、递归下降、Pratt 表达式解析、cover grammar、错误恢复，以及单遍与两遍的真实取舍。
digest: E1、O1 讲的是 esbuild 和 Oxc 各自怎么做，这五篇先把工具抽掉，只看算法。任何 JS 编译器都要把一串字符变成一棵树，而这条路上的关键决策只有几个：token 怎么切、表达式怎么处理优先级、语法有歧义时先猜哪一种、出错后怎么继续、解析一遍还是两遍。搞清这五件事，再读任何 parser 源码都会很快。
group: compiler
demo: demos/17-compiler-lab.html
demoTitle: 迷你编译器实验室：一份代码走完五个阶段
---

# C1 · 词法与语法分析算法：从字符流到 AST

E1 会讲 esbuild，O1 会讲 Oxc，都是从某个具体项目切入。这五篇先反过来：**不看是谁写的，只看问题本身**。

前端编译器（esbuild、Oxc、SWC、Babel、TypeScript）在解析阶段面对的是同一类问题，而这类问题的解法几十年没变过——变的是实现语言和工程取舍。

## 一、问题定义：三次形态变化

解析做的事情，是把一维的字符流变成二维的树：

```
源码字符串
  → Lexer / Tokenizer   → token 序列（带位置）
  → Parser              → AST（抽象语法树）
  → 语义分析             → 带符号信息的 AST
```

接口大致长这样：

```ts
type Span = { start: number; end: number }        // 字节或 UTF-16 偏移
type Token = { kind: TokenKind; span: Span; value?: string }

function tokenize(src: string): Token[]
function parse(tokens: Token[]): Program
```

注意两个设计点，后面会反复出现：

1. **token 只记位置，不复制字符串**。切片等到真正需要时才做，这是 parser 省内存的第一原则。
2. **kind 用整数枚举，不用字符串**。分派靠整数比较，而不是 `"+" === type` 这种字符串比较。

## 二、Lexer：一个带上下文的状态机

单看词法，JS 的 token 种类不多：标识符、数字、字符串、模板字符串、正则、标点、关键字。难点不在种类，而在**上下文**。

### 2.1 主循环

手写 lexer 的骨架永远是这三步：

```ts
function nextToken(): Token {
  skipTrivia();                 // 空白与注释
  const start = pos;
  const ch = src.charCodeAt(pos);

  if (isIdentStart(ch)) return readIdentifier(start);
  if (isDigit(ch) || (ch === 46 && isDigit(src.charCodeAt(pos + 1)))) return readNumber(start);
  if (ch === 34 || ch === 39) return readString(start, ch);
  if (ch === 96) return readTemplate(start);
  return readPunct(start);       // 最长匹配
}
```

`skipTrivia` 顺手收集注释的位置——压缩器要靠它判断 `/*#__PURE__*/`，source map 要靠它保留 license 注释。

### 2.2 关键字识别：别用哈希表

标识符读完以后要判断是不是关键字：

```ts
// 慢：字符串比较 + Map 查找
if (KEYWORDS.has(word)) ...

// 快：按长度和首字符分支，最后退化为整数比较
switch (word.length) {
  case 2: if (word === "if") return T_IF; if (word === "in") return T_IN; break;
  case 3: if (word === "var") return T_VAR; ...
}
```

更进一步是**完美哈希**：把所有关键字映射到一个整数区间，算一次 hash 就能判断，不用建表、不用比较字符串。Oxc 的 lexer 与 esbuild 的 `js_lexer.go` 都走这个路子——关键字判断在每次编译里要执行几十万次，省下的每一次比较都值钱。

### 2.3 正则还是除号：lexer 必须偷看 parser 的状态

这是 JS 词法的经典陷阱：

```js
a / b / c      // 除法
/a/g.test(s)   // 正则
```

同样以 `/` 开头，含义完全取决于**当前位置是否允许一个表达式开始**。所以纯函数式的 lexer 在这里走不通，必须让 lexer 知道 parser 期望什么：

- 上一个 token 是标识符、数字、`)`、`]`、`}`（作为表达式结束时）→ `/` 是除号
- 上一个 token 是 `(`、`,`、`=`、`return`、`{`（语句开头）→ `/` 是正则

esbuild 的做法是让 lexer 维护一个「当前是否在表达式位置」的标志，parser 在消费 token 时顺手更新它。这类**lexer 与 parser 共享状态**的设计在所有手写 JS parser 里都能看到，也是 yacc 一类的生成器做 JS 时最难受的地方。

### 2.4 模板字符串与嵌套

`` `a${b + `c${d}`}e` `` 这种嵌套，要求 lexer 能递归。常见实现是维护一个 `templateDepth` 栈：遇到 `` ` `` 压栈，遇到 `${` 把当前模板挂起、切回正常 token 模式，遇到配对的 `}` 再恢复模板。

```ts
// 简化版：用栈记录「回到模板时处于第几层」
if (ch === 96) { templateStack.push(pos); return readTemplatePart(start); }
if (ch === 36 && src.charCodeAt(pos + 1) === 123) { templateStack.push(pos); mode = NORMAL; ... }
```

这里没有算法难点，只有状态管理难点——**状态漏了一个分支，就会在某个嵌套深度上错位**，这也是手写 lexer 最常见的 bug 来源。

### 2.5 数字字面量

`1`、`1.`、`.5`、`1e10`、`0x1f`、`0b1010`、`0o17`、`1_000_000`、`10n`。这些分支不难，但要注意 `1..toString()` 这类写法：读到 `..` 时必须把第一个点算进数字、第二个点留给成员访问。

## 三、Parser：递归下降

递归下降就是「每个非终结符写一个函数」：

```ts
function parseStatement(): Stmt {
  switch (token.kind) {
    case T_VAR: return parseVarDecl();
    case T_IF:  return parseIf();
    case T_FUNCTION: return parseFunction();
    case T_LBRACE: return parseBlock();
    default: return parseExpressionStatement();
  }
}
```

它的优点是**人写得动**：错误信息自然、语法扩展容易、调试时调用栈就是语法结构。代价是要处理左递归。

### 3.1 左递归：文法上是递归，代码里必须是循环

表达式文法天然左递归：

```
Additive ::= Additive "+" Multiplicative | Multiplicative
```

直接照抄会无限递归。标准解法是把它改写成循环：

```ts
function parseAdditive(): Expr {
  let left = parseMultiplicative();
  while (token.kind === T_PLUS || token.kind === T_MINUS) {
    const op = token.kind;
    next();
    const right = parseMultiplicative();
    left = { type: "BinaryExpression", operator: op, left, right };
  }
  return left;
}
```

一个问题：每个优先级都要写一个函数（`parseAssignment` → `parseConditional` → `parseNullish` → `parseLogicalOr` → ... → `parseUnary` → `parsePostfix`），JS 光优先级就有十几层。**代码又长又重复，而且每层都要写一遍右结合/左结合的处理**。于是有了下一种写法。

## 四、Pratt 解析：把优先级变成一张表

Pratt 解析（也叫优先级爬升，precedence climbing）把上面十几层函数压成**一个函数 + 一张表**：

```ts
// 数值越大结合越紧；右侧加 0.5 表示右结合
const BINDING: Record<string, [number, number]> = {
  "=": [2, 1], "?": [3, 4], "||": [5, 6], "&&": [7, 8],
  "|": [9, 10], "^": [11, 12], "&": [13, 14],
  "==": [15, 16], "<": [17, 18], "<<": [19, 20],
  "+": [21, 22], "*": [23, 24], "**": [25, 24],  // ** 右结合
};

function parseExpr(minBp: number): Expr {
  let left = parsePrefix();             // 一元、字面量、括号、标识符
  for (;;) {
    const op = currentOperator();
    if (!op) break;
    const [lbp, rbp] = BINDING[op];
    if (lbp <= minBp) break;            // 优先级不够，把控制权还给上层
    next();
    const right = parseExpr(rbp);       // 右结合时 rbp < lbp
    left = { type: "BinaryExpression", operator: op, left, right };
  }
  return left;
}
```

关键就是 `if (lbp <= minBp) break` 这一行：

- `a + b * c`：解析 `a`，看到 `+`（lbp 21）> 0，进入右侧，`minBp = 22`；解析 `b` 后看到 `*`（lbp 23）> 22，继续吃进 `b * c`。回到外层时 `+` 的右操作数已经是整棵 `b * c`。
- `a ** b ** c`：`**` 的右结合靠 `[25, 24]` 实现——右侧允许同优先级继续进入，于是右结合。
- 赋值 `a = b = c`：`[2, 1]`，同理右结合。

Pratt 的代价是**调试时看不到「语法层级」**，好处是加一个运算符只改一行表。Babel 用的是分层递归下降，Oxc 和 esbuild 用的是**表驱动的优先级爬升**——这也是它们能快速跟进新语法的原因之一。

## 五、Cover grammar：先猜一种，再改口

JS 语法有一批「开头一样、后面才分叉」的构造，最典型的是箭头函数：

```js
(a, b)        // 序列表达式
(a, b) => a   // 参数列表
({ x })       // 对象字面量
({ x }) => x  // 解构参数
```

parser 看到 `(` 时无法预知后面有没有 `=>`，于是采取**覆盖文法（cover grammar）**策略：

1. 先按「表达式」解析，容忍一些在表达式里非法但参数里合法的写法（如 `({a = 1})`）；
2. 遇到 `=>` 时，把刚才那棵树**重新解释**成参数列表（reinterpret / reparse）；
3. 没有 `=>`，就按表达式收尾；如果此时树里含有只在参数位置合法的节点，报错。

这也是为什么很多 parser 里会看到 `toAssignable()`、`reinterpretAsCoverGrammar()` 这类函数名。

同样的套路还出现在：

| 写法 | 歧义 | 处理 |
|---|---|---|
| `{ ... }` | 块语句 vs 对象字面量 | 按语句位置判定，表达式语句开头不许 `{` |
| `async (x) => {}` | 调用 vs 异步箭头 | 看 `async` 后是否紧跟参数与 `=>` |
| `let[x] = y` | 变量声明 vs 成员访问 | 看 `let` 后是不是 `[`，并回溯 |
| `for (a in b)` | 表达式 vs for-in 头 | 先按表达式解析，再转换 |

## 六、错误恢复：出错之后还要给出树

编译器不是编译器考试，源码有语法错误是常态——编辑器要高亮、IDE 要补全、构建工具要一次性报出所有错误。所以 parser 必须**在出错后继续**。

标准做法是 panic mode + 同步集：

```ts
function parseStatementList(): Stmt[] {
  const list: Stmt[] = [];
  while (!atEnd()) {
    try {
      list.push(parseStatement());
    } catch (e) {
      report(e);
      synchronize();       // 跳到下一个 ; 或 } 或语句起始关键字
    }
  }
  return list;
}

function synchronize() {
  while (!atEnd()) {
    if (prev.kind === T_SEMICOLON) { next(); return; }
    if (isStatementStart(current.kind)) return;
    next();
  }
}
```

更成熟的做法是产出**错误节点**（`ErrorExpression` / `MissingNode`），让 AST 保持结构完整，后续 pass 看到它直接跳过。Babel 的 `parseExpression` 在失败时会构造一个带 `errors` 的占位节点；Oxc 的 `ParserReturn` 里同时返回 `program` 与 `errors`，即使有语法错误，AST 也不是空的。

> 一句经验：判断一个 parser 工程质量，看它在畸形输入上的行为，比看它在正常输入上快多少更有意义。

## 七、一遍还是两遍：这是架构决策，不是性能微调

esbuild 的 parser 明确是**两遍**（`js_parser.go` 里的注释与 `prepareForVisitPass` 说明了这一点）：

- **第一遍**：只做声明收集——找出所有 `var`/`let`/`const`/`function`/`class`、import/export、以及需要保留的符号。目的是知道「这个名字是本地变量还是外部导入」。
- **第二遍**：真正生成 AST 与符号引用，并把代码打印成目标格式。

为什么要先知道？因为**一个标识符是本地变量还是 import，决定了它能不能被重命名、在 linker 里怎么连接**。esbuild 的 linker 大量依赖「符号是本地还是外部」这一位信息，如果边解析边猜，后面要反复回填。

Oxc 的选择不同：**parser 只做单遍**，产出一棵纯语法树；作用域、符号、引用交给 `oxc_semantic` 另起一趟（详见 O2）。这等于把「两遍」拆成了两个 crate：

| 设计 | 代表 | 优点 | 代价 |
|---|---|---|---|
| parser 两遍 | esbuild | 一遍结束时符号信息已完整，链接阶段简单 | parser 更重，单文件解析慢一些 |
| parser 一遍 + 独立语义趟 | Oxc、SWC | 职责清晰，parser 可独立复用（格式化、lint） | 需要再遍历一次树建符号表 |
| parser 一遍内联语义 | Babel（`Scope` 随 path 建） | 插件用起来方便 | 遍历与语义耦合，难并行 |

值得注意的是，这里的「遍」和构建流水线的「遍」不是一回事。esbuild 的两遍是**单文件内**的两遍；而 scan / compile 是**跨模块**的两阶段（见 E1）。两者叠加，才是 esbuild 快的结构性原因之一。

## 八、性能从哪里来

解析是纯 CPU 活，优化手段高度集中在「少分配、少分支、少拷贝」：

1. **span 代替 string**：token 只存 `start/end`，标识符名字在需要比较时才切片。Oxc 更进一步，用 `Atom` 做字符串驻留。
2. **整数 kind + 跳转表**：分派用 `switch (kind)`，V8 / Rust 都能编译成跳转表。
3. **ASCII 快路径**：绝大多数源码是 ASCII，`ch < 128` 时走查表，只有非 ASCII 才进 UTF-8 解码分支。
4. **arena / bump 分配**：整棵树一次性分配，避免每个节点一次 `malloc`（O1 里讲过 Oxc 的 arena）。
5. **单遍产出、延迟解析**：函数体可以先跳过、需要时再 parse（Babel 的 lazy parse，打包器用不上，IDE 很爱用）。

反面案例是「解析成通用 JSON 再转换」：多一次对象分配、多一次遍历，速度会掉一大截。

## 九、自测：读懂一个 parser 要看的五个点

拿到任何 parser 源码，先找这五处，基本就能判断它的设计：

1. `nextToken` / `lex` 里，`/` 的分支怎么判断？→ 看它是否与 parser 共享状态。
2. 表达式解析是分层函数还是优先级表？→ 决定它跟进新语法的成本。
3. 有没有 `toAssignable` / `reinterpret`？→ 说明它支持 cover grammar。
4. 出错时返回什么？→ 决定它能不能做 IDE / 批量报错。
5. 符号收集在 parser 里还是在语义层？→ 决定它的复用边界。

下一篇换个角度：树已经建好了，**怎么遍历它、怎么安全地改写它**。
