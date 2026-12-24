const vscode = require('vscode');
const path = require('path');
const { AppError } = require('./core/errors');
const { runGit } = require('./core/git-runner');
const { readStagedChanges, readIndexFile, parseNameStatus } = require('./core/git-index');
const { parseOwnerRepo } = require('./core/remote-url');
const { classifyError } = require('./core/classify-error');
const { createGithubClient } = require('./core/github-client');
const { createFetch, resolveProxy } = require('./core/proxy-fetch');
const { createSyncService } = require('./core/sync-service');
const { createRepoService, validateRepoName, LICENSE_TEMPLATES } = require('./core/create-repo');
const { cloneRepoService } = require('./core/clone-repo');
const { toPanelConfig, normalizeConfig } = require('./core/panel-config');
const { createPanelProvider } = require('./panel');
const auth = require('./auth');

const CONTENT_SCHEME = 'github-sync';
// 内存差异文档最多保留的份数，避免连续对比大文件时一直占内存
const MAX_DOCS = 40;
const PANEL_VIEW_ID = 'githubSync.panel';

let output;
let statusBar;
let extContext;
let provider;
let panel;
let inFlight = false;
let broadcastTimer = null;

const logListeners = new Set();

/** 日志同时写输出通道并广播给控制面板；面板未打开时订阅者为空，不影响日志 */
const log = {
  appendLine(line) {
    output.appendLine(line);
    for (const listener of logListeners) listener(line);
  },
  show(preserveFocus) {
    output.show(preserveFocus);
  },
};

function config() {
  return vscode.workspace.getConfiguration('githubSync');
}

function shortSha(sha) {
  return sha ? sha.slice(0, 7) : '(无)';
}

/** 内存文本供 vscode.diff 读取，不必在磁盘上落临时文件 */
class ContentProvider {
  constructor() {
    this.items = new Map();
    this.seq = 0;
  }

  add(label, text) {
    const id = String(++this.seq);
    this.items.set(id, text);
    if (this.items.size > MAX_DOCS) {
      const oldest = this.items.keys().next().value;
      this.items.delete(oldest);
    }
    return vscode.Uri.parse(CONTENT_SCHEME + ':/' + encodeURIComponent(label) + '?id=' + id);
  }

  provideTextDocumentContent(uri) {
    const id = new URLSearchParams(uri.query).get('id');
    return this.items.has(id) ? this.items.get(id) : '';
  }
}

function getGitApi() {
  const ext = vscode.extensions.getExtension('vscode.git');
  if (!ext || !ext.exports) return null;
  return ext.exports.getAPI(1);
}

/** 优先取命令携带的 Uri 所属仓库，其次当前编辑器，最后第一个仓库 */
function pickRepository(arg) {
  const api = getGitApi();
  if (!api) throw new AppError('git_extension_missing', '未找到内置 Git 扩展，无法读取仓库信息');
  const targetUri = arg instanceof vscode.Uri ? arg : vscode.window.activeTextEditor && vscode.window.activeTextEditor.document.uri;
  const repo = (targetUri && api.getRepository(targetUri)) || api.repositories[0];
  if (!repo) throw new AppError('not_a_git_repo', '当前工作区没有可用的 git 仓库');
  return repo;
}

/** owner/repo 优先取设置，留空则从 origin 远端地址解析；branch 留空则用当前本地分支 */
function resolveTarget(repo) {
  const cfg = config();
  let owner = (cfg.get('owner') || '').trim();
  let repoName = (cfg.get('repo') || '').trim();

  if (!owner || !repoName) {
    const remote = (repo.state.remotes || [])[0] || {};
    const parsed = parseOwnerRepo(remote.fetchUrl || remote.pushUrl || '');
    if (!parsed) {
      throw new AppError(
        'missing_target',
        '无法确定仓库：请在控制面板或设置中填写 githubSync.owner 与 githubSync.repo（当前 origin 地址无法解析）'
      );
    }
    owner = owner || parsed.owner;
    repoName = repoName || parsed.repo;
  }

  const head = repo.state.HEAD;
  const branchSetting = (cfg.get('branch') || '').trim();
  const branch = branchSetting || (head && head.name) || '';
  if (!branch) {
    throw new AppError('detached_head', '当前处于游离 HEAD，请在控制面板或设置 githubSync.branch 中显式指定分支');
  }

  return { owner, repo: repoName, branch, cwd: repo.rootUri.fsPath };
}

