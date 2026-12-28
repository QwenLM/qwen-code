/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { PROTOCOL_VERSION } from '@agentclientprotocol/sdk';
import type {
  InitializeResponse,
  PromptResponse,
} from '@agentclientprotocol/sdk';
import { SessionLimitExceededError } from '../bridgeErrors.js';
import { SERVE_CONTROL_EXT_METHODS } from '../status.js';
import type { BridgeEvent } from '../eventBus.js';
import {
  ACTIVE_WORK_CLOSE_IF_UNHELD_PARAM,
  ACTIVE_WORK_HEARTBEAT_INTERVAL_MS,
  ACTIVE_WORK_HEARTBEAT_META_KEY,
  ACTIVE_WORK_HEARTBEAT_VERSION,
  ACTIVE_WORK_HOLD_CATEGORIES,
  ACTIVE_WORK_NOTIFICATION_METHOD,
  type AcpSessionBridge,
} from '../bridgeTypes.js';
import { DEFAULT_IDLE_EVICTION_MIN_IDLE_MS } from './idle-session-eviction.js';
import { makeBridge, makeChannel, WS_A } from '../internal/testUtils.js';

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

async function sendActiveWorkSnapshot(
  handle: ReturnType<typeof makeChannel>,
  seq: number,
  sessions: Array<{
    sessionId: string;
    holds: Array<{ id: string; category: string }>;
  }>,
): Promise<void> {
  await handle.agentConnection.extNotification(
    ACTIVE_WORK_NOTIFICATION_METHOD,
    {
      v: ACTIVE_WORK_HEARTBEAT_VERSION,
      seq,
      sessions,
    },
  );
}

function openSseCollector(
  bridge: AcpSessionBridge,
  sessionId: string,
): { events: BridgeEvent[]; close(): Promise<void> } {
  const abort = new AbortController();
  const events: BridgeEvent[] = [];
  const pump = (async () => {
    try {
      for await (const event of bridge.subscribeEvents(sessionId, {
        signal: abort.signal,
      })) {
        events.push(event);
      }
    } catch {
      // Expected on abort/close.
    }
  })();
  return {
    events,
    async close() {
      abort.abort();
      await pump;
    },
  };
}

