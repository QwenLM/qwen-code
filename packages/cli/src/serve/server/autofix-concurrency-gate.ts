/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';

export const AUTOFIX_PR_DEFAULT_MAX_CONCURRENT_ROUNDS = 2;
export const AUTOFIX_PR_MIN_CONCURRENT_ROUNDS = 1;
export const AUTOFIX_PR_MAX_CONCURRENT_ROUNDS = 16;

export interface AutofixFleetRunningEntry {
  prKey: string;
  sessionId: string;
  workspaceCwd: string;
  startedAt: string;
}

export interface AutofixFleetQueuedEntry {
  prKey: string;
  sessionId: string;
  workspaceCwd: string;
  enqueuedAt: string;
  reason: string;
}

export interface AutofixFleetSnapshot {
  v: 1;
  paused: boolean;
  maxConcurrentRounds: number;
  centralDriverEnabled: boolean;
  running: AutofixFleetRunningEntry[];
  queued: AutofixFleetQueuedEntry[];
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
  leaseToken: string;
  released: boolean;
  timer?: NodeJS.Timeout;
  resolveDone: () => void;
  done: Promise<void>;
}

interface QueuedTaskRecord {
  entry: AutofixFleetQueuedEntry;
  runner: AutofixGateRunner;
  resolveDone: () => void;
  done: Promise<void>;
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
 * Enforces a bounded concurrency limit (`maxConcurrentRounds`), deduplicates
 * concurrent or queued requests for the same canonical `prKey`, supports
 * pause/resume draining, and guarantees exception- and timeout-safe idempotent
 * lease release.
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
      !this.liveRunners.has(prKey) &&
      !this.queuedByKey.has(prKey)
    );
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
    return {
      v: 1,
      paused: this.paused,
      maxConcurrentRounds: this.maxConcurrentRounds,
      centralDriverEnabled: this.centralDriverEnabled,
      running,
      queued,
    };
  }

  /**
   * Submit a repair round for `request.prKey`.
   *
   * - If `prKey` is already running or queued, coalesces in place without
   *   enqueueing a duplicate entry.
   * - If unpaused and a slot is free, starts immediately.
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

    const existingQueued = this.queuedByKey.get(prKey);
    if (existingQueued) {
      existingQueued.entry = {
        ...existingQueued.entry,
        sessionId: request.sessionId,
        workspaceCwd: request.workspaceCwd,
        reason: request.reason || existingQueued.entry.reason,
      };
      existingQueued.runner = runner;
      return {
        status: 'deduplicated',
        location: 'queued',
        done: existingQueued.done,
      };
    }

    if (!this.paused && this.running.size < this.maxConcurrentRounds) {
      const started = this.startImmediately(
        {
          prKey,
          sessionId: request.sessionId,
          workspaceCwd: request.workspaceCwd,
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
      },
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
    this.liveRunners.clear();
    for (const prKey of this.queuedOrder.splice(0)) {
      const queued = this.queuedByKey.get(prKey);
      this.queuedByKey.delete(prKey);
      queued?.resolveDone();
    }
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
    active.resolveDone();
  }

  private startImmediately(
    target: { prKey: string; sessionId: string; workspaceCwd: string },
    runner: AutofixGateRunner,
    existingCompletion?: { done: Promise<void>; resolveDone: () => void },
  ): ActiveLeaseRecord {
    const leaseToken = randomUUID();
    const entry: AutofixFleetRunningEntry = {
      prKey: target.prKey,
      sessionId: target.sessionId,
      workspaceCwd: target.workspaceCwd,
      startedAt: new Date(this.now()).toISOString(),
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
    while (
      !this.disposed &&
      !this.paused &&
      this.running.size < this.maxConcurrentRounds &&
      this.queuedOrder.length > 0
    ) {
      const nextKey = this.queuedOrder.shift();
      if (!nextKey) break;
      const queued = this.queuedByKey.get(nextKey);
      if (!queued) continue;
      this.queuedByKey.delete(nextKey);
      if (this.running.has(nextKey)) {
        queued.resolveDone();
        continue;
      }
      this.startImmediately(
        {
          prKey: queued.entry.prKey,
          sessionId: queued.entry.sessionId,
          workspaceCwd: queued.entry.workspaceCwd,
        },
        queued.runner,
        { done: queued.done, resolveDone: queued.resolveDone },
      );
    }
  }
}
