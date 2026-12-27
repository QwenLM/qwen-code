/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export function latestActivityAt(task: {
  runs?: readonly { at: number }[];
  gate?: string | null;
  gateStatus?: { lastAt: number } | null;
  lastFiredAt: number | null;
  createdAt: number;
}): number | null {
  if (task.runs !== undefined) {
    let latest: number | null = null;
    for (const run of task.runs) {
      if (latest === null || run.at > latest) latest = run.at;
    }
    if (
      task.gate &&
      task.gateStatus &&
      (latest === null || task.gateStatus.lastAt > latest)
    ) {
      latest = task.gateStatus.lastAt;
    }
    return latest;
  }
  const createdMinute = task.createdAt - (task.createdAt % 60_000);
  let legacy: number | null =
    task.lastFiredAt !== null && task.lastFiredAt > createdMinute
      ? task.lastFiredAt
      : null;
  if (
    task.gate &&
    task.gateStatus &&
    (legacy === null || task.gateStatus.lastAt > legacy)
  ) {
    legacy = task.gateStatus.lastAt;
  }
  return legacy;
}
