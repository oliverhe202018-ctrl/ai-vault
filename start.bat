@echo off
cd /d "%~dp0"
if defined AI_VAULT_NODE (
    "%AI_VAULT_NODE%" server.js
) else (
    node server.js
)
pause
