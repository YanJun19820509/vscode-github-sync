const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const tls = require('node:tls');
const { AppError } = require('./errors');

// 环境变量优先级：先看代理专用变量，再看通用变量；大小写两套都认，兼容 Git Bash 与 Windows
const PROXY_ENV_KEYS = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy'];

/**
 * 解析代理地址：接受 `host:port`、`http://host:port`、`http(s)://user:pass@host:port`。
 * 空值返回 null，表示直连；格式非法直接报错，避免把错配置当成「没配」。
 */
function parseProxyUrl(value) {
  const raw = String(value || '').trim();
  if (!raw) return null;

  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : 'http://' + raw;
  let url;
  try {
    url = new URL(withScheme);
  } catch (err) {
    throw new AppError('bad_proxy', '代理地址无法解析：' + raw);
  }

  const protocol = url.protocol === 'https:' ? 'https:' : 'http:';
  if (!url.hostname) throw new AppError('bad_proxy', '代理地址缺少主机名：' + raw);

  return {
    protocol,
    hostname: url.hostname,
    port: Number(url.port) || (protocol === 'https:' ? 443 : 80),
    auth: url.username ? decodeURIComponent(url.username) + ':' + decodeURIComponent(url.password) : '',
  };
}

/**
 * 决定这次网络请求走哪个代理，返回空串就是直连。
 * 顺序：扩展自己的设置 → VS Code 的 http.proxy → 环境变量。
 */
function resolveProxy({ setting = '', httpSetting = '', env = {} } = {}) {
  const candidates = [setting, httpSetting];
  for (const candidate of candidates) {
    const value = String(candidate || '').trim();
    if (value) return value;
  }
  for (const key of PROXY_ENV_KEYS) {
    const value = String(env[key] || '').trim();
    if (value) return value;
  }
  return '';
}

/** 隧道建好后若目标仍是 https，需要在这条裸连接上再起一层 TLS */
function startTls(socket, hostname, { signal, timeoutMs, tlsOptions }) {
  return new Promise((resolve, reject) => {
    const tlsSocket = tls.connect({ socket, servername: hostname, ...tlsOptions });
    let done = false;

    const fail = (err) => {
      if (done) return;
      done = true;
      cleanup();
      tlsSocket.destroy();
      reject(err);
    };
    const onAbort = () => fail(new AppError('cancelled', '已取消请求'));
    const timer = setTimeout(
      () => fail(new AppError('network', '与 ' + hostname + ' 建立 TLS 连接超时', { network: true })),
      timeoutMs
    );
    function cleanup() {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    }

    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    tlsSocket.once('error', (err) =>
      fail(new AppError('network', '与 ' + hostname + ' 建立 TLS 连接失败：' + err.message, { network: true }))
    );
    tlsSocket.once('secureConnect', () => {
      if (done) return;
      done = true;
      cleanup();
      resolve(tlsSocket);
    });
  });
}

function proxyRejectedMessage(statusCode, proxy) {
  const at = proxy.hostname + ':' + proxy.port;
  if (statusCode === 407) return '代理要求身份验证（HTTP 407）：请在代理地址里带上 user:pass@（' + at + '）';
  return '代理拒绝建立隧道（HTTP ' + statusCode + '，' + at + '）';
}

/**
 * 裸 TCP 连接。
 * 用 `new net.Socket()` + `socket.connect()` 而不是 `net.connect()`：
 * 宿主会替换 `net.connect`/`net.createConnection` 来接管网络，绕开这两个入口才拿得到真正的 socket。
 */
function connectSocket({ hostname, port, timeoutMs, signal }) {
  return new Promise((resolve, reject) => {
    const socket = new net.Socket();
    let done = false;

    const fail = (message) => {
      if (done) return;
      done = true;
      cleanup();
      socket.destroy();
      reject(new AppError('network', message, { network: true }));
    };
    const onAbort = () => fail('已取消请求');
    function cleanup() {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      socket.removeListener('error', onError);
    }

    const timer = setTimeout(() => fail('连接代理超时（' + hostname + ':' + port + '）'), timeoutMs);
    function onError(err) {
      fail('无法连接代理 ' + hostname + ':' + port + '：' + err.message);
    }

    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    socket.once('error', onError);
    socket.once('connect', () => {
      if (done) return;
      done = true;
      cleanup();
      resolve(socket);
    });
    socket.connect({ host: hostname, port });
  });
}

