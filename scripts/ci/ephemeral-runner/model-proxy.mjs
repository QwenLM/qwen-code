import { randomBytes, timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import { Readable } from 'node:stream';

export const DEFAULT_MAX_REQUESTS = 400;
export const DEFAULT_MAX_CONCURRENT = 6;
export const DEFAULT_IDLE_TIMEOUT_MS = 240_000;
export const DEFAULT_MAX_BODY_BYTES = 8 * 1024 * 1024;

const ALLOWED_ENDPOINTS = new Map([
  ['/chat/completions', '/chat/completions'],
  ['/v1/chat/completions', '/chat/completions'],
  ['/responses', '/responses'],
  ['/v1/responses', '/responses'],
]);

const STRIPPED_REQUEST_HEADERS = new Set([
  'authorization',
  'connection',
  'content-length',
  'host',
  'keep-alive',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

const STRIPPED_RESPONSE_HEADERS = new Set([
  'connection',
  'content-encoding',
  'content-length',
  'transfer-encoding',
]);

export function isPrivateIpv4(host) {
  if (typeof host !== 'string') return false;
  if (host === '127.0.0.1') return true;
  if (!net.isIPv4(host)) return false;
  const octets = host.split('.').map(Number);
  if (octets[0] === 10) return true;
  if (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31) return true;
  if (octets[0] === 192 && octets[1] === 168) return true;
  return false;
}

function readBoundedBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        req.pause();
        const err = new Error('Request body exceeds limit');
        err.statusCode = 413;
        fail(err);
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    });
    req.on('error', fail);
    req.on('aborted', () => {
      const err = new Error('Client aborted request');
      err.statusCode = 499;
      fail(err);
    });
  });
}

