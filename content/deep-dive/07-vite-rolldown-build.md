---
title: 07 · Vite 生产构建：Rolldown 接管之后
slug: 07-vite-rolldown-build
num: "V3"
order: 7
level: 进阶
summary: 逐段读 build.ts、optimizer/index.ts 与配置兼容层，讲清 Vite 8 如何用 Rolldown 完成生产打包、依赖预构建，以及旧配置如何被翻译过去。
digest: 从调用上看，Vite 8 的 build() 和以前几乎一样——还是 rollupOptions、还是 renderChunk/generateBundle。但底层已经完全换血。这一篇钻进 build.ts、optimizer/index.ts 和 plugin 兼容层，看 Rolldown 到底在哪一步接管、插件 hook 怎么被包装、esbuild/Rollup 的旧选项如何被翻译成 Oxc/Rolldown 的配置，以及这些改动对升级意味着什么。
group: build-tool
---

# 07 · Vite 生产构建：Rolldown 接管之后

这一篇读三块源码：生产构建主链 `build.ts`、依赖预构建 `optimizer/index.ts`、以及把旧选项翻译过去的兼容层。核心问题是：Vite 8 保持了对外的插件 API 和配置形状，内部却把 Rollup 和 esbuild 都换掉了，它是怎么做到的？

## 一、build()：入口与多环境编排

对外的 `build()` 非常薄：

```ts
export async function build(inlineConfig: InlineConfig = {}): Promise<RollupOutput | RollupOutput[] | RollupWatcher> {
  const builder = await createBuilder(inlineConfig, true)
  const environment = Object.values(builder.environments)[0]
  if (!environment) throw new Error('No environment found')
  return builder.build(environment)
}
```

第二个参数 `true` 是 `useLegacyBuilder`——旧 API 只构建一个环境（SSR 构建选 `ssr`，否则选 `client`）。新的 `createBuilder()`（不带 true）支持多环境：

```ts
for (const environmentName of Object.keys(config.environments)) {
  let environmentConfig = config
  if (!configBuilder.sharedConfigBuild) {
    environmentConfig = await resolveConfigToBuild(inlineConfig, patchConfig, patchPlugins)
  }
  environmentConfigs.push([environmentName, environmentConfig])
}

await Promise.all(
  environmentConfigs.map(async ([name, environmentConfig]) => {
    const environment = await config.build.createEnvironment(name, environmentConfig)
    await environment.init()
    environments[name] = environment
  }),
)
```

每个环境独立解析配置、独立初始化，然后并发构建。`builder.buildApp()` 里还有个兜底：如果插件跑完没有任何环境被标记 `isBuilt`，就默认把全部环境构建一遍。

`buildApp` hook 的排序也值得看——它用 `order: 'post'` 决定 Vite 自己的默认构建插在哪：

```ts
for (const p of config.getSortedPlugins('buildApp')) {
  const hook = p.buildApp
  if (!configBuilderBuildAppCalled && typeof hook === 'object' && hook.order === 'post') {
    configBuilderBuildAppCalled = true
    await configBuilder.buildApp(builder)
  }
  const handler = getPluginHookHandler(p, 'buildApp')
  await handler.call(pluginContext, builder)
}
if (!configBuilderBuildAppCalled) {
  await configBuilder.buildApp(builder)
}
```

## 二、resolveBuildEnvironmentOptions：默认值里的信号

配置归一化时，几个默认值直接暴露了新工具链：

```ts
const merged = mergeWithDefaults(
  {
    cssCodeSplit: !raw.lib,
    minify: consumer === 'server' || isBundledDev ? false : 'oxc',  // ← Oxc 压缩
    rollupOptions: {},                                              // ← 兼容别名
    rolldownOptions: undefined,                                     // ← 真配置
    ssr: consumer === 'server',
    emitAssets: consumer === 'client',
    createEnvironment: (name, config) => new BuildEnvironment(name, config),
  } satisfies BuildEnvironmentOptions,
  raw,
)

setupRollupOptionCompat(merged)   // ← 把 rollupOptions 搬到 rolldownOptions

merged.rolldownOptions = {
  platform: consumer === 'client' || isSsrTargetWebworkerEnvironment ? 'browser' : 'node',
  ...merged.rolldownOptions,
}
```

