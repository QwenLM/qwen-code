/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Client } from '@modelcontextprotocol/client';
import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import {
  listMcpPrompts,
  listMcpResources,
  MCP_MAX_TOOL_LIST_PAGES,
  discoveryPageOptions,
  McpClient,
  MCPServerStatus,
} from './mcp-client.js';
import type { Config } from '../config/config.js';

const mockDebugLogger = vi.hoisted(() => ({
  debug: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
}));
vi.mock('../utils/debugLogger.js', () => ({
  createDebugLogger: vi.fn(() => mockDebugLogger),
}));

// A 2025-era session (no getProtocolEra), so listing goes through raw requests.
const legacyClient = (caps: Record<string, unknown>, request: Mock) =>
  ({
    getServerCapabilities: vi.fn().mockReturnValue(caps),
    request,
  }) as unknown as Client;

describe('MCP prompts/list and resources/list pagination', () => {
  beforeEach(() => {
    mockDebugLogger.warn.mockClear();
  });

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
      expect(mockDebugLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining(`ignored cursor '${cursor}'`),
      );
    },
  );

  it('keeps a page that echoes its own cursor with new entries', async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce({ prompts: [{ name: 'a' }], nextCursor: 'c2' })
      .mockResolvedValueOnce({ prompts: [{ name: 'b' }], nextCursor: 'c2' });
    const result = await listMcpPrompts(
      'echoes',
      legacyClient({ prompts: {} }, request),
    );
    expect(result.map((p) => p.name)).toEqual(['a', 'b']);
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('stops when fresh cursors bring no new entries', async () => {
    let n = 0;
    const request = vi.fn().mockImplementation(async () => ({
      prompts: [{ name: 'a' }],
      nextCursor: `c${n++}`,
    }));
    const result = await listMcpPrompts(
      'fresh-cursors',
      legacyClient({ prompts: {} }, request),
    );
    expect(result.map((p) => p.name)).toEqual(['a']);
    expect(request).toHaveBeenCalledTimes(3);
    expect(mockDebugLogger.warn).toHaveBeenCalledWith(
      expect.stringContaining('no new entries on 2 pages in a row'),
    );
  });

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

  it('keeps the listed pages when the page limit is reached', async () => {
    let n = 0;
    const request = vi.fn().mockImplementation(async () => {
      const i = n++;
      return {
        resources: [{ uri: `file:///${i}.txt`, name: `r${i}` }],
        nextCursor: `c${i}`,
      };
    });
    const result = await listMcpResources(
      'endless',
      legacyClient({ resources: {} }, request),
    );
    expect(result).toHaveLength(MCP_MAX_TOOL_LIST_PAGES);
    expect(request).toHaveBeenCalledTimes(MCP_MAX_TOOL_LIST_PAGES);
  });

  it('keeps earlier pages when a later page fails', async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce({ prompts: [{ name: 'a' }], nextCursor: 'p2' })
      .mockRejectedValueOnce(new Error('cursor expired'));
    const result = await listMcpPrompts(
      'flaky',
      legacyClient({ prompts: {} }, request),
    );
    expect(result.map((p) => p.name)).toEqual(['a']);
    expect(request).toHaveBeenCalledTimes(2);
    expect(mockDebugLogger.warn).toHaveBeenCalledWith(
      expect.stringContaining('failed on a later page (cursor expired)'),
    );
  });

  it('retries a later page after a transient error', async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce({ prompts: [{ name: 'a' }], nextCursor: 'p2' })
      .mockRejectedValueOnce(new Error('read ECONNRESET'))
      .mockResolvedValueOnce({ prompts: [{ name: 'b' }] });
    const result = await listMcpPrompts(
      'transient',
      legacyClient({ prompts: {} }, request),
    );
    expect(result.map((p) => p.name)).toEqual(['a', 'b']);
    expect(request.mock.calls.map(([req]) => req.params)).toEqual([
      {},
      { cursor: 'p2' },
      { cursor: 'p2' },
    ]);
  });

  it('lists an entry once when it appears on two pages', async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce({
        prompts: [{ name: 'a' }, { name: 'b' }],
        nextCursor: 'p2',
      })
      .mockResolvedValueOnce({ prompts: [{ name: 'b' }, { name: 'c' }] });
    const result = await listMcpPrompts(
      'shifting',
      legacyClient({ prompts: {} }, request),
    );
    expect(result.map((p) => p.name)).toEqual(['a', 'b', 'c']);
  });

  it('lists a resource once when its uri appears on two pages', async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce({
        resources: [{ uri: 'file:///a.txt', name: 'a' }],
        nextCursor: 'r2',
      })
      .mockResolvedValueOnce({
        resources: [
          { uri: 'file:///a.txt', name: 'a-again' },
          { uri: 'file:///b.txt', name: 'b' },
        ],
      });
    const result = await listMcpResources(
      'shifting',
      legacyClient({ resources: {} }, request),
    );
    expect(result.map((r) => r.name)).toEqual(['a', 'b']);
  });

  it('stops requesting pages once the deadline has passed', async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce({ prompts: [{ name: 'a' }], nextCursor: 'p2' })
      .mockResolvedValueOnce({ prompts: [{ name: 'b' }] });
    const result = await listMcpPrompts(
      'slow',
      legacyClient({ prompts: {} }, request),
      { deadline: Date.now() },
    );
    expect(result.map((p) => p.name)).toEqual(['a']);
    expect(request).toHaveBeenCalledTimes(1);
    expect(mockDebugLogger.warn).toHaveBeenCalledWith(
      expect.stringContaining('discovery page budget'),
    );
  });

  it('bounds a hung later page by the deadline and keeps page 1', async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce({ prompts: [{ name: 'a' }], nextCursor: 'p2' })
      .mockImplementationOnce(
        (_req: unknown, _schema: unknown, opts?: { signal?: AbortSignal }) =>
          new Promise((_resolve, reject) => {
            opts?.signal?.addEventListener('abort', () =>
              reject(opts.signal?.reason),
            );
          }),
      );
    const started = Date.now();
    const result = await listMcpPrompts(
      'hung',
      legacyClient({ prompts: {} }, request),
      { deadline: Date.now() + 50 },
    );
    expect(result.map((p) => p.name)).toEqual(['a']);
    expect(request).toHaveBeenCalledTimes(2);
    expect(Date.now() - started).toBeLessThan(1000);
    expect(mockDebugLogger.warn).toHaveBeenCalledWith(
      expect.stringContaining('failed on a later page'),
    );
  });

  it('sets a whole-ms deadline only when a discovery timer started', () => {
    const cfg = { httpUrl: 'http://x', discoveryTimeoutMs: 4096 };
    expect(discoveryPageOptions(cfg, 8_500)).toEqual({
      deadline: 8_500 + 3276,
    });
    // No covering timer: nothing would time out, so no deadline.
    expect(discoveryPageOptions(cfg, undefined)).toEqual({});
  });

  it('fetches page 2 with a fractional-budget timeout', async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce({ prompts: [{ name: 'a' }], nextCursor: 'p2' })
      .mockResolvedValueOnce({ prompts: [{ name: 'b' }] });
    const result = await listMcpPrompts(
      'custom',
      legacyClient({ prompts: {} }, request),
      discoveryPageOptions(
        { httpUrl: 'http://x', discoveryTimeoutMs: 4096 },
        Date.now(),
      ),
    );
    expect(result.map((p) => p.name)).toEqual(['a', 'b']);
  });

  it.each([
    ['a spent timer start', -60_000, ['a']],
    ['a fresh timer start', 0, ['a', 'b']],
  ])(
    'discoverAndReturn bounds later prompt pages by %s',
    async (_label, startOffsetMs, names) => {
      const request = vi.fn(async ({ method, params }) => {
        if (method === 'prompts/list') {
          return params.cursor === undefined
            ? { prompts: [{ name: 'a' }], nextCursor: 'p2' }
            : { prompts: [{ name: 'b' }] };
        }
        return method === 'tools/list' ? { tools: [] } : { resources: [] };
      });
      const client = new McpClient(
        'timed',
        { command: 'node', discoveryTimeoutMs: 5_000 },
        {} as never,
        {} as never,
        {} as never,
        false,
      );
      Object.assign(client, {
        client: legacyClient(
          { prompts: {}, resources: {}, tools: {} },
          request,
        ),
        status: MCPServerStatus.CONNECTED,
      });

      const { prompts } = await client.discoverAndReturn({} as Config, {
        discoveryStartedAt: Date.now() + startOffsetMs,
      });

      expect(prompts.map((p) => p.name)).toEqual(names);
    },
  );

  it('discover passes the timer start to discoverAndReturn', async () => {
    const client = new McpClient(
      'timed',
      { command: 'node' },
      {} as never,
      {} as never,
      {} as never,
      false,
    );
    const spy = vi
      .spyOn(client, 'discoverAndReturn')
      .mockResolvedValue({ tools: [], prompts: [], resources: [] });
    await client.discover(
      { getResourceRegistry: () => ({}) } as unknown as Config,
      { discoveryStartedAt: 123 },
    );
    expect(spy).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ discoveryStartedAt: 123 }),
    );
  });
});
