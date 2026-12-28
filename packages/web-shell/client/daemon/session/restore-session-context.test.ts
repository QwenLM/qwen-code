/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  DaemonHttpError,
  type DaemonStandaloneSessionLookup,
} from '@qwen-code/sdk/daemon';
import {
  classifyRestoreSession,
  RestoreSessionContextTracker,
  type RestoreContextRequest,
} from './restore-session-context.js';
import type { PendingSessionLoad } from './types.js';

const capabilities = { features: ['standalone_sessions_v1'] };
const workspace = { kind: 'workspace' as const, cwd: '/Conversations' };

function httpError(status: number, code: string) {
  return new DaemonHttpError(status, { error: code, code }, code);
}

function lookup(value: unknown = { sessionId: 's1', state: 'creating' }) {
  return {
    getStandaloneSession: vi.fn(
      async () => value as DaemonStandaloneSessionLookup,
    ),
  };
}

function pending(sessionId = 's1', id = 1): PendingSessionLoad {
  return {
    id,
    sessionId,
    mode: 'load',
    sessionContext: workspace,
    resolve: vi.fn(),
    reject: vi.fn(),
  };
}

function request(
  overrides: Partial<RestoreContextRequest> = {},
): RestoreContextRequest {
  const pendingLoad = overrides.pendingLoad;
  return {
    sessionId: 's1',
    context: workspace,
    defaultWorkspaceCwd: '/primary',
    client: lookup(),
    daemonKey: 'http://daemon',
    capabilities,
    pendingLoad,
    getCurrentPendingLoad: () => pendingLoad,
    signal: new AbortController().signal,
    hasAdapter: false,
    ...overrides,
  };
}

describe('classifyRestoreSession', () => {
  it.each([
    ['creating', { sessionId: 's1', state: 'creating' }],
    [
      'existing',
      {
        sessionId: 's1',
        sourceType: 'standalone',
        context: { kind: 'standalone' },
      },
    ],
    [
      'archived',
      {
        sessionId: 's1',
        sourceType: 'standalone',
        context: { kind: 'standalone' },
        isArchived: true,
      },
    ],
  ])('classifies a %s standalone session', async (_name, value) => {
    expect(
      await classifyRestoreSession(
        lookup(value),
        capabilities,
        's1',
        new AbortController().signal,
      ),
    ).toBe('standalone');
  });

  it('classifies only the standalone not-found response as not standalone', async () => {
    const client = lookup();
    client.getStandaloneSession.mockRejectedValue(
      httpError(404, 'standalone_session_not_found'),
    );
    expect(
      await classifyRestoreSession(
        client,
        capabilities,
        's1',
        new AbortController().signal,
      ),
    ).toBe('not-standalone');
  });

  it.each([
    httpError(404, 'not_found'),
    httpError(401, 'unauthorized'),
    httpError(403, 'forbidden'),
    httpError(500, 'internal_error'),
    new Error('network failure'),
  ])('propagates other lookup errors: %s', async (error) => {
    const client = lookup();
    client.getStandaloneSession.mockRejectedValue(error);
    await expect(
      classifyRestoreSession(
        client,
        capabilities,
        's1',
        new AbortController().signal,
      ),
    ).rejects.toBe(error);
  });

  it('skips the lookup when the daemon lacks standalone support', async () => {
    const client = lookup();
    expect(
      await classifyRestoreSession(
        client,
        { features: [] },
        's1',
        new AbortController().signal,
      ),
    ).toBe('not-standalone');
    expect(client.getStandaloneSession).not.toHaveBeenCalled();
  });

  it('stops waiting when aborted', async () => {
    const client = lookup();
    client.getStandaloneSession.mockImplementation(
      () => new Promise(() => undefined),
    );
    const abort = new AbortController();
    const result = classifyRestoreSession(
      client,
      capabilities,
      's1',
      abort.signal,
    );
    abort.abort();
    expect(await result).toBe('cancelled');
  });
});

