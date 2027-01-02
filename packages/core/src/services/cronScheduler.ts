/**
 * Cron scheduler with optional durable (file-backed) task support.
 * In-memory jobs live and die with the process. Durable jobs persist
 * under the user runtime dir (~/.qwen/tmp/<project-hash>/) and survive
 * restarts.
 */

import { closeFileWatcher } from '../utils/file-watcher-cleanup.js';
import * as fsSync from 'node:fs';
import * as path from 'node:path';

import { matches, nextFireTime, parseCron } from '../utils/cronParser.js';
import { humanReadableCron } from '../utils/cronDisplay.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { ToolNames } from '../tools/tool-names.js';
import type {
  CronGateRunOutcome,
  CronGateStatus,
  CronRunSessionOutcome,
  CronTaskDeletionHistory,
  CronTaskDeletionObservation,
  CronTaskDelivery,
  DurableCronTask,
} from './cronTasksFile.js';
import {
  addCronTask,
  annotateCronRunSession,
  cronTaskAutoRemovalId,
  cronTaskSessionDeletionId,
  cronTaskLegacyDeletionId,
  isCronTaskDeletionObservationIntact,
  CRON_TASKS_DISPLAY_PATH,
  appendCronRun,
  generateCronTaskId,
  getCronFilePath,
  readCronTasks,
  taskHasLegacyCondition,
  taskHasLegacyRunMode,
  updateCronTasks,
  withTaskGate,
} from './cronTasksFile.js';
import {
  buildGateBlockedNotice,
  buildGatedFirePrompt,
  buildGateFailureNotice,
  type CronGateResult,
  type CronGateRunner,
} from './cron-gate.js';
import { getErrorMessage } from '../utils/errors.js';
import {
  DAEMON_BOUND_LOCK_FILENAME,
  tryAcquireLock,
  releaseLock,
} from './cronTasksLock.js';

const debugLogger = createDebugLogger('CRON_SCHEDULER');

/** Max jobs the scheduler keeps in its in-memory map. Also the durable-task
 * load cap and the daemon route's per-file create cap — exported so all three
 * share one source of truth. */
export const MAX_JOBS = 50;
export const DEFAULT_RECURRING_MAX_AGE_DAYS = 7;
// Recurring jobs auto-expire this long after creation by default (claw-code
// parity: covers "check my PRs every hour this week" while bounding how long
// a forgotten schedule keeps firing). Age is evaluated at fire time — an
// aged job fires one final time, then is deleted. Overridable per scheduler
// instance (see the constructor); Infinity disables expiry.
const DEFAULT_RECURRING_MAX_AGE_MS =
  DEFAULT_RECURRING_MAX_AGE_DAYS * 24 * 60 * 60 * 1000;

/** Single owner of the recurring-expiry contract, shared with the config
 * layer: `0` and `Infinity` both disable expiry, positive values pass
 * through, and negative or NaN input falls back to `fallback`.
 * Unit-agnostic — the config layer normalizes days, the scheduler
 * constructor milliseconds. */
export function normalizeRecurringMaxAge(
  value: number,
  fallback: number,
): number {
  if (value === 0) return Infinity;
  return value > 0 ? value : fallback;
}
// Recurring: up to 10% of period, capped at 15 minutes.
const MAX_RECURRING_JITTER_MS = 15 * 60 * 1000;
// One-shot: up to 90s early for jobs landing on :00 or :30.
const MAX_ONESHOT_JITTER_MS = 90 * 1000;
const LOCK_PROBE_INTERVAL_MS = 5000;
const FILE_DEBOUNCE_MS = 300;
// Loop wakeups (self-paced /loop) align with Claude Code's ScheduleWakeup:
// the requested delay is clamped to [60, 3600] seconds, with a 1200s default
// heartbeat for non-finite input. Unlike cron jobs the fire time is exact
// (second resolution, not minute-rounded) and lives in a separate map — not
// subject to MAX_JOBS, never durable.
export const WAKEUP_MIN_SECONDS = 60;
export const WAKEUP_MAX_SECONDS = 3600;
const WAKEUP_DEFAULT_SECONDS = 1200;
const WAKEUP_CHAIN_MAX_AGE_MS = 24 * 60 * 60 * 1000;

function coverageEnd(until: number | undefined, anchor: number): number {
  return until !== undefined && Number.isFinite(until)
    ? Math.min(until, anchor + 15 * 60_000)
    : -Infinity;
}

export interface CronJob {
  coveredUntil?: number;
  id: string;
  cronExpr: string;
  prompt: string;
  recurring: boolean;
  createdAt: number;
  expiresAt: number;
  fireAtMs?: number;
  lastFiredAt?: number;
  jitterMs: number;
  /** Persisted under ~/.qwen (per-project) — survives restarts. */
  durable?: boolean;
  /**
   * Id of the session this durable task is bound to. When set, the task fires
   * ONLY in that session (independent of the per-project durable lock), so its
   * transcript is the task's run history; the lock owner never fires it. When
   * absent, the task uses the shared model: only the lock owner fires it.
   */
  boundSessionId?: string;
  /** Whether a daemon-backed consumer should execute this fire in the bound
   * task session or dispatch it into a fresh child session. */
  sessionMode?: 'persistent' | 'per_run';
  /** Model service selected for a fresh per-run session. */
  modelServiceId?: string;
  /** Named group assigned to a fresh per-run session. */
  groupId?: string;
  /** Human-readable task label used to name a fresh per-run session. */
  name?: string;
  /**
   * On a gated fire only: the task's own prompt, while `prompt` carries the
   * text the gate delivered (its output, or a failure notice). A fresh
   * per-run session is titled from this, as a manual run's is.
   */
  taskPrompt?: string;
  delivery?: CronTaskDelivery;
  deliveries?: CronTaskDelivery[];
  /** Identifies one natural fire across persistence and session annotation. */
  runId?: string;
  /** One-shot that was due while no owning session ran — fired late. */
  missed?: boolean;
  /** Aged-out recurring task executing its final fire before removal. */
  final?: boolean;
  /** Confirmed deleted missed tasks carried by a confirmBeforeFire notice. */
  missedTasks?: readonly DurableCronTask[];
  /** Confirmed deleted aged-out recurring task carried by a confirmBeforeFire final fire. */
  finalTask?: DurableCronTask;
  todoWorkChainId?: string;
  /**
   * In-memory only: the work chain that created this session-only job. Unlike
   * `todoWorkChainId` it does not make a fire continue that chain; a consumer
   * decides whether the job still belongs to the run that created it.
   */
  createdByWorkChainId?: string;
  /**
   * Shell command the scheduler runs at each fire, outside the model: silence
   * skips the fire, output delivers it with the output attached. See
   * `cron-gate.ts`.
   */
  gate?: string;
  gateStatus?: CronGateStatus;
  /**
   * In-memory only: `cron_create` confirmed this gate with the user or the
   * classifier in this process, so a default-mode session may run it
   * unattended. Never persisted — a reloaded task relies on rules or mode.
   */
  gateApproved?: boolean;
  /**
   * In-memory only: attached to fires of jobs that stay active after firing
   * (e.g. recurring jobs). Aborted when the job is explicitly deleted,
   * cancelled, or disabled so queued-but-undelivered prompts are dropped.
   * Absent on one-shots, final fires of expired jobs, missed carriers, and
   * wakeups (which are removed as they fire and must still deliver).
   */
  cancelSignal?: AbortSignal;
}

/**
 * A second-resolution, session-only one-shot wakeup used by self-paced
 * `/loop` (loop_wakeup). Kept separate from cron jobs: never persisted,
 * never counted against MAX_JOBS, fired at an exact ms (not minute-rounded).
 */
interface SessionWakeup {
  id: string;
  fireAtMs: number;
  prompt: string;
  createdAt: number;
  todoWorkChainId?: string;
}

/**
 * Catch-up work detected at owner load/takeover, queued until an onFire
 * channel exists. The kind decides what delivery does afterwards:
 * 'missed' (one-shots, batched into a single confirm-first notification)
 * and 'final' (aged-out recurring, fired raw one last time) remove their
 * tasks from disk; 'catch-up' (overdue recurring, fired raw) persists the
 * lastFiredAt stamp instead — the task stays scheduled.
 */
type PendingFire =
  | { kind: 'missed'; tasks: DurableCronTask[] }
  | {
      kind: 'catch-up';
      ids: string[];
      detectedAtMs: number;
      prevLastFiredAtById: Map<string, number | undefined>;
    }
  | { kind: 'final'; jobs: CronJob[] };

/**
 * Deterministic hash from a string ID, returned as a positive integer.
 */
function hashId(id: string): number {
  let hash = 0;
  for (let i = 0; i < id.length; i++) {
    hash = (hash * 31 + id.charCodeAt(i)) | 0;
  }
  return Math.abs(hash);
}

/**
 * Derives a deterministic jitter offset from a job ID and its cron period.
 * Recurring jobs: up to 10% of period, capped at 15 minutes (added after fire time).
 * One-shot jobs landing on :00 or :30: up to 90s early (subtracted before fire time).
 * Other one-shot jobs: 0 jitter.
 */
function computeJitter(
  id: string,
  cronExpr: string,
  recurring: boolean,
): number {
  const hash = hashId(id);

  if (recurring) {
    // Estimate period by computing two consecutive fire times
    const now = new Date();
    try {
      const first = nextFireTime(cronExpr, now);
      const second = nextFireTime(cronExpr, first);
      const periodMs = second.getTime() - first.getTime();
      const tenPercent = periodMs * 0.1;
      const maxJitter = Math.min(tenPercent, MAX_RECURRING_JITTER_MS);
      return hash % Math.max(1, Math.floor(maxJitter));
    } catch {
      return 0;
    }
  }

  // One-shot: apply up to 90s early jitter only when the fire time lands
  // on :00 or :30 — the wall-clock marks humans round to. Checked on the
  // computed fire time rather than the raw minute field, so lists, steps,
  // and ranges that land on those marks are covered too (claw-code parity).
  try {
    const next = nextFireTime(cronExpr, new Date());
    if (next.getMinutes() % 30 === 0) {
      // Negative jitter = fire early
      return -(hash % MAX_ONESHOT_JITTER_MS);
    }
  } catch {
    // fall through
  }

  return 0;
}

function cronJitterWindowMinutes(jitterMs: number): number {
  return Math.ceil(Math.abs(jitterMs) / 60_000);
}

function isCronSlotVisibleToTick(
  slotMinuteMs: number,
  currentMs: number,
  jitterMs: number,
): boolean {
  const currentMinute = new Date(currentMs);
  currentMinute.setSeconds(0, 0);
  return (
    Math.abs(currentMinute.getTime() - slotMinuteMs) <=
    cronJitterWindowMinutes(jitterMs) * 60_000
  );
}

// Single id scheme, shared with the daemon's scheduled-tasks route via
// cronTasksFile so route-created and tool-created durable tasks are
// indistinguishable on disk.
const generateId = generateCronTaskId;

export function clampWakeupSeconds(delaySeconds: number): number {
  if (!Number.isFinite(delaySeconds)) return WAKEUP_DEFAULT_SECONDS;
  return Math.min(
    WAKEUP_MAX_SECONDS,
    Math.max(WAKEUP_MIN_SECONDS, Math.round(delaySeconds)),
  );
}

/**
 * Maps a wakeup onto the minimal CronJob shape onFire consumers read (they
 * only use `prompt`). cronExpr `@wakeup` marks its origin.
 */
function wakeupToJob(wakeup: SessionWakeup): CronJob {
  return {
    id: wakeup.id,
    cronExpr: '@wakeup',
    prompt: wakeup.prompt,
    recurring: false,
    createdAt: wakeup.createdAt,
    expiresAt: Infinity,
    fireAtMs: wakeup.fireAtMs,
    jitterMs: 0,
    todoWorkChainId: wakeup.todoWorkChainId,
  };
}

function truncatePrompt(prompt: string): string {
  return prompt.length > 60 ? prompt.slice(0, 57) + '...' : prompt;
}

function durableTaskKey(id: string, sessionId?: string | null): string {
  return JSON.stringify([sessionId ?? null, id]);
}

function runtimeJobKey(job: CronJob): string {
  return job.durable ? durableTaskKey(job.id, job.boundSessionId) : job.id;
}

export class CronScheduler {
  // All jobs — session-only and durable — live in this one map.
  private jobs = new Map<string, CronJob>();
  // Loop wakeups live separately: second-resolution, never durable, never
  // counted against MAX_JOBS. Delivered through the same onFire as cron.
  private wakeups = new Map<string, SessionWakeup>();
  // Start of the self-paced wakeup chain — a session-level 24h budget that
  // spans the whole session. Deliberately NOT reset when a wakeup fires or
  // is cancelled: re-arm leaves at most one pending wakeup, so resetting on
  // an empty map would restart the clock every fire and let a continuous
  // loop escape the cap. Reset only by stop()/destroy() (a new session).
  private wakeupChainStartedAt: number | null = null;
  // Set once disable() runs (the session's token-limit breaker). Permanent
  // for this scheduler's lifetime — distinct from a stopped-but-restartable
  // timer, so LoopWakeup can reject wakeups that would never fire.
  private _disabled = false;
  private timer: ReturnType<typeof setInterval> | null = null;
  private onFire: ((job: CronJob) => void) | null = null;
  // Guard a consumer installs when it cannot execute certain durable jobs. A
  // headless run can't expand a `.qwen/loop.md` sentinel, so it marks such
  // durable jobs skippable here: they are then neither fired NOR have their
  // persisted fired-state advanced (lastFiredAt stamp / one-shot removal),
  // leaving the tick for the owning interactive session instead of silently
  // consuming it for work the consumer never ran. Session-only jobs and durable
  // jobs in a consumer that can run them are unaffected (predicate unset/false).
  private skipDurableFire: ((job: CronJob) => boolean) | null = null;

  // --- Durable (file-backed) support ---
  private durableEnabled = false;
  // Bumped by stop(). Async durable work captures the value before each
  // await and bails if it changed — a continuation that resumes after
  // stop() must not install state (or keep a lock) that stop() already
  // cleaned up or can no longer see.
  private durableGeneration = 0;
  private sessionId: string | null = null;
  // Distinguishes this scheduler's lock from one written by another
  // scheduler instance with the same pid+sessionId (session reload) —
  // adopting such a lock means owning a file whose unlink is in flight.
  private readonly lockId = generateId();
  // Release from a previous stop() that may not have landed yet. A new
  // acquire must wait it out so it can't grab the doomed lock file.
  private pendingRelease: Promise<void> | null = null;
  private isOwner = false;
  // In `'workspace'` mode, a separate daemon-only lock gates session-bound
  // tasks so a legacy TUI holding `scheduled_tasks.lock` cannot starve them
  // while two daemons still exclude each other.
  private isBoundOwner = false;
  // Durable ids whose on-disk removal hasn't landed yet — a reload that
  // reads the file before the write completes must not resurrect them.
  private pendingRemoval = new Set<string>();
  // Durable ids whose initial on-disk write hasn't landed yet — a reload
  // that reads the file before the write completes must not reconcile
  // the live job away (or clear its pendingRemoval guard) as if it had
  // been deleted on disk.
  private pendingAdd = new Set<string>();
  // Durable one-shots this continuously-running scheduler loaded while it was
  // eligible to fire them. Cleared on stop so a later enable still treats
  // genuinely overdue work as missed.
  private armedDurableOneShots = new Set<string>();
  // Exact persisted snapshots for active per-run one-shots. The tick removes
  // such a task before its async fresh-session dispatch finishes; retain the
  // original so a rejected dispatch can put the unexecuted task back without
  // dropping route-only fields such as session ownership.
  private restorablePerRunOneShots = new Map<
    string,
    { task: DurableCronTask; index: number; runId?: string }
  >();
  private consumedPerRunOneShots = new Set<string>();
  // The durable deletion observation recorded by the task-file mutation that
  // removed each consumed one-shot.
  private consumedPerRunRemovalGenerations = new Map<
    string,
    CronTaskDeletionObservation
  >();
  // Ids of legacy tasks (a pre-removal `isolated` task with a `condition`
  // precondition) already reported as skipped, so the fail-closed remediation
  // breadcrumb is logged once per task rather than on every file reload.
  private warnedLegacyConditionIds = new Set<string>();
  // Ids of bare `runMode: 'isolated'` legacy tasks already warned about — they
  // still run (no safety gate), so this is a one-time behavior-change notice.
  private warnedLegacyRunModeIds = new Set<string>();
  // Durable ids whose lastFiredAt persist is in flight after a fire — the tick
  // (on-time) OR a catch-up delivery. A reload racing that async write reads the
  // stale disk stamp, so it must not re-detect and re-fire the same slot. Only
  // populated once a fire has actually been stamped/delivered, so a catch-up that
  // was merely buffered and then dropped never enters it and still re-detects.
  //
  // REF-COUNTED per id (not a plain Set): the same task can have two persists in
  // flight at once (it fired again before the first write landed). Clearing on
  // the FIRST settle would drop the guard while the second write is still
  // pending; the count keeps it until the LAST in-flight persist for that id
  // settles.
  //
  // LIMITATION: this guard is INSTANCE-scoped in-memory state. It protects
  // against a reload racing a persist WITHIN one scheduler. It does NOT survive
  // a new scheduler instance (daemon restart, keepalive revive, session reload):
  // a fresh instance starts with an empty map, so if the previous instance died
  // with a persist still in flight, the new one reads the stale on-disk stamp
  // and can re-fire that slot once. Fully closing that narrow cross-instance
  // window would need a durable stamp (in the tasks file or a lock file); it's
  // accepted here as a sub-second restart-timing edge.
  private firePersistPending = new Map<string, number>();

