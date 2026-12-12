---
title: 04 · Rollup 源码细读：模块图、Tree Shaking 与 Chunk
slug: 04-rollup-internals
num: "RU2"
order: 4
level: 高级
summary: 逐文件拆开 Rollup：ModuleLoader 的加载链、Module 的 AST 与绑定、多 pass Tree Shaking、BigInt 位掩码 chunk 分配与 hash 占位符。
digest: 这篇接上一卷的接口层，按真实调用链往下走。你会看到 Rollup 为什么用"悲观默认 + 反复迭代"做 Tree Shaking，为什么入口导出要等到第二轮才 include，以及动态 import 场景下如何通过交集 / 并集计算"加载时一定已在内存里的代码"。
group: bundler
---

# 04 · Rollup 源码细读：模块图、Tree Shaking 与 Chunk

## 一、入口：rollupInternal 把生命周期钉死

`src/rollup/rollup.ts` 里公开的 `rollup()` 只是薄封装：

```ts
export default function rollup(rawInputOptions: RollupOptions): Promise<RollupBuild> {
  return rollupInternal(rawInputOptions, null);
}
```

真正的主角是 `rollupInternal()`：

```ts
const { options: inputOptions } = await getInputOptions(rawInputOptions, registerWatchHooks !== null);
initialiseTimers(inputOptions);
await initWasm();                       // 准备 wasm 回退
const graph = new Graph(inputOptions, registerWatchHooks);

await catchUnfinishedHookActions(graph.pluginDriver, async () => {
  try {
    await graph.pluginDriver.hookParallel('buildStart', [inputOptions]);
    await graph.build();
  } catch (error_) {
    // buildEnd(err) → closeBundle(err)
  }
  await graph.pluginDriver.hookParallel('buildEnd', []);
});

const result: RollupBuild = {
  get cache() { return useCache ? graph.getCache() : undefined; },
  async close() { await graph.pluginDriver.hookParallel('closeBundle', []); },
  async generate(raw) { return handleGenerateWrite(false, ..., graph); },
  async write(raw) { return handleGenerateWrite(true, ..., graph); },
  get watchFiles() { return Object.keys(graph.watchFiles); }
};
```

几个细节值得记：

- `options` hook 在 `normalizeInputOptions` **之前**执行，逐个插件串行处理输入选项；
- 失败路径严格是 `buildEnd(err)` → `closeBundle(err)`；如果 `buildEnd` 自己也抛了，会把两个错误合成 compound error 再交给 `closeBundle`；
- `catchUnfinishedHookActions` 专门捕捉"插件 hook 返回了永远不 settle 的 Promise"这种静默失败；
- `watchFiles` 来自 `Graph.watchFiles`，**只有从文件系统读取的模块才会被登记**；`load` 钩子返回的虚拟模块要插件自己 `this.addWatchFile()`。

输出阶段 `handleGenerateWrite()`：

```ts
const bundle = new Bundle(outputOptions, unsetOptions, inputOptions, outputPluginDriver, graph);
const generated = await bundle.generate(isWrite);
if (isWrite) {
  await Promise.all(Object.values(generated).map(chunk =>
    graph.fileOperationQueue.run(() => writeOutputFile(chunk, outputOptions, inputOptions))
  ));
  await outputPluginDriver.hookParallel('writeBundle', [outputOptions, generated]);
}
```

写盘经过 `fileOperationQueue`（默认并发度 `maxParallelFileOps`），`writeBundle` 在所有文件写完后才触发。

## 二、ModuleLoader：一个模块是怎么进图的

加载链是一条递归：

```text
addEntryModules
  → loadEntryModule
    → resolveId
    → fetchModule
      → addModuleSource
        → load hook / fs.readFile
        → shouldTransformCachedModule（命中缓存时）
        → transform hook
      → module.setSource(...)
      → getResolveStaticDependencyPromises / getResolveDynamicImportPromises
      → fetchModuleDependencies（递归 fetchModule）
      → module.linkImports()
      → moduleParsed hook
```

`fetchModule()` 的两个去重机制是循环依赖不会失控的关键：

```ts
const existingModule = this.modulesById.get(id);
if (existingModule instanceof Module) {
  await this.handleExistingModule(existingModule, isEntry, isPreload);
  return existingModule;                    // 已创建就直接复用
}
const module = new Module(...);
this.modulesById.set(id, module);            // 先登记，再加载
```

以及 `modulesWithLoadedDependencies` 防止同一模块的依赖被重复递归展开。

### 插件 hook 的真实顺序

