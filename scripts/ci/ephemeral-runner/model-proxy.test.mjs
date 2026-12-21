import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { isPrivateIpv4, startSlotModelProxy } from './model-proxy.mjs';

async function startFakeUpstream(t, handler) {
  const seen = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString('utf8');
    seen.push({
      method: req.method,
      url: req.url,
      headers: req.headers,
      body,
    });
    await handler(req, res, body);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(
    () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  );
  const { port } = server.address();
  return { baseUrl: `http://127.0.0.1:${port}/compatible-mode/v1`, seen };
}

test('isPrivateIpv4 accepts loopback and RFC 1918 addresses and rejects public or wildcard hosts', () => {
  assert.equal(isPrivateIpv4('127.0.0.1'), true);
  assert.equal(isPrivateIpv4('10.0.0.1'), true);
  assert.equal(isPrivateIpv4('172.17.0.1'), true);
  assert.equal(isPrivateIpv4('172.31.255.254'), true);
  assert.equal(isPrivateIpv4('192.168.1.10'), true);
  assert.equal(isPrivateIpv4('0.0.0.0'), false);
  assert.equal(isPrivateIpv4('172.32.0.1'), false);
  assert.equal(isPrivateIpv4('8.8.8.8'), false);
  assert.equal(isPrivateIpv4('::1'), false);
});

test('slot model proxy enforces bearer token, endpoint allowlist, model allowlist, request cap, and revocation', async (t) => {
  const upstream = await startFakeUpstream(t, (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });

  const proxy = await startSlotModelProxy({
    bindHost: '127.0.0.1',
    upstreamBaseUrl: upstream.baseUrl,
    apiKey: 'real-upstream-secret',
    allowedModels: ['deepseek-v4.1-flash-1214'],
    maxRequests: 2,
    maxConcurrent: 2,
  });
  t.after(() => proxy.close());

  const health = await fetch(`${proxy.baseUrl}/__health`);
  assert.equal(health.status, 200);
  assert.equal(await health.text(), 'ok');

  // Disallowed path -> 403
  const forbiddenPath = await fetch(`${proxy.baseUrl}/v1/models`, {
    method: 'GET',
    headers: { authorization: `Bearer ${proxy.token}` },
  });
  assert.equal(forbiddenPath.status, 403);

  // Wrong token -> 401
  const wrongToken = await fetch(`${proxy.baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      authorization: 'Bearer wrong-token',
      'content-type': 'application/json',
    },
    body: JSON.stringify({ model: 'deepseek-v4.1-flash-1214' }),
  });
  assert.equal(wrongToken.status, 401);

  // Disallowed model -> 403 (consumes 1 request slot)
  const wrongModel = await fetch(`${proxy.baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${proxy.token}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ model: 'other-model' }),
  });
  assert.equal(wrongModel.status, 403);
  assert.equal(upstream.seen.length, 0);

  // Allowed model on /responses -> 200 and swaps bearer token for upstream key
  const ok = await fetch(`${proxy.baseUrl}/v1/responses`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${proxy.token}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ model: 'deepseek-v4.1-flash-1214', input: 'hi' }),
  });
  assert.equal(ok.status, 200);
  assert.equal(upstream.seen.length, 1);
  assert.equal(upstream.seen[0].url, '/compatible-mode/v1/responses');
  assert.equal(
    upstream.seen[0].headers.authorization,
    'Bearer real-upstream-secret',
  );

  // Third request hits maxRequests -> 429
  const capped = await fetch(`${proxy.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${proxy.token}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ model: 'deepseek-v4.1-flash-1214' }),
  });
  assert.equal(capped.status, 429);

  // Immediate revocation rejects further calls and health probes
  proxy.revoke();
  const afterRevoke = await fetch(`${proxy.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${proxy.token}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ model: 'deepseek-v4.1-flash-1214' }),
  });
  assert.equal(afterRevoke.status, 401);
  const deadHealth = await fetch(`${proxy.baseUrl}/__health`);
  assert.equal(deadHealth.status, 410);
});

