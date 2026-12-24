const test = require('node:test');
const assert = require('node:assert/strict');
const { refreshAccessToken } = require('../src/device-flow');

function fakeFetch(responseData, capture) {
  return async (url, init) => {
    if (capture) {
      capture.url = url;
      capture.body = new URLSearchParams(init.body);
    }
    return { text: async () => JSON.stringify(responseData) };
  };
}

test('refreshAccessToken 用 refresh_token 换新令牌，只带 client_id 不需要 client_secret', async () => {
  const capture = {};
  const data = await refreshAccessToken({
    clientId: 'cid',
    refreshToken: 'ghr_old',
    fetchImpl: fakeFetch({ access_token: 'ghu_new', refresh_token: 'ghr_new', expires_in: 28800 }, capture),
  });

  assert.equal(data.access_token, 'ghu_new');
  assert.equal(capture.url, 'https://github.com/login/oauth/access_token');
  assert.equal(capture.body.get('client_id'), 'cid');
  assert.equal(capture.body.get('grant_type'), 'refresh_token');
  assert.equal(capture.body.get('refresh_token'), 'ghr_old');
  assert.equal(capture.body.has('client_secret'), false);
});

test('refreshAccessToken 遇到 invalid_grant 抛出带错误码的 AppError', async () => {
  await assert.rejects(
    refreshAccessToken({
      clientId: 'cid',
      refreshToken: 'ghr_dead',
      fetchImpl: fakeFetch({ error: 'invalid_grant', error_description: 'bad' }),
    }),
    (err) => err.code === 'invalid_grant' && /续期凭证/.test(err.message)
  );
});

test('refreshAccessToken 网络异常归类为 network', async () => {
  await assert.rejects(
    refreshAccessToken({
      clientId: 'cid',
      refreshToken: 'ghr_old',
      fetchImpl: async () => {
        throw new Error('ECONNRESET');
      },
    }),
    (err) => err.code === 'network'
  );
});