/**
 * 代理地址来源顺序：扩展设置 → VS Code 的 http.proxy → 环境变量 → 当前仓库的 git http.proxy。
 * 最后一档是为了跟 git 自身保持同一个出口：企业网里 git 能通、Node 直连被重置时不用重复配置。
 */
async function resolveProxyUrl() {
  const fromSettings = resolveProxy({
    setting: config().get('proxy'),
    httpSetting: vscode.workspace.getConfiguration('http').get('proxy'),
    env: process.env,
  });
  if (fromSettings) return fromSettings;

  try {
    const folder = (vscode.workspace.workspaceFolders || [])[0];
    if (!folder) return '';
    const stdout = await runGit(folder.uri.fsPath, ['config', '--get', 'http.proxy']);
    return stdout.toString('utf8').trim();
  } catch (err) {
    // git config 没有这一项时会以非零码退出，属于「没配代理」，按直连处理
    return '';
  }
}

/** 每次命令执行时现取代理配置，改完设置不必重载窗口 */
async function createNetworkFetch() {
  const proxy = await resolveProxyUrl();
  if (proxy) log.appendLine('网络通道：经代理 ' + proxy);
  return createFetch({ proxy });
}

async function createClient() {
  const fetchImpl = await createNetworkFetch();
  const session = await auth.getToken({ context: extContext, fetchImpl });
  log.appendLine(
    'GitHub 凭据来源：' + (session.source === 'vscode-github' ? 'VS Code 内置 GitHub 认证' : '设备授权 token')
  );
  return createGithubClient({
    token: session.token,
    fetchImpl,
    // 访问令牌在请求途中失效（例如提前过期或已过期很久）时，强制续期一次再重放
    onUnauthorized: () => auth.forceRefreshToken({ context: extContext, fetchImpl }),
  });
}

function createService() {
  return createSyncService({
    runGit,
    getClient: createClient,
    maxFileBytes: config().get('maxFileBytes'),
    logger: (message) => log.appendLine(message),
  });
}

function setStatusBar(text, tooltip) {
  statusBar.text = text;
  statusBar.tooltip = tooltip;
}

function refreshStatusBar(repo) {
  const api = getGitApi();
  const target = repo || (api && api.repositories[0]);
  const count = target && target.state.indexChanges ? target.state.indexChanges.length : 0;

  if (inFlight) {
    setStatusBar('$(sync~spin) GitHub 同步中', '正在写入远端');
    return;
  }
  if (count > 0) {
    setStatusBar('$(cloud-upload) 待同步 ' + count, '暂存区有 ' + count + ' 个文件待写入远端，点击同步');
    return;
  }
  setStatusBar('$(cloud) GitHub 同步', '暂存区没有待同步的变化');
}

/** 面板读状态会拉起 git 子进程，短时间内多次变化合并成一次刷新 */
function broadcastState() {
  if (broadcastTimer) return;
  broadcastTimer = setTimeout(() => {
    broadcastTimer = null;
    if (panel) panel.refresh();
  }, 200);
}

function watchRepositories(context) {
  const api = getGitApi();
  if (!api) {
    log.appendLine('未找到内置 Git 扩展，状态栏不会显示待同步数量');
    return;
  }
  const watch = (repo) => {
    context.subscriptions.push(
      repo.state.onDidChange(() => {
        refreshStatusBar(repo);
        broadcastState();
      })
    );
    refreshStatusBar(repo);
  };
  api.repositories.forEach(watch);
  context.subscriptions.push(
    api.onDidOpenRepository((repo) => {
      watch(repo);
      broadcastState();
    })
  );
}

function reportError(err) {
  const info = classifyError(err);
  log.appendLine('失败 [' + info.code + '] ' + info.message + (info.githubMessage ? '：' + info.githubMessage : ''));
  if (err && err.stack) log.appendLine(err.stack);
  vscode.window
    .showErrorMessage(info.message + '。' + (info.suggestion || ''), '查看输出')
    .then((picked) => {
      if (picked === '查看输出') log.show(true);
    });
}

