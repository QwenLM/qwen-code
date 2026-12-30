import { createServer, request } from 'node:http';

const targets = (
  process.env.EXAMPLE_PROVIDER_TARGETS ??
  process.env.EXAMPLE_PROVIDER_URL ??
  'http://external-worker:43192'
)
  .split(',')
  .map((entry) => entry.trim())
  .filter(Boolean)
  .map((entry) => new URL(entry));

const assignments = new Map();
let nextIndex = 0;

function readBody(incoming) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let bytes = 0;
    incoming.on('data', (chunk) => {
      bytes += chunk.length;
      if (bytes > 128 * 1024) {
        reject(new Error('Request is too large.'));
        incoming.destroy();
        return;
      }
      chunks.push(chunk);
    });
    incoming.on('end', () => resolve(Buffer.concat(chunks)));
    incoming.on('error', reject);
  });
}

function forward(target, method, path, headers, body, outgoing) {
  const upstreamHeaders = { ...headers, host: target.host };
  if (body) {
    upstreamHeaders['content-length'] = String(body.length);
  }
  const upstream = request(
    target,
    {
      method,
      path,
      headers: upstreamHeaders,
      timeout: 120_000,
    },
    (response) => {
      outgoing.writeHead(response.statusCode ?? 502, response.headers);
      response.pipe(outgoing);
    },
  );
  upstream.once('timeout', () =>
    upstream.destroy(new Error('External provider timed out.')),
  );
  upstream.once('error', () => {
    if (outgoing.headersSent) {
      outgoing.destroy();
    } else {
      outgoing.writeHead(502, { 'content-type': 'application/json' });
      outgoing.end('{"error":"external_provider_unavailable"}');
    }
  });
  upstream.end(body);
}

createServer(async (incoming, outgoing) => {
  try {
    if (incoming.method === 'GET' && incoming.url === '/health') {
      const checks = await Promise.all(
        targets.map((target) =>
          fetch(new URL('/health', target), {
            signal: AbortSignal.timeout(5_000),
          }),
        ),
      );
      const ok = checks.every((response) => response.status === 200);
      outgoing.writeHead(ok ? 200 : 503, {
        'content-type': 'application/json',
      });
      outgoing.end(JSON.stringify({ status: ok ? 'ok' : 'unavailable' }));
      return;
    }
    if (incoming.method === 'GET' && incoming.url === '/example/v1/workers') {
      const replies = await Promise.all(
        targets.map(async (target) => {
          const response = await fetch(new URL('/example/v1/workers', target), {
            signal: AbortSignal.timeout(5_000),
          });
          if (response.status !== 200) {
            throw new Error(`Worker inventory failed: ${response.status}`);
          }
          return response.json();
        }),
      );
      const body = JSON.stringify({
        workers: replies.flatMap((reply) => reply.workers ?? []),
      });
      outgoing.writeHead(200, { 'content-type': 'application/json' });
      outgoing.end(body);
      return;
    }
    if (targets.length === 1) {
      const body = await readBody(incoming);
      forward(
        targets[0],
        incoming.method,
        incoming.url,
        incoming.headers,
        body,
        outgoing,
      );
      return;
    }
    const body = await readBody(incoming);
    let target = targets[0];
    if (
      incoming.method === 'POST' &&
      ['/provision', '/observe', '/reattach'].includes(incoming.url)
    ) {
      const parsed = JSON.parse(body.toString('utf8'));
      const id = parsed?.provisionRequestId;
      if (typeof id === 'string' && id.length > 0) {
        if (!assignments.has(id) && incoming.url === '/provision') {
          if (nextIndex >= targets.length) {
            outgoing.writeHead(503, { 'content-type': 'application/json' });
            outgoing.end('{"error":"no_available_worker_slot"}');
            return;
          }
          assignments.set(id, targets[nextIndex]);
          nextIndex += 1;
        }
        target = assignments.get(id) ?? targets[0];
      }
    }
    forward(
      target,
      incoming.method,
      incoming.url,
      incoming.headers,
      body,
      outgoing,
    );
  } catch {
    if (!outgoing.headersSent) {
      outgoing.writeHead(502, { 'content-type': 'application/json' });
      outgoing.end('{"error":"external_provider_unavailable"}');
    }
  }
}).listen(43191, '0.0.0.0');

console.log(
  `Example external provider proxy forwarding to ${targets.map((target) => target.origin).join(', ')}`,
);
