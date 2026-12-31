/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi, beforeEach } from 'vitest';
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
import type { ToolRegistry } from '../tools/tool-registry.js';
import { ToolNames } from '../tools/tool-names.js';
import type { ToolCallRequestInfo } from '../index.js';
import type {
  AnyDeclarativeTool,
  ToolCallConfirmationDetails,
  ToolInvocation,
  ToolResult,
} from '../tools/tools.js';
import {
  CoreToolScheduler,
  type CompletedToolCall,
  type ToolCall,
} from './coreToolScheduler.js';

const runSideQueryMock = vi.hoisted(() => vi.fn());
vi.mock('../utils/sideQuery.js', () => ({
  runSideQuery: (...args: unknown[]) => runSideQueryMock(...args),
}));

function textResult(text: string): ToolResult {
  return { llmContent: text, returnDisplay: text };
}

function toolRequest(
  callId: string,
  name: string,
  args: Record<string, unknown>,
  prompt_id: string,
): ToolCallRequestInfo {
  return { callId, name, args, isClientInitiated: false, prompt_id };
}

function shellRequest(id: string, command: string): ToolCallRequestInfo {
  return toolRequest(id, ToolNames.SHELL, { command }, `prompt-${id}`);
}

function askingTool(
  overrides: Partial<ConstructorParameters<typeof MockTool>[0]> = {},
): MockTool {
  return new MockTool({
    name: ToolNames.SHELL,
    getDefaultPermission: async () => 'ask',
    getConfirmationDetails: async () => ({
      type: 'exec',
      title: 'Need permission',
      command: '',
      rootCommand: '',
      onConfirm: vi.fn(),
    }),
    ...overrides,
  });
}

function hookResponse(
  correlationId: string,
  output: Record<string, unknown>,
): HookExecutionResponse {
  return {
    type: MessageBusType.HOOK_EXECUTION_RESPONSE,
    correlationId,
    success: true,
    output,
  };
}

function hookBus(
  respond: (
    request: HookExecutionRequest,
  ) => HookExecutionResponse | Promise<HookExecutionResponse>,
) {
  return { request: vi.fn(respond) };
}

function makeToolRegistry(
  tool: AnyDeclarativeTool | undefined,
  overrides: Record<string, unknown> = {},
): ToolRegistry {
  return {
    getTool: () => tool,
    ensureTool: async () => tool,
    getFunctionDeclarations: () => [],
    tools: new Map(),
    discovery: {},
    registerTool: () => {},
    getToolByName: () => tool,
    getToolByDisplayName: () => tool,
    getTools: () => [],
    discoverTools: async () => {},
    getAllTools: () => [],
    getToolsByServer: () => [],
    ...overrides,
  } as unknown as ToolRegistry;
}

function createHarness(
  tool: MockTool,
  overrides: Record<string, unknown> = {},
) {
  let denialState = {
    consecutiveBlock: 0,
    consecutiveUnavailable: 0,
    totalBlock: 0,
    totalUnavailable: 0,
  };
  const toolRegistry = makeToolRegistry(tool);
  const config = {
    getSessionId: () => 'test-session-id',
    getUsageStatisticsEnabled: () => false,
    getDebugMode: () => false,
    getApprovalMode: () => ApprovalMode.AUTO,
    getApprovalModeRevision: () => 0,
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
    getToolResultBytesWritten: () => 0,
    trackToolResultBytes: vi.fn(),
    getToolRegistry: () => toolRegistry,
    getUseModelRouter: () => false,
    getLlmClient: () => null,
    getChatRecordingService: () => undefined,
    getMessageBus: () => undefined,
    getDisableAllHooks: () => true,
    getCwd: () => '/repo',
    getTargetDir: () => '/repo',
    getAutoModeDenialState: () => denialState,
    setAutoModeDenialState: vi.fn((next: typeof denialState) => {
      denialState = next;
    }),
    getAutoModeSettings: () => ({}),
    getPermissionManager: () => undefined,
    isInteractive: () => true,
    getIdeMode: () => false,
    getExperimentalZedIntegration: () => false,
    hasHooksForEvent: () => false,
    getModel: () => 'test-model',
    getFastModel: () => undefined,
    getEffectiveInputModalities: () => ({ image: true }),
    getHookSystem: () => ({
      firePermissionDeniedEvent: vi.fn().mockResolvedValue(undefined),
    }),
    ...overrides,
  } as unknown as Config;
  const onAllToolCallsComplete = vi.fn();
  const onToolCallsUpdate = vi.fn();
  const scheduler = new CoreToolScheduler({
    config,
    onAllToolCallsComplete,
    onToolCallsUpdate,
    getPreferredEditor: () => 'vscode',
    onEditorClose: vi.fn(),
  });
  return { scheduler, config, onAllToolCallsComplete, onToolCallsUpdate };
}

