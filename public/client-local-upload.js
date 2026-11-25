(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.AIVaultClientLocalUpload = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const DEFAULT_UPLOAD_TIMEOUT_MS = 25 * 1000;
  const DEFAULT_READ_CONCURRENCY = 6;
  const MAX_DECODED_TEXT_SIZE_DRIFT_BYTES = 3; // UTF-8 BOM is removed by File.text().
  const memoryJobIds = new Map();

  function textBytes(content) {
    if (typeof TextEncoder === 'function') return new TextEncoder().encode(content).byteLength;
    return new Blob([content]).size;
  }

  function sourceBytes(candidate) {
    const bytes = Number(candidate?.bytes);
    if (Number.isFinite(bytes) && bytes >= 0) return bytes;
    const fileBytes = Number(candidate?.file?.size);
    return Number.isFinite(fileBytes) && fileBytes >= 0 ? fileBytes : null;
  }

  function requestTimeoutError(timeoutMs = DEFAULT_UPLOAD_TIMEOUT_MS) {
    const seconds = Math.round(timeoutMs / 1000);
    const label = seconds % 60 === 0 ? `${seconds / 60} 分钟` : `${seconds} 秒`;
    return new Error(`上传超时（${label}）；请检查网络后重试`);
  }

  async function uploadClientLocal(options = {}) {
    const config = options.config || {};
    const filter = options.filter;
    const candidates = filter?.selectArchiveFiles ? filter.selectArchiveFiles(options.candidates || [], config) : (options.candidates || []);
    const notify = typeof options.onProgress === 'function' ? options.onProgress : () => {};
    const fetchImpl = options.fetchImpl || fetch;
    const timeoutMs = Number(options.timeoutMs) || DEFAULT_UPLOAD_TIMEOUT_MS;
    const readConcurrency = Math.max(1, Math.min(Number(options.concurrency) || DEFAULT_READ_CONCURRENCY, candidates.length || 1));
    const now = options.now || (() => new Date());
    const nowMs = options.nowMs || (() => typeof performance !== 'undefined' ? performance.now() : Date.now());
    if (!filter || typeof filter.isArchivableFile !== 'function' || typeof filter.extensionFor !== 'function') {
      throw new Error('归档过滤器不可用，请刷新页面后重试');
    }

    const rawFiles = new Array(candidates.length);
    let skippedUnreadable = 0;
    let skippedSizeMismatch = 0;
    let completedCount = 0;
    let acceptedCount = 0;
    const readStartedAt = nowMs();
    const progress = (phase, extra = {}) => notify({
      phase,
      total: candidates.length,
      accepted: acceptedCount,
      skippedUnreadable,
      skippedSizeMismatch,
      ...extra
    });

    progress('reading', { done: 0 });

    let nextCandidateIndex = 0;
    async function readWorker() {
      while (nextCandidateIndex < candidates.length) {
        const index = nextCandidateIndex++;
        const item = candidates[index];
        let content;
        try {
          content = await item.file.text();
        } catch (_) {
          skippedUnreadable += 1;
          completedCount += 1;
          progress('reading', { done: completedCount });
          continue;
        }
        const bytes = textBytes(content);
        const expectedBytes = sourceBytes(item);
        if (expectedBytes !== null && Math.abs(expectedBytes - bytes) > MAX_DECODED_TEXT_SIZE_DRIFT_BYTES) {
          skippedSizeMismatch += 1;
          completedCount += 1;
          progress('reading', { done: completedCount });
          continue;
        }
        if (filter.isArchivableFile({ relativePath: item.relativePath, bytes }, config)) {
          rawFiles[index] = {
            relativePath: item.relativePath,
            content,
            bytes,
            extension: filter.extensionFor(item.relativePath),
            modifiedAt: now(item.file.lastModified).toISOString()
          };
          acceptedCount += 1;
        }
        completedCount += 1;
        progress('reading', { done: completedCount });
      }
    }

    const workerCount = Math.min(readConcurrency, candidates.length || 1);
    await Promise.all(Array.from({ length: workerCount }, () => readWorker()));

    const files = rawFiles.filter(Boolean);
    const readMs = Math.round(nowMs() - readStartedAt);
    const payloadBytes = files.reduce((total, file) => total + file.bytes, 0);
    progress('uploading', { payloadBytes, readMs, slow: false, longWait: false });


    if (!files.length) throw new Error('没有可上传的安全文本文件');
    const hash = async value => {
      const bytes = new TextEncoder().encode(value);
      const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
      return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
    };
    const manifest = await Promise.all(files.map(async f => ({ relativePath: f.relativePath, bytes: f.bytes, hash: await hash(f.content.replace(/\0/g, '').slice(0, 30000)) })));
    manifest.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
    // Persist an unpredictable ID before admission, so a lost response can be reconciled.
    const storageKey = 'aiVaultClientJob:' + await hash(JSON.stringify({ folderName: options.folderName, client: options.client, manifest }));
    let storage;
    try { storage = options.storage || globalThis.localStorage; } catch {}
    let id = memoryJobIds.get(storageKey);
    try { id = storage?.getItem(storageKey) || id; } catch {}
    if (!id) {
      id = 'client-' + [...globalThis.crypto.getRandomValues(new Uint8Array(32))].map(b => b.toString(16).padStart(2, '0')).join('');
      memoryJobIds.set(storageKey, id);
      try { storage?.setItem(storageKey, id); } catch {}
    }
    const base = '/api/fs/client-jobs/' + id;
    const sleep = options.sleep || (ms => new Promise(resolve => setTimeout(resolve, ms)));
    const requestStartedAt = nowMs();
    async function request(url, body) {
      for (let attempt = 0; ; attempt++) {
        const controller = new AbortController();
        let timer;
        let result;
        try {
          result = await Promise.race([
            (async () => {
              const response = await fetchImpl(url, { method: body === undefined ? 'GET' : 'POST', headers: { 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: controller.signal, cache: 'no-store' });
              if (response.status === 429 && attempt < 3) {
                return { rateLimited: true, retryAfter: Math.min(60, Math.max(1, Number(response.headers?.get('Retry-After')) || 60)) * 1000 };
              }
              let data;
              try { data = await response.json(); } catch { throw Object.assign(new Error('请求失败（HTTP ' + response.status + '）'), { status: response.status }); }
              if (!response.ok) throw Object.assign(new Error(data.error || 'HTTP ' + response.status), { status: response.status });
              return data;
            })(),
            new Promise((_, reject) => { timer = setTimeout(() => { controller.abort(); reject(requestTimeoutError(Math.min(timeoutMs, DEFAULT_UPLOAD_TIMEOUT_MS))); }, Math.min(timeoutMs, DEFAULT_UPLOAD_TIMEOUT_MS)); })
          ]);
        } finally { clearTimeout(timer); }
        if (result.rateLimited) { await sleep(result.retryAfter); continue; }
        return result;
      }
    }
    // Status must be known before a mutation can be replayed after 524/disconnect.
    async function reconcile() {
      for (let attempt = 0; attempt < 3; attempt++) {
        try { return await request(base); }
        catch (error) {
          if (error.status === 404) return null;
          if (attempt === 2) throw new Error('无法确认任务状态，已停止发送。重新连接后点击重试：' + id + '；' + error.message);
          await sleep(1000 * (attempt + 1));
        }
      }
    }
    let state;
    try {
      state = await reconcile();
      if (!state) {
        try { state = await request('/api/fs/client-jobs', { id, folderName: options.folderName, client: options.client, manifest }); }
        catch (error) {
          state = await reconcile();
          if (!state) throw error;
        }
      }
      const receipt = new Map((state.files || []).map(f => [f.relativePath, f.state]));
      if (state.state === 'expired') {
        memoryJobIds.delete(storageKey); try { storage?.removeItem(storageKey); } catch {}
        throw new Error('任务已过期，正文已清理；再次点击重试将创建新任务');
      }
      let missing = files.filter(f => !receipt.has(f.relativePath) || receipt.get(f.relativePath) === 'missing');
      let batchLimit = 20, byteLimit = 1024 * 1024, reductions = 0;
      while (missing.length) {
        const batch = [];
        while (batch.length < batchLimit && missing.length && textBytes(JSON.stringify({ files: [...batch, missing[0]] })) <= byteLimit) batch.push(missing.shift());
        if (!batch.length && missing.length && textBytes(JSON.stringify({ files: [missing[0]] })) <= 7 * 1024 * 1024) batch.push(missing.shift());
        if (!batch.length) throw new Error('单个文件超出上传限制');
        const batchId = await hash(JSON.stringify(batch.map(f => [f.relativePath, manifest.find(m => m.relativePath === f.relativePath).hash])));
        try { state = await request(base + '/batches/' + batchId, { files: batch }); }
        catch (error) {
          state = await reconcile();
          if (!state) throw error;
          const received = new Map(state.files.map(f => [f.relativePath, f.state]));
          const unreceived = batch.filter(f => !received.has(f.relativePath) || received.get(f.relativePath) === 'missing');
          if (unreceived.length) {
            if (reductions++ >= 4 || (batch.length === 1 && byteLimit <= 128 * 1024)) throw error;
            batchLimit = Math.max(1, Math.floor(batchLimit / 2));
            byteLimit = Math.max(128 * 1024, Math.floor(byteLimit / 2));
            missing.unshift(...unreceived);
            await sleep(1000 * reductions);
            progress('uploading', { jobId: id, received: state.received, total: state.total, batchLimit, byteLimit });
            continue;
          }
        }
        progress('uploading', { jobId: id, received: state.received, done: state.received, total: state.total, payloadBytes, readMs });
      }
      if (['uploading', 'interrupted', 'failed'].includes(state.state)) {
        try { state = await request(base + '/seal', {}); }
        catch (error) {
          state = await reconcile();
          if (!state || ['uploading', 'interrupted'].includes(state.state)) throw error;
        }
      }
      while (['queued', 'running'].includes(state.state)) {
        progress('processing', { jobId: id, done: state.processed, total: state.total, failures: state.failures });
        await sleep(options.pollIntervalMs ?? 2000);
        state = await reconcile();
        if (!state) throw new Error('任务不存在：' + id);
      }
      if (state.state !== 'completed') throw new Error((state.error || '任务含失败文件，可点击重试续传') + ': ' + (state.failures || []).map(f => f.relativePath + '（' + f.error + '）').join('、'));
      const data = { ...state, success: true };
      progress('success', { payloadBytes, readMs, requestMs: Math.round(nowMs() - requestStartedAt), imported: data.imported, projectName: data.project?.name || options.folderName, duplicate: data.duplicate });
      if (typeof options.onSuccess === 'function') {
        const hook = Promise.resolve().then(() => options.onSuccess(data)).catch(error => console.warn('[AI Vault] 页面刷新失败', error));
        if (options.waitForSuccess) await hook;
      }
      return data;
    } catch (error) {
      progress('error', { jobId: id, message: error.message, requestMs: Math.round(nowMs() - requestStartedAt) });
      throw error;
    }
  }

  return { uploadClientLocal, requestTimeoutError, DEFAULT_UPLOAD_TIMEOUT_MS, DEFAULT_READ_CONCURRENCY };
});
