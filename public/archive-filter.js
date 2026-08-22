(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.AIVaultArchiveFilter = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const defaults = {
    allowedExtensions: ['.md', '.txt', '.json', '.yaml', '.yml', '.js', '.jsx', '.ts', '.tsx', '.py', '.html', '.css', '.sql', '.java', '.go', '.rs', '.php', '.vue', '.svelte', '.sh', '.bat'],
    ignoredDirectories: ['node_modules', '.git', '.cache', '.npm', '.ssh', 'dist', 'build', '.next', 'coverage', 'vendor', 'target', '.venv', 'venv', '__pycache__'],
    sensitiveFilePattern: '(^|\\.)env($|\\.)|\\.(pem|key|p12|pfx)$',
    maxFileBytes: 180000,
    maxScannedFiles: 1200,
    maxNotes: 36
  };

  function normaliseRelativePath(value) {
    return String(value || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  }

  function isSafeRelativePath(value) {
    const raw = String(value || '');
    const relativePath = normaliseRelativePath(raw);
    if (!relativePath || raw.includes('\0') || /^[a-zA-Z]:[\\/]/.test(raw) || /^[\\/]/.test(raw)) return false;
    return !relativePath.split('/').some(part => !part || part === '.' || part === '..');
  }

  function extensionFor(relativePath) {
    const name = normaliseRelativePath(relativePath).split('/').pop() || '';
    const index = name.lastIndexOf('.');
    return index > 0 ? name.slice(index).toLowerCase() : '';
  }

  function isArchivableFile(file, config) {
    const rules = Object.assign({}, defaults, config || {});
    const relativePath = normaliseRelativePath(file && file.relativePath);
    const parts = relativePath.split('/');
    const name = parts.at(-1) || '';
    const ignored = new Set((rules.ignoredDirectories || []).map(item => String(item).toLowerCase()));
    const allowed = new Set((rules.allowedExtensions || []).map(item => String(item).toLowerCase()));
    const sensitive = new RegExp(rules.sensitiveFilePattern || defaults.sensitiveFilePattern, 'i');
    const bytes = Number(file && file.bytes);
    return isSafeRelativePath(relativePath) && !parts.some(part => ignored.has(part.toLowerCase())) && allowed.has(extensionFor(relativePath)) && !sensitive.test(name) && Number.isFinite(bytes) && bytes >= 0 && bytes <= Number(rules.maxFileBytes);
  }

  function publicConfig(overrides) {
    return Object.assign({}, defaults, overrides || {});
  }

  return { defaults, normaliseRelativePath, isSafeRelativePath, extensionFor, isArchivableFile, publicConfig };
});
