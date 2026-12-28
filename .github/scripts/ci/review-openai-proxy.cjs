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

const token = process.env.PROXY_TOKEN_FILE
  ? fs.readFileSync(process.env.PROXY_TOKEN_FILE, 'utf8').trim()
  : process.env.PROXY_TOKEN;
const healthResponse = process.env.QWEN_PROXY_NONCE || 'ok';
const upstreamKey = process.env.UPSTREAM_API_KEY_FILE
  ? fs.readFileSync(process.env.UPSTREAM_API_KEY_FILE, 'utf8').trim()
  : process.env.UPSTREAM_API_KEY || process.env.REVIEW_OPENAI_API_KEY;
const fallbackBaseUrl =
  process.env.UPSTREAM_BASE_URL || process.env.REVIEW_OPENAI_BASE_URL;
const poolFile = process.env.UPSTREAM_POOL_FILE;
const portFile = process.env.OPENAI_PROXY_PORT_FILE || process.argv[2];
const infoFile = process.env.OPENAI_PROXY_INFO_FILE;
const modelFile = process.env.OPENAI_PROXY_MODEL_FILE;
const chatOnly =
  process.env.OPENAI_PROXY_CHAT_ONLY === '1' ||
  (!process.env.UPSTREAM_BASE_URL &&
    Boolean(process.env.REVIEW_OPENAI_BASE_URL));
const SAFE_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
const SAFE_MODEL_RE = /^[A-Za-z0-9._:@/-]{1,128}$/;

function rewriteModelInBody(rawBuf, modelName) {
  if (!modelName || !rawBuf || rawBuf.length === 0) return rawBuf;
  try {
    const parsed = JSON.parse(rawBuf.toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return rawBuf;
    }
    if (parsed.model === modelName) return rawBuf;
    parsed.model = modelName;
    return Buffer.from(JSON.stringify(parsed));
  } catch {
    return rawBuf;
  }
}

function sanitizeSlotId(value, fallback) {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.trim();
  return SAFE_ID_RE.test(trimmed) ? trimmed : fallback;
}

function parseWeightOverrides(raw) {
  const byId = new Map();
  const positional = [];
  if (typeof raw !== 'string' || !raw.trim()) return { byId, positional };
  const parts = raw
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);
  let allPositional = parts.length > 0;
  for (const part of parts) {
    const eq = part.indexOf('=');
    if (eq > 0) {
      allPositional = false;
      const id = part.slice(0, eq).trim();
      const val = Number(part.slice(eq + 1).trim());
      if (id && Number.isFinite(val) && val >= 0) {
        byId.set(id, Math.floor(val));
      }
    } else {
      const val = Number(part);
      if (Number.isFinite(val) && val >= 0) {
        positional.push(Math.floor(val));
      } else {
        allPositional = false;
      }
    }
  }
  return { byId, positional: allPositional ? positional : [] };
}

function gcd(a, b) {
  let x = Math.abs(a);
  let y = Math.abs(b);
  while (y !== 0) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x || 1;
}

function buildInterleavedCycle(slots) {
  const weights = slots.map((s) => Math.max(1, Math.floor(s.weight || 1)));
  const divisor = weights.reduce((acc, w) => gcd(acc, w), weights[0]);
  const remaining = weights.map((w) => Math.max(1, Math.floor(w / divisor)));
  const cycle = [];
  let left = remaining.reduce((a, b) => a + b, 0);
  while (left > 0) {
    for (let i = 0; i < remaining.length; i++) {
      if (remaining[i] > 0) {
        cycle.push(i);
        remaining[i]--;
        left--;
      }
    }
  }
  return cycle;
}