  private markFirePersistPending(ids: Iterable<string>): void {
    for (const id of ids) {
      this.firePersistPending.set(
        id,
        (this.firePersistPending.get(id) ?? 0) + 1,
      );
    }
  }

  private clearFirePersistPending(ids: Iterable<string>): void {
    for (const id of ids) {
      const next = (this.firePersistPending.get(id) ?? 0) - 1;
      if (next > 0) this.firePersistPending.set(id, next);
      else this.firePersistPending.delete(id);
    }
  }
  private fileWatcher: fsSync.FSWatcher | null = null;
  private lockProbeTimer: ReturnType<typeof setInterval> | null = null;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  // Test-only auto-fire timers (QWEN_CODE_TEST_CRON_FAST). Each timer
  // fires its job via forceFireJob after a short delay so integration
  // tests don't wait for the wall-clock minute boundary. Cleared on
  // stop()/destroy() so a session teardown never leaks a pending fire.
  private testFireTimers = new Map<string, ReturnType<typeof setTimeout>>();
  // Catch-up work detected before start() installed onFire — flushed
  // through onFire as soon as it exists.
  private pendingFires: PendingFire[] = [];
  // Fire-and-forget writes (tick persists, delivered missed-fire
  // removals), chained so stop() can hold the lock until they land — a
  // successor reading the file pre-write would re-run the same work.
  private pendingPersist: Promise<void> = Promise.resolve();

  /** Age after which recurring jobs expire, evaluated at fire time.
   * Infinity = never expire. Guarded in the constructor. */
  private readonly recurringMaxAgeMs: number;

  /** `projectRoot` anchors durable storage; without it only session-only
   * jobs work. Production constructs via `Config.getCronScheduler()`,
   * which always supplies it (and the configured `recurringMaxAgeMs`).
   * `normalizeRecurringMaxAge` owns the expiry contract for both this
   * constructor and the config layer: `0` and `Infinity` both mean
   * "never expire" — so a direct caller passing `0` gets disabled
   * expiry, not the default — while negative or NaN input falls back to
   * the 7-day default rather than expiring everything at birth. */
  constructor(
    private readonly projectRoot: string | null = null,
    recurringMaxAgeMs: number = DEFAULT_RECURRING_MAX_AGE_MS,
    options: {
      runGate?: CronGateRunner;
      durableOwnerMode?: 'session' | 'workspace';
      confirmBeforeFire?: boolean;
    } = {},
  ) {
    this.recurringMaxAgeMs = normalizeRecurringMaxAge(
      recurringMaxAgeMs,
      DEFAULT_RECURRING_MAX_AGE_MS,
    );
    this.runGate = options.runGate ?? null;
    this.durableOwnerMode = options.durableOwnerMode ?? 'session';
    this.confirmBeforeFire = options.confirmBeforeFire === true;
  }

  /**
   * Runs a job's gate command (installed by `Config.getCronScheduler()`).
   * Without one, every gated fire is blocked: a gate that cannot be
   * evaluated must never degrade into "always fire".
   */
  private readonly runGate: CronGateRunner | null;
  private readonly durableOwnerMode: 'session' | 'workspace';
  private readonly confirmBeforeFire: boolean;

  /** Gate runs in flight, by job id. A slot that matches while its gate is
   * still running is consumed without a second run; delete(), stop() and a
   * disk reload that drops the job abort the controller so a late result
   * delivers nothing. The job rides along for `sessionSize`: a one-shot or
   * final fire leaves the map before its gate runs. */
  private readonly gatesInFlight = new Map<
    string,
    { controller: AbortController; job: CronJob }
  >();

  /** See {@link setGateSkippedListener}. */
  private gateSkippedListener: (() => void) | null = null;

  /**
   * Per-job cancellation controllers for live jobs that have fired at least
   * once. Keyed by `runtimeJobKey(job)`. Aborted and deleted on explicit
   * deletion/cancellation/disable; deleted without aborting on natural expiry.
   */
  private readonly jobCancelControllers = new Map<string, AbortController>();

  /** See {@link setJobCancelledListener}. */
  private jobCancelledListener: (() => void) | null = null;

  /** Gates confirmed for tasks not loaded yet, by task id. See
   * {@link approveGate}. */
  private readonly pendingGateApprovals = new Map<string, string>();

  /**
   * Creates a new session-only cron job. Returns the created job.
   * Throws if the max job limit is reached.
   */
  create(
    cronExpr: string,
    prompt: string,
    recurring: boolean,
    gate?: string,
  ): CronJob {
    if (this.jobs.size >= MAX_JOBS) {
      throw new Error(
        `Maximum number of cron jobs (${MAX_JOBS}) reached. Delete some jobs first.`,
      );
    }

    const id = generateId();
    const now = Date.now();
    const jitterMs = computeJitter(id, cronExpr, recurring);

    const job: CronJob = {
      id,
      cronExpr,
      prompt,
      recurring,
      createdAt: now,
      expiresAt: recurring ? now + this.recurringMaxAgeMs : Infinity,
      // Prevent the scheduler from firing during the creation minute
      lastFiredAt: now - (now % 60_000),
      jitterMs,
      ...(gate ? { gate } : {}),
    };

    this.jobs.set(id, job);

    // Test seam: when QWEN_CODE_TEST_CRON_FAST is set, schedule an
    // auto-fire for newly created session-only jobs so integration tests
    // don't wait up to 60s for the wall-clock minute boundary. The timer
    // fires once after the configured delay (default 5s), then the normal
    // tick takes over for subsequent fires of recurring jobs. Timers are
    // tracked in testFireTimers and cleared on stop()/destroy().
    if (process.env['QWEN_CODE_TEST_CRON_FAST'] === '1' && !job.durable) {
      const delayMs =
        Number(process.env['QWEN_CODE_TEST_CRON_DELAY_MS']) || 5000;
      const timer = setTimeout(() => {
        this.testFireTimers.delete(id);
        this.forceFireJob(id);
      }, delayMs);
      timer.unref();
      this.testFireTimers.set(id, timer);
      debugLogger.debug(
        `Test seam: auto-fire scheduled for job ${id} in ${delayMs}ms`,
      );
    }

    return job;
  }

  /**
   * Schedules a second-resolution, session-only one-shot wakeup for
   * self-paced `/loop`. Clamps `delaySeconds` to [60, 3600]; non-finite
   * input falls back to the default heartbeat. The fire time is exact (not
   * minute-rounded) and is not subject to MAX_JOBS. Returns the scheduling
   * outcome for the model (mirrors ScheduleWakeup's output).
   */
  scheduleWakeup(
    delaySeconds: number,
    prompt: string,
    todoWorkChainId?: string,
  ): {
    id: string;
    scheduledFor: string;
    clampedDelaySeconds: number;
    wasClamped: boolean;
    replacedId: string | null;
  } {
    // Enforce the disabled invariant at the layer that owns it: a disabled
    // scheduler never fires, so a wakeup scheduled here would be a silent
    // zombie. LoopWakeup pre-checks `disabled` for a friendly message; this
    // guards any other caller.
    if (this._disabled) {
      throw new Error(
        'Cannot schedule a loop wakeup: the scheduler is disabled for this ' +
          'session. Restart the session to re-enable.',
      );
    }
    const clampedDelaySeconds = clampWakeupSeconds(delaySeconds);
    const roundedDelaySeconds = Number.isFinite(delaySeconds)
      ? Math.round(delaySeconds)
      : delaySeconds;
    const wasClamped =
      !Number.isFinite(delaySeconds) ||
      roundedDelaySeconds < WAKEUP_MIN_SECONDS ||
      roundedDelaySeconds > WAKEUP_MAX_SECONDS;
    const id = generateId();
    const now = Date.now();
    const fireAtMs = now + clampedDelaySeconds * 1000;
    const replacedWakeup = this.wakeups.values().next().value ?? null;
    const replacedId = replacedWakeup?.id ?? null;
    if (this.wakeupChainStartedAt === null) {
      this.wakeupChainStartedAt = now;
    }
    // Drop any prior pending wakeup before the budget check: a rejected
    // re-arm must leave nothing behind, or the stale wakeup (its fireAtMs now
    // in the past) would fire one iteration past the 24h limit it enforces.
    this.wakeups.clear();
    if (fireAtMs > this.wakeupChainStartedAt + WAKEUP_CHAIN_MAX_AGE_MS) {
      throw new Error(
        'Loop wakeup chain exceeded the 24h session limit. ' +
          'Omit LoopWakeup to end this loop, or start a new session.',
      );
    }
    if (replacedId) {
      debugLogger.debug(`Replacing pending wakeup ${replacedId}`);
    }
    this.wakeups.set(id, {
      id,
      fireAtMs,
      prompt,
      createdAt: now,
      todoWorkChainId,
    });
    debugLogger.debug(
      `Wakeup ${id} scheduled for ${new Date(fireAtMs).toISOString()} ` +
        `(delay=${clampedDelaySeconds}s)`,
    );
    return {
      id,
      scheduledFor: new Date(fireAtMs).toISOString(),
      clampedDelaySeconds,
      wasClamped,
      replacedId,
    };
  }

  /** Cancels a single pending wakeup. Returns true if it existed. */
  cancelWakeup(id: string): boolean {
    const deleted = this.wakeups.delete(id);
    if (deleted) {
      debugLogger.debug(`Cancelled wakeup ${id}`);
    }
    return deleted;
  }

  /**
   * Cancels every pending wakeup; returns how many were cancelled. The
   * primitive behind a future loop-scoped "cancel all wakeups on abort".
   */
  cancelAllWakeups(): number {
    const count = this.wakeups.size;
    this.wakeups.clear();
    if (count > 0) debugLogger.debug(`Cancelled ${count} wakeup(s)`);
    return count;
  }

  /**
   * Creates a durable cron job: registered like any other job, and
   * persisted under ~/.qwen (per-project) so it survives restarts.
   * Throws if the job can't be persisted.
   */
  async createDurable(
    cronExpr: string,
    prompt: string,
    recurring: boolean,
    gate?: string,
  ): Promise<CronJob> {
    if (!this.projectRoot) {
      throw new Error('Durable cron jobs require a project root.');
    }
    // create() installs synchronously, so preserve the incumbent reference.
    const previousJobs = new Map(this.jobs);
    const job = this.create(cronExpr, prompt, recurring, gate);
    const sessionIncumbent = previousJobs.get(job.id);
    if (sessionIncumbent) {
      this.jobs.set(job.id, sessionIncumbent);
      throw new Error(`scheduled task id already exists: ${job.id}`);
    }
    job.durable = true;
    const key = runtimeJobKey(job);
    const incumbent = previousJobs.get(key);
    if (incumbent) {
      this.jobs.delete(job.id);
      this.jobs.set(key, incumbent);
      throw new Error(`scheduled task id already exists: ${job.id}`);
    }
    this.jobs.delete(job.id);
    this.jobs.set(key, job);
    this.pendingAdd.add(key);
    try {
      await addCronTask(this.projectRoot, jobToDurableTask(job));
      if (
        !job.recurring &&
        this.durableEnabled &&
        this.#shouldFireDurable(job)
      ) {
        this.armedDurableOneShots.add(runtimeJobKey(job));
      }
    } catch (error) {
      this.jobs.delete(runtimeJobKey(job));
      throw error;
    } finally {
      this.pendingAdd.delete(runtimeJobKey(job));
    }
    return job;
  }

