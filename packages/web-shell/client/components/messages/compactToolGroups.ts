/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  ToolGroupMessage as DaemonToolGroupMessage,
  Message,
  ACPToolCall,
  PermissionRequest,
} from '../../adapters/types';
import { isAgentOnlyToolGroup } from '../../adapters/parallelAgentGrouping';
import {
  isCompletedAskUserQuestion,
  toolContainsCallId,
} from './toolFormatting';
import { getMcpAppDisplay } from './McpApp';
import { summaryRunId } from '../summaryRunId';

function isForceExpandGroup(
  msg: Message,
  pendingApproval: PermissionRequest | null,
): boolean {
  if (msg.role !== 'tool_group') return false;
  if (
    pendingApproval?.toolCallId &&
    msg.tools.some((t) => toolContainsCallId(t, pendingApproval.toolCallId!))
  )
    return true;
  return false;
}

function isStandaloneTool(tool: ACPToolCall): boolean {
  return isCompletedAskUserQuestion(tool) || !!getMcpAppDisplay(tool.rawOutput);
}

export function splitStandaloneToolGroups(messages: Message[]): Message[] {
  const result: Message[] = [];
  let changed = false;

  for (const message of messages) {
    if (
      message.role !== 'tool_group' ||
      message.tools.length < 2 ||
      !message.tools.some(isStandaloneTool)
    ) {
      result.push(message);
      continue;
    }

    changed = true;
    let segment: ACPToolCall[] = [];
    let segmentIndex = 0;
    const pushSegment = (tools: ACPToolCall[]) => {
      if (tools.length === 0) return;
      result.push({
        ...message,
        id:
          segmentIndex++ === 0
            ? message.id
            : `${message.id}-${tools[0]!.callId}`,
        tools,
      });
    };

    for (const tool of message.tools) {
      if (isStandaloneTool(tool)) {
        pushSegment(segment);
        segment = [];
        pushSegment([tool]);
      } else {
        segment.push(tool);
      }
    }
    pushSegment(segment);
  }

  return changed ? result : messages;
}

export function mergeCompactToolGroups(
  messages: Message[],
  pendingApproval: PermissionRequest | null,
): Message[] {
  const result: Message[] = [];
  let i = 0;

  const isMergedToolGroup = (m: Message): boolean =>
    m.role === 'tool_group' &&
    !isForceExpandGroup(m, pendingApproval) &&
    !m.tools.some(isStandaloneTool);

  while (i < messages.length) {
    const msg = messages[i];
    const isThinking = msg.role === 'thinking';

    if (!isThinking && !isMergedToolGroup(msg)) {
      result.push(msg);
      i++;
      continue;
    }

    // A run of thinking + adjacent tool groups aggregates into one summary,
    // keeping the original interleaved order.
    const run: Message[] = [];
    let lastRunIdx = i - 1;
    let j = i;
    while (j < messages.length) {
      const next = messages[j];
      if (next.role === 'thinking' || isMergedToolGroup(next)) {
        run.push(next);
        lastRunIdx = j;
        j++;
        continue;
      }
      break;
    }

    const tools = run
      .filter((m): m is DaemonToolGroupMessage => m.role === 'tool_group')
      .flatMap((group) => group.tools);
    if (
      tools.length === 0 ||
      run.length <= 1 ||
      (run.length >= 2 && run.every(isAgentOnlyToolGroup))
    ) {
      // A lone thought or tool stays a standalone row: only multi-item runs
      // aggregate into a summary. A parallel-agent-only run keeps its direct
      // x/x row; it nests only when thinking or other tools join the run.
      for (const item of run) result.push(item);
      i = lastRunIdx + 1;
      continue;
    }

    // Each thought remembers the tool that follows it. Consecutive agents may
    // later render as one row anchored at the first agent; launch narration
    // bound to later agents follows that aggregate row.
    const thoughts: NonNullable<DaemonToolGroupMessage['thoughts']> = [];
    const thoughtsAwaitingTool: Array<(typeof thoughts)[number]> = [];
    for (const item of run) {
      if (item.role === 'thinking') {
        const thought = {
          id: item.id,
          content: item.content,
          ...(item.isStreaming === true ? { isStreaming: true } : {}),
          ...(item.parentToolCallId
            ? { parentToolCallId: item.parentToolCallId }
            : {}),
          // Carry persisted records so a folded thought can still be resolved
          // back to this group from the trajectory panel (compact mode removes
          // the standalone thinking row).
          ...(item.sourceRecordIds
            ? { sourceRecordIds: item.sourceRecordIds }
            : {}),
          ...(item.segmentId ? { segmentId: item.segmentId } : {}),
        };
        thoughts.push(thought);
        thoughtsAwaitingTool.push(thought);
      } else if (item.role === 'tool_group' && item.tools.length > 0) {
        const firstToolCallId = item.tools[0]!.callId;
        for (const thought of thoughtsAwaitingTool) {
          thought.beforeToolCallId = firstToolCallId;
        }
        thoughtsAwaitingTool.length = 0;
      }
    }
    // Union of the run's persisted records keeps occurrence disambiguation
    // working after the fold (the original tool_group rows no longer exist).
    const sourceRecordIds = [
      ...new Set(run.flatMap((member) => member.sourceRecordIds ?? [])),
    ];
    const omittedArtifacts = run.flatMap(
      (member) => member.omittedArtifacts ?? [],
    );
    result.push({
      // Synthetic id so the aggregated group never collides with an original
      // message key: React then remounts instead of carrying the expanded
      // summary state into non-compact mode.
      id: summaryRunId(run[0]!.id),
      role: 'tool_group',
      tools,
      ...(thoughts.length > 0 ? { thoughts } : {}),
      ...(sourceRecordIds.length > 0 ? { sourceRecordIds } : {}),
      ...(omittedArtifacts.length > 0 ? { omittedArtifacts } : {}),
      timestamp: run[0]!.timestamp,
    });
    i = lastRunIdx + 1;
  }

  return result;
}