function pickInitialStickyIndex(slots, seedRaw, offsetRaw) {
  if (slots.length <= 1) return 0;
  const cycle = buildInterleavedCycle(slots);
  let seed;
  if (typeof seedRaw === 'string' && /^\d+$/.test(seedRaw.trim())) {
    seed = Number.parseInt(seedRaw.trim(), 10);
  } else {
    seed = Math.floor(Math.random() * cycle.length);
  }
  let offset = 0;
  if (offsetRaw === 'half') {
    offset = Math.max(1, Math.floor(slots.length / 2));
  } else if (
    typeof offsetRaw === 'string' &&
    /^-?\d+$/.test(offsetRaw.trim())
  ) {
    offset = Number.parseInt(offsetRaw.trim(), 10);
  }
  const idx = (((seed + offset) % cycle.length) + cycle.length) % cycle.length;
  return cycle[idx];
}

function loadUpstreams() {
  const runnerEnv = (process.env.UPSTREAM_POOL_RUNNER_ENV || '').trim();
  const overrides = parseWeightOverrides(process.env.UPSTREAM_POOL_WEIGHTS);
  const upstreams = [];
  if (poolFile) {
    try {
      const parsed = JSON.parse(fs.readFileSync(poolFile, 'utf8'));
      if (!Array.isArray(parsed)) {
        console.error(
          '[openai-proxy] ignoring UPSTREAM_POOL_FILE (expected JSON array)',
        );
      } else {
        for (let i = 0; i < parsed.length; i++) {
          const entry = parsed[i];
          if (!entry || typeof entry !== 'object') {
            console.error(
              `[openai-proxy] skipping pool entry #${i + 1} reason=invalid_entry`,
            );
            continue;
          }
          const id = sanitizeSlotId(entry.id, `slot-${i + 1}`);
          if (entry.selfHostedOnly === true && runnerEnv !== 'self-hosted') {
            console.error(
              `[openai-proxy] skipping pool entry #${i + 1} id=${id} reason=self_hosted_only`,
            );
            continue;
          }
          const rawUrl =
            typeof entry.baseUrl === 'string' ? entry.baseUrl.trim() : '';
          const rawKey =
            typeof entry.apiKey === 'string' ? entry.apiKey.trim() : '';
          if (!rawUrl || !rawKey) {
            const reason =
              !rawUrl && !rawKey
                ? 'missing_baseUrl_and_apiKey'
                : !rawUrl
                  ? 'missing_baseUrl'
                  : 'missing_apiKey';
            console.error(
              `[openai-proxy] skipping pool entry #${i + 1} id=${id} reason=${reason}`,
            );
            continue;
          }
          let parsedUrl;
          try {
            parsedUrl = new URL(rawUrl);
          } catch {
            console.error(
              `[openai-proxy] skipping pool entry #${i + 1} id=${id} reason=invalid_baseUrl`,
            );
            continue;
          }
          if (
            (parsedUrl.protocol !== 'http:' &&
              parsedUrl.protocol !== 'https:') ||
            !parsedUrl.host
          ) {
            console.error(
              `[openai-proxy] skipping pool entry #${i + 1} id=${id} reason=invalid_baseUrl_protocol`,
            );
            continue;
          }
          let weight =
            typeof entry.weight === 'number' &&
            Number.isFinite(entry.weight) &&
            entry.weight >= 0
              ? Math.floor(entry.weight)
              : 1;
          if (overrides.byId.has(id)) {
            weight = overrides.byId.get(id);
          } else if (i < overrides.positional.length) {
            weight = overrides.positional[i];
          }
          if (weight <= 0) {
            console.error(
              `[openai-proxy] skipping pool entry #${i + 1} id=${id} reason=non_positive_weight`,
            );
            continue;
          }
          let model = '';
          if (entry.model !== undefined && entry.model !== null) {
            if (typeof entry.model !== 'string') {
              console.error(
                `[openai-proxy] skipping pool entry #${i + 1} id=${id} reason=invalid_model`,
              );
              continue;
            }
            const trimmedModel = entry.model.trim();
            if (trimmedModel) {
              if (!SAFE_MODEL_RE.test(trimmedModel)) {
                console.error(
                  `[openai-proxy] skipping pool entry #${i + 1} id=${id} reason=invalid_model`,
                );
                continue;
              }
              model = trimmedModel;
            }
          }
          upstreams.push({
            id,
            origin: parsedUrl.origin,
            hostname: parsedUrl.hostname,
            basePath: parsedUrl.pathname.replace(/\/+$/, ''),
            apiKey: rawKey,
            model,
            weight,
            cooldownUntil: 0,
          });
        }
      }
    } catch (error) {
      console.error(
        `review-openai-proxy: ignoring unreadable UPSTREAM_POOL_FILE (${error.message})`,
      );
    }
  }
  if (upstreams.length === 0 && fallbackBaseUrl && upstreamKey) {
    const parsedUrl = new URL(fallbackBaseUrl);
    upstreams.push({
      id: 'default',
      origin: parsedUrl.origin,
      hostname: parsedUrl.hostname,
      basePath: parsedUrl.pathname.replace(/\/+$/, ''),
      apiKey: upstreamKey,
      model: '',
      weight: 1,
      cooldownUntil: 0,
    });
  }
  return upstreams;
}