  #runtimeEntry(
    id: string,
    expectedSessionId: string | null,
  ): [string, CronJob | undefined] {
    const key = durableTaskKey(id, expectedSessionId);
    const durable = this.jobs.get(key);
    if (durable) return [key, durable];
    if (expectedSessionId !== null) return [key, undefined];
    const sessionJob = this.jobs.get(id);
    return sessionJob && !sessionJob.durable
      ? [id, sessionJob]
      : [key, undefined];
  }

  /**
   * Deletes a job by ID. Durable jobs are also removed from disk, unless
   * runtimeOnly is used by a caller whose file observation did not contain
   * this job; in that case durable runtime entries are left for watcher
   * reconciliation instead of risking a newly installed task. The caller
   * persists separate deletion intent. The removal is
   * awaited — reporting success while the on-disk entry could
   * survive would let the task resurface in another session or after a
   * restart. On write failure the job is restored and the error rethrown.
   * Returns false for a missing job or a runtimeOnly durable candidate, even
   * when a runtime entry exists.
   */
  async delete(
    id: string,
    expectedTaskSessionId: string | null = null,
    options?: { runtimeOnly?: boolean },
  ): Promise<boolean> {
    const [key, job] = this.#runtimeEntry(id, expectedTaskSessionId);
    // A zero-match file observation must not cancel a newly installed durable.
    if (options?.runtimeOnly && job?.durable) return false;
    // A gate still running for this job must deliver nothing afterwards:
    // delete takes effect immediately (safe-delete design).
    this.abortGate(key);
    this.pendingGateApprovals.delete(key);
    if (!job) {
      this.restorablePerRunOneShots.delete(key);
      this.consumedPerRunOneShots.delete(key);
      this.consumedPerRunRemovalGenerations.delete(key);
      return typeof expectedTaskSessionId === 'string'
        ? false
        : this.cancelWakeup(id);
    }

    this.jobs.delete(key);
    if (job.durable && this.projectRoot && !options?.runtimeOnly) {
      this.pendingRemoval.add(key);
      try {
        await updateCronTasks(
          this.projectRoot,
          (tasks) =>
            tasks.filter(
              (task) =>
                task.id !== id ||
                (task.sessionId ?? null) !== (job.boundSessionId ?? null),
            ),
          { deletionIds: [key] },
        );
      } catch (error) {
        this.pendingRemoval.delete(key);
        this.jobs.set(key, job);
        throw error;
      }
    }
    this.restorablePerRunOneShots.delete(key);
    this.consumedPerRunOneShots.delete(key);
    this.consumedPerRunRemovalGenerations.delete(key);
    this.armedDurableOneShots.delete(key);
    this.abortJobFires(key, job);
    return true;
  }

  /** Cancel a session-only cron without selecting a durable or wakeup sibling. */
  cancelSessionCron(id: string): boolean {
    this.abortGate(id);
    this.pendingGateApprovals.delete(id);
    const job = this.jobs.get(id);
    if (!job || job.durable) return false;
    const deleted = this.jobs.delete(id);
    if (deleted) {
      this.abortJobFires(id, job);
    }
    return deleted;
  }

  /**
   * Returns all active jobs.
   */
  list(): CronJob[] {
    return [
      ...this.jobs.values(),
      ...[...this.wakeups.values()].map(wakeupToJob),
    ];
  }

  /**
   * Returns the number of active jobs and wakeups.
   */
  get size(): number {
    return this.jobs.size + this.wakeups.size;
  }

  /**
   * Returns the number of session-only (non-durable) jobs. Headless mode
   * keys its hold-open loop on this: durable jobs outlive the process by
   * design and never fire without lock ownership, so they must not pin it.
   */
  get sessionSize(): number {
    // Pending wakeups count: a self-paced loop must hold the headless
    // process open until its wakeup fires (and re-arms), mirroring CC's
    // "call to keep alive / omit to end".
    let count = this.wakeups.size;
    for (const job of this.jobs.values()) {
      if (!job.durable) count++;
    }
    // A session-only one-shot or final fire leaves the map before its gate
    // runs; until that gate settles the fire is still this session's work.
    for (const { job } of this.gatesInFlight.values()) {
      if (!job.durable && !this.jobs.has(runtimeJobKey(job))) count++;
    }
    return count;
  }

  /**
   * Returns whether at least one self-paced loop wakeup is pending.
   */
  get hasPendingWakeups(): boolean {
    return this.wakeups.size > 0;
  }

  /** Whether a wakeup or a session-only job of this work chain can still fire. */
  hasWorkFromChain(workChainId: string): boolean {
    if (this._disabled) return false;
    const gated = [...this.gatesInFlight.values()].map(({ job }) => job);
    return (
      [...this.wakeups.values()].some(
        (wakeup) => wakeup.todoWorkChainId === workChainId,
      ) ||
      [...this.jobs.values(), ...gated].some(
        (job) => job.createdByWorkChainId === workChainId,
      )
    );
  }

  /**
   * Whether any gate is still running, durable jobs included. A started gate
   * is a fire this process has already consumed — a durable catch-up's stamp
   * is on disk before its gate decides — so headless mode waits for it even
   * though durable jobs otherwise never pin the process.
   * Scoped reads also retain shared/unbound and session-only gates, which may
   * belong to this controller rather than to another bound session.
   */
  hasGatesInFlight(ownerSessionId?: string): boolean {
    if (ownerSessionId === undefined) {
      return this.gatesInFlight.size > 0;
    }
    for (const { job } of this.gatesInFlight.values()) {
      if (job.boundSessionId === ownerSessionId) return true;
      if (job.boundSessionId !== undefined) continue;
      if (job.durable && ownerSessionId !== this.sessionId) continue;
      if (this.sessionId !== null && ownerSessionId !== this.sessionId) {
        continue;
      }
      return true;
    }
    return false;
  }

  /**
   * Enables durable cron support. Loads tasks from disk and watches the
   * tasks file in every session — durable tasks are project-level, so
   * cron_list/cron_delete must see them regardless of which session owns
   * the lock. The lock only gates firing.
   */
  async enableDurable(sessionId: string): Promise<void> {
    if (this.durableEnabled) return;
    const projectRoot = this.projectRoot;
    if (!projectRoot) return;
    this.durableEnabled = true;

    this.sessionId = sessionId;
    const generation = this.durableGeneration;

    try {
      if (this.pendingRelease) {
        await this.pendingRelease;
        this.pendingRelease = null;
        if (generation !== this.durableGeneration) return;
      }

      const acquired = await tryAcquireLock(
        projectRoot,
        sessionId,
        this.lockId,
      );
      let acquiredBound = false;
      try {
        acquiredBound =
          this.durableOwnerMode === 'workspace'
            ? await tryAcquireLock(
                projectRoot,
                sessionId,
                this.lockId,
                DAEMON_BOUND_LOCK_FILENAME,
              )
            : false;
      } catch (error) {
        if (acquired) {
          this.pendingRelease = releaseLock(
            projectRoot,
            sessionId,
            this.lockId,
          );
        }
        throw error;
      }
      if (generation !== this.durableGeneration) {
        // stop() ran during the acquire — it saw isOwner=false and couldn't
        // release these locks, so hand them back here.
        this.releaseLateAcquisition(
          acquired,
          acquiredBound,
          projectRoot,
          sessionId,
        );
        return;
      }
      this.isOwner = acquired;
      this.isBoundOwner = acquiredBound;

      // Watch before the initial load: a task another session persists
      // between the load's file read and watcher registration would emit no
      // event we'd see, leaving it dormant on disk until the next change or
      // restart. Registering first means any such write triggers a reload,
      // and the watcher's 300ms debounce serializes that reload after this
      // initial load rather than racing it. stop() closes the watcher, so a
      // generation change during the load below is still cleaned up.
      this.startFileWatcher(projectRoot);

      // Missed one-shots and overdue-recurring catch-ups are handled by
      // the owner alone — a non-owner load must not fire (or delete)
      // tasks the live owner is managing.
      await this.loadFileTasks(this.isOwner, this.isBoundOwner);
      if (generation !== this.durableGeneration) {
        // stop() ran during the load (releasing the lock and closing the
        // watcher) — bail before installing the takeover probe.
        return;
      }

      const needsProbe =
        !this.isOwner ||
        (this.durableOwnerMode === 'workspace' && !this.isBoundOwner);
      if (needsProbe) {
        // Probe periodically to take over if an owner dies.
        // unref() so this timer doesn't prevent process exit in headless mode.
        this.lockProbeTimer = setInterval(() => {
          const probeUnbound = !this.isOwner
            ? tryAcquireLock(projectRoot, sessionId, this.lockId)
            : Promise.resolve(false);
          const probeBound =
            this.durableOwnerMode === 'workspace' && !this.isBoundOwner
              ? tryAcquireLock(
                  projectRoot,
                  sessionId,
                  this.lockId,
                  DAEMON_BOUND_LOCK_FILENAME,
                )
              : Promise.resolve(false);
          void Promise.allSettled([probeUnbound, probeBound]).then(
            ([unboundResult, boundResult]) => {
              if (unboundResult.status === 'rejected') {
                // tryAcquireLock rethrows non-EEXIST errors (EACCES/EIO/EISDIR
                // on the lock path); log and continue so a sibling lock
                // acquisition is never dropped and leaked.
                debugLogger.warn(
                  `Cron lock probe failed: ${unboundResult.reason}`,
                );
              }
              if (boundResult.status === 'rejected') {
                debugLogger.warn(
                  `Cron bound lock probe failed: ${boundResult.reason}`,
                );
              }
              const gotUnbound =
                unboundResult.status === 'fulfilled' && unboundResult.value;
              const gotBound =
                boundResult.status === 'fulfilled' && boundResult.value;
              if (generation !== this.durableGeneration) {
                // stop() ran while this probe was in flight.
                this.releaseLateAcquisition(
                  gotUnbound,
                  gotBound,
                  projectRoot,
                  sessionId,
                );
                return;
              }
              const gainedUnbound = gotUnbound && !this.isOwner;
              const gainedBound = gotBound && !this.isBoundOwner;
              if (gainedUnbound) this.isOwner = true;
              if (gainedBound) this.isBoundOwner = true;
              if (
                this.isOwner &&
                (this.durableOwnerMode !== 'workspace' || this.isBoundOwner) &&
                this.lockProbeTimer
              ) {
                clearInterval(this.lockProbeTimer);
                this.lockProbeTimer = null;
              }
              if (gainedUnbound || gainedBound) {
                // Already loaded and watching — reload once with missed-task
                // handling for whichever lock(s) we just acquired.
                void this.loadFileTasks(gainedUnbound, gainedBound).catch(
                  (err) => {
                    debugLogger.warn(`Cron takeover reload failed: ${err}`);
                  },
                );
              }
            },
          );
        }, LOCK_PROBE_INTERVAL_MS);
        this.lockProbeTimer.unref();
      }
    } catch (error) {
      // Failed setup must not leave durable mode half-on: the guard at
      // the top would turn every later enableDurable() into a no-op for
      // the session's lifetime. Skip if stop() already reset the state
      // (a newer enable may own it by now).
      if (generation === this.durableGeneration) {
        const releases: Array<Promise<void>> = [];
        if (this.isOwner) {
          releases.push(releaseLock(projectRoot, sessionId, this.lockId));
          this.isOwner = false;
        }
        if (this.isBoundOwner) {
          releases.push(
            releaseLock(
              projectRoot,
              sessionId,
              this.lockId,
              DAEMON_BOUND_LOCK_FILENAME,
            ),
          );
          this.isBoundOwner = false;
        }
        if (releases.length > 0) {
          this.pendingRelease = Promise.all(releases).then(() => undefined);
        }
        this.durableEnabled = false;
        this.sessionId = null;
      }
      throw error;
    }
  }

  /**
   * Hands back locks acquired by an await that resumed after stop() —
   * unless a newer enableDurable() for the same session is already active
   * on this scheduler, in which case the lock is exactly the one it owns
   * (acquisition is idempotent per pid+sessionId+lockId) and releasing
   * would pull it out from under it.
   */
  private releaseLateAcquisition(
    acquiredUnbound: boolean,
    acquiredBound: boolean,
    projectRoot: string,
    sessionId: string,
  ): void {
    if (!acquiredUnbound && !acquiredBound) return;
    if (this.durableEnabled && this.sessionId === sessionId) return;
    const releases: Array<Promise<void>> = [];
    if (acquiredUnbound) {
      releases.push(releaseLock(projectRoot, sessionId, this.lockId));
    }
    if (acquiredBound) {
      releases.push(
        releaseLock(
          projectRoot,
          sessionId,
          this.lockId,
          DAEMON_BOUND_LOCK_FILENAME,
        ),
      );
    }
    this.pendingRelease = Promise.all(releases).then(() => undefined);
  }

  private async loadFileTasks(
    handleMissed: boolean,
    handleMissedBound: boolean = handleMissed,
  ): Promise<void> {
    const projectRoot = this.projectRoot;
    if (!projectRoot) return;
    const generation = this.durableGeneration;
    let read: DurableCronTask[];
    try {
      read = await readCronTasks(projectRoot);
    } catch {
      // readCronTasks maps only a missing file to []; anything thrown
      // here is a real read failure (EACCES/EIO/...) or a corrupted file
      // (malformed JSON throws rather than reading as empty). Treating
      // either as an empty schedule would wipe every loaded durable job
      // and clear pendingRemoval guards whose removals are still in
      // flight; keep the current view and let a later reload retry.
      //
      // Breadcrumb: keeping the prior view means an edit that hasn't loaded
      // yet — a just-disabled or just-deleted durable task — keeps firing
      // until a later reload succeeds. Rare (needs a read failure exactly
      // between the write and this reload), but otherwise silent.
      if (this.jobs.size > 0) {
        // eslint-disable-next-line no-console -- operator-facing breadcrumb for a silent scheduler/disk divergence
        console.warn(
          'CronScheduler: durable tasks reload failed; keeping the previous ' +
            'schedule (a just-disabled or -deleted task may keep firing until ' +
            'the next successful reload).',
        );
      }
      return;
    }
    if (generation !== this.durableGeneration) {
      // stop() ran during the read. Bail before any side effects:
      // buffering a missed fire now would plant a ghost that a later
      // start() flushes — delivering (and deleting) work this session
      // already disowned.
      return;
    }
    // Entries whose cron no longer parses (hand-edited or corrupted
    // file) are skipped but left on disk: installing one would make the
    // tick's matches() throw from the interval, while dropping it from
    // the file would discard what the user wrote over a typo.
    //
    // Disabled tasks (enabled === false) are skipped the same way — the
    // management UI's off switch must stop firing without losing the
    // task's config. Treating them as absent here is what makes the
    // toggle effective: the reconcile below deletes any live job whose id
    // is no longer in this filtered set, so toggling off removes the job,
    // and toggling on reinstalls it on the next watcher reload. Absent
    // `enabled` counts as enabled, so tool-created tasks keep firing.
    // Legacy safety gate — FAIL CLOSED. A task written by an older version as
    // `runMode: 'isolated'` with a `condition` precondition only fired when the
    // guard evaluated YES. That mode is gone, and `durableTaskToJob` no longer
    // carries `condition`, so such a task would now fire inline and
    // UNCONDITIONALLY — silently changing a safety gate ("only run if X") into
    // "always run", with no user edit. Skip these entirely (left on disk, like
    // an unparseable-cron entry) so the removal can never turn a guarded task
    // into a runaway one; the user re-creates it if they still want it.
    const tasks = read.filter((t) => {
      if (!hasParseableCron(t) || t.enabled === false) return false;
      if (taskHasLegacyCondition(t)) {
        if (!this.warnedLegacyConditionIds.has(t.id)) {
          this.warnedLegacyConditionIds.add(t.id);
          // eslint-disable-next-line no-console -- operator-facing remediation breadcrumb for a silently-disabled task
          console.warn(
            `CronScheduler: scheduled task ${t.id} carries a legacy precondition ` +
              `(isolated run mode was removed) and will NOT fire — recreate it if ` +
              `you still want it to run.`,
          );
        }
        return false;
      }
      // A bare `runMode: 'isolated'` task (no precondition) has no safety gate,
      // so it still fires — but no longer in a fresh per-run session; it now
      // accumulates history in its bound session. It runs, but warn once so an
      // operator who relied on the clean slate knows why runs now differ.
      if (taskHasLegacyRunMode(t) && !this.warnedLegacyRunModeIds.has(t.id)) {
        this.warnedLegacyRunModeIds.add(t.id);
        // eslint-disable-next-line no-console -- operator-facing behavior-change breadcrumb
        console.warn(
          `CronScheduler: scheduled task ${t.id} was created with the removed ` +
            `'isolated' run mode; it now runs in its bound session (history ` +
            `accumulates across runs). Recreate it and call create_sub_session ` +
            `from the prompt for per-run isolation.`,
        );
      }
      return true;
    });

    const now = Date.now();
    const missedOneShots: DurableCronTask[] = [];
    const catchUpIds: string[] = [];
    const finalTasks: DurableCronTask[] = [];
    // Detect missed / catch-up work for the tasks THIS session is responsible
    // for — a scoped pass that now runs regardless of lock ownership. A task
    // bound to this session is caught up here even when another session holds
    // the lock; an unbound task is caught up only when this session IS the lock
    // owner (`handleMissed`); a task bound to another session is that session's
    // responsibility and skipped.
    {
      for (const t of tasks) {
        const key = durableTaskKey(t.id, t.sessionId);
        // A task whose on-disk removal is already in flight (deleted via
        // cron_delete, or a just-delivered fire) is gone, not missed.
        if (this.pendingRemoval.has(key)) continue;
        const hasSessionOwner =
          typeof t.sessionId === 'string' && t.sessionId.length > 0;
        const responsibleForMissed =
          this.durableOwnerMode === 'workspace'
            ? hasSessionOwner
              ? handleMissedBound
              : handleMissed
            : hasSessionOwner
              ? t.sessionId === this.sessionId
              : handleMissed;
        if (!responsibleForMissed) continue;
        // A task that already fired this session — on-time via the tick OR as a
        // catch-up — but whose lastFiredAt persist hasn't landed yet must not be
        // re-detected: any reload racing that async write (e.g. a foreign write
        // — another task's manual run, a rename, an unarchive — tripping the
        // watcher) would otherwise read the stale disk lastFiredAt and fire the
        // same slot a second time. (A catch-up merely buffered then dropped is
        // NOT in this set, so it still re-detects from disk — intended recovery.)
        if (this.firePersistPending.has(key)) continue;
        const jitter = computeJitter(t.id, t.cron, t.recurring);
        const anchor = t.recurring
          ? (t.lastFiredAt ?? t.createdAt)
          : t.createdAt;
        const resumeAt = coverageEnd(t.prLink?.coveredUntil, anchor);
        if (now < resumeAt) continue;
        const nextFire = computeNextFireMs(t.cron, anchor, jitter, resumeAt);
        if (nextFire === null || nextFire >= now) continue;
        // A live scheduler may reload after another one-shot rewrites the shared
        // tasks file but before this armed job's next 1s tick. Leave that brief
        // handoff to the tick, but recover it as missed once the slot is stale.
        if (
          !t.recurring &&
          this.timer !== null &&
          this.armedDurableOneShots.has(key) &&
          isCronSlotVisibleToTick(nextFire - jitter, now, jitter)
        )
          continue;
        if (!t.recurring) {
          // Missed one-shots are delivered as one batched confirm-first
          // notification: the task file is project-controlled, and
          // executing a prompt read from it would bypass the approval
          // gate cron_create runs at scheduling time. Wrapping at
          // delivery covers every consumer — interactive, headless, and
          // ACP enqueue whatever `prompt` holds.
          missedOneShots.push(t);
        } else if (now - t.createdAt >= this.recurringMaxAgeMs) {
          // Aged out while overdue — fires raw one final time, then is
          // deleted (same contract as an aged fire from the tick loop).
          // Warn with the creation time: a lowered recurringMaxAgeMs
          // (settings change or a dropped env override) retroactively
          // expires long-lived tasks here, and once deleted they cannot
          // be recovered — this log is the only breadcrumb. console
          // rather than debugLogger: debug file logging is usually off
          // in the daemon deployments where this matters, and the
          // deletion is irreversible.
          // eslint-disable-next-line no-console -- operator-facing breadcrumb for an unrecoverable deletion
          console.warn(
            `Durable cron task ${t.id} (created ${new Date(
              t.createdAt,
            ).toISOString()}) is past the recurring max age at load; ` +
              'it will fire one final time and be deleted.',
          );
          finalTasks.push(t);
        } else {
          // Overdue recurring — fire raw once now and resume the normal
          // schedule (claw-code parity: "check my PRs every 30m"
          // restarted after lunch checks promptly instead of waiting
          // for the next aligned window).
          catchUpIds.push(key);
        }
      }
      // The install loop below skips these via pendingRemoval. The
      // on-disk removal is deferred to delivery (fireOrBuffer / the
      // start() flush): removing at detection would lose the task
      // outright if stop() dropped the buffered fire before any onFire
      // existed.
      for (const t of [...missedOneShots, ...finalTasks]) {
        const key = durableTaskKey(t.id, t.sessionId);
        this.pendingRemoval.add(key);
        this.armedDurableOneShots.delete(key);
        // A prior non-owner load may have installed this task as a
        // live job — drop it, or the now-owning tick could fire it a
        // second time before the on-disk removal propagates back
        // through the watcher reload.
        this.jobs.delete(key);
        // Natural completion (missed/final) — release without aborting prior fires.
        this.jobCancelControllers.delete(key);
      }
    }

    // Reconcile disk state into the job map. lastFiredAt is carried
    // forward from the in-memory entry — an in-flight persist may not
    // have landed yet, and regressing it would double-fire.
    const diskIds = new Set(
      tasks.map((task) => durableTaskKey(task.id, task.sessionId)),
    );
    // Jobs mid-createDurable are on their way to disk — treat them as
    // present so this reload doesn't delete the live job it can't see yet.
    for (const id of this.pendingAdd) diskIds.add(id);
    for (const id of this.restorablePerRunOneShots.keys()) {
      if (!diskIds.has(id) && !this.consumedPerRunOneShots.has(id)) {
        this.restorablePerRunOneShots.delete(id);
      }
    }
    for (const job of this.jobs.values()) {
      const key = runtimeJobKey(job);
      if (job.durable && !diskIds.has(key)) {
        this.jobs.delete(key);
        this.armedDurableOneShots.delete(key);
        // Disabled or deleted through the file (another session, the
        // daemon's task controls): the running gate is cancelled like
        // delete() cancels it, not left to finish and be dropped.
        this.abortGate(key);
        this.abortJobFires(key);
      }
    }
    for (const id of this.pendingRemoval) {
      if (!diskIds.has(id)) this.pendingRemoval.delete(id);
    }
    // Cap durable installs against a DURABLE-ONLY budget, not the combined
    // job map. Session-only jobs (cron_create with durable:false) must not
    // crowd out durable tasks the daemon route already accepted onto disk —
    // otherwise a create that returned 201 would silently never load/fire in a
    // session that happens to hold session-only jobs. This matches the route's
    // MAX_SCHEDULED_TASKS (also MAX_JOBS), so a successful create is loadable.
    // A hand-edited/force-committed file with hundreds of durable entries is
    // still bounded here (only brand-new ids count; updates don't grow it).
    let durableJobCount = 0;
    for (const j of this.jobs.values()) if (j.durable) durableJobCount++;
    for (const task of tasks) {
      const key = durableTaskKey(task.id, task.sessionId);
      if (this.pendingRemoval.has(key)) continue;
      const existing = this.jobs.get(key);
      if (!existing && durableJobCount >= MAX_JOBS) {
        debugLogger.warn(
          `Durable task ${task.id} skipped — durable cap (${MAX_JOBS}) reached.`,
        );
        continue;
      }
      // The command changed under a running gate: its result would describe
      // a gate the task no longer has.
      if (existing?.gate && existing.gate !== task.gate) {
        this.abortGate(key);
      }
      const job = durableTaskToJob(task, this.recurringMaxAgeMs, existing);
      const approvedGate = this.pendingGateApprovals.get(key);
      if (approvedGate !== undefined) {
        this.pendingGateApprovals.delete(key);
        if (approvedGate === job.gate) job.gateApproved = true;
      }
      if (existing?.lastFiredAt !== undefined) {
        job.lastFiredAt = Math.max(existing.lastFiredAt, job.lastFiredAt ?? 0);
      }
      const inFlight = this.gatesInFlight.get(key);
      if (inFlight && inFlight.job === existing) {
        job.runId = inFlight.job.runId;
        job.gateApproved = inFlight.job.gateApproved;
        inFlight.job = job;
      }
      this.jobs.set(key, job);
      if (
        !task.recurring &&
        (task.sessionMode === 'per_run' || this.confirmBeforeFire)
      ) {
        this.restorablePerRunOneShots.set(key, {
          task,
          runId:
            existing?.runId ?? this.restorablePerRunOneShots.get(key)?.runId,
          index: read.findIndex(
            (candidate) =>
              candidate.id === task.id &&
              (candidate.sessionId ?? null) === (task.sessionId ?? null),
          ),
        });
      } else {
        this.restorablePerRunOneShots.delete(key);
        this.consumedPerRunOneShots.delete(key);
      }
      if (!task.recurring && this.#shouldFireDurable(job)) {
        this.armedDurableOneShots.add(key);
      } else {
        this.armedDurableOneShots.delete(key);
      }
      if (!existing) durableJobCount++;
    }

    const nowMinuteMs = now - (now % 60_000);
    // Stamp catch-up jobs with the current minute before delivery so the
    // tick loop can't fire a matched minute at or before the catch-up
    // (processJob skips slots <= lastFiredAt). The stamp is persisted at
    // delivery; until then it's memory-only, so a dropped buffer just
    // means a later enable re-detects the catch-up from disk.
    const catchUpPrevLastFiredAt = new Map<string, number | undefined>();
    if (catchUpIds.length > 0) {
      for (const id of catchUpIds) {
        const job = this.jobs.get(id);
        if (job && !(job.durable && this.skipDurableFire?.(job))) {
          catchUpPrevLastFiredAt.set(id, job.lastFiredAt);
          job.lastFiredAt = nowMinuteMs;
        }
      }
    }

    if (missedOneShots.length > 0) {
      this.fireOrBuffer({ kind: 'missed', tasks: missedOneShots });
    }
    if (catchUpIds.length > 0) {
      this.fireOrBuffer({
        kind: 'catch-up',
        ids: catchUpIds,
        detectedAtMs: now,
        prevLastFiredAtById: catchUpPrevLastFiredAt,
      });
    }
    if (finalTasks.length > 0) {
      // A final job is rebuilt from the task record, so the lastFiredAt it
      // carries is the *previous* fire (or null). Stamp this one the way
      // catch-up does: CronFire documents lastFiredAt as the minute of this
      // fire, and the consumer renders it as "Triggered at" — or, left
      // undefined, falls back to its own clock at delivery, which a buffered
      // fire makes arbitrarily late.
      this.fireOrBuffer({
        kind: 'final',
        jobs: finalTasks.map((t) => {
          const job = durableTaskToJob(t, this.recurringMaxAgeMs);
          job.lastFiredAt = nowMinuteMs;
          job.final = true;
          return job;
        }),
      });
    }
  }

  /**
   * Delivers catch-up work through the normal onFire channel, or holds
   * it until start() installs one. Delivery is what removes a missed or
   * final task from disk (and what persists a catch-up stamp) — a
   * buffered fire leaves disk state untouched, so a stop() that drops
   * the buffer loses nothing.
   */
  private fireOrBuffer(pending: PendingFire): void {
    if (this.onFire) {
      this.deliverPending(pending, this.onFire);
    } else {
      this.pendingFires.push(pending);
    }
  }

  private deliverPending(
    pending: PendingFire,
    onFire: (job: CronJob) => void,
  ): void {
    switch (pending.kind) {
      case 'missed': {
        // One batched notification for every one-shot missed in this
        // load (claw-code parity) — one model turn and one confirmation
        // flow instead of N separate prompts. The carrier job exists to
        // satisfy the onFire shape; consumers only read prompt/missed.
        // Same skip as catch-up/final: partition out durable one-shots
        // this consumer can't run (e.g. a loop.md sentinel in a headless
        // run). They are not notified and, critically, left on disk (not
        // in removeMissedFromDisk) so the owning interactive session still
        // surfaces and runs them instead of losing the task permanently.
        const skipped: DurableCronTask[] = [];
        const runnable = pending.tasks.filter((t) => {
          const job = durableTaskToJob(t, this.recurringMaxAgeMs);
          // `job.durable &&` mirrors catch-up/final/tick — durableTaskToJob always
          // sets durable, so it's a no-op today, but keeps the four skip sites
          // identical so a future non-durable carrier can't be silently dropped.
          if (job.durable && this.skipDurableFire?.(job)) {
            debugLogger.debug(
              `Skipping durable job ${t.id} (missed): consumer cannot run it`,
            );
            skipped.push(t);
            return false;
          }
          return true;
        });
        // A skipped sentinel stays on disk (not in removeMissedFromDisk) for its
        // interactive owner — so drop its pendingRemoval guard too. Left set, it
        // would sit out of BOTH the job map and disk reconciliation forever;
        // cleared, the next loadFileTasks re-installs it (the intended
        // "defer to the owning session" path).
        for (const task of skipped) {
          this.pendingRemoval.delete(durableTaskKey(task.id, task.sessionId));
        }
        if (runnable.length > 0) {
          const emitMissed = (confirmed: DurableCronTask[]) => {
            if (confirmed.length === 0) return;
            const consumer = this.onFire ?? onFire;
            if (this.durableOwnerMode === 'workspace') {
              const bySession = new Map<string | null, DurableCronTask[]>();
              for (const task of confirmed) {
                const owner = task.sessionId ?? null;
                const bucket = bySession.get(owner);
                if (bucket) bucket.push(task);
                else bySession.set(owner, [task]);
              }
              for (const group of bySession.values()) {
                const carrier = durableTaskToJob(
                  group[0]!,
                  this.recurringMaxAgeMs,
                );
                consumer({
                  ...carrier,
                  prompt: buildMissedCronNotification(group),
                  missed: true,
                  ...(this.confirmBeforeFire ? { missedTasks: group } : {}),
                  delivery: undefined,
                  deliveries: undefined,
                });
              }
              return;
            }
            // The carrier is SYNTHETIC: its prompt is a notification about every
            // task in `confirmed`, not the command of any one of them.
            const carrier = durableTaskToJob(
              confirmed[0]!,
              this.recurringMaxAgeMs,
            );
            consumer({
              ...carrier,
              prompt: buildMissedCronNotification(confirmed),
              missed: true,
              ...(this.confirmBeforeFire ? { missedTasks: confirmed } : {}),
              delivery: undefined,
              deliveries: undefined,
            });
          };
          if (this.confirmBeforeFire && this.projectRoot) {
            const generation = this.durableGeneration;
            this.removeMissedFromDisk(runnable, (removedKeys, removedTasks) => {
              if (generation !== this.durableGeneration || !this.onFire) return;
              const removedByKey = new Map(
                removedTasks.map((task) => [
                  durableTaskKey(task.id, task.sessionId),
                  task,
                ]),
              );
              const confirmed = runnable
                .filter((task) =>
                  removedKeys.has(durableTaskKey(task.id, task.sessionId)),
                )
                .map(
                  (task) =>
                    removedByKey.get(durableTaskKey(task.id, task.sessionId)) ??
                    task,
                );
              emitMissed(confirmed);
            });
          } else {
            emitMissed(runnable);
            this.removeMissedFromDisk(runnable);
          }
        }
        break;
      }
      case 'catch-up': {
        const fired: string[] = [];
        const deferredJobs = new Map<
          string,
          { job: CronJob; stamp: number | undefined; runId: string | undefined }
        >();
        for (const id of pending.ids) {
          const job = this.jobs.get(id);
          if (!job) continue; // deleted while buffered
          if (job.durable && !this.#shouldFireDurable(job)) continue;
          // Same skip as the tick loop (job.durable && …): a durable job this
          // consumer can't run is not fired and not stamped (left out of
          // persistCatchUpStamps), so its overdue schedule survives for the
          // owning session.
          if (job.durable && this.skipDurableFire?.(job)) {
            debugLogger.debug(
              `Skipping durable job ${job.id} (catch-up): consumer cannot run it`,
            );
            continue;
          }
          if (this.confirmBeforeFire && this.projectRoot) {
            job.runId = generateId();
            deferredJobs.set(id, {
              job,
              stamp: job.lastFiredAt,
              runId: job.runId,
            });
            fired.push(id);
          } else {
            this.fire(job, onFire, 'catch-up');
            fired.push(id);
          }
        }
        if (this.confirmBeforeFire && this.projectRoot) {
          const generation = this.durableGeneration;
          this.persistCatchUpStamps(
            fired,
            (confirmedKeys) => {
              if (generation !== this.durableGeneration || !this.onFire) return;
              for (const id of fired) {
                if (!confirmedKeys.has(id)) continue;
                const entry = deferredJobs.get(id);
                if (!entry) continue;
                const liveJob = this.jobs.get(id);
                const deliveryJob: CronJob = {
                  ...(liveJob ?? entry.job),
                  lastFiredAt: entry.stamp,
                  runId: entry.runId,
                };
                this.fire(deliveryJob, this.onFire, 'catch-up', true, liveJob);
              }
            },
            pending.detectedAtMs,
            pending.prevLastFiredAtById,
          );
        } else {
          this.persistCatchUpStamps(
            fired,
            undefined,
            pending.detectedAtMs,
            pending.prevLastFiredAtById,
          );
        }
        break;
      }
      case 'final': {
        const fired: Array<Pick<DurableCronTask, 'id' | 'sessionId'>> = [];
        const deferredJobs = new Map<string, CronJob>();
        for (const job of pending.jobs) {
          if (job.durable && !this.#shouldFireDurable(job)) {
            this.pendingRemoval.delete(runtimeJobKey(job));
            continue;
          }
          // Same skip as the tick loop (job.durable && …): a skipped durable
          // job is left on disk (not in removeMissedFromDisk) so the owning
          // session still gets its one final fire + delete.
          if (job.durable && this.skipDurableFire?.(job)) {
            debugLogger.debug(
              `Skipping durable job ${job.id} (final): consumer cannot run it`,
            );
            // Same limbo as the missed branch: a skipped final task stays on
            // disk, so clear its pendingRemoval guard rather than strand it.
            this.pendingRemoval.delete(runtimeJobKey(job));
            continue;
          }
          if (this.confirmBeforeFire && this.projectRoot) {
            deferredJobs.set(runtimeJobKey(job), job);
            fired.push({ id: job.id, sessionId: job.boundSessionId });
          } else {
            this.fire(job, onFire);
            fired.push({ id: job.id, sessionId: job.boundSessionId });
          }
        }
        if (this.confirmBeforeFire && this.projectRoot) {
          const generation = this.durableGeneration;
          this.removeMissedFromDisk(fired, (removedKeys, removedTasks) => {
            if (generation !== this.durableGeneration || !this.onFire) return;
            const removedByKey = new Map(
              removedTasks.map((task) => [
                durableTaskKey(task.id, task.sessionId),
                task,
              ]),
            );
            for (const [key, job] of deferredJobs) {
              if (removedKeys.has(key)) {
                this.fire(
                  { ...job, final: true, finalTask: removedByKey.get(key) },
                  this.onFire,
                );
              }
            }
          });
        } else {
          this.removeMissedFromDisk(fired);
        }
        break;
      }
      default: {
        // Forces a TS error if PendingFire gains a variant this switch
        // doesn't handle.
        const _exhaustive: never = pending;
        return _exhaustive;
      }
    }
  }

  private runSessionIdFor(
    task: Pick<DurableCronTask, 'sessionId'>,
  ): string | undefined {
    if (this.durableOwnerMode === 'workspace') {
      return typeof task.sessionId === 'string' && task.sessionId.length > 0
        ? task.sessionId
        : undefined;
    }
    return this.sessionId ?? undefined;
  }

  /**
   * Persists the in-memory lastFiredAt stamps of just-delivered catch-up
   * fires so a restart doesn't replay them.
   */
  private persistCatchUpStamps(
    ids: string[],
    onCommitted?: (confirmedKeys: ReadonlySet<string>) => void,
    detectedAtMs?: number,
    prevLastFiredAtById?: ReadonlyMap<string, number | undefined>,
  ): void {
    const projectRoot = this.projectRoot;
    if (!projectRoot || ids.length === 0) return;
    const stamps = new Map<string, number>();
    const runIds = new Map<string, string>();
    const owners = new Map<
      string,
      { taskId: string; sessionId: string | null }
    >();
    // A gated catch-up has not reached a session yet: its stamp persists
    // now, its run is booked by the settlement — as 'catch-up', and only
    // when the gate delivers — the way a gated tick fire is.
    const gated = new Set<string>();
    for (const id of ids) {
      const job = this.jobs.get(id);
      if (job?.lastFiredAt !== undefined) {
        stamps.set(id, job.lastFiredAt);
        owners.set(id, {
          taskId: job.id,
          sessionId: job.boundSessionId ?? null,
        });
      }
      if (job?.runId) runIds.set(id, job.runId);
      if (job?.gate) gated.add(id);
    }
    if (stamps.size === 0) return;
    // Guard the just-delivered ids against re-detection by any reload that
    // races this async write (which still reads the stale disk lastFiredAt).
    // Cleared once the write lands, after which the disk anchor is current.
    const guarded = [...stamps.keys()];
    this.markFirePersistPending(guarded);
    const generation = this.durableGeneration;
    const confirmedKeys = new Set<string>();
    const checkMs = detectedAtMs ?? Date.now();
    this.trackPersist(
      updateCronTasks(
        projectRoot,
        (tasks) => {
          confirmedKeys.clear();
          if (
            this.confirmBeforeFire &&
            (generation !== this.durableGeneration || !this.onFire)
          ) {
            return tasks;
          }
          let changed = false;
          const next = tasks.map((t) => {
            const key = durableTaskKey(t.id, t.sessionId);
            const stamp = stamps.get(key);
            // Never regress lastFiredAt (`>=`, not just `===`): a NEWER stamp may
            // have landed after this catch-up was delivered — mainly a manual
            // POST /run in the daemon process writing lastFiredAt=now while this
            // bound session's async catch-up persist is still in flight (a
            // cross-process race firePersistPending can't see). Overwriting it with
            // the older catch-up minute would re-open the manually-covered slots.
            // Mirrors the tick persist's guard.
            if (stamp === undefined) return t;
            if (
              this.confirmBeforeFire &&
              (t.enabled === false ||
                taskHasLegacyCondition(t) ||
                (t.lastFiredAt ?? 0) >= stamp ||
                checkMs <
                  coverageEnd(
                    t.prLink?.coveredUntil,
                    t.lastFiredAt ?? t.createdAt,
                  ))
            ) {
              return t;
            }
            if (gated.has(key)) {
              if ((t.lastFiredAt ?? 0) >= stamp) return t;
              changed = true;
              confirmedKeys.add(key);
              return { ...t, lastFiredAt: stamp };
            }
            const runId = runIds.get(key);
            const alreadyRecorded =
              runId !== undefined &&
              t.runs?.some((run) => run.at === stamp && run.runId === runId);
            if (alreadyRecorded && (t.lastFiredAt ?? 0) >= stamp) return t;
            changed = true;
            confirmedKeys.add(key);
            if (alreadyRecorded) return { ...t, lastFiredAt: stamp };
            const runSessionId = this.runSessionIdFor(t);
            // Late fire (overdue while no session owned the schedule) — record it
            // as 'catch-up' so the history distinguishes it from an on-time fire.
            return {
              ...t,
              lastFiredAt: Math.max(stamp, t.lastFiredAt ?? 0),
              runs: appendCronRun(t.runs, {
                at: stamp,
                kind: 'catch-up',
                runId,
                ...(t.sessionMode !== 'per_run' && runSessionId
                  ? { sessionId: runSessionId }
                  : {}),
              }),
            };
          });
          return changed ? next : tasks;
        },
        this.confirmBeforeFire
          ? {
              assertCanCommit: () => {
                if (generation !== this.durableGeneration || !this.onFire) {
                  throw new Error(
                    'CronScheduler stopped before catch-up commit',
                  );
                }
              },
            }
          : undefined,
      )
        .then(
          async () => {
            if (
              this.confirmBeforeFire &&
              (generation !== this.durableGeneration || !this.onFire)
            ) {
              for (const key of confirmedKeys) {
                const owner = owners.get(key);
                const stamp = stamps.get(key);
                if (!owner || stamp === undefined) continue;
                await this.annotateRunSessionNow(
                  projectRoot,
                  owner.taskId,
                  stamp,
                  { dispatchFailed: true },
                  owner.sessionId,
                  runIds.get(key),
                ).catch(() => {});
              }
              return;
            }
            onCommitted?.(confirmedKeys);
          },
          (error) => {
            if (
              this.confirmBeforeFire &&
              generation === this.durableGeneration
            ) {
              for (const [key, stamp] of stamps) {
                const job = this.jobs.get(key);
                if (!job) continue;
                if (job.lastFiredAt === stamp) {
                  job.lastFiredAt = prevLastFiredAtById?.get(key);
                }
                const runId = runIds.get(key);
                if (runId !== undefined && job.runId === runId) {
                  job.runId = undefined;
                }
              }
            }
            throw error;
          },
        )
        .finally(() => {
          this.clearFirePersistPending(guarded);
        }),
    );
  }

  /** Launches the on-disk removal of missed/final tasks just delivered. */
  private removeMissedFromDisk(
    delivered: Array<Pick<DurableCronTask, 'id' | 'sessionId'>>,
    onCommitted?: (
      removedKeys: ReadonlySet<string>,
      removedTasks: readonly DurableCronTask[],
    ) => void,
  ): void {
    const projectRoot = this.projectRoot;
    if (!projectRoot || delivered.length === 0) return;
    const selected = delivered.map(
      (task) => [task.id, task.sessionId] as const,
    );
    const deletionIds: string[] = [];
    const generation = this.durableGeneration;
    const removedKeys = new Set<string>();
    const removedTasks: DurableCronTask[] = [];
    this.trackPersist(
      updateCronTasks(
        projectRoot,
        (tasks) => {
          removedKeys.clear();
          removedTasks.length = 0;
          deletionIds.length = 0;
          if (
            this.confirmBeforeFire &&
            (generation !== this.durableGeneration || !this.onFire)
          ) {
            return tasks;
          }
          let changed = false;
          const next = tasks.filter((task) => {
            const isSelected = selected.some(
              ([id, sessionId]) =>
                task.id === id &&
                (task.sessionId ?? null) === (sessionId ?? null),
            );
            if (!isSelected) return true;
            if (
              this.confirmBeforeFire &&
              (task.enabled === false || taskHasLegacyCondition(task))
            ) {
              return true;
            }
            changed = true;
            removedKeys.add(durableTaskKey(task.id, task.sessionId));
            removedTasks.push(task);
            deletionIds.push(...cronTaskAutoRemovalId(task));
            return false;
          });
          return changed ? next : tasks;
        },
        {
          deletionIds: () => deletionIds,
          ...(this.confirmBeforeFire
            ? {
                assertCanCommit: () => {
                  if (generation !== this.durableGeneration || !this.onFire) {
                    throw new Error(
                      'CronScheduler stopped before missed/final commit',
                    );
                  }
                },
              }
            : {}),
        },
      ).then(
        async () => {
          if (this.confirmBeforeFire) {
            for (const [id, sessionId] of selected) {
              const key = durableTaskKey(id, sessionId);
              if (!removedKeys.has(key)) {
                this.pendingRemoval.delete(key);
              }
            }
            if (
              (generation !== this.durableGeneration || !this.onFire) &&
              removedTasks.length > 0
            ) {
              // stop() won the race after rename landed: restore the removed
              // tasks untouched so a future startup still handles them.
              await updateCronTasks(projectRoot, (tasks) => {
                const existingKeys = new Set(
                  tasks.map((t) => durableTaskKey(t.id, t.sessionId)),
                );
                const toRestore = removedTasks.filter(
                  (t) => !existingKeys.has(durableTaskKey(t.id, t.sessionId)),
                );
                return toRestore.length > 0 ? [...tasks, ...toRestore] : tasks;
              }).catch(() => {});
              for (const task of removedTasks) {
                this.pendingRemoval.delete(
                  durableTaskKey(task.id, task.sessionId),
                );
              }
              return;
            }
          }
          onCommitted?.(removedKeys, removedTasks);
        },
        (error) => {
          if (this.confirmBeforeFire) {
            for (const [id, sessionId] of selected) {
              this.pendingRemoval.delete(durableTaskKey(id, sessionId));
            }
          }
          throw error;
        },
      ),
    );
  }

  /**
   * Chains a background write into pendingPersist so stop() releases the
   * lock only after it lands. Failures are logged but not retried — same
   * best-effort contract as a fire-and-forget persist; the fire was
   * already delivered, so a failed stamp degrades to at-least-once.
   */
  private trackPersist(write: Promise<unknown>): void {
    const settled = write.then(
      () => {},
      (err) => {
        debugLogger.warn(
          `Durable cron persist failed — disk state is stale and the task may fire again in a later session: ${err}`,
        );
      },
    );
    this.pendingPersist = this.pendingPersist.then(() => settled);
  }

  private startFileWatcher(projectRoot: string): void {
    if (this.fileWatcher) return;
    const filePath = getCronFilePath(projectRoot);
    const dir = path.dirname(filePath);
    const fileName = path.basename(filePath);

    // Watch the directory instead of the file — the file may not exist yet.
    // When it's created or modified, we reload. Non-owners reload too, so
    // their view tracks tasks the owner fires/removes.
    try {
      fsSync.mkdirSync(dir, { recursive: true });
      this.fileWatcher = fsSync.watch(
        dir,
        { persistent: false },
        (_event, filename) => {
          if (filename && filename !== fileName) return;
          if (this.debounceTimer) clearTimeout(this.debounceTimer);
          this.debounceTimer = setTimeout(() => {
            void this.loadFileTasks(false);
          }, FILE_DEBOUNCE_MS);
          this.debounceTimer.unref();
        },
      );
      this.fileWatcher.on('error', (err) => {
        debugLogger.warn(
          `Tasks-file watcher error — durable task changes from other sessions may not be picked up until restart: ${err}`,
        );
      });
    } catch {
      // Directory doesn't exist or can't be watched — fine
    }
  }

  /**
   * Installs a predicate marking durable jobs the active consumer cannot run
   * (see the `skipDurableFire` field). Such jobs are skipped before any fire or
   * persist, so their durable schedule is left intact for an owning session that
   * can run them. Set before `start()` so a buffered catch-up flush also honors
   * it. A no-op for session-only jobs.
   */
  setSkipDurableFire(predicate: (job: CronJob) => boolean): void {
    this.skipDurableFire = predicate;
  }

  /**
   * Installs a listener called after a gate settles without delivering a
   * fire: a quiet gate, a failure or block that neither opens nor changes
   * its streak, a result dropped because the job is gone, or a gate
   * cancelled by delete()
   * or a disk reload (not by stop()). Such a settlement reaches no consumer,
   * so a headless run re-checks its hold-open from here — a one-shot or
   * final fire whose gate stays quiet, or a durable catch-up whose task is
   * deleted mid-gate, would otherwise pin the process with no work left.
   * Replaces any previous listener; null removes.
   */
  setGateSkippedListener(listener: (() => void) | null): void {
    this.gateSkippedListener = listener;
  }

  /**
   * Installs a listener called after a live job's queued fires are cancelled
   * (via `delete()`, `cancelSessionCron()`, `removeDurable()`, durable disk
   * deletion/disable, `disable()`, or `destroy()`). Also called when a
   * session-only job is removed before it has queued any fires. Consumers
   * prune cancelled items and recheck whether they are still waiting on work.
   * Replaces any previous listener; null removes.
   */
  setJobCancelledListener(listener: (() => void) | null): void {
    this.jobCancelledListener = listener;
  }

  private getJobCancelSignal(key: string): AbortSignal {
    let controller = this.jobCancelControllers.get(key);
    if (!controller) {
      controller = new AbortController();
      this.jobCancelControllers.set(key, controller);
    }
    return controller.signal;
  }

  private abortJobFires(key: string, removedJob?: CronJob): void {
    const controller = this.jobCancelControllers.get(key);
    if (controller) {
      this.jobCancelControllers.delete(key);
      controller.abort();
    }
    if (controller || (removedJob && !removedJob.durable)) {
      this.jobCancelledListener?.();
    }
  }

  private abortAllJobFires(): void {
    if (this.jobCancelControllers.size === 0) return;
    const controllers = [...this.jobCancelControllers.values()];
    this.jobCancelControllers.clear();
    for (const controller of controllers) {
      controller.abort();
    }
    this.jobCancelledListener?.();
  }

  /** Removes a durable task from disk whether or not this scheduler has
   * loaded it yet, as for a task another component just wrote. */
  async removeDurable(
    id: string,
    expectedTaskSessionId: string | null = null,
  ): Promise<void> {
    const [, job] = this.#runtimeEntry(id, expectedTaskSessionId);
    const deleted = await this.delete(id, expectedTaskSessionId);
    // A wakeup or session-only deletion is not the durable file commit.
    if (this.projectRoot && !(deleted && job?.durable === true)) {
      const key = durableTaskKey(id, expectedTaskSessionId);
      await updateCronTasks(
        this.projectRoot,
        (tasks) =>
          tasks.filter(
            (task) =>
              task.id !== id ||
              (task.sessionId ?? null) !== expectedTaskSessionId,
          ),
        { deletionIds: [key] },
      );
      this.abortJobFires(key);
    }
  }

  /**
   * Records that `cron_create` confirmed `gate` in this process for a task
   * another component writes to disk (the daemon's current-session creator),
   * so this scheduler's job for it may run the gate unattended, like a job it
   * created itself. Applies at once when the job is loaded, otherwise on the
   * reload that installs it, and only while the task's gate is that command.
   */
  approveGate(
    id: string,
    gate: string,
    expectedTaskSessionId: string | null = null,
  ): void {
    const [key, job] = this.#runtimeEntry(id, expectedTaskSessionId);
    if (!job) {
      this.pendingGateApprovals.set(key, gate);
      return;
    }
    if (job.gate === gate) job.gateApproved = true;
  }

  /**
   * Immediately fires a job by ID, bypassing the cron schedule check.
   * Sets lastFiredAt to prevent the normal tick from re-firing the same
   * minute slot. Returns true if the job existed and was fired, false
   * otherwise. Primarily a test seam (see QWEN_CODE_TEST_CRON_FAST in
   * create()); also useful for manual debug triggers.
   */
  forceFireJob(
    id: string,
    expectedTaskSessionId: string | null = null,
  ): boolean {
    const [, job] = this.#runtimeEntry(id, expectedTaskSessionId);
    if (!job || !this.onFire) return false;
    job.lastFiredAt = Date.now();
    debugLogger.debug(`forceFireJob: firing ${id} (${job.cronExpr})`);
    this.fire(job, this.onFire);
    return true;
  }

  /**
   * Delivers a fire: straight to the consumer, or through the job's gate
   * first. Every fire kind except the missed-task carrier (whose prompt is a
   * notice, not the task's command) comes through here.
   */
  private fire(
    job: CronJob,
    onFire: (job: CronJob) => void,
    kind: 'scheduled' | 'catch-up' = 'scheduled',
    preserveRunId = false,
    liveJobRef?: CronJob,
  ): void {
    const key = runtimeJobKey(job);
    if (!preserveRunId || !job.runId) {
      job.runId = job.durable ? generateId() : undefined;
    }
    const restorable = this.restorablePerRunOneShots.get(key);
    if (restorable) restorable.runId = job.runId;
    // One-shots and final fires were removed from the map before this call;
    // they deliver even though the job is gone. A recurring job that is gone
    // later was deleted or disabled meanwhile and delivers nothing.
    const expectLive =
      liveJobRef !== undefined
        ? this.jobs.get(key) === liveJobRef
        : this.jobs.get(key) === job;
    if (!job.gate) {
      if (expectLive) {
        onFire({ ...job, cancelSignal: this.getJobCancelSignal(key) });
      } else {
        onFire(job);
      }
      return;
    }
    // The slot the fire belongs to (minute-aligned like `lastFiredAt`), not
    // the wall clock: the run record and the status share one timestamp.
    const firedAt = new Date(job.lastFiredAt ?? Date.now());
    const ac = new AbortController();
    this.gatesInFlight.set(key, { controller: ac, job });
    const run: Promise<CronGateResult> = this.runGate
      ? this.runGate(job.gate, {
          signal: ac.signal,
          approvedInProcess: job.gateApproved === true,
        })
      : Promise.resolve({
          kind: 'blocked',
          reason: 'this session cannot run shell commands',
        });
    void run
      .catch(
        (error: unknown): CronGateResult => ({
          kind: 'failed',
          detail: `could not start: ${getErrorMessage(error)}`,
          stderr: '',
          durationMs: 0,
        }),
      )
      .then((result) => {
        // Superseded (delete/stop/reload aborted it, or a restart replaced it):
        // deliver nothing. A delete or reload may have cancelled the last
        // running gate while nothing else is due, so the settlement is still
        // reported; stop() has already dropped the consumer and needs none.
        const current =
          this.gatesInFlight.get(runtimeJobKey(job))?.controller === ac;
        if (current) this.gatesInFlight.delete(runtimeJobKey(job));
        if (!current || ac.signal.aborted) {
          if (this.onFire) this.gateSkippedListener?.();
          return;
        }
        // The consumer current now, not the one the fire started with: ACP
        // installs a fresh callback through start() after every turn while
        // the timer keeps running, and a gate mid-run must not lose its
        // output to that. Only stop() — which aborts the gate — ends the
        // subscription.
        const consumer = this.onFire;
        const live = this.jobs.get(runtimeJobKey(job));
        let delivered = false;
        if (!consumer) {
          debugLogger.debug(`gate for ${job.id} settled with no consumer`);
        } else if (expectLive && !live) {
          debugLogger.debug(
            `gate for ${job.id} settled after the job was removed; dropped`,
          );
        } else {
          delivered = this.settleGate(
            live ?? job,
            consumer,
            result,
            firedAt,
            kind,
            expectLive && Boolean(live),
          );
        }
        if (!delivered) this.gateSkippedListener?.();
      });
  }

  /** Records the outcome and delivers the fire when there is one. Returns
   * whether a fire reached the consumer. */
  private settleGate(
    job: CronJob,
    onFire: (job: CronJob) => void,
    result: CronGateResult,
    firedAt: Date,
    kind: 'scheduled' | 'catch-up',
    attachCancelSignal: boolean,
  ): boolean {
    const previous = job.gateStatus;
    const outcome: CronGateStatus['lastOutcome'] =
      result.kind === 'output' ? 'delivered' : result.kind;
    const failing = result.kind === 'failed' || result.kind === 'blocked';
    const streak = failing ? (previous?.consecutiveFailures ?? 0) + 1 : 0;
    const at = firedAt.getTime();
    job.gateStatus = {
      lastAt: at,
      lastOutcome: outcome,
      quietSinceDelivery:
        outcome === 'delivered'
          ? 0
          : (previous?.quietSinceDelivery ?? 0) + (outcome === 'quiet' ? 1 : 0),
      ...(outcome === 'delivered'
        ? { lastDeliveredAt: at }
        : previous?.lastDeliveredAt !== undefined
          ? { lastDeliveredAt: previous.lastDeliveredAt }
          : {}),
      consecutiveFailures: streak,
      ...(result.kind === 'failed'
        ? { lastError: result.detail }
        : result.kind === 'blocked'
          ? { lastError: result.reason }
          : {}),
    };
    debugLogger.debug(`gate for ${job.id}: ${outcome} (streak ${streak})`);

    // A notice opens a streak, and again whenever it changes: from blocked to
    // failed or back, or to another reason the gate is blocked for. The
    // blocked notice promises silence only until the gate runs, and only a
    // gate blocked as not approved is told the rule to add.
    const reportable =
      streak === 1 ||
      previous?.lastOutcome !== outcome ||
      (result.kind === 'blocked' && previous?.lastError !== result.reason);
    let text: string | null = null;
    if (result.kind === 'output') {
      text = buildGatedFirePrompt(job, result, at);
    } else if (result.kind === 'failed' && reportable) {
      text = buildGateFailureNotice(job, result);
    } else if (result.kind === 'blocked' && reportable) {
      text = buildGateBlockedNotice(job, result);
    }
    // The run record is written before the consumer sees the fire, so an ACP
    // per-run dispatch that annotates it (annotateRunSession awaits
    // pendingPersist) finds the entry. Only a fire that reaches a session is
    // booked: a counted failure every slot would flush the 20-entry ring. A
    // quiet fire that ends a failure streak is stored at once too: a restart
    // before the next tick persist would reload the streak and count the
    // next failure into it, unreported.
    if (
      job.durable &&
      (outcome !== 'quiet' || (previous?.consecutiveFailures ?? 0) > 0)
    ) {
      // The fire's own slot, not the live job's: a later slot, or a manual
      // run stamped while the gate ran, has moved `lastFiredAt` on since.
      this.persistGateOutcome(
        job,
        text !== null ? (outcome as CronGateRunOutcome) : undefined,
        at,
        kind,
      );
    }
    if (text === null) return false;
    // The consumer annotates the run by this stamp (a per-run session).
    const cancelSignal = attachCancelSignal
      ? this.getJobCancelSignal(runtimeJobKey(job))
      : undefined;
    onFire({
      ...job,
      lastFiredAt: at,
      prompt: text,
      taskPrompt: job.prompt,
      ...(cancelSignal ? { cancelSignal } : {}),
    });
    return true;
  }

  /** Stores the gate status summary and, for a fire that reached a session,
   * books it in the task's run ring. Other quiet fires come through neither
   * path; their summary rides along with the next tick persist. */
  private persistGateOutcome(
    job: CronJob,
    run: CronGateRunOutcome | undefined,
    at: number,
    kind: 'scheduled' | 'catch-up',
  ): void {
    if (!this.projectRoot) return;
    const status = job.gateStatus;
    const runId = job.runId;
    this.trackPersist(
      updateCronTasks(this.projectRoot, (tasks) =>
        tasks.map((t) =>
          t.id !== job.id ||
          (t.sessionId ?? null) !== (job.boundSessionId ?? null)
            ? t
            : {
                ...t,
                // Only onto the command that produced it: a PATCH that
                // replaced the gate (and dropped its status) before this
                // session reloaded the task must not inherit the old
                // command's streak. The run itself still happened.
                ...(status && t.gate === job.gate
                  ? { gateStatus: status }
                  : {}),
                ...(run
                  ? {
                      runs: appendCronRun(t.runs, {
                        at,
                        kind,
                        gate: run,
                        ...(runId ? { runId } : {}),
                        ...(t.sessionMode !== 'per_run' &&
                        this.runSessionIdFor(t)
                          ? { sessionId: this.runSessionIdFor(t) }
                          : {}),
                      }),
                    }
                  : {}),
              },
        ),
      ),
    );
  }

  private abortGate(id: string): void {
    const inFlight = this.gatesInFlight.get(id);
    if (!inFlight) return;
    this.gatesInFlight.delete(id);
    inFlight.controller.abort();
  }

  /** Attributes an already-persisted per-run fire to the session it ran in,
   * and/or marks its fresh-session creation as failed. */
  async annotateRunSession(
    taskId: string,
    firedAt: number,
    outcome: CronRunSessionOutcome,
    expectedTaskSessionId: string | null,
    runId?: string,
  ): Promise<void> {
    const key = durableTaskKey(taskId, expectedTaskSessionId);
    const snapshot = this.restorablePerRunOneShots.get(key);
    if (
      outcome.sessionId &&
      this.consumedPerRunOneShots.has(key) &&
      (!snapshot || (snapshot.task.sessionId ?? null) === expectedTaskSessionId)
    ) {
      this.consumedPerRunOneShots.delete(key);
      this.restorablePerRunOneShots.delete(key);
      this.consumedPerRunRemovalGenerations.delete(key);
    }
    if (!this.projectRoot) return;
    // The onFire callback runs before tick() queues its run-history write.
    // Yield once, then wait for that write so the entry exists before editing it.
    await Promise.resolve();
    await this.pendingPersist;
    await this.annotateRunSessionNow(
      this.projectRoot,
      taskId,
      firedAt,
      outcome,
      expectedTaskSessionId,
      runId,
    );
  }

  private async annotateRunSessionNow(
    projectRoot: string,
    taskId: string,
    firedAt: number,
    outcome: CronRunSessionOutcome,
    expectedTaskSessionId: string | null,
    runId?: string,
  ): Promise<void> {
    await updateCronTasks(projectRoot, (tasks) =>
      tasks.map((task) =>
        task.id === taskId && (task.sessionId ?? null) === expectedTaskSessionId
          ? annotateCronRunSession(task, firedAt, outcome, runId)
          : task,
      ),
    );
  }

  /** Clears the restorable snapshot for a consumed one-shot once its prompt
   * has been admitted, guaranteeing strict at-most-once semantics. */
  clearConsumedOneShot(
    taskId: string,
    expectedTaskSessionId: string | null,
  ): void {
    const key = durableTaskKey(taskId, expectedTaskSessionId);
    this.consumedPerRunOneShots.delete(key);
    this.restorablePerRunOneShots.delete(key);
    this.consumedPerRunRemovalGenerations.delete(key);
  }

  /** Pauses and records a durable one-shot that never dispatched. */
  async restoreConsumedOneShot(
    taskId: string,
    expectedTaskSessionId: string | null,
  ): Promise<boolean> {
    const projectRoot = this.projectRoot;
    const key = durableTaskKey(taskId, expectedTaskSessionId);
    const snapshot = this.restorablePerRunOneShots.get(key);
    const firedAt = snapshot?.task.lastFiredAt;
    if (
      !projectRoot ||
      !snapshot ||
      (snapshot.task.sessionId ?? null) !== expectedTaskSessionId ||
      firedAt == null ||
      !this.consumedPerRunOneShots.has(key)
    ) {
      return false;
    }

    // onFire runs before tick() queues the removal write. Let tick finish, then
    // wait for that write so the restore cannot be deleted immediately after
    // it lands.
    await Promise.resolve();
    await this.pendingPersist;
    return this.restoreConsumedOneShotNow(
      projectRoot,
      taskId,
      expectedTaskSessionId,
    );
  }

  private async restoreConsumedOneShotNow(
    projectRoot: string,
    taskId: string,
    expectedTaskSessionId: string | null,
  ): Promise<boolean> {
    const key = durableTaskKey(taskId, expectedTaskSessionId);
    const snapshot = this.restorablePerRunOneShots.get(key);
    const firedAt = snapshot?.task.lastFiredAt;
    const removalGeneration = this.consumedPerRunRemovalGenerations.get(key);
    if (
      !snapshot ||
      (snapshot.task.sessionId ?? null) !== expectedTaskSessionId ||
      firedAt == null ||
      !this.consumedPerRunOneShots.has(key) ||
      removalGeneration === undefined
    ) {
      this.restorablePerRunOneShots.delete(key);
      this.consumedPerRunOneShots.delete(key);
      this.consumedPerRunRemovalGenerations.delete(key);
      // This consumed snapshot cannot be restored once its removal guard is lost.
      return false;
    }
    this.armedDurableOneShots.delete(key);
    let restoreObservation: CronTaskDeletionObservation | undefined;
    let restored = false;
    try {
      await updateCronTasks(
        projectRoot,
        (tasks) => {
          if (
            !isCronTaskDeletionObservationIntact(
              removalGeneration,
              restoreObservation,
              removalGeneration.generations.keys(),
            )
          ) {
            return tasks;
          }
          const existing = tasks.findIndex(
            (task) =>
              task.id === taskId &&
              (task.sessionId ?? null) === expectedTaskSessionId,
          );
          const current = tasks[existing] ?? snapshot.task;
          const failed: DurableCronTask = {
            ...current,
            enabled: false,
            lastFiredAt: firedAt,
            runs: appendCronRun(current.runs, {
              at: firedAt,
              kind: 'scheduled',
              runId: snapshot.runId,
              sessionDispatchFailed: true,
            }),
          };
          restored = true;
          if (existing !== -1) {
            return tasks.map((task, index) =>
              index === existing ? failed : task,
            );
          }
          const next = [...tasks];
          next.splice(Math.min(snapshot.index, next.length), 0, failed);
          return next;
        },
        {
          observeDeletionIds: [...removalGeneration.generations.keys()],
          onDeletionGenerations: (generations, history) => {
            restoreObservation = { generations, history };
          },
        },
      );
    } catch (error) {
      // Symmetric with the !restored exit: release the consumed snapshot so
      // the retained state can't pin the reload GC for the rest of this
      // process's life. The re-fire guard (pendingRemoval) stays.
      this.restorablePerRunOneShots.delete(key);
      this.consumedPerRunOneShots.delete(key);
      this.consumedPerRunRemovalGenerations.delete(key);
      // eslint-disable-next-line no-console -- operator-facing breadcrumb for a silently destroyed one-shot
      console.warn(
        `CronScheduler: could not restore scheduled one-shot task ${taskId} ` +
          `after its run failed to dispatch — the task may be gone from ` +
          `disk with no recorded run.`,
      );
      throw error;
    }
    if (!restored) {
      this.restorablePerRunOneShots.delete(key);
      this.consumedPerRunOneShots.delete(key);
      this.consumedPerRunRemovalGenerations.delete(key);
      return false;
    }
    this.pendingRemoval.delete(key);
    this.jobs.delete(key);
    this.consumedPerRunOneShots.delete(key);
    this.consumedPerRunRemovalGenerations.delete(key);
    return true;
  }

  /**
   * Starts the scheduler tick. Calls `onFire` when a job is due.
   * Only fires when called — does not auto-fire missed intervals.
   */
  start(onFire: (job: CronJob) => void): void {
    this.onFire = onFire;
    for (const pending of this.pendingFires.splice(0)) {
      this.deliverPending(pending, onFire);
    }
    if (this.timer) return; // already running

    // Deliberately not unref()'d, unlike lockProbeTimer/debounceTimer: in
    // headless mode this interval is the only live handle holding the
    // process open between fires (the cron hold-open in nonInteractiveCli
    // awaits a promise, which pins nothing by itself). Every exit path
    // goes through stop(), which clears it.
    this.timer = setInterval(() => {
      this.tick();
    }, 1000);
  }

  /**
   * Stops the scheduler and relinquishes durable participation: the lock
   * is released so another session can take over, and a later
   * `enableDurable()` re-acquires from scratch (a re-enable under a new
   * sessionId must not be blocked by this session's own old lock).
   * Does not clear cron jobs — they remain queryable. Pending wakeups are
   * cleared because they are session-scoped and meaningless without a timer.
   */
  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.lockProbeTimer) {
      clearInterval(this.lockProbeTimer);
      this.lockProbeTimer = null;
    }
    if (this.fileWatcher) {
      void closeFileWatcher(this.fileWatcher);
      this.fileWatcher = null;
    }
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    // Clear any pending test-seam auto-fire timers so a torn-down
    // scheduler never leaks a late forceFireJob call.
    for (const timer of this.testFireTimers.values()) clearTimeout(timer);
    this.testFireTimers.clear();
    if (this.wakeups.size > 0) {
      debugLogger.debug(`stop() discarding ${this.wakeups.size} wakeup(s)`);
      this.wakeups.clear();
    }
    this.wakeupChainStartedAt = null;
    this.onFire = null;
    this.armedDurableOneShots.clear();
    for (const { controller } of this.gatesInFlight.values()) {
      controller.abort();
    }
    this.gatesInFlight.clear();
    // Pending confirmations survive: a turn cancelled between cron_create
    // and the reload that installs its task stops and re-enables the
    // scheduler, and the user's confirmation must still reach that task.

    if (this.durableEnabled) {
      // Invalidate in-flight durable continuations (see durableGeneration).
      this.durableGeneration++;
      if (
        (this.isOwner || this.isBoundOwner) &&
        this.projectRoot &&
        this.sessionId
      ) {
        // Release only after in-flight fire persists land (see
        // pendingPersist); sessionId may be reassigned by a re-enable
        // before the chain runs, so capture it now.
        const projectRoot = this.projectRoot;
        const sessionId = this.sessionId;
        const releaseUnbound = this.isOwner;
        const releaseBound = this.isBoundOwner;
        this.pendingRelease = this.pendingPersist.then(async () => {
          const releases: Array<Promise<void>> = [];
          if (releaseUnbound) {
            releases.push(releaseLock(projectRoot, sessionId, this.lockId));
          }
          if (releaseBound) {
            releases.push(
              releaseLock(
                projectRoot,
                sessionId,
                this.lockId,
                DAEMON_BOUND_LOCK_FILENAME,
              ),
            );
          }
          await Promise.all(releases);
        });
      }
      this.isOwner = false;
      this.isBoundOwner = false;
      this.durableEnabled = false;
      // Dropped buffered fires were never delivered: missed and final
      // tasks are still on disk — un-guard their ids so a later load
      // sees them again. Dropped catch-up stamps are memory-only; a
      // later enable re-detects the catch-up from disk.
      for (const pending of this.pendingFires) {
        if (pending.kind === 'missed') {
          for (const task of pending.tasks) {
            this.pendingRemoval.delete(durableTaskKey(task.id, task.sessionId));
          }
        } else if (pending.kind === 'final') {
          for (const job of pending.jobs) {
            this.pendingRemoval.delete(runtimeJobKey(job));
          }
        }
      }
      this.pendingFires.length = 0;
    }
  }

  /**
   * True while durable (file-backed) support is active — this session is
   * either firing durable tasks (owner) or probing to take over.
   */
  get durableActive(): boolean {
    return this.durableEnabled;
  }

  /**
   * True when the tick loop has — or may acquire — work: any in-memory
   * job, or durable mode active (the file watcher and lock takeover can
   * install fireable tasks at any time, even while the map is empty).
   */
  get hasPendingWork(): boolean {
    return this.jobs.size > 0 || this.wakeups.size > 0 || this.durableEnabled;
  }

  /**
   * Returns true if the scheduler is running.
   */
  get running(): boolean {
    return this.timer !== null;
  }

  /**
   * True once disable() has run. Distinct from `!running`: a fresh scheduler
   * is stopped but not disabled, and starts on first pending work. Used by
   * LoopWakeup to reject wakeups that would never fire (vs. ones that will
   * fire once the post-prompt hook starts the tick).
   */
  get disabled(): boolean {
    return this._disabled;
  }

  /**
   * Permanently disables the scheduler for this session: stops the tick and
   * marks it disabled so LoopWakeup rejects new wakeups. Only the token-limit
   * breaker calls this; cleared only by a new session (a fresh instance).
   */
  disable(): void {
    this._disabled = true;
    this.abortAllJobFires();
    this.stop();
  }

  /**
   * Stops the scheduler and waits for any in-flight durable persist and lock
   * release to settle.
   */
  async stopAndRelease(): Promise<void> {
    this.stop();
    const pending = this.pendingRelease ?? this.pendingPersist;
    await pending.catch(() => {});
  }

  /**
   * True while this scheduler currently holds the per-project durable lock
   * for unbound tasks.
   */
  get isLockOwner(): boolean {
    return this.isOwner;
  }

  /**
   * True while this workspace-mode scheduler holds the daemon-only lock
   * for session-bound tasks.
   */
  get isBoundLockOwner(): boolean {
    return this.isBoundOwner;
  }

  /**
   * Whether THIS session should fire a given durable job:
   *  - In `'workspace'` mode (serve-side scheduler), session-bound tasks are
   *    gated by the daemon-only bound lock (`isBoundOwner`), while unbound
   *    tasks share the per-project lock (`isOwner`) with TUI / headless runs.
   *  - In `'session'` mode (default), a session-bound task (`boundSessionId`
   *    set) fires only in its own session, independent of the per-project lock,
   *    and an unbound task fires only in the lock owner.
   */
  #shouldFireDurable(job: CronJob): boolean {
    if (this.durableOwnerMode === 'workspace') {
      return job.boundSessionId !== undefined
        ? this.isBoundOwner
        : this.isOwner;
    }
    if (job.boundSessionId !== undefined) {
      return job.boundSessionId === this.sessionId;
    }
    return this.isOwner;
  }

  /**
   * Manual tick — checks all jobs against the current time and fires those
   * that are due. Exported for testing.
   */
  tick(now?: Date): void {
    // Wakeups live in a separate map; check both or self-paced loops stop firing.
    if (this.jobs.size === 0 && this.wakeups.size === 0) return;
    const currentDate = now ?? new Date();
    const currentMs = currentDate.getTime();

    const firedAt = new Map<string, number>(); // durable recurring fires
    const firedRunIds = new Map<string, string>();
    const removedIds: string[] = []; // durable one-shot fires / expiries
    const removedOneShotSessionIds = new Map<string, string | null>();
    const deferredDurableFires: Array<{
      key: string;
      job: CronJob;
      prevLastFiredAt: number | undefined;
      stamp: number | undefined;
      runId: string | undefined;
      removedFromJobs: boolean;
      final: boolean;
    }> = [];
    // Gated recurring fires book their run when the gate settles, not here;
    // the tick persist only moves their stamp and the status summary, kept
    // with the command it describes.
    const gated = new Map<
      string,
      { gate: string; status: CronGateStatus | undefined }
    >();

    for (const job of this.jobs.values()) {
      // Durable jobs fire under one of two models (see #shouldFireDurable):
      // a session-bound task fires only in its own session; an unbound task
      // fires only in the per-project lock owner. Anything else is skipped so
      // a persisted job never fires uncoordinated in the wrong session.
      if (job.durable && !this.#shouldFireDurable(job)) continue;
      // A durable job this consumer can't run (e.g. a loop.md sentinel in a
      // headless run) is skipped BEFORE processJob stamps lastFiredAt — firing
      // it here would persist the stamp while the work is skipped downstream,
      // silently consuming the tick. Leave it for the owning session.
      if (job.durable && this.skipDurableFire?.(job)) {
        debugLogger.debug(
          `Skipping durable job ${job.id} (tick): consumer cannot run it`,
        );
        continue;
      }

      const prevLastFiredAt = job.lastFiredAt;
      const result = this.processJob(job, currentDate, currentMs);
      if (!job.durable || result === 'none') continue;

      const key = runtimeJobKey(job);
      const removedFromJobs = result === 'fired-final' || !job.recurring;
      if (this.confirmBeforeFire && this.projectRoot) {
        deferredDurableFires.push({
          key,
          job,
          prevLastFiredAt,
          stamp: job.lastFiredAt,
          runId: job.runId,
          removedFromJobs,
          final: result === 'fired-final',
        });
      }
      if (job.runId) firedRunIds.set(key, job.runId);
      if (removedFromJobs) {
        removedIds.push(key);
        if (
          !job.recurring &&
          (job.sessionMode === 'per_run' || this.confirmBeforeFire)
        ) {
          removedOneShotSessionIds.set(key, job.boundSessionId ?? null);
        }
      } else {
        firedAt.set(key, job.lastFiredAt!);
        if (job.gate) {
          gated.set(key, { gate: job.gate, status: job.gateStatus });
        }
      }
    }

    // Persist durable changes in one write so the lastFiredAt update and
    // the removals can't clobber each other's read-modify-write cycle.
    const projectRoot = this.projectRoot;
    if (projectRoot && (firedAt.size > 0 || removedIds.length > 0)) {
      const generation = this.durableGeneration;
      for (const id of removedIds) {
        this.pendingRemoval.add(id);
        this.armedDurableOneShots.delete(id);
      }
      const removed = new Set(removedIds);
      const deletionIds: string[] = [];
      const removedByFire = new Set<string>();
      const confirmedKeys = new Set<string>();
      const confirmedRemovedTasks = new Map<string, DurableCronTask>();
      let removalGenerations: ReadonlyMap<string, number> = new Map();
      let removalHistory: CronTaskDeletionHistory | undefined;
      // Guard the just-fired recurring ids against re-detection by a reload that
      // races this async write (removed one-shots are already covered by
      // pendingRemoval). Cleared when the write lands. Symmetric to the
      // catch-up persist — see firePersistPending.
      const guarded = [...firedAt.keys()];
      this.markFirePersistPending(guarded);
      const recordRemovalGenerations = () => {
        if (!removalHistory) return;
        for (const key of removedByFire) {
          const owner = removedOneShotSessionIds.get(key);
          const generation = removalGenerations.get(key);
          if (
            generation !== undefined &&
            this.consumedPerRunOneShots.has(key)
          ) {
            const observed = new Map([[key, generation]]);
            const snapshot = this.restorablePerRunOneShots.get(key);
            if (!snapshot) continue;
            const deletionId = cronTaskLegacyDeletionId(snapshot.task.id);
            observed.set(deletionId, removalGenerations.get(deletionId)!);
            if (owner) {
              const deletionId = cronTaskSessionDeletionId(owner);
              const sessionGeneration = removalGenerations.get(deletionId);
              if (sessionGeneration === undefined) continue;
              observed.set(deletionId, sessionGeneration);
            }
            this.consumedPerRunRemovalGenerations.set(key, {
              generations: observed,
              history: removalHistory,
            });
          }
        }
      };
      this.trackPersist(
        updateCronTasks(
          projectRoot,
          (tasks) => {
            confirmedKeys.clear();
            confirmedRemovedTasks.clear();
            removedByFire.clear();
            deletionIds.length = 0;
            if (
              this.confirmBeforeFire &&
              (generation !== this.durableGeneration || !this.onFire)
            ) {
              return tasks;
            }
            let changed = false;
            const next = tasks
              .filter((t) => {
                const key = durableTaskKey(t.id, t.sessionId);
                if (!removed.has(key)) return true;
                if (
                  this.confirmBeforeFire &&
                  (t.enabled === false || taskHasLegacyCondition(t))
                ) {
                  return true;
                }
                changed = true;
                removedByFire.add(key);
                confirmedKeys.add(key);
                confirmedRemovedTasks.set(key, t);
                deletionIds.push(...cronTaskAutoRemovalId(t));
                const snapshot = this.restorablePerRunOneShots.get(key);
                if (snapshot) {
                  snapshot.task = {
                    ...t,
                    lastFiredAt: snapshot.task.lastFiredAt,
                  };
                }
                return false;
              })
              // A recurring fire also appends a bounded run record. One-shots
              // were routed to removedIds above and filtered out here, so they
              // never accrue history — they're deleted the moment they fire.
              .map((t) => {
                const key = durableTaskKey(t.id, t.sessionId);
                const stamp = firedAt.get(key);
                // Never regress lastFiredAt: a concurrent writer (a manual
                // POST /run, or a catch-up persist) may have stamped a NEWER value
                // between this tick's read and write; overwriting it with the older
                // tick slot could re-open an already-covered slot. Mirrors the
                // catch-up persist's equality guard.
                if (stamp === undefined) return t;
                if (
                  this.confirmBeforeFire &&
                  (t.enabled === false ||
                    taskHasLegacyCondition(t) ||
                    (t.lastFiredAt ?? 0) >= stamp ||
                    currentMs <
                      coverageEnd(
                        t.prLink?.coveredUntil,
                        t.lastFiredAt ?? t.createdAt,
                      ))
                ) {
                  return t;
                }
                const gate = gated.get(key);
                if (gate) {
                  if ((t.lastFiredAt ?? 0) >= stamp) return t;
                  changed = true;
                  confirmedKeys.add(key);
                  // A PATCH may have replaced the command (and dropped its
                  // status) since this session loaded the job: the old
                  // command's summary must not come back onto the new one.
                  return {
                    ...t,
                    lastFiredAt: stamp,
                    ...(gate.status && t.gate === gate.gate
                      ? { gateStatus: gate.status }
                      : {}),
                  };
                }
                const runId = firedRunIds.get(key);
                const alreadyRecorded =
                  runId !== undefined &&
                  t.runs?.some(
                    (run) => run.at === stamp && run.runId === runId,
                  );
                if (alreadyRecorded) {
                  if ((t.lastFiredAt ?? 0) < stamp) {
                    changed = true;
                    return { ...t, lastFiredAt: stamp };
                  }
                  return t;
                }
                changed = true;
                confirmedKeys.add(key);
                const runSessionId = this.runSessionIdFor(t);
                return {
                  ...t,
                  // A newer manual stamp must not suppress this natural fire's
                  // history, and the history write must not regress that stamp.
                  lastFiredAt: Math.max(stamp, t.lastFiredAt ?? 0),
                  runs: appendCronRun(t.runs, {
                    at: stamp,
                    kind: 'scheduled',
                    runId,
                    // The owner session that ran this fire — links the run back
                    // to its transcript. Set whenever a durable fire persists.
                    ...(t.sessionMode !== 'per_run' && runSessionId
                      ? { sessionId: runSessionId }
                      : {}),
                  }),
                };
              });
            return changed ? next : tasks;
          },
          {
            deletionIds: () => deletionIds,
            observeDeletionIds: (tasks) => [
              ...removedIds,
              ...tasks.flatMap((task) => {
                const owner = removedOneShotSessionIds.get(
                  durableTaskKey(task.id, task.sessionId),
                );
                if (owner === undefined || (task.sessionId ?? null) !== owner) {
                  return [];
                }
                return [
                  cronTaskLegacyDeletionId(task.id),
                  durableTaskKey(task.id, owner),
                  ...(owner ? [cronTaskSessionDeletionId(owner)] : []),
                ];
              }),
            ],
            onDeletionGenerations: (generations, history) => {
              removalGenerations = generations;
              removalHistory = history;
            },
            ...(this.confirmBeforeFire
              ? {
                  assertCanCommit: () => {
                    if (generation !== this.durableGeneration || !this.onFire) {
                      throw new Error(
                        'CronScheduler stopped before tick commit',
                      );
                    }
                  },
                }
              : {}),
          },
        )
          .then(
            async () => {
              recordRemovalGenerations();
              if (this.confirmBeforeFire) {
                for (const {
                  key,
                  job,
                  stamp,
                  runId,
                  removedFromJobs,
                  final,
                } of deferredDurableFires) {
                  if (!confirmedKeys.has(key)) {
                    this.pendingRemoval.delete(key);
                    this.consumedPerRunOneShots.delete(key);
                    this.restorablePerRunOneShots.delete(key);
                    this.consumedPerRunRemovalGenerations.delete(key);
                    continue;
                  }
                  if (generation === this.durableGeneration && this.onFire) {
                    if (!removedFromJobs) {
                      const currentLive = this.jobs.get(key);
                      const deliveryJob: CronJob = {
                        ...(currentLive ?? job),
                        lastFiredAt: stamp,
                        runId,
                      };
                      this.fire(
                        deliveryJob,
                        this.onFire,
                        'scheduled',
                        true,
                        currentLive,
                      );
                    } else {
                      const deliveryJob: CronJob = {
                        ...job,
                        lastFiredAt: stamp,
                        runId,
                        ...(final
                          ? {
                              final: true,
                              finalTask: confirmedRemovedTasks.get(key),
                            }
                          : {}),
                      };
                      this.fire(deliveryJob, this.onFire, 'scheduled', true);
                    }
                  } else if (!job.recurring) {
                    const restored = await this.restoreConsumedOneShotNow(
                      projectRoot,
                      job.id,
                      job.boundSessionId ?? null,
                    ).catch((error) => {
                      debugLogger.warn(
                        `Failed to restore stop-raced one-shot ${job.id}:`,
                        error,
                      );
                      return false;
                    });
                    if (!restored) {
                      debugLogger.warn(
                        `Could not restore stop-raced one-shot ${job.id} (declined by deletion guard or task already changed)`,
                      );
                    }
                  } else if (final) {
                    const removedFinal = confirmedRemovedTasks.get(key);
                    if (removedFinal) {
                      await updateCronTasks(projectRoot, (tasks) => {
                        if (
                          tasks.some(
                            (t) => durableTaskKey(t.id, t.sessionId) === key,
                          )
                        ) {
                          return tasks;
                        }
                        return [
                          ...tasks,
                          {
                            ...removedFinal,
                            enabled: false,
                            runs: appendCronRun(removedFinal.runs, {
                              at: stamp ?? Date.now(),
                              kind: 'scheduled',
                              ...(runId ? { runId } : {}),
                              sessionDispatchFailed: true,
                            }),
                          },
                        ];
                      }).catch(() => {});
                    }
                  } else if (stamp !== undefined) {
                    await this.annotateRunSessionNow(
                      projectRoot,
                      job.id,
                      stamp,
                      { dispatchFailed: true },
                      job.boundSessionId ?? null,
                      runId,
                    ).catch(() => {});
                  }
                }
              }
            },
            (error) => {
              recordRemovalGenerations();
              if (this.confirmBeforeFire) {
                const stillActive = generation === this.durableGeneration;
                for (const {
                  key,
                  job,
                  prevLastFiredAt,
                  stamp,
                  runId,
                  removedFromJobs,
                } of deferredDurableFires) {
                  this.pendingRemoval.delete(key);
                  this.consumedPerRunOneShots.delete(key);
                  this.consumedPerRunRemovalGenerations.delete(key);
                  if (!stillActive) {
                    this.restorablePerRunOneShots.delete(key);
                    continue;
                  }
                  const live = this.jobs.get(key);
                  const target = live ?? job;
                  if (stamp === undefined || target.lastFiredAt === stamp) {
                    target.lastFiredAt = prevLastFiredAt;
                  }
                  if (
                    live &&
                    live !== job &&
                    (stamp === undefined || job.lastFiredAt === stamp)
                  ) {
                    job.lastFiredAt = prevLastFiredAt;
                  }
                  if (runId !== undefined && target.runId === runId) {
                    target.runId = undefined;
                  }
                  if (!target.recurring) {
                    const snapshot = this.restorablePerRunOneShots.get(key);
                    if (snapshot) {
                      snapshot.task.lastFiredAt = prevLastFiredAt ?? null;
                    }
                  } else {
                    this.restorablePerRunOneShots.delete(key);
                  }
                  if (removedFromJobs && !live) {
                    this.jobs.set(key, job);
                    if (!job.recurring && this.#shouldFireDurable(job)) {
                      this.armedDurableOneShots.add(key);
                    }
                  }
                }
              }
              throw error;
            },
          )
          .finally(() => {
            this.clearFirePersistPending(guarded);
          }),
      );
    }

    // Fire due wakeups (second-resolution, one-shot). Delivered through the
    // same onFire channel as cron jobs so interactive, headless, and ACP
    // consumers handle them identically, then removed immediately.
    for (const wakeup of this.wakeups.values()) {
      if (wakeup.fireAtMs > currentMs) continue;
      this.wakeups.delete(wakeup.id);
      debugLogger.debug(`Firing wakeup ${wakeup.id}`);
      if (this.onFire) this.onFire(wakeupToJob(wakeup));
    }
  }

  /**
   * Processes a single job. Returns 'fired' if the job fired,
   * 'fired-final' if it fired one last time and was removed (aged out),
   * and 'none' otherwise.
   */
  private processJob(
    job: CronJob,
    currentDate: Date,
    currentMs: number,
  ): 'fired' | 'fired-final' | 'none' {
    const windowMinutes = cronJitterWindowMinutes(job.jitterMs);

    const nowMinuteStart = new Date(currentDate);
    nowMinuteStart.setSeconds(0, 0);
    const nowMinuteMs = nowMinuteStart.getTime();

    let matchedMinuteMs: number | null = null;

    for (let offset = -windowMinutes; offset <= windowMinutes; offset++) {
      const candidateMs = nowMinuteMs + offset * 60_000;
      const candidateDate = new Date(candidateMs);
      if (!matches(job.cronExpr, candidateDate)) continue;

      const fireTimeMs = candidateMs + job.jitterMs;
      if (currentMs >= fireTimeMs) {
        if (matchedMinuteMs === null || candidateMs > matchedMinuteMs) {
          matchedMinuteMs = candidateMs;
        }
      }
    }

    if (matchedMinuteMs === null) return 'none';

    // >= rather than ===: a catch-up fire stamps the current minute,
    // which can sit after an already-matched older slot — slots at or
    // before the stamp must never (re-)fire.
    if (job.lastFiredAt !== undefined && job.lastFiredAt >= matchedMinuteMs) {
      return 'none';
    }

    if (
      currentMs <
      coverageEnd(job.coveredUntil, job.lastFiredAt ?? job.createdAt)
    ) {
      return 'none';
    }
    // A covered patrol can match the preceding jittered slot at the 15-minute cap.
    job.lastFiredAt =
      job.coveredUntil !== undefined && currentMs < job.coveredUntil
        ? currentMs
        : matchedMinuteMs;

    // The previous gate run has not settled: it covers this slot. Consuming
    // the slot (stamped above) rather than deferring it keeps a slow probe
    // from firing twice in a row the moment it returns.
    if (job.gate && this.gatesInFlight.has(runtimeJobKey(job))) {
      debugLogger.debug(`gate for ${job.id} still running; slot consumed`);
      return 'none';
    }

    // Expiry is evaluated at fire time (claw-code parity): an aged
    // recurring job fires one final time, then is deleted. A hard cliff
    // at expiresAt would silently swallow the job's pending window —
    // and contradict the cron_create description, which promises the
    // final fire.
    const expired = job.recurring && currentMs >= job.expiresAt;

    if (!job.recurring || expired) {
      const key = runtimeJobKey(job);
      this.jobs.delete(key);
      // Natural completion (one-shot or final expired fire) — release any
      // prior cancellation controller without aborting already-queued fires.
      this.jobCancelControllers.delete(key);
    }

    if (
      !job.recurring &&
      job.durable &&
      (job.sessionMode === 'per_run' || this.confirmBeforeFire)
    ) {
      const key = runtimeJobKey(job);
      this.consumedPerRunOneShots.add(key);
      const snapshot = this.restorablePerRunOneShots.get(key);
      if (snapshot) {
        snapshot.task = { ...snapshot.task, lastFiredAt: matchedMinuteMs };
      }
    }

    if (this.confirmBeforeFire && job.durable && this.projectRoot) {
      const key = runtimeJobKey(job);
      job.runId = generateId();
      const restorable = this.restorablePerRunOneShots.get(key);
      if (restorable) restorable.runId = job.runId;
    } else if (this.onFire) {
      this.fire(job, this.onFire);
    }

    return expired ? 'fired-final' : 'fired';
  }

  /**
   * Returns a human-readable summary of active session-only jobs for
   * display on session exit. Durable jobs are not included since they
   * persist. Returns null if there are no session-only jobs.
   */
  getExitSummary(): string | null {
    const sessionJobs = [...this.jobs.values()].filter((job) => !job.durable);
    const wakeups = [...this.wakeups.values()];
    if (sessionJobs.length === 0 && wakeups.length === 0) return null;

    const count = sessionJobs.length + wakeups.length;
    const lines = [
      `Session ending. ${count} active loop${count === 1 ? '' : 's'} cancelled:`,
    ];
    for (const job of sessionJobs) {
      const schedule = humanReadableCron(job.cronExpr);
      lines.push(`  - [${job.id}] ${schedule}: ${truncatePrompt(job.prompt)}`);
    }
    for (const wakeup of wakeups) {
      lines.push(
        `  - [${wakeup.id}] wakeup at ${new Date(
          wakeup.fireAtMs,
        ).toISOString()}: ${truncatePrompt(wakeup.prompt)}`,
      );
    }
    return lines.join('\n');
  }

  /**
   * Clears all jobs and stops the scheduler.
   */
  destroy(): void {
    this.abortAllJobFires();
    this.stop();
    this.jobs.clear();
    this.wakeups.clear();
    this.wakeupChainStartedAt = null;
    this.pendingRemoval.clear();
    this.pendingAdd.clear();
  }
}

