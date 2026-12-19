/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import { createServer, Server as HttpServer, type Server } from 'node:http';
import { connect as netConnect, type Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import {
  injectPreviewBridgeScript,
  mountPreviewBridge,
  rewriteCspForPreviewBridge,
  validatePreviewBridgeTarget,
} from './preview-bridge.js';

const servers: Server[] = [];
const disposers: Array<() => void> = [];

function listenServer(server: Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      servers.push(server);
      resolve((server.address() as { port: number }).port);
    });
  });
}

interface BridgeSession {
  bridgeId: string;
  proxyUrl: string;
  proxyOrigin: string;
}

async function createSession(
  daemonPort: number,
  upstreamPort: number,
): Promise<BridgeSession> {
  const response = await fetch(
    `http://127.0.0.1:${daemonPort}/api/preview-bridge/sessions`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        targetUrl: `http://localhost:${upstreamPort}/`,
        hostOrigin: `http://127.0.0.1:${daemonPort}`,
      }),
    },
  );
  expect(response.status).toBe(201);
  return (await response.json()) as BridgeSession;
}

function proxyPortOf(session: BridgeSession): number {
  return Number(new URL(session.proxyOrigin).port);
}

function proxyAcceptsConnections(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = netConnect(port, '127.0.0.1');
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('error', () => {
      socket.destroy();
      resolve(false);
    });
  });
}

// Defers every `server.listen` callback until released, so callers can be
// parked inside an awaited server start and resumed together.
function installListenGate() {
  const target = HttpServer.prototype as unknown as {
    listen: (this: unknown, ...args: unknown[]) => unknown;
  };
  const realListen = target.listen;
  const held: Array<() => void> = [];
  const gated: unknown[] = [];
  target.listen = function gatedListen(this: unknown, ...args: unknown[]) {
    const last = args[args.length - 1];
    if (typeof last === 'function') {
      gated.push(this);
      args[args.length - 1] = () => {
        held.push(last as () => void);
      };
    }
    return realListen.apply(this, args);
  };
  return {
    gatedServers(): unknown[] {
      return gated;
    },
    async waitForHeld(count: number) {
      for (let i = 0; i < 500 && held.length < count; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 2));
      }
      expect(held).toHaveLength(count);
    },
    release() {
      target.listen = realListen;
      for (const callback of held.splice(0)) callback();
    },
  };
}

afterEach(async () => {
  while (disposers.length > 0) {
    disposers.pop()!();
  }
  while (servers.length > 0) {
    const server = servers.pop()!;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  }
});

describe('validatePreviewBridgeTarget', () => {
  it('accepts loopback dev servers on ports other than the daemon port', () => {
    for (const url of [
      'http://localhost:3000/dashboard?q=1',
      'http://127.0.0.1:5173/',
      'http://[::1]:8080/app',
      'https://localhost:3443/',
    ]) {
      const result = validatePreviewBridgeTarget(url, 49152);
      expect('error' in result, `rejected ${url}`).toBe(false);
    }
  });

  it('rejects non-loopback targets, credentials, unsafe schemes, and the daemon port', () => {
    for (const url of [
      '',
      'not-a-url',
      'file:///etc/passwd',
      'javascript:alert(1)',
      'http://example.com:3000/',
      'http://169.254.169.254/latest/meta-data/',
      'http://192.168.1.10:3000/',
      'http://user:pass@localhost:3000/',
      'http://localhost.:3000/',
      'http://127.0.0.1:49152/',
      'http://localhost:49152/',
      'https://localhost:49152/',
      'http://[::1]:49152/',
    ]) {
      const result = validatePreviewBridgeTarget(url, 49152);
      expect('error' in result, `unexpectedly accepted ${url}`).toBe(true);
    }
  });

  it('rejects an explicit port 0, which Node would dial as the scheme default', () => {
    // `http.request({ port: 0 })` treats 0 as unset and connects to 80/443, so
    // an accepted `:0` would slip past the daemon-port rejection whenever the
    // daemon itself listens on one of those.
    for (const daemonPort of [80, 443, 49152]) {
      for (const url of [
        'http://127.0.0.1:0/',
        'http://localhost:000/',
        'https://127.0.0.1:0/',
      ]) {
        const result = validatePreviewBridgeTarget(url, daemonPort);
        expect(
          'error' in result,
          `accepted ${url} with daemon port ${daemonPort}`,
        ).toBe(true);
      }
    }
  });
});

