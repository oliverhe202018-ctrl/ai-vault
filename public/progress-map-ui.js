(function () {
  'use strict';

  if (window.ProgressMapUI) return;

  const STATUS_LABELS = {
    planned: '待启动',
    in_progress: '进行中',
    partial: '部分完成',
    blocked: '阻塞',
    done: '已完成'
  };
  const STATUSES = Object.keys(STATUS_LABELS);
  const state = {
    initialized: false,
    loading: false,
    days: 14,
    view: 'edit',
    data: null,
    from: null,
    to: null,
    nextCursor: null,
    hasMore: false,
    addingPlan: null,
    editingDay: null,
    error: null
  };

  function esc(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, ch => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[ch]));
  }

  function toast(message) {
    try {
      if (typeof window.toast === 'function') return window.toast(message);
    } catch {}
    console.log('[ProgressMap]', message);
  }

  function root() {
    return document.getElementById('progressMapRoot');
  }

  function projectDomId(id) {
    return 'pm-project-' + String(id || '').replace(/[^a-zA-Z0-9_-]/g, '_');
  }

  function shiftDate(date, days) {
    const [year, month, day] = String(date).split('-').map(Number);
    const next = new Date(Date.UTC(year, month - 1, day + Number(days || 0)));
    const pad = value => String(value).padStart(2, '0');
    return `${next.getUTCFullYear()}-${pad(next.getUTCMonth() + 1)}-${pad(next.getUTCDate())}`;
  }

  function formatTime(value) {
    if (!value) return '—';
    try { return new Date(value).toLocaleString('zh-CN'); } catch { return String(value); }
  }

  async function api(path, options) {
    const opts = Object.assign({}, options || {});
    opts.headers = Object.assign({ 'Content-Type': 'application/json' }, opts.headers || {});
    const response = await fetch(path, opts);
    const text = await response.text();
    let payload = null;
    try { payload = text ? JSON.parse(text) : null; } catch { payload = { raw: text }; }
    if (!response.ok) {
      const message = (payload && payload.error) || response.statusText || `HTTP ${response.status}`;
      throw new Error(message);
    }
    return payload;
  }

  function statusOptions(selected) {
    return STATUSES.map(status =>
      `<option value="${status}"${status === selected ? ' selected' : ''}>${STATUS_LABELS[status]}</option>`
    ).join('');
  }

  function priorityOptions(selected) {
    return [1, 2, 3, 4, 5].map(priority =>
      `<option value="${priority}"${Number(selected) === priority ? ' selected' : ''}>P${priority}</option>`
    ).join('');
  }

  function renderToolbar() {
    const data = state.data;
    const rangeButtons = [7, 14, 30, 90].map(days =>
      `<button class="pm-btn${state.days === days ? ' active' : ''}" data-action="range" data-days="${days}">${days} 天</button>`
    ).join('');
    const earlier = state.hasMore
      ? '<button class="pm-btn" data-action="load-earlier">加载更早</button>'
      : '';
    return `
      <div class="pm-toolbar">
        <div class="pm-toolbar-group">${rangeButtons}${earlier}</div>
        <div class="pm-toolbar-group">
          <button class="pm-btn primary" data-action="refresh-today">刷新今日</button>
          <button class="pm-btn" data-action="copy-md">复制 Markdown</button>
          <button class="pm-btn" data-action="download-md">下载 PROGRESS_MAP.md</button>
          <button class="pm-btn${state.view === 'edit' ? ' active' : ''}" data-action="view-edit">交互编辑</button>
          <button class="pm-btn${state.view === 'doc' ? ' active' : ''}" data-action="view-doc">纯文档预览</button>
        </div>
      </div>
      <div class="pm-meta">
        时区：${esc(data.timezone)} · 范围：${esc(data.range.from)} ~ ${esc(data.range.to)}（${data.range.days} 天）
        · 生成：${esc(formatTime(data.generatedAt))}
        · 项目 ${data.totals.projects} · 计划 ${data.totals.planItems} · 阻塞 ${data.totals.blocked}
      </div>
    `;
  }

  function renderOverview(data) {
    const cutoff = shiftDate(data.range.to, -6);
    const rows = data.projects.map(project => {
      const recent = project.days.find(day => day.summary && day.date >= cutoff)
        || project.days.find(day => day.summary);
      const recentText = recent ? recent.summary : '—';
      return `
        <tr>
          <td><button class="pm-link" data-action="scroll-project" data-project="${esc(project.id)}">${esc(project.name)}</button><br><span class="pm-project-id">${esc(project.id)}</span></td>
          <td>${esc(project.lastActivityDate || '—')}</td>
          <td>${project.plan.done}/${project.plan.total} (${project.plan.completionPct}%)</td>
          <td>${project.plan.byStatus.in_progress || 0}</td>
          <td>${project.plan.byStatus.blocked || 0}</td>
          <td>${esc(recentText)}</td>
        </tr>`;
    }).join('');
    return `
      <div class="pm-table-wrap" style="margin-bottom:8px">
        <table class="pm-table">
          <thead><tr><th>项目</th><th>最近活动</th><th>计划完成</th><th>进行中</th><th>阻塞</th><th>最近 7 日推进</th></tr></thead>
          <tbody>${rows || '<tr><td colspan="6" class="pm-empty">暂无活跃项目</td></tr>'}</tbody>
        </table>
      </div>
    `;
  }

  function renderSuggestions(project) {
    const suggestions = [];
    for (const item of project.planItems || []) {
      for (const suggestion of item.suggestions || []) {
        suggestions.push({ ...suggestion, planTitle: item.title });
      }
    }
    if (!suggestions.length) return '';
    return `
      <div class="pm-suggestions">
        <h4>待处理的计划建议（只提示，不自动改写）</h4>
        ${suggestions.map(suggestion => `
          <div class="pm-suggestion">
            <span>计划「${esc(suggestion.planTitle)}」建议改为 <b>${esc(STATUS_LABELS[suggestion.suggestedStatus] || suggestion.suggestedStatus)}</b></span>
            <span class="pm-suggestion-reason">${esc(suggestion.reason || '')}</span>
            <button class="pm-btn primary" data-action="apply-suggestion" data-suggestion="${esc(suggestion.id)}">采纳</button>
            <button class="pm-btn" data-action="dismiss-suggestion" data-suggestion="${esc(suggestion.id)}">忽略</button>
          </div>`).join('')}
      </div>`;
  }

  function renderPlanTable(project) {
    const rows = (project.planItems || []).map((item, index) => `
      <tr data-plan-row="${esc(item.id)}">
        <td>
          <select data-plan-status data-plan-id="${esc(item.id)}" data-plan-project="${esc(project.id)}">${statusOptions(item.status)}</select>
        </td>
        <td>
          <select data-plan-priority data-plan-id="${esc(item.id)}" data-plan-project="${esc(project.id)}">${priorityOptions(item.priority)}</select>
        </td>
        <td><input data-plan-field="title" data-plan-id="${esc(item.id)}" data-plan-project="${esc(project.id)}" value="${esc(item.title)}" aria-label="计划标题"></td>
        <td><textarea data-plan-field="progressNote" data-plan-id="${esc(item.id)}" data-plan-project="${esc(project.id)}" rows="2" aria-label="当前进展">${esc(item.progressNote)}</textarea></td>
        <td><textarea data-plan-field="remainingGaps" data-plan-id="${esc(item.id)}" data-plan-project="${esc(project.id)}" rows="2" aria-label="还需要什么">${esc(item.remainingGaps)}</textarea></td>
        <td class="pm-col-actions">
          <button class="pm-icon-btn" data-action="move-plan" data-plan-id="${esc(item.id)}" data-project="${esc(project.id)}" data-direction="-1" ${index === 0 ? 'disabled' : ''} title="上移">↑</button>
          <button class="pm-icon-btn" data-action="move-plan" data-plan-id="${esc(item.id)}" data-project="${esc(project.id)}" data-direction="1" ${index === project.planItems.length - 1 ? 'disabled' : ''} title="下移">↓</button>
          <button class="pm-icon-btn danger" data-action="delete-plan" data-plan-id="${esc(item.id)}" data-project="${esc(project.id)}" title="删除">×</button>
        </td>
      </tr>`).join('');
    return `
      <div class="pm-table-wrap">
        <table class="pm-table pm-plan-table">
          <thead><tr><th class="pm-col-status">状态</th><th class="pm-col-priority">优先级</th><th>事项</th><th>当前进展</th><th>还差什么 / remaining_gaps</th><th class="pm-col-actions">排序/删除</th></tr></thead>
          <tbody>${rows || '<tr><td colspan="6" class="pm-empty">还没有后续计划，点击下方「添加计划」。</td></tr>'}</tbody>
        </table>
      </div>
      ${state.addingPlan === project.id ? renderAddPlanForm(project) : ''}
    `;
  }

  function renderAddPlanForm(project) {
    return `
      <div class="pm-add-form" data-add-plan-project="${esc(project.id)}">
        <input data-new-plan-field="title" placeholder="计划标题（必填）">
        <select data-new-plan-field="status">${statusOptions('planned')}</select>
        <select data-new-plan-field="priority">${priorityOptions(3)}</select>
        <textarea class="pm-span-3" data-new-plan-field="progressNote" rows="2" placeholder="当前进展（可选）"></textarea>
        <textarea class="pm-span-3" data-new-plan-field="remainingGaps" rows="2" placeholder="还需要哪些条件/步骤才能完成（可选）"></textarea>
        <div class="pm-span-3" style="display:flex;gap:8px;justify-content:flex-end">
          <button class="pm-btn" data-action="cancel-new-plan">取消</button>
          <button class="pm-btn primary" data-action="save-new-plan" data-project="${esc(project.id)}">保存计划</button>
        </div>
      </div>`;
  }

  function renderDaily(project) {
    const days = (project.days || []).filter(day => day.summary || day.isLocked || day.status === 'error');
    if (!days.length) return '<div class="pm-empty">统计范围内无归档活动。</div>';
    return `<div class="pm-daily-list">${days.map(day => {
      const key = `${project.id}|${day.date}`;
      const editing = state.editingDay === key;
      const badges = [
        day.isLocked ? '<span class="pm-badge locked">已锁定</span>' : '',
        day.status === 'error' ? '<span class="pm-badge error">生成失败</span>' : '',
        day.status === 'ok' && !day.isLocked ? '<span class="pm-badge">自动生成</span>' : ''
      ].join('');
      return `
        <div class="pm-day" data-day-key="${esc(key)}">
          <div class="pm-day-head">
            <span class="pm-day-date">${esc(day.date)}</span>
            <span>${badges}</span>
          </div>
          ${editing
            ? `<textarea class="pm-daily-editor" data-daily-editor rows="4">${esc(day.summary)}</textarea>
               <div class="pm-day-actions">
                 <button class="pm-btn primary" data-action="save-daily" data-project="${esc(project.id)}" data-date="${esc(day.date)}">保存并锁定</button>
                 <button class="pm-btn" data-action="cancel-daily">取消</button>
               </div>`
            : `<div class="pm-day-summary">${esc(day.summary || '（无新增）')}</div>
               <div class="pm-day-meta">依据 ${day.sourceCount || 0} 条笔记${day.sourceNoteIds && day.sourceNoteIds.length ? `（${esc(day.sourceNoteIds.slice(0, 8).join('、'))}）` : ''}</div>
               <div class="pm-day-actions">
                 <button class="pm-btn" data-action="edit-daily" data-project="${esc(project.id)}" data-date="${esc(day.date)}">编辑摘要</button>
                 ${day.isLocked ? `<button class="pm-btn" data-action="unlock-daily" data-project="${esc(project.id)}" data-date="${esc(day.date)}">解锁</button>` : ''}
                 <button class="pm-btn" data-action="refresh-daily" data-project="${esc(project.id)}" data-date="${esc(day.date)}">刷新单日</button>
               </div>`}
        </div>`;
    }).join('')}</div>`;
  }

  function renderProject(project) {
    return `
      <section class="pm-project" id="${projectDomId(project.id)}" data-project-block="${esc(project.id)}">
        <div class="pm-project-head">
          <div>
            <h3>${esc(project.name)} <span class="pm-project-id">${esc(project.id)}</span></h3>
            <div class="pm-project-desc">${esc(project.description || '暂无项目说明')}</div>
          </div>
          <div class="pm-meta">计划 ${project.plan.done}/${project.plan.total}（${project.plan.completionPct}%）· 阻塞 ${project.plan.byStatus.blocked || 0}</div>
        </div>
        ${renderSuggestions(project)}
        <div class="pm-section-title">
          <h4>后续推进计划</h4>
          <button class="pm-btn" data-action="add-plan" data-project="${esc(project.id)}">＋ 添加计划</button>
        </div>
        ${renderPlanTable(project)}
        <div class="pm-section-title"><h4>每日推进记录</h4></div>
        ${renderDaily(project)}
      </section>
    `;
  }

  function renderEdit() {
    const data = state.data;
    return renderOverview(data) + data.projects.map(renderProject).join('');
  }

  function renderDoc() {
    const markdown = state.data.markdown || '';
    return `<div class="pm-doc"><pre>${esc(markdown)}</pre></div>`;
  }

  function render() {
    const container = root();
    if (!container) return;
    if (state.error && !state.data) {
      container.innerHTML = `<div class="pm-error">${esc(state.error)}</div>`;
      return;
    }
    if (!state.data) {
      container.innerHTML = `<div class="pm-loading">正在读取进程地图…</div>`;
      return;
    }
    const errorBanner = state.error ? `<div class="pm-error">${esc(state.error)}</div>` : '';
    container.innerHTML = errorBanner + renderToolbar() + (state.view === 'doc' ? renderDoc() : renderEdit());
    if (state.loading) {
      const toolbar = container.querySelector('.pm-toolbar');
      if (toolbar) toolbar.setAttribute('aria-busy', 'true');
    }
  }

  function mergeData(next) {
    if (!state.data) { state.data = next; return; }
    const existing = new Map(state.data.projects.map(project => [project.id, project]));
    for (const project of next.projects) {
      const target = existing.get(project.id);
      if (!target) {
        state.data.projects.push(project);
        continue;
      }
      const dates = new Set((target.days || []).map(day => day.date));
      for (const day of project.days || []) {
        if (!dates.has(day.date)) target.days.push(day);
      }
      target.days.sort((left, right) => right.date.localeCompare(left.date));
      target.planItems = project.planItems;
      target.plan = project.plan;
      target.lastActivityDate = project.lastActivityDate;
      target.description = project.description;
    }
    state.data.totals = {
      projects: state.data.projects.length,
      activeDays: state.data.projects.reduce((sum, project) => sum + (project.days || []).filter(day => day.summary).length, 0),
      planItems: state.data.projects.reduce((sum, project) => sum + (project.planItems || []).length, 0),
      blocked: state.data.projects.reduce((sum, project) => sum + (project.plan && project.plan.byStatus.blocked || 0), 0),
      done: state.data.projects.reduce((sum, project) => sum + (project.plan && project.plan.byStatus.done || 0), 0)
    };
  }

  async function refreshMarkdown() {
    if (!state.from || !state.to) return;
    const params = new URLSearchParams({ from: state.from, to: state.to });
    const response = await fetch('/api/progress-map/export?' + params.toString());
    if (response.ok) state.data.markdown = await response.text();
  }

  async function load(append) {
    if (state.loading) return;
    state.loading = true;
    state.error = null;
    render();
    try {
      const params = new URLSearchParams({ days: String(state.days), includeMarkdown: '1' });
      if (append && state.nextCursor) params.set('cursor', state.nextCursor);
      const data = await api('/api/progress-map?' + params.toString());
      if (append && state.data) {
        mergeData(data);
        state.from = data.range.from;
      } else {
        state.data = data;
        state.from = data.range.from;
        state.to = data.range.to;
      }
      state.nextCursor = data.nextCursor || null;
      state.hasMore = Boolean(data.hasMore);
      if (append) await refreshMarkdown();
    } catch (error) {
      state.error = error.message || '读取进程地图失败';
    } finally {
      state.loading = false;
      render();
    }
  }

  function findPlan(planId) {
    for (const project of state.data.projects) {
      const item = (project.planItems || []).find(plan => plan.id === planId);
      if (item) return { project, item };
    }
    return null;
  }

  async function savePlanField(target) {
    const planId = target.dataset.planId;
    const field = target.dataset.planField;
    const found = findPlan(planId);
    if (!found) return;
    if (field === 'title' && !String(target.value || '').trim()) {
      toast('计划标题不能为空');
      target.value = found.item.title;
      return;
    }
    const body = {};
    body[field] = target.value;
    try {
      const payload = await api(`/api/progress-map/plans/${encodeURIComponent(planId)}`, {
        method: 'PUT',
        body: JSON.stringify(body)
      });
      if (payload && payload.item) {
        Object.assign(found.item, payload.item);
      }
      toast('已保存');
    } catch (error) {
      toast('保存失败：' + error.message);
      await load(false);
    }
  }

  async function savePlanStatus(target) {
    const planId = target.dataset.planId;
    const found = findPlan(planId);
    if (!found) return;
    try {
      const payload = await api(`/api/progress-map/plans/${encodeURIComponent(planId)}`, {
        method: 'PUT',
        body: JSON.stringify({ status: target.value })
      });
      if (payload && payload.item) Object.assign(found.item, payload.item);
      toast('状态已更新');
      await load(false);
    } catch (error) {
      toast('状态更新失败：' + error.message);
      await load(false);
    }
  }

  async function savePlanPriority(target) {
    const planId = target.dataset.planId;
    const found = findPlan(planId);
    if (!found) return;
    try {
      const payload = await api(`/api/progress-map/plans/${encodeURIComponent(planId)}`, {
        method: 'PUT',
        body: JSON.stringify({ priority: Number(target.value) })
      });
      if (payload && payload.item) Object.assign(found.item, payload.item);
      toast('优先级已更新');
    } catch (error) {
      toast('优先级更新失败：' + error.message);
      await load(false);
    }
  }

  async function refreshToday() {
    if (state.loading) return;
    try {
      const payload = await api('/api/progress-map/refresh', { method: 'POST', body: '{}' });
      const counts = {};
      for (const item of payload.results || []) counts[item.status] = (counts[item.status] || 0) + 1;
      toast('刷新完成：' + Object.entries(counts).map(([key, value]) => `${key}=${value}`).join('，'));
      await load(false);
    } catch (error) {
      toast('刷新失败：' + error.message);
    }
  }

  async function exportMarkdown(copy) {
    try {
      const params = new URLSearchParams();
      if (state.from && state.to) {
        params.set('from', state.from);
        params.set('to', state.to);
      } else {
        params.set('days', String(state.days));
      }
      const response = await fetch('/api/progress-map/export?' + params.toString());
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const text = await response.text();
      if (copy) {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          await navigator.clipboard.writeText(text);
        } else {
          const area = document.createElement('textarea');
          area.value = text;
          document.body.appendChild(area);
          area.select();
          document.execCommand('copy');
          area.remove();
        }
        toast('Markdown 已复制');
      } else {
        const blob = new Blob([text], { type: 'text/markdown;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = 'PROGRESS_MAP.md';
        document.body.appendChild(anchor);
        anchor.click();
        anchor.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        toast('PROGRESS_MAP.md 已下载');
      }
    } catch (error) {
      toast('导出失败：' + error.message);
    }
  }

  async function onClick(event) {
    const target = event.target.closest('[data-action]');
    if (!target) return;
    const action = target.dataset.action;
    if (action === 'range') {
      state.days = Number(target.dataset.days) || 14;
      state.data = null;
      state.nextCursor = null;
      state.hasMore = false;
      state.from = null;
      state.to = null;
      await load(false);
      return;
    }
    if (action === 'load-earlier') {
      await load(true);
      return;
    }
    if (action === 'refresh-today') {
      await refreshToday();
      return;
    }
    if (action === 'copy-md') {
      await exportMarkdown(true);
      return;
    }
    if (action === 'download-md') {
      await exportMarkdown(false);
      return;
    }
    if (action === 'view-edit') {
      state.view = 'edit';
      render();
      return;
    }
    if (action === 'view-doc') {
      state.view = 'doc';
      render();
      return;
    }
    if (action === 'scroll-project') {
      const section = document.getElementById(projectDomId(target.dataset.project));
      if (section) section.scrollIntoView({ behavior: 'smooth', block: 'start' });
      return;
    }
    if (action === 'add-plan') {
      state.addingPlan = target.dataset.project;
      render();
      const form = root().querySelector('[data-add-plan-project]');
      const input = form && form.querySelector('[data-new-plan-field="title"]');
      if (input) input.focus();
      return;
    }
    if (action === 'cancel-new-plan') {
      state.addingPlan = null;
      render();
      return;
    }
    if (action === 'save-new-plan') {
      const projectId = target.dataset.project;
      const form = root().querySelector(`[data-add-plan-project="${CSS.escape(projectId)}"]`);
      if (!form) return;
      const value = field => {
        const el = form.querySelector(`[data-new-plan-field="${field}"]`);
        return el ? el.value : '';
      };
      const title = value('title').trim();
      if (!title) { toast('计划标题不能为空'); return; }
      try {
        await api('/api/progress-map/plans', {
          method: 'POST',
          body: JSON.stringify({
            projectId,
            title,
            status: value('status') || 'planned',
            priority: Number(value('priority')) || 3,
            progressNote: value('progressNote'),
            remainingGaps: value('remainingGaps')
          })
        });
        state.addingPlan = null;
        toast('计划已创建');
        await load(false);
      } catch (error) {
        toast('创建失败：' + error.message);
      }
      return;
    }
    if (action === 'delete-plan') {
      if (!window.confirm('确定删除这个计划项？')) return;
      try {
        await api(`/api/progress-map/plans/${encodeURIComponent(target.dataset.planId)}`, { method: 'DELETE' });
        toast('计划已删除');
        await load(false);
      } catch (error) {
        toast('删除失败：' + error.message);
      }
      return;
    }
    if (action === 'move-plan') {
      const project = state.data.projects.find(item => item.id === target.dataset.project);
      if (!project) return;
      const ids = (project.planItems || []).map(item => item.id);
      const index = ids.indexOf(target.dataset.planId);
      const next = index + Number(target.dataset.direction || 0);
      if (index < 0 || next < 0 || next >= ids.length) return;
      [ids[index], ids[next]] = [ids[next], ids[index]];
      try {
        await api('/api/progress-map/plans/reorder', {
          method: 'POST',
          body: JSON.stringify({ projectId: project.id, orderedIds: ids })
        });
        await load(false);
      } catch (error) {
        toast('排序失败：' + error.message);
      }
      return;
    }
    if (action === 'apply-suggestion' || action === 'dismiss-suggestion') {
      const suffix = action === 'apply-suggestion' ? 'apply' : 'dismiss';
      try {
        await api(`/api/progress-map/suggestions/${encodeURIComponent(target.dataset.suggestion)}/${suffix}`, { method: 'POST' });
        toast(action === 'apply-suggestion' ? '建议已采纳' : '建议已忽略');
        await load(false);
      } catch (error) {
        toast('处理建议失败：' + error.message);
      }
      return;
    }
    if (action === 'edit-daily') {
      state.editingDay = `${target.dataset.project}|${target.dataset.date}`;
      render();
      const editor = root().querySelector('[data-daily-editor]');
      if (editor) editor.focus();
      return;
    }
    if (action === 'cancel-daily') {
      state.editingDay = null;
      render();
      return;
    }
    if (action === 'save-daily') {
      const projectId = target.dataset.project;
      const date = target.dataset.date;
      const editor = root().querySelector(`[data-day-key="${CSS.escape(`${projectId}|${date}`)}"] [data-daily-editor]`);
      if (!editor) return;
      try {
        await api(`/api/progress-map/daily/${encodeURIComponent(projectId)}/${encodeURIComponent(date)}`, {
          method: 'PUT',
          body: JSON.stringify({ editedSummary: editor.value, isLocked: true })
        });
        state.editingDay = null;
        toast('摘要已保存并锁定');
        await load(false);
      } catch (error) {
        toast('保存失败：' + error.message);
      }
      return;
    }
    if (action === 'unlock-daily') {
      try {
        await api(`/api/progress-map/daily/${encodeURIComponent(target.dataset.project)}/${encodeURIComponent(target.dataset.date)}/lock`, { method: 'DELETE' });
        toast('已解锁；自动摘要将可再次生成');
        await load(false);
      } catch (error) {
        toast('解锁失败：' + error.message);
      }
      return;
    }
    if (action === 'refresh-daily') {
      try {
        await api('/api/progress-map/refresh', {
          method: 'POST',
          body: JSON.stringify({ projectId: target.dataset.project, date: target.dataset.date, force: true })
        });
        toast('单日摘要已刷新');
        await load(false);
      } catch (error) {
        toast('刷新失败：' + error.message);
      }
    }
  }

  function onChange(event) {
    const target = event.target;
    if (target.matches('[data-plan-field]')) {
      savePlanField(target);
      return;
    }
    if (target.matches('[data-plan-status]')) {
      savePlanStatus(target);
      return;
    }
    if (target.matches('[data-plan-priority]')) {
      savePlanPriority(target);
    }
  }

  function onKeydown(event) {
    if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
      if (event.target.matches('[data-daily-editor]')) {
        const button = event.target.closest('.pm-day').querySelector('[data-action="save-daily"]');
        if (button) { event.preventDefault(); button.click(); }
      } else if (event.target.matches('[data-plan-field]')) {
        event.preventDefault();
        event.target.blur();
      }
    }
    if (event.key === 'Escape' && event.target.matches('[data-daily-editor]')) {
      state.editingDay = null;
      render();
    }
  }

  function bind() {
    const container = root();
    if (!container) return;
    container.addEventListener('click', onClick);
    container.addEventListener('change', onChange);
    container.addEventListener('keydown', onKeydown);
  }

  function init() {
    if (!root()) return;
    if (state.initialized) {
      if (!state.data && !state.loading) load(false);
      return;
    }
    state.initialized = true;
    bind();
    load(false);
  }

  window.ProgressMapUI = { init, load, state };
})();
