const { AppError } = require('./errors');
const { classifyError, isGlobalError } = require('./classify-error');

const API_BASE = 'https://api.github.com';
const DEFAULT_DELAYS = [500, 1000];
const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function encodeSegments(value) {
  return String(value)
    .split('/')
    .map(encodeURIComponent)
    .join('/');
}

/**
 * GitHub 客户端：直连 REST + Git Data API，不再经过浏览器或本地 MCP 中转。
 * 重试规则与原实现一致：网络失败与 5xx 可重试，进入写入阶段（stage === 'write'）后不再重试，
 * 避免重复产生远端提交。
 */
function createGithubClient({
  token,
  fetchImpl = globalThis.fetch,
  baseUrl = API_BASE,
  delays = DEFAULT_DELAYS,
  sleep = defaultSleep,
  onUnauthorized,
} = {}) {
  if (!token) {
    throw new AppError('unauthorized', '尚未授权 GitHub：请先执行「GitHub 同步：登录 GitHub」');
  }

  let currentToken = token;

  const repoBase = (owner, repo) =>
    baseUrl + '/repos/' + encodeURIComponent(owner) + '/' + encodeURIComponent(repo);

  function buildHeaders(hasBody) {
    const headers = {
      Authorization: 'Bearer ' + currentToken,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      // GitHub 会拒绝没有 User-Agent 的请求；走代理隧道时不再有 undici 自动补的那个
      'User-Agent': 'github-sync-vscode',
    };
    if (hasBody) headers['Content-Type'] = 'application/json';
    return headers;
  }

  async function httpError(res, url, stage) {
    let githubMessage = '';
    let rawSnippet = '';
    let rateLimited = false;
    let interrupted = false;
    try {
      const contentType =
        res.headers && typeof res.headers.get === 'function' ? String(res.headers.get('content-type') || '') : '';
      const text = await res.text();
      rawSnippet = text.replace(/\s+/g, ' ').trim().slice(0, 200);
      try {
        const data = JSON.parse(text);
        githubMessage = (data && data.message) || '';
        if (data && Array.isArray(data.errors) && data.errors.length > 0) {
          githubMessage += '：' + JSON.stringify(data.errors).slice(0, 200);
        }
      } catch (err) {
        githubMessage = '';
        // GitHub API 只返回 JSON：收到 HTML 说明报文在链路上被截断改写过（典型是企业代理），
        // 这种失败按传输层故障重试，而不是当成「请求非法」直接放弃
        interrupted = /text\/html/i.test(contentType) || /^</.test(rawSnippet);
      }
    } catch (err) {
      rawSnippet = '';
    }
    if (res.headers && typeof res.headers.get === 'function') {
      rateLimited = res.headers.get('x-ratelimit-remaining') === '0';
    }
    const detail = interrupted
      ? '响应不是 GitHub API 的 JSON（' + (rawSnippet ? '响应体 ' + rawSnippet : '响应体为空') + '）'
      : githubMessage || (rawSnippet ? '响应体 ' + rawSnippet : '响应体为空');
    const dumpSuffix = res.debugDumpPath ? '（报文转储：' + res.debugDumpPath + '）' : '';
    return new AppError(
      interrupted ? 'invalid_response' : 'http_error',
      'GitHub 请求失败 ' + url.replace(baseUrl, '') + '（HTTP ' + res.status + '）：' + detail + dumpSuffix,
      {
        status: res.status,
        githubMessage,
        rawBody: rawSnippet,
        debugDumpPath: res.debugDumpPath,
        stage,
        rateLimited,
        interrupted,
      }
    );
  }

  async function send(url, { method = 'GET', body, stage = 'safe' } = {}) {
    let attempt = 0;
    let authRetried = false;

    for (;;) {
      attempt += 1;

      let res;
      try {
        res = await fetchImpl(url, {
          method,
          headers: buildHeaders(body !== undefined),
          body: body === undefined ? undefined : JSON.stringify(body),
        });
      } catch (err) {
        const networkErr = new AppError('network', '网络请求失败：' + err.message, { network: true, stage });
        if (stage === 'write' || attempt > delays.length) throw networkErr;
        await sleep(delays[attempt - 1]);
        continue;
      }

      if (!res.ok) {
        const err = await httpError(res, url, stage);
        // 401 时尝试续期一次再重放；写入阶段不重放，避免重复产生远端提交
        if (err.status === 401 && !authRetried && stage !== 'write' && typeof onUnauthorized === 'function') {
          authRetried = true;
          const nextToken = await onUnauthorized();
          if (nextToken) {
            currentToken = nextToken;
            attempt -= 1;
            continue;
          }
        }
        // 429 虽然被分类为不可重试，但紧接着重试只会继续撞限流，因此同样不重试
        const retryable = classifyError(err).retryable;
        if (stage === 'write' || !retryable || attempt > delays.length) throw err;
        await sleep(delays[attempt - 1]);
        continue;
      }

      return res;
    }
  }

  async function getJson(url, options) {
    const res = await send(url, options);
    return res.json();
  }

  /** 取分支最新提交 sha；仓库或分支不存在时给出明确错误，而不是当成文件缺失 */
  async function getBranchHead(owner, repo, branch) {
    const url = repoBase(owner, repo) + '/git/ref/heads/' + encodeSegments(branch);
    try {
      const data = await getJson(url, { stage: 'safe' });
      const sha = data && data.object && data.object.sha;
      if (!sha) throw new AppError('github_error', '读取分支 ' + branch + ' 的最新提交失败');
      return sha;
    } catch (err) {
      if (err.status === 404) {
        throw new AppError('branch_not_found', '仓库或分支不存在：' + owner + '/' + repo + '@' + branch, {
          status: 404,
          githubMessage: err.githubMessage,
        });
      }
      throw err;
    }
  }

  /** 逐路径查远端 sha（树被截断时的兜底）；路径不存在返回 null */
  async function fetchOneSha({ owner, repo, ref, path }) {
    const url = repoBase(owner, repo) + '/contents/' + encodeSegments(path) + '?ref=' + encodeURIComponent(ref);
    try {
      const data = await getJson(url, { stage: 'safe' });
      return data && data.sha ? data.sha : null;
    } catch (err) {
      // 分支存在性已由 getBranchHead 确认，这里的 404 只代表该路径缺失
      if (err.status === 404) return null;
      throw err;
    }
  }

  /**
   * 在指定 ref（分支名或提交 sha）的递归树里查这些路径的 blob sha。
   * 仓库文件过多导致树被截断时退回逐文件 Contents 查询。
   */
  async function fetchTreeShas({ owner, repo, ref, paths }) {
    const tree = await getJson(repoBase(owner, repo) + '/git/trees/' + ref + '?recursive=1', { stage: 'safe' });

    if (!tree || tree.truncated !== true) {
      const shas = new Map();
      for (const entry of (tree && tree.tree) || []) {
        if (entry.type === 'blob') shas.set(entry.path, entry.sha);
      }
      return paths.map((path) => ({ path, sha: shas.has(path) ? shas.get(path) : null }));
    }

    const results = [];
    for (const path of paths) {
      results.push({ path, sha: await fetchOneSha({ owner, repo, ref, path }) });
    }
    return results;
  }

  /** 批量查远端文件 sha（以分支当前最新提交为 ref） */
  async function fetchRemoteShas({ owner, repo, branch, paths }) {
    const headSha = await getBranchHead(owner, repo, branch);
    return fetchTreeShas({ owner, repo, ref: headSha, paths });
  }

  /** 取远端文件文本内容，用于与本地索引内容做差异对比 */
  async function fetchFileText({ owner, repo, branch, path }) {
    const url = repoBase(owner, repo) + '/contents/' + encodeSegments(path) + '?ref=' + encodeURIComponent(branch);
    const data = await getJson(url, { stage: 'safe' });
    const encoding = (data && data.encoding) || 'base64';
    const raw = (data && data.content) || '';
    const text = raw ? Buffer.from(raw, encoding).toString('utf8') : '';
    return { sha: (data && data.sha) || null, text };
  }

  /** 读取当前分支 head 与它的 tree sha，作为第一个文件的提交基底 */
  async function readHead({ owner, repo, branch }) {
    const sha = await getBranchHead(owner, repo, branch);
    const commit = await getJson(repoBase(owner, repo) + '/git/commits/' + sha, { stage: 'safe' });
    return { sha, treeSha: commit.tree.sha };
  }

  /** 上传单个文件的 blob，失败时把文件大小信息补进错误消息 */
  async function uploadBlob({ owner, repo, file }) {
    try {
      const blob = await getJson(repoBase(owner, repo) + '/git/blobs', {
        method: 'POST',
        body: { content: file.contentBase64, encoding: 'base64' },
        stage: 'safe',
      });
      return blob.sha;
    } catch (err) {
      const content = String(file.contentBase64 || '');
      const bytes = Buffer.from(content, 'base64').length;
      err.message =
        '文件 ' + file.path + '（' + bytes + ' 字节，base64 ' + content.length + ' 字符）上传失败：' + err.message;
      throw err;
    }
  }

  /**
   * 写入单个文件：复核远端同路径 sha → 上传 blob（删除项跳过）→ 以当前 head 的 tree 为 base 组装 tree
   * → 创建 commit → 更新分支引用；成功后把 head 推进到新提交，供下一个文件作为基底。
   */
  async function writeOneFile({ owner, repo, branch, message, head, file }) {
    const remoteSha = await fetchOneSha({ owner, repo, ref: head.sha, path: file.path });
    const baseSha = file.baseSha || null;
    if (baseSha !== remoteSha) return { path: file.path, status: 'conflict', baseSha, remoteSha };

    const blobSha = file.deleted ? null : await uploadBlob({ owner, repo, file });
    const entry = { path: file.path, mode: '100644', type: 'blob', sha: blobSha };

    const tree = await getJson(repoBase(owner, repo) + '/git/trees', {
      method: 'POST',
      body: { base_tree: head.treeSha, tree: [entry] },
      stage: 'safe',
    });

    // 从这里开始产生提交，失败不再自动重试，避免重复产生远端提交
    const commit = await getJson(repoBase(owner, repo) + '/git/commits', {
      method: 'POST',
      body: { message, tree: tree.sha, parents: [head.sha] },
      stage: 'write',
    });

    await send(repoBase(owner, repo) + '/git/refs/heads/' + encodeSegments(branch), {
      method: 'PATCH',
      body: { sha: commit.sha, force: false },
      stage: 'write',
    });

    head.sha = commit.sha;
    head.treeSha = tree.sha;
    return { path: file.path, status: 'success', commitSha: commit.sha, blobSha, deleted: !!file.deleted };
  }

  /**
   * 逐文件独立提交：每个文件单独完成一次远端提交，删除项在 tree 中以 sha: null 表达。
   * 单个文件的冲突或非全局错误只记录在该文件结果里，继续处理下一个文件；
   * 全局错误（401/403/404/429）立即抛出，并在 err.syncProgress 上带上已处理的逐文件结果与出错文件路径。
   */
  async function syncFiles({ owner, repo, branch, message, files }) {
    const results = [];
    let head = null;

    for (const file of files) {
      try {
        if (head === null) head = await readHead({ owner, repo, branch });
        results.push(await writeOneFile({ owner, repo, branch, message, head, file }));
      } catch (err) {
        if (isGlobalError(err)) {
          err.syncProgress = { results: results.slice(), path: file.path };
          throw err;
        }
        results.push({ path: file.path, status: 'error', code: err.code, message: err.message || String(err) });
      }
    }

    return { results };
  }

  /** 当前 token 对应的登录账号 login；创建个人仓库与拼装地址都需要它 */
  async function getAuthenticatedUser() {
    const data = await getJson(baseUrl + '/user', { stage: 'safe' });
    const login = data && data.login;
    if (!login) throw new AppError('github_error', '读取当前登录账号失败：GitHub 响应缺少 login');
    return login;
  }

  /**
   * 在当前登录账号下创建仓库。
   * GitHub 只在 auto_init 为 true 时才应用 license_template，因此选了 License 必然产生一个初始提交。
   * 创建属于会产生副作用且不可安全重放的请求（重发会撞同名 422），按写入阶段处理不自动重试。
   */
  async function createRepo({ name, visibility = 'private', license } = {}) {
    const body = { name, private: visibility !== 'public' };
    if (license) {
      body.license_template = license;
      body.auto_init = true;
    }

    let data;
    try {
      data = await getJson(baseUrl + '/user/repos', { method: 'POST', body, stage: 'write' });
    } catch (err) {
      throw mapCreateRepoError(err);
    }

    const owner = data && data.owner && data.owner.login;
    if (!owner || !data.name) {
      throw new AppError('github_error', '创建仓库失败：GitHub 响应缺少 owner 或仓库名');
    }
    const fullName = owner + '/' + data.name;
    return {
      owner,
      name: data.name,
      url: data.html_url || 'https://github.com/' + fullName,
      cloneUrl: data.clone_url || 'https://github.com/' + fullName + '.git',
      defaultBranch: data.default_branch || '',
      private: typeof data.private === 'boolean' ? data.private : body.private,
    };
  }

  /** 建仓失败时替换掉面向同步写入的通用分类，直接给出建仓场景的明确错误码 */
  function mapCreateRepoError(err) {
    if (!err || err.status === undefined || err.rateLimited) return err;
    const extra = { status: err.status, githubMessage: err.githubMessage, stage: err.stage };
    if (err.status === 403) {
      return new AppError('repo_create_forbidden', '权限不足：当前账号或 token 无权创建仓库', extra);
    }
    if (err.status === 422) {
      const detail = String(err.githubMessage || '');
      if (/already exists/i.test(detail)) {
        return new AppError('repo_already_exists', '仓库名已存在：该账号下已有同名仓库', extra);
      }
      return new AppError('repo_create_validation', '创建仓库被 GitHub 拒绝：' + (detail || '请求参数不合法'), extra);
    }
    return err;
  }

  /**
   * 列出当前授权账号可见的全部仓库（个人、协作者、组织成员），按全名排序。
   * GitHub 每页最多 100 条，逐页翻到不满一页为止，供克隆时选择。
   */
  async function listRepos({ perPage = 100, maxPages = 50 } = {}) {
    const repos = [];
    for (let page = 1; page <= maxPages; page += 1) {
      const url =
        baseUrl +
        '/user/repos?affiliation=owner,collaborator,organization_member' +
        '&sort=full_name&direction=asc&per_page=' +
        perPage +
        '&page=' +
        page;
      const data = await getJson(url, { stage: 'safe' });
      const batch = Array.isArray(data) ? data : [];
      for (const item of batch) {
        if (!item || !item.name || !item.owner || !item.owner.login) continue;
        const owner = item.owner.login;
        repos.push({
          fullName: item.full_name || owner + '/' + item.name,
          owner,
          name: item.name,
          cloneUrl: item.clone_url || 'https://github.com/' + owner + '/' + item.name + '.git',
          private: !!item.private,
          defaultBranch: item.default_branch || '',
        });
      }
      if (batch.length < perPage) break;
    }
    return repos;
  }

  return {
    getBranchHead,
    fetchRemoteShas,
    fetchFileText,
    syncFiles,
    getAuthenticatedUser,
    createRepo,
    listRepos,
  };
}

module.exports = { createGithubClient, API_BASE };
