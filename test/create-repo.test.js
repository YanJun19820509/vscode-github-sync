const test = require('node:test');
const assert = require('node:assert/strict');
const { createRepoService } = require('../src/core/create-repo');

function fakeGit(map) {
  const calls = [];
  const fn = async (cwd, args) => {
    const key = args.join(' ');
    calls.push(key);
    const handler = map[key];
    if (typeof handler === 'function') return handler(cwd, args);
    if (handler instanceof Error) throw handler;
    if (handler !== undefined) return Buffer.from(handler);
    throw new Error('未预期的 git 调用：' + key);
  };
  fn.calls = calls;
  return fn;
}

const NOT_A_REPO = new Error('not a git repository');
const NO_ORIGIN = new Error('error: No such remote \'origin\'');

function makeRepo(overrides = {}) {
  return {
    owner: 'octocat',
    name: 'demo',
    url: 'https://github.com/octocat/demo',
    cloneUrl: 'https://github.com/octocat/demo.git',
    defaultBranch: 'main',
    private: true,
    ...overrides,
  };
}

function makeClient(created, onCall) {
  return {
    createRepo: async (options) => {
      if (onCall) onCall(options);
      return created;
    },
  };
}

test('本地不是 git 仓库时初始化、添加 origin 并设置上游分支（无 License 用 main 分支）', async () => {
  let requested;
  const created = makeRepo({ defaultBranch: '' });
  const runGit = fakeGit({
    'rev-parse --is-inside-work-tree': NOT_A_REPO,
    'init -b main': '',
    'remote add origin https://github.com/octocat/demo.git': '',
    'config branch.main.remote origin': '',
    'config branch.main.merge refs/heads/main': '',
  });

  const result = await createRepoService({
    runGit,
    getClient: async () => makeClient(created, (options) => (requested = options)),
  }).create({ cwd: '/project', name: 'demo', visibility: 'private', license: '' });

  assert.deepEqual(requested, { name: 'demo', visibility: 'private', license: '' });
  assert.deepEqual(runGit.calls, [
    'rev-parse --is-inside-work-tree',
    'init -b main',
    'remote add origin https://github.com/octocat/demo.git',
    'config branch.main.remote origin',
    'config branch.main.merge refs/heads/main',
  ]);
  assert.equal(result.link.action, 'initialized');
  assert.equal(result.link.branch, 'main');
  assert.equal(result.link.remoteAdded, true);
  assert.equal(result.link.upstreamSet, true);
  assert.equal(result.repo, created);
  assert.match(result.message, /已创建仓库 octocat\/demo（私有）/);
  assert.match(result.message, /初始化 git/);
  assert.match(result.message, /上游设为 origin\/main/);
});

test('选择 License 时按远端 default_branch 初始化本地分支，并在提示里说明初始提交', async () => {
  let requested;
  const runGit = fakeGit({
    'rev-parse --is-inside-work-tree': NOT_A_REPO,
    'init -b trunk': '',
    'remote add origin https://github.com/octocat/demo.git': '',
    'config branch.trunk.remote origin': '',
    'config branch.trunk.merge refs/heads/trunk': '',
  });

  const result = await createRepoService({
    runGit,
    getClient: async () => makeClient(makeRepo({ defaultBranch: 'trunk' }), (options) => (requested = options)),
  }).create({ cwd: '/project', name: 'demo', visibility: 'public', license: 'mit' });

  assert.equal(requested.license, 'mit');
  assert.equal(requested.visibility, 'public');
  assert.ok(runGit.calls.includes('init -b trunk'));
  assert.equal(result.link.branch, 'trunk');
  assert.match(result.message, /License：mit/);
  assert.match(result.message, /首次 push 前需先拉取/);
});

test('已是 git 仓库且没有 origin 时只添加 origin，并按当前分支设置上游', async () => {
  const runGit = fakeGit({
    'rev-parse --is-inside-work-tree': 'true\n',
    'remote get-url origin': NO_ORIGIN,
    'remote add origin https://github.com/octocat/demo.git': '',
    'symbolic-ref --short HEAD': 'dev\n',
    'config branch.dev.remote origin': '',
    'config branch.dev.merge refs/heads/dev': '',
  });

  const result = await createRepoService({
    runGit,
    getClient: async () => makeClient(makeRepo()),
  }).create({ cwd: '/project', name: 'demo' });

  assert.deepEqual(runGit.calls, [
    'rev-parse --is-inside-work-tree',
    'remote get-url origin',
    'remote add origin https://github.com/octocat/demo.git',
    'symbolic-ref --short HEAD',
    'config branch.dev.remote origin',
    'config branch.dev.merge refs/heads/dev',
  ]);
  assert.equal(result.link.action, 'remote-added');
  assert.equal(result.link.remoteAdded, true);
  assert.equal(result.link.branch, 'dev');
  assert.equal(result.link.upstreamSet, true);
  assert.match(result.message, /已添加本地 origin/);
  assert.match(result.message, /上游设为 origin\/dev/);
});

