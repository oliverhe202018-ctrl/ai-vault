(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.AIVaultArchiveFilter = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  // Directory filtering answers whether a file is project-owned content; it is
  // intentionally separate from the extension allowlist below, which answers
  // whether that file format is safe and supported to read.
  const ARCHIVE_IGNORED_DIRECTORY_PATTERNS = [
    /^node_modules$/i,
    /^\.git$/i,
    /^\.cache$/i,
    /^\.npm$/i,
    /^\.ssh$/i,
    /^dist$/i,
    /^build$/i,
    /^\.next$/i,
    /^coverage$/i,
    /^vendor$/i,
    /^target$/i,
    /^\.?venv.*$/i,
    /^env(?:[-_].*)?$/i,
    /^\.tox$/i,
    /^__pycache__$/i,
    /^\.mypy_cache$/i,
    /^\.pytest_cache$/i,
    /^site-packages$/i,
    /^dist-packages$/i,
    /^\.gradle$/i,
    /^\.m2$/i,
    /^bower_components$/i,
    /^\.cargo$/i,
    /^pods$/i
  ];
  const ARCHIVE_IGNORED_DIRECTORY_PATTERN_SOURCES = ARCHIVE_IGNORED_DIRECTORY_PATTERNS.map(pattern => pattern.source);

  const defaults = {
    allowedExtensions: ['.md', '.txt', '.json', '.yaml', '.yml', '.js', '.jsx', '.ts', '.tsx', '.py', '.html', '.css', '.sql', '.java', '.go', '.rs', '.php', '.vue', '.svelte', '.sh', '.bat'],
    ignoredDirectoryPatterns: ARCHIVE_IGNORED_DIRECTORY_PATTERN_SOURCES,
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

  function ignoredDirectoryPatterns(config) {
    const configured = config && Array.isArray(config.ignoredDirectoryPatterns) ? config.ignoredDirectoryPatterns : ARCHIVE_IGNORED_DIRECTORY_PATTERN_SOURCES;
    return configured.map(pattern => pattern instanceof RegExp ? pattern : new RegExp(String(pattern), 'i'));
  }

  function isIgnoredDirectory(name, config) {
    const lower = String(name || '').toLowerCase();
    return ignoredDirectoryPatterns(config).some(pattern => pattern.test(lower));
  }

  function isArchivableFile(file, config) {
    const rules = Object.assign({}, defaults, config || {});
    const relativePath = normaliseRelativePath(file && file.relativePath);
    const parts = relativePath.split('/');
    const name = parts.at(-1) || '';
    const allowed = new Set((rules.allowedExtensions || []).map(item => String(item).toLowerCase()));
    const sensitive = new RegExp(rules.sensitiveFilePattern || defaults.sensitiveFilePattern, 'i');
    const bytes = Number(file && file.bytes);
    return isSafeRelativePath(relativePath) && !parts.some(part => isIgnoredDirectory(part, rules)) && allowed.has(extensionFor(relativePath)) && !sensitive.test(name) && Number.isFinite(bytes) && bytes >= 0 && bytes <= Number(rules.maxFileBytes);
  }

  function archiveFilePriority(file) {
    const relativePath = normaliseRelativePath(file && file.relativePath);
    const name = relativePath.split('/').at(-1)?.toLowerCase() || '';
    const lowerPath = relativePath.toLowerCase();
    if (/^readme/.test(name)) return 0;
    if (['package.json', 'pyproject.toml', 'requirements.txt', 'go.mod', 'cargo.toml'].includes(name)) return 1;
    if (/^(docs?|architecture|design|decision|plan|roadmap|todo)/.test(lowerPath)) return 2;
    if (/^(src\/)?(main|index|app|server)\./.test(lowerPath)) return 3;
    return 5;
  }

  // Caller is responsible for validating each file. This deliberately selects
  // a bounded high-signal subset before client-local content is transmitted.
  function selectArchiveCandidates(files, config, maxTotalBytes) {
    const rules = Object.assign({}, defaults, config || {});
    const maxNotes = Number(rules.maxNotes);
    const limit = Number(maxTotalBytes);
    const boundedByBytes = Number.isFinite(limit) && limit >= 0;
    let usedBytes = 0;
    return (Array.isArray(files) ? files : []).slice()
      .sort((left, right) => archiveFilePriority(left) - archiveFilePriority(right) || normaliseRelativePath(left.relativePath).localeCompare(normaliseRelativePath(right.relativePath)))
      .reduce((selected, file) => {
        const bytes = Number(file && file.bytes);
        if (selected.length >= maxNotes || !Number.isFinite(bytes) || bytes < 0 || (boundedByBytes && usedBytes + bytes > limit)) return selected;
        usedBytes += bytes;
        selected.push(file);
        return selected;
      }, []);
  }

  function publicConfig(overrides) {
    return Object.assign({}, defaults, overrides || {});
  }

  return { defaults, normaliseRelativePath, isSafeRelativePath, extensionFor, isIgnoredDirectory, ignoredDirectoryPatterns, isArchivableFile, archiveFilePriority, selectArchiveCandidates, publicConfig };
});