/** 命令统一入口：把异常转成分类后的可读提示，避免弹出原始堆栈 */
function command(handler) {
  return async (arg) => {
    try {
      await handler(arg);
    } catch (err) {
      reportError(err);
    }
  };
}

function defaultCommitMessage(fileCount) {
  return 'github-sync: 同步 ' + fileCount + ' 个暂存文件';
}

async function askCommitMessage(fileCount) {
  const fallback = defaultCommitMessage(fileCount);
  const value = await vscode.window.showInputBox({
    prompt: '远端提交信息',
    value: fallback,
    ignoreFocusOut: true,
  });
  if (value === undefined) return null;
  return value.trim() || fallback;
}

/** 写入 confirmBranches 里的分支前弹窗二次确认，命令与面板共用 */
async function confirmBranch(target) {
  const confirmBranches = config().get('confirmBranches') || [];
  if (!confirmBranches.includes(target.branch)) return true;

  const ok = await vscode.window.showWarningMessage(
    '即将向 ' + target.branch + ' 分支写入远端提交（' + target.owner + '/' + target.repo + '），确认继续？',
    { modal: true },
    '继续'
  );
  return ok === '继续';
}

/** 冲突后按用户选择覆盖远端：跳过 baseSha 复核，整批重写一次 */
async function resolveConflict(result, target, message) {
  if (result.status !== 'conflict') return result;

  const conflicts = result.results.filter((item) => item.status === 'conflict');
  log.appendLine('冲突文件：' + conflicts.map((item) => item.path + '（远端 ' + shortSha(item.remoteSha) + '）').join('，'));

  const picked = await vscode.window.showWarningMessage(
    '有 ' + conflicts.length + ' 个文件在远端已被改动，整批未写入。',
    { modal: true },
    '覆盖远端',
    '查看详情'
  );
  if (picked === '查看详情') {
    log.show(true);
    return null;
  }
  if (picked !== '覆盖远端') return null;

  const ok = await vscode.window.showWarningMessage(
    '覆盖会丢弃远端这些文件的最新内容，确认继续？',
    { modal: true },
    '确认覆盖'
  );
  if (ok !== '确认覆盖') return null;

  log.appendLine('用户选择覆盖远端，跳过 baseSha 复核重新写入');
  return createService().syncStaged({ ...target, message, force: true });
}

/** 真正执行同步（含冲突交互），命令与面板共用；用户中途取消返回 null */
async function executeSync({ repo, target, message }) {
  inFlight = true;
  refreshStatusBar(repo);
  try {
    return await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: '同步暂存区到 GitHub',
        cancellable: false,
      },
      async (progress) => {
        progress.report({ message: target.owner + '/' + target.repo + '@' + target.branch });
        const first = await createService().syncStaged({ ...target, message });
        return resolveConflict(first, target, message);
      }
    );
  } finally {
    inFlight = false;
    refreshStatusBar(repo);
    broadcastState();
  }
}

function writeResultLog(result) {
  if (result.status === 'empty') {
    log.appendLine(result.message);
    return;
  }

  if (result.status === 'rejected' || result.status === 'error') {
    log.appendLine('整批未写入：' + result.message);
    for (const item of result.results) {
      if (item.status === 'skipped') continue;
      log.appendLine('  ' + item.path + ' | ' + item.status + ' | ' + (item.message || item.reason || ''));
    }
    return;
  }

  const commit = shortSha(result.commitSha);
  for (const item of result.results) {
    log.appendLine('  ' + item.path + ' | ' + (item.deleted ? '删除' : '写入') + (item.alreadyAbsent ? '（远端已无此文件）' : ''));
  }

  const fetchNote =
    result.gitFetch && result.gitFetch.ok === false ? '；git fetch 失败：' + result.gitFetch.message : '';
  log.appendLine(
    '已写入 ' +
      result.owner +
      '/' +
      result.repo +
      '@' +
      result.branch +
      '，提交 ' +
      commit +
      '（' +
      result.results.length +
      ' 个文件）' +
      fetchNote
  );
}

