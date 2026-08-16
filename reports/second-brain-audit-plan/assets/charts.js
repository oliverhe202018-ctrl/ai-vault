(function() {
  var style = getComputedStyle(document.documentElement);
  var accent = style.getPropertyValue('--accent').trim();
  var accent2 = style.getPropertyValue('--accent2').trim();
  var ink = style.getPropertyValue('--ink').trim();
  var muted = style.getPropertyValue('--muted').trim();
  var rule = style.getPropertyValue('--rule').trim();
  var bg2 = style.getPropertyValue('--bg2').trim();

  var base = {
    animation: false,
    textStyle: { color: ink, fontFamily: 'Segoe UI, Microsoft YaHei, sans-serif' }
  };

  // 图 1 · kind 分布
  var c1 = echarts.init(document.getElementById('chart-kind'), null, { renderer: 'svg' });
  c1.setOption(Object.assign({}, base, {
    tooltip: { trigger: 'axis', axisPointer: { type: 'shadow' }, appendToBody: true },
    grid: { left: 8, right: 30, top: 30, bottom: 8, containLabel: true },
    xAxis: { type: 'category', data: ['研究', '知识', 'SOP', '决策', '项目背景'], axisLine: { lineStyle: { color: rule } }, axisLabel: { color: muted } },
    yAxis: { type: 'value', splitLine: { lineStyle: { color: rule } }, axisLabel: { color: muted } },
    series: [{
      type: 'bar', barWidth: '52%',
      data: [2260, 187, 117, 87, 86],
      itemStyle: { color: function(p) { return p.dataIndex === 0 ? accent2 : accent; }, borderRadius: [3, 3, 0, 0] },
      label: { show: true, position: 'top', color: ink, fontWeight: 600 }
    }]
  }));

  // 图 2 · source 分布
  var c2 = echarts.init(document.getElementById('chart-source'), null, { renderer: 'svg' });
  c2.setOption(Object.assign({}, base, {
    tooltip: { trigger: 'axis', axisPointer: { type: 'shadow' }, appendToBody: true },
    grid: { left: 8, right: 40, top: 20, bottom: 8, containLabel: true },
    xAxis: { type: 'value', splitLine: { lineStyle: { color: rule } }, axisLabel: { color: muted } },
    yAxis: { type: 'category', inverse: true, data: ['其他', 'save-memory-manual', 'agent-propose', 'idle', 'session-sync:codex', 'session-sync:hermes', 'session-sync:trae', '(空来源)'], axisLine: { lineStyle: { color: rule } }, axisLabel: { color: muted } },
    series: [{
      type: 'bar', barWidth: '60%',
      data: [10, 21, 53, 207, 252, 385, 686, 1123],
      itemStyle: { color: function(p) { return p.dataIndex >= 7 ? accent2 : (p.dataIndex >= 4 ? accent : muted); }, borderRadius: [0, 3, 3, 0] },
      label: { show: true, position: 'right', color: ink, fontWeight: 600 }
    }]
  }));

  // 图 3 · 日增趋势
  var c3 = echarts.init(document.getElementById('chart-growth'), null, { renderer: 'svg' });
  c3.setOption(Object.assign({}, base, {
    tooltip: { trigger: 'axis', appendToBody: true },
    grid: { left: 8, right: 30, top: 30, bottom: 8, containLabel: true },
    xAxis: { type: 'category', data: ['07-30', '07-31', '08-02', '08-03', '08-04', '08-05', '08-07', '08-08', '08-09', '08-10', '08-11', '08-14', '08-15', '08-16'], axisLine: { lineStyle: { color: rule } }, axisLabel: { color: muted } },
    yAxis: { type: 'value', splitLine: { lineStyle: { color: rule } }, axisLabel: { color: muted } },
    series: [{
      type: 'bar', barWidth: '55%',
      data: [23, 2, 192, 199, 287, 422, 192, 191, 190, 193, 198, 458, 190, 0],
      itemStyle: { color: function(p) { return p.value >= 400 ? accent2 : accent; }, borderRadius: [3, 3, 0, 0] },
      label: { show: true, position: 'top', color: muted, fontSize: 10 }
    }]
  }));

  // 图 4 · 规模外推
  var c4 = echarts.init(document.getElementById('chart-scale'), null, { renderer: 'svg' });
  c4.setOption(Object.assign({}, base, {
    tooltip: { trigger: 'axis', appendToBody: true },
    legend: { data: ['向量行数（万）', '库体积（GB）'], textStyle: { color: muted }, top: 0 },
    grid: { left: 8, right: 8, top: 40, bottom: 8, containLabel: true },
    xAxis: { type: 'category', data: ['2,737 条（当前）', '1 万条', '5 万条'], axisLine: { lineStyle: { color: rule } }, axisLabel: { color: muted } },
    yAxis: [
      { type: 'value', name: '向量（万）', nameTextStyle: { color: muted }, splitLine: { lineStyle: { color: rule } }, axisLabel: { color: muted } },
      { type: 'value', name: 'GB', nameTextStyle: { color: muted }, splitLine: { show: false }, axisLabel: { color: muted } }
    ],
    series: [
      { name: '向量行数（万）', type: 'bar', barWidth: '40%', data: [11.6, 42.3, 211.6], itemStyle: { color: accent, borderRadius: [3, 3, 0, 0] }, label: { show: true, position: 'top', color: ink, fontWeight: 600 } },
      { name: '库体积（GB）', type: 'line', yAxisIndex: 1, data: [0.75, 2.7, 13.7], itemStyle: { color: accent2 }, lineStyle: { color: accent2, width: 2 }, symbolSize: 7, label: { show: true, color: accent2, fontWeight: 600 } }
    ]
  }));

  [c1, c2, c3, c4].forEach(function(c) {
    window.addEventListener('resize', function() { c.resize(); });
  });
})();
