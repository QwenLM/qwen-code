/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, it, expect, vi } from 'vitest';
import { PROTOCOL_VERSION, RequestError } from '@agentclientprotocol/sdk';
import type { InitializeResponse } from '@agentclientprotocol/sdk';
import {
  SessionLimitExceededError,
  SessionNotFoundError,
} from '../../bridgeErrors.js';
import { SERVE_CONTROL_EXT_METHODS } from '../../status.js';
import {
  ACTIVE_WORK_CLOSE_IF_UNHELD_PARAM,
  ACTIVE_WORK_CLOSE_TIMEOUT_MS,
  ACTIVE_WORK_HEARTBEAT_INTERVAL_MS,
  ACTIVE_WORK_HEARTBEAT_META_KEY,
  ACTIVE_WORK_HEARTBEAT_VERSION,
  ACTIVE_WORK_HOLD_CATEGORIES,
  type AcpSessionBridge,
} from '../../bridgeTypes.js';
import { DEFAULT_IDLE_EVICTION_MIN_IDLE_MS } from '../../idle-session-eviction.js';
import { makeBridge, makeChannel, WS_A } from '../../internal/testUtils.js';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function activeWorkInitializeResponse(): InitializeResponse {
  return {
    protocolVersion: PROTOCOL_VERSION,
    agentInfo: { name: 'active-work-agent', version: '0' },
    authMethods: [],
    agentCapabilities: {},
    _meta: {
      [ACTIVE_WORK_HEARTBEAT_META_KEY]: {
        v: ACTIVE_WORK_HEARTBEAT_VERSION,
        intervalMs: ACTIVE_WORK_HEARTBEAT_INTERVAL_MS,
        categories: [...ACTIVE_WORK_HOLD_CATEGORIES],
      },
    },
  };
}

function openSseSubscription(
  bridge: AcpSessionBridge,
  sessionId: string,
): { close(): Promise<void> } {
  const iter = bridge.subscribeEvents(sessionId)[Symbol.asyncIterator]();
  const pending = iter.next().catch(() => undefined);
  return {
    async close() {
      await iter.return?.();
      await pending;
    },
  };
}