describe('injectPreviewBridgeScript and rewriteCspForPreviewBridge', () => {
  it('injects the bridge script into <head> and allows its hash in strict CSP while stripping frame-ancestors', () => {
    const { html, scriptHash } = injectPreviewBridgeScript(
      '<!doctype html><html><head><title>App</title></head><body><h1>Hi</h1></body></html>',
      'http://127.0.0.1:49152',
      'nonce-123',
    );
    expect(html).toContain('<script data-qwen-preview-bridge>');
    expect(html.indexOf('data-qwen-preview-bridge')).toBeLessThan(
      html.indexOf('</head>'),
    );
    expect(scriptHash).toMatch(/^sha256-/);

    const rewritten = rewriteCspForPreviewBridge(
      "default-src 'self'; script-src 'self'; frame-ancestors 'none'",
      scriptHash,
    );
    expect(rewritten).not.toContain('frame-ancestors');
    expect(rewritten).toContain(`script-src 'self' '${scriptHash}'`);
  });

  it('installs capture ahead of application scripts but keeps leading metas first', () => {
    const { html } = injectPreviewBridgeScript(
      '<!doctype html><html><head><meta name="viewport" content="width=device-width" /><meta charset="utf-8" /><script src="/app.js"></script></head><body></body></html>',
      'http://127.0.0.1:49152',
      'nonce-123',
    );
    const bridge = html.indexOf('data-qwen-preview-bridge');

    // A startup exception in /app.js is only reported if capture runs first.
    expect(bridge).toBeLessThan(html.indexOf('/app.js'));
    // The bridge script is ~10 kB, and parsers ignore a charset meta pushed
    // past the first 1024 bytes.
    expect(html.indexOf('charset')).toBeLessThan(bridge);
  });

  it('authorizes the bridge hash in script-src-elem, which overrides script-src', () => {
    const elemOnly = rewriteCspForPreviewBridge(
      "default-src 'self'; script-src-elem 'self'",
      'sha256-abc',
    );
    expect(elemOnly).toContain("script-src-elem 'self' 'sha256-abc'");
    // script-src-elem already governs injected elements, so no extra directive.
    expect(elemOnly).not.toMatch(/(?:^|;\s*)script-src\s/);

    const both = rewriteCspForPreviewBridge(
      "script-src 'self'; script-src-elem 'nonce-x'; script-src-attr 'self'",
      'sha256-abc',
    );
    expect(both).toContain("script-src 'self' 'sha256-abc'");
    expect(both).toContain("script-src-elem 'nonce-x' 'sha256-abc'");
    expect(both).toContain("script-src-attr 'self'");
    expect(both).not.toContain("script-src-attr 'self' 'sha256-abc'");
  });
});

