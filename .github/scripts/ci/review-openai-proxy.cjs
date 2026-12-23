const http = require('node:http');
const { Readable } = require('node:stream');
const { timingSafeEqual } = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');

// IPv4 only: run-with-openai-proxy.sh interpolates the bind host unbracketed
// into http:// URLs, where an IPv6 literal is not a valid host.
function isAllowedBindHost(host) {
  if (host === '127.0.0.1') return true;
  if (net.isIPv4(host)) {
    const octets = host.split('.').map(Number);
    if (octets[0] === 10) return true;
    if (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31) return true;
    if (octets[0] === 192 && octets[1] === 168) return true;
  }
  return false;
}

const bindHost = (process.env.OPENAI_PROXY_BIND_HOST || '127.0.0.1').trim();
if (!isAllowedBindHost(bindHost)) {
  console.error(
    `review-openai-proxy: refused unsafe bind host "${bindHost}" (127.0.0.1 or RFC 1918 IPv4 required)`,
  );
  process.exit(1);
}

const base = new URL(process.env.UPSTREAM_BASE_URL);
const basePath = base.pathname.replace(/\/+$/, '');
const token = process.env.PROXY_TOKEN;
const upstreamKey = process.env.UPSTREAM_API_KEY_FILE
  ? fs.readFileSync(process.env.UPSTREAM_API_KEY_FILE, 'utf8').trim()
  : process.env.UPSTREAM_API_KEY;
