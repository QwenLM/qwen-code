/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Client } from '@modelcontextprotocol/client';
import { describe, expect, it, vi, type Mock } from 'vitest';
import {
  listMcpPrompts,
  listMcpResources,
  MCP_MAX_TOOL_LIST_PAGES,
} from './mcp-client.js';

// A 2025-era session (no getProtocolEra), so listing goes through raw requests.
const legacyClient = (caps: Record<string, unknown>, request: Mock) =>
  ({
    getServerCapabilities: vi.fn().mockReturnValue(caps),
    request,
  }) as unknown as Client;

describe('MCP prompts/list and resources/list pagination', () => {
  it('follows nextCursor across prompts/list pages, including an empty cursor', async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce({ prompts: [{ name: 'a' }], nextCursor: '' })
      .mockResolvedValueOnce({ prompts: [{ name: 'b' }], nextCursor: 'p3' })
      .mockResolvedValueOnce({ prompts: [{ name: 'c' }] });
    const result = await listMcpPrompts(
      'paged',
      legacyClient({ prompts: {} }, request),
    );
    expect(result.map((p) => p.name)).toEqual(['a', 'b', 'c']);
    expect(request.mock.calls.map(([req]) => req.params)).toEqual([
      {},
      { cursor: '' },
      { cursor: 'p3' },
    ]);
  });

  it('follows nextCursor across resources/list pages', async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce({
        resources: [{ uri: 'file:///a.txt', name: 'a' }],
        nextCursor: 'r2',
      })
      .mockResolvedValueOnce({
        resources: [{ uri: 'file:///b.txt', name: 'b' }],
      });
    const result = await listMcpResources(
      'paged',
      legacyClient({ resources: {} }, request),
    );
    expect(result.map((r) => r.name)).toEqual(['a', 'b']);
    expect(request.mock.calls[1][0].params).toEqual({ cursor: 'r2' });
  });

  it.each(['same', ''])(
    'lists each prompt once when the server ignores the cursor (nextCursor %j)',
    async (cursor) => {
      const request = vi
        .fn()
        .mockResolvedValue({ prompts: [{ name: 'a' }], nextCursor: cursor });
      const result = await listMcpPrompts(
        'ignores-cursor',
        legacyClient({ prompts: {} }, request),
      );
      expect(result.map((p) => p.name)).toEqual(['a']);
      expect(request).toHaveBeenCalledTimes(2);
    },
  );

  it('stops on a cursor cycle', async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce({ prompts: [{ name: 'a' }], nextCursor: 'x' })
      .mockResolvedValueOnce({ prompts: [{ name: 'b' }], nextCursor: 'y' })
      .mockResolvedValueOnce({ prompts: [{ name: 'c' }], nextCursor: 'x' });
    const result = await listMcpPrompts(
      'cycling',
      legacyClient({ prompts: {} }, request),
    );
    expect(result.map((p) => p.name)).toEqual(['a', 'b', 'c']);
    expect(request).toHaveBeenCalledTimes(3);
  });

  it('stops listing resources after the page limit', async () => {
    let n = 0;
    const request = vi.fn().mockImplementation(async () => ({
      resources: [],
      nextCursor: `c${n++}`,
    }));
    const result = await listMcpResources(
      'endless',
      legacyClient({ resources: {} }, request),
    );
    expect(result).toEqual([]);
    expect(request).toHaveBeenCalledTimes(MCP_MAX_TOOL_LIST_PAGES);
  });
});
