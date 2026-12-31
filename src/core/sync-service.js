const { AppError } = require('./errors');
const { classifyError, isGlobalError } = require('./classify-error');
const { gitBlobSha } = require('./blob-sha');
const { readStagedChanges, readIndexFile, resolveBranchName } = require('./git-index');

const REJECTION_MESSAGES = {
  delete_not_supported: '不支持删除文件：该工具只负责写入',
  file_too_large: '文件超过大小上限，拒绝同步',
  local_unreadable: '本地索引读取失败，拒绝同步',
};

/**
 * 同步编排：本地校验（逐文件拒绝）→ 查远端 sha → 逐文件独立提交 → git fetch。
 * github 客户端与 git 执行器都从外部注入，便于单测替换。
 */
function createSyncService({ runGit, getClient, maxFileBytes, logger = () => {} }) {
  /** git fetch 失败不影响「提交已写入」的事实，因此作为结果字段返回而不是抛出 */
  async function recordFetch(cwd) {
    try {
      await runGit(cwd, ['fetch']);
      return { ok: true };
    } catch (err) {
      return { ok: false, message: err.message || String(err) };
    }
  }

  /** 本地校验不再整批阻断：超限或读取失败的文件单独标记为拒绝，其余文件继续同步 */
  function collectLocalRejections(staged) {
    const fileResults = new Map();
    for (const file of staged.files) {
      if (staged.rejections.has(file.path)) {
        const reason = staged.rejections.get(file.path);
        fileResults.set(file.path, { path: file.path, status: 'rejected', reason, message: REJECTION_MESSAGES[reason] });
      } else if (staged.readErrors.has(file.path)) {
        fileResults.set(file.path, {
          path: file.path,
          status: 'rejected',
          reason: staged.readErrors.get(file.path),
          message: REJECTION_MESSAGES.local_unreadable,
        });
      }
    }
    return fileResults;
  }

  /** 读远端基底并把候选文件组装成待写入 payload；远端已不存在的删除项归入 alreadyAbsent */
  async function precheckRemote({ staged, candidates, owner, repo, branch }) {
    const client = await getClient();
    const remote = await client.fetchRemoteShas({ owner, repo, branch, paths: candidates.map((file) => file.path) });
    const remoteShas = new Map((remote || []).map((item) => [item.path, item.sha === undefined ? null : item.sha]));

    const alreadyAbsent = new Set();
    const payload = [];
    for (const file of candidates) {
      const baseSha = remoteShas.has(file.path) ? remoteShas.get(file.path) : null;
      if (file.deleted) {
        // 远端已不存在的删除项没有写入动作，按「已一致」计入逐文件结果
        if (baseSha === null) {
          alreadyAbsent.add(file.path);
          continue;
        }
        payload.push({ path: file.path, deleted: true, baseSha });
        continue;
      }
      payload.push({ path: file.path, contentBase64: staged.locals.get(file.path).contentBase64, baseSha });
    }
    return { client, payload, alreadyAbsent };
  }

  /**
   * 逐文件写入候选文件。全局错误（401/403/404/429）中止同步：
   * 已写入结果保留，出错文件路径与逐文件结果放在 aborted 里交给合并阶段标注。
   */
  async function syncCandidates({ staged, candidates, owner, repo, branch, message }) {
    const alreadyAbsent = new Set();
    let pre;
    try {
      pre = await precheckRemote({ staged, candidates, owner, repo, branch });
    } catch (err) {
      if (!isGlobalError(err)) throw err;
      return {
        alreadyAbsent,
        remoteResults: [],
        aborted: { info: classifyError(err), syncProgress: { results: [], path: candidates[0].path } },
      };
    }
    for (const filePath of pre.alreadyAbsent) alreadyAbsent.add(filePath);
    if (pre.payload.length === 0) return { alreadyAbsent, remoteResults: [], aborted: null };

    logger('写入 ' + owner + '/' + repo + '@' + branch + '：' + pre.payload.length + ' 个文件');
    try {
      const written = await pre.client.syncFiles({ owner, repo, branch, message, files: pre.payload });
      return { alreadyAbsent, remoteResults: (written && written.results) || [], aborted: null };
    } catch (err) {
      if (!isGlobalError(err)) throw err;
      const syncProgress = err.syncProgress || { results: [], path: pre.payload[0].path };
      return {
        alreadyAbsent,
        remoteResults: syncProgress.results || [],
        aborted: { info: classifyError(err), syncProgress },
      };
    }
  }

  /** 把客户端逐文件结果映射成统一的逐文件结果项 */
  function mergeRemoteItem({ file, staged, result, aborted, abortedPath }) {
    const localSha = staged.locals.has(file.path) ? staged.locals.get(file.path).sha : null;

    if (result && result.status === 'success') {
      return {
        path: file.path,
        status: 'success',
        deleted: !!file.deleted,
        localSha: file.deleted ? null : localSha,
        remoteSha: result.blobSha || null,
        commitSha: result.commitSha || null,
      };
    }
    if (result && result.status === 'conflict') {
      return {
        path: file.path,
        status: 'conflict',
        localSha,
        remoteSha: result.remoteSha === undefined ? null : result.remoteSha,
        expectedSha: result.baseSha === undefined ? null : result.baseSha,
        message: '远端文件已变化，未写入',
      };
    }
    if (result && result.status === 'error') {
      return {
        path: file.path,
        status: 'error',
        reason: result.code || 'write_failed',
        message: result.message || '写入失败',
      };
    }
    if (aborted && file.path === abortedPath) {
      return { path: file.path, status: 'error', reason: aborted.info.code, message: aborted.info.message };
    }
    return { path: file.path, status: 'skipped', reason: 'aborted', message: '同步已中止，未尝试' };
  }

  /** 按暂存区变更顺序合并本地拒绝项、已一致项与远端逐文件结果 */
  function mergeResults({ files, staged, fileResults, alreadyAbsent, remoteResults, aborted }) {
    const remoteByPath = new Map(remoteResults.map((item) => [item.path, item]));
    const abortedPath = aborted ? aborted.syncProgress.path : null;

    for (const file of files) {
      if (fileResults.has(file.path)) continue;
      if (alreadyAbsent.has(file.path)) {
        fileResults.set(file.path, { path: file.path, status: 'success', deleted: true, alreadyAbsent: true });
        continue;
      }
      const result = remoteByPath.get(file.path);
      fileResults.set(file.path, mergeRemoteItem({ file, staged, result, aborted, abortedPath }));
    }
    return files.map((file) => fileResults.get(file.path));
  }

  /** 由逐文件结果归纳整体状态与摘要 */
  function summarize({ results, aborted }) {
    const successCount = results.filter((item) => item.status === 'success').length;
    const commitCount = results.filter((item) => item.commitSha).length;

    let status;
    if (successCount === results.length) status = commitCount > 0 ? 'success' : 'empty';
    else if (successCount > 0) status = 'partial';
    else status = 'error';

    let message;
    if (status === 'empty') message = '暂存区的变化在远端已全部一致，无需写入';
    else if (status === 'success') message = '已写入远端';
    else if (aborted) {
      message = '同步已中止：' + aborted.info.message + (aborted.info.suggestion ? '。' + aborted.info.suggestion : '');
    } else if (status === 'partial') message = '部分成功：部分文件未写入';
    else message = '同步失败：所有文件都未写入';

    return { status, message, commitCount };
  }

  async function syncStaged({ cwd, owner, repo, branch: branchArg, message }) {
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

    const fileResults = collectLocalRejections(staged);
    const candidates = files.filter((file) => !fileResults.has(file.path));
    const synced =
      candidates.length > 0
        ? await syncCandidates({ staged, candidates, owner, repo, branch, message })
        : { alreadyAbsent: new Set(), remoteResults: [], aborted: null };

    const results = mergeResults({
      files,
      staged,
      fileResults,
      alreadyAbsent: synced.alreadyAbsent,
      remoteResults: synced.remoteResults,
      aborted: synced.aborted,
    });

    const summary = summarize({ results, aborted: synced.aborted });
    // git fetch 在所有文件处理结束后只执行一次；没有产生任何提交时远端没变，不必 fetch
    const gitFetch = summary.commitCount > 0 ? await recordFetch(cwd) : null;

    return { status: summary.status, owner, repo, branch, message: summary.message, results, gitFetch };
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
