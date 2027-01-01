/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { CallableTool } from '@google/genai';
import { SpanStatusCode } from '@opentelemetry/api';

const mockState = vi.hoisted(() => ({
  sdkInitialized: true,
}));

vi.mock('../telemetry/sdk-state.js', () => ({
  isTelemetrySdkInitialized: () => mockState.sdkInitialized,
}));

interface MockSpanRecord {
  name: string;
  attributes: Record<string, unknown>;
  statuses: Array<{ code: number; message?: string }>;
  ended: boolean;
}

const mockSpans: MockSpanRecord[] = [];

vi.mock('@opentelemetry/api', async () => {
  const actual =
    await vi.importActual<typeof import('@opentelemetry/api')>(
      '@opentelemetry/api',
    );
  let seq = 0;
  return {
    ...actual,
    trace: {
      ...actual.trace,
      getTracer: () => ({
        startSpan: (
          name: string,
          opts?: { attributes?: Record<string, unknown> },
        ) => {
          const id = String(++seq).padStart(16, '0');
          const record: MockSpanRecord = {
            name,
            attributes: { ...(opts?.attributes ?? {}) },
            statuses: [],
            ended: false,
          };
          mockSpans.push(record);
          return {
            spanContext: () => ({
              traceId: '2'.repeat(32),
              spanId: id,
              traceFlags: 1,
            }),
            setAttributes(attrs: Record<string, unknown>) {
              Object.assign(record.attributes, attrs);
            },
            setAttribute(key: string, value: unknown) {
              record.attributes[key] = value;
            },
            setStatus(status: { code: number; message?: string }) {
              record.statuses.push(status);
            },
            end() {
              record.ended = true;
            },
          };
        },
      }),
    },
  };
});

import type { Config } from '../config/config.js';
import { ApprovalMode } from '../config/config.js';
import { CoreToolScheduler, type ToolCall } from './coreToolScheduler.js';
import { DiscoveredMCPTool } from '../tools/mcp-tool.js';
import { StructuredToolError, ToolErrorType } from '../tools/tool-error.js';
import { ToolNames } from '../tools/tool-names.js';
import {
  ToolConfirmationOutcome,
  type AnyDeclarativeTool,
} from '../tools/tools.js';
import { MockTool } from '../test-utils/mock-tool.js';
import {
  MessageBusType,
  type HookExecutionResponse,
} from '../confirmation-bus/types.js';
import { clearSessionTracingForTesting } from '../telemetry/session-tracing.js';

function createMcpTool(serverName: string, serverToolName: string) {
  const callable = {
    callTool: vi.fn().mockResolvedValue([
      {
        functionResponse: {
          name: serverToolName,
          response: { result: { content: [{ type: 'text', text: 'ok' }] } },
        },
      },
    ]),
  } as unknown as CallableTool;
  return new DiscoveredMCPTool(
    callable,
    serverName,
    serverToolName,
    'Test MCP tool',
    { type: 'object', properties: {} },
  );
}

