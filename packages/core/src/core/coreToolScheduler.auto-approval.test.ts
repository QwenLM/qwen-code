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
  const hookSystem = {
    firePermissionDeniedEvent: vi.fn().mockResolvedValue(undefined),
  };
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
    getHookSystem: () => hookSystem,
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
  return {
    scheduler,
    config,
    hookSystem,
    onAllToolCallsComplete,
    onToolCallsUpdate,
  };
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

  it('records the destructive_command reason code for guard blocks', async () => {
    const execute = vi.fn().mockResolvedValue(textResult('unexpected'));
    const harness = createHarness(askingTool({ execute }));

    await scheduleAndSettle(
      harness,
      shellRequest('auto-destructive', 'git reset --hard'),
    );

    const blocked = reportedCalls(harness.onToolCallsUpdate).find(
      (call) =>
        call.request.callId === 'auto-destructive' && call.status === 'error',
    );
    expect(blocked?.autoApproval).toMatchObject({
      source: 'blocked:destructive-command',
      result: 'blocked',
      reasonCode: 'destructive_command',
    });
    expect(execute).not.toHaveBeenCalled();
  });

  it('keeps the AUTO snapshot after rewriting a call request in place', async () => {
    runSideQueryMock.mockResolvedValueOnce({ shouldBlock: false });
    let releaseExecute!: () => void;
    const execute = vi.fn(
      () =>
        new Promise<ToolResult>((resolve) => {
          releaseExecute = () => resolve(textResult('ok'));
        }),
    );
    const harness = createHarness(askingTool({ execute }));
    const pending = harness.scheduler.schedule(
      [shellRequest('auto-rewritten', 'npm test')],
      new AbortController().signal,
    );
    await vi.waitFor(() => expect(execute).toHaveBeenCalledOnce());

    const internal = harness.scheduler as unknown as {
      setArgsInternal(callId: string, args: unknown): boolean;
      notifyToolCallsUpdate(): void;
    };
    expect(
      internal.setArgsInternal('auto-rewritten', {
        command: 'npm test -- --run',
      }),
    ).toBe(true);
    internal.notifyToolCallsUpdate();
    expect(lastBatch(harness.onToolCallsUpdate)[0]?.autoApproval).toMatchObject(
      {
        source: 'classifier',
        result: 'approved',
      },
    );

    releaseExecute();
    await pending;
    await vi.waitFor(() =>
      expect(harness.onAllToolCallsComplete).toHaveBeenCalled(),
    );
  });

  it('projects the cancelled review on an errored args rewrite', async () => {
    runSideQueryMock.mockImplementationOnce(() => new Promise(() => {}));
    const tool = askingTool();
    const originalBuild = tool.build.bind(tool);
    vi.spyOn(tool, 'build').mockImplementation((params) => {
      if ((params as { command?: unknown }).command === 'invalid') {
        throw new Error('bad args');
      }
      return originalBuild(params);
    });
    const harness = createHarness(tool);
    void harness.scheduler.schedule(
      [shellRequest('auto-invalid', 'npm test')],
      new AbortController().signal,
    );
    await vi.waitFor(() =>
      expect(
        reportedCalls(harness.onToolCallsUpdate).some(
          (call) =>
            call.request.callId === 'auto-invalid' &&
            call.autoApproval?.result === 'reviewing',
        ),
      ).toBe(true),
    );
    const internal = harness.scheduler as unknown as {
      setArgsInternal(callId: string, args: unknown): boolean;
    };
    const callsBefore = harness.onToolCallsUpdate.mock.calls.length;
    expect(
      internal.setArgsInternal('auto-invalid', { command: 'invalid' }),
    ).toBe(false);
    const updatesAfter = harness.onToolCallsUpdate.mock.calls
      .slice(callsBefore)
      .map(([calls]) =>
        (calls as ToolCall[]).find(
          (call) => call.request.callId === 'auto-invalid',
        ),
      );
    expect(updatesAfter).toHaveLength(1);
    expect(updatesAfter[0]).toMatchObject({
      status: 'error',
      autoApproval: { source: 'classifier', result: 'cancelled' },
    });
  });

  it('cancels an in-flight review without firing a mid-transition notification', async () => {
    runSideQueryMock.mockImplementationOnce(() => new Promise(() => {}));
    const harness = createHarness(askingTool());
    const controller = new AbortController();
    void harness.scheduler.schedule(
      [shellRequest('auto-mid-map', 'npm test')],
      controller.signal,
    );
    await vi.waitFor(() =>
      expect(
        reportedCalls(harness.onToolCallsUpdate).some(
          (call) =>
            call.request.callId === 'auto-mid-map' &&
            call.autoApproval?.result === 'reviewing',
        ),
      ).toBe(true),
    );
    const callsBefore = harness.onToolCallsUpdate.mock.calls.length;
    const internal = harness.scheduler as unknown as {
      setStatusInternal(callId: string, status: 'cancelled', aux: string): void;
    };
    internal.setStatusInternal('auto-mid-map', 'cancelled', 'aborted');
    const updatesAfter = harness.onToolCallsUpdate.mock.calls
      .slice(callsBefore)
      .map(([calls]) =>
        (calls as ToolCall[]).find(
          (call) => call.request.callId === 'auto-mid-map',
        ),
      );
    expect(updatesAfter).toHaveLength(1);
    expect(updatesAfter[0]).toMatchObject({
      status: 'cancelled',
      autoApproval: { source: 'classifier', result: 'cancelled' },
    });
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

  function pendingHarness(
    command: string,
    explicitAllow = false,
    mode = ApprovalMode.AUTO,
  ) {
    const permissionManager = {
      hasRelevantRules: vi.fn().mockReturnValue(true),
      evaluate: vi.fn().mockResolvedValue('allow'),
      hasMatchingAskRule: vi.fn().mockReturnValue(false),
      findMatchingDenyRule: vi.fn(),
      hasMatchingAllowRule: vi.fn().mockResolvedValue(explicitAllow),
    };
    const harness = createHarness(askingTool(), {
      getPermissionManager: () => permissionManager,
      getApprovalMode: () => mode,
      getPlanExecutionMode: () => ApprovalMode.AUTO,
      getToolRegistry: () => makeToolRegistry(undefined),
    });
    const request = shellRequest('pending', command);
    const invocation = {
      params: request.args,
      getDefaultPermission: vi.fn().mockResolvedValue('ask'),
    } as unknown as ToolInvocation<Record<string, unknown>, ToolResult>;
    const scheduler = harness.scheduler as unknown as {
      toolCalls: ToolCall[];
      autoApproveCompatiblePendingTools: (
        signal: AbortSignal,
        triggeringCallId: string,
        isActive: () => boolean,
      ) => Promise<void>;
    };
    scheduler.toolCalls = [
      {
        status: 'awaiting_approval',
        request,
        tool: {} as AnyDeclarativeTool,
        invocation,
        startTime: Date.now(),
        confirmationDetails: {
          type: 'exec',
          title: 'Confirm shell command',
          command,
          rootCommand: command.split(' ')[0],
          onConfirm: vi.fn(),
        } as ToolCallConfirmationDetails,
      },
    ];

    const signal = new AbortController().signal;
    const recheck = (sibling: string) =>
      scheduler.autoApproveCompatiblePendingTools(signal, sibling, () => true);
    return { ...harness, recheck, invocation };
  }

  it.each(['older', 'newer'])(
    'only applies the current pending review when the %s response arrives first',
    async (first) => {
      const { recheck, onToolCallsUpdate, config } = pendingHarness('npm test');
      const replies: Array<(result: { shouldBlock: boolean }) => void> = [];
      runSideQueryMock.mockImplementation(
        () => new Promise((resolve) => replies.push(resolve)),
      );
      const older = recheck('sibling-a');
      await vi.waitFor(() => expect(replies).toHaveLength(1));
      const newer = recheck('sibling-b');
      await vi.waitFor(() => expect(replies).toHaveLength(2));
      const currentId = lastBatch(onToolCallsUpdate)[0].autoApproval?.id;
      expect(currentId).toBeDefined();

      if (first === 'older') {
        replies[0]({ shouldBlock: false });
        await older;
        expect(config.setAutoModeDenialState).not.toHaveBeenCalled();
        expect(lastBatch(onToolCallsUpdate)[0]).toMatchObject({
          status: 'awaiting_approval',
          autoApproval: { id: currentId, result: 'reviewing' },
        });
      }
      replies[1]({ shouldBlock: false });
      await newer;
      if (first === 'newer') {
        replies[0]({ shouldBlock: false });
        await older;
      }

      expect(config.setAutoModeDenialState).toHaveBeenCalledOnce();
      expect(lastBatch(onToolCallsUpdate)[0]).toMatchObject({
        status: 'scheduled',
        autoApproval: { id: currentId, result: 'approved' },
      });
    },
  );

  it('ignores a superseded denial after its hook returns', async () => {
    const { recheck, onToolCallsUpdate, config, hookSystem } =
      pendingHarness('npm test');
    vi.spyOn(config, 'getDisableAllHooks').mockReturnValue(false);
    let finishHook!: () => void;
    hookSystem.firePermissionDeniedEvent.mockReturnValueOnce(
      new Promise((resolve) => {
        finishHook = () => resolve(undefined);
      }),
    );
    runSideQueryMock
      .mockResolvedValueOnce({ shouldBlock: true })
      .mockResolvedValueOnce({
        shouldBlock: true,
        reason: 'denied',
        thinking: 'denied',
      })
      .mockResolvedValueOnce({ shouldBlock: true })
      .mockResolvedValueOnce({
        shouldBlock: true,
        reason: 'denied again',
        thinking: 'denied again',
      });

    const older = recheck('sibling-a');
    await vi.waitFor(() =>
      expect(hookSystem.firePermissionDeniedEvent).toHaveBeenCalledOnce(),
    );
    await recheck('sibling-b');
    const blocked = reportedCalls(onToolCallsUpdate).find(
      (call) => call.status === 'error',
    );
    expect(blocked).toMatchObject({
      status: 'error',
      autoApproval: { source: 'classifier', result: 'blocked' },
    });
    expect(blocked?.autoApproval?.reasonCode).not.toBe(
      'classifier_blocked_retry',
    );
    expect(config.setAutoModeDenialState).toHaveBeenCalledOnce();

    finishHook();
    await older;
    expect(runSideQueryMock).toHaveBeenCalledTimes(4);
    expect(config.setAutoModeDenialState).toHaveBeenCalledOnce();
    expect(
      reportedCalls(onToolCallsUpdate)
        .filter((call) => call.request.callId === 'pending')
        .at(-1),
    ).toMatchObject({
      status: 'error',
      autoApproval: blocked?.autoApproval,
    });
  });

  it('stops a pending recheck if Auto is disabled while deciding whether to classify', async () => {
    const { recheck, config, invocation, onToolCallsUpdate } =
      pendingHarness('npm test');
    const mode = vi.spyOn(config, 'getApprovalMode');
    const revision = vi.spyOn(config, 'getApprovalModeRevision');
    invocation.requiresAutoReviewOnAllow = () => {
      queueMicrotask(() => {
        mode.mockReturnValue(ApprovalMode.DEFAULT);
        revision.mockReturnValue(1);
      });
      return true;
    };
    runSideQueryMock.mockResolvedValueOnce({ shouldBlock: false });

    await recheck('sibling');

    expect(config.getApprovalMode()).toBe(ApprovalMode.DEFAULT);
    expect(runSideQueryMock).not.toHaveBeenCalled();
    expect(config.setAutoModeDenialState).not.toHaveBeenCalled();
    expect(onToolCallsUpdate).not.toHaveBeenCalled();
  });

  it('leaves a mode reset intact when the approval mode changes during the denial hook', async () => {
    const { recheck, onToolCallsUpdate, config, hookSystem } =
      pendingHarness('npm test');
    vi.spyOn(config, 'getDisableAllHooks').mockReturnValue(false);
    let revision = 0;
    vi.spyOn(config, 'getApprovalModeRevision').mockImplementation(
      () => revision,
    );
    let finishHook!: () => void;
    hookSystem.firePermissionDeniedEvent.mockReturnValueOnce(
      new Promise((resolve) => {
        finishHook = () => resolve(undefined);
      }),
    );
    runSideQueryMock
      .mockResolvedValueOnce({ shouldBlock: true })
      .mockResolvedValueOnce({
        shouldBlock: true,
        reason: 'denied',
        thinking: 'denied',
      })
      .mockResolvedValueOnce({ shouldBlock: false });

    const stale = recheck('sibling-a');
    await vi.waitFor(() =>
      expect(hookSystem.firePermissionDeniedEvent).toHaveBeenCalledOnce(),
    );
    revision = 3;
    const resetState = {
      consecutiveBlock: 0,
      consecutiveUnavailable: 0,
      totalBlock: 0,
      totalUnavailable: 0,
    };
    config.setAutoModeDenialState(resetState);
    vi.mocked(config.setAutoModeDenialState).mockClear();
    finishHook();
    await stale;

    expect(config.getAutoModeDenialState()).toEqual(resetState);
    expect(config.setAutoModeDenialState).not.toHaveBeenCalled();
    expect(lastBatch(onToolCallsUpdate)[0]).toMatchObject({
      status: 'awaiting_approval',
    });

    await recheck('sibling-b');
    expect(runSideQueryMock).toHaveBeenCalledTimes(3);
    expect(lastBatch(onToolCallsUpdate)[0]).toMatchObject({
      status: 'scheduled',
      autoApproval: { result: 'approved' },
    });
  });

  it('records Auto reviews under the session captured at scheduling', async () => {
    const { uiTelemetryService } = await import('../telemetry/uiTelemetry.js');
    let sessionId = 'auto-schedule-owner';
    const harness = createHarness(askingTool(), {
      getSessionId: () => sessionId,
    });
    runSideQueryMock.mockResolvedValueOnce({ shouldBlock: false });
    try {
      const done = scheduleAndSettle(
        harness,
        shellRequest('owned', 'npm test'),
      );
      sessionId = 'auto-after-switch';
      await done;
      expect(
        uiTelemetryService.getAutoApprovalStatsForSession(
          'auto-schedule-owner',
        ),
      ).toMatchObject({ reviewCount: 1, approvedCount: 1 });
      expect(
        uiTelemetryService.getAutoApprovalStatsForSession('auto-after-switch')
          .reviewCount,
      ).toBe(0);
    } finally {
      uiTelemetryService.removeSession('auto-schedule-owner');
      uiTelemetryService.removeSession('auto-after-switch');
    }
  });

  it.each([
    ['policy', false, ApprovalMode.AUTO],
    ['allow-rule', true, ApprovalMode.AUTO],
    ['policy', false, ApprovalMode.PLAN],
    ['allow-rule', true, ApprovalMode.PLAN],
  ] as const)(
    'records %s approval for a pending allow (explicit=%s, mode=%s)',
    async (source, explicitAllow, mode) => {
      const harness = pendingHarness('cat report.csv', explicitAllow, mode);
      await harness.recheck('approved-sibling');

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
