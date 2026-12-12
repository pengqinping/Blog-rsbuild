---
title: 12 · Webpack 源码解析：compiler、compilation 与 Tapable
slug: 12-webpack
num: "W1"
order: 34
summary: 以 Webpack 5.113.0 的 Compiler.js 为主线，讲清 run/watch 入口、compile 的 make→seal→emit 流程、Tapable hook 体系与 child compiler，作为理解其他工具的参照系。
digest: Webpack 在 2026 年更多是「参照系」——Vite、Rspack、Rsbuild 的很多设计都是在对它做取舍。理解 Webpack 的 compiler / compilation / Tapable 模型，能让你看懂后来者为什么要那样设计。本文基于 Webpack 5.113.0 的真实源码，沿 Compiler.js 走一遍 run/watch → compile → emit 的完整链路，并讲清 hook 体系与 child compiler。
demo: demos/16-webpack-lab.html
demoTitle: Webpack 生命周期时间线：run → compile → emit
group: bundler
---

# 12 · Webpack 源码解析：compiler、compilation 与 Tapable

## 为什么最后还要读 Webpack

在 2026 年，新项目很少主动选 Webpack，但读它的源码依然值得——因为它是整个构建体系的**参照系**：

- Rspack 的核心目标是兼容 Webpack 的 loader / plugin / 配置。
- Rsbuild 的多环境、插件 hook 设计，很多概念来自 Webpack。
- Vite 的 Rollup 风格插件，常常要和 Webpack 生态做对比。
- 你会在存量项目里持续遇到它。

理解 Webpack，不是为了用它，而是为了看懂「其他工具为什么要那样设计」。

## 三个核心对象

Webpack 的架构围绕三个对象：

| 对象 | 职责 | 类比 |
| --- | --- | --- |
| **Compiler** | 总控：配置、生命周期、一次/监听构建、子编译器 | 工厂的调度中心 |
| **Compilation** | 一次构建的结果：模块图、chunk、asset | 一批次的 produced goods |
| **Tapable hooks** | 事件系统：插件挂载点 | 工厂里的各种传感器接口 |

一句话：**Compiler 管流程，Compilation 管数据，Tapable 管扩展**。

## Tapable：Webpack 的神经系统

Webpack 的 hooks 全部由 `tapable` 创建。Compiler 构造函数里：

```js
const {
  AsyncParallelHook,
  AsyncSeriesHook,
  SyncBailHook,
  SyncHook
} = require("tapable");

this.hooks = Object.freeze({
  initialize: new SyncHook([]),
  beforeRun: new AsyncSeriesHook(["compiler"]),
  run: new AsyncSeriesHook(["compiler"]),
  make: new AsyncParallelHook(["compilation"]),
  emit: new AsyncSeriesHook(["compilation"]),
  done: new AsyncSeriesHook(["stats"]),
  shouldEmit: new SyncBailHook(["compilation"]),
  // ...
});
```

hook 类型决定了插件能怎么参与：

| 类型 | 行为 | 典型用途 |
| --- | --- | --- |
| `SyncHook` | 同步顺序执行 | 通知型（environment） |
| `SyncBailHook` | 同步，任一返回非 undefined 即停 | 决策型（shouldEmit、entryOption） |
| `AsyncSeriesHook` | 异步串行 | 需要等待的阶段（beforeRun、emit） |
| `AsyncParallelHook` | 异步并行 | 可并行的任务（make） |

插件这样挂载：

```js
compiler.hooks.emit.tapAsync('MyPlugin', (compilation, callback) => {
  // 修改产物
  callback();
});
```

这种模型能力极强——插件几乎可以在任意阶段介入，但也导致 Webpack 概念多、心智负担重。这正是 Vite/Rsbuild 简化插件模型时要权衡的东西。

## run()：一次性构建的入口

