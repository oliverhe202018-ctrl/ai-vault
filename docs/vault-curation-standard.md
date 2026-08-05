# AI Vault 入库标准与归档方法论设计

> 状态：设计评审稿，待用户审阅后决定实施优先级
> 日期：2026-08-06
> 范围：chunking 策略、笔记分层、入库去重、归并动作、新鲜度评估

---

## 1 现状审查：Chunking 实现

### 1.1 当前实现

AI Vault 的 chunking 逻辑集中在 `server.js` 的 `chunkNote(note)` 函数（第 393 行），由 `buildVaultIndex` 调用。核心逻辑如下：

```
String(note.content || '').split(/\n\s*\n/)   // 按空行分段
  → 每段 trim 后 filter(Boolean)
  → 提取首个 #{1,4} 标题作为 heading
  → 每段截断至 1800 字符
  → 生成 { id, heading, text, bytes, tokens }
```

关键参数：

| 维度 | 当前值 | 说明 |
|------|--------|------|
| 分割策略 | 按空行（`\n\s*\n`）分段 | 纯段落级，非语义级 |
| 单 chunk 上限 | 1800 字符（硬截断） | 不区分 token，截断后无续接 |
| 重叠比例 | 0% | 段落间无任何重叠窗口 |
| 内容类型区分 | 无 | 代码、文档、对话记录走同一套逻辑 |
| token 计数 | 仅用于 BM25 倒排索引 | `tokenize()` 不参与 chunk 切分决策 |

`chunkNote` 产出的 chunk 随后被写入 `chunks` 表（`store.js:123`），每个 chunk 关联 `note_id`、`project_id`、`heading`、`text`、`hash`、`seq`，以及独立的 `hit_count` 和 `last_hit_at`。向量嵌入存储在 `chunk_embeddings`（vec0 虚拟表，512 维）和 `chunks.embedding`（BLOB 冗余备份）。

### 1.2 与业界标准的差距

| 内容类型 | 业界建议 | 当前实现 | 差距 |
|----------|----------|----------|------|
| 通用文本 | 200-500 token，10-20% 重叠 | ~450 token（1800 字符估算），0% 重叠 | 大小接近，但无重叠导致跨段语义断裂 |
| 代码内容 | 100-200 token，15-25% 重叠，按函数/类边界切分 | 无区分，按空行切分 | 代码被空行任意割裂，函数体可能被截断 |
| 长叙事文本 | 500-1000 token，可接受较大 chunk | 1800 字符硬截断 | 接近合理，但截断点不可控（任意字符位置） |

核心问题不是 chunk 大小——1800 字符对通用文本已经够用——而是**缺少重叠和内容类型感知**。无重叠意味着：当一段论证跨越两个段落时，检索到任一单独 chunk 都无法还原完整语义。代码内容按空行切分更严重：JSON 对象、函数闭包、SQL 语句会被拦腰截断。

### 1.3 调整可行性评估

**可行性：高，风险可控。**

`chunkNote` 是唯一的 chunking 入口，被 `buildVaultIndex` 调用。修改该函数即可全局生效，无需改动 `chunks` 表结构（`text` 字段已能存储任意长度的 chunk 文本）。

需要处理的连锁影响：

1. **chunk ID 变化**：当前 chunk ID 格式为 `${note.id}:${index}`，改切分逻辑后 index 顺序会变，导致 `chunk_embeddings` 中的旧向量失效。需要全量重新嵌入（re-embed）。
2. **BM25 索引重建**：`buildVaultIndex` 的倒排索引依赖 chunk tokens，切分逻辑变更后需重建。
3. **回滚成本**：建议保留旧 `chunkNote` 作为 `chunkNoteLegacy`，通过环境变量切换，出问题时可快速回退。

建议的分类型切分策略：

```
function chunkNote(note) {
  const contentType = detectContentType(note);  // 'code' | 'narrative' | 'general'
  switch (contentType) {
    case 'code':
      return chunkByFunctionBoundary(note, { maxTokens: 200, overlapRatio: 0.20 });
    case 'narrative':
      return chunkByParagraphWithOverlap(note, { maxTokens: 800, overlapRatio: 0.10 });
    default:
      return chunkByParagraphWithOverlap(note, { maxTokens: 400, overlapRatio: 0.15 });
  }
}
```

