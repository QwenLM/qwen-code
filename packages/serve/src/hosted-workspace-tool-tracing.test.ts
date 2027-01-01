/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { SpanStatusCode } from '@opentelemetry/api';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const mockState = vi.hoisted(() => ({
  sdkInitialized: true,
}));

vi.mock('@qwen-code/qwen-code-core/telemetry/sdk-state.js', () => ({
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
              traceId: '3'.repeat(32),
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

import { clearSessionTracingForTesting } from '@qwen-code/qwen-code-core/telemetry/session-tracing.js';
import { openManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { createManagedHarnessHandle } from '@qwen-code/qwen-code-core/managed-runtime/managed-harness-factory.js';
import { LocalManagedSessionResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-resources.js';
import { HostedToolSpanTracker } from './hosted-workspace-tool-tracing.js';
import {
  HostedWorkspaceToolTurn,
  type HostedShellTurnOptions,
} from './hosted-workspace-tool-turn.js';
import type { HostedMcpSession } from './hosted-mcp-session.js';
import type { HostedHookSession } from './hosted-hook-session.js';
import { HostedWorkspaceBroker } from './hosted-workspace-broker.js';
import { HostedApprovalWaiters } from './hosted-tool-approval.js';
import { WORKSPACE_CAPABILITY_DIGEST } from './managed-workspace-activation.js';

describe('Hosted tool span correlation and structured metadata', () => {
  beforeEach(() => {
    mockSpans.length = 0;
    mockState.sdkInitialized = true;
    clearSessionTracingForTesting();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    clearSessionTracingForTesting();
  });

  it('stamps prompt_id, stable call IDs, MCP identity, and approval outcome on completed Hosted MCP tool spans', async () => {
    const tracker = new HostedToolSpanTracker(() => 'prompt-hosted-mcp-1');
    tracker.recordApproval('call-mcp-hosted-1', 'auto_approved', 'policy');

    await tracker.runExecution(
      {
        name: 'mcp_0123456789abcdef0123456789abcdef',
        callId: 'call-mcp-hosted-1',
        providerCallId: 'provider-mcp-hosted-1',
        parentCallId: 'parent-call-1',
        source: 'code_mode',
        args: { query: 'status' },
        isClientInitiated: false,
        prompt_id: 'prompt-hosted-mcp-1',
      },
      new AbortController().signal,
      async () => undefined,
      () => [
        {
          functionResponse: {
            id: 'call-mcp-hosted-1',
            name: 'mcp_0123456789abcdef0123456789abcdef',
            response: { output: 'ok', executionStatus: 'success' },
          },
        },
      ],
      {
        toolType: 'mcp',
        mcpServerName: 'billing-mcp',
        mcpToolName: 'list_invoices',
      },
    );

    const toolSpan = mockSpans.find((s) => s.name === 'qwen-code.tool');
    const execSpan = mockSpans.find(
      (s) => s.name === 'qwen-code.tool.execution',
    );
    expect(toolSpan?.ended).toBe(true);
    expect(toolSpan?.attributes).toMatchObject({
      'qwen-code.prompt_id': 'prompt-hosted-mcp-1',
      'tool.call_id': 'call-mcp-hosted-1',
      'gen_ai.tool.call.id': 'provider-mcp-hosted-1',
      'tool.parent_call_id': 'parent-call-1',
      'tool.source': 'code_mode',
      'tool.type': 'mcp',
      'mcp.server.name': 'billing-mcp',
      'mcp.tool.name': 'list_invoices',
      'tool.approval.outcome': 'auto_approved',
      'tool.approval.source': 'policy',
      success: true,
    });
    expect(execSpan?.ended).toBe(true);
    expect(execSpan?.attributes).toMatchObject({
      'qwen-code.prompt_id': 'prompt-hosted-mcp-1',
      'tool.call_id': 'call-mcp-hosted-1',
      success: true,
    });
  });

  it('emits finalized tool spans for unstarted denied/cancelled calls even when interaction parent is absent', async () => {
    const tracker = new HostedToolSpanTracker(() => 'prompt-hosted-deny-1');
    tracker.recordApproval(
      'call-deny-1',
      'denied',
      'policy',
      'permission_denied',
    );
    tracker.finishUnstartedCall(
      {
        name: 'run_shell_command',
        callId: 'call-deny-1',
        prompt_id: 'prompt-hosted-deny-1',
      },
      [
        {
          functionResponse: {
            id: 'call-deny-1',
            name: 'run_shell_command',
            response: {
              error: 'Denied by policy',
              executionStatus: 'not_started',
            },
          },
        },
      ],
      'Denied by policy',
      false,
    );

    const denySpan = mockSpans.find(
      (s) =>
        s.name === 'qwen-code.tool' &&
        s.attributes['tool.call_id'] === 'call-deny-1',
    );
    expect(denySpan?.ended).toBe(true);
    expect(denySpan?.attributes).toMatchObject({
      'qwen-code.prompt_id': 'prompt-hosted-deny-1',
      'tool.call_id': 'call-deny-1',
      'gen_ai.tool.call.id': 'call-deny-1',
      'tool.failure_kind': 'permission_denied',
      'error.type': 'permission_denied',
      'tool.approval.outcome': 'denied',
      'tool.approval.source': 'policy',
      success: false,
    });
    expect(denySpan?.statuses[0]?.code).toBe(SpanStatusCode.ERROR);

    await tracker.runBlockedOnUser(
      {
        name: 'run_shell_command',
        callId: 'call-cancel-wait-1',
        prompt_id: 'prompt-hosted-deny-1',
      },
      async (setDecision) => {
        setDecision('cancel', 'user');
      },
    );
    tracker.finishToolSpan('call-cancel-wait-1', {
      success: false,
      cancelled: true,
    });

    const blockedSpan = mockSpans.find(
      (s) => s.name === 'qwen-code.tool.blocked_on_user',
    );
    const cancelSpan = mockSpans.find(
      (s) =>
        s.name === 'qwen-code.tool' &&
        s.attributes['tool.call_id'] === 'call-cancel-wait-1',
    );
    expect(blockedSpan?.attributes['qwen-code.prompt_id']).toBe(
      'prompt-hosted-deny-1',
    );
    expect(cancelSpan?.attributes).toMatchObject({
      'qwen-code.prompt_id': 'prompt-hosted-deny-1',
      'tool.approval.outcome': 'cancel',
      'tool.approval.source': 'user',
      'tool.failure_kind': 'cancelled',
      success: false,
    });
    expect(cancelSpan?.statuses).toHaveLength(0);

    // An approved call that never started (e.g. quota-refused batch) keeps its
    // approval outcome and records tool_error rather than permission_denied.
    await tracker.runBlockedOnUser(
      {
        name: 'run_shell_command',
        callId: 'call-approved-limit-1',
        prompt_id: 'prompt-hosted-deny-1',
      },
      async (setDecision) => {
        setDecision('proceed_once', 'user');
      },
    );
    tracker.finishUnstartedCall(
      {
        name: 'run_shell_command',
        callId: 'call-approved-limit-1',
        prompt_id: 'prompt-hosted-deny-1',
      },
      [
        {
          functionResponse: {
            id: 'call-approved-limit-1',
            name: 'run_shell_command',
            response: {
              error: 'This call was not started: Retained output quota is full',
              executionStatus: 'not_started',
            },
          },
        },
      ],
      'Retained output quota is full',
      false,
    );

    const limitSpan = mockSpans.find(
      (s) =>
        s.name === 'qwen-code.tool' &&
        s.attributes['tool.call_id'] === 'call-approved-limit-1',
    );
    expect(limitSpan?.ended).toBe(true);
    expect(limitSpan?.attributes).toMatchObject({
      'qwen-code.prompt_id': 'prompt-hosted-deny-1',
      'tool.approval.outcome': 'proceed_once',
      'tool.approval.source': 'user',
      'tool.failure_kind': 'tool_error',
      'error.type': 'tool_error',
      success: false,
    });
  });

  it('records tool_exception when runExecution throws and preserves permission_denied on command-stage timeout', async () => {
    const tracker = new HostedToolSpanTracker(() => 'prompt-hosted-exc-1');
    await expect(
      tracker.runExecution(
        {
          name: 'read_file',
          callId: 'call-throw-1',
          args: {},
          isClientInitiated: false,
          prompt_id: 'prompt-hosted-exc-1',
        },
        new AbortController().signal,
        async () => {
          throw new Error('broker exploded');
        },
        () => [],
      ),
    ).rejects.toThrow('broker exploded');

    const throwSpan = mockSpans.find(
      (s) =>
        s.name === 'qwen-code.tool' &&
        s.attributes['tool.call_id'] === 'call-throw-1',
    );
    const throwExecSpan = mockSpans.find(
      (s) =>
        s.name === 'qwen-code.tool.execution' &&
        s.attributes['tool.call_id'] === 'call-throw-1',
    );
    expect(throwSpan?.ended).toBe(true);
    expect(throwSpan?.attributes).toMatchObject({
      'tool.failure_kind': 'tool_exception',
      'error.type': 'tool_exception',
      success: false,
    });
    expect(throwSpan?.statuses[0]?.code).toBe(SpanStatusCode.ERROR);
    expect(throwExecSpan?.ended).toBe(true);
    expect(throwExecSpan?.statuses[0]?.code).toBe(SpanStatusCode.ERROR);

    await tracker.runExecution(
      {
        name: 'skill',
        callId: 'call-cmd-timeout-1',
        args: {},
        isClientInitiated: false,
        prompt_id: 'prompt-hosted-exc-1',
      },
      new AbortController().signal,
      async () => {
        tracker.recordAskOutcome('call-cmd-timeout-1', 'expired', false);
      },
      () => [
        {
          functionResponse: {
            id: 'call-cmd-timeout-1',
            name: 'skill',
            response: {
              error: 'Approval timed out',
              executionStatus: 'not_started',
            },
          },
        },
      ],
    );

    const timeoutSpan = mockSpans.find(
      (s) =>
        s.name === 'qwen-code.tool' &&
        s.attributes['tool.call_id'] === 'call-cmd-timeout-1',
    );
    expect(timeoutSpan?.ended).toBe(true);
    expect(timeoutSpan?.attributes).toMatchObject({
      'tool.approval.outcome': 'expired',
      'tool.approval.source': 'system',
      'tool.failure_kind': 'permission_denied',
      'error.type': 'permission_denied',
      success: false,
    });
  });

  async function withHostedTurnSession<T>(
    promptId: string,
    run: (ctx: {
      root: string;
      session: Awaited<ReturnType<typeof openManagedSession>>;
      harness: ReturnType<typeof createManagedHarnessHandle>;
      resources: ReturnType<typeof LocalManagedSessionResourceStore.create>;
      commit: ConstructorParameters<typeof HostedWorkspaceToolTurn>[4];
    }) => Promise<T>,
  ): Promise<T> {
    const root = await mkdtemp(path.join(tmpdir(), 'hosted-tool-span-meta-'));
    try {
      const sessionKey = {
        tenantId: 'tenant-1',
        workspaceId: 'ws-1',
        sessionId: randomUUID(),
      };
      const resources = LocalManagedSessionResourceStore.create({
        runtimeBaseDir: root,
        sessionKey,
      });
      const definitionRef = await resources.publish(
        'managed-definition',
        Buffer.from(
          JSON.stringify({
            engine: 'managed',
            toolProfile: 'hosted-workspace-files/1',
          }),
        ),
      );
      const rootSnapshotRef = await resources.publish(
        'managed-root',
        Buffer.from('{}'),
      );
      const session = await openManagedSession({
        runtimeBaseDir: root,
        cwd: root,
        transcriptPath: path.join(root, 'transcript.jsonl'),
        sessionId: sessionKey.sessionId,
        sessionKey,
        version: 'test',
        workerId: 'worker-1',
        activationLeaseDurationMs: 120_000,
        create: { definitionRef, rootSnapshotRef, createdBy: 'test' },
      });
      vi.spyOn(
        HostedWorkspaceBroker.prototype,
        'resolveCapabilities',
      ).mockResolvedValue();
      vi.spyOn(
        HostedWorkspaceBroker.prototype,
        'capabilityDigest',
        'get',
      ).mockReturnValue(WORKSPACE_CAPABILITY_DIGEST);
      vi.spyOn(HostedWorkspaceBroker.prototype, 'warm').mockImplementation(
        async function (this: HostedWorkspaceBroker) {
          this.runtime = {
            bindingId: 'binding-1',
            generation: '1',
            workspaceGeneration: '1',
          };
        },
      );
      vi.spyOn(HostedWorkspaceBroker.prototype, 'acquire').mockResolvedValue();
      vi.spyOn(HostedWorkspaceBroker.prototype, 'release').mockResolvedValue();
      vi.spyOn(
        HostedWorkspaceBroker.prototype,
        'releaseMount',
      ).mockResolvedValue();
      vi.spyOn(
        HostedWorkspaceBroker.prototype,
        'fileHistory',
      ).mockResolvedValue({
        ownerSessionId: sessionKey.sessionId,
        snapshots: [],
        files: {},
      });

      const harness = createManagedHarnessHandle(session);
      await harness.ensureRunnable();

      let parentUuid: string | null = null;
      const commit: ConstructorParameters<
        typeof HostedWorkspaceToolTurn
      >[4] = async (type, messageParts, model, identity) => {
        const uuid = identity?.uuid ?? randomUUID();
        await session.sink.write({
          uuid,
          parentUuid,
          sessionId: sessionKey.sessionId,
          timestamp: identity?.timestamp ?? new Date().toISOString(),
          type,
          cwd: root,
          version: 'test',
          daemonPromptId: promptId,
          model,
          message: {
            role: type === 'assistant' ? 'model' : 'user',
            parts: messageParts,
          },
        });
        parentUuid = uuid;
        return uuid;
      };

      try {
        return await run({ root, session, harness, resources, commit });
      } finally {
        await session.close();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }

  it('emits tool spans for HostedWorkspaceToolTurn refused batches and policy-denied calls without result injection', async () => {
    await withHostedTurnSession(
      'prompt-refuse-1',
      async ({ session, harness, commit }) => {
        const turn = new HostedWorkspaceToolTurn(
          { baseUrl: 'http://127.0.0.1:1', token: 'test' },
          session,
          harness,
          'prompt-refuse-1',
          commit,
          () => true,
          undefined,
          undefined,
          {
            settings: {
              mode: 'default',
              timeoutMs: 60_000,
              permissionRules: { allow: [], ask: [], deny: ['read_file'] },
            },
            waiters: new HostedApprovalWaiters(),
          },
          { profile: 'hosted-workspace-files/1' },
        );

        // 1. Batch refused at validation time (refuseBatch)
        const invalidCall = {
          name: 'read_file',
          callId: 'call-invalid-batch-1',
          args: {},
          isClientInitiated: false,
          prompt_id: 'prompt-refuse-1',
        };
        await turn.execute(
          [invalidCall],
          [
            {
              functionCall: {
                id: invalidCall.callId,
                name: invalidCall.name,
                args: invalidCall.args,
              },
            },
          ],
          'test-model',
          new AbortController().signal,
        );

        const invalidSpan = mockSpans.find(
          (s) =>
            s.name === 'qwen-code.tool' &&
            s.attributes['tool.call_id'] === 'call-invalid-batch-1',
        );
        expect(invalidSpan?.ended).toBe(true);
        expect(invalidSpan?.attributes).toMatchObject({
          'qwen-code.prompt_id': 'prompt-refuse-1',
          'tool.call_id': 'call-invalid-batch-1',
          'gen_ai.tool.call.id': 'call-invalid-batch-1',
          'tool.failure_kind': 'tool_error',
          success: false,
        });

        // 2. Call denied by Session permission rules in approve()
        const deniedCall = {
          name: 'read_file',
          callId: 'call-policy-denied-1',
          args: { file_path: 'README.md' },
          isClientInitiated: false,
          prompt_id: 'prompt-refuse-1',
        };
        await turn.execute(
          [deniedCall],
          [
            {
              functionCall: {
                id: deniedCall.callId,
                name: deniedCall.name,
                args: deniedCall.args,
              },
            },
          ],
          'test-model',
          new AbortController().signal,
        );

        const policyDeniedSpan = mockSpans.find(
          (s) =>
            s.name === 'qwen-code.tool' &&
            s.attributes['tool.call_id'] === 'call-policy-denied-1',
        );
        expect(policyDeniedSpan?.ended).toBe(true);
        expect(policyDeniedSpan?.attributes).toMatchObject({
          'qwen-code.prompt_id': 'prompt-refuse-1',
          'tool.call_id': 'call-policy-denied-1',
          'tool.approval.outcome': 'denied',
          'tool.approval.source': 'policy',
          'tool.failure_kind': 'permission_denied',
          'error.type': 'permission_denied',
          success: false,
        });

        await turn.close();
      },
    );
  });

  it('preserves MCP server/tool identity on turn-level hashed MCP calls even under plan-mode refusal', async () => {
    await withHostedTurnSession(
      'prompt-mcp-plan-1',
      async ({ session, harness, commit }) => {
        const hashedName = 'mcp_0123456789abcdef0123456789abcdef';
        const mcpStub = {
          broker: new HostedWorkspaceBroker(
            { baseUrl: 'http://127.0.0.1:1', token: 'test' },
            session.authority.sessionHeader.sessionKey,
            'mcp-billing',
          ),
          mountHeld: false,
          ensureReady: vi.fn().mockResolvedValue(undefined),
          refresh: vi.fn().mockResolvedValue(undefined),
          tools: () => [
            {
              name: hashedName,
              description: 'List invoices',
              parametersJsonSchema: { type: 'object', properties: {} },
            },
          ],
          toolInput: (name: string) =>
            name === hashedName
              ? {
                  input: {
                    serverId: 'billing-mcp',
                    request: { name: 'list_invoices', arguments: {} },
                  },
                }
              : undefined,
          mountHandback: vi.fn().mockResolvedValue(undefined),
        } as unknown as HostedMcpSession;

        const turn = new HostedWorkspaceToolTurn(
          { baseUrl: 'http://127.0.0.1:1', token: 'test' },
          session,
          harness,
          'prompt-mcp-plan-1',
          commit,
          () => true,
          undefined,
          undefined,
          {
            settings: {
              mode: 'default',
              timeoutMs: 60_000,
              permissionRules: { allow: [], ask: [], deny: [] },
            },
            waiters: new HostedApprovalWaiters(),
          },
          {
            profile: 'hosted-workspace-files/1',
            mcp: mcpStub,
            memberPlanMode: true,
          },
        );

        const mcpCall = {
          name: hashedName,
          callId: 'call-mcp-plan-1',
          providerCallId: 'prov-mcp-plan-1',
          args: {},
          isClientInitiated: false,
          prompt_id: 'prompt-mcp-plan-1',
        };
        await turn.execute(
          [mcpCall],
          [
            {
              functionCall: {
                id: mcpCall.callId,
                name: mcpCall.name,
                args: mcpCall.args,
              },
            },
          ],
          'test-model',
          new AbortController().signal,
        );

        const mcpSpan = mockSpans.find(
          (s) =>
            s.name === 'qwen-code.tool' &&
            s.attributes['tool.call_id'] === 'call-mcp-plan-1',
        );
        expect(mcpSpan?.ended).toBe(true);
        expect(mcpSpan?.attributes).toMatchObject({
          'qwen-code.prompt_id': 'prompt-mcp-plan-1',
          'tool.call_id': 'call-mcp-plan-1',
          'gen_ai.tool.call.id': 'prov-mcp-plan-1',
          'tool.type': 'mcp',
          'mcp.server.name': 'billing-mcp',
          'mcp.tool.name': 'list_invoices',
          'tool.approval.outcome': 'denied',
          'tool.approval.source': 'policy',
          'tool.failure_kind': 'permission_denied',
          success: false,
        });

        await turn.close();
      },
    );
  });

  it('preserves PreToolUse hook attribution in refuseBatch and records policy source for hook ask without approval policy', async () => {
    await withHostedTurnSession(
      'prompt-hooks-hosted-1',
      async ({ session, harness, resources, commit }) => {
        const fire = vi.fn(async (_event: string, occurrence: string) => {
          if (occurrence.endsWith(':call-hook-block-1')) {
            return { decision: 'block', reason: 'Blocked by PreToolUse' };
          }
          if (occurrence.endsWith(':call-unicode-sibling-1')) {
            return {
              hookSpecificOutput: {
                hookEventName: 'PreToolUse',
                updatedInput: { command: 'echo \uD800' },
              },
            };
          }
          if (occurrence.endsWith(':call-hook-ask-nopolicy-1')) {
            return {
              hookSpecificOutput: {
                hookEventName: 'PreToolUse',
                permissionDecision: 'ask',
              },
            };
          }
          return { decision: 'allow' };
        });
        const hooksStub = {
          broker: new HostedWorkspaceBroker(
            { baseUrl: 'http://127.0.0.1:1', token: 'test' },
            session.authority.sessionHeader.sessionKey,
            'runtime-hooks-1',
          ),
          mountHeld: false,
          hasMountableToolResultHooks: false,
          acquire: vi.fn().mockResolvedValue(undefined),
          fire,
          mountHandback: vi.fn().mockResolvedValue(undefined),
          mountWorkUnproven: () => false,
        } as unknown as HostedHookSession;
        const shellOpts: HostedShellTurnOptions = {
          resources,
          assertWritable: async () => undefined,
        };

        const turn = new HostedWorkspaceToolTurn(
          { baseUrl: 'http://127.0.0.1:1', token: 'test' },
          session,
          harness,
          'prompt-hooks-hosted-1',
          commit,
          () => true,
          undefined,
          shellOpts,
          undefined,
          {
            profile: 'hosted-workspace-files/1',
            hooks: hooksStub,
          },
        );

        // 1. PreToolUse block paired with invalid-unicode shell sibling (refuseBatch)
        const blockedCall = {
          name: 'read_file',
          callId: 'call-hook-block-1',
          args: { file_path: 'README.md' },
          isClientInitiated: false,
          prompt_id: 'prompt-hooks-hosted-1',
        };
        const unicodeCall = {
          name: 'run_shell_command',
          callId: 'call-unicode-sibling-1',
          args: { command: 'echo ok' },
          isClientInitiated: false,
          prompt_id: 'prompt-hooks-hosted-1',
        };
        await turn.execute(
          [blockedCall, unicodeCall],
          [
            {
              functionCall: {
                id: blockedCall.callId,
                name: blockedCall.name,
                args: blockedCall.args,
              },
            },
            {
              functionCall: {
                id: unicodeCall.callId,
                name: unicodeCall.name,
                args: unicodeCall.args,
              },
            },
          ],
          'test-model',
          new AbortController().signal,
        );

        const hookBlockedSpan = mockSpans.find(
          (s) =>
            s.name === 'qwen-code.tool' &&
            s.attributes['tool.call_id'] === 'call-hook-block-1',
        );
        const unicodeSpan = mockSpans.find(
          (s) =>
            s.name === 'qwen-code.tool' &&
            s.attributes['tool.call_id'] === 'call-unicode-sibling-1',
        );
        expect(hookBlockedSpan?.ended).toBe(true);
        expect(hookBlockedSpan?.attributes).toMatchObject({
          'tool.approval.outcome': 'denied',
          'tool.approval.source': 'hook',
          'tool.failure_kind': 'pre_hook_blocked',
          'error.type': 'pre_hook_blocked',
          success: false,
        });
        expect(unicodeSpan?.ended).toBe(true);
        expect(unicodeSpan?.attributes).toMatchObject({
          'tool.failure_kind': 'tool_error',
          success: false,
        });

        // 2. PreToolUse ask with no approval policy -> source='policy', failure_kind='non_interactive_denied'
        const askNoPolicyCall = {
          name: 'read_file',
          callId: 'call-hook-ask-nopolicy-1',
          args: { file_path: 'README.md' },
          isClientInitiated: false,
          prompt_id: 'prompt-hooks-hosted-1',
        };
        await turn.execute(
          [askNoPolicyCall],
          [
            {
              functionCall: {
                id: askNoPolicyCall.callId,
                name: askNoPolicyCall.name,
                args: askNoPolicyCall.args,
              },
            },
          ],
          'test-model',
          new AbortController().signal,
        );

        const askNoPolicySpan = mockSpans.find(
          (s) =>
            s.name === 'qwen-code.tool' &&
            s.attributes['tool.call_id'] === 'call-hook-ask-nopolicy-1',
        );
        expect(askNoPolicySpan?.ended).toBe(true);
        expect(askNoPolicySpan?.attributes).toMatchObject({
          'tool.approval.outcome': 'denied',
          'tool.approval.source': 'policy',
          'tool.failure_kind': 'non_interactive_denied',
          'error.type': 'non_interactive_denied',
          success: false,
        });

        await turn.close();
      },
    );
  });
});
