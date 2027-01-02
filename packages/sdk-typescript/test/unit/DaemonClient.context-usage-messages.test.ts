/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  DaemonClient,
  DaemonSessionClient,
  DaemonCapabilityMissingError,
  type DaemonSessionContextUsageMessagesStatus,
} from '../../src/daemon/index.js';

describe('session context message window', () => {
  it('preserves the session, query and full response without caching', async () => {
    const status: DaemonSessionContextUsageMessagesStatus = {
      v: 1,
      sessionId: 's/2',
      workspaceCwd: '/ws/sub',
      workspaceRoot: '/ws',
      snapshotRevision: 'v1:6:4:120:1',
      totalEntries: 4,
      filteredEntries: 2,
      offset: 1,
      limit: 20,
      hasMore: false,
      totalEstimatedTokens: 120,
      compressedPrefixCount: 1,
      entries: [
        {
          index: 2,
          role: 'user',
          kind: 'tool_response',
          estimatedTokens: 30,
          messagesBilledTokens: 30,
          previewText: 'output',
          partCount: 1,
          parts: [
            {
              partIndex: 0,
              kind: 'function_response',
              label: 'read_file',
              estimatedTokens: 30,
              previewText: 'output',
            },
          ],
          hasMedia: false,
        },
      ],
    };
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        Response.json({ features: ['session_context_usage_messages'] }),
      )
      .mockResolvedValueOnce(Response.json(status))
      .mockResolvedValueOnce(
        Response.json({ features: ['session_context_usage_messages'] }),
      )
      .mockResolvedValueOnce(Response.json(status));
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    const session = new DaemonSessionClient({
      client,
      session: {
        sessionId: status.sessionId,
        workspaceCwd: '/ws',
        attached: true,
        clientId: 'c2',
      },
    });
    const options = {
      offset: 1,
      limit: 20,
      sort: 'tokens_desc',
      filter: 'reminder',
    } as const;
    await expect(session.contextUsageMessages(options)).resolves.toEqual(
      status,
    );
    await expect(session.contextUsageMessages(options)).resolves.toEqual(
      status,
    );
    const [url, init] = fetch.mock.calls[1];
    expect(url).toBe(
      'http://daemon/session/s%2F2/context-usage/messages?offset=1&limit=20&sort=tokens_desc&filter=reminder',
    );
    expect(fetch.mock.calls[3][0]).toBe(url);
    expect(new Headers(init?.headers).get('X-Qwen-Client-Id')).toBe('c2');
    expect(init?.cache).toBe('no-store');
    expect(fetch).toHaveBeenCalledTimes(4);
  });

  it('omits an empty query string for default options', async () => {
    const status: DaemonSessionContextUsageMessagesStatus = {
      v: 1,
      sessionId: 's1',
      workspaceCwd: '/ws',
      snapshotRevision: 'v1:0:0:0:0',
      totalEntries: 0,
      filteredEntries: 0,
      offset: 0,
      limit: 50,
      hasMore: false,
      totalEstimatedTokens: 0,
      compressedPrefixCount: 0,
      entries: [],
    };
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        Response.json({ features: ['session_context_usage_messages'] }),
      )
      .mockResolvedValueOnce(Response.json(status));
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    await client.sessionContextUsageMessages('s1');
    const [url, init] = fetch.mock.calls[1];
    expect(url).toBe('http://daemon/session/s1/context-usage/messages');
    expect(init?.cache).toBe('no-store');
  });

  it('keeps query parameters when URLSearchParams.prototype.size is absent', async () => {
    const descriptor = Object.getOwnPropertyDescriptor(
      URLSearchParams.prototype,
      'size',
    );
    const status: DaemonSessionContextUsageMessagesStatus = {
      v: 1,
      sessionId: 's1',
      workspaceCwd: '/ws',
      snapshotRevision: 'v2:1:1:abc',
      totalEntries: 1,
      filteredEntries: 1,
      offset: 50,
      limit: 50,
      hasMore: false,
      totalEstimatedTokens: 10,
      compressedPrefixCount: 0,
      entries: [],
    };
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        Response.json({ features: ['session_context_usage_messages'] }),
      )
      .mockResolvedValueOnce(Response.json(status))
      .mockResolvedValueOnce(
        Response.json({ features: ['session_context_usage_messages'] }),
      )
      .mockResolvedValueOnce(Response.json(status));
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    try {
      Object.defineProperty(URLSearchParams.prototype, 'size', {
        configurable: true,
        value: undefined,
      });
      await client.sessionContextUsageMessages('s1', {
        offset: 50,
        limit: 50,
        sort: 'tokens_desc',
        filter: 'tool',
      });
      expect(String(fetch.mock.calls[1]?.[0])).toBe(
        'http://daemon/session/s1/context-usage/messages?offset=50&limit=50&sort=tokens_desc&filter=tool',
      );
      await client.sessionContextUsageMessages('s1', {});
      expect(String(fetch.mock.calls[3]?.[0])).toBe(
        'http://daemon/session/s1/context-usage/messages',
      );
    } finally {
      if (descriptor) {
        Object.defineProperty(URLSearchParams.prototype, 'size', descriptor);
      }
    }
  });

  it('does not send a messages request to an older daemon', async () => {
    const fetch = vi.fn(async () =>
      Response.json({ features: ['session_context_usage_content'] }),
    );
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    await expect(
      client.sessionContextUsageMessages('s1'),
    ).rejects.toBeInstanceOf(DaemonCapabilityMissingError);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledWith(
      'http://daemon/capabilities',
      expect.anything(),
    );
  });
});