function resultNotice(result) {
  if (result.status === 'empty') return { level: 'info', text: result.message };
  if (result.status === 'rejected' || result.status === 'error') {
    return { level: 'warning', text: result.message + '，详情见输出面板' };
  }
  const fetchNote =
    result.gitFetch && result.gitFetch.ok === false ? '；git fetch 失败：' + result.gitFetch.message : '';
  return {
    level: result.gitFetch && result.gitFetch.ok === false ? 'warning' : 'info',
    text:
      '已写入 ' +
      result.owner +
      '/' +
      result.repo +
      '@' +
      result.branch +
      '，提交 ' +
      shortSha(result.commitSha) +
      '（' +
      result.results.length +
      ' 个文件）' +
      fetchNote,
  };
}

function reportResult(result) {
  writeResultLog(result);
  const notice = resultNotice(result);
  if (notice.level === 'warning') {
    if (result.status === 'rejected' || result.status === 'error') log.show(true);
    vscode.window.showWarningMessage(notice.text);
    return;
  }
  vscode.window.showInformationMessage(notice.text);
}

/** 把编排结果压成面板能直接渲染的结构 */
function toPanelResult(result) {
  const fetchNote =
    result.gitFetch && result.gitFetch.ok === false ? '；git fetch 失败：' + result.gitFetch.message : '';
  return {
    status: result.status,
    message: result.message || '',
    owner: result.owner,
    repo: result.repo,
    branch: result.branch,
    commitSha: result.commitSha || null,
    fetchNote,
    files: (result.results || []).map((item) => ({
      path: item.path,
      status: item.status,
      deleted: !!item.deleted,
      alreadyAbsent: !!item.alreadyAbsent,
      localSha: item.localSha || null,
      remoteSha: item.remoteSha || null,
      note: item.message || item.reason || '',
    })),
  };
}

function emptyPanelResult(target, status, message) {
  return toPanelResult({ status, message, owner: target.owner, repo: target.repo, branch: target.branch, results: [] });
}

/* ------------------------------ 同步 ------------------------------ */

async function commandSyncStaged(arg) {
  if (inFlight) {
    vscode.window.showInformationMessage('已有同步任务在进行中');
    return;
  }

  const repo = pickRepository(arg);
  const target = resolveTarget(repo);
  const staged = await readStagedChanges(runGit, target.cwd, { maxFileBytes: config().get('maxFileBytes') });
  if (staged.files.length === 0) {
    vscode.window.showInformationMessage('暂存区没有可同步的变化');
    return;
  }

  const message = await askCommitMessage(staged.files.length);
  if (message === null) return;
  if (!(await confirmBranch(target))) return;

  const final = await executeSync({ repo, target, message });
  if (final) reportResult(final);
}

/** 面板入口：提交信息由面板输入框给出，其余校验与命令一致 */
async function panelSync({ message } = {}) {
  if (inFlight) throw new AppError('busy', '已有同步任务在进行中');

  const repo = pickRepository();
  const target = resolveTarget(repo);
  const staged = await readStagedChanges(runGit, target.cwd, { maxFileBytes: config().get('maxFileBytes') });
  if (staged.files.length === 0) {
    return emptyPanelResult(target, 'empty', '暂存区没有可同步的变化');
  }

  const commitMessage = (message || '').trim() || defaultCommitMessage(staged.files.length);
  if (!(await confirmBranch(target))) {
    return emptyPanelResult(target, 'cancelled', '已在分支确认弹窗中取消，未写入远端');
  }

  const final = await executeSync({ repo, target, message: commitMessage });
  if (!final) {
    return emptyPanelResult(target, 'cancelled', '已取消，未写入远端');
  }
  writeResultLog(final);
  return toPanelResult(final);
}

/* ------------------------------ 比对 ------------------------------ */

