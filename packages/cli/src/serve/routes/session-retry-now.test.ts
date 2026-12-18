/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import {
  SessionNotFoundError,
  type AcpSessionBridge,
} from '../acp-session-bridge.js';
import { createServeApp } from '../server.js';
import type { ServeOptions } from '../types.js';

const baseOpts: ServeOptions = {
  hostname: '127.0.0.1',
  port: 4181,
  mode: 'http-bridge',
};

const HOST = `127.0.0.1:${baseOpts.port}`;
const SESSION_ID = '11111111-1111-4111-8111-111111111111';

function makeFakeBridge(skipped: boolean) {
  const liveIds = new Set([SESSION_ID]);
  const skipRetryDelay = vi.fn(async (sessionId: string) => {
    if (!liveIds.has(sessionId)) {
      throw new SessionNotFoundError(sessionId);
    }
    return { skipped };
  });
  const bridge = {
    permissionPolicy: 'single',
    hasSession: (id: string) => liveIds.has(id),
    getSessionSummary: (sessionId: string) => {
      if (!liveIds.has(sessionId)) {
        throw new SessionNotFoundError(sessionId);
      }
      return { sessionId };
    },
    skipRetryDelay,
    markSessionCatalogChanged: vi.fn(),
  } as unknown as AcpSessionBridge;
  return { bridge, skipRetryDelay };
}

describe('POST /session/:id/retry-now', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  async function makeTempDir(): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-retry-now-'));
    cleanups.push(() => fs.rm(dir, { recursive: true, force: true }));
    return dir;
  }

  it('returns 200 with the skipped result from the owning bridge', async () => {
    const dir = await makeTempDir();
    const { bridge, skipRetryDelay } = makeFakeBridge(true);
    const app = createServeApp({ ...baseOpts, workspace: dir }, undefined, {
      bridge,
      primaryWorkspaceTrusted: true,
    });

    const res = await request(app)
      .post(`/session/${SESSION_ID}/retry-now`)
      .set('Host', HOST);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ skipped: true });
    expect(skipRetryDelay).toHaveBeenCalledWith(SESSION_ID);
  });

  it('returns 200 with skipped false when no wait is active', async () => {
    const dir = await makeTempDir();
    const { bridge } = makeFakeBridge(false);
    const app = createServeApp({ ...baseOpts, workspace: dir }, undefined, {
      bridge,
      primaryWorkspaceTrusted: true,
    });

    const res = await request(app)
      .post(`/session/${SESSION_ID}/retry-now`)
      .set('Host', HOST);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ skipped: false });
  });

  it('returns 404 for an unknown session', async () => {
    const dir = await makeTempDir();
    const { bridge } = makeFakeBridge(true);
    const app = createServeApp({ ...baseOpts, workspace: dir }, undefined, {
      bridge,
      primaryWorkspaceTrusted: true,
    });

    const res = await request(app)
      .post('/session/22222222-2222-4222-a222-222222222222/retry-now')
      .set('Host', HOST);

    expect(res.status).toBe(404);
  });
});
