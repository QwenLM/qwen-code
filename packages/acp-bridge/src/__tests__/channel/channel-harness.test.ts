/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeBridge, makeChannel, WS_A } from '../../internal/testUtils.js';
import type { AcpChannel } from '../../channel.js';
import {
  SESSION_INITIAL_CWD_META_KEY,
  WORKTREE_MCP_DEFER_META_KEY,
  type BridgeSession,
} from '../../bridgeTypes.js';
import { AcpChildCapacityExceededError } from '../../bridgeErrors.js';
import { createChannelHarness } from '../../channel-harness.js';
import * as channelLifecycle from '../../channel-lifecycle.js';
import { createSessionControlPlane } from '../../session-control-plane.js';
import { SERVE_CONTROL_EXT_METHODS } from '../../status.js';

describe('channel harness ownership', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('preserves all six exit cleanup steps for the current channel', async () => {
    vi.useFakeTimers();
    const handle = makeChannel();
    const order: string[] = [];
    const createLifecycle = channelLifecycle.createChannelLifecycle;
    vi.spyOn(channelLifecycle, 'createChannelLifecycle').mockImplementation(
      () => {
        const lifecycle = createLifecycle();
        const remove = lifecycle.remove;
        vi.spyOn(lifecycle, 'remove').mockImplementation((info) => {
          order.push('remove');
          remove(info);
        });
        return lifecycle;
      },
    );
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    const clearTimer = globalThis.clearTimeout;
    vi.spyOn(globalThis, 'clearTimeout').mockImplementation((timer) => {
      if (idleTimer !== undefined && timer === idleTimer) {
        order.push('cancelIdleTimer');
      }
      clearTimer(timer);
    });
    let harness!: ReturnType<typeof createChannelHarness>;
    const bridge = createSessionControlPlane(
      {
        boundWorkspace: WS_A,
        channelFactory: async () => handle.channel,
        channelIdleTimeoutMs: 1000,
      },
      (options) => {
        harness = createChannelHarness({
          ...options,
          constructHarnessChannel(channel, id) {
            const info = options.constructHarnessChannel(channel, id);
            info.channelLiveness = { stop: () => order.push('liveness.stop') };
            return info;
          },
          handleChannelTransportUnavailable(info) {
            order.push('transportUnavailable');
            options.handleChannelTransportUnavailable(info);
          },
          beforeChannelExit(info) {
            order.push('beforeExit');
            options.beforeChannelExit(info);
          },
          handleChannelExit(info, exitInfo) {
            order.push('sessionExit');
            options.handleChannelExit(info, exitInfo);
          },
        });
        return harness;
      },
    );

    try {
      const info = await harness.ensure();
      const setTimer = vi.spyOn(globalThis, 'setTimeout');
      const armed = harness.startIdleTimer(info);
      idleTimer = setTimer.mock.results.at(-1)?.value;
      await armed;
      expect(idleTimer).toBeDefined();
      order.length = 0;

      handle.crash();
      await handle.channel.exited;

      expect(order).toEqual([
        'liveness.stop',
        'transportUnavailable',
        'cancelIdleTimer',
        'beforeExit',
        'remove',
        'sessionExit',
      ]);
      expect(harness.current).toBeUndefined();
      expect(harness.has(info)).toBe(false);
    } finally {
      await bridge.shutdown();
    }
  });

  it('does not visit a new preheated channel while an older settlement awaits exit', async () => {
    let releaseExit!: () => void;
    let startedKill!: () => void;
    const exit = new Promise<void>((resolve) => {
      releaseExit = resolve;
    });
    const killing = new Promise<void>((resolve) => {
      startedKill = resolve;
    });
    const old = makeChannel({ extMethodImpl: () => ({ available: true }) });
    const fresh = makeChannel();
    const kill = old.channel.kill.bind(old.channel);
    vi.spyOn(old.channel, 'kill').mockImplementation(async () => {
      startedKill();
      await exit;
      await kill();
    });
    const factory = vi
      .fn<() => Promise<AcpChannel>>()
      .mockResolvedValueOnce(old.channel)
      .mockResolvedValue(fresh.channel);
    const bridge = makeBridge({
      channelFactory: factory,
      channelIdleTimeoutMs: 0,
    });
    let operation: Promise<boolean> | undefined;
    try {
      await bridge.preheat();
      operation = bridge.isWorkspaceMemoryRememberAvailable!();
      await killing;
      await bridge.preheat();
      expect(fresh.killed).toBe(false);
      releaseExit();
      expect(await operation).toBe(true);
      expect(fresh.killed).toBe(false);
      expect(bridge.isChannelLive()).toBe(true);
      expect(factory).toHaveBeenCalledTimes(2);
    } finally {
      releaseExit();
      await operation;
      await bridge.shutdown();
    }
  });

  it('keeps the replacement idle timer armed when an old channel exits late', async () => {
    vi.useFakeTimers();
    const old = makeChannel();
    const replacement = makeChannel();
    const factory = vi
      .fn<() => Promise<AcpChannel>>()
      .mockResolvedValueOnce(old.channel)
      .mockResolvedValue(replacement.channel);
    let harness!: ReturnType<typeof createChannelHarness>;
    const bridge = createSessionControlPlane(
      {
        boundWorkspace: WS_A,
        channelFactory: factory,
        channelIdleTimeoutMs: 1000,
      },
      (options) => {
        harness = createChannelHarness(options);
        return harness;
      },
    );

    try {
      const oldInfo = await harness.ensure();
      harness.markDying([oldInfo]);
      const freshInfo = await harness.ensure();
      const setTimer = vi.spyOn(globalThis, 'setTimeout');
      const clearTimer = vi.spyOn(globalThis, 'clearTimeout');
      const armed = harness.startIdleTimer(freshInfo);
      const idleTimer = setTimer.mock.results.at(-1)?.value;
      await armed;
      expect(idleTimer).toBeDefined();
      clearTimer.mockClear();

      old.crash();
      await old.channel.exited;

      expect(harness.current).toBe(freshInfo);
      expect(harness.has(oldInfo)).toBe(false);
      expect(harness.has(freshInfo)).toBe(true);
      expect(clearTimer).not.toHaveBeenCalledWith(idleTimer);
      expect(replacement.killed).toBe(false);
      await vi.advanceTimersByTimeAsync(1000);
      expect(replacement.killed).toBe(true);
      await replacement.channel.exited;
      expect(harness.current).toBeUndefined();
    } finally {
      await bridge.shutdown();
    }
  });

  it('removes the exited physical channel before a session lifecycle callback starts its replacement', async () => {
    const old = makeChannel({ sessionIdPrefix: 'old' });
    const replacement = makeChannel({ sessionIdPrefix: 'replacement' });
    const factory = vi
      .fn<() => Promise<AcpChannel>>()
      .mockResolvedValueOnce(old.channel)
      .mockResolvedValue(replacement.channel);
    let replacing: Promise<BridgeSession> | undefined;
    const removed: string[] = [];
    const bridge = makeBridge({
      channelFactory: factory,
      sessionScope: 'thread',
      sessionLifecycle(event) {
        if (event.type !== 'removed' || event.reason !== 'channel_closed') {
          return;
        }
        removed.push(event.sessionId);
        replacing ??= bridge.spawnOrAttach({ workspaceCwd: WS_A });
      },
    });

    try {
      const first = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const second = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      old.crash();
      await old.channel.exited;
      expect(replacing).toBeDefined();
      const fresh = await replacing!;
      expect(removed).toEqual([first.sessionId, second.sessionId]);
      expect(factory).toHaveBeenCalledTimes(2);
      expect(bridge.sessionCount).toBe(1);
      expect(bridge.getSessionSummary(fresh.sessionId).sessionId).toBe(
        fresh.sessionId,
      );

      const sibling = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      expect(sibling.sessionId).not.toBe(fresh.sessionId);
      expect(factory).toHaveBeenCalledTimes(2);
      expect(replacement.agent.newSessionCalls).toHaveLength(2);
    } finally {
      await bridge.shutdown();
    }
  });

  it('keeps physical force-kill ownership while shutdown publishes session removal callbacks', async () => {
    const handle = makeChannel({ sessionIdPrefix: 'shutdown' });
    const kill = handle.channel.kill;
    const killSync = vi.fn(handle.channel.killSync);
    const order: string[] = [];
    handle.channel = {
      ...handle.channel,
      kill: async () => {
        order.push('kill');
        await kill();
      },
      killSync,
    };
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      sessionScope: 'thread',
      sessionLifecycle(event) {
        if (event.type !== 'removed' || event.reason !== 'daemon_shutdown') {
          return;
        }
        order.push(event.sessionId);
        if (order.length === 1) {
          bridge.killAllSync();
        }
      },
    });

    try {
      const first = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const second = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const shutdown = bridge.shutdown();
      expect(bridge.shutdown()).toBe(shutdown);
      expect(bridge.sessionCount).toBe(0);
      expect(killSync).toHaveBeenCalledOnce();
      expect(order).toEqual([first.sessionId, second.sessionId, 'kill']);
      await shutdown;
    } finally {
      await bridge.shutdown();
    }
  });

  it('attaches initialCwd metadata alongside MCP defer and parses canonical receipts', async () => {
    const handle = makeChannel();
    let harness!: ReturnType<typeof createChannelHarness>;
    const bridge = createSessionControlPlane(
      {
        boundWorkspace: WS_A,
        channelFactory: async () => handle.channel,
      },
      (options) => {
        harness = createChannelHarness(options);
        return harness;
      },
    );

    try {
      const baseRequest = { cwd: WS_A, mcpServers: [] };
      const wtPath = `${WS_A}/.qwen/worktrees/task-1`;
      const wtRoot = `${WS_A}/.qwen/worktrees`;

      expect(harness.withWorktreeInitialization(baseRequest, false)).toBe(
        baseRequest,
      );
      expect(
        harness.withWorktreeInitialization(baseRequest, true, {
          path: wtPath,
          allowedRoots: [wtRoot],
        })._meta,
      ).toEqual({
        [WORKTREE_MCP_DEFER_META_KEY]: true,
        [SESSION_INITIAL_CWD_META_KEY]: {
          path: wtPath,
          allowedRoots: [wtRoot],
        },
      });

      expect(
        harness.extractAppliedInitialCwd(
          { _meta: { [SESSION_INITIAL_CWD_META_KEY]: wtPath } },
          { path: wtPath, allowedRoots: [wtRoot] },
        ),
      ).toBe(wtPath);
      expect(
        harness.extractAppliedInitialCwd(
          { _meta: { [SESSION_INITIAL_CWD_META_KEY]: wtPath } },
          undefined,
        ),
      ).toBeUndefined();
      expect(
        harness.extractAppliedInitialCwd(
          { _meta: { [SESSION_INITIAL_CWD_META_KEY]: 'relative/path' } },
          { path: wtPath },
        ),
      ).toBeUndefined();
      expect(
        harness.extractAppliedInitialCwd(
          { _meta: { [SESSION_INITIAL_CWD_META_KEY]: `${wtPath}\0bad` } },
          { path: wtPath },
        ),
      ).toBeUndefined();
    } finally {
      await bridge.shutdown();
    }
  });

  it('retires an unused channel when preheat is aborted with channelIdleTimeoutMs=0 and respects active keepAliveMs', async () => {
    let resolveInit!: () => void;
    let markInitStarted!: () => void;
    const initStarted = new Promise<void>((r) => {
      markInitStarted = r;
    });
    const handle = makeChannel({
      initializeImpl: () => {
        markInitStarted();
        return new Promise((resolve) => {
          resolveInit = () =>
            resolve({
              protocolVersion: 1,
              agentCapabilities: {},
              authMethods: [],
            });
        });
      },
    });
    const bridge = createSessionControlPlane(
      {
        boundWorkspace: WS_A,
        channelIdleTimeoutMs: 0,
        channelFactory: async () => handle.channel,
      },
      createChannelHarness,
    );

    try {
      const ac = new AbortController();
      const preheatPromise = bridge.preheat({ signal: ac.signal });
      await initStarted;
      ac.abort();
      resolveInit();
      await preheatPromise;
      expect(handle.killed).toBe(true);
      expect(bridge.isChannelLive()).toBe(false);
    } finally {
      await bridge.shutdown();
    }

    // KeepAlive-only protection: once an explicit `keepAliveMs` preheat has
    // ALREADY finished (`hasNoChannelWork === true`), aborting a speculative
    // preheat must still keep the channel alive solely via
    // `resolvedChannelIdleTimeoutMs > 0`.
    const handle2 = makeChannel();
    const bridge2 = createSessionControlPlane(
      {
        boundWorkspace: WS_A,
        channelIdleTimeoutMs: 0,
        channelFactory: async () => handle2.channel,
      },
      createChannelHarness,
    );

    try {
      await bridge2.preheat({ keepAliveMs: 60_000 });
      const ac = new AbortController();
      ac.abort();
      await bridge2.preheat({ signal: ac.signal });
      expect(handle2.killed).toBe(false);
      expect(bridge2.isChannelLive()).toBe(true);
    } finally {
      await bridge2.shutdown();
    }

    // In-flight spawn protection: when a concurrent `spawnOrAttach` is active
    // on the channel (`hasNoChannelWork === false`), aborting a speculative
    // preheat must not kill the channel.
    let resolveSpawn!: (resp: { sessionId: string }) => void;
    let markSpawnStarted!: () => void;
    const spawnStarted = new Promise<void>((r) => {
      markSpawnStarted = r;
    });
    const handle3 = makeChannel({
      newSessionImpl: () => {
        markSpawnStarted();
        return new Promise((resolve) => {
          resolveSpawn = resolve;
        });
      },
    });
    const bridge3 = createSessionControlPlane(
      {
        boundWorkspace: WS_A,
        channelIdleTimeoutMs: 0,
        channelFactory: async () => handle3.channel,
      },
      createChannelHarness,
    );

    try {
      const spawnPromise = bridge3.spawnOrAttach({ workspaceCwd: WS_A });
      await spawnStarted;
      const ac = new AbortController();
      ac.abort();
      await bridge3.preheat({ signal: ac.signal });
      expect(handle3.killed).toBe(false);
      resolveSpawn({ sessionId: 'sess-inflight' });
      await spawnPromise;
    } finally {
      await bridge3.shutdown();
    }
  });

  it('resolves killChannelWithLog false when the synchronous termination prefix throws', async () => {
    const handle = makeChannel({
      newSessionImpl: async () => {
        throw new Error('newSession boom');
      },
    });
    const bridge = createSessionControlPlane(
      {
        boundWorkspace: WS_A,
        channelFactory: async () => handle.channel,
      },
      (options) =>
        createChannelHarness({
          ...options,
          onChannelTerminationStart: () => {
            throw new Error('termination hook threw');
          },
        }),
    );

    try {
      const teardowns: Array<Promise<boolean>> = [];
      await expect(
        bridge.spawnOrAttach({
          workspaceCwd: WS_A,
          onFailedSpawnTeardown: (settlement) => {
            teardowns.push(settlement);
          },
        }),
      ).rejects.toThrow();

      expect(teardowns).toHaveLength(1);
      // Always-resolves-boolean invariant holds even when the prefix throws,
      // so the failed-spawn consumer preserves the checkout instead of
      // surfacing an unhandled rejection.
      await expect(teardowns[0]).resolves.toBe(false);
    } finally {
      await bridge.shutdown();
    }
  });

  it('keeps the draining workspace-control command resolving when the pending-empty reap prefix throws', async () => {
    let calls = 0;
    const handle = makeChannel({
      newSessionImpl: async () => {
        calls += 1;
        if (calls === 2) throw new Error('second newSession failed');
        return { sessionId: `sess-reap-${calls}` };
      },
    });
    let throwOnTermination = false;
    let reapTerminationStarts = 0;
    let bootedChannel: { emptyReapPending: boolean } | undefined;
    const bridge = createSessionControlPlane(
      {
        boundWorkspace: WS_A,
        channelIdleTimeoutMs: 0,
        channelFactory: async () => handle.channel,
      },
      (options) =>
        createChannelHarness({
          ...options,
          constructHarnessChannel(channel, id) {
            const info = options.constructHarnessChannel(channel, id);
            bootedChannel = info;
            return info;
          },
          onChannelTerminationStart: (info) => {
            // Only the reap clears `emptyReapPending` before invoking the hook;
            // `killChannelWithLog` leaves it set. Counting every termination
            // would not distinguish the two, because dropping the reap lets
            // `startIdleTimer` kill the same channel through the other path.
            if (!info.emptyReapPending) reapTerminationStarts += 1;
            if (throwOnTermination) throw new Error('termination hook threw');
          },
        }),
    );

    try {
      const first = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      // Failing newSession while the channel still hosts `first` takes the
      // `emptyReapPending = true` branch instead of registering a teardown.
      await expect(
        bridge.spawnOrAttach({ workspaceCwd: WS_A, sessionScope: 'thread' }),
      ).rejects.toThrow();

      // The premise the count below relies on: the flag is genuinely pending,
      // so only the reap can clear it before a termination hook runs.
      expect(bootedChannel?.emptyReapPending).toBe(true);

      // Arm the throwing hook BEFORE draining: the drain's own settlement is
      // what reaps the now-empty channel, so its prefix throws inside the
      // workspace-control command's finally.
      throwOnTermination = true;
      reapTerminationStarts = 0;
      await expect(bridge.killSession(first.sessionId)).resolves.not.toThrow();
      expect(reapTerminationStarts).toBeGreaterThanOrEqual(1);
    } finally {
      throwOnTermination = false;
      await bridge.shutdown();
    }
  });

  it('keeps a reserved overflow shard alive while a cold restore waits on a runtime MCP replay queued behind a sibling add', async () => {
    // A cold restore reserves the overflow shard, then awaits a runtime MCP
    // replay queued behind a sibling's in-flight add. Until that replay
    // dequeues the shard hosts no session and holds no workspace control, so
    // an idle probe reaching it here would reap the child the restore is
    // about to land on. Two overlapping guards prevent that (the shard
    // reservation and the in-flight restore count); this pins the protection
    // itself, which is what the combined mutation in the PR report reverts.
    let openAddGate!: () => void;
    const addGate = new Promise<void>((resolve) => {
      openAddGate = resolve;
    });
    let signalAddEntered!: () => void;
    const addEntered = new Promise<void>((resolve) => {
      signalAddEntered = resolve;
    });
    const addOk = (params: Record<string, unknown>) => ({
      name: params['name'],
      transport: 'stdio' as const,
      replaced: false,
      shadowedSettings: false,
      toolCount: 1,
      originatorClientId: 't',
    });
    let primaryAdds = 0;
    const primary = makeChannel({
      newSessionImpl: async () => ({ sessionId: 'm7-primary' }),
      extMethodImpl: async (method, params) => {
        if (method !== SERVE_CONTROL_EXT_METHODS.workspaceMcpRuntimeAdd) {
          return {};
        }
        primaryAdds += 1;
        // The first add lands so the desired set is non-empty — otherwise the
        // replay short-circuits before enqueueing and there is no queued wait.
        // The second add holds the mutation queue.
        if (primaryAdds === 2) {
          signalAddEntered();
          await addGate;
        }
        return addOk(params);
      },
    });
    const overflow = makeChannel({
      newSessionImpl: async () => ({ sessionId: 'm7-overflow' }),
      extMethodImpl: async (method, params) =>
        method === SERVE_CONTROL_EXT_METHODS.workspaceMcpRuntimeAdd
          ? addOk(params)
          : {},
    });
    const channels = [primary, overflow];
    let next = 0;
    const infos: channelLifecycle.HarnessChannel[] = [];
    let harness!: ReturnType<typeof createChannelHarness>;
    let signalOverflowReady!: () => void;
    const overflowReady = new Promise<void>((resolve) => {
      signalOverflowReady = resolve;
    });
    const bridge = createSessionControlPlane(
      {
        boundWorkspace: WS_A,
        sessionScope: 'thread',
        maxSessions: 8,
        maxSessionsPerChild: 1,
        channelIdleTimeoutMs: 0,
        channelFactory: async () => channels[next++]!.channel,
      },
      (options) => {
        harness = createChannelHarness({
          ...options,
          constructHarnessChannel(channel, id) {
            const info = options.constructHarnessChannel(channel, id);
            infos.push(info);
            return info;
          },
        });
        const acquire = harness.acquireShardForFreshSession;
        let acquires = 0;
        harness.acquireShardForFreshSession = async (engine) => {
          const acquired = await acquire(engine);
          acquires += 1;
          if (acquires === 2) signalOverflowReady();
          return acquired;
        };
        return harness;
      },
    );

    try {
      await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await bridge.addRuntimeMcpServer('m7-existing', { command: 'x' }, 't');
      const addPromise = bridge.addRuntimeMcpServer(
        'm7-server',
        { command: 'x' },
        't',
      );
      await addEntered;
      const outcome = bridge
        .loadSession({ sessionId: 'm7-restored', workspaceCwd: WS_A })
        .then(
          () => undefined,
          (error: unknown) => error,
        );
      await overflowReady;
      // Microtask flush, not a timer: sibling cases in this file install
      // fake timers, and the restore only needs to reach the queued replay
      // await, which is a promise chain rather than a scheduled callback.
      for (let i = 0; i < 10; i++) await Promise.resolve();
      const probe = infos[1]!;
      expect(probe.shardReservations).toBe(1);
      expect(probe.workspaceControlInFlight).toBe(0);
      await harness.startIdleTimer(probe, 'idle probe during queued replay');
      const killed = overflow.killed;
      openAddGate();
      await addPromise;
      const restoreOutcome = await outcome;
      expect(killed).toBe(false);
      expect(restoreOutcome).toBeUndefined();
      expect(
        overflow.agent.loadSessionCalls.map((call) => call.sessionId),
      ).toEqual(['m7-restored']);
    } finally {
      openAddGate();
      await bridge.shutdown().catch(() => undefined);
    }
  });

  it('attributes coalesced overflow shard acquisition as joined and capacity fallback as reused', async () => {
    let pSeq = 0;
    const primary = makeChannel({
      newSessionImpl: async () => ({ sessionId: `p${++pSeq}` }),
    });
    const overflow = makeChannel({
      newSessionImpl: async () => ({ sessionId: 'o1' }),
    });
    let releaseSecond!: (ch: AcpChannel) => void;
    let rejectThird!: (err: unknown) => void;
    let spawnCall = 0;
    let harness!: ReturnType<typeof createChannelHarness>;
    const bridge = createSessionControlPlane(
      {
        boundWorkspace: WS_A,
        sessionScope: 'thread',
        maxSessions: 8,
        maxSessionsPerChild: 2,
        channelFactory: async () => {
          spawnCall += 1;
          if (spawnCall === 1) return primary.channel;
          if (spawnCall === 2) {
            return new Promise<AcpChannel>((resolve) => {
              releaseSecond = resolve;
            });
          }
          return new Promise<AcpChannel>((_resolve, reject) => {
            rejectThird = reject;
          });
        },
      },
      (options) => {
        harness = createChannelHarness(options);
        return harness;
      },
    );

    try {
      // Fill primary to cap (2).
      await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await bridge.spawnOrAttach({ workspaceCwd: WS_A });

      // Two concurrent overflow acquisitions: first spawns, second joins via
      // ShardStartupCoordinator.tryReserve and must report channelPath=joined.
      const firstOverflow = harness.acquireShardForFreshSession(undefined);
      const secondOverflow = harness.acquireShardForFreshSession(undefined);
      expect(harness.startingFor(undefined)).toBeDefined();
      releaseSecond(overflow.channel);
      const [a1, a2] = await Promise.all([firstOverflow, secondOverflow]);
      expect(a1.channel).toBe(a2.channel);
      expect(a1.channelPath).toBe('spawned_on_request');
      expect(a2.channelPath).toBe('joined');
      // Keep both live reservations so overflow shard is now at load 2 (full)
      // alongside primary (full). Next two concurrent acquisitions trigger a
      // third spawn; when it hits AcpChildCapacityExceededError both the direct
      // starter and the coalesced waiter must fall back to a healthy shard as
      // reused.
      const thirdDirect = harness.acquireShardForFreshSession(undefined);
      const thirdJoined = harness.acquireShardForFreshSession(undefined);
      rejectThird(new AcpChildCapacityExceededError(2, 2));
      const [fb1, fb2] = await Promise.all([thirdDirect, thirdJoined]);
      expect(fb1.channelPath).toBe('reused');
      expect(fb2.channelPath).toBe('reused');
      a1.releaseReservation();
      a2.releaseReservation();
      fb1.releaseReservation();
      fb2.releaseReservation();
    } finally {
      await bridge.shutdown().catch(() => undefined);
    }
  });
});