function createSchedulerConfig(options: {
  tools?: Map<string, AnyDeclarativeTool>;
  mcpIdentities?: Map<string, { serverName: string; serverToolName: string }>;
  isToolEnabled?: (name: string) => Promise<boolean>;
  approvalMode?: ApprovalMode;
  ideMode?: boolean;
  messageBus?: {
    request: (request: { eventName: string }) => Promise<HookExecutionResponse>;
  };
}): Config {
  const tools = options.tools ?? new Map();
  const mcpIdentities = options.mcpIdentities ?? new Map();
  const toolRegistry = {
    getTool: (name: string) => tools.get(name),
    ensureTool: async (name: string) => tools.get(name),
    getAllToolNames: () => [...tools.keys()],
    getPermissionAliases: () => undefined,
    getMcpToolIdentity: (name: string) => mcpIdentities.get(name),
  };
  const permissionManager = options.isToolEnabled
    ? {
        isToolEnabled: vi.fn(options.isToolEnabled),
        findMatchingDenyRule: vi.fn(() => undefined),
        isToolDisabledByCoreToolsAllowList: vi.fn(() => false),
      }
    : undefined;
  const hooksEnabled = options.messageBus !== undefined;
  return {
    getSessionId: () => 'sess-core-1',
    getTargetDir: () => process.cwd(),
    getCwd: () => process.cwd(),
    getModel: () => 'test-model',
    getLlmClient: () => null,
    getShellExecutionConfig: () => ({}),
    getToolRegistry: () => toolRegistry,
    getPermissionManager: () => permissionManager,
    getOnPersistPermissionRule: () => undefined,
    getApprovalMode: () => options.approvalMode ?? ApprovalMode.YOLO,
    setApprovalMode: vi.fn(),
    getDisableAllHooks: () => !hooksEnabled,
    hasHooksForEvent: () => hooksEnabled,
    getMessageBus: () => options.messageBus,
    getHookSystem: () => undefined,
    isInteractive: () => true,
    getIdeMode: () => options.ideMode ?? false,
    getExperimentalZedIntegration: () => false,
    getShouldAvoidPermissionPrompts: () => false,
    getSdkMode: () => false,
    getUsageStatisticsEnabled: () => false,
    getTelemetryIncludeSensitiveSpanAttributes: () => false,
    getTelemetrySensitiveSpanAttributeMaxLength: () => 4096,
    getTruncateToolOutputThreshold: () => 40_000,
    getTruncateToolOutputLines: () => 1_000,
    getToolOutputBatchBudget: () => Number.POSITIVE_INFINITY,
    getToolResultBytesWritten: () => 0,
    trackToolResultBytes: vi.fn(),
    storage: {
      getProjectTempDir: () => '/tmp',
      getToolResultsDir: () => '/tmp/tool-results',
    },
    getChatRecordingService: () => undefined,
    getToolMode: () => undefined,
    getPermissionsDeny: () => undefined,
    getPermissionsAllow: () => undefined,
    getPermissionsAsk: () => undefined,
    getAllowedTools: () => undefined,
    getExcludeTools: () => undefined,
    getCoreTools: () => undefined,
  } as unknown as Config;
}

