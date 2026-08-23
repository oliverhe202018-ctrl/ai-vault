(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.AIVaultClientLocalUpload = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  function textBytes(content) {
    if (typeof TextEncoder === 'function') return new TextEncoder().encode(content).byteLength;
    return new Blob([content]).size;
  }

  function requestTimeoutError() {
    return new Error('上传超时（60 秒）；请检查网络后重试');
  }

  async function uploadClientLocal(options) {
    const candidates = Array.isArray(options.candidates) ? options.candidates : [];
    const config = options.config || {};
    const filter = options.filter;
    const notify = typeof options.onProgress === 'function' ? options.onProgress : () => {};
    const fetchImpl = options.fetchImpl || fetch;
    const timeoutMs = Number(options.timeoutMs) || 60000;
    const slowAfterMs = Number(options.slowAfterMs) || 20000;
    const now = options.now || (() => new Date());
    if (!filter || typeof filter.isArchivableFile !== 'function' || typeof filter.extensionFor !== 'function') throw new Error('归档过滤器不可用，请刷新页面后重试');

    const files = [];
    let uploadedBytes = 0;
    notify({ phase: 'reading', done: 0, total: candidates.length });
    for (let index = 0; index < candidates.length; index += 1) {
      const item = candidates[index];
      const content = await item.file.text();
      const bytes = textBytes(content);
      if (filter.isArchivableFile({ relativePath: item.relativePath, bytes }, config)) {
        uploadedBytes += bytes;
        if (uploadedBytes > Number(config.maxClientUploadBytes)) throw new Error(`待上传内容超过 ${Math.floor(Number(config.maxClientUploadBytes) / 1024 / 1024)} MB，请选择更小的目录`);
        files.push({ relativePath: item.relativePath, content, bytes, extension: filter.extensionFor(item.relativePath), modifiedAt: now(item.file.lastModified).toISOString() });
      }
      notify({ phase: 'reading', done: index + 1, total: candidates.length, accepted: files.length });
    }

    notify({ phase: 'uploading', total: candidates.length, accepted: files.length, slow: false });
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    let timeoutId;
    let slowId;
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
          reject(requestTimeoutError());
        }, timeoutMs);
      });
      slowId = setTimeout(() => notify({ phase: 'uploading', total: candidates.length, accepted: files.length, slow: true }), slowAfterMs);
      const response = await Promise.race([request, timeout]);
      let data;
      try { data = await response.json(); } catch { throw new Error(`上传失败（HTTP ${response.status || '未知'}）`); }
      if (!response.ok) throw new Error(data.error || `上传失败（HTTP ${response.status}）`);
      notify({ phase: 'success', total: candidates.length, accepted: files.length, imported: Number(data.imported) || 0, projectName: data.project?.name || options.folderName });
      if (typeof options.onSuccess === 'function') await options.onSuccess(data);
      return data;
    } catch (error) {
      const message = error?.name === 'AbortError' ? requestTimeoutError().message : (error?.message || '上传失败，请重试');
      notify({ phase: 'error', total: candidates.length, accepted: files.length, message });
      throw new Error(message);
    } finally {
      clearTimeout(timeoutId);
      clearTimeout(slowId);
    }
  }

  return { uploadClientLocal, requestTimeoutError };
});
