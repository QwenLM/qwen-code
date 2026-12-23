/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import type { AutofixFleetCollisionGroupSummary } from './autofix-hotspot-conflict.js';

export type { AutofixFleetCollisionGroupSummary };

export const AUTOFIX_PR_DEFAULT_MAX_CONCURRENT_ROUNDS = 2;
export const AUTOFIX_PR_MIN_CONCURRENT_ROUNDS = 1;
export const AUTOFIX_PR_MAX_CONCURRENT_ROUNDS = 16;

export interface AutofixFleetRunningEntry {
  prKey: string;
  sessionId: string;
  workspaceCwd: string;
  startedAt: string;
  collisionGroupKey?: string;
}

export interface AutofixFleetQueuedEntry {
  prKey: string;
  sessionId: string;
  workspaceCwd: string;
  enqueuedAt: string;
  reason: string;
  collisionGroupKey?: string;
}

export interface AutofixFleetSnapshot {
  v: 1;
  paused: boolean;
  maxConcurrentRounds: number;
  centralDriverEnabled: boolean;
  running: AutofixFleetRunningEntry[];
  queued: AutofixFleetQueuedEntry[];
  collisionGroups?: AutofixFleetCollisionGroupSummary[];
}

export interface AutofixPrFleetController {
  getSnapshot(): AutofixFleetSnapshot;
  pause(): { ok: true; paused: true };
  resume(): { ok: true; paused: false };
}

export interface AutofixGateRequest {
  prKey: string;
  sessionId: string;
  workspaceCwd: string;
  reason: string;
  /** Optional hotspot collision cluster key; at most 1 running lease per non-empty key. */
  collisionGroupKey?: string;
}

export interface AutofixGateLease {
  readonly prKey: string;
  readonly leaseToken: string;
  readonly startedAt: string;
  /** True once released via completion, error, timeout, or disposal. */
  isReleased(): boolean;
  /** Idempotent release guarded by `leaseToken`. */
  release(): void;
}

export type AutofixGateRunner = (
  lease: AutofixGateLease,
) => Promise<void> | void;

export type AutofixGateEnqueueResult =
  | {
      status: 'started';
      leaseToken: string;
      /** Resolves when the dispatched runner finishes and its lease releases. */
      done: Promise<void>;
    }
  | {
      status: 'queued';
      position: number;
      /** Resolves once the queued item is eventually dispatched and finishes (or is dropped on dispose). */
      done: Promise<void>;
    }
  | {
      status: 'deduplicated';
      location: 'running' | 'queued';
      done: Promise<void>;
    }
  | {
      status: 'disposed';
      done: Promise<void>;
    };

export interface AutofixRoundOwner {
  workspaceId: string;
  sessionId: string;
  task: string;
  scheduler: 'cron' | 'central' | 'native';
}

export interface AutofixConcurrencyGateOptions {
  /** S1 lookup of live registrations only. The task is watch.task, not a cron id. */
  registeredOwner?: (prKey: string) => AutofixRoundOwner | undefined;
  /** Global concurrency ceiling (integer 1..16, default 2). */
  maxConcurrentRounds?: number;
  /** Whether the central driver is enabled (reported in fleet snapshots). */
  centralDriverEnabled?: boolean;
  /** Safety timeout per active lease in milliseconds (default 30 minutes; 0 disables). */
  leaseTimeoutMs?: number;
  /** Clock injection for deterministic tests. */
  now?: () => number;
  /** Optional observer called when a lease is forcibly released by timeout. */
  onLeaseExpired?: (entry: AutofixFleetRunningEntry) => void;
  /** Optional observer called when a runner throws/rejects. */
  onRunnerError?: (entry: AutofixFleetRunningEntry, error: unknown) => void;
}

export const AUTOFIX_DEFAULT_LEASE_TIMEOUT_MS = 30 * 60 * 1000;

interface ActiveLeaseRecord {
  entry: AutofixFleetRunningEntry;
  collisionGroupKey?: string;
  leaseToken: string;
  released: boolean;
  timer?: NodeJS.Timeout;
  resolveDone: () => void;
  done: Promise<void>;
}

interface QueuedTaskRecord {
  entry: AutofixFleetQueuedEntry;
  collisionGroupKey?: string;
  runner: AutofixGateRunner;
  resolveDone: () => void;
  done: Promise<void>;
}