const allUpstreams = loadUpstreams();
if (!token || allUpstreams.length === 0) {
  console.error(
    'review-openai-proxy: PROXY_TOKEN and an upstream key are required',
  );
  process.exit(1);
}
const perRequestSeed = process.env.OPENAI_PROXY_PER_REQUEST_SEED === '1';
const initialPoolIndex = pickInitialStickyIndex(
  allUpstreams,
  process.env.UPSTREAM_POOL_SEED,
  process.env.UPSTREAM_POOL_OFFSET,
);
const initialSlot = allUpstreams[initialPoolIndex];
const upstreams = perRequestSeed
  ? allUpstreams
  : allUpstreams.filter((u) => u.model === initialSlot.model);
let stickyIndex = upstreams.indexOf(initialSlot);
const weightedCycle =
  upstreams.length > 1 ? buildInterleavedCycle(upstreams) : [0];
const forwardPoolSeed =
  process.env.OPENAI_PROXY_FORWARD_SEED === '1' &&
  typeof process.env.UPSTREAM_POOL_SEED === 'string' &&
  /^\d{1,12}$/.test(process.env.UPSTREAM_POOL_SEED.trim())
    ? process.env.UPSTREAM_POOL_SEED.trim()
    : '';
const STICKY_SEED_CAP = 512;
const stickyBySeed = new Map();
let rrCursor = 0;

function sanitizeSeed(value) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  return /^\d{1,12}$/.test(trimmed) ? trimmed : '';
}

function resolveStartIndex(reqSeed) {
  if (!perRequestSeed || upstreams.length <= 1) return stickyIndex;
  if (reqSeed) {
    if (stickyBySeed.has(reqSeed)) {
      return stickyBySeed.get(reqSeed);
    }
    const initial = pickInitialStickyIndex(
      upstreams,
      reqSeed,
      process.env.UPSTREAM_POOL_OFFSET,
    );
    if (stickyBySeed.size >= STICKY_SEED_CAP) {
      stickyBySeed.delete(stickyBySeed.keys().next().value);
    }
    stickyBySeed.set(reqSeed, initial);
    return initial;
  }
  const idx = weightedCycle[rrCursor % weightedCycle.length];
  rrCursor = (rrCursor + 1) % weightedCycle.length;
  return idx;
}
const tokenBuf = Buffer.from(String(token));
const defaultTimeoutMs = process.argv[2] ? 120_000 : 600_000;
const timeoutMs = Number(
  process.env.OPENAI_PROXY_TIMEOUT_MS || defaultTimeoutMs,
);
const cooldownMs = Number(process.env.OPENAI_PROXY_COOLDOWN_MS || 60_000);
const maxBufferBytes = Number(
  process.env.OPENAI_PROXY_MAX_BUFFER_BYTES || 64 * 1024 * 1024,
);
const RETRYABLE_STATUSES = new Set([429, 502, 503, 504, 529]);
const AUTH_FAILOVER_STATUSES = new Set([401, 403]);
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
function sanitizeRequestId(value) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  return SAFE_ID_RE.test(trimmed) ? trimmed : '';
}

