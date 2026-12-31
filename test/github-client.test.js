const test = require('node:test');
const assert = require('node:assert/strict');
const { createGithubClient } = require('../src/core/github-client');

const API = 'https://api.github.com';
const GET = (path) => 'GET ' + API + path;
const POST = (path) => 'POST ' + API + path;
const PATCH = (path) => 'PATCH ' + API + path;

/** 构造最小 Response 替身：只实现 send 用到的 ok/status/headers/json/text */
function jsonResponse(data, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    json: async () => data,
    text: async () => JSON.stringify(data),
  };
}

/** 按「方法 + URL」路由的 fetch 替身，未登记的路由直接让测试失败 */
function fakeFetch(routes) {
  const calls = [];
  const impl = async (url, init = {}) => {
    const method = init.method || 'GET';
    const key = method + ' ' + url;
    calls.push(key);
    const handler = routes[key];
    if (!handler) throw new Error('未预期的请求：' + key);
    return typeof handler === 'function' ? handler(init) : handler;
  };
  impl.calls = calls;
  return impl;
}

function client(fetchImpl) {
  return createGithubClient({ token: 't', fetchImpl, delays: [0, 0], sleep: async () => {} });
}

const REF = '/repos/o/r/git/ref/heads/main';
const TREE = '/repos/o/r/git/trees/head1?recursive=1';

test('syncFiles 逐文件独立提交：单文件走复核远端 sha → blob → tree → commit → 更新 ref', async () => {
  let treeBody;
  let patchBody;
  const fetchImpl = fakeFetch({
    [GET(REF)]: jsonResponse({ object: { sha: 'head1' } }),
    [GET('/repos/o/r/git/commits/head1')]: jsonResponse({ tree: { sha: 'treeBase' } }),
    [GET('/repos/o/r/contents/a.txt?ref=head1')]: jsonResponse({ sha: 'remoteA' }),
    [POST('/repos/o/r/git/blobs')]: jsonResponse({ sha: 'blobNew' }),
    [POST('/repos/o/r/git/trees')]: (init) => {
      treeBody = JSON.parse(init.body);
      return jsonResponse({ sha: 'treeNew' });
    },
    [POST('/repos/o/r/git/commits')]: jsonResponse({ sha: 'commitNew' }),
    [PATCH('/repos/o/r/git/refs/heads/main')]: (init) => {
      patchBody = JSON.parse(init.body);
      return jsonResponse({});
    },
  });

  const result = await client(fetchImpl).syncFiles({
    owner: 'o',
    repo: 'r',
    branch: 'main',
    message: 'msg',
    files: [{ path: 'a.txt', contentBase64: 'aGVsbG8=', baseSha: 'remoteA' }],
  });

  assert.deepEqual(result.results, [
    { path: 'a.txt', status: 'success', commitSha: 'commitNew', blobSha: 'blobNew', deleted: false },
  ]);
  assert.deepEqual(treeBody, {
    base_tree: 'treeBase',
    tree: [{ path: 'a.txt', mode: '100644', type: 'blob', sha: 'blobNew' }],
  });
  assert.deepEqual(patchBody, { sha: 'commitNew', force: false });
  assert.equal(fetchImpl.calls.filter((call) => call === GET(REF)).length, 1);
  assert.equal(fetchImpl.calls.filter((call) => call === GET('/repos/o/r/git/commits/head1')).length, 1);
});

test('本地内容与远端完全一致时照常提交，不跳过', async () => {
  let commits = 0;
  const fetchImpl = fakeFetch({
    [GET(REF)]: jsonResponse({ object: { sha: 'head1' } }),
    [GET('/repos/o/r/git/commits/head1')]: jsonResponse({ tree: { sha: 'treeBase' } }),
    [GET('/repos/o/r/contents/a.txt?ref=head1')]: jsonResponse({ sha: 'sameSha' }),
    [POST('/repos/o/r/git/blobs')]: jsonResponse({ sha: 'sameSha' }),
    [POST('/repos/o/r/git/trees')]: jsonResponse({ sha: 'treeNew' }),
    [POST('/repos/o/r/git/commits')]: () => {
      commits += 1;
      return jsonResponse({ sha: 'commitNew' });
    },
    [PATCH('/repos/o/r/git/refs/heads/main')]: jsonResponse({}),
  });

  const result = await client(fetchImpl).syncFiles({
    owner: 'o',
    repo: 'r',
    branch: 'main',
    message: 'msg',
    files: [{ path: 'a.txt', contentBase64: 'aGVsbG8=', baseSha: 'sameSha' }],
  });

  assert.equal(commits, 1);
  assert.equal(result.results[0].status, 'success');
});