test('slot model proxy enforces TTL expiry and concurrency cap', async (t) => {
  let releaseFirst;
  const firstEntered = new Promise((resolve) => {
    releaseFirst = resolve;
  });
  let unblockUpstream;
  const upstreamGate = new Promise((resolve) => {
    unblockUpstream = resolve;
  });
  const upstream = await startFakeUpstream(t, async (_req, res) => {
    releaseFirst();
    await upstreamGate;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{}');
  });

  let currentTime = 1_000_000;
  const proxy = await startSlotModelProxy({
    bindHost: '127.0.0.1',
    upstreamBaseUrl: upstream.baseUrl,
    apiKey: 'real-key',
    maxRequests: 10,
    maxConcurrent: 1,
    ttlSeconds: 60,
    now: () => currentTime,
  });
  t.after(() => proxy.close());

  const first = fetch(`${proxy.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${proxy.token}`,
      'content-type': 'application/json',
    },
    body: '{}',
  });
  await firstEntered;

  const second = await fetch(`${proxy.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${proxy.token}`,
      'content-type': 'application/json',
    },
    body: '{}',
  });
  assert.equal(second.status, 429);

  unblockUpstream();
  assert.equal((await first).status, 200);

  currentTime += 61_000;
  const expired = await fetch(`${proxy.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${proxy.token}`,
      'content-type': 'application/json',
    },
    body: '{}',
  });
  assert.equal(expired.status, 401);
});

test('slot model proxy streams SSE, rejects oversized bodies with 413, and aborts upstream on client disconnect', async (t) => {
  let upstreamAborted = false;
  const upstream = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: {"chunk":1}\n\n');
      if (body.includes('abort-me')) {
        // This branch never ends the response, so `res` closing early is the
        // teardown signal. `req`'s own 'close' is not: Node emits it once the
        // body has been read, so it fires with the proxy's abort removed too.
        res.on('close', () => {
          if (!res.writableEnded) upstreamAborted = true;
        });
        return;
      }
      setTimeout(() => {
        res.write('data: [DONE]\n\n');
        res.end();
      }, 20);
    });
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  t.after(
    () =>
      new Promise((resolve) => {
        upstream.closeAllConnections?.();
        upstream.close(() => resolve());
      }),
  );

  const proxy = await startSlotModelProxy({
    bindHost: '127.0.0.1',
    upstreamBaseUrl: `http://127.0.0.1:${upstream.address().port}/v1`,
    apiKey: 'real-key',
    maxBodyBytes: 1024,
    maxRequests: 10,
    maxConcurrent: 2,
  });
  t.after(() => proxy.close());

  const sseRes = await fetch(`${proxy.baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${proxy.token}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ stream: true }),
  });
  assert.equal(sseRes.status, 200);
  const sseText = await sseRes.text();
  assert.ok(sseText.includes('data: {"chunk":1}'));
  assert.ok(sseText.includes('data: [DONE]'));

  const bigRes = await fetch(`${proxy.baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${proxy.token}`,
      'content-type': 'application/json',
    },
    body: 'x'.repeat(2048),
  });
  assert.equal(bigRes.status, 413);

  const ac = new AbortController();
  const abortRes = await fetch(`${proxy.baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${proxy.token}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ prompt: 'abort-me' }),
    signal: ac.signal,
  });
  const reader = abortRes.body.getReader();
  await reader.read();
  ac.abort();
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(upstreamAborted, true);
});

test('slot model proxy close reports success only once teardown is confirmed', async (t) => {
  const upstream = await startFakeUpstream(t, (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  const proxy = await startSlotModelProxy({
    bindHost: '127.0.0.1',
    upstreamBaseUrl: upstream.baseUrl,
    apiKey: 'real-key',
  });
  t.after(() => proxy.close().catch(() => {}));

  // Two closes racing the same listener: the loser must not report a teardown
  // it never confirmed, or the manager drops the slot's handle and replenishes
  // while the listener may still be up.
  const results = await Promise.allSettled([proxy.close(), proxy.close()]);
  assert.equal(
    results.filter((result) => result.status === 'fulfilled').length,
    1,
  );
  const rejected = results.find((result) => result.status === 'rejected');
  assert.equal(rejected.reason.code, 'ERR_SERVER_NOT_RUNNING');

  // Once teardown is confirmed, close stays idempotent.
  await proxy.close();
});
