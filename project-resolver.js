const path = require('path');

function normalized(value) {
  return String(value || '').trim().toLowerCase();
}

function projectSourceRoot(project) {
  return project?.sourceRoot || project?.location?.rootPath || project?.settings?.projectRoot || '';
}

function sourceRootBasename(sourceRoot) {
  const value = String(sourceRoot || '').replace(/[\\/]+$/, '');
  if (!value) return '';
  // Browser-local legacy roots use browser:<host-id>:<folder>.  They have no
  // filesystem separator but still carry a usable folder identity.
  if (value.startsWith('browser:')) return value.slice(value.lastIndexOf(':') + 1);
  return path.basename(value);
}

function activeProjects(data) {
  return (data?.projects || []).filter(project => !project?.mergedInto);
}

/**
 * Resolve a caller supplied project hint without deciding whether a missing
 * project may be created.  Callers must handle null and ambiguous explicitly.
 */
function resolveProject(data, hint, options = {}) {
  const projects = options.projects || activeProjects(data);
  if (!String(hint || '').trim()) {
    return options.allowImplicitPersonalVault
      ? projects.find(project => project.id === 'personal-vault') || null
      : null;
  }
  const value = normalized(hint);
  let match = projects.find(project => normalized(project.id) === value);
  if (match) return match;
  match = projects.find(project => normalized(project.name) === value);
  if (match) return match;
  match = projects.find(project => normalized(sourceRootBasename(projectSourceRoot(project))) === value);
  if (match) return match;

  const candidates = projects.filter(project => {
    const name = normalized(project.name);
    return name && (name.includes(value) || value.includes(name));
  });
  if (candidates.length === 1) return candidates[0];
  if (candidates.length > 1) return { ambiguous: true, candidates };
  return null;
}

function potentialDuplicateProjectPairs(data) {
  const projects = activeProjects(data);
  const pairs = [];
  for (let left = 0; left < projects.length; left++) {
    const leftName = normalized(projects[left].name);
    if (!leftName) continue;
    for (let right = left + 1; right < projects.length; right++) {
      const rightName = normalized(projects[right].name);
      if (rightName && (leftName.includes(rightName) || rightName.includes(leftName))) {
        pairs.push([projects[left], projects[right]]);
      }
    }
  }
  return pairs;
}

module.exports = { activeProjects, potentialDuplicateProjectPairs, projectSourceRoot, resolveProject, sourceRootBasename };
