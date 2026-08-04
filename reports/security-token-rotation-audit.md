# AI Vault Token Rotation Audit

This file records credential-rotation events without storing plaintext tokens.

## 2026-08-04 MCP token rotation

- Completed at: `2026-08-04T12:49:19+08:00`
- Operator: Codex, acting with explicit user approval
- Reason: credential treated as potentially exposed during diagnostics, including a bare terminal launch and local tool output
- Affected integration: AI Vault MCP for Trae CN and Codex
- Previous token ID: `tok-1785536796161`
- Additional exposed repository MCP token ID: `tok-1785694581632`
- Replacement token ID: `tok-1785818751548`
- Replacement scope: `write`
- Rotation method:
  1. Created the replacement token while leaving the previous token active.
  2. Updated the Trae CN, Codex, and repository `.mcp.json` MCP environment configurations.
  3. Restarted Trae CN and the Codex-owned MCP child processes.
  4. Verified `list_projects` and `search_vault` through both configurations.
  5. Revoked both exposed previous tokens with exact `UPDATE` operations by token ID; the database records were retained.
- Verification:
  - Before rotation, Trae configuration returned all 7 registered projects.
  - Before revocation, both updated configurations returned all 7 projects and a successful Vault search.
  - After revocation, both updated configurations again returned all 7 projects and a successful Vault search.
  - Direct authentication probe: previous token returned HTTP 401; replacement token returned HTTP 200.
  - The additional repository MCP token was detected as a distinct active credential, migrated to the replacement token, verified against all 7 projects, and then returned HTTP 401 after revocation.
- Secret handling: no plaintext token is stored in this audit record.

### Repository hygiene follow-up

- `.mcp.json` was tracked and was not covered by `.gitignore`.
- Git history contains two `.mcp.json` revisions:
  - The initial revision did not contain a non-placeholder token.
  - Commit `d5fe76ec4089b5b1ae61e182032b6d70380e8250` contained the additional exposed repository MCP token identified above.
- The committed credential is revoked. History rewriting was not performed because it is destructive to shared history and requires separate approval.
- Added `.mcp.json` to `.gitignore`.
- Added `.mcp.json.example` with a token placeholder.
- Removed `.mcp.json` from the Git index with `git rm --cached`; the local configuration remains present and valid.
- Removed the revoked token literal from integration templates and setup/autostart scripts. Setup scripts now receive credentials from an explicit parameter or environment variable and do not print credential values.
- Final source scan: 57 version-controlled or candidate files checked; zero Vault plaintext-token matches, zero known credential-prefix matches, and zero non-placeholder credential literals.