`detectContentType` 可基于 `note.kind`（SOP 类含代码概率高）、`note.source`（文件扩展名）、内容启发式（代码块密度 ` ``` ` 出现频率）综合判断。

---

## 2 笔记分层标准设计

### 2.1 三层模型

借鉴 Zettelkasten 的 fleeting / literature / permanent 三层分类，适配 AI Vault 现有 `kind` 字段和 `pin` 机制：

| 层级 | 对应 Zettelkasten | 映射到现有 kind | pin 权限 | 检索优先级 | 核心定位 |
|------|-------------------|-----------------|----------|------------|----------|
| **fleeting** | Fleeting notes | `知识`（自动扫描生成） | 禁止 | 低（不作为主检索目标） | 原始快照、零散来源笔记，归并原料 |
| **literature** | Literature notes | `研究`、`知识`（人工创建带 source） | 禁止 | 中（可检索，标注"非最终结论"） | 单文件/单来源结构化摘录 |
| **permanent** | Permanent notes | `项目背景`（pin=1）、`SOP`、`决策` | 允许 | 高（核心检索目标） | 汇总提炼后的核心结论 |

设计要点：

- **pin 权限收窄**：当前任何笔记都可以 pin。设计建议 pin 仅对 permanent 层开放，fleeting 和 literature 的 pin 操作被拒绝或提示"请先提升为 permanent 层"。
- **fleeting 不参与主检索**：在 `retrieve_evidence` 的检索流程中，fleeting 层笔记默认不返回（或降权至最低），除非用户显式指定 `include_fleeting=true`。这样避免原始碎片笔记污染检索结果。
- **literature 标注"非最终结论"**：检索结果中 literature 层笔记附带 `[摘录]` 标记，提示使用者这是来源材料而非最终结论。

### 2.2 kind_tier 字段设计

在 `notes` 表新增 `kind_tier` 字段：

```sql
ALTER TABLE notes ADD COLUMN kind_tier TEXT DEFAULT 'literature';
-- 取值：'fleeting' | 'literature' | 'permanent'
```

**为什么不复用 kind 字段？** `kind` 表达的是内容语义类型（决策/SOP/研究/知识/项目背景），`kind_tier` 表达的是笔记在知识管理流程中的层级。两者正交：一条 `kind='研究'` 的笔记可能是 fleeting（自动抓取的研究片段）也可能是 literature（人工整理的研究摘录）。拆分后可以独立演进，不会因为调整 tier 分类而破坏 kind 的语义。

**默认值选择 `'literature'`**：存量笔记中人工创建的占多数，默认 literature 比默认 fleeting 更安全——fleeting 笔记会被检索降权，误判代价更高。

### 2.3 存量笔记迁移评估

六个项目的笔记迁移规则（基于 `kind` + `pin` + `source` + 标题前缀推断）：

| 条件 | 迁移到 | 依据 |
|------|--------|------|
| `kind IN ('SOP','决策')` | permanent | SOP 和决策本质上是提炼后的结论 |
| `kind='项目背景' AND pin=1` | permanent | 已 pin 的核心背景笔记 |
| `kind='项目背景' AND pin=0` | literature | 未 pin 的项目背景可能是待确认草稿 |
| `kind='研究' AND source 含文件路径` | literature | 带来源的研究摘录 |
| `kind='研究' AND source 为 'auto-*' 或空` | fleeting | 自动生成的研究片段 |
| `kind='知识' AND source 以 'auto-' 开头` | fleeting | 自动扫描生成的零散笔记 |
| `kind='知识' AND source 为手动来源` | literature | 人工创建的知识笔记 |
| 标题以 `[项目背景-核心]` 开头 | permanent | onboarding 两件套中的核心背景笔记 |

迁移脚本设计要点：

1. **只写 kind_tier，不改 kind**：保持 kind 语义不变，新增字段独立赋值。
2. **分项目执行**：先对六个项目分别执行 `SELECT` 预览迁移分布，确认无异常后再批量 `UPDATE`。
3. **回滚方案**：`UPDATE notes SET kind_tier = 'literature'` 即可全部回退到默认值。
4. **验证查询**：迁移后按项目统计三层分布，确认 permanent 数量合理（预期每个项目 3-8 条，不超过 15 条）。

### 2.4 Schema 改动影响范围

| 改动 | 影响文件 | 影响程度 |
|------|----------|----------|
| `notes` 表加 `kind_tier` 列 | `store.js`（schema 初始化 + migration） | 低：`ALTER TABLE ADD COLUMN`，向后兼容 |
| `saveChunkEmbedding` / `replaceChunks` | 无需改动 | 不涉及 kind_tier |
| `server.js` 检索逻辑 | `retrieve_evidence` 路由需加 tier 过滤 | 中：需在 SQL 查询中加 `kind_tier` 条件 |
| `mcp-server.js` | `save_memory` 需接受 `kind_tier` 参数 | 低：可选参数，默认值兜底 |
| `onboarding.js` | 核心背景笔记创建时设 `kind_tier='permanent'` | 低：单点修改 |
| `low-value-scan.js` | 扫描条件加 `kind_tier != 'permanent'` | 低：SQL WHERE 补充条件 |

总体评估：**低风险**。`kind_tier` 是纯增量字段，不修改现有字段语义，不影响现有查询行为（默认值使存量笔记行为不变）。唯一需要警惕的是检索过滤——如果 fleeting 降权过激，可能导致部分有用笔记被埋没，建议初期只做标注不降权，观察一段时间后再启用过滤。

---

## 3 入库前置校验设计

### 3.1 问题

当前 `save_memory` 和 `POST /api/notes/batch` 写入新笔记时，不做任何相似度检查。同一个项目内可以无限堆积同主题的碎片笔记，例如"数据库迁移决策"可能出现 5 条内容高度重叠的 `kind='决策'` 笔记，每条都是某个时间点的局部快照。

### 3.2 设计方案

在 `save_memory` 写入前插入一个校验步骤（**仅对 `kind_tier='permanent'` 的笔记触发**，fleeting 和 literature 允许重复，因为它们本就是原料层）：

```
save_memory(project_id, title, content, kind, kind_tier)
  → if kind_tier == 'permanent':
      → embed(title + content 前N段)
      → vector_search(project_id, embedding, filter: kind_tier='permanent', top_k=1)
      → if max_similarity >= THRESHOLD:
          → return { action: 'suggest_update', existing_note_id, existing_title, similarity }
          → 不自动写入，等待调用方决策
      → else:
          → 正常写入
