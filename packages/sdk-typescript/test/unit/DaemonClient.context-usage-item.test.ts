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
  type DaemonSessionContextUsageItemStatus,
} from '../../src/daemon/index.js';

describe('session context inspection', () => {
  it('preserves the session, query and full response without reusing content', async () => {
    const status: DaemonSessionContextUsageItemStatus = {
      v: 1,
      sessionId: 's/2',
      workspaceCwd: '/ws/sub',
      workspaceRoot: '/ws',
      item: {
        category: 'messages',
        itemKey: '2',
        part: '0',
        title: 'Message #2',
        format: 'markdown',
        content: 'body',
        estimatedTokens: 1,
        byteLength: 4,
        totalBytes: 4,
        truncated: false,
      },
    };
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        Response.json({
          features: [
            'session_context_usage_content',
            'session_context_usage_messages',
          ],
        }),
      )
      .mockResolvedValueOnce(Response.json(status))
      .mockResolvedValueOnce(
        Response.json({
          features: [
            'session_context_usage_content',
            'session_context_usage_messages',
          ],
        }),
      )
      .mockResolvedValueOnce(Response.json({ error: 'gone' }, { status: 404 }));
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
      category: 'messages',
      itemKey: '2',
      part: '0',
      maxBytes: 2048,
      snapshotRevision: 'v2:4:2:0123456789abcdef',
    } as const;
    await expect(session.contextUsageItem(options)).resolves.toEqual(status);
    const [url, init] = fetch.mock.calls[1];
    expect(url).toBe(
      'http://daemon/session/s%2F2/context-usage/item?category=messages&itemKey=2&part=0&maxBytes=2048&snapshotRevision=v2%3A4%3A2%3A0123456789abcdef',
    );
    expect(new Headers(init?.headers).get('X-Qwen-Client-Id')).toBe('c2');
    expect(init?.cache).toBe('no-store');
    await expect(session.contextUsageItem(options)).rejects.toMatchObject({
      status: 404,
      message: expect.stringContaining('GET /session/:id/context-usage/item'),
    });
    expect(fetch.mock.calls.filter(([input]) => input === url)).toHaveLength(2);
    expect(String(fetch.mock.calls.at(-1)?.[0])).toBe(url);
  });

  it('percent-encodes non-alphanumeric itemKey query values', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        Response.json({
          features: [
            'session_context_usage_content',
            'session_context_usage_messages',
          ],
        }),
      )
      .mockResolvedValueOnce(
        Response.json({
          v: 1,
          sessionId: 's1',
          workspaceCwd: '/ws',
          item: {
            category: 'messages',
            itemKey: 'a&b=c',
            title: 'Message',
            format: 'markdown',
            content: 'body',
            estimatedTokens: 1,
            byteLength: 4,
            totalBytes: 4,
            truncated: false,
          },
        }),
      );
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    await client.sessionContextUsageItem('s1', {
      category: 'messages',
      itemKey: 'a&b=c',
    });
    expect(String(fetch.mock.calls[1]?.[0])).toBe(
      'http://daemon/session/s1/context-usage/item?category=messages&itemKey=a%26b%3Dc',
    );
  });

  it('requires session_context_usage_messages for message item reads', async () => {
    const fetch = vi.fn(async () =>
      Response.json({ features: ['session_context_usage_content'] }),
    );
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    await expect(
      client.sessionContextUsageItem('s1', {
        category: 'messages',
        itemKey: '0',
      }),
    ).rejects.toBeInstanceOf(DaemonCapabilityMissingError);
    expect(
      fetch.mock.calls.every(
        ([input]) => input === 'http://daemon/capabilities',
      ),
    ).toBe(true);
  });

  it('does not send an item request to an older daemon', async () => {
    const fetch = vi.fn(async () =>
      Response.json({ features: ['session_context_usage'] }),
    );
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    await expect(
      client.sessionContextUsageItem('s1', { category: 'systemPrompt' }),
    ).rejects.toBeInstanceOf(DaemonCapabilityMissingError);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledWith(
      'http://daemon/capabilities',
      expect.anything(),
    );
  });
});
