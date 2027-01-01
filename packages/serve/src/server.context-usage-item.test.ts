/**
 * @license
 * Copyright 2027 Qwen Team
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
const route = '/session/s-secondary/context-usage/item';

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
    get: (query: string) =>
      request(app).get(`${route}?${query}`).set('Host', host),
    primaryRead: vi.spyOn(primary, 'getSessionContextUsageItem'),
    read: vi.spyOn(secondary, 'getSessionContextUsageItem'),
  };
}

describe('GET /session/:id/context-usage/item', () => {
  it('reads only the owner and never caches its response', async () => {
    const { get, read, primaryRead } = setup();
    read.mockResolvedValue({
      v: 1,
      sessionId: 's-secondary',
      workspaceCwd: WS_DIFFERENT,
      item: {
        category: 'skills',
        itemKey: 'foo',
        part: 'body',
        title: 'foo',
        format: 'text',
        content: 'test',
        byteLength: 4,
        totalBytes: 4,
        estimatedTokens: 1,
        truncated: false,
      },
    });
    const res = await get(
      'category=skills&itemKey=foo&part=body&maxBytes=1024',
    );
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body.item.content).toBe('test');
    expect(read).toHaveBeenCalledWith('s-secondary', {
      category: 'skills',
      itemKey: 'foo',
      part: 'body',
      maxBytes: 1024,
    });
    expect(primaryRead).not.toHaveBeenCalled();
  });
  it('rejects malformed requests before calling the bridge', async () => {
    const { get, read } = setup();
    for (const query of [
      '',
      'category=messages&itemKey=0',
      'category=builtinTools',
      'category=mcpTools&itemKey=%20',
      'category=skills&itemKey=a&part=0',
      'category=systemPrompt&part=body',
      'category=systemPrompt&itemKey=bad',
      'category=systemPrompt&category=skills',
      ...['0', '-1', '3.5', '1e5', '9007199254740992', ''].map(
        (v) => `category=systemPrompt&maxBytes=${v}`,
      ),
    ]) {
      expect((await get(query)).status).toBe(400);
    }
    expect(read).not.toHaveBeenCalled();
  });
  it('reports stale keys without reflecting upstream details', async () => {
    const { get, read } = setup();
    read.mockRejectedValue(
      Object.assign(new Error('private'), {
        data: { errorKind: 'context_usage_item_not_found' },
      }),
    );
    const res = await get('category=instructionFiles&itemKey=old');
    expect(res.status).toBe(404);
    expect(res.body.code).toBe('context_usage_item_not_found');
    expect(res.text).not.toContain('private');
  });
  it('refuses an untrusted owner without falling back', async () => {
    const { get, read, primaryRead } = setup(false);
    expect((await get('category=systemPrompt')).status).toBe(403);
    expect(read).not.toHaveBeenCalled();
    expect(primaryRead).not.toHaveBeenCalled();
  });
});