`minify` 默认从 esbuild 变成 `'oxc'`；`true` 会被归一成 `'oxc'`，字符串 `'false'` 归一成 `false`。关闭压缩时用的是 `'dce-only'`（只做 Dead Code Elimination，不 mangle），这是 Rolldown 特有的模式。

类型定义把兼容关系写得很直白：

```ts
/** Alias to `rolldownOptions` */
rollupOptions?: RolldownOptions
/** Will be merged with internal rolldown options. */
rolldownOptions?: RolldownOptions
```

## 三、buildEnvironment：Rolldown 在哪一步接管

真正的构建发生在 `buildEnvironment(environment)`：

```ts
const chunkMetadataMap = new ChunkMetadataMap()
const rolldownOptions = resolveRolldownOptions(environment, chunkMetadataMap)

const { rolldown } = await import('rolldown')
startTime = Date.now()
bundle = await rolldown(rolldownOptions)   // ← 内核换成了 Rolldown

const res: RolldownOutput[] = []
for (const output of arraify(rolldownOptions.output!)) {
  res.push(await bundle[options.write ? 'write' : 'generate'](output))
}

for (const output of res) {
  for (const chunk of output.output) {
    injectChunkMetadata(chunkMetadataMap, chunk)
  }
}
```

对比一下迁移前后最核心的两行：

```ts
// Vite 7 及以前
const { rollup } = await import('rollup')
bundle = await rollup(inputOptions)

// Vite 8
const { rolldown } = await import('rolldown')
bundle = await rolldown(rolldownOptions)
```

`write` / `generate` 的方法名保留了 Rollup 风格，所以上层的产物处理代码基本不用动。`finally` 里统一 `await bundle.close()`。watch 模式也从 `import('rollup').watch()` 换成 `import('rolldown').watch()`，事件名还是 `BUNDLE_START` / `BUNDLE_END` / `ERROR`。

### resolveRolldownOptions：input 与内部选项

`resolveRolldownOptions()` 负责把 Vite 配置拼成 Rolldown 配置。entry 的来源按优先级排：

```ts
const input = libOptions
  ? options.rolldownOptions.input ||
    (typeof libOptions.entry === 'string' ? resolve(libOptions.entry)
     : Array.isArray(libOptions.entry) ? libOptions.entry.map(resolve)
     : Object.fromEntries(Object.entries(libOptions.entry!).map(([alias, file]) => [alias, resolve(file)])))
  : typeof options.ssr === 'string'
    ? resolve(options.ssr)
    : options.rolldownOptions.input || (topLevelInput ?? resolve('index.html'))
```

默认入口是 `index.html`；lib 模式用 `build.lib.entry`；SSR 字符串入口单独处理。SSR 时禁止用 HTML 作为输入。

最终组装的 rolldownOptions 里有几处是 Vite 特有的：

```ts
const rolldownOptions: RolldownOptions = {
  preserveEntrySignatures: ssr ? 'allow-extension' : libOptions ? 'strict' : false,
  ...options.rolldownOptions,
  input,
  plugins,                        // 包装过的 Vite 插件
  onLog(level, log) { onRollupLog(level, log, environment) },

  transform: {
    target: options.target === false ? undefined : options.target,
    ...options.rolldownOptions.transform,
    define: {
      ...options.rolldownOptions.transform?.define,
      'process.env.NODE_ENV': 'process.env.NODE_ENV',  // 禁止 Rolldown 替换，交给 Vite define 插件
    },
  },
  moduleTypes: {
    ...options.rolldownOptions.moduleTypes,
    '.css': 'js',                 // CSS 暂时当 JS 模块类型处理
  },
  experimental: {
    ...options.rolldownOptions.experimental,
    viteMode: true,               // 打开 Rolldown 的 Vite 专用模式
    chunkImportMap: options.chunkImportMap ? { ... } : ...,
  },
}
```