```js
run(callback) {
  if (this.running) {
    callback(new ConcurrentCompilationError());
    return;
  }
  this.running = true;

  const finalCallback = (err, stats) => {
    this.idle = true;
    this.cache.beginIdle();
    this.running = false;
    if (err) this.hooks.failed.call(err);
    if (callback !== undefined) callback(err, stats);
    this.hooks.afterDone.call(stats);
  };

  const run = () => {
    this.hooks.beforeRun.callAsync(this, (err) => {
      if (err) return finalCallback(err);
      this.hooks.run.callAsync(this, (err) => {
        if (err) return finalCallback(err);
        this.readRecords((err) => {
          if (err) return finalCallback(err);
          this.compile(onCompiled);
        });
      });
    });
  };

  // idle 状态先结束缓存，再开跑
  if (this.idle) {
    this.cache.endIdle((err) => { /* ... */ run(); });
  } else {
    run();
  }
}
```

关键点：

- `running` 标志防止并发编译。
- `beforeRun → run → readRecords → compile`。
- 缓存的 idle 管理：构建前 `endIdle`，结束后 `beginIdle`。

## watch()：监听构建

```js
watch(watchOptions, handler) {
  // ...
  this.running = true;
  this.watchMode = true;
  const Watching = getWatching();  // memoize + 按需加载
  this.watching = new Watching(this, watchOptions, handler);
  return this.watching;
}
```

一个细节：源码注释写着 "only reached by watch(), so a one-shot build never loads the watcher class"。`getWatching` 是 memoize 的懒加载——一次性构建根本不会加载 Watching 模块。这是很务实的优化。

## compile()：核心编译流程

这是 Webpack 最核心的一段：

```js
compile(callback) {
  const params = this.newCompilationParams();

  this.hooks.beforeCompile.callAsync(params, (err) => {
    if (err) return callback(err);
    this.hooks.compile.call(params);

    const compilation = this.newCompilation(params);

    logger.time("make hook");
    this.hooks.make.callAsync(compilation, (err) => {
      // ...
      this.hooks.finishMake.callAsync(compilation, (err) => {
        // ...
        process.nextTick(() => {
          compilation.finish((err) => {
            compilation.seal((err) => {
              this.hooks.afterCompile.callAsync(compilation, (err) => {
                return callback(null, compilation);
              });
            });
          });
        });
      });
    });
  });
}
```

顺序是一条链：

```
newCompilationParams
  → beforeCompile
  → compile
  → newCompilation（触发 thisCompilation / compilation hook）
  → make（构建模块图）
  → finishMake
  → compilation.finish()
  → compilation.seal()（优化 + chunk 生成）
  → afterCompile
```

`make` 和 `seal` 是两个核心阶段：

- **make**：从 entry 出发，递归解析依赖，构建模块图。
- **seal**：冻结模块图，做 Tree Shaking、chunk 拆分、代码生成。

对比一下后面工具的术语：Rspack/ Rolldown 里的 scan 大致对应 make，link + generate 大致对应 seal。理解了这一点，看那些工具会清晰很多。

## newCompilation()：创建一次构建

```js
newCompilation(params) {
  const compilation = this.createCompilation(params);
  compilation.name = this.name;
  compilation.records = this.records;
  this.hooks.thisCompilation.call(compilation, params);
  this.hooks.compilation.call(compilation, params);
  return compilation;
}
```

`thisCompilation` 和 `compilation` 两个 hook 的区别：

- `thisCompilation`：只给当前 compiler 自己的插件用。
- `compilation`：所有 compiler（含 child compiler）的插件都能用。

`createCompilation` 里还有 `_cleanupLastCompilation()`——清理上一次 compilation 的引用，配合缓存管理。

## shouldEmit 与 emitAssets

编译完成后，`onCompiled` 决定是否输出：

```js
if (this.hooks.shouldEmit.call(compilation) === false) {
  // 跳过 emit，直接 done
  return;
}
```

