const cp = require('child_process');
const path = require('path');
const fs = require('fs');

const projects = [
  { name: 'by', root: 'D:\\project\\by' },
  { name: 'city-lord', root: 'D:\\project\\city-lord' },
  { name: 'city-lord-app', root: 'D:\\project\\city-lord-app' },
  { name: 'earthgame', root: 'D:\\project\\earthgame' },
  { name: 'Sanya-project', root: 'D:\\project\\Sanya-project' },
  { name: 'wwtp-ai-copilot', root: 'D:\\project\\wwtp-ai-copilot' },
  { name: 'eth-ol', root: 'D:\\project\\eth-ol' }
];

const results = [];

for (const p of projects) {
  const isGit = fs.existsSync(path.join(p.root, '.git'));
  const codegraphDir = path.join(p.root, '.codegraph');
  const dbFile = path.join(codegraphDir, 'codegraph.db');
  const internalGitignore = path.join(codegraphDir, '.gitignore');
  const internalGitignoreExists = fs.existsSync(internalGitignore);

  let ignoredByGit = false;
  let statusOutput = '';

  if (isGit) {
    try {
      const checkIgnore = cp.execSync(`git -C "${p.root}" check-ignore -v "${dbFile}"`, { encoding: 'utf8' }).trim();
      ignoredByGit = true;
    } catch (e) {
      ignoredByGit = false;
    }
    try {
      statusOutput = cp.execSync(`git -C "${p.root}" status --short`, { encoding: 'utf8' }).trim();
    } catch (e) {
      statusOutput = 'error running git status';
    }
  }

  results.push({
    projectName: p.name,
    projectRoot: p.root,
    isGitRepo: isGit,
    hasCodegraphDir: fs.existsSync(codegraphDir),
    hasInternalGitignore: internalGitignoreExists,
    dbFileIgnoredByGit: isGit ? ignoredByGit : 'N/A (not a git repo)',
    gitStatusShort: statusOutput
  });
}

console.log('[REAL_ALGO_CALL] GIT_IGNORE_CHECK_RESULTS:');
console.log(JSON.stringify(results, null, 2));