function normalizeCollisionGroupKey(
  value: string | undefined,
): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function validateMaxConcurrentRounds(value: number | undefined): number {
  const resolved = value ?? AUTOFIX_PR_DEFAULT_MAX_CONCURRENT_ROUNDS;
  if (
    !Number.isInteger(resolved) ||
    resolved < AUTOFIX_PR_MIN_CONCURRENT_ROUNDS ||
    resolved > AUTOFIX_PR_MAX_CONCURRENT_ROUNDS
  ) {
    throw new RangeError(
      `maxConcurrentRounds must be an integer between ${AUTOFIX_PR_MIN_CONCURRENT_ROUNDS} and ${AUTOFIX_PR_MAX_CONCURRENT_ROUNDS} (got ${String(resolved)})`,
    );
  }
  return resolved;
}

/**
 * Daemon process-global concurrency gate for autofix PR repair rounds.
 *
 * Enforces a bounded concurrency limit (`maxConcurrentRounds`), serializes PRs
 * sharing a non-empty hotspot `collisionGroupKey` (at most 1 active lease per
 * collision group) while scanning past blocked queue heads to avoid
 * head-of-line blocking, deduplicates concurrent or queued requests for the
 * same canonical `prKey`, supports pause/resume draining, and guarantees
 * exception- and timeout-safe idempotent lease release.
 */
export class AutofixConcurrencyGate implements AutofixPrFleetController {
  private readonly maxConcurrentRounds: number;
  private centralDriverEnabled: boolean;
  private readonly leaseTimeoutMs: number;
  private readonly now: () => number;
  private readonly onLeaseExpired?: (entry: AutofixFleetRunningEntry) => void;
  private readonly onRunnerError?: (
    entry: AutofixFleetRunningEntry,
    error: unknown,
  ) => void;

  private paused = false;
  private disposed = false;
  private readonly running = new Map<string, ActiveLeaseRecord>();
  private readonly activeCollisionGroups = new Map<string, ActiveLeaseRecord>();
  private configuredCollisionGroups: AutofixFleetCollisionGroupSummary[] = [];
  /**
   * Runners still executing after their safety lease expired are released
   * from slot accounting so the queue can recover, but they keep a per-prKey
   * dedup fence until the runner's own finally settles so a second round for
   * the same PR cannot start concurrently with the orphaned one.
   */
  private readonly liveRunners = new Map<
    string,
    { leaseToken: string; done: Promise<void> }
  >();
  private readonly queuedOrder: string[] = [];
  private readonly queuedByKey = new Map<string, QueuedTaskRecord>();

  readonly registeredOwner: AutofixConcurrencyGateOptions['registeredOwner'];

  constructor(options: AutofixConcurrencyGateOptions = {}) {
    this.registeredOwner = options.registeredOwner;
    this.maxConcurrentRounds = validateMaxConcurrentRounds(
      options.maxConcurrentRounds,
    );
    this.centralDriverEnabled = options.centralDriverEnabled === true;
    const rawTimeout = options.leaseTimeoutMs;
    this.leaseTimeoutMs =
      rawTimeout === undefined
        ? AUTOFIX_DEFAULT_LEASE_TIMEOUT_MS
        : Number.isFinite(rawTimeout) && rawTimeout >= 0
          ? Math.floor(rawTimeout)
          : AUTOFIX_DEFAULT_LEASE_TIMEOUT_MS;
    this.now = options.now ?? Date.now;
    this.onLeaseExpired = options.onLeaseExpired;
    this.onRunnerError = options.onRunnerError;
  }

  setCentralDriverEnabled(enabled: boolean): void {
    this.centralDriverEnabled = enabled;
  }

  canStartImmediately(prKey: string): boolean {
    return (
      !this.disposed &&
      !this.paused &&
      this.running.size < this.maxConcurrentRounds &&
      !this.running.has(prKey) &&
      !this.liveRunners.has(prKey) &&
      !this.queuedByKey.has(prKey)
    );
  }

