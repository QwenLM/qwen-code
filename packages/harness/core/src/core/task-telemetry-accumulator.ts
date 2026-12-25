/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import type { outputLimitRecoverySkipReason } from './query-recovery.js';
import { EVENT_NAMES } from '../telemetry/eventNames.js';

import { publishQueryFact } from './query-facts.js';

import type {
  TurnHookModule,
  TurnStepResult,
  TurnStepStream,
} from './turn-hooks.js';
import type { ModelRequestRunnerEvent } from '../model-request/types.js';
import type { Config } from '../config/config.js';
import { getThinkingTokenCount } from '../protocol/provider/usage-converter.js';
import type { ToolResultBlock } from './tool-result.js';
import type { ModelToolUseBlock } from '../provider/event/modelCompleteEvent.js';
import type { QueuedCommand } from '../services/messageQueueManager.js';
import type { TaskTrigger } from '../input/prompt-event.js';
import {
  buildTaskEndedAttributes,
  type TaskEndedReportParams,
} from './task-event.js';
import { recordCliTaskTotals } from './session-statistics.js';
import {
  recordTurnEpilogue,
  type LastTurnEpilogue,
} from './turn-epilogue-store.js';

const PERMISSION_DENIAL_KINDS = new Set([
  'user-rejected',
  'permission-rule',
  'automode-blocked',
]);

/** One accumulator for per-query telemetry; no agent execution decisions. */
export class TaskTelemetryAccumulator {
  readonly turnHookModule: TurnHookModule = {
    id: 'task-telemetry',
    register: (on) => {
      on('turn.step', (_context, input, next) =>
        this.observeModelStep(next(input)),
      );
    },
  };
  private totalCredits = 0;
  private totalOriginalCredits = 0;
  toolCallCount = 0;
  toolNames = new Set<string>();
  toolErrorCount = 0;
  thoughtCount = 0;
  loopDetected = false;
  retryCount = 0;
  outputLimitHitCount = 0;
  outputLimitSkipReason?: ReturnType<typeof outputLimitRecoverySkipReason>;
  outputLimitRecoveryAttemptCount = 0;
  outputLimitRecoverySuccessCount = 0;
  outputLimitEscalationAttemptCount = 0;
  compactionCount = 0;
  approvalCount = 0;
  approvalRejectedCount = 0;
  totalThinkingTokens = 0;
  ttftSumMs = 0;
  firstTtftMs?: number;
  // Only the first request describes whether the task started with a warm cache.
  firstRequestCacheReadTokens?: number;

  private steerCount = 0;
  private linesAdded = 0;
  private linesRemoved = 0;
  private readonly deniedToolNames = new Set<string>();

  constructor(
    private readonly config: Config | undefined,
    private readonly sessionId: string,
  ) {}

  private async *observeModelStep(stream: TurnStepStream): TurnStepStream {
    const startedAt = Date.now();
    let firstStreamAt: number | undefined;
    let completed = false;
    let result: TurnStepResult;
    const recordTtft = () => {
      if (firstStreamAt === undefined) return;
      const ttftMs = firstStreamAt - startedAt;
      this.firstTtftMs ??= ttftMs;
      this.ttftSumMs += ttftMs;
    };
    try {
      while (true) {
        let item: IteratorResult<ModelRequestRunnerEvent, TurnStepResult>;
        try {
          item = await stream.next();
        } catch (error) {
          recordTtft();
          throw error;
        }
        if (item.done) {
          completed = true;
          result = item.value;
          break;
        }
        yield item.value;
        // Count consumed events even when a later read fails. Closing at
        // the yield does not count that event, matching query consumption.
        if (item.value.type === 'stream_event') {
          firstStreamAt ??= Date.now();
          const event = item.value.event;
          if (
            event.type === 'content_block_delta' &&
            event.delta.type === 'thinking_delta'
          )
            this.thoughtCount++;
        } else if (
          item.value.type === 'system' &&
          item.value.subtype === 'api_retry'
        ) {
          this.retryCount++;
        }
      }
    } finally {
      if (!completed) await stream.return(undefined as never);
    }
    // A consumer closing the generator skips settlement. A returned interrupted
    // snapshot settles task statistics; a read failure settles only consumed TTFT.
    recordTtft();
    this.recordModelStep(result);
    return result;
  }

