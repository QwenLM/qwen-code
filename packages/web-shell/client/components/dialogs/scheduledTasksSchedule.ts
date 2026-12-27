/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Pure cron-schedule helpers for the Scheduled Tasks page — building a cron
 * expression from the form's builder inputs, and turning a cron expression /
 * last-fired timestamp into a localized label. Kept free of React and of the
 * SDK task type so they can be unit-tested in isolation.
 */

import { latestActivity } from './scheduled-task-activity.js';

export type Frequency =
  | 'daily'
  | 'weekdays'
  | 'weekly'
  | 'hourly'
  | 'minutes'
  | 'custom';

export interface BuilderState {
  frequency: Frequency;
  time: string; // "HH:MM"
  weekday: number; // 0..6, Sun..Sat
  minuteInterval: number;
  customCron: string;
}

/** Minimal `t()` shape — a key plus optional interpolation vars. */
export type TranslateFn = (
  key: string,
  vars?: Record<string, string | number>,
) => string;

export function scheduleZoneLabel(t: TranslateFn, zone?: string): string {
  return zone
    ? `${t('scheduledTasks.timeZone')} ${zone}`
    : t('scheduledTasks.unknownTimeZone');
}

export function describeCronWithZone(
  cron: string,
  t: TranslateFn,
  zone?: string,
): string {
  return `${describeCron(cron, t)} (${scheduleZoneLabel(t, zone)})`;
}

export function localTimeLabel(
  date: Date,
  t: TranslateFn,
  language: string,
): string {
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return `${date.toLocaleString(language)} (${t('scheduledTasks.localTime')}${zone ? ` ${zone}` : ''})`;
}

export function parseHhmm(time: string): { hh: number; mm: number } | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec(time.trim());
  if (!m) return null;
  const hh = Number(m[1]);
  const mm = Number(m[2]);
  if (hh < 0 || hh > 23 || mm < 0 || mm > 59) return null;
  return { hh, mm };
}

/** Build a 5-field cron from the builder inputs. Returns null when the inputs
 * for the chosen frequency are invalid (the caller surfaces a form error). */
export function buildCron(state: BuilderState): string | null {
  if (state.frequency === 'custom') {
    const cron = state.customCron.trim();
    return cron.length > 0 ? cron : null;
  }
  if (state.frequency === 'minutes') {
    const n = Math.floor(state.minuteInterval);
    // Only divisors of 60: `*/N` with a non-divisor (e.g. */45) is anchored to
    // the hour, so it fires at :00 and :45 then :00 again — far more often than
    // "every 45 minutes" claims. Reject non-divisors so the label stays honest.
    if (!Number.isFinite(n) || n < 1 || n > 30 || 60 % n !== 0) return null;
    return `*/${n} * * * *`;
  }
  const t = parseHhmm(state.time);
  if (!t) return null;
  switch (state.frequency) {
    case 'daily':
      return `${t.mm} ${t.hh} * * *`;
    case 'weekdays':
      return `${t.mm} ${t.hh} * * 1-5`;
    case 'weekly':
      return `${t.mm} ${t.hh} * * ${state.weekday}`;
    case 'hourly':
      return `${t.mm} * * * *`;
    default:
      return null;
  }
}

/** Human-readable schedule label, localized. Covers the shapes the builder
 * emits (the common cases in the reference design); anything else — including
 * ranges/lists a power user hand-writes — falls back to the raw expression so
 * the label is never wrong, only sometimes terse. */
