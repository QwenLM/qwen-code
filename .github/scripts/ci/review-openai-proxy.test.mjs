import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const proxy = fileURLToPath(
  new URL('./review-openai-proxy.cjs', import.meta.url),
);
const proxyWrapper = fileURLToPath(
  new URL('./run-with-openai-proxy.sh', import.meta.url),
);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Boot the proxy against `upstream`; resolves to its loopback port. */
async function startProxy(upstream, timeoutMs) {
  const dir = mkdtempSync(join(tmpdir(), 'review-openai-proxy-'));
  const portFile = join(dir, 'port');
  const keyFile = join(dir, 'key');
  writeFileSync(keyFile, 'file-upstream-key');
  const child = spawn(process.execPath, [proxy], {
    env: {
      ...process.env,
      NO_PROXY: '127.0.0.1,localhost',
      no_proxy: '127.0.0.1,localhost',
      HTTPS_PROXY: '',
      HTTP_PROXY: '',
      https_proxy: '',
      http_proxy: '',
      PATH: process.env.PATH,
      PROXY_TOKEN: 'short-run-token',
      UPSTREAM_API_KEY_FILE: keyFile,
      UPSTREAM_BASE_URL: `http://127.0.0.1:${upstream.address().port}/v1`,
      OPENAI_PROXY_PORT: '0',
      OPENAI_PROXY_PORT_FILE: portFile,
      OPENAI_PROXY_TIMEOUT_MS: String(timeoutMs),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stderr.on('data', (data) => console.error(String(data)));
  for (
    let attempt = 0;
    attempt < 100 && !statSync(portFile, { throwIfNoEntry: false });
    attempt++
  ) {
    await sleep(20);
  }
  return {
    dir,
    child,
    port: Number(readFileSync(portFile, 'utf8')),
    stop: async () => {
      child.kill();
      if (child.exitCode === null) await once(child, 'exit');
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('moves the model key behind the bearer and path boundary', async () => {
  let proxied;
  let upstream;
  try {
    const requests = [];
    upstream = createServer(async (req, res) => {
      let body = '';
      for await (const chunk of req) body += chunk;
      if (body === '{"stall":true}') {
        res.writeHead(200);
        res.flushHeaders();
        return;
      }
      requests.push({
        url: req.url,
        authorization: req.headers.authorization,
        customHeader: req.headers['x-test-header'],
      });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    });
    upstream.listen(0, '127.0.0.1');
    await once(upstream, 'listening');
    proxied = await startProxy(upstream, 250);
    const { port } = proxied;
    assert.ok(port > 0);
    assert.equal(statSync(join(proxied.dir, 'port')).mode & 0o077, 0);
    const request = (path, token, body = false) =>
      fetch(`http://127.0.0.1:${port}${path}`, {
        method: body ? 'POST' : 'GET',
        headers: {
          authorization: `Bearer ${token}`,
          'x-test-header': 'client',
        },
        body: body ? '{}' : undefined,
      });
    assert.equal(
      (await request('/v1/chat/completions', 'wrong', true)).status,
      401,
    );
    // Same length as the fixture token, so the length gate admits it and
    // only the timing-safe content comparison can reject it (R3-4).
    assert.equal(
      (await request('/v1/chat/completions', 'short-run-tokeN', true)).status,
      401,
    );
    // The fork lane exports a bare origin, so this is the production path.
    assert.equal(
      (await request('/chat/completions', 'short-run-token', true)).status,
      200,
    );
    assert.equal(
      (await request('/v1/other', 'short-run-token', true)).status,
      403,
    );
    assert.equal((await request('/__health', '')).status, 200);
    assert.equal(
      (await request('/v1/chat/completions', 'short-run-token', true)).status,
      200,
    );
    assert.equal((await request('/v1/responses', 'wrong', true)).status, 401);
    assert.equal(
      (await request('/v1/responses', 'short-run-token', false)).status,
      403,
    );
    assert.equal(
      (await request('/v1/responses/resp_123', 'short-run-token', true)).status,
      403,
    );
    assert.equal(
      (await request('/responses', 'short-run-token', true)).status,
      200,
    );
    assert.equal(
      (await request('/v1/responses', 'short-run-token', true)).status,
      200,
    );
    // The proxy's own budget must be what rejects this, not the client's
    // signal: the caller's abort is far longer than OPENAI_PROXY_TIMEOUT_MS
    // (R3-6).
    for (const stallPath of ['/v1/chat/completions', '/v1/responses']) {
      const started = Date.now();
      await assert.rejects(
        fetch(`http://127.0.0.1:${port}${stallPath}`, {
          method: 'POST',
          headers: { authorization: 'Bearer short-run-token' },
          body: '{"stall":true}',
          signal: AbortSignal.timeout(20_000),
        }),
      );
      assert.ok(Date.now() - started < 5_000);
    }
    assert.deepEqual(requests, [
      {
        url: '/v1/chat/completions',
        authorization: 'Bearer file-upstream-key',
        customHeader: undefined,
      },
      {
        url: '/v1/chat/completions',
        authorization: 'Bearer file-upstream-key',
        customHeader: undefined,
      },
      {
        url: '/v1/responses',
        authorization: 'Bearer file-upstream-key',
        customHeader: undefined,
      },
      {
        url: '/v1/responses',
        authorization: 'Bearer file-upstream-key',
        customHeader: undefined,
      },
    ]);
  } finally {
    await proxied?.stop();
    upstream?.close();
  }
});

test('aborts the upstream when the client drops before its headers', async () => {
  for (const requestPath of ['/v1/chat/completions', '/v1/responses']) {
    let proxied;
    let upstream;
    try {
      let upstreamGone;
      const gone = new Promise((resolve) => {
        upstreamGone = resolve;
      });
      upstream = createServer(async (req, res) => {
        for await (const chunk of req) {
          // Drain the body so the disconnect is observable on the response.
          void chunk;
        }
        req.socket.on('close', upstreamGone);
        res.socket?.on('close', upstreamGone);
        // Headers never arrive inside the test's window. Unref'd: an armed
        // timer keeps the process alive to its 10 s deadline after the test
        // ends, and this file runs in both helper lanes.
        setTimeout(() => res.end('{}'), 10_000).unref();
      });
      upstream.listen(0, '127.0.0.1');
      await once(upstream, 'listening');
      proxied = await startProxy(upstream, 600_000);
      const body = '{}';
      const socket = connect(proxied.port, '127.0.0.1');
      await once(socket, 'connect');
      socket.write(
        `POST ${requestPath} HTTP/1.1\r\n` +
          'host: 127.0.0.1\r\n' +
          'authorization: Bearer short-run-token\r\n' +
          'content-type: application/json\r\n' +
          `content-length: ${body.length}\r\n\r\n${body}`,
      );
      await sleep(300);
      socket.destroy();
      const outcome = await Promise.race([
        gone.then(() => 'closed'),
        sleep(3_000).then(() => 'open'),
      ]);
      assert.equal(outcome, 'closed', `expected abort for ${requestPath}`);
    } finally {
      await proxied?.stop();
      upstream?.close();
    }
  }
});

test('refuses wildcard, public and IPv6 OPENAI_PROXY_BIND_HOST values', () => {
  // `::1` is refused because run-with-openai-proxy.sh interpolates the bind
  // host unbracketed into http:// URLs; 172.15/172.32 pin both edges of the
  // 172.16/12 range the acceptance table below asserts on.
  for (const unsafeHost of [
    '0.0.0.0',
    '::',
    '::1',
    '8.8.8.8',
    'example.com',
    '172.15.255.254',
    '172.32.0.1',
  ]) {
    const result = spawnSync(process.execPath, [proxy], {
      encoding: 'utf8',
      // Without a timeout a proxy that wrongly accepts the host binds and
      // stays up, so this assertion blocks until the CI job timeout.
      timeout: 5_000,
      env: {
        ...process.env,
        PROXY_TOKEN: 'short-run-token',
        UPSTREAM_API_KEY: 'real-secret',
        UPSTREAM_BASE_URL: 'http://127.0.0.1:1/v1',
        OPENAI_PROXY_BIND_HOST: unsafeHost,
        OPENAI_PROXY_PORT: '0',
      },
    });
    assert.notEqual(
      result.status,
      0,
      `expected bind host ${unsafeHost} to be rejected`,
    );
    assert.match(result.stderr, /refused unsafe bind host/);
  }
});

test('accepts RFC 1918 OPENAI_PROXY_BIND_HOST values', () => {
  // Only the allowlist decision is observable here: these addresses are not
  // local to the test host, so the proxy is refused by the kernel afterwards.
  for (const privateHost of [
    '10.255.255.254',
    '172.16.255.254',
    '172.31.255.254',
    '192.168.255.254',
  ]) {
    const result = spawnSync(process.execPath, [proxy], {
      encoding: 'utf8',
      timeout: 5_000,
      env: {
        ...process.env,
        PROXY_TOKEN: 'short-run-token',
        UPSTREAM_API_KEY: 'real-secret',
        UPSTREAM_BASE_URL: 'http://127.0.0.1:1/v1',
        OPENAI_PROXY_BIND_HOST: privateHost,
        OPENAI_PROXY_PORT: '0',
      },
    });
    assert.doesNotMatch(
      result.stderr,
      /refused unsafe bind host/,
      `expected bind host ${privateHost} to pass the allowlist`,
    );
  }
});

test('run-with-openai-proxy.sh strips upstream secrets and proxies child calls', async () => {
  const requests = [];
  const upstream = createServer(async (req, res) => {
    for await (const chunk of req) void chunk;
    requests.push({
      url: req.url,
      authorization: req.headers.authorization,
    });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"ok":true}');
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  // Dedicated TMPDIR so the child can inspect the wrapper's state dir without
  // racing other runs.
  const stateRoot = mkdtempSync(join(tmpdir(), 'proxy-state-'));
  try {
    const childScript = [
      'const assert = require("node:assert/strict");',
      'const { existsSync, readdirSync } = require("node:fs");',
      'const { join } = require("node:path");',
      'assert.equal(process.env.UPSTREAM_OPENAI_API_KEY, undefined);',
      'assert.equal(process.env.UPSTREAM_OPENAI_BASE_URL, undefined);',
      'const stateDirs = readdirSync(process.env.TMPDIR).filter((n) =>',
      '  n.startsWith("qwen-openai-proxy."));',
      'assert.equal(stateDirs.length, 1, "expected one wrapper state dir");',
      'assert.equal(existsSync(join(process.env.TMPDIR, stateDirs[0], "key")), false,',
      '  "the upstream key file must be gone before the child runs");',
      'assert.notEqual(process.env.OPENAI_API_KEY, "real-upstream-secret");',
      'assert.ok(process.env.OPENAI_API_KEY && process.env.OPENAI_API_KEY.length >= 32);',
      'assert.match(process.env.OPENAI_BASE_URL, /^http:\\/\\/127\\.0\\.0\\.1:\\d+$/);',
      '(async () => {',
      '  const res = await fetch(`${process.env.OPENAI_BASE_URL}/v1/chat/completions`, {',
      '    method: "POST",',
      '    headers: {',
      '      authorization: `Bearer ${process.env.OPENAI_API_KEY}`,',
      '      "content-type": "application/json",',
      '    },',
      '    body: "{}",',
      '  });',
      '  assert.equal(res.status, 200);',
      '})().catch((err) => { console.error(err); process.exit(1); });',
    ].join('\n');

    const child = spawn(
      'bash',
      [proxyWrapper, process.execPath, '-e', childScript],
      {
        env: {
          ...process.env,
          NO_PROXY: '127.0.0.1,localhost',
          no_proxy: '127.0.0.1,localhost',
          HTTPS_PROXY: '',
          HTTP_PROXY: '',
          https_proxy: '',
          http_proxy: '',
          TMPDIR: stateRoot,
          OPENAI_PROXY_SCRIPT: proxy,
          OPENAI_PROXY_MODE: 'loopback',
          UPSTREAM_OPENAI_API_KEY: 'real-upstream-secret',
          UPSTREAM_OPENAI_BASE_URL: `http://127.0.0.1:${upstream.address().port}/v1`,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk);
    });
    const [status] = await once(child, 'close');
    assert.equal(status, 0, stderr || stdout);
    assert.deepEqual(requests, [
      {
        url: '/v1/chat/completions',
        authorization: 'Bearer real-upstream-secret',
      },
    ]);
  } finally {
    upstream.close();
    rmSync(stateRoot, { recursive: true, force: true });
  }
});

test('run-with-openai-proxy.sh fails closed when the health check is not ok', () => {
  const dir = mkdtempSync(join(tmpdir(), 'proxy-unhealthy-'));
  try {
    // Stands in for a proxy that publishes a port but never serves /__health
    // as `ok`, so the wrapper must refuse to run the child.
    const stubProxy = join(dir, 'stub-proxy.cjs');
    writeFileSync(
      stubProxy,
      'require("node:fs").writeFileSync(process.env.OPENAI_PROXY_PORT_FILE, "1");\n',
    );
    const marker = join(dir, 'child-ran');
    const childScript = join(dir, 'child.cjs');
    writeFileSync(
      childScript,
      `require("node:fs").writeFileSync(${JSON.stringify(marker)}, 'ran');\n`,
    );
    const result = spawnSync(
      'bash',
      [proxyWrapper, process.execPath, childScript],
      {
        encoding: 'utf8',
        timeout: 30_000,
        env: {
          ...process.env,
          TMPDIR: dir,
          OPENAI_PROXY_SCRIPT: stubProxy,
          OPENAI_PROXY_MODE: 'loopback',
          UPSTREAM_OPENAI_API_KEY: 'real-upstream-secret',
          UPSTREAM_OPENAI_BASE_URL: 'http://127.0.0.1:1/v1',
        },
      },
    );
    assert.notEqual(result.status, 0, result.stdout);
    assert.match(result.stderr, /health check failed/);
    assert.equal(
      existsSync(marker),
      false,
      'the child must not run when the health check fails',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * PATH stub for `docker network inspect bridge`, echoing `gateway`. Returns the
 * PATH to hand the wrapper.
 */
function writeDockerStub(root, gateway) {
  const binDir = join(root, 'bin');
  mkdirSync(binDir, { recursive: true });
  const stub = join(binDir, 'docker');
  writeFileSync(stub, `#!/bin/sh\nprintf '%s\\n' '${gateway}'\n`);
  chmodSync(stub, 0o755);
  return `${binDir}:${process.env.PATH}`;
}

test('run-with-openai-proxy.sh binds the discovered docker-bridge gateway', async () => {
  const requests = [];
  const upstream = createServer(async (req, res) => {
    for await (const chunk of req) void chunk;
    requests.push({
      url: req.url,
      authorization: req.headers.authorization,
    });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"ok":true}');
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const stateRoot = mkdtempSync(join(tmpdir(), 'proxy-bridge-'));
  try {
    // The stub reports loopback as the bridge gateway so this host can reach
    // the address the wrapper discovers, health-checks and binds.
    const stubPath = writeDockerStub(stateRoot, '127.0.0.1');
    const childScript = [
      'const assert = require("node:assert/strict");',
      // host.docker.internal does not resolve outside a container, so the
      // request reuses the port the wrapper published over loopback.
      'assert.match(process.env.OPENAI_BASE_URL, /^http:\\/\\/host\\.docker\\.internal:\\d+$/);',
      'const port = process.env.OPENAI_BASE_URL.split(":")[2];',
      '(async () => {',
      '  const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {',
      '    method: "POST",',
      '    headers: {',
      '      authorization: `Bearer ${process.env.OPENAI_API_KEY}`,',
      '      "content-type": "application/json",',
      '    },',
      '    body: "{}",',
      '  });',
      '  assert.equal(res.status, 200);',
      '})().catch((err) => { console.error(err); process.exit(1); });',
    ].join('\n');

    const child = spawn(
      'bash',
      [proxyWrapper, process.execPath, '-e', childScript],
      {
        env: {
          ...process.env,
          PATH: stubPath,
          NO_PROXY: '127.0.0.1,localhost',
          no_proxy: '127.0.0.1,localhost',
          HTTPS_PROXY: '',
          HTTP_PROXY: '',
          https_proxy: '',
          http_proxy: '',
          TMPDIR: stateRoot,
          OPENAI_PROXY_SCRIPT: proxy,
          OPENAI_PROXY_MODE: 'docker-bridge',
          UPSTREAM_OPENAI_API_KEY: 'real-upstream-secret',
          UPSTREAM_OPENAI_BASE_URL: `http://127.0.0.1:${upstream.address().port}/v1`,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk);
    });
    const [status] = await once(child, 'close');
    assert.equal(status, 0, stderr || stdout);
    assert.deepEqual(requests, [
      {
        url: '/v1/chat/completions',
        authorization: 'Bearer real-upstream-secret',
      },
    ]);
  } finally {
    upstream.close();
    rmSync(stateRoot, { recursive: true, force: true });
  }
});

test('run-with-openai-proxy.sh fails closed when the bridge gateway is empty', () => {
  const dir = mkdtempSync(join(tmpdir(), 'proxy-nogw-'));
  try {
    const stubPath = writeDockerStub(dir, '');
    const marker = join(dir, 'child-ran');
    const childScript = join(dir, 'child.cjs');
    writeFileSync(
      childScript,
      `require("node:fs").writeFileSync(${JSON.stringify(marker)}, 'ran');\n`,
    );
    const result = spawnSync(
      'bash',
      [proxyWrapper, process.execPath, childScript],
      {
        encoding: 'utf8',
        timeout: 30_000,
        env: {
          ...process.env,
          PATH: stubPath,
          TMPDIR: dir,
          OPENAI_PROXY_MODE: 'docker-bridge',
          UPSTREAM_OPENAI_API_KEY: 'real-upstream-secret',
          UPSTREAM_OPENAI_BASE_URL: 'http://127.0.0.1:1/v1',
        },
      },
    );
    assert.notEqual(result.status, 0, result.stdout);
    assert.match(result.stderr, /Could not determine Docker bridge gateway IP/);
    assert.equal(
      existsSync(marker),
      false,
      'the child must not run without a bridge gateway',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('falls back to native NODE_USE_ENV_PROXY when bundled undici is absent', async (t) => {
  if (!process.allowedNodeEnvironmentFlags.has('--use-env-proxy')) {
    t.skip('Node version does not support --use-env-proxy');
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), 'review-openai-proxy-env-'));
  const portFile = join(dir, 'port');
  const keyFile = join(dir, 'key');
  writeFileSync(keyFile, 'file-upstream-key');
  const proxyHits = [];
  const upstreamHits = [];
  const upstream = createServer((req, res) => {
    upstreamHits.push({
      method: req.method,
      url: req.url,
      authorization: req.headers.authorization,
    });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"ok":true}');
  });
  const forwardProxy = createServer((req, res) => {
    proxyHits.push(`HTTP ${req.method} ${req.url}`);
    upstreamHits.push({
      method: req.method,
      url: new URL(req.url).pathname,
      authorization: req.headers.authorization,
    });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"ok":true}');
  });
  let child;
  try {
    upstream.listen(0, '127.0.0.1');
    await once(upstream, 'listening');
    const upstreamPort = upstream.address().port;
    forwardProxy.on('connect', (req, clientSocket, head) => {
      proxyHits.push(`CONNECT ${req.url}`);
      const target = connect(upstreamPort, '127.0.0.1', () => {
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length > 0) target.write(head);
        target.pipe(clientSocket);
        clientSocket.pipe(target);
      });
      target.on('error', () => clientSocket.destroy());
      clientSocket.on('error', () => target.destroy());
    });
    forwardProxy.listen(0, '127.0.0.1');
    await once(forwardProxy, 'listening');
    const forwardPort = forwardProxy.address().port;
    const childEnv = {
      ...process.env,
      HTTP_PROXY: `http://127.0.0.1:${forwardPort}`,
      NO_PROXY: '127.0.0.1,localhost',
      no_proxy: '127.0.0.1,localhost',
      NODE_USE_ENV_PROXY: '1',
      UNDICI_MODULE: join(dir, 'missing-undici'),
      PROXY_TOKEN: 'short-run-token',
      UPSTREAM_API_KEY_FILE: keyFile,
      UPSTREAM_BASE_URL: 'http://upstream.invalid/v1',
      OPENAI_PROXY_PORT: '0',
      OPENAI_PROXY_PORT_FILE: portFile,
    };
    delete childEnv.http_proxy;
    delete childEnv.https_proxy;
    delete childEnv.HTTPS_PROXY;
    delete childEnv.all_proxy;
    delete childEnv.ALL_PROXY;
    child = spawn(process.execPath, [proxy], {
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    for (
      let attempt = 0;
      attempt < 100 && !statSync(portFile, { throwIfNoEntry: false });
      attempt++
    ) {
      await sleep(20);
    }
    const port = Number(readFileSync(portFile, 'utf8'));
    assert.ok(port > 0);
    const health = await fetch(`http://127.0.0.1:${port}/__health`);
    assert.equal(health.status, 200);
    assert.equal(await health.text(), 'ok');
    const upstreamRes = await fetch(
      `http://127.0.0.1:${port}/chat/completions`,
      {
        method: 'POST',
        headers: {
          authorization: 'Bearer short-run-token',
          'content-type': 'application/json',
        },
        body: '{}',
      },
    );
    assert.equal(upstreamRes.status, 200);
    assert.equal(await upstreamRes.text(), '{"ok":true}');
    assert.equal(proxyHits.length, 1);
    assert.match(proxyHits[0], /upstream\.invalid/);
    assert.deepEqual(upstreamHits, [
      {
        method: 'POST',
        url: '/v1/chat/completions',
        authorization: 'Bearer file-upstream-key',
      },
    ]);
  } finally {
    child?.kill();
    if (child && child.exitCode === null) await once(child, 'exit');
    forwardProxy.close();
    upstream.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('run-with-openai-proxy.sh enables NODE_USE_ENV_PROXY for egress when bundled undici is absent', async (t) => {
  if (!process.allowedNodeEnvironmentFlags.has('--use-env-proxy')) {
    t.skip('Node version does not support --use-env-proxy');
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), 'proxy-wrapper-env-proxy-'));
  const proxyHits = [];
  const upstreamHits = [];
  const upstream = createServer((req, res) => {
    upstreamHits.push({
      method: req.method,
      url: req.url,
      authorization: req.headers.authorization,
    });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"via":"env-proxy"}');
  });
  const forwardProxy = createServer((req, res) => {
    proxyHits.push(`HTTP ${req.method} ${req.url}`);
    upstreamHits.push({
      method: req.method,
      url: new URL(req.url).pathname,
      authorization: req.headers.authorization,
    });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"via":"env-proxy"}');
  });
  try {
    upstream.listen(0, '127.0.0.1');
    await once(upstream, 'listening');
    const upstreamPort = upstream.address().port;
    forwardProxy.on('connect', (req, clientSocket, head) => {
      proxyHits.push(`CONNECT ${req.url}`);
      const target = connect(upstreamPort, '127.0.0.1', () => {
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length > 0) target.write(head);
        target.pipe(clientSocket);
        clientSocket.pipe(target);
      });
      target.on('error', () => clientSocket.destroy());
      clientSocket.on('error', () => target.destroy());
    });
    forwardProxy.listen(0, '127.0.0.1');
    await once(forwardProxy, 'listening');
    const forwardPort = forwardProxy.address().port;

    const childScript = join(dir, 'child.cjs');
    const outFile = join(dir, 'out.json');
    writeFileSync(
      childScript,
      `const fs = require("node:fs");
(async () => {
  const res = await fetch(process.env.OPENAI_BASE_URL + "/chat/completions", {
    method: "POST",
    headers: {
      authorization: "Bearer " + process.env.OPENAI_API_KEY,
      "content-type": "application/json",
    },
    body: "{}",
  });
  fs.writeFileSync(${JSON.stringify(outFile)}, JSON.stringify({
    status: res.status,
    body: await res.text(),
    nodeUseEnvProxy: process.env.NODE_USE_ENV_PROXY ?? null,
    noProxy: process.env.NO_PROXY ?? null,
    lowerNoProxy: process.env.no_proxy ?? null,
  }));
})().catch((e) => { console.error(e); process.exit(1); });
`,
    );

    const env = {
      ...process.env,
      TMPDIR: dir,
      http_proxy: `http://127.0.0.1:${forwardPort}`,
      no_proxy: 'internal.invalid',
      UNDICI_MODULE: join(dir, 'missing-undici'),
      UPSTREAM_OPENAI_API_KEY: 'real-upstream-secret',
      UPSTREAM_OPENAI_BASE_URL: 'http://upstream.invalid/v1',
    };
    delete env.HTTP_PROXY;
    delete env.HTTPS_PROXY;
    delete env.https_proxy;
    delete env.NO_PROXY;
    delete env.ALL_PROXY;
    delete env.all_proxy;
    delete env.NODE_USE_ENV_PROXY;

    const child = spawn('bash', [proxyWrapper, process.execPath, childScript], {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });
    const [code] = await once(child, 'close');
    assert.equal(code, 0, stderr || stdout);
    const out = JSON.parse(readFileSync(outFile, 'utf8'));
    assert.equal(out.status, 200);
    assert.equal(out.body, '{"via":"env-proxy"}');
    assert.equal(out.nodeUseEnvProxy, null);
    assert.match(out.noProxy, /internal\.invalid/);
    assert.match(out.lowerNoProxy, /internal\.invalid/);
    assert.equal(proxyHits.length, 1);
    assert.match(proxyHits[0], /upstream\.invalid/);
    assert.deepEqual(upstreamHits, [
      {
        method: 'POST',
        url: '/v1/chat/completions',
        authorization: 'Bearer real-upstream-secret',
      },
    ]);
  } finally {
    forwardProxy.close();
    upstream.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('logs sanitized upstream request_id and SSE response_id fallback to stderr', async () => {
  let proxied;
  let upstream;
  let callIndex = 0;
  try {
    upstream = createServer(async (req, res) => {
      for await (const _chunk of req) {
        // drain request body
      }
      callIndex += 1;
      if (callIndex === 1) {
        res.writeHead(200, {
          'content-type': 'text/event-stream',
          'x-dashscope-request-id': 'ds-req-9f8e7d6c-1234',
          'x-request-id': 'fallback-id-ignored',
        });
        res.end('data: {"id":"chatcmpl-1"}\n\ndata: [DONE]\n\n');
        return;
      }
      if (callIndex === 2) {
        res.writeHead(500, {
          'content-type': 'application/json',
          'x-request-id': 'req_abc.123-xyz',
        });
        res.end('{"error":"upstream"}');
        return;
      }
      if (callIndex === 3) {
        res.writeHead(200, {
          'content-type': 'text/event-stream',
          'x-request-id': 'bad::error::inject',
        });
        res.end('data: {"id":"chatcmpl-fallback-42","choices":[]}\n\n');
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(
        ': keep-alive\n\ndata: {"id":"chatcmpl-sse-99","choices":[]}\n\n',
      );
    });
    upstream.listen(0, '127.0.0.1');
    await once(upstream, 'listening');

    const dir = mkdtempSync(join(tmpdir(), 'review-openai-proxy-reqid-'));
    const portFile = join(dir, 'port');
    const keyFile = join(dir, 'key');
    writeFileSync(keyFile, 'file-upstream-key');
    const child = spawn(process.execPath, [proxy], {
      env: {
        ...process.env,
        NO_PROXY: '127.0.0.1,localhost',
        no_proxy: '127.0.0.1,localhost',
        HTTPS_PROXY: '',
        HTTP_PROXY: '',
        https_proxy: '',
        http_proxy: '',
        PROXY_TOKEN: 'short-run-token',
        UPSTREAM_API_KEY_FILE: keyFile,
        UPSTREAM_BASE_URL: `http://127.0.0.1:${upstream.address().port}/v1`,
        OPENAI_PROXY_PORT: '0',
        OPENAI_PROXY_PORT_FILE: portFile,
        OPENAI_PROXY_TIMEOUT_MS: '5000',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });
    for (
      let attempt = 0;
      attempt < 100 && !statSync(portFile, { throwIfNoEntry: false });
      attempt++
    ) {
      await sleep(20);
    }
    const port = Number(readFileSync(portFile, 'utf8'));
    proxied = {
      stop: async () => {
        child.kill();
        if (child.exitCode === null) await once(child, 'exit');
        rmSync(dir, { recursive: true, force: true });
      },
    };

    for (let i = 0; i < 4; i++) {
      const response = await fetch(
        `http://127.0.0.1:${port}/v1/chat/completions`,
        {
          method: 'POST',
          headers: { authorization: 'Bearer short-run-token' },
          body: '{}',
        },
      );
      await response.text();
    }

    assert.match(
      stderr,
      /\[openai-proxy\] req=1 status=200 request_id=ds-req-9f8e7d6c-1234/,
    );
    assert.match(
      stderr,
      /\[openai-proxy\] req=2 status=500 request_id=req_abc\.123-xyz/,
    );
    assert.match(stderr, /\[openai-proxy\] req=3 status=200 request_id=-/);
    assert.doesNotMatch(stderr, /bad::error::inject/);
    assert.match(
      stderr,
      /\[openai-proxy\] req=3 response_id=chatcmpl-fallback-42/,
    );
    assert.match(stderr, /\[openai-proxy\] req=4 status=200 request_id=-/);
    assert.match(stderr, /\[openai-proxy\] req=4 response_id=chatcmpl-sse-99/);
  } finally {
    if (proxied) await proxied.stop();
    if (upstream) upstream.close();
  }
});

test('pool routes by PR bucket with lane offset, fails over on 429/401, and stays sticky on healthy slot', async () => {
  const servers = [];
  const hits = [];
  const makeUpstream = async (label, handler) => {
    const srv = createServer(async (req, res) => {
      let body = '';
      for await (const chunk of req) body += chunk;
      hits.push({
        label,
        url: req.url,
        auth: req.headers.authorization,
        body,
      });
      handler(req, res, body);
    });
    srv.listen(0, '127.0.0.1');
    await once(srv, 'listening');
    servers.push(srv);
    return srv;
  };

  let failSlot0 = false;
  let failSlot2 = true;
  let failAll = false;
  const s0 = await makeUpstream('pai-1', (_req, res) => {
    if (failAll || failSlot0) {
      res.writeHead(429, { 'retry-after': '1' });
      res.end('{"error":"rate_limited"}');
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"slot":"pai-1"}');
  });
  const s1 = await makeUpstream('pai-2', (_req, res) => {
    if (failAll) {
      res.writeHead(429);
      res.end('{"error":"rate_limited"}');
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"slot":"pai-2"}');
  });
  const s2 = await makeUpstream('bailian-1', (_req, res) => {
    if (failAll || failSlot2) {
      res.writeHead(429);
      res.end('{"error":"ServiceOverloaded"}');
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"slot":"bailian-1"}');
  });
  const s3 = await makeUpstream('bailian-2', (_req, res) => {
    if (failAll) {
      res.writeHead(429);
      res.end('{"error":"ServiceOverloaded"}');
      return;
    }
    res.writeHead(401);
    res.end('{"error":"invalid_api_key"}');
  });

  const pool = [
    {
      id: 'pai-1',
      baseUrl: `http://127.0.0.1:${s0.address().port}/api/predict/pai_ai_gw/v1`,
      apiKey: 'key-pai-1',
      weight: 25,
      selfHostedOnly: true,
    },
    {
      id: 'pai-2',
      baseUrl: `http://127.0.0.1:${s1.address().port}/api/predict/pai_ai_gw/v1`,
      apiKey: 'key-pai-2',
      weight: 25,
      selfHostedOnly: true,
    },
    {
      id: 'bailian-1',
      baseUrl: `http://127.0.0.1:${s2.address().port}/compatible-mode/v1`,
      apiKey: 'key-bl-1',
      weight: 25,
      selfHostedOnly: true,
    },
    {
      id: 'bailian-2',
      baseUrl: `http://127.0.0.1:${s3.address().port}/compatible-mode/v1`,
      apiKey: 'key-bl-2',
      weight: 25,
      selfHostedOnly: true,
    },
  ];

  const bootPoolProxy = async (extraEnv) => {
    const dir = mkdtempSync(join(tmpdir(), 'review-openai-pool-'));
    const portFile = join(dir, 'port');
    const infoFile = join(dir, 'info');
    const poolFile = join(dir, 'pool.json');
    const keyFile = join(dir, 'fallback-key');
    writeFileSync(poolFile, JSON.stringify(pool));
    writeFileSync(keyFile, 'fallback-key');
    let stderr = '';
    const child = spawn(process.execPath, [proxy], {
      env: {
        ...process.env,
        NO_PROXY: '127.0.0.1,localhost',
        no_proxy: '127.0.0.1,localhost',
        HTTPS_PROXY: '',
        HTTP_PROXY: '',
        https_proxy: '',
        http_proxy: '',
        PROXY_TOKEN: 'short-run-token',
        UPSTREAM_BASE_URL: `http://127.0.0.1:${s0.address().port}/v1`,
        UPSTREAM_API_KEY_FILE: keyFile,
        UPSTREAM_POOL_FILE: poolFile,
        UPSTREAM_POOL_RUNNER_ENV: 'self-hosted',
        OPENAI_PROXY_PORT: '0',
        OPENAI_PROXY_PORT_FILE: portFile,
        OPENAI_PROXY_INFO_FILE: infoFile,
        OPENAI_PROXY_COOLDOWN_MS: '5000',
        ...extraEnv,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk);
    });
    for (
      let attempt = 0;
      attempt < 100 && !statSync(portFile, { throwIfNoEntry: false });
      attempt++
    ) {
      await sleep(20);
    }
    return {
      port: Number(readFileSync(portFile, 'utf8')),
      info: readFileSync(infoFile, 'utf8'),
      getStderr: () => stderr,
      stop: async () => {
        child.kill();
        if (child.exitCode === null) await once(child, 'exit');
        rmSync(dir, { recursive: true, force: true });
      },
    };
  };

  let reviewProxy;
  let verifyProxy;
  let hostedProxy;
  try {
    // PR 400 % 4 === 0: review (offset=0) picks pai-1, verify (offset=half=2) picks bailian-1.
    reviewProxy = await bootPoolProxy({
      UPSTREAM_POOL_SEED: '400',
      UPSTREAM_POOL_OFFSET: '0',
    });
    verifyProxy = await bootPoolProxy({
      UPSTREAM_POOL_SEED: '400',
      UPSTREAM_POOL_OFFSET: 'half',
    });
    assert.equal(reviewProxy.info, 'pool:pai-1(1/4)@127.0.0.1');
    assert.equal(verifyProxy.info, 'pool:bailian-1(3/4)@127.0.0.1');

    // Review hits pai-1 with its own base path and API key.
    const r1 = await fetch(
      `http://127.0.0.1:${reviewProxy.port}/v1/chat/completions`,
      {
        method: 'POST',
        headers: {
          authorization: 'Bearer short-run-token',
          'content-type': 'application/json',
        },
        body: '{"msg":"hello-review"}',
      },
    );
    assert.equal(r1.status, 200);
    assert.equal(await r1.text(), '{"slot":"pai-1"}');
    assert.equal(hits.at(-1).url, '/api/predict/pai_ai_gw/v1/chat/completions');
    assert.equal(hits.at(-1).auth, 'Bearer key-pai-1');

    // Verify starts at bailian-1 (429) -> fails over to bailian-2 (401) -> succeeds on pai-1!
    hits.length = 0;
    const v1 = await fetch(
      `http://127.0.0.1:${verifyProxy.port}/chat/completions`,
      {
        method: 'POST',
        headers: {
          authorization: 'Bearer short-run-token',
          'content-type': 'application/json',
        },
        body: '{"msg":"hello-verify"}',
      },
    );
    assert.equal(v1.status, 200);
    assert.equal(await v1.text(), '{"slot":"pai-1"}');
    assert.deepEqual(
      hits.map((h) => [h.label, h.url, h.auth, h.body]),
      [
        [
          'bailian-1',
          '/compatible-mode/v1/chat/completions',
          'Bearer key-bl-1',
          '{"msg":"hello-verify"}',
        ],
        [
          'bailian-2',
          '/compatible-mode/v1/chat/completions',
          'Bearer key-bl-2',
          '{"msg":"hello-verify"}',
        ],
        [
          'pai-1',
          '/api/predict/pai_ai_gw/v1/chat/completions',
          'Bearer key-pai-1',
          '{"msg":"hello-verify"}',
        ],
      ],
    );
    assert.match(
      verifyProxy.getStderr(),
      /status=429 request_id=- upstream=bailian-1 failover_to=bailian-2/,
    );

    // Next turn on verify stays sticky on pai-1 (1 request, zero retries).
    hits.length = 0;
    const v2 = await fetch(
      `http://127.0.0.1:${verifyProxy.port}/chat/completions`,
      {
        method: 'POST',
        headers: {
          authorization: 'Bearer short-run-token',
          'content-type': 'application/json',
        },
        body: '{"msg":"turn-2"}',
      },
    );
    assert.equal(v2.status, 200);
    assert.deepEqual(
      hits.map((h) => h.label),
      ['pai-1'],
    );

    // When remaining ready upstreams return 429, proxy returns 429 after trying only
    // the ready slots (pai-1, pai-2) without re-hitting cooling slots (bailian-1/2).
    failAll = true;
    hits.length = 0;
    const v3 = await fetch(
      `http://127.0.0.1:${verifyProxy.port}/chat/completions`,
      {
        method: 'POST',
        headers: { authorization: 'Bearer short-run-token' },
        body: '{"msg":"all-429"}',
      },
    );
    assert.equal(v3.status, 429);
    assert.deepEqual(
      hits.map((h) => h.label),
      ['pai-1', 'pai-2'],
    );

    // Once every slot is cooling, a retry probes only one earliest-thaw slot
    // (never the 401 slot with the longer 5x cooldown).
    hits.length = 0;
    const v4 = await fetch(
      `http://127.0.0.1:${verifyProxy.port}/chat/completions`,
      {
        method: 'POST',
        headers: { authorization: 'Bearer short-run-token' },
        body: '{"msg":"cooling-probe"}',
      },
    );
    assert.equal(v4.status, 429);
    assert.equal(hits.length, 1);
    assert.notEqual(hits[0].label, 'bailian-2');

    // Non-self-hosted runners skip selfHostedOnly entries and fall back to default upstream.
    failAll = false;
    hostedProxy = await bootPoolProxy({
      UPSTREAM_POOL_RUNNER_ENV: 'github-hosted',
    });
    assert.equal(hostedProxy.info, '127.0.0.1');
    hits.length = 0;
    const h1 = await fetch(
      `http://127.0.0.1:${hostedProxy.port}/v1/chat/completions`,
      {
        method: 'POST',
        headers: { authorization: 'Bearer short-run-token' },
        body: '{"msg":"hosted"}',
      },
    );
    assert.equal(h1.status, 200);
    assert.equal(hits.at(-1).auth, 'Bearer fallback-key');
  } finally {
    await reviewProxy?.stop();
    await verifyProxy?.stop();
    await hostedProxy?.stop();
    for (const s of servers) s.close();
  }
});

test('pool weight overrides drain disabled slots to zero', async () => {
  const hits = [];
  const s0 = createServer(async (req, res) => {
    for await (const c of req) void c;
    hits.push('a');
    res.writeHead(200).end('{}');
  });
  const s1 = createServer(async (req, res) => {
    for await (const c of req) void c;
    hits.push('b');
    res.writeHead(200).end('{}');
  });
  s0.listen(0, '127.0.0.1');
  s1.listen(0, '127.0.0.1');
  await Promise.all([once(s0, 'listening'), once(s1, 'listening')]);
  const dir = mkdtempSync(join(tmpdir(), 'review-openai-weights-'));
  const portFile = join(dir, 'port');
  const poolFile = join(dir, 'pool.json');
  writeFileSync(
    poolFile,
    JSON.stringify([
      {
        id: 'slot-a',
        baseUrl: `http://127.0.0.1:${s0.address().port}/v1`,
        apiKey: 'ka',
        weight: 50,
      },
      {
        id: 'slot-b',
        baseUrl: `http://127.0.0.1:${s1.address().port}/v1`,
        apiKey: 'kb',
        weight: 50,
      },
    ]),
  );
  let child;
  try {
    child = spawn(process.execPath, [proxy], {
      env: {
        ...process.env,
        NO_PROXY: '127.0.0.1,localhost',
        no_proxy: '127.0.0.1,localhost',
        HTTPS_PROXY: '',
        HTTP_PROXY: '',
        https_proxy: '',
        http_proxy: '',
        PROXY_TOKEN: 'short-run-token',
        UPSTREAM_POOL_FILE: poolFile,
        UPSTREAM_POOL_WEIGHTS: 'slot-a=0,slot-b=100',
        UPSTREAM_POOL_SEED: '0',
        OPENAI_PROXY_PORT: '0',
        OPENAI_PROXY_PORT_FILE: portFile,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    for (
      let attempt = 0;
      attempt < 100 && !statSync(portFile, { throwIfNoEntry: false });
      attempt++
    ) {
      await sleep(20);
    }
    const port = Number(readFileSync(portFile, 'utf8'));
    const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: 'Bearer short-run-token' },
      body: '{}',
    });
    assert.equal(res.status, 200);
    assert.deepEqual(hits, ['b']);
  } finally {
    if (child) {
      child.kill();
      if (child.exitCode === null) await once(child, 'exit');
    }
    rmSync(dir, { recursive: true, force: true });
    s0.close();
    s1.close();
  }
});

test('pool per-slot model exports initial model and rewrites body model across failover', async () => {
  const hits = [];
  const makeServer = (label, status) =>
    createServer(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      hits.push({ label, model: body.model });
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: label }));
    });
  const s0 = makeServer('qwen4', 429);
  const s1 = makeServer('deepseek', 200);
  await Promise.all([
    new Promise((r) => s0.listen(0, '127.0.0.1', r)),
    new Promise((r) => s1.listen(0, '127.0.0.1', r)),
  ]);
  const dir = mkdtempSync(join(tmpdir(), 'proxy-model-slot-'));
  const poolFile = join(dir, 'pool.json');
  const portFile = join(dir, 'port');
  const infoFile = join(dir, 'info');
  const modelFile = join(dir, 'model');
  writeFileSync(
    poolFile,
    JSON.stringify([
      {
        id: 'pai-qwen4',
        baseUrl: `http://127.0.0.1:${s0.address().port}/v1`,
        apiKey: 'k-qwen4',
        model: 'qwen4-35b-a3b',
        weight: 30,
      },
      {
        id: 'pai-ds',
        baseUrl: `http://127.0.0.1:${s1.address().port}/v1`,
        apiKey: 'k-ds',
        model: 'deepseek-v4.1-flash-1214',
        weight: 70,
      },
      {
        id: 'bad-model-slot',
        baseUrl: `http://127.0.0.1:${s1.address().port}/v1`,
        apiKey: 'k-bad',
        model: 'bad model with spaces\n',
        weight: 10,
      },
    ]),
  );
  let child;
  let stderr = '';
  try {
    child = spawn(process.execPath, [proxy], {
      env: {
        ...process.env,
        NO_PROXY: '127.0.0.1,localhost',
        no_proxy: '127.0.0.1,localhost',
        HTTPS_PROXY: '',
        HTTP_PROXY: '',
        https_proxy: '',
        http_proxy: '',
        PROXY_TOKEN: 'short-run-token',
        UPSTREAM_POOL_FILE: poolFile,
        UPSTREAM_POOL_SEED: '0',
        OPENAI_PROXY_PORT: '0',
        OPENAI_PROXY_PORT_FILE: portFile,
        OPENAI_PROXY_INFO_FILE: infoFile,
        OPENAI_PROXY_MODEL_FILE: modelFile,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stderr.on('data', (d) => {
      stderr += d.toString();
    });
    for (
      let attempt = 0;
      attempt < 100 && !statSync(portFile, { throwIfNoEntry: false });
      attempt++
    ) {
      await sleep(20);
    }
    assert.equal(readFileSync(modelFile, 'utf8'), 'qwen4-35b-a3b');
    assert.match(
      readFileSync(infoFile, 'utf8'),
      /pool:pai-qwen4\(1\/2\)@127\.0\.0\.1 model=qwen4-35b-a3b/,
    );
    assert.match(
      stderr,
      /skipping pool entry #3 id=bad-model-slot reason=invalid_model/,
    );
    const port = Number(readFileSync(portFile, 'utf8'));
    const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer short-run-token',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ model: 'qwen4-35b-a3b', messages: [] }),
    });
    assert.equal(res.status, 200);
    assert.deepEqual(hits, [
      { label: 'qwen4', model: 'qwen4-35b-a3b' },
      { label: 'deepseek', model: 'deepseek-v4.1-flash-1214' },
    ]);
  } finally {
    if (child) {
      child.kill();
      if (child.exitCode === null) await once(child, 'exit');
    }
    rmSync(dir, { recursive: true, force: true });
    s0.close();
    s1.close();
  }
});
