// 访问令牌到期前提前这么多毫秒续期，避免临界时刻请求刚好撞上过期
const REFRESH_SKEW_MS = 5 * 60 * 1000;

function toExpiresAt(seconds, now) {
  const value = Number(seconds);
  return Number.isFinite(value) && value > 0 ? now + value * 1000 : null;
}

/**
 * 解析 SecretStorage 里保存的值。
 * 新格式是 JSON 记录；旧版设备 token 与手动粘贴的 PAT 是纯字符串，继续按纯 token 使用。
 */
function parseStoredToken(raw) {
  if (typeof raw !== 'string' || !raw) return null;
  if (raw.charAt(0) === '{') {
    try {
      const data = JSON.parse(raw);
      if (data && typeof data.accessToken === 'string' && data.accessToken) return data;
      return null;
    } catch (err) {
      // 不是合法 JSON：按旧版纯 token 处理
    }
  }
  return {
    accessToken: raw,
    refreshToken: '',
    expiresAt: null,
    refreshTokenExpiresAt: null,
    clientId: '',
  };
}

/** 把设备授权响应转成可持久化的记录；expires_in 缺失时记录为无过期时间 */
function buildTokenRecord(data, clientId, now = Date.now()) {
  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token || '',
    expiresAt: toExpiresAt(data.expires_in, now),
    refreshTokenExpiresAt: toExpiresAt(data.refresh_token_expires_in, now),
    clientId: clientId || '',
  };
}

/** 访问令牌是否临近或已经过期；没有 refresh token 或未知过期时间时不主动续期 */
function needsRefresh(record, now = Date.now()) {
  if (!record || !record.refreshToken || !record.expiresAt) return false;
  return now >= record.expiresAt - REFRESH_SKEW_MS;
}

function isRefreshTokenExpired(record, now = Date.now()) {
  return Boolean(record && record.refreshTokenExpiresAt && now >= record.refreshTokenExpiresAt);
}

module.exports = {
  REFRESH_SKEW_MS,
  parseStoredToken,
  buildTokenRecord,
  needsRefresh,
  isRefreshTokenExpired,
};
