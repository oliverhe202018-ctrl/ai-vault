/* Real health and progress; API errors remain visible after the toast disappears. */
(() => {
  const button=document.getElementById('rebuildVectors');
  if(!button) return;
  const panel=document.createElement('div');
  panel.id='vectorRepairProgress';
  panel.className='muted';
  panel.style.marginTop='12px';
  button.parentElement.after(panel);
  const cancel=document.createElement('button');
  cancel.className='btn'; cancel.textContent='中断修复'; cancel.hidden=true;
  button.after(cancel);
  let controller;
  cancel.onclick=()=>controller?.abort();
  async function display() {
    const h=await vaultJson('/api/system/vector-health');
    const c=h.coverage;
    panel.textContent=c ? `有效 chunks：${c.expected}；已有向量：${c.actual}；待补：${c.missing}（复用 ${c.reusable} / 生成 ${c.needsEmbedding}）${h.repair.running?`；已处理 ${h.repair.processed}`:''}` : h.error;
    return h;
  }
  button.onclick=async()=>{
    button.disabled=true; cancel.hidden=false; controller=new AbortController();
    const poll=setInterval(()=>display().catch(()=>{}),2000);
    try {
      const dry=await vaultJson('/api/index/rebuild-vectors',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({dryRun:true})});
      panel.textContent=`干跑：已有分块待补 ${dry.before.coverage.missing}，待新增分块 ${dry.plannedNewChunks}；正在备份后分批修复…`;
      const result=await vaultJson('/api/index/rebuild-vectors',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}',signal:controller.signal});
      await display();
      toast(`向量修复完成：补齐 ${result.processed}，剩余 ${result.after.coverage.missing}`);
      loadIndexPanel();
    } catch(e) {
      panel.textContent=e.name==='AbortError'?'已请求中断。已完成的向量保留，下次点击可续跑。':`向量修复失败：${e.message}`;
      toast(panel.textContent);
    } finally { clearInterval(poll); button.disabled=false;cancel.hidden=true;controller=null; }
  };
  display().catch(e=>{panel.textContent=`向量诊断失败：${e.message}`;});
})();
