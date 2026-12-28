/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { Mock } from 'vitest';
import { ApprovalMode } from '../config/approval-mode.js';
import type { Config } from '../config/config.js';
import {
  DEFAULT_TRUNCATE_TOOL_OUTPUT_LINES,
  DEFAULT_TRUNCATE_TOOL_OUTPUT_THRESHOLD,
} from '../config/config-constants.js';
import { SyntheticOutputTool } from '../tools/syntheticOutput.js';
import { ToolNames } from '../tools/tool-names.js';
import type { ToolRegistry } from '../tools/tool-registry.js';
import { ToolErrorType } from '../utils/tool-error-type.js';
import { CoreToolScheduler } from './coreToolScheduler.js';
import type { ToolCall } from './coreToolScheduler.js';
import type { ToolCallRequestInfo } from './turn.js';

function createTruncationTestScheduler(tool: SyntheticOutputTool) {
  const toolRegistry = {
    getTool: () => tool,
    ensureTool: async () => tool,
    getAllToolNames: () => [tool.name],
    getFunctionDeclarations: () => [],
    tools: new Map(),
  } as unknown as ToolRegistry;
  const config = {
    getSessionId: () => 'test-session-id',
    getUsageStatisticsEnabled: () => true,
    getDebugMode: () => false,
    getApprovalMode: () => ApprovalMode.AUTO_EDIT,
    getPrePlanMode: () => ApprovalMode.DEFAULT,
    getPlanExecutionMode: () => undefined,
    getPermissionsAllow: () => [],
    getPermissionsDeny: () => undefined,
    getContentGeneratorConfig: () => ({
      model: 'test-model',
      authType: 'gemini',
    }),
    getShellExecutionConfig: () => ({ terminalWidth: 90, terminalHeight: 30 }),
    storage: { getProjectTempDir: () => '/tmp' },
    getTruncateToolOutputThreshold: () =>
      DEFAULT_TRUNCATE_TOOL_OUTPUT_THRESHOLD,
    getTruncateToolOutputLines: () => DEFAULT_TRUNCATE_TOOL_OUTPUT_LINES,
    getToolRegistry: () => toolRegistry,
    getUseModelRouter: () => false,
    getLlmClient: () => null,
    getChatRecordingService: () => undefined,
    getMessageBus: vi.fn().mockReturnValue(undefined),
    getDisableAllHooks: vi.fn().mockReturnValue(true),
    isInteractive: () => true,
  } as unknown as Config;
  const onAllToolCallsComplete = vi.fn();
  const onToolCallsUpdate = vi.fn();
  const scheduler = new CoreToolScheduler({
    config,
    getPreferredEditor: () => 'vscode',
    onEditorClose: vi.fn(),
    onAllToolCallsComplete,
    onToolCallsUpdate,
  });
  return { scheduler, onAllToolCallsComplete };
}

function toolRequest(
  callId: string,
  name: string,
  args: Record<string, unknown>,
  prompt_id: string,
): ToolCallRequestInfo {
  return { callId, name, args, isClientInitiated: false, prompt_id };
}

function scheduleBatch(
  scheduler: CoreToolScheduler,
  ...requests: ToolCallRequestInfo[]
): Promise<void> {
  return scheduler.schedule(requests, new AbortController().signal);
}

function firstBatch(onAllToolCallsComplete: Mock): ToolCall[] {
  return onAllToolCallsComplete.mock.calls[0][0] as ToolCall[];
}

function lastBatch(callback: Mock): ToolCall[] {
  return callback.mock.calls.at(-1)?.[0] as ToolCall[];
}

function expectStatus<S extends ToolCall['status']>(
  call: ToolCall | undefined,
  status: S,
): asserts call is Extract<ToolCall, { status: S }> {
  expect(call?.status).toBe(status);
  if (call?.status !== status) throw new Error(`expected a ${status} call`);
}

