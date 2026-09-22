const fs = require('fs');
const path = require('path');
const cp = require('child_process');

const repos = [
  'D:\\project\\by',
  'D:\\project\\city-lord',
  'D:\\project\\earthgame',
  'D:\\project\\Sanya-project',
  'D:\\project\\wwtp-ai-copilot'
];

for (const repo of repos) {
  const gitignorePath = path.join(repo, '.gitignore');
  let content = fs.existsSync(gitignorePath) ? fs.readFileSync(gitignorePath, 'utf8') : '';
  if (!content.includes('.codegraph')) {
    const addition = content.endsWith('\n') ? '.codegraph/\n' : '\n.codegraph/\n';
    fs.appendFileSync(gitignorePath, addition, 'utf8');
    console.log(`[REAL_ALGO_CALL] Added .codegraph/ to ${gitignorePath}`);
  } else {
    console.log(`[REAL_ALGO_CALL] Already present in ${gitignorePath}`);
  }

  // Verify git status no longer shows ?? .codegraph/
  const status = cp.execSync(`git -C "${repo}" status --short`, { encoding: 'utf8' });
  const hasCodegraphInStatus = status.includes('.codegraph');
  console.log(`[REAL_ALGO_CALL] ${repo} status contains .codegraph: ${hasCodegraphInStatus}`);
}
