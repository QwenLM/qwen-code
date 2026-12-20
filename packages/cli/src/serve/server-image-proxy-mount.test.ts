/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createServer, type Server } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import type { BridgeOptions } from './acp-session-bridge.js';
import { getServeAppLifecycle } from './serve-app-lifecycle.js';

vi.mock('./idle-acp-reclamation.js', () => ({
  createIdleAcpReclaimer: () => vi.fn(),
  createIdleAcpReclamation: () => ({
    reclaim: vi.fn(),
    sweep: vi.fn(async () => 0),
  }),
}));

vi.mock('./acp-session-bridge.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('./acp-session-bridge.js')>();
  return {
    ...actual,
    createAcpSessionBridge: (_options: BridgeOptions) =>
      new Proxy(
        {},
        {
          get: (_target, prop) => {
            if (prop === 'then') return undefined;
            return vi.fn();
          },
        },
      ),
  };
});

import { createServeApp } from './server.js';

describe('createServeApp /image-proxy mount placement', () => {
  const openApps: Array<{
    app: ReturnType<typeof createServeApp>;
    server: Server;
  }> = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    while (openApps.length > 0) {
      const { app, server } = openApps.pop()!;
      await new Promise<void>((ok) => server.close(() => ok()));
      await getServeAppLifecycle(app)?.close();
    }
  });

  it('mounts /image-proxy behind bearerAuth and outside the pre-auth allowlist', async () => {
    const app = createServeApp({
      hostname: '127.0.0.1',
      port: 4170,
      mode: 'http-bridge',
      token: 'mount-secret-token',
    });
    const server = createServer(app);
    getServeAppLifecycle(app).bindServer(server);
    await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
    openApps.push({ app, server });

    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    const unauth = await request(server)
      .get(
        `/image-proxy?url=${encodeURIComponent('https://example.com/a.png')}`,
      )
      .set('Host', '127.0.0.1:4170');
    expect(unauth.status).toBe(401);

    const wrongBearer = await request(server)
      .get(
        `/image-proxy?url=${encodeURIComponent('https://example.com/a.png')}`,
      )
      .set('Host', '127.0.0.1:4170')
      .set('Authorization', 'Bearer wrong-token');
    expect(wrongBearer.status).toBe(401);

    // Valid bearer passes bearerAuth and reaches the lazy-mounted route's SSRF guard.
    const authedPrivate = await request(server)
      .get(`/image-proxy?url=${encodeURIComponent('http://127.0.0.1/x.png')}`)
      .set('Host', '127.0.0.1:4170')
      .set('Authorization', 'Bearer mount-secret-token');
    expect(authedPrivate.status).toBe(400);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
