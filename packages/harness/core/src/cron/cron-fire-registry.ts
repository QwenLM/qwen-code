/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * One session's parked fires and prompt-cache clock.
 *
 * Design: `docs/design/scheduled-task-telemetry.md` §4.3, §5.3 and §7.1.
 *
 * Both pieces of state used to be module-level slots in
 * `telemetry/cron-run-tracker.ts`, which was correct while a process hosted one
 * session and wrong the moment it hosted several:
 *
 * - **Fire registry.** A trigger only enqueues a prompt; the run happens later
 *   in the agent loop. Threading a fire id through `QueuedCommand` would mean
 *   editing the TUI, headless and ACP dispatch paths separately, and any one of
 *   them left unedited is a silently missing event — so the fire is parked
 *   instead, and the agent loop claims it by recognising the prompt prefix that
 *   `cronManager.ts` stamps on every scheduled prompt. Parked process-wide,
 *   claiming splices from the front, so session B's turn takes the fire session
 *   A parked: every scheduled-task row can be attributed to the wrong session
 *   with nothing to show it, and `cron_batch_size` — the divisor every credit
 *   aggregation uses — is inflated on one run and missing from the other.
 * - **Request clock.** The prompt cache lives in the provider keyed by prefix,
 *   and each session has its own prefix. One process-wide clock therefore
 *   conflates N independent caches, and `cron_ms_since_last_request` degrades
 *   into "how long since anybody asked".
 *
 * `CronManager` holds one instance, so both are session-scoped by construction
 * and are released with its `Config` — no eviction hook, and no session key
 * that a future caller can forget to pass.
 *
 * What deliberately stays process-level lives in `cron-run-tracker.ts`: the
 * presence clocks (a person at a keyboard is not a property of a session) and
 * the per-task fire counter (keyed by task id, which is unique).
 */

import type { CronTaskMetadata, CronTaskTriggerFields } from './cron-event.js';

/**
 * Prefix `cronManager.ts` stamps on every fired prompt via `withTimestamp()`.
 * The only producer of this string in the repo, which is what makes it usable as
 * a correlation key. Monitor notifications use `<task-notification>` tags and
 * cannot collide.
 */
const SCHEDULED_PROMPT_MARKER = '[Running scheduled task (';

/**
 * A fire whose prompt reached the queue but was never dequeued — the user
 * cleared the queue, or the process is shutting down — waits here forever.
 * Both bounds exist so a stale fire is dropped rather than misattributed to an
 * unrelated run hours later.
 */
const PENDING_FIRE_LIMIT = 32;
const PENDING_FIRE_TTL_MS = 2 * 60 * 60 * 1000;

export interface PendingCronFire {
  meta: CronTaskMetadata;
  fire: CronTaskTriggerFields;
  registeredAt: number;
}

/** The prompt-cache fields a fire row carries. Empty before the first request. */
export interface LastRequestGap {
  cron_ms_since_last_request?: number;
  cron_last_request_was_scheduled?: boolean;
}

/**
 * What a scheduler needs from the registry of the session that owns it: read
 * the cache clock while building a fire row, then park the fire.
 *
 * Narrower than `CronFireRegistry` on purpose. Claiming fires and stamping the
 * request clock both belong to the agent loop, and a scheduler that could reach
 * them would be able to consume a turn it did not run.
 */
export interface CronFireSink {
  getLastRequestGap(now: number): LastRequestGap;
  registerFire(meta: CronTaskMetadata, fire: CronTaskTriggerFields): void;
}

export class CronFireRegistry implements CronFireSink {
  private readonly pendingFires: PendingCronFire[] = [];

  /**
   * When this session last asked the model anything, and whether it was a
   * scheduled ask.
   *
   * Separate from the presence clock in `cron-run-tracker.ts` on purpose. A
   * scheduled fire is a request but not a person, so the two answer different
   * questions: this one is about the prompt cache, that one is about presence.
   * Conflating them is what made the presence gate wrong in the first place —
   * measuring requests would let a task that fires every five minutes report
   * itself as continuous user activity.
   */
  private lastRequestAt: number | undefined;
  private lastRequestWasScheduled = false;

  /** Parks a fire until the agent loop runs the prompt it enqueued. */
  registerFire(meta: CronTaskMetadata, fire: CronTaskTriggerFields): void {
    const now = Date.now();
    this.pruneExpiredFires(now);
    this.pendingFires.push({ meta, fire, registeredAt: now });
    while (this.pendingFires.length > PENDING_FIRE_LIMIT) {
      this.pendingFires.shift();
    }
  }

  /**
   * Claims the fires that `promptText` actually carries.
   *
   * A scheduler tick can fire several tasks at once, and the queue processor
   * drains every same-mode notification and joins them with
   * `prompts.join('\n')` — so N fires genuinely map to one turn, and the caller
   * reports one row per claimed fire with `cron_batch_size = N`.
   *
   * The count is bounded by how many scheduled-task markers the prompt contains
   * rather than by how many fires happen to be parked. A fire registered after
   * the queue drained would otherwise be swept into this turn and then be
   * missing from its own, inflating one run's batch size and losing the other
   * run entirely. Claims from the front to match the queue's FIFO drain order,
   * which is safe now that the queue it mirrors belongs to the same session.
   */
  claimPendingFires(promptText: string): PendingCronFire[] {
    if (this.pendingFires.length === 0) return [];
    const carried = this.countScheduledMarkers(promptText);
    if (carried === 0) return [];
    this.pruneExpiredFires(Date.now());
    return this.pendingFires.splice(
      0,
      Math.min(carried, this.pendingFires.length),
    );
  }

  /** Fires parked and not yet claimed. Exists so tests can assert on the cap. */
  pendingFireCount(): number {
    return this.pendingFires.length;
  }

  /**
   * Records that a model request just went out.
   *
   * `scheduled` is what the caller already knows from having claimed a pending
   * fire, rather than something re-derived here.
   */
  markModelRequest(scheduled: boolean, now: number = Date.now()): void {
    this.lastRequestAt = now;
    this.lastRequestWasScheduled = scheduled;
  }

  /**
   * The gap this session's prompt cache saw, and where the previous request came
   * from.
   *
   * Returns an empty object before the session's first request, so a caller can
   * spread it and get no keys rather than explicit nulls.
   */
  getLastRequestGap(now: number = Date.now()): LastRequestGap {
    if (this.lastRequestAt === undefined) return {};
    return {
      cron_ms_since_last_request: Math.max(0, now - this.lastRequestAt),
      cron_last_request_was_scheduled: this.lastRequestWasScheduled,
    };
  }

  /** Number of scheduled-task prompts merged into this text. */
  private countScheduledMarkers(promptText: string): number {
    let count = 0;
    let at = promptText.indexOf(SCHEDULED_PROMPT_MARKER);
    while (at !== -1) {
      count++;
      at = promptText.indexOf(SCHEDULED_PROMPT_MARKER, at + 1);
    }
    return count;
  }

  private pruneExpiredFires(now: number): void {
    for (let i = this.pendingFires.length - 1; i >= 0; i--) {
      if (now - this.pendingFires[i].registeredAt > PENDING_FIRE_TTL_MS) {
        this.pendingFires.splice(i, 1);
      }
    }
  }
}