`addModuleSource()` 里先用 `hookFirst('load')`，没插件给内容才读文件：

```ts
const content = await this.pluginDriver.hookFirst('load', [id, { attributes }]);
if (content !== null) return content;
this.graph.watchFiles[id] = true;
return await this.options.fs.readFile(id, { encoding: 'utf8' });
```

然后判断缓存：

```ts
if (
  cachedModule &&
  !cachedModule.customTransformCache &&
  cachedModule.originalCode === sourceDescription.code
) {
  module.updateOptions(cachedModule);
  if (await this.pluginDriver.hookFirst('shouldTransformCachedModule', [cachedModule.info])) {
    module.updateOptions(originalModuleOptions, { replaceExistingMeta: true });
  } else {
    await module.setSource(cachedModule);
    return;                                  // 跳过 transform
  }
}
```

缓存命中条件很保守：源码字符串必须完全一致，且模块没被插件标记为自定义 transform 缓存。

`moduleParsed` 的时机不是"模块加载完"，而是"依赖的 id 都解析完"：

```ts
const loadAndResolveDependenciesPromise = waitForDependencyResolution(loadPromise)
  .then(() => this.pluginDriver.hookParallel('moduleParsed', [module.info]));
```

`waitForDependencyResolution` 等待的是 `resolveId` / `resolveDynamicImport` 的 promise，还不是依赖模块自身的完整加载。

### 外部模块分流

`fetchResolvedDependency()` 对 external 直接建 `ExternalModule`，不执行 `load` / `transform`，也不递归；对内部模块回到 `fetchModule()`。

## 三、Module：AST、MagicString 与绑定

`Module.setSource()` 是模块状态的总装配点：

```ts
this.magicString = new MagicString(code, { filename });
this.astContext = { /* addImport / traceVariable / include... */ };
this.scope = new ModuleScope(this.graph.scope, this.astContext, this.importDescriptions);
this.namespace = new NamespaceVariable(this.astContext);

const astBuffer = await parseAsync(code, false, this.options.jsx !== false);
this.ast = convertProgram(astBuffer, programParent, this.scope);
```

三条 AST 来源路径：

1. 缓存里已有 ESTree AST：按 `ast.type` 取对应节点构造器，再调用 `parseNode(ast)`；
2. 默认路径：`parseAsync()`（native parser）→ `convertProgram()`；
3. 插件访问 `module.info.ast` 时：懒执行 `parseAst()`，结果放进 `Graph.astLru = flru(5)`。

### import / export 不是立刻绑到变量

解析期只记录描述对象：

```ts
this.importDescriptions.set(localName, {
  module: null as never,     // 先占位
  name,                      // 'default' | '*' | 具名
  phase: 'source' | 'instance',
  source,
  start
});
```

`linkImports()` 之后才把 `module` 填上；`bindReferences()` 调用 `this.ast!.bind()` 让标识符绑定到作用域变量；真正跨模块解析发生在 `traceVariable()` / `getVariableForExportName()`：

```ts
const localVariable = this.scope.variables.get(name);
if (localVariable) return localVariable;

const importDescription = this.importDescriptions.get(name);
if (importDescription) {
  const otherModule = importDescription.module;
  if (otherModule instanceof Module && importDescription.name === '*') {
    return otherModule.namespace;
  }
  return getVariableForExportNameRecursive(otherModule, importDescription.name, ...);
}
```

`export * from` 的解析有缓存（`namespaceReexportsByName`），循环 re-export 时用 `alternativeReexportModules` 改从当前 re-exporter 取变量，避免执行顺序被破坏。

## 四、AST 节点：悲观默认与多 pass 迭代

`src/ast/nodes/shared/Node.ts` 定义了节点契约：

```ts
bind(): void                    // scope 建立后调用一次，解析变量
hasEffects(context): boolean    // 这段代码会不会影响产物
include(context, includeChildrenRecursively): void
render(code: MagicString, options): void
```

`NodeBase` 的默认实现用生成的 `childNodeKeys[this.type]` 递归遍历，**而且默认是悲观的**：

```ts
hasEffects(context) {
  if (!this.deoptimized) this.applyDeoptimizations();
  for (const key of childNodeKeys[this.type]) {
    // 任一子节点有副作用 => true
  }
  return false;
}
```

`src/AGENTS.md` 把这条写成设计原则：

> `ExpressionEntity` defaults are intentionally pessimistic (everything has effects, unknown values); new entities only override methods to be more precise — when in doubt, deoptimize instead of asserting.

