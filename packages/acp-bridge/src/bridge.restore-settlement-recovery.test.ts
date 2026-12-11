/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { LoadSessionResponse } from '@agentclientprotocol/sdk';
import { describe, expect, it, vi } from 'vitest';
import type { BridgeTelemetry } from './bridgeOptions.js';
import type { ChannelHandle, FakeAgentOpts } from './internal/testUtils.js';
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

/** Records `session.restore.*` events with their result discriminator. */
function restoreTelemetry(): { events: string[]; telemetry: BridgeTelemetry } {
  const events: string[] = [];
  return {
    events,
    telemetry: {
      captureContext: () => undefined,
      runWithContext: async (_captured, fn) => await fn(),
      withSpan: async (_operation, _attributes, fn) => await fn(),
      injectPromptContext: (request) => request,
      event: (name, attributes) => {
        if (!name.startsWith('session.restore.')) return;
        const attrs = attributes as Record<string, unknown>;
        const result =
          attrs['qwen-code.daemon.session_restore.cleanup_result'] ??
          attrs['qwen-code.daemon.session_restore.result'];
        events.push(result === undefined ? name : `${name}:${String(result)}`);
      },
    },
  };
}

/** Counts cleanup closes the child received for one abandoned session id. */
function abandonedCloseCount(handle: ChannelHandle, sessionId: string): number {
  return handle.agent.extMethodCalls.filter(
    (call) =>
      call.method === SERVE_CONTROL_EXT_METHODS.sessionClose &&
      call.params['sessionId'] === sessionId,
  ).length;
}

