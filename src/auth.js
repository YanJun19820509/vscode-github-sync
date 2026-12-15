const vscode = require('vscode');
const { AppError } = require('./core/errors');
const { requestDeviceCode, waitForToken } = require('./device-flow');

// 设备授权与手动粘贴的 token 共用同一个存储位，getToken 只需读一次
const TOKEN_KEY = 'githubSync.deviceFlowToken';
const TOKEN_PAGE_URL = 'https://github.com/settings/tokens';
const MANUAL_TOKEN_PATTERN = /^(gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,})$/;

/**
 * 取 GitHub 凭据：优先用 VS Code 内置 GitHub 认证（免注册 OAuth App），
 * 拿不到再退回 SecretStorage 里保存的 token（设备授权或手动粘贴的 PAT）。
 */
async function getToken({ context, createIfNone = false } = {}) {
  try {
    const session = await vscode.authentication.getSession('github', ['repo'], { createIfNone });
    if (session && session.accessToken) {
      return { token: session.accessToken, source: 'vscode-github', label: session.account.label };
    }
  } catch (err) {
    // 内置认证提供方不可用或用户取消：继续尝试设备授权
  }

  const stored = await context.secrets.get(TOKEN_KEY);
  if (stored) return { token: stored, source: 'stored-token', label: '' };

  throw new AppError('unauthorized', '尚未授权 GitHub：请执行「GitHub 同步：登录 GitHub」');
}

/** 设备码与授权页的自动化：任何一步失败都只写日志，不能打断后面的轮询 */
async function copyDeviceCode(code, output) {
  try {
    await vscode.env.clipboard.writeText(code);
    output.appendLine('设备码已复制到系统剪贴板');
  } catch (err) {
    output.appendLine('复制设备码失败（' + err.message + '），请手动输入 ' + code);
  }
}

async function openInBrowser(url, output) {
  try {
    await vscode.env.openExternal(vscode.Uri.parse(url));
    output.appendLine('已自动打开授权页面：' + url);
  } catch (err) {
    output.appendLine('自动打开授权页面失败（' + err.message + '），请手动访问 ' + url);
  }
}

/**
 * 自建 OAuth App 的设备授权：申请设备码 → 自动复制设备码并打开授权页 → 轮询 → token 写入 SecretStorage。
 * 自动化只省去手动点击，用户仍需在网页上点 Authorize；点通知里的「取消授权」可中止轮询。
 */
async function signInWithDeviceFlow({ context, clientId, fetchImpl = globalThis.fetch, output }) {
  const id = (clientId || '').trim();
  if (!id) {
    throw new AppError(
      'missing_client_id',
      '未配置 OAuth App 的 Client ID：请在设置 githubSync.clientId 中填入启用了 Device Flow 的 OAuth App Client ID'
    );
  }

  const device = await requestDeviceCode(id, { fetchImpl });
  const minutes = Math.max(1, Math.round((Number(device.expires_in) || 900) / 60));
  output.appendLine('设备码 ' + device.user_code + '，请在 ' + device.verification_uri + ' 输入（约 ' + minutes + ' 分钟内有效）');

  const abort = new AbortController();
  const polling = waitForToken({
    clientId: id,
    deviceCode: device.device_code,
    interval: device.interval,
    expiresIn: device.expires_in,
    fetchImpl,
    signal: abort.signal,
    onStatus: (status) => output.appendLine('等待授权确认：每 ' + status.interval + ' 秒检查一次（' + status.state + '）'),
  });

  await copyDeviceCode(device.user_code, output);
  await openInBrowser(device.verification_uri_complete || device.verification_uri, output);

  // 不 await：用户不点任何按钮也会继续轮询，只有点「取消授权」才中止
  vscode.window
    .showInformationMessage(
      'GitHub 设备码 ' + device.user_code + ' 已复制到剪贴板，授权页已打开；在网页上粘贴并点 Authorize（约 ' + minutes + ' 分钟内有效）',
      '取消授权'
    )
    .then((picked) => {
      if (picked === '取消授权') abort.abort();
    });

  const data = await polling;
  await context.secrets.store(TOKEN_KEY, data.access_token);
  output.appendLine('设备授权成功，token 已存入密钥存储（尾号 ' + data.access_token.slice(-4) + '）');
  return data.access_token;
}

/** 打开发布 Personal Access Token 的页面，供用户生成后粘贴回面板 */
function openTokenPage() {
  return vscode.env.openExternal(vscode.Uri.parse(TOKEN_PAGE_URL));
}

/** 校验并保存用户手动粘贴的 token（PAT 或其他个人 token） */
async function saveManualToken({ context, token }) {
  const value = String(token || '').trim();
  if (!value) throw new AppError('empty_token', '请先粘贴 GitHub token');
  if (!MANUAL_TOKEN_PATTERN.test(value)) {
    throw new AppError('invalid_token', 'token 格式不正确：应以 ghp_、github_pat_ 等前缀开头');
  }
  await context.secrets.store(TOKEN_KEY, value);
  return value;
}

/** 只清除本扩展自己保存的 token；VS Code 内置 GitHub 登录需要用户在账号菜单里退出 */
async function signOut({ context }) {
  await context.secrets.delete(TOKEN_KEY);
}

module.exports = { getToken, signInWithDeviceFlow, saveManualToken, openTokenPage, signOut, TOKEN_KEY };