三个关键点：

1. **`process.env.NODE_ENV` 故意保留**，让 Vite 自己的 define 插件按环境处理，避免 Rolldown 提前替换掉。
2. **`'.css': 'js'`** 是临时方案，源码里带 TODO：等 Rolldown 的 CSS 支持成熟后移除。
3. **`viteMode: true`** 打开 Rolldown 为 Vite 准备的实验模式，`chunkImportMap` 就是搭在它上面的新特性——用 import map 避免叶子 chunk 变化导致的 hash 级联。

输出选项 `buildOutputOptions()` 里，`minify: 'oxc'` 会被翻译成 Oxc minifier 的配置；lib 且 ES/ESM 格式时用 `compress + mangle` 但关掉 codegen 空白压缩，避免影响库的使用方。

### 插件 hook 怎么被包装

Vite 不能把插件原样交给 Rolldown——hook 需要 `environment` 上下文，chunk 需要 `viteMetadata`。所以每个插件都被 clone 并包装：

```ts
const plugins = environment.plugins.map((p) =>
  injectEnvironmentToHooks(environment, chunkMetadataMap, p),
)
```

```ts
const clone: Plugin = Object.assign(
  Object.create(Object.getPrototypeOf(plugin)), plugin,
)
for (const hook of Object.keys(clone) as RollupPluginHooks[]) {
  switch (hook) {
    case 'resolveId':
      clone[hook] = wrapEnvironmentResolveId(environment, resolveId, plugin.name); break
    case 'load':
      clone[hook] = wrapEnvironmentLoad(environment, load, plugin.name); break
    case 'transform':
      clone[hook] = wrapEnvironmentTransform(environment, transform, plugin.name); break
    default:
      if (ROLLUP_HOOKS.includes(hook)) {
        (clone as any)[hook] = wrapEnvironmentHook(environment, chunkMetadataMap, plugin, hook)
      }
  }
}
```

`wrapEnvironmentHook()` 在不同 hook 里注入 metadata：

```ts
if (hookName === 'renderChunk') injectChunkMetadata(chunkMetadataMap, args[1], true)
if (hookName === 'augmentChunkHash') injectChunkMetadata(chunkMetadataMap, args[0])
if (hookName === 'generateBundle' || hookName === 'writeBundle') {
  for (const chunk of Object.values(args[1] as OutputBundle)) {
    injectChunkMetadata(chunkMetadataMap, chunk)
  }
}
```

`injectChunkMetadata()` 用 `Object.defineProperty` 而不是直接赋值，避免被 Rolldown 判定为对象发生变化，同时提供 `modules` getter：

```ts
Object.defineProperty(chunk, 'viteMetadata', { value: chunkMetadataMap.get(chunk), enumerable: true })
if (chunk.type === 'chunk') {
  Object.defineProperty(chunk, 'modules', {
    get() { return chunk.viteMetadata!.__modules },
    enumerable: true,
  })
}
```

这就是为什么你的插件里还能写 `chunk.modules` —— 它不是 Rolldown 提供的，是 Vite 在包装层补上的。

## 四、依赖预构建：scan 与 rolldown 两步

开发期的依赖预构建在 Vite 8 也彻底 Rolldown 化了。分两个文件。

### scan.ts：用 rolldown/experimental 找裸依赖

扫描器的第一行就说明了变化：

```ts
import { scan } from 'rolldown/experimental'
import { transformSync } from 'rolldown/utils'
```

`ScanEnvironment` 是一个专用的轻量环境：

```ts
export class ScanEnvironment extends BaseEnvironment {
  mode = 'scan' as const
  get pluginContainer(): EnvironmentPluginContainer { ... }
  async init() {
    this._pluginContainer = await createEnvironmentPluginContainer(
      this, this.plugins, undefined, false,
    )
  }
}
```

