const vscode = require('vscode');
const { AppError } = require('./core/errors');
const { requestDeviceCode, waitForToken } = require('./device-flow');

const TOKEN_KEY = 'githubSync.deviceFlowToken';

/**
 * 取 GitHub 凭据：优先用 VS Code 内置 GitHub 认证（免注册 OAuth App），
 * 拿不到再退回自建 OAuth App 的设备授权 token（存在 SecretStorage）。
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
  if (stored) return { token: stored, source: 'device-flow', label: '' };

  throw new AppError('unauthorized', '尚未授权 GitHub：请执行「GitHub 同步：登录 GitHub」');
}

/**
 * 自建 OAuth App 的设备授权：申请设备码 → 展示给用户 → 轮询 → token 写入 SecretStorage。
 * 用户关掉提示框不会中断轮询，只有点「取消」才中止。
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

  const picked = await vscode.window.showInformationMessage(
    'GitHub 设备码：' + device.user_code,
    '打开授权页面',
    '复制设备码',
    '取消'
  );
  if (picked === '打开授权页面') {
    vscode.env.openExternal(vscode.Uri.parse(device.verification_uri_complete || device.verification_uri));
  } else if (picked === '复制设备码') {
    await vscode.env.clipboard.writeText(device.user_code);
  } else if (picked === '取消') {
    abort.abort();
    throw new AppError('cancelled', '已取消授权');
  }

  const data = await polling;
  await context.secrets.store(TOKEN_KEY, data.access_token);
  output.appendLine('设备授权成功，token 已存入密钥存储（尾号 ' + data.access_token.slice(-4) + '）');
  return data.access_token;
}

/** 只清除本扩展自己保存的 token；VS Code 内置 GitHub 登录需要用户在账号菜单里退出 */
async function signOut({ context }) {
  await context.secrets.delete(TOKEN_KEY);
}

module.exports = { getToken, signInWithDeviceFlow, signOut, TOKEN_KEY };
