/**
 * public/supersede-ui.js
 * 
 * AI Vault P1: 笔记取代动作、状态条与版本链展示
 * 
 * 核心功能：
 * 1. 详情页醒目状态条：已被取代（查看当前版本） / 当前版本（查看历史版本）
 * 2. “标记为已取代”动作按钮与安全确认弹窗（禁止语义相似度自动取代，严格用户确认）
 * 3. 完整版本演进链 (A -> B -> C) 弹窗与历史版本浏览
 */

(function () {
  // 注入确认弹窗和版本链弹窗 HTML
  const dialogsHtml = `
    <!-- 取代确认弹窗 -->
    <dialog id="supersedeConfirmDialog">
      <section class="modal" style="max-width:580px;">
        <h2 style="color:#e5c07b;margin-bottom:12px;">⚠️ 标记为已取代 (Supersede Note)</h2>
        <div style="background:#1e2227;border:1px solid #3e4451;border-radius:6px;padding:12px;margin-bottom:14px;font-size:13px;">
          <div style="margin-bottom:8px;">
            <span style="color:#7f848e;">待取代旧笔记：</span>
            <b id="supersedeOldTitle" style="color:#e06c75;"></b>
            <code id="supersedeOldId" style="display:block;color:#7f848e;font-size:11px;margin-top:2px;"></code>
          </div>
          <div style="border-top:1px dashed #3e4451;padding-top:8px;">
            <span style="color:#7f848e;">取代者（新版本笔记）：</span>
            <div id="supersedeTargetDisplay" style="margin-top:4px;">
              <b id="supersedeNewTitle" style="color:#98c379;">请选择目标笔记</b>
              <code id="supersedeNewId" style="display:block;color:#7f848e;font-size:11px;margin-top:2px;"></code>
            </div>
          </div>
        </div>

        <label class="field">
          选择新版本笔记
          <select id="supersedeTargetSelect">
            <option value="">-- 请从当前项目中选择新版本笔记 --</option>
          </select>
        </label>

        <label class="field" style="margin-top:8px;">
          或手动输入目标笔记 ID
          <input id="supersedeTargetManualId" placeholder="例如：note-1791903386000" />
        </label>

        <label class="field" style="margin-top:8px;">
          取代原因（选填，计入不可变审计）
          <input id="supersedeReasonInput" placeholder="例如：SOP 流程更新至 V2 版，旧步骤已废弃" />
        </label>

        <div style="background:#282c34;border-left:4px solid #e5c07b;padding:10px;margin:14px 0;font-size:12px;color:#abb2bf;line-height:1.5;">
          <b>治理与检索影响说明：</b><br>
          1. 旧笔记正文<b>不会被删除或合并</b>，完整保留在底库与历史链中；<br>
          2. 旧笔记将<b>立即从常规关键词、KNN 向量及混合检索中排除</b>；<br>
          3. 操作将生成不可变 <code>audit_log</code> 记录，防止无痕覆盖。
        </div>

        <div class="foot">
          <button type="button" class="btn" id="btnCancelSupersede">取消</button>
          <button type="button" class="btn primary" id="btnExecuteSupersede" style="background:#e06c75;border-color:#e06c75;">确认标记为已取代</button>
        </div>
      </section>
    </dialog>

    <!-- 版本链展示弹窗 -->
    <dialog id="versionChainDialog">
      <section class="modal" style="max-width:620px;">
        <h2 style="color:#61afef;margin-bottom:12px;">🔗 笔记版本演进链 (Version Chain)</h2>
        <p class="muted" style="margin-bottom:12px;font-size:12px;">
          展示当前笔记的前驱与后继取代关系链条。所有历史版本均保持只读追溯，常规检索仅召回当前有效版本。
        </p>
        <div id="versionChainList" style="max-height:360px;overflow-y:auto;display:flex;flex-direction:column;gap:8px;">
          <!-- 链条节点动态插入 -->
        </div>
        <div class="foot" style="margin-top:16px;">
          <button type="button" class="btn" id="btnCloseVersionChain">关闭</button>
        </div>
      </section>
    </dialog>
  `;

  document.body.insertAdjacentHTML('beforeend', dialogsHtml);

  const supersedeConfirmDialog = document.getElementById('supersedeConfirmDialog');
  const versionChainDialog = document.getElementById('versionChainDialog');
  const supersedeTargetSelect = document.getElementById('supersedeTargetSelect');
  const supersedeTargetManualId = document.getElementById('supersedeTargetManualId');
  const supersedeReasonInput = document.getElementById('supersedeReasonInput');
  const btnCancelSupersede = document.getElementById('btnCancelSupersede');
  const btnExecuteSupersede = document.getElementById('btnExecuteSupersede');
  const btnCloseVersionChain = document.getElementById('btnCloseVersionChain');

  let currentInspectedNote = null;

  btnCancelSupersede.onclick = () => supersedeConfirmDialog.close();
  btnCloseVersionChain.onclick = () => versionChainDialog.close();

  // 监听目标选择变化
  supersedeTargetSelect.onchange = () => {
    const val = supersedeTargetSelect.value;
    if (val) {
      supersedeTargetManualId.value = val;
      const opt = supersedeTargetSelect.selectedOptions[0];
      document.getElementById('supersedeNewTitle').textContent = opt ? opt.dataset.title : val;
      document.getElementById('supersedeNewId').textContent = val;
    }
  };

  supersedeTargetManualId.oninput = () => {
    const val = supersedeTargetManualId.value.trim();
    if (val) {
      document.getElementById('supersedeNewTitle').textContent = '指定 ID: ' + val;
      document.getElementById('supersedeNewId').textContent = val;
    }
  };

  // 确认取代执行
  btnExecuteSupersede.onclick = async () => {
    if (!currentInspectedNote) return;
    const targetId = (supersedeTargetManualId.value || supersedeTargetSelect.value || '').trim();
    if (!targetId) {
      alert('请选择或输入要取代当前笔记的目标新笔记 ID');
      return;
    }
    if (targetId === currentInspectedNote.id) {
      alert('不能将笔记自身标记为取代目标');
      return;
    }

    const reason = supersedeReasonInput.value.trim();
    btnExecuteSupersede.disabled = true;

    try {
      const resp = await fetch('/api/notes/' + encodeURIComponent(currentInspectedNote.id) + '/supersede', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          newNoteId: targetId,
          reason
        })
      });

      const resData = await resp.json();
      if (!resp.ok) {
        throw new Error(resData.error || '取代操作失败');
      }

      supersedeConfirmDialog.close();
      if (typeof toast === 'function') toast('已成功将旧笔记标记为已取代！');
      
      // 刷新项目列表并重新打开该笔记更新状态
      if (typeof load === 'function') await load();
      openVersionChain(targetId);
    } catch (err) {
      alert('取代失败: ' + err.message);
    } finally {
      btnExecuteSupersede.disabled = false;
    }
  };

  // 打开版本链对话框
  async function openVersionChain(noteId) {
    const listEl = document.getElementById('versionChainList');
    listEl.innerHTML = '<div class="muted">正在加载版本链...</div>';
    versionChainDialog.showModal();

    try {
      const resp = await fetch('/api/notes/' + encodeURIComponent(noteId) + '/version-chain');
      if (!resp.ok) throw new Error('无法读取版本链数据');
      const data = await resp.json();

      const versions = data.chain || data.versions || [];
      if (!versions.length) {
        listEl.innerHTML = '<div class="muted">该笔记暂无历史版本记录。</div>';
        return;
      }

      listEl.innerHTML = versions.map((v, idx) => {
        const isCurrent = v.isCurrent || (!v.supersedesId && v.status === 'active');
        const badgeColor = isCurrent ? '#98c379' : '#e5c07b';
        const badgeText = isCurrent ? '🌟 当前有效版本' : '📜 历史版本 (已取代)';
        const dateStr = v.createdAt ? new Date(v.createdAt).toLocaleString('zh-CN') : '未知时间';

        return `
          <div style="background:#1e2227;border:1px solid ${isCurrent ? '#98c379' : '#3e4451'};border-radius:6px;padding:10px;display:flex;align-items:center;justify-content:space-between;">
            <div>
              <div style="display:flex;align-items:center;gap:8px;margin-bottom:4px;">
                <span style="font-size:11px;background:${badgeColor}22;color:${badgeColor};border:1px solid ${badgeColor};border-radius:3px;padding:1px 6px;">
                  ${badgeText}
                </span>
                <b style="color:#abb2bf;">${escapeHtml(v.title || '无标题')}</b>
              </div>
              <div style="color:#7f848e;font-size:11px;">
                ID: <code>${escapeHtml(v.id)}</code> · ${v.kind || '知识'} · 创建于 ${dateStr}
              </div>
            </div>
            <div>
              <button type="button" class="btn" style="padding:4px 8px;font-size:12px;" data-view-chain-note="${escapeHtml(v.id)}">
                查看内容
              </button>
            </div>
          </div>
        `;
      }).join('');

      listEl.querySelectorAll('[data-view-chain-note]').forEach(btn => {
        btn.onclick = () => {
          const targetId = btn.dataset.viewChainNote;
          versionChainDialog.close();
          const targetNote = (window.state?.notes || []).find(n => n.id === targetId);
          if (targetNote && typeof window.openEditor === 'function') {
            window.openEditor(targetNote);
          } else {
            // 直接拉取详情
            fetch('/api/notes/' + encodeURIComponent(targetId))
              .then(r => r.json())
              .then(d => { if (d.note && typeof window.openEditor === 'function') window.openEditor(d.note); });
          }
        };
      });
    } catch (err) {
      listEl.innerHTML = `<div style="color:#e06c75;">加载失败: ${escapeHtml(err.message)}</div>`;
    }
  }

  function escapeHtml(str) {
    return String(str || '').replace(/[&<>'"]/g, tag => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      "'": '&#39;',
      '"': '&quot;'
    }[tag] || tag));
  }

  // 扩展 openEditor，增加状态条与取代按钮
  const prevOpenEditor = window.openEditor;
  window.openEditor = async function (note) {
    if (typeof prevOpenEditor === 'function') {
      prevOpenEditor(note);
    }

    currentInspectedNote = note;
    const form = document.getElementById('editorForm');
    if (!form) return;

    // 清理或创建状态容器
    let banner = document.getElementById('supersedeStatusBanner');
    if (!banner) {
      banner = document.createElement('div');
      banner.id = 'supersedeStatusBanner';
      form.insertBefore(banner, form.children[2]); // 插入在标题下方
    }

    if (!note || !note.id) {
      banner.style.display = 'none';
      return;
    }

    // 从服务端获取最新详情（包含 supersededBy 和 supersededNotes）
    let detailNote = note;
    try {
      const resp = await fetch('/api/notes/' + encodeURIComponent(note.id));
      if (resp.ok) {
        const payload = await resp.json();
        if (payload.note) detailNote = payload.note;
      }
    } catch {}

    const isSuperseded = Boolean(detailNote.supersedesId || detailNote.supersededBy);
    const hasSupersededOthers = Boolean(detailNote.supersededNotes && detailNote.supersededNotes.length > 0);

    banner.style.display = 'block';
    banner.style.marginBottom = '12px';

    if (isSuperseded) {
      // 醒目状态条：已被取代
      const currentTargetId = detailNote.supersededBy?.id || detailNote.supersedesId;
      const currentTargetTitle = detailNote.supersededBy?.title || currentTargetId;
      banner.innerHTML = `
        <div style="background:#3d2f1b;border:1px solid #d19a66;border-radius:6px;padding:10px 12px;display:flex;align-items:center;justify-content:space-between;font-size:13px;">
          <div>
            <b style="color:#e5c07b;">⚠️ 此笔记已被取代 (已从常规检索隐藏)</b>
            <div style="color:#d19a66;font-size:12px;margin-top:2px;">
              当前最新版本: <b>${escapeHtml(currentTargetTitle)}</b> <code>[${escapeHtml(currentTargetId)}]</code>
            </div>
          </div>
          <div style="display:flex;gap:6px;">
            <button type="button" class="btn" id="btnViewCurrentVersion" style="padding:4px 10px;font-size:12px;background:#e5c07b;color:#1e2227;font-weight:bold;">
              查看当前版本
            </button>
            <button type="button" class="btn" id="btnViewChain" style="padding:4px 10px;font-size:12px;">
              版本链
            </button>
          </div>
        </div>
      `;

      document.getElementById('btnViewCurrentVersion').onclick = () => {
        fetch('/api/notes/' + encodeURIComponent(currentTargetId))
          .then(r => r.json())
          .then(d => { if (d.note) window.openEditor(d.note); });
      };
      document.getElementById('btnViewChain').onclick = () => openVersionChain(note.id);
    } else if (hasSupersededOthers) {
      // 醒目状态条：当前有效版本，已取代历史版本
      banner.innerHTML = `
        <div style="background:#1b332b;border:1px solid #98c379;border-radius:6px;padding:10px 12px;display:flex;align-items:center;justify-content:space-between;font-size:13px;">
          <div>
            <b style="color:#98c379;">🌿 当前有效版本 (Active)</b>
            <div style="color:#7f848e;font-size:12px;margin-top:2px;">
              已取代 <b>${detailNote.supersededNotes.length}</b> 篇历史笔记
            </div>
          </div>
          <div style="display:flex;gap:6px;">
            <button type="button" class="btn" id="btnViewChain" style="padding:4px 10px;font-size:12px;">
              查看历史版本链
            </button>
            <button type="button" class="btn" id="btnMarkSuperseded" style="padding:4px 10px;font-size:12px;color:#e06c75;">
              标记为已取代
            </button>
          </div>
        </div>
      `;

      document.getElementById('btnViewChain').onclick = () => openVersionChain(note.id);
      document.getElementById('btnMarkSuperseded').onclick = () => triggerSupersedeDialog(detailNote);
    } else {
      // 常规笔记，展示标记为已取代按钮
      banner.innerHTML = `
        <div style="display:flex;justify-content:flex-end;">
          <button type="button" class="btn" id="btnMarkSuperseded" style="padding:3px 10px;font-size:12px;color:#e5c07b;border-color:#3e4451;">
            🔄 标记为已取代...
          </button>
        </div>
      `;
      document.getElementById('btnMarkSuperseded').onclick = () => triggerSupersedeDialog(detailNote);
    }
  };

  // 触发取代确认弹窗
  function triggerSupersedeDialog(note) {
    currentInspectedNote = note;
    document.getElementById('supersedeOldTitle').textContent = note.title || '无标题';
    document.getElementById('supersedeOldId').textContent = note.id;
    document.getElementById('supersedeNewTitle').textContent = '请选择目标笔记';
    document.getElementById('supersedeNewId').textContent = '';
    supersedeTargetManualId.value = '';
    supersedeReasonInput.value = '';

    // 填充候选笔记列表（同项目，排除自身，排除已失效笔记）
    const candidates = (window.state?.notes || []).filter(n => n.id !== note.id && !n.supersedesId);
    supersedeTargetSelect.innerHTML = '<option value="">-- 请从当前项目中选择新版本笔记 --</option>' +
      candidates.map(c => `<option value="${escapeHtml(c.id)}" data-title="${escapeHtml(c.title)}">${escapeHtml(c.title)} [${escapeHtml(c.id)}]</option>`).join('');

    supersedeConfirmDialog.showModal();
  }

  window.openVersionChain = openVersionChain;
})();