async function runCheck(arg) {
  const repo = pickRepository(arg);
  const target = resolveTarget(repo);
  const staged = await readStagedChanges(runGit, target.cwd, { maxFileBytes: config().get('maxFileBytes') });
  const paths = staged.files.filter((file) => !file.deleted).map((file) => file.path);
  if (paths.length === 0) {
    return { status: 'empty', message: '暂存区没有可比较的文件', rows: [] };
  }

  const result = await createService().checkStatus({ ...target, paths });
  log.appendLine('比对 ' + target.owner + '/' + target.repo + '@' + result.branch + '（' + paths.length + ' 个文件）');

  let same = 0;
  let ahead = 0;
  let missing = 0;
  const rows = result.results.map((item) => {
    const state = item.inSync ? '一致' : item.remoteAhead ? '远端已不同' : '远端缺失';
    if (item.inSync) same += 1;
    else if (item.remoteAhead) ahead += 1;
    else missing += 1;
    log.appendLine(
      '  ' +
        item.path +
        ' | 本地 ' +
        shortSha(item.localSha) +
        ' | 远端 ' +
        shortSha(item.remoteSha) +
        ' | ' +
        state
    );
    return { path: item.path, localSha: item.localSha, remoteSha: item.remoteSha, state };
  });

  return { status: 'ok', branch: result.branch, same, ahead, missing, rows };
}

async function commandCheckStatus(arg) {
  const result = await runCheck(arg);
  if (result.status === 'empty') {
    vscode.window.showInformationMessage(result.message);
    return;
  }
  log.show(true);
  vscode.window.showInformationMessage(
    '比对完成：一致 ' + result.same + '，远端不同 ' + result.ahead + '，远端缺失 ' + result.missing
  );
}

/* ------------------------------ 差异 ------------------------------ */

/** arg 为命令携带的 Uri/路径，path 为面板点选的单个文件 */
async function runShowDiff({ arg, path } = {}) {
  const repo = pickRepository(arg);
  const target = resolveTarget(repo);
  const staged = await readStagedChanges(runGit, target.cwd, { maxFileBytes: config().get('maxFileBytes') });
  const candidates = staged.files
    .filter((file) => !file.deleted && !staged.rejections.has(file.path) && staged.locals.has(file.path))
    .map((file) => file.path);
  if (candidates.length === 0) {
    return { opened: false, message: '暂存区没有可比较的文本文件' };
  }

  let picked = path && candidates.includes(path) ? path : null;
  if (!picked) {
    picked = await vscode.window.showQuickPick(candidates, { placeHolder: '选择要与远端比较的文件' });
  }
  if (!picked) return { opened: false };

  const localBuffer = await readIndexFile(runGit, target.cwd, picked);
  const client = await createClient();
  let remote;
  try {
    remote = await client.fetchFileText({ ...target, path: picked });
  } catch (err) {
    // 远端还没有这个文件：用空内容对比，效果等同于「全部是新增」
    if (err.status === 404) remote = { sha: null, text: '' };
    else throw err;
  }

  const left = provider.add(picked + '（远端 ' + target.branch + '）', remote.text);
  const right = provider.add(picked + '（本地暂存）', localBuffer.toString('utf8'));
  await vscode.commands.executeCommand('vscode.diff', left, right, picked + '（远端 ↔ 本地暂存）');
  return { opened: true, path: picked };
}

/* ------------------------------ 授权 ------------------------------ */

/** 把授权状态与当前可用入口写进输出面板：未授权给步骤，已授权给命令清单 */
async function logAuthStatus() {
  log.appendLine('—— 授权状态 ——');
  try {
    const session = await auth.getToken({ context: extContext, fetchFactory: createNetworkFetch });
    const source =
      session.source === 'vscode-github'
        ? 'VS Code 内置 GitHub 认证' + (session.label ? '（@' + session.label + '）' : '')
        : '已保存的 GitHub token（保存在 SecretStorage，访问令牌到期会自动续期）';
    log.appendLine('已授权：' + source);
    log.appendLine('可用入口：');
    log.appendLine('  侧边栏 GitHub 同步控制面板 —— 同步、比对、差异、配置、授权、日志都在面板里');
    log.appendLine('  命令面板「GitHub 同步：…」与源代码管理标题栏的云上传/比对图标仍然可用');
  } catch (err) {
    log.appendLine('未授权：' + err.message);
    log.appendLine('授权步骤（两种方式任选其一）：');
    log.appendLine('  方式一 设备授权：在侧边栏控制面板点「登录 GitHub」（或命令面板执行「GitHub 同步：登录 GitHub」）');
    log.appendLine('    已内置默认 OAuth App Client ID，无需配置；想换用自己的 OAuth App 可设置 githubSync.clientId');
    log.appendLine('    授权页会自动打开、设备码会自动复制到剪贴板，在网页上粘贴并点 Authorize（scope 为 repo）即可');
    log.appendLine('  方式二 Personal Access Token：在面板点「用 Token 登录」自动打开 github.com/settings/tokens，生成后粘贴回面板保存');
    log.appendLine('  token 会存入 SecretStorage，之后重启窗口无需重新授权');
    log.appendLine('  若访问 GitHub 被拦截，先在面板或设置里配置代理');
  }
}

