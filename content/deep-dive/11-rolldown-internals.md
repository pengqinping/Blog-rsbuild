---
title: 11 · Rolldown 源码细读：scan、link 与 generate 三阶段
slug: 11-rolldown-internals
num: "RD2"
order: 33
summary: 沿真实源码走完 Rolldown 的三阶段：ScanStage 的 ModuleLoader 与增量扫描、LinkStage 的 29 步流水线与 tree shaking、GenerateStage 的分包与跨 chunk 链接。
digest: 这一篇直接读 Rolldown 1.5.0 的源码。ScanStage 如何用 HybridIndexVec 和 sourcemap 线程支撑并发与增量？LinkStage 的 29 步为什么顺序是硬约束？GenerateStage 的 code_splitting 与 compute_cross_chunk_links 到底在算什么？全部对照 crates/rolldown/src/stages 下的真实代码。
group: bundler
---

# 11 · Rolldown 源码细读：scan、link 与 generate 三阶段

## 一、ScanStage：模块图的建立

### 核心结构

```rust
pub struct ScanStage {
    options: SharedOptions,
    plugin_driver: SharedPluginDriver,
    fs: Fs,
    resolver: SharedResolver,
    persistent_cache: Option<SharedPersistentScanCache>,
}
```

`scan()` 是入口。它先把扫描模式归一化，然后创建 loader：

```rust
let fetch_mode = match mode {
    ScanMode::Full => ScanMode::Full,
    ScanMode::Partial(changed_ids) => {
        let resolved_ids = changed_resolved_ids(&changed_ids, cache);
        // ...
        ScanMode::Partial(resolved_ids)
    }
};

let mut module_loader = ModuleLoader::new(
    self.fs.clone(), Arc::clone(&self.options), Arc::clone(&self.resolver),
    Arc::clone(&self.plugin_driver), cache, fetch_mode.is_full(), tx_clone, cache_session.clone(),
)?;

self.plugin_driver.build_start(&self.options).await?;
let fetch_result = module_loader.fetch_modules(fetch_mode).await;
```

顺序很重要：`buildStart` hook 在 `fetch_modules` 之前调用，而且 file_emitter 在 fetch 前后分别设置/清除了 `context_load_modules_tx`——支持在 `buildStart` 里用 `emitFile({ type: 'chunk' })`。

### 输出结构

```rust
pub struct NormalizedScanStageOutput {
    pub module_table: ModuleTable,
    pub index_ecma_ast: IndexEcmaAst,
    pub stmt_infos: IndexStmtInfos,
    pub entry_points: Vec<EntryPoint>,
    pub symbol_ref_db: SymbolRefDb,
    pub runtime: RuntimeModuleBrief,
    pub warnings: Vec<BuildDiagnostic>,
    // ...
    pub tla_module_count: usize,
    pub tla_keyword_span_map: FxHashMap<ModuleIdx, Span>,
}
```

几个要点：

- **AST 与模块表分离**：`index_ecma_ast` 是并行于 `module_table` 的表，外部模块用占位。
- **stmt_infos 独立成表**：语句级信息从 `EcmaView` 里抽出来，直接送进 LinkStage.stmt_infos——数据布局为后续分析优化。
- **TLA 信息**：记录 top-level await 的模块数与 span 位置，供后续处理。

### HybridIndexVec：为增量而设计

`ScanStageOutput` 里的容器是 `HybridIndexVec`，而归一化后变成 `IndexVec`：

```rust
// TryFrom 里的转换
let module_table = match value.module_table {
    HybridIndexVec::IndexVec(modules) => ModuleTable { modules },
    HybridIndexVec::Map(_) => return Err("module_table must be normalized to IndexVec first"),
};
```

这是增量场景的关键：全量构建用密集的 IndexVec（访问最快），增量/部分扫描时用 Map（模块 ID 稀疏），最后归一化成 IndexVec 进入 link stage。`make_copy()` 还能为快照克隆模块表，AST 用 `clone_with_another_arena`。

### sourcemap 生成线程

```rust
fn create_sourcemap_channel(&self) -> SourcemapChannel {
    if !rolldown_utils::futures::can_spawn_os_threads() {
        return (None, None);
    }
    if self.options.is_sourcemap_enabled() {
        let (tx, rx) = std::sync::mpsc::channel();
        let handler = thread::spawn(move || {
            while let Ok(msg) = rx.recv() {
                match msg {
                    SourceMapGenMsg::MagicString(pending) => { pending.get(); }
                    SourceMapGenMsg::Terminate => { break; }
                }
            }
        });
        (Some(tx), Some(handler))
    } else {
        (None, None)
    }
}
```