test('两个文件各自产生一个提交，后一个提交以上一个提交为基底', async () => {
  const commits = [];
  const trees = [];
  const fetchImpl = fakeFetch({
    [GET(REF)]: jsonResponse({ object: { sha: 'head1' } }),
    [GET('/repos/o/r/git/commits/head1')]: jsonResponse({ tree: { sha: 'treeBase' } }),
    [GET('/repos/o/r/contents/a.txt?ref=head1')]: jsonResponse({ sha: 'remoteA' }),
    [GET('/repos/o/r/contents/b.txt?ref=commit1')]: jsonResponse({ sha: 'remoteB' }),
    [POST('/repos/o/r/git/blobs')]: (init) => {
      const body = JSON.parse(init.body);
      return jsonResponse({ sha: body.content === 'aGVsbG8=' ? 'blobA' : 'blobB' });
    },
    [POST('/repos/o/r/git/trees')]: (init) => {
      trees.push(JSON.parse(init.body));
      return jsonResponse({ sha: 'tree' + trees.length });
    },
    [POST('/repos/o/r/git/commits')]: (init) => {
      commits.push(JSON.parse(init.body));
      return jsonResponse({ sha: 'commit' + commits.length });
    },
    [PATCH('/repos/o/r/git/refs/heads/main')]: jsonResponse({}),
  });

  const result = await client(fetchImpl).syncFiles({
    owner: 'o',
    repo: 'r',
    branch: 'main',
    message: 'msg',
    files: [
      { path: 'a.txt', contentBase64: 'aGVsbG8=', baseSha: 'remoteA' },
      { path: 'b.txt', contentBase64: 'd29ybGQ=', baseSha: 'remoteB' },
    ],
  });

  assert.deepEqual(commits, [
    { message: 'msg', tree: 'tree1', parents: ['head1'] },
    { message: 'msg', tree: 'tree2', parents: ['commit1'] },
  ]);
  assert.equal(trees[1].base_tree, 'tree1');
  assert.deepEqual(
    result.results.map((item) => [item.path, item.status, item.commitSha]),
    [
      ['a.txt', 'success', 'commit1'],
      ['b.txt', 'success', 'commit2'],
    ]
  );
  assert.equal(fetchImpl.calls.filter((call) => call === GET(REF)).length, 1);
});

test('baseSha 与远端不一致的文件返回冲突且不写入，其余文件继续', async () => {
  const fetchImpl = fakeFetch({
    [GET(REF)]: jsonResponse({ object: { sha: 'head1' } }),
    [GET('/repos/o/r/git/commits/head1')]: jsonResponse({ tree: { sha: 'treeBase' } }),
    [GET('/repos/o/r/contents/a.txt?ref=head1')]: jsonResponse({ sha: 'remoteA' }),
    [GET('/repos/o/r/contents/b.txt?ref=head1')]: jsonResponse({ sha: 'remoteB' }),
    [POST('/repos/o/r/git/blobs')]: jsonResponse({ sha: 'blobB' }),
    [POST('/repos/o/r/git/trees')]: jsonResponse({ sha: 'treeNew' }),
    [POST('/repos/o/r/git/commits')]: jsonResponse({ sha: 'commitNew' }),
    [PATCH('/repos/o/r/git/refs/heads/main')]: jsonResponse({}),
  });

  const result = await client(fetchImpl).syncFiles({
    owner: 'o',
    repo: 'r',
    branch: 'main',
    message: 'msg',
    files: [
      { path: 'a.txt', contentBase64: 'aGVsbG8=', baseSha: 'stale' },
      { path: 'b.txt', contentBase64: 'd29ybGQ=', baseSha: 'remoteB' },
    ],
  });

  assert.deepEqual(result.results[0], { path: 'a.txt', status: 'conflict', baseSha: 'stale', remoteSha: 'remoteA' });
  assert.equal(result.results[1].status, 'success');
  assert.equal(result.results[1].commitSha, 'commitNew');
  assert.equal(fetchImpl.calls.filter((call) => call === POST('/repos/o/r/git/blobs')).length, 1);
  assert.equal(fetchImpl.calls.filter((call) => call.startsWith(PATCH('/repos/o/r/git/refs/heads/main'))).length, 1);
});

