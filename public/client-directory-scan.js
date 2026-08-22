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
    const stats = { scanned: 0, entries: 0, ignoredDirectories: 0, yielded: 0 };
    const maxFiles = Number(options.maxFiles) || Infinity;
    const yieldEvery = Math.max(1, Number(options.yieldEvery) || 200);
    const shouldIgnoreDirectory = options.shouldIgnoreDirectory || (() => false);
    const shouldReadFile = options.shouldReadFile || (() => true);
    const onProgress = options.onProgress || (() => {});
    const yieldFn = options.yieldFn || yieldToBrowser;

    const report = () => onProgress({ ...stats, candidates: results.length });
    async function maybeYield() {
      if (stats.entries % yieldEvery !== 0) return;
      report();
      stats.yielded += 1;
      await yieldFn();
    }

    async function visit(handle, prefix) {
      for await (const [name, child] of handle.entries()) {
        if (results.length >= maxFiles) return false;
        stats.entries += 1;
        const relativePath = `${prefix}${name}`;
        if (child.kind === 'directory') {
          if (shouldIgnoreDirectory(name)) {
            stats.ignoredDirectories += 1;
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
          let file;
          try { file = await child.getFile(); } catch { file = null; }
          if (file && options.acceptFile({ relativePath, file })) results.push({ relativePath, file });
        }
        await maybeYield();
      }
      return true;
    }

    const completed = await visit(directoryHandle, '');
    report();
    return { files: results, stats, stopped: !completed };
  }

  return { walkDirectory, yieldToBrowser };
});