也就是说，Rollup 不会轻易断言"这段没副作用"，更愿意在不确定时**降级优化**。未知节点类型走 `UnknownNode` 兜底， aggressively deoptimize。

`include()` 期间如果发现新的变量被使用，会调用 `requestTreeshakingPass()`，把 `graph.needsTreeshakingPass` 置为 true。缓存了结论的实体必须注册 `deoptimizeCache()`，否则变量被重新赋值后会读到过期结果。高频判定的结果用 `flags` 位字段缓存（`isFlagSet` / `setFlag`），避免重复计算。

渲染阶段修改的是共享的 `MagicString`（在 `Module.render()` 里 clone 一份），标识符改名用：

```ts
code.overwrite(start, end, name, { contentOnly: true, storeName: true });
```

`storeName` 把原名记进 sourcemap 的 `names`，`contentOnly` 保证只覆盖标识符本身、不破坏相邻追加的内容。

## 五、Tree Shaking：为什么是多 pass

`Graph.includeStatements()` 是整个分析阶段的心脏：

```ts
const entryModules = [...this.entryModules, ...this.implicitEntryModules];
for (const module of entryModules) markModuleAndImpureDependenciesAsExecuted(module);

if (this.options.treeshake) {
  let treeshakingPass = 1;
  do {
    this.needsTreeshakingPass = false;
    for (const module of this.modules) {
      if (module.isExecuted) {
        module.hasTreeShakingPassStarted = true;
        if (module.info.moduleSideEffects === 'no-treeshake') {
          module.includeAllInBundle();
        } else {
          module.include();
        }
        for (const entity of this.newlyIncludedVariableInits) { /* include */ }
      }
    }
    if (treeshakingPass === 1) {
      // 只在第一轮之后 include 导出，避免 TDZ 检测出问题
      for (const module of entryModules) {
        if (module.preserveSignature !== false) {
          module.includeAllExports();
          this.needsTreeshakingPass = true;
        }
      }
    }
  } while (this.needsTreeshakingPass);
}
```

这里有四个关键点：

- **根是入口模块 + 隐式入口**，先标记为 executed；
- **每轮遍历所有 `isExecuted` 模块**，调用 `module.include()`；
- **入口导出延后到第二轮**：源码注释明确说是为了 TDZ（暂时性死区）检测逻辑；
- **只要任一 `includeVariable()` 发现了新的未 include 变量，就置 `needsTreeshakingPass = true` 再来一轮**。

`Module.includeVariable()` 里：

```ts
const { included, module: variableModule } = variable;
variable.includePath(path, context);
if (included) { /* 已包含，只传播副作用依赖 */ return; }

this.graph.needsTreeshakingPass = true;
variableModule.includeModuleInExecution();
// 把相关副作用模块也拉进执行图
```

副作用依赖通过 `sideEffectDependenciesByVariable: Map<Variable, Set<Module>>` 记录。`getDependenciesToBeIncluded()` 会递归判断：

```ts
if (!dependency.info.moduleSideEffects && !alwaysCheckedDependencies.has(dependency)) continue;
if (dependency instanceof ExternalModule || dependency.hasEffects()) {
  relevantDependencies.add(dependency);
} else {
  addSideEffectDependencies(dependency.dependencies);   // 继续往下找
}
```

这就是 Rollup 和 esbuild 的一个根本差别：**esbuild 在 linker 里按 part 图做一次可达性遍历；Rollup 靠多 pass 迭代到不动点，因为变量引用关系本身会在过程中被 deoptimize 和扩展**。慢一些，但语义更细，尤其是循环依赖、re-export、运行时重写变量这些场景。

## 六、Chunk 分配：用 BigInt 位掩码表达"被哪些入口依赖"

`src/utils/chunkAssignment.ts` 的 `getChunkAssignments()` 是代码分割的核心。算法用一句话概括：

> 拥有相同 dependent entries（依赖它的入口集合）的模块，总是被一起加载，因此放进同一个 chunk。

对每个模块收集入口集合后，用 BigInt 的位表示：

```ts
let chunkSignature = 0n;
for (const entryIndex of dependentEntries) {
  chunkSignature |= 1n << BigInt(entryIndex);
}
(chunkModules[String(chunkSignature)] ||= {
  dependentEntries: new Set(dependentEntries),
  modules: []
}).modules.push(module);
```

例如 A、B 都被入口 X、Y 依赖，C 只被 X 依赖：

```text
A: 0b11 → chunk A
B: 0b11 → chunk A
C: 0b01 → chunk C
```

### 动态 import 的反直觉处理

源码注释给了一个经典例子：

