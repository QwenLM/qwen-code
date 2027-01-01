/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { PROTOCOL_VERSION } from '@agentclientprotocol/sdk';
import { describe, expect, it, vi } from 'vitest';
import { makeBridge, makeChannel, WS_A } from '../internal/testUtils.js';
import type { AcpChannel } from './channel.js';
import { BridgeTimeoutError, PREPARE_SHUTDOWN_EXT_METHOD } from '../status.js';
import {
  SHARD_CHANNEL_LIVENESS_INTERVAL_MS,
  SHARD_CHANNEL_LIVENESS_PROBE_TIMEOUT_MS,
} from './channel-liveness.js';
import {
  CHANNEL_LIVENESS_META_KEY,
  CHANNEL_LIVENESS_VERSION,
} from '../bridgeTypes.js';

describe('channel startup', () => {
  it.each([true, false])(
    'negotiates shutdown preparation only with supporting children: %s',
    async (supported) => {
      const handle = makeChannel({
        initializeImpl: async () => ({
          protocolVersion: PROTOCOL_VERSION,
          _meta: supported ? { [PREPARE_SHUTDOWN_EXT_METHOD]: 1 } : {},
        }),
      });
      const register =
        vi.fn<NonNullable<AcpChannel['setShutdownPreparation']>>();
      handle.channel.setShutdownPreparation = register;
      const bridge = makeBridge({ channelFactory: async () => handle.channel });
      try {
        await bridge.preheat();
        expect(register).toHaveBeenCalledTimes(supported ? 1 : 0);
        if (supported) {
          await register.mock.calls[0][0]();
          expect(handle.agent.extMethodCalls).toContainEqual({
            method: PREPARE_SHUTDOWN_EXT_METHOD,
            params: {},
          });
        }
      } finally {
        await bridge.shutdown();
      }
    },
  );

  it('completes a slow cold startup across a forward clock step and reuses its channel', async () => {
    vi.useFakeTimers();
    const handle = makeChannel({ initializeDelayMs: 30 });
    let releaseFactory!: (channel: AcpChannel) => void;
    const factory = new Promise<AcpChannel>((resolve) => {
      releaseFactory = resolve;
    });
    const channelFactory = vi.fn(() => factory);
    const bridge = makeBridge({ initializeTimeoutMs: 50, channelFactory });

    try {
      const preheat = bridge.preheat().catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(45);
      vi.setSystemTime(Date.now() + 5_000);
      releaseFactory(handle.channel);
      await vi.advanceTimersByTimeAsync(30);
      expect(await preheat).toBeUndefined();
      expect(bridge.isChannelLive()).toBe(true);
      await bridge.preheat();
      expect(channelFactory).toHaveBeenCalledOnce();
      expect(handle.agent.initializeCalls).toHaveLength(1);
      expect(handle.killed).toBe(false);
    } finally {
      releaseFactory(handle.channel);
      await bridge.shutdown();
      vi.useRealTimers();
    }
  });

  it.each([
    [75, 25],
    [75.5, 24],
    [101, 1],
  ])(
    'clamps initialize after a %d ms factory stall to %d ms despite a backward clock step',
    async (elapsedMs, expectedBudgetMs) => {
      vi.useFakeTimers();
      const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
      const handle = makeChannel({
        initializeImpl: () => new Promise(() => {}),
      });
      let releaseFactory!: (channel: AcpChannel) => void;
      const factory = new Promise<AcpChannel>((resolve) => {
        releaseFactory = resolve;
      });
      const bridge = makeBridge({
        initializeTimeoutMs: 50,
        channelFactory: () => factory,
      });

      try {
        const settled = vi.fn();
        const preheat = bridge.preheat().catch((error: unknown) => error);
        void preheat.then(settled);
        clock.mockReturnValue(elapsedMs);
        vi.setSystemTime(Date.now() - 5_000);
        releaseFactory(handle.channel);
        await vi.advanceTimersByTimeAsync(0);
        expect(handle.agent.initializeCalls).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(expectedBudgetMs - 1);
        expect(handle.killed).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        expect(settled).toHaveBeenCalledOnce();
        expect(handle.killed).toBe(true);
        expect(await preheat).toMatchObject({
          name: 'BridgeTimeoutError',
          label: 'initialize',
          timeoutMs: expectedBudgetMs,
        });
        expect(bridge.isChannelLive()).toBe(false);
      } finally {
        releaseFactory(handle.channel);
        await vi.advanceTimersByTimeAsync(50);
        await bridge.shutdown();
        clock.mockRestore();
        vi.useRealTimers();
      }
    },
  );

  it('gives initialize its own budget after a slow channel factory', async () => {
    vi.useFakeTimers();
    let finishInitialize!: () => void;
    const initializing = new Promise<void>((resolve) => {
      finishInitialize = resolve;
    });
    const handle = makeChannel({
      initializeImpl: async () => {
        await initializing;
        return { protocolVersion: PROTOCOL_VERSION };
      },
    });
    let releaseFactory!: (channel: AcpChannel) => void;
    const factoryResult = new Promise<AcpChannel>((resolve) => {
      releaseFactory = resolve;
    });
    let signal: AbortSignal | undefined;
    const bridge = makeBridge({
      initializeTimeoutMs: 50,
      channelFactory: (_workspace, _env, startupSignal) => {
        signal = startupSignal;
        return factoryResult;
      },
    });

    try {
      const preheat = bridge.preheat().catch((error: unknown) => error);
      // The factory spends 30 ms of its own 50 ms budget before the handshake
      // starts. Regression for #14977: `initialize` used to inherit the 20 ms
      // the factory left, so a cold spawn could starve it down to the 1 ms
      // floor and no retry could ever succeed.
      await vi.advanceTimersByTimeAsync(30);
      releaseFactory(handle.channel);
      await vi.advanceTimersByTimeAsync(0);
      expect(handle.agent.initializeCalls).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(49);
      expect(signal?.aborted).toBe(false);
      expect(handle.killed).toBe(false);
      await vi.advanceTimersByTimeAsync(1);

      const error = await preheat;
      expect(error).toBeInstanceOf(BridgeTimeoutError);
      expect(error).toMatchObject({ label: 'initialize', timeoutMs: 50 });
      expect(signal?.reason).toBe(error);
      expect(handle.killed).toBe(true);
      expect(bridge.isChannelLive()).toBe(false);
    } finally {
      releaseFactory(handle.channel);
      finishInitialize();
      await bridge.shutdown();
      vi.useRealTimers();
    }
  });

  it('registers a constructed channel before the next microtask can force shutdown', async () => {
    const handle = makeChannel();
    const stream = handle.channel.stream;
    const killSync = vi.fn(handle.channel.killSync);
    let forced!: () => void;
    const forceShutdown = new Promise<void>((resolve) => {
      forced = resolve;
    });
    handle.channel = {
      ...handle.channel,
      get stream() {
        queueMicrotask(() => {
          bridge.killAllSync();
          forced();
        });
        return stream;
      },
      killSync,
    };
    const allocate = vi.fn(() => 1);
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      runtimeEpochSource: { current: () => 0, allocate },
    });

    try {
      const result = bridge.preheat().catch((error: unknown) => error);
      await forceShutdown;
      expect(killSync).toHaveBeenCalledOnce();
      expect(await result).toBeInstanceOf(Error);
      expect(allocate).not.toHaveBeenCalled();
      expect(bridge.isChannelLive()).toBe(false);
    } finally {
      await bridge.shutdown();
    }
  });

  it('waits for a pending factory during shutdown and refuses publication', async () => {
    const handle = makeChannel();
    let releaseFactory!: (channel: AcpChannel) => void;
    const factoryResult = new Promise<AcpChannel>((resolve) => {
      releaseFactory = resolve;
    });
    let signal: AbortSignal | undefined;
    const allocate = vi.fn(() => 1);
    const bridge = makeBridge({
      channelFactory: (_workspace, _env, startupSignal) => {
        signal = startupSignal;
        return factoryResult;
      },
      runtimeEpochSource: { current: () => 0, allocate },
    });

    try {
      const preheat = bridge.preheat().catch((error: unknown) => error);
      const stopped = vi.fn();
      const shutdown = bridge.shutdown().then(stopped);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(stopped).not.toHaveBeenCalled();
      releaseFactory(handle.channel);

      const error = await preheat;
      expect(error).toBeInstanceOf(Error);
      expect(error).toMatchObject({
        message: 'AcpSessionBridge is shutting down',
      });
      await shutdown;
      expect(signal?.aborted).toBe(true);
      expect(handle.killed).toBe(true);
      expect(handle.agent.initializeCalls).toHaveLength(1);
      expect(handle.agent.newSessionCalls).toHaveLength(0);
      expect(allocate).not.toHaveBeenCalled();
      expect(bridge.isChannelLive()).toBe(false);
    } finally {
      releaseFactory(handle.channel);
      await bridge.shutdown();
    }
  });

  it('bounds a stalled getSameHostStaging probe inside initTimeoutMs', async () => {
    const { createChannelStartup } = await import('./channel-startup.js');
    const { createChannelLifecycle } = await import('./channel-lifecycle.js');
    const { createHarnessConnection } = await import('./channel-connection.js');
    const handle = makeChannel();
    const lifecycle = createChannelLifecycle();
    const telemetry = {
      event: () => {},
      withSpan: async <T>(_n: string, _a: unknown, fn: () => Promise<T>) =>
        fn(),
    } as unknown as Parameters<typeof createChannelStartup>[0]['telemetry'];
    const startup = createChannelStartup({
      channelFactory: async () => handle.channel,
      boundWorkspace: '/work/a',
      childEnvOverrides: {},
      initTimeoutMs: 60,
      telemetry,
      channelLifecycle: lifecycle,
      initialRuntimeEpoch: 0,
      runtimeEpochSource: { current: () => 0, allocate: () => 1 },
      fileCapabilities: { readTextFile: false, writeTextFile: true },
      getSameHostStaging: () => new Promise(() => {}),
      isExternalToolGuardRequired: () => false,
      isShuttingDown: () => false,
      constructHarnessChannel: (channel, id) => {
        const connection = createHarnessConnection(
          {
            requestPermission: async () => ({
              outcome: { outcome: 'cancelled' as const },
            }),
            sessionUpdate: async () => {},
          },
          channel,
        );
        return {
          id,
          channel,
          connection,
          engine: 'legacy',
          runtimeEpoch: 0,
          isDying: false,
          transportUnavailable: false,
          transportClosed: new Promise<never>(() => {}),
          markTransportUnavailable: () => {},
          markDying: () => {},
          retirementReceipts: false,
          channelLiveness: false,
          livenessState: 'unnegotiated',
          livenessPingInFlight: false,
          livenessConsecutiveFailures: 0,
          livenessPingStartedAt: undefined,
          livenessTimer: undefined,
          activeWork: undefined,
          activeWorkHoldCount: 0,
          activeWorkHeartbeatAt: undefined,
          activeWorkStaleTimer: undefined,
          lastActivityAt: Date.now(),
        } as unknown as ReturnType<
          Parameters<typeof createChannelStartup>[0]['constructHarnessChannel']
        >;
      },
      handleChannelTransportUnavailable: () => {},
      handleChannelExit: () => {},
      killChannelWithLog: async () => {
        await handle.channel.kill();
      },
      sessionCount: () => 0,
    });

    await expect(startup.start()).rejects.toThrow(/initialize timed out/i);
    expect(handle.killed).toBe(true);
  });

  it('starts every shard monitor with the shard cadence and keeps non-primary shards active', async () => {
    const liveness = await import('./channel-liveness.js');
    const captured: Array<{
      intervalMs?: number;
      probeTimeoutMs?: number;
      isActive: () => boolean;
    }> = [];
    vi.spyOn(liveness, 'startChannelLivenessMonitor').mockImplementation(
      (options) => {
        captured.push(options as unknown as (typeof captured)[number]);
        return { stop: () => {} };
      },
    );
    const livenessInit = async () => ({
      protocolVersion: PROTOCOL_VERSION,
      agentCapabilities: {},
      authMethods: [],
      _meta: {
        [CHANNEL_LIVENESS_META_KEY]: { v: CHANNEL_LIVENESS_VERSION },
      },
    });
    const channels = [
      makeChannel({
        sessionIdPrefix: 'cadence-one',
        initializeImpl: livenessInit,
      }),
      makeChannel({
        sessionIdPrefix: 'cadence-two',
        initializeImpl: livenessInit,
      }),
    ];
    let next = 0;
    const bridge = makeBridge({
      sessionScope: 'thread',
      maxSessionsPerChild: 1,
      channelFactory: async () => channels[next++]!.channel,
    });
    try {
      await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      expect(captured).toHaveLength(2);
      for (const options of captured) {
        expect(options.intervalMs).toBe(SHARD_CHANNEL_LIVENESS_INTERVAL_MS);
        expect(options.probeTimeoutMs).toBe(
          SHARD_CHANNEL_LIVENESS_PROBE_TIMEOUT_MS,
        );
        // Reverting isActive to the single-channel expression makes every
        // non-primary shard report inactive on its first tick, so a wedged
        // overflow child would never be detected or quarantined.
        expect(options.isActive()).toBe(true);
      }
    } finally {
      await bridge.shutdown();
      vi.restoreAllMocks();
    }
  });

  it('invokes startup.onStartupSettled only after initialize/publication and reports initialize failure', async () => {
    const out: Array<{ ok: boolean; pid?: number; live?: boolean }> = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const okCh = makeChannel({
      initializeImpl: async () => (
        await gate,
        { protocolVersion: PROTOCOL_VERSION }
      ),
    });
    okCh.channel.pid = 4321;
    const failCh = makeChannel({
      initializeImpl: async () => Promise.reject(new Error('init-boom')),
    });
    let n = 0;
    const bridge = makeBridge({
      channelFactory: async (_ws, _env, _sig, s) => {
        s!.onStartupSettled = (o) =>
          out.push(
            o.ok
              ? { ok: true, pid: o.channel.pid, live: bridge.isChannelLive() }
              : { ok: false },
          );
        return n++ === 0 ? failCh.channel : okCh.channel;
      },
    });
    try {
      await expect(bridge.preheat()).rejects.toThrow();
      expect(out).toEqual([{ ok: false }]);
      const p = bridge.preheat();
      await vi.waitFor(() =>
        expect(okCh.agent.initializeCalls).toHaveLength(1),
      );
      expect(out).toHaveLength(1);
      release();
      await p;
      expect(out[1]).toEqual({ ok: true, pid: 4321, live: true });
    } finally {
      release();
      await bridge.shutdown();
    }
  });
});