  /**
   * Replaces the latest detected hotspot collision group metadata surfaced in
   * `getSnapshot().collisionGroups` (with `activePrKey` resolved live from
   * currently running leases), refreshes `collisionGroupKey` on queued entries
   * that belong to a group in this latest detection, and lets busy-group checks
   * consult this membership. Callers must apply the latest detection result
   * before enqueueing PRs whose collision-cluster key may have changed since an
   * earlier tick.
   */
  setCollisionGroups(
    groups: readonly AutofixFleetCollisionGroupSummary[],
  ): void {
    const next: AutofixFleetCollisionGroupSummary[] = [];
    const seen = new Set<string>();
    for (const group of groups) {
      const groupKey = normalizeCollisionGroupKey(group.groupKey);
      if (!groupKey || seen.has(groupKey)) continue;
      seen.add(groupKey);
      const cleanedPrKeys: string[] = [];
      const seenPrKeys = new Set<string>();
      for (const rawPrKey of group.prKeys) {
        const prKey = rawPrKey.trim();
        if (!prKey || seenPrKeys.has(prKey)) continue;
        seenPrKeys.add(prKey);
        cleanedPrKeys.push(prKey);
      }
      next.push({
        groupKey,
        prKeys: cleanedPrKeys,
        sharedFiles: [...group.sharedFiles],
        activePrKey: group.activePrKey ?? null,
      });
    }
    this.configuredCollisionGroups = next;
    const groupByPrKey = new Map<string, string>();
    for (const group of next) {
      for (const prKey of group.prKeys) {
        if (!groupByPrKey.has(prKey)) groupByPrKey.set(prKey, group.groupKey);
      }
    }
    for (const record of this.queuedByKey.values()) {
      const latestGroupKey = groupByPrKey.get(record.entry.prKey);
      if (
        latestGroupKey === undefined ||
        record.collisionGroupKey === latestGroupKey
      ) {
        continue;
      }
      record.collisionGroupKey = latestGroupKey;
      record.entry = {
        ...record.entry,
        collisionGroupKey: latestGroupKey,
      };
    }
    this.pump();
  }

  isPaused(): boolean {
    return this.paused;
  }

  hasLiveRunner(prKey: string): boolean {
    return this.liveRunners.has(prKey);
  }

  pause(): { ok: true; paused: true } {
    this.paused = true;
    return { ok: true, paused: true };
  }

  resume(): { ok: true; paused: false } {
    this.paused = false;
    this.pump();
    return { ok: true, paused: false };
  }

  getSnapshot(): AutofixFleetSnapshot {
    const running: AutofixFleetRunningEntry[] = [];
    for (const record of this.running.values()) {
      running.push({ ...record.entry });
    }
    const queued: AutofixFleetQueuedEntry[] = [];
    for (const prKey of this.queuedOrder) {
      const record = this.queuedByKey.get(prKey);
      if (record) {
        queued.push({ ...record.entry });
      }
    }
    const collisionGroups = this.buildCollisionGroupsSnapshot();
    return {
      v: 1,
      paused: this.paused,
      maxConcurrentRounds: this.maxConcurrentRounds,
      centralDriverEnabled: this.centralDriverEnabled,
      running,
      queued,
      ...(collisionGroups !== undefined ? { collisionGroups } : {}),
    };
  }

