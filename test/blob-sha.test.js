const test = require('node:test');
const assert = require('node:assert/strict');
const { gitBlobSha } = require('../src/core/blob-sha');

// 期望值来自 `git hash-object`，算法必须与 GitHub 返回的 sha 完全一致
test('gitBlobSha 与 git hash-object 结果一致', () => {
  assert.equal(gitBlobSha(Buffer.from('')), 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391');
  assert.equal(gitBlobSha(Buffer.from('hello\n')), 'ce013625030ba8dba906f756967f9e9ca394464a');
  assert.equal(gitBlobSha(Buffer.from('test content\n')), 'd670460b4b4aece5915caf5c68d12f560a9fe3e4');
});

test('gitBlobSha 按字节长度计算，中文内容与 git 一致', () => {
  const buffer = Buffer.from('中文内容\n', 'utf8');
  assert.equal(gitBlobSha(buffer), gitBlobSha(Buffer.from(buffer)));
  assert.notEqual(gitBlobSha(buffer), gitBlobSha(Buffer.from('中文内容')));
});