const structuredOutputTool = () =>
  new SyntheticOutputTool({
    type: 'object',
    properties: { files: { type: 'array', items: { type: 'string' } } },
    required: ['files'],
  });

async function completeTruncationCall(
  tool: SyntheticOutputTool,
  args: Record<string, unknown>,
  promptId: string,
  wasOutputTruncated: boolean,
  flags: Partial<ToolCallRequestInfo> = {},
): Promise<ToolCall> {
  const { scheduler, onAllToolCallsComplete } =
    createTruncationTestScheduler(tool);
  await scheduleBatch(scheduler, {
    ...toolRequest('1', tool.name, args, promptId),
    wasOutputTruncated,
    ...flags,
  });
  await vi.waitFor(() => expect(onAllToolCallsComplete).toHaveBeenCalled());
  const completedCalls = firstBatch(onAllToolCallsComplete);
  expect(completedCalls).toHaveLength(1);
  return completedCalls[0];
}

describe('CoreToolScheduler truncated structured_output protection', () => {
  it('rejects a truncated structured_output call even when repaired args pass validation', async () => {
    const completedCall = await completeTruncationCall(
      structuredOutputTool(),
      { files: ['a.ts', 'b.ts', 'c.t'] },
      'prompt-id-structured-truncated',
      true,
      { hadIncompleteArguments: true },
    );
    expectStatus(completedCall, 'error');
    const message = completedCall.response.error?.message ?? '';
    expect(message).toContain('truncated due to max_tokens limit');
    expect(message).toContain('structured_output');
    expect(message).not.toContain('Structured output accepted');
    expect(completedCall.response.errorType).toBe(
      ToolErrorType.OUTPUT_TRUNCATED,
    );
    expect(
      completedCall.response.responseParts[0].functionResponse?.response?.[
        'error'
      ],
    ).toContain('truncated due to max_tokens limit');
  });

  it('rejects a structured_output call with incomplete arguments without blaming max_tokens', async () => {
    const { scheduler, onAllToolCallsComplete } = createTruncationTestScheduler(
      structuredOutputTool(),
    );
    await scheduler.schedule(
      [
        {
          callId: 'structured-incomplete-1',
          name: ToolNames.STRUCTURED_OUTPUT,
          args: { files: ['a.ts'] },
          isClientInitiated: false,
          prompt_id: 'prompt-id-structured-incomplete',
          hadIncompleteArguments: true,
        },
      ],
      new AbortController().signal,
    );
    await vi.waitFor(() => expect(onAllToolCallsComplete).toHaveBeenCalled());
    const completedCall = firstBatch(onAllToolCallsComplete)[0];
    expectStatus(completedCall, 'error');
    expect(completedCall.response.error?.message).toContain(
      'arguments arrived incomplete',
    );
    expect(completedCall.response.error?.message).toContain(
      'structured_output',
    );
    expect(completedCall.response.error?.message).toContain(
      'malformed generation',
    );
    expect(completedCall.response.error?.message).not.toContain(
      'truncated due to max_tokens limit',
    );
    expect(completedCall.response.errorType).toBe(
      ToolErrorType.INVALID_TOOL_PARAMS,
    );
  });

  it('injects the structured-output truncation directive after three rejected submissions', async () => {
    const { scheduler, onAllToolCallsComplete } = createTruncationTestScheduler(
      structuredOutputTool(),
    );
    const messages: string[] = [];

    for (let i = 1; i <= 3; i++) {
      await scheduleBatch(scheduler, {
        ...toolRequest(
          `structured-output-${i}`,
          ToolNames.STRUCTURED_OUTPUT,
          { files: ['a.ts'] },
          `prompt-id-structured-${i}`,
        ),
        wasOutputTruncated: true,
        hadIncompleteArguments: true,
        outputBudgetAtTruncation: { usedTokens: 4096, limitTokens: 4096 },
      });
      await vi.waitFor(() =>
        expect(onAllToolCallsComplete).toHaveBeenCalledTimes(i),
      );
      const completedCall = lastBatch(onAllToolCallsComplete)?.[0];
      expectStatus(completedCall, 'error');
      messages.push(completedCall.response.error?.message ?? '');
    }

    expect(messages[0]).toContain('truncated due to max_tokens limit');
    expect(messages[0]).toContain('used 4096 of the 4096-token output limit');
    expect(messages[0]).not.toContain('No single response can carry');
    expect(messages[0]).not.toContain('size each part');
    expect(messages[0]).not.toContain('RETRY LOOP DETECTED');
    expect(messages[1]).not.toContain('RETRY LOOP DETECTED');
    expect(messages[2]).toContain('RETRY LOOP DETECTED');
    expect(messages[2]).toContain('truncated structured_output');
    expect(messages[2]).not.toContain('truncated file write');
  });

  it('injects the incomplete-args structured-output directive after repeated malformed submissions', async () => {
    const { scheduler, onAllToolCallsComplete } = createTruncationTestScheduler(
      structuredOutputTool(),
    );
    const messages: string[] = [];

    for (let i = 1; i <= 3; i++) {
      await scheduler.schedule(
        [
          {
            callId: `structured-incomplete-loop-${i}`,
            name: ToolNames.STRUCTURED_OUTPUT,
            args: { files: ['a.ts'] },
            isClientInitiated: false,
            prompt_id: `prompt-id-structured-incomplete-loop-${i}`,
            hadIncompleteArguments: true,
          },
        ],
        new AbortController().signal,
      );
      await vi.waitFor(() =>
        expect(onAllToolCallsComplete).toHaveBeenCalledTimes(i),
      );
      const completedCall = lastBatch(onAllToolCallsComplete)?.[0];
      expectStatus(completedCall, 'error');
      messages.push(completedCall.response.error?.message ?? '');
    }

    expect(messages[0]).toContain('arguments arrived incomplete');
    expect(messages[0]).not.toContain('RETRY LOOP DETECTED');
    expect(messages[1]).not.toContain('RETRY LOOP DETECTED');
    expect(messages[2]).toContain('RETRY LOOP DETECTED');
    expect(messages[2]).toContain('incomplete structured_output');
    expect(messages[2]).not.toContain('incomplete file write');
    expect(messages[2]).not.toContain('truncated');
  });

  it('accepts a complete structured_output call in a truncated response', async () => {
    const completedCall = await completeTruncationCall(
      structuredOutputTool(),
      { files: ['a.ts', 'b.ts'] },
      'prompt-id-structured-complete-under-max-tokens',
      true,
    );
    expect(completedCall.status).toBe('success');
  });

  it('rejects a truncated structured_output call with empty arguments even without a marker', async () => {
    const tool = new SyntheticOutputTool({
      type: 'object',
      properties: { summary: { type: 'string' } },
    });
    const completedCall = await completeTruncationCall(
      tool,
      {},
      'prompt-id-structured-empty-under-max-tokens',
      true,
    );
    expectStatus(completedCall, 'error');
    expect(completedCall.response.errorType).toBe(
      ToolErrorType.OUTPUT_TRUNCATED,
    );
    expect(completedCall.response.error?.message).toContain(
      'truncated due to max_tokens limit',
    );
  });

  it('accepts a complete empty structured_output payload when arguments were observed complete', async () => {
    const tool = new SyntheticOutputTool({
      type: 'object',
      properties: { summary: { type: 'string' } },
    });
    const completedCall = await completeTruncationCall(
      tool,
      {},
      'prompt-id-structured-empty-complete',
      true,
      { hadCompleteArguments: true },
    );
    expect(completedCall.status).toBe('success');
  });

  it('allows a complete structured_output call when no truncation was flagged', async () => {
    const completedCall = await completeTruncationCall(
      structuredOutputTool(),
      { files: ['a.ts'] },
      'prompt-id-structured-ok',
      false,
    );
    expect(completedCall.status).toBe('success');
  });
});