/**
 * Wraps missed one-shot prompts in a single confirmation notice for the
 * model (mirrors claw-code's buildMissedTaskNotification, including the
 * batching). The task file is project-controlled, so a prompt read from
 * it must not execute without the user confirming — delivering it raw
 * would bypass the approval gate cron_create runs at scheduling time.
 */
export function buildMissedCronNotification(missed: DurableCronTask[]): string {
  const plural = missed.length > 1;
  const header =
    `The following one-shot scheduled task${plural ? 's were' : ' was'} missed while Qwen Code was not running. ` +
    `${plural ? 'They have' : 'It has'} been removed from ${CRON_TASKS_DISPLAY_PATH} and will not fire again.\n\n` +
    `Do NOT execute ${plural ? 'these prompts' : 'this prompt'} yet. ` +
    `First ask the user whether to run ${plural ? 'each one' : 'it'} now ` +
    `(use the ${ToolNames.ASK_USER_QUESTION} tool if available). ` +
    'Only execute if the user confirms.';

  const blocks = missed.map((task) => {
    const meta = `[${humanReadableCron(task.cron)}, created ${new Date(task.createdAt).toLocaleString()}]`;
    // Use a fence one longer than any backtick run in the prompt so a
    // prompt containing ``` cannot close the fence early and un-wrap the
    // trailing text (CommonMark fence-matching rule).
    const longestRun = (task.prompt.match(/`+/g) ?? []).reduce(
      (max, run) => Math.max(max, run.length),
      0,
    );
    const fence = '`'.repeat(Math.max(3, longestRun + 1));
    return `${meta}\n${fence}\n${task.prompt}\n${fence}`;
  });

  return `${header}\n\n${blocks.join('\n\n')}`;
}

function hasParseableCron(task: DurableCronTask): boolean {
  try {
    parseCron(task.cron);
    return true;
  } catch {
    return false;
  }
}

function durableTaskToJob(
  task: DurableCronTask,
  recurringMaxAgeMs: number,
  existing?: CronJob,
): CronJob {
  // Jitter is deterministic per (id, cron, recurring) but costly to
  // compute for sparse crons — carry it forward across reloads.
  const jitterMs =
    existing &&
    existing.cronExpr === task.cron &&
    existing.recurring === task.recurring
      ? existing.jitterMs
      : computeJitter(task.id, task.cron, task.recurring);
  const gateStatus = gateStatusAfterReload(task, existing);
  return {
    id: task.id,
    cronExpr: task.cron,
    prompt: task.prompt,
    recurring: task.recurring,
    createdAt: task.createdAt,
    expiresAt: task.recurring ? task.createdAt + recurringMaxAgeMs : Infinity,
    lastFiredAt: task.lastFiredAt ?? undefined,
    jitterMs,
    durable: true,
    ...(task.sessionId ? { boundSessionId: task.sessionId } : {}),
    ...(task.sessionMode ? { sessionMode: task.sessionMode } : {}),
    ...(task.modelServiceId ? { modelServiceId: task.modelServiceId } : {}),
    ...(task.groupId ? { groupId: task.groupId } : {}),
    ...(task.name ? { name: task.name } : {}),
    ...(task.delivery && task.sessionId ? { delivery: task.delivery } : {}),
    ...(task.deliveries && task.sessionId
      ? { deliveries: task.deliveries }
      : {}),
    ...(task.prLink?.coveredUntil
      ? { coveredUntil: task.prLink.coveredUntil }
      : {}),
    ...(task.gate ? { gate: task.gate } : {}),
    // The in-memory summary may be newer than the file's: a quiet settle
    // (other than one ending a failure streak) is persisted only with the
    // next tick, and a reload can land in between.
    ...(gateStatus ? { gateStatus } : {}),
    ...(existing?.gateApproved && existing.gate === task.gate
      ? { gateApproved: true }
      : {}),
  };
}

function gateStatusAfterReload(
  task: DurableCronTask,
  existing?: CronJob,
): CronGateStatus | undefined {
  const fromFile = task.gateStatus;
  // A summary of another command says nothing about this one: a replaced
  // gate starts its own failure streak, so its first failure is reported.
  const inMemory =
    existing && existing.gate === task.gate ? existing.gateStatus : undefined;
  if (!inMemory) return fromFile;
  if (!fromFile || inMemory.lastAt >= fromFile.lastAt) return inMemory;
  return fromFile;
}

function jobToDurableTask(job: CronJob): DurableCronTask {
  return withTaskGate(
    {
      id: job.id,
      cron: job.cronExpr,
      prompt: job.prompt,
      recurring: job.recurring,
      createdAt: job.createdAt,
      lastFiredAt: job.lastFiredAt ?? null,
      ...(job.boundSessionId ? { sessionId: job.boundSessionId } : {}),
      ...(job.sessionMode ? { sessionMode: job.sessionMode } : {}),
      ...(job.name ? { name: job.name } : {}),
      ...(job.delivery ? { delivery: job.delivery } : {}),
      ...(job.deliveries ? { deliveries: job.deliveries } : {}),
      ...(job.gateStatus ? { gateStatus: job.gateStatus } : {}),
    },
    job.gate,
  );
}

/**
 * Computes the next fire time for a cron expression after `afterMs`,
 * accounting for jitter. Returns null if no match in the next year.
 */
function computeNextFireMs(
  cronExpr: string,
  afterMs: number,
  jitterMs: number,
  resumeAt = -Infinity,
): number | null {
  try {
    // At lease expiry, processJob can still fire a slot in its jitter window.
    const earliestSlot =
      Math.floor(resumeAt / 60_000) * 60_000 -
      cronJitterWindowMinutes(jitterMs) * 60_000;
    const afterDate = new Date(Math.max(afterMs, earliestSlot - 1));
    const next = nextFireTime(cronExpr, afterDate);
    return Math.max(resumeAt, next.getTime() + jitterMs);
  } catch {
    return null;
  }
}

/**
 * The effective next fire time (epoch ms) the tick will ACTUALLY produce for a
 * durable task — the same authority the scheduler's catch-up detection uses —
 * so a UI countdown lines up with the real fire instead of the bare cron
 * boundary. The tick fires a boundary slot at `slot + jitterMs` (see
 * {@link processJob}); bare `nextFireTime` omits that jitter and would read up
 * to the jitter window (≤15 min for recurring) early. Anchored on the last fire
 * (recurring) / creation (one-shot), not on `now`, so a slot pending only its
 * jitter isn't skipped to the following period. Returns null when the cron
 * can't be projected. Callers should treat a disabled task as "no next fire".
 */
// Memoize the (expensive, up to three minute-stepping cron scans) computation:
// deterministic per (id, cron, recurring, anchor, resumeAt), and the route recomputes it
// per task on every GET/POST/PATCH/run response. A sparse cron (yearly, leap-day)
// costs hundreds of ms per scan, so an un-memoized 50-task list could stall the
// event loop for seconds. Re-key on fires, schedule edits and coverage changes.
const nextDurableFireCache = new Map<string, number | null>();
const NEXT_DURABLE_FIRE_CACHE_MAX = 512;

export function nextDurableFireMs(
  task: Pick<
    DurableCronTask,
    'id' | 'cron' | 'recurring' | 'lastFiredAt' | 'createdAt' | 'prLink'
  >,
): number | null {
  const anchor = task.recurring
    ? (task.lastFiredAt ?? task.createdAt)
    : task.createdAt;
  const resumeAt = coverageEnd(task.prLink?.coveredUntil, anchor);
  const key = `${task.id}\x00${task.cron}\x00${task.recurring ? 1 : 0}\x00${anchor}\x00${resumeAt}`;
  const cached = nextDurableFireCache.get(key);
  if (cached !== undefined) return cached;
  const jitter = computeJitter(task.id, task.cron, task.recurring);
  const result = computeNextFireMs(task.cron, anchor, jitter, resumeAt);
  // Clear wholesale on overflow (re-warms on the next request) rather than track
  // LRU — the working set is the current task list, well under the cap.
  if (nextDurableFireCache.size >= NEXT_DURABLE_FIRE_CACHE_MAX) {
    nextDurableFireCache.clear();
  }
  nextDurableFireCache.set(key, result);
  return result;
}

/**
 * Next effective fire time (epoch ms) for an in-memory {@link CronJob}
 * (including `@wakeup` one-shots, which carry an exact `fireAtMs`).
 */
export function nextCronJobFireMs(
  job: Pick<
    CronJob,
    | 'id'
    | 'cronExpr'
    | 'recurring'
    | 'createdAt'
    | 'lastFiredAt'
    | 'jitterMs'
    | 'fireAtMs'
    | 'coveredUntil'
  >,
): number | null {
  if (job.fireAtMs !== undefined) {
    return Number.isFinite(job.fireAtMs) ? job.fireAtMs : null;
  }
  const anchor = job.recurring
    ? (job.lastFiredAt ?? job.createdAt)
    : job.createdAt;
  const resumeAt = coverageEnd(job.coveredUntil, anchor);
  const key = `${job.id}\x00${job.cronExpr}\x00${job.recurring ? 1 : 0}\x00${anchor}\x00${resumeAt}\x00${job.jitterMs}`;
  const cached = nextDurableFireCache.get(key);
  if (cached !== undefined) return cached;
  const result = computeNextFireMs(
    job.cronExpr,
    anchor,
    job.jitterMs,
    resumeAt,
  );
  if (nextDurableFireCache.size >= NEXT_DURABLE_FIRE_CACHE_MAX) {
    nextDurableFireCache.clear();
  }
  nextDurableFireCache.set(key, result);
  return result;
}
