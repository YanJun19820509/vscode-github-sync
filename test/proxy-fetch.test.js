const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const { createFetch, parseProxyUrl, resolveProxy } = require('../src/core/proxy-fetch');

const FIXTURES = path.join(__dirname, 'fixtures');
const TLS_OPTIONS = {
  key: fs.readFileSync(path.join(FIXTURES, 'localhost-key.pem')),
  cert: fs.readFileSync(path.join(FIXTURES, 'localhost-cert.pem')),
};

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

function close(server) {
  return new Promise((resolve) => server.close(resolve));
}

/** 目标站点：把收到的方法、路径、body 记下来，回一段固定内容 */
async function startTarget({ secure = false, payload = 'hello', status = 200, chunked = false } = {}) {
  const seen = [];
  const handler = (req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, body: Buffer.concat(chunks).toString('utf8') });
      res.writeHead(status, { 'content-type': 'application/json' });
      if (chunked) {
        // 不写 content-length、分两次写入，逼出 chunked 编码的响应
        res.write(payload.slice(0, 3));
        res.end(payload.slice(3));
        return;
      }
      res.end(payload);
    });
  };
  const server = secure ? https.createServer(TLS_OPTIONS, handler) : http.createServer(handler);
  const port = await listen(server);
  return { port, seen, close: () => close(server) };
}

/** 最小 CONNECT 代理：只接受 CONNECT，建隧道后双向管道转发 */
async function startProxy({ connectStatus = 200 } = {}) {
  const tunnels = [];
  const server = http.createServer((req, res) => {
    res.writeHead(405).end();
  });

  server.on('connect', (req, clientSocket, head) => {
    tunnels.push({ authority: req.url, authorization: req.headers['proxy-authorization'] || '' });
    if (connectStatus !== 200) {
      clientSocket.end('HTTP/1.1 ' + connectStatus + ' Nope\r\n\r\n');
      return;
    }
    const [host, port] = req.url.split(':');
    const upstream = net.connect(Number(port), host, () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head && head.length) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    upstream.on('error', () => clientSocket.destroy());
    clientSocket.on('error', () => upstream.destroy());
    // 任一端关闭时把另一端也关掉：http 服务器的 CONNECT socket 是半开模式，不主动收拾会一直挂着
    upstream.on('close', () => clientSocket.destroy());
    clientSocket.on('close', () => upstream.destroy());
  });

  const port = await listen(server);
  return { port, tunnels, close: () => close(server) };
}

test('parseProxyUrl 支持裸地址、带协议、带账号密码', () => {
  assert.deepEqual(parseProxyUrl('http://192.168.10.230:80'), {
    protocol: 'http:',
    hostname: '192.168.10.230',
    port: 80,
    auth: '',
  });
  assert.equal(parseProxyUrl('127.0.0.1:8080').port, 8080);
  assert.equal(parseProxyUrl('http://127.0.0.1:8080').hostname, '127.0.0.1');
  assert.equal(parseProxyUrl('https://proxy.local').port, 443);
  assert.equal(parseProxyUrl('http://u:p%40ss@proxy:3128').auth, 'u:p@ss');
  assert.equal(parseProxyUrl(''), null);
  assert.throws(() => parseProxyUrl('http://'), /代理地址/);
});

test('resolveProxy 顺序：扩展设置 → http.proxy → 环境变量 → 直连', () => {
  const env = { HTTPS_PROXY: 'http://env-https:8080', HTTP_PROXY: 'http://env-http:8080' };
  assert.equal(resolveProxy({ setting: 'http://setting:1', httpSetting: 'http://http:2', env }), 'http://setting:1');
  assert.equal(resolveProxy({ httpSetting: 'http://http:2', env }), 'http://http:2');
  assert.equal(resolveProxy({ setting: '  ', env }), 'http://env-https:8080');
  assert.equal(resolveProxy({ env: { HTTP_PROXY: 'http://env-http:8080' } }), 'http://env-http:8080');
  assert.equal(resolveProxy({ env: {} }), '');
});

test('没配代理时直接用宿主自带的 fetch', () => {
  assert.equal(createFetch({ proxy: '' }), globalThis.fetch);
  assert.equal(createFetch(), globalThis.fetch);
});

