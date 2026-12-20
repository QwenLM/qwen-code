/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi } from 'vitest';
import type {
  LoadSessionResponse,
  NewSessionResponse,
} from '@agentclientprotocol/sdk';
import {
  RestoreInProgressError,
  SessionNotFoundError,
} from '../../bridgeErrors.js';
import {
  BridgeChannelClosedError,
  SessionRestoreTimeoutError,
  SERVE_CONTROL_EXT_METHODS,
} from '../../status.js';
import type { ChannelFactory } from '../../channel.js';
import type { BridgeTelemetry } from '../../bridgeOptions.js';
import {
  ACTIVE_WORK_CLOSE_TIMEOUT_MS,
  ACTIVE_WORK_LEGACY_HOLD_CATEGORIES,
  REQUESTED_SESSION_ID_META_KEY,
} from '../../bridgeTypes.js';
import {
  type ChannelHandle,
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
} from '../../internal/bridge-test-helpers.js';

describe('createAcpSessionBridge — session restore timeout and fencing', () => {
  it('does not surface an unhandledRejection when the channel exits after a successful restore', async () => {
    // Regression for the dangling-rejection bug: a closed-channel signal
    // that rejects with no observer once the restore has already won makes
    // Node 22 log `unhandledRejection`, and `--unhandled-rejections=throw`
    // deployments crash the daemon. The restore now races through
    // `raceChannelUnavailable`, whose per-channel signal fulfils with a
    // sentinel and never rejects, so no such promise is left behind.
    const handles: ChannelHandle[] = [];
    const factory: ChannelFactory = async () => {
      const h = makeChannel({ loadSessionImpl: () => ({}) });
      handles.push(h);
      return h.channel;
    };
    const bridge = makeBridge({ channelFactory: factory });

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const restored = await bridge.loadSession({
        sessionId: 'persisted-leak',
        workspaceCwd: WS_A,
      });
      expect(restored.attached).toBe(false);
      // Now resolve `channel.exited` AFTER the restore promise has
      // already settled. The channel's unavailability signal fires now;
      // nothing derived from it may surface as an `unhandledRejection`.
      handles[0]!.crash({ exitCode: null, signalCode: null });
      // Give the rejection a tick to surface if it were unhandled.
      await new Promise((r) => setTimeout(r, 50));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      await bridge.shutdown();
    }
  });

  it('shutdown awaits in-flight restores before resolving', async () => {
    // `shutdown()` adds `inFlightRestoreAwaits` to the wait list so
    // shutting the daemon down doesn't orphan a half-completed
    // restore. Verify by racing the restore-settled signal against
    // the shutdown-resolved signal: if shutdown is awaiting the
    // restore, the restore MUST settle first (or simultaneously
    // — `Promise.race` ties go to the earlier-registered handler,
    // which is the restore here).
    let releaseLoad: (() => void) | undefined;
    const factory: ChannelFactory = async () =>
      makeChannel({
        loadSessionImpl: () =>
          new Promise<LoadSessionResponse>((resolve) => {
            releaseLoad = () => resolve({});
          }),
      }).channel;
    const bridge = makeBridge({ channelFactory: factory });

    const restore = bridge.loadSession({
      sessionId: 'persisted-shutdown',
      workspaceCwd: WS_A,
    });
    for (let i = 0; i < 50 && !releaseLoad; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(releaseLoad).toBeDefined();

    const restoreFirst = restore
      .catch(() => undefined)
      .then(() => 'restore' as const);
    const shutdownFirst = bridge.shutdown().then(() => 'shutdown' as const);
    const winner = await Promise.race([restoreFirst, shutdownFirst]);
    expect(winner).toBe('restore');
    // Both must have settled cleanly by the end.
    await Promise.all([restoreFirst, shutdownFirst]);
  });

  it('times out an empty restore channel without stopping the bridge', async () => {
    vi.useFakeTimers();
    const first = makeChannel({
      loadSessionImpl: () => new Promise<LoadSessionResponse>(() => {}),
    });
    const second = makeChannel();
    const handles = [first, second];
    const restoreEvents = recordRestoreEvents();
    const bridge = makeBridge({
      sessionRestoreTimeoutMs: 20,
      channelFactory: async () => handles.shift()!.channel,
      telemetry: restoreEvents.telemetry,
    });

    try {
      const restore = bridge.loadSession({
        sessionId: 'restore-timeout-empty',
        workspaceCwd: WS_A,
      });
      const outcome = restore.catch((error: unknown) => error);
      await advanceRestoreDeadline(20);
      expect(await outcome).toMatchObject({
        name: 'SessionRestoreTimeoutError',
        sessionId: 'restore-timeout-empty',
        action: 'load',
        timeoutMs: 20,
      } satisfies Partial<SessionRestoreTimeoutError>);
      await vi.advanceTimersByTimeAsync(0);
      expect(first.killed).toBe(true);

      // The kill_empty decision has to be visible to operators, not just
      // correct — this is the signal the next #8678-shaped incident is read
      // through.
      expect(restoreEvents.named('public_result')).toEqual([
        expect.objectContaining({
          'qwen-code.daemon.session_restore.action': 'load',
          'qwen-code.daemon.session_restore.result': 'timeout',
          'qwen-code.daemon.session_restore.timeout_ms': 20,
          'qwen-code.daemon.session_restore.channel_was_empty': true,
          'session.id': 'restore-timeout-empty',
        }),
      ]);

      await expect(
        bridge.spawnOrAttach({ workspaceCwd: WS_A }),
      ).resolves.toMatchObject({ sessionId: SESS_A });
      expect(second.agent.newSessionCalls).toHaveLength(1);
    } finally {
      await bridge.shutdown();
      vi.useRealTimers();
    }
  });

  it.each(['load', 'resume'] as const)(
    'traces and injects context into session/%s',
    async (action) => {
      const handle = makeChannel();
      const spans: Array<{
        operation: string;
        attributes: Record<string, string | number | boolean>;
      }> = [];
      const timeline: string[] = [];
      const injectPromptContext = vi.fn(<T extends object>(request: T): T => {
        const meta =
          (request as { _meta?: Record<string, unknown> })._meta ?? {};
        return {
          ...request,
          _meta: { ...meta, 'qwen.telemetry.traceparent': 'restore-parent' },
        };
      });
      const telemetry: BridgeTelemetry = {
        captureContext: () => undefined,
        runWithContext: async (_captured, fn) => await fn(),
        withSpan: async (operation, attributes, fn) => {
          spans.push({ operation, attributes });
          return await fn();
        },
        event: (name, attributes) => {
          if (name === 'session.restore.public_result') {
            timeline.push(
              `public:${String(attributes['qwen-code.daemon.session_restore.result'])}`,
            );
          }
        },
        injectPromptContext,
      };
      const bridge = makeBridge({
        channelFactory: async () => handle.channel,
        telemetry,
        sessionLifecycle: (event) => {
          if (event.type === 'registered') timeline.push('registered');
        },
      });

      try {
        const request = {
          sessionId: `restore-trace-${action}`,
          workspaceCwd: WS_A,
        };
        if (action === 'load') {
          await bridge.loadSession(request);
          expect(handle.agent.loadSessionCalls[0]).toMatchObject({
            _meta: { 'qwen.telemetry.traceparent': 'restore-parent' },
          });
        } else {
          await bridge.resumeSession(request);
          expect(handle.agent.resumeSessionCalls[0]).toMatchObject({
            _meta: { 'qwen.telemetry.traceparent': 'restore-parent' },
          });
        }
        expect(injectPromptContext).toHaveBeenCalledOnce();
        expect(spans).toContainEqual({
          operation: 'session.restore',
          attributes: expect.objectContaining({
            'qwen-code.daemon.bridge.operation': `session.${action}`,
            'qwen-code.daemon.session_restore.action': action,
            'qwen-code.daemon.session_restore.timeout_ms': 60_000,
            'session.id': `restore-trace-${action}`,
          }),
        });
        expect(timeline).toEqual(['registered', 'public:success']);
      } finally {
        await bridge.shutdown();
      }
    },
  );

  it('lets transport close win when it settles before the restore deadline', async () => {
    const handle = makeChannel({
      loadSessionImpl: () => new Promise<LoadSessionResponse>(() => {}),
    });
    const bridge = makeBridge({
      sessionRestoreTimeoutMs: 1_000,
      channelFactory: async () => handle.channel,
    });
    const restore = bridge.loadSession({
      sessionId: 'restore-transport-closes-first',
      workspaceCwd: WS_A,
    });
    await vi.waitFor(() =>
      expect(handle.agent.loadSessionCalls).toHaveLength(1),
    );

    handle.crash({ exitCode: 1, signalCode: null });

    await expect(restore).rejects.toBeInstanceOf(BridgeChannelClosedError);
    await bridge.shutdown();
  });

  it('does not reap a timed-out restore channel during workspace control', async () => {
    vi.useFakeTimers();
    const lateRestore = deferred<LoadSessionResponse>();
    const workspaceControl = deferred<Record<string, unknown>>();
    const handle = makeChannel({
      loadSessionImpl: () => lateRestore.promise,
      extMethodImpl: (method) =>
        method === SERVE_CONTROL_EXT_METHODS.workspaceMemoryRememberAvailability
          ? workspaceControl.promise
          : {},
    });
    const bridge = makeBridge({
      sessionRestoreTimeoutMs: 20,
      // A positive idle budget matters here: with the default 0,
      // `startIdleTimer` kills the channel outright, which would stand in for
      // the reap junction this test is supposed to pin.
      channelIdleTimeoutMs: 60_000,
      channelFactory: async () => handle.channel,
    });
    try {
      const control = bridge.isWorkspaceMemoryRememberAvailable();
      await vi.advanceTimersByTimeAsync(0);
      expect(handle.agent.extMethodCalls).toContainEqual({
        method: SERVE_CONTROL_EXT_METHODS.workspaceMemoryRememberAvailability,
        params: { cwd: WS_A },
      });

      const restore = bridge.loadSession({
        sessionId: 'restore-timeout-workspace-control',
        workspaceCwd: WS_A,
      });
      const outcome = restore.catch((error: unknown) => error);
      await advanceRestoreDeadline(20);
      expect(await outcome).toBeInstanceOf(SessionRestoreTimeoutError);
      expect(handle.killed).toBe(false);

      // The deferral is only half the contract. Draining the control call
      // while the abandoned restore is still unsettled must actually fire the
      // reap junction in `withWorkspaceControl`'s finally — otherwise the
      // condemned channel lingers warm for the whole idle window, and on a
      // permanently hung restore the transport close that would release it
      // never happens.
      workspaceControl.resolve({ available: true });
      await expect(control).resolves.toBe(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(handle.killed).toBe(true);

      // With the channel gone, the late arrival settles through transport
      // close rather than a child round trip: no `session/close` is sent to a
      // process that is already being torn down.
      lateRestore.resolve({});
      await vi.advanceTimersByTimeAsync(0);
      expect(
        handle.agent.extMethodCalls.filter(
          (call) =>
            call.method === SERVE_CONTROL_EXT_METHODS.sessionClose &&
            call.params['sessionId'] === 'restore-timeout-workspace-control',
        ),
      ).toHaveLength(0);
    } finally {
      await bridge.shutdown();
      vi.useRealTimers();
    }
  });

  it('fences a shared timed-out restore until one late close settles', async () => {
    vi.useFakeTimers();
    const lateRestore = deferred<LoadSessionResponse>();
    const releaseAdmission = vi.fn();
    const handle = makeChannel({
      loadSessionImpl: () => lateRestore.promise,
      extMethodImpl: activeWorkCloseImpl,
    });
    const restoreEvents = recordRestoreEvents();
    const bridge = makeBridge({
      sessionScope: 'thread',
      maxSessions: 2,
      sessionRestoreTimeoutMs: 20,
      channelFactory: async () => handle.channel,
      telemetry: restoreEvents.telemetry,
      freshSessionAdmission: (context) =>
        context.operation === 'load'
          ? { release: releaseAdmission }
          : undefined,
    });
    try {
      const sibling = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const timedOut = bridge.loadSession({
        sessionId: 'restore-timeout-shared',
        workspaceCwd: WS_A,
      });
      const outcome = timedOut.catch((error: unknown) => error);
      await advanceRestoreDeadline(20);
      expect(await outcome).toBeInstanceOf(SessionRestoreTimeoutError);
      expect(handle.killed).toBe(false);
      expect(releaseAdmission).not.toHaveBeenCalled();
      const fenced = await bridge
        .loadSession({
          sessionId: 'restore-timeout-shared',
          workspaceCwd: WS_A,
        })
        .catch((error: unknown) => error);
      expect(fenced).toBeInstanceOf(RestoreInProgressError);
      // The fence outlives the public deadline, so it must be distinguishable
      // from an ordinary in-flight restore: a client that keeps retrying at
      // the 5s cadence would spin against a 409 it cannot clear.
      expect(fenced).toMatchObject({ reason: 'awaiting_abandoned_cleanup' });
      await expect(
        bridge.spawnOrAttach({
          workspaceCwd: WS_A,
          sessionScope: 'thread',
        }),
      ).rejects.toThrow(/session limit/i);
      await expect(
        bridge.sendPrompt(sibling.sessionId, {
          sessionId: sibling.sessionId,
          prompt: [{ type: 'text', text: 'still alive' }],
        }),
      ).resolves.toMatchObject({ stopReason: 'end_turn' });
      expect(() => bridge.getSessionSummary('restore-timeout-shared')).toThrow(
        SessionNotFoundError,
      );

      lateRestore.resolve({});
      await vi.advanceTimersByTimeAsync(0);
      expect(
        handle.agent.extMethodCalls.filter(
          (call) =>
            call.method === SERVE_CONTROL_EXT_METHODS.sessionClose &&
            call.params['sessionId'] === 'restore-timeout-shared',
        ),
      ).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(0);
      expect(releaseAdmission).toHaveBeenCalledOnce();

      // The fence_shared decision, the late arrival, and how it was cleaned up
      // are the trail an operator follows after a timeout; assert all three.
      expect(restoreEvents.named('public_result')).toEqual([
        expect.objectContaining({
          'qwen-code.daemon.session_restore.result': 'timeout',
          'qwen-code.daemon.session_restore.channel_was_empty': false,
          'session.id': 'restore-timeout-shared',
        }),
      ]);
      expect(restoreEvents.named('late_result')).toEqual([
        expect.objectContaining({
          'qwen-code.daemon.session_restore.result': 'success',
          'session.id': 'restore-timeout-shared',
        }),
      ]);
      expect(restoreEvents.named('cleanup')).toEqual([
        expect.objectContaining({
          'qwen-code.daemon.session_restore.cleanup_result': 'closed',
          'session.id': 'restore-timeout-shared',
        }),
      ]);

      await expect(
        bridge.loadSession({
          sessionId: 'restore-timeout-shared',
          workspaceCwd: WS_A,
        }),
      ).resolves.toMatchObject({ sessionId: 'restore-timeout-shared' });
    } finally {
      await bridge.shutdown();
      vi.useRealTimers();
    }
  });

  it('drains a settlement-overdue channel without waiting on its wedged child', async () => {
    // Regression for the interaction between the active-work close protocol
    // and the abandoned-restore bound. `confirmChildUnheld` normally asks the
    // child before closing a detached session, but a child wedged in a
    // non-cancellable restore is exactly the one that cannot answer — and on
    // an overdue channel that drain IS the teardown that releases the hung
    // request. If the drain waits on the child, the bound never fires.
    vi.useFakeTimers();
    const lateRestore = deferred<LoadSessionResponse>();
    const handle = makeChannel({
      // An old v1 child cannot report the newer shell category. Ordinary
      // cleanup must retain it, but once the restore lifecycle condemns this
      // channel the existing bounded force-recovery path still has to run.
      initializeImpl: () =>
        activeWorkInitializeResponse({
          categories: [...ACTIVE_WORK_LEGACY_HOLD_CATEGORIES],
        }),
      loadSessionImpl: () => lateRestore.promise,
      // The wedged child answers NO close at all — neither the hold probe nor
      // the plain agent close. An earlier version of this test let the plain
      // close succeed, which hid the real hazard: skipping the bounded probe
      // only helps if what replaces it is also bounded.
      extMethodImpl: (method) =>
        method === SERVE_CONTROL_EXT_METHODS.sessionClose
          ? new Promise<Record<string, unknown>>(() => {})
          : Promise.resolve({}),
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
        .loadSession({ sessionId: 'wedged', workspaceCwd: WS_A })
        .catch((error: unknown) => error);
      await advanceRestoreDeadline(20);
      expect(await timedOut).toBeInstanceOf(SessionRestoreTimeoutError);

      // One further budget with no settlement marks the channel overdue.
      await vi.advanceTimersByTimeAsync(20);
      expect(handle.killed).toBe(false);

      // The last client leaves the sibling. Every close the bridge sends this
      // child goes unanswered, so the detach must not be able to wait on one
      // forever — `detachClient` itself has to return, or `POST /detach` hangs
      // too and nothing ever drains.
      const detached = bridge.detachClient(sibling.sessionId, sibling.clientId);
      let detachSettled = false;
      void detached.then(
        () => {
          detachSettled = true;
        },
        () => {
          detachSettled = true;
        },
      );
      await vi.advanceTimersByTimeAsync(ACTIVE_WORK_CLOSE_TIMEOUT_MS);
      await detached;
      expect(detachSettled).toBe(true);

      // The bounded close expiring is an unknown outcome, which recovers by
      // killing the channel — and that teardown is what the drain was waiting
      // for.
      await vi.advanceTimersByTimeAsync(0);
      expect(handle.killed).toBe(true);
    } finally {
      lateRestore.reject(new Error('channel torn down'));
      await bridge.shutdown();
      vi.useRealTimers();
    }
  });

  it('refuses a caller-supplied id that a restore still owns', async () => {
    vi.useFakeTimers();
    const lateRestore = deferred<LoadSessionResponse>();
    const handle = makeChannel({
      loadSessionImpl: () => lateRestore.promise,
    });
    const bridge = makeBridge({
      sessionScope: 'thread',
      maxSessions: 5,
      sessionRestoreTimeoutMs: 20,
      channelFactory: async () => handle.channel,
    });
    try {
      // Sibling keeps the channel off the empty-reap path.
      await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const timedOut = bridge
        .loadSession({ sessionId: 'contested', workspaceCwd: WS_A })
        .catch((error: unknown) => error);

      // While the restore is still active.
      const duringActive = await bridge
        .spawnOrAttach({
          workspaceCwd: WS_A,
          sessionScope: 'thread',
          sessionId: 'contested',
        })
        .catch((error: unknown) => error);
      expect(duringActive).toBeInstanceOf(RestoreInProgressError);
      // The caller issued a spawn, so that is what the 409 must name — both
      // for log readers and for the endpoint the retry instruction points at.
      expect(duringActive).toMatchObject({
        reason: 'restore_in_progress',
        activeAction: 'load',
        requestedAction: 'spawn',
      });
      expect((duringActive as Error).message).toContain('retry the spawn');

      await advanceRestoreDeadline(20);
      expect(await timedOut).toBeInstanceOf(SessionRestoreTimeoutError);

      // And after the deadline, while the abandoned restore is still fenced.
      // Admitting it here would hand the new session an id whose events the
      // fence silently drops and whose late cleanup would close it.
      const duringAbandoned = await bridge
        .spawnOrAttach({
          workspaceCwd: WS_A,
          sessionScope: 'thread',
          sessionId: 'contested',
        })
        .catch((error: unknown) => error);
      expect(duringAbandoned).toBeInstanceOf(RestoreInProgressError);
      expect(duringAbandoned).toMatchObject({
        reason: 'awaiting_abandoned_cleanup',
      });
    } finally {
      lateRestore.reject(new Error('channel torn down'));
      await bridge.shutdown();
      vi.useRealTimers();
    }
  });

  it('reserves a caller-supplied id against concurrent restores until spawn settles', async () => {
    const requestedSpawn = deferred<NewSessionResponse>();
    const handle = makeChannel({
      newSessionImpl: (params) => {
        const requestedSessionId =
          typeof params._meta === 'object' && params._meta !== null
            ? (params._meta as Record<string, unknown>)[
                REQUESTED_SESSION_ID_META_KEY
              ]
            : undefined;
        return requestedSessionId === 'registration-race'
          ? requestedSpawn.promise
          : {
              sessionId: `sess:${params.cwd}#${handle.agent.newSessionCalls.length}`,
            };
      },
    });
    const bridge = makeBridge({
      sessionScope: 'thread',
      maxSessions: 5,
      channelFactory: async () => handle.channel,
    });
    try {
      await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const spawning = bridge
        .spawnOrAttach({
          workspaceCwd: WS_A,
          sessionScope: 'thread',
          sessionId: 'registration-race',
        })
        .catch((error: unknown) => error);
      await vi.waitFor(() => {
        expect(handle.agent.newSessionCalls).toHaveLength(2);
      });

      const racedRestore = await bridge
        .loadSession({
          sessionId: 'registration-race',
          workspaceCwd: WS_A,
        })
        .catch((error: unknown) => error);
      expect(racedRestore).toBeInstanceOf(RestoreInProgressError);
      expect(racedRestore).toMatchObject({
        reason: 'restore_in_progress',
        activeAction: 'spawn',
        requestedAction: 'load',
      });
      const racedSpawn = await bridge
        .spawnOrAttach({
          workspaceCwd: WS_A,
          sessionScope: 'thread',
          sessionId: 'registration-race',
        })
        .catch((error: unknown) => error);
      expect(racedSpawn).toMatchObject({
        reason: 'restore_in_progress',
        activeAction: 'spawn',
        requestedAction: 'spawn',
      });
      expect(handle.agent.newSessionCalls).toHaveLength(2);

      requestedSpawn.reject(new Error('spawn failed'));
      await expect(spawning).resolves.toMatchObject({ code: -32603 });

      const retried = await bridge.loadSession({
        sessionId: 'registration-race',
        workspaceCwd: WS_A,
      });
      expect(retried.sessionId).toBe('registration-race');
    } finally {
      await bridge.shutdown();
    }
  });

  it('hands a settled abandoned id to a caller-supplied spawn before newSession events', async () => {
    vi.useFakeTimers();
    const lateRestore = deferred<LoadSessionResponse>();
    const handle = makeChannel({
      loadSessionImpl: () => lateRestore.promise,
      extMethodImpl: activeWorkCloseImpl,
      newSessionImpl: async (params) => {
        const requestedSessionId =
          typeof params._meta === 'object' && params._meta !== null
            ? (params._meta as Record<string, unknown>)[
                REQUESTED_SESSION_ID_META_KEY
              ]
            : undefined;
        if (requestedSessionId === 'settled-retry') {
          await handle.agentConnection.extNotification(
            'qwen/notify/session/mcp-budget-event',
            {
              v: 1,
              sessionId: requestedSessionId,
              kind: 'budget_warning',
              liveCount: 4,
              reservedCount: 4,
              budget: 4,
              thresholdRatio: 0.75,
              mode: 'warn',
            },
          );
          return { sessionId: requestedSessionId };
        }
        return {
          sessionId: `sess:${params.cwd}#${handle.agent.newSessionCalls.length}`,
        };
      },
    });
    const bridge = makeBridge({
      sessionScope: 'thread',
      maxSessions: 5,
      sessionRestoreTimeoutMs: 20,
      channelFactory: async () => handle.channel,
    });
    try {
      await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const timedOut = bridge
        .loadSession({ sessionId: 'settled-retry', workspaceCwd: WS_A })
        .catch((error: unknown) => error);
      await advanceRestoreDeadline(20);
      expect(await timedOut).toBeInstanceOf(SessionRestoreTimeoutError);

      lateRestore.resolve({});
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(0);

      const retried = await bridge.spawnOrAttach({
        workspaceCwd: WS_A,
        sessionScope: 'thread',
        sessionId: 'settled-retry',
      });
      expect(retried.sessionId).toBe('settled-retry');

      const events = bridge
        .subscribeEvents(retried.sessionId, { lastEventId: 0 })
        [Symbol.asyncIterator]();
      await expect(events.next()).resolves.toMatchObject({
        value: { type: 'mcp_budget_warning' },
      });
    } finally {
      await bridge.shutdown();
      vi.useRealTimers();
    }
  });

  it('purges requested-id startup events when the child registers another id', async () => {
    vi.useFakeTimers();
    const lateRestore = deferred<LoadSessionResponse>();
    const handle = makeChannel({
      loadSessionImpl: () => lateRestore.promise,
      extMethodImpl: activeWorkCloseImpl,
      newSessionImpl: async (params) => {
        const requestedSessionId =
          typeof params._meta === 'object' && params._meta !== null
            ? (params._meta as Record<string, unknown>)[
                REQUESTED_SESSION_ID_META_KEY
              ]
            : undefined;
        if (requestedSessionId === 'not-reclaimed') {
          await handle.agentConnection.extNotification(
            'qwen/notify/session/mcp-budget-event',
            {
              v: 1,
              sessionId: requestedSessionId,
              kind: 'budget_warning',
              liveCount: 4,
              reservedCount: 4,
              budget: 4,
              thresholdRatio: 0.75,
              mode: 'warn',
            },
          );
          return { sessionId: 'different-child-id' };
        }
        return {
          sessionId: `sess:${params.cwd}#${handle.agent.newSessionCalls.length}`,
        };
      },
    });
    const bridge = makeBridge({
      sessionScope: 'thread',
      maxSessions: 5,
      sessionRestoreTimeoutMs: 20,
      channelFactory: async () => handle.channel,
    });
    try {
      await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const timedOut = bridge
        .loadSession({ sessionId: 'not-reclaimed', workspaceCwd: WS_A })
        .catch((error: unknown) => error);
      await advanceRestoreDeadline(20);
      expect(await timedOut).toBeInstanceOf(SessionRestoreTimeoutError);

      lateRestore.resolve({});
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(0);

      const different = await bridge.spawnOrAttach({
        workspaceCwd: WS_A,
        sessionScope: 'thread',
        sessionId: 'not-reclaimed',
      });
      expect(different.sessionId).toBe('different-child-id');

      const loaded = await bridge.loadSession({
        sessionId: 'not-reclaimed',
        workspaceCwd: WS_A,
      });
      const events = bridge
        .subscribeEvents(loaded.sessionId, { lastEventId: 0 })
        [Symbol.asyncIterator]();
      await expect(events.next()).resolves.toMatchObject({
        value: { type: 'replay_complete' },
      });
    } finally {
      await bridge.shutdown();
      vi.useRealTimers();
    }
  });

  it('never closes or fences an id a live session has reclaimed', async () => {
    vi.useFakeTimers();
    const lateRestore = deferred<LoadSessionResponse>();
    // A buggy or hostile child can hand back an id the bridge did not ask
    // for, which is how a registration can still land on an abandoned id
    // despite the request-level guard above.
    const handle = makeChannel({
      loadSessionImpl: () => lateRestore.promise,
      newSessionImpl: (p) =>
        p.cwd === WS_A && handle.agent.newSessionCalls.length === 2
          ? { sessionId: 'reclaimed' }
          : {
              sessionId: `sess:${p.cwd}#${handle.agent.newSessionCalls.length}`,
            },
    });
    const bridge = makeBridge({
      sessionScope: 'thread',
      maxSessions: 5,
      sessionRestoreTimeoutMs: 20,
      channelFactory: async () => handle.channel,
    });
    try {
      await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const timedOut = bridge
        .loadSession({ sessionId: 'reclaimed', workspaceCwd: WS_A })
        .catch((error: unknown) => error);
      await advanceRestoreDeadline(20);
      expect(await timedOut).toBeInstanceOf(SessionRestoreTimeoutError);

      const usurper = await bridge.spawnOrAttach({
        workspaceCwd: WS_A,
        sessionScope: 'thread',
      });
      expect(usurper.sessionId).toBe('reclaimed');

      // The fence must not outlive the abandoned attempt: this session owns
      // the id now, and a standing fence would silently drop everything the
      // child sends it.
      const events = bridge
        .subscribeEvents('reclaimed', { lastEventId: 0 })
        [Symbol.asyncIterator]();
      await expect(events.next()).resolves.toMatchObject({
        value: { type: 'replay_complete' },
      });
      const delivered = events.next();
      await handle.agentConnection.sessionUpdate({
        sessionId: 'reclaimed',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'mine now' },
        },
      });
      await vi.advanceTimersByTimeAsync(0);
      await expect(delivered).resolves.toMatchObject({
        value: { type: 'session_update' },
      });

      // The late result must not clean up an id it no longer owns.
      lateRestore.resolve({});
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(0);
      expect(
        handle.agent.extMethodCalls.filter(
          (call) =>
            call.method === SERVE_CONTROL_EXT_METHODS.sessionClose &&
            call.params['sessionId'] === 'reclaimed',
        ),
      ).toHaveLength(0);
      expect(() => bridge.getSessionSummary('reclaimed')).not.toThrow();
    } finally {
      await bridge.shutdown();
      vi.useRealTimers();
    }
  });
});