`shouldEmit` 是 `SyncBailHook`——任何插件返回 false 就能阻止输出（比如某些只分析不产出的插件）。

`emitAssets` 负责写文件：

```
emit hook → mkdirp(outputPath) → emit symlink assets
  → emit normal assets → assetEmitted hook → afterEmit hook
```

源码里有几项成熟的输出优化：

- **immutable 文件跳过写入**：内容 hash 文件名不变就不重写。
- **compareBeforeEmit**：写入前比对内容，一致就跳过。
- **SizeOnlySource**：用只记录大小的对象替换 asset source，降低内存。

这些细节是 Webpack 多年打磨的产物，也是它在大项目里依然可靠的原因。

## done 与 additionalPass

```js
this.hooks.done.callAsync(stats, (err) => {
  // ...
  if (compilation.hooks.needAdditionalPass.call()) {
    compilation.needAdditionalPass = true;
    this.hooks.additionalPass.callAsync((err) => {
      this.compile(onCompiled);  // 再编译一次
    });
  }
});
```

`needAdditionalPass` 允许插件要求再来一轮编译（比如某些需要多遍处理的场景）。这是 Webpack hook 灵活性的体现——但这种灵活性也让流程更难预测。

## child compiler

`createChildCompiler()` 让插件/loader 发起子编译：

```js
const childCompiler = new Compiler(this.context, {
  ...this.options,
  output: { ...this.options.output, ...outputOptions }
});
childCompiler.parentCompilation = compilation;
childCompiler.root = this.root;
```

共享与隔离的边界很讲究：

- **共享**：inputFileSystem、resolverFactory、cache、modifiedFiles、timestamps。
- **隔离**：`outputFileSystem = null`，部分 hooks 不复制。

明确不复制的 hooks：

```js
["make", "compile", "emit", "afterEmit", "invalid", "done", "thisCompilation"]
```

理由很直观——这些是核心构建/输出 hook，复制过去会让 child 重复触发父级的关键逻辑。

`runAsChild()` 执行子编译，并把结果合并回父级：

```js
parentCompilation.children.push(compilation);
for (const { name, source, info } of compilation.getAssets()) {
  parentCompilation.emitAsset(name, source, info);
}
```

## full lifecycle 一览

```
run / watch
  → beforeRun / watchRun
  → run
  → readRecords
  → compile
      → beforeCompile → compile → newCompilation
        (thisCompilation → compilation)
      → make → finishMake
      → compilation.finish()
      → compilation.seal()
      → afterCompile
  → shouldEmit
  → emitAssets
      → emit → assetEmitted → afterEmit
  → emitRecords
  → done → afterDone
```

把这张图和 Rolldown 的三阶段对照看：

| Webpack | Rolldown | 说明 |
| --- | --- | --- |
| make | ScanStage | 构建模块图 |
| seal（前半） | LinkStage | 绑定符号、tree shaking |
| seal（后半）+ emitAssets | GenerateStage | 分包、代码生成、输出 |

## 版本与源码依据

- Webpack **5.113.0**
- 运行时依赖极简：`tapable ^2.3.4`、`enhanced-resolve ^5.27.0`、`webpack-sources ^3.7.1`
- 关键源码：`lib/Compiler.js`

## 本系列收尾

至此工具深挖卷的工具部分全部完成：

- **esbuild**（E1/E2）：Go 内核、两阶段流水线、part 级 shaking
- **Rollup**（RU1/RU2）：插件契约、模块图、BigInt 分包
- **Vite**（V1–V3）：dev server、HMR、Rolldown 迁移
- **Rspack / Rsbuild**（R / S）：原有 15 篇入门与源码文章
- **Oxc**（O1/O2）：parser / semantic / transformer / minifier
- **Rolldown**（RD1/RD2）：scan / link / generate 三阶段
- **Webpack**（W1，本文）：compiler / compilation / Tapable 参照系
