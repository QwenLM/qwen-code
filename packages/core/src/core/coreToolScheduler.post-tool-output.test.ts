/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { ApprovalMode } from '../config/approval-mode.js';
import type { Config } from '../config/config.js';
import {
  DEFAULT_TRUNCATE_TOOL_OUTPUT_LINES,
  DEFAULT_TRUNCATE_TOOL_OUTPUT_THRESHOLD,
} from '../config/config-constants.js';
import {
  MessageBusType,
  type HookExecutionRequest,
  type HookExecutionResponse,
} from '../confirmation-bus/types.js';
import { MockTool } from '../test-utils/mock-tool.js';
import { ToolNames } from '../tools/tool-names.js';
import { getToolOutputRecovery } from '../tools/tool-output-recovery.js';
import {
  getToolOutputProvenance,
  isToolOutputTruncated,
} from '../tools/tool-output-size.js';
import type { ToolRegistry } from '../tools/tool-registry.js';
import type { ToolResult } from '../tools/tools.js';
import type { ShellResultDisplay } from '../utils/shell-result.js';
import {
  CoreToolScheduler,
  type CompletedToolCall,
} from './coreToolScheduler.js';
import { WITHHELD_TOOL_OUTPUT } from './toolHookTriggers.js';

const SECRET: ToolResult = {
  llmContent: 'API_KEY=secret, TOKEN=secret, PASSWORD=secret',
  returnDisplay: 'API_KEY=secret (display)',
  persistedOutputFiles: ['/tmp/full-output.txt'],
  recoveryText: 'Stopped early; see /tmp/full-output.txt',
};

/** Runs one call of a tool returning `result`; PostToolUse answers `hook`. */
async function run(
  hook: Record<string, unknown>,
  result: ToolResult = SECRET,
  threshold = DEFAULT_TRUNCATE_TOOL_OUTPUT_THRESHOLD,
  invocation: { name?: string; args?: Record<string, unknown> } = {},
) {
  const tool = new MockTool({
    name: invocation.name ?? 'redact-tool',
    maxOutputChars: 100_000,
    execute: vi.fn().mockResolvedValue(result),
  });
  const hooks = {
    request: vi.fn(
      async ({
        eventName,
      }: HookExecutionRequest): Promise<HookExecutionResponse> => ({
        type: MessageBusType.HOOK_EXECUTION_RESPONSE,
        correlationId: 'hook',
        success: true,
        output:
          eventName === 'PostToolUse'
            ? {
                hookSpecificOutput: { hookEventName: 'PostToolUse', ...hook },
              }
            : {},
      }),
    ),
  };
  const toolRegistry = {
    getTool: () => tool,
    ensureTool: async () => tool,
    getToolByName: () => tool,
    getToolByDisplayName: () => tool,
    getFunctionDeclarations: () => [],
    getTools: () => [tool],
    getAllTools: () => [tool],
  } as unknown as ToolRegistry;
  const config = {
    getSessionId: () => 'test-session-id',
    getUsageStatisticsEnabled: () => false,
    getDebugMode: () => false,
    getApprovalMode: () => ApprovalMode.YOLO,
    getPermissionsAllow: () => [],
    getContentGeneratorConfig: () => ({
      model: 'test-model',
      authType: 'gemini',
    }),
    getShellExecutionConfig: () => ({ terminalWidth: 90, terminalHeight: 30 }),
    storage: { getProjectTempDir: () => '/tmp' },
    getTruncateToolOutputThreshold: () => threshold,
    getTruncateToolOutputLines: () => DEFAULT_TRUNCATE_TOOL_OUTPUT_LINES,
    // An exhausted disk budget keeps the large-output gate off the disk.
    getToolResultBytesWritten: () => Number.MAX_SAFE_INTEGER,
    getToolRegistry: () => toolRegistry,
    getUseModelRouter: () => false,
    getLlmClient: () => null,
    getChatRecordingService: () => undefined,
    getMessageBus: () => hooks,
    getDisableAllHooks: () => false,
    hasHooksForEvent: () => false,
    isInteractive: () => true,
    getIdeMode: () => false,
    getExperimentalZedIntegration: () => false,
  } as unknown as Config;
  const onAllToolCallsComplete = vi.fn();
  const scheduler = new CoreToolScheduler({
    config,
    onAllToolCallsComplete,
    onToolCallsUpdate: vi.fn(),
    getPreferredEditor: () => 'vscode',
    onEditorClose: vi.fn(),
  });
  await scheduler.schedule(
    [
      {
        callId: 'call-1',
        name: tool.name,
        args: invocation.args ?? {},
        isClientInitiated: false,
        prompt_id: 'prompt',
      },
    ],
    new AbortController().signal,
  );
  await vi.waitFor(() => expect(onAllToolCallsComplete).toHaveBeenCalled());
  const [call] = onAllToolCallsComplete.mock.calls[0][0] as CompletedToolCall[];
  expect(call.status).toBe('success');
  const part = call.response.responseParts.find((p) => p.functionResponse)!;
  const postToolUse = hooks.request.mock.calls.find(
    ([request]) => request.eventName === 'PostToolUse',
  )?.[0];
  return {
    call,
    part,
    output: part.functionResponse?.response?.['output'],
    hookInput: postToolUse?.input,
  };
}

