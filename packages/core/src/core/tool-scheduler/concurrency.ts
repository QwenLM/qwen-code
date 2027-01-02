/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { ToolNames, canonicalToolName } from '../../tools/tool-names.js';
import { CONCURRENCY_SAFE_KINDS, Kind } from '../../tools/tools.js';
import { isShellCommandReadOnly } from '../../utils/shellReadOnlyChecker.js';
import type { ScheduledToolCall } from '../coreToolScheduler.js';
import {
  partitionByConcurrencySafety,
  type ConcurrencyBatch,
} from '../tool-concurrency-partition.js';
import type { ToolCallRequestInfo } from '../turn.js';

/**
 * Returns true if a tool call can safely execute concurrently with other
 * safe tools (no side effects, no shared mutable state). Code Mode Bash
 * calls use a separate source-aware rule because the model explicitly
 * batches independent calls. Shared by every caller that partitions a batch,
 * so they all parallelize exactly the same set of tools.
 *
 * `kind` is the resolved tool's {@link Kind}; pass `undefined` when the tool
 * cannot be resolved from the registry, which is treated as unsafe (the call
 * runs sequentially).
 */
export function isToolCallConcurrencySafe(
  name: string,
  kind: Kind | undefined,
  args: unknown,
  source?: ToolCallRequestInfo['source'],
): boolean {
  const canonicalName = canonicalToolName(name);
  // Skills register hooks and change session permissions.
  if (canonicalName === ToolNames.SKILL) return false;
  // Agent tools spawn independent sub-agents with no shared state.
  if (canonicalName === ToolNames.AGENT) return true;
  // Code Mode lets the model batch independent shell calls explicitly.
  if (
    source === 'code_mode' &&
    canonicalName === ToolNames.SHELL &&
    kind === Kind.Execute
  ) {
    return true;
  }
  // Shell commands: check if the command is read-only (e.g., git log, cat).
  // Uses the synchronous regex+shell-quote checker (not the async AST-based
  // one) because partitioning runs synchronously. It is deliberately more
  // conservative than the AST version used for permission decisions.
  if (kind === Kind.Execute) {
    const command = (args as { command?: string } | undefined)?.command;
    if (typeof command !== 'string') return false;
    try {
      return isShellCommandReadOnly(command);
    } catch {
      return false; // fail-closed
    }
  }
  if (kind === undefined) return false;
  return CONCURRENCY_SAFE_KINDS.has(kind);
}

/**
 * Returns true if a scheduled tool call can safely execute concurrently
 * with other safe tools (no side effects, no shared mutable state). A call
 * whose input a hook replaced is judged by that input alone: the Code Mode
 * exemption assumes the model's own commands.
 */
function isConcurrencySafe(
  call: ScheduledToolCall,
  replacedInput: boolean,
): boolean {
  return isToolCallConcurrencySafe(
    call.request.name,
    call.tool.kind,
    call.request.args,
    replacedInput ? undefined : call.request.source,
  );
}

export function partitionToolCalls(
  calls: ScheduledToolCall[],
  replacedInputCallIds: ReadonlySet<string>,
): Array<ConcurrencyBatch<ScheduledToolCall>> {
  return partitionByConcurrencySafety(calls, (call) =>
    isConcurrencySafe(call, replacedInputCallIds.has(call.request.callId)),
  );
}
