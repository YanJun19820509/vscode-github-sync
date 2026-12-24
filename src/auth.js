const vscode = require('vscode');
const { AppError } = require('./core/errors');
const { requestDeviceCode, waitForToken, refreshAccessToken } = require('./device-flow');
const {
  parseStoredToken,
  buildTokenRecord,
  needsRefresh,
  isRefreshTokenExpired,
} = require('./core/token-record');

// 设备授权与手动粘贴的 token 共用同一个存储位，getToken 只需读一次
const TOKEN_KEY = 'githubSync.deviceFlowToken';
const TOKEN_PAGE_URL = 'https://github.com/settings/tokens';
// OAuth App 的 client_id 在 Device Flow 中不是机密，内置一份默认值，设置 githubSync.clientId 可覆盖
const DEFAULT_CLIENT_ID = 'Ov23lie18E979TX70gwg';
const MANUAL_TOKEN_PATTERN = /^(gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,})$/;
// 续期失败中代表凭证本身已不可用（必须重新授权）的错误码；网络错误等仍保留原记录供下次重试
const REFRESH_INVALID_CODES = new Set(['invalid_grant', 'bad_refresh_token', 'expired_token', 'access_denied']);
const REAUTH_MESSAGE = 'GitHub 授权已失效（续期凭证过期或已被撤销）：请重新执行「GitHub 同步：登录 GitHub」';

let refreshInFlight = null;

function configuredClientId() {
  try {
    const value = vscode.workspace.getConfiguration('githubSync').get('clientId');
    return String(value || '').trim() || DEFAULT_CLIENT_ID;
  } catch (err) {
    return DEFAULT_CLIENT_ID;
  }
}

async function resolveFetchImpl({ fetchImpl, fetchFactory }) {
  if (fetchImpl) return fetchImpl;
  if (typeof fetchFactory === 'function') return await fetchFactory();
  return globalThis.fetch;
}

/**
 * 取 GitHub 凭据：优先用 VS Code 内置 GitHub 认证（免注册 OAuth App），
 * 拿不到再退回 SecretStorage 里保存的 token（设备授权或手动粘贴的 PAT）。
 * 设备授权的访问令牌到期前（或已过期但续期凭证仍有效时）自动续期。
 */
async function getToken({ context, createIfNone = false, fetchImpl, fetchFactory } = {}) {
  try {
    const session = await vscode.authentication.getSession('github', ['repo'], { createIfNone });
    if (session && session.accessToken) {
      return { token: session.accessToken, source: 'vscode-github', label: session.account.label };
    }
  } catch (err) {
    // 内置认证提供方不可用或用户取消：继续尝试设备授权
  }

  const record = parseStoredToken(await context.secrets.get(TOKEN_KEY));
  if (!record) throw new AppError('unauthorized', '尚未授权 GitHub：请执行「GitHub 同步：登录 GitHub」');

  const now = Date.now();
  if (isRefreshTokenExpired(record, now)) {
    await context.secrets.delete(TOKEN_KEY);
    throw new AppError('unauthorized', REAUTH_MESSAGE);
  }

  if (needsRefresh(record, now)) {
    return await refreshStoredToken({ context, record, fetchImpl, fetchFactory });
  }

  // 没有续期凭证却已过期（例如旧版纯 token 记录了过期时间）：只能重新授权
  if (!record.refreshToken && record.expiresAt && now >= record.expiresAt) {
    await context.secrets.delete(TOKEN_KEY);
    throw new AppError('unauthorized', REAUTH_MESSAGE);
  }

  return { token: record.accessToken, source: 'stored-token', label: '' };
}

/** 用保存的 refresh token 续期并写回 SecretStorage；并发调用共享同一次刷新，避免消费一次性凭证 */
async function refreshStoredToken({ context, record, fetchImpl, fetchFactory, force = false }) {
  if (refreshInFlight) return refreshInFlight;

  refreshInFlight = (async () => {
    const now = Date.now();
    const latest = parseStoredToken(await context.secrets.get(TOKEN_KEY));

    // 并发场景下另一次调用可能已经完成续期：直接复用最新记录，不再消费已轮换的 refresh token
    if (!force && latest && latest.accessToken && !needsRefresh(latest, now)) {
      return { token: latest.accessToken, source: 'stored-token', label: '' };
    }

    const current = latest && latest.refreshToken ? latest : record;
    if (!current.refreshToken) throw new AppError('unauthorized', REAUTH_MESSAGE);
    if (isRefreshTokenExpired(current, now)) {
      await context.secrets.delete(TOKEN_KEY);
      throw new AppError('unauthorized', REAUTH_MESSAGE);
    }

    const impl = await resolveFetchImpl({ fetchImpl, fetchFactory });
    let data;
    try {
      data = await refreshAccessToken({
        clientId: current.clientId || configuredClientId(),
        refreshToken: current.refreshToken,
        fetchImpl: impl,
      });
    } catch (err) {
      if (err && REFRESH_INVALID_CODES.has(err.code)) {
        await context.secrets.delete(TOKEN_KEY);
        throw new AppError('unauthorized', REAUTH_MESSAGE);
      }
      throw err;
    }

    const fresh = buildTokenRecord(data, current.clientId || configuredClientId(), now);
    const next = {
      ...fresh,
      // GitHub 每次续期都会轮换 refresh token；响应未返回时保留旧值
      refreshToken: fresh.refreshToken || current.refreshToken,
      refreshTokenExpiresAt: fresh.refreshTokenExpiresAt || current.refreshTokenExpiresAt || null,
    };
    await context.secrets.store(TOKEN_KEY, JSON.stringify(next));
    return { token: next.accessToken, source: 'stored-token', label: '' };
  })().finally(() => {
    refreshInFlight = null;
  });

  return refreshInFlight;
}

/** 401 兜底：强制用保存的 refresh token 换新访问令牌；没有续期凭证时返回 null */
async function forceRefreshToken({ context, fetchImpl, fetchFactory } = {}) {
  const record = parseStoredToken(await context.secrets.get(TOKEN_KEY));
  if (!record || !record.refreshToken) return null;
  const result = await refreshStoredToken({ context, record, fetchImpl, fetchFactory, force: true });
  return result.token;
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
 * 自建 OAuth App 的设备授权：申请设备码 → 自动复制设备码并打开授权页 → 轮询 → 记录写入 SecretStorage。
 * 记录里同时保存 access token、refresh token 与过期时间，之后由 getToken 自动续期。
 * 自动化只省去手动点击，用户仍需在网页上点 Authorize；点通知里的「取消授权」可中止轮询。
 */
async function signInWithDeviceFlow({ context, clientId, fetchImpl = globalThis.fetch, output }) {
  const id = (clientId || '').trim() || DEFAULT_CLIENT_ID;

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
  const record = buildTokenRecord(data, id);
  await context.secrets.store(TOKEN_KEY, JSON.stringify(record));
  const renewNote = record.refreshToken ? '；访问令牌到期会自动续期' : '';
  output.appendLine(
    '设备授权成功，token 已存入密钥存储（尾号 ' + record.accessToken.slice(-4) + '）' + renewNote
  );
  return record.accessToken;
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

module.exports = {
  getToken,
  forceRefreshToken,
  signInWithDeviceFlow,
  saveManualToken,
  openTokenPage,
  signOut,
  TOKEN_KEY,
};
