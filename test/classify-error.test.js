const test = require('node:test');
const assert = require('node:assert/strict');
const { classifyError } = require('../src/core/classify-error');
const { AppError } = require('../src/core/errors');

test('网络失败可重试', () => {
  const info = classifyError(new AppError('network', 'x', { network: true, stage: 'safe' }));
  assert.equal(info.code, 'network');
  assert.equal(info.retryable, true);
});

test('401 提示重新授权且不重试', () => {
  const info = classifyError(new AppError('http_error', 'x', { status: 401 }));
  assert.equal(info.code, 'unauthorized');
  assert.equal(info.retryable, false);
});

test('404 归为仓库或分支不存在', () => {
  const info = classifyError(new AppError('http_error', 'x', { status: 404 }));
  assert.equal(info.code, 'github_not_found');
});

test('422 归为分支保护或校验失败', () => {
  const info = classifyError(new AppError('http_error', 'x', { status: 422 }));
  assert.equal(info.code, 'github_validation');
  assert.match(info.suggestion, /受保护/);
});

test('5xx 可重试，429 与限流标记不可重试', () => {
  assert.equal(classifyError(new AppError('http_error', 'x', { status: 503 })).retryable, true);
  assert.equal(classifyError(new AppError('http_error', 'x', { status: 429 })).retryable, false);
  assert.equal(classifyError(new AppError('http_error', 'x', { status: 403, rateLimited: true })).code, 'github_rate_limited');
});

test('未知错误保留原始信息', () => {
  const info = classifyError(new Error('boom'));
  assert.equal(info.message, 'boom');
  assert.equal(info.retryable, false);
});
