/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { ToolNames } from '@qwen-code/qwen-code-core/tools/tool-names.js';
import { childKindLabel } from './hosted-child-agent-session.js';

/**
 * The tool names whose never-started proof is the child-run ledger
 * (admitLaunch commits the record before dispatch): one membership fact
 * for every arm that either reads that ledger or must decline without
 * it. A future child-run-backed tool joins HERE, never as another
 * inline two-name literal.
 */
export const CHILD_LEDGER_TOOL_NAMES: ReadonlySet<string> = new Set([
  'agent',
  'workflow',
  ToolNames.CREATE_SUB_SESSION,
]);

/**
 * The abandoned-wait answer's exact text, shared by every arm that can
 * write it: the live wait's abort branch, the continue route's resume arm
 * and the cancel route's settlement. One durable story of one situation.
 */
export const HOSTED_AGENT_WAIT_ABANDONED_TEXT =
  'The turn was cancelled before the child agent finished; the child keeps running and its committed result is retained.';

/**
 * The answer a settlement writes for a child-ledger call it cannot
 * prove anything about: the ledger is unavailable in this generation,
 * so the fold names the unknown instead of claiming the call never ran.
 */
export const HOSTED_CHILD_LEDGER_UNKNOWN_TEXT =
  'The child run for this call kept its own ledger, which this recovery does not hold; its outcome is unknown and its record is retained.';

/**
 * The never-admitted answer for a sibling call the dead batch never
 * reached: the live admission's own wording, also what the cancel
 * route's settlement writes for the parked round's remaining agent
 * calls.
 */
export const HOSTED_AGENT_CALL_NOT_ADMITTED_TEXT =
  'The turn was cancelled before this child agent was admitted.';

/**
 * The same never-admitted answer phrased for the recovery family — the
 * continue route's gap fill and the interrupted-turn funnel, where
 * nothing was cancelled: the answer must be honest about there being no
 * ledger record without asserting a cause that never happened.
 */
export const HOSTED_AGENT_CALL_NOT_REACHED_TEXT =
  'The owning turn was interrupted before this child agent was admitted; the call never ran.';

/**
 * The live background arm's started receipt, shared with the recovery
 * gap fill's background-orphan branch: one sentence naming the child's
 * kind, the task the model should track and exactly how results land on
 * it.
 */
export function hostedChildBackgroundStartedText(
  kind: 'child_agent' | 'workflow',
  taskId: string,
): string {
  return `${childKindLabel(kind)} started in the background as ${taskId}; the task surface stays current with it. A completed child delivers its result as a durable notification input; a failed or cancelled child produces no notification — read the task surface instead of waiting.`;
}
