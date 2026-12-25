/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

const LIMIT = 12;
const outcomes = [
  'completed',
  'failed',
  'cancelled',
  'abandoned',
  'lostSnapshot',
  'unclaimed',
] as const;
const kinds = [
  ...outcomes,
  'scheduled',
  'resumed',
  'stopped',
  'ciFailed',
  'review',
  'fixStarted',
  'pushed',
  'needsHuman',
  'merged',
  'closed',
] as const;
export type ActivityKind = (typeof kinds)[number];
interface ActivityEvent {
  kind: ActivityKind;
  at: string;
}
export interface WatchActivity {
  events: ActivityEvent[];
  lastFix?: ActivityEvent;
}

function isOutcome(kind: ActivityKind) {
  return outcomes.some((value) => value === kind);
}

function readEvent(value: unknown): ActivityEvent | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const { kind, at } = value as Partial<ActivityEvent>;
  if (
    kind &&
    kinds.includes(kind) &&
    typeof at === 'string' &&
    at.length === 24 &&
    new Date(at).toJSON() === at
  ) {
    return { kind, at };
  }
  return undefined;
}

export function readActivity(
  value: WatchActivity | undefined,
): WatchActivity | undefined {
  if (!Array.isArray(value?.events)) return undefined;
  const events = value.events
    .slice(-LIMIT)
    .map(readEvent)
    .filter((event) => event !== undefined);
  const candidate =
    events.findLast((event) => isOutcome(event.kind)) ??
    readEvent(value.lastFix);
  const lastFix =
    candidate && isOutcome(candidate.kind) ? candidate : undefined;
  if (!events.length && !lastFix) return undefined;
  return { events, ...(lastFix ? { lastFix } : {}) };
}

export function appendActivity(
  previous: WatchActivity | undefined,
  ...changes: ActivityKind[]
): WatchActivity {
  const at = new Date().toISOString();
  const events = [...(previous?.events ?? [])];
  let lastFix = previous?.lastFix;
  for (const kind of new Set(changes)) {
    const event = { kind, at };
    events.push(event);
    if (isOutcome(kind)) lastFix = event;
  }
  return { events: events.slice(-LIMIT), ...(lastFix ? { lastFix } : {}) };
}
