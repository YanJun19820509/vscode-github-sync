const vscode = require('vscode');
const { AppError } = require('./core/errors');
const { runGit } = require('./core/git-runner');
const { readStagedChanges, readIndexFile } = require('./core/git-index');
const { parseOwnerRepo } = require('./core/remote-url');
const { classifyError } = require('./core/classify-error');
const { createGithubClient } = require('./core/github-client');
const { createFetch, resolveProxy } = require('./core/proxy-fetch');
const { createSyncService } = require('./core/sync-service');
const auth = require('./auth');

const CONTENT_SCHEME = 'github-sync';
// 内存差异文档最多保留的份数，避免连续对比大文件时一直占内存
const MAX_DOCS = 40;

let output;
let statusBar;
let extContext;
let provider;
let inFlight = false;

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
        '无法确定仓库：请在设置中填写 githubSync.owner 与 githubSync.repo（当前 origin 地址无法解析）'
      );
    }
    owner = owner || parsed.owner;
    repoName = repoName || parsed.repo;
  }

  const head = repo.state.HEAD;
  const branchSetting = (cfg.get('branch') || '').trim();
  const branch = branchSetting || (head && head.name) || '';
  if (!branch) {
    throw new AppError('detached_head', '当前处于游离 HEAD，请在设置 githubSync.branch 中显式指定分支');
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
  if (proxy) output.appendLine('网络通道：经代理 ' + proxy);
  return createFetch({ proxy });
}

async function createClient() {
  const session = await auth.getToken({ context: extContext });
  output.appendLine(
    'GitHub 凭据来源：' + (session.source === 'vscode-github' ? 'VS Code 内置 GitHub 认证' : '设备授权 token')
  );
  return createGithubClient({ token: session.token, fetchImpl: await createNetworkFetch() });
}