export async function startSlotModelProxy(options) {
  const bindHost = String(options?.bindHost || '').trim();
  if (!isPrivateIpv4(bindHost)) {
    throw new Error(
      `Refused unsafe model proxy bindHost "${bindHost}" (127.0.0.1 or RFC 1918 IPv4 required)`,
    );
  }
  const clientHost = String(options?.clientHost || bindHost).trim();
  if (!clientHost || /\s/.test(clientHost)) {
    throw new Error('Invalid model proxy clientHost');
  }
  let upstreamBase;
  try {
    upstreamBase = new URL(options?.upstreamBaseUrl);
  } catch {
    throw new Error('Invalid model proxy upstreamBaseUrl');
  }
  if (
    (upstreamBase.protocol !== 'https:' && upstreamBase.protocol !== 'http:') ||
    upstreamBase.username ||
    upstreamBase.password
  ) {
    throw new Error('Invalid model proxy upstreamBaseUrl');
  }
  const apiKey = String(options?.apiKey || '').trim();
  if (!apiKey) {
    throw new Error('Model proxy upstream apiKey is required');
  }

  const token =
    typeof options?.token === 'string' && options.token.length > 0
      ? options.token
      : randomBytes(32).toString('hex');
  const tokenBuf = Buffer.from(token);
  const allowedModels =
    Array.isArray(options?.allowedModels) && options.allowedModels.length > 0
      ? new Set(options.allowedModels.map((m) => String(m)))
      : null;
  const maxRequests =
    options?.maxRequests === undefined
      ? DEFAULT_MAX_REQUESTS
      : Number(options.maxRequests);
  const maxConcurrent =
    options?.maxConcurrent === undefined
      ? DEFAULT_MAX_CONCURRENT
      : Number(options.maxConcurrent);
  const idleTimeoutMs =
    options?.idleTimeoutMs === undefined
      ? DEFAULT_IDLE_TIMEOUT_MS
      : Number(options.idleTimeoutMs);
  const maxBodyBytes =
    options?.maxBodyBytes === undefined
      ? DEFAULT_MAX_BODY_BYTES
      : Number(options.maxBodyBytes);
  const ttlSeconds =
    options?.ttlSeconds === undefined ? 0 : Number(options.ttlSeconds);

  if (!Number.isInteger(maxRequests) || maxRequests < 1) {
    throw new Error('Invalid model proxy maxRequests');
  }
  if (!Number.isInteger(maxConcurrent) || maxConcurrent < 1) {
    throw new Error('Invalid model proxy maxConcurrent');
  }
  if (!Number.isFinite(idleTimeoutMs) || idleTimeoutMs < 100) {
    throw new Error('Invalid model proxy idleTimeoutMs');
  }
  if (!Number.isInteger(maxBodyBytes) || maxBodyBytes < 1) {
    throw new Error('Invalid model proxy maxBodyBytes');
  }
  if (!Number.isFinite(ttlSeconds) || ttlSeconds < 0) {
    throw new Error('Invalid model proxy ttlSeconds');
  }

  const basePath = upstreamBase.pathname.replace(/\/+$/, '');
  const now = options?.now || Date.now;
  const fetchImpl = options?.fetchImpl || fetch;
  const expiresAt = ttlSeconds > 0 ? now() + ttlSeconds * 1000 : Infinity;

  let revoked = false;
  let totalRequests = 0;
  let activeRequests = 0;
  const activeControllers = new Set();

  function bearerMatches(header) {
    if (typeof header !== 'string' || !header.startsWith('Bearer ')) {
      return false;
    }
    const presented = Buffer.from(header.slice('Bearer '.length));
    return (
      presented.length === tokenBuf.length &&
      presented.length > 0 &&
      timingSafeEqual(presented, tokenBuf)
    );
  }

  const server = http.createServer(async (req, res) => {
    const incoming = URL.parse(req.url || '/', 'http://127.0.0.1');
    if (!incoming || incoming.origin !== 'http://127.0.0.1') {
      res.writeHead(400).end();
      return;
    }
    if (req.method === 'GET' && incoming.pathname === '/__health') {
      if (revoked || now() >= expiresAt) {
        res.writeHead(410, { 'content-type': 'text/plain' }).end('revoked');
        return;
      }
      res.writeHead(200, { 'content-type': 'text/plain' }).end('ok');
      return;
    }

    const upstreamSuffix =
      req.method === 'POST'
        ? ALLOWED_ENDPOINTS.get(incoming.pathname)
        : undefined;
    if (!upstreamSuffix) {
      res.writeHead(403, { 'content-type': 'text/plain' }).end('forbidden\n');
      return;
    }

    if (
      revoked ||
      now() >= expiresAt ||
      !bearerMatches(req.headers.authorization)
    ) {
      res
        .writeHead(401, { 'content-type': 'text/plain' })
        .end('unauthorized\n');
      return;
    }

    if (activeRequests >= maxConcurrent || totalRequests >= maxRequests) {
      res
        .writeHead(429, { 'content-type': 'text/plain' })
        .end('rate limited\n');
      return;
    }

    activeRequests += 1;
    totalRequests += 1;

    const controller = new AbortController();
    activeControllers.add(controller);
    let timer;
    const armTimer = () => {
      clearTimeout(timer);
      timer = setTimeout(() => controller.abort(), idleTimeoutMs);
    };

    try {
      const bodyBuffer = await readBoundedBody(req, maxBodyBytes);
      if (allowedModels) {
        let parsed;
        try {
          parsed = JSON.parse(bodyBuffer.toString('utf8'));
        } catch {
          res
            .writeHead(400, { 'content-type': 'text/plain' })
            .end('invalid json\n');
          return;
        }
        if (
          typeof parsed?.model !== 'string' ||
          !allowedModels.has(parsed.model)
        ) {
          res
            .writeHead(403, { 'content-type': 'text/plain' })
            .end('model not allowed\n');
          return;
        }
      }

      if (revoked || now() >= expiresAt) {
        res
          .writeHead(401, { 'content-type': 'text/plain' })
          .end('unauthorized\n');
        return;
      }

      const target = new URL(upstreamBase.origin);
      target.pathname = `${basePath}${upstreamSuffix}`;

      const headers = new Headers();
      for (const [name, value] of Object.entries(req.headers)) {
        const lower = name.toLowerCase();
        if (STRIPPED_REQUEST_HEADERS.has(lower) || typeof value !== 'string') {
          continue;
        }
        if (lower === 'accept' || lower === 'content-type') {
          headers.set(lower, value);
        }
      }
      headers.set('authorization', `Bearer ${apiKey}`);

      armTimer();
      res.on('close', () => {
        clearTimeout(timer);
        controller.abort();
      });

      const upstream = await fetchImpl(target, {
        method: 'POST',
        headers,
        body: bodyBuffer,
        redirect: 'error',
        signal: controller.signal,
      });

      const responseHeaders = {};
      for (const [key, value] of upstream.headers) {
        if (!STRIPPED_RESPONSE_HEADERS.has(key.toLowerCase())) {
          responseHeaders[key] = value;
        }
      }
      res.writeHead(upstream.status, responseHeaders);
      if (!upstream.body) {
        res.end();
        return;
      }

      armTimer();
      const bodyStream = Readable.fromWeb(upstream.body);
      await new Promise((resolveStream) => {
        bodyStream.on('data', () => armTimer());
        bodyStream.on('end', resolveStream);
        bodyStream.on('error', () => {
          res.destroy();
          resolveStream();
        });
        res.on('close', resolveStream);
        bodyStream.pipe(res);
      });
    } catch (error) {
      if (!res.headersSent) {
        if (error?.statusCode === 413) {
          res
            .writeHead(413, {
              connection: 'close',
              'content-type': 'text/plain',
            })
            .end('payload too large\n');
        } else {
          res.writeHead(502, { 'content-type': 'text/plain' }).end();
        }
      } else {
        res.destroy();
      }
    } finally {
      clearTimeout(timer);
      activeControllers.delete(controller);
      activeRequests -= 1;
    }
  });

  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, bindHost, () => {
      server.removeListener('error', rejectListen);
      resolveListen();
    });
  });

  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  if (!port) {
    server.close();
    throw new Error('Model proxy failed to bind an ephemeral port');
  }

  let closed = false;
  const revoke = () => {
    revoked = true;
    for (const controller of activeControllers) {
      controller.abort();
    }
  };
  const close = async () => {
    revoke();
    if (closed) return;
    server.closeAllConnections?.();
    await new Promise((resolveClose, rejectClose) => {
      server.close((err) => (err ? rejectClose(err) : resolveClose()));
    });
    // Only after teardown is confirmed: the manager keeps the slot's proxy
    // handle until close() resolves, so latching this early would let a
    // failed teardown be reported as done and the slot be replenished.
    closed = true;
  };

  return {
    port,
    bindHost,
    clientHost,
    baseUrl: `http://${clientHost}:${port}`,
    token,
    revoke,
    close,
    stats: () => ({
      revoked,
      totalRequests,
      activeRequests,
    }),
  };
}
