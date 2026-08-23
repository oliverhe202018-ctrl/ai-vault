(function (root, factory) {
  const api = factory(root);
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.AIVaultClientArchiveHistory = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function (root) {
  const STORAGE_PREFIX = 'ai-vault-client-archive-history:';

  function storageKey(projectName) {
    return `${STORAGE_PREFIX}${encodeURIComponent(String(projectName || '').trim())}`;
  }

  function emptyHistory() {
    return { archived: {}, scanned: {} };
  }

  function load(storage, projectName) {
    try {
      const value = storage?.getItem(storageKey(projectName));
      if (!value) return emptyHistory();
      const parsed = JSON.parse(value);
      return {
        archived: parsed && typeof parsed.archived === 'object' && !Array.isArray(parsed.archived) ? parsed.archived : {},
        scanned: parsed && typeof parsed.scanned === 'object' && !Array.isArray(parsed.scanned) ? parsed.scanned : {}
      };
    } catch (_) {
      return emptyHistory();
    }
  }

  function save(storage, projectName, state) {
    try { storage?.setItem(storageKey(projectName), JSON.stringify(state)); } catch (_) {}
    return state;
  }

  function relativePath(candidate) {
    return String(candidate?.relativePath || '').replace(/\\/g, '/');
  }

  function classify(candidate, state) {
    const path = relativePath(candidate);
    const archived = state?.archived?.[path];
    if (archived?.hash === candidate?.hash) return 'archived';
    if (archived && archived.hash !== candidate?.hash) return 'archived-changed';
    if (state?.scanned?.[path]) return 'scanned-not-selected';
    return 'new';
  }

  function recordScanned(storage, projectName, candidates) {
    const state = load(storage, projectName);
    for (const candidate of Array.isArray(candidates) ? candidates : []) {
      const path = relativePath(candidate);
      if (path) state.scanned[path] = true;
    }
    return save(storage, projectName, state);
  }

  function recordArchived(storage, projectName, archivedFiles) {
    const state = load(storage, projectName);
    for (const file of Array.isArray(archivedFiles) ? archivedFiles : []) {
      const path = relativePath(file);
      if (!path || typeof file?.hash !== 'string' || !file.hash) continue;
      state.scanned[path] = true;
      state.archived[path] = { hash: file.hash, archivedAt: file.archivedAt || new Date().toISOString(), noteId: file.noteId || '' };
    }
    return save(storage, projectName, state);
  }

  function selectForUpload(candidates, includeArchived) {
    return (Array.isArray(candidates) ? candidates : []).filter(candidate => includeArchived || candidate.archiveStatus !== 'archived');
  }

  function normaliseArchiveText(content) {
    return String(content || '').replace(/\0/g, '').slice(0, 30000);
  }

  function utf8Bytes(content) {
    const text = normaliseArchiveText(content);
    if (typeof TextEncoder === 'function') return new TextEncoder().encode(text);
    const encoded = unescape(encodeURIComponent(text));
    return Uint8Array.from(encoded, character => character.charCodeAt(0));
  }

  function fallbackHash(bytes) {
    let hash = 2166136261;
    for (const byte of bytes) {
      hash ^= byte;
      hash = Math.imul(hash, 16777619);
    }
    return `fnv1a-${(hash >>> 0).toString(16).padStart(8, '0')}`;
  }

  async function hashContent(content) {
    const bytes = utf8Bytes(content);
    const subtle = root?.crypto?.subtle;
    if (!subtle) return fallbackHash(bytes);
    const digest = await subtle.digest('SHA-256', bytes);
    return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
  }

  return { load, classify, recordScanned, recordArchived, selectForUpload, normaliseArchiveText, hashContent };
});