`devToScanEnvironment()` 把 dev 环境投影成 scan 环境，限制它访问模块图和 server。Vite 7 时代这里用的是 esbuild 的 scanner；现在交给 Rolldown 的 `scan()`，它把解析和 import 提取都交给 Oxc，和主构建共用同一套语义。

### optimizer/index.ts：rolldown() 生成预构建产物

`createDepsOptimizer()` 负责编排（缓存、发现、防抖、提交），真正打包的是 `runOptimizeDeps()`。证据非常直接：

```ts
import { rolldown } from 'rolldown'

async function build() {
  const bundle = await rolldown({
    ...rolldownOptions,
    input: flatIdDeps,
    logLevel: 'silent',
    plugins,
    platform,
    transform: {
      target: ESBUILD_BASELINE_WIDELY_AVAILABLE_TARGET,
      ...rolldownOptions.transform,
      define,
    },
    resolve: {
      extensions: ['.tsx', '.ts', '.jsx', '.js', '.css', '.json'],
      ...rolldownOptions.resolve,
    },
    moduleTypes: { '.css': 'js', ...rolldownOptions.moduleTypes },
  })

  return await bundle.write({
    ...rolldownOptions.output,
    format: 'esm',
    sourcemap: 'hidden',
    dir: processingCacheDir,
    entryFileNames: '[name].js',
  })
}
```

几个细节：

- `flatIdDeps` 是把依赖 id 用 `flattenId()` 扁平化后的 entry 映射（`foo/bar` → `foo_bar`），避免嵌套路径做 entry 名；
- 产物固定是 ESM，`sourcemap: 'hidden'`；
- 先写到临时目录 `deps_temp_<hash>`，commit 时用 rename 原子替换正式目录 `node_modules/.vite/deps`；
- CJS 依赖通过 `needsInterop()` 判定是否需要 interop，结果写进 `_metadata.json`。

编辑器的编排层也很有意思。冷启动时它会等静态 import 爬完再优化，减少整页刷新：

```ts
environment.waitForRequestsIdle().then(onCrawlEnd)
```

运行中发现新依赖走 `registerMissingImport()`，然后 100ms 防抖重跑：

```ts
const debounceMs = 100
function debouncedProcessing(timeout = debounceMs) {
  if (debounceProcessingHandle) clearTimeout(debounceProcessingHandle)
  debounceProcessingHandle = setTimeout(() => {
    enqueuedRerun = rerun
    if (!currentlyProcessing) enqueuedRerun()
  }, timeout)
}
```

优化完成后比较 `hash`、`fileHash` 和 `needsInterop`，有变化就 `invalidateAll()` + `full-reload`。

### rolldownDepPlugin.ts：预构建专用插件

这个文件导出的是 `RolldownPlugin[]`，处理三类问题：

1. **资源和非 JS 文件**：`vite:dep-pre-bundle-assets` 用 filter 匹配扩展名，`require('./foo.css')` 需要转成 import 形式（注释里还留着 esbuild 时代的行为差异说明）；
2. **browser external / 可选 peer 依赖**：用 namespace 隔离，加载时返回带 Proxy 的 CJS stub，浏览器端访问会打印警告——注释解释了为什么 Proxy 要放在 prototype 上（esbuild 的 CJS→ESM 流程会先 `Object.create(getPrototypeOf(module.exports))`）；
3. **new URL(..., import.meta.url)**：用 `MagicString` 改写相对路径，并特意加 `'' +` 前缀绕开 Rolldown 的 transform（源码引用了 rolldown issue #2745）。

这些插件大量使用新的 hook filter 语法：

```ts
resolveId: {
  filter: { id: /^[#\w@][^:]/ },
  async handler(id, importer, options) { ... }
}
```