```

### 3.3 阈值与交互流程

| 参数 | 建议值 | 调整理由 |
|------|--------|----------|
| 相似度阈值 | 0.85（cosine） | 0.90 太严（同主题不同角度会被拦截），0.80 太松（不同子主题可能误判） |
| 校验范围 | 同 project_id 下的 permanent 笔记 | 跨项目不校验，项目隔离原则 |
| 触发条件 | `kind_tier='permanent'` 且非 `propose_archive`（草稿提案不触发） | 避免阻塞待确认流程 |
| 返回方式 | 不自动拦截写入，返回 `warning` 字段 + `existing_note` 信息 | Agent 可基于 warning 自行决定是更新还是新建 |

交互流程设计（两种模式）：

**模式 A：Agent 自动模式（save_memory 调用）**

```
save_memory → 检测到相似 permanent 笔记（similarity=0.88）
  → 返回 { warning: "检测到高度相似笔记 [数据库迁移决策]，建议更新而非新建",
           existing_note_id: "note-xxx",
           similarity: 0.88,
           pending_content: "（已缓存待写入内容）" }
  → Agent 收到 warning，选择：
    a) 调 update_note(existing_note_id, new_content) 追加更新
    b) 调 save_memory(..., force=true) 强制新建
```

**模式 B：人工模式（Web UI / Discord）**

在笔记编辑界面提交时，前端先调 `POST /api/notes/check-similarity`，返回相似笔记列表。用户看到提示后选择"更新现有"或"仍然新建"。

### 3.4 性能考量

向量检索走 `chunk_embeddings` vec0 表，单次查询在千级 chunk 规模下延迟 < 10ms。校验步骤只对 permanent 层触发，预计每次写入增加 < 15ms 延迟，可接受。如果未来笔记量增长到万级，可考虑为 permanent 层单独维护一个向量索引子集。

---

## 4 归并动作设计

### 4.1 现状确认

`low-value-scan.js` 第 50 行的 proposal summary 文本明确写了三个选项："archive 归档、保留、或合并到某条 pin 核心背景笔记"。但代码中**没有任何合并逻辑的实现**——`createLowValueProposals` 只是把候选列表写入 archive proposal 的 `summary` 文本，不提供任何结构化的合并操作。合并动作当前是一个**纯占位**。

### 4.2 归并流程设计

归并不是简单的文本拼接。设计目标：把 fleeting/literature 笔记的内容**摘要后追加**到 permanent 笔记的指定章节，保留来源可追溯。

```
mergeNote({ source_note_id, target_note_id, section_heading })
  → 读取 source 笔记全文
  → 生成结构化摘要（标题 + 核心结论 + 关键数据点，≤ 200 字）
  → 读取 target 笔记内容
  → 定位 section_heading 对应的章节（默认追加到 "## 补充记录"）
  → 在该章节末尾追加：
      ### [来源] {source_note.title}
      > 来源：{source_note.source} | 归并时间：{timestamp} | 原始 ID：{source_note_id}

      {摘要内容}
  → 更新 target 笔记的 content 和 updated_at
  → 将 source 笔记标记为 archived（或 kind_tier 降为 fleeting + 添加 merged_to 字段）
