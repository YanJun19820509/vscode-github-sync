const test = require('node:test');
const assert = require('node:assert/strict');
const { parseNameStatus, readStagedChanges } = require('../src/core/git-index');
const { gitBlobSha } = require('../src/core/blob-sha');

/** 用固定映射替换 git 调用，避免测试依赖真实仓库 */
function fakeGit(map) {
  const calls = [];
  const fn = async (cwd, args) => {
    const key = args.join(' ');
    calls.push(key);
    if (Object.prototype.hasOwnProperty.call(map, key)) {
      return Buffer.isBuffer(map[key]) ? map[key] : Buffer.from(map[key]);
    }
    throw new Error('未预期的 git 调用：' + key);
  };
  fn.calls = calls;
  return fn;
}

test('parseNameStatus 识别新增、修改与删除', () => {
  const files = parseNameStatus('M\0a.js\0A\0b.js\0D\0c.js\0');
  assert.deepEqual(files, [
    { path: 'a.js', deleted: false },
    { path: 'b.js', deleted: false },
    { path: 'c.js', deleted: true },
  ]);
});

test('parseNameStatus 把重命名展开为删除旧路径加写入新路径', () => {
  const files = parseNameStatus('R100\0old.js\0new.js\0');
  assert.deepEqual(files, [
    { path: 'old.js', deleted: true },
    { path: 'new.js', deleted: false },
  ]);
});

test('parseNameStatus 遇到未解决冲突时报错', () => {
  assert.throws(() => parseNameStatus('U\0conflict.js\0'), (err) => err.code === 'unmerged_index');
});

test('readStagedChanges 从索引区读内容并算出 blob sha', async () => {
  const runGit = fakeGit({
    'rev-parse --abbrev-ref HEAD': 'main\n',
    'diff --cached --name-status -z -M': 'M\0a.txt\0D\0gone.txt\0',
    'cat-file -s :a.txt': '5\n',
    'cat-file blob :a.txt': 'hello',
  });

  const staged = await readStagedChanges(runGit, '/repo');

  assert.equal(staged.branch, 'main');
  assert.deepEqual(staged.files, [
    { path: 'a.txt', deleted: false },
    { path: 'gone.txt', deleted: true },
  ]);
  assert.equal(staged.locals.get('a.txt').sha, gitBlobSha(Buffer.from('hello')));
  assert.equal(staged.locals.get('a.txt').contentBase64, Buffer.from('hello').toString('base64'));
  assert.equal(staged.rejections.size, 0);
  assert.equal(staged.readErrors.size, 0);
});

test('readStagedChanges 不拒绝二进制文件，按原始字节编码', async () => {
  const binary = Buffer.from([0x68, 0x00, 0x69]);
  const runGit = fakeGit({
    'rev-parse --abbrev-ref HEAD': 'main\n',
    'diff --cached --name-status -z -M': 'A\0bin.dat\0',
    'cat-file -s :bin.dat': '3\n',
    'cat-file blob :bin.dat': binary,
  });

  const staged = await readStagedChanges(runGit, '/repo');
  assert.equal(staged.rejections.size, 0);
  assert.equal(staged.locals.get('bin.dat').sha, gitBlobSha(binary));
  assert.equal(staged.locals.get('bin.dat').contentBase64, binary.toString('base64'));
});

test('readStagedChanges 在超过大小上限时不读内容', async () => {
  const runGit = fakeGit({
    'rev-parse --abbrev-ref HEAD': 'main\n',
    'diff --cached --name-status -z -M': 'A\0big.txt\0',
    'cat-file -s :big.txt': '2000000\n',
  });

  const staged = await readStagedChanges(runGit, '/repo', { maxFileBytes: 1024 });
  assert.equal(staged.rejections.get('big.txt'), 'file_too_large');
  assert.ok(!runGit.calls.includes('cat-file blob :big.txt'));
});

test('readStagedChanges 在 git 读取失败时记录 readErrors 而不是抛出', async () => {
  const runGit = async (cwd, args) => {
    const key = args.join(' ');
    if (key === 'rev-parse --abbrev-ref HEAD') return Buffer.from('main\n');
    if (key === 'diff --cached --name-status -z -M') return Buffer.from('A\0a.txt\0');
    if (key === 'cat-file -s :a.txt') return Buffer.from('5\n');
    const err = new Error('git 挂了');
    err.code = 'git_failed';
    throw err;
  };

  const staged = await readStagedChanges(runGit, '/repo');
  assert.equal(staged.readErrors.get('a.txt'), 'local_unreadable');
});

test('readStagedChanges 在非 git 仓库时给出 not_a_git_repo', async () => {
  const runGit = async () => {
    const err = new Error('not a repository');
    err.code = 'git_failed';
    throw err;
  };

  await assert.rejects(readStagedChanges(runGit, '/repo'), (err) => err.code === 'not_a_git_repo');
});