function createService() {
  return createSyncService({
    runGit,
    getClient: createClient,
    maxFileBytes: config().get('maxFileBytes'),
    logger: (message) => output.appendLine(message),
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

function watchRepositories(context) {
  const api = getGitApi();
  if (!api) {
    output.appendLine('未找到内置 Git 扩展，状态栏不会显示待同步数量');
    return;
  }
  const watch = (repo) => {
    context.subscriptions.push(repo.state.onDidChange(() => refreshStatusBar(repo)));
    refreshStatusBar(repo);
  };
  api.repositories.forEach(watch);
  context.subscriptions.push(api.onDidOpenRepository(watch));
}

function reportError(err) {
  const info = classifyError(err);
  output.appendLine('失败 [' + info.code + '] ' + info.message + (info.githubMessage ? '：' + info.githubMessage : ''));
  if (err && err.stack) output.appendLine(err.stack);
  vscode.window
    .showErrorMessage(info.message + '。' + (info.suggestion || ''), '查看输出')
    .then((picked) => {
      if (picked === '查看输出') output.show(true);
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

function reportResult(result) {
  if (result.status === 'empty') {
    output.appendLine(result.message);
    vscode.window.showInformationMessage(result.message);
    return;
  }

  if (result.status === 'rejected' || result.status === 'error') {
    output.appendLine('整批未写入：' + result.message);
    for (const item of result.results) {
      if (item.status === 'skipped') continue;
      output.appendLine('  ' + item.path + ' | ' + item.status + ' | ' + (item.message || item.reason || ''));
    }
    vscode.window.showWarningMessage(result.message + '，详情见输出面板');
    output.show(true);
    return;
  }

  const commit = shortSha(result.commitSha);
  for (const item of result.results) {
    output.appendLine(
      '  ' + item.path + ' | ' + (item.deleted ? '删除' : '写入') + (item.alreadyAbsent ? '（远端已无此文件）' : '')
    );
  }

  const fetchNote =
    result.gitFetch && result.gitFetch.ok === false ? '；git fetch 失败：' + result.gitFetch.message : '';
  const text =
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
    fetchNote;

  output.appendLine(text);
  if (result.gitFetch && result.gitFetch.ok === false) vscode.window.showWarningMessage(text);
  else vscode.window.showInformationMessage(text);
}

async function askCommitMessage(fileCount) {
  const fallback = 'github-sync: 同步 ' + fileCount + ' 个暂存文件';
  const value = await vscode.window.showInputBox({
    prompt: '远端提交信息',
    value: fallback,
    ignoreFocusOut: true,
  });
  if (value === undefined) return null;
  return value.trim() || fallback;
}

/** 冲突后按用户选择覆盖远端：跳过 baseSha 复核，整批重写一次 */
async function resolveConflict(result, target, message) {
  if (result.status !== 'conflict') return result;

  const conflicts = result.results.filter((item) => item.status === 'conflict');
  output.appendLine('冲突文件：' + conflicts.map((item) => item.path + '（远端 ' + shortSha(item.remoteSha) + '）').join('，'));

  const picked = await vscode.window.showWarningMessage(
    '有 ' + conflicts.length + ' 个文件在远端已被改动，整批未写入。',
    { modal: true },
    '覆盖远端',
    '查看详情'
  );
  if (picked === '查看详情') {
    output.show(true);
    return null;
  }
  if (picked !== '覆盖远端') return null;

  const ok = await vscode.window.showWarningMessage(
    '覆盖会丢弃远端这些文件的最新内容，确认继续？',
    { modal: true },
    '确认覆盖'
  );
  if (ok !== '确认覆盖') return null;

  output.appendLine('用户选择覆盖远端，跳过 baseSha 复核重新写入');
  return createService().syncStaged({ ...target, message, force: true });
}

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

  const confirmBranches = config().get('confirmBranches') || [];
  if (confirmBranches.includes(target.branch)) {
    const ok = await vscode.window.showWarningMessage(
      '即将向 ' + target.branch + ' 分支写入远端提交（' + target.owner + '/' + target.repo + '），确认继续？',
      { modal: true },
      '继续'
    );
    if (ok !== '继续') return;
  }

  inFlight = true;
  refreshStatusBar(repo);
  try {
    await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: '同步暂存区到 GitHub',
        cancellable: false,
      },
      async (progress) => {
        progress.report({ message: target.owner + '/' + target.repo + '@' + target.branch });
        const first = await createService().syncStaged({ ...target, message });
        const final = await resolveConflict(first, target, message);
        if (final) reportResult(final);
      }
    );
  } finally {
    inFlight = false;
    refreshStatusBar(repo);
  }
}

async function commandCheckStatus(arg) {
  const repo = pickRepository(arg);
  const target = resolveTarget(repo);
  const staged = await readStagedChanges(runGit, target.cwd, { maxFileBytes: config().get('maxFileBytes') });
  const paths = staged.files.filter((file) => !file.deleted).map((file) => file.path);
  if (paths.length === 0) {
    vscode.window.showInformationMessage('暂存区没有可比较的文件');
    return;
  }

  const result = await createService().checkStatus({ ...target, paths });
  output.appendLine('比对 ' + target.owner + '/' + target.repo + '@' + result.branch + '（' + paths.length + ' 个文件）');

  let same = 0;
  let ahead = 0;
  let missing = 0;
  for (const item of result.results) {
    if (item.inSync) same += 1;
    else if (item.remoteAhead) ahead += 1;
    else missing += 1;
    output.appendLine(
      '  ' +
        item.path +
        ' | 本地 ' +
        shortSha(item.localSha) +
        ' | 远端 ' +
        shortSha(item.remoteSha) +
        ' | ' +
        (item.inSync ? '一致' : item.remoteAhead ? '远端已不同' : '远端缺失')
    );
  }
  output.show(true);
  vscode.window.showInformationMessage(
    '比对完成：一致 ' + same + '，远端不同 ' + ahead + '，远端缺失 ' + missing
  );
}

async function commandShowDiff(arg) {
  const repo = pickRepository(arg);
  const target = resolveTarget(repo);
  const staged = await readStagedChanges(runGit, target.cwd, { maxFileBytes: config().get('maxFileBytes') });
  const candidates = staged.files
    .filter((file) => !file.deleted && !staged.rejections.has(file.path) && staged.locals.has(file.path))
    .map((file) => file.path);
  if (candidates.length === 0) {
    vscode.window.showInformationMessage('暂存区没有可比较的文本文件');
    return;
  }

  const picked = await vscode.window.showQuickPick(candidates, { placeHolder: '选择要与远端比较的文件' });
  if (!picked) return;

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
}

/** 把授权状态与当前可用入口写进输出面板：未授权给步骤，已授权给命令清单 */
async function logAuthStatus() {
  output.appendLine('—— 授权状态 ——');
  try {
    const session = await auth.getToken({ context: extContext });
    const source =
      session.source === 'vscode-github'
        ? 'VS Code 内置 GitHub 认证' + (session.label ? '（@' + session.label + '）' : '')
        : '设备授权 token（保存在 SecretStorage，重启窗口后仍有效）';
    output.appendLine('已授权：' + source);
    output.appendLine('可用命令：');
    output.appendLine('  GitHub 同步：同步暂存区到远端 —— 把索引区变更写成一次远端提交，成功后自动 git fetch');
    output.appendLine('  GitHub 同步：比对本地与远端 —— 逐文件比较索引内容与远端 blob sha');
    output.appendLine('  GitHub 同步：查看与远端的差异 —— 选文件后用 diff 视图对比远端与本地暂存');
    output.appendLine('  GitHub 同步：退出登录（清除本机保存的 token）');
    output.appendLine('入口：源代码管理标题栏的云上传/比对图标、状态栏「GitHub 同步」、命令面板');
  } catch (err) {
    output.appendLine('未授权：' + err.message);
    output.appendLine('授权步骤：');
    output.appendLine('  1. 命令面板执行「GitHub 同步：登录 GitHub」');
    output.appendLine('  2. 内置 GitHub 认证不可用时自动改用设备授权，此时需要先在设置 githubSync.clientId 填入启用了 Device Flow 的 OAuth App Client ID');
    output.appendLine('  3. 按弹窗提示打开 github.com/login/device，输入设备码并点 Authorize（scope 为 repo）');
    output.appendLine('  4. token 会存入 SecretStorage，之后重启窗口无需重新授权');
    output.appendLine('  若访问 GitHub 被拦截，先在 githubSync.proxy 或 VS Code http.proxy 配置代理');
  }
}

async function commandSignIn() {
  try {
    const session = await vscode.authentication.getSession('github', ['repo'], { createIfNone: true });
    output.appendLine('已通过 VS Code 内置 GitHub 认证登录：@' + session.account.label);
    vscode.window.showInformationMessage('已登录 GitHub：@' + session.account.label);
  } catch (err) {
    output.appendLine('内置 GitHub 认证不可用（' + err.message + '），改用设备授权');
    const token = await auth.signInWithDeviceFlow({
      context: extContext,
      clientId: config().get('clientId'),
      fetchImpl: await createNetworkFetch(),
      output,
    });
    vscode.window.showInformationMessage('设备授权成功，token 已保存（尾号 ' + token.slice(-4) + '）');
  }
  await logAuthStatus();
}

async function commandSignOut() {
  await auth.signOut({ context: extContext });
  vscode.window.showInformationMessage('已清除本机保存的设备授权 token；VS Code 内置 GitHub 登录请在账号菜单中退出');
  await logAuthStatus();
}

function activate(context) {
  extContext = context;
  output = vscode.window.createOutputChannel('GitHub 同步');
  statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
  statusBar.command = 'githubSync.syncStaged';
  setStatusBar('$(cloud) GitHub 同步', '同步暂存区到远端');
  statusBar.show();

  provider = new ContentProvider();

  context.subscriptions.push(
    output,
    statusBar,
    vscode.workspace.registerTextDocumentContentProvider(CONTENT_SCHEME, provider),
    vscode.commands.registerCommand('githubSync.syncStaged', command(commandSyncStaged)),
    vscode.commands.registerCommand('githubSync.checkStatus', command(commandCheckStatus)),
    vscode.commands.registerCommand('githubSync.showDiff', command(commandShowDiff)),
    vscode.commands.registerCommand('githubSync.signIn', command(commandSignIn)),
    vscode.commands.registerCommand('githubSync.signOut', command(commandSignOut)),
    vscode.commands.registerCommand('githubSync.showOutput', () => output.show(true))
  );

  watchRepositories(context);
  output.appendLine('GitHub 同步扩展已激活');
  logAuthStatus().catch((err) => output.appendLine('读取授权状态失败：' + err.message));
}

function deactivate() {}

module.exports = { activate, deactivate };
