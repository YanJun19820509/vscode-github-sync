/**
 * 打包 VSIX：文件名里的版本号直接取自 package.json，避免手动改 --out 造成
 * 文件名版本与包内版本不一致。
 * 兼容 Windows / macOS / Linux：
 *   - Windows 下 npx 实际是 npx.cmd，必须走 shell 才能被解析
 *   - macOS / Linux 下优先用与当前 node 同目录的 npx，避免图形界面启动的终端
 *     PATH 里找不到 npx（例如用 nvm / fnm 安装的 node）
 * 用法：
 *   npm run package
 *   node scripts/package.js
 */
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { version } = require('../package.json');

const root = path.resolve(__dirname, '..');
const out = 'github-sync-vscode-' + version + '.vsix';
const isWindows = process.platform === 'win32';

function findNpx() {
  const bin = isWindows ? 'npx.cmd' : 'npx';
  const besideNode = path.join(path.dirname(process.execPath), bin);
  if (fs.existsSync(besideNode)) {
    return besideNode;
  }
  return bin;
}

const result = spawnSync(findNpx(), ['--yes', '@vscode/vsce', 'package', '--out', out], {
  cwd: root,
  stdio: 'inherit',
  shell: isWindows,
});

if (result.error) {
  console.error('打包失败：' + result.error.message);
  process.exit(1);
}
process.exit(result.status === null ? 1 : result.status);