```text
A -> B（静态）, A => C（动态）, C -> B
```

初始分配会得到 `A | B | AC` 三个 chunk。但 C 只能从 A 加载，加载 C 时 A 和 B 一定已经在内存里，所以 B 不需要因为 C 而独立成共享 chunk。最终只需 `A+B` 和 `C`。

实现方式是计算"加载动态入口 D 时一定已经在内存里的 atoms"：

```ts
updatedLoadedAtoms &=
  staticDependencyAtomsByEntry[entryIndex] |
  alreadyLoadedAtomsByEntry[entryIndex];
```

对所有会动态导入 D 的入口求**交集**。而如果动态 import 被 `await`（入口有 top-level await，或 awaited 链路上），改用**并集**：

> this is a union and not an intersection: If any importer that is still evaluating while it awaits a dynamic entry has loaded an atom, merging that atom into the chunk of this importer would create a cycle.

然后用 `removeUnnecessaryDependentEntries()` 把这些"加载时已存在"的入口从模块的 dependent entries 里删掉，重新分组。TLA 循环中的模块会被单独隔离成 chunk，不参与合并。

### 小 chunk 合并

`manualChunks` 生成的 chunk 不参与合并，但会参与副作用分析。其他小 chunk 按 `minChunkSize` 分区后尝试合并，安全性检查两条：

- 依赖副作用是目标 chunk correlated side effects 的子集；
- 或者 dependent entries 是目标的子集，且副作用也满足子集关系。

额外代码大小通过 `containedAtoms & ~correlatedAtoms` 计算，超过限制就不合并。这一步解释了为什么 Rollup 的产物 chunk 数有时比你预期的少。

## 七、输出：facade、hash 占位符与 finaliser

`Bundle.generate()` 的顺序：

```text
renderStart
  → generateChunks（getChunkAssignments → new Chunk → chunk.link → generateFacades）
  → chunk.generateExports() / inlineTransitiveImports()
  → renderChunks（每个 chunk 调 renderChunks → renderChunk hook）
  → generateBundle
  → finaliseAssets
```

`Chunk` 有几个值得注意的机制：

**Facade**：当一个 chunk 里有多个入口、或者入口签名需要严格保留时，会生成一个"空模块列表"的 facade chunk，只负责对外暴露导出。它和真实代码 chunk 分离，避免暴露内部私有符号。

**Hash 占位符**：文件名含 `[hash]` 时不会立刻算 hash，而是先生成占位符：

```ts
hash: size => hashPlaceholder || (hashPlaceholder = this.getPlaceholder(patternName, size || DEFAULT_HASH_SIZE))
```

等所有 chunk 渲染完、真实 hash 算出来，再由 `finalizeChunk()` 的 `replacePlaceholders()` 把文件名、`imports`、`dynamicImports`、`importedBindings` 里的占位符全部替换。Rollup 4 改用 url-safe base64 hash，hash 长度上限 21 字符。

**Finaliser**：`src/finalisers/` 下 `es.ts` / `cjs.ts` / `amd.ts` / `umd.ts` / `iife.ts` / `system.ts` 负责把渲染好的 `MagicStringBundle` 包成不同格式；`render()` 末尾调用：

```ts
finalisers[format](renderedSource, renderOptions, outputOptions);
```

**magic-string 在运行时吗？** 源码里确实 `import MagicString, { Bundle as MagicStringBundle } from 'magic-string'`，但 4.x 发布包把它**打包进了 bundle**：`dependencies` 只有 `@types/estree`，`magic-string` 只出现在 `devDependencies`。所以安装 `rollup` 不会额外装它，但源码和构建产物里都在用。这也是读 4.x 源码时容易误判的一点。

## 把两篇串起来

```text
rollup()
  → options → buildStart
  → Graph.build()
      → ModuleLoader：resolveId → load → transform → moduleParsed
      → Module.setSource：native parse → JS AST + MagicString + scope
      → sortAndBindModules：bindReferences
      → includeStatements：多 pass 迭代到不动点
  → buildEnd
  → bundle.generate() / write()
      → getChunkAssignments：dependent entries + BigInt bitmask
      → Chunk.link / facade / exports / render
      → finalisers[format] → generateBundle → writeBundle → closeBundle
```

对照 esbuild 的一句话总结：**esbuild 把"快"做成架构目标，Rollup 把"准"和"可扩展"做成架构目标**。前者是并行编译管线，后者是语义分析 + 插件契约；Vite 8 用 Rolldown 想把两者合并，这正是我们后面要专门讲的一篇。
