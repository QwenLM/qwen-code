/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { LoadSessionResponse } from '@agentclientprotocol/sdk';
import { describe, expect, it, vi } from 'vitest';
import { makeBridge, makeChannel, WS_A } from './internal/testUtils.js';
import {
  SERVE_CONTROL_EXT_METHODS,
  SessionRestoreTimeoutError,
} from './status.js';

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function advanceRestoreDeadline(timeoutMs: number): Promise<void> {
  await vi.advanceTimersByTimeAsync(0);
  await vi.advanceTimersByTimeAsync(timeoutMs);
}

describe('createAcpSessionBridge unpaired restore settlement recovery', () => {
  it('force-settles a never-draining overdue restore on an unpaired channel after the drain budget (#19919)', async () => {
    vi.useFakeTimers();
    const lateRestore = deferred<LoadSessionResponse>();
    const handle = makeChannel({
      loadSessionImpl: () => lateRestore.promise,
      extMethodImpl: (method) =>
        method === SERVE_CONTROL_EXT_METHODS.sessionClose
          ? { closed: true }
          : {},
    });
    const bridge = makeBridge({
      sessionScope: 'thread',
      maxSessions: 5,
      sessionRestoreTimeoutMs: 20,
      initializeTimeoutMs: 15,
      quarantineDrainTimeoutMs: 30,
      channelIdleTimeoutMs: 60_000,
      channelFactory: async () => handle.channel,
    });
    try {
      const sibling = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const timedOut = bridge
        .loadSession({ sessionId: 'never-drains', workspaceCwd: WS_A })
        .catch((error: unknown) => error);
      await advanceRestoreDeadline(20);
      expect(await timedOut).toBeInstanceOf(SessionRestoreTimeoutError);

      // Grace expires with no settlement: fresh work is blocked.
      await vi.advanceTimersByTimeAsync(20);
      await expect(
        bridge.spawnOrAttach({ workspaceCwd: WS_A, sessionScope: 'thread' }),
      ).rejects.toMatchObject({ reason: 'restore_settlement_overdue' });

      // The live sibling never leaves, so the channel never drains. The
      // unpaired drain budget must still force-settle the overdue restore and
      // reopen the channel without killing the sibling.
      await vi.advanceTimersByTimeAsync(30);
      await vi.advanceTimersByTimeAsync(0);
      expect(handle.killed).toBe(false);
      await expect(
        bridge.sendPrompt(sibling.sessionId, {
          sessionId: sibling.sessionId,
          prompt: [{ type: 'text', text: 'still alive' }],
        }),
      ).resolves.toMatchObject({ stopReason: 'end_turn' });
      const reopened = await bridge.spawnOrAttach({
        workspaceCwd: WS_A,
        sessionScope: 'thread',
      });
      await bridge.closeSession(reopened.sessionId);

      // A late result after force-settlement is fenced: no second cleanup
      // close for the abandoned id, and the channel stays open.
      const abandonedCloses = () =>
        handle.agent.extMethodCalls.filter(
          (call) =>
            call.method === SERVE_CONTROL_EXT_METHODS.sessionClose &&
            call.params['sessionId'] === 'never-drains',
        ).length;
      const closesBefore = abandonedCloses();
      lateRestore.resolve({});
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(0);
      expect(abandonedCloses()).toBe(closesBefore);
      const fresh = await bridge.spawnOrAttach({
        workspaceCwd: WS_A,
        sessionScope: 'thread',
      });
      await bridge.closeSession(fresh.sessionId);
    } finally {
      lateRestore.reject(new Error('channel torn down'));
      await bridge.shutdown();
      vi.useRealTimers();
    }
  });

  it('force-settlement releases an overdue restore without quarantining when the child close fails (#19919)', async () => {
    vi.useFakeTimers();
    const lateRestore = deferred<LoadSessionResponse>();
    const handle = makeChannel({
      loadSessionImpl: () => lateRestore.promise,
      // The wedged child never answers the cleanup close.
      extMethodImpl: (method) =>
        method === SERVE_CONTROL_EXT_METHODS.sessionClose
          ? new Promise<Record<string, unknown>>(() => {})
          : Promise.resolve({}),
    });
    const bridge = makeBridge({
      sessionScope: 'thread',
      maxSessions: 5,
      sessionRestoreTimeoutMs: 20,
      initializeTimeoutMs: 15,
      quarantineDrainTimeoutMs: 30,
      channelIdleTimeoutMs: 60_000,
      channelFactory: async () => handle.channel,
    });
    try {
      const sibling = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const timedOut = bridge
        .loadSession({ sessionId: 'wedged-overdue', workspaceCwd: WS_A })
        .catch((error: unknown) => error);
      await advanceRestoreDeadline(20);
      expect(await timedOut).toBeInstanceOf(SessionRestoreTimeoutError);
      await vi.advanceTimersByTimeAsync(20);
      await expect(
        bridge.spawnOrAttach({ workspaceCwd: WS_A, sessionScope: 'thread' }),
      ).rejects.toMatchObject({ reason: 'restore_settlement_overdue' });

      // The drain budget fires force-settlement; the cleanup close then times
      // out (initializeTimeoutMs). Force-settlement must release the restore
      // and reopen the channel WITHOUT quarantining or killing live siblings.
      await vi.advanceTimersByTimeAsync(30);
      await vi.advanceTimersByTimeAsync(15);
      await vi.advanceTimersByTimeAsync(0);
      expect(handle.killed).toBe(false);
      // The live sibling is untouched (checked without a child round-trip,
      // since the wedged child answers no close).
      expect(() => bridge.getSessionSummary(sibling.sessionId)).not.toThrow();
      // The channel reopened: a fresh session is admitted even though the
      // wedged child never answered the cleanup close.
      const reopened = await bridge.spawnOrAttach({
        workspaceCwd: WS_A,
        sessionScope: 'thread',
      });
      expect(reopened.sessionId).toEqual(expect.any(String));
      await vi.advanceTimersByTimeAsync(0);
    } finally {
      lateRestore.reject(new Error('channel torn down'));
      await bridge.shutdown();
      vi.useRealTimers();
    }
  });
});
