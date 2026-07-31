# AI Vault 变更记录

## Phase 2 — Embedding 混合检索 + 语义自动连线 + Hook 归档

### 概述
在 Phase 1 倒排索引 / bigram 分词 / 统一检索路径之上，引入本地离线向量检索，实现「关键词 + 向量」双路召回 + RRF 融合；基于同一 embedding 基础设施生成语义自动连线；并增加会话收尾时的 Hook 式主动归档触发。embedding 推理完全本地离线运行，不依赖外部 API；新增依赖仅 `@xenova/transformers`（必选）与 `hnswlib-node`（可选，缺失时降级为纯 JS 线性扫描）。

### 依赖变更（package.json）
| 依赖 | 版本 | 类型 | 说明 |
|------|------|------|------|
| `@xenova/transformers` | `^2.17.2` | dependencies | Transformers.js，纯 JS + WASM，加载 BGE-small-zh-v1.5 |
| `hnswlib-node` | `^3.0.0` | optionalDependencies | 近似近邻索引；Windows 缺编译工具链时安装失败可忽略，运行时自动降级 |

> `express` / `sqlite3` 为 Phase 1 已有依赖，未改动。

---

### T1 · Embedding 基础设施（本地离线推理 + 向量存储）

**新增文件**
- [embedder.js](file:///d:/project/ai-vault/embedder.js) — 本地离线 embedding 推理模块
  - 模型懒加载（首次 embed / warmup 触发），状态机 `unavailable → loading → ready`
  - mean pooling + L2 归一化由 Transformers.js 内部完成
  - 加载失败（首次断网 / 磁盘满）永久降级，调用方回退到 Phase 1 纯关键词检索
- [vector-store.js](file:///d:/project/ai-vault/vector-store.js) — 向量存储与近邻检索
  - 优先 hnswlib-node；缺失时降级纯 JS 线性扫描（1000 笔记 × 4 chunk 线性扫描 TopK < 50ms）
  - 增量构建：按 contentHash 对比，只对新增/变更 chunk 重新 embed
  - 持久化走 Phase 1 `writeAtomic`（`vault_vectors.bin` + `vault_vectors.json`）

**修改文件**
- [server.js](file:///d:/project/ai-vault/server.js#L6-L8) — 引入 embedder / vectorStore；启动时后台预热 + 加载持久化向量
- [.gitignore](file:///d:/project/ai-vault/.gitignore#L10-L17) — 忽略 `vault_vectors.bin`、`vault_vectors.json`、`.cache/`

**验收要点**
- 首次启动联网下载模型到 `.cache/transformers/`，之后断网可用
- 模型不可用时 `embedder.getStatus().status === 'unavailable'`，检索自动降级为 keyword-only

---

### T2 · 混合检索（keyword + vector + RRF + 多信号重排）

**修改文件**
- [server.js](file:///d:/project/ai-vault/server.js#L363-L545) — 检索内核拆分为三模式
  - `retrieveKeywordMode` / `vectorRank` / `hybridRetrieve`
  - [RRF 融合](file:///d:/project/ai-vault/server.js#L393-L404)：`score += 1/(k + rank)`，k=60
  - [多信号重排](file:///d:/project/ai-vault/server.js#L416-L446)：时间衰减 + 图中心度 + 类型加权
  - 置信度归一化：取 Top-1 final 分映射到 0~1
- [server.js](file:///d:/project/ai-vault/server.js#L1031-L1037) — `/api/retrieve` 升级支持 `mode` 参数（keyword|vector|hybrid，默认 hybrid）
- [mcp-server.js](file:///d:/project/ai-vault/mcp-server.js#L86-L232) — `retrieve_evidence` 工具同步实现三模式（与 server 逻辑一致）

**验收要点**
- `mode=hybrid` 且向量可用时，trace 含「关键词召回 → 向量召回 → RRF融合 → 重排」
- `mode=vector` 向量不可用时返回 `vectorAvailable=false` 并附降级提示

---

### T3 · 三路检索 Benchmark + 评测集

**新增文件**
- [eval-queries.json](file:///d:/project/ai-vault/eval-queries.json) — 8 条评测查询，覆盖同义改写、跨语言、负向用例

**修改文件**
- [server.js](file:///d:/project/ai-vault/server.js#L1039-L1077) — `/api/benchmark`（单查询三模式）+ `/api/benchmark/suite`（一键跑完评测集）
- [public/index.html](file:///d:/project/ai-vault/public/index.html) — A/B 页升级为三路对比 Tab + suite 一键评测 + 向量/置信度/trace 可视化

**验收要点**
- `POST /api/benchmark {q, projectId, mode}` 返回 retrieval + proof + run
- `GET /api/benchmark/suite` 返回每条查询在三模式下的命中情况

---

### T4 · 语义自动连线（autoLinks + 三类边图谱）

**修改文件**
- [server.js](file:///d:/project/ai-vault/server.js#L145-L176) — `rebuildVectorsAndAutoLinks`：向量构建后为每篇笔记生成 autoLinks（相似度 > 0.72，排除已否决对）
- [server.js](file:///d:/project/ai-vault/server.js#L794-L880) — `buildGraph` 输出三类边：
  - `explicit`（人工 `[[链接]]`）
  - `semantic`（autoLinks 向量相似度 > 0.72）
  - `suggested`（关键词重叠 ≥ 4，降级方案）
  - 性能优化：`noteKeywords` 缓存，O(N²) 正则 → O(N) 集合操作
- [server.js](file:///d:/project/ai-vault/server.js#L1102-L1119) — `/api/autolinks/accept` / `/api/autolinks/reject` 接受/否决候选，否决对写入 `rejectedLinks`
- [mcp-server.js](file:///d:/project/ai-vault/mcp-server.js) — `save_memory` 触发 autoLinks 重算
- [public/index.html](file:///d:/project/ai-vault/public/index.html) — 编辑器 autoLinks 建议面板 + Live Map 语义边虚线渲染（explicit 实线 / semantic 虚线 / suggested 点线）

**验收要点**
- 向量就绪后笔记自动获得 `autoLinks` 字段
- Live Map 中三类边颜色/线型区分

---

### T5 · Hook 归档触发（会话事件缓冲 + propose_archive）

**新增数据文件**（自动生成，已加入 .gitignore）
- `vault_mcp_events.json` — MCP 工具调用事件缓冲（保留最近 200 条）
- `vault_archive_proposals.json` — 归档建议草稿队列（保留最近 50 条）

**修改文件**
- [server.js](file:///d:/project/ai-vault/server.js#L92-L118) — 事件记录：`recordRetrievalEvent` / `recordSaveMemoryEvent`
- [server.js](file:///d:/project/ai-vault/server.js#L1121-L1170) — `/api/archive/proposals`（列表）/ `/api/archive/accept`（转正式笔记）/ `/api/archive/reject`（丢弃）
- [server.js](file:///d:/project/ai-vault/server.js#L1365-L1420) — `maybeTriggerArchiveProposal`：30 秒轮询
  - 触发条件 1：距上次 retrieve 调用超过 10 分钟无新调用
  - 触发条件 2：retrieve 命中过但从未 save_memory
  - 配置模型时调用模型判断；未配置时降级规则匹配（决定/SOP/结论等关键词）
- [mcp-server.js](file:///d:/project/ai-vault/mcp-server.js) — 新增 `propose_archive` 工具：Agent 在任务收尾主动调用，写入草稿队列
- [public/index.html](file:///d:/project/ai-vault/public/index.html) — 概览页「归档建议草稿」收件箱对话框

**验收要点**
- 连续调用 `retrieve_evidence` 后不 `save_memory`，10 分钟后 `vault_archive_proposals.json` 出现草稿
- `propose_archive` 工具调用后草稿立即可见于前端收件箱

---

### Embedding 模型切换说明

默认模型 `Xenova/bge-small-zh-v1.5`（512 维，中文为主，约 100MB）。通过环境变量切换：

```bash
# 中文（默认）
set AI_VAULT_EMBED_MODEL=zh
npm start

# 英文为主
set AI_VAULT_EMBED_MODEL=en
npm start

# 指定任意 Xenova/ 兼容模型
set AI_VAULT_EMBED_MODEL=Xenova/bge-base-zh-v1.5
npm start

# 自定义缓存目录（默认 .cache/transformers）
set AI_VAULT_CACHE_DIR=D:\models\transformers
npm start
```

**切换注意事项**
1. 切换模型后**维度变化**，必须删除旧向量文件并重建：
   ```bash
   del vault_vectors.bin vault_vectors.json
   ```
   或调用 `POST /api/index/rebuild-vectors`（body: `{"force":true}`）。
2. 首次加载需联网下载模型到缓存目录；之后完全离线可用。
3. 模型加载失败时 `embedder.getStatus().status === 'unavailable'`，检索自动降级为 keyword-only，不影响 Phase 1 功能。
4. `hnswlib-node` 不可用时（如 Windows 无 VS C++ 工具链），自动降级纯 JS 线性扫描，功能等价仅性能略低。
5. **Windows 环境若报 `Cannot find module '../build/Release/sharp-win32-x64.node'`**（sharp 原生二进制未链接），执行一次：
   ```bash
   npm rebuild sharp
   ```
   sharp 是 `@xenova/transformers` 的图像处理依赖；rebuild 后文本 feature-extraction 正常加载，无需安装 VS C++ 工具链。

---

### 验收命令清单

```bash
# 1. 安装依赖（hnswlib-node 失败可忽略）
npm install

# 2. 启动服务（观察 token 打印、embedder 状态、vector backend）
npm start

# 3. 三路检索（替换 <TOKEN> 为控制台打印的 token）
curl -X POST http://localhost:3000/api/retrieve -H "Content-Type: application/json" -H "x-vault-token: <TOKEN>" -d "{\"q\":\"如何使用本地记忆\",\"mode\":\"hybrid\"}"

# 4. 单查询三模式 benchmark
curl -X POST http://localhost:3000/api/benchmark -H "Content-Type: application/json" -H "x-vault-token: <TOKEN>" -d "{\"q\":\"项目总览\",\"mode\":\"hybrid\"}"

# 5. 评测集一键跑完
curl -H "x-vault-token: <TOKEN>" http://localhost:3000/api/benchmark/suite

# 6. 向量状态
curl -H "x-vault-token: <TOKEN>" http://localhost:3000/api/index

# 7. 强制重建向量
curl -X POST -H "x-vault-token: <TOKEN>" -H "Content-Type: application/json" -d "{\"force\":true}" http://localhost:3000/api/index/rebuild-vectors

# 8. 归档建议列表
curl -H "x-vault-token: <TOKEN>" http://localhost:3000/api/archive/proposals
```

### 不回归保证
- Phase 1 全部功能保持：token 认证、原子写入、bigram 分词、index v2、confidence 阈值、统一检索路径
- 向量基础设施完全可选：模型未加载 / hnswlib 缺失时，自动降级到 Phase 1 纯关键词检索，行为与 Phase 1 一致
- `mode` 参数缺省时默认 `hybrid`，与原 `retrieveIndexedEvidence` 调用方兼容
