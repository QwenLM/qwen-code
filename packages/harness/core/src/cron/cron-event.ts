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
 * `session_id` is filled when the event is emitted, and the client version
 * rides on the OTel resource as `service.version` — so neither appears in
 * these params.
 *
 * Task prompt text never leaves the process; only its length bucket and its
 * loop sentinel do.
 */

/**
 * Which point of the task lifecycle a row describes.
 *
 * `triggered` means the prompt reached the message queue, not that it ran.
 * The gap between `triggered` and `executed` counts is queue-side loss.
 *
 * `deleted` closes the task out. It cannot be emitted for a session task that
 * died with its process, so a task's absence of a `deleted` row is not evidence
 * that it is still alive — see `cron_delete_reason`.
 */
export type CronStage = 'created' | 'triggered' | 'executed' | 'deleted';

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

export type CronRejectReason =
  | 'syntax_invalid'
  | 'unreachable'
  | 'quota_exceeded';

/**
 * Why a task left the store.
 *
 * `user_removed` is the only one that carries product signal: the user built a
 * task and then took it away. The other three are the designed lifecycle.
 *
 * A session task that died with its process is deliberately absent from this
 * list. Nothing runs at that moment to report it, so there is no honest value
 * to send — filter on `cron_persistence = 'session'` instead of expecting a row.
 */
export type CronDeleteReason =
  | 'user_removed'
  | 'one_shot_completed'
  | 'aged_out'
  | 'missed_expired'
  // Spent its turn or credit allowance. Kept apart from 'aged_out' because the
  // two answer different questions: one task ran out of time, the other ran out
  // of budget, and a rollup that merges them can distinguish neither.
  | 'budget_exhausted';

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

