/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, it, expect, vi } from 'vitest';
import { PROTOCOL_VERSION } from '@agentclientprotocol/sdk';
import type { InitializeResponse } from '@agentclientprotocol/sdk';
import {
  SessionLimitExceededError,
  SessionNotFoundError,
} from './bridgeErrors.js';
import { SERVE_CONTROL_EXT_METHODS } from './status.js';
import {
  ACTIVE_WORK_CLOSE_IF_UNHELD_PARAM,
  ACTIVE_WORK_CLOSE_TIMEOUT_MS,
  ACTIVE_WORK_HEARTBEAT_INTERVAL_MS,
  ACTIVE_WORK_HEARTBEAT_META_KEY,
  ACTIVE_WORK_HEARTBEAT_VERSION,
  ACTIVE_WORK_HOLD_CATEGORIES,
  type AcpSessionBridge,
} from './bridgeTypes.js';
import { DEFAULT_IDLE_EVICTION_MIN_IDLE_MS } from './idle-session-eviction.js';
import { makeBridge, makeChannel, WS_A } from './internal/testUtils.js';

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

  it('allows a subscribe during a conditional-close probe and refuses it once teardown begins', async () => {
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
          // that follows the grant does not. Gate them separately so the
          // teardown can be held after `closing` is set but before the entry
          // leaves `byId`.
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
      // The child has not answered yet, so the session may still survive the
      // probe: a reconnecting client must not be handed a terminal 404.
      const duringProbe = openSseSubscription(bridge, old.sessionId);
      probeFinish.resolve();
      await teardownStarted.promise;
      // Teardown has begun (`closing` set) but the entry is still registered,
      // so this refusal must come from the closing guard, not a missing entry.
      expect(bridge.sessionCount).toBe(1);
      const refusal = (() => {
        try {
          bridge.subscribeEvents(old.sessionId);
          return undefined;
        } catch (error) {
          return error;
        }
      })();
      expect(refusal).toBeInstanceOf(SessionNotFoundError);
      expect((refusal as SessionNotFoundError).code).toBe('session_closing');
      teardownFinish.resolve();
      await spawning;
      await duringProbe.close();
    } finally {
      probeFinish.resolve();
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
});
