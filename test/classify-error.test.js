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

test('建仓相关错误码给出独立文案，不落到同步错误的通用提示', () => {
  const exists = classifyError(new AppError('repo_already_exists', 'x', { status: 422 }));
  assert.equal(exists.code, 'repo_already_exists');
  assert.match(exists.message, /已存在/);
  assert.equal(exists.retryable, false);

  const forbidden = classifyError(new AppError('repo_create_forbidden', 'x', { status: 403 }));
  assert.equal(forbidden.code, 'repo_create_forbidden');
  assert.match(forbidden.message, /创建仓库/);

  const validation = classifyError(new AppError('repo_create_validation', '创建仓库失败：参数非法', { status: 422 }));
  assert.equal(validation.code, 'repo_create_validation');
  assert.match(validation.message, /参数非法/);

  const invalidName = classifyError(new AppError('invalid_repo_name', '仓库名不合法'));
  assert.equal(invalidName.code, 'invalid_repo_name');
  assert.match(invalidName.suggestion, /字母、数字/);

  const noWorkspace = classifyError(new AppError('no_workspace', '没有打开工作区文件夹'));
  assert.equal(noWorkspace.code, 'no_workspace');
  assert.match(noWorkspace.suggestion, /打开/);

  const visibility = classifyError(new AppError('invalid_repo_visibility', '可见性只能是 private 或 public'));
  assert.equal(visibility.code, 'invalid_repo_visibility');
  assert.match(visibility.message, /private/);
});

test('远端已建但本地关联失败时保留原始说明并给出手动处理建议', () => {
  const info = classifyError(
    new AppError('repo_created_local_failed', '远端仓库已创建（https://github.com/o/r），但本地初始化 git 失败', {
      repo: { owner: 'o', name: 'r', url: 'https://github.com/o/r' },
    })
  );
  assert.equal(info.code, 'repo_created_local_failed');
  assert.match(info.message, /远端仓库已创建/);
  assert.match(info.suggestion, /git remote add origin/);
});
