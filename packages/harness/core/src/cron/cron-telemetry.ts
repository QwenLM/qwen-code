/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Derives the scheduled-task telemetry metadata block from a task, and hands
 * lifecycle rows to an injected sink.
 *
 * Design: `docs/design/scheduled-task-telemetry.md` §4. The derivation is a pure
 * read of the task shape — no clocks, no IO. The raw prompt is reduced to a
 * length bucket and a sentinel name before it leaves.
 *
 * The sink is injected rather than imported. Importing the reporter directly
 * pulls the whole active-event graph into the cron core, which config.ts also
 * reaches through the cron tools; the resulting graph made cron tests load the
 * entire telemetry stack and time out. Same provider shape as the loading
 * predicate `CronManager.setIsLoadingProvider` installs.
 * `telemetry/cron-event-reporters.ts` registers itself, so any host that can
 * emit telemetry at all has a live sink.
 */

import { computeNextCronRun, parseCronExpression } from './cron-parser.js';
import { DEFAULT_CRON_JITTER_CONFIG, type CronTask } from './cron-tasks.js';
import { promptLengthBucket } from '../input/prompt-length-bucket.js';
import {
  type CronCreateSource,
  type CronTaskKind,
  type CronTaskLifecycleReportParams,
  type CronTaskMetadata,
  type CronPersistence,
} from './cron-event.js';

/** Emitter supplied by the telemetry layer. */
export interface CronTelemetrySink {
  lifecycle: (params: CronTaskLifecycleReportParams) => void;
}

let sink: CronTelemetrySink | undefined;

export function registerCronTelemetrySink(
  next: CronTelemetrySink | undefined,
): void {
  sink = next;
}

/**
 * Reports one point of a task's lifecycle. A no-op until the sink is registered,
 * and never throws: scheduling must not fail because of observability.
 */
export function emitCronTaskLifecycle(
  params: CronTaskLifecycleReportParams,
): void {
  try {
    sink?.lifecycle(params);
  } catch {
    // Suppress — observability must not break the scheduler.
  }
}

/**
 * Reports a task the user removed by hand.
 *
 * Lives here rather than at the UI call site so the host layer never has to know
 * the field shape. `isSession` is passed explicitly: `durable` does not survive a
 * disk round-trip, so a file-backed task read back from disk would otherwise be
 * reported as session-scoped.
 */
export function reportUserRemovedCronTask(
  task: CronTaskLike,
  isSession: boolean,
  now: number = Date.now(),
): void {
  emitCronTaskLifecycle({
    ...buildCronTaskMetadata({ ...task, durable: !isSession }, 'unknown', {
      now,
    }),
    cron_stage: 'deleted',
    cron_delete_reason: 'user_removed',
    cron_lifetime_hours: cronLifetimeHours(task, now),
    ...(task.fireCount !== undefined
      ? { cron_fire_total: task.fireCount }
      : {}),
  });
}

const MS_PER_HOUR = 60 * 60 * 1000;
const MS_PER_DAY = 24 * MS_PER_HOUR;

/**
 * Sentinels are matched longest-first: `-dynamic` is a superstring of the base
 * form, so the base pattern would shadow it.
 */
const SENTINEL_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/<<loop\.md-dynamic>>/, 'loop_md_dynamic'],
  [/<<loop\.md>>/, 'loop_md'],
  [/<<autonomous-loop-dynamic>>/, 'autonomous_loop_dynamic'],
  [/<<autonomous-loop>>/, 'autonomous_loop'],
];

/** Which `/loop` flavour produced this prompt, or `none` for a plain task. */
export function detectPromptSentinel(prompt: string): string {
  for (const [pattern, name] of SENTINEL_PATTERNS) {
    if (pattern.test(prompt)) return name;
  }
  return 'none';
}

/**
 * Buckets a cron expression into the shapes `cronToHuman` distinguishes, so the
 * warehouse can group by schedule shape without grouping by the raw expression
 * (whose cardinality is far too high for a dimension).
 */
export function classifyCronInterval(cron: string): string {
  const parts = cron.trim().split(/\s+/);
  if (parts.length !== 5) return 'custom';
  const [minute, hour, dom, month, dow] = parts;
  if (dom !== '*' || month !== '*') return 'custom';

  const everyNMinutes = /^\*\/\d+$/.test(minute);
  const everyNHours = /^\*\/\d+$/.test(hour);
  const fixedMinute = /^\d+$/.test(minute);
  const fixedHour = /^\d+$/.test(hour);

  if (dow === '*') {
    if (everyNMinutes && hour === '*') return 'every_n_minutes';
    if (fixedMinute && hour === '*') return 'hourly_at_minute';
    if (fixedMinute && everyNHours) return 'every_n_hours';
    if (fixedMinute && fixedHour) return 'daily_at';
    return 'custom';
  }
  if (!fixedMinute || !fixedHour) return 'custom';
  if (dow === '1-5') return 'weekdays';
  if (/^\d$/.test(dow)) return 'weekly_on';
  return 'custom';
}

