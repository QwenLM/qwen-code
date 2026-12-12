/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  INCOMPLETE_ARGS_EDIT_REJECTION,
  INCOMPLETE_ARGS_RETRY_LOOP_DIRECTIVE,
  TRUNCATION_EDIT_REJECTION,
  TRUNCATION_RETRY_LOOP_DIRECTIVE,
} from '@qwen-code/qwen-code-core/core/coreToolScheduler.js';
import { truncationBudgetNote } from '@qwen-code/qwen-code-core/core/turn.js';

/** The facts of a model response that a partial-edit refusal reads. */
export type PartialEditResponseFacts = {
  outputBudgetAtTruncation?: { usedTokens: number; limitTokens: number };
  /** Tools whose refused partial edit this response already counted. */
  refusedPartialEdits: Set<string>;
};

// The refusal of a partial edit adds the retry directive from this count. The
// scheduler's batch guard swaps its budget note for the directive one refusal
// later; this count is the daemon's own, unchanged by the extraction.
const PARTIAL_EDIT_DIRECTIVE_AT = 2;

// Counted apart from schema errors and once per response and tool, as the
// scheduler counts per batch: a response cut off mid-batch refuses every edit
// in it before the model has seen a single refusal. As in the scheduler, a
// change of cause restarts the count, and a call from the tool that builds
// clears it, so only refusals the model has not recovered from add up.
export function recordDaemonPartialEditRefusal(
  loopState: {
    partialEditRefusals?: Map<string, { cause: string; count: number }>;
  },
  toolName: string,
  cause: string,
  response: PartialEditResponseFacts | undefined,
): number {
  const counts = (loopState.partialEditRefusals ??= new Map());
  const previous = counts.get(toolName);
  const sameCause = previous?.cause === cause;
  if (sameCause && response?.refusedPartialEdits.has(toolName)) {
    return previous.count;
  }
  response?.refusedPartialEdits.add(toolName);
  const count = (sameCause ? previous.count : 0) + 1;
  counts.set(toolName, { cause, count });
  return count;
}

/**
 * The message for a refused partial edit. As in the scheduler, the refusal
 * names the budget the cut spent (#17306); from the count above the retry
 * directive replaces that note. An incomplete-args refusal has no budget to
 * name, so it is the bare rejection until the directive applies.
 */
export function partialEditRefusalMessage(
  outputTruncated: boolean,
  refusalCount: number,
  budget: { usedTokens: number; limitTokens: number } | undefined,
): string {
  const rejection = outputTruncated
    ? TRUNCATION_EDIT_REJECTION
    : INCOMPLETE_ARGS_EDIT_REJECTION;
  if (refusalCount >= PARTIAL_EDIT_DIRECTIVE_AT) {
    return `${rejection}${
      outputTruncated
        ? TRUNCATION_RETRY_LOOP_DIRECTIVE
        : INCOMPLETE_ARGS_RETRY_LOOP_DIRECTIVE
    }`;
  }
  return `${rejection}${truncationBudgetNote(budget)}`;
}
