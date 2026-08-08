/**
 * AI Vault Usage Statistics Panel
 * Phase 2 - Frontend Panel Implementation
 */
(() => {
  let activeRange = '7d';
  let activeProjectId = '';

  function initUsagePanel() {
    const nav = document.querySelector('.nav');
    const app = document.querySelector('.app');
    if (!nav || !app) return;

    // 1. Inject Nav Button
    if (!document.querySelector('.nav button[data-view="usage"]')) {
      nav.insertAdjacentHTML('beforeend', '<button data-view="usage">使用统计</button>');
    }

    // 2. Inject Section View
    if (!document.getElementById('usage')) {
      const sectionHtml = `
        <section class="view" id="usage">
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:16px;flex-wrap:wrap;gap:12px">
            <div>
              <h2 style="margin:0 0 4px">使用统计与分析</h2>
              <p class="muted" style="margin:0">实时监控大模型调用、知识检索命中、归档与导入质量指标。</p>
            </div>
            <div style="display:flex;gap:10px;align-items:center">
              <select id="usageRangeSelect" class="btn" style="padding:6px 10px">
                <option value="today">Today (今日)</option>
                <option value="7d" selected>近 7 天 (7d)</option>
                <option value="30d">近 30 天 (30d)</option>
              </select>
              <select id="usageProjectSelect" class="btn" style="padding:6px 10px">
                <option value="">所有项目</option>
              </select>
              <button id="usageRefreshBtn" class="btn primary">刷新数据</button>
            </div>
          </div>

          <div id="usageMetricsGrid" class="statgrid" style="grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: 12px; margin-bottom: 24px;">
            <div class="card stat"><span class="muted">今日 AI 调用次数</span><b id="m_modelCalls">--</b></div>
            <div class="card stat"><span class="muted">AI 成功率</span><b id="m_modelSuccessRate">--</b></div>
            <div class="card stat"><span class="muted">近 7 天检索次数</span><b id="m_retrievals">--</b></div>
            <div class="card stat"><span class="muted">检索命中率</span><b id="m_retrievalHitRate">--</b></div>
            <div class="card stat"><span class="muted">零结果次数</span><b id="m_zeroResultRetrievals">--</b></div>
            <div class="card stat"><span class="muted">归档成功数</span><b id="m_archives">--</b></div>
            <div class="card stat"><span class="muted">归档失败数</span><b id="m_archiveFailures">--</b></div>
            <div class="card stat"><span class="muted">AI 标签建议次数</span><b id="m_tagSuggestions">--</b></div>
            <div class="card stat"><span class="muted">平均模型响应时间</span><b id="m_modelAvgMs">--</b></div>
            <div class="card stat"><span class="muted">导入与归并总数</span><b id="m_importsMerges">--</b></div>
          </div>

          <div class="card" style="margin-bottom:24px">
            <h3 style="margin-bottom:12px">事件分类汇总</h3>
            <div id="usageBreakdownList" class="muted">暂无细分数据</div>
          </div>

          <div class="card">
            <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:12px">
              <h3 style="margin:0">最近使用事件 (Recent 50)</h3>
              <span id="usageEventsCount" class="muted" style="font-size:12px"></span>
            </div>
            <div style="overflow-x:auto">
              <table style="width:100%;border-collapse:collapse;font-size:13px;text-align:left">
                <thead>
                  <tr style="border-bottom:1px solid var(--line);color:var(--muted)">
                    <th style="padding:8px">时间</th>
                    <th style="padding:8px">事件类型</th>
                    <th style="padding:8px">来源</th>
                    <th style="padding:8px">项目</th>
                    <th style="padding:8px">状态</th>
                    <th style="padding:8px">耗时</th>
                    <th style="padding:8px">细节</th>
                  </tr>
                </thead>
                <tbody id="usageEventsTable">
                  <tr><td colspan="7" style="padding:20px;text-align:center" class="muted">正在加载统计数据…</td></tr>
                </tbody>
              </table>
            </div>
          </div>
        </section>
      `;
      app.insertAdjacentHTML('beforeend', sectionHtml);
    }

    // 3. Bind UI Control Listeners
    const rangeSelect = document.getElementById('usageRangeSelect');
    const projectSelect = document.getElementById('usageProjectSelect');
    const refreshBtn = document.getElementById('usageRefreshBtn');

    if (rangeSelect) {
      rangeSelect.onchange = (e) => {
        activeRange = e.target.value;
        loadUsageData();
      };
    }

    if (projectSelect) {
      projectSelect.onchange = (e) => {
        activeProjectId = e.target.value;
        loadUsageData();
      };
    }

    if (refreshBtn) {
      refreshBtn.onclick = () => loadUsageData();
    }

    // 4. Delegate Nav Tab Click Selection
    document.querySelectorAll('.nav button').forEach(button => {
      const origClick = button.onclick;
      button.onclick = (e) => {
        if (typeof origClick === 'function') origClick(e);
        const view = button.dataset.view;
        if (view) {
          document.querySelectorAll('.nav button').forEach(b => b.classList.toggle('active', b.dataset.view === view));
          document.querySelectorAll('.view').forEach(s => s.classList.toggle('active', s.id === view));
          if (view === 'usage') {
            populateProjectDropdown();
            loadUsageData();
          }
        }
      };
    });
  }

  function populateProjectDropdown() {
    const projectSelect = document.getElementById('usageProjectSelect');
    if (!projectSelect) return;

    fetch('/api/projects')
      .then(res => res.json())
      .then(data => {
        if (Array.isArray(data.projects)) {
          const currentVal = projectSelect.value;
          let opts = '<option value="">所有项目</option>';
          data.projects.forEach(p => {
            opts += `<option value="${p.id}" ${p.id === currentVal ? 'selected' : ''}>${p.name || p.id}</option>`;
          });
          projectSelect.innerHTML = opts;
        }
      })
      .catch(() => {});
  }

  async function loadUsageData() {
    const tableBody = document.getElementById('usageEventsTable');
    if (tableBody) {
      tableBody.innerHTML = '<tr><td colspan="7" style="padding:20px;text-align:center" class="muted">正在加载统计数据…</td></tr>';
    }

    try {
      const params = new URLSearchParams();
      if (activeRange) params.set('range', activeRange);
      if (activeProjectId) params.set('project', activeProjectId);

      const res = await fetch(`/api/usage/summary?${params.toString()}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();

      renderMetrics(data);
      renderBreakdown(data.byEventType || []);
      renderRecentEvents(data.recent || []);
    } catch (err) {
      if (tableBody) {
        tableBody.innerHTML = `<tr><td colspan="7" style="padding:20px;text-align:center;color:#ff6b6b">加载失败：${err.message || '未知错误'}</td></tr>`;
      }
    }
  }

  function formatRate(val) {
    if (val === null || val === undefined) return '--';
    return (val * 100).toFixed(1) + '%';
  }

  function formatMs(val) {
    if (val === null || val === undefined) return '--';
    return `${val} ms`;
  }

  function renderMetrics(data) {
    const totals = data.totals || {};
    const rates = data.rates || {};
    const latency = data.latency || {};

    const el = (id) => document.getElementById(id);

    if (el('m_modelCalls')) el('m_modelCalls').textContent = totals.modelCalls ?? 0;
    if (el('m_modelSuccessRate')) el('m_modelSuccessRate').textContent = formatRate(rates.modelSuccessRate);
    if (el('m_retrievals')) el('m_retrievals').textContent = totals.retrievals ?? 0;
    if (el('m_retrievalHitRate')) el('m_retrievalHitRate').textContent = formatRate(rates.retrievalHitRate);
    if (el('m_zeroResultRetrievals')) el('m_zeroResultRetrievals').textContent = totals.zeroResultRetrievals ?? 0;
    if (el('m_archives')) el('m_archives').textContent = totals.archives ?? 0;
    if (el('m_archiveFailures')) el('m_archiveFailures').textContent = totals.archiveFailures ?? 0;
    if (el('m_tagSuggestions')) el('m_tagSuggestions').textContent = totals.tagSuggestions ?? 0;
    if (el('m_modelAvgMs')) el('m_modelAvgMs').textContent = formatMs(latency.modelAvgMs);
    if (el('m_importsMerges')) el('m_importsMerges').textContent = (totals.imports ?? 0) + (totals.merges ?? 0);
  }

  function renderBreakdown(items) {
    const container = document.getElementById('usageBreakdownList');
    if (!container) return;

    if (!items || !items.length) {
      container.innerHTML = '<div class="muted">当前视角下暂无事件数据</div>';
      return;
    }

    const rowsHtml = items.map(item => `
      <div style="display:inline-block;background:var(--bg);border:1px solid var(--line);border-radius:8px;padding:8px 12px;margin:4px;font-size:12px">
        <b style="color:var(--text)">${item.eventType}</b>: 
        <span>总计 ${item.count} 次</span>
        <span style="color:#61d5a7;margin-left:6px">成功 ${item.successCount}</span>
        ${item.failureCount > 0 ? `<span style="color:#ed6b9d;margin-left:6px">失败 ${item.failureCount}</span>` : ''}
        ${item.avgDurationMs !== null ? `<span style="color:var(--muted);margin-left:6px">均时 ${item.avgDurationMs}ms</span>` : ''}
      </div>
    `).join('');

    container.innerHTML = `<div style="display:flex;flex-wrap:wrap;gap:4px">${rowsHtml}</div>`;
  }

  function renderRecentEvents(events) {
    const tableBody = document.getElementById('usageEventsTable');
    const countEl = document.getElementById('usageEventsCount');
    if (!tableBody) return;

    if (countEl) countEl.textContent = `共 ${events.length} 条记录`;

    if (!events || !events.length) {
      tableBody.innerHTML = '<tr><td colspan="7" style="padding:20px;text-align:center" class="muted">暂无历史使用事件记录</td></tr>';
      return;
    }

    const rowsHtml = events.map(e => {
      const timeStr = e.createdAt ? new Date(e.createdAt).toLocaleString('zh-CN', { hour12: false }) : '--';
      const statusBadge = e.success 
        ? '<span style="color:#61d5a7;background:#0e2b1a;padding:2px 6px;border-radius:4px;font-size:11px">成功</span>'
        : `<span style="color:#ed6b9d;background:#2b0e0e;padding:2px 6px;border-radius:4px;font-size:11px">失败 (${e.errorCode || 'error'})</span>`;

      let detailStr = '';
      if (e.resultCount !== null && e.resultCount !== undefined) detailStr += `结果:${e.resultCount} `;
      if (e.model) detailStr += `模型:${e.model} `;
      if (e.metadata) {
        const metaStr = Object.entries(e.metadata).map(([k, v]) => `${k}:${v}`).join(', ');
        if (metaStr) detailStr += `(${metaStr})`;
      }

      return `
        <tr style="border-bottom:1px solid var(--line)">
          <td style="padding:8px;white-space:nowrap" class="muted">${timeStr}</td>
          <td style="padding:8px"><b>${e.eventType || '--'}</b></td>
          <td style="padding:8px" class="muted">${e.source || '--'}</td>
          <td style="padding:8px" class="muted">${e.projectId || '全局/无'}</td>
          <td style="padding:8px">${statusBadge}</td>
          <td style="padding:8px;white-space:nowrap">${e.durationMs !== null ? `${e.durationMs} ms` : '--'}</td>
          <td style="padding:8px;font-size:12px" class="muted">${detailStr || '--'}</td>
        </tr>
      `;
    }).join('');

    tableBody.innerHTML = rowsHtml;
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initUsagePanel);
  } else {
    initUsagePanel();
  }
})();
