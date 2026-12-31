const test = require('node:test');
const assert = require('node:assert/strict');
const { createSyncService } = require('../src/core/sync-service');
const { gitBlobSha } = require('../src/core/blob-sha');
const { AppError } = require('../src/core/errors');

function fakeGit(map) {
  const calls = [];
  const fn = async (cwd, args) => {
    const key = args.join(' ');
    calls.push(key);
    if (Object.prototype.hasOwnProperty.call(map, key)) {
      const value = map[key];
      if (value instanceof Error) throw value;
      return Buffer.isBuffer(value) ? value : Buffer.from(value);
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

const twoFilesGitMap = {
  'rev-parse --abbrev-ref HEAD': 'main\n',
  'diff --cached --name-status -z -M': 'M\0a.txt\0M\0b.txt\0',
  'cat-file -s :a.txt': '5\n',
  'cat-file blob :a.txt': 'hello',
  'cat-file -s :b.txt': '5\n',
  'cat-file blob :b.txt': 'world',
  'fetch': '',
};

function makeClient(overrides = {}) {
  return {
    fetchRemoteShas: async () => [{ path: 'a.txt', sha: null }],
    syncFiles: async () => ({
      results: [{ path: 'a.txt', status: 'success', commitSha: 'c1', blobSha: 'blobNew', deleted: false }],
    }),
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

test('成功写入后返回逐文件结果与提交 sha，并执行一次 git fetch', async () => {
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
  assert.deepEqual(result.gitFetch, { ok: true });
  assert.deepEqual(result.results, [
    {
      path: 'a.txt',
      status: 'success',
      deleted: false,
      localSha: gitBlobSha(Buffer.from('hello')),
      remoteSha: 'blobNew',
      commitSha: 'c1',
    },
  ]);
  assert.equal(runGit.calls.filter((call) => call === 'fetch').length, 1);
});

test('超过大小上限的文件单独拒绝，其余文件继续写入', async () => {
  const runGit = fakeGit({
    ...baseGitMap,
    'diff --cached --name-status -z -M': 'M\0big.txt\0M\0a.txt\0',
    'cat-file -s :big.txt': '2000000\n',
  });
  let remotePaths;
  const client = makeClient({
    fetchRemoteShas: async ({ paths }) => {
      remotePaths = paths;
      return [{ path: 'a.txt', sha: null }];
    },
  });

  const result = await createSyncService({
    runGit,
    getClient: async () => client,
    maxFileBytes: 1024,
  }).syncStaged({ cwd: '/repo', owner: 'o', repo: 'r', branch: 'main', message: 'msg' });

  assert.deepEqual(remotePaths, ['a.txt']);
  assert.equal(result.status, 'partial');
  assert.equal(result.results[0].path, 'big.txt');
  assert.equal(result.results[0].status, 'rejected');
  assert.equal(result.results[0].reason, 'file_too_large');
  assert.equal(result.results[1].path, 'a.txt');
  assert.equal(result.results[1].status, 'success');
  assert.equal(result.results[1].commitSha, 'c1');
});

test('只有被拒绝的文件时整体失败且不访问远端', async () => {
  const runGit = fakeGit({ ...baseGitMap, 'cat-file -s :a.txt': '2000000\n' });

  const result = await createSyncService({
    runGit,
    getClient: async () => {
      throw new Error('不应访问远端');
    },
    maxFileBytes: 1024,
  }).syncStaged({ cwd: '/repo', owner: 'o', repo: 'r', branch: 'main', message: 'msg' });

  assert.equal(result.status, 'error');
  assert.equal(result.results[0].status, 'rejected');
  assert.equal(result.results[0].reason, 'file_too_large');
  assert.ok(!runGit.calls.includes('fetch'));
});

test('索引读取失败的文件标记为拒绝，其余文件继续写入', async () => {
  const runGit = fakeGit({
    ...twoFilesGitMap,
    'diff --cached --name-status -z -M': 'M\0bad.txt\0M\0a.txt\0',
    'cat-file -s :bad.txt': '5\n',
    'cat-file blob :bad.txt': new AppError('git_failed', '读取失败'),
  });
  const client = makeClient({
    fetchRemoteShas: async () => [{ path: 'a.txt', sha: null }],
  });

  const result = await createSyncService({ runGit, getClient: async () => client }).syncStaged({
    cwd: '/repo',
    owner: 'o',
    repo: 'r',
    branch: 'main',
    message: 'msg',
  });

  assert.equal(result.status, 'partial');
  assert.equal(result.results[0].path, 'bad.txt');
  assert.equal(result.results[0].status, 'rejected');
  assert.equal(result.results[0].reason, 'local_unreadable');
  assert.equal(result.results[1].status, 'success');
});

test('二进制文件按原样写入远端', async () => {
  const binary = Buffer.from([0x68, 0x00, 0x69]);
  const runGit = fakeGit({ ...baseGitMap, 'cat-file -s :a.txt': '3\n', 'cat-file blob :a.txt': binary });
  let payload;
  const client = makeClient({
    syncFiles: async (args) => {
      payload = args;
      return { results: [{ path: 'a.txt', status: 'success', commitSha: 'c1', blobSha: 'blobNew', deleted: false }] };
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
  assert.ok(!runGit.calls.includes('fetch'));
});

test('删除项在远端存在时作为独立提交删除', async () => {
  const runGit = fakeGit({
    'rev-parse --abbrev-ref HEAD': 'main\n',
    'diff --cached --name-status -z -M': 'D\0gone.txt\0',
    'fetch': '',
  });
  let payload;
  const client = {
    fetchRemoteShas: async () => [{ path: 'gone.txt', sha: 'remoteGone' }],
    syncFiles: async (args) => {
      payload = args;
      return { results: [{ path: 'gone.txt', status: 'success', commitSha: 'c1', blobSha: null, deleted: true }] };
    },
  };

  const result = await createSyncService({ runGit, getClient: async () => client }).syncStaged({
    cwd: '/repo',
    owner: 'o',
    repo: 'r',
    branch: 'main',
    message: 'msg',
  });

  assert.deepEqual(payload.files, [{ path: 'gone.txt', deleted: true, baseSha: 'remoteGone' }]);
  assert.equal(result.status, 'success');
  assert.deepEqual(result.results, [
    { path: 'gone.txt', status: 'success', deleted: true, localSha: null, remoteSha: null, commitSha: 'c1' },
  ]);
});

test('重命名拆成两个提交且先删旧路径再写新路径', async () => {
  const runGit = fakeGit({
    'rev-parse --abbrev-ref HEAD': 'main\n',
    'diff --cached --name-status -z -M': 'R100\0old.txt\0new.txt\0',
    'cat-file -s :new.txt': '5\n',
    'cat-file blob :new.txt': 'hello',
    'fetch': '',
  });
  let payload;
  const client = {
    fetchRemoteShas: async () => [
      { path: 'old.txt', sha: 'remoteOld' },
      { path: 'new.txt', sha: null },
    ],
    syncFiles: async (args) => {
      payload = args;
      return {
        results: [
          { path: 'old.txt', status: 'success', commitSha: 'c1', blobSha: null, deleted: true },
          { path: 'new.txt', status: 'success', commitSha: 'c2', blobSha: 'blobNew', deleted: false },
        ],
      };
    },
  };

  const result = await createSyncService({ runGit, getClient: async () => client }).syncStaged({
    cwd: '/repo',
    owner: 'o',
    repo: 'r',
    branch: 'main',
    message: 'msg',
  });

  assert.deepEqual(
    payload.files.map((file) => [file.path, !!file.deleted]),
    [
      ['old.txt', true],
      ['new.txt', false],
    ]
  );
  assert.equal(result.status, 'success');
  assert.deepEqual(
    result.results.map((item) => [item.path, item.status, item.commitSha]),
    [
      ['old.txt', 'success', 'c1'],
      ['new.txt', 'success', 'c2'],
    ]
  );
});

test('单文件冲突只影响该文件，其余文件继续写入', async () => {
  const runGit = fakeGit(twoFilesGitMap);
  const client = makeClient({
    fetchRemoteShas: async () => [
      { path: 'a.txt', sha: null },
      { path: 'b.txt', sha: null },
    ],
    syncFiles: async () => ({
      results: [
        { path: 'a.txt', status: 'conflict', baseSha: null, remoteSha: 'race1' },
        { path: 'b.txt', status: 'success', commitSha: 'c2', blobSha: 'blobB', deleted: false },
      ],
    }),
  });

  const result = await createSyncService({ runGit, getClient: async () => client }).syncStaged({
    cwd: '/repo',
    owner: 'o',
    repo: 'r',
    branch: 'main',
    message: 'msg',
  });

  assert.equal(result.status, 'partial');
  assert.equal(result.results[0].path, 'a.txt');
  assert.equal(result.results[0].status, 'conflict');
  assert.equal(result.results[0].remoteSha, 'race1');
  assert.equal(result.results[0].expectedSha, null);
  assert.equal(result.results[0].localSha, gitBlobSha(Buffer.from('hello')));
  assert.equal(result.results[1].path, 'b.txt');
  assert.equal(result.results[1].status, 'success');
  assert.equal(result.results[1].commitSha, 'c2');
  assert.equal(runGit.calls.filter((call) => call === 'fetch').length, 1);
});

test('单文件写入失败只标记该文件，其余文件继续写入', async () => {
  const runGit = fakeGit(twoFilesGitMap);
  const client = makeClient({
    fetchRemoteShas: async () => [
      { path: 'a.txt', sha: null },
      { path: 'b.txt', sha: null },
    ],
    syncFiles: async () => ({
      results: [
        { path: 'a.txt', status: 'error', code: 'github_server_error', message: '文件 a.txt 上传失败：HTTP 502' },
        { path: 'b.txt', status: 'success', commitSha: 'c2', blobSha: 'blobB', deleted: false },
      ],
    }),
  });

  const result = await createSyncService({ runGit, getClient: async () => client }).syncStaged({
    cwd: '/repo',
    owner: 'o',
    repo: 'r',
    branch: 'main',
    message: 'msg',
  });

  assert.equal(result.status, 'partial');
  assert.equal(result.results[0].status, 'error');
  assert.match(result.results[0].message, /上传失败/);
  assert.equal(result.results[1].status, 'success');
  assert.equal(result.results[1].commitSha, 'c2');
});

test('全局错误中止：保留已写入文件，出错文件标失败，未尝试文件标跳过', async () => {
  const runGit = fakeGit({
    ...baseGitMap,
    'diff --cached --name-status -z -M': 'M\0a.txt\0M\0b.txt\0M\0c.txt\0',
    'cat-file -s :b.txt': '5\n',
    'cat-file blob :b.txt': 'world',
    'cat-file -s :c.txt': '5\n',
    'cat-file blob :c.txt': 'again',
  });
  const client = makeClient({
    fetchRemoteShas: async () => [
      { path: 'a.txt', sha: null },
      { path: 'b.txt', sha: null },
      { path: 'c.txt', sha: null },
    ],
    syncFiles: async () => {
      const err = new AppError('http_error', 'GitHub 请求失败（HTTP 403）', { status: 403, githubMessage: 'forbidden' });
      err.syncProgress = {
        path: 'b.txt',
        results: [{ path: 'a.txt', status: 'success', commitSha: 'c1', blobSha: 'blobA', deleted: false }],
      };
      throw err;
    },
  });

  const result = await createSyncService({ runGit, getClient: async () => client }).syncStaged({
    cwd: '/repo',
    owner: 'o',
    repo: 'r',
    branch: 'main',
    message: 'msg',
  });

  assert.equal(result.status, 'partial');
  assert.equal(result.results[0].path, 'a.txt');
  assert.equal(result.results[0].status, 'success');
  assert.equal(result.results[0].commitSha, 'c1');
  assert.equal(result.results[1].path, 'b.txt');
  assert.equal(result.results[1].status, 'error');
  assert.equal(result.results[1].reason, 'github_forbidden');
  assert.equal(result.results[2].path, 'c.txt');
  assert.equal(result.results[2].status, 'skipped');
  assert.equal(result.results[2].reason, 'aborted');
  assert.match(result.message, /中止/);
  assert.equal(runGit.calls.filter((call) => call === 'fetch').length, 1);
});

test('全局错误中止且没有任何文件写入时整体失败', async () => {
  const runGit = fakeGit(baseGitMap);
  const client = makeClient({
    syncFiles: async () => {
      const err = new AppError('http_error', 'GitHub 请求失败（HTTP 401）', { status: 401 });
      err.syncProgress = { path: 'a.txt', results: [] };
      throw err;
    },
  });

  const result = await createSyncService({ runGit, getClient: async () => client }).syncStaged({
    cwd: '/repo',
    owner: 'o',
    repo: 'r',
    branch: 'main',
    message: 'msg',
  });

  assert.equal(result.status, 'error');
  assert.equal(result.results[0].status, 'error');
  assert.equal(result.results[0].reason, 'unauthorized');
  assert.match(result.message, /中止/);
  assert.ok(!runGit.calls.includes('fetch'));
});

test('预检远端基底遇到全局错误时同样中止：首个候选文件标失败，其余标跳过', async () => {
  const runGit = fakeGit(twoFilesGitMap);
  const client = makeClient({
    fetchRemoteShas: async () => {
      throw new AppError('http_error', 'GitHub 请求失败（HTTP 401）', { status: 401 });
    },
  });

  const result = await createSyncService({ runGit, getClient: async () => client }).syncStaged({
    cwd: '/repo',
    owner: 'o',
    repo: 'r',
    branch: 'main',
    message: 'msg',
  });

  assert.equal(result.status, 'error');
  assert.equal(result.results[0].path, 'a.txt');
  assert.equal(result.results[0].status, 'error');
  assert.equal(result.results[0].reason, 'unauthorized');
  assert.equal(result.results[1].path, 'b.txt');
  assert.equal(result.results[1].status, 'skipped');
  assert.equal(result.results[1].reason, 'aborted');
  assert.ok(!runGit.calls.includes('fetch'));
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
