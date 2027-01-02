/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  LoopReason,
  LoopType,
} from '@qwen-code/qwen-code-core/telemetry/types.js';
import {
  LOOP_DETECTED_FALLBACK_MESSAGE,
  describeLoopStop,
  formatInteractiveLoopDetectedMessage,
  formatLoopDetectedMessage,
} from './loop-detected-message.js';

describe('formatLoopDetectedMessage', () => {
  it('names the explicit cap and its value in settings.json', () => {
    expect(
      formatLoopDetectedMessage({
        loopType: LoopType.TURN_TOOL_CALL_CAP,
        loopReason: LoopReason.EXPLICIT_CAP,
        toolCallCount: 4,
        toolCallLimit: 3,
      }),
    ).toBe(
      'Loop detection halted the run (turn_tool_call_cap: the turn reached the per-turn tool-call limit set by `model.maxToolCallsPerTurn` (3)). Raise `model.maxToolCallsPerTurn` in `settings.json`, or set it to 0 to disable the cap.',
    );
  });

  it('distinguishes the default per-turn safety cap and includes toolCallSummary', () => {
    const message = formatLoopDetectedMessage({
      loopType: LoopType.TURN_TOOL_CALL_CAP,
      loopReason: LoopReason.DEFAULT_CAP,
      toolCallCount: 1001,
      toolCallLimit: 1000,
      toolCallSummary:
        'read_file ×759, grep_search ×217, 0 writes, repeated read: autofix-pr.ts ×161',
    });
    expect(message).toBe(
      'Loop detection halted the run (turn_tool_call_cap: the turn reached the default per-turn safety limit (1000 tool calls)). Tool calls: read_file ×759, grep_search ×217, 0 writes, repeated read: autofix-pr.ts ×161. Continue with a follow-up instruction, or set `model.maxToolCallsPerTurn` in `settings.json` to adjust the limit (0 disables it).',
    );
    expect(message).not.toContain('limit set by `model.maxToolCallsPerTurn`');
  });

  it('appends toolCallSummary for explicit_cap when present', () => {
    const message = formatLoopDetectedMessage({
      loopType: LoopType.TURN_TOOL_CALL_CAP,
      loopReason: LoopReason.EXPLICIT_CAP,
      toolCallCount: 51,
      toolCallLimit: 50,
      toolCallSummary: 'read_file ×51, 0 writes, repeated read: a.ts ×10',
    });
    expect(message).toContain(
      'Tool calls: read_file ×51, 0 writes, repeated read: a.ts ×10.',
    );
    expect(message).toContain('in `settings.json`');
  });

  it('names the provider id breaker', () => {
    expect(
      formatLoopDetectedMessage({
        loopType: LoopType.GLOBAL_TOOL_CALL_DUPLICATE,
        loopReason: LoopReason.PROVIDER_DUPLICATE_ID,
      }),
    ).toBe(
      'Loop detection halted the run (global_tool_call_duplicate: the provider replayed a tool call id that had already run).',
    );
  });

  it('explains a stalled tool sequence without recommending a larger cap', () => {
    const message = formatLoopDetectedMessage({
      loopType: LoopType.STALLED_TOOL_CALLS,
    });
    expect(message).toContain('no progress');
    expect(message).not.toContain('maxToolCallsPerTurn');
  });

  it('names the empty task_list polling breaker', () => {
    expect(
      formatLoopDetectedMessage({
        loopType: LoopType.EMPTY_TASK_LIST_LOOP,
      }),
    ).toBe(
      'Loop detection halted the run (empty_task_list_loop: task_list repeatedly returned an empty task list with no other progress).',
    );
  });

  it('gives no cause for a stop of unknown type', () => {
    expect(formatLoopDetectedMessage(undefined)).toBe(
      'Loop detection halted the run.',
    );
    expect(
      formatLoopDetectedMessage({
        loopType: 'consecutive_identical_tool_calls' as LoopType,
      }),
    ).toBe('Loop detection halted the run.');
  });
});

describe('describeLoopStop', () => {
  it('needs a known loop type', () => {
    expect(describeLoopStop(undefined)).toBeUndefined();
    expect(
      describeLoopStop({ loopReason: LoopReason.EXPLICIT_CAP }),
    ).toBeUndefined();
  });

  it('drops the number from the cap label when the limit is missing', () => {
    expect(describeLoopStop({ loopType: LoopType.TURN_TOOL_CALL_CAP })).toBe(
      'the turn reached the per-turn tool-call limit set by `model.maxToolCallsPerTurn`',
    );
  });
});

describe('formatInteractiveLoopDetectedMessage', () => {
  it('keeps the generic sentence without a loop type', () => {
    expect(formatInteractiveLoopDetectedMessage(undefined)).toBe(
      LOOP_DETECTED_FALLBACK_MESSAGE,
    );
  });

  it('uses the headless explanation when the loop type is known', () => {
    const stop = {
      loopType: LoopType.TURN_TOOL_CALL_CAP,
      loopReason: LoopReason.EXPLICIT_CAP,
      toolCallLimit: 3,
    };
    expect(formatInteractiveLoopDetectedMessage(stop)).toBe(
      formatLoopDetectedMessage(stop),
    );
  });

  it('shows the paused wind-down notice for a graceful cap stop', () => {
    const stop = {
      loopType: LoopType.TURN_TOOL_CALL_CAP,
      loopReason: LoopReason.EXPLICIT_CAP,
      toolCallCount: 4,
      toolCallLimit: 3,
      turnToolCallCapWindDown: true as const,
    };
    const expected =
      'Reached the per-turn tool-call limit (3 tool calls, stopped at 4). The turn is paused after a wind-down summary; send a new instruction to continue.';
    expect(formatLoopDetectedMessage(stop)).toBe(expected);
    expect(formatInteractiveLoopDetectedMessage(stop)).toBe(expected);
  });
});
