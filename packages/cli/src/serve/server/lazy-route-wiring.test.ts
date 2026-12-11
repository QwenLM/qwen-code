/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { hashDaemonWorkspace } from '@qwen-code/qwen-code-core/telemetry/daemon-tracing.js';
import { createServeApp } from '../server.js';
import { getServeAppLifecycle } from '../serve-app-lifecycle.js';
import type { ServeOptions } from '../types.js';
import type { AcpSessionBridge } from '../acp-session-bridge.js';
import * as memoryImportModule from '../memory-import.js';
// Preload lazily mounted route modules so cold Vitest transforms stay in collection.
import '../routes/workspace-channel-management.js';
import '../routes/a2a.js';

function makeBridge(): AcpSessionBridge {
  return {
    isChannelLive: vi.fn(() => false),
    queryWorkspaceStatus: vi.fn(),
    invokeWorkspaceCommand: vi.fn(),
    refreshExtensionsForAllSessions: vi.fn(async () => ({
      refreshed: 0,
      failed: 0,
    })),
    publishWorkspaceEvent: vi.fn(),
    shutdown: vi.fn(async () => {}),
  } as unknown as AcpSessionBridge;
}

const TOKEN = 'lazy-wiring-test-token';
const baseOpts: ServeOptions = {
  hostname: '127.0.0.1',
  port: 4170,
  mode: 'http-bridge',
  token: TOKEN,
};

describe('createServeApp lazy-route wiring regressions', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it('R1-2: routes GET and DELETE channel-qr-logins through lazy channel-management mount (not generic 404)', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-lazy-qr-'));
    cleanups.push(() => fs.rm(tmpDir, { recursive: true, force: true }));

    const channelManagementService = {
      qrLoginState: vi.fn(() => undefined),
      cancelQrLogin: vi.fn(() => false),
    };
    const app = createServeApp(baseOpts, undefined, {
      boundWorkspace: tmpDir,
      bridge: makeBridge(),
      primaryWorkspaceTrusted: true,
      channelManagementService: () => channelManagementService as never,
    } as never);
    cleanups.push(() => getServeAppLifecycle(app).close());

    const getPrimary = await request(app)
      .get('/workspace/channel-qr-logins/missing-id')
      .set('Host', '127.0.0.1:4170')
      .set('Authorization', `Bearer ${TOKEN}`);
    expect(getPrimary.status).toBe(404);
    expect(getPrimary.body?.code).toBe('channel_qr_login_not_found');

    const delPrimary = await request(app)
      .delete('/workspace/channel-qr-logins/missing-id')
      .set('Host', '127.0.0.1:4170')
      .set('Origin', 'http://127.0.0.1:4170')
      .set('Authorization', `Bearer ${TOKEN}`);
    expect(delPrimary.status).toBe(404);
    expect(delPrimary.body?.code).toBe('channel_qr_login_not_found');

    const primaryWorkspaceId = hashDaemonWorkspace(tmpDir);

    const getQualified = await request(app)
      .get(
        `/workspaces/${encodeURIComponent(primaryWorkspaceId)}/channel-qr-logins/missing-id`,
      )
      .set('Host', '127.0.0.1:4170')
      .set('Authorization', `Bearer ${TOKEN}`);
    expect(getQualified.status).toBe(404);
    expect(getQualified.body?.code).toBe('channel_qr_login_not_found');
  });

  it('R1-5: routes mixed-case and trailing-slash A2A requests through the lazy A2A mount', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-lazy-a2a-'));
    cleanups.push(() => fs.rm(tmpDir, { recursive: true, force: true }));
    await fs.mkdir(path.join(tmpDir, '.qwen'), { recursive: true });
    await fs.writeFile(
      path.join(tmpDir, '.qwen', 'settings.json'),
      JSON.stringify({ experimental: { agentCollaboration: true } }),
      'utf8',
    );

    const app = createServeApp(baseOpts, undefined, {
      boundWorkspace: tmpDir,
      bridge: makeBridge(),
      primaryWorkspaceTrusted: true,
    } as never);
    cleanups.push(() => getServeAppLifecycle(app).close());

    const trailingSlashCard = await request(app)
      .get('/.well-known/agent-card.json/')
      .set('Host', '127.0.0.1:4170')
      .set('Authorization', `Bearer ${TOKEN}`);
    expect(trailingSlashCard.status).toBe(200);
    expect(trailingSlashCard.body).toHaveProperty('name');

    const upperCard = await request(app)
      .get('/.WELL-KNOWN/AGENT-CARD.JSON')
      .set('Host', '127.0.0.1:4170')
      .set('Authorization', `Bearer ${TOKEN}`);
    expect(upperCard.status).toBe(200);
    expect(upperCard.body).toHaveProperty('name');

    // Uppercase A2A RPC path reaches the A2A JSON-RPC router rather than Express HTML 404.
    const upperRpc = await request(app)
      .post('/A2A/V1')
      .set('Host', '127.0.0.1:4170')
      .set('Authorization', `Bearer ${TOKEN}`)
      .send({ jsonrpc: '2.0', id: 1, method: 'unknown/method' });
    expect(upperRpc.headers['content-type']).toMatch(
      /application\/(?:a2a\+)?json/,
    );
  });

  it('R1-4: triggers memory-import startup recovery asynchronously at createServeApp boot without any HTTP request', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-lazy-mi-'));
    cleanups.push(() => fs.rm(tmpDir, { recursive: true, force: true }));

    const mountSpy = vi.spyOn(memoryImportModule, 'mountMemoryImportRoutes');
    const app = createServeApp(baseOpts, undefined, {
      boundWorkspace: tmpDir,
      bridge: makeBridge(),
      primaryWorkspaceTrusted: true,
    } as never);
    cleanups.push(() => getServeAppLifecycle(app).close());

    // Without sending any /memory/import request, createServeApp kicks off
    // ensureLoaded() so mountMemoryImportRoutes runs its startup recovery sweep.
    await vi.waitFor(() => expect(mountSpy).toHaveBeenCalledTimes(1));
  });
});
