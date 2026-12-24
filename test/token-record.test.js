const test = require('node:test');
const assert = require('node:assert/strict');
const {
  REFRESH_SKEW_MS,
  parseStoredToken,
  buildTokenRecord,
  needsRefresh,
  isRefreshTokenExpired,
} = require('../src/core/token-record');

test('parseStoredToken 解析 JSON 记录，并兼容旧版纯 token', () => {
  const record = parseStoredToken(
    JSON.stringify({
      accessToken: 'ghu_a',
      refreshToken: 'ghr_b',
      expiresAt: 1000,
      refreshTokenExpiresAt: 2000,
      clientId: 'cid',
    })
  );
  assert.deepEqual(record, {
    accessToken: 'ghu_a',
    refreshToken: 'ghr_b',
    expiresAt: 1000,
    refreshTokenExpiresAt: 2000,
    clientId: 'cid',
  });

  const legacy = parseStoredToken('ghp_oldtoken');
  assert.equal(legacy.accessToken, 'ghp_oldtoken');
  assert.equal(legacy.refreshToken, '');
  assert.equal(legacy.expiresAt, null);

  assert.equal(parseStoredToken(''), null);
  assert.equal(parseStoredToken('{}'), null);
});

test('buildTokenRecord 把 expires_in 换算成绝对过期时间', () => {
  const now = 1000000;
  const record = buildTokenRecord(
    { access_token: 'ghu_a', refresh_token: 'ghr_b', expires_in: 28800, refresh_token_expires_in: 15552000 },
    'cid',
    now
  );
  assert.equal(record.accessToken, 'ghu_a');
  assert.equal(record.refreshToken, 'ghr_b');
  assert.equal(record.expiresAt, now + 28800 * 1000);
  assert.equal(record.refreshTokenExpiresAt, now + 15552000 * 1000);
  assert.equal(record.clientId, 'cid');
});

test('buildTokenRecord 缺少 expires_in 时记录为无过期时间', () => {
  const record = buildTokenRecord({ access_token: 'ghp_x' }, 'cid', 0);
  assert.equal(record.expiresAt, null);
  assert.equal(record.refreshToken, '');
});

test('needsRefresh 在到期前 5 分钟内触发，过期后仍可触发续期', () => {
  const expiresAt = 10000000;
  const base = { accessToken: 'a', refreshToken: 'r', expiresAt };
  assert.equal(needsRefresh(base, expiresAt - REFRESH_SKEW_MS - 1), false);
  assert.equal(needsRefresh(base, expiresAt - REFRESH_SKEW_MS), true);
  assert.equal(needsRefresh(base, expiresAt + 86400000), true);
  assert.equal(needsRefresh({ accessToken: 'a', refreshToken: '', expiresAt }, expiresAt + 1), false);
  assert.equal(needsRefresh({ accessToken: 'a', refreshToken: 'r', expiresAt: null }, expiresAt + 1), false);
});

test('isRefreshTokenExpired 只在续期凭证自身过期后为 true', () => {
  const now = 1000;
  assert.equal(isRefreshTokenExpired({ refreshTokenExpiresAt: now + 1 }, now), false);
  assert.equal(isRefreshTokenExpired({ refreshTokenExpiresAt: now }, now), true);
  assert.equal(isRefreshTokenExpired({ refreshTokenExpiresAt: null }, now), false);
  assert.equal(isRefreshTokenExpired(null, now), false);
});
