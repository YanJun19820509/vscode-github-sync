/**
 * 打包 VSIX：文件名里的版本号直接取自 package.json，避免手动改 --out 造成
 * 文件名版本与包内版本不一致。
 * 用法：
 *   npm run package
 *   node scripts/package.js
 */
const { spawnSync } = require('node:child_process');
const { version } = require('../package.json');

const out = 'github-sync-vscode-' + version + '.vsix';
// 参数里没有空格，拼成单条命令交给 shell，兼容 Windows 的 npx.cmd 与各 Node 版本
const command = ['npx', '--yes', '@vscode/vsce', 'package', '--out', out].join(' ');
const result = spawnSync(command, { stdio: 'inherit', shell: true });

if (result.error) {
  console.error('打包失败：' + result.error.message);
  process.exit(1);
}
process.exit(result.status === null ? 1 : result.status);
