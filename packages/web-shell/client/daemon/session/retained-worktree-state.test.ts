/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { DaemonClient, DaemonHttpError } from '@qwen-code/sdk/daemon';
import { describe, expect, it } from 'vitest';
import {
  createRestoreBarrier,
  createRetainedWorktreeTracker,
} from './retained-worktree-state';
import type { DaemonConnectionState } from './types';

it('waits only for the matching client and checkout, without clearing a later attempt', async () => {
  const barrier = createRestoreBarrier();
  const client = new DaemonClient({ baseUrl: 'http://localhost' });
  const context = { kind: 'workspace', cwd: '/secondary' } as const;
  const first = Promise.resolve();
  const next = Promise.resolve();
  barrier.track(client, context.cwd, 'a', first);
  expect(barrier.pending(client, context, 'a')).toBe(first);
  expect(barrier.pending(client, context, 'b')).toBeUndefined();
  expect(
    barrier.pending(client, { ...context, cwd: '/primary' }, 'a'),
  ).toBeUndefined();
  expect(
    barrier.pending(
      new DaemonClient({ baseUrl: 'http://localhost' }),
      context,
      'a',
    ),
  ).toBeUndefined();
  expect(barrier.pending(client, undefined, 'a')).toBeUndefined();
  const checkReplacement = first.then(() =>
    expect(barrier.pending(client, context, 'a')).toBe(next),
  );
  barrier.track(client, context.cwd, 'a', next);
  await checkReplacement;
  expect(barrier.pending(client, context, 'a')).toBeUndefined();
});

describe('createRetainedWorktreeTracker', () => {
  it('parks the target on the retained error and clears a stale transcript-too-large card', () => {
    let connection = {
      status: 'connecting',
      sessionId: 'session-b',
      workspaceCwd: '/secondary',
      sessionContext: { kind: 'workspace', cwd: '/secondary' },
      transcriptTooLarge: {
        sessionId: 'session-b',
        snapshotSize: 2048,
      },
    } as DaemonConnectionState;
    const pendingSessionLoadIdRef = { current: 7 };
    const sessionRef = { current: undefined };
    const tracker = createRetainedWorktreeTracker(
      pendingSessionLoadIdRef,
      sessionRef,
      (update) => {
        connection = typeof update === 'function' ? update(connection) : update;
      },
    );

    tracker.track({ kind: 'workspace', cwd: '/secondary' }, 'session-b');
    const error = new DaemonHttpError(
      409,
      { code: 'worktree_restore_unavailable', sessionId: 'session-b' },
      'retained',
    );
    expect(tracker.resolve(error, true, 'session-b')).toBe('park');
    tracker.park(undefined, false, undefined, 'retained', 409);

    expect(connection).toMatchObject({
      status: 'error',
      sessionId: 'session-b',
      workspaceCwd: '/secondary',
      retainedWorktree: { sessionId: 'session-b', workspaceCwd: '/secondary' },
      error: 'retained',
      errorStatus: 409,
    });
    expect(connection.transcriptTooLarge).toBeUndefined();
  });

  it('treats a retained failure from an earlier load generation as stale', () => {
    const pendingSessionLoadIdRef = { current: 7 };
    const tracker = createRetainedWorktreeTracker(
      pendingSessionLoadIdRef,
      { current: undefined },
      () => {},
    );
    tracker.track({ kind: 'workspace', cwd: '/secondary' }, 'session-b');
    pendingSessionLoadIdRef.current += 1;
    const error = new DaemonHttpError(
      409,
      { code: 'worktree_restore_unavailable', sessionId: 'session-b' },
      'retained',
    );
    expect(tracker.resolve(error, true, 'session-b')).toBe('stale');
  });
});
