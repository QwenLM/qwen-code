/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export interface LatestTaskActivity {
  at: number;
  kind: 'run' | 'gate' | 'legacy';
  label: 'run' | 'check';
}

export function latestActivity(task: {
  runs?: readonly { at: number; gate?: string; withheld?: boolean }[] | null;
  gate?: string | null;
  gateStatus?: { lastAt: number } | null;
  lastFiredAt: number | null;
  createdAt: number;
}): LatestTaskActivity | null {
  if (task.runs !== undefined) {
    const runs = Array.isArray(task.runs) ? task.runs : [];
    let latestRun:
      | { at: number; gate?: string; withheld?: boolean }
      | undefined;
    for (const run of runs) {
      if (!latestRun || run.at >= latestRun.at) latestRun = run;
    }
    const gateAt = task.gate ? task.gateStatus?.lastAt : undefined;
    if (gateAt !== undefined && (!latestRun || gateAt > latestRun.at)) {
      return { at: gateAt, kind: 'gate', label: 'check' };
    }
    if (latestRun) {
      const checkOnly =
        latestRun.withheld === true ||
        latestRun.gate === 'failed' ||
        latestRun.gate === 'blocked';
      return {
        at: latestRun.at,
        kind: 'run',
        label: checkOnly ? 'check' : 'run',
      };
    }
    return null;
  }
  const createdMinute = task.createdAt - (task.createdAt % 60_000);
  const legacyAt =
    task.lastFiredAt !== null && task.lastFiredAt > createdMinute
      ? task.lastFiredAt
      : null;
  const gateAt = task.gate ? task.gateStatus?.lastAt : undefined;
  if (gateAt !== undefined && (legacyAt === null || gateAt > legacyAt)) {
    return { at: gateAt, kind: 'gate', label: 'check' };
  }
  if (legacyAt !== null) {
    return {
      at: legacyAt,
      kind: 'legacy',
      label: task.gate ? 'check' : 'run',
    };
  }
  return null;
}

export function latestActivityAt(task: {
  runs?: readonly { at: number; gate?: string; withheld?: boolean }[] | null;
  gate?: string | null;
  gateStatus?: { lastAt: number } | null;
  lastFiredAt: number | null;
  createdAt: number;
}): number | null {
  return latestActivity(task)?.at ?? null;
}