/** 在已连通的 socket 上手写 CONNECT 报文，等代理回 200 后把这条连接交给上层 */
function negotiateConnect(socket, proxy, hostname, port, { signal, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const authority = hostname + ':' + port;
    const lines = ['CONNECT ' + authority + ' HTTP/1.1', 'Host: ' + authority, 'User-Agent: github-sync-vscode'];
    if (proxy.auth) lines.push('Proxy-Authorization: Basic ' + Buffer.from(proxy.auth).toString('base64'));

    let buffer = Buffer.alloc(0);
    let done = false;

    const fail = (message) => {
      if (done) return;
      done = true;
      cleanup();
      socket.destroy();
      reject(new AppError('network', message, { network: true }));
    };
    const onAbort = () => fail('已取消请求');
    function cleanup() {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      socket.removeListener('data', onData);
      socket.removeListener('error', onError);
      socket.removeListener('close', onClose);
    }

    const timer = setTimeout(
      () => fail('连接代理超时（' + proxy.hostname + ':' + proxy.port + '）'),
      timeoutMs
    );
    function onData(chunk) {
      buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;
      const end = buffer.indexOf('\r\n\r\n');
      if (end === -1) return;
      const statusLine = buffer.slice(0, end).toString('latin1').split('\r\n')[0];
      const status = /^HTTP\/1\.[01] (\d{3})/.exec(statusLine);
      if (!status) {
        fail('无法解析代理响应状态行：' + statusLine);
        return;
      }
      const statusCode = Number(status[1]);
      if (statusCode !== 200) {
        fail(proxyRejectedMessage(statusCode, proxy));
        return;
      }
      done = true;
      cleanup();
      const rest = buffer.slice(end + 4);
      if (rest.length > 0) socket.unshift(rest);
      resolve(socket);
    }
    function onError(err) {
      fail('连接代理 ' + proxy.hostname + ':' + proxy.port + ' 失败：' + err.message);
    }
    function onClose() {
      fail('代理在建立隧道前关闭了连接');
    }

    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    socket.on('data', onData);
    socket.once('error', onError);
    socket.once('close', onClose);
    socket.write(lines.join('\r\n') + '\r\n\r\n');
  });
}

/** 用 CONNECT 让代理开一条到目标主机的隧道，返回裸 socket */
async function openTunnel(proxy, hostname, port, { signal, timeoutMs }) {
  const raw = await connectSocket({ hostname: proxy.hostname, port: proxy.port, timeoutMs, signal });
  let socket = raw;
  try {
    if (proxy.protocol === 'https:') {
      socket = await startTls(raw, proxy.hostname, { signal, timeoutMs });
    }
    return await negotiateConnect(socket, proxy, hostname, port, { signal, timeoutMs });
  } catch (err) {
    socket.destroy();
    if (socket !== raw) raw.destroy();
    throw err;
  }
}

/** 组装 fetch 风格的响应对象 */
function toFetchResponse(statusCode, statusMessage, headers, body) {
  return {
    ok: statusCode >= 200 && statusCode < 300,
    status: statusCode,
    statusText: statusMessage,
    headers: { get: (name) => (headers.has(String(name).toLowerCase()) ? headers.get(String(name).toLowerCase()) : null) },
    text: async () => body.toString('utf8'),
    json: async () => JSON.parse(body.toString('utf8')),
    arrayBuffer: async () => body,
    rawBody: body,
  };
}

/** 自己拼请求报文：不发经过宿主补丁的 http/https 模块 */
function buildRequestPayload({ target, init }) {
  const body = init.body;
  const headers = { ...(init.headers || {}), Connection: 'close' };
  const hasHeader = (name) => Object.keys(headers).some((key) => key.toLowerCase() === name);
  if (!hasHeader('host')) headers.Host = target.host;
  if (body !== undefined && !hasHeader('content-length')) headers['Content-Length'] = Buffer.byteLength(body);

  const path = (target.pathname || '/') + (target.search || '');
  const lines = [String(init.method || 'GET').toUpperCase() + ' ' + path + ' HTTP/1.1'];
  for (const [name, value] of Object.entries(headers)) lines.push(name + ': ' + value);
  const head = Buffer.from(lines.join('\r\n') + '\r\n\r\n', 'latin1');
  if (body === undefined) return head;
  const payload = Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8');
  return Buffer.concat([head, payload]);
}