describe('subscribe guard across a conditional close', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('serves subscribes during a conditional close, delivers session_closed on commit, and refuses after deregistration', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-10T00:00:00.000Z'));
    const probeStarted = deferred<void>();
    const probeFinish = deferred<void>();
    const teardownStarted = deferred<void>();
    const teardownFinish = deferred<void>();
    const handle = makeChannel({
      sessionIdPrefix: 'closing-subscriber',
      initializeImpl: () => activeWorkInitializeResponse(),
      extMethodImpl: async (method, params) => {
        if (method === SERVE_CONTROL_EXT_METHODS.sessionClose) {
          // The bounded hold probe carries `onlyIfUnheld`; the agent close
          // that follows the grant does not. Gate them separately so both
          // windows (pre-grant probe and child-refusable teardown round trip)
          // are exercised while the entry is still registered in `byId`.
          if (params[ACTIVE_WORK_CLOSE_IF_UNHELD_PARAM] === true) {
            probeStarted.resolve();
            await probeFinish.promise;
            return { closed: true };
          }
          teardownStarted.resolve();
          await teardownFinish.promise;
          return { closed: true };
        }
        return {};
      },
    });
    let channelSeq = 0;
    const bridge = makeBridge({
      channelFactory: async () => {
        channelSeq++;
        if (channelSeq === 1) return handle.channel;
        return makeChannel({
          initializeImpl: () => activeWorkInitializeResponse(),
        }).channel;
      },
      maxSessions: 1,
      sessionScope: 'thread',
      sessionReapIntervalMs: 0,
    });
    try {
      const old = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await vi.advanceTimersByTimeAsync(
        DEFAULT_IDLE_EVICTION_MIN_IDLE_MS + 1_000,
      );
      const spawning = bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await probeStarted.promise;
      // Neither the conditional-close probe nor the child-refusable teardown
      // round trip may hand a reconnecting client a terminal 404.
      const duringProbe = openSseSubscription(bridge, old.sessionId);
      probeFinish.resolve();
      await teardownStarted.promise;
      expect(bridge.sessionCount).toBe(1);
      const duringTeardownTypes: string[] = [];
      const duringTeardownIter = bridge
        .subscribeEvents(old.sessionId)
        [Symbol.asyncIterator]();
      const drainDuringTeardown = (async () => {
        while (true) {
          const step = await duringTeardownIter.next();
          if (step.done) break;
          duringTeardownTypes.push(step.value.type);
        }
      })();
      teardownFinish.resolve();
      await spawning;
      await drainDuringTeardown;
      expect(duringTeardownTypes).toContain('session_closed');
      await duringProbe.close();

      // Once teardown commits and deregisters the entry, a new subscribe fails
      // cleanly with session_not_found.
      const afterClose = (() => {
        try {
          bridge.subscribeEvents(old.sessionId);
          return undefined;
        } catch (error) {
          return error;
        }
      })();
      expect(afterClose).toBeInstanceOf(SessionNotFoundError);
      expect((afterClose as SessionNotFoundError).code).toBe(
        'session_not_found',
      );
    } finally {
      probeFinish.resolve();
      teardownFinish.resolve();
      await bridge.shutdown();
    }
  });

  it('keeps a subscribe alive when the child definitively refuses the teardown round trip', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-10T00:00:00.000Z'));
    const teardownStarted = deferred<void>();
    const teardownFinish = deferred<void>();
    const handle = makeChannel({
      sessionIdPrefix: 'refused-teardown-subscriber',
      initializeImpl: () => activeWorkInitializeResponse(),
      extMethodImpl: async (method, params) => {
        if (method === SERVE_CONTROL_EXT_METHODS.sessionClose) {
          if (params[ACTIVE_WORK_CLOSE_IF_UNHELD_PARAM] === true) {
            return { closed: true };
          }
          teardownStarted.resolve();
          await teardownFinish.promise;
          throw new RequestError(-32000, 'child refused teardown');
        }
        return {};
      },
    });
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      sessionReapIntervalMs: 0,
    });
    try {
      const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const closing = bridge.closeSession(session.sessionId, undefined, {
        closeIfUnheld: true,
      });
      await teardownStarted.promise;

      // `entry.closing` is true while `notifyAgentSessionClose` is in flight,
      // yet the child can still refuse with a definitive RequestError and keep
      // the session live. Subscribing here must succeed instead of returning a
      // terminal 404.
      const iter = bridge
        .subscribeEvents(session.sessionId)
        [Symbol.asyncIterator]();
      teardownFinish.resolve();
      await closing;
      expect(bridge.sessionCount).toBe(1);

      // The surviving subscription continues receiving live events from the
      // kept session with no spurious session_closed terminal.
      const nextEvent = iter.next();
      await handle.agentConnection.sessionUpdate({
        sessionId: session.sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'still-live-after-refusal' },
        },
      });
      const step = await nextEvent;
      expect(step.done).toBe(false);
      expect(step.value?.type).toBe('session_update');
      await iter.return?.();
    } finally {
      teardownFinish.resolve();
      await bridge.shutdown();
    }
  });

  it('keeps a session subscribable after the child refuses the conditional close', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-10T00:00:00.000Z'));
    const closeStarted = deferred<void>();
    const closeFinish = deferred<void>();
    const handle = makeChannel({
      sessionIdPrefix: 'refused-subscriber',
      initializeImpl: () => activeWorkInitializeResponse(),
      extMethodImpl: async (method) => {
        if (method === SERVE_CONTROL_EXT_METHODS.sessionClose) {
          closeStarted.resolve();
          await closeFinish.promise;
          return {
            closed: false,
            holds: [{ id: 'shell-1', category: 'shell' }],
          };
        }
        return {};
      },
    });
    let channelSeq = 0;
    const bridge = makeBridge({
      channelFactory: async () => {
        channelSeq++;
        if (channelSeq === 1) return handle.channel;
        return makeChannel({
          initializeImpl: () => activeWorkInitializeResponse(),
        }).channel;
      },
      maxSessions: 1,
      sessionScope: 'thread',
      sessionReapIntervalMs: 0,
    });
    try {
      const old = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await vi.advanceTimersByTimeAsync(
        DEFAULT_IDLE_EVICTION_MIN_IDLE_MS + 1_000,
      );
      const spawning = bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const spawnResult = spawning.then(
        () => undefined,
        (error: unknown) => error,
      );
      await closeStarted.promise;
      const duringProbe = openSseSubscription(bridge, old.sessionId);
      closeFinish.resolve();
      expect(await spawnResult).toBeInstanceOf(SessionLimitExceededError);
      expect(bridge.sessionCount).toBe(1);
      expect(() => bridge.getSessionSummary(old.sessionId)).not.toThrow();
      const afterRefusal = openSseSubscription(bridge, old.sessionId);
      await afterRefusal.close();
      await duringProbe.close();
    } finally {
      closeFinish.resolve();
      await bridge.shutdown();
    }
  });

  it('keeps the deferred close armed when a reconnect lands during a close probe', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-10T00:00:00.000Z'));
    const firstProbe = deferred<void>();
    let closeCalls = 0;
    const handle = makeChannel({
      sessionIdPrefix: 'probe-reconnect',
      initializeImpl: () => activeWorkInitializeResponse(),
      extMethodImpl: async (method) => {
        if (method === SERVE_CONTROL_EXT_METHODS.sessionClose) {
          closeCalls++;
          // The first probe never answers in time. A first timeout earns no
          // backoff and adopts no hold, so the session stays a closable
          // candidate once the probe is refused.
          if (closeCalls === 1) {
            await firstProbe.promise;
            return { closed: false };
          }
          return { closed: true };
        }
        return {};
      },
    });
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      sessionPromptSettledCloseGraceMs: 30_000,
      sessionReapIntervalMs: 0,
    });
    try {
      const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await bridge.sendPrompt(session.sessionId, {
        sessionId: session.sessionId,
        prompt: [{ type: 'text', text: 'hi' }],
      });
      await bridge.detachClient(session.sessionId, session.clientId);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(bridge.sessionCount).toBe(1);

      const probing = bridge.closeSession(session.sessionId, undefined, {
        closeIfUnheld: true,
      });
      await vi.advanceTimersByTimeAsync(1_000);
      const reconnect = openSseSubscription(bridge, session.sessionId);
      await reconnect.close();
      await vi.advanceTimersByTimeAsync(ACTIVE_WORK_CLOSE_TIMEOUT_MS);
      await probing;
      expect(bridge.sessionCount).toBe(1);

      // The reconnect must not strand the deferred close until the idle-TTL
      // reaper: the original grace deadline still closes the session.
      await vi.advanceTimersByTimeAsync(20_000);
      await vi.waitFor(() => {
        expect(bridge.sessionCount).toBe(0);
      });
    } finally {
      firstProbe.resolve();
      await bridge.shutdown();
    }
  });

  it('closes after a refused probe that spanned the grace deadline', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-10T00:00:00.000Z'));
    const firstProbe = deferred<void>();
    let closeCalls = 0;
    const handle = makeChannel({
      sessionIdPrefix: 'probe-spanning-deadline',
      initializeImpl: () => activeWorkInitializeResponse(),
      extMethodImpl: async (method) => {
        if (method === SERVE_CONTROL_EXT_METHODS.sessionClose) {
          closeCalls++;
          if (closeCalls === 1) {
            await firstProbe.promise;
            return { closed: false };
          }
          return { closed: true };
        }
        return {};
      },
    });
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      sessionPromptSettledCloseGraceMs: 30_000,
      sessionReapIntervalMs: 0,
    });
    try {
      const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await bridge.sendPrompt(session.sessionId, {
        sessionId: session.sessionId,
        prompt: [{ type: 'text', text: 'hi' }],
      });
      await bridge.detachClient(session.sessionId, session.clientId);
      // Start the probe 5s before the grace deadline so the deadline expires
      // INSIDE the probe window: the expiry no-ops against the in-flight flag
      // and consumes the stamp, leaving no timer to re-arm after a refusal.
      await vi.advanceTimersByTimeAsync(25_000);
      const probing = bridge.closeSession(session.sessionId, undefined, {
        closeIfUnheld: true,
      });
      await vi.advanceTimersByTimeAsync(ACTIVE_WORK_CLOSE_TIMEOUT_MS);
      await probing;

      // The refused probe must re-evaluate the expired grace once instead of
      // stranding the session until the idle-TTL reaper.
      await vi.advanceTimersByTimeAsync(1_000);
      await vi.waitFor(() => {
        expect(bridge.sessionCount).toBe(0);
      });
      // Exactly one re-evaluation: the timed-out probe, the re-evaluation's
      // granted probe, and the agent close. A re-probe loop would exceed this.
      expect(closeCalls).toBe(3);
    } finally {
      firstProbe.resolve();
      await bridge.shutdown();
    }
  });

  it('re-arms the grace after a refused probe swallowed a reconnect cancel', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-10T00:00:00.000Z'));
    const firstProbe = deferred<void>();
    let closeCalls = 0;
    const handle = makeChannel({
      sessionIdPrefix: 'probe-swallowed-cancel',
      initializeImpl: () => activeWorkInitializeResponse(),
      extMethodImpl: async (method) => {
        if (method === SERVE_CONTROL_EXT_METHODS.sessionClose) {
          closeCalls++;
          if (closeCalls === 1) {
            await firstProbe.promise;
            return { closed: false };
          }
          return { closed: true };
        }
        return {};
      },
    });
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      sessionPromptSettledCloseGraceMs: 30_000,
      sessionReapIntervalMs: 0,
    });
    try {
      const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await bridge.sendPrompt(session.sessionId, {
        sessionId: session.sessionId,
        prompt: [{ type: 'text', text: 'hi' }],
      });
      await bridge.detachClient(session.sessionId, session.clientId);
      await vi.advanceTimersByTimeAsync(5_000);
      // Reconnect BEFORE any probe: cancelling the timer here is legitimate.
      const reconnect = openSseSubscription(bridge, session.sessionId);
      await vi.advanceTimersByTimeAsync(5_000);
      const probing = bridge.closeSession(session.sessionId, undefined, {
        closeIfUnheld: true,
      });
      await vi.advanceTimersByTimeAsync(2_000);
      // Disconnect mid-probe: onLastSubscriberRemoved cannot re-arm the timer
      // while the close is authorized, so the refusal must restore it.
      await reconnect.close();
      await vi.advanceTimersByTimeAsync(ACTIVE_WORK_CLOSE_TIMEOUT_MS);
      await probing;
      expect(bridge.sessionCount).toBe(1);

      await vi.advanceTimersByTimeAsync(10_000);
      await vi.waitFor(() => {
        expect(bridge.sessionCount).toBe(0);
      });
    } finally {
      firstProbe.resolve();
      await bridge.shutdown();
    }
  });

  it('does not re-probe when the grace stamp was already consumed', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-10T00:00:00.000Z'));
    const hang = deferred<void>();
    let closeCalls = 0;
    const handle = makeChannel({
      sessionIdPrefix: 'probe-consumed-stamp',
      initializeImpl: () => activeWorkInitializeResponse(),
      extMethodImpl: async (method) => {
        if (method === SERVE_CONTROL_EXT_METHODS.sessionClose) {
          closeCalls++;
          if (closeCalls <= 2) {
            await hang.promise;
            return { closed: false };
          }
          return { closed: true };
        }
        return {};
      },
    });
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      sessionPromptSettledCloseGraceMs: 30_000,
      sessionReapIntervalMs: 0,
    });
    try {
      const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await bridge.sendPrompt(session.sessionId, {
        sessionId: session.sessionId,
        prompt: [{ type: 'text', text: 'hi' }],
      });
      await bridge.detachClient(session.sessionId, session.clientId);
      // The grace expires and its probe times out, consuming the stamp while
      // the session survives (first failure: no backoff, no adopted hold).
      await vi.advanceTimersByTimeAsync(30_000 + ACTIVE_WORK_CLOSE_TIMEOUT_MS);
      expect(bridge.sessionCount).toBe(1);
      expect(closeCalls).toBe(1);

      const probing = bridge.closeSession(session.sessionId, undefined, {
        closeIfUnheld: true,
      });
      await vi.advanceTimersByTimeAsync(ACTIVE_WORK_CLOSE_TIMEOUT_MS);
      await probing;
      // No stamp was consumed by THIS probe, so it must not trigger another
      // one: a null-stamp refusal is left to the next snapshot or the reaper.
      expect(bridge.sessionCount).toBe(1);
      expect(closeCalls).toBe(2);
    } finally {
      hang.resolve();
      await bridge.shutdown();
    }
  });

  it('does not re-arm the grace timer while a subscriber is still watching after a refused probe', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-10T00:00:00.000Z'));
    const firstProbe = deferred<void>();
    let closeCalls = 0;
    const handle = makeChannel({
      sessionIdPrefix: 'probe-subscriber-still-connected',
      initializeImpl: () => activeWorkInitializeResponse(),
      extMethodImpl: async (method) => {
        if (method === SERVE_CONTROL_EXT_METHODS.sessionClose) {
          closeCalls++;
          if (closeCalls === 1) {
            await firstProbe.promise;
            return { closed: false };
          }
          return { closed: true };
        }
        return {};
      },
    });
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      sessionPromptSettledCloseGraceMs: 30_000,
      sessionReapIntervalMs: 0,
    });
    try {
      const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await bridge.sendPrompt(session.sessionId, {
        sessionId: session.sessionId,
        prompt: [{ type: 'text', text: 'hi' }],
      });
      await bridge.detachClient(session.sessionId, session.clientId);
      await vi.advanceTimersByTimeAsync(5_000);
      // Subscriber stays connected through the refused probe AND past the
      // original T0+30s grace deadline. Re-arming the timer while subscribed
      // would let the timer wipe detachedRetention at T0+30s and grant a
      // brand-new 30s grace when the subscriber finally disconnects at T0+35s.
      const watching = openSseSubscription(bridge, session.sessionId);
      await vi.advanceTimersByTimeAsync(5_000);
      const probing = bridge.closeSession(session.sessionId, undefined, {
        closeIfUnheld: true,
      });
      await vi.advanceTimersByTimeAsync(ACTIVE_WORK_CLOSE_TIMEOUT_MS);
      await probing;
      await vi.advanceTimersByTimeAsync(15_000);
      expect(bridge.sessionCount).toBe(1);

      await watching.close();
      await vi.advanceTimersByTimeAsync(1_000);
      await vi.waitFor(() => {
        expect(bridge.sessionCount).toBe(0);
      });
    } finally {
      firstProbe.resolve();
      await bridge.shutdown();
    }
  });

  it('does not immediately re-close after a granted probe whose teardown was definitively refused', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-10T00:00:00.000Z'));
    const probeHold = deferred<void>();
    let closeCalls = 0;
    const handle = makeChannel({
      sessionIdPrefix: 'granted-probe-refused-teardown',
      initializeImpl: () => activeWorkInitializeResponse(),
      extMethodImpl: async (method, params) => {
        if (method === SERVE_CONTROL_EXT_METHODS.sessionClose) {
          closeCalls++;
          if (params[ACTIVE_WORK_CLOSE_IF_UNHELD_PARAM] === true) {
            await probeHold.promise;
            return { closed: true };
          }
          throw new RequestError(-32000, 'child refused teardown');
        }
        return {};
      },
    });
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      sessionPromptSettledCloseGraceMs: 30_000,
      sessionReapIntervalMs: 0,
    });
    try {
      const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await bridge.sendPrompt(session.sessionId, {
        sessionId: session.sessionId,
        prompt: [{ type: 'text', text: 'hi' }],
      });
      await bridge.detachClient(session.sessionId, session.clientId);
      // Start the probe at +25s and hold it past the +30s grace deadline so
      // the expiry consumes the stamp before the child grants the probe, then
      // refuses the teardown with a definitive RequestError.
      await vi.advanceTimersByTimeAsync(25_000);
      const probing = bridge.closeSession(session.sessionId, undefined, {
        closeIfUnheld: true,
      });
      await vi.advanceTimersByTimeAsync(6_000);
      probeHold.resolve();
      await probing;
      await vi.advanceTimersByTimeAsync(1_000);

      // The probe itself was granted (`probeRefused === false`), so finally
      // must honor closeSessionImpl's no-retry contract and issue no 3rd call.
      expect(bridge.sessionCount).toBe(1);
      expect(closeCalls).toBe(2);
    } finally {
      probeHold.resolve();
      await bridge.shutdown();
    }
  });
});
