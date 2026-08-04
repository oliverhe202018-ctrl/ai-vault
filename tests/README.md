# Test layout

All commands below are run from the repository root. Tests use temporary SQLite databases and clean them up on exit unless noted otherwise.

## Regression

- `node tests/regression/livemap-baseline.js` — static Live Map contract, renderer entry, collapse, rel_type, suggested-default, and inline-script checks. Set `LIVEMAP_URL` and `AI_VAULT_TOKEN` to include the formal API latency check.
- `node tests/regression/vector-task9-perf.js` — Task 9 vector rebuild/writeback scoping, semantic refresh scoping, background SQLite seeding, and Float32 BLOB restoration.
- `node tests/regression/audit-total.js` — `/api/audit` pagination total.
- `node tests/regression/entity-extract-dedup.js` — entity-extract job deduplication across repeated edits.
- `node tests/regression/gap-remediation.js` — archive trigger, job queue, handoff-related remediation; includes a 60-second idle-window check.
- `node tests/regression/mcp-stdio.js` — MCP JSON-RPC initialize/list/create/get handoff flow.
- `node tests/regression/mcp-bridge-errors.js` — MCP bridge JSON-RPC errors for 401, unreachable backend, non-2xx, and timeout; also verifies that successful empty results remain valid.
- `node tests/regression/onboarding-check.js` — onboarding 两件套检测：缺失项目只生成待确认 proposal，完整项目不生成 proposal，并验证规则草稿、背景大纲与 pin 状态。
- `node tests/regression/onboarding-api.js` — onboarding HTTP API 集成回归：项目状态、提案生成、完整项目无提案及确认不直接写入。
- `node tests/regression/suggested-top5.js` — suggested-edge Top-5 union using an isolated fixture and `includeSuggested=1`.

Additional regression:

- `node tests/regression/data-integrity.js` validates exact archive proposal create/accept/delete operations, fingerprint-deduplicated automatic creation, preservation beyond the 50-row pending view, 512-dimension embedding guards, and vector dual-write consistency after updating an existing chunk ID in an isolated SQLite database.
- `node tests/regression/vector-vec0-overwrite.js` specifically covers atomic sqlite-vec replacement for one changed chunk and multiple changed chunks from the same note.

Vector storage consistency means `chunks.embedding` and the `chunk_embeddings` vec0 table contain the same 512-dimension bytes for each `chunk_id`, with no missing or orphaned rows. Run both vector checks after every change involving chunks, embedding generation, vector writeback, or sqlite-vec integration so a dual-write regression cannot silently detach vec0 from the primary BLOB.

## Fixtures

- `node tests/fixtures/livemap-server.js` — starts an isolated Live Map server on port 3499 with four rel_type variants. Stop it with Ctrl+C; its temporary database is deleted on exit.

No script in this directory reads or writes the formal `vault.db` unless the optional `LIVEMAP_URL` check is explicitly enabled.
