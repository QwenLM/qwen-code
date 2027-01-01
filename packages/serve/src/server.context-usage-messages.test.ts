/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  baseOpts,
  createServeApp,
  fakeBridge,
  makeWorkspaceRuntimeForTest,
  request,
  WS_BOUND,
  WS_DIFFERENT,
} from './__tests__/server-test-fixture.js';
import { createWorkspaceRegistry } from './workspace-registry.js';

const host = `127.0.0.1:${baseOpts.port}`;
const route = '/session/s-secondary/context-usage/messages';

const status = {
  v: 1 as const,
  sessionId: 's-secondary',
  workspaceCwd: WS_DIFFERENT,
  snapshotRevision: 'v1:4:3:120:1',
  totalEntries: 3,
  filteredEntries: 3,
  offset: 0,
  limit: 50,
  hasMore: false,
  totalEstimatedTokens: 120,
  compressedPrefixCount: 1,
  entries: [],
};

function setup(trusted = true) {
  const primary = fakeBridge();
  const secondary = fakeBridge({
    summaryImpl: (sessionId) => ({
      sessionId,
      workspaceCwd: WS_DIFFERENT,
      createdAt: '2026-05-17T12:00:00.000Z',
      clientCount: 1,
      hasActivePrompt: false,
    }),
  });
  const workspaceRegistry = createWorkspaceRegistry([
    makeWorkspaceRuntimeForTest({
      workspaceId: 'ws-primary',
      workspaceCwd: WS_BOUND,
      primary: true,
      bridge: primary,
    }),
    makeWorkspaceRuntimeForTest({
      workspaceId: 'ws-secondary',
      workspaceCwd: WS_DIFFERENT,
      primary: false,
      bridge: secondary,
      trusted,
    }),
  ]);
  const app = createServeApp({ ...baseOpts, workspace: WS_BOUND }, undefined, {
    workspaceRegistry,
  });
  return {
    get: (query = '') =>
      request(app)
        .get(query ? `${route}?${query}` : route)
        .set('Host', host),
    primaryRead: vi.spyOn(primary, 'getSessionContextUsageMessages'),
    read: vi.spyOn(secondary, 'getSessionContextUsageMessages'),
  };
}

describe('GET /session/:id/context-usage/messages', () => {
  it('reads only the owner with validated options and no-store', async () => {
    const { get, read, primaryRead } = setup();
    read.mockResolvedValue(status);
    const res = await get('offset=2&limit=500&sort=tokens_desc&filter=tool');
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body.entries).toEqual([]);
    expect(read).toHaveBeenCalledWith('s-secondary', {
      offset: 2,
      limit: 100,
      sort: 'tokens_desc',
      filter: 'tool',
    });
    expect(primaryRead).not.toHaveBeenCalled();
  });

  it('accepts an empty query with defaults', async () => {
    const { get, read } = setup();
    read.mockResolvedValue(status);
    const res = await get();
    expect(res.status).toBe(200);
    expect(read).toHaveBeenCalledWith('s-secondary', {});
  });

  it('rejects malformed or unknown query parameters before the bridge', async () => {
    const { get, read } = setup();
    for (const query of [
      'offset=-1',
      'offset=abc',
      'offset=1.5',
      'limit=0',
      'limit=-2',
      'limit=abc',
      'sort=bad',
      'filter=bad',
      'unknown=1',
    ]) {
      expect((await get(query)).status).toBe(400);
    }
    expect(read).not.toHaveBeenCalled();
  });

  it('refuses an untrusted owner without falling back', async () => {
    const { get, read, primaryRead } = setup(false);
    const res = await get();
    expect(res.status).toBe(403);
    expect(read).not.toHaveBeenCalled();
    expect(primaryRead).not.toHaveBeenCalled();
  });
});