  /**
   * Submit a repair round for `request.prKey`.
   *
   * - If `prKey` is already running or queued, coalesces in place without
   *   enqueueing a duplicate entry.
   * - If unpaused, a global slot is free, and `request.collisionGroupKey` is
   *   absent or idle, starts immediately.
   * - Otherwise places the request at the tail of the FIFO wait queue.
   */
  enqueue(
    request: AutofixGateRequest,
    runner: AutofixGateRunner,
  ): AutofixGateEnqueueResult {
    const prKey = request.prKey.trim();
    if (!prKey) {
      throw new Error('AutofixConcurrencyGate requires a non-empty prKey');
    }
    if (this.disposed) {
      return {
        status: 'disposed',
        done: Promise.resolve(),
      };
    }

    const active = this.running.get(prKey);
    if (active) {
      return {
        status: 'deduplicated',
        location: 'running',
        done: active.done,
      };
    }

    const liveRunner = this.liveRunners.get(prKey);
    if (liveRunner) {
      return {
        status: 'deduplicated',
        location: 'running',
        done: liveRunner.done,
      };
    }

    const hasCollisionKeyField = Object.prototype.hasOwnProperty.call(
      request,
      'collisionGroupKey',
    );
    const collisionGroupKey = normalizeCollisionGroupKey(
      request.collisionGroupKey,
    );

    const existingQueued = this.queuedByKey.get(prKey);
    if (existingQueued) {
      const nextCollisionGroupKey = hasCollisionKeyField
        ? collisionGroupKey
        : existingQueued.collisionGroupKey;
      const collisionKeyChanged =
        nextCollisionGroupKey !== existingQueued.collisionGroupKey;
      existingQueued.collisionGroupKey = nextCollisionGroupKey;
      const updatedEntry: AutofixFleetQueuedEntry = {
        prKey: existingQueued.entry.prKey,
        sessionId: request.sessionId,
        workspaceCwd: request.workspaceCwd,
        enqueuedAt: existingQueued.entry.enqueuedAt,
        reason: request.reason || existingQueued.entry.reason,
        ...(nextCollisionGroupKey !== undefined
          ? { collisionGroupKey: nextCollisionGroupKey }
          : {}),
      };
      existingQueued.entry = updatedEntry;
      existingQueued.runner = runner;
      if (collisionKeyChanged) {
        this.pump();
      }
      return {
        status: 'deduplicated',
        location: this.running.has(prKey) ? 'running' : 'queued',
        done: existingQueued.done,
      };
    }

    if (
      !this.paused &&
      this.running.size < this.maxConcurrentRounds &&
      !this.isCollisionGroupBusy(collisionGroupKey)
    ) {
      const started = this.startImmediately(
        {
          prKey,
          sessionId: request.sessionId,
          workspaceCwd: request.workspaceCwd,
          collisionGroupKey,
        },
        runner,
      );
      return {
        status: 'started',
        leaseToken: started.leaseToken,
        done: started.done,
      };
    }

    let resolveDone!: () => void;
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });
    const record: QueuedTaskRecord = {
      entry: {
        prKey,
        sessionId: request.sessionId,
        workspaceCwd: request.workspaceCwd,
        enqueuedAt: new Date(this.now()).toISOString(),
        reason: request.reason,
        ...(collisionGroupKey !== undefined ? { collisionGroupKey } : {}),
      },
      collisionGroupKey,
      runner,
      resolveDone,
      done,
    };
    this.queuedOrder.push(prKey);
    this.queuedByKey.set(prKey, record);
    return {
      status: 'queued',
      position: this.queuedOrder.length,
      done,
    };
  }

  /**
   * Release an active lease by `prKey` and `leaseToken`. Safe to call multiple
   * times; a mismatched token is ignored so a late release never clears a
   * successor lease.
   */
  release(prKey: string, leaseToken: string): boolean {
    const active = this.running.get(prKey);
    if (!active || active.leaseToken !== leaseToken || active.released) {
      return false;
    }
    this.finalizeActiveLease(active);
    this.pump();
    return true;
  }

  /**
   * Clears all timers and drops pending queued work on daemon shutdown.
   * Any awaiting `done` promises resolve so callers never hang.
   */
  dispose(): void {
    this.disposed = true;
    for (const active of [...this.running.values()]) {
      this.finalizeActiveLease(active);
    }
    this.activeCollisionGroups.clear();
    this.liveRunners.clear();
    for (const prKey of this.queuedOrder.splice(0)) {
      const queued = this.queuedByKey.get(prKey);
      this.queuedByKey.delete(prKey);
      queued?.resolveDone();
    }
  }

  private isCollisionGroupBusy(groupKey: string | undefined): boolean {
    if (groupKey === undefined) return false;
    if (this.activeCollisionGroups.has(groupKey)) return true;
    // A cluster's canonical shared-file set can change when other PRs arrive
    // or finish, producing a fresh collisionGroupKey while a member still
    // holds a lease under an older key. Treat the cluster as busy whenever any
    // of its configured member PRs is currently running.
    for (const group of this.configuredCollisionGroups) {
      if (group.groupKey !== groupKey) continue;
      for (const prKey of group.prKeys) {
        if (this.running.has(prKey)) return true;
      }
    }
    return false;
  }

  private buildCollisionGroupsSnapshot():
    | AutofixFleetCollisionGroupSummary[]
    | undefined {
    const byGroup = new Map<
      string,
      { prKeys: Set<string>; sharedFiles: string[]; activePrKey: string | null }
    >();
    for (const group of this.configuredCollisionGroups) {
      const prKeys = new Set(group.prKeys);
      let activePrKey: string | null =
        this.activeCollisionGroups.get(group.groupKey)?.entry.prKey ?? null;
      if (activePrKey === null) {
        for (const prKey of prKeys) {
          if (this.running.has(prKey)) {
            activePrKey = prKey;
            break;
          }
        }
      }
      byGroup.set(group.groupKey, {
        prKeys,
        sharedFiles: [...group.sharedFiles],
        activePrKey,
      });
    }
    for (const record of this.running.values()) {
      const groupKey = record.collisionGroupKey;
      if (!groupKey) continue;
      let existing = byGroup.get(groupKey);
      if (!existing) {
        existing = { prKeys: new Set(), sharedFiles: [], activePrKey: null };
        byGroup.set(groupKey, existing);
      }
      existing.prKeys.add(record.entry.prKey);
      existing.activePrKey = record.entry.prKey;
    }
    for (const prKey of this.queuedOrder) {
      const record = this.queuedByKey.get(prKey);
      const groupKey = record?.collisionGroupKey;
      if (!record || !groupKey) continue;
      let existing = byGroup.get(groupKey);
      if (!existing) {
        existing = { prKeys: new Set(), sharedFiles: [], activePrKey: null };
        byGroup.set(groupKey, existing);
      }
      existing.prKeys.add(record.entry.prKey);
    }
    if (byGroup.size === 0) return undefined;
    const out: AutofixFleetCollisionGroupSummary[] = [];
    for (const [groupKey, group] of byGroup) {
      out.push({
        groupKey,
        prKeys: [...group.prKeys],
        sharedFiles: [...group.sharedFiles],
        activePrKey: group.activePrKey,
      });
    }
    return out;
  }

  private finalizeActiveLease(active: ActiveLeaseRecord): void {
    if (active.released) return;
    active.released = true;
    if (active.timer !== undefined) {
      clearTimeout(active.timer);
      active.timer = undefined;
    }
    const current = this.running.get(active.entry.prKey);
    if (current === active) {
      this.running.delete(active.entry.prKey);
    }
    if (
      active.collisionGroupKey !== undefined &&
      this.activeCollisionGroups.get(active.collisionGroupKey) === active
    ) {
      this.activeCollisionGroups.delete(active.collisionGroupKey);
    }
    active.resolveDone();
  }

  private startImmediately(
    target: {
      prKey: string;
      sessionId: string;
      workspaceCwd: string;
      collisionGroupKey?: string;
    },
    runner: AutofixGateRunner,
    existingCompletion?: { done: Promise<void>; resolveDone: () => void },
  ): ActiveLeaseRecord {
    const leaseToken = randomUUID();
    const entry: AutofixFleetRunningEntry = {
      prKey: target.prKey,
      sessionId: target.sessionId,
      workspaceCwd: target.workspaceCwd,
      startedAt: new Date(this.now()).toISOString(),
      ...(target.collisionGroupKey !== undefined
        ? { collisionGroupKey: target.collisionGroupKey }
        : {}),
    };

    let resolveDone: () => void;
    let done: Promise<void>;
    if (existingCompletion) {
      resolveDone = existingCompletion.resolveDone;
      done = existingCompletion.done;
    } else {
      resolveDone = () => {};
      done = new Promise<void>((resolve) => {
        resolveDone = resolve;
      });
    }

    const active: ActiveLeaseRecord = {
      entry,
      collisionGroupKey: target.collisionGroupKey,
      leaseToken,
      released: false,
      resolveDone,
      done,
    };

    if (this.leaseTimeoutMs > 0) {
      const timer = setTimeout(() => {
        if (active.released) return;
        this.finalizeActiveLease(active);
        this.onLeaseExpired?.({ ...entry });
        this.pump();
      }, this.leaseTimeoutMs);
      timer.unref();
      active.timer = timer;
    }

    this.running.set(target.prKey, active);
    if (target.collisionGroupKey !== undefined) {
      this.activeCollisionGroups.set(target.collisionGroupKey, active);
    }

    const lease: AutofixGateLease = {
      prKey: target.prKey,
      leaseToken,
      startedAt: entry.startedAt,
      isReleased: () => active.released,
      release: () => {
        this.release(target.prKey, leaseToken);
      },
    };

    const live = {
      leaseToken,
      done: Promise.resolve(),
    };
    live.done = Promise.resolve()
      .then(() => runner(lease))
      .catch((error) => {
        this.onRunnerError?.({ ...entry }, error);
      })
      .finally(() => {
        if (this.liveRunners.get(target.prKey) === live) {
          this.liveRunners.delete(target.prKey);
        }
        this.release(target.prKey, leaseToken);
      });
    this.liveRunners.set(target.prKey, live);

    return active;
  }

  private pump(): void {
    if (this.disposed || this.paused) return;
    let index = 0;
    while (
      !this.disposed &&
      !this.paused &&
      this.running.size < this.maxConcurrentRounds &&
      index < this.queuedOrder.length
    ) {
      const nextKey = this.queuedOrder[index]!;
      const queued = this.queuedByKey.get(nextKey);
      if (!queued) {
        this.queuedOrder.splice(index, 1);
        continue;
      }
      if (this.running.has(nextKey)) {
        this.queuedOrder.splice(index, 1);
        this.queuedByKey.delete(nextKey);
        queued.resolveDone();
        continue;
      }
      if (this.isCollisionGroupBusy(queued.collisionGroupKey)) {
        index += 1;
        continue;
      }
      this.queuedOrder.splice(index, 1);
      this.queuedByKey.delete(nextKey);
      this.startImmediately(
        {
          prKey: queued.entry.prKey,
          sessionId: queued.entry.sessionId,
          workspaceCwd: queued.entry.workspaceCwd,
          collisionGroupKey: queued.collisionGroupKey,
        },
        queued.runner,
        { done: queued.done, resolveDone: queued.resolveDone },
      );
    }
  }
}
