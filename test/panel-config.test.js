const test = require('node:test');
const assert = require('node:assert/strict');
const { toPanelConfig, normalizeConfig } = require('../src/core/panel-config');

test('设置转面板：数组变成逗号分隔的一行文本', () => {
  const view = toPanelConfig({
    owner: ' acme ',
    repo: 'demo',
    branch: '',
    maxFileBytes: 2048,
    confirmBranches: ['main', 'release'],
    clientId: 'abc',
    proxy: 'http://127.0.0.1:7890',
  });
  assert.equal(view.owner, 'acme');
  assert.equal(view.branch, '');
  assert.equal(view.maxFileBytes, 2048);
  assert.equal(view.confirmBranches, 'main, release');
});

test('设置转面板：缺失或非法的上限退回默认值', () => {
  assert.equal(toPanelConfig({}).maxFileBytes, 1024 * 1024);
  assert.equal(toPanelConfig({ maxFileBytes: 0 }).maxFileBytes, 1024 * 1024);
  assert.equal(toPanelConfig({ maxFileBytes: 'abc' }).maxFileBytes, 1024 * 1024);
});

test('面板转设置：文本字段去空白，空串保留', () => {
  const { settings, errors } = normalizeConfig({ owner: ' acme ', branch: '  ', proxy: '' });
  assert.deepEqual(errors, []);
  assert.equal(settings.owner, 'acme');
  assert.equal(settings.branch, '');
  assert.equal(settings.proxy, '');
  assert.equal(settings.repo, undefined);
});

test('面板转设置：分支列表支持中英文逗号、空格并去重', () => {
  const { settings } = normalizeConfig({ confirmBranches: ' main，master, main  release ' });
  assert.deepEqual(settings.confirmBranches, ['main', 'master', 'release']);
});

test('面板转设置：上限非法时给出错误且不写入该字段', () => {
  const bad = normalizeConfig({ maxFileBytes: '0' });
  assert.equal(bad.settings.maxFileBytes, undefined);
  assert.equal(bad.errors.length, 1);

  const ok = normalizeConfig({ maxFileBytes: '4096' });
  assert.equal(ok.settings.maxFileBytes, 4096);
  assert.deepEqual(ok.errors, []);
});
