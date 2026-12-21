const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs/promises');
const { cloneRepoService, parseFullName } = require('../src/core/clone-repo');

async function makeTempDir(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'github-sync-clone-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

function fakeGit() {
  const calls = [];
  const runGit = async (cwd, args, options) => {
    calls.push({ cwd, args, timeoutMs: options && options.timeoutMs });
    return Buffer.from('');
  };
  runGit.calls = calls;
  return runGit;
}

test('clone 在选定存放目录下把仓库克隆到 目录/仓库名', async (t) => {
  const dir = await makeTempDir(t);
  const runGit = fakeGit();
  const service = cloneRepoService({ runGit });

  const result = await service.clone({ parentDir: dir, fullName: 'o/r' });

  assert.deepEqual(runGit.calls, [
    {
      cwd: dir,
      args: ['clone', '--', 'https://github.com/o/r.git', path.join(dir, 'r')],
      timeoutMs: 10 * 60 * 1000,
    },
  ]);
  assert.equal(result.path, path.join(dir, 'r'));
  assert.equal(result.fullName, 'o/r');
  assert.equal(result.message, '已克隆 o/r 到 ' + path.join(dir, 'r'));
});

test('目标目录已存在但为空时允许克隆', async (t) => {
  const dir = await makeTempDir(t);
  await fs.mkdir(path.join(dir, 'r'));
  const runGit = fakeGit();

  await cloneRepoService({ runGit }).clone({ parentDir: dir, fullName: 'o/r' });

  assert.equal(runGit.calls.length, 1);
});

test('未选择存放目录时拒绝克隆', async () => {
  const runGit = fakeGit();
  await assert.rejects(
    cloneRepoService({ runGit }).clone({ parentDir: '', fullName: 'o/r' }),
    (err) => err.code === 'clone_dir_missing'
  );
  assert.equal(runGit.calls.length, 0);
});

test('存放目录不存在时拒绝克隆', async () => {
  const runGit = fakeGit();
  const missing = path.join(os.tmpdir(), 'github-sync-not-exist-' + Date.now());
  await assert.rejects(
    cloneRepoService({ runGit }).clone({ parentDir: missing, fullName: 'o/r' }),
    (err) => err.code === 'clone_dir_missing'
  );
  assert.equal(runGit.calls.length, 0);
});

test('目标目录已存在且不为空时拒绝克隆，不覆盖本地文件', async (t) => {
  const dir = await makeTempDir(t);
  const target = path.join(dir, 'r');
  await fs.mkdir(target);
  await fs.writeFile(path.join(target, 'keep.txt'), 'local');
  const runGit = fakeGit();

  await assert.rejects(
    cloneRepoService({ runGit }).clone({ parentDir: dir, fullName: 'o/r' }),
    (err) => err.code === 'clone_target_exists'
  );
  assert.equal(runGit.calls.length, 0);
});

test('目标位置存在同名文件时拒绝克隆', async (t) => {
  const dir = await makeTempDir(t);
  await fs.writeFile(path.join(dir, 'r'), 'not a dir');
  const runGit = fakeGit();

  await assert.rejects(
    cloneRepoService({ runGit }).clone({ parentDir: dir, fullName: 'o/r' }),
    (err) => err.code === 'clone_target_exists'
  );
  assert.equal(runGit.calls.length, 0);
});

test('仓库全名不合法时拒绝克隆', () => {
  for (const bad of ['', 'r', 'a/b/c', '../evil', 'o/..', 'o/r --upload-pack=x']) {
    assert.throws(
      () => parseFullName(bad),
      (err) => err.code === 'invalid_repo_name',
      '应拒绝：' + JSON.stringify(bad)
    );
  }
});

test('git clone 失败时包装成 clone_failed', async (t) => {
  const dir = await makeTempDir(t);
  const runGit = async () => {
    throw new Error('git clone 退出码 128：repository not found');
  };

  await assert.rejects(
    cloneRepoService({ runGit }).clone({ parentDir: dir, fullName: 'o/r' }),
    (err) => err.code === 'clone_failed' && /repository not found/.test(err.message)
  );
});
