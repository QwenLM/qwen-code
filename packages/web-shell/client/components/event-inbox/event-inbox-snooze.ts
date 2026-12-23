/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export const SNOOZE_STORAGE_KEY = 'qwen-web-shell-event-inbox-snoozes-v1';
export const INBOX_SNOOZES_CHANGED_EVENT = 'qwen:event-inbox-snoozes-changed';
export const MAX_SNOOZE_ENTRIES = 500;
export const MAX_SNOOZE_HORIZON_MS = 365 * 24 * 60 * 60 * 1000;
export const MAX_SNOOZE_TIMER_DELAY_MS = 24 * 60 * 60 * 1000;

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export interface StoredSnoozeEntry {
  /** Epoch ms when the snoozed item wakes back into active queues. */
  snoozeUntil: number;
  /** Epoch ms when the user snoozed the item. */
  snoozedAt: number;
  /** Fingerprint of the snoozed occurrence so a later occurrence is not hidden. */
  fingerprint?: string;
}

export type EventInboxSnoozeMap = Record<string, StoredSnoozeEntry>;

export type EventInboxSnoozePresetId =
  | 'in_1_hour'
  | 'later_today'
  | 'tomorrow_morning'
  | 'next_monday';

export interface EventInboxSnoozePreset {
  id: EventInboxSnoozePresetId;
  until: Date;
}

export type CustomSnoozeParseResult =
  | { ok: true; until: Date }
  | { ok: false; reason: 'invalid' | 'past' | 'too_far' };

type Translate = (
  key: string,
  vars?: Record<string, string | number>,
) => string;

let memorySnoozeMap: EventInboxSnoozeMap = {};
let useMemorySnoozeMap = false;

function isValidStoredEntry(value: unknown): value is StoredSnoozeEntry {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const candidate = value as Partial<StoredSnoozeEntry>;
  return (
    typeof candidate.snoozeUntil === 'number' &&
    Number.isFinite(candidate.snoozeUntil) &&
    typeof candidate.snoozedAt === 'number' &&
    Number.isFinite(candidate.snoozedAt) &&
    (candidate.fingerprint === undefined ||
      typeof candidate.fingerprint === 'string')
  );
}

export function pruneInboxSnoozeMap(
  snoozeMap: Readonly<EventInboxSnoozeMap>,
  now = Date.now(),
): EventInboxSnoozeMap {
  const entries = Object.entries(snoozeMap).filter(
    ([key, entry]) =>
      !FORBIDDEN_KEYS.has(key) &&
      isValidStoredEntry(entry) &&
      entry.snoozeUntil > now,
  );
  if (entries.length > MAX_SNOOZE_ENTRIES) {
    entries.sort((a, b) => b[1].snoozedAt - a[1].snoozedAt);
    entries.length = MAX_SNOOZE_ENTRIES;
  }
  const result: EventInboxSnoozeMap = {};
  for (const [key, entry] of entries) {
    result[key] = entry;
  }
  return result;
}

function sanitizeParsedSnoozeMap(
  parsed: Record<string, unknown>,
  now: number,
): EventInboxSnoozeMap {
  const sanitized: EventInboxSnoozeMap = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (
      FORBIDDEN_KEYS.has(key) ||
      !isValidStoredEntry(value) ||
      value.snoozeUntil <= now
    ) {
      continue;
    }
    sanitized[key] = {
      snoozeUntil: value.snoozeUntil,
      snoozedAt: value.snoozedAt,
      ...(value.fingerprint !== undefined
        ? { fingerprint: value.fingerprint }
        : {}),
    };
  }
  return pruneInboxSnoozeMap(sanitized, now);
}

export function readInboxSnoozeMap(now = Date.now()): EventInboxSnoozeMap {
  if (typeof window === 'undefined' || useMemorySnoozeMap) {
    return pruneInboxSnoozeMap(memorySnoozeMap, now);
  }
  let raw: string | null;
  try {
    raw = window.localStorage.getItem(SNOOZE_STORAGE_KEY);
  } catch {
    return pruneInboxSnoozeMap(memorySnoozeMap, now);
  }
  if (!raw) {
    memorySnoozeMap = {};
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    memorySnoozeMap = {};
    return {};
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    memorySnoozeMap = {};
    return {};
  }
  const pruned = sanitizeParsedSnoozeMap(
    parsed as Record<string, unknown>,
    now,
  );
  memorySnoozeMap = pruned;
  return pruned;
}

