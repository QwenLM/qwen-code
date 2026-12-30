/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as path from 'node:path';
import type { NewSessionRequest } from '@agentclientprotocol/sdk';
import { ShellExecutionService } from '@qwen-code/qwen-code-core/services/shellExecutionService.js';
import type { ShellOutputEvent } from '@qwen-code/qwen-code-core';
import { createHarnessConnection } from './channel-connection.js';
import {
  SESSION_INITIAL_CWD_META_KEY,
  WORKTREE_MCP_DEFER_META_KEY,
  type BridgeSpawnRequest,
  type ChangeSessionCwdRequest,
  type AcpSessionBridge,
} from '../bridgeTypes.js';
import type { AcpChannelExitInfo } from './channel.js';
import {
  createChannelLifecycle,
  type HarnessChannel,
} from './channel-lifecycle.js';
import {
  createChannelStartup,
  type ChannelStartupOptions,
} from './channel-startup.js';
import { BridgeTimeoutError, SERVE_CONTROL_EXT_METHODS } from '../status.js';
import { terminateChannel } from './channel-transport.js';
import { requestChild } from './request-child.js';
import {
  AcpChildCapacityExceededError,
  WorkspaceDrainingError,
} from '../bridgeErrors.js';
import {
  ShardStartupCoordinator,
  selectFallbackHealthyShard,
  selectShardForFreshSession,
  type ShardCandidate,
} from './channel-sharding.js';
import { writeStderrLine } from '../internal/stderrLine.js';
import type { BridgeExecutionEngine } from '../bridgeOptions.js';

export interface ChannelWorkExclusions {
  ignoreCurrentSessionSpawn?: boolean;
  ignoreRestoreId?: string;
}

