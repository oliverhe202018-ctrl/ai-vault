(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.AIVaultClientDirectoryScan = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  function yieldToBrowser() {
    return new Promise(resolve => {
      if (typeof requestIdleCallback === 'function') requestIdleCallback(resolve, { timeout: 50 });
      else setTimeout(resolve, 0);
    });
  }

  async function walkDirectory(directoryHandle, options) {
    const results = [];
    const stats = { scanned: 0, entries: 0, ignoredDirectories: 0, skippedIgnoredDirs: 0, skippedUnreadable: 0, yielded: 0 };
    const maxFiles = Number(options.maxFiles) || Infinity;
    const yieldEvery = Math.max(1, Number(options.yieldEvery) || 200);
    const shouldIgnoreDirectory = options.shouldIgnoreDirectory || (() => false);
    const shouldReadFile = options.shouldReadFile || (() => true);
    const onProgress = options.onProgress || (() => {});
    const yieldFn = options.yieldFn || yieldToBrowser;

    const report = () => onProgress({ ...stats, candidates: results.length });
    const recordUnreadable = (kind, relativePath, error) => {
      stats.skippedUnreadable += 1;
      if (typeof console !== 'undefined' && typeof console.warn === 'function') {
        console.warn(`[client-scan] 跳过不可访问${kind}: ${relativePath || '(所选文件夹)'}`, error && error.message);
      }
    };
    async function maybeYield() {
      if (stats.entries % yieldEvery !== 0) return;
      report();
      stats.yielded += 1;
      await yieldFn();
    }

    async function visit(handle, prefix) {
      let entries;
      try { entries = handle.entries(); } catch (error) {
        recordUnreadable('目录', prefix, error);
        return true;
      }
      try {
        for await (const [name, child] of entries) {
          if (results.length >= maxFiles) return false;
          stats.entries += 1;
          const relativePath = `${prefix}${name}`;
          if (child.kind === 'directory') {
            if (shouldIgnoreDirectory(name)) {
              stats.ignoredDirectories += 1;
              stats.skippedIgnoredDirs += 1;
              await maybeYield();
              continue;
            }
            if (!await visit(child, `${relativePath}/`)) return false;
            await maybeYield();
            continue;
          }
          if (child.kind !== 'file') {
            await maybeYield();
            continue;
          }
          stats.scanned += 1;
          if (shouldReadFile(relativePath, name)) {
            try {
              const file = await child.getFile();
              if (file && options.acceptFile({ relativePath, file })) results.push({ relativePath, file });
            } catch (error) {
              recordUnreadable('文件', relativePath, error);
            }
          }
          await maybeYield();
        }
      } catch (error) {
        recordUnreadable('目录', prefix, error);
      }
      return true;
    }

    const completed = await visit(directoryHandle, '');
    report();
    return { files: results, stats, stopped: !completed };
  }

  return { walkDirectory, yieldToBrowser };
});
