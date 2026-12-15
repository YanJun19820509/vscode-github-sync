const { AppError } = require('./errors');
const { gitBlobSha } = require('./blob-sha');

const DEFAULT_MAX_FILE_BYTES = 1024 * 1024;

/** 解析 `git diff --cached --name-status -z -M`：重命名展开为删除旧路径 + 写入新路径 */
function parseNameStatus(raw) {
  const parts = String(raw).split('\0');
  const files = [];
  let i = 0;

  while (i < parts.length && parts[i]) {
    const status = parts[i++];
    const kind = status[0];

    if (kind === 'R' || kind === 'C') {
      const from = parts[i++];
      const to = parts[i++];
      if (kind === 'R') files.push({ path: from, deleted: true });
      files.push({ path: to, deleted: false });
      continue;
    }

    const filePath = parts[i++];
    if (kind === 'U') {
      throw new AppError('unmerged_index', '暂存区存在未解决的冲突：' + filePath);
    }
    files.push({ path: filePath, deleted: kind === 'D' });
  }

  return files;
}

/** 读取索引区某个文件的原始内容（不读工作区） */
function readIndexFile(runGit, cwd, filePath, { timeoutMs = 10000 } = {}) {
  return runGit(cwd, ['cat-file', 'blob', ':' + filePath], { timeoutMs });
}

/**
 * 取当前分支名。
 * 空仓库（还没有任何提交）时 HEAD 无法 rev-parse，退回 symbolic-ref，
 * 这样首次初始化后立刻同步也能识别到分支名。
 */
async function resolveBranchName(runGit, cwd) {
  try {
    const name = (await runGit(cwd, ['rev-parse', '--abbrev-ref', 'HEAD'])).toString('utf8').trim();
    if (name) return name;
  } catch (err) {
    // 交给 symbolic-ref 再试一次
  }

  try {
    return (await runGit(cwd, ['symbolic-ref', '--short', 'HEAD'])).toString('utf8').trim();
  } catch (err) {
    throw new AppError('not_a_git_repo', '当前目录不是可用的 git 仓库：' + err.message);
  }
}

/**
 * 读取暂存区（git index）的完整变更集。
 * 内容一律取自索引区，未暂存的编辑不会混入同步内容。
 * 返回 locals（新增/修改文件的 blob sha 与 base64 内容）、rejections（二进制、超限）与 readErrors。
 */
async function readStagedChanges(runGit, cwd, { maxFileBytes = DEFAULT_MAX_FILE_BYTES } = {}) {
  const branch = await resolveBranchName(runGit, cwd);

  const raw = (await runGit(cwd, ['diff', '--cached', '--name-status', '-z', '-M'])).toString('utf8');
  const files = parseNameStatus(raw);

  const locals = new Map();
  const rejections = new Map();
  const readErrors = new Map();

  for (const file of files) {
    if (file.deleted) continue;

    try {
      const size = Number(
        (await runGit(cwd, ['cat-file', '-s', ':' + file.path], { timeoutMs: 10000 })).toString('utf8').trim()
      );
      if (size > maxFileBytes) {
        rejections.set(file.path, 'file_too_large');
        continue;
      }
      const buffer = await readIndexFile(runGit, cwd, file.path);
      if (buffer.includes(0)) {
        rejections.set(file.path, 'binary_not_supported');
        continue;
      }
      locals.set(file.path, { sha: gitBlobSha(buffer), contentBase64: buffer.toString('base64') });
    } catch (err) {
      if (err.code === 'git_failed' || err.code === 'git_timeout') {
        readErrors.set(file.path, 'local_unreadable');
        continue;
      }
      throw err;
    }
  }

  return { branch, files, locals, rejections, readErrors };
}

module.exports = { parseNameStatus, readStagedChanges, readIndexFile, resolveBranchName, DEFAULT_MAX_FILE_BYTES };
