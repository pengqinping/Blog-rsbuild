---
title: 10 · Rolldown 架构总览：Vite 8 的统一内核
slug: 10-rolldown-architecture
num: "RD1"
order: 32
summary: Rolldown 用 Rust 重写 Rollup 的模块打包能力，三阶段 scan → link → generate 贯穿全程，底层复用 Oxc，是 Vite 8 的统一内核。
digest: Vite 8 最大的变化是把过去 esbuild + Rollup 两套内核合并成 Rolldown。本文以 Rolldown 1.5.0 为准，从 package.json 与 crates 结构切入，讲清它的定位（兼容 Rollup API）、三阶段架构（scan / link / generate）、与 Oxc 的上下游关系、以及为什么这是 Vite 的自然演进而不是推倒重来。下一篇逐阶段钻进真实源码。
demo: demos/15-rolldown-lab.html
demoTitle: Rolldown 三阶段流水线：scan / link / generate
group: bundler
---

# 10 · Rolldown 架构总览：Vite 8 的统一内核

## 定位：Rust 写的 Rollup 兼容内核

npm 上 `rolldown` 的描述是：

> Fast JavaScript/TypeScript bundler in Rust with Rollup-compatible API.

两个关键词：

- **in Rust** —— 性能来源。
- **Rollup-compatible API** —— 生态来源。第二点才是它能成为 Vite 内核的根本原因。

回到 Vite 的历史：Vite 7 及以前，开发期用 esbuild 预构建依赖，生产期用 Rollup 打包。Vite 的插件系统建立在 Rollup 的 hook 契约上（build hooks / output hooks）。这意味着要换内核，**兼容 Rollup API 是最省事的路径**——插件几乎不用改。

于是有了这条清晰的演进链：

```
Vite 7  =  esbuild（dev） + Rollup（build）  —— 两套内核、两套转换
Vite 8  =  Rolldown（dev + build） + Oxc（转换）  —— 一套内核、一套工具链
```

## 版本与依赖事实

以 npm 当前版本 **1.5.0** 为准：

```json
{
  "version": "1.5.0",
  "dependencies": {
    "@oxc-project/types": "=0.162.0",
    "@rolldown/pluginutils": "^1.0.0"
  }
}
```

关键的运行时依赖极少，而平台原生包（`@rolldown/binding-*`）作为 optionalDependencies 提供——macOS、Linux、Windows、Android 乃至 wasm32-wasi 全覆盖。Node 要求 `^20.19.0 || >=22.12.0`。

值得注意：`@oxc-project/types = 0.162.0` 与 Oxc parser 的版本完全对齐——这印证了 Rolldown 与 Oxc 是紧密绑定的上下游。

## crates 结构

Rolldown 仓库的 `crates/` 有 50 个目录，但主线集中在几个：

| crate | 职责 |
| --- | --- |
| `rolldown` | bundler 主线（scan / link / generate 三阶段） |
| `rolldown_common` | 共享数据结构（Module、SymbolRefDb、ModuleTable 等） |
| `rolldown_ecmascript` | ECMAScript AST 封装（EcmaAst） |
| `rolldown_plugin` | 插件系统 |
| `rolldown_resolver` | 模块解析 |
| `rolldown_binding` | NAPI 绑定（JS API） |
| `rolldown_plugin_vite_*` | 一系列 Vite 专用插件 |
| `rolldown_persistent_cache` 等 | 缓存、watcher、devtools |

那一长串 `rolldown_plugin_vite_*` 很能说明问题——vite_alias、vite_resolve、vite_transform、vite_json、vite_manifest、vite_import_glob、vite_dynamic_import_vars……**Vite 的需求被做成了 Rolldown 的一等公民**。这也是它区别于通用 bundler 的地方。

## 三阶段架构

`crates/rolldown/src/stages/` 目录下清清楚楚是三个单元：

```
scan_stage.rs      →  link_stage/      →  generate_stage/
扫描：解析成模块图     链接：绑定符号、tree shaking   生成：分包、跨 chunk、渲染
```

### 阶段一：ScanStage —— 扫描与解析

`ScanStage` 持有 options、plugin_driver、fs、resolver、persistent_cache。核心方法：

```rust
pub async fn scan(
    &self,
    mode: ScanMode,
    cache: &mut ScanStageCache,
    scan_warnings_mode: ScanWarningsMode,
) -> BuildResult<ScanStageOutput>
```

它做几件事：