async function runSignIn() {
  try {
    const session = await vscode.authentication.getSession('github', ['repo'], { createIfNone: true });
    log.appendLine('已通过 VS Code 内置 GitHub 认证登录：@' + session.account.label);
    vscode.window.showInformationMessage('已登录 GitHub：@' + session.account.label);
  } catch (err) {
    log.appendLine('内置 GitHub 认证不可用（' + err.message + '），改用设备授权');
    const token = await auth.signInWithDeviceFlow({
      context: extContext,
      clientId: config().get('clientId'),
      fetchImpl: await createNetworkFetch(),
      output: log,
    });
    vscode.window.showInformationMessage('设备授权成功，token 已保存（尾号 ' + token.slice(-4) + '）');
  }
  await logAuthStatus();
}

async function runSignOut() {
  await auth.signOut({ context: extContext });
  vscode.window.showInformationMessage('已清除本机保存的设备授权 token；VS Code 内置 GitHub 登录请在账号菜单中退出');
  await logAuthStatus();
}

/* ------------------------------ 创建仓库 ------------------------------ */

const VISIBILITY_PICKS = [
  { label: '私有（private，默认）', value: 'private' },
  { label: '公开（public）', value: 'public' },
];

/** 建仓目标目录：当前活动编辑器所在的工作区文件夹，否则第一个工作区文件夹 */
function pickWorkspaceFolder() {
  const folders = vscode.workspace.workspaceFolders || [];
  if (folders.length === 0) {
    throw new AppError('no_workspace', '没有可用的工作区文件夹，请先用 VS Code 打开一个文件夹');
  }
  const editor = vscode.window.activeTextEditor;
  if (editor) {
    const folder = vscode.workspace.getWorkspaceFolder(editor.document.uri);
    if (folder) return folder;
  }
  return folders[0];
}

function defaultRepoName(folder) {
  return path.basename(folder.uri.fsPath);
}

/** 只创建远端仓库并关联本地，不上传本地代码；命令与面板共用 */
async function executeCreateRepo({ folder, name, visibility, license }) {
  const service = createRepoService({ runGit, getClient: createClient });
  return vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: '创建 GitHub 仓库',
      cancellable: false,
    },
    async (progress) => {
      progress.report({ message: name });
      const result = await service.create({ cwd: folder.uri.fsPath, name, visibility, license });
      log.appendLine(result.message);
      return result;
    }
  );
}

async function askRepoName(fallback) {
  const value = await vscode.window.showInputBox({
    prompt: '新仓库名称',
    value: fallback,
    ignoreFocusOut: true,
    validateInput: (input) => {
      try {
        validateRepoName(input);
        return null;
      } catch (err) {
        return err.message;
      }
    },
  });
  return value === undefined ? null : value;
}

async function commandCreateRepo() {
  const folder = pickWorkspaceFolder();
  const name = await askRepoName(defaultRepoName(folder));
  if (name === null) return;

  const visibility = await vscode.window.showQuickPick(VISIBILITY_PICKS, {
    placeHolder: '选择仓库可见性（默认私有）',
  });
  if (!visibility) return;

  const license = await vscode.window.showQuickPick(
    LICENSE_TEMPLATES.map((item) => ({ label: item.label, value: item.value })),
    { placeHolder: '选择 License（默认不选，生成空仓库）' }
  );
  if (!license) return;

  const result = await executeCreateRepo({
    folder,
    name,
    visibility: visibility.value,
    license: license.value,
  });
  vscode.window.showInformationMessage(result.message);
}