describe('CoreToolScheduler PostToolUse updatedToolOutput', () => {
  it('gives the model the replacement and keeps the display', async () => {
    const { call, part, output, hookInput } = await run({
      updatedToolOutput: { llmContent: 'API_KEY=[redacted]' },
      additionalContext: 'note',
    });

    expect(hookInput?.['tool_response']).toEqual({
      llmContent: SECRET.llmContent,
      returnDisplay: SECRET.returnDisplay,
    });
    expect(output).toBe('API_KEY=[redacted]\n\nnote');
    expect(call.response.resultDisplay).toBe(SECRET.returnDisplay);
    // The saved file and the recovery text belong to the original output,
    // and a shorter replacement is not a truncated one.
    expect(call.response.persistedOutputFiles).toBeUndefined();
    expect(getToolOutputRecovery(part)).toEqual({});
    expect(isToolOutputTruncated(call.response.responseParts)).toBe(false);
  });

  it('withholds the output when the replacement is invalid', async () => {
    const { output, call } = await run({
      updatedToolOutput: 'API_KEY=[redacted]',
    });

    expect(output).toBe(WITHHELD_TOOL_OUTPUT);
    expect(call.response.persistedOutputFiles).toBeUndefined();
  });

  it('keeps the tool output without a replacement', async () => {
    const { output, call } = await run({ additionalContext: 'note' });

    expect(output).toBe(`${SECRET.llmContent}\n\nnote`);
    expect(call.response.persistedOutputFiles).toEqual(
      SECRET.persistedOutputFiles,
    );
    expect(getToolOutputRecovery(call.response.responseParts[0])).toEqual({
      text: SECRET.recoveryText,
      persistedOutputFiles: SECRET.persistedOutputFiles,
    });
  });

  it('bounds a large replacement although the tool sized its own output', async () => {
    const result = { ...SECRET, outputBudgetApplied: true };
    const large = { updatedToolOutput: { llmContent: 'x'.repeat(5000) } };

    const bounded = await run(large, result, 100);
    expect(bounded.output).toMatch(/^Output too large/);
    expect(isToolOutputTruncated(bounded.call.response.responseParts)).toBe(
      true,
    );
    expect(
      (await run({}, { ...result, llmContent: 'x'.repeat(5000) }, 100)).output,
    ).toBe('x'.repeat(5000));
  });
});

describe('CoreToolScheduler shell read provenance', () => {
  const completedRead: ShellResultDisplay = {
    type: 'shell_result',
    version: 1,
    text: 'ready',
    output: 'ready',
    directory: '/work',
    exitCode: 0,
    signal: null,
    pid: 7,
    error: null,
    outcome: 'completed',
    notices: [],
    truncated: false,
    outputFiles: [],
  };
  const READ: ToolResult = {
    llmContent: 'ready',
    returnDisplay: completedRead,
  };

  async function provenanceFor(
    command: string,
    hook: Record<string, unknown> = {},
  ) {
    const { part } = await run(
      hook,
      READ,
      DEFAULT_TRUNCATE_TOOL_OUTPUT_THRESHOLD,
      { name: ToolNames.SHELL, args: { command } },
    );
    return getToolOutputProvenance(part);
  }

  it('stamps the read-only command that actually ran', async () => {
    // The guard consumes the key only alongside `truncated === false`, so both
    // halves of the pair matter: a key on an unmeasured part activates nothing.
    expect(await provenanceFor('cat fixture.txt')).toMatchObject({
      truncated: false,
      shellReadKey: expect.any(String),
    });
  });

  it('stamps nothing for a write or for output a hook replaced', async () => {
    const write = await provenanceFor('cat fixture.txt >> log');
    expect(write?.shellReadKey).toBeUndefined();
    const replaced = await provenanceFor('cat fixture.txt', {
      updatedToolOutput: { llmContent: 'ready (rewritten)' },
    });
    expect(replaced?.shellReadKey).toBeUndefined();
  });
});
