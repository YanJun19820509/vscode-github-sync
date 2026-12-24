const { AppError } = require('./core/errors');

const DEVICE_CODE_URL = 'https://github.com/login/device/code';
const TOKEN_URL = 'https://github.com/login/oauth/access_token';
const SCOPE = 'repo';
const MIN_INTERVAL_SEC = 5;
const SLOW_DOWN_STEP_SEC = 5;

const ERROR_HINTS = {
  expired_token: '设备码已过期，请重新发起设备授权。',
  access_denied: '你在 GitHub 上拒绝了授权，请重新发起并点击 Authorize。',
  invalid_grant: '续期凭证已失效或已被撤销，请重新执行设备授权。',
  bad_refresh_token: '续期凭证无效，请重新执行设备授权。',
  device_flow_disabled: '这个 OAuth App 未启用 Device Flow，请在 OAuth App 设置中开启后重试。',
  incorrect_client_credentials: 'Client ID 无效：检查设置 githubSync.clientId（留空则用内置默认值），或确认该 OAuth App 已启用 Device Flow。',
  'Not Found': 'Client ID 无效：GitHub 找不到这个 OAuth App，检查设置 githubSync.clientId 或改用内置默认值。',
  network: '网络请求失败，请检查网络或稍后重试。',
};

function hintFor(code) {
  return ERROR_HINTS[code] || '授权失败：' + (code || 'unknown');
}

function makeError(code, detail) {
  return new AppError(code || 'unknown', hintFor(code) + (detail ? '（' + detail + '）' : ''));
}

async function postForm(url, params, fetchImpl) {
  let res;
  try {
    res = await fetchImpl(url, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/x-www-form-urlencoded',
        'User-Agent': 'github-sync-vscode',
      },
      body: new URLSearchParams(params).toString(),
    });
  } catch (err) {
    throw makeError('network', err.message);
  }
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch (err) {
    return { raw: text };
  }
}

/** 申请设备码；失败时抛出带 code 的 AppError，code 用于区分失败原因 */
async function requestDeviceCode(clientId, { fetchImpl = globalThis.fetch } = {}) {
  const data = await postForm(DEVICE_CODE_URL, { client_id: clientId, scope: SCOPE }, fetchImpl);
  if (data.error) throw makeError(data.error, data.error_description);
  if (!data.device_code || !data.user_code) {
    throw makeError('unknown', 'GitHub 未返回设备码');
  }
  return data;
}

/** 可被 AbortSignal 提前结束的等待，避免用户取消后还要等满一个轮询间隔 */
function sleep(ms, signal) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    function cleanup() {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    }
    function onAbort() {
      cleanup();
      resolve();
    }
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * 轮询换取 token。
 * 收到 slow_down 时把间隔调大再调度，而不是按固定间隔硬轮询；
 * 每次等待前都检查取消信号与设备码有效期。
 */
async function waitForToken({
  clientId,
  deviceCode,
  interval,
  expiresIn,
  signal,
  onStatus = () => {},
  fetchImpl = globalThis.fetch,
  sleepImpl = sleep,
}) {
  let step = Math.max(Number(interval) || MIN_INTERVAL_SEC, MIN_INTERVAL_SEC);
  const deadline = Date.now() + (Number(expiresIn) || 900) * 1000;

  for (;;) {
    await sleepImpl(step * 1000, signal);
    if (signal && signal.aborted) throw new AppError('cancelled', '已取消授权');
    if (Date.now() > deadline) throw makeError('expired_token');

    const data = await postForm(
      TOKEN_URL,
      {
        client_id: clientId,
        device_code: deviceCode,
        grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
      },
      fetchImpl
    );

    if (data.access_token) return data;

    if (data.error === 'authorization_pending') {
      onStatus({ state: 'pending', interval: step });
      continue;
    }

    if (data.error === 'slow_down') {
      step += SLOW_DOWN_STEP_SEC;
      onStatus({ state: 'slow_down', interval: step });
      continue;
    }

    throw makeError(data.error || 'unknown', data.error_description);
  }
}

/**
 * 用 refresh token 换新的 access token（同时轮换 refresh token）。
 * 设备授权来源的令牌不需要 client secret，只带 client_id 即可。
 */
async function refreshAccessToken({ clientId, refreshToken, fetchImpl = globalThis.fetch }) {
  if (!refreshToken) throw makeError('invalid_grant');
  const data = await postForm(
    TOKEN_URL,
    {
      client_id: clientId,
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
    },
    fetchImpl
  );
  if (data.access_token) return data;
  throw makeError(data.error || 'unknown', data.error_description);
}

module.exports = { requestDeviceCode, waitForToken, refreshAccessToken, ERROR_HINTS };
