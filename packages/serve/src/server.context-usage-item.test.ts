/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  baseOpts,
  createServeApp,
  fakeBridge,
  makeWorkspaceRuntimeForTest,
  request,
  WS_BOUND,
  WS_DIFFERENT,
} from './__tests__/server-test-fixture.js';
import { getServeHost, resetServeHost, setServeHost } from './host.js';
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

describe('context item negotiation', () => {
  afterEach(resetServeHost);

  it.each([true, false])(
    'matches HTTP and ACP advertisements to child support (%s)',
    async (supportsContextUsageItem) => {
      setServeHost({ ...getServeHost(), supportsContextUsageItem });
      const app = createServeApp(baseOpts, undefined, { bridge: fakeBridge() });
      const caps = await request(app).get('/capabilities').set('Host', host);
      expect(caps.body.features).toContain('session_context_usage');
      expect(caps.body.features.includes('session_context_usage_content')).toBe(
        supportsContextUsageItem,
      );
      const init = await request(app)
        .post('/acp')
        .set('Host', host)
        .send({ jsonrpc: '2.0', id: 1, method: 'initialize' });
      const methods: string[] =
        init.body.result.agentCapabilities._meta.qwen.methods;
      expect(methods).toContain('_qwen/session/context_usage');
      expect(methods.includes('_qwen/session/context_usage_item')).toBe(
        supportsContextUsageItem,
      );
    },
  );
});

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
  it('reads a message entry and optional part through the item endpoint', async () => {
    const { get, read } = setup();
    read.mockResolvedValue({
      v: 1,
      sessionId: 's-secondary',
      workspaceCwd: WS_DIFFERENT,
      item: {
        category: 'messages',
        itemKey: '2',
        part: '1',
        title: 'Message #2',
        format: 'text',
        content: 'hello',
        byteLength: 5,
        totalBytes: 5,
        estimatedTokens: 1,
        truncated: false,
      },
    });
    const res = await get(
      'category=messages&itemKey=2&part=1&snapshotRevision=v1%3A4',
    );
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(read).toHaveBeenCalledWith('s-secondary', {
      category: 'messages',
      itemKey: '2',
      part: '1',
      snapshotRevision: 'v1:4',
    });
  });
  it('rejects malformed requests before calling the bridge', async () => {
    const { get, read } = setup();
    for (const query of [
      '',
      'category=messages',
      'category=messages&itemKey=',
      'category=messages&itemKey=-1',
      'category=messages&itemKey=abc',
      'category=messages&itemKey=0&part=all',
      'category=messages&itemKey=0&part=x',
      'category=messages&itemKey=0&snapshotRevision=%20',
      'category=messages&itemKey=0&snapshotRevision=',
      'category=systemPrompt&snapshotRevision=v2%3A1%3A1%3Aabc',
      'category=builtinTools',
      'category=mcpTools&itemKey=%20',
      'category=skills&itemKey=a&part=0',
      'category=systemPrompt&part=body',
      'category=systemPrompt&itemKey=bad',
      'category=systemPrompt&category=skills',
      'category=systemPrompt&unknown=1',
      'category=systemPrompt&sessionId=other',
      'category=systemPrompt&_meta=x',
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
