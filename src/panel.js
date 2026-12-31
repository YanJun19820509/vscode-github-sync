const { classifyError } = require('./core/classify-error');
const { LICENSE_TEMPLATES } = require('./core/create-repo');

const MAX_LOG_LINES = 400;

function makeNonce() {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let text = '';
  for (let i = 0; i < 32; i += 1) text += chars.charAt(Math.floor(Math.random() * chars.length));
  return text;
}

/**
 * 侧边栏控制面板：只负责渲染与收集输入，所有真实动作都交回扩展宿主执行。
 * 每个动作串行执行（busy 互斥），避免连点触发并发同步。
 */
function createPanelProvider({ ops }) {
  let view = null;
  let busy = null;
  let logBuffer = [];

  function post(message) {
    if (view) view.webview.postMessage(message);
  }

  function pushLog(line) {
    logBuffer.push(line);
    if (logBuffer.length > MAX_LOG_LINES * 2) logBuffer = logBuffer.slice(-MAX_LOG_LINES * 2);
    post({ type: 'log', line });
  }

  async function pushState() {
    if (!view) return;
    try {
      post({ type: 'state', state: await ops.getState() });
    } catch (err) {
      post({ type: 'notice', level: 'error', message: err.message });
    }
  }

  async function runAction(name, label, task) {
    if (busy) {
      post({ type: 'notice', level: 'warn', message: '正在执行「' + label + '」，请稍候' });
      return;
    }
    busy = name;
    post({ type: 'busy', busy, label });
    try {
      await task();
    } catch (err) {
      const info = classifyError(err);
      post({ type: 'notice', level: 'error', message: info.message + (info.suggestion ? '。' + info.suggestion : '') });
    } finally {
      busy = null;
      post({ type: 'busy', busy: null });
      await pushState();
    }
  }

  async function handle(message) {
    switch (message && message.type) {
      case 'ready':
        post({ type: 'logReset', lines: logBuffer.slice(-MAX_LOG_LINES) });
        await pushState();
        return;
      case 'refresh':
        await pushState();
        return;
      case 'saveConfig':
        await runAction('config', '保存配置', async () => {
          const outcome = await ops.saveConfig(message.config);
          post({ type: 'configSaved', errors: outcome.errors });
        });
        return;
      case 'sync':
        await runAction('sync', '同步暂存区', async () => {
          post({ type: 'result', result: await ops.sync({ message: message.message }) });
        });
        return;
      case 'check':
        await runAction('check', '比对本地与远端', async () => {
          post({ type: 'checkResult', result: await ops.check() });
        });
        return;
      case 'diff':
        await runAction('diff', '查看与远端的差异', async () => {
          const result = await ops.showDiff(message.path);
          if (result && result.message) post({ type: 'notice', level: 'info', message: result.message });
        });
        return;
      case 'signIn':
        await runAction('signIn', '登录 GitHub', async () => {
          const result = await ops.signIn();
          post({ type: 'notice', level: 'info', message: result.message });
        });
        return;
      case 'openTokenPage':
        await ops.openTokenPage();
        return;
      case 'savePat':
        await runAction('savePat', '保存 token', async () => {
          const result = await ops.savePat(message.token);
          post({ type: 'patSaved', message: result.message });
        });
        return;
      case 'createRepo':
        await runAction('createRepo', '创建 GitHub 仓库', async () => {
          const result = await ops.createRepo({
            name: message.name,
            visibility: message.visibility,
            license: message.license,
          });
          post({ type: 'notice', level: 'info', message: result.message });
        });
        return;
      case 'listRepos':
        await runAction('listRepos', '读取仓库列表', async () => {
          post({ type: 'repos', repos: await ops.listRepos() });
        });
        return;
      case 'chooseCloneDir': {
        const picked = await ops.chooseCloneDir(message.current);
        if (picked) post({ type: 'cloneDir', path: picked });
        return;
      }
      case 'cloneRepo':
        await runAction('cloneRepo', '克隆仓库', async () => {
          const result = await ops.cloneRepo({ fullName: message.fullName, dir: message.dir });
          post({ type: 'notice', level: 'info', message: result.message });
        });
        return;
      case 'signOut':
        await runAction('signOut', '退出登录', async () => {
          const result = await ops.signOut();
          post({ type: 'notice', level: 'info', message: result.message });
        });
        return;
      case 'output':
        ops.showOutput();
        return;
      default:
        return;
    }
  }

  function resolveWebviewView(webviewView) {
    view = webviewView;
    webviewView.webview.options = { enableScripts: true };
    webviewView.webview.html = renderHtml();

    const receive = webviewView.webview.onDidReceiveMessage((message) => {
      handle(message).catch((err) => post({ type: 'notice', level: 'error', message: err.message }));
    });
    const visibility = webviewView.onDidChangeVisibility(() => {
      if (webviewView.visible) pushState();
    });

    view.onDidDispose(() => {
      receive.dispose();
      visibility.dispose();
      view = null;
    });
  }

  return { resolveWebviewView, pushLog, refresh: pushState };
}