describe('CoreToolScheduler tool span correlation and metadata', () => {
  beforeEach(() => {
    mockSpans.length = 0;
    mockState.sdkInitialized = true;
    clearSessionTracingForTesting();
  });

  afterEach(() => {
    clearSessionTracingForTesting();
  });

  it('stamps prompt_id, MCP server identity, nested parent_call_id, and approval outcome on completed MCP tool spans', async () => {
    const mcpTool = createMcpTool('docs-server', 'search_docs');
    const config = createSchedulerConfig({
      tools: new Map([[mcpTool.name, mcpTool]]),
      approvalMode: ApprovalMode.YOLO,
    });
    const completed = vi.fn();
    const scheduler = new CoreToolScheduler({
      config,
      getPreferredEditor: () => undefined,
      onEditorClose: () => {},
      onAllToolCallsComplete: completed,
    });

    await scheduler.schedule(
      {
        callId: 'call-mcp-1',
        providerCallId: 'prov-mcp-1',
        parentCallId: 'parent-code-1',
        source: 'code_mode',
        name: mcpTool.name,
        args: {},
        isClientInitiated: false,
        prompt_id: 'prompt-mcp-1',
      },
      new AbortController().signal,
    );

    const toolSpan = mockSpans.find((s) => s.name === 'qwen-code.tool');
    const execSpan = mockSpans.find(
      (s) => s.name === 'qwen-code.tool.execution',
    );
    expect(toolSpan?.ended).toBe(true);
    expect(toolSpan?.attributes).toMatchObject({
      'qwen-code.prompt_id': 'prompt-mcp-1',
      'tool.call_id': 'call-mcp-1',
      'gen_ai.tool.call.id': 'prov-mcp-1',
      'tool.parent_call_id': 'parent-code-1',
      'tool.source': 'code_mode',
      'tool.type': 'mcp',
      'mcp.server.name': 'docs-server',
      'mcp.tool.name': 'search_docs',
      'tool.approval.outcome': 'auto_approved',
      'tool.approval.source': 'auto',
    });
    expect(execSpan?.attributes['qwen-code.prompt_id']).toBe('prompt-mcp-1');
  });

  it('emits finalized tool spans for early L1-denied MCP calls and unknown tools without execution', async () => {
    const config = createSchedulerConfig({
      mcpIdentities: new Map([
        [
          'mcp__corp__secret_read',
          { serverName: 'corp', serverToolName: 'secret_read' },
        ],
      ]),
      isToolEnabled: async (name) => name !== 'mcp__corp__secret_read',
    });
    const scheduler = new CoreToolScheduler({
      config,
      getPreferredEditor: () => undefined,
      onEditorClose: () => {},
    });

    await scheduler.schedule(
      [
        {
          callId: 'call-denied-mcp',
          name: 'mcp__corp__secret_read',
          args: {},
          isClientInitiated: false,
          prompt_id: 'prompt-early-1',
        },
        {
          callId: 'call-missing-tool',
          name: 'does_not_exist',
          args: {},
          isClientInitiated: false,
          prompt_id: 'prompt-early-1',
        },
      ],
      new AbortController().signal,
    );

    const deniedSpan = mockSpans.find(
      (s) =>
        s.name === 'qwen-code.tool' &&
        s.attributes['tool.call_id'] === 'call-denied-mcp',
    );
    expect(deniedSpan?.ended).toBe(true);
    expect(deniedSpan?.attributes).toMatchObject({
      'qwen-code.prompt_id': 'prompt-early-1',
      'tool.call_id': 'call-denied-mcp',
      'tool.type': 'mcp',
      'mcp.server.name': 'corp',
      'mcp.tool.name': 'secret_read',
      'tool.approval.outcome': 'denied',
      'tool.approval.source': 'policy',
      'tool.failure_kind': 'permission_denied',
      'error.type': 'permission_denied',
      success: false,
    });
    expect(deniedSpan?.statuses[0]?.code).toBe(SpanStatusCode.ERROR);

    const missingSpan = mockSpans.find(
      (s) =>
        s.name === 'qwen-code.tool' &&
        s.attributes['tool.call_id'] === 'call-missing-tool',
    );
    expect(missingSpan?.ended).toBe(true);
    expect(missingSpan?.attributes).toMatchObject({
      'qwen-code.prompt_id': 'prompt-early-1',
      'tool.call_id': 'call-missing-tool',
      'tool.type': 'native',
      'tool.failure_kind': 'tool_exception',
      success: false,
    });
  });

  it.each([
    [
      'a structured denial',
      'permission_denied',
      ToolErrorType.EXECUTION_DENIED,
    ],
    ['a structured timeout', 'timeout', ToolErrorType.EXECUTION_TIMEOUT],
    [
      'another structured error',
      'tool_exception',
      ToolErrorType.EDIT_REQUIRES_PRIOR_READ,
    ],
    ['a plain error', 'tool_exception', undefined],
  ])(
    'ends the span of a call that throws %s while it runs as %s, keeping its approval',
    async (_thrown, failureKind, errorType) => {
      const tool = new MockTool({
        name: 'throwing_tool',
        execute: async () => {
          throw errorType
            ? new StructuredToolError('thrown while running', errorType)
            : new Error('thrown while running');
        },
      });
      const scheduler = new CoreToolScheduler({
        config: createSchedulerConfig({
          tools: new Map([[tool.name, tool]]),
          approvalMode: ApprovalMode.DEFAULT,
        }),
        getPreferredEditor: () => undefined,
        onEditorClose: () => {},
      });

      await scheduler.schedule(
        {
          callId: 'call-throw',
          name: tool.name,
          args: {},
          isClientInitiated: false,
          prompt_id: 'prompt-throw-1',
        },
        new AbortController().signal,
      );

      const toolSpan = mockSpans.find((s) => s.name === 'qwen-code.tool');
      expect(toolSpan?.ended).toBe(true);
      expect(toolSpan?.attributes).toMatchObject({
        'tool.failure_kind': failureKind,
        'error.type': failureKind,
        'tool.approval.outcome': 'auto_approved',
        'tool.approval.source': 'policy',
        success: false,
      });
    },
  );

  it('ends the span of an MCP call whose request timed out as a timeout', async () => {
    const callable = {
      callTool: vi
        .fn()
        .mockRejectedValue(
          Object.assign(new Error('Request timed out'), { code: -32001 }),
        ),
    } as unknown as CallableTool;
    const mcpTool = new DiscoveredMCPTool(
      callable,
      'slow-server',
      'slow_op',
      'Slow MCP tool',
      { type: 'object', properties: {} },
    );
    const scheduler = new CoreToolScheduler({
      config: createSchedulerConfig({
        tools: new Map([[mcpTool.name, mcpTool]]),
        approvalMode: ApprovalMode.YOLO,
      }),
      getPreferredEditor: () => undefined,
      onEditorClose: () => {},
    });

    await scheduler.schedule(
      {
        callId: 'call-mcp-timeout',
        name: mcpTool.name,
        args: {},
        isClientInitiated: false,
        prompt_id: 'prompt-mcp-timeout-1',
      },
      new AbortController().signal,
    );

    const toolSpan = mockSpans.find((s) => s.name === 'qwen-code.tool');
    expect(toolSpan?.ended).toBe(true);
    expect(toolSpan?.attributes).toMatchObject({
      'tool.failure_kind': 'timeout',
      'error.type': 'timeout',
      'tool.approval.outcome': 'auto_approved',
      'tool.approval.source': 'auto',
      success: false,
    });
  });

  it.each([
    {
      outcome: ToolConfirmationOutcome.ProceedOnce,
      expectedOutcome: 'proceed_once',
      expectedDecision: 'proceed_once',
      ideMode: false,
      expectedSource: 'cli',
      cancelled: false,
    },
    {
      outcome: ToolConfirmationOutcome.ProceedOnceAndSwitchToDefault,
      expectedOutcome: 'proceed_once',
      expectedDecision: 'proceed_once',
      ideMode: false,
      expectedSource: 'cli',
      cancelled: false,
    },
    {
      outcome: ToolConfirmationOutcome.RestorePrevious,
      expectedOutcome: 'proceed_once',
      expectedDecision: 'proceed_once',
      ideMode: true,
      expectedSource: 'ide',
      cancelled: false,
    },
    {
      outcome: ToolConfirmationOutcome.ProceedAlways,
      expectedOutcome: 'proceed_always',
      expectedDecision: 'proceed_always',
      ideMode: false,
      expectedSource: 'cli',
      cancelled: false,
    },
    {
      outcome: ToolConfirmationOutcome.ProceedAlwaysServer,
      expectedOutcome: 'proceed_always',
      expectedDecision: 'proceed_always',
      ideMode: true,
      expectedSource: 'ide',
      cancelled: false,
    },
    {
      outcome: ToolConfirmationOutcome.Cancel,
      expectedOutcome: 'cancel',
      expectedDecision: 'cancel',
      ideMode: false,
      expectedSource: 'cli',
      cancelled: true,
    },
  ])(
    'maps confirmation outcome $outcome (ideMode=$ideMode) consistently on tool and blocked spans',
    async ({
      outcome,
      expectedOutcome,
      expectedDecision,
      ideMode,
      expectedSource,
      cancelled,
    }) => {
      const tool = new MockTool({
        name: 'confirm_tool',
        getDefaultPermission: async () => 'ask',
        getConfirmationDetails: vi.fn().mockResolvedValue({
          type: 'info',
          title: 'Confirm',
          prompt: 'Allow?',
          onConfirm: vi.fn().mockResolvedValue(undefined),
        }),
        execute: vi.fn().mockResolvedValue({
          llmContent: 'done',
          returnDisplay: 'done',
        }),
      });
      const config = createSchedulerConfig({
        tools: new Map([[tool.name, tool]]),
        approvalMode: ApprovalMode.DEFAULT,
        ideMode,
      });
      let confirmed = false;
      let finishBatch!: () => void;
      const done = new Promise<void>((resolve) => {
        finishBatch = resolve;
      });
      const scheduler = new CoreToolScheduler({
        config,
        getPreferredEditor: () => undefined,
        onEditorClose: () => {},
        onToolCallsUpdate: (calls: ToolCall[]) => {
          const waiting = calls.find((c) => c.status === 'awaiting_approval');
          if (waiting && waiting.status === 'awaiting_approval' && !confirmed) {
            confirmed = true;
            void waiting.confirmationDetails.onConfirm(outcome);
          }
        },
        onAllToolCallsComplete: async () => {
          finishBatch();
        },
      });

      await scheduler.schedule(
        {
          callId: `call-confirm-${outcome}`,
          name: tool.name,
          args: {},
          isClientInitiated: false,
          prompt_id: 'prompt-confirm-1',
        },
        new AbortController().signal,
      );
      await done;

      const toolSpan = mockSpans.find(
        (s) =>
          s.name === 'qwen-code.tool' &&
          s.attributes['tool.call_id'] === `call-confirm-${outcome}`,
      );
      const blockedSpan = mockSpans.find(
        (s) => s.name === 'qwen-code.tool.blocked_on_user',
      );
      expect(blockedSpan?.ended).toBe(true);
      expect(blockedSpan?.attributes).toMatchObject({
        decision: expectedDecision,
        source: expectedSource,
      });
      expect(toolSpan?.ended).toBe(true);
      expect(toolSpan?.attributes).toMatchObject({
        'tool.approval.outcome': expectedOutcome,
        'tool.approval.source': expectedSource,
        ...(cancelled
          ? { 'tool.failure_kind': 'cancelled', success: false }
          : { success: true }),
      });
    },
  );

  it.each([
    [
      'an approval',
      ToolConfirmationOutcome.ProceedOnce,
      undefined,
      'proceed_once',
      'user',
    ],
    ['a refusal', ToolConfirmationOutcome.Cancel, undefined, 'cancel', 'user'],
    [
      'an expired request',
      ToolConfirmationOutcome.Cancel,
      'expired',
      'expired',
      'system',
    ],
    [
      'a withdrawn request',
      ToolConfirmationOutcome.Cancel,
      'aborted',
      'aborted',
      'system',
    ],
    [
      'a failed request',
      ToolConfirmationOutcome.Cancel,
      'error',
      'error',
      'system',
    ],
  ] as const)(
    'records %s from a host that answers confirmations itself',
    async (_answer, outcome, cancelReason, decision, source) => {
      const tool = new MockTool({
        name: 'host_confirm_tool',
        getDefaultPermission: async () => 'ask',
        getConfirmationDetails: vi.fn().mockResolvedValue({
          type: 'info',
          title: 'Confirm',
          prompt: 'Allow?',
          onConfirm: vi.fn().mockResolvedValue(undefined),
        }),
        execute: vi.fn().mockResolvedValue({
          llmContent: 'done',
          returnDisplay: 'done',
        }),
      });
      const controller = new AbortController();
      let answered = false;
      let finishBatch!: () => void;
      const done = new Promise<void>((resolve) => {
        finishBatch = resolve;
      });
      const scheduler = new CoreToolScheduler({
        config: createSchedulerConfig({
          tools: new Map([[tool.name, tool]]),
          approvalMode: ApprovalMode.DEFAULT,
        }),
        confirmationSource: 'user',
        getPreferredEditor: () => undefined,
        onEditorClose: () => {},
        onToolCallsUpdate: (calls: ToolCall[]) => {
          const waiting = calls.find((c) => c.status === 'awaiting_approval');
          if (waiting?.status !== 'awaiting_approval' || answered) return;
          answered = true;
          // As ACP's adapter answers: later, stopping the batch before a Cancel.
          setTimeout(() => {
            if (outcome === ToolConfirmationOutcome.Cancel) controller.abort();
            void waiting.confirmationDetails.onConfirm(
              outcome,
              cancelReason && { cancelReason },
            );
          });
        },
        onAllToolCallsComplete: async () => {
          finishBatch();
        },
      });

      await scheduler.schedule(
        {
          callId: 'call-host-confirm',
          name: tool.name,
          args: {},
          isClientInitiated: false,
          prompt_id: 'prompt-host-confirm-1',
        },
        controller.signal,
      );
      await done;

      const blockedSpan = mockSpans.find(
        (s) => s.name === 'qwen-code.tool.blocked_on_user',
      );
      const toolSpan = mockSpans.find((s) => s.name === 'qwen-code.tool');
      expect(blockedSpan?.attributes).toMatchObject({ decision, source });
      expect(toolSpan?.ended).toBe(true);
      expect(toolSpan?.attributes).toMatchObject({
        'tool.approval.outcome': decision,
        'tool.approval.source': source,
        ...(outcome === ToolConfirmationOutcome.Cancel
          ? { 'tool.failure_kind': 'cancelled', success: false }
          : { success: true }),
      });
    },
  );

  it('records hook approval source for PreToolUse block and PermissionRequest allow/deny', async () => {
    const tool = new MockTool({
      name: 'hooked_tool',
      getDefaultPermission: async () => 'ask',
      getConfirmationDetails: vi.fn().mockResolvedValue({
        type: 'info',
        title: 'Confirm',
        prompt: 'Allow?',
        onConfirm: vi.fn().mockResolvedValue(undefined),
      }),
      execute: vi.fn().mockResolvedValue({
        llmContent: 'ok',
        returnDisplay: 'ok',
      }),
    });

    const runWithHook = async (
      callId: string,
      respond: (eventName: string) => Record<string, unknown>,
    ) => {
      const config = createSchedulerConfig({
        tools: new Map([[tool.name, tool]]),
        approvalMode: ApprovalMode.DEFAULT,
        messageBus: {
          request: vi.fn(
            async (req: {
              eventName: string;
            }): Promise<HookExecutionResponse> => ({
              type: MessageBusType.HOOK_EXECUTION_RESPONSE,
              correlationId: `${req.eventName}-1`,
              success: true,
              output: respond(req.eventName),
            }),
          ),
        },
      });
      const scheduler = new CoreToolScheduler({
        config,
        getPreferredEditor: () => undefined,
        onEditorClose: () => {},
      });
      await scheduler.schedule(
        {
          callId,
          name: tool.name,
          args: {},
          isClientInitiated: false,
          prompt_id: 'prompt-hook-1',
        },
        new AbortController().signal,
      );
      return mockSpans.find(
        (s) =>
          s.name === 'qwen-code.tool' &&
          s.attributes['tool.call_id'] === callId,
      );
    };

    const preBlocked = await runWithHook('call-pre-block', (ev) =>
      ev === 'PreToolUse'
        ? { decision: 'block', reason: 'blocked by pre hook' }
        : { decision: 'allow' },
    );
    expect(preBlocked?.attributes).toMatchObject({
      'tool.approval.outcome': 'denied',
      'tool.approval.source': 'hook',
      'tool.failure_kind': 'pre_hook_blocked',
      success: false,
    });

    const permAllowed = await runWithHook('call-perm-allow', (ev) =>
      ev === 'PermissionRequest'
        ? { hookSpecificOutput: { decision: { behavior: 'allow' } } }
        : { decision: 'allow' },
    );
    expect(permAllowed?.attributes).toMatchObject({
      'tool.approval.outcome': 'proceed_once',
      'tool.approval.source': 'hook',
      success: true,
    });

    const permDenied = await runWithHook('call-perm-deny', (ev) =>
      ev === 'PermissionRequest'
        ? {
            hookSpecificOutput: {
              decision: { behavior: 'deny', message: 'denied by perm hook' },
            },
          }
        : { decision: 'allow' },
    );
    expect(permDenied?.attributes).toMatchObject({
      'tool.approval.outcome': 'denied',
      'tool.approval.source': 'hook',
      'tool.failure_kind': 'permission_hook_denied',
      success: false,
    });
  });

  it('stamps plan_mode_blocked without approval outcome on enter_plan_mode sibling skips', async () => {
    const enterPlan = new MockTool({
      name: ToolNames.ENTER_PLAN_MODE,
      execute: vi.fn().mockResolvedValue({
        llmContent: 'Entered plan mode',
        returnDisplay: 'Entered plan mode',
      }),
    });
    const siblingWrite = new MockTool({
      name: ToolNames.WRITE_FILE,
      execute: vi.fn(),
    });
    const config = createSchedulerConfig({
      tools: new Map([
        [enterPlan.name, enterPlan],
        [siblingWrite.name, siblingWrite],
      ]),
      approvalMode: ApprovalMode.YOLO,
    });
    const scheduler = new CoreToolScheduler({
      config,
      getPreferredEditor: () => undefined,
      onEditorClose: () => {},
    });

    await scheduler.schedule(
      [
        {
          callId: 'call-enter-plan',
          name: ToolNames.ENTER_PLAN_MODE,
          args: {},
          isClientInitiated: false,
          prompt_id: 'prompt-plan-sibling-1',
        },
        {
          callId: 'call-sibling-write',
          name: ToolNames.WRITE_FILE,
          args: { file_path: 'a.txt', content: 'hi' },
          isClientInitiated: false,
          prompt_id: 'prompt-plan-sibling-1',
        },
      ],
      new AbortController().signal,
    );

    const siblingSpan = mockSpans.find(
      (s) =>
        s.name === 'qwen-code.tool' &&
        s.attributes['tool.call_id'] === 'call-sibling-write',
    );
    expect(siblingSpan?.ended).toBe(true);
    expect(siblingSpan?.attributes).toMatchObject({
      'qwen-code.prompt_id': 'prompt-plan-sibling-1',
      'tool.failure_kind': 'plan_mode_blocked',
      'error.type': 'plan_mode_blocked',
      success: false,
    });
    expect(siblingSpan?.attributes['tool.approval.outcome']).toBeUndefined();
  });
});