```

### 4.3 章节定位策略

permanent 笔记（尤其是 `[项目背景-核心]` 笔记）通常有固定章节结构。归并时按以下优先级定位追加位置：

1. 用户指定的 `section_heading`（如果提供了）
2. source 笔记的 `kind` 对应的默认章节：
   - `kind='决策'` → `## 架构约束与关键决策`
   - `kind='研究'` → `## 已有 Vault 资料汇总`
   - `kind='SOP'` → `## 当前状态、风险与下一步`
   - 其他 → `## 补充记录`
3. 如果目标章节不存在，在笔记末尾创建该章节

### 4.4 归并后的来源追踪

在 `notes` 表新增 `merged_to` 字段（可选，低优先级）：

```sql
ALTER TABLE notes ADD COLUMN merged_to TEXT;
-- 记录被归并到的目标 note_id，便于审计和回溯
```

归并完成后，source 笔记不被删除，而是：
- `pin` 设为 0
- `kind_tier` 设为 `fleeting`（降级，不再参与主检索）
- `merged_to` 设为 target note_id
- content 末尾追加 `> [已归并到 {target_title}，时间 {timestamp}]`

这样保留了原始内容完整性，审计时可追溯归并路径，必要时可以撤销归并。

### 4.5 与低价值扫描的集成

当前低价值扫描的 proposal 只提供文本提示。设计建议在 archive proposal 的数据结构中增加 `merge_options` 字段：

```json
{
  "merge_options": {
    "candidates": [
      { "note_id": "xxx", "title": "...", "suggested_target": "note-yyy", "suggested_section": "## 架构约束与关键决策" }
    ]
  }
}
```

`suggested_target` 的推荐逻辑：在该候选笔记的 project_id 下，找到标题关键词最匹配的 permanent 笔记。匹配度通过 BM25 关键词重叠计算（不需要向量检索，关键词匹配即可，因为同一项目内 permanent 笔记数量少）。

---

## 5 笔记新鲜度评估

### 5.1 现状

`notes` 表已有两个时间相关字段，但都没有被用于新鲜度判断：

| 字段 | 含义 | 当前用途 |
|------|------|----------|
| `updated_at` | 内容最后修改时间 | 用于排序（`idx_notes_updated`）和指纹计算 |
| `last_hit_at` | 最后被检索命中时间 | 记录在 `recordRetrievalHits` 中，但不参与任何决策 |
| `created_at` | 创建时间 | 用于低价值扫描的 `cutoff` 判断 |

关键缺口：**没有任何逻辑检查 permanent 笔记是否过时**。一条项目架构背景笔记可能 hit_count=50（经常被检索），但内容停留在 3 个月前的架构状态，已经与当前代码严重脱节。

### 5.2 设计方案

新增"新鲜度"评估维度，集成到两个现有机制中：

**集成点 1：低价值扫描扩展**

当前扫描条件：`created_at < cutoff AND hit_count <= maxHitCount AND pin=0`

扩展为两个独立扫描维度：

| 扫描维度 | 条件 | 适用层 | 动作 |
|----------|------|--------|------|
| 低价值扫描（现有） | `created_at < cutoff AND hit_count <= maxHitCount AND pin=0` | fleeting / literature | archive / 保留 / 归并 |
| **新鲜度扫描（新增）** | `kind_tier='permanent' AND updated_at < freshness_cutoff` | permanent | 提示复核 |

`freshness_cutoff` 默认 90 天（可通过环境变量 `AI_VAULT_FRESHNESS_DAYS` 配置）。