这是 Rolldown 引入的特性：把过滤条件声明在 hook 对象上，让 Rust 侧提前判断是否要跨语言边界调用 JS 插件，减少通信开销。

## 五、兼容层：旧配置是怎么被翻译的

Vite 8 的兼容层分布在几处，用一个统一的心智模型理解：**声明式字段映射 + 废弃告警 + 少量专用插件**。

### esbuild.* → oxc.*

`convertEsbuildConfigToOxcConfig()` 在 `plugins/oxc.ts` 里：

```ts
if (esbuildTransformOptions.jsx === 'preserve') {
  oxcOptions.jsx = 'preserve'
} else {
  const jsxOptions: OxcJsxOptions = {}
  switch (esbuildTransformOptions.jsx) {
    case 'automatic':
      jsxOptions.runtime = 'automatic'
      if (esbuildTransformOptions.jsxImportSource) jsxOptions.importSource = esbuildTransformOptions.jsxImportSource
      break
    case 'transform':
      jsxOptions.runtime = 'classic'
      if (esbuildTransformOptions.jsxFactory) jsxOptions.pragma = esbuildTransformOptions.jsxFactory
      if (esbuildTransformOptions.jsxFragment) jsxOptions.pragmaFrag = esbuildTransformOptions.jsxFragment
      break
  }
  if (esbuildTransformOptions.jsxDev !== undefined) jsxOptions.development = esbuildTransformOptions.jsxDev
  if (esbuildTransformOptions.jsxSideEffects !== undefined) jsxOptions.pure = !esbuildTransformOptions.jsxSideEffects
  oxcOptions.jsx = jsxOptions
}
if (esbuildTransformOptions.define) oxcOptions.define = esbuildTransformOptions.define
```

映射关系一览：

| esbuild 选项 | Oxc 选项 |
| --- | --- |
| `jsxInject` / `include` / `exclude` | 同名保留 |
| `jsx: 'preserve'` | `jsx: 'preserve'` |
| `jsx: 'automatic'` | `jsx: { runtime: 'automatic' }` |
| `jsxFactory` / `jsxFragment` | `jsx.pragma` / `jsx.pragmaFrag` |
| `jsxImportSource` | `jsx.importSource` |
| `jsxDev` / `jsxSideEffects` | `jsx.development` / `jsx.pure`（取反） |
| `define` | `define` |
| `banner` / `footer` | 不支持，告警建议改用 transform 插件 |

Oxc 转换插件本体也在这里：

```ts
export async function transformWithOxc(code, filename, options, inMap, config, watcher) {
  const result = transformSync(filename, code, resolvedOptions, getTSConfigResolutionCache(config))
  if (result.errors.length > 0) { /* 拼错误信息，抛出 */ }
  return result
}
```

`transformSync` 来自 `rolldown/utils`——这是 Oxc transformer 通过 Rolldown 包暴露给 JS 层的入口。

### optimizeDeps.esbuildOptions → rolldownOptions

`config.ts` 里的 `resolveDepOptimizationOptions()` 做字段搬运，同时打印明确告警：

