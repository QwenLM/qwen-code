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

describe('getPrWatchDiagnostics action', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('reads and normalizes the diagnostics payload', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        v: 1,
        now: '2026-12-18T01:00:00.000Z',
        unreadableCount: 1,
        invalidCount: 2,
        truncated: true,
        watches: [
          {
            key: 'github.com/o/r#42',
            observedAt: '2026-12-18T00:00:00.000Z',
            state: 'open',
            checks: 'pending',
            eval: {
              awaitingBaseline: 'checks',
              checksPending: true,
              checksAwaitedSince: '2026-12-18T00:00:00.000Z',
              conflicting: false,
              unexpected: 'dropped',
            },
            ended: false,
            pendingCount: 2,
            pendingKinds: ['checks_passed', 'no_checks', 7],
          },
          { key: '' },
          'not-an-object',
        ],
      }),
    });
    const actions = makeActions('tok');
    const snapshot = await actions.getPrWatchDiagnostics?.();
    expect(snapshot).toEqual({
      v: 1,
      now: '2026-12-18T01:00:00.000Z',
      watches: [
        {
          key: 'github.com/o/r#42',
          observedAt: '2026-12-18T00:00:00.000Z',
          state: 'open',
          checks: 'pending',
          eval: {
            awaitingBaseline: 'checks',
            checksPending: true,
            checksAwaitedSince: '2026-12-18T00:00:00.000Z',
            conflicting: false,
          },
          ended: false,
          pendingCount: 2,
          pendingKinds: ['checks_passed', 'no_checks'],
        },
      ],
      unreadableCount: 1,
      invalidCount: 2,
      truncated: true,
    });
    expect(fetchMock.mock.calls[0]?.[0]).toBe('/autofix-pr/watch-diagnostics');
    const init = fetchMock.mock.calls[0]?.[1] as RequestInit;
    expect(new Headers(init.headers).get('authorization')).toBe('Bearer tok');
  });

  it('treats a 404 as an older daemon without diagnostics', async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 404 });
    expect(await makeActions().getPrWatchDiagnostics?.()).toBeNull();
  });

  it('rejects other daemon errors', async () => {
    fetchMock.mockResolvedValue({
      ok: false,
      status: 500,
      text: async () => 'boom',
      json: async () => ({ error: 'boom' }),
    });
    await expect(makeActions().getPrWatchDiagnostics?.()).rejects.toThrow();
  });
});