/** Stage-specific fields for a creation attempt. */
export interface CronCreatedFields {
  cron_stage: 'created';
  cron_create_result: 'accepted' | 'rejected';
  cron_reject_reason?: CronRejectReason;
  cron_task_total?: number;
  tool_name?: string;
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
 * `triggered` adds nothing of its own: every field it can report is in the shared
 * trigger block, so `executed` is a strict superset. A trigger row therefore
 * exists for exactly one reason — a trigger with no matching `executed` row is
 * queue-side loss, and that is only visible if the trigger was recorded.
 */
export interface CronTriggeredFields extends CronTaskTriggerFields {
  cron_stage: 'triggered';
}

export interface CronExecutedFields extends CronTaskTriggerFields {
  cron_stage: 'executed';
  /** The agent task this fire turned into. */
  task_id: string;
  prompt_id?: string;
  /** Fires merged into this one turn. Divide credits by it before summing. */
  cron_batch_size: number;
  duration_ms: number;
  loop_iteration_count: number;
  model_request_count: number;
  business_state_final: 'complete' | 'error' | 'abort';
  model?: string;
  total_credits?: number;
  total_original_credits?: number;
  /** First model request of the run only — a later request always hits. */
  cron_first_request_cache_hit?: boolean;
  cron_first_request_cache_read_tokens?: number;
  total_input_tokens?: number;
  total_output_tokens?: number;
  total_cache_read_tokens?: number;
  total_cache_write_tokens?: number;
}

/**
 * Stage-specific fields for a task leaving the store.
 *
 * Carries no fire correlation — a delete is not a fire — but does carry
 * `cron_lifetime_hours`, whose meaning is unchanged here: hours from `createdAt`
 * to this event. On a delete row that is the task's closed-out total lifespan,
 * which is the only way to measure how long tasks actually last.
 */
export interface CronDeletedFields {
  cron_stage: 'deleted';
  cron_delete_reason: CronDeleteReason;
  cron_lifetime_hours: number;
  /** Fires the task accumulated before it went away. */
  cron_fire_total?: number;
  /** Task total left in the workspace after the removal. */
  cron_task_total?: number;
}

/**
 * Discriminated on `cron_stage`: the stage decides which extra fields are legal,
 * so a run's cost cannot be attached to a creation row by accident.
 */
export type CronTaskLifecycleReportParams = CronTaskMetadata &
  (
    | CronCreatedFields
    | CronTriggeredFields
    | CronExecutedFields
    | CronDeletedFields
  );

/**
 * Fields that ride in `cron_detail_json` instead of getting a column, with the
 * short key each becomes. Short because this object rides every scheduled-task
 * event, and following the same convention as `permission_stages_json`.
 *
 * The split is by one criterion only: a JSON payload cannot enter a StarRocks
 * materialized view (Paimon's JNI reader caps single-row size), so a field in
 * here is still queryable via `get_json_string` but costs an external-table
 * scan. Everything the two dashboards group or aggregate by stays a column;
 * everything that is per-task drill-down folds in here.
 */
const CRON_DETAIL_KEYS = {
  // Both axes stay readable through cron_task_form.
  cron_task_kind: 'kind',
  cron_persistence: 'persist',
  // Derivable at query time: 'dynamic' from cron_task_form, 'custom' from a
  // missing cron_interval_seconds, the rest by magnitude.
  cron_interval_class: 'iclass',
  // Cardinality too high to be a dimension; troubleshooting only.
  cron_expression: 'expr',
  cron_create_result: 'create_result',
  cron_reject_reason: 'reject',
  cron_task_total: 'task_total',
  // Per-session index; cron_fire_total is the lifetime figure and both are
  // per-task questions rather than board series.
  cron_fire_seq: 'seq',
  cron_fire_total: 'fire_total',
  cron_lifetime_hours: 'life_h',
  cron_fire_drift_latency_ms: 'drift_ms',
  // The boolean hit is the metric; the token count is the explanation.
  cron_first_request_cache_read_tokens: 'cache_read',
  // What the prompt cache actually sees, which the configured interval does not
  // describe. Breakpoints are re-written on every request, so the prefix survives
  // as long as *something* keeps asking — a turn averages four requests, and other
  // tasks share the session. Crossed with the hit flag, the cliff in hit rate lands
  // on the real cache TTL instead of an assumed one.
  cron_ms_since_last_request: 'req_gap_ms',
  // Whether that preceding request was itself a scheduled fire. A loop that keeps
  // its own cache warm is a different story from one warmed by a person working in
  // the same session, and the gap alone cannot tell them apart.
  cron_last_request_was_scheduled: 'req_was_cron',
  cron_delete_reason: 'del_reason',
  wakeup_delay_duration_ms: 'wk_delay_ms',
  wakeup_clamp_direction: 'wk_clamp',
} as const satisfies Record<string, string>;

/**
 * Collapses task form and persistence into one dimension.
 *
 * Their cross product has five real values, not six: a dynamic wakeup only ever
 * lives in the session. One column answers both the board's "task form"
 * dimension and the durable-vs-session split, and either axis is recoverable by
 * matching the prefix or the suffix.
 */
function cronTaskForm(
  kind: CronTaskKind,
  persistence: CronPersistence,
): string {
  if (kind === 'dynamic_wakeup') return 'wakeup';
  const cadence = kind === 'interval_once' ? 'once' : 'recurring';
  return `${cadence}_${persistence}`;
}

/**
 * Splits the reported params into columns plus one JSON payload.
 *
 * Call sites keep passing the full named field set: the projection lives here so
 * that which field is a column and which is a JSON key is one decision in one
 * place, not four call sites that have to agree.
 *
 * Undefined is dropped rather than sent as null, on both sides. A dynamic wakeup
 * has no cron expression and a headless run has no last-seen user moment, and
 * neither should pay bytes to say so.
 */
function projectCronEvent(
  params: CronTaskLifecycleReportParams,
): Record<string, unknown> {
  const columns: Record<string, unknown> = {};
  const detail: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(params)) {
    if (value === undefined) continue;
    const shortKey = (CRON_DETAIL_KEYS as Record<string, string | undefined>)[
      key
    ];
    if (shortKey === undefined) columns[key] = value;
    else detail[shortKey] = value;
  }

  columns['cron_task_form'] = cronTaskForm(
    params.cron_task_kind,
    params.cron_persistence,
  );
  if (Object.keys(detail).length > 0) {
    // Registered as JSON_STRING, so the registry serializes the object for us.
    columns['cron_detail_json'] = detail;
  }
  return columns;
}

/**
 * Reports one point of one scheduled task's lifecycle.
 *
 * Best-effort by contract: scheduling and running a task must never fail
 * because observability did.
 */
export function buildCronTaskLifecycleAttributes(
  params: CronTaskLifecycleReportParams,
): Record<string, unknown> | undefined {
  try {
    return projectCronEvent(params);
  } catch {
    return undefined;
  }
}