/** A child that never answers the abandoned-restore cleanup close. */
const wedgedClose: FakeAgentOpts['extMethodImpl'] = (method) =>
  method === SERVE_CONTROL_EXT_METHODS.sessionClose
    ? new Promise<Record<string, unknown>>(() => {})
    : Promise.resolve({});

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
      expect(abandonedCloseCount(handle, 'never-drains')).toBe(1);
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
      lateRestore.resolve({});
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(0);
      expect(abandonedCloseCount(handle, 'never-drains')).toBe(1);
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
    const { events, telemetry } = restoreTelemetry();
    const lateRestore = deferred<LoadSessionResponse>();
    const handle = makeChannel({
      loadSessionImpl: () => lateRestore.promise,
      // The wedged child never answers the cleanup close.
      extMethodImpl: wedgedClose,
    });
    const bridge = makeBridge({
      sessionScope: 'thread',
      maxSessions: 5,
      sessionRestoreTimeoutMs: 20,
      initializeTimeoutMs: 15,
      quarantineDrainTimeoutMs: 30,
      channelIdleTimeoutMs: 60_000,
      channelFactory: async () => handle.channel,
      telemetry,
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
      expect(abandonedCloseCount(handle, 'wedged-overdue')).toBe(1);
      // A daemon-forced settlement has no late child answer to report, and an
      // inconclusive close on an unpaired channel must not quarantine it.
      expect(events).toContain('session.restore.cleanup:force_settled');
      expect(events).not.toContain('session.restore.cleanup:quarantined');
      expect(
        events.filter((name) => name.startsWith('session.restore.late_result')),
      ).toHaveLength(0);
    } finally {
      lateRestore.reject(new Error('channel torn down'));
      await bridge.shutdown();
      vi.useRealTimers();
    }
  });

  it('settles once and reopens the channel when a late result lands inside the drain budget and the child close wedges (#19919)', async () => {
    vi.useFakeTimers();
    const { events, telemetry } = restoreTelemetry();
    const lateRestore = deferred<LoadSessionResponse>();
    const handle = makeChannel({
      loadSessionImpl: () => lateRestore.promise,
      extMethodImpl: wedgedClose,
    });
    const bridge = makeBridge({
      sessionScope: 'thread',
      maxSessions: 5,
      sessionRestoreTimeoutMs: 20,
      initializeTimeoutMs: 15,
      quarantineDrainTimeoutMs: 30,
      channelIdleTimeoutMs: 60_000,
      channelFactory: async () => handle.channel,
      telemetry,
    });
    try {
      const sibling = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const timedOut = bridge
        .loadSession({ sessionId: 'late-inside-budget', workspaceCwd: WS_A })
        .catch((error: unknown) => error);
      await advanceRestoreDeadline(20);
      expect(await timedOut).toBeInstanceOf(SessionRestoreTimeoutError);
      await vi.advanceTimersByTimeAsync(20);

      // The late result arrives after the grace but before the drain budget
      // expires, so its cleanup is still awaiting the wedged child close when
      // the force timer would fire.
      lateRestore.resolve({});
      await vi.advanceTimersByTimeAsync(0);
      expect(abandonedCloseCount(handle, 'late-inside-budget')).toBe(1);

      // The close budget expires first. The child's state is genuinely
      // unknown, so the fail-closed refusal still applies — and exactly one
      // settlement ran, not a second concurrent one from the force timer.
      await vi.advanceTimersByTimeAsync(15);
      await vi.advanceTimersByTimeAsync(0);
      expect(abandonedCloseCount(handle, 'late-inside-budget')).toBe(1);
      await expect(
        bridge.spawnOrAttach({ workspaceCwd: WS_A, sessionScope: 'thread' }),
      ).rejects.toMatchObject({ reason: 'restore_cleanup_failed' });

      // Past the drain budget the refusal is lifted for this restore, so the
      // channel reopens instead of staying wedged until the daemon restarts.
      await vi.advanceTimersByTimeAsync(30);
      await vi.advanceTimersByTimeAsync(0);
      expect(abandonedCloseCount(handle, 'late-inside-budget')).toBe(1);
      expect(handle.killed).toBe(false);
      expect(() => bridge.getSessionSummary(sibling.sessionId)).not.toThrow();
      await expect(
        bridge.spawnOrAttach({ workspaceCwd: WS_A, sessionScope: 'thread' }),
      ).resolves.toMatchObject({ sessionId: expect.any(String) });
      expect(
        events.filter((name) => name.startsWith('session.restore.cleanup')),
      ).toHaveLength(1);
    } finally {
      lateRestore.reject(new Error('channel torn down'));
      await bridge.shutdown();
      vi.useRealTimers();
    }
  });

  it('ignores a late failure after force-settlement without re-quarantining the channel (#19919)', async () => {
    vi.useFakeTimers();
    const { events, telemetry } = restoreTelemetry();
    const lateRestore = deferred<LoadSessionResponse>();
    const handle = makeChannel({
      loadSessionImpl: () => lateRestore.promise,
      extMethodImpl: wedgedClose,
    });
    const bridge = makeBridge({
      sessionScope: 'thread',
      maxSessions: 5,
      sessionRestoreTimeoutMs: 20,
      initializeTimeoutMs: 15,
      quarantineDrainTimeoutMs: 30,
      channelIdleTimeoutMs: 60_000,
      channelFactory: async () => handle.channel,
      telemetry,
    });
    try {
      await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const timedOut = bridge
        .loadSession({ sessionId: 'late-reject', workspaceCwd: WS_A })
        .catch((error: unknown) => error);
      await advanceRestoreDeadline(20);
      expect(await timedOut).toBeInstanceOf(SessionRestoreTimeoutError);
      await vi.advanceTimersByTimeAsync(20);
      await vi.advanceTimersByTimeAsync(30);
      await vi.advanceTimersByTimeAsync(15);
      await vi.advanceTimersByTimeAsync(0);
      expect(abandonedCloseCount(handle, 'late-reject')).toBe(1);

      // The child finally answers the abandoned request with a failure. The
      // force-settled fence must swallow it instead of re-running the
      // non-forced cleanup, which would quarantine the channel for good.
      lateRestore.reject(new Error('child failed late'));
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(30);
      await vi.advanceTimersByTimeAsync(0);
      expect(abandonedCloseCount(handle, 'late-reject')).toBe(1);
      expect(handle.killed).toBe(false);
      await expect(
        bridge.spawnOrAttach({ workspaceCwd: WS_A, sessionScope: 'thread' }),
      ).resolves.toMatchObject({ sessionId: expect.any(String) });
      expect(events).not.toContain('session.restore.cleanup:quarantined');
    } finally {
      lateRestore.reject(new Error('channel torn down'));
      await bridge.shutdown();
      vi.useRealTimers();
    }
  });

  it('lifts only the settled restore refusal when a second restore is still unconfirmed (#19919)', async () => {
    vi.useFakeTimers();
    const lateA = deferred<LoadSessionResponse>();
    const lateB = deferred<LoadSessionResponse>();
    const handle = makeChannel({
      loadSessionImpl: (params) =>
        params.sessionId === 'scope-a' ? lateA.promise : lateB.promise,
      extMethodImpl: wedgedClose,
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
    const freshSpawn = () =>
      bridge.spawnOrAttach({ workspaceCwd: WS_A, sessionScope: 'thread' });
    try {
      await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const a = bridge
        .loadSession({ sessionId: 'scope-a', workspaceCwd: WS_A })
        .catch((error: unknown) => error);
      const b = bridge
        .loadSession({ sessionId: 'scope-b', workspaceCwd: WS_A })
        .catch((error: unknown) => error);
      await advanceRestoreDeadline(20);
      await a;
      await b;
      await vi.advanceTimersByTimeAsync(20);

      // A's late result settles first, so its refusal is lifted one close
      // budget before B's.
      lateA.resolve({});
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(15);
      lateB.resolve({});
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(15);

      // A's budget expires while B's cleanup is still unconfirmed: the channel
      // must stay closed, because lifting one restore's cause must never lift
      // another's.
      await vi.advanceTimersByTimeAsync(15);
      await vi.advanceTimersByTimeAsync(0);
      await expect(freshSpawn()).rejects.toMatchObject({
        reason: 'restore_cleanup_failed',
      });

      // Once B's budget expires too, fresh work is admitted again.
      await vi.advanceTimersByTimeAsync(15);
      await vi.advanceTimersByTimeAsync(0);
      await expect(freshSpawn()).resolves.toMatchObject({
        sessionId: expect.any(String),
      });
      expect(handle.killed).toBe(false);
    } finally {
      lateA.reject(new Error('channel torn down'));
      lateB.reject(new Error('channel torn down'));
      await bridge.shutdown();
      vi.useRealTimers();
    }
  });

  it('fences a same-id retry while the forced child close is still pending (#19919)', async () => {
    vi.useFakeTimers();
    const lateRestore = deferred<LoadSessionResponse>();
    const handle = makeChannel({
      loadSessionImpl: () => lateRestore.promise,
      extMethodImpl: wedgedClose,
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
      await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const timedOut = bridge
        .loadSession({ sessionId: 'fenced-retry', workspaceCwd: WS_A })
        .catch((error: unknown) => error);
      await advanceRestoreDeadline(20);
      expect(await timedOut).toBeInstanceOf(SessionRestoreTimeoutError);
      await vi.advanceTimersByTimeAsync(20);
      // Force-settlement fires, but the wedged child has not answered the
      // cleanup close, so the in-flight entry is still fenced.
      await vi.advanceTimersByTimeAsync(30);
      await vi.advanceTimersByTimeAsync(0);
      // A same-id retry must keep the abandoned-cleanup backoff rather than
      // coalesce onto the already-rejected public promise and surface a plain
      // restore timeout.
      await expect(
        bridge.loadSession({ sessionId: 'fenced-retry', workspaceCwd: WS_A }),
      ).rejects.toMatchObject({
        name: 'RestoreInProgressError',
        reason: 'awaiting_abandoned_cleanup',
      });
      await expect(
        bridge.spawnOrAttach({
          workspaceCwd: WS_A,
          sessionScope: 'thread',
          sessionId: 'fenced-retry',
        }),
      ).rejects.toMatchObject({
        name: 'RestoreInProgressError',
        reason: 'awaiting_abandoned_cleanup',
      });
    } finally {
      lateRestore.reject(new Error('channel torn down'));
      await bridge.shutdown();
      vi.useRealTimers();
    }
  });
});