export function writeInboxSnoozeMap(
  snoozeMap: Readonly<EventInboxSnoozeMap>,
  now = Date.now(),
): void {
  const pruned = pruneInboxSnoozeMap(snoozeMap, now);
  memorySnoozeMap = pruned;
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(SNOOZE_STORAGE_KEY, JSON.stringify(pruned));
    useMemorySnoozeMap = false;
  } catch {
    useMemorySnoozeMap = true;
  }
  window.dispatchEvent(new Event(INBOX_SNOOZES_CHANGED_EVENT));
}

export function isEventSnoozed(
  id: string,
  snoozeMap: Readonly<EventInboxSnoozeMap>,
  now: number,
  fingerprint?: string,
): boolean {
  const entry = Object.prototype.hasOwnProperty.call(snoozeMap, id)
    ? snoozeMap[id]
    : undefined;
  if (entry === undefined || entry.snoozeUntil <= now) return false;
  return (
    fingerprint === undefined ||
    entry.fingerprint === undefined ||
    entry.fingerprint === fingerprint
  );
}

export function hasExpiredSnoozes(
  snoozeMap: Readonly<EventInboxSnoozeMap>,
  now: number,
): boolean {
  for (const entry of Object.values(snoozeMap)) {
    if (entry.snoozeUntil <= now) return true;
  }
  return false;
}

export function getNextSnoozeWakeAt(
  snoozeMap: Readonly<EventInboxSnoozeMap>,
  now: number,
): number | null {
  let soonest: number | null = null;
  for (const entry of Object.values(snoozeMap)) {
    if (entry.snoozeUntil <= now) continue;
    if (soonest === null || entry.snoozeUntil < soonest) {
      soonest = entry.snoozeUntil;
    }
  }
  return soonest;
}

/**
 * Cleans up expired entries persisted in storage. Returns true only when at
 * least one expired entry was removed so callers avoid redundant updates.
 */
export function pruneExpiredStoredSnoozes(now = Date.now()): boolean {
  if (typeof window === 'undefined' || useMemorySnoozeMap) {
    if (!hasExpiredSnoozes(memorySnoozeMap, now)) return false;
    memorySnoozeMap = pruneInboxSnoozeMap(memorySnoozeMap, now);
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new Event(INBOX_SNOOZES_CHANGED_EVENT));
    }
    return true;
  }
  let raw: string | null;
  try {
    raw = window.localStorage.getItem(SNOOZE_STORAGE_KEY);
  } catch {
    if (!hasExpiredSnoozes(memorySnoozeMap, now)) return false;
    memorySnoozeMap = pruneInboxSnoozeMap(memorySnoozeMap, now);
    window.dispatchEvent(new Event(INBOX_SNOOZES_CHANGED_EVENT));
    return true;
  }
  if (!raw) return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    writeInboxSnoozeMap({}, now);
    return true;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    writeInboxSnoozeMap({}, now);
    return true;
  }
  const entries = Object.entries(parsed);
  const pruned = sanitizeParsedSnoozeMap(
    parsed as Record<string, unknown>,
    now,
  );
  if (Object.keys(pruned).length === entries.length) {
    return false;
  }
  writeInboxSnoozeMap(pruned, now);
  return true;
}

