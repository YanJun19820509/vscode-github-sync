const test = require('node:test');
const assert = require('node:assert/strict');
const { parseOwnerRepo } = require('../src/core/remote-url');

test('解析 https 远端地址', () => {
  assert.deepEqual(parseOwnerRepo('https://github.com/foo/bar.git'), { owner: 'foo', repo: 'bar' });
  assert.deepEqual(parseOwnerRepo('https://github.com/foo/bar'), { owner: 'foo', repo: 'bar' });
});

test('解析带凭据的 https 地址', () => {
  assert.deepEqual(parseOwnerRepo('https://user:token@github.com/foo/bar.git'), { owner: 'foo', repo: 'bar' });
});

test('解析 scp 形式与 ssh 地址', () => {
  assert.deepEqual(parseOwnerRepo('git@github.com:foo/bar.git'), { owner: 'foo', repo: 'bar' });
  assert.deepEqual(parseOwnerRepo('ssh://git@github.com/foo/bar.git'), { owner: 'foo', repo: 'bar' });
});

test('解析 GitHub Enterprise 域名下的地址', () => {
  assert.deepEqual(parseOwnerRepo('git@git.example.com:team/sub/repo.git'), { owner: 'sub', repo: 'repo' });
});

test('无法解析时返回 null', () => {
  assert.equal(parseOwnerRepo(''), null);
  assert.equal(parseOwnerRepo(null), null);
  assert.equal(parseOwnerRepo('not-a-url'), null);
  assert.equal(parseOwnerRepo('https://github.com/only-owner'), null);
});