describe('RestoreSessionContextTracker', () => {
  it('resolves a contextless startup and reuses the result on reconnect', async () => {
    const tracker = new RestoreSessionContextTracker('s1', undefined);
    const client = lookup();
    expect(await tracker.resolve(request({ client }))).toEqual({
      cancelled: false,
      context: { kind: 'standalone' },
    });
    expect(await tracker.resolve(request({ client }))).toEqual({
      cancelled: false,
      context: { kind: 'standalone' },
    });
    expect(client.getStandaloneSession).toHaveBeenCalledTimes(1);
  });

  it('preserves explicit startup contexts', async () => {
    const tracker = new RestoreSessionContextTracker('s1', workspace);
    const client = lookup();
    expect(await tracker.resolve(request({ client }))).toEqual({
      cancelled: false,
      context: workspace,
    });
    expect(client.getStandaloneSession).not.toHaveBeenCalled();
  });

  it('resolves a controlled load and updates its pending context', async () => {
    const tracker = new RestoreSessionContextTracker(undefined, undefined);
    const load = pending();
    tracker.registerControlledLoad(undefined, load, 's1');
    expect(await tracker.resolve(request({ pendingLoad: load }))).toEqual({
      cancelled: false,
      context: { kind: 'standalone' },
    });
    expect(load.sessionContext).toEqual({ kind: 'standalone' });
  });

  it('does not mark a previous pending load', async () => {
    const tracker = new RestoreSessionContextTracker(undefined, undefined);
    const load = pending();
    tracker.registerControlledLoad(load, load, 's1');
    expect(load.resolveContextFromSession).toBeUndefined();
  });

  it('lets a later explicit load override a contextless restore', async () => {
    const tracker = new RestoreSessionContextTracker('s1', undefined);
    await tracker.resolve(request());
    const client = lookup();
    expect(
      await tracker.resolve(request({ client, pendingLoad: pending('s1', 2) })),
    ).toEqual({ cancelled: false, context: workspace });
    expect(client.getStandaloneSession).not.toHaveBeenCalled();
    expect(tracker.isResolvedStandalone('s1')).toBe(false);
  });

  it('uses the default workspace when leaving a standalone session for a workspace session', async () => {
    const tracker = new RestoreSessionContextTracker(undefined, undefined);
    const load = pending();
    load.sessionContext = { kind: 'standalone' };
    tracker.registerControlledLoad(undefined, load, 's1');
    const client = lookup();
    client.getStandaloneSession.mockRejectedValue(
      httpError(404, 'standalone_session_not_found'),
    );
    expect(
      await tracker.resolve(
        request({
          client,
          pendingLoad: load,
          context: { kind: 'standalone' },
        }),
      ),
    ).toEqual({
      cancelled: false,
      context: { kind: 'workspace', cwd: '/primary' },
    });
    expect(load.sessionContext).toEqual({ kind: 'workspace', cwd: '/primary' });
  });

  it('does not cache lookup failures', async () => {
    const tracker = new RestoreSessionContextTracker('s1', undefined);
    const client = lookup();
    const error = httpError(500, 'internal_error');
    client.getStandaloneSession.mockRejectedValueOnce(error);
    await expect(tracker.resolve(request({ client }))).rejects.toBe(error);
    expect(await tracker.resolve(request({ client }))).toEqual({
      cancelled: false,
      context: { kind: 'standalone' },
    });
  });

  it('discards a result superseded by another pending load', async () => {
    const tracker = new RestoreSessionContextTracker('s1', undefined);
    let current: PendingSessionLoad | undefined;
    const client = lookup();
    client.getStandaloneSession.mockImplementation(async () => {
      current = pending('s2', 2);
      return { sessionId: 's1', state: 'creating' };
    });
    expect(
      await tracker.resolve(
        request({ client, getCurrentPendingLoad: () => current }),
      ),
    ).toEqual({ cancelled: true });
    expect(tracker.isResolvedStandalone('s1')).toBe(false);
  });

  it('looks up the session again after the daemon changes', async () => {
    const tracker = new RestoreSessionContextTracker('s1', undefined);
    const client = lookup();
    await tracker.resolve(request({ client }));
    await tracker.resolve(
      request({ client, daemonKey: 'http://other-daemon' }),
    );
    expect(client.getStandaloneSession).toHaveBeenCalledTimes(2);
  });

  it('preserves custom adapter behavior and clears tracking', async () => {
    const tracker = new RestoreSessionContextTracker('s1', undefined);
    const client = lookup();
    expect(
      await tracker.resolve(request({ client, hasAdapter: true })),
    ).toEqual({ cancelled: false, context: workspace });
    expect(client.getStandaloneSession).not.toHaveBeenCalled();

    const second = new RestoreSessionContextTracker('s1', undefined);
    second.clear();
    expect(await second.resolve(request({ client }))).toEqual({
      cancelled: false,
      context: workspace,
    });
  });
});