test('删除项在 tree 中以 sha: null 表达，不创建 blob，仍产生提交', async () => {
  let treeBody;
  const fetchImpl = fakeFetch({
    [GET(REF)]: jsonResponse({ object: { sha: 'head1' } }),
    [GET('/repos/o/r/git/commits/head1')]: jsonResponse({ tree: { sha: 'treeBase' } }),
    [GET('/repos/o/r/contents/gone.txt?ref=head1')]: jsonResponse({ sha: 'remoteGone' }),
    [POST('/repos/o/r/git/trees')]: (init) => {
      treeBody = JSON.parse(init.body);
      return jsonResponse({ sha: 'treeNew' });
    },
    [POST('/repos/o/r/git/commits')]: jsonResponse({ sha: 'commitNew' }),
    [PATCH('/repos/o/r/git/refs/heads/main')]: jsonResponse({}),
  });

  const result = await client(fetchImpl).syncFiles({
    owner: 'o',
    repo: 'r',
    branch: 'main',
    message: 'msg',
    files: [{ path: 'gone.txt', deleted: true, baseSha: 'remoteGone' }],
  });

  assert.deepEqual(treeBody.tree, [{ path: 'gone.txt', mode: '100644', type: 'blob', sha: null }]);
  assert.deepEqual(result.results, [
    { path: 'gone.txt', status: 'success', commitSha: 'commitNew', blobSha: null, deleted: true },
  ]);
  assert.ok(!fetchImpl.calls.some((call) => call.includes('/git/blobs')));
});

test('单个文件写入失败（非全局错误）标记该文件失败，其余文件继续', async () => {
  let blobCalls = 0;
  const fetchImpl = fakeFetch({
    [GET(REF)]: jsonResponse({ object: { sha: 'head1' } }),
    [GET('/repos/o/r/git/commits/head1')]: jsonResponse({ tree: { sha: 'treeBase' } }),
    [GET('/repos/o/r/contents/a.txt?ref=head1')]: jsonResponse({ sha: 'remoteA' }),
    [GET('/repos/o/r/contents/b.txt?ref=head1')]: jsonResponse({ sha: 'remoteB' }),
    [POST('/repos/o/r/git/blobs')]: (init) => {
      blobCalls += 1;
      const body = JSON.parse(init.body);
      if (body.content === 'aGVsbG8=') return jsonResponse({ message: 'boom' }, 502);
      return jsonResponse({ sha: 'blobB' });
    },
    [POST('/repos/o/r/git/trees')]: jsonResponse({ sha: 'treeNew' }),
    [POST('/repos/o/r/git/commits')]: jsonResponse({ sha: 'commitNew' }),
    [PATCH('/repos/o/r/git/refs/heads/main')]: jsonResponse({}),
  });

  const result = await client(fetchImpl).syncFiles({
    owner: 'o',
    repo: 'r',
    branch: 'main',
    message: 'msg',
    files: [
      { path: 'a.txt', contentBase64: 'aGVsbG8=', baseSha: 'remoteA' },
      { path: 'b.txt', contentBase64: 'd29ybGQ=', baseSha: 'remoteB' },
    ],
  });

  assert.equal(result.results[0].path, 'a.txt');
  assert.equal(result.results[0].status, 'error');
  assert.match(result.results[0].message, /上传失败/);
  assert.equal(result.results[1].status, 'success');
  assert.equal(result.results[1].commitSha, 'commitNew');
  assert.equal(blobCalls, 4);
});