function buildAttemptOrder(startIndex = stickyIndex) {
  const now = Date.now();
  const targetModel = upstreams[startIndex].model;
  const ready = [];
  const cooling = [];
  for (let step = 0; step < upstreams.length; step++) {
    const idx = (startIndex + step) % upstreams.length;
    if (upstreams[idx].model !== targetModel) continue;
    if (upstreams[idx].cooldownUntil <= now) {
      ready.push(idx);
    } else {
      cooling.push(idx);
    }
  }
  if (ready.length > 0) {
    return ready;
  }
  cooling.sort(
    (a, b) => upstreams[a].cooldownUntil - upstreams[b].cooldownUntil,
  );
  return cooling.slice(0, 1);
}

function parseRetryAfterMs(headerValue) {
  if (typeof headerValue !== 'string') return cooldownMs;
  const trimmed = headerValue.trim();
  if (/^\d+(\.\d+)?$/.test(trimmed)) {
    const ms = Math.round(Number(trimmed) * 1000);
    if (Number.isFinite(ms) && ms > 0) {
      return Math.min(Math.max(ms, 1000), 120_000);
    }
  }
  return cooldownMs;
}

async function readRequestBody(req, limitBytes) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > limitBytes) {
      const err = new Error('request body exceeds proxy buffer limit');
      err.code = 'BODY_TOO_LARGE';
      throw err;
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks, total);
}