describe('mountPreviewBridge', () => {
  it('proxies HTML with injected bridge script, leaves JS untouched, forwards WebSocket upgrades, and tears down on DELETE', async () => {
    let seenAuthHeader: string | undefined;
    let seenUpstreamOrigin: string | undefined;
    const upstream = createServer((req, res) => {
      seenAuthHeader = req.headers.authorization;
      seenUpstreamOrigin = req.headers.origin;
      if (req.url === '/app.js') {
        res.writeHead(200, { 'content-type': 'application/javascript' });
        res.end('console.log("unchanged");');
        return;
      }
      if (req.url === '/redirect') {
        res.writeHead(302, {
          location: `http://localhost:${upstreamPort}/next`,
        });
        res.end();
        return;
      }
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'x-frame-options': 'DENY',
        'content-security-policy':
          "default-src 'self'; script-src 'self'; frame-ancestors 'self'",
      });
      res.end(
        '<!doctype html><html><head></head><body><button id="go">Go</button></body></html>',
      );
    });
    upstream.on('upgrade', (_req, socket) => {
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n',
      );
      socket.on('data', (chunk) => socket.write(chunk));
      socket.on('end', () => socket.end());
    });
    const upstreamPort = await listenServer(upstream);

    const app = express();
    app.use(express.json());
    const daemonServer = createServer(app);
    const daemonPort = await listenServer(daemonServer);
    disposers.push(
      mountPreviewBridge(app, { getDaemonPort: () => daemonPort }),
    );

    const createRes = await fetch(
      `http://127.0.0.1:${daemonPort}/api/preview-bridge/sessions`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          targetUrl: `http://localhost:${upstreamPort}/dashboard`,
          hostOrigin: `http://127.0.0.1:${daemonPort}`,
        }),
      },
    );
    expect(createRes.status).toBe(201);
    const session = (await createRes.json()) as {
      bridgeId: string;
      proxyUrl: string;
      proxyOrigin: string;
      nonce: string;
    };
    expect(session.proxyOrigin).toMatch(/^http:\/\/localhost:\d+$/);
    expect(session.proxyUrl).toBe(`${session.proxyOrigin}/dashboard`);

    const htmlRes = await fetch(session.proxyUrl, {
      headers: {
        authorization: 'Bearer daemon-secret',
        origin: session.proxyOrigin,
      },
    });
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.headers.get('x-frame-options')).toBeNull();
    expect(htmlRes.headers.get('origin-agent-cluster')).toBe('?1');
    expect(htmlRes.headers.get('content-security-policy')).not.toContain(
      'frame-ancestors',
    );
    expect(htmlRes.headers.get('content-security-policy')).toContain('sha256-');
    expect(seenAuthHeader).toBeUndefined();
    expect(seenUpstreamOrigin).toBe(`http://localhost:${upstreamPort}`);
    const htmlBody = await htmlRes.text();
    expect(htmlBody).toContain('data-qwen-preview-bridge');
    expect(htmlBody).toContain(session.nonce);
    expect(htmlBody).toContain('<button id="go">Go</button>');

    const jsRes = await fetch(`${session.proxyOrigin}/app.js`);
    expect(await jsRes.text()).toBe('console.log("unchanged");');

    const redirectRes = await fetch(`${session.proxyOrigin}/redirect`, {
      redirect: 'manual',
    });
    expect(redirectRes.status).toBe(302);
    expect(redirectRes.headers.get('location')).toBe(
      `${session.proxyOrigin}/next`,
    );

    const proxyPort = Number(new URL(session.proxyOrigin).port);
    const wsEcho = await new Promise<string>((resolve, reject) => {
      const socket = netConnect(proxyPort, '127.0.0.1', () => {
        socket.write(
          `GET /hmr HTTP/1.1\r\nHost: localhost:${proxyPort}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n`,
        );
      });
      let received = '';
      socket.on('data', (chunk) => {
        received += chunk.toString('utf8');
        if (
          received.includes('101 Switching Protocols') &&
          !received.includes('ping-hmr')
        ) {
          socket.write('ping-hmr');
        } else if (received.includes('ping-hmr')) {
          socket.destroy();
          resolve(received);
        }
      });
      socket.on('error', reject);
    });
    expect(wsEcho).toContain('101 Switching Protocols');
    expect(wsEcho).toContain('ping-hmr');

    const deleteRes = await fetch(
      `http://127.0.0.1:${daemonPort}/api/preview-bridge/sessions/${session.bridgeId}`,
      { method: 'DELETE' },
    );
    expect(deleteRes.status).toBe(204);
    await expect(fetch(session.proxyUrl)).rejects.toThrow();
  });

  it('rejects requests targeting the daemon port itself', async () => {
    const app = express();
    app.use(express.json());
    const daemonServer = createServer(app);
    const daemonPort = await listenServer(daemonServer);
    disposers.push(
      mountPreviewBridge(app, { getDaemonPort: () => daemonPort }),
    );

    const res = await fetch(
      `http://127.0.0.1:${daemonPort}/api/preview-bridge/sessions`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          targetUrl: `http://localhost:${daemonPort}/`,
          hostOrigin: `http://127.0.0.1:${daemonPort}`,
        }),
      },
    );
    expect(res.status).toBe(400);
  });

  it('never forwards browser cookies upstream over HTTP or WebSocket', async () => {
    const seenHttpCookies: Array<string | undefined> = [];
    const seenUpgradeCookies: Array<string | undefined> = [];
    const upstream = createServer((req, res) => {
      seenHttpCookies.push(req.headers.cookie);
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('ok');
    });
    upstream.on('upgrade', (req, socket) => {
      seenUpgradeCookies.push(req.headers.cookie);
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n',
      );
      socket.end();
    });
    const upstreamPort = await listenServer(upstream);

    const app = express();
    app.use(express.json());
    const daemonServer = createServer(app);
    const daemonPort = await listenServer(daemonServer);
    disposers.push(
      mountPreviewBridge(app, { getDaemonPort: () => daemonPort }),
    );
    const session = await createSession(daemonPort, upstreamPort);
    const proxyPort = proxyPortOf(session);

    await fetch(session.proxyUrl, {
      headers: { cookie: 'qwen-oauth=secret; session=abc' },
    });
    expect(seenHttpCookies).toEqual([undefined]);

    await new Promise<void>((resolve, reject) => {
      const socket = netConnect(proxyPort, '127.0.0.1', () => {
        socket.write(
          `GET /hmr HTTP/1.1\r\nHost: localhost:${proxyPort}\r\nCookie: qwen-oauth=secret\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n`,
        );
      });
      socket.once('data', () => {
        socket.destroy();
        resolve();
      });
      socket.on('error', reject);
    });
    expect(seenUpgradeCookies).toEqual([undefined]);
  });

  it('keeps an actively used HMR bridge alive past the idle TTL', async () => {
    const upgradeSockets: Duplex[] = [];
    let hmrSocket: Socket | undefined;
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const upstream = createServer((_req, res) => {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('ok');
      });
      upstream.on('upgrade', (_req, socket) => {
        // Upgraded sockets leave the server's connection tracking, so the
        // suite teardown cannot close them; destroy them explicitly.
        upgradeSockets.push(socket);
        socket.write(
          'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n',
        );
        socket.on('data', (chunk) => socket.write(chunk));
      });
      const upstreamPort = await listenServer(upstream);

      const app = express();
      app.use(express.json());
      const daemonServer = createServer(app);
      const daemonPort = await listenServer(daemonServer);
      disposers.push(
        mountPreviewBridge(app, { getDaemonPort: () => daemonPort }),
      );

      const active = await createSession(daemonPort, upstreamPort);
      const idle = await createSession(daemonPort, upstreamPort);

      hmrSocket = await new Promise<Socket>((resolve, reject) => {
        const socket = netConnect(proxyPortOf(active), '127.0.0.1', () => {
          socket.write(
            `GET /hmr HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n`,
          );
        });
        socket.once('data', () => resolve(socket));
        socket.on('error', reject);
      });
      const sendHmrFrame = (frame: string) =>
        new Promise<void>((resolve, reject) => {
          hmrSocket!.once('data', (chunk) => {
            if (chunk.toString().includes(frame)) resolve();
            else reject(new Error(`unexpected frame ${chunk.toString()}`));
          });
          hmrSocket!.write(frame);
        });

      await sendHmrFrame('frame-1');
      vi.setSystemTime(Date.now() + 31 * 60 * 1000);
      await sendHmrFrame('frame-2');

      // Creating a session runs the daemon's idle sweep.
      await createSession(daemonPort, upstreamPort);

      expect(await proxyAcceptsConnections(proxyPortOf(active))).toBe(true);
      expect(await proxyAcceptsConnections(proxyPortOf(idle))).toBe(false);
    } finally {
      hmrSocket?.destroy();
      for (const socket of upgradeSockets) socket.destroy();
      vi.useRealTimers();
    }
  });

  it('cancels in-flight upstream requests when the client disconnects or the bridge closes', async () => {
    let started = 0;
    let aborted = 0;
    const upstream = createServer((req, res) => {
      if (req.url !== '/slow') {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('ok');
        return;
      }
      started += 1;
      // Deliberately never answered: the bridge has to cancel it rather than
      // let it outlive the client or the session.
      res.on('close', () => {
        if (!res.writableEnded) aborted += 1;
      });
    });
    const upstreamPort = await listenServer(upstream);

    const app = express();
    app.use(express.json());
    const daemonServer = createServer(app);
    const daemonPort = await listenServer(daemonServer);
    disposers.push(
      mountPreviewBridge(app, { getDaemonPort: () => daemonPort }),
    );
    const session = await createSession(daemonPort, upstreamPort);
    const slowUrl = `${session.proxyOrigin}/slow`;
    const waitUntil = async (settled: () => boolean) => {
      for (let i = 0; i < 200 && !settled(); i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(settled()).toBe(true);
    };

    const controller = new AbortController();
    const clientGone = fetch(slowUrl, { signal: controller.signal }).catch(
      () => undefined,
    );
    await waitUntil(() => started === 1);
    controller.abort();
    await clientGone;
    await waitUntil(() => aborted === 1);

    const bridgeGone = fetch(slowUrl).catch(() => undefined);
    await waitUntil(() => started === 2);
    const deleteRes = await fetch(
      `http://127.0.0.1:${daemonPort}/api/preview-bridge/sessions/${session.bridgeId}`,
      { method: 'DELETE' },
    );
    expect(deleteRes.status).toBe(204);
    await bridgeGone;
    await waitUntil(() => aborted === 2);
  });

  it('holds the 16-bridge cap when sessions are created concurrently', async () => {
    const upstream = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('ok');
    });
    const upstreamPort = await listenServer(upstream);

    const app = express();
    app.use(express.json());
    const daemonServer = createServer(app);
    const daemonPort = await listenServer(daemonServer);
    disposers.push(
      mountPreviewBridge(app, { getDaemonPort: () => daemonPort }),
    );

    // One slot short of the cap, so both racing requests pass the check that
    // runs before the awaited proxy start.
    const settled: BridgeSession[] = [];
    for (let i = 0; i < 15; i += 1) {
      settled.push(await createSession(daemonPort, upstreamPort));
    }

    // Requests sent back to back are served one at a time, which never reaches
    // the interleaving the cap depends on. Holding each proxy's listen callback
    // parks both handlers inside the awaited creation step, so only the check
    // that runs at registration can still keep the limit.
    const gate = installListenGate();
    const pendingRacing = Promise.all([
      createSession(daemonPort, upstreamPort),
      createSession(daemonPort, upstreamPort),
    ]);
    try {
      await gate.waitForHeld(2);
    } finally {
      gate.release();
    }
    const racing = await pendingRacing;

    const live = await Promise.all(
      [...settled, ...racing].map((session) =>
        proxyAcceptsConnections(proxyPortOf(session)),
      ),
    );
    expect(live.filter((isLive) => isLive)).toHaveLength(16);
    // The oldest entry lost its slot; both racing bridges kept theirs.
    expect(live[0]).toBe(false);
    expect(live.slice(1).every(Boolean)).toBe(true);
  });

  it('tears down a bridge whose session creation the client abandoned', async () => {
    const upstream = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('ok');
    });
    const upstreamPort = await listenServer(upstream);

    const app = express();
    app.use(express.json());
    const daemonServer = createServer(app);
    const daemonPort = await listenServer(daemonServer);
    disposers.push(
      mountPreviewBridge(app, { getDaemonPort: () => daemonPort }),
    );

    // Stop capture or unmount aborts the fetch while the proxy is still
    // starting, so the client never reads the bridgeId that could delete it.
    const controller = new AbortController();
    const gate = installListenGate();
    let proxyPort = 0;
    const pending = fetch(
      `http://127.0.0.1:${daemonPort}/api/preview-bridge/sessions`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          targetUrl: `http://localhost:${upstreamPort}/`,
          hostOrigin: `http://127.0.0.1:${daemonPort}`,
        }),
        signal: controller.signal,
      },
    ).then(
      () => 'resolved',
      () => 'aborted',
    );

    try {
      await gate.waitForHeld(1);
      const proxy = gate.gatedServers()[0] as HttpServer;
      proxyPort = (proxy.address() as { port: number }).port;
      // The proxy really is listening while the handler parks in the await.
      expect(await proxyAcceptsConnections(proxyPort)).toBe(true);

      controller.abort();
      expect(await pending).toBe('aborted');
      // Let the daemon observe the closed socket before the handler resumes.
      await new Promise((resolve) => setTimeout(resolve, 50));
    } finally {
      gate.release();
    }

    let live = true;
    for (let i = 0; i < 100 && live; i += 1) {
      live = await proxyAcceptsConnections(proxyPort);
      if (live) await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(live).toBe(false);
  });
});