test('全局错误（403）立即中止并携带已写入的逐文件结果', async () => {
  const fetchImpl = fakeFetch({
    [GET(REF)]: jsonResponse({ object: { sha: 'head1' } }),
    [GET('/repos/o/r/git/commits/head1')]: jsonResponse({ tree: { sha: 'treeBase' } }),
    [GET('/repos/o/r/contents/a.txt?ref=head1')]: jsonResponse({ sha: 'remoteA' }),
    [GET('/repos/o/r/contents/b.txt?ref=commit1')]: jsonResponse({ sha: 'remoteB' }),
    [POST('/repos/o/r/git/blobs')]: (init) => {
      const body = JSON.parse(init.body);
      if (body.content === 'aGVsbG8=') return jsonResponse({ sha: 'blobA' });
      return jsonResponse({ message: 'Resource not accessible by integration' }, 403);
    },
    [POST('/repos/o/r/git/trees')]: jsonResponse({ sha: 'tree1' }),
    [POST('/repos/o/r/git/commits')]: jsonResponse({ sha: 'commit1' }),
    [PATCH('/repos/o/r/git/refs/heads/main')]: jsonResponse({}),
  });

  await assert.rejects(
    client(fetchImpl).syncFiles({
      owner: 'o',
      repo: 'r',
      branch: 'main',
      message: 'msg',
      files: [
        { path: 'a.txt', contentBase64: 'aGVsbG8=', baseSha: 'remoteA' },
        { path: 'b.txt', contentBase64: 'd29ybGQ=', baseSha: 'remoteB' },
      ],
    }),
    (err) => {
      assert.equal(err.status, 403);
      assert.deepEqual(err.syncProgress, {
        path: 'b.txt',
        results: [{ path: 'a.txt', status: 'success', commitSha: 'commit1', blobSha: 'blobA', deleted: false }],
      });
      return true;
    }
  );
});

test('树被截断时退回逐文件查 sha', async () => {
  const fetchImpl = fakeFetch({
    [GET(REF)]: jsonResponse({ object: { sha: 'head1' } }),
    [GET(TREE)]: jsonResponse({ tree: [], truncated: true }),
    [GET('/repos/o/r/contents/a.txt?ref=head1')]: jsonResponse({ sha: 'remoteA' }),
    [GET('/repos/o/r/contents/b.txt?ref=head1')]: jsonResponse({ message: 'Not Found' }, 404),
  });

  const results = await client(fetchImpl).fetchRemoteShas({
    owner: 'o',
    repo: 'r',
    branch: 'main',
    paths: ['a.txt', 'b.txt'],
  });

  assert.deepEqual(results, [
    { path: 'a.txt', sha: 'remoteA' },
    { path: 'b.txt', sha: null },
  ]);
});

test('分支不存在时给出 branch_not_found', async () => {
  const fetchImpl = fakeFetch({
    [GET(REF)]: jsonResponse({ message: 'Not Found' }, 404),
  });

  await assert.rejects(
    client(fetchImpl).fetchRemoteShas({ owner: 'o', repo: 'r', branch: 'main', paths: ['a.txt'] }),
    (err) => err.code === 'branch_not_found' && err.status === 404
  );
});

test('5xx 在安全阶段重试；写阶段不重试，该文件标记失败', async () => {
  let attempts = 0;
  const flaky = async () => {
    attempts += 1;
    if (attempts === 1) return jsonResponse({ message: 'boom' }, 502);
    return jsonResponse({ object: { sha: 'head1' } });
  };
  const head = await client(flaky).getBranchHead('o', 'r', 'main');
  assert.equal(head, 'head1');
  assert.equal(attempts, 2);

  let writeAttempts = 0;
  const writeFetch = fakeFetch({
    [GET(REF)]: jsonResponse({ object: { sha: 'head1' } }),
    [GET('/repos/o/r/git/commits/head1')]: jsonResponse({ tree: { sha: 'treeBase' } }),
    [GET('/repos/o/r/contents/gone.txt?ref=head1')]: jsonResponse({ sha: 'remoteGone' }),
    [POST('/repos/o/r/git/trees')]: jsonResponse({ sha: 'treeNew' }),
    [POST('/repos/o/r/git/commits')]: () => {
      writeAttempts += 1;
      return jsonResponse({ message: 'boom' }, 502);
    },
  });

  const result = await client(writeFetch).syncFiles({
    owner: 'o',
    repo: 'r',
    branch: 'main',
    message: 'msg',
    files: [{ path: 'gone.txt', deleted: true, baseSha: 'remoteGone' }],
  });
  assert.equal(writeAttempts, 1);
  assert.equal(result.results[0].status, 'error');
});

