/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi } from 'vitest';
import { RequestError } from '@agentclientprotocol/sdk';
import type {
  LoadSessionResponse,
  NewSessionResponse,
} from '@agentclientprotocol/sdk';
import {
  BridgeChannelQuarantinedError,
  RestoreInProgressError,
  SessionNotFoundError,
} from '../../bridgeErrors.js';
import {
  SessionRestoreTimeoutError,
  SERVE_CONTROL_EXT_METHODS,
} from '../../status.js';
import {
  ACTIVE_WORK_LEGACY_HOLD_CATEGORIES,
  sessionCloseDrainBudgetMs,
} from '../../bridgeTypes.js';
import {
  makeBridge,
  makeChannel,
  WS_A,
  SESS_A,
} from '../../internal/testUtils.js';
import {
  deferred,
  recordRestoreEvents,
  advanceRestoreDeadline,
  activeWorkCloseImpl,
  activeWorkInitializeResponse,
  agentHold,
} from '../../internal/bridge-test-helpers.js';

describe('createAcpSessionBridge — session restore quarantine', () => {
  it('closes a channel to fresh sessions when an abandoned restore outlives its grace', async () => {
    vi.useFakeTimers();
    const lateRestore = deferred<LoadSessionResponse>();
    const handle = makeChannel({
      loadSessionImpl: () => lateRestore.promise,
    });
    const bridge = makeBridge({
      sessionScope: 'thread',
      maxSessions: 5,
      sessionRestoreTimeoutMs: 20,
      channelIdleTimeoutMs: 60_000,
      channelFactory: async () => handle.channel,
    });
    try {
      const sibling = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const timedOut = bridge
        .loadSession({ sessionId: 'never-settles', workspaceCwd: WS_A })
        .catch((error: unknown) => error);
      await advanceRestoreDeadline(20);
      expect(await timedOut).toBeInstanceOf(SessionRestoreTimeoutError);

      // Inside the grace window the channel still takes fresh work.
      const during = await bridge.spawnOrAttach({
        workspaceCwd: WS_A,
        sessionScope: 'thread',
      });
      await bridge.closeSession(during.sessionId);

      // One further budget passes with no settlement.
      await vi.advanceTimersByTimeAsync(20);

      // Existing work keeps running...
      await expect(
        bridge.sendPrompt(sibling.sessionId, {
          sessionId: sibling.sessionId,
          prompt: [{ type: 'text', text: 'still alive' }],
        }),
      ).resolves.toMatchObject({ stopReason: 'end_turn' });
      expect(handle.killed).toBe(false);

      // ...but the channel no longer admits fresh sessions, so it can drain.
      const blocked = await bridge
        .spawnOrAttach({ workspaceCwd: WS_A, sessionScope: 'thread' })
        .catch((error: unknown) => error);
      expect(blocked).toBeInstanceOf(BridgeChannelQuarantinedError);
      expect(blocked).toMatchObject({ reason: 'restore_settlement_overdue' });

      // Draining the last visible session closes the transport, which is the
      // only thing that can release the request we cannot cancel.
      await bridge.closeSession(sibling.sessionId);
      await vi.advanceTimersByTimeAsync(0);
      expect(handle.killed).toBe(true);
    } finally {
      lateRestore.reject(new Error('channel torn down'));
      await bridge.shutdown();
      vi.useRealTimers();
    }
  });

  it('clears overdue state per restore while another remains within grace', async () => {
    vi.useFakeTimers();
    const lateA = deferred<LoadSessionResponse>();
    const lateB = deferred<LoadSessionResponse>();
    const handle = makeChannel({
      loadSessionImpl: (params) =>
        params.sessionId === 'overdue-a' ? lateA.promise : lateB.promise,
      extMethodImpl: (method) =>
        method === SERVE_CONTROL_EXT_METHODS.sessionClose
          ? { closed: true }
          : {},
    });
    const bridge = makeBridge({
      sessionScope: 'thread',
      maxSessions: 5,
      sessionRestoreTimeoutMs: 20,
      channelFactory: async () => handle.channel,
    });
    try {
      await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const restoreA = bridge
        .loadSession({ sessionId: 'overdue-a', workspaceCwd: WS_A })
        .catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(10);
      const restoreB = bridge
        .loadSession({ sessionId: 'within-grace-b', workspaceCwd: WS_A })
        .catch((error: unknown) => error);

      await vi.advanceTimersByTimeAsync(10);
      expect(await restoreA).toBeInstanceOf(SessionRestoreTimeoutError);
      await vi.advanceTimersByTimeAsync(10);
      expect(await restoreB).toBeInstanceOf(SessionRestoreTimeoutError);
      await vi.advanceTimersByTimeAsync(10);
      await expect(
        bridge.spawnOrAttach({ workspaceCwd: WS_A }),
      ).rejects.toMatchObject({ reason: 'restore_settlement_overdue' });

      lateA.resolve({});
      await vi.advanceTimersByTimeAsync(0);
      await expect(
        bridge.spawnOrAttach({ workspaceCwd: WS_A }),
      ).resolves.toMatchObject({ sessionId: expect.any(String) });

      await vi.advanceTimersByTimeAsync(10);
      await expect(
        bridge.spawnOrAttach({ workspaceCwd: WS_A }),
      ).rejects.toMatchObject({ reason: 'restore_settlement_overdue' });
      lateB.reject(new Error('late failure'));
      await vi.advanceTimersByTimeAsync(0);
    } finally {
      await bridge.shutdown();
      vi.useRealTimers();
    }
  });

  it('stops condemning a channel once its abandoned restore settles cleanly', async () => {
    vi.useFakeTimers();
    const lateRestore = deferred<LoadSessionResponse>();
    const handle = makeChannel({
      loadSessionImpl: () => lateRestore.promise,
      extMethodImpl: activeWorkCloseImpl,
    });
    const bridge = makeBridge({
      sessionScope: 'thread',
      maxSessions: 3,
      sessionRestoreTimeoutMs: 20,
      channelIdleTimeoutMs: 60_000,
      channelFactory: async () => handle.channel,
    });
    try {
      const sibling = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const timedOut = bridge
        .loadSession({ sessionId: 'recovers', workspaceCwd: WS_A })
        .catch((error: unknown) => error);
      await advanceRestoreDeadline(20);
      expect(await timedOut).toBeInstanceOf(SessionRestoreTimeoutError);
      expect(handle.killed).toBe(false);

      // Late result lands and its cleanup close succeeds.
      lateRestore.resolve({});
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(0);

      // Draining the last visible session must NOT tear the child down: the
      // channel recovered, so it falls back to the configured idle policy
      // rather than being condemned by a timeout that already resolved.
      await bridge.closeSession(sibling.sessionId);
      await vi.advanceTimersByTimeAsync(0);
      expect(handle.killed).toBe(false);

      // The idle policy still owns it.
      await vi.advanceTimersByTimeAsync(60_000);
      expect(handle.killed).toBe(true);
    } finally {
      await bridge.shutdown();
      vi.useRealTimers();
    }
  });

  it('reaps a channel that drains while an abandoned restore is still unsettled', async () => {
    vi.useFakeTimers();
    const lateRestore = deferred<LoadSessionResponse>();
    const handle = makeChannel({
      loadSessionImpl: () => lateRestore.promise,
    });
    const bridge = makeBridge({
      sessionScope: 'thread',
      maxSessions: 3,
      sessionRestoreTimeoutMs: 20,
      channelIdleTimeoutMs: 60_000,
      channelFactory: async () => handle.channel,
    });
    try {
      const sibling = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const timedOut = bridge
        .loadSession({ sessionId: 'still-hung', workspaceCwd: WS_A })
        .catch((error: unknown) => error);
      await advanceRestoreDeadline(20);
      expect(await timedOut).toBeInstanceOf(SessionRestoreTimeoutError);
      expect(handle.killed).toBe(false);

      // The restore never settles. Closing the transport is the only lever
      // that breaks it, so draining the last visible session reaps the child
      // rather than waiting out the full idle timeout.
      await bridge.closeSession(sibling.sessionId);
      await vi.advanceTimersByTimeAsync(0);
      expect(handle.killed).toBe(true);
    } finally {
      lateRestore.reject(new Error('channel torn down'));
      await bridge.shutdown();
      vi.useRealTimers();
    }
  });

  it('scales the abandoned-restore retry hint with the configured budget', async () => {
    vi.useFakeTimers();
    const lateRestore = deferred<LoadSessionResponse>();
    const handle = makeChannel({
      loadSessionImpl: () => lateRestore.promise,
    });
    const bridge = makeBridge({
      sessionScope: 'thread',
      maxSessions: 2,
      sessionRestoreTimeoutMs: 90_000,
      channelFactory: async () => handle.channel,
    });
    try {
      // Keep a sibling alive so the timed-out restore stays fenced instead of
      // taking the empty-channel reap path.
      await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const timedOut = bridge
        .loadSession({ sessionId: 'restore-hint', workspaceCwd: WS_A })
        .catch((error: unknown) => error);
      await advanceRestoreDeadline(90_000);
      expect(await timedOut).toBeInstanceOf(SessionRestoreTimeoutError);

      const fenced = await bridge
        .loadSession({ sessionId: 'restore-hint', workspaceCwd: WS_A })
        .catch((error: unknown) => error);
      expect(fenced).toMatchObject({
        reason: 'awaiting_abandoned_cleanup',
        // A budget away, not the ordinary 5s.
        retryAfterSeconds: 90,
      });
    } finally {
      lateRestore.reject(new Error('channel torn down'));
      await bridge.shutdown();
      vi.useRealTimers();
    }
  });

  it('cleans a late restore failure exactly once before releasing its fence', async () => {
    vi.useFakeTimers();
    const lateRestore = deferred<LoadSessionResponse>();
    let loadAttempt = 0;
    const handle = makeChannel({
      loadSessionImpl: () =>
        ++loadAttempt === 1 ? lateRestore.promise : Promise.resolve({}),
      extMethodImpl: (method, params) => {
        if (method === SERVE_CONTROL_EXT_METHODS.sessionClose) {
          throw RequestError.resourceNotFound(
            `session:${String(params['sessionId'])}`,
          );
        }
        return {};
      },
    });
    const bridge = makeBridge({
      sessionScope: 'thread',
      sessionRestoreTimeoutMs: 20,
      channelFactory: async () => handle.channel,
    });
    try {
      await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const restore = bridge.loadSession({
        sessionId: 'restore-late-failure',
        workspaceCwd: WS_A,
      });
      const outcome = restore.catch((error: unknown) => error);
      await advanceRestoreDeadline(20);
      expect(await outcome).toBeInstanceOf(SessionRestoreTimeoutError);

      lateRestore.reject(new Error('late restore failed'));
      await vi.advanceTimersByTimeAsync(0);
      expect(
        handle.agent.extMethodCalls.filter(
          (call) =>
            call.method === SERVE_CONTROL_EXT_METHODS.sessionClose &&
            call.params['sessionId'] === 'restore-late-failure',
        ),
      ).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(0);
      expect(() => bridge.getSessionSummary('restore-late-failure')).toThrow(
        SessionNotFoundError,
      );
      await expect(
        bridge.loadSession({
          sessionId: 'restore-late-failure',
          workspaceCwd: WS_A,
        }),
      ).resolves.toMatchObject({ sessionId: 'restore-late-failure' });
      expect(
        handle.agent.extMethodCalls.filter(
          (call) =>
            call.method === SERVE_CONTROL_EXT_METHODS.sessionClose &&
            call.params['sessionId'] === 'restore-late-failure',
        ),
      ).toHaveLength(1);
    } finally {
      await bridge.shutdown();
      vi.useRealTimers();
    }
  });

  it('allows a different restore id while an abandoned id remains fenced', async () => {
    vi.useFakeTimers();
    const abandonedRestore = deferred<LoadSessionResponse>();
    const handle = makeChannel({
      loadSessionImpl: (params) =>
        params.sessionId === 'restore-abandoned-id'
          ? abandonedRestore.promise
          : Promise.resolve({}),
    });
    const bridge = makeBridge({
      sessionScope: 'thread',
      sessionRestoreTimeoutMs: 20,
      channelFactory: async () => handle.channel,
    });

    try {
      await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const restore = bridge.loadSession({
        sessionId: 'restore-abandoned-id',
        workspaceCwd: WS_A,
      });
      const outcome = restore.catch((error: unknown) => error);
      await advanceRestoreDeadline(20);
      expect(await outcome).toBeInstanceOf(SessionRestoreTimeoutError);
      await expect(
        bridge.loadSession({
          sessionId: 'restore-independent-id',
          workspaceCwd: WS_A,
        }),
      ).resolves.toMatchObject({ sessionId: 'restore-independent-id' });
      await expect(
        bridge.loadSession({
          sessionId: 'restore-abandoned-id',
          workspaceCwd: WS_A,
        }),
      ).rejects.toBeInstanceOf(RestoreInProgressError);

      abandonedRestore.resolve({});
      await vi.advanceTimersByTimeAsync(0);
      expect(
        handle.agent.extMethodCalls.filter(
          (call) =>
            call.method === SERVE_CONTROL_EXT_METHODS.sessionClose &&
            call.params['sessionId'] === 'restore-abandoned-id',
        ),
      ).toHaveLength(1);
    } finally {
      await bridge.shutdown();
      vi.useRealTimers();
    }
  });

  it('cancels the deadline timer once a restore succeeds', async () => {
    // Without `clearTimeout` on the success path the timer still fires one
    // budget after a *successful* restore. The success path never flips the
    // lifecycle out of `active`, so the callback would sail through its guard
    // and abandon a live session: fencing every child frame for its id,
    // closing the event bus the registered entry holds, and emitting a
    // spurious `timeout` result. The session stays listed but goes inert.
    vi.useFakeTimers();
    const handle = makeChannel();
    const restoreEvents = recordRestoreEvents();
    const bridge = makeBridge({
      sessionRestoreTimeoutMs: 1_000,
      channelFactory: async () => handle.channel,
      telemetry: restoreEvents.telemetry,
    });
    try {
      const restored = await bridge.loadSession({
        sessionId: 'restore-succeeds',
        workspaceCwd: WS_A,
      });
      expect(restored.sessionId).toBe('restore-succeeds');
      expect(restoreEvents.named('public_result')).toEqual([
        expect.objectContaining({
          'qwen-code.daemon.session_restore.result': 'success',
        }),
      ]);

      // Well past the deadline the restore already beat.
      await vi.advanceTimersByTimeAsync(5_000);

      // No late timeout was published, and the session is still live.
      expect(restoreEvents.named('public_result')).toHaveLength(1);
      expect(() => bridge.getSessionSummary('restore-succeeds')).not.toThrow();
    } finally {
      await bridge.shutdown();
      vi.useRealTimers();
    }
  });

  it('does not reap a timed-out restore while another restore is pending', async () => {
    vi.useFakeTimers();
    const firstRestore = deferred<LoadSessionResponse>();
    const secondRestore = deferred<LoadSessionResponse>();
    const handle = makeChannel({
      loadSessionImpl: (params) =>
        params.sessionId === 'restore-first'
          ? firstRestore.promise
          : secondRestore.promise,
      extMethodImpl: activeWorkCloseImpl,
    });
    const bridge = makeBridge({
      sessionScope: 'thread',
      sessionRestoreTimeoutMs: 1_000,
      channelFactory: async () => handle.channel,
    });

    try {
      const first = bridge.loadSession({
        sessionId: 'restore-first',
        workspaceCwd: WS_A,
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(handle.agent.loadSessionCalls).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(500);
      const second = bridge.loadSession({
        sessionId: 'restore-second',
        workspaceCwd: WS_A,
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(handle.agent.loadSessionCalls).toHaveLength(2);

      const firstOutcome = first.catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(500);
      expect(await firstOutcome).toBeInstanceOf(SessionRestoreTimeoutError);
      expect(handle.killed).toBe(false);

      firstRestore.resolve({});
      secondRestore.resolve({});
      await vi.advanceTimersByTimeAsync(0);
      await expect(second).resolves.toMatchObject({
        sessionId: 'restore-second',
      });
      expect(handle.killed).toBe(false);

      // The abandoned restore must still settle while the sibling restore is
      // in flight. Without this pin, deferring or skipping the late close ships
      // green — and that leaves the timed-out session open in the child with
      // its admission slot held and its id permanently fenced, which is the
      // exact permanent-hold class this work exists to remove.
      await vi.advanceTimersByTimeAsync(0);
      expect(
        handle.agent.extMethodCalls.filter(
          (call) =>
            call.method === SERVE_CONTROL_EXT_METHODS.sessionClose &&
            call.params['sessionId'] === 'restore-first',
        ),
      ).toHaveLength(1);
      await expect(
        bridge.loadSession({
          sessionId: 'restore-first',
          workspaceCwd: WS_A,
        }),
      ).resolves.toMatchObject({ sessionId: 'restore-first' });
    } finally {
      await bridge.shutdown();
      vi.useRealTimers();
    }
  });

  it('does not reap a timed-out restore while a session spawn is pending', async () => {
    vi.useFakeTimers();
    const pendingSpawn = deferred<NewSessionResponse>();
    const lateRestore = deferred<LoadSessionResponse>();
    const handle = makeChannel({
      newSessionImpl: () => pendingSpawn.promise,
      loadSessionImpl: () => lateRestore.promise,
    });
    const bridge = makeBridge({
      sessionScope: 'thread',
      sessionRestoreTimeoutMs: 20,
      channelFactory: async () => handle.channel,
    });
    try {
      const spawn = bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await vi.advanceTimersByTimeAsync(0);
      expect(handle.agent.newSessionCalls).toHaveLength(1);

      const restore = bridge.loadSession({
        sessionId: 'restore-timeout-pending-spawn',
        workspaceCwd: WS_A,
      });
      const outcome = restore.catch((error: unknown) => error);
      await advanceRestoreDeadline(20);
      expect(await outcome).toBeInstanceOf(SessionRestoreTimeoutError);
      expect(handle.killed).toBe(false);

      pendingSpawn.resolve({ sessionId: 'spawn-after-restore-timeout' });
      await expect(spawn).resolves.toMatchObject({
        sessionId: 'spawn-after-restore-timeout',
      });
      lateRestore.resolve({});
      await vi.advanceTimersByTimeAsync(0);
      expect(
        handle.agent.extMethodCalls.filter(
          (call) =>
            call.method === SERVE_CONTROL_EXT_METHODS.sessionClose &&
            call.params['sessionId'] === 'restore-timeout-pending-spawn',
        ),
      ).toHaveLength(1);
      expect(handle.killed).toBe(false);
    } finally {
      await bridge.shutdown();
      vi.useRealTimers();
    }
  });

  it('quarantines fresh work when late restore cleanup is refused', async () => {
    vi.useFakeTimers();
    const lateRestore = deferred<LoadSessionResponse>();
    const handle = makeChannel({
      loadSessionImpl: () => lateRestore.promise,
      extMethodImpl: (method, params) => {
        if (
          method === SERVE_CONTROL_EXT_METHODS.sessionClose &&
          params['sessionId'] === 'restore-close-refused'
        ) {
          return { closed: false, holds: [agentHold('late-agent')] };
        }
        return { closed: true, holds: [] };
      },
    });
    const bridge = makeBridge({
      sessionScope: 'thread',
      sessionRestoreTimeoutMs: 20,
      channelFactory: async () => handle.channel,
    });
    try {
      const sibling = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const timedOut = bridge
        .loadSession({
          sessionId: 'restore-close-refused',
          workspaceCwd: WS_A,
        })
        .catch((error: unknown) => error);
      await advanceRestoreDeadline(20);
      expect(await timedOut).toBeInstanceOf(SessionRestoreTimeoutError);

      lateRestore.resolve({});
      await vi.advanceTimersByTimeAsync(0);

      await expect(
        bridge.spawnOrAttach({ workspaceCwd: WS_A }),
      ).rejects.toMatchObject({ reason: 'restore_cleanup_failed' });
      await expect(
        bridge.sendPrompt(sibling.sessionId, {
          sessionId: sibling.sessionId,
          prompt: [{ type: 'text', text: 'still alive' }],
        }),
      ).resolves.toMatchObject({ stopReason: 'end_turn' });
      expect(handle.killed).toBe(false);
    } finally {
      await bridge.shutdown();
      vi.useRealTimers();
    }
  });

  it('quarantines only fresh work when late restore cleanup fails', async () => {
    vi.useFakeTimers();
    const lateRestore = deferred<LoadSessionResponse>();
    const first = makeChannel({
      initializeImpl: () =>
        activeWorkInitializeResponse({
          categories: [...ACTIVE_WORK_LEGACY_HOLD_CATEGORIES],
        }),
      loadSessionImpl: () => lateRestore.promise,
      extMethodImpl: (method, params) => {
        if (method === SERVE_CONTROL_EXT_METHODS.sessionClose) {
          if (params['sessionId'] === 'restore-cleanup-fails') {
            throw new Error('late close failed');
          }
          return { closed: true, holds: [] };
        }
        return {};
      },
    });
    const second = makeChannel();
    const channels = [first, second];
    const restoreEvents = recordRestoreEvents();
    const bridge = makeBridge({
      sessionScope: 'thread',
      sessionRestoreTimeoutMs: 20,
      channelFactory: async () => channels.shift()!.channel,
      telemetry: restoreEvents.telemetry,
    });
    try {
      const sibling = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const restore = bridge.loadSession({
        sessionId: 'restore-cleanup-fails',
        workspaceCwd: WS_A,
      });
      const outcome = restore.catch((error: unknown) => error);
      await advanceRestoreDeadline(20);
      expect(await outcome).toBeInstanceOf(SessionRestoreTimeoutError);

      lateRestore.resolve({});
      await vi.advanceTimersByTimeAsync(0);
      expect(first.agent.extMethodCalls).toContainEqual({
        method: SERVE_CONTROL_EXT_METHODS.sessionClose,
        params: {
          sessionId: 'restore-cleanup-fails',
          drainTimeoutMs: sessionCloseDrainBudgetMs(10_000),
        },
      });
      // An uncertain cleanup is the outcome an operator most needs to see,
      // because it is what turns fresh work away on this channel.
      expect(restoreEvents.named('cleanup')).toEqual([
        expect.objectContaining({
          'qwen-code.daemon.session_restore.cleanup_result': 'quarantined',
          'session.id': 'restore-cleanup-fails',
        }),
      ]);
      expect(() =>
        bridge.recordHeartbeat(sibling.sessionId, {
          clientId: sibling.clientId,
        }),
      ).not.toThrow();
      await expect(
        bridge.spawnOrAttach({
          workspaceCwd: WS_A,
          sessionScope: 'thread',
        }),
      ).rejects.toBeInstanceOf(BridgeChannelQuarantinedError);
      await expect(
        bridge.loadSession({
          sessionId: 'fresh-load-during-quarantine',
          workspaceCwd: WS_A,
        }),
      ).rejects.toBeInstanceOf(BridgeChannelQuarantinedError);
      await expect(
        bridge.resumeSession({
          sessionId: 'fresh-resume-during-quarantine',
          workspaceCwd: WS_A,
        }),
      ).rejects.toBeInstanceOf(BridgeChannelQuarantinedError);
      await expect(
        bridge.branchSession(sibling.sessionId, {
          name: 'quarantined branch',
        }),
      ).rejects.toBeInstanceOf(BridgeChannelQuarantinedError);
      await expect(
        bridge.sendPrompt(sibling.sessionId, {
          sessionId: sibling.sessionId,
          prompt: [{ type: 'text', text: 'still usable in quarantine' }],
        }),
      ).resolves.toMatchObject({ stopReason: 'end_turn' });

      await bridge.detachClient(sibling.sessionId, sibling.clientId);
      await vi.advanceTimersByTimeAsync(0);
      expect(first.agent.extMethodCalls).toContainEqual({
        method: SERVE_CONTROL_EXT_METHODS.sessionClose,
        params: {
          sessionId: sibling.sessionId,
          drainTimeoutMs: sessionCloseDrainBudgetMs(10_000),
        },
      });
      expect(bridge.sessionCount).toBe(0);
      expect(first.killed).toBe(true);
      await vi.advanceTimersByTimeAsync(0);
      await expect(
        bridge.spawnOrAttach({
          workspaceCwd: WS_A,
          sessionScope: 'thread',
        }),
      ).resolves.toMatchObject({ sessionId: SESS_A });
      expect(second.agent.newSessionCalls).toHaveLength(1);
    } finally {
      await bridge.shutdown();
      vi.useRealTimers();
    }
  });

  it('lets shutdown break a permanently hanging abandoned restore', async () => {
    vi.useFakeTimers();
    const handle = makeChannel({
      loadSessionImpl: () => new Promise<LoadSessionResponse>(() => {}),
    });
    const bridge = makeBridge({
      sessionScope: 'thread',
      sessionRestoreTimeoutMs: 20,
      channelFactory: async () => handle.channel,
    });
    try {
      await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const restore = bridge.loadSession({
        sessionId: 'restore-hangs-through-timeout',
        workspaceCwd: WS_A,
      });
      const outcome = restore.catch((error: unknown) => error);
      await advanceRestoreDeadline(20);
      expect(await outcome).toBeInstanceOf(SessionRestoreTimeoutError);

      await expect(bridge.shutdown()).resolves.toBeUndefined();
      expect(handle.killed).toBe(true);
    } finally {
      await bridge.shutdown();
      vi.useRealTimers();
    }
  });
});