async function panelCreateRepo(input) {
  const folder = pickWorkspaceFolder();
  const data = input || {};
  const result = await executeCreateRepo({
    folder,
    name: data.name,
    visibility: data.visibility,
    license: data.license,
  });
  return { message: result.message };
}

/* ------------------------------ 克隆仓库 ------------------------------ */

async function listCloneRepos() {
  const client = await createClient();
  const repos = await client.listRepos();
  log.appendLine('读取仓库列表：' + repos.length + ' 个');
  return repos;
}

/** 弹出系统目录选择框，返回选中的存放目录；用户取消返回空串 */
async function chooseCloneDir(current) {
  let defaultUri;
  if (current) {
    defaultUri = vscode.Uri.file(current);
  } else {
    const folders = vscode.workspace.workspaceFolders || [];
    if (folders.length > 0) defaultUri = folders[0].uri;
  }
  const picked = await vscode.window.showOpenDialog({
    canSelectFiles: false,
    canSelectFolders: true,
    canSelectMany: false,
    openLabel: '选择此目录',
    defaultUri,
  });
  if (!picked || picked.length === 0) return '';
  return picked[0].fsPath;
}

async function executeCloneRepo({ parentDir, fullName }) {
  const service = cloneRepoService({ runGit });
  return vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: '克隆 GitHub 仓库',
      cancellable: false,
    },
    async (progress) => {
      progress.report({ message: fullName });
      const result = await service.clone({ parentDir, fullName });
      log.appendLine(result.message);
      return result;
    }
  );
}

async function panelCloneRepo(input) {
  const data = input || {};
  const result = await executeCloneRepo({ parentDir: data.dir, fullName: data.fullName });
  return { message: result.message, path: result.path };
}

async function commandCloneRepo() {
  const repos = await listCloneRepos();
  if (repos.length === 0) {
    vscode.window.showInformationMessage('当前 GitHub 账号下没有可克隆的仓库');
    return;
  }
  const picked = await vscode.window.showQuickPick(
    repos.map((repo) => ({
      label: repo.fullName,
      description: repo.private ? '私有' : '公开',
      detail: repo.cloneUrl,
      repo,
    })),
    { placeHolder: '选择要克隆的 GitHub 仓库' }
  );
  if (!picked) return;

  const dir = await chooseCloneDir('');
  if (!dir) return;

  const result = await executeCloneRepo({ parentDir: dir, fullName: picked.repo.fullName });
  vscode.window.showInformationMessage(result.message);
}

/* ------------------------------ 面板状态 ------------------------------ */

function readPanelConfig() {
  const cfg = config();
  return toPanelConfig({
    owner: cfg.get('owner'),
    repo: cfg.get('repo'),
    branch: cfg.get('branch'),
    maxFileBytes: cfg.get('maxFileBytes'),
    confirmBranches: cfg.get('confirmBranches'),
    clientId: cfg.get('clientId'),
    proxy: cfg.get('proxy'),
  });
}

/** 面板保存配置：合法项直接写进用户设置，非法项单独回传给界面提示 */
async function savePanelConfig(input) {
  const { settings, errors } = normalizeConfig(input || {});
  const cfg = config();
  for (const key of Object.keys(settings)) {
    await cfg.update(key, settings[key], vscode.ConfigurationTarget.Global);
  }
  if (Object.keys(settings).length > 0) {
    log.appendLine('配置已更新：' + Object.keys(settings).join('、') + (errors.length ? '（部分字段未通过校验）' : ''));
  }
  return { errors, config: readPanelConfig() };
}