注释解释了为什么用 OS 线程而不是 `spawn_blocking`：

> a drainer that took this consumer inline would block in rx.recv() forever, leaving the module tasks that feed the channel unpolled -> deadlock.

这是一个很实在的并发设计细节——把 sourcemap 生成从关键路径移走，同时避开执行器饥饿导致的死锁。

### 增量扫描：changed_resolved_ids

`ScanMode::Partial` 的处理很精细：

- 变更的普通模块：从它原始的 `originative_resolved_id` 重新 fetch，**不重跑 resolveId**（注释解释：resolveId 接收 specifier，对 resolved id 再解析可能解析到虚拟模块等别处）。
- 变更的外部模块：不 fetch，只标记为 Invalidated，下次解析它的 id 时重新确定类型。
- 删除的模块：不 fetch，改为 fetch 它的 importers（这样还在引用它的模块会报出文件缺失）。

这套逻辑是 HMR 正确性的基础。

## 二、LinkStage：29 步流水线

### 主流程

```rust
pub fn link(mut self) -> (LinkStageOutput, IndexEcmaAst, UsedSymbolRefsBuilder) {
    self.sort_modules();

    if self.options.experimental.is_import_defer_enabled() {
        self.mark_tla_before_tree_shaking();
    }

    self.determine_module_exports_kind();
    self.determine_safely_merge_cjs_ns();
    let (deferred_esm_targets, dominated_modules) = self.wrap_modules();
    self.generate_lazy_export();
    self.create_deferred_namespaces(&deferred_esm_targets);
    self.normalize_dynamic_cjs_star_reexports();
    self.determine_side_effects();
    self.bind_imports_and_exports();
    self.create_exports_for_ecma_modules();
    self.promote_deferred_write_constants();
    self.exclude_cyclic_vars_from_inline_const();

    let unreachable = self.cross_module_optimization();

    self.exclude_jsx_element_names_from_inline_const();
    self.refine_stmt_side_effects_with_imported_constants();
    self.recompute_analyzed_side_effects();

    if self.options.experimental.is_import_defer_enabled() {
        self.reference_deferred_completions();
    }

    self.reference_needed_symbols();
    self.prune_constant_branches();
    self.drop_fetched_lazy_routes();

    let dominator_refs = self.reference_tracked_dominators(&dominated_modules);
    self.include_statements(&unreachable);
    self.unreference_tracked_dominators(dominator_refs);

    // ...
    self.patch_module_dependencies();

    (LinkStageOutput { /* ... */ }, self.ast_table, self.used_symbol_refs_builder)
}
```

### 为什么顺序是硬约束

源码里有一条关键注释：

> The passes above only relax statement flags. Module verdicts must follow before `reference_needed_symbols` derives import flags from them.

意思是：前面若干 pass 只会**放松**（relax）语句的副作用标记，所以模块级副作用结论必须在 `reference_needed_symbols` 之前重算——后者要根据模块副作用推导 import 标记。顺序反了，tree shaking 就会出错。

### tree shaking 的 dominator 技巧

```rust
let dominator_refs = self.reference_tracked_dominators(&dominated_modules);
self.include_statements(&unreachable);
self.unreference_tracked_dominators(dominator_refs);
```

`wrap_modules()` 返回的 `dominated_modules` 在 tree shaking 期间被临时"引用保护"，分析结束后取消。这是为了避免某些模块在 include 分析中被过早判定为不可达——它们是包装关系的附属产物，需要借 dominator 的引用存活到分析结束。

### 常量优化

- `promote_deferred_write_constants()`：提升延迟写入的常量，让它们能参与内联和分支裁剪。
- `exclude_cyclic_vars_from_inline_const()`：排除循环依赖中的变量，避免内联破坏执行顺序。
- `cross_module_optimization()`：跨模块优化，返回不可达的 import expression 节点 ID。
- `prune_constant_branches()`：裁剪恒真/恒假的分支。

这些 pass 是 Rolldown 相比 Rollup 更强的一层，因为它在 Rust 侧有全局符号表（`SymbolRefDb`），能安全地做跨模块推断。

### 输出

