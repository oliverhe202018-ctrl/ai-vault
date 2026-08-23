(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.AIVaultClientLocalUpload = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const DEFAULT_UPLOAD_TIMEOUT_MS = 5 * 60 * 1000;
  const DEFAULT_SLOW_UPLOAD_NOTICE_MS = 20 * 1000;
  const DEFAULT_LONG_UPLOAD_NOTICE_MS = 60 * 1000;

  function textBytes(content) {
    if (typeof TextEncoder === 'function') return new TextEncoder().encode(content).byteLength;
    return new Blob([content]).size;
  }

  function requestTimeoutError(timeoutMs = DEFAULT_UPLOAD_TIMEOUT_MS) {
    const seconds = Math.round(timeoutMs / 1000);
    const label = seconds % 60 === 0 ? `${seconds / 60} 分钟` : `${seconds} 秒`;
    return new Error(`上传超时（${label}）；请检查网络后重试`);
  }

  async function uploadClientLocal(options) {
    const candidates = Array.isArray(options.candidates) ? options.candidates : [];
    const config = options.config || {};
    const filter = options.filter;
    const notify = typeof options.onProgress === 'function' ? options.onProgress : () => {};
    const fetchImpl = options.fetchImpl || fetch;
    const timeoutMs = Number(options.timeoutMs) || DEFAULT_UPLOAD_TIMEOUT_MS;
    const slowAfterMs = Number(options.slowAfterMs) || DEFAULT_SLOW_UPLOAD_NOTICE_MS;
    const longAfterMs = Number(options.longAfterMs) || DEFAULT_LONG_UPLOAD_NOTICE_MS;
    const now = options.now || (() => new Date());
    const nowMs = options.nowMs || (() => typeof performance !== 'undefined' ? performance.now() : Date.now());
    if (!filter || typeof filter.isArchivableFile !== 'function' || typeof filter.extensionFor !== 'function') throw new Error('归档过滤器不可用，请刷新页面后重试');

    const files = [];
    const readStartedAt = nowMs();
    notify({ phase: 'reading', done: 0, total: candidates.length });
    for (let index = 0; index < candidates.length; index += 1) {
      const item = candidates[index];
      const content = await item.file.text();
      const bytes = textBytes(content);
      if (filter.isArchivableFile({ relativePath: item.relativePath, bytes }, config)) {
        files.push({ relativePath: item.relativePath, content, bytes, extension: filter.extensionFor(item.relativePath), modifiedAt: now(item.file.lastModified).toISOString() });
      }
      notify({ phase: 'reading', done: index + 1, total: candidates.length, accepted: files.length });
    }

    const readMs = Math.round(nowMs() - readStartedAt);
    const payloadBytes = files.reduce((total, file) => total + file.bytes, 0);
    notify({ phase: 'uploading', total: candidates.length, accepted: files.length, payloadBytes, readMs, slow: false, longWait: false });
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    let timeoutId;
    let slowId;
    let longWaitId;
    const requestStartedAt = nowMs();
    try {
      const request = fetchImpl('/api/fs/scan-client', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ folderName: options.folderName, files, client: options.client }),
        ...(controller ? { signal: controller.signal } : {})
      });
      const timeout = new Promise((_, reject) => {
        timeoutId = setTimeout(() => {
          if (controller) controller.abort();
          reject(requestTimeoutError(timeoutMs));
        }, timeoutMs);
      });
      slowId = setTimeout(() => notify({ phase: 'uploading', total: candidates.length, accepted: files.length, payloadBytes, readMs, slow: true, longWait: false }), slowAfterMs);
      longWaitId = setTimeout(() => notify({ phase: 'uploading', total: candidates.length, accepted: files.length, payloadBytes, readMs, slow: true, longWait: true }), longAfterMs);
      const response = await Promise.race([request, timeout]);
      let data;
      try { data = await response.json(); } catch { throw new Error(`上传失败（HTTP ${response.status || '未知'}）`); }
      if (!response.ok) throw new Error(data.error || `上传失败（HTTP ${response.status}）`);
      notify({ phase: 'success', total: candidates.length, accepted: files.length, payloadBytes, readMs, requestMs: Math.round(nowMs() - requestStartedAt), serverTiming: data.timing, imported: Number(data.imported) || 0, projectName: data.project?.name || options.folderName, duplicate: data.duplicate === true });
      if (typeof options.onSuccess === 'function') await options.onSuccess(data);
      return data;
    } catch (error) {
      const message = error?.name === 'AbortError' ? requestTimeoutError(timeoutMs).message : (error?.message || '上传失败，请重试');
      notify({ phase: 'error', total: candidates.length, accepted: files.length, payloadBytes, readMs, requestMs: Math.round(nowMs() - requestStartedAt), message });
      throw new Error(message);
    } finally {
      clearTimeout(timeoutId);
      clearTimeout(slowId);
      clearTimeout(longWaitId);
    }
  }

  return { uploadClientLocal, requestTimeoutError, DEFAULT_UPLOAD_TIMEOUT_MS };
});