/** 拆响应头；数据还不完整时返回 null */
function parseHead(buffer) {
  const end = buffer.indexOf('\r\n\r\n');
  if (end === -1) return null;
  const lines = buffer.slice(0, end).toString('latin1').split('\r\n');
  const statusLine = /^HTTP\/1\.[01] (\d{3})(?: (.*))?$/.exec(lines[0]);
  if (!statusLine) throw new AppError('network', '无法解析 HTTP 响应状态行：' + lines[0], { network: true });

  const headers = new Map();
  for (const line of lines.slice(1)) {
    const at = line.indexOf(':');
    if (at > 0) headers.set(line.slice(0, at).trim().toLowerCase(), line.slice(at + 1).trim());
  }
  return { statusCode: Number(statusLine[1]), statusMessage: statusLine[2] || '', headers, rest: buffer.slice(end + 4) };
}

/** 解 chunked 编码；数据还不完整时返回 null */
function decodeChunked(buffer) {
  const parts = [];
  let offset = 0;
  for (;;) {
    const lineEnd = buffer.indexOf('\r\n', offset);
    if (lineEnd === -1) return null;
    const size = parseInt(buffer.slice(offset, lineEnd).toString('latin1').trim(), 16);
    if (Number.isNaN(size)) throw new AppError('network', '无法解析分块长度', { network: true });
    if (size === 0) return Buffer.concat(parts);
    const start = lineEnd + 2;
    const end = start + size;
    if (buffer.length < end + 2) return null;
    parts.push(buffer.slice(start, end));
    offset = end + 2;
  }
}

/**
 * 在隧道 socket 上写报文并收响应。
 * 不走 http/https 模块：扩展宿主会给这些模块打代理补丁，补丁会接管连接，
 * 让请求绕开隧道变成直连（企业网里就是 ECONNRESET）。
 */
/**
 * 分片写入请求报文。
 * 在扩展宿主里一次性 write 大 buffer 有尾部丢失的风险（小请求正常、>16KB 的 body 会被 GitHub
 * 判成畸形请求并返回 HTML 400），因此按 4KB 一片写、必要时等 drain，确保线上的字节数与
 * Content-Length 一致。
 */
function writePayload(socket, payload) {
  const CHUNK = 4096;
  let offset = 0;
  return new Promise((resolve, reject) => {
    const onError = (err) => {
      cleanup();
      reject(err);
    };
    const onClose = () => {
      cleanup();
      reject(new Error('连接在写完请求前被关闭'));
    };
    function cleanup() {
      socket.removeListener('error', onError);
      socket.removeListener('close', onClose);
      socket.removeListener('drain', step);
    }
    function step() {
      try {
        while (offset < payload.length) {
          const slice = payload.slice(offset, offset + CHUNK);
          offset += slice.length;
          if (!socket.write(slice)) {
            socket.once('drain', step);
            return;
          }
        }
      } catch (err) {
        cleanup();
        reject(err);
        return;
      }
      cleanup();
      resolve();
    }
    socket.on('error', onError);
    socket.on('close', onClose);
    step();
  });
}

function sendOverTunnel(socket, { target, payload, signal, timeoutMs }) {
  return new Promise((resolve, reject) => {
    let buffer = Buffer.alloc(0);
    let head = null;
    let done = false;

    const settle = (err, value) => {
      if (done) return;
      done = true;
      cleanup();
      if (err) reject(err);
      else resolve(value);
    };
    const onAbort = () => settle(new AppError('cancelled', '已取消请求'));
    const timer = setTimeout(
      () => settle(new AppError('network', '等待 ' + target.hostname + ' 响应超时', { network: true })),
      timeoutMs
    );
    function cleanup() {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      socket.removeListener('data', onData);
      socket.removeListener('end', onEnd);
      socket.removeListener('close', onEnd);
      socket.removeListener('error', onError);
    }

    function tryFinish() {
      try {
        if (!head) {
          const parsed = parseHead(buffer);
          if (!parsed) return;
          head = parsed;
          buffer = parsed.rest;
        }
        if (/chunked/i.test(head.headers.get('transfer-encoding') || '')) {
          const body = decodeChunked(buffer);
          if (!body) return;
          settle(null, toFetchResponse(head.statusCode, head.statusMessage, head.headers, body));
          return;
        }
        const length = head.headers.get('content-length');
        if (length === undefined) return; // 没有长度也没有 chunked：等连接关闭
        const size = Number(length);
        if (buffer.length < size) return;
        settle(null, toFetchResponse(head.statusCode, head.statusMessage, head.headers, buffer.slice(0, size)));
      } catch (err) {
        settle(err);
      }
    }

    function onData(chunk) {
      buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;
      tryFinish();
    }
    function onEnd() {
      if (!head) {
        settle(new AppError('network', '请求 ' + target.hostname + ' 失败：连接在返回响应前被关闭', { network: true }));
        return;
      }
      settle(null, toFetchResponse(head.statusCode, head.statusMessage, head.headers, buffer));
    }
    function onError(err) {
      settle(new AppError('network', '请求 ' + target.hostname + ' 失败：' + err.message, { network: true }));
    }

    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    socket.on('data', onData);
    socket.once('end', onEnd);
    socket.once('close', onEnd);
    socket.once('error', onError);

    writePayload(socket, payload).catch((err) =>
      settle(new AppError('network', '写入请求失败：' + err.message, { network: true }))
    );
  });
}