function renderHtml() {
  const nonce = makeNonce();
  const csp = [
    "default-src 'none'",
    "style-src 'nonce-" + nonce + "'",
    "script-src 'nonce-" + nonce + "'",
  ].join('; ');

  return (
    '<!DOCTYPE html>\n' +
    '<html lang="zh-CN">\n' +
    '<head>\n' +
    '<meta charset="UTF-8">\n' +
    '<meta http-equiv="Content-Security-Policy" content="' + csp + '">\n' +
    '<style nonce="' + nonce + '">' + STYLE + '</style>\n' +
    '</head>\n' +
    '<body>\n' +
    BODY +
    '<script nonce="' + nonce + '">' + SCRIPT + '</script>\n' +
    '</body>\n' +
    '</html>'
  );
}

const STYLE = `
body {
  padding: 10px 12px 16px;
  font-family: var(--vscode-font-family);
  font-size: var(--vscode-font-size);
  color: var(--vscode-foreground);
}
.head { display: flex; align-items: center; justify-content: space-between; }
.title { font-weight: 600; }
.line { margin-top: 4px; }
.muted { color: var(--vscode-descriptionForeground); }
.small { font-size: 11px; }
.error { color: var(--vscode-errorForeground); }
.warn { color: var(--vscode-editorWarning-foreground, #cca700); }
.hidden { display: none; }
button {
  background: var(--vscode-button-background);
  color: var(--vscode-button-foreground);
  border: none;
  border-radius: 2px;
  padding: 4px 10px;
  font-size: 12px;
  cursor: pointer;
}
button:hover:not(:disabled) { background: var(--vscode-button-hoverBackground); }
button.secondary {
  background: var(--vscode-button-secondaryBackground);
  color: var(--vscode-button-secondaryForeground);
}
button.secondary:hover:not(:disabled) { background: var(--vscode-button-secondaryHoverBackground); }
button.ghost {
  background: transparent;
  color: var(--vscode-textLink-foreground);
  padding: 2px 4px;
}
button:disabled { opacity: 0.5; cursor: default; }
.wide { width: 100%; margin-top: 6px; }
.row { display: flex; gap: 6px; flex-wrap: wrap; margin-top: 6px; }
input {
  width: 100%;
  box-sizing: border-box;
  background: var(--vscode-input-background);
  color: var(--vscode-input-foreground);
  border: 1px solid var(--vscode-input-border, transparent);
  border-radius: 2px;
  padding: 3px 6px;
  font-family: inherit;
  font-size: 12px;
}
input:focus { outline: 1px solid var(--vscode-focusBorder); outline-offset: -1px; }
select {
  width: 100%;
  box-sizing: border-box;
  background: var(--vscode-dropdown-background);
  color: var(--vscode-dropdown-foreground);
  border: 1px solid var(--vscode-dropdown-border, transparent);
  border-radius: 2px;
  padding: 3px 6px;
  font-family: inherit;
  font-size: 12px;
}
details { margin-top: 10px; padding-top: 6px; border-top: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.2)); }
summary { cursor: pointer; font-weight: 600; }
.badge {
  background: var(--vscode-badge-background);
  color: var(--vscode-badge-foreground);
  border-radius: 8px;
  padding: 0 6px;
  font-size: 11px;
  font-weight: 400;
}
.list { margin-top: 6px; }
.list .item {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 3px 0;
  border-bottom: 1px dashed var(--vscode-panel-border, rgba(128,128,128,0.2));
}
.path {
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  direction: rtl;
  text-align: left;
}
.field { display: block; margin-top: 8px; }
.field > span { display: block; margin-bottom: 3px; color: var(--vscode-descriptionForeground); font-size: 11px; }
.form .row { margin-top: 10px; }
.log {
  max-height: 220px;
  overflow: auto;
  background: var(--vscode-textCodeBlock-background);
  padding: 6px;
  margin: 6px 0 0;
  font-family: var(--vscode-editor-font-family);
  font-size: 11px;
  white-space: pre-wrap;
  word-break: break-all;
}
`;

