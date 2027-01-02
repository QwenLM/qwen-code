/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export type RetryCauseClass =
  | 'validation'
  | 'truncation'
  | 'incomplete-args'
  | 'bridge-refusal';

/**
 * Increments the retry counter for a (tool, cause class) pair and prunes any
 * other cause counters for the same tool, so a different failure cause on
 * the same tool restarts the count rather than tripping the loop threshold.
 * Differently-worded failures of the SAME cause accumulate toward one
 * counter (#13073: the #12970 shape produced three message variants from one
 * root cause, so per-message keying never reached the threshold). Shared by
 * the Edit-rejection path (truncation / incomplete-args classes, kept apart
 * so each appends its own directive) and the schema-validation failure path.
 */
export function recordRetryableToolError(
  counts: Map<string, number>,
  toolName: string,
  causeClass: RetryCauseClass,
): number {
  const errorKey = `${toolName}:${causeClass}`;
  const count = (counts.get(errorKey) ?? 0) + 1;
  for (const key of counts.keys()) {
    if (key.startsWith(`${toolName}:`) && key !== errorKey) {
      counts.delete(key);
    }
  }
  counts.set(errorKey, count);
  return count;
}