interface ChannelHarnessOptions
  extends Omit<
    ChannelStartupOptions,
    'channelLifecycle' | 'killChannelWithLog' | 'handleChannelExit'
  > {
  isRuntimeStopping(): boolean;
  beforeChannelExit(info: HarnessChannel): void;
  handleChannelExit(
    info: HarnessChannel,
    exitInfo: AcpChannelExitInfo | undefined,
  ): void;
  hasNoSessionWork(
    info: HarnessChannel,
    exclusions?: ChannelWorkExclusions,
  ): boolean;
  hasNoWorkspaceWork(info: HarnessChannel): boolean;
  channelShouldReapWhenIdle(info: HarnessChannel): boolean;
  getChannelIdleTimeoutMs(): number | undefined;
  /** Single-factory session sharding configuration. */
  maxSessionsPerChild?: number;
  shardMemoryHighWaterBytes?: number;
  /** Returns current shard scheduling state for a live physical channel. */
  describeShardCandidate?(
    info: HarnessChannel,
  ): Omit<ShardCandidate<HarnessChannel>, 'info' | 'dying' | 'isPrimary'>;
  /** A kill or a reap has just marked this channel dying. */
  onChannelTerminationStart?(info: HarnessChannel): void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function createChannelHarness(options: ChannelHarnessOptions) {
  const {
    initTimeoutMs,
    telemetry,
    isShuttingDown,
    hasNoSessionWork,
    hasNoWorkspaceWork,
    channelShouldReapWhenIdle,
    sessionCount,
  } = options;
  const defaultEngine = options.executionEngines ? 'legacy' : undefined;
  const maxSessionsPerChild = options.executionEngines
    ? Infinity
    : (options.maxSessionsPerChild ?? Infinity);
  const shardingEnabled =
    !options.executionEngines && Number.isFinite(maxSessionsPerChild);
  const shardMemoryHighWaterBytes = shardingEnabled
    ? options.shardMemoryHighWaterBytes
    : undefined;
  const channelLifecycle = createChannelLifecycle(defaultEngine);
  const shardStartups = new ShardStartupCoordinator<HarnessChannel>();
  let keepAliveUntil = 0;
  const runtimeOperationReservations = new Map<
    BridgeExecutionEngine | undefined,
    number
  >();
  const pendingKeepAliveDeadlines = new Map<symbol, number>();
  const idleTimers = new Map<HarnessChannel, ReturnType<typeof setTimeout>>();
  const pendingIdleTimers = new Set<HarnessChannel>();

  function liveHarnessChannel(
    engine: BridgeExecutionEngine | undefined = defaultEngine,
  ): HarnessChannel | undefined {
    const channel = channelLifecycle.currentFor(engine);
    return channel && !channel.isDying ? channel : undefined;
  }

  function hasNoChannelWork(
    ci: HarnessChannel,
    exclusions?: ChannelWorkExclusions,
  ): boolean {
    if ((ci.shardReservations ?? 0) > 0) return false;
    if (!hasNoSessionWork(ci, exclusions)) return false;
    if (ci.retireWhenSessionsDrain) return true;
    return (
      ci.workspaceControlInFlight === 0 &&
      hasNoWorkspaceWork(ci) &&
      (runtimeOperationReservations.get(ci.executionEngine) ?? 0) === 0
    );
  }

  function cancelIdleTimer(channel?: HarnessChannel): void {
    if (channel) pendingIdleTimers.delete(channel);
    else pendingIdleTimers.clear();
    for (const [owner, timer] of idleTimers) {
      if (channel !== undefined && owner !== channel) continue;
      clearTimeout(timer);
      idleTimers.delete(owner);
    }
  }

  async function killChannelWithLog(
    ci: HarnessChannel,
    context?: string,
  ): Promise<boolean> {
    try {
      ci.isDying = true;
      options.onChannelTerminationStart?.(ci);
      cancelIdleTimer(ci);
      ci.channelLiveness?.stop();
      await terminateChannel(
        ci.channel,
        initTimeoutMs,
        context ?? 'channel kill',
      );
      return true;
    } catch (err) {
      writeStderrLine(
        `qwen serve: channel kill failed${context ? ` (${context})` : ''}: ${String(err)}`,
      );
      return false;
    }
  }

  async function retireChannelAfterSessionsDrain(
    ci: HarnessChannel,
    context: string,
  ): Promise<void> {
    if (ci.isDying) return;
    if (hasNoSessionWork(ci)) {
      await killChannelWithLog(ci, context);
      return;
    }
    ci.retireWhenSessionsDrain = true;
    writeStderrLine(
      `qwen serve: ${context}; deferring channel retirement until ${sessionCount(ci)} active session(s) drain`,
    );
  }

  async function retireChannelOnTimeout(
    ci: HarnessChannel,
    error: unknown,
    context: string,
  ): Promise<void> {
    if (error instanceof BridgeTimeoutError && !ci.isDying) {
      await retireChannelAfterSessionsDrain(ci, context);
    }
  }

  function configuredChannelIdleTimeoutMs(): number {
    const raw = options.getChannelIdleTimeoutMs();
    return raw !== undefined && Number.isFinite(raw) && raw > 0
      ? Math.min(raw, 2_147_483_647)
      : 0;
  }

  function resolvedChannelIdleTimeoutMs(
    engine = defaultEngine,
    isPrimary = true,
  ): number {
    const configured = configuredChannelIdleTimeoutMs();
    if (engine !== defaultEngine || !isPrimary) return configured;
    const now = Date.now();
    let pendingKeepAliveMs = 0;
    for (const deadline of pendingKeepAliveDeadlines.values()) {
      pendingKeepAliveMs = Math.max(pendingKeepAliveMs, deadline - now);
    }
    return Math.max(configured, keepAliveUntil - now, pendingKeepAliveMs);
  }

  async function startIdleTimer(
    ci: HarnessChannel,
    context?: string,
    exclusions?: ChannelWorkExclusions,
  ): Promise<void> {
    if (
      options.isRuntimeStopping() ||
      ci.isDying ||
      !channelLifecycle.has(ci) ||
      (!shardingEnabled && liveHarnessChannel(ci.executionEngine) !== ci)
    )
      return;
    if (!hasNoChannelWork(ci, exclusions)) {
      pendingIdleTimers.add(ci);
      return;
    }
    cancelIdleTimer(ci);
    const isPrimary = liveHarnessChannel(ci.executionEngine) === ci;
    const timeoutMs = resolvedChannelIdleTimeoutMs(
      ci.executionEngine,
      isPrimary,
    );
    if (timeoutMs <= 0) {
      await killChannelWithLog(ci, context);
      return;
    }
    const idleTimer = setTimeout(() => {
      idleTimers.delete(ci);
      if (hasNoChannelWork(ci)) {
        writeStderrLine(
          `qwen serve: idle timeout (${timeoutMs}ms) expired, killing channel`,
        );
        void killChannelWithLog(ci, 'idle timeout');
      } else {
        pendingIdleTimers.add(ci);
      }
    }, timeoutMs);
    idleTimers.set(ci, idleTimer);
    idleTimer.unref();
  }

  function retireChannel(info: HarnessChannel, context: string) {
    info.isDying = true;
    cancelIdleTimer(info);
    if (
      info.executionEngine === defaultEngine &&
      channelLifecycle.currentFor(defaultEngine) === info
    ) {
      keepAliveUntil = 0;
    }
    info.channelLiveness?.stop();
    return terminateChannel(info.channel, initTimeoutMs, context);
  }

  async function reapPendingEmptyChannel(
    ci: HarnessChannel,
    opts?: { ignoreRestoreId?: string },
  ): Promise<void> {
    if (!channelShouldReapWhenIdle(ci) || !hasNoChannelWork(ci, opts)) return;
    // Best-effort throughout: the synchronous prefix can throw too (same
    // termination hook as killChannelWithLog), and this runs inside workspace
    // control / runtime-work settlement where a rejection would escape.
    try {
      ci.emptyReapPending = false;
      ci.isDying = true;
      options.onChannelTerminationStart?.(ci);
      ci.channelLiveness?.stop();
      await terminateChannel(
        ci.channel,
        initTimeoutMs,
        'pending empty channel',
      );
    } catch {
      /* best-effort — channel.exited handler still runs */
    }
  }

  async function withWorkspaceControl<T>(
    ci: HarnessChannel,
    fn: () => Promise<T>,
    recordUse = true,
    retireOnTimeout = true,
  ): Promise<T> {
    if (options.isRuntimeStopping())
      throw new WorkspaceDrainingError(options.boundWorkspace ?? '');
    if (shardingEnabled || liveHarnessChannel(ci.executionEngine) === ci) {
      cancelIdleTimer(ci);
    }
    if (recordUse) ci.lastUsedAt = Date.now();
    ci.workspaceControlInFlight++;
    try {
      return await fn();
    } catch (error) {
      if (retireOnTimeout) {
        await retireChannelOnTimeout(ci, error, 'workspace control timeout');
      }
      throw error;
    } finally {
      if (recordUse) ci.lastUsedAt = Date.now();
      ci.workspaceControlInFlight = Math.max(
        0,
        ci.workspaceControlInFlight - 1,
      );
      await reapPendingEmptyChannel(ci);
      if (
        !ci.isDying &&
        (shardingEnabled || liveHarnessChannel(ci.executionEngine) === ci)
      ) {
        await startIdleTimer(ci, 'workspace control');
      }
    }
  }

  async function settleReleasedRuntimeWork(context: string): Promise<void> {
    const channels = Array.from(channelLifecycle.values());
    for (const ci of channels) {
      await reapPendingEmptyChannel(ci);
    }
    for (const ci of channels) {
      if (
        !ci.isDying &&
        pendingIdleTimers.has(ci) &&
        !idleTimers.has(ci) &&
        hasNoChannelWork(ci)
      ) {
        await startIdleTimer(ci, context);
      }
    }
  }

  function reserveRuntimeOperation(
    engine: BridgeExecutionEngine | undefined = defaultEngine,
  ): void {
    runtimeOperationReservations.set(
      engine,
      (runtimeOperationReservations.get(engine) ?? 0) + 1,
    );
  }

  function decrementRuntimeOperationReservation(
    engine: BridgeExecutionEngine | undefined = defaultEngine,
  ): void {
    const remaining = (runtimeOperationReservations.get(engine) ?? 0) - 1;
    if (remaining > 0) runtimeOperationReservations.set(engine, remaining);
    else runtimeOperationReservations.delete(engine);
  }

  async function releaseRuntimeOperationReservation(
    context: string,
    engine: BridgeExecutionEngine | undefined = defaultEngine,
  ): Promise<void> {
    decrementRuntimeOperationReservation(engine);
    const channel = liveHarnessChannel(engine);
    if (channel) pendingIdleTimers.add(channel);
    await settleReleasedRuntimeWork(context);
  }

  function reserveLiveShard(ci: HarnessChannel): () => void {
    cancelIdleTimer(ci);
    ci.shardReservations = (ci.shardReservations ?? 0) + 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      ci.shardReservations = Math.max(0, (ci.shardReservations ?? 1) - 1);
    };
  }

  function buildShardCandidates(): Array<ShardCandidate<HarnessChannel>> {
    const primary = channelLifecycle.currentFor(undefined);
    return channelLifecycle.liveChannelsFor(undefined).map((ci) => {
      const desc = options.describeShardCandidate?.(ci);
      return {
        info: ci,
        load: (desc?.load ?? sessionCount(ci)) + (ci.shardReservations ?? 0),
        healthy: desc?.healthy ?? true,
        dying: ci.isDying,
        retiring: desc?.retiring ?? ci.retireWhenSessionsDrain,
        isPrimary: ci === primary,
        ...(desc?.rssBytes !== undefined ? { rssBytes: desc.rssBytes } : {}),
      };
    });
  }

  async function ensureChannel(
    engine: BridgeExecutionEngine | undefined = defaultEngine,
  ): Promise<HarnessChannel> {
    if (options.isRuntimeStopping())
      throw new WorkspaceDrainingError(options.boundWorkspace ?? '');
    if (isShuttingDown()) {
      throw new Error('AcpSessionBridge is shutting down');
    }
    const current = channelLifecycle.currentFor(engine);
    if (current) cancelIdleTimer(current);
    if (current && !current.isDying) return current;
    const starting = channelLifecycle.startingFor(engine);
    if (starting) return await starting;
    const shardStarting =
      shardingEnabled && engine === undefined
        ? shardStartups.startups().next().value
        : undefined;
    if (shardStarting) return await shardStarting;

    const promise = channelLifecycle.startSpawn(() => {
      const started = channelStartup.start(engine);
      if (shardingEnabled && engine === undefined) {
        shardStartups.register(started, 0);
      }
      return started;
    }, engine);
    try {
      return await promise;
    } finally {
      channelLifecycle.finishSpawn(engine);
    }
  }

  /**
   * Acquires a healthy shard for a fresh session or cold restore. When
   * sharding is disabled or paired engines are active, falls through to
   * `ensureChannel(engine)` with a no-op reservation release.
   */
  async function acquireShardForFreshSession(
    engine: BridgeExecutionEngine | undefined = defaultEngine,
  ): Promise<{
    channel: HarnessChannel;
    releaseReservation: () => void;
    channelPath?: 'reused' | 'joined' | 'spawned_on_request';
  }> {
    if (!shardingEnabled || engine !== undefined) {
      return {
        channel: await ensureChannel(engine),
        releaseReservation: () => {},
      };
    }
    if (options.isRuntimeStopping()) {
      throw new WorkspaceDrainingError(options.boundWorkspace ?? '');
    }
    if (isShuttingDown()) {
      throw new Error('AcpSessionBridge is shutting down');
    }

    const candidates = buildShardCandidates();
    const chosen = selectShardForFreshSession(candidates, {
      maxSessionsPerChild,
      ...(shardMemoryHighWaterBytes !== undefined
        ? { rssHighWaterBytes: shardMemoryHighWaterBytes }
        : {}),
    });
    if (chosen) {
      return {
        channel: chosen,
        releaseReservation: reserveLiveShard(chosen),
        channelPath: 'reused',
      };
    }

    const fallbackOnCapacityExceeded = (
      err: unknown,
    ):
      | {
          channel: HarnessChannel;
          releaseReservation: () => void;
          channelPath: 'reused';
        }
      | undefined => {
      if (!(err instanceof AcpChildCapacityExceededError)) return undefined;
      const fallback = selectFallbackHealthyShard(buildShardCandidates());
      if (!fallback) return undefined;
      writeStderrLine(
        `qwen serve: ACP child capacity reached (${err.committedAcpChildren}/${err.maxConcurrentChildren}); falling back to healthy shard ${fallback.id}`,
      );
      return {
        channel: fallback,
        releaseReservation: reserveLiveShard(fallback),
        channelPath: 'reused',
      };
    };

    const pending = shardStartups.tryReserve(maxSessionsPerChild);
    if (pending) {
      try {
        const started = await pending.promise;
        if (!started.isDying && channelLifecycle.has(started)) {
          const releaseLive = reserveLiveShard(started);
          pending.release();
          return {
            channel: started,
            releaseReservation: releaseLive,
            channelPath: 'joined',
          };
        }
        pending.release();
      } catch (err) {
        pending.release();
        const fallback = fallbackOnCapacityExceeded(err);
        if (fallback) return fallback;
        throw err;
      }
    }

    const startedPromise = channelStartup.start(undefined);
    const reservation = shardStartups.register(startedPromise, 1);
    try {
      const started = await startedPromise;
      const releaseLive = reserveLiveShard(started);
      reservation.release();
      return {
        channel: started,
        releaseReservation: releaseLive,
        channelPath: 'spawned_on_request',
      };
    } catch (err) {
      reservation.release();
      const fallback = fallbackOnCapacityExceeded(err);
      if (fallback) return fallback;
      throw err;
    }
  }

  const preheat: NonNullable<AcpSessionBridge['preheat']> = async (options) => {
    if (isShuttingDown()) {
      throw new Error('AcpSessionBridge is shutting down');
    }
    reserveRuntimeOperation();
    const rawKeepAliveMs = options?.keepAliveMs;
    const keepAliveMs =
      rawKeepAliveMs !== undefined &&
      Number.isFinite(rawKeepAliveMs) &&
      rawKeepAliveMs > 0
        ? Math.min(rawKeepAliveMs, 2_147_483_647)
        : undefined;
    const pendingKeepAliveToken =
      keepAliveMs === undefined ? undefined : Symbol();
    if (pendingKeepAliveToken && keepAliveMs !== undefined) {
      pendingKeepAliveDeadlines.set(
        pendingKeepAliveToken,
        Date.now() + keepAliveMs,
      );
    }
    let channel: HarnessChannel | undefined;
    try {
      await telemetry.withSpan(
        'channel.preheat',
        { 'qwen-code.daemon.bridge.operation': 'channel.preheat' },
        async () => {
          const info = await ensureChannel();
          channel = info;
          info.lastUsedAt = Date.now();
          if (keepAliveMs !== undefined) {
            keepAliveUntil = Math.max(keepAliveUntil, Date.now() + keepAliveMs);
          }
        },
      );
    } finally {
      if (pendingKeepAliveToken) {
        pendingKeepAliveDeadlines.delete(pendingKeepAliveToken);
      }
      decrementRuntimeOperationReservation();
      if (
        options?.signal?.aborted &&
        channel &&
        !channel.isDying &&
        channelLifecycle.has(channel) &&
        hasNoChannelWork(channel) &&
        resolvedChannelIdleTimeoutMs(channel.executionEngine) === 0
      ) {
        await killChannelWithLog(channel, 'aborted channel preheat');
      } else if (
        channel &&
        channelLifecycle.has(channel) &&
        resolvedChannelIdleTimeoutMs() > 0
      ) {
        pendingIdleTimers.add(channel);
      }
      await settleReleasedRuntimeWork('channel preheat');
    }
  };

  const channelStartup = createChannelStartup({
    ...options,
    shardingEnabled,
    channelLifecycle,
    killChannelWithLog: async (info, context) => {
      await killChannelWithLog(info, context);
    },
    handleChannelExit(info, exitInfo) {
      info.channelLiveness?.stop();
      options.handleChannelTransportUnavailable(info);
      cancelIdleTimer(info);
      options.beforeChannelExit(info);
      channelLifecycle.remove(info);
      options.handleChannelExit(info, exitInfo);
    },
  });

  function allStartups(): IterableIterator<Promise<HarnessChannel>> {
    const combined = new Set<Promise<HarnessChannel>>();
    for (const p of channelLifecycle.startups()) combined.add(p);
    for (const p of shardStartups.startups()) combined.add(p);
    return combined.values();
  }

  return {
    get current() {
      return channelLifecycle.current;
    },
    get starting() {
      return channelLifecycle.starting;
    },
    currentFor: channelLifecycle.currentFor,
    startingFor(engine?: BridgeExecutionEngine) {
      return (
        channelLifecycle.startingFor(engine) ??
        (shardingEnabled && engine === undefined
          ? shardStartups.startups().next().value
          : undefined)
      );
    },
    startups: allStartups,
    shardingEnabled,
    acquireShardForFreshSession,
    get epoch() {
      return channelStartup.epoch;
    },
    get runtimeOperationReservations() {
      return Array.from(runtimeOperationReservations.values()).reduce(
        (total, count) => total + count,
        0,
      );
    },
    get pendingKeepAliveCount() {
      return pendingKeepAliveDeadlines.size;
    },
    createConnection: createHarnessConnection,
    withWorktreeInitialization(
      request: NewSessionRequest,
      worktree: boolean,
      initialCwd?: BridgeSpawnRequest['initialCwd'],
    ): NewSessionRequest {
      if (!worktree && !initialCwd) return request;
      return {
        ...request,
        _meta: {
          ...(isRecord(request._meta) ? request._meta : {}),
          ...(worktree ? { [WORKTREE_MCP_DEFER_META_KEY]: true } : {}),
          ...(initialCwd
            ? {
                [SESSION_INITIAL_CWD_META_KEY]: {
                  path: initialCwd.path,
                  ...(initialCwd.allowedRoots
                    ? { allowedRoots: initialCwd.allowedRoots }
                    : {}),
                },
              }
            : {}),
        },
      };
    },
    extractAppliedInitialCwd(
      response: { _meta?: Record<string, unknown> | null } | undefined,
      requested?: BridgeSpawnRequest['initialCwd'],
    ): string | undefined {
      if (!requested) return undefined;
      const applied = isRecord(response?._meta)
        ? response._meta[SESSION_INITIAL_CWD_META_KEY]
        : undefined;
      return typeof applied === 'string' &&
        applied.length > 0 &&
        !applied.includes('\0') &&
        path.isAbsolute(applied)
        ? applied
        : undefined;
    },
    notifyTeardown(
      cb: BridgeSpawnRequest['onFailedSpawnTeardown'],
      promise: Promise<unknown>,
    ): void {
      cb?.(
        promise.then(
          () => true,
          () => false,
        ),
      );
    },
    createAbandonedSettlement(
      set: Set<Promise<void>>,
      onAbandoned: ((settlement: Promise<void>) => void) | undefined,
      onFailedTeardown: BridgeSpawnRequest['onFailedSpawnTeardown'],
    ): (closed: boolean) => void {
      let resolveClosed!: (closed: boolean) => void;
      const closedSettlement = new Promise<boolean>((r) => {
        resolveClosed = r;
      });
      const settlement = closedSettlement.then(() => undefined);
      set.add(settlement);
      void settlement.finally(() => set.delete(settlement));
      onAbandoned?.(settlement);
      onFailedTeardown?.(closedSettlement);
      return resolveClosed;
    },
    changeSessionCwd(
      channel: HarnessChannel,
      sessionId: string,
      req: ChangeSessionCwdRequest,
    ) {
      return requestChild(
        channel.connection,
        SERVE_CONTROL_EXT_METHODS.sessionCd,
        {
          sessionId,
          path: req.path,
          ...(req.allowedRoots ? { allowedRoots: req.allowedRoots } : {}),
          ...(req.managedRelocation
            ? { managedRelocation: req.managedRelocation }
            : {}),
          ...(req.conversationDirectoryExpectation
            ? {
                conversationDirectoryExpectation:
                  req.conversationDirectoryExpectation,
              }
            : {}),
        },
      );
    },
    executeShell(
      command: string,
      cwd: string,
      onOutput: (event: ShellOutputEvent) => void,
      signal: AbortSignal,
      shellOptions?: {
        sessionRoot?: string;
        executionPolicy?: Parameters<
          typeof ShellExecutionService.execute
        >[5]['executionPolicy'];
      },
    ) {
      return ShellExecutionService.execute(
        command,
        cwd,
        onOutput,
        signal,
        false,
        {
          terminalWidth: 120,
          terminalHeight: 40,
          ...(shellOptions?.sessionRoot
            ? { sessionRoot: shellOptions.sessionRoot }
            : {}),
          ...(shellOptions?.executionPolicy
            ? { executionPolicy: shellOptions.executionPolicy }
            : {}),
        },
        { streamStdout: true },
      );
    },
    values: channelLifecycle.values,
    has: channelLifecycle.has,
    ensure: ensureChannel,
    configuredChannelIdleTimeoutMs,
    cancelIdleTimer,
    startIdleTimer,
    killChannelWithLog,
    retireChannelAfterSessionsDrain,
    retireChannelOnTimeout,
    hasNoChannelWork,
    reapPendingEmptyChannel,
    withWorkspaceControl,
    reserveRuntimeOperation,
    releaseRuntimeOperationReservation,
    settleReleasedRuntimeWork,
    preheat,
    reclaimIdleChannel(info: HarnessChannel) {
      // Retire only this child; shutdown would permanently seal the bridge.
      writeStderrLine(`qwen serve: reclaiming idle ACP channel ${info.id}`);
      return retireChannel(info, 'capacity reclamation');
    },
    stopChannel(info: HarnessChannel) {
      return retireChannel(info, 'user-confirmed workspace stop');
    },
    markDying(channels: readonly HarnessChannel[]) {
      for (const ci of channels) {
        ci.isDying = true;
        ci.channelLiveness?.stop();
      }
    },
    killAllSync(channels: readonly HarnessChannel[]) {
      for (const info of channels) {
        info.channelLiveness?.stop();
        try {
          info.channel.killSync();
        } catch {
          /* best-effort — already-dead child / pid race */
        }
      }
    },
    terminate(channel: HarnessChannel, daemonShutdown = false) {
      return terminateChannel(
        channel.channel,
        initTimeoutMs,
        'bridge shutdown',
        daemonShutdown,
      );
    },
  };
}