export function describeCron(cron: string, t: TranslateFn): string {
  const parts = cron.trim().split(/\s+/);
  if (parts.length !== 5) return cron;
  const [min, hour, dom, mon, dow] = parts;
  const isNum = (s: string) => /^\d+$/.test(s);
  const pad = (n: string) => n.padStart(2, '0');

  // */N * * * * — only honest divisors of 60 (matching buildCron) get the
  // "every N minutes" label; a non-divisor like */45 is anchored to the hour
  // and fires irregularly, so fall back to the raw expression for a
  // hand-edited / persisted one rather than mislabel it.
  if (
    /^\*\/\d+$/.test(min!) &&
    hour === '*' &&
    dom === '*' &&
    mon === '*' &&
    dow === '*'
  ) {
    const n = Number(min!.slice(2));
    if (Number.isInteger(n) && n >= 1 && n <= 30 && 60 % n === 0) {
      return t('scheduledTasks.human.everyMinutes', { n });
    }
    return cron;
  }
  // M * * * *  → hourly at minute M
  if (
    isNum(min!) &&
    hour === '*' &&
    dom === '*' &&
    mon === '*' &&
    dow === '*'
  ) {
    return t('scheduledTasks.human.hourly', { min: pad(min!) });
  }
  // M H * * *  → daily
  if (
    isNum(min!) &&
    isNum(hour!) &&
    dom === '*' &&
    mon === '*' &&
    dow === '*'
  ) {
    return t('scheduledTasks.human.daily', {
      time: `${pad(hour!)}:${pad(min!)}`,
    });
  }
  // M H * * 1-5 → weekdays
  if (
    isNum(min!) &&
    isNum(hour!) &&
    dom === '*' &&
    mon === '*' &&
    dow === '1-5'
  ) {
    return t('scheduledTasks.human.weekdays', {
      time: `${pad(hour!)}:${pad(min!)}`,
    });
  }
  // M H * * D → weekly on a single weekday. Cron allows 0 and 7 for Sunday.
  if (
    isNum(min!) &&
    isNum(hour!) &&
    dom === '*' &&
    mon === '*' &&
    isNum(dow!) &&
    Number(dow) >= 0 &&
    Number(dow) <= 7
  ) {
    const names = t('scheduledTasks.weekdayNames').split(',');
    const dayIndex = Number(dow) === 7 ? 0 : Number(dow);
    const name = names[dayIndex] ?? dow!;
    return t('scheduledTasks.human.weekly', {
      day: name,
      time: `${pad(hour!)}:${pad(min!)}`,
    });
  }
  return cron;
}

/** The default builder state for a new task, and the fallback for fields a
 * reversed cron doesn't drive. Single source of truth — the dialog imports this
 * rather than keeping its own copy, so the create form and the cron-reversal
 * can't drift apart. */
export const DEFAULT_BUILDER: BuilderState = {
  frequency: 'daily',
  time: '09:00',
  weekday: 1,
  minuteInterval: 30,
  customCron: '0 9 * * *',
};

/**
 * Best-effort inverse of {@link buildCron}: maps a cron expression back onto
 * the builder so the edit form can prefill its pickers. Recognizes ONLY the
 * shapes buildCron can round-trip losslessly (mirroring {@link describeCron});
 * anything else — ranges, lists, a hand-written expression — falls back to the
 * `custom` frequency with the raw cron, so editing a task can never silently
 * rewrite a schedule it couldn't represent in the structured pickers.
 */
export function parseCronToBuilder(cron: string): BuilderState {
  const raw = cron.trim();
  const custom: BuilderState = {
    ...DEFAULT_BUILDER,
    frequency: 'custom',
    customCron: raw.length > 0 ? raw : DEFAULT_BUILDER.customCron,
  };

  const parts = raw.split(/\s+/);
  if (parts.length !== 5) return custom;
  const [min, hour, dom, mon, dow] = parts;
  const isNum = (s: string) => /^\d+$/.test(s);
  const pad = (n: number) => String(n).padStart(2, '0');
  const anyDate = dom === '*' && mon === '*';

  // */N * * * * — only honest divisors of 60 map back to "every N minutes".
  if (/^\*\/\d+$/.test(min!) && hour === '*' && anyDate && dow === '*') {
    const n = Number(min!.slice(2));
    if (Number.isInteger(n) && n >= 1 && n <= 30 && 60 % n === 0) {
      return { ...DEFAULT_BUILDER, frequency: 'minutes', minuteInterval: n };
    }
    return custom;
  }

  // Everything below needs a numeric minute in range.
  if (!isNum(min!)) return custom;
  const mm = Number(min);
  if (mm > 59) return custom;

  // M * * * * → hourly at minute M. The minute rides in `time` (HH ignored by
  // buildCron's hourly branch), so the round-trip is lossless.
  if (hour === '*' && anyDate && dow === '*') {
    return { ...DEFAULT_BUILDER, frequency: 'hourly', time: `00:${pad(mm)}` };
  }

  // The remaining shapes all need a numeric hour in range.
  if (!isNum(hour!)) return custom;
  const hh = Number(hour);
  if (hh > 23) return custom;
  const time = `${pad(hh)}:${pad(mm)}`;

  // M H * * * → daily
  if (anyDate && dow === '*') {
    return { ...DEFAULT_BUILDER, frequency: 'daily', time };
  }
  // M H * * 1-5 → weekdays
  if (anyDate && dow === '1-5') {
    return { ...DEFAULT_BUILDER, frequency: 'weekdays', time };
  }
  // M H * * D → weekly on a single weekday (cron allows 0 and 7 for Sunday).
  if (anyDate && isNum(dow!)) {
    const d = Number(dow);
    if (d >= 0 && d <= 7) {
      return {
        ...DEFAULT_BUILDER,
        frequency: 'weekly',
        time,
        weekday: d === 7 ? 0 : d,
      };
    }
  }

  return custom;
}

