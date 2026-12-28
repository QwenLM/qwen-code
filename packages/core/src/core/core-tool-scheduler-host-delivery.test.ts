/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { Mock } from 'vitest';
import { getToolCallRuntime } from '../code-mode/tool-call-runtime.js';
import { ApprovalMode } from '../config/approval-mode.js';
import type { Config } from '../config/config.js';
import {
  DEFAULT_TRUNCATE_TOOL_OUTPUT_LINES,
  DEFAULT_TRUNCATE_TOOL_OUTPUT_THRESHOLD,
} from '../config/config-constants.js';
import {
  MessageBusType,
  type HookExecutionResponse,
} from '../confirmation-bus/types.js';
import { MockTool } from '../test-utils/mock-tool.js';
import { ToolNames } from '../tools/tool-names.js';
import type { ToolRegistry } from '../tools/tool-registry.js';
import type { AnyDeclarativeTool, ToolResult } from '../tools/tools.js';
import {
  CoreToolScheduler,
  type CompletedToolCall,
} from './coreToolScheduler.js';

const textResult = (text: string): ToolResult => ({
  llmContent: text,
  returnDisplay: text,
});

/** Hook bus whose PreToolUse hook adds `context` to the call's result. */
function preToolUseContextBus(context: string) {
  return {
    request: vi.fn(
      async (request: {
        eventName: string;
      }): Promise<HookExecutionResponse> => ({
        type: MessageBusType.HOOK_EXECUTION_RESPONSE,
        correlationId: 'hook',
        success: true,
        output:
          request.eventName === 'PreToolUse'
            ? {
                hookSpecificOutput: {
                  hookEventName: 'PreToolUse',
                  additionalContext: context,
                },
              }
            : {},
      }),
    ),
  };
}

function buildScheduler(options: {
  tools: AnyDeclarativeTool[];
  beforeHookContexts: () => Promise<void>;
  hooks?: ReturnType<typeof preToolUseContextBus>;
}) {
  const find = (name?: string) =>
    options.tools.find((tool) => tool.name === name) ?? options.tools[0];
  const toolRegistry = {
    getTool: find,
    ensureTool: async (name?: string) => find(name),
    getToolByName: find,
    getToolByDisplayName: find,
    getFunctionDeclarations: () => [],
    getTools: () => options.tools,
    getAllTools: () => options.tools,
  } as unknown as ToolRegistry;
  const config = {
    getSessionId: () => 'test-session-id',
    getUsageStatisticsEnabled: () => true,
    getDebugMode: () => false,
    getApprovalMode: () => ApprovalMode.YOLO,
    getPermissionsAllow: () => [],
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
    getMessageBus: () => options.hooks,
    getDisableAllHooks: () => !options.hooks,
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
    beforeHookContexts: options.beforeHookContexts,
  });
  return { scheduler, onAllToolCallsComplete };
}

const request = (callId: string, name: string) => ({
  callId,
  name,
  args: {},
  isClientInitiated: false,
  prompt_id: 'prompt',
});

/** The output of the only call in the last batch the scheduler completed. */
async function settledOutput(onAllToolCallsComplete: Mock) {
  await vi.waitFor(() => expect(onAllToolCallsComplete).toHaveBeenCalled());
  const [call] = onAllToolCallsComplete.mock.calls.at(
    -1,
  )?.[0] as CompletedToolCall[];
  expect(call.status).toBe('success');
  return call.response.responseParts.find((part) => part.functionResponse)
    ?.functionResponse?.response?.['output'];
}

describe('CoreToolScheduler host delivery before hook context', () => {
  it('drops PreToolUse context when the turn is cancelled while the host reports the results', async () => {
    const abortController = new AbortController();
    const { scheduler, onAllToolCallsComplete } = buildScheduler({
      tools: [
        new MockTool({
          name: 'mockTool',
          execute: vi.fn().mockResolvedValue(textResult('done')),
        }),
      ],
      hooks: preToolUseContextBus('P02A_HOST_CANCEL'),
      // Cancel a tick later, so only an awaited callback drops the context.
      beforeHookContexts: () =>
        new Promise((resolve) => setTimeout(resolve, 0)).then(() =>
          abortController.abort(),
        ),
    });

    await scheduler.schedule(
      [request('host-call', 'mockTool')],
      abortController.signal,
    );

    expect(await settledOutput(onAllToolCallsComplete)).toBe('done');
  });

  it('lets a Code Mode script get a child result before the host reports it', async () => {
    vi.stubEnv('QWEN_CODE_TOOL_EXECUTION_TIMEOUT_MS', '1000');
    vi.useFakeTimers();
    let deliver!: () => void;
    const delivery = new Promise<void>((resolve) => {
      deliver = resolve;
    });
    const beforeHookContexts = vi.fn(() => delivery);
    const { scheduler, onAllToolCallsComplete } = buildScheduler({
      beforeHookContexts,
      tools: [
        new MockTool({
          name: ToolNames.EXEC,
          execute: async () => {
            const runtime = getToolCallRuntime();
            if (!runtime) throw new Error('Missing Code Mode runtime');
            const child = await runtime.dispatch(
              ToolNames.READ_FILE,
              {},
              new AbortController().signal,
            );
            return textResult(child.output);
          },
        }),
        new MockTool({
          name: ToolNames.READ_FILE,
          execute: async () => textResult('child output'),
        }),
      ],
    });
    const running = scheduler.schedule(
      [request('parent', ToolNames.EXEC)],
      new AbortController().signal,
    );
    try {
      // Past the tool timeout: had the child waited for the host, the script
      // would have timed out.
      await vi.advanceTimersByTimeAsync(1001);
      deliver();
      await running;

      expect(await settledOutput(onAllToolCallsComplete)).toBe('child output');
      expect(beforeHookContexts).toHaveBeenCalledOnce();
    } finally {
      deliver();
      vi.useRealTimers();
      vi.unstubAllEnvs();
    }
  });
});