```ts
logger.warn(colors.yellow(
  `You or a plugin you are using have set \`optimizeDeps.esbuildOptions\` ` +
  `but this option is now deprecated. Vite now uses Rolldown to optimize the dependencies. ` +
  `Please use \`optimizeDeps.rolldownOptions\` instead.`,
))
```

映射表：

| esbuildOptions | rolldownOptions |
| --- | --- |
| `minify` | `output.minify` |
| `treeShaking` | `treeshake` |
| `define` | `transform.define` |
| `loader[key]` | `moduleTypes[key]` |
| `preserveSymlinks` | `resolve.symlinks = !preserveSymlinks` |
| `resolveExtensions` | `resolve.extensions` |
| `mainFields` | `resolve.mainFields` |
| `conditions` | `resolve.conditionNames` |
| `keepNames` | `output.keepNames` |
| `platform` | `platform` |

源码里还诚实列出了**无法转换**的选项：jsx 系列（归 Oxc）、`tsconfigRaw`、`legalComments`、`ignoreAnnotations` 等，以及"能转但不值得"的长尾（`drop`、`mangleProps`、`charset` 等）。esbuild 插件通过 `convertEsbuildPluginToRolldownPlugin()` 逐个转换后追加到 `rolldownOptions.plugins`。

### rollupOptions → rolldownOptions

入口在 `config.ts`：

```ts
let config = inlineConfig
config.build ??= {}
setupRollupOptionCompat(config.build)
config.worker ??= {}
setupRollupOptionCompat(config.worker)
```

函数本体在 `utils.ts`，负责把 `rollupOptions` 搬到 `rolldownOptions`。如果插件同时返回两个字段，`runConfigHook()` 会告警并忽略旧字段：

```ts
if (hasBothRollupOptionsAndRolldownOptions(res)) {
  context.warn(
    `Both \`rollupOptions\` and \`rolldownOptions\` were specified by ${JSON.stringify(p.name)} plugin. ` +
    `\`rollupOptions\` specified by that plugin will be ignored.`,
  )
}
```

`nativeConfigCompat.ts` 里还有一套有意思的东西：它用 `parseSync` from `rolldown/utils` 解析 `vite.config.ts`，再用 `estree-walker` 和 `periscopic` 的 `analyze()` 分析，找出 `configLoader: 'native'` 不支持的写法：

```ts
type NativeConfigIncompatibilityType =
  | 'dirname' | 'filename' | 'extensionless-import'
  | 'directory-index-import' | 'json-without-attributes'
  | 'json-named-import' | 'esm-syntax-in-cjs'
```

比如用 `__dirname` 会提示改用 `import.meta.dirname`，JSON import 没带 `with { type: 'json' }` 会提示补上。这说明 Vite 正在把配置加载也推向 Node 原生 ESM，并用 AST 分析提前给出可操作的迁移建议。

## 六、构建链里没有 AST 吗

延续上一篇讨论过的话题：Vite 的 `build.ts`、`optimizer/index.ts` 本体依然**不手写 AST 遍历**，它们做的是配置和对象编排。但这一卷里有两个地方真的碰 AST：

- `plugins/oxc.ts`：通过 `transformSync` 把源码交给 Oxc parser/transformer；
- `nativeConfigCompat.ts`：用 `parseSync` 拿到 ESTree AST，再用 `estree-walker` 遍历 import 声明、`periscopic.analyze()` 找自由变量（判断 `__dirname`）。

后者是 Vite 仓库里少见的"自己在 JS 层走 AST"的例子，目的不是转换代码，而是为了给配置加载器的迁移做静态诊断。

## 七、小结

- `build()` 保持旧签名，但 `createBuilder` 已支持多环境并发构建；`buildApp` hook 用 post 顺序控制 Vite 默认构建的位置
- 生产构建的核心两行从 `rollup(inputOptions)` 变成 `rolldown(rolldownOptions)`；write/generate 接口、hook 名都保留
- 插件通过 `injectEnvironmentToHooks()` 被 clone 包装，注入 environment 和 `chunk.viteMetadata`；`chunk.modules` 是 Vite 补的 getter
- 依赖预构建用 `rolldown/experimental` 的 `scan` 找依赖、`rolldown()` 打成 ESM，产物写临时目录再原子替换
- 兼容层把 esbuild 选项映射到 Oxc、esbuildOptions 映射到 rolldownOptions、rollupOptions 作为 alias；无法转换的选项都有明确告警
- `nativeConfigCompat` 用 AST 静态分析配置文件的原生 ESM 兼容性，是 Vite 自己走 AST 的少数场景

至此 Vite 三篇结束。路线图上下一个是 Rsbuild / Rspack——现有的 15 篇 Rsbuild 文章会作为 R / S 卷直接承接，之后补 Oxc 与 Rolldown 的底层原理篇。
