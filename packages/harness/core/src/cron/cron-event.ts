/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Scheduled-task telemetry reporter.
 *
 * Design: `docs/design/scheduled-task-telemetry.md`. One event —
 * `qwen_cron_task_lifecycle` — covers the whole lifecycle, with `cron_stage`
 * saying which point in it a row describes: created, triggered or executed.
 *
 * One event rather than three because the three points share the same task
 * metadata block and the same aggregation key. With three event names every
 * cross-stage question needed a UNION or a self-join over `event_name`; with one
 * name and a stage column, "how many tasks were created / fired / ran" is a
 * single GROUP BY, and per-task rollups group on `workdir + cron_task_id`
 * without touching `event_name` at all.
 *
 * Each stage reports the session performing that action. A durable task
 * can be executed or removed by a different session than its creator.
 *
 * Task prompt text never leaves the process; only its length bucket and its
 * loop sentinel do.
 */

/** Scheduled-task form. `dynamic_wakeup` has no cron expression. */
export type CronTaskKind =
  | 'interval_recurring'
  | 'interval_once'
  | 'dynamic_wakeup';

/**
 * How the task was created. `/loop` fixed mode asks the model to call
 * CronCreate, so the two are indistinguishable from the call stack — see
 * `cron-run-tracker.ts` for the explicit origin marker that separates them.
 */
export type CronCreateSource = 'loop_command' | 'agent_tool' | 'unknown';

/** Where the task lives. `session` tasks die with the process. */
export type CronPersistence = 'file' | 'session';

/** Whether a dynamic wakeup delay was pushed to a runtime bound. */
export type WakeupClampDirection = 'none' | 'floor' | 'ceiling';

/**
 * The metadata block every stage carries. Field names and meanings are identical
 * across stages, so a query can group on them without filtering `cron_stage`
 * first.
 */
export interface CronTaskMetadata {
  /**
   * Aggregation key, paired with `workdir`: the id is only unique within a
   * workspace. Absent in exactly one case — a creation rejected before an id was
   * minted — so per-task rollups should filter `cron_create_result = 'accepted'`
   * or simply require the id to be non-null.
   */
  cron_task_id?: string;
  cron_task_kind: CronTaskKind;
  cron_create_source: CronCreateSource;
  cron_persistence: CronPersistence;
  /** Configured lifespan in days, -1 for permanent. Absent for one-shots. */
  cron_ttl_days?: number;
  /** Absent for dynamic wakeups. */
  cron_expression?: string;
  cron_interval_class: string;
  cron_interval_seconds?: number;
  cron_prompt_sentinel: string;
  prompt_length_bucket: string;
  workdir?: string;
}

/**
 * Facts a fire records. Present on `triggered` and carried through to
 * `executed` so a run row is readable without joining back to its trigger.
 */
export interface CronTaskTriggerFields {
  cron_fire_id: string;
  /**
   * One-based fire index within this session. Restarts at 1 with every session,
   * so it is not a lifetime count — use `cron_fire_total` for that.
   */
  cron_fire_seq: number;
  /**
   * Lifetime fire count across restarts, read from the task's persisted counter.
   * Equal to `cron_fire_seq` for session tasks and dynamic wakeups, which cannot
   * outlive their process.
   */
  cron_fire_total: number;
  cron_lifetime_hours: number;
  /** Absent when this session has never seen a user-initiated prompt. */
  cron_user_idle_duration_ms?: number;
  /**
   * Milliseconds since the last model request in this process, of any origin.
   *
   * The gap the prompt cache actually experiences, which the configured interval
   * does not describe: breakpoints are re-written on every request, so the prefix
   * lives on as long as anything keeps asking. Absent before the first request.
   */
  cron_ms_since_last_request?: number;
  /**
   * Whether that preceding request came from a scheduled fire rather than a
   * person. Absent together with the gap.
   */
  cron_last_request_was_scheduled?: boolean;
  /**
   * Actual fire time minus intended fire time. Negative when a one-shot took its
   * early-fire lead. Carried through to `executed` so a run row answers timing
   * questions without joining back to its trigger.
   */
  cron_fire_drift_latency_ms?: number;
  /** Dynamic wakeups only. Delay that actually took effect for this fire. */
  wakeup_delay_duration_ms?: number;
  /** Dynamic wakeups only. Whether the model's delay hit a runtime bound. */
  wakeup_clamp_direction?: WakeupClampDirection;
}

/**
 * Reports one point of one scheduled task's lifecycle.
 *
 * Best-effort by contract: scheduling and running a task must never fail
 * because observability did.
 */
