/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDaemonWorkspaceActions } from './actions.js';

function makeActions(token?: string) {
  return createDaemonWorkspaceActions({
    getClient: () => ({}) as never,
    getWorkspaceCwd: () => '/ws',
    baseUrl: '',
    token,
  });
}

describe('autofix-pr watch workspace actions', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('reads links and channel history only for the requested workspace', async () => {
    const workspaceByCwd = vi.fn().mockReturnValue({
      workspaceChannelEvents: vi.fn().mockRejectedValue(new Error('offline')),
    });
    const actions = createDaemonWorkspaceActions({
      getClient: () => ({ workspaceByCwd }) as never,
      getWorkspaceCwd: () => '/primary',
      baseUrl: '',
    });
    fetchMock
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ links: [], partial: false }),
      })
      .mockResolvedValueOnce({ ok: false });
    expect(await actions.listPrLinks!('/other')).toMatchObject({
      links: [],
      partial: true,
      bindingsPartial: false,
    });
    expect(fetchMock.mock.calls[0][0]).toBe('/workspaces/%2Fother/pr-links');
    expect(workspaceByCwd).toHaveBeenCalledWith('/other');
    await expect(actions.listPrLinks!('/denied')).rejects.toThrow();
    expect(workspaceByCwd).toHaveBeenCalledTimes(1);
  });

  it('reads the primary by its own route and another workspace by its id', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        v: 1,
        available: true,
        now: '2026-10-27T00:00:00.000Z',
        watches: [{ pr: 12 }, { pr: 13, health: 'degraded', lastCheck: null }],
      }),
    });
    const actions = makeActions('tok');
    expect(await actions.listAutofixPrWatches()).toEqual({
      available: true,
      now: '2026-10-27T00:00:00.000Z',
      watches: [{ pr: 12 }, { pr: 13, health: 'degraded', lastCheck: null }],
    });
    await actions.listAutofixPrWatches('w/1');
    expect(fetchMock.mock.calls.map((call) => call[0])).toEqual([
      '/autofix-pr/watches',
      '/workspaces/w%2F1/autofix-pr/watches',
    ]);
    const init = fetchMock.mock.calls[0][1] as RequestInit;
    expect(new Headers(init.headers).get('authorization')).toBe('Bearer tok');
  });

  it('keeps a malformed answer to its shape, and throws on a refusal', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ v: 1, watches: 'x', unreadable: 3 }),
    });
    expect(await makeActions().listAutofixPrWatches()).toEqual({
      available: false,
      watches: [],
    });
    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 403,
      json: async () => ({
        error: 'Workspace is not trusted.',
        code: 'untrusted_workspace',
      }),
    });
    await expect(makeActions().listAutofixPrWatches('w')).rejects.toThrow(
      /not trusted/,
    );
  });

  it('preserves a confirmed non-repository reason and drops unknown reasons', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        v: 1,
        available: false,
        reason: 'not-a-repository',
        watches: [],
      }),
    });
    expect(await makeActions().listAutofixPrWatches()).toEqual({
      available: false,
      reason: 'not-a-repository',
      watches: [],
    });
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        v: 1,
        available: false,
        reason: 'git-enumeration-failed',
        watches: [],
      }),
    });
    expect(await makeActions().listAutofixPrWatches()).toEqual({
      available: false,
      watches: [],
    });
  });

  it('batches workspace watch reads and shares normalized clone objects across linked checkouts', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        v: 1,
        clones: {
          '/repo/main': {
            v: 1,
            available: true,
            root: '/repo/main',
            now: '2026-10-27T00:00:00.000Z',
            watches: [
              { pr: 12 },
              { pr: 13, health: 'degraded', lastCheck: null },
            ],
          },
        },
        workspaces: [
          {
            workspace: 'ws-main',
            workspaceId: 'ws-main',
            cwd: '/repo/main',
            available: true,
            cloneKey: '/repo/main',
          },
          {
            workspace: 'ws-wt',
            workspaceId: 'ws-wt',
            cwd: '/repo/wt-1',
            available: true,
            cloneKey: '/repo/main',
          },
          {
            workspace: 'ws-nogit',
            workspaceId: 'ws-nogit',
            cwd: '/plain',
            available: false,
            reason: 'not-a-repository',
          },
          {
            workspace: 'ws-bad-reason',
            workspaceId: 'ws-bad-reason',
            cwd: '/broken',
            available: false,
            reason: 'git-enumeration-failed',
          },
          {
            workspace: 'ws-untrusted',
            workspaceId: 'ws-untrusted',
            cwd: '/untrusted',
            error: {
              code: 'untrusted_workspace',
              message: 'Workspace is not trusted.',
              status: 403,
            },
          },
        ],
      }),
    });

    const actions = makeActions('tok');
    const result = await actions.listAutofixPrWatchesBatch!([
      'ws-main',
      'ws-wt',
      'ws-nogit',
      'ws-bad-reason',
      'ws-untrusted',
    ]);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('/autofix-pr/watches');
    expect(init.method).toBe('POST');
    expect(new Headers(init.headers).get('authorization')).toBe('Bearer tok');
    expect(JSON.parse(String(init.body))).toEqual({
      workspaces: [
        'ws-main',
        'ws-wt',
        'ws-nogit',
        'ws-bad-reason',
        'ws-untrusted',
      ],
    });

    const mainEntry = result.get('ws-main');
    const wtEntry = result.get('ws-wt');
    expect(mainEntry?.ok).toBe(true);
    expect(wtEntry?.ok).toBe(true);
    if (mainEntry?.ok && wtEntry?.ok) {
      // Linked checkouts sharing a clone share the same normalized list object.
      expect(wtEntry.list).toBe(mainEntry.list);
      expect(mainEntry.list).toEqual({
        available: true,
        root: '/repo/main',
        now: '2026-10-27T00:00:00.000Z',
        watches: [{ pr: 12 }, { pr: 13, health: 'degraded', lastCheck: null }],
      });
    }
    expect(result.get('ws-nogit')).toEqual({
      ok: true,
      list: {
        available: false,
        reason: 'not-a-repository',
        watches: [],
      },
    });
    expect(result.get('ws-bad-reason')).toEqual({
      ok: true,
      list: { available: false, watches: [] },
    });
    expect(result.get('ws-untrusted')).toEqual({
      ok: false,
      error: 'Workspace is not trusted.',
    });
  });

  it('chunks large batch requests and flags omitted members as errors', async () => {
    const ids = Array.from({ length: 105 }, (_, i) => `ws-${i}`);
    fetchMock
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          v: 1,
          clones: {},
          workspaces: ids.slice(0, 100).map((id) => ({
            workspace: id,
            workspaceId: id,
            cwd: `/w/${id}`,
            available: false,
          })),
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          v: 1,
          clones: {},
          // Omit ws-104 to verify fail-closed handling.
          workspaces: ids.slice(100, 104).map((id) => ({
            workspace: id,
            workspaceId: id,
            cwd: `/w/${id}`,
            available: false,
          })),
        }),
      });

    const result = await makeActions().listAutofixPrWatchesBatch!(ids);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(
      JSON.parse(String((fetchMock.mock.calls[0][1] as RequestInit).body))
        .workspaces,
    ).toHaveLength(100);
    expect(
      JSON.parse(String((fetchMock.mock.calls[1][1] as RequestInit).body))
        .workspaces,
    ).toHaveLength(5);
    expect(result.get('ws-0')).toEqual({
      ok: true,
      list: { available: false, watches: [] },
    });
    expect(result.get('ws-104')).toEqual({
      ok: false,
      error: 'Missing workspace in autofix-pr watches batch response',
    });
  });

  it('fails closed when a batch member claims available without a matching clone entry', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        v: 1,
        clones: {},
        workspaces: [
          {
            workspace: 'ws-broken',
            workspaceId: 'ws-broken',
            cwd: '/repo/broken',
            available: true,
            cloneKey: '/repo/missing',
          },
        ],
      }),
    });

    const result = await makeActions().listAutofixPrWatchesBatch!([
      'ws-broken',
    ]);
    expect(result.get('ws-broken')).toEqual({
      ok: false,
      error: 'Malformed autofix-pr watches batch response',
    });

    // Array `clones` and out-of-chunk workspace entries are rejected/ignored.
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        v: 1,
        clones: [{ available: true, root: '/repo/a', watches: [] }],
        workspaces: [
          {
            workspace: 'ws-arr',
            available: true,
            cloneKey: '0',
          },
          {
            workspace: 'ws-unexpected',
            available: false,
          },
        ],
      }),
    });
    const result2 = await makeActions().listAutofixPrWatchesBatch!(['ws-arr']);
    expect(result2.get('ws-arr')).toEqual({
      ok: false,
      error: 'Malformed autofix-pr watches batch response',
    });
    expect(result2.has('ws-unexpected')).toBe(false);
  });

  it('isolates a failing chunk in a multi-chunk batch so earlier and later chunks still succeed', async () => {
    const ids = Array.from({ length: 201 }, (_, i) => `ws-${i}`);
    fetchMock
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          v: 1,
          clones: {
            '/repo/chunk1': {
              v: 1,
              available: true,
              root: '/repo/chunk1',
              watches: [],
            },
          },
          workspaces: ids.slice(0, 100).map((id) => ({
            workspace: id,
            workspaceId: id,
            cwd: `/w/${id}`,
            available: true,
            cloneKey: '/repo/chunk1',
          })),
        }),
      })
      .mockResolvedValueOnce({
        ok: false,
        status: 503,
        json: async () => ({ error: 'Daemon overloaded' }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          v: 1,
          clones: {
            '/repo/chunk3': {
              v: 1,
              available: true,
              root: '/repo/chunk3',
              watches: [],
            },
          },
          workspaces: ids.slice(200, 201).map((id) => ({
            workspace: id,
            workspaceId: id,
            cwd: `/w/${id}`,
            available: true,
            cloneKey: '/repo/chunk3',
          })),
        }),
      });

    const result = await makeActions().listAutofixPrWatchesBatch!(ids);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(result.get('ws-0')).toMatchObject({
      ok: true,
      list: { available: true, root: '/repo/chunk1' },
    });
    expect(result.get('ws-100')).toEqual({
      ok: false,
      error: 'POST /autofix-pr/watches: Daemon overloaded',
    });
    expect(result.get('ws-199')).toEqual({
      ok: false,
      error: 'POST /autofix-pr/watches: Daemon overloaded',
    });
    expect(result.get('ws-200')).toMatchObject({
      ok: true,
      list: { available: true, root: '/repo/chunk3' },
    });
  });

  it('does not flag listPrLinks as partial solely because workspace channel history is truncated (R1-23)', async () => {
    const workspaceByCwd = vi.fn().mockReturnValue({
      workspaceChannelEvents: vi.fn().mockResolvedValue({
        events: [],
        truncated: true,
        channelLinkMeta: {},
      }),
    });
    const actions = createDaemonWorkspaceActions({
      getClient: () => ({ workspaceByCwd }) as never,
      getWorkspaceCwd: () => '/primary',
      baseUrl: '',
    });
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ links: [], partial: false }),
    });

    const result = await actions.listPrLinks!('/primary');
    expect(result).toEqual({
      links: [],
      partial: false,
      linksPartial: false,
      bindingsPartial: false,
      journal: { events: [], truncated: true, channelLinkMeta: {} },
    });
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ links: [], partial: true }),
    });
    expect(await actions.listPrLinks!('/primary')).toMatchObject({
      partial: true,
      bindingsPartial: true,
    });
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        links: [],
        partial: true,
        bindingsPartial: false,
      }),
    });
    expect(await actions.listPrLinks!('/primary')).toMatchObject({
      partial: true,
      linksPartial: true,
      bindingsPartial: false,
    });
  });
});
