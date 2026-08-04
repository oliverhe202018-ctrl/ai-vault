"""
[P3-T5] Open WebUI Function — AI Vault 桥接
================================================
在 Open WebUI 中调用远程 AI Vault 的 retrieve 与 save 能力，让对话直接检索
个人知识库 / 写回记忆，无需切换窗口。

安装：
  1. 进入 Open WebUI → Workspace → Functions → New Function
  2. 粘贴本文件全部内容并保存为 `AI Vault Bridge`
  3. 在 Function 设置中配置以下变量（Open WebUI 会自动暴露为环境变量）：
       VAULT_URL      例：http://localhost:3000 或 https://vault.example.com
       VAULT_TOKEN    write/admin scope token（启动时控制台打印）
       VAULT_PROJECT  必填，当前会话使用的项目 ID
  4. 启用 Function；在对话中通过以下方式触发：
       - 任意问题前会自动调用 retrieve（若开启 auto_retrieve）
       - 直接说「记住：xxx」或「保存记忆：xxx」可触发 save
  5. 在对话输入框工具栏勾选 `AI Vault Bridge` 即可激活

安全：
  - Token 仅保存在 Open WebUI 服务端，不下发到浏览器
  - 所有调用通过 X-Vault-Token 头认证
  - 写操作自动写入 audit_log（action 标注 openwebui）
"""

import json
import urllib.request
import urllib.error
import urllib.parse
from typing import Dict, Any, List, Optional

# Open WebUI Function 入口（Pipe / Tool 混合实现）
class Tools:
    class_valves_default = {
        "VAULT_URL": "http://localhost:3000",
        "VAULT_TOKEN": "",
        "VAULT_PROJECT": "",
        "AUTO_RETRIEVE": True,
        "DEFAULT_LIMIT": 3,
        "RETRIEVE_MODE": "hybrid",
    }

    def __init__(self):
        self.valves = self.class_valves_default.copy()
        self._headers = {}

    def _get(self, path: str, query: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
        url = self.valves["VAULT_URL"].rstrip("/") + path
        if query:
            qs = "&".join(f"{k}={urllib.parse.quote(str(v))}" for k, v in query.items() if v)
            if qs:
                url += "?" + qs
        req = urllib.request.Request(url, headers=self._headers, method="GET")
        with urllib.request.urlopen(req, timeout=20) as resp:
            return json.loads(resp.read().decode("utf-8"))

    def _post(self, path: str, body: Dict[str, Any]) -> Dict[str, Any]:
        url = self.valves["VAULT_URL"].rstrip("/") + path
        data = json.dumps(body).encode("utf-8")
        req = urllib.request.Request(
            url, data=data, headers={**self._headers, "Content-Type": "application/json"}, method="POST"
        )
        with urllib.request.urlopen(req, timeout=20) as resp:
            return json.loads(resp.read().decode("utf-8"))

    def _refresh_headers(self):
        self._headers = {
            "X-Vault-Token": self.valves.get("VAULT_TOKEN", ""),
            "X-Vault-Source": "openwebui-ai-vault/1.3.0",
        }

    def _project_id(self, project_id: str = "") -> str:
        value = (project_id or self.valves.get("VAULT_PROJECT", "")).strip()
        if not value:
            raise ValueError("AI Vault requires an explicit project_id or VAULT_PROJECT setting")
        return value

    # ===== Tool 1：检索 Vault =====
    def search_vault(self, query: str, project_id: str = "", mode: str = "") -> str:
        """
        检索 AI Vault 并返回证据片段。
        :param query: 查询词
        :param project_id: 项目 ID；未直接传入时必须配置 VAULT_PROJECT
        :param mode: 检索模式 keyword/vector/hybrid
        :return: 证据片段的 markdown 字符串
        """
        self._refresh_headers()
        result = self._get(
            "/api/retrieve",
            {
                "q": query,
                "project": self._project_id(project_id),
                "limit": self.valves.get("DEFAULT_LIMIT", 3),
                "mode": mode or self.valves.get("RETRIEVE_MODE", "hybrid"),
            },
        )
        if not result.get("found"):
            return "Vault 中没有相关记录。"
        lines = [f"## Vault 检索结果 · 置信度 {result.get('confidence', 0):.2f}"]
        for i, excerpt in enumerate(result.get("excerpts", [])[:3], 1):
            lines.append(f"### [{i}] {excerpt.get('title', '(无标题)')}")
            lines.append(f"- 类型：{excerpt.get('kind', '知识')} · 相关度：{excerpt.get('score', 0)}")
            for chunk in excerpt.get("chunks", [])[:2]:
                lines.append(f"**{chunk.get('heading', '')}**")
                lines.append(chunk.get("text", "")[:600])
        return "\n\n".join(lines)

    # ===== Tool 2：保存记忆 =====
    def save_memory(
        self,
        title: str,
        kind: str,
        content: str,
        category: str = "",
        tags: str = "",
        project_id: str = "",
    ) -> str:
        """
        向 AI Vault 保存一条记忆。
        :param title: 标题
        :param kind: 类型（决策/SOP/项目背景/研究/知识）
        :param content: Markdown 内容
        :param category: 分类（可选）
        :param tags: 逗号分隔标签（可选）
        :param project_id: 项目 ID；未直接传入时必须配置 VAULT_PROJECT
        """
        self._refresh_headers()
        body = {
            "projectId": self._project_id(project_id),
            "title": title,
            "kind": kind if kind in ["决策", "SOP", "项目背景", "研究", "知识"] else "知识",
            "category": category or kind,
            "tags": [t.strip() for t in tags.split(",") if t.strip()],
            "content": content,
        }
        result = self._post("/api/notes", body)
        note = result.get("note", {})
        return f"已保存到 Vault：{note.get('title', title)}（id={note.get('id', '?')}）"

    # ===== Tool 3：列出项目（轻量）=====
    def list_projects(self) -> str:
        """列出 AI Vault 中的可用项目。"""
        self._refresh_headers()
        result = self._get("/api/projects")
        projects = result.get("projects", [])
        if not projects:
            return "无可用项目"
        return "\n".join(f"- {p['id']}：{p.get('name', '')}" for p in projects)

    # ===== Pipe（可选）：每次对话前自动注入 Vault 上下文 =====
    def pipe(self, body: Dict[str, Any], __user__: Optional[Dict] = None) -> str:
        """
        若开启 AUTO_RETRIEVE，将用户最后一条消息作为查询，自动检索 Vault
        并把结果作为系统消息注入对话。
        """
        self._refresh_headers()
        if not self.valves.get("AUTO_RETRIEVE", True):
            return body.get("messages", [{}])[-1].get("content", "")
        messages = body.get("messages", [])
        user_msg = next((m["content"] for m in reversed(messages) if m.get("role") == "user"), "")
        if not user_msg:
            return ""
        try:
            evidence = self.search_vault(user_msg)
            return f"以下是 Vault 检索到的证据片段，请优先参考：\n\n{evidence}"
        except Exception as e:
            return f"(Vault 检索失败：{e})"


# 适配新版 Open WebUI（Valves 类）
try:
    from pydantic import BaseModel

    class Valves(BaseModel):
        VAULT_URL: str = "http://localhost:3000"
        VAULT_TOKEN: str = ""
        VAULT_PROJECT: str = ""
        AUTO_RETRIEVE: bool = True
        DEFAULT_LIMIT: int = 3
        RETRIEVE_MODE: str = "hybrid"
        pass
except ImportError:
    # 旧版 Open WebUI 无 pydantic，使用默认 dict
    pass
