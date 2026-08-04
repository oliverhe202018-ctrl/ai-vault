"""OpenWebUI Phase A caller contract checks."""
import importlib.util
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location(
    "openwebui_ai_vault", ROOT / "integrations" / "openwebui_ai_vault.py"
)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)

tools = module.Tools()
tools.valves["VAULT_PROJECT"] = "openwebui-project"
captured = []


def fake_get(path, query=None):
    captured.append(("GET", path, query))
    return {"found": False, "confidence": 0, "excerpts": []}


def fake_post(path, body):
    captured.append(("POST", path, body))
    return {"note": {"id": "ow-note", "title": body["title"]}}


tools._get = fake_get
tools._post = fake_post
tools.search_vault("query")
tools.save_memory("title", "知识", "content")

retrieve = next(item for item in captured if item[1] == "/api/retrieve")
save = next(item for item in captured if item[1] == "/api/notes")
assert retrieve[2]["project"] == "openwebui-project"
assert save[2]["projectId"] == "openwebui-project"

tools.valves["VAULT_PROJECT"] = ""
try:
    tools.search_vault("query")
except ValueError as error:
    assert "explicit project_id" in str(error)
else:
    raise AssertionError("OpenWebUI accepted a missing project")

print("PASS OpenWebUI explicit project caller contract")
