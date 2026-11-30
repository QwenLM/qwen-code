/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect } from 'vitest';

export function getWorkflowJob(workflow, jobName) {
  const marker = `  ${jobName}:`;
  const start = workflow.indexOf(marker);
  expect(start).toBeGreaterThanOrEqual(0);

  const afterMarker = workflow.slice(start + marker.length);
  const nextJob = afterMarker.match(/\n {2}[a-zA-Z0-9_-]+:\n/);

  return workflow.slice(
    start,
    nextJob ? start + marker.length + nextJob.index : undefined,
  );
}

export function getWorkflowStep(job, stepName) {
  const marker = `      - name: '${stepName}'`;
  const start = job.indexOf(marker);
  expect(start).toBeGreaterThanOrEqual(0);

  const afterMarker = job.slice(start + marker.length);
  const nextStep = afterMarker.match(/\n {6}- /);

  return job.slice(
    start,
    nextStep ? start + marker.length + nextStep.index : undefined,
  );
}

/**
 * Locate a `::stop-commands::` bracket in captured step output.
 *
 * Shared by every suite that guards a streaming agent, because two rules here
 * are easy to get wrong and were previously duplicated per suite:
 *
 *  - Both ends are located as WHOLE lines. The runner recognises the `::cmd::`
 *    form only after TrimStart, so a resume glued onto a SIGKILL-truncated
 *    transcript line is inert text; a substring search would report a bracket
 *    the runner never closed.
 *  - The resume must be exactly `\n::token::\n`. Searching for the bare token
 *    lets an appended resume pass vacuously.
 */
export function bracketOf(raw) {
  const lines = raw.split('\n');
  const stopIdx = lines.findIndex((l) => l.startsWith('::stop-commands::'));
  const token =
    stopIdx === -1
      ? undefined
      : lines[stopIdx].slice('::stop-commands::'.length);
  return {
    token,
    lines,
    stopAt: stopIdx === -1 ? -1 : raw.indexOf(lines[stopIdx]),
    resumeAt: token ? raw.indexOf(`\n::${token}::\n`) : -1,
  };
}
