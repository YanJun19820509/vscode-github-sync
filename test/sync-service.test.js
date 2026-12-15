const test = require('node:test');
const assert = require('node:assert/strict');
const { createSyncService } = require('../src/core/sync-service');
const { gitBlobSha } = require('../src/core/blob-sha');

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

const baseGitMap = {
  'rev-parse --abbrev-ref HEAD': 'main\n',
  'diff --cached --name-status -z -M': 'M\0a.txt\0',
  'cat-file -s :a.txt': '5\n',
  'cat-file blob :a.txt': 'hello',
  'fetch': '',
};

function makeClient(overrides = {}) {
  return {
    fetchRemoteShas: async () => [{ path: 'a.txt', sha: null }],
    syncFiles: async () => ({ commitSha: 'c1', results: [{ path: 'a.txt', status: 'success', blobSha: 'blobNew' }] }),
    ...overrides,
  };
}

test('暂存区为空时不访问远端', async () => {
  const runGit = fakeGit({ 'rev-parse --abbrev-ref HEAD': 'main\n', 'diff --cached --name-status -z -M': '' });
  const service = createSyncService({
    runGit,
    getClient: async () => {
      throw new Error('不应访问远端');
    },
  });

  const result = await service.syncStaged({ cwd: '/repo', owner: 'o', repo: 'r', message: 'msg' });
  assert.equal(result.status, 'empty');
  assert.deepEqual(result.results, []);
});

test('成功写入后返回提交 sha、逐文件结果并执行 git fetch', async () => {
  const runGit = fakeGit(baseGitMap);
  const client = makeClient();

  const result = await createSyncService({ runGit, getClient: async () => client }).syncStaged({
    cwd: '/repo',
    owner: 'o',
    repo: 'r',
    branch: 'main',
    message: 'msg',
  });

  assert.equal(result.status, 'success');
  assert.equal(result.commitSha, 'c1');
  assert.deepEqual(result.gitFetch, { ok: true });
  assert.equal(result.results[0].path, 'a.txt');
  assert.equal(result.results[0].localSha, gitBlobSha(Buffer.from('hello')));
  assert.equal(result.results[0].remoteSha, 'blobNew');
  assert.ok(runGit.calls.includes('fetch'));
});

test('远端在写入前已变化时整批冲突', async () => {
  const runGit = fakeGit(baseGitMap);
  const client = {
    fetchRemoteShas: async () => [{ path: 'a.txt', sha: null }],
    syncFiles: async () => ({ status: 'conflict', conflicts: [{ path: 'a.txt', baseSha: null, remoteSha: 'race1' }] }),
  };

  const result = await createSyncService({ runGit, getClient: async () => client }).syncStaged({
    cwd: '/repo',
    owner: 'o',
    repo: 'r',
    branch: 'main',
    message: 'msg',
  });

  const conflict = result.results.find((item) => item.status === 'conflict');
  assert.equal(result.status, 'conflict');
  assert.equal(conflict.path, 'a.txt');
  assert.equal(conflict.remoteSha, 'race1');
  assert.ok(!runGit.calls.includes('fetch'));
});

test('二进制文件按原样写入远端', async () => {
  const binary = Buffer.from([0x68, 0x00, 0x69]);
  const runGit = fakeGit({ ...baseGitMap, 'cat-file -s :a.txt': '3\n', 'cat-file blob :a.txt': binary });
  let payload;
  const client = makeClient({
    syncFiles: async (args) => {
      payload = args;
      return { commitSha: 'c1', results: [{ path: 'a.txt', status: 'success', blobSha: 'blobNew' }] };
    },
  });

  const result = await createSyncService({ runGit, getClient: async () => client }).syncStaged({
    cwd: '/repo',
    owner: 'o',
    repo: 'r',
    branch: 'main',
    message: 'msg',
  });

  assert.equal(result.status, 'success');
  assert.equal(payload.files[0].contentBase64, binary.toString('base64'));
  assert.ok(runGit.calls.includes('fetch'));
});

test('超过大小上限的文件整批拒绝', async () => {
  const runGit = fakeGit({ ...baseGitMap, 'cat-file -s :a.txt': '2000000\n' });

  const result = await createSyncService({
    runGit,
    getClient: async () => {
      throw new Error('不应访问远端');
    },
    maxFileBytes: 1024,
  }).syncStaged({ cwd: '/repo', owner: 'o', repo: 'r', branch: 'main', message: 'msg' });

  assert.equal(result.status, 'rejected');
  assert.equal(result.results[0].reason, 'file_too_large');
});

test('删除项在远端已不存在时按已一致返回，不发起写入', async () => {
  const runGit = fakeGit({
    'rev-parse --abbrev-ref HEAD': 'main\n',
    'diff --cached --name-status -z -M': 'D\0gone.txt\0',
    'fetch': '',
  });
  const client = {
    fetchRemoteShas: async () => [{ path: 'gone.txt', sha: null }],
    syncFiles: async () => {
      throw new Error('不应写入远端');
    },
  };

  const result = await createSyncService({ runGit, getClient: async () => client }).syncStaged({
    cwd: '/repo',
    owner: 'o',
    repo: 'r',
    branch: 'main',
    message: 'msg',
  });

  assert.equal(result.status, 'empty');
  assert.deepEqual(result.results, [{ path: 'gone.txt', status: 'success', deleted: true, alreadyAbsent: true }]);
});

test('游离 HEAD 且未指定分支时报错', async () => {
  const runGit = fakeGit({ 'rev-parse --abbrev-ref HEAD': 'HEAD\n', 'diff --cached --name-status -z -M': '' });
  const service = createSyncService({
    runGit,
    getClient: async () => {
      throw new Error('不应访问远端');
    },
  });

  await assert.rejects(
    service.syncStaged({ cwd: '/repo', owner: 'o', repo: 'r', message: 'msg' }),
    (err) => err.code === 'detached_head'
  );
});

test('checkStatus 比较索引内容与远端 blob sha', async () => {
  const runGit = fakeGit({
    'rev-parse --abbrev-ref HEAD': 'main\n',
    'cat-file blob :a.txt': 'hello',
  });
  const client = {
    fetchRemoteShas: async () => [{ path: 'a.txt', sha: gitBlobSha(Buffer.from('hello')) }],
  };

  const result = await createSyncService({ runGit, getClient: async () => client }).checkStatus({
    cwd: '/repo',
    owner: 'o',
    repo: 'r',
    paths: ['a.txt'],
  });

  assert.equal(result.branch, 'main');
  assert.equal(result.results[0].inSync, true);
  assert.equal(result.results[0].remoteAhead, false);
});

test('checkStatus 在远端文件缺失时标记 remoteAhead 为 false', async () => {
  const runGit = fakeGit({ 'rev-parse --abbrev-ref HEAD': 'main\n', 'cat-file blob :a.txt': 'hello' });
  const client = { fetchRemoteShas: async () => [{ path: 'a.txt', sha: null }] };

  const result = await createSyncService({ runGit, getClient: async () => client }).checkStatus({
    cwd: '/repo',
    owner: 'o',
    repo: 'r',
    paths: ['a.txt'],
  });

  assert.equal(result.results[0].inSync, false);
  assert.equal(result.results[0].remoteAhead, false);
  assert.equal(result.results[0].localSha, gitBlobSha(Buffer.from('hello')));
});