async function scheduleAndSettle(
  harness: ReturnType<typeof createHarness>,
  request: ToolCallRequestInfo,
): Promise<void> {
  await harness.scheduler.schedule([request], new AbortController().signal);
  await vi.waitFor(() =>
    expect(harness.onAllToolCallsComplete).toHaveBeenCalled(),
  );
}

function reportedCalls(onToolCallsUpdate: ReturnType<typeof vi.fn>) {
  return onToolCallsUpdate.mock.calls.flatMap((call) => call[0] as ToolCall[]);
}

function lastBatch(onToolCallsUpdate: ReturnType<typeof vi.fn>): ToolCall[] {
  return onToolCallsUpdate.mock.calls.at(-1)?.[0] as ToolCall[];
}

describe('CoreToolScheduler AUTO approval snapshots', () => {
  beforeEach(() => {
    runSideQueryMock.mockReset();
  });

  it('records policy approval for an inherently allowed tool in AUTO mode', async () => {
    const execute = vi.fn().mockResolvedValue(textResult('ok'));
    const harness = createHarness(
      askingTool({
        name: ToolNames.READ_FILE,
        getDefaultPermission: async () => 'allow',
        execute,
      }),
    );

    await scheduleAndSettle(
      harness,
      toolRequest(
        'auto-policy',
        ToolNames.READ_FILE,
        { file_path: '/repo/notes.md' },
        'prompt-auto-policy',
      ),
    );

    const approvals = reportedCalls(harness.onToolCallsUpdate).flatMap(
      (call) => call.autoApproval ?? [],
    );
    expect(approvals.at(-1)).toMatchObject({
      source: 'policy',
      result: 'approved',
      stages: [],
    });
    expect(execute).toHaveBeenCalledOnce();
  });

  it('records explicit allow-rule approval in AUTO mode', async () => {
    const execute = vi.fn().mockResolvedValue(textResult('ok'));
    const permissionManager = {
      isToolEnabled: vi.fn().mockResolvedValue(true),
      findMatchingDenyRule: vi.fn().mockReturnValue(undefined),
      hasRelevantRules: vi.fn().mockReturnValue(true),
      evaluate: vi.fn().mockResolvedValue('allow'),
      hasMatchingAskRule: vi.fn().mockReturnValue(false),
      hasMatchingAllowRule: vi.fn().mockResolvedValue(true),
    };
    const harness = createHarness(
      askingTool({ name: ToolNames.READ_FILE, execute }),
      { getPermissionManager: () => permissionManager },
    );

    await scheduleAndSettle(
      harness,
      toolRequest(
        'auto-rule',
        ToolNames.READ_FILE,
        { file_path: '/repo/notes.md' },
        'prompt-auto-rule',
      ),
    );

    const approvals = reportedCalls(harness.onToolCallsUpdate).flatMap(
      (call) => call.autoApproval ?? [],
    );
    expect(approvals.at(-1)).toMatchObject({
      source: 'allow-rule',
      result: 'approved',
      stages: [],
    });
    expect(runSideQueryMock).not.toHaveBeenCalled();
    expect(execute).toHaveBeenCalledOnce();
  });

  it('records policy blocked when AUTO hard-denies a call', async () => {
    const execute = vi.fn().mockResolvedValue(textResult('unexpected'));
    const harness = createHarness(
      askingTool({
        getDefaultPermission: async () => 'deny',
        execute,
      }),
    );

    await scheduleAndSettle(harness, shellRequest('auto-denied', 'rm -rf /'));

    const denied = reportedCalls(harness.onToolCallsUpdate).find(
      (call) => call.status === 'error',
    );
    expect(denied?.autoApproval).toMatchObject({
      source: 'policy',
      result: 'blocked',
      stages: [],
    });
    expect(execute).not.toHaveBeenCalled();
  });

  it('retains autoApproval when PostToolBatch stops the batch', async () => {
    runSideQueryMock.mockResolvedValueOnce({ shouldBlock: false });
    const execute = vi.fn().mockResolvedValue(textResult('executed'));
    const messageBus = hookBus(async (request) =>
      hookResponse(`${request.eventName}-hook`, {
        ...(request.eventName === 'PostToolBatch'
          ? { decision: 'block', stopReason: 'halt' }
          : { decision: 'allow' }),
      }),
    );
    const harness = createHarness(askingTool({ execute }), {
      getMessageBus: () => messageBus,
      getDisableAllHooks: () => false,
      hasHooksForEvent: () => true,
    });

    await scheduleAndSettle(
      harness,
      shellRequest('auto-post-batch-stop', 'npm test'),
    );

    const completed = harness.onAllToolCallsComplete.mock.calls[0]?.[0] as
      | CompletedToolCall[]
      | undefined;
    expect(completed?.[0]?.status).toBe('error');
    expect(completed?.[0]?.response.error?.message).toContain('halt');
    expect(completed?.[0]?.autoApproval).toMatchObject({
      source: 'classifier',
      result: 'approved',
    });
  });

  it.each([
    ['policy', false],
    ['allow-rule', true],
  ] as const)(
    'records %s approval for a pending AUTO allow',
    async (source, explicitAllow) => {
      const permissionManager = {
        hasRelevantRules: vi.fn().mockReturnValue(true),
        evaluate: vi.fn().mockResolvedValue('allow'),
        hasMatchingAskRule: vi.fn().mockReturnValue(false),
        findMatchingDenyRule: vi.fn(),
        hasMatchingAllowRule: vi.fn().mockResolvedValue(explicitAllow),
      };
      const harness = createHarness(askingTool(), {
        getPermissionManager: () => permissionManager,
        getToolRegistry: () => makeToolRegistry(undefined),
      });
      const request = toolRequest(
        'pending-protected-write',
        ToolNames.SHELL,
        { command: 'cat report.csv' },
        'prompt-pending-protected-write',
      );
      const invocation = {
        params: request.args,
        getDefaultPermission: vi.fn().mockResolvedValue('ask'),
      } as unknown as ToolInvocation<Record<string, unknown>, ToolResult>;
      (harness.scheduler as unknown as { toolCalls: ToolCall[] }).toolCalls = [
        {
          status: 'awaiting_approval',
          request,
          tool: {} as AnyDeclarativeTool,
          invocation,
          startTime: Date.now(),
          confirmationDetails: {
            type: 'exec',
            title: 'Confirm shell command',
            command: 'cat report.csv',
            rootCommand: 'cat',
            onConfirm: vi.fn(),
          } as ToolCallConfirmationDetails,
        },
      ];

      await (
        harness.scheduler as unknown as {
          autoApproveCompatiblePendingTools: (
            signal: AbortSignal,
            triggeringCallId: string,
            isActive: () => boolean,
          ) => Promise<void>;
        }
      ).autoApproveCompatiblePendingTools(
        new AbortController().signal,
        'approved-sibling',
        () => true,
      );

      expect(runSideQueryMock).not.toHaveBeenCalled();
      expect(
        lastBatch(harness.onToolCallsUpdate)[0]?.autoApproval,
      ).toMatchObject({
        source,
        result: 'approved',
        stages: [],
      });
      expect(lastBatch(harness.onToolCallsUpdate)[0]?.status).toBe('scheduled');
    },
  );
});
