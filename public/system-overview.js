// public/system-overview.js
// 系统总览首页模块：加载与渲染全库状况（不加载单项目全量 Markdown）

(function () {
  async function fetchJsonWithTimeout(url, options = {}, timeoutMs = 10000) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(url, {
        ...options,
        signal: controller.signal
      });
      const contentType = response.headers.get('content-type') || '';
      const text = await response.text();

      if (!response.ok) {
        throw new Error(`HTTP ${response.status}: ${text.slice(0, 160)}`);
      }
      if (!contentType.includes('application/json')) {
        throw new Error(`Expected JSON but received ${contentType}: ${text.slice(0, 160)}`);
      }
      return JSON.parse(text);
    } finally {
      clearTimeout(timer);
    }
  }

  // 1. 全库概览 (Stats)
  async function loadSysStats() {
    const totalNotesEl = document.getElementById('sysTotalNotes');
    const totalProjectsEl = document.getElementById('sysTotalProjects');
    const totalTagsEl = document.getElementById('sysTotalTags');
    const totalKindsEl = document.getElementById('sysTotalKinds');
    if (!totalNotesEl) return;

    try {
      const stats = await fetchJsonWithTimeout('/api/system/stats');
      totalNotesEl.textContent = (stats.totalNotes ?? 0).toLocaleString();
      totalProjectsEl.textContent = (stats.totalProjects ?? 0).toLocaleString();
      totalTagsEl.textContent = (stats.totalTags ?? 0).toLocaleString();
      totalKindsEl.textContent = (stats.totalKinds ?? 0).toLocaleString();

      // Render Component 5: Project List
      renderSysProjects(stats.projectStats || []);
      // Render Component 4: Map Thumbnail Preview
      renderSysMapThumbnail(stats.communityCounts || {});
    } catch (err) {
      if (totalNotesEl) totalNotesEl.textContent = '未知';
      const container = document.getElementById('sysOverviewCard');
      if (container) {
        const errNotice = document.createElement('div');
        errNotice.className = 'muted';
        errNotice.style.color = '#ff9999';
        errNotice.textContent = `全库概览数据加载失败：${err.message}`;
        container.appendChild(errNotice);
      }
    }
  }

  // 2 & 3. 归档导入与 AI 调用效果 (Usage Summary)
  async function loadSysUsageSummary() {
    const archiveTarget = document.getElementById('sysArchiveContent');
    const modelTarget = document.getElementById('sysModelContent');

    try {
      const data = await fetchJsonWithTimeout('/api/usage/summary');
      const s = data.summary || {};
      const t = s.today || {};
      const d7 = s['7d'] || {};
      const d30 = s['30d'] || {};

      if (archiveTarget) {
        archiveTarget.innerHTML = `
          <div class="statgrid" style="grid-template-columns:repeat(3,1fr)">
            <div class="stat">
              <b>${(t.import?.count || 0)} <small class="muted" style="font-size:11px">今天</small></b>
              <span class="muted">导入: ${d7.import?.count || 0}(7d) / ${d30.import?.count || 0}(30d)</span>
            </div>
            <div class="stat">
              <b>${(t.archive?.count || 0)} <small class="muted" style="font-size:11px">今天</small></b>
              <span class="muted">归档: ${d7.archive?.count || 0}(7d) / ${d30.archive?.count || 0}(30d)</span>
            </div>
            <div class="stat">
              <b style="color:${(t.archive?.successRate ?? 100) >= 90 ? '#7ee2a8' : '#ffb36b'}">${t.archive?.successRate ?? 100}%</b>
              <span class="muted">今日归档成功率</span>
            </div>
          </div>
        `;
      }

      if (modelTarget) {
        modelTarget.innerHTML = `
          <div class="statgrid" style="grid-template-columns:repeat(3,1fr)">
            <div class="stat">
              <b>${t.modelCallCount || 0} <small class="muted" style="font-size:11px">Calls</small></b>
              <span class="muted">模型成功率: ${t.modelSuccessRate ?? 100}%</span>
            </div>
            <div class="stat">
              <b>${t.avgResponseMs || 0} <small class="muted" style="font-size:11px">ms</small></b>
              <span class="muted">平均响应时间</span>
            </div>
            <div class="stat">
              <b>${t.retrievalHitRate ?? 100}%</b>
              <span class="muted">检索命中率 (${t.retrievalZeroCount || 0} 零结果)</span>
            </div>
          </div>
        `;
      }
    } catch (err) {
      if (archiveTarget) archiveTarget.innerHTML = `<div class="muted" style="color:#ff9999">归档统计加载失败: ${err.message}</div>`;
      if (modelTarget) modelTarget.innerHTML = `<div class="muted" style="color:#ff9999">AI调用统计加载失败: ${err.message}</div>`;
    }
  }

  // 4. 知识地图缩略预览 (Thumbnail Map Preview)
  function renderSysMapThumbnail(communityCounts) {
    const svg = document.getElementById('sysMapSvg');
    if (!svg) return;

    try {
      const kinds = Object.keys(communityCounts).filter(k => communityCounts[k] > 0);
      if (!kinds.length) kinds.push('知识', '决策', 'SOP', '项目背景', '研究');

      const colors = { '项目背景': '#ed6b9d', '决策': '#f2aa4d', 'SOP': '#61d5a7', '研究': '#a989ff', '知识': '#54aaff' };
      const cx = 400, cy = 110, radius = 70;

      let elementsHtml = '';
      const points = [];

      kinds.forEach((kind, i) => {
        const angle = (Math.PI * 2 * i / kinds.length) - Math.PI / 2;
        const px = cx + Math.cos(angle) * (radius + (i % 2) * 20);
        const py = cy + Math.sin(angle) * (radius * 0.7 + (i % 2) * 10);
        points.push({ kind, x: px, y: py, count: communityCounts[kind] || 0 });
      });

      // Aggregate edges between points
      for (let i = 0; i < points.length; i++) {
        for (let j = i + 1; j < points.length; j++) {
          elementsHtml += `<line x1="${points[i].x}" y1="${points[i].y}" x2="${points[j].x}" y2="${points[j].y}" stroke="#486a8a" stroke-dasharray="3 4" stroke-opacity="0.5" stroke-width="1.2"/>`;
        }
      }

      // Community nodes
      points.forEach(p => {
        const color = colors[p.kind] || '#63d8e5';
        elementsHtml += `
          <g transform="translate(${p.x} ${p.y})">
            <circle r="22" fill="#091c30" stroke="${color}" stroke-width="2.5" filter="drop-shadow(0 0 5px ${color})"/>
            <text y="-2" fill="#fff" font-size="11" font-weight="600" text-anchor="middle">${p.kind}</text>
            <text y="12" fill="#91b6d2" font-size="9" text-anchor="middle">${p.count} 条</text>
          </g>
        `;
      });

      svg.innerHTML = elementsHtml;
    } catch (err) {
      if (svg) svg.innerHTML = `<text x="400" y="110" fill="#ff9999" text-anchor="middle">地图缩略图加载失败: ${err.message}</text>`;
    }
  }

  // 5. 项目列表 (Project List Card)
  function renderSysProjects(projects) {
    const target = document.getElementById('sysProjectsList');
    if (!target) return;

    try {
      if (!projects || !projects.length) {
        target.innerHTML = '<div class="muted">暂无项目</div>';
        return;
      }

      target.innerHTML = projects.map(p => {
        const updateStr = p.updatedAt ? new Date(p.updatedAt).toLocaleString('zh-CN') : '暂无记录';
        return `
          <button class="note sys-project-item" data-project-id="${p.id}" style="display:flex;justify-content:space-between;align-items:center;padding:10px;margin:4px 0;background:#0d1b2a;border:1px solid #29425a;border-radius:8px">
            <span>
              <b style="color:#e9f5ff;font-size:13px">${p.name}</b>
              <span style="color:#8ea2b4;font-size:11px;display:block;margin-top:2px">${p.description || '无描述'}</span>
            </span>
            <span style="text-align:right">
              <span class="badge" style="background:#17344f;color:#7ee2a8">${p.noteCount} 条笔记</span>
              <small class="muted" style="display:block;margin-top:4px;font-size:10px">${updateStr}</small>
            </span>
          </button>
        `;
      }).join('');

      target.querySelectorAll('[data-project-id]').forEach(btn => {
        btn.onclick = (e) => {
          e.stopPropagation();
          const pid = btn.dataset.projectId;
          if (typeof window.loadSelectedProject === 'function') {
            window.loadSelectedProject(pid);
          }
          if (typeof window.selectView === 'function') {
            window.selectView('overview');
          }
        };
      });
    } catch (err) {
      if (target) target.innerHTML = `<div class="muted" style="color:#ff9999">项目列表渲染失败: ${err.message}</div>`;
    }
  }

  // 6. 最近事件 (Recent Events)
  async function loadSysRecentEvents() {
    const target = document.getElementById('sysRecentList');
    if (!target) return;

    try {
      const data = await fetchJsonWithTimeout('/api/usage/recent?limit=8');
      const events = data.events || [];
      if (!events.length) {
        target.innerHTML = '<div class="muted">暂无最近系统事件</div>';
        return;
      }

      target.innerHTML = events.map(e => {
        const timeStr = e.createdAt ? new Date(e.createdAt).toLocaleTimeString('zh-CN') : '';
        const statusColor = e.success === 1 ? '#7ee2a8' : '#ff9999';
        const statusText = e.success === 1 ? '成功' : '失败';
        return `
          <div class="autolink-row" style="padding:6px 10px;margin:4px 0">
            <span>
              <b style="font-size:12px">${e.eventType || 'event'}</b>
              <small class="muted" style="margin-left:6px">${e.source || ''}</small>
            </span>
            <span>
              <span style="color:${statusColor};font-size:11px;margin-right:8px">${statusText}</span>
              <small class="muted">${timeStr}</small>
            </span>
          </div>
        `;
      }).join('');
    } catch (err) {
      target.innerHTML = `<div class="muted" style="color:#ff9999">最近事件加载失败: ${err.message}</div>`;
    }
  }

  // 7. 系统健康 (System Health)
  async function loadSysHealth() {
    const modelHealth = document.getElementById('sysModelHealth');
    const indexHealth = document.getElementById('sysIndexHealth');
    const proposalHealth = document.getElementById('sysProposalHealth');

    // Model health
    if (modelHealth) {
      try {
        const data = await fetchJsonWithTimeout('/api/model-config');
        const active = data.connections?.find(c => c.id === data.activeConnectionId);
        if (active) {
          modelHealth.innerHTML = `<span style="color:#7ee2a8">✓ ${active.name || '已配置'}</span>`;
        } else {
          modelHealth.innerHTML = '<span style="color:#ffb36b">未配置默认模型</span>';
        }
      } catch (err) {
        modelHealth.innerHTML = `<span style="color:#ff9999">错误: ${err.message}</span>`;
      }
    }

    // Index health
    if (indexHealth) {
      try {
        const data = await fetchJsonWithTimeout('/api/index');
        const vReady = data.vectorStatus === 'ready';
        indexHealth.innerHTML = `<span style="color:${vReady ? '#7ee2a8' : '#ffb36b'}">${vReady ? '✓ 向量就绪' : '索引正常 (向量未就绪)'} · ${data.documents?.length || 0} 篇</span>`;
      } catch (err) {
        indexHealth.innerHTML = `<span style="color:#ff9999">错误: ${err.message}</span>`;
      }
    }

    // Bridge ingest health
    if (proposalHealth) {
      try {
        const data = await fetchJsonWithTimeout('/api/sync/bridge/status');
        const bySource = data.bySource || {};
        const total = ['codex', 'trae', 'hermes', 'antigravity'].reduce(
          (sum, key) => sum + Number((bySource[key] && bySource[key].count) || 0), 0
        );
        proposalHealth.innerHTML = `<span style="color:#7ee2a8">✓ 已启用 · ${total} 条直连笔记</span>`;
      } catch (err) {
        proposalHealth.innerHTML = `<span style="color:#ff9999">错误: ${err.message}</span>`;
      }
    }
  }

  // Master System Overview Loader
  window.loadSystemOverview = function () {
    loadSysStats();
    loadSysUsageSummary();
    loadSysRecentEvents();
    loadSysHealth();
  };

  // Bind map thumbnail preview click
  document.addEventListener('DOMContentLoaded', () => {
    const mapCard = document.getElementById('sysMapPreviewCard');
    if (mapCard) {
      mapCard.onclick = () => {
        if (typeof window.selectView === 'function') {
          window.selectView('brain');
        }
      };
    }
  });

})();
