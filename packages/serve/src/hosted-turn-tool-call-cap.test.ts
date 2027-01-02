/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Part } from '@google/genai';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import { LlmEventType } from '@qwen-code/qwen-code-core/core/turn.js';
import type { ChatRecord } from '@qwen-code/qwen-code-core/services/chatRecordingService.js';
import { TurnToolCallCap } from '@qwen-code/qwen-code-core/services/turn-tool-call-cap.js';
import {
  LoopReason,
  LoopType,
} from '@qwen-code/qwen-code-core/telemetry/types.js';
import { describe, expect, it, vi } from 'vitest';
import {
  consumedHostedToolCalls,
  countPreparedHostedToolCall,
  HostedLoopDetectedError,
} from './hosted-turn-tool-call-cap.js';

vi.mock('@qwen-code/qwen-code-core/telemetry/loggers.js', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  logLoopDetected: vi.fn(),
}));

const promptId = 'prompt';
const messageSequence = (uuid: string) => Number(uuid);
const functionCall = (id: string): Part => ({
  functionCall: { id, name: 'read_file' },
});
const functionResponse = (id: string): Part => ({
  functionResponse: { id, name: 'read_file', response: {} },
});

function record(
  sequence: number,
  parts: Part[],
  options: Partial<ChatRecord> = {},
): ChatRecord {
  return {
    uuid: String(sequence),
    parentUuid: null,
    sessionId: 'session',
    daemonPromptId: promptId,
    timestamp: new Date(0).toISOString(),
    type: 'assistant',
    cwd: '/workspace',
    version: 'hosted-harness/1',
    message: {
      role: options.type === 'assistant' || !options.type ? 'model' : 'user',
      parts,
    },
    ...options,
  };
}

describe('Hosted recovery tool call count', () => {
  it('counts the current turn’s committed model calls once, including pending calls', () => {
    const history = [
      record(1, [functionCall('prior')], { daemonPromptId: 'prior-prompt' }),
      record(2, [functionCall('skill')], { clientInitiatedSkills: true }),
      record(3, [
        functionCall('done'),
        functionCall('done'),
        functionCall('pending'),
      ]),
      record(4, [functionResponse('done')], { type: 'tool_result' }),
      record(5, [functionCall('done')]),
      record(6, [functionResponse('done')], { type: 'tool_result' }),
    ];
    // Call IDs are deduplicated within each assistant response only.
    expect(
      consumedHostedToolCalls(history, promptId, { messageSequence }),
    ).toBe(3);
  });

  it('counts from the last blocking Stop decision up to the prepared request cursor', () => {
    const history = [
      record(2, [functionCall('before-stop')]),
      record(5, [functionCall('within-segment'), functionCall('pending')]),
      record(6, [functionResponse('within-segment')], { type: 'tool_result' }),
      record(9, [functionCall('after-saved-request')]),
    ];
    const stopBoundary = vi.fn((through: number) => (through >= 4 ? 4 : 0));
    expect(
      consumedHostedToolCalls(history, promptId, {
        messageSequence,
        throughSequence: 7,
        stopBoundary,
      }),
    ).toBe(2);
    expect(stopBoundary).toHaveBeenCalledWith(7);
  });

  it('starts fresh after delivered guidance but ignores guidance after the saved cursor', () => {
    const guidance = (sequence: number) =>
      record(sequence, [{ text: 'Guide the current turn' }], {
        type: 'user',
        subtype: 'mid_turn_user_message',
      });
    const history = [
      record(2, [functionCall('before-guidance')]),
      guidance(3),
      record(4, [functionCall('after-guidance')]),
      guidance(6),
    ];
    expect(
      consumedHostedToolCalls(history, promptId, { messageSequence }),
    ).toBe(1);
    expect(
      consumedHostedToolCalls(history, promptId, {
        messageSequence,
        throughSequence: 2,
      }),
    ).toBe(1);
  });
});

it('applies the remaining allowance to prepared model events across a retry', () => {
  const config = { getMaxToolCallsPerTurn: () => 1000 } as Config;
  const cap = new TurnToolCallCap(config);
  cap.reset(promptId, 999);
  const seen = new Set<string>();
  const next = (id: string) =>
    countPreparedHostedToolCall(cap, seen, {
      type: LlmEventType.ToolCallRequest,
      value: {
        callId: id,
        name: 'read_file',
        args: {},
        isClientInitiated: false,
        prompt_id: promptId,
      },
    });
  expect(next('failed-attempt')).toBeUndefined();
  expect(
    countPreparedHostedToolCall(cap, seen, { type: LlmEventType.Retry }),
  ).toBeUndefined();
  expect(next('success')).toBeUndefined();
  expect(next('success')).toBeUndefined();
  const failure = next('over-cap');
  expect(failure).toBeInstanceOf(HostedLoopDetectedError);
  expect(failure).toMatchObject({
    code: 'loop_detected',
    detail: {
      loopType: LoopType.TURN_TOOL_CALL_CAP,
      loopReason: LoopReason.DEFAULT_CAP,
      toolCallCount: 1001,
      toolCallLimit: 1000,
      toolCallSummary: 'read_file ×2, 0 writes',
    },
  });
  expect(failure?.message).toContain(
    'default per-turn safety limit (1000 tool calls)',
  );
  expect(failure?.message).toContain('Tool calls: read_file ×2, 0 writes.');
  expect(failure?.message).toContain('`settings.json`');
});

it('reports explicit_cap when maxToolCallsPerTurn is explicitly configured', () => {
  const config = {
    getMaxToolCallsPerTurn: () => 50,
    isMaxToolCallsPerTurnExplicit: () => true,
  } as Config;
  const cap = new TurnToolCallCap(config);
  cap.reset('prompt-1', 50);
  const failure = countPreparedHostedToolCall(cap, new Set(), {
    type: LlmEventType.ToolCallRequest,
    value: {
      callId: 'over-explicit',
      name: 'read_file',
      args: { file_path: '/repo/src/index.ts' },
      isClientInitiated: false,
      prompt_id: 'prompt-1',
    },
  });
  expect(failure).toBeInstanceOf(HostedLoopDetectedError);
  expect(failure).toMatchObject({
    code: 'loop_detected',
    detail: {
      loopType: LoopType.TURN_TOOL_CALL_CAP,
      loopReason: LoopReason.EXPLICIT_CAP,
      toolCallCount: 51,
      toolCallLimit: 50,
      toolCallSummary: 'read_file ×1, 0 writes',
    },
  });
  expect(failure?.message).toContain('`model.maxToolCallsPerTurn` (50)');
  expect(failure?.message).toContain('Tool calls: read_file ×1, 0 writes.');
  expect(failure?.message).toContain('in `settings.json`');
});