test('fetchFileText 解码 base64 内容', async () => {
  const fetchImpl = fakeFetch({
    [GET('/repos/o/r/contents/a.txt?ref=main')]: jsonResponse({
      sha: 'remoteA',
      encoding: 'base64',
      content: Buffer.from('远端内容\n').toString('base64'),
    }),
  });

  const file = await client(fetchImpl).fetchFileText({ owner: 'o', repo: 'r', branch: 'main', path: 'a.txt' });
  assert.equal(file.sha, 'remoteA');
  assert.equal(file.text, '远端内容\n');
});

test('listRepos 分页读取当前账号可见的全部仓库并映射字段', async () => {
  const page1 =
    '/user/repos?affiliation=owner,collaborator,organization_member&sort=full_name&direction=asc&per_page=2&page=1';
  const page2 =
    '/user/repos?affiliation=owner,collaborator,organization_member&sort=full_name&direction=asc&per_page=2&page=2';
  const fetchImpl = fakeFetch({
    [GET(page1)]: jsonResponse([
      {
        name: 'a',
        full_name: 'o/a',
        owner: { login: 'o' },
        clone_url: 'https://github.com/o/a.git',
        private: false,
        default_branch: 'main',
      },
      { name: 'b', full_name: 'o/b', owner: { login: 'o' }, private: true },
    ]),
    [GET(page2)]: jsonResponse([
      {
        name: 'c',
        owner: { login: 'org' },
        clone_url: 'https://github.com/org/c.git',
        private: false,
        default_branch: 'master',
      },
    ]),
  });

  const repos = await client(fetchImpl).listRepos({ perPage: 2 });

  assert.deepEqual(repos, [
    { fullName: 'o/a', owner: 'o', name: 'a', cloneUrl: 'https://github.com/o/a.git', private: false, defaultBranch: 'main' },
    { fullName: 'o/b', owner: 'o', name: 'b', cloneUrl: 'https://github.com/o/b.git', private: true, defaultBranch: '' },
    { fullName: 'org/c', owner: 'org', name: 'c', cloneUrl: 'https://github.com/org/c.git', private: false, defaultBranch: 'master' },
  ]);
  assert.deepEqual(fetchImpl.calls, [GET(page1), GET(page2)]);
});

test('缺少 token 时直接拒绝创建客户端', () => {
  assert.throws(() => createGithubClient({ token: '' }), (err) => err.code === 'unauthorized');
});

/** 代理把大请求改写成 GitHub 的 HTML 错误页：不是 API 响应，应视为传输层故障 */
function htmlResponse(status = 400) {
  return {
    ok: false,
    status,
    headers: { get: (name) => (String(name).toLowerCase() === 'content-type' ? 'text/html; charset=utf-8' : null) },
    json: async () => {
      throw new Error('不是 JSON');
    },
    text: async () => '<html><head><title>Bad request</title></head><body>Whoa there!</body></html>',
  };
}

function syncRoutes(blobHandler) {
  return {
    [GET(REF)]: jsonResponse({ object: { sha: 'head1' } }),
    [GET('/repos/o/r/git/commits/head1')]: jsonResponse({ tree: { sha: 'treeBase' } }),
    [GET('/repos/o/r/contents/a.txt?ref=head1')]: jsonResponse({ sha: null }),
    [POST('/repos/o/r/git/blobs')]: blobHandler,
    [POST('/repos/o/r/git/trees')]: jsonResponse({ sha: 'treeNew' }),
    [POST('/repos/o/r/git/commits')]: jsonResponse({ sha: 'commitNew' }),
    [PATCH('/repos/o/r/git/refs/heads/main')]: jsonResponse({}),
  };
}

test('blob 上传收到 HTML 400 时按传输层故障重试，第二次成功', async () => {
  let blobAttempts = 0;
  const fetchImpl = fakeFetch(
    syncRoutes(() => {
      blobAttempts += 1;
      return blobAttempts === 1 ? htmlResponse(400) : jsonResponse({ sha: 'blobNew' });
    })
  );

  const result = await client(fetchImpl).syncFiles({
    owner: 'o',
    repo: 'r',
    branch: 'main',
    message: 'msg',
    files: [{ path: 'a.txt', contentBase64: 'aGVsbG8=', baseSha: null }],
  });

  assert.equal(blobAttempts, 2);
  assert.equal(result.results[0].status, 'success');
  assert.equal(result.results[0].commitSha, 'commitNew');
});