let requestSeq = 0;
const MAX_HEADERS_TIMEOUT_MS = 300_000;
const serverOptions = {};
if (perRequestSeed) {
  const configuredHeadersTimeout = Number(
    process.env.OPENAI_PROXY_HEADERS_TIMEOUT_MS || 10_000,
  );
  const configuredKeepAliveTimeout = Number(
    process.env.OPENAI_PROXY_KEEP_ALIVE_TIMEOUT_MS || 5_000,
  );
  if (
    Number.isFinite(configuredHeadersTimeout) &&
    configuredHeadersTimeout > 0
  ) {
    let clampedHeadersTimeout = configuredHeadersTimeout;
    if (clampedHeadersTimeout > MAX_HEADERS_TIMEOUT_MS) {
      console.error(
        `[openai-proxy] clamping OPENAI_PROXY_HEADERS_TIMEOUT_MS=${configuredHeadersTimeout} to ${MAX_HEADERS_TIMEOUT_MS}`,
      );
      clampedHeadersTimeout = MAX_HEADERS_TIMEOUT_MS;
    }
    serverOptions.headersTimeout = clampedHeadersTimeout;
    serverOptions.connectionsCheckingInterval = Math.min(
      30_000,
      Math.max(100, Math.floor(clampedHeadersTimeout / 2)),
    );
  }
  if (
    Number.isFinite(configuredKeepAliveTimeout) &&
    configuredKeepAliveTimeout > 0
  ) {
    const headerCap = serverOptions.headersTimeout || 10_000;
    serverOptions.keepAliveTimeout = Math.min(
      configuredKeepAliveTimeout,
      Math.max(1, headerCap - 1),
    );
  }
}
const server = http.createServer(serverOptions, async (req, res) => {
  const incoming = URL.parse(req.url || '/', 'http://127.0.0.1');
  if (!incoming || incoming.origin !== 'http://127.0.0.1') {
    res.writeHead(400).end();
    return;
  }
  if (req.method === 'GET' && incoming.pathname === '/__health') {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end(healthResponse);
    return;
  }
  let upstreamSuffix;
  if (req.method === 'POST') {
    if (chatOnly) {
      if (/^(\/[A-Za-z0-9._-]+)*\/chat\/completions$/.test(incoming.pathname)) {
        upstreamSuffix = '/chat/completions';
      }
    } else {
      upstreamSuffix = ALLOWED_ENDPOINTS.get(incoming.pathname);
    }
  }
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
  const baseHeaders = [];
  for (const name of ['accept', 'content-type']) {
    if (typeof req.headers[name] === 'string') {
      baseHeaders.push([name, req.headers[name]]);
    }
  }

  let clientClosed = false;
  let activeController = null;
  let activeTimer = null;
  res.on('close', () => {
    clientClosed = true;
    if (activeTimer) clearTimeout(activeTimer);
    activeController?.abort();
  });

  const needsBuffer =
    upstreams.length > 1 || upstreams.some((u) => Boolean(u.model));
  let bufferedBody = null;
  if (needsBuffer) {
    try {
      bufferedBody = await readRequestBody(req, maxBufferBytes);
    } catch (error) {
      if (error && error.code === 'BODY_TOO_LARGE') {
        res.writeHead(413).end();
        return;
      }
      if (!res.headersSent) res.writeHead(400);
      res.end();
      return;
    }
    if (clientClosed) return;
  }

  const reqSeed = perRequestSeed
    ? sanitizeSeed(req.headers['x-qwen-pool-seed'])
    : '';
  const seedTag = perRequestSeed && reqSeed ? ` seed=${reqSeed}` : '';
  const startIndex = resolveStartIndex(reqSeed);
  const order = upstreams.length > 1 ? buildAttemptOrder(startIndex) : [0];
  for (let attempt = 0; attempt < order.length; attempt++) {
    const idx = order[attempt];
    const slot = upstreams[idx];
    const hasNext = attempt + 1 < order.length;
    const nextSlot = hasNext ? upstreams[order[attempt + 1]] : null;
    const target = new URL(slot.origin);
    target.pathname = `${slot.basePath}${upstreamSuffix}`;
    const headers = new Headers(baseHeaders);
    headers.set('authorization', `Bearer ${slot.apiKey}`);
    if (upstreams.length === 1 && forwardPoolSeed) {
      headers.set('x-qwen-pool-seed', forwardPoolSeed);
    }

    const controller = new AbortController();
    activeController = controller;
    let timer = setTimeout(() => controller.abort(), timeoutMs);
    activeTimer = timer;
    try {
      const attemptBody =
        bufferedBody !== null
          ? rewriteModelInBody(bufferedBody, slot.model)
          : null;
      const fetchInit =
        attemptBody !== null
          ? {
              method: 'POST',
              headers,
              body: attemptBody,
              redirect: 'error',
              signal: controller.signal,
            }
          : {
              method: 'POST',
              headers,
              body: req,
              duplex: 'half',
              redirect: 'error',
              signal: controller.signal,
            };
      const upstream = await fetch(target, fetchInit);
      const requestId =
        sanitizeRequestId(upstream.headers.get('x-dashscope-request-id')) ||
        sanitizeRequestId(upstream.headers.get('x-request-id')) ||
        sanitizeRequestId(upstream.headers.get('request-id'));

      const isRetryable = RETRYABLE_STATUSES.has(upstream.status);
      const isAuthFailover = AUTH_FAILOVER_STATUSES.has(upstream.status);
      if (upstreams.length > 1 && (isRetryable || isAuthFailover)) {
        const cd = isAuthFailover
          ? cooldownMs * 5
          : parseRetryAfterMs(upstream.headers.get('retry-after'));
        slot.cooldownUntil = Date.now() + cd;
        if (hasNext && !clientClosed) {
          clearTimeout(timer);
          upstream.body?.cancel?.().catch(() => {});
          console.error(
            `[openai-proxy] req=${reqSeq} status=${upstream.status} request_id=${requestId || '-'}${seedTag} upstream=${slot.id} failover_to=${nextSlot.id} cooldown_ms=${cd}`,
          );
          continue;
        }
      }

      if (
        upstreams.length > 1 &&
        upstream.status >= 200 &&
        upstream.status < 300
      ) {
        if (perRequestSeed) {
          if (reqSeed) {
            if (
              !stickyBySeed.has(reqSeed) &&
              stickyBySeed.size >= STICKY_SEED_CAP
            ) {
              stickyBySeed.delete(stickyBySeed.keys().next().value);
            }
            stickyBySeed.set(reqSeed, idx);
          }
        } else {
          stickyIndex = idx;
        }
        slot.cooldownUntil = 0;
      }

      const upstreamTag = allUpstreams.length > 1 ? ` upstream=${slot.id}` : '';
      const modelTag = slot.model ? ` model=${slot.model}` : '';
      console.error(
        `[openai-proxy] req=${reqSeq} status=${upstream.status} request_id=${requestId || '-'}${seedTag}${upstreamTag}${modelTag}`,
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
      activeTimer = timer;
      let loggedResponseId = Boolean(requestId);
      let responseProbe = '';
      const body = Readable.fromWeb(upstream.body);
      body.on('data', (chunk) => {
        clearTimeout(timer);
        timer = setTimeout(() => controller.abort(), timeoutMs);
        activeTimer = timer;
        if (!loggedResponseId && responseProbe.length < 2048) {
          responseProbe += Buffer.from(chunk)
            .subarray(0, 2048 - responseProbe.length)
            .toString('utf8');
          const match = responseProbe.match(
            /"id"\s*:\s*"([A-Za-z0-9._-]{1,128})"/,
          );
          if (match) {
            loggedResponseId = true;
            console.error(
              `[openai-proxy] req=${reqSeq} response_id=${match[1]}`,
            );
          }
        }
      });
      body.on('end', () => clearTimeout(timer));
      body.on('error', () => res.destroy());
      body.pipe(res);
      return;
    } catch {
      clearTimeout(timer);
      if (upstreams.length > 1 && !clientClosed) {
        slot.cooldownUntil = Date.now() + cooldownMs;
        if (hasNext) {
          console.error(
            `[openai-proxy] req=${reqSeq} status=502 error=${controller.signal.aborted ? 'aborted' : 'upstream_failed'}${seedTag} upstream=${slot.id} failover_to=${nextSlot.id} cooldown_ms=${cooldownMs}`,
          );
          continue;
        }
      }
      const upstreamTag = allUpstreams.length > 1 ? ` upstream=${slot.id}` : '';
      console.error(
        `[openai-proxy] req=${reqSeq} status=502 error=${controller.signal.aborted ? 'aborted' : 'upstream_failed'}${seedTag}${upstreamTag}`,
      );
      if (!res.headersSent) res.writeHead(502);
      res.end();
      return;
    }
  }
});
const listenPort = Number(
  process.env.OPENAI_PROXY_PORT ?? (process.argv[2] ? 0 : 8080),
);
server.listen(listenPort, bindHost, () => {
  const primary = upstreams[stickyIndex];
  if (perRequestSeed) {
    console.error(
      `[openai-proxy] listening on ${bindHost}:${server.address().port} upstreams=${upstreams.length} (${upstreams.map((u) => u.id).join(',')}) per_request_seed=1`,
    );
  }
  if (modelFile && primary.model) {
    fs.writeFileSync(modelFile, primary.model, { mode: 0o600 });
  }
  if (infoFile) {
    const modelSuffix = primary.model ? ` model=${primary.model}` : '';
    const summary =
      allUpstreams.length > 1
        ? `pool:${primary.id}(${initialPoolIndex + 1}/${allUpstreams.length})@${primary.hostname}${modelSuffix}`
        : `${primary.hostname}${modelSuffix}`;
    fs.writeFileSync(infoFile, summary, { mode: 0o600 });
  }
  if (portFile) {
    const tmpPortFile = `${portFile}.tmp`;
    fs.writeFileSync(tmpPortFile, String(server.address().port), {
      mode: 0o600,
    });
    fs.renameSync(tmpPortFile, portFile);
  }
});
