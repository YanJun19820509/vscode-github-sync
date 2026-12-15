const { AppError } = require('./errors');
const { gitBlobSha } = require('./blob-sha');
const { readStagedChanges, readIndexFile, resolveBranchName } = require('./git-index');

const REJECTION_MESSAGES = {
  delete_not_supported: '不支持删除文件：该工具只负责写入',
  binary_not_supported: '文件包含 NUL 字节，按二进制处理，拒绝同步',
  file_too_large: '文件超过大小上限，拒绝同步',
};

/**
 * 同步编排：本地校验 → 查远端 sha → 组装 payload → 一次原子提交 → git fetch。
 * github 客户端与 git 执行器都从外部注入，便于单测替换。
 */
function createSyncService({ runGit, getClient, maxFileBytes, logger = () => {} }) {
  /** 本地校验未通过（二进制、超限）或读取失败时，整批不写入并逐文件给原因 */
  function blockedResult({ owner, repo, branch, files, rejections, readErrors }) {
    const hasRejection = rejections.size > 0;
    const hasReadError = readErrors.size > 0;
    let message = '有本地文件无法读取，整批未写入';
    if (hasRejection) {
      message = hasReadError ? '有文件不满足同步条件或无法读取，整批未写入' : '有文件不满足同步条件，整批未写入';
    }

    return {
      status: hasRejection ? 'rejected' : 'error',
      owner,
      repo,
      branch,
      message,
      results: files.map((file) => {
        if (rejections.has(file.path)) {
          const reason = rejections.get(file.path);
          return { path: file.path, status: 'rejected', reason, message: REJECTION_MESSAGES[reason] };
        }
        if (readErrors.has(file.path)) {
          return { path: file.path, status: 'error', reason: readErrors.get(file.path) };
        }
        return { path: file.path, status: 'skipped', reason: hasRejection ? 'batch_rejected' : 'batch_error' };
      }),
    };
  }

  /** 冲突时逐文件返回：冲突文件给双方 sha，其余标记为因整批冲突而跳过 */
  function conflictResult({ owner, repo, branch, message, files, conflictPaths, localShaOf, remoteShaOf, expectedShaOf }) {
    return {
      status: 'conflict',
      owner,
      repo,
      branch,
      message,
      results: files.map((file) =>
        conflictPaths.has(file.path)
          ? {
              path: file.path,
              status: 'conflict',
              localSha: localShaOf(file.path),
              remoteSha: remoteShaOf(file.path),
              expectedSha: expectedShaOf(file),
            }
          : {
              path: file.path,
              status: 'skipped',
              reason: 'batch_conflict',
              localSha: localShaOf(file.path),
              remoteSha: remoteShaOf(file.path),
            }
      ),
    };
  }

  /** git fetch 失败不影响「提交已写入」的事实，因此作为结果字段返回而不是抛出 */
  async function recordFetch(cwd) {
    try {
      await runGit(cwd, ['fetch']);
      return { ok: true };
    } catch (err) {
      return { ok: false, message: err.message || String(err) };
    }
  }

  async function syncStaged({ cwd, owner, repo, branch: branchArg, message, force = false }) {
    const staged = await readStagedChanges(runGit, cwd, { maxFileBytes });
    const branch = branchArg || staged.branch;
    if (!branch || branch === 'HEAD') {
      throw new AppError(
        'detached_head',
        '当前处于游离 HEAD，无法确定分支；请在设置 githubSync.branch 中显式指定分支'
      );
    }

    const files = staged.files;
    if (files.length === 0) {
      return { status: 'empty', owner, repo, branch, message: '暂存区没有可同步的变化', results: [] };
    }

    if (staged.rejections.size > 0 || staged.readErrors.size > 0) {
      return blockedResult({
        owner,
        repo,
        branch,
        files,
        rejections: staged.rejections,
        readErrors: staged.readErrors,
      });
    }

    const client = await getClient();
    const remote = await client.fetchRemoteShas({ owner, repo, branch, paths: files.map((file) => file.path) });
    const remoteShas = new Map((remote || []).map((item) => [item.path, item.sha === undefined ? null : item.sha]));
    const remoteShaOf = (filePath) => (remoteShas.has(filePath) ? remoteShas.get(filePath) : null);

    // 远端已不存在的删除项没有写入动作，但仍作为「已一致」计入逐文件结果
    const alreadyAbsent = new Set();
    const payload = [];
    for (const file of files) {
      const baseSha = remoteShaOf(file.path);
      if (file.deleted) {
        if (baseSha === null) {
          alreadyAbsent.add(file.path);
          continue;
        }
        payload.push({ path: file.path, deleted: true, baseSha });
        continue;
      }
      payload.push({ path: file.path, contentBase64: staged.locals.get(file.path).contentBase64, baseSha });
    }

    if (payload.length === 0) {
      return {
        status: 'empty',
        owner,
        repo,
        branch,
        message: '暂存区的变化在远端已全部一致，无需写入',
        results: files.map((file) => ({ path: file.path, status: 'success', deleted: true, alreadyAbsent: true })),
      };
    }

    logger('写入 ' + owner + '/' + repo + '@' + branch + '：' + payload.length + ' 个文件');
    const written = await client.syncFiles({ owner, repo, branch, message, files: payload, force });

    // 客户端在写入前复核 baseSha，若期间远端变化会返回冲突而不是提交
    if (written.status === 'conflict') {
      const racedShas = new Map((written.conflicts || []).map((item) => [item.path, item.remoteSha === undefined ? null : item.remoteSha]));
      return conflictResult({
        owner,
        repo,
        branch,
        message: '远端文件在写入前已发生变化，整批未写入',
        files,
        conflictPaths: new Set(racedShas.keys()),
        localShaOf: (filePath) => (staged.locals.has(filePath) ? staged.locals.get(filePath).sha : null),
        remoteShaOf: (filePath) => (racedShas.has(filePath) ? racedShas.get(filePath) : remoteShaOf(filePath)),
        expectedShaOf: (file) => remoteShaOf(file.path),
      });
    }

    const gitFetch = await recordFetch(cwd);
    const blobShas = new Map((written.results || []).map((item) => [item.path, item.blobSha]));

    return {
      status: 'success',
      owner,
      repo,
      branch,
      message: '已写入远端',
      commitSha: written.commitSha,
      results: files.map((file) => {
        if (alreadyAbsent.has(file.path)) {
          return { path: file.path, status: 'success', deleted: true, alreadyAbsent: true };
        }
        if (file.deleted) {
          return { path: file.path, status: 'success', deleted: true, commitSha: written.commitSha };
        }
        return {
          path: file.path,
          status: 'success',
          localSha: staged.locals.get(file.path).sha,
          remoteSha: blobShas.get(file.path) || null,
          commitSha: written.commitSha,
        };
      }),
      gitFetch,
    };
  }

  /** 比较索引区内容与远端同路径文件的 blob sha */
  async function checkStatus({ cwd, owner, repo, branch: branchArg, paths }) {
    const branch = branchArg || (await resolveBranchName(runGit, cwd));
    if (!branch || branch === 'HEAD') {
      throw new AppError(
        'detached_head',
        '当前处于游离 HEAD，无法确定分支；请在设置 githubSync.branch 中显式指定分支'
      );
    }

    const localShas = new Map();
    for (const filePath of paths) {
      let buffer = null;
      try {
        buffer = await readIndexFile(runGit, cwd, filePath);
      } catch (err) {
        if (err.code !== 'git_failed' && err.code !== 'git_timeout') throw err;
      }
      localShas.set(filePath, buffer ? gitBlobSha(buffer) : null);
    }

    const client = await getClient();
    const remote = await client.fetchRemoteShas({ owner, repo, branch, paths });
    const remoteShas = new Map((remote || []).map((item) => [item.path, item.sha === undefined ? null : item.sha]));

    const results = paths.map((filePath) => {
      const localSha = localShas.has(filePath) ? localShas.get(filePath) : null;
      const remoteSha = remoteShas.has(filePath) ? remoteShas.get(filePath) : null;
      return {
        path: filePath,
        localSha,
        remoteSha,
        inSync: localSha !== null && localSha === remoteSha,
        remoteAhead: remoteSha !== null && remoteSha !== localSha,
      };
    });

    return { owner, repo, branch, results };
  }

  return { syncStaged, checkStatus };
}

module.exports = { createSyncService, REJECTION_MESSAGES };