const LICENSE_OPTIONS_HTML = LICENSE_TEMPLATES.map(
  (item) => '<option value="' + item.value + '">' + item.label + '</option>'
).join('');

const BODY = [
  '<div class="head">',
  '  <span class="title">GitHub 同步</span>',
  '  <button id="refresh" class="ghost" title="重新读取状态">刷新</button>',
  '</div>',
  '<div id="authText" class="line small muted">读取授权状态…</div>',
  '<div id="targetText" class="line small muted">读取仓库信息…</div>',
  '<div id="problem" class="line small warn hidden"></div>',
  '<div id="notice" class="line small muted hidden"></div>',
  '<section>',
  '  <label class="field"><span>提交信息（留空自动生成）</span>',
  '    <input id="message" type="text" placeholder="github-sync: 同步 N 个暂存文件">',
  '  </label>',
  '  <button id="sync" class="wide">同步暂存区到远端</button>',
  '  <div class="row">',
  '    <button id="check" class="secondary">比对本地与远端</button>',
  '    <button id="diff" class="secondary">查看差异</button>',
  '    <button id="output" class="ghost">输出日志</button>',
  '  </div>',
  '  <div class="row">',
  '    <button id="signIn" class="secondary">登录 GitHub</button>',
  '    <button id="usePat" class="ghost">用 Token 登录</button>',
  '    <button id="signOut" class="ghost hidden">退出登录</button>',
  '  </div>',
  '  <div id="patBox" class="hidden">',
  '    <label class="field"><span>粘贴 GitHub token（已自动打开生成页，记得勾选 repo 权限）</span>',
  '      <input id="pat" type="text" placeholder="ghp_... 或 github_pat_...">',
  '    </label>',
  '    <div class="row"><button id="savePat">保存 token</button></div>',
  '  </div>',
  '</section>',
  '<details id="stagedBox" open>',
  '  <summary>暂存区 <span id="stagedCount" class="badge">0</span></summary>',
  '  <div id="stagedList" class="list small muted">暂存区没有变化</div>',
  '</details>',
  '<details id="resultBox">',
  '  <summary>最近一次同步结果</summary>',
  '  <div id="resultBody" class="list small muted">尚未同步</div>',
  '</details>',
  '<details id="checkBox">',
  '  <summary>比对结果</summary>',
  '  <div id="checkBody" class="list small muted">尚未比对</div>',
  '</details>',
  '<details id="createRepoBox">',
  '  <summary>创建 GitHub 仓库</summary>',
  '  <div class="form">',
  '    <label class="field"><span>仓库名（默认当前工作区文件夹名）</span><input id="create-name" type="text" placeholder="my-project"></label>',
  '    <label class="field"><span>可见性</span>',
  '      <select id="create-visibility">',
  '        <option value="private">私有（private）</option>',
  '        <option value="public">公开（public）</option>',
  '      </select>',
  '    </label>',
  '    <label class="field"><span>License（选择后会由 GitHub 生成初始提交）</span>',
  '      <select id="create-license">' + LICENSE_OPTIONS_HTML + '</select>',
  '    </label>',
  '    <div class="row"><button id="createRepo">创建仓库</button></div>',
  '    <div class="small muted">只创建远端仓库并关联本地 origin，不上传本地代码</div>',
  '  </div>',
  '</details>',
  '<details id="cloneRepoBox">',
  '  <summary>克隆 GitHub 仓库</summary>',
  '  <div class="form">',
  '    <label class="field"><span>选择仓库（当前 GitHub 账号可见的全部仓库）</span>',
  '      <select id="clone-repo"><option value="">尚未加载仓库列表</option></select>',
  '    </label>',
  '    <div class="row">',
  '      <button id="loadRepos" class="secondary">加载仓库列表</button>',
  '      <button id="chooseDir" class="secondary">选择存储路径</button>',
  '    </div>',
  '    <div id="cloneDir" class="small muted">尚未选择存储路径</div>',
  '    <div class="row"><button id="cloneRepo">克隆仓库</button></div>',
  '  </div>',
  '</details>',
  '<details id="configBox">',
  '  <summary>配置</summary>',
  '  <div class="form">',
  '    <label class="field"><span>owner（留空从 origin 解析）</span><input id="cfg-owner" type="text"></label>',
  '    <label class="field"><span>repo（留空从 origin 解析）</span><input id="cfg-repo" type="text"></label>',
  '    <label class="field"><span>branch（留空用当前本地分支）</span><input id="cfg-branch" type="text"></label>',
  '    <label class="field"><span>单文件大小上限（字节）</span><input id="cfg-maxFileBytes" type="number" min="1"></label>',
  '    <label class="field"><span>需二次确认的分支（逗号分隔）</span><input id="cfg-confirmBranches" type="text"></label>',
  '    <label class="field"><span>OAuth App Client ID（留空用内置默认）</span><input id="cfg-clientId" type="text"></label>',
  '    <label class="field"><span>代理地址（留空自动取 http.proxy / 环境变量 / git）</span><input id="cfg-proxy" type="text"></label>',
  '    <div class="row"><button id="save">保存配置</button></div>',
  '    <div id="configMsg" class="small muted"></div>',
  '  </div>',
  '</details>',
  '<details id="logBox">',
  '  <summary>日志</summary>',
  '  <pre id="log" class="log"></pre>',
  '</details>',
].join('\n');