1. 创建 `ModuleLoader`，调用 `fetch_modules(fetch_mode)` 拉取并解析所有模块。
2. 用 `HybridIndexVec` 存模块表——可在 `IndexVec` 与 `Map` 之间切换，为增量场景服务。
3. 用 rayon 并行处理（`par_iter()`），AST 克隆用 `clone_with_another_arena`。
4. 专门的 sourcemap 生成线程：通过 mpsc channel 把 sourcemap 生成放到 OS 线程，避免阻塞执行器。

最值得关注的是 **`ScanMode::Partial(changed_ids)`** —— 这是 HMR 增量扫描的基础。changed 模块从它原本的 resolution 重新 fetch，不重跑 `resolveId`（因为 resolveId 接收的是 specifier 而非 resolved id，对 id 再解析可能解析到别的模块）。删除的模块则 fetch 它的 importers，让还在引用它的模块报出错误。

### 阶段二：LinkStage —— 链接与分析

`LinkStage::link()` 是一个 29 步的固定流水线。可以归成六组：

1. **准备**：`sort_modules`
2. **形态与包装**：`determine_module_exports_kind`、`determine_safely_merge_cjs_ns`、`wrap_modules`
3. **副作用与绑定**：`determine_side_effects`、`bind_imports_and_exports`、`create_exports_for_ecma_modules`
4. **跨模块优化**：常量提升、循环变量排除、`cross_module_optimization`、常量分支裁剪
5. **Tree shaking**：`reference_needed_symbols` → `include_statements`（中间用 dominator 临时引用保护）
6. **校验与修补**：`patch_module_dependencies`

其中 `cross_module_optimization()` 做了常量内联与分支裁剪——这是 Rolldown 相对 Rollup 更强的一层优化。

### 阶段三：GenerateStage —— 分包与代码生成

`generate_stage/` 有 28 个文件，是三阶段里最复杂的：

| 文件 | 大小 | 职责 |
| --- | --- | --- |
| `code_splitting.rs` | 82KB | chunk 分配 |
| `compute_cross_chunk_links.rs` | 168KB | 跨 chunk 引用 |
| `order_wrapping.rs` | 83KB | 执行顺序与包装 |
| `chunk_optimizer.rs` | 105KB | chunk 优化 |
| `render_chunk_to_assets.rs` | 15KB | 渲染成产物 |

还内置了 HMR（`hmr/`）、懒编译、import defer 等实验特性，明显是为 Vite 的 dev 场景服务。

## 与 Oxc 的上下游关系

一句话分工：

```
Rolldown 负责「模块之间」：resolve / link / chunk / 跨模块优化
Oxc     负责「模块内部」：parse / semantic / transform / minify / codegen
```

Rolldown 的 scan stage 用 Oxc parser 得到 AST，link stage 的副作用分析与 tree shaking 依赖 AST 和符号信息，generate stage 用 Oxc minifier + codegen 输出。这个分工让两者各自专注，也解释了为什么 Vite 8 要同时推这两个项目。

## 与 Rollup 的关系

Rolldown 不是 Rollup 的 fork，而是**重新实现**：

- **相同**：API 兼容（rollup() / output / 插件 hook）、语义兼容（Tree Shaking 行为、chunk 生成）
- **不同**：Rust 实现、三阶段架构更清晰、内置跨模块常量优化、原生支持增量扫描与 HMR
- **融合**：Rollup 4 自己也换了 Rust parser（但仍是独立演进路线）

对应用开发者来说，最实际的影响是：**Vite 的 Rollup 风格插件大多能继续用**，但依赖 Rollup 内部行为的插件需要验证。

## 为什么这是 Vite 的自然演进

换内核有两条路：兼容 Webpack 或兼容 Rollup。Vite 选后者，原因是：

1. **插件体系延续**：Vite 插件基于 Rollup hook，Rolldown 兼容这些 hook，迁移成本最低。
2. **配置兼容层**：`nativeConfigCompat.ts` 把 `build.rollupOptions` 转成 `rolldownOptions`，大部分项目无感。
3. **dev 也能用**：Rolldown 从设计上支持增量扫描（`ScanMode::Partial`）与 Vite HMR，不像通用 bundler 那样只管生产。
4. **收益明确**：官方给出的构建提速是 10–30 倍，同时内存更省。

## 版本依据

- Rolldown **1.5.0**
- Oxc types **0.162.0**（强绑定）
- 源码：`crates/rolldown/src/stages/{scan_stage.rs, link_stage/mod.rs, generate_stage/}`

## 下一篇

- **RD1 · Rolldown 架构总览**（本文）
- **RD2 · Rolldown 源码细读**：scan / link / generate 三阶段的真实调用链、HybridIndexVec 与 29 步 link 流水线、跨 chunk 引用与代码生成
