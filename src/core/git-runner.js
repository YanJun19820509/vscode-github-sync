const { spawn } = require('node:child_process');
const { AppError } = require('./errors');

/** 执行 git 并把 stdout 收成 Buffer；非零退出统一转成 AppError */
function runGit(cwd, args, { timeoutMs = 30000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn('git', args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks = [];
    let stderr = '';

    const timer = setTimeout(() => {
      child.kill();
      reject(new AppError('git_timeout', 'git ' + args[0] + ' 超过 ' + timeoutMs + 'ms 未完成'));
    }, timeoutMs);

    child.stdout.on('data', (chunk) => chunks.push(chunk));
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });

    child.on('error', (err) => {
      clearTimeout(timer);
      reject(new AppError('git_unavailable', '无法执行 git：' + err.message));
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) {
        resolve(Buffer.concat(chunks));
        return;
      }
      reject(
        new AppError('git_failed', 'git ' + args[0] + ' 退出码 ' + code + (stderr ? '：' + stderr.trim() : ''))
      );
    });
  });
}

module.exports = { runGit };