`LinkStageOutput` 字段非常多，包括 `module_table`、`sorted_modules`、`metas`（LinkingMetadataVec）、`symbol_db`、`stmt_infos`、`used_external_symbols`、`global_constant_symbol_map`、`normal_symbol_exports_chain_map` 等。这些是 generate stage 的输入。

## 三、GenerateStage：分包与代码生成

### 目录构成

`generate_stage/` 有 28 个文件，几个重要的：

| 文件 | 大小 | 作用 |
| --- | --- | --- |
| `code_splitting.rs` | 82KB | chunk 分配算法 |
| `compute_cross_chunk_links.rs` | 168KB | 跨 chunk 引用计算 |
| `order_wrapping.rs` | 83KB | 模块执行顺序与包装 |
| `chunk_optimizer.rs` | 105KB | chunk 级优化 |
| `manual_code_splitting.rs` | 42KB | 手动分包（manualChunks） |
| `render_chunk_to_assets.rs` | 15KB | 最终渲染 |
| `minify_chunks.rs` | 8KB | chunk 压缩 |

这些文件大小本身说明了一件事：**代码生成阶段的复杂度远高于前两阶段**。分包、跨 chunk 引用、执行顺序，这些正是 bundler 最硬的部分。

### 它负责什么

1. **Code splitting**：根据入口、动态 import、共享依赖决定 chunk 划分。
2. **跨 chunk 链接**：计算 chunk 之间如何互相引用导出的符号（import/export 渲染）。
3. **执行顺序**：wrap 模块，保证 ESM/CJS 混合场景下的正确执行顺序。
4. **facade 处理**：entry facade、dynamic entry namespace。
5. **hash 与文件名**：内容 hash、占位符替换。
6. **渲染**：调用 Oxc codegen 输出最终代码与 sourcemap。

### 与 Vite 的关系

generate stage 里有一批 Vite 专属逻辑：HMR、lazy compilation、import defer、dynamic import 优化。这说明 Rolldown 不只是「Rollup 的 Rust 版」，它把 Vite dev server 需要的能力直接做进了内核。

## 四、把三阶段连起来

```
┌──────────────────────────────────────────────┐
│ ScanStage                                     │
│  ModuleLoader.fetch_modules()                  │
│  → Oxc parse → AST + ModuleRecord              │
│  → ModuleTable / IndexEcmaAst / stmt_infos     │
│  [HybridIndexVec, rayon, sourcemap thread]     │
└───────────────────┬────────────────────────────┘
                    ▼
┌──────────────────────────────────────────────┐
│ LinkStage（29 步）                            │
│  sort → exports kind → wrap → side effects   │
│  → bind imports/exports → const optimize      │
│  → reference → include_statements (shaking)   │
│  → patch dependencies                         │
└───────────────────┬────────────────────────────┘
                    ▼
┌──────────────────────────────────────────────┐
│ GenerateStage                                 │
│  code_splitting → cross_chunk_links           │
│  → order_wrapping → minify → render_chunk     │
│  → Oxc codegen → assets + sourcemap           │
└──────────────────────────────────────────────┘
```

## 五、与 Rollup 源码的对照

读 Rolldown 时，最好带着 Rollup 的对照视角：

| 概念 | Rollup（JS） | Rolldown（Rust） |
| --- | --- | --- |
| 模块加载 | `ModuleLoader.fetchModule()` | `ModuleLoader.fetch_modules()`（批量、并发） |
| 模块图 | `Graph.modules` | `ModuleTable` + `HybridIndexVec` |
| Tree Shaking | `Graph.includeStatements()` 多 pass | `include_statements()` 单主 pass + 前置分析 |
| Chunk 分配 | `getChunkAssignments()`（BigInt 位掩码） | `code_splitting.rs`（82KB 算法） |
| AST | Rollup 节点类 + magic-string | Oxc AST + arena |
| 插件 hook | PluginDriver（JS 对象） | rolldown_plugin（Rust trait + NAPI） |

两者语义目标一致，但实现路径完全不同：Rollup 受限于 JS 单线程，用巧妙的算法补偿；Rolldown 用 Rust 的并发与数据布局，把复杂度放在编译期结构里。

## 版本与源码依据

- Rolldown **1.5.0**
- 关键源码：`crates/rolldown/src/stages/scan_stage.rs`、`link_stage/mod.rs`、`generate_stage/`
- 模块加载：`crates/rolldown/src/module_loader/`

## 本系列

- **RD1 · Rolldown 架构总览**
- **RD2 · Rolldown 源码细读**（本文）
