/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PromptResponse } from '@agentclientprotocol/sdk';
import {
  SessionLimitExceededError,
  SessionNotFoundError,
} from '../bridgeErrors.js';
import { SERVE_CONTROL_EXT_METHODS } from '../status.js';
import type { BridgeEvent } from '../eventBus.js';
import {
  ACTIVE_WORK_CLOSE_IF_UNHELD_PARAM,
  type AcpSessionBridge,
} from '../bridgeTypes.js';
import { DEFAULT_IDLE_EVICTION_MIN_IDLE_MS } from './idle-session-eviction.js';
import { makeBridge, makeChannel, WS_A } from '../internal/testUtils.js';
import {
  activeWorkInitializeResponse,
  deferred,
  sendActiveWorkSnapshot,
} from '../internal/bridge-test-helpers.js';
import { buildChannelWorkerClientId } from '../channel/channel-worker-client-id.js';

const workerRequest = {
  workspaceCwd: WS_A,
  sourceType: 'channel',
  clientId: buildChannelWorkerClientId(1234),
} as const;

function openSseCollector(
  bridge: AcpSessionBridge,
  { sessionId, clientId }: { sessionId: string; clientId?: string },
): { events: BridgeEvent[]; close(): Promise<void> } {
  const abort = new AbortController();
  const events: BridgeEvent[] = [];
  const pump = (async () => {
    try {
      for await (const event of bridge.subscribeEvents(sessionId, {
        signal: abort.signal,
        clientId,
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
      const chOld = await bridge.spawnOrAttach(workerRequest);
      expect(chOld.clientId).toBeDefined();
      expect(chOld.clientId).not.toBe(workerRequest.clientId);
      await vi.advanceTimersByTimeAsync(5_000);
      const chNew = await bridge.spawnOrAttach(workerRequest);
      await sendActiveWorkSnapshot(handle, 1, [
        { sessionId: chOld.sessionId, holds: [] },
        { sessionId: chNew.sessionId, holds: [] },
      ]);

      const subOld = openSseCollector(bridge, chOld);
      const subNew = openSseCollector(bridge, chNew);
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

  it.each(['mixed', 'viewer only', 'anonymous'])(
    'skips a channel with %s subscriptions in favor of a worker-only session',
    async (subscriptions) => {
      vi.useFakeTimers();
      const handle = makeChannel({
        promptImpl: async () => ({ stopReason: 'end_turn' }),
        extMethodImpl: (method) =>
          method === SERVE_CONTROL_EXT_METHODS.sessionSource
            ? { persisted: true }
            : {},
      });
      const bridge = makeBridge({
        channelFactory: async () => handle.channel,
        maxSessions: 2,
        sessionScope: 'thread',
        sessionReapIntervalMs: 0,
      });
      try {
        const older = await bridge.spawnOrAttach(workerRequest);
        const { sessionId } = older;
        const worker =
          subscriptions === 'mixed'
            ? openSseCollector(bridge, older)
            : undefined;
        const viewer = openSseCollector(
          bridge,
          subscriptions === 'anonymous'
            ? { sessionId }
            : await bridge.loadSession({ sessionId, workspaceCwd: WS_A }),
        );

        await vi.advanceTimersByTimeAsync(5_000);
        const newer = await bridge.resumeSession({
          ...workerRequest,
          sessionId: 'resumed-channel',
        });
        const pump = openSseCollector(bridge, newer);
        await vi.advanceTimersByTimeAsync(DEFAULT_IDLE_EVICTION_MIN_IDLE_MS);

        await bridge.spawnOrAttach({ workspaceCwd: WS_A });
        expect(bridge.getDaemonStatusSnapshot().sessions).toContainEqual(
          expect.objectContaining({
            sessionId,
            subscriberCount: worker ? 2 : 1,
          }),
        );
        await expect(
          bridge.sendPrompt(sessionId, {
            sessionId,
            prompt: [{ type: 'text', text: 'still usable after admission' }],
          }),
        ).resolves.toEqual({ stopReason: 'end_turn' });
        expect(pump.events).toContainEqual(
          expect.objectContaining({
            type: 'session_closed',
            data: {
              sessionId: newer.sessionId,
              reason: 'max_sessions_eviction',
            },
          }),
        );
        await viewer.close();
        await worker?.close();
        await pump.close();
      } finally {
        await bridge.shutdown();
      }
    },
  );

  it('keeps the worker role armed across multiple worker registrations when one registration detaches', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-28T06:00:00.000Z'));
    const handle = makeChannel({
      initializeImpl: () => activeWorkInitializeResponse(),
      extMethodImpl: (method) =>
        method === SERVE_CONTROL_EXT_METHODS.sessionSource
          ? { persisted: true }
          : method === SERVE_CONTROL_EXT_METHODS.sessionClose
            ? { closed: true, holds: [] }
            : {},
    });
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      maxSessions: 2,
      sessionScope: 'thread',
      sessionReapIntervalMs: 0,
    });
    try {
      const first = await bridge.spawnOrAttach(workerRequest);
      const second = await bridge.loadSession({
        sessionId: first.sessionId,
        workspaceCwd: WS_A,
        clientId: workerRequest.clientId,
      });
      expect(second.clientId).toBeDefined();
      expect(second.clientId).not.toBe(first.clientId);

      const pump = openSseCollector(bridge, first);
      await vi.waitFor(() =>
        expect(
          bridge.getDaemonStatusSnapshot().sessions[0]?.subscriberCount,
        ).toBe(1),
      );
      await vi.advanceTimersByTimeAsync(5_000);
      const anchor = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await bridge.detachClient(first.sessionId, second.clientId);
      await vi.advanceTimersByTimeAsync(
        DEFAULT_IDLE_EVICTION_MIN_IDLE_MS + 1_000,
      );

      const admitted = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      expect(admitted.sessionId).not.toBe(first.sessionId);
      expect(
        bridge.getDaemonStatusSnapshot().sessions.map((s) => s.sessionId),
      ).toEqual(expect.arrayContaining([anchor.sessionId, admitted.sessionId]));
      expect(
        bridge.getDaemonStatusSnapshot().sessions.map((s) => s.sessionId),
      ).not.toContain(first.sessionId);
      expect(pump.events).toContainEqual(
        expect.objectContaining({
          type: 'session_closed',
          data: {
            sessionId: first.sessionId,
            reason: 'max_sessions_eviction',
          },
        }),
      );
      await pump.close();
    } finally {
      await bridge.shutdown();
    }
  });

  it('does not enroll a hint-less attachment into the worker role after the worker registration detaches', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-28T06:00:00.000Z'));
    const handle = makeChannel({
      initializeImpl: () => activeWorkInitializeResponse(),
      extMethodImpl: (method) =>
        method === SERVE_CONTROL_EXT_METHODS.sessionSource
          ? { persisted: true }
          : method === SERVE_CONTROL_EXT_METHODS.sessionClose
            ? { closed: true, holds: [] }
            : {},
    });
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      maxSessions: 1,
      sessionScope: 'thread',
      sessionReapIntervalMs: 0,
    });
    try {
      const older = await bridge.spawnOrAttach(workerRequest);
      // A separate registration keeps the entry alive while the worker's
      // issued id detaches before a foreground client attaches without a hint.
      await bridge.loadSession({
        sessionId: older.sessionId,
        workspaceCwd: WS_A,
      });
      await bridge.detachClient(older.sessionId, older.clientId);

      const attached = await bridge.loadSession({
        sessionId: older.sessionId,
        workspaceCwd: WS_A,
      });
      expect(attached.clientId).toBeDefined();
      expect(attached.clientId).not.toBe(older.clientId);
      const pump = openSseCollector(bridge, attached);
      await vi.waitFor(() =>
        expect(
          bridge.getDaemonStatusSnapshot().sessions[0]?.subscriberCount,
        ).toBe(1),
      );
      await vi.advanceTimersByTimeAsync(5_000);
      await vi.advanceTimersByTimeAsync(
        DEFAULT_IDLE_EVICTION_MIN_IDLE_MS + 1_000,
      );

      await expect(
        bridge.spawnOrAttach({ workspaceCwd: WS_A }),
      ).rejects.toBeInstanceOf(SessionLimitExceededError);
      expect(
        bridge.getDaemonStatusSnapshot().sessions.map((s) => s.sessionId),
      ).toEqual([older.sessionId]);
      expect(pump.events.some((e) => e.type === 'session_closed')).toBe(false);
      await pump.close();
    } finally {
      await bridge.shutdown();
    }
  });

  it('keeps a non-channel session with a worker-hint subscriber protected from capacity eviction', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-28T06:00:00.000Z'));
    const handle = makeChannel({
      initializeImpl: () => activeWorkInitializeResponse(),
      extMethodImpl: (method) =>
        method === SERVE_CONTROL_EXT_METHODS.sessionSource
          ? { persisted: true }
          : method === SERVE_CONTROL_EXT_METHODS.sessionClose
            ? { closed: true, holds: [] }
            : {},
    });
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      maxSessions: 1,
      sessionScope: 'thread',
      sessionReapIntervalMs: 0,
    });
    try {
      const nonChannel = await bridge.spawnOrAttach({
        workspaceCwd: WS_A,
        clientId: workerRequest.clientId,
      });
      const pump = openSseCollector(bridge, nonChannel);
      await vi.waitFor(() =>
        expect(
          bridge.getDaemonStatusSnapshot().sessions[0]?.subscriberCount,
        ).toBe(1),
      );
      await vi.advanceTimersByTimeAsync(5_000);
      await vi.advanceTimersByTimeAsync(
        DEFAULT_IDLE_EVICTION_MIN_IDLE_MS + 1_000,
      );

      await expect(
        bridge.spawnOrAttach({ workspaceCwd: WS_A }),
      ).rejects.toBeInstanceOf(SessionLimitExceededError);
      expect(
        bridge.getDaemonStatusSnapshot().sessions.map((s) => s.sessionId),
      ).toEqual([nonChannel.sessionId]);
      await pump.close();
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
      const chSess = await bridge.spawnOrAttach(workerRequest);
      await sendActiveWorkSnapshot(handle, 1, [
        { sessionId: userSess.sessionId, holds: [] },
        { sessionId: chSess.sessionId, holds: [] },
      ]);

      const subUser = openSseCollector(bridge, userSess);
      const subCh = openSseCollector(bridge, chSess);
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
      const subS3 = openSseCollector(bridge, s3);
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
      const chHeld = await bridge.spawnOrAttach(workerRequest);
      await vi.advanceTimersByTimeAsync(5_000);
      const chBusy = await bridge.spawnOrAttach(workerRequest);
      await vi.advanceTimersByTimeAsync(5_000);
      const chIdle = await bridge.spawnOrAttach(workerRequest);
      heldIds.add(chHeld.sessionId);

      await sendActiveWorkSnapshot(handle, 1, [
        { sessionId: chHeld.sessionId, holds: [] },
        { sessionId: chBusy.sessionId, holds: [] },
        { sessionId: chIdle.sessionId, holds: [] },
      ]);

      const subHeld = openSseCollector(bridge, chHeld);
      const subBusy = openSseCollector(bridge, chBusy);
      const subIdle = openSseCollector(bridge, chIdle);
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

  it('finishes local teardown when a viewer subscribes during a granted child close probe (R2-2/R4-1)', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-28T06:00:00.000Z'));
    const probeStarted = deferred<undefined>();
    const probeRelease = deferred<undefined>();
    let probeTarget = '';
    const handle = makeChannel({
      sessionIdPrefix: 'probe',
      initializeImpl: () => activeWorkInitializeResponse(),
      promptImpl: async () => ({ stopReason: 'end_turn' }),
      extMethodImpl: async (method, params) => {
        if (method === SERVE_CONTROL_EXT_METHODS.sessionSource) {
          return { persisted: true };
        }
        if (method === SERVE_CONTROL_EXT_METHODS.sessionClose) {
          const sessionId = String(params['sessionId']);
          if (
            params[ACTIVE_WORK_CLOSE_IF_UNHELD_PARAM] === true &&
            sessionId === probeTarget
          ) {
            probeStarted.resolve(undefined);
            await probeRelease.promise;
          }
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
      const chA = await bridge.spawnOrAttach(workerRequest);
      probeTarget = chA.sessionId;
      await vi.advanceTimersByTimeAsync(5_000);
      const chB = await bridge.spawnOrAttach(workerRequest);
      const pumpA = openSseCollector(bridge, chA);
      const pumpB = openSseCollector(bridge, chB);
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

      const admission = bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await probeStarted.promise;
      const viewerSub = openSseCollector(bridge, {
        sessionId: chA.sessionId,
        clientId: 'client_probe_viewer',
      });
      await vi.waitFor(() =>
        expect(
          bridge
            .getDaemonStatusSnapshot()
            .sessions.find((s) => s.sessionId === chA.sessionId)
            ?.subscriberCount,
        ).toBe(2),
      );
      probeRelease.resolve(undefined);
      const admitted = await admission;

      const liveIds = bridge
        .getDaemonStatusSnapshot()
        .sessions.map((s) => s.sessionId);
      expect(liveIds).toEqual(
        expect.arrayContaining([chB.sessionId, admitted.sessionId]),
      );
      expect(liveIds).not.toContain(chA.sessionId);
      for (const events of [pumpA.events, viewerSub.events]) {
        expect(events).toContainEqual(
          expect.objectContaining({
            type: 'session_closed',
            data: {
              sessionId: chA.sessionId,
              reason: 'max_sessions_eviction',
            },
          }),
        );
      }
      expect(pumpB.events.some((e) => e.type === 'session_closed')).toBe(false);
      expect(() =>
        bridge.sendPrompt(chA.sessionId, {
          sessionId: chA.sessionId,
          prompt: [{ type: 'text', text: 'after eviction' }],
        }),
      ).toThrow(SessionNotFoundError);
      await expect(
        bridge.sendPrompt(chB.sessionId, {
          sessionId: chB.sessionId,
          prompt: [{ type: 'text', text: 'still live' }],
        }),
      ).resolves.toEqual({ stopReason: 'end_turn' });

      await viewerSub.close();
      await pumpA.close();
      await pumpB.close();
    } finally {
      await bridge.shutdown();
    }
  });

  it('finishes local teardown when a zero-subscriber candidate gains a viewer during a granted child probe (R3-1/R4-1)', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-28T06:00:00.000Z'));
    const probeStarted = deferred<undefined>();
    const probeRelease = deferred<undefined>();
    let probeTarget = '';
    const handle = makeChannel({
      sessionIdPrefix: 'probe0',
      initializeImpl: () => activeWorkInitializeResponse(),
      promptImpl: async () => ({ stopReason: 'end_turn' }),
      extMethodImpl: async (method, params) => {
        if (method === SERVE_CONTROL_EXT_METHODS.sessionSource) {
          return { persisted: true };
        }
        if (method === SERVE_CONTROL_EXT_METHODS.sessionClose) {
          const sessionId = String(params['sessionId']);
          if (
            params[ACTIVE_WORK_CLOSE_IF_UNHELD_PARAM] === true &&
            sessionId === probeTarget
          ) {
            probeStarted.resolve(undefined);
            await probeRelease.promise;
          }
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
      const chA = await bridge.spawnOrAttach(workerRequest);
      probeTarget = chA.sessionId;
      await vi.advanceTimersByTimeAsync(5_000);
      const chB = await bridge.spawnOrAttach(workerRequest);
      const pumpB = openSseCollector(bridge, chB);
      await vi.waitFor(() =>
        expect(
          bridge
            .getDaemonStatusSnapshot()
            .sessions.find((s) => s.sessionId === chB.sessionId)
            ?.subscriberCount,
        ).toBe(1),
      );
      expect(
        bridge
          .getDaemonStatusSnapshot()
          .sessions.find((s) => s.sessionId === chA.sessionId)?.subscriberCount,
      ).toBe(0);
      await vi.advanceTimersByTimeAsync(
        DEFAULT_IDLE_EVICTION_MIN_IDLE_MS + 1_000,
      );

      const admission = bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await probeStarted.promise;
      const viewerSub = openSseCollector(bridge, {
        sessionId: chA.sessionId,
        clientId: 'client_probe_viewer',
      });
      await vi.waitFor(() =>
        expect(
          bridge
            .getDaemonStatusSnapshot()
            .sessions.find((s) => s.sessionId === chA.sessionId)
            ?.subscriberCount,
        ).toBe(1),
      );
      probeRelease.resolve(undefined);
      const admitted = await admission;

      const liveIds = bridge
        .getDaemonStatusSnapshot()
        .sessions.map((s) => s.sessionId);
      expect(liveIds).toEqual(
        expect.arrayContaining([chB.sessionId, admitted.sessionId]),
      );
      expect(liveIds).not.toContain(chA.sessionId);
      expect(viewerSub.events).toContainEqual(
        expect.objectContaining({
          type: 'session_closed',
          data: { sessionId: chA.sessionId, reason: 'max_sessions_eviction' },
        }),
      );
      expect(pumpB.events.some((e) => e.type === 'session_closed')).toBe(false);
      expect(() =>
        bridge.sendPrompt(chA.sessionId, {
          sessionId: chA.sessionId,
          prompt: [{ type: 'text', text: 'after eviction' }],
        }),
      ).toThrow(SessionNotFoundError);
      await expect(
        bridge.sendPrompt(chB.sessionId, {
          sessionId: chB.sessionId,
          prompt: [{ type: 'text', text: 'still live' }],
        }),
      ).resolves.toEqual({ stopReason: 'end_turn' });

      await viewerSub.close();
      await pumpB.close();
    } finally {
      probeRelease.resolve(undefined);
      await bridge.shutdown();
    }
  });

  it('proceeds with capacity eviction when the worker pump aborts during the child close probe (R3-2)', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-28T06:00:00.000Z'));
    const probeStarted = deferred<undefined>();
    const probeRelease = deferred<undefined>();
    let probeTarget = '';
    const handle = makeChannel({
      sessionIdPrefix: 'probe-abort',
      initializeImpl: () => activeWorkInitializeResponse(),
      extMethodImpl: async (method, params) => {
        if (method === SERVE_CONTROL_EXT_METHODS.sessionSource) {
          return { persisted: true };
        }
        if (method === SERVE_CONTROL_EXT_METHODS.sessionClose) {
          const sessionId = String(params['sessionId']);
          if (
            params[ACTIVE_WORK_CLOSE_IF_UNHELD_PARAM] === true &&
            sessionId === probeTarget
          ) {
            probeStarted.resolve(undefined);
            await probeRelease.promise;
          }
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
      const chA = await bridge.spawnOrAttach(workerRequest);
      probeTarget = chA.sessionId;
      const pump = openSseCollector(bridge, chA);
      await vi.waitFor(() =>
        expect(
          bridge
            .getDaemonStatusSnapshot()
            .sessions.find((s) => s.sessionId === chA.sessionId)
            ?.subscriberCount,
        ).toBe(1),
      );
      await vi.advanceTimersByTimeAsync(5_000);
      const protectedSess = await bridge.spawnOrAttach({
        workspaceCwd: WS_A,
      });
      const protectedSub = openSseCollector(bridge, protectedSess);
      await vi.waitFor(() =>
        expect(
          bridge
            .getDaemonStatusSnapshot()
            .sessions.find((s) => s.sessionId === protectedSess.sessionId)
            ?.subscriberCount,
        ).toBe(1),
      );
      await vi.advanceTimersByTimeAsync(
        DEFAULT_IDLE_EVICTION_MIN_IDLE_MS + 1_000,
      );

      const admission = bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await probeStarted.promise;
      await pump.close();
      await vi.waitFor(() =>
        expect(
          bridge
            .getDaemonStatusSnapshot()
            .sessions.find((s) => s.sessionId === chA.sessionId)
            ?.subscriberCount,
        ).toBe(0),
      );
      probeRelease.resolve(undefined);
      const admitted = await admission;

      expect(admitted.sessionId).not.toBe(chA.sessionId);
      const liveIds = bridge
        .getDaemonStatusSnapshot()
        .sessions.map((s) => s.sessionId);
      expect(liveIds).toEqual(
        expect.arrayContaining([protectedSess.sessionId, admitted.sessionId]),
      );
      expect(liveIds).not.toContain(chA.sessionId);
      await protectedSub.close();
    } finally {
      probeRelease.resolve(undefined);
      await bridge.shutdown();
    }
  });
});