async function getPanelState() {
  const state = {
    config: readPanelConfig(),
    target: null,
    targetError: null,
    staged: { count: 0, files: [], error: null },
    auth: { signedIn: false, source: '', label: '' },
    createRepo: { defaultName: '' },
    inFlight,
  };

  try {
    state.createRepo = { defaultName: defaultRepoName(pickWorkspaceFolder()) };
  } catch (err) {
    state.createRepo = { defaultName: '' };
  }

  try {
    const repo = pickRepository();
    const target = resolveTarget(repo);
    state.target = { owner: target.owner, repo: target.repo, branch: target.branch };
    try {
      const raw = (await runGit(target.cwd, ['diff', '--cached', '--name-status', '-z', '-M'])).toString('utf8');
      const files = parseNameStatus(raw).map((file) => ({ path: file.path, deleted: !!file.deleted }));
      state.staged = { count: files.length, files, error: null };
    } catch (err) {
      state.staged = { count: 0, files: [], error: '读取暂存区失败：' + err.message };
    }
  } catch (err) {
    state.targetError = err.message;
  }

  try {
    const session = await auth.getToken({ context: extContext, fetchFactory: createNetworkFetch });
    state.auth = { signedIn: true, source: session.source, label: session.label || '' };
  } catch (err) {
    state.auth = { signedIn: false, source: '', label: '' };
  }

  return state;
}

const panelOps = {
  getState: getPanelState,
  saveConfig: savePanelConfig,
  sync: panelSync,
  createRepo: panelCreateRepo,
  listRepos: listCloneRepos,
  chooseCloneDir: (current) => chooseCloneDir(current),
  cloneRepo: panelCloneRepo,
  check: () => runCheck(),
  showDiff: (path) => runShowDiff({ path }),
  signIn: async () => {
    await runSignIn();
    return { message: '已登录 GitHub' };
  },
  openTokenPage: () => auth.openTokenPage(),
  savePat: async (token) => {
    const value = await auth.saveManualToken({ context: extContext, token });
    log.appendLine('已保存手动填写的 GitHub token（尾号 ' + value.slice(-4) + '）');
    return { message: 'token 已保存（尾号 ' + value.slice(-4) + '），后续同步会直接使用它' };
  },
  signOut: async () => {
    await runSignOut();
    return { message: '已清除本机保存的 token' };
  },
  showOutput: () => log.show(true),
};

function activate(context) {
  extContext = context;
  output = vscode.window.createOutputChannel('GitHub 同步');
  statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
  statusBar.command = 'githubSync.syncStaged';
  setStatusBar('$(cloud) GitHub 同步', '同步暂存区到远端');
  statusBar.show();

  provider = new ContentProvider();
  panel = createPanelProvider({ ops: panelOps });

  const logSubscription = (line) => panel.pushLog(line);
  logListeners.add(logSubscription);

  context.subscriptions.push(
    output,
    statusBar,
    vscode.workspace.registerTextDocumentContentProvider(CONTENT_SCHEME, provider),
    vscode.window.registerWebviewViewProvider(PANEL_VIEW_ID, panel, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
    vscode.commands.registerCommand('githubSync.syncStaged', command(commandSyncStaged)),
    vscode.commands.registerCommand('githubSync.checkStatus', command(commandCheckStatus)),
    vscode.commands.registerCommand('githubSync.showDiff', command((arg) => runShowDiff({ arg }))),
    vscode.commands.registerCommand('githubSync.createRepo', command(commandCreateRepo)),
    vscode.commands.registerCommand('githubSync.cloneRepo', command(commandCloneRepo)),
    vscode.commands.registerCommand('githubSync.signIn', command(runSignIn)),
    vscode.commands.registerCommand('githubSync.signOut', command(runSignOut)),
    vscode.commands.registerCommand('githubSync.showOutput', () => log.show(true)),
    vscode.commands.registerCommand('githubSync.openPanel', () =>
      vscode.commands.executeCommand(PANEL_VIEW_ID + '.focus')
    ),
    {
      dispose: () => {
        logListeners.delete(logSubscription);
        if (broadcastTimer) {
          clearTimeout(broadcastTimer);
          broadcastTimer = null;
        }
        panel = null;
      },
    }
  );

  watchRepositories(context);
  log.appendLine('GitHub 同步扩展已激活');
  logAuthStatus().catch((err) => log.appendLine('读取授权状态失败：' + err.message));
}

function deactivate() {
  if (broadcastTimer) {
    clearTimeout(broadcastTimer);
    broadcastTimer = null;
  }
}

module.exports = { activate, deactivate };