describe('maxSessions LRU eviction for channel sessions', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('evicts the oldest idle channel session with an active SSE pump on loadSession at maxSessions', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-28T06:00:00.000Z'));

    const closeCalls: Array<{ sessionId: string; closeIfUnheld: unknown }> = [];
    const loadedIds: string[] = [];
    const handle = makeChannel({
      sessionIdPrefix: 'ch',
      initializeImpl: () => activeWorkInitializeResponse(),
      loadSessionImpl: async (params) => {
        loadedIds.push(params.sessionId);
        return {};
      },
      extMethodImpl: (method, params) => {
        if (method === SERVE_CONTROL_EXT_METHODS.sessionSource) {
          return { persisted: true };
        }
        if (method === SERVE_CONTROL_EXT_METHODS.sessionClose) {
          closeCalls.push({
            sessionId: String(params['sessionId']),
            closeIfUnheld: params[ACTIVE_WORK_CLOSE_IF_UNHELD_PARAM],
          });
          return { closed: true, holds: [] };
        }
        return {};
      },
    });

    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      maxSessions: 2,
      sessionScope: 'thread',
      sessionReapIntervalMs: 0,
    });

    try {
      const chOld = await bridge.spawnOrAttach({
        workspaceCwd: WS_A,
        sourceType: 'channel',
      });
      await vi.advanceTimersByTimeAsync(5_000);
      const chNew = await bridge.spawnOrAttach({
        workspaceCwd: WS_A,
        sourceType: 'channel',
      });
      await sendActiveWorkSnapshot(handle, 1, [
        { sessionId: chOld.sessionId, holds: [] },
        { sessionId: chNew.sessionId, holds: [] },
      ]);

      const subOld = openSseCollector(bridge, chOld.sessionId);
      const subNew = openSseCollector(bridge, chNew.sessionId);
      await vi.waitFor(() =>
        expect(
          bridge
            .getDaemonStatusSnapshot()
            .sessions.every((s) => s.subscriberCount === 1),
        ).toBe(true),
      );

      // Still inside minIdleMs -> must NOT evict fresh channel sessions.
      await expect(
        bridge.loadSession({ sessionId: 'hist-too-soon', workspaceCwd: WS_A }),
      ).rejects.toBeInstanceOf(SessionLimitExceededError);
      expect(closeCalls).toHaveLength(0);

      // Past minIdleMs -> oldest idle channel session is evicted for foreground loadSession.
      await vi.advanceTimersByTimeAsync(
        DEFAULT_IDLE_EVICTION_MIN_IDLE_MS + 1_000,
      );
      const restored = await bridge.loadSession({
        sessionId: 'hist-web-1',
        workspaceCwd: WS_A,
      });
      expect(restored.sessionId).toBe('hist-web-1');
      expect(loadedIds).toEqual(['hist-web-1']);
      expect(closeCalls).toEqual([
        { sessionId: chOld.sessionId, closeIfUnheld: true },
        { sessionId: chOld.sessionId, closeIfUnheld: undefined },
      ]);
      expect(bridge.sessionCount).toBe(2);
      const liveIds = bridge
        .getDaemonStatusSnapshot()
        .sessions.map((s) => s.sessionId);
      expect(liveIds).toEqual(
        expect.arrayContaining([chNew.sessionId, 'hist-web-1']),
      );
      expect(liveIds).not.toContain(chOld.sessionId);

      // Evicted channel subscriber receives the terminal session_closed event.
      await vi.waitFor(() =>
        expect(subOld.events.some((e) => e.type === 'session_closed')).toBe(
          true,
        ),
      );

      await subOld.close();
      await subNew.close();
    } finally {
      await bridge.shutdown();
    }
  });

  it('still protects subscribed non-channel sessions while evicting an idle subscribed channel sibling', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-28T06:00:00.000Z'));

    const handle = makeChannel({
      sessionIdPrefix: 'mix',
      initializeImpl: () => activeWorkInitializeResponse(),
      extMethodImpl: (method) => {
        if (method === SERVE_CONTROL_EXT_METHODS.sessionSource) {
          return { persisted: true };
        }
        return method === SERVE_CONTROL_EXT_METHODS.sessionClose
          ? { closed: true, holds: [] }
          : {};
      },
    });

    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      maxSessions: 2,
      sessionScope: 'thread',
      sessionReapIntervalMs: 0,
    });

    try {
      // User session is older than the channel session, and both have active SSE subscribers.
      const userSess = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await vi.advanceTimersByTimeAsync(10_000);
      const chSess = await bridge.spawnOrAttach({
        workspaceCwd: WS_A,
        sourceType: 'channel',
      });
      await sendActiveWorkSnapshot(handle, 1, [
        { sessionId: userSess.sessionId, holds: [] },
        { sessionId: chSess.sessionId, holds: [] },
      ]);

      const subUser = openSseCollector(bridge, userSess.sessionId);
      const subCh = openSseCollector(bridge, chSess.sessionId);
      await vi.waitFor(() =>
        expect(
          bridge
            .getDaemonStatusSnapshot()
            .sessions.every((s) => s.subscriberCount === 1),
        ).toBe(true),
      );

      await vi.advanceTimersByTimeAsync(
        DEFAULT_IDLE_EVICTION_MIN_IDLE_MS + 1_000,
      );

      // Even though userSess is older, it is non-channel with an active subscriber -> evict chSess.
      const s3 = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const subS3 = openSseCollector(bridge, s3.sessionId);
      await vi.waitFor(() =>
        expect(
          bridge
            .getDaemonStatusSnapshot()
            .sessions.every((s) => s.subscriberCount === 1),
        ).toBe(true),
      );

      const liveIds = bridge
        .getDaemonStatusSnapshot()
        .sessions.map((s) => s.sessionId);
      expect(liveIds).toEqual(
        expect.arrayContaining([userSess.sessionId, s3.sessionId]),
      );
      expect(liveIds).not.toContain(chSess.sessionId);

      // Now only subscribed non-channel sessions remain -> must reject with 503.
      await vi.advanceTimersByTimeAsync(
        DEFAULT_IDLE_EVICTION_MIN_IDLE_MS + 1_000,
      );
      await expect(
        bridge.spawnOrAttach({ workspaceCwd: WS_A }),
      ).rejects.toBeInstanceOf(SessionLimitExceededError);
      expect(bridge.sessionCount).toBe(2);

      await subUser.close();
      await subCh.close();
      await subS3.close();
    } finally {
      await bridge.shutdown();
    }
  });

  it('never evicts a channel session with an active prompt or child-held work, skipping to the next eligible channel session', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-28T06:00:00.000Z'));

    const promptGate = deferred<PromptResponse>();
    const heldIds = new Set<string>();
    const handle = makeChannel({
      sessionIdPrefix: 'guard',
      initializeImpl: () => activeWorkInitializeResponse(),
      promptImpl: async () => promptGate.promise,
      extMethodImpl: (method, params) => {
        if (method === SERVE_CONTROL_EXT_METHODS.sessionSource) {
          return { persisted: true };
        }
        if (method === SERVE_CONTROL_EXT_METHODS.sessionClose) {
          const sid = String(params['sessionId']);
          if (
            params[ACTIVE_WORK_CLOSE_IF_UNHELD_PARAM] === true &&
            heldIds.has(sid)
          ) {
            return {
              closed: false,
              holds: [{ id: 'bg-shell-1', category: 'shell' }],
            };
          }
          return { closed: true, holds: [] };
        }
        return {};
      },
    });

    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      maxSessions: 3,
      sessionScope: 'thread',
      sessionReapIntervalMs: 0,
    });

    try {
      const chHeld = await bridge.spawnOrAttach({
        workspaceCwd: WS_A,
        sourceType: 'channel',
      });
      await vi.advanceTimersByTimeAsync(5_000);
      const chBusy = await bridge.spawnOrAttach({
        workspaceCwd: WS_A,
        sourceType: 'channel',
      });
      await vi.advanceTimersByTimeAsync(5_000);
      const chIdle = await bridge.spawnOrAttach({
        workspaceCwd: WS_A,
        sourceType: 'channel',
      });
      heldIds.add(chHeld.sessionId);

      await sendActiveWorkSnapshot(handle, 1, [
        { sessionId: chHeld.sessionId, holds: [] },
        { sessionId: chBusy.sessionId, holds: [] },
        { sessionId: chIdle.sessionId, holds: [] },
      ]);

      const subHeld = openSseCollector(bridge, chHeld.sessionId);
      const subBusy = openSseCollector(bridge, chBusy.sessionId);
      const subIdle = openSseCollector(bridge, chIdle.sessionId);
      const inFlightPrompt = bridge.sendPrompt(chBusy.sessionId, {
        sessionId: chBusy.sessionId,
        prompt: [{ type: 'text', text: 'working' }],
      });

      await vi.advanceTimersByTimeAsync(
        DEFAULT_IDLE_EVICTION_MIN_IDLE_MS + 1_000,
      );

      // chHeld refuses via child close gate, chBusy has active prompt -> evicts chIdle.
      const admitted = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const liveIds = bridge
        .getDaemonStatusSnapshot()
        .sessions.map((s) => s.sessionId);
      expect(liveIds).toEqual(
        expect.arrayContaining([
          chHeld.sessionId,
          chBusy.sessionId,
          admitted.sessionId,
        ]),
      );
      expect(liveIds).not.toContain(chIdle.sessionId);

      await subHeld.close();
      await subBusy.close();
      await subIdle.close();
      promptGate.resolve({ stopReason: 'end_turn' });
      await Promise.allSettled([inFlightPrompt]);
    } finally {
      await bridge.shutdown();
    }
  });
});