  private recordModelStep(result: TurnStepResult): void {
    const { usage, toolUses } = result;
    if (usage) {
      this.firstRequestCacheReadTokens ??=
        typeof usage.cache_read_input_tokens === 'number'
          ? usage.cache_read_input_tokens
          : 0;
      this.totalThinkingTokens += getThinkingTokenCount(usage);
      if (typeof usage.credits === 'number' && Number.isFinite(usage.credits)) {
        this.totalCredits += usage.credits;
      }
      if (
        typeof usage.original_credits === 'number' &&
        Number.isFinite(usage.original_credits)
      ) {
        this.totalOriginalCredits += usage.original_credits;
      }
    }
    this.toolCallCount += toolUses.length;
    for (const tool of toolUses) this.toolNames.add(tool.name);
  }

  reportTaskEnded(trigger: TaskTrigger, params: TaskEndedReportParams): void {
    const finished = { ...params, ...this.taskFields() };
    recordCliTaskTotals(finished);
    const attributes = buildTaskEndedAttributes(finished);
    publishQueryFact(EVENT_NAMES.TASK_ENDED, attributes, this.config);

    if (params.prompt_id !== undefined) {
      this.recordTerminal(trigger, params.is_subagent === true, {
        promptId: params.prompt_id,
        taskId: params.task_id,
        terminalReason: params.terminal_reason,
        businessStateFinal: params.business_state_final,
      });
    }
  }

  recordCommands(commands: readonly QueuedCommand[]): void {
    this.steerCount += countUserSteerCommands(commands);
  }

  recordToolResults(
    toolUses: readonly ModelToolUseBlock[],
    results: readonly ToolResultBlock[],
  ): void {
    for (const result of results) {
      if (result.is_error) this.toolErrorCount++;
      // Permission judgments only; cancellation, system failures and loop guards
      // are not user denials. Failed edits contribute no proposed lines.
      if (
        result.toolDenialKind &&
        PERMISSION_DENIAL_KINDS.has(result.toolDenialKind)
      ) {
        this.deniedToolNames.add(
          toolUses.find((tool) => tool.id === result.tool_use_id)?.name ??
            'unknown',
        );
      }
      if (!result.is_error && result.diffStat) {
        this.linesAdded += result.diffStat.model_added_lines;
        this.linesRemoved += result.diffStat.model_removed_lines;
      }
    }
  }

  taskFields() {
    return {
      total_credits: this.totalCredits,
      total_original_credits: this.totalOriginalCredits,
      steer_count: this.steerCount,
      // Model-proposed diffs, excluding user confirmation changes and child tasks.
      lines_added: this.linesAdded,
      lines_removed: this.linesRemoved,
      denied_tool_names: Array.from(this.deniedToolNames),
    };
  }

  recordTerminal(
    trigger: TaskTrigger,
    isSubagent: boolean,
    terminal: Omit<LastTurnEpilogue, 'endedAt' | 'deniedToolNames'>,
  ): void {
    if (!this.config || trigger !== 'user_prompt' || isSubagent) return;
    // Even zero-request cancellations have a human prompt in the transcript.
    // Their snapshot must replace the previous task's rather than break the join.
    recordTurnEpilogue(this.config, this.sessionId, {
      ...terminal,
      endedAt: Date.now(),
      deniedToolNames: Array.from(this.deniedToolNames),
    });
  }
}

/**
 * Counts the user-steering prompts among mid-turn commands. Synthetic inputs
 * (teammate/peer messages, SDK injections, retry prompts) carry `isMeta` or a
 * non-human `origin`, and `shouldQuery: false` is defined as not steering, so
 * only plain human prompts count.
 */
export function countUserSteerCommands(
  commands: readonly QueuedCommand[],
): number {
  let count = 0;
  for (const command of commands) {
    if (command.commandMode !== 'prompt') continue;
    if (command.isMeta === true) continue;
    if (command.shouldQuery === false) continue;
    if (command.origin !== undefined && command.origin.kind !== 'human') {
      continue;
    }
    count++;
  }
  return count;
}
