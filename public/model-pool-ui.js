// Extend the existing connection editor and keep its single-model test buttons.
(() => {
  let config, editingId;
  const deletedConnectionIds = new Set();
  const editor = $('modelConnectionPicker').closest('label');
  editor.insertAdjacentHTML('beforebegin', '<div id="modelPoolCards"></div><label class="switch"><span>自动切换</span><input type="checkbox" id="modelAutoSwitch"></label><label class="field">冷却期（秒）<input type="number" id="modelCooldownSeconds" min="1" max="86400"></label><label class="field">每日用量软阈值（%）<input type="number" id="modelSoftThreshold" min="1" max="100"></label><label class="switch"><span>同源降级</span><input type="checkbox" id="modelSameSourceFallback"></label><label class="switch"><span>跨源自动兜底</span><input type="checkbox" id="modelCrossSourceFallback"></label><label class="field">最大尝试次数<input type="number" id="modelMaxAttempts" min="1" max="12"></label><label class="field">总预算（毫秒）<input type="number" id="modelRequestBudgetMs" min="5000" max="300000"></label><label class="field">模型级冷却（秒）<input type="number" id="modelModelCooldownSeconds" min="1" max="86400"></label><label class="field">连接级冷却（秒）<input type="number" id="modelConnectionCooldownSeconds" min="1" max="86400"></label><div id="modelLastSwitch" class="muted"></div>');
  $('modelEnabled').closest('label').querySelector('b').textContent = '启用模型';
  $('modelEnabled').closest('label').querySelector('small').textContent = '每个启用模型均可加入自动切换候选。';
  $('modelName').closest('label').insertAdjacentHTML('afterend', '<label class="field">优先级（数字越小越优先）<input id="modelPriority" type="number"></label><label class="field">每日用量上限（留空不限）<input id="modelDailyLimit" type="number" min="1"></label><label class="field">用量单位<select id="modelLimitUnit"><option value="calls">调用次数</option><option value="tokens">Token</option></select></label><label class="field">同源降级模型（每行一个，按顺序尝试）<textarea id="modelFallbackModels" rows="3" placeholder="deepseek-v4.1-flash-sg"></textarea><small class="muted">最多 5 个；主模型失败（429/5xx/超时/空响应）后依次尝试。</small></label><label class="switch"><span>参与跨源兜底</span><input type="checkbox" id="modelEnabledForFallback"></label>');
  const style = document.createElement('style');
  style.textContent = '#modelPoolCards{display:grid;gap:8px;margin-bottom:12px}.model-pool-card{padding:10px;border:1px solid #446078;border-radius:8px;cursor:pointer}.model-pool-card.current{border-color:#60c6ef}.model-pool-card.cooldown{border-color:#e3b341}.model-pool-card.partial{border-color:#d29922}.model-pool-card.exhausted{border-color:#ff8b94}.model-pool-card small{display:block;margin:4px 0}#modelConfigDialog{max-height:85vh;overflow:auto;max-width:780px;width:min(90vw,780px)}#modelConfigDialog .modal{max-height:85vh;overflow:auto}';
  document.head.append(style);
  const labels = { available: '可用', partial: '部分模型冷却', cooldown: '冷却中', exhausted: '今日已耗尽', disabled: '已禁用' };
  function cards() {
    $('modelPoolCards').innerHTML = (config?.connections || []).map(c => {
      const fallback = (c.fallbackModels || []).map(item => esc(item)).join(' / ');
      const cooldowns = (c.modelCooldowns || []).map(item => `${esc(item.model)} ${labels[item.status] || '冷却中'}`).join('、');
      return `<article class="model-pool-card ${esc(c.status)} ${c.id === config.activeConnectionId ? 'current' : ''}" data-id="${esc(c.id)}"><b>${esc(c.name)} · ${esc(c.model)}</b><small>${labels[c.status] || c.status || '可用'} · 今日 ${c.todayUsage?.calls || 0} 次 / ${c.todayUsage?.tokens || 0} Token · 优先级 ${c.priority ?? 0}${fallback ? ` · 降级 ${fallback}` : ''}${c.id === config.activeConnectionId ? ' · 当前使用' : ''}</small>${cooldowns ? `<small>冷却模型：${cooldowns}</small>` : ''}${c.lastError ? `<small>${esc(c.lastError)}</small>` : ''}<button type="button" class="btn" data-select="${esc(c.id)}">设为当前使用</button></article>`;
    }).join('');
    $('modelLastSwitch').textContent = config?.lastSwitch ? `最近切换：${config.lastSwitch.from} → ${config.lastSwitch.to} · ${config.lastSwitch.reason} · ${config.lastSwitch.at}` : '尚未发生自动切换';
    $('modelPoolCards').querySelectorAll('[data-select]').forEach(button => button.onclick = async event => {
      event.stopPropagation();
      try {
        collect();
        config.activeConnectionId = button.dataset.select;
        await persist();
        render();
      } catch (error) { toast(error.message); }
    });
    $('modelPoolCards').querySelectorAll('[data-id]').forEach(card => card.onclick = () => {
      collect(); editingId = card.dataset.id; activeModelConnectionId = editingId; renderModelEditor(); fill();
    });
  }
  function fill() {
    const c = modelConnections.find(c => c.id === editingId);
    $('modelPriority').value = c?.priority ?? modelConnections.indexOf(c);
    $('modelDailyLimit').value = c?.dailyLimit ?? '';
    $('modelLimitUnit').value = c?.limitUnit || 'calls';
    $('modelFallbackModels').value = (c?.fallbackModels || []).join('\n');
    $('modelEnabledForFallback').checked = c?.enabledForFallback !== false;
  }
  function collect() {
    collectModelEditor();
    const c = currentModelConnection();
    if (c) {
      c.priority = Number($('modelPriority').value);
      c.dailyLimit = $('modelDailyLimit').value || null;
      c.limitUnit = $('modelLimitUnit').value;
      c.fallbackModels = [...new Set(String($('modelFallbackModels').value || '').split(/\r?\n|,/).map(value => value.trim()).filter(Boolean))]
        .filter(name => name !== c.model).slice(0, 5);
      c.enabledForFallback = $('modelEnabledForFallback').checked;
    }
    config.connections = modelConnections;
    config.autoSwitch = $('modelAutoSwitch').checked;
    config.cooldownSeconds = Number($('modelCooldownSeconds').value);
    config.softThreshold = Number($('modelSoftThreshold').value) / 100;
    config.sameSourceFallback = $('modelSameSourceFallback').checked;
    config.crossSourceFallback = $('modelCrossSourceFallback').checked;
    config.maxAttempts = Number($('modelMaxAttempts').value);
    config.requestBudgetMs = Number($('modelRequestBudgetMs').value);
    config.modelCooldownSeconds = Number($('modelModelCooldownSeconds').value);
    config.connectionCooldownSeconds = Number($('modelConnectionCooldownSeconds').value);
    config.deletedConnectionIds = [...deletedConnectionIds];
  }
  function render() {
    modelConnections = (config?.connections || []).map(c => ({ ...c }));
    editingId = modelConnections.some(c => c.id === editingId) ? editingId : config?.activeConnectionId || modelConnections[0]?.id || '';
    activeModelConnectionId = editingId;
    renderModelEditor(); fill(); cards();
    $('modelAutoSwitch').checked = !!config?.autoSwitch;
    $('modelCooldownSeconds').value = config?.cooldownSeconds ?? 60;
    $('modelSoftThreshold').value = (config?.softThreshold ?? 0.9) * 100;
    $('modelSameSourceFallback').checked = config?.sameSourceFallback !== false;
    $('modelCrossSourceFallback').checked = !!config?.crossSourceFallback;
    $('modelMaxAttempts').value = config?.maxAttempts ?? 6;
    $('modelRequestBudgetMs').value = config?.requestBudgetMs ?? 60000;
    $('modelModelCooldownSeconds').value = config?.modelCooldownSeconds ?? 60;
    $('modelConnectionCooldownSeconds').value = config?.connectionCooldownSeconds ?? 300;
    const active = (config?.connections || []).find(c => c.id === config?.activeConnectionId);
    $('modelConfigStatus').textContent = active ? `当前使用：${active.name} · ${active.model} · ${labels[active.status]} · ${active.hasApiKey ? '密钥已保存' : '缺少 API Key'}` : '尚未配置模型';
  }
  async function persist() {
    config = await vaultJson('/api/model-config', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(config) });
    deletedConnectionIds.clear();
    render(); return { ...config, activeConnectionId: editingId };
  }
  persistVisibleModelConnection = async () => { collect(); return persist(); };
  $('openModelConfig').onclick = async () => {
    deletedConnectionIds.clear();
    const btn = $('openModelConfig');
    const originalText = btn ? btn.textContent : '';
    if (btn) {
      btn.disabled = true;
      btn.textContent = '加载中…';
    }
    try {
      config = await vaultJson('/api/model-config');
      editingId = config.activeConnectionId;
      render();
      if (!$('modelConfigDialog').open) $('modelConfigDialog').showModal();
    } catch (error) {
      const msg = error && error.message ? error.message : '';
      if (msg.includes('token') || msg.includes('401') || msg.includes('Unauthorized') || msg.includes('未认证') || msg.includes('令牌')) {
        toast('请先在上方「API Token」输入有效令牌并保存'); if ($('modelConfigStatus')) $('modelConfigStatus').textContent = '请先在上方「API Token」输入有效令牌并保存';
        const tokenInput = document.getElementById('vaultTokenInput');
        if (tokenInput) {
          tokenInput.focus();
          tokenInput.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
      } else {
        toast('打开模型配置失败：' + (msg || '网络异常'));
      }
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.textContent = originalText;
      }
    }
  };
  $('modelConnectionPicker').onchange = event => { collect(); editingId = event.target.value; activeModelConnectionId = editingId; renderModelEditor(); fill(); };
  $('addModelConnection').onclick = () => {
    collect(); const id = `model-${Date.now()}`;
    modelConnections.push({ id, name: '新模型连接', baseUrl: '', model: '', enabled: true, priority: modelConnections.length, dailyLimit: null, limitUnit: 'calls' });
    config.connections = modelConnections; editingId = id; render();
  };
  $('removeModelConnection').onclick = () => {
    collect(); deletedConnectionIds.add(editingId); config.connections = modelConnections.filter(c => c.id !== editingId); config.deletedConnectionIds = [...deletedConnectionIds];
    if (config.activeConnectionId === editingId) config.activeConnectionId = config.connections.find(c => c.enabled)?.id || '';
    editingId = config.connections[0]?.id; render();
  };
  $('saveModelConfig').onclick = async () => { try { collect(); if (!config.activeConnectionId) config.activeConnectionId = editingId; await persist(); $('modelConfigDialog').close(); toast('模型池已保存'); } catch (error) { toast(error.message); } };
  vaultJson('/api/model-config').then(value => { config = value; render(); }).catch(() => {});
  // Refresh the visible current model after background/ask calls switch it.
  // Keep an open editor's unsaved fields intact.
  setInterval(async () => {
    if ($('modelConfigDialog').open) return;
    try { config = await vaultJson('/api/model-config'); render(); } catch {}
  }, 15000);
})();
