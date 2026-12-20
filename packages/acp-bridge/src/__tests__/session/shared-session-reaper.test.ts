/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { createIdleSessionReaper } from '../../idle-session-eviction.js';
import { createAcpSessionBridge } from '../../bridge.js';
import {
  makeChannel,
  attestChannelFactoryForwardsChildEnv,
} from '../../internal/testUtils.js';
import {
  createBridgeSessionReaperController,
  createSharedSessionReaper,
  type SessionReaperParticipant,
} from '../../shared-session-reaper.js';

describe('createSharedSessionReaper', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('starts zero timers and writes zero startup logs while all registered bridges are idle', () => {
    vi.useFakeTimers();
    const logs: string[] = [];
    const reaper = createSharedSessionReaper({
      writeLine: (line) => logs.push(line),
    });

    const unregisters: Array<() => void> = [];
    for (let i = 0; i < 23; i++) {
      const p: SessionReaperParticipant = {
        intervalMs: 60_000,
        idleTimeoutMs: 1_800_000,
        hasSessions: () => false,
        reap: vi.fn(),
      };
      unregisters.push(reaper.register(p));
    }

    expect(reaper.activeCount).toBe(0);
    expect(reaper.timerActive).toBe(false);
    expect(logs).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);

    for (const unreg of unregisters) unreg();
    reaper.dispose();
  });

  it('uses a single shared timer across multiple active bridges and auto-stops once all become idle', async () => {
    vi.useFakeTimers();
    const logs: string[] = [];
    const reaper = createSharedSessionReaper({
      writeLine: (line) => logs.push(line),
    });

    let activeA = false;
    let activeB = false;
    const reapA = vi.fn();
    const reapB = vi.fn();

    const pA: SessionReaperParticipant = {
      intervalMs: 1_000,
      idleTimeoutMs: 5_000,
      hasSessions: () => activeA,
      reap: reapA,
    };
    const pB: SessionReaperParticipant = {
      intervalMs: 1_000,
      idleTimeoutMs: 5_000,
      hasSessions: () => activeB,
      reap: reapB,
    };

    reaper.register(pA);
    reaper.register(pB);

    activeA = true;
    reaper.notifyActive(pA);
    activeB = true;
    reaper.notifyActive(pB);

    expect(reaper.activeCount).toBe(2);
    expect(reaper.timerActive).toBe(true);
    expect(vi.getTimerCount()).toBe(1);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain('session reaper started');

    await vi.advanceTimersByTimeAsync(1_000);
    expect(reapA).toHaveBeenCalledTimes(1);
    expect(reapB).toHaveBeenCalledTimes(1);

    // Bridge A drops to idle; timer keeps running for Bridge B.
    activeA = false;
    reaper.notifyIdle(pA);
    expect(reaper.activeCount).toBe(1);
    expect(reaper.timerActive).toBe(true);
    expect(vi.getTimerCount()).toBe(1);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(reapA).toHaveBeenCalledTimes(1);
    expect(reapB).toHaveBeenCalledTimes(2);

    // Bridge B drops to idle; shared timer stops cleanly.
    activeB = false;
    reaper.notifyIdle(pB);
    expect(reaper.activeCount).toBe(0);
    expect(reaper.timerActive).toBe(false);
    expect(vi.getTimerCount()).toBe(0);

    // Re-activating after full idle re-arms the shared timer and logs again.
    activeA = true;
    reaper.notifyActive(pA);
    expect(reaper.activeCount).toBe(1);
    expect(reaper.timerActive).toBe(true);
    expect(vi.getTimerCount()).toBe(1);
    expect(logs).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(reapA).toHaveBeenCalledTimes(2);

    reaper.dispose();
  });

  it.each([
    {
      name: 'same frequency',
      initialIntervalMs: 100,
      lateIntervalMs: 100,
      lateActivationMs: 50,
    },
    {
      name: 'rescaled shorter interval',
      initialIntervalMs: 1000,
      lateIntervalMs: 100,
      lateActivationMs: 950,
    },
  ])(
    'gives a late participant a full first interval: $name',
    async ({ initialIntervalMs, lateIntervalMs, lateActivationMs }) => {
      vi.useFakeTimers();
      const reaper = createSharedSessionReaper({ writeLine: () => {} });
      const initialReap = vi.fn();
      const lateReap = vi.fn();
      const initial: SessionReaperParticipant = {
        intervalMs: initialIntervalMs,
        idleTimeoutMs: 30_000,
        hasSessions: () => true,
        reap: initialReap,
      };
      const late: SessionReaperParticipant = {
        intervalMs: lateIntervalMs,
        idleTimeoutMs: 30_000,
        hasSessions: () => true,
        reap: lateReap,
      };
      reaper.register(initial);
      reaper.register(late);
      reaper.notifyActive(initial);

      await vi.advanceTimersByTimeAsync(lateActivationMs);
      reaper.notifyActive(late);
      await vi.advanceTimersByTimeAsync(50);
      expect(initialReap).toHaveBeenCalledTimes(1);
      expect(lateReap).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(lateIntervalMs - 51);
      expect(lateReap).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(lateReap).toHaveBeenCalledTimes(1);
      reaper.dispose();
    },
  );

  it('preserves elapsed time when an active bridge is notified again', async () => {
    vi.useFakeTimers();
    const reaper = createSharedSessionReaper({ writeLine: () => {} });
    const fastReap = vi.fn();
    const slowReap = vi.fn();
    const fast: SessionReaperParticipant = {
      intervalMs: 100,
      idleTimeoutMs: 30_000,
      hasSessions: () => true,
      reap: fastReap,
    };
    const slow: SessionReaperParticipant = {
      intervalMs: 300,
      idleTimeoutMs: 30_000,
      hasSessions: () => true,
      reap: slowReap,
    };
    reaper.register(fast);
    reaper.register(slow);
    reaper.notifyActive(fast);
    reaper.notifyActive(slow);

    await vi.advanceTimersByTimeAsync(100);
    expect(fastReap).toHaveBeenCalledTimes(1);
    expect(slowReap).not.toHaveBeenCalled();
    for (let i = 0; i < 5; i++) {
      reaper.notifyActive(fast);
      reaper.notifyActive(slow);
    }
    await vi.advanceTimersByTimeAsync(200);
    expect(fastReap).toHaveBeenCalledTimes(3);
    expect(slowReap).toHaveBeenCalledTimes(1);
    reaper.dispose();
  });

  it('respects heterogeneous per-bridge intervals, logs and isolates participant exceptions', async () => {
    vi.useFakeTimers();
    const logs: string[] = [];
    const reaper = createSharedSessionReaper({
      writeLine: (line) => logs.push(line),
    });

    const fastReap = vi.fn(() => {
      throw new Error('boom');
    });
    const slowReap = vi.fn();

    const fast: SessionReaperParticipant = {
      intervalMs: 100,
      idleTimeoutMs: 500,
      hasSessions: () => true,
      reap: fastReap,
    };
    const slow: SessionReaperParticipant = {
      intervalMs: 300,
      idleTimeoutMs: 500,
      hasSessions: () => true,
      reap: slowReap,
    };

    // Activate the throwing participant FIRST: the tick walks participants in
    // activation order, so a slow one activated first would already have run
    // before the throw and could not tell catch-and-continue from
    // catch-and-abort.
    reaper.register(fast);
    reaper.register(slow);
    reaper.notifyActive(fast);
    reaper.notifyActive(slow);
    expect(vi.getTimerCount()).toBe(1);

    await vi.advanceTimersByTimeAsync(100);
    expect(fastReap).toHaveBeenCalledTimes(1);
    expect(slowReap).toHaveBeenCalledTimes(0);
    expect(logs.some((l) => l.includes('session reaper failed: boom'))).toBe(
      true,
    );

    await vi.advanceTimersByTimeAsync(200);
    expect(fastReap).toHaveBeenCalledTimes(3);
    // Slow participant still ran despite fast participant throwing every tick.
    expect(slowReap).toHaveBeenCalledTimes(1);

    reaper.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('starts standalone shared reaper on demand, logs failures, and stops cleanly on unregister', async () => {
    vi.useFakeTimers();
    const logs: string[] = [];
    let count = 0;
    const reap = vi.fn(() => {
      throw new Error('local-boom');
    });
    const controller = createBridgeSessionReaperController({
      intervalMs: 500,
      idleTimeoutMs: 1_000,
      sharedReaper: createSharedSessionReaper({
        writeLine: (line) => logs.push(line),
      }),
      hasSessions: () => count > 0,
      reap,
    });

    expect(vi.getTimerCount()).toBe(0);
    expect(logs).toEqual([]);

    count = 1;
    controller.sync();
    expect(vi.getTimerCount()).toBe(1);
    expect(logs).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(500);
    expect(reap).toHaveBeenCalledTimes(1);
    expect(
      logs.some((l) => l.includes('session reaper failed: local-boom')),
    ).toBe(true);

    count = 0;
    controller.sync();
    expect(vi.getTimerCount()).toBe(0);

    controller.stop();

    // Shared controller stop() unregisters from SharedSessionReaper and tears down the timer.
    const shared = createSharedSessionReaper({ writeLine: () => {} });
    let sharedActive = true;
    const sharedCtrl = createBridgeSessionReaperController({
      intervalMs: 500,
      idleTimeoutMs: 1_000,
      sharedReaper: shared,
      hasSessions: () => sharedActive,
      reap: vi.fn(),
    });
    sharedCtrl.sync();
    expect(shared.activeCount).toBe(1);
    expect(shared.timerActive).toBe(true);
    expect(vi.getTimerCount()).toBe(1);

    sharedCtrl.stop();
    expect(shared.activeCount).toBe(0);
    expect(shared.timerActive).toBe(false);
    expect(vi.getTimerCount()).toBe(0);

    // Further sync() calls after stop() stay inert.
    sharedActive = true;
    sharedCtrl.sync();
    expect(shared.activeCount).toBe(0);
    expect(shared.timerActive).toBe(false);
    shared.dispose();
  });

  it('integrates with multiple AcpSessionBridge instances: 0 timers at boot, 1 shared timer across 2 active bridges, reaps idle sessions and stops', async () => {
    vi.useFakeTimers();
    const logs: string[] = [];
    const sharedSessionReaper = createSharedSessionReaper({
      writeLine: (line) => logs.push(line),
    });

    const handles = Array.from({ length: 5 }, () => makeChannel());
    // Capture BEFORE construction: a baseline taken afterwards would absorb
    // any per-bridge timer that construction arms, which is exactly the
    // behaviour this PR removes.
    const timersBeforeConstruction = vi.getTimerCount();
    const bridges = handles.map((h, idx) =>
      createAcpSessionBridge({
        boundWorkspace: `/tmp/reaper-ws-${idx}`,
        channelFactory: async () => h.channel,
        sessionReapIntervalMs: 1_000,
        sessionIdleTimeoutMs: 3_000,
        sharedSessionReaper,
      }),
    );

    try {
      // Zero sessions across all 5 bridges -> zero reaper timers, zero startup logs.
      // Absolute: constructing the bridges must not arm any timer at all.
      expect(vi.getTimerCount()).toBe(timersBeforeConstruction);
      const baselineTimers = timersBeforeConstruction;
      expect(sharedSessionReaper.activeCount).toBe(0);
      expect(sharedSessionReaper.timerActive).toBe(false);
      expect(logs).toEqual([]);

      // Spawn sessions on two distinct bridges -> exactly ONE shared reaper timer is added.
      await bridges[1]!.spawnOrAttach({
        workspaceCwd: '/tmp/reaper-ws-1',
        sessionScope: 'thread',
      });
      const timersAfterFirstBridge = vi.getTimerCount();
      expect(timersAfterFirstBridge).toBe(baselineTimers + 1);

      await bridges[2]!.spawnOrAttach({
        workspaceCwd: '/tmp/reaper-ws-2',
        sessionScope: 'thread',
      });
      expect(bridges[1]!.sessionCount).toBe(1);
      expect(bridges[2]!.sessionCount).toBe(1);
      expect(sharedSessionReaper.activeCount).toBe(2);
      expect(sharedSessionReaper.timerActive).toBe(true);
      expect(vi.getTimerCount()).toBe(baselineTimers + 1);
      expect(logs).toHaveLength(1);

      // Advance past idle threshold -> both bridges' idle sessions are reaped and shared timer stops.
      await vi.advanceTimersByTimeAsync(4_000);
      expect(bridges[1]!.sessionCount).toBe(0);
      expect(bridges[2]!.sessionCount).toBe(0);
      expect(sharedSessionReaper.activeCount).toBe(0);
      expect(sharedSessionReaper.timerActive).toBe(false);
      expect(vi.getTimerCount()).toBe(baselineTimers);
    } finally {
      await Promise.all(bridges.map((b) => b.shutdown()));
      sharedSessionReaper.dispose();
    }
  });

  it.each(['closeSession', 'killSession', 'channelCrash'] as const)(
    'stops the shared idle reaper after the last session is removed via %s',
    async (removal) => {
      vi.useFakeTimers();
      const shared = createSharedSessionReaper({ writeLine: () => {} });
      const handle = makeChannel();
      const channelFactory = async () => handle.channel;
      attestChannelFactoryForwardsChildEnv(channelFactory);
      const bridge = createAcpSessionBridge({
        boundWorkspace: '/tmp/reaper-delete-site',
        channelFactory,
        sessionReapIntervalMs: 1_000,
        sessionIdleTimeoutMs: 3_000,
        sharedSessionReaper: shared,
      });
      try {
        const session = await bridge.spawnOrAttach({
          workspaceCwd: '/tmp/reaper-delete-site',
        });
        expect(shared.activeCount).toBe(1);
        expect(shared.timerActive).toBe(true);
        if (removal === 'closeSession') {
          await bridge.closeSession(session.sessionId);
        } else if (removal === 'killSession') {
          await bridge.killSession(session.sessionId);
        } else {
          handle.crash();
          await vi.waitFor(() => expect(bridge.sessionCount).toBe(0));
        }
        expect(bridge.sessionCount).toBe(0);
        expect(shared.activeCount).toBe(0);
        expect(shared.timerActive).toBe(false);
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        await bridge.shutdown();
        shared.dispose();
      }
    },
  );

  it('does not reap queued local prompts while a child response is pending', async () => {
    vi.useFakeTimers();
    const sharedSessionReaper = createSharedSessionReaper({
      writeLine: () => {},
    });
    let releaseFirst!: () => void;
    const firstResponse = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const handle = makeChannel({
      promptImpl: async () => {
        await firstResponse;
        return { stopReason: 'end_turn' as const };
      },
    });
    const channelFactory = async () => handle.channel;
    attestChannelFactoryForwardsChildEnv(channelFactory);
    const bridge = createAcpSessionBridge({
      boundWorkspace: '/tmp/reaper-ws-queued',
      channelFactory,
      sessionReapIntervalMs: 100,
      sessionIdleTimeoutMs: 500,
      sharedSessionReaper,
    });
    let sessionId = '';
    let releasePrompts: Promise<unknown> | undefined;
    try {
      const session = await bridge.spawnOrAttach({
        workspaceCwd: '/tmp/reaper-ws-queued',
      });
      sessionId = session.sessionId;
      const first = bridge.sendPrompt(sessionId, {
        sessionId,
        prompt: [{ type: 'text', text: 'pending head' }],
      });
      const queued = bridge.sendPrompt(sessionId, {
        sessionId,
        prompt: [{ type: 'text', text: 'queued successor' }],
      });
      releasePrompts = Promise.all([first, queued]);

      await vi.advanceTimersByTimeAsync(2_000);
      expect(bridge.getPendingPrompts(sessionId)).toHaveLength(2);
      expect(bridge.sessionCount).toBe(1);
      expect(sharedSessionReaper.activeCount).toBe(1);
      expect(sharedSessionReaper.timerActive).toBe(true);

      releaseFirst();
      await releasePrompts;
      await bridge.detachClient(sessionId, session.clientId);
      await vi.waitFor(() => expect(bridge.sessionCount).toBe(0));
      expect(sharedSessionReaper.activeCount).toBe(0);
    } finally {
      releaseFirst();
      releasePrompts?.catch(() => {});
      await bridge.shutdown();
      sharedSessionReaper.dispose();
    }
  });

  it('evicts a participant that goes idle without notifyIdle and stops the shared timer on the next tick', async () => {
    vi.useFakeTimers();
    const reaper = createSharedSessionReaper({ writeLine: () => {} });
    let active = true;
    const reap = vi.fn();
    const participant: SessionReaperParticipant = {
      intervalMs: 1_000,
      idleTimeoutMs: 5_000,
      hasSessions: () => active,
      reap,
    };
    reaper.register(participant);
    reaper.notifyActive(participant);
    expect(reaper.activeCount).toBe(1);
    expect(reaper.timerActive).toBe(true);
    expect(vi.getTimerCount()).toBe(1);

    // The owner goes idle without any notify call (e.g. it is shutting down),
    // so the tick itself is the only thing that can retire the participant.
    active = false;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(reap).not.toHaveBeenCalled();
    expect(reaper.activeCount).toBe(0);
    expect(reaper.timerActive).toBe(false);
    expect(vi.getTimerCount()).toBe(0);

    active = true;
    reaper.notifyActive(participant);
    expect(reaper.activeCount).toBe(1);
    expect(reaper.timerActive).toBe(true);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(reap).toHaveBeenCalledTimes(1);

    reaper.dispose();
  });

  it('keeps reaping the survivor when one of two active participants unregisters', async () => {
    vi.useFakeTimers();
    const logs: string[] = [];
    const reaper = createSharedSessionReaper({
      writeLine: (line) => logs.push(line),
    });
    const reapA = vi.fn();
    const reapB = vi.fn();
    const makeParticipant = (reap: () => void): SessionReaperParticipant => ({
      intervalMs: 1_000,
      idleTimeoutMs: 5_000,
      hasSessions: () => true,
      reap,
    });
    const a = makeParticipant(reapA);
    const b = makeParticipant(reapB);
    const unregisterA = reaper.register(a);
    const unregisterB = reaper.register(b);
    reaper.notifyActive(a);
    reaper.notifyActive(b);
    expect(reaper.activeCount).toBe(2);
    expect(vi.getTimerCount()).toBe(1);

    unregisterA();
    expect(reaper.activeCount).toBe(1);
    expect(reaper.timerActive).toBe(true);
    expect(vi.getTimerCount()).toBe(1);
    // Same interval, so the survivor keeps the running timer: no second
    // "started" line for a teardown that did not empty the reaper.
    expect(logs).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(reapA).not.toHaveBeenCalled();
    expect(reapB).toHaveBeenCalledTimes(1);

    unregisterB();
    expect(reaper.activeCount).toBe(0);
    expect(reaper.timerActive).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    reaper.dispose();
  });

  it('rescales the shared timer when the minimum active interval changes', () => {
    vi.useFakeTimers();
    const intervals: number[] = [];
    const realSetInterval = globalThis.setInterval;
    const intervalsSpy = vi
      .spyOn(globalThis, 'setInterval')
      .mockImplementation(((fn: () => void, ms?: number) => {
        intervals.push(ms!);
        return realSetInterval(fn, ms);
      }) as typeof setInterval);
    const reaper = createSharedSessionReaper({ writeLine: () => {} });
    const makeParticipant = (intervalMs: number): SessionReaperParticipant => ({
      intervalMs,
      idleTimeoutMs: 5_000,
      hasSessions: () => true,
      reap: vi.fn(),
    });
    const slow = makeParticipant(1_000);
    const fast = makeParticipant(300);
    let unregisterFast = () => {};
    try {
      reaper.register(slow);
      reaper.notifyActive(slow);
      expect(intervals).toEqual([1_000]);

      unregisterFast = reaper.register(fast);
      reaper.notifyActive(fast);
      expect(intervals).toEqual([1_000, 300]);
      expect(vi.getTimerCount()).toBe(1);

      unregisterFast();
      expect(intervals).toEqual([1_000, 300, 1_000]);
      expect(reaper.activeCount).toBe(1);
      expect(vi.getTimerCount()).toBe(1);
    } finally {
      unregisterFast();
      reaper.dispose();
      intervalsSpy.mockRestore();
    }
  });

  it('preserves elapsed wait when rescaling to a longer active interval', async () => {
    vi.useFakeTimers();
    let fastActive = false;
    let slowActive = true;
    const fastReap = vi.fn();
    const slowReap = vi.fn(() => {
      slowActive = false;
    });
    const reaper = createSharedSessionReaper({ writeLine: () => {} });
    const fast: SessionReaperParticipant = {
      intervalMs: 1_000,
      idleTimeoutMs: 1_000,
      hasSessions: () => fastActive,
      reap: fastReap,
    };
    const slow: SessionReaperParticipant = {
      intervalMs: 60_000,
      idleTimeoutMs: 1_000,
      hasSessions: () => slowActive,
      reap: slowReap,
    };
    try {
      reaper.register(fast);
      reaper.register(slow);
      fastActive = true;
      reaper.notifyActive(fast);
      reaper.notifyActive(slow);
      await vi.advanceTimersByTimeAsync(59_000);
      reaper.notifyIdle(fast);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(slowReap).toHaveBeenCalledTimes(1);
      expect(fastReap).toHaveBeenCalledTimes(59);
      expect(reaper.timerActive).toBe(false);
    } finally {
      reaper.dispose();
    }
  });

  it('restores the nominal interval after rescaling to a shorter remaining delay', async () => {
    vi.useFakeTimers();
    const intervals: number[] = [];
    const realSetInterval = globalThis.setInterval;
    const intervalsSpy = vi
      .spyOn(globalThis, 'setInterval')
      .mockImplementation(((fn: () => void, ms?: number) => {
        intervals.push(ms!);
        return realSetInterval(fn, ms);
      }) as typeof setInterval);
    const reaper = createSharedSessionReaper({ writeLine: () => {} });
    const fastActive = true;
    const slowReap = vi.fn();
    const fast: SessionReaperParticipant = {
      intervalMs: 1_000,
      idleTimeoutMs: 1_000,
      hasSessions: () => fastActive,
      reap: vi.fn(),
    };
    const slow: SessionReaperParticipant = {
      intervalMs: 60_000,
      idleTimeoutMs: 1_000,
      hasSessions: () => true,
      reap: slowReap,
    };
    try {
      reaper.register(fast);
      reaper.register(slow);
      reaper.notifyActive(fast);
      reaper.notifyActive(slow);
      await vi.advanceTimersByTimeAsync(59_000);
      reaper.notifyIdle(fast);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(slowReap).toHaveBeenCalledTimes(1);
      expect(reaper.timerActive).toBe(true);

      await vi.advanceTimersByTimeAsync(59_000);
      expect(slowReap).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(slowReap).toHaveBeenCalledTimes(2);
      expect(intervals.at(-1)).toBe(60_000);
      expect(vi.getTimerCount()).toBe(1);
    } finally {
      reaper.dispose();
      intervalsSpy.mockRestore();
    }
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, 2_147_483_648])(
    'rejects an invalid reaper interval without arming a timer: %s',
    (intervalMs) => {
      const reaper = createSharedSessionReaper({ writeLine: () => {} });
      const participant: SessionReaperParticipant = {
        intervalMs,
        idleTimeoutMs: 1_000,
        hasSessions: () => true,
        reap: vi.fn(),
      };
      expect(() => reaper.register(participant)).toThrow(RangeError);
      expect(reaper.activeCount).toBe(0);
      expect(reaper.timerActive).toBe(false);
      reaper.dispose();
    },
  );

  it('revalidates an interval at activation after the participant input changes', () => {
    const reaper = createSharedSessionReaper({ writeLine: () => {} });
    const participant: SessionReaperParticipant = {
      intervalMs: 1_000,
      idleTimeoutMs: 1_000,
      hasSessions: () => true,
      reap: vi.fn(),
    };
    reaper.register(participant);
    Reflect.set(participant, 'intervalMs', Number.POSITIVE_INFINITY);
    expect(() => reaper.notifyActive(participant)).toThrow(RangeError);
    expect(reaper.activeCount).toBe(0);
    expect(reaper.timerActive).toBe(false);
    reaper.dispose();
  });

  it("keeps the private fallback's eager interval until an explicit stop", async () => {
    vi.useFakeTimers();
    const logs: string[] = [];
    const entries = new Map<
      string,
      {
        sessionId: string;
        createdAt: string;
        lastSubscriberLeftAt: number;
      }
    >();
    const reap = vi.fn(() => entries.clear());
    const reaper = createIdleSessionReaper({
      sessionReapIntervalMs: 500,
      sessionIdleTimeoutMs: 1,
      isStopped: () => false,
      getEntries: () => entries,
      isAutoCloseCandidate: () => true,
      onReap: reap,
      writeLog: (line) => logs.push(line),
    });

    reaper.start();
    reaper.start();
    expect(vi.getTimerCount()).toBe(1);
    expect(logs).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(500);
    expect(reap).not.toHaveBeenCalled();

    entries.set('idle', {
      sessionId: 'idle',
      createdAt: new Date().toISOString(),
      lastSubscriberLeftAt: Date.now(),
    });
    await vi.advanceTimersByTimeAsync(500);
    expect(reap).toHaveBeenCalledTimes(1);
    expect(entries.size).toBe(0);
    await vi.advanceTimersByTimeAsync(500);
    expect(reap).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(1);

    reaper.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not start the private fallback again after stop', () => {
    vi.useFakeTimers();
    const reaper = createIdleSessionReaper({
      sessionReapIntervalMs: 500,
      sessionIdleTimeoutMs: 5_000,
      isStopped: () => false,
      getEntries: () => [],
      isAutoCloseCandidate: () => true,
      onReap: vi.fn(),
      writeLog: () => {},
    });
    reaper.start();
    expect(vi.getTimerCount()).toBe(1);
    reaper.stop();
    expect(vi.getTimerCount()).toBe(0);
    reaper.start();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('unrefs every armed interval so an idle daemon can still exit', () => {
    // Fake timers make unref a silent no-op, so stub the factory and observe the
    // call instead of reading ref-ness off the handle.
    const unref = vi.fn();
    const handle = { unref } as unknown as NodeJS.Timeout;
    const si = vi
      .spyOn(globalThis, 'setInterval')
      .mockReturnValue(handle as unknown as ReturnType<typeof setInterval>);
    const ci = vi
      .spyOn(globalThis, 'clearInterval')
      .mockImplementation(() => {});
    try {
      const reaper = createSharedSessionReaper({ writeLine: () => {} });
      const participant: SessionReaperParticipant = {
        intervalMs: 3_000,
        idleTimeoutMs: 5_000,
        hasSessions: () => true,
        reap: vi.fn(),
      };
      reaper.register(participant);
      reaper.notifyActive(participant);
      expect(si).toHaveBeenCalledTimes(1);
      expect(unref).toHaveBeenCalledTimes(1);
      const secondUnref = vi.fn();
      si.mockReturnValue({ unref: secondUnref } as unknown as NodeJS.Timeout);
      expect(si).toHaveBeenCalledTimes(1);
      const rescaled: SessionReaperParticipant = {
        intervalMs: 100,
        idleTimeoutMs: 5_000,
        hasSessions: () => true,
        reap: vi.fn(),
      };
      reaper.register(rescaled);
      reaper.notifyActive(rescaled);
      expect(si).toHaveBeenCalledTimes(2);
      expect(secondUnref).toHaveBeenCalledTimes(1);
      reaper.dispose();

      unref.mockClear();
      si.mockClear();
      si.mockReturnValue(handle as unknown as ReturnType<typeof setInterval>);
      const privateReaper = createIdleSessionReaper({
        sessionReapIntervalMs: 1_000,
        sessionIdleTimeoutMs: 5_000,
        isStopped: () => false,
        getEntries: () => [],
        isAutoCloseCandidate: () => true,
        onReap: vi.fn(),
        writeLog: () => {},
      });
      privateReaper.start();
      expect(si).toHaveBeenCalledTimes(1);
      expect(unref).toHaveBeenCalledTimes(1);
      privateReaper.stop();
    } finally {
      si.mockRestore();
      ci.mockRestore();
    }
  });
});