test('明文目标经代理隧道 GET：CONNECT 目标正确，响应按 fetch 形状返回', async (t) => {
  const target = await startTarget({ payload: '{"ok":true}' });
  const proxy = await startProxy();
  t.after(async () => {
    await target.close();
    await proxy.close();
  });

  const fetchImpl = createFetch({ proxy: 'http://127.0.0.1:' + proxy.port });
  const res = await fetchImpl('http://127.0.0.1:' + target.port + '/repos/o/r?ref=main', {
    method: 'GET',
    headers: { Accept: 'application/vnd.github+json' },
  });

  assert.equal(res.ok, true);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'application/json');
  assert.deepEqual(await res.json(), { ok: true });
  assert.deepEqual(proxy.tunnels.map((item) => item.authority), ['127.0.0.1:' + target.port]);
  assert.equal(target.seen[0].url, '/repos/o/r?ref=main');
});

test('POST body 与 Authorization 头经隧道透传，非 2xx 时 ok 为 false', async (t) => {
  const target = await startTarget({ status: 422, payload: '{"message":"Validation Failed"}' });
  const proxy = await startProxy();
  t.after(async () => {
    await target.close();
    await proxy.close();
  });

  const fetchImpl = createFetch({ proxy: 'http://127.0.0.1:' + proxy.port });
  const body = JSON.stringify({ sha: 'abc', force: false });
  const res = await fetchImpl('http://127.0.0.1:' + target.port + '/repos/o/r/git/refs/heads/main', {
    method: 'PATCH',
    headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
    body,
  });

  assert.equal(res.ok, false);
  assert.equal(res.status, 422);
  assert.deepEqual(await res.json(), { message: 'Validation Failed' });
  assert.deepEqual(target.seen[0], { method: 'PATCH', url: '/repos/o/r/git/refs/heads/main', body });
});

test('https 目标在隧道上再套 TLS 后正常通信', async (t) => {
  const target = await startTarget({ secure: true, payload: '{"login":"me"}' });
  const proxy = await startProxy();
  t.after(async () => {
    await target.close();
    await proxy.close();
  });

  const fetchImpl = createFetch({
    proxy: 'http://127.0.0.1:' + proxy.port,
    tlsOptions: { ca: TLS_OPTIONS.cert },
  });
  const res = await fetchImpl('https://127.0.0.1:' + target.port + '/user');

  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { login: 'me' });
  assert.equal(proxy.tunnels[0].authority, '127.0.0.1:' + target.port);
});

test('chunked 响应能正确拼回 body', async (t) => {
  const target = await startTarget({ payload: '{"a":1,"b":2}', chunked: true });
  const proxy = await startProxy();
  t.after(async () => {
    await target.close();
    await proxy.close();
  });

  const fetchImpl = createFetch({ proxy: 'http://127.0.0.1:' + proxy.port });
  const res = await fetchImpl('http://127.0.0.1:' + target.port + '/chunked');

  assert.equal(res.status, 200);
  assert.equal(res.headers.get('transfer-encoding'), 'chunked');
  assert.deepEqual(await res.json(), { a: 1, b: 2 });
});

test('代理要求认证（407）时报错点明身份验证', async (t) => {
  const proxy = await startProxy({ connectStatus: 407 });
  t.after(() => proxy.close());

  const fetchImpl = createFetch({ proxy: 'http://127.0.0.1:' + proxy.port });
  await assert.rejects(
    () => fetchImpl('http://127.0.0.1:1/anything'),
    (err) => {
      assert.equal(err.code, 'network');
      assert.match(err.message, /407/);
      assert.match(err.message, /身份验证/);
      return true;
    }
  );
});

test('代理不可达时报 network 错误而不是卡住', async () => {
  const fetchImpl = createFetch({ proxy: 'http://127.0.0.1:1', timeoutMs: 2000 });
  await assert.rejects(
    () => fetchImpl('http://127.0.0.1:1/anything'),
    (err) => {
      assert.equal(err.code, 'network');
      assert.match(err.message, /无法连接代理/);
      return true;
    }
  );
});

test('已取消的 signal 不会发起请求', async () => {
  const controller = new AbortController();
  controller.abort();
  const fetchImpl = createFetch({ proxy: 'http://127.0.0.1:1' });
  await assert.rejects(
    () => fetchImpl('http://127.0.0.1:1/anything', { signal: controller.signal }),
    (err) => {
      assert.equal(err.code, 'cancelled');
      return true;
    }
  );
});