**集成点 2：onboarding 检测扩展**

在 `inspectProjectOnboarding` 中增加核心背景笔记的新鲜度检查：

```
if (coreNote.updatedAt < freshnessCutoff) {
  status.missingItems.push('核心背景笔记超过 90 天未更新，可能内容已过时');
}
```

### 5.3 "被检索"与"被更新"的区分

设计中明确区分两个时间戳的语义：

| 时间戳 | 字段 | 含义 | 新鲜度判定角色 |
|--------|------|------|----------------|
| 最后检索时间 | `last_hit_at` | 笔记最后一次被 `retrieve_evidence` 返回 | 辅助指标：高 hit_count + 旧 updated_at = 高风险过时 |
| 最后更新时间 | `updated_at` | 笔记内容最后一次被修改 | 主指标：直接决定新鲜度 |

判定逻辑：

- `updated_at > freshness_cutoff` → 新鲜，无需动作
- `updated_at <= freshness_cutoff AND last_hit_at > updated_at` → **被频繁检索但内容过时**，高优先级复核（说明大家还在用这条笔记，但内容可能已脱节）
- `updated_at <= freshness_cutoff AND (last_hit_at IS NULL OR last_hit_at <= updated_at)` → 过时且无人检索，低优先级（可考虑归档或刷新）

### 5.4 特殊处理：项目架构类背景笔记

标题以 `[项目背景-核心]` 开头的 permanent 笔记需要更严格的新鲜度要求。这类笔记是 onboarding 两件套的核心，如果内容过时会误导所有新接入的 Agent。

建议对这类笔记的 `freshness_cutoff` 缩短至 60 天，并在 onboarding 检查中显式提示：

```
核心背景笔记 [项目背景-核心] XXX 项目架构与决策全景
最后更新：2026-05-01（97 天前）
最后检索：2026-08-05（1 天前）
状态：⚠ 内容可能过时——该笔记被高频检索但已超过 60 天未更新，请核实当前架构状态是否与笔记描述一致。
```

---

## 6 实施优先级建议

按风险和收益排序，供审阅参考：

| 优先级 | 模块 | 预期收益 | 实施风险 | 建议时机 |
|--------|------|----------|----------|----------|
| P0 | kind_tier 字段 + 存量迁移 | 为后续所有模块提供分层基础 | 低（纯增量字段） | 第一步，其他模块依赖此字段 |
| P1 | 归并动作实现 | 补全低价值扫描的占位功能 | 低（新增函数，不改现有逻辑） | kind_tier 完成后 |
| P1 | 新鲜度扫描 | 识别过时的 permanent 笔记 | 低（扩展扫描条件） | 可与归并并行 |
| P2 | 入库前置校验 | 防止同主题碎片堆积 | 中（需调阈值调优） | 在 kind_tier 和 permanent 数量稳定后 |
| P3 | chunking 分类型优化 | 提升检索精度 | 中高（需全量 re-embed） | 最后实施，影响面最大 |

---

## 附录 A：涉及文件清单

| 文件 | 涉及改动 |
|------|----------|
| `store.js` | notes 表加 `kind_tier`、`merged_to` 列；migration 逻辑 |
| `server.js` | `chunkNote` 分类型优化；检索路由加 tier 过滤 |
| `mcp-server.js` | `save_memory` 接受 `kind_tier` 参数；入库前置校验 |
| `low-value-scan.js` | 新增新鲜度扫描维度；归并选项结构化 |
| `onboarding.js` | 核心背景笔记新鲜度检查 |
| `onboarding.js` | 新建笔记时默认设 `kind_tier` |

## 附录 B：业界参考对照

| 来源 | 核心思路 | AI Vault 采纳方式 |
|------|----------|-------------------|
| Mem0 | 蒸馏优先：原始对话先蒸馏为事实，再写入记忆 | permanent 层只接受提炼后结论，fleeting 层作为蒸馏原料 |
| Zep | 历史优先 + 时间图谱：按时间序列组织事实，自动提取实体关系 | 新鲜度维度区分"被检索"和"被更新"时间戳；实体提取 jobs 已有 |
| Zettelkasten | fleeting / literature / permanent 三层 | kind_tier 三层映射，pin 权限收窄到 permanent |
| RAG chunking | 按内容类型分层切分 | chunkNote 分类型策略（代码 / 叙事 / 通用） |
