(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.AIVaultClientLocalUpload = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const DEFAULT_UPLOAD_TIMEOUT_MS = 5 * 60 * 1000;
  const DEFAULT_SLOW_UPLOAD_NOTICE_MS = 20 * 1000;
  const DEFAULT_LONG_UPLOAD_NOTICE_MS = 60 * 1000;
  const DEFAULT_READ_CONCURRENCY = 6;
  const MAX_DECODED_TEXT_SIZE_DRIFT_BYTES = 3; // UTF-8 BOM is removed by File.text().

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
    const candidates = Array.isArray(options.candidates) ? options.candidates : [];
    const config = options.config || {};
    const filter = options.filter;
    const notify = typeof options.onProgress === 'function' ? options.onProgress : () => {};
    const fetchImpl = options.fetchImpl || fetch;
    const timeoutMs = Number(options.timeoutMs) || DEFAULT_UPLOAD_TIMEOUT_MS;
    const slowAfterMs = Number(options.slowAfterMs) || DEFAULT_SLOW_UPLOAD_NOTICE_MS;
    const longAfterMs = Number(options.longAfterMs) || DEFAULT_LONG_UPLOAD_NOTICE_MS;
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
      slowId = setTimeout(() => progress('uploading', { payloadBytes, readMs, slow: true, longWait: false }), slowAfterMs);
      longWaitId = setTimeout(() => progress('uploading', { payloadBytes, readMs, slow: true, longWait: true }), longAfterMs);
      const response = await Promise.race([request, timeout]);
      let data;
      try { data = await response.json(); } catch { throw new Error(`上传失败（HTTP ${response.status || '未知'}）`); }
      if (!response.ok) throw new Error(data.error || `上传失败（HTTP ${response.status}）`);
      progress('success', {
        payloadBytes,
        readMs,
        requestMs: Math.round(nowMs() - requestStartedAt),
        serverTiming: data.timing,
        imported: Number(data.imported) || 0,
        projectName: data.project?.name || options.folderName,
        duplicate: data.duplicate === true
      });

      // Decouple onSuccess by default so heavy reloads don't hold the upload UI
      if (typeof options.onSuccess === 'function') {
        try {
          const hookPromise = options.onSuccess(data);
          if (options.waitForSuccess && hookPromise && typeof hookPromise.then === 'function') {
            await hookPromise;
          }
        } catch (hookError) {
          console.warn('[AI Vault] client upload onSuccess hook error:', hookError);
        }
      }
      return data;
    } catch (error) {
      const message = error?.name === 'AbortError' ? requestTimeoutError(timeoutMs).message : (error?.message || '上传失败，请重试');
      progress('error', { payloadBytes, readMs, requestMs: Math.round(nowMs() - requestStartedAt), message });
      throw new Error(message);
    } finally {
      clearTimeout(timeoutId);
      clearTimeout(slowId);
      clearTimeout(longWaitId);
    }
  }

  return { uploadClientLocal, requestTimeoutError, DEFAULT_UPLOAD_TIMEOUT_MS, DEFAULT_READ_CONCURRENCY };
});