/**
 * Compact, localized countdown from a millisecond remainder: `"3h 12m"`,
 * `"5m 20s"`, `"45s"`, or the "due now" label once elapsed. Shows the two
 * most-significant units, dropping a zero secondary (`"3h"` not `"3h 0m"`), so
 * the pill stays short. Unit words come from `t` (`scheduledTasks.dur.*`).
 */
export function formatCountdown(msRemaining: number, t: TranslateFn): string {
  if (msRemaining <= 0) return t('scheduledTasks.dueNow');
  const totalSec = Math.floor(msRemaining / 1000);
  const d = Math.floor(totalSec / 86_400);
  const h = Math.floor((totalSec % 86_400) / 3_600);
  const m = Math.floor((totalSec % 3_600) / 60);
  const s = totalSec % 60;
  const unit = (key: string, n: number) =>
    `${n}${t(`scheduledTasks.dur.${key}`)}`;

  let parts: string[];
  if (d > 0) parts = h > 0 ? [unit('d', d), unit('h', h)] : [unit('d', d)];
  else if (h > 0) parts = m > 0 ? [unit('h', h), unit('m', m)] : [unit('h', h)];
  else if (m > 0) parts = s > 0 ? [unit('m', m), unit('s', s)] : [unit('m', m)];
  else parts = [unit('s', s)];
  return parts.join(' ');
}

/** "Last run: …" label, or "never run" for a task that has not genuinely
 * fired. Prefer recorded run history and gate checks; those prove activity,
 * while `lastFiredAt` also stores scheduling anchors seeded on create or
 * PATCH edits. Callers without `runs` keep the legacy creation-minute check. */
export function describeLastRun(
  task: {
    createdAt: number;
    lastFiredAt: number | null;
    gate?: string | null;
    runs?: readonly { at: number; gate?: string; withheld?: boolean }[] | null;
    gateStatus?: { lastAt: number } | null;
  },
  t: TranslateFn,
  language: string,
): string {
  const activity = latestActivity(task);
  if (activity === null) {
    return t('scheduledTasks.never');
  }
  let when: string;
  try {
    when = localTimeLabel(new Date(activity.at), t, language);
  } catch {
    return t('scheduledTasks.never');
  }
  // Label a gate check separately from a run that reached a prompt.
  return t(
    activity.label === 'check'
      ? 'scheduledTasks.lastChecked'
      : 'scheduledTasks.lastFired',
    {
      when,
    },
  );
}

export function scheduledTaskRuntimeKey(
  task:
    | { readonly id: string; readonly scope: 'durable' }
    | {
        readonly id: string;
        readonly scope: 'session';
        readonly source: 'cron' | 'wakeup';
      },
): string {
  return task.scope === 'session'
    ? JSON.stringify([task.scope, task.source, task.id])
    : JSON.stringify([task.scope, task.id]);
}