/** 4xx/5xx 时把请求与响应落到临时文件，便于在宿主里排查报文层问题 */
function dumpFailure({ proxy, target, init, payload, res }) {
  try {
    const dir = path.join(os.tmpdir(), 'github-sync-dump');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, Date.now() + '-' + Math.random().toString(36).slice(2, 8) + '.txt');
    const sep = payload.indexOf('\r\n\r\n');
    const head = payload
      .slice(0, sep === -1 ? payload.length : sep)
      .toString('latin1')
      .replace(/^authorization:.*$/gim, 'Authorization: <redacted>');
    const body = sep === -1 ? Buffer.alloc(0) : payload.slice(sep + 4);
    const lines = [
      'request: ' + String(init.method || 'GET').toUpperCase() + ' ' + String(target),
      'proxy: ' + proxy.protocol + '//' + proxy.hostname + ':' + proxy.port,
      'payloadBytes: ' + payload.length,
      'headBytes: ' + (sep === -1 ? payload.length : sep + 4),
      'bodyBytes: ' + body.length,
      'declaredContentLength: ' + String((init.headers && init.headers['Content-Length']) || ''),
      'bodySha256: ' + crypto.createHash('sha256').update(body).digest('hex'),
      'bodyHead: ' + body.slice(0, 100).toString('latin1'),
      'bodyTail: ' + body.slice(Math.max(0, body.length - 100)).toString('latin1'),
      '--- request head ---',
      head,
      '--- response ' + res.status + ' ' + String((res.headers && res.headers.get('content-type')) || '') + ' ---',
      String(res.rawBody ? res.rawBody.toString('utf8') : '').slice(0, 4000),
    ];
    fs.writeFileSync(file, lines.join('\n'), 'utf8');
    return file;
  } catch (err) {
    return '';
  }
}

/** 走代理完成一次请求：CONNECT 建隧道 → 必要时套 TLS → 发请求 */
async function fetchThroughProxy(proxy, url, init, { timeoutMs, tlsOptions }) {
  const target = new URL(url);
  const isHttps = target.protocol === 'https:';
  const targetPort = Number(target.port) || (isHttps ? 443 : 80);
  const signal = init.signal;

  if (signal && signal.aborted) throw new AppError('cancelled', '已取消请求');

  const payload = buildRequestPayload({ target, init });
  const tunnel = await openTunnel(proxy, target.hostname, targetPort, { signal, timeoutMs });
  let socket = tunnel;
  try {
    if (isHttps) socket = await startTls(tunnel, target.hostname, { signal, timeoutMs, tlsOptions });
    const res = await sendOverTunnel(socket, { target, payload, signal, timeoutMs });
    if (res.status >= 400) {
      const dump = dumpFailure({ proxy, target, init, payload, res });
      if (dump) res.debugDumpPath = dump;
    }
    return res;
  } finally {
    // 隧道是一次性的（Connection: close），收尾时连同底下的 TCP 一起关掉，避免把连接留给代理
    if (socket !== tunnel) socket.destroy();
    tunnel.destroy();
  }
}

/**
 * 造一个和 `fetch` 同形状的请求函数：
 * 没配代理就直接用宿主自带的 fetch，配了代理就走 CONNECT 隧道（Node 的 fetch 不读系统代理设置）。
 */
function createFetch({ proxy = '', timeoutMs = 30000, tlsOptions = {} } = {}) {
  const parsed = parseProxyUrl(proxy);
  if (!parsed) return globalThis.fetch;
  return (url, init = {}) => fetchThroughProxy(parsed, String(url), init, { timeoutMs, tlsOptions });
}

module.exports = { createFetch, parseProxyUrl, resolveProxy };