test('已有 git 仓库处于游离 HEAD 时仍添加 origin，但跳过上游设置并说明', async () => {
  const runGit = fakeGit({
    'rev-parse --is-inside-work-tree': 'true\n',
    'remote get-url origin': NO_ORIGIN,
    'remote add origin https://github.com/octocat/demo.git': '',
    'symbolic-ref --short HEAD': new Error('fatal: HEAD does not point to a branch'),
  });

  const result = await createRepoService({
    runGit,
    getClient: async () => makeClient(makeRepo()),
  }).create({ cwd: '/project', name: 'demo' });

  assert.equal(result.link.action, 'remote-added');
  assert.equal(result.link.branch, null);
  assert.equal(result.link.upstreamSet, false);
  assert.ok(!runGit.calls.some((call) => call.startsWith('config branch.')));
  assert.match(result.message, /未设置上游/);
});

test('已有 origin 时保持不动，并在结果里提示新仓库地址', async () => {
  const runGit = fakeGit({
    'rev-parse --is-inside-work-tree': 'true\n',
    'remote get-url origin': 'https://github.com/other/old.git\n',
  });

  const result = await createRepoService({
    runGit,
    getClient: async () => makeClient(makeRepo()),
  }).create({ cwd: '/project', name: 'demo' });

  assert.deepEqual(runGit.calls, ['rev-parse --is-inside-work-tree', 'remote get-url origin']);
  assert.equal(result.link.action, 'origin-kept');
  assert.equal(result.link.origin, 'https://github.com/other/old.git');
  assert.equal(result.link.remoteAdded, false);
  assert.equal(result.link.upstreamSet, false);
  assert.match(result.message, /已有 origin/);
  assert.match(result.message, /https:\/\/github.com\/octocat\/demo/);
});

test('远端建好但本地关联失败时，错误里带上已建仓库信息', async () => {
  const created = makeRepo();
  const runGit = fakeGit({
    'rev-parse --is-inside-work-tree': NOT_A_REPO,
    'init -b main': '',
    'remote add origin https://github.com/octocat/demo.git': new Error('fatal: could not write config'),
  });

  await assert.rejects(
    createRepoService({ runGit, getClient: async () => makeClient(created) }).create({ cwd: '/project', name: 'demo' }),
    (err) =>
      err.code === 'repo_created_local_failed' &&
      err.repo === created &&
      /远端仓库已创建/.test(err.message) &&
      /https:\/\/github.com\/octocat\/demo/.test(err.message)
  );
});

test('仓库名非法或为空时在调用 GitHub 之前拒绝', async () => {
  const getClient = async () => {
    throw new Error('不应访问远端');
  };
  const service = createRepoService({ runGit: fakeGit({}), getClient });

  for (const name of ['', '   ', 'has space', '中文名', 'a/b', '.', '..', 'x'.repeat(101)]) {
    await assert.rejects(
      service.create({ cwd: '/project', name }),
      (err) => err.code === 'invalid_repo_name',
      '应拒绝仓库名：' + JSON.stringify(name)
    );
  }
});

test('仓库名两端空白会被去掉后传给 GitHub', async () => {
  let requested;
  const runGit = fakeGit({
    'rev-parse --is-inside-work-tree': 'true\n',
    'remote get-url origin': 'https://github.com/octocat/demo.git\n',
  });

  await createRepoService({
    runGit,
    getClient: async () => makeClient(makeRepo(), (options) => (requested = options)),
  }).create({ cwd: '/project', name: '  my-repo_1.0  ' });

  assert.equal(requested.name, 'my-repo_1.0');
});

test('可见性不是 private/public 时在调用 GitHub 之前拒绝', async () => {
  const getClient = async () => {
    throw new Error('不应访问远端');
  };
  const service = createRepoService({ runGit: fakeGit({}), getClient });

  await assert.rejects(
    service.create({ cwd: '/project', name: 'demo', visibility: 'internal' }),
    (err) => err.code === 'invalid_repo_visibility'
  );
});