export function buildSnoozePresets(now: Date): EventInboxSnoozePreset[] {
  const presets: EventInboxSnoozePreset[] = [
    {
      id: 'in_1_hour',
      until: new Date(now.getTime() + HOUR_MS),
    },
  ];

  const hour = now.getHours();
  if (hour < 20) {
    const targetHour = hour < 12 ? 14 : hour < 17 ? 18 : 21;
    const laterToday = new Date(
      now.getFullYear(),
      now.getMonth(),
      now.getDate(),
      targetHour,
      0,
      0,
      0,
    );
    if (laterToday.getTime() > now.getTime() + HOUR_MS) {
      presets.push({ id: 'later_today', until: laterToday });
    }
  }

  const tomorrowMorning = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate() + 1,
    9,
    0,
    0,
    0,
  );
  presets.push({ id: 'tomorrow_morning', until: tomorrowMorning });

  // On Sunday, tomorrow is already Monday 9:00, so "Next Monday" advances to
  // the following Monday (+8 days) to keep every preset timestamp distinct.
  const day = now.getDay();
  const daysUntilNextMonday = day === 0 ? 8 : (8 - day) % 7 || 7;
  const nextMonday = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate() + daysUntilNextMonday,
    9,
    0,
    0,
    0,
  );
  presets.push({ id: 'next_monday', until: nextMonday });

  return presets;
}

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

export function formatDateTimeLocalInput(date: Date): string {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}T${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

export function defaultCustomSnoozeDate(now: Date): Date {
  const stepMs = 15 * MINUTE_MS;
  const rounded = Math.ceil((now.getTime() + 2 * HOUR_MS) / stepMs) * stepMs;
  return new Date(rounded);
}

const DATETIME_LOCAL_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/;

export function parseCustomSnoozeInput(
  raw: string,
  now: Date,
): CustomSnoozeParseResult {
  const match = DATETIME_LOCAL_RE.exec(raw.trim());
  if (!match) {
    return { ok: false, reason: 'invalid' };
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const date = new Date(year, month - 1, day, hour, minute, 0, 0);
  if (
    Number.isNaN(date.getTime()) ||
    date.getFullYear() !== year ||
    date.getMonth() !== month - 1 ||
    date.getDate() !== day ||
    date.getHours() !== hour ||
    date.getMinutes() !== minute
  ) {
    return { ok: false, reason: 'invalid' };
  }
  const nowMs = now.getTime();
  if (date.getTime() <= nowMs) {
    return { ok: false, reason: 'past' };
  }
  if (date.getTime() - nowMs > MAX_SNOOZE_HORIZON_MS) {
    return { ok: false, reason: 'too_far' };
  }
  return { ok: true, until: date };
}

function startOfLocalDay(date: Date): number {
  return new Date(
    date.getFullYear(),
    date.getMonth(),
    date.getDate(),
  ).getTime();
}

export function formatSnoozeTargetTime(
  untilMs: number,
  nowMs: number,
  locale: string,
): string {
  const until = new Date(untilMs);
  const now = new Date(nowMs);
  const time = new Intl.DateTimeFormat(locale, {
    hour: 'numeric',
    minute: '2-digit',
  }).format(until);
  const days = Math.round(
    (startOfLocalDay(until) - startOfLocalDay(now)) / DAY_MS,
  );
  if (days <= 0) return time;
  if (days < 7) {
    const weekday = new Intl.DateTimeFormat(locale, {
      weekday: 'short',
    }).format(until);
    return `${weekday} ${time}`;
  }
  return new Intl.DateTimeFormat(locale, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    ...(until.getFullYear() === now.getFullYear()
      ? {}
      : { year: 'numeric' as const }),
  }).format(until);
}

export function formatSnoozeRemaining(
  untilMs: number,
  nowMs: number,
  t: Translate,
): string {
  const diffMs = Math.max(0, untilMs - nowMs);
  if (diffMs < MINUTE_MS) {
    return t('eventInbox.snooze.remainingSoon');
  }
  if (diffMs < HOUR_MS) {
    return t('eventInbox.snooze.remainingMinutes', {
      count: Math.max(1, Math.ceil(diffMs / MINUTE_MS)),
    });
  }
  if (diffMs < DAY_MS) {
    return t('eventInbox.snooze.remainingHours', {
      count: Math.max(1, Math.round(diffMs / HOUR_MS)),
    });
  }
  return t('eventInbox.snooze.remainingDays', {
    count: Math.max(1, Math.round(diffMs / DAY_MS)),
  });
}
