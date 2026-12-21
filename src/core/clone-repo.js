const path = require('node:path');
const fs = require('node:fs/promises');
const { AppError } = require('./errors');
const { validateRepoName } = require('./create-repo');

const CLONE_TIMEOUT_MS = 10 * 60 * 1000;

/** 校验存放目录：必须已存在且是文件夹；目标目录不存在或为空目录才允许克隆 */
async function resolveCloneTarget({ parentDir, repoName }) {
  const dir = typeof parentDir === 'string' ? parentDir.trim() : '';
  if (!dir) throw new AppError('clone_dir_missing', '请先选择存储路径');

  let stat;
  try {
    stat = await fs.stat(dir);
  } catch (err) {
    throw new AppError('clone_dir_missing', '存储路径不存在：' + dir);
  }
  if (!stat.isDirectory()) {
    throw new AppError('clone_dir_missing', '存储路径不是文件夹：' + dir);
  }

  const target = path.join(dir, repoName);
  try {
    const targetStat = await fs.stat(target);
    if (!targetStat.isDirectory()) {
      throw new AppError('clone_target_exists', '目标位置已有同名文件：' + target);
    }
    const entries = await fs.readdir(target);
    if (entries.length > 0) {
      throw new AppError('clone_target_exists', '目标目录已存在且不为空：' + target);
    }
  } catch (err) {
    if (err instanceof AppError) throw err;
    if (err.code !== 'ENOENT') throw err;
  }

  return { dir, target };
}

/** 从 owner/repo 拆出并校验两段名称，同时得到 GitHub 的 clone 地址 */
function parseFullName(fullName) {
  const raw = typeof fullName === 'string' ? fullName.trim() : '';
  const parts = raw.split('/');
  if (parts.length !== 2) {
    throw new AppError('invalid_repo_name', '仓库全名应形如 owner/repo：' + raw);
  }
  const owner = validateRepoName(parts[0]);
  const name = validateRepoName(parts[1]);
  return {
    owner,
    name,
    fullName: owner + '/' + name,
    cloneUrl: 'https://github.com/' + owner + '/' + name + '.git',
  };
}

/**
 * 克隆仓库编排：校验存放路径 → 在存放目录下执行 git clone。
 * 目标目录取「存放路径/仓库名」，已存在且非空时直接拒绝，避免覆盖本地文件。
 */
function cloneRepoService({ runGit, timeoutMs = CLONE_TIMEOUT_MS }) {
  async function clone({ parentDir, fullName } = {}) {
    const repo = parseFullName(fullName);
    const { dir, target } = await resolveCloneTarget({ parentDir, repoName: repo.name });

    try {
      await runGit(dir, ['clone', '--', repo.cloneUrl, target], { timeoutMs });
    } catch (err) {
      throw new AppError('clone_failed', '克隆 ' + repo.fullName + ' 失败：' + ((err && err.message) || String(err)), {
        cause: err,
      });
    }

    return {
      owner: repo.owner,
      name: repo.name,
      fullName: repo.fullName,
      cloneUrl: repo.cloneUrl,
      path: target,
      message: '已克隆 ' + repo.fullName + ' 到 ' + target,
    };
  }

  return { clone };
}

module.exports = { cloneRepoService, resolveCloneTarget, parseFullName };