test('HTML 错误页持续出现时重试到上限后标记该文件失败，不产生远端提交', async () => {
  let blobAttempts = 0;
  const fetchImpl = fakeFetch(
    syncRoutes(() => {
      blobAttempts += 1;
      return htmlResponse(400);
    })
  );

  const result = await client(fetchImpl).syncFiles({
    owner: 'o',
    repo: 'r',
    branch: 'main',
    message: 'msg',
    files: [{ path: 'a.txt', contentBase64: 'aGVsbG8=', baseSha: null }],
  });

  assert.equal(blobAttempts, 3);
  assert.equal(result.results[0].status, 'error');
  assert.equal(result.results[0].code, 'invalid_response');
  assert.ok(!fetchImpl.calls.some((call) => call.startsWith('POST ' + API + '/repos/o/r/git/commits')));
});

test('安全阶段 401 时调用 onUnauthorized 续期并带新 token 重试一次', async () => {
  let attempts = 0;
  const authHeaders = [];
  const fetchImpl = async (url, init) => {
    attempts += 1;
    authHeaders.push(init.headers.Authorization);
    if (attempts === 1) return jsonResponse({ message: 'Bad credentials' }, 401);
    return jsonResponse({ object: { sha: 'head1' } });
  };
  let refreshCalls = 0;
  const c = createGithubClient({
    token: 'old',
    fetchImpl,
    delays: [0, 0],
    sleep: async () => {},
    onUnauthorized: async () => {
      refreshCalls += 1;
      return 'new';
    },
  });

  const head = await c.getBranchHead('o', 'r', 'main');
  assert.equal(head, 'head1');
  assert.equal(refreshCalls, 1);
  assert.equal(attempts, 2);
  assert.deepEqual(authHeaders, ['Bearer old', 'Bearer new']);
});

test('401 且无法续期时抛出 unauthorized，不重试', async () => {
  let attempts = 0;
  const fetchImpl = async () => {
    attempts += 1;
    return jsonResponse({ message: 'Bad credentials' }, 401);
  };
  let refreshCalls = 0;
  const c = createGithubClient({
    token: 'old',
    fetchImpl,
    delays: [0, 0],
    sleep: async () => {},
    onUnauthorized: async () => {
      refreshCalls += 1;
      return null;
    },
  });

  await assert.rejects(c.getBranchHead('o', 'r', 'main'), (err) => err.status === 401);
  assert.equal(refreshCalls, 1);
  assert.equal(attempts, 1);
});

test('写入阶段 401 不触发续期重放，按全局错误中止并携带已写入结果', async () => {
  let refreshCalls = 0;
  const fetchImpl = fakeFetch({
    [GET(REF)]: jsonResponse({ object: { sha: 'head1' } }),
    [GET('/repos/o/r/git/commits/head1')]: jsonResponse({ tree: { sha: 'treeBase' } }),
    [GET('/repos/o/r/contents/a.txt?ref=head1')]: jsonResponse({ sha: 'remoteA' }),
    [POST('/repos/o/r/git/blobs')]: jsonResponse({ sha: 'blobNew' }),
    [POST('/repos/o/r/git/trees')]: jsonResponse({ sha: 'treeNew' }),
    [POST('/repos/o/r/git/commits')]: jsonResponse({ message: 'Bad credentials' }, 401),
  });
  const c = createGithubClient({
    token: 'old',
    fetchImpl,
    delays: [0, 0],
    sleep: async () => {},
    onUnauthorized: async () => {
      refreshCalls += 1;
      return 'new';
    },
  });

  await assert.rejects(
    c.syncFiles({
      owner: 'o',
      repo: 'r',
      branch: 'main',
      message: 'msg',
      files: [{ path: 'a.txt', contentBase64: 'aGVsbG8=', baseSha: 'remoteA' }],
    }),
    (err) => err.status === 401 && err.syncProgress && err.syncProgress.path === 'a.txt'
  );
  assert.equal(refreshCalls, 0);
});
