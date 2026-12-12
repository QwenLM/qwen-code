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

vi.mock('../telemetry/sdk.js', () => ({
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
import { CoreToolScheduler } from './coreToolScheduler.js';
import { DiscoveredMCPTool } from '../tools/mcp-tool.js';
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
  tools?: Map<string, DiscoveredMCPTool>;
  mcpIdentities?: Map<string, { serverName: string; serverToolName: string }>;
  isToolEnabled?: (name: string) => Promise<boolean>;
  approvalMode?: ApprovalMode;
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
  return {
    getSessionId: () => 'sess-core-1',
    getTargetDir: () => process.cwd(),
    getShellExecutionConfig: () => ({}),
    getToolRegistry: () => toolRegistry,
    getPermissionManager: () => permissionManager,
    getApprovalMode: () => options.approvalMode ?? ApprovalMode.YOLO,
    getDisableAllHooks: () => true,
    hasHooksForEvent: () => false,
    getMessageBus: () => undefined,
    isInteractive: () => false,
    getExperimentalZedIntegration: () => false,
    getShouldAvoidPermissionPrompts: () => false,
    getSdkMode: () => false,
    getUsageStatisticsEnabled: () => false,
    getTelemetryIncludeSensitiveSpanAttributes: () => false,
    getTelemetrySensitiveSpanAttributeMaxLength: () => 4096,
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
});
