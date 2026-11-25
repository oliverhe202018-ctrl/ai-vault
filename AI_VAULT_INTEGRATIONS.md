# AI Vault integrations

## Codex

This repository includes `.codex/config.toml`. Restart Codex after opening this project, then use `/mcp` to confirm that `ai_vault` is connected. Its tools are shared by Codex CLI, the desktop app, and the IDE extension on the same host.

## Claude Code

The included `.mcp.json` is the project-level STDIO configuration. Start Claude Code from this project directory and approve the `ai-vault` server when Claude Code offers to connect it.

## Gemini CLI

Copy the `ai-vault` object in `.mcp.json` into the `mcpServers` section of Gemini CLI's settings file, then restart Gemini CLI.

## Shared workflow

1. Ask the agent to call `retrieve_evidence` before answering project-specific questions; use only its excerpts as durable project context.
2. Require citations to the returned note titles.
3. When a decision, SOP, project context, or research finding is confirmed, ask the agent to save it with `save_memory`.
4. Ask the agent to review `get_archive_queue` after substantial work to check notes with missing tags/categories/links (`/api/notes/issues`).
5. Local Codex, Trae CN / SOLO, Hermes Desktop, and Antigravity sessions are ingested incrementally via `bin/ai-vault-bridge.js` -> `POST /api/sync/bridge/ingest`; manual exports can still be placed in `session-inbox` (see `SESSION_SYNC.md`).

The MCP server runs only on your computer over STDIO. It does not expose your Vault to the network.
