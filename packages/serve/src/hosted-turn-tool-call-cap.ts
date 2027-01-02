/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  isAttemptRestartEvent,
  LlmEventType,
  type ServerLlmLoopDetectedEvent,
  type ServerLlmStreamEvent,
} from '@qwen-code/qwen-code-core/core/turn.js';
import type { ChatRecord } from '@qwen-code/qwen-code-core/services/chatRecordingService.js';
import type { TurnToolCallCap } from '@qwen-code/qwen-code-core/services/turn-tool-call-cap.js';
import {
  LoopReason,
  LoopType,
} from '@qwen-code/qwen-code-core/telemetry/types.js';

export type HostedLoopStop = NonNullable<ServerLlmLoopDetectedEvent['value']>;

export function hostedLoopStopMessage(stop?: HostedLoopStop): string {
  if (stop?.loopType !== LoopType.TURN_TOOL_CALL_CAP)
    return 'Loop detection halted the Hosted Harness turn.';
  const summaryText =
    typeof stop.toolCallSummary === 'string' && stop.toolCallSummary.trim()
      ? ` Tool calls: ${stop.toolCallSummary.trim()}.`
      : '';
  if (stop.loopReason === LoopReason.DEFAULT_CAP) {
    const limit =
      stop.toolCallLimit === undefined
        ? ''
        : ` (${stop.toolCallLimit} tool calls)`;
    return `The turn reached the default per-turn safety limit${limit}.${summaryText} Continue with a follow-up instruction, or set \`model.maxToolCallsPerTurn\` in \`settings.json\` to adjust the limit (0 disables it).`;
  }
  const limit =
    stop.toolCallLimit === undefined ? '' : ` (${stop.toolCallLimit})`;
  return `The turn reached the per-turn tool-call limit set by \`model.maxToolCallsPerTurn\`${limit}.${summaryText} Raise \`model.maxToolCallsPerTurn\` in \`settings.json\`, or set it to 0 to disable the cap.`;
}

export class HostedLoopDetectedError extends Error {
  readonly code = 'loop_detected';

  constructor(readonly detail?: HostedLoopStop) {
    super(hostedLoopStopMessage(detail));
  }
}

export function countPreparedHostedToolCall(
  cap: TurnToolCallCap,
  identifiers: Set<string>,
  event: ServerLlmStreamEvent,
): HostedLoopDetectedError | undefined {
  if (isAttemptRestartEvent(event)) identifiers.clear();
  if (event.type === LlmEventType.ToolCallRequest && event.value.callId) {
    if (identifiers.has(event.value.callId)) return undefined;
    identifiers.add(event.value.callId);
  }
  if (
    cap.check(
      event.type === LlmEventType.ModelFallback
        ? { type: LlmEventType.Retry }
        : event,
    )
  ) {
    return new HostedLoopDetectedError({
      loopType: LoopType.TURN_TOOL_CALL_CAP,
      ...cap.getStop(),
    });
  }
  return undefined;
}

function modelCallParts(record: ChatRecord) {
  return record.type === 'assistant' && !record.clientInitiatedSkills
    ? (record.message?.parts ?? [])
    : [];
}

export function consumedHostedToolCalls(
  records: readonly ChatRecord[],
  promptId: string,
  options: {
    throughSequence?: number;
    messageSequence?: (uuid: string) => number | undefined;
    stopBoundary?: (throughSequence: number) => number | undefined;
  },
): number {
  const turn = records.filter((record) => record.daemonPromptId === promptId);
  const lastBatch = turn.findLast((record) =>
    modelCallParts(record).some((part) => part.functionCall),
  );
  // A recovered batch resumes from its committed assistant request, not from
  // later journal entries that may belong to a Stop-hook continuation.
  const through =
    options.throughSequence ??
    (lastBatch && options.messageSequence?.(lastBatch.uuid)) ??
    Infinity;
  const after = options.stopBoundary?.(through) ?? 0;
  let total = 0;
  for (let index = turn.length - 1; index >= 0; index--) {
    const record = turn[index]!;
    const sequence = options.messageSequence?.(record.uuid);
    if (sequence !== undefined && sequence > through) continue;
    if (
      (sequence !== undefined && sequence <= after) ||
      record.subtype === 'mid_turn_user_message'
    )
      break;
    // The assistant batch is durable before its tools run. Counting results
    // too would double-count completed calls and miss pending ones on resume.
    const identifiers = new Set<string>();
    for (const { functionCall } of modelCallParts(record)) {
      if (!functionCall) continue;
      const { id } = functionCall;
      if (id && identifiers.has(id)) continue;
      if (id) identifiers.add(id);
      total++;
    }
  }
  return total;
}
