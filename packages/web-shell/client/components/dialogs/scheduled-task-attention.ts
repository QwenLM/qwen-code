/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonScheduledTask,
  DaemonScheduledTaskRun,
} from '../../daemon/workspace/types';

export function latestTaskRun(
  runs: readonly DaemonScheduledTaskRun[] | undefined,
): DaemonScheduledTaskRun | undefined {
  let latest: DaemonScheduledTaskRun | undefined;
  for (const run of runs ?? []) {
    if (!latest || run.at >= latest.at) latest = run;
  }
  return latest;
}

export function needsTaskAttention(task: DaemonScheduledTask): boolean {
  const outcome = task.gate ? task.gateStatus?.lastOutcome : undefined;
  const latest = latestTaskRun(task.runs);
  return (
    outcome === 'failed' ||
    outcome === 'blocked' ||
    (latest?.sessionDispatchFailed === true && !latest.sessionId)
  );
}