const portFile = process.env.OPENAI_PROXY_PORT_FILE;
if (!token || !upstreamKey) {
  console.error(
    'review-openai-proxy: PROXY_TOKEN and an upstream key are required',
  );
  process.exit(1);
}
const tokenBuf = Buffer.from(String(token));
const timeoutMs = Number(process.env.OPENAI_PROXY_TIMEOUT_MS || 600_000);
function bearerMatches(header) {
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) return false;
  const presented = Buffer.from(header.slice('Bearer '.length));
  // Compare BYTE lengths: `presented` is bytes and timingSafeEqual throws on
  // unequal lengths, so a UTF-16 `token.length` rejected every non-ASCII
  // token and let a byte-matching wrong one crash the proxy (R4-4).
  return (
    presented.length === tokenBuf.length &&
    presented.length > 0 &&
    timingSafeEqual(presented, tokenBuf)
  );
}
function loadBundledUndici() {
  if (process.env.UNDICI_MODULE) {
    return require(process.env.UNDICI_MODULE);
  }
  const candidates = [];
  try {
    candidates.push(
      path.resolve(
        path.dirname(fs.realpathSync(process.execPath)),
        '..',
        'lib',
        'node_modules',
        'npm',
        'node_modules',
        'undici',
      ),
    );
  } catch {
    // Fall back to standard system npm paths below.
  }
  candidates.push(
    '/usr/local/lib/node_modules/npm/node_modules/undici',
    '/usr/lib/node_modules/npm/node_modules/undici',
  );
  let lastError;
  for (const candidate of candidates) {
    try {
      return require(candidate);
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError;
}

const hasEgressProxy = Boolean(
  process.env.HTTPS_PROXY ||
    process.env.HTTP_PROXY ||
    process.env.https_proxy ||
    process.env.http_proxy,
);
const nativeEnvProxy =
  (process.env.NODE_USE_ENV_PROXY === '1' ||
    process.execArgv.includes('--use-env-proxy')) &&
  process.allowedNodeEnvironmentFlags.has('--use-env-proxy');
if (hasEgressProxy && (process.env.UNDICI_MODULE || !nativeEnvProxy)) {
  try {
    // npm is bundled with Node; its pinned Undici supplies Node fetch's proxy
    // dispatcher when native env proxy is not enabled (or when explicitly
    // overridden via UNDICI_MODULE).
    const { EnvHttpProxyAgent, setGlobalDispatcher } = loadBundledUndici();
    setGlobalDispatcher(new EnvHttpProxyAgent());
  } catch (error) {
    // Node >=22.21 supports native env proxy via NODE_USE_ENV_PROXY=1 when
    // npm's bundled undici path is absent (e.g. disposable or ECS runners).
    if (!nativeEnvProxy) {
      console.error('Cannot configure proxy egress:', error.message);
      process.exit(1);
    }
  }
}
const ALLOWED_ENDPOINTS = new Map([
  ['/chat/completions', '/chat/completions'],
  ['/v1/chat/completions', '/chat/completions'],
  ['/responses', '/responses'],
  ['/v1/responses', '/responses'],
]);
const SAFE_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
function sanitizeRequestId(value) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  return SAFE_ID_RE.test(trimmed) ? trimmed : '';
}
let requestSeq = 0;
const server = http.createServer(async (req, res) => {
  const incoming = URL.parse(req.url || '/', 'http://127.0.0.1');
  if (!incoming || incoming.origin !== 'http://127.0.0.1') {
    res.writeHead(400).end();
    return;
  }
  if (req.method === 'GET' && incoming.pathname === '/__health') {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('ok');
    return;
  }
  const target = new URL(base.origin);
  const upstreamSuffix =
    req.method === 'POST'
      ? ALLOWED_ENDPOINTS.get(incoming.pathname)
      : undefined;
  if (!upstreamSuffix) {
    res.writeHead(403);
    res.end();
    return;
  }
  if (!bearerMatches(req.headers.authorization)) {
    res.writeHead(401);
    res.end();
    return;
  }
  const reqSeq = ++requestSeq;
  target.pathname = `${basePath}${upstreamSuffix}`;
  const headers = new Headers();
  for (const name of ['accept', 'content-type']) {
    if (typeof req.headers[name] === 'string')
      headers.set(name, req.headers[name]);
  }
  headers.set('authorization', `Bearer ${upstreamKey}`);
  const controller = new AbortController();
  let timer = setTimeout(() => controller.abort(), timeoutMs);
  // Registered BEFORE the fetch: a client that drops while the upstream is
  // still composing its headers is otherwise consumed to the end and billed.
  res.on('close', () => {
    clearTimeout(timer);
    controller.abort();
  });
  try {
    const upstream = await fetch(target, {
      method: 'POST',
      headers,
      body: req,
      duplex: 'half',
      redirect: 'error',
      signal: controller.signal,
    });
    const requestId =
      sanitizeRequestId(upstream.headers.get('x-dashscope-request-id')) ||
      sanitizeRequestId(upstream.headers.get('x-request-id')) ||
      sanitizeRequestId(upstream.headers.get('request-id'));
    console.error(
      `[openai-proxy] req=${reqSeq} status=${upstream.status} request_id=${requestId || '-'}`,
    );
    res.writeHead(
      upstream.status,
      Object.fromEntries(
        [...upstream.headers].filter(
          ([key]) =>
            ![
              'content-encoding',
              'content-length',
              'connection',
              'transfer-encoding',
            ].includes(key),
        ),
      ),
    );
    if (!upstream.body) {
      clearTimeout(timer);
      res.end();
      return;
    }
    // Re-arm after the headers so an upstream that flushes headers then stalls
    // before the first byte still trips the budget (R1-16).
    clearTimeout(timer);
    timer = setTimeout(() => controller.abort(), timeoutMs);
    let loggedResponseId = Boolean(requestId);
    let responseProbe = '';
    const body = Readable.fromWeb(upstream.body);
    body.on('data', (chunk) => {
      clearTimeout(timer);
      timer = setTimeout(() => controller.abort(), timeoutMs);
      if (!loggedResponseId && responseProbe.length < 2048) {
        responseProbe += Buffer.from(chunk)
          .subarray(0, 2048 - responseProbe.length)
          .toString('utf8');
        const match = responseProbe.match(
          /"id"\s*:\s*"([A-Za-z0-9._-]{1,128})"/,
        );
        if (match) {
          loggedResponseId = true;
          console.error(`[openai-proxy] req=${reqSeq} response_id=${match[1]}`);
        }
      }
    });
    body.on('end', () => clearTimeout(timer));
    body.on('error', () => res.destroy());
    body.pipe(res);
  } catch {
    clearTimeout(timer);
    console.error(
      `[openai-proxy] req=${reqSeq} status=502 error=${controller.signal.aborted ? 'aborted' : 'upstream_failed'}`,
    );
    if (!res.headersSent) res.writeHead(502);
    res.end();
  }
});
server.listen(Number(process.env.OPENAI_PROXY_PORT ?? 8080), bindHost, () => {
  if (portFile) {
    fs.writeFileSync(portFile, String(server.address().port), {
      mode: 0o600,
    });
  }
});