const SCRIPT = `
const api = acquireVsCodeApi();
const byId = (id) => document.getElementById(id);
const CONFIG_KEYS = ['owner', 'repo', 'branch', 'maxFileBytes', 'confirmBranches', 'clientId', 'proxy'];
const LOCKED_BUTTONS = ['refresh', 'sync', 'check', 'diff', 'save', 'signIn', 'signOut', 'usePat', 'savePat', 'createRepo', 'loadRepos', 'chooseDir', 'cloneRepo'];

let state = null;
let busy = null;
let configDirty = false;
let nameTouched = false;
let cloneDir = '';
let cloneReposLoaded = false;
let logCount = 0;

function send(type, payload) {
  api.postMessage(Object.assign({ type: type }, payload || {}));
}

function notice(level, message) {
  const box = byId('notice');
  if (!message) {
    box.className = 'line small muted hidden';
    box.textContent = '';
    return;
  }
  box.className = 'line small ' + (level === 'error' ? 'error' : level === 'warn' ? 'warn' : 'muted');
  box.textContent = message;
}

function shortSha(sha) {
  return sha ? String(sha).slice(0, 7) : '（无）';
}

function configInputs() {
  const inputs = {};
  for (const key of CONFIG_KEYS) inputs[key] = byId('cfg-' + key);
  return inputs;
}

function collectConfig() {
  const values = {};
  const inputs = configInputs();
  for (const key of CONFIG_KEYS) values[key] = inputs[key].value;
  return values;
}

function renderConfig(config) {
  if (!config || configDirty) return;
  const inputs = configInputs();
  for (const key of CONFIG_KEYS) {
    const input = inputs[key];
    if (document.activeElement === input) continue;
    input.value = config[key] === undefined || config[key] === null ? '' : String(config[key]);
  }
}

function applyBusy() {
  const locked = Boolean(busy);
  for (const id of LOCKED_BUTTONS) byId(id).disabled = locked;
  const empty = !state || !state.target || !state.staged || state.staged.count === 0;
  byId('sync').disabled = locked || empty;
  byId('check').disabled = locked || empty;
  byId('diff').disabled = locked || empty;
  byId('sync').textContent = busy === 'sync' ? '同步中…' : '同步暂存区到远端';
  byId('createRepo').textContent = busy === 'createRepo' ? '创建中…' : '创建仓库';
  byId('loadRepos').textContent = busy === 'listRepos' ? '读取中…' : '加载仓库列表';
  const hasRepo = Boolean(byId('clone-repo').value);
  byId('cloneRepo').textContent = busy === 'cloneRepo' ? '克隆中…' : '克隆仓库';
  byId('cloneRepo').disabled = locked || !hasRepo || !cloneDir;
}

function renderCloneRepos(repos) {
  const select = byId('clone-repo');
  const previous = select.value;
  select.textContent = '';
  const list = repos || [];
  if (list.length === 0) {
    const option = document.createElement('option');
    option.value = '';
    option.textContent = '当前账号下没有可克隆的仓库';
    select.appendChild(option);
  } else {
    for (const repo of list) {
      const option = document.createElement('option');
      option.value = repo.fullName;
      option.textContent = repo.fullName + (repo.private ? '（私有）' : '');
      select.appendChild(option);
    }
    if (previous && list.some((repo) => repo.fullName === previous)) select.value = previous;
  }
  cloneReposLoaded = true;
  applyBusy();
}

function renderCloneDir(dir) {
  cloneDir = dir || '';
  byId('cloneDir').textContent = cloneDir ? '存储路径：' + cloneDir : '尚未选择存储路径';
  applyBusy();
}

function appendLog(lines) {
  const pre = byId('log');
  if (!lines.length) return;
  const stick = pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 20;
  pre.textContent += lines.map((line) => line + '\\n').join('');
  logCount += lines.length;
  while (logCount > 400) {
    const index = pre.textContent.indexOf('\\n');
    if (index < 0) break;
    pre.textContent = pre.textContent.slice(index + 1);
    logCount -= 1;
  }
  if (stick) pre.scrollTop = pre.scrollHeight;
}

function itemRow(path, right, onDiff) {
  const row = document.createElement('div');
  row.className = 'item';
  const name = document.createElement('span');
  name.className = 'path';
  name.textContent = path;
  name.title = path;
  row.appendChild(name);
  const tail = document.createElement('span');
  tail.className = 'small muted';
  tail.textContent = right;
  row.appendChild(tail);
  if (onDiff) {
    const button = document.createElement('button');
    button.className = 'ghost small';
    button.textContent = '差异';
    button.title = '与远端比较这个文件';
    button.addEventListener('click', onDiff);
    row.appendChild(button);
  }
  return row;
}

function renderStaged(staged) {
  const box = byId('stagedList');
  box.textContent = '';
  const files = (staged && staged.files) || [];
  byId('stagedCount').textContent = String(files.length);
  if (!files.length) {
    box.className = 'list small muted';
    box.textContent = staged && staged.error ? '暂存区变化读取失败' : '暂存区没有变化';
    return;
  }
  box.className = 'list';
  for (const file of files) {
    box.appendChild(
      itemRow(file.path, file.deleted ? '删除' : '写入', file.deleted ? null : () => send('diff', { path: file.path }))
    );
  }
}

function renderState(next) {
  state = next;
  const auth = next.auth || {};
  if (auth.signedIn) {
    const source =
      auth.source === 'vscode-github'
        ? 'VS Code 内置 GitHub 认证' + (auth.label ? '（@' + auth.label + '）' : '')
        : '已保存的 token';
    byId('authText').textContent = '已授权：' + source;
  } else {
    byId('authText').textContent = '未授权：点「登录 GitHub」，或用「用 Token 登录」粘贴 Personal Access Token';
  }
  byId('signIn').classList.toggle('hidden', Boolean(auth.signedIn));
  byId('usePat').classList.toggle('hidden', Boolean(auth.signedIn));
  if (auth.signedIn) byId('patBox').classList.add('hidden');
  byId('signOut').classList.toggle('hidden', !auth.signedIn);

  byId('targetText').textContent = next.target
    ? '目标：' + next.target.owner + '/' + next.target.repo + '@' + next.target.branch
    : '目标：不可用';

  const problems = [next.targetError, next.staged && next.staged.error].filter(Boolean);
  const problem = byId('problem');
  problem.textContent = problems.join('；');
  problem.classList.toggle('hidden', problems.length === 0);

  const nameInput = byId('create-name');
  if (!nameTouched && document.activeElement !== nameInput) {
    nameInput.value = next.createRepo && next.createRepo.defaultName ? next.createRepo.defaultName : '';
  }

  renderStaged(next.staged);
  renderConfig(next.config);
  applyBusy();
}

function renderResult(result) {
  const box = byId('resultBody');
  box.textContent = '';
  box.className = 'list small';
  byId('resultBox').open = true;

  if (result.status === 'cancelled' || (result.status === 'empty' && !(result.files || []).length)) {
    box.textContent = result.message || result.status;
    return;
  }

  const head = document.createElement('div');
  head.className = 'small muted';
  const where = result.owner ? result.owner + '/' + result.repo + '@' + result.branch + ' · ' : '';
  const files = result.files || [];
  const successCount = files.filter((file) => file.status === 'success').length;
  const commitCount = files.filter((file) => file.commitSha).length;
  const label = result.status === 'success' ? '全部成功' : result.status === 'partial' ? '部分成功' : result.status === 'empty' ? '全部已一致' : '失败';
  head.textContent =
    where + label + ' ' + successCount + ' / ' + files.length + ' 个文件，' + commitCount + ' 个提交' + (result.fetchNote || '');
  box.appendChild(head);

  for (const file of files) {
    let text = '跳过';
    if (file.status === 'success') {
      text = file.deleted ? '已删除' : '已写入';
      if (file.commitSha) text += ' · ' + shortSha(file.commitSha);
      if (file.alreadyAbsent) text += '（远端已无此文件）';
    } else if (file.status === 'conflict') text = '冲突：远端 ' + shortSha(file.remoteSha);
    else if (file.status === 'rejected') text = '拒绝：' + (file.note || '不满足同步条件');
    else if (file.status === 'error') text = '失败：' + (file.note || '');
    else if (file.status === 'skipped') text = '跳过：' + (file.note || '');
    box.appendChild(itemRow(file.path, text, null));
  }
}

function renderCheck(result) {
  const box = byId('checkBody');
  box.textContent = '';
  box.className = 'list small';
  byId('checkBox').open = true;

  if (result.status === 'empty') {
    box.textContent = result.message || '暂存区没有可比较的文件';
    return;
  }

  const head = document.createElement('div');
  head.className = 'small muted';
  head.textContent =
    '一致 ' + result.same + '，远端不同 ' + result.ahead + '，远端缺失 ' + result.missing + '（@' + result.branch + '）';
  box.appendChild(head);

  for (const row of result.rows || []) {
    box.appendChild(itemRow(row.path, row.state + ' · ' + shortSha(row.localSha) + ' / ' + shortSha(row.remoteSha), null));
  }
}

byId('refresh').addEventListener('click', () => {
  notice('info', '');
  send('refresh');
});
byId('sync').addEventListener('click', () => send('sync', { message: byId('message').value }));
byId('check').addEventListener('click', () => send('check'));
byId('diff').addEventListener('click', () => send('diff', {}));
byId('output').addEventListener('click', () => send('output'));
byId('signIn').addEventListener('click', () => send('signIn'));
byId('usePat').addEventListener('click', () => {
  byId('patBox').classList.remove('hidden');
  byId('pat').focus();
  send('openTokenPage');
});
byId('savePat').addEventListener('click', () => send('savePat', { token: byId('pat').value }));
byId('signOut').addEventListener('click', () => send('signOut'));
byId('save').addEventListener('click', () => send('saveConfig', { config: collectConfig() }));
byId('create-name').addEventListener('input', () => {
  nameTouched = true;
});
byId('createRepo').addEventListener('click', () =>
  send('createRepo', {
    name: byId('create-name').value,
    visibility: byId('create-visibility').value,
    license: byId('create-license').value,
  })
);
byId('loadRepos').addEventListener('click', () => send('listRepos'));
byId('chooseDir').addEventListener('click', () => send('chooseCloneDir', { current: cloneDir }));
byId('cloneRepo').addEventListener('click', () =>
  send('cloneRepo', { fullName: byId('clone-repo').value, dir: cloneDir })
);
byId('clone-repo').addEventListener('change', applyBusy);
byId('cloneRepoBox').addEventListener('toggle', () => {
  if (byId('cloneRepoBox').open && !cloneReposLoaded && state && state.auth && state.auth.signedIn) {
    send('listRepos');
  }
});

for (const key of CONFIG_KEYS) {
  byId('cfg-' + key).addEventListener('input', () => {
    configDirty = true;
  });
}

window.addEventListener('message', (event) => {
  const message = event.data || {};
  switch (message.type) {
    case 'state':
      renderState(message.state);
      break;
    case 'busy':
      busy = message.busy;
      applyBusy();
      if (busy) notice('info', '正在执行：' + message.label + '…');
      break;
    case 'log':
      appendLog([message.line]);
      break;
    case 'logReset':
      byId('log').textContent = '';
      logCount = 0;
      appendLog(message.lines || []);
      break;
    case 'result':
      notice('info', '');
      renderResult(message.result);
      break;
    case 'checkResult':
      notice('info', '');
      renderCheck(message.result);
      break;
    case 'configSaved': {
      const errors = message.errors || [];
      configDirty = errors.length > 0;
      byId('configMsg').className = errors.length ? 'small error' : 'small muted';
      byId('configMsg').textContent = errors.length ? errors.join('；') : '配置已保存，立即生效';
      break;
    }
    case 'notice':
      notice(message.level, message.message);
      break;
    case 'patSaved':
      byId('pat').value = '';
      byId('patBox').classList.add('hidden');
      notice('info', message.message);
      break;
    case 'repos':
      notice('info', '');
      renderCloneRepos(message.repos);
      break;
    case 'cloneDir':
      renderCloneDir(message.path);
      break;
    default:
      break;
  }
});

renderCloneDir('');
applyBusy();
send('ready');
`;

module.exports = { createPanelProvider };