/**
 * Seconds between the next two fires of a cron expression.
 *
 * Measured from the schedule rather than parsed out of the expression so
 * irregular shapes (every 7 minutes, weekday-only) still report the interval the
 * user actually experiences. Undefined when the expression has fewer than two
 * upcoming matches.
 */
export function cronIntervalSeconds(
  cron: string,
  fromMs: number = Date.now(),
): number | undefined {
  const fields = parseCronExpression(cron);
  if (!fields) return undefined;
  const first = computeNextCronRun(fields, new Date(fromMs));
  if (!first) return undefined;
  const second = computeNextCronRun(fields, first);
  if (!second) return undefined;
  return Math.round((second.getTime() - first.getTime()) / 1000);
}

/**
 * Configured lifespan in days. Only recurring tasks age out —
 * `isRecurringTaskAged` exempts one-shots — so a one-shot has no lifespan to
 * report and returns undefined rather than a misleading zero.
 */
export function cronTtlDays(task: CronTaskLike): number | undefined {
  if (!task.recurring) return undefined;
  if (task.permanent) return -1;
  if (task.expiresAt !== undefined) {
    return (task.expiresAt - task.createdAt) / MS_PER_DAY;
  }
  const maxAgeMs = DEFAULT_CRON_JITTER_CONFIG.recurringMaxAgeMs;
  return maxAgeMs > 0 ? maxAgeMs / MS_PER_DAY : -1;
}

/**
 * Measured hours from creation to now. Not the configured `cron_ttl_days`.
 *
 * Takes `CronTaskLike` because it only reads `createdAt`, and a rejected creation
 * has no id yet.
 */
export function cronLifetimeHours(task: CronTaskLike, now: number): number {
  return (now - task.createdAt) / MS_PER_HOUR;
}

/**
 * `durable` is a runtime-only flag: `writeCronTasks` strips it and
 * `readCronTasks` never restores it, so a task read back from disk has it
 * undefined. Only an explicit `false` means session-only.
 */
function cronPersistence(task: CronTaskLike): CronPersistence {
  return task.durable === false ? 'session' : 'file';
}

function cronTaskKind(task: CronTaskLike): CronTaskKind {
  return task.recurring ? 'interval_recurring' : 'interval_once';
}

/**
 * A task that may not have an id yet. The creation event fires on rejection too,
 * and a rejected creation never got as far as generating one.
 */
export type CronTaskLike = Omit<CronTask, 'id'> & { id?: string };

/**
 * The metadata block carried by all three scheduled-task events.
 *
 * `fallbackCreateSource` is only used when the task itself does not record its
 * origin: a task written before the field existed, read back by a process that
 * never saw its creation.
 */
export function buildCronTaskMetadata(
  task: CronTaskLike,
  fallbackCreateSource: CronCreateSource,
  options?: { workdir?: string; now?: number },
): CronTaskMetadata {
  const now = options?.now ?? Date.now();
  return {
    cron_task_id: task.id,
    cron_task_kind: cronTaskKind(task),
    cron_create_source: task.createdBy ?? fallbackCreateSource,
    cron_persistence: cronPersistence(task),
    cron_ttl_days: cronTtlDays(task),
    cron_expression: task.cron,
    cron_interval_class: classifyCronInterval(task.cron),
    cron_interval_seconds: cronIntervalSeconds(task.cron, now),
    cron_prompt_sentinel: detectPromptSentinel(task.prompt),
    prompt_length_bucket: promptLengthBucket(task.prompt.length),
    workdir: options?.workdir,
  };
}

/**
 * Metadata for a dynamic `/loop` wakeup. A wakeup has no cron expression and no
 * persisted task: the model picks each delay, so the interval is whatever this
 * fire used and the schedule shape is the constant `dynamic`.
 */
export function buildWakeupMetadata(params: {
  wakeupId: string;
  prompt: string;
  delayMs: number;
  createSource: CronCreateSource;
  workdir?: string;
}): CronTaskMetadata {
  return {
    cron_task_id: params.wakeupId,
    cron_task_kind: 'dynamic_wakeup',
    cron_create_source: params.createSource,
    cron_persistence: 'session',
    cron_interval_class: 'dynamic',
    cron_interval_seconds: Math.round(params.delayMs / 1000),
    cron_prompt_sentinel: detectPromptSentinel(params.prompt),
    prompt_length_bucket: promptLengthBucket(params.prompt.length),
    workdir: params.workdir,
  };
}
