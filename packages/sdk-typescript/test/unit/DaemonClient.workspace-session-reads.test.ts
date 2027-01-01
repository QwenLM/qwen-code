/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { DaemonClient } from '../../src/daemon/DaemonClient.js';

describe('WorkspaceDaemonClient session goal and attachment reads', () => {
  it('calls workspace-scoped goal and attachment routes with proper encoding', async () => {
    const calls: Array<{ url: string; method?: string }> = [];
    const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, method: init?.method ?? 'GET' });
      if (url.endsWith('/goal')) {
        return new Response(
          JSON.stringify({
            source: 'persisted',
            snapshot: { v: 2, goal: null, activity: 'idle' },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.endsWith('/attachments')) {
        return new Response(
          JSON.stringify({
            source: 'persisted',
            attachments: [
              {
                type: 'image',
                attachmentId: 'shot 1.png',
                mimeType: 'image/png',
                size: 4,
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(new Uint8Array([1, 2, 3, 4]), {
        status: 200,
        headers: { 'Content-Type': 'image/png' },
      });
    });

    const client = new DaemonClient({
      baseUrl: 'http://127.0.0.1:8080',
      token: 'tok',
      fetch: fetchMock as unknown as typeof fetch,
    });
    try {
      const ws = client.workspaceByCwd('/work/my repo');
      expect(await ws.sessionGoal('s/1')).toEqual({
        source: 'persisted',
        snapshot: { v: 2, goal: null, activity: 'idle' },
      });
      expect(await ws.listSessionAttachments('s/1')).toEqual([
        {
          type: 'image',
          attachmentId: 'shot 1.png',
          mimeType: 'image/png',
          size: 4,
        },
      ]);
      expect(await ws.readSessionAttachment('s/1', 'shot 1.png')).toEqual({
        data: Buffer.from([1, 2, 3, 4]).toString('base64'),
        mimeType: 'image/png',
      });
      expect(calls).toEqual([
        {
          url: 'http://127.0.0.1:8080/workspaces/%2Fwork%2Fmy%20repo/session/s%2F1/goal',
          method: 'GET',
        },
        {
          url: 'http://127.0.0.1:8080/workspaces/%2Fwork%2Fmy%20repo/session/s%2F1/attachments',
          method: 'GET',
        },
        {
          url: 'http://127.0.0.1:8080/workspaces/%2Fwork%2Fmy%20repo/session/s%2F1/attachments/shot%201.png',
          method: 'GET',
        },
      ]);
    } finally {
      client.dispose();
    }
  });

  it('routes workspace reads directly via REST on non-REST transports while preserving legacy transport routing', async () => {
    const restUrls: string[] = [];
    const transportUrls: string[] = [];
    const fetchMock = vi.fn(async (input: string | URL) => {
      const url = String(input);
      restUrls.push(url);
      if (url.endsWith('/goal')) {
        return new Response(
          JSON.stringify({
            source: 'persisted',
            snapshot: { v: 2, goal: null, activity: 'idle' },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.endsWith('/attachments')) {
        return new Response(
          JSON.stringify({ source: 'persisted', attachments: [] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(new Uint8Array([9, 8]), {
        status: 200,
        headers: { 'Content-Type': 'application/octet-stream' },
      });
    });
    const transportFetch = vi.fn(async (path: string) => {
      transportUrls.push(path);
      return new Response(JSON.stringify({ attachments: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });
    const client = new DaemonClient({
      baseUrl: 'http://127.0.0.1:8080',
      token: 'tok',
      fetch: fetchMock as unknown as typeof fetch,
      transport: {
        type: 'acp-http',
        supportsReplay: true,
        connected: true,
        fetch: transportFetch,
        async *subscribeEvents() {},
        dispose() {},
      },
    });
    try {
      const ws = client.workspaceById('ws-1');
      await ws.sessionGoal('s-1');
      await ws.listSessionAttachments('s-1');
      await ws.readSessionAttachment('s-1', 'a.bin');
      expect(transportFetch).not.toHaveBeenCalled();
      expect(restUrls).toEqual([
        'http://127.0.0.1:8080/workspaces/ws-1/session/s-1/goal',
        'http://127.0.0.1:8080/workspaces/ws-1/session/s-1/attachments',
        'http://127.0.0.1:8080/workspaces/ws-1/session/s-1/attachments/a.bin',
      ]);

      await client.listSessionAttachments('s-1');
      expect(transportUrls).toEqual([
        'http://127.0.0.1:8080/session/s-1/attachments',
      ]);
    } finally {
      client.dispose();
    }
  });

  it('returns an empty list when attachments payload is absent or non-array', async () => {
    const fetchMock = vi.fn(async () => {
      return new Response(JSON.stringify({ source: 'persisted' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });
    const client = new DaemonClient({
      baseUrl: 'http://127.0.0.1:8080',
      fetch: fetchMock as unknown as typeof fetch,
    });
    try {
      expect(
        await client.workspaceById('ws-1').listSessionAttachments('s-1'),
      ).toEqual([]);
    } finally {
      client.dispose();
    }
  });
});
