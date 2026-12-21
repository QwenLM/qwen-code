/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { access, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import type { Part } from '@google/genai';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { trace, type Span } from '@opentelemetry/api';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import * as telemetrySdk from '@qwen-code/qwen-code-core/telemetry/sdk.js';

const { EXPECTED_TRACEPARENT, activeSpan, sessionTracingSpies } = vi.hoisted(
  () => {
    const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
    const spanId = '00f067aa0ba902b7';
    return {
      EXPECTED_TRACEPARENT: `00-${traceId}-${spanId}-01`,
      activeSpan(traceStateValue?: string): Span {
        const attributes: Record<string, unknown> = {};
        return {
          attributes,
          setAttribute: vi.fn((key: string, value: unknown) => {
            attributes[key] = value;
          }),
          spanContext: () => ({
            traceId,
            spanId,
            traceFlags: 1,
            ...(traceStateValue
              ? { traceState: { serialize: () => traceStateValue } }
              : {}),
          }),
        } as unknown as Span;
      },
      sessionTracingSpies: {
        startToolSpan: vi.fn(),
        setToolSpanApproval: vi.fn(),
        endToolSpan: vi.fn(),
        runInToolSpanContext: vi.fn((_span: unknown, fn: () => unknown) =>
          fn(),
        ),
        startToolExecutionSpan: vi.fn(),
        endToolExecutionSpan: vi.fn(),
        startToolBlockedOnUserSpan: vi.fn(),
        endToolBlockedOnUserSpan: vi.fn(),
      },
    };
  },
);

vi.mock('@qwen-code/qwen-code-core/telemetry/session-tracing.js', () => ({
  startToolSpan: (...args: unknown[]) => {
    sessionTracingSpies.startToolSpan(...args);
    return activeSpan();
  },
  setToolSpanApproval: (...args: unknown[]) => {
    sessionTracingSpies.setToolSpanApproval(...args);
  },
  endToolSpan: (...args: unknown[]) => {
    sessionTracingSpies.endToolSpan(...args);
  },
  runInToolSpanContext: <T>(span: unknown, fn: () => T): T =>
    sessionTracingSpies.runInToolSpanContext(span, fn) as T,
  startToolExecutionSpan: (...args: unknown[]) => {
    sessionTracingSpies.startToolExecutionSpan(...args);
    return activeSpan();
  },
  endToolExecutionSpan: (...args: unknown[]) => {
    sessionTracingSpies.endToolExecutionSpan(...args);
  },
  startToolBlockedOnUserSpan: (...args: unknown[]) => {
    sessionTracingSpies.startToolBlockedOnUserSpan(...args);
    return activeSpan();
  },
  endToolBlockedOnUserSpan: (...args: unknown[]) => {
    sessionTracingSpies.endToolBlockedOnUserSpan(...args);
  },
  startSubagentSpan: vi.fn(() => activeSpan()),
  endSubagentSpan: vi.fn(),
  runInSubagentSpanContext: <T>(_span: unknown, fn: () => Promise<T>) => fn(),
}));

import type { HostedMemorySession } from './hosted-memory-session.js';
import { hostedActionParkRegistration } from './hosted-action-parking.js';
import { HostedSkillCatalog } from './hosted-skill-catalog.js';
import {
  HOSTED_TOOL_APPROVAL_POLICY,
  HostedApprovalWaiters,
  readHostedActionOptions,
  resolveHostedAction,
} from './hosted-tool-approval.js';
import { HOSTED_QUESTION_POLICY } from './hosted-user-question.js';
import { HostedWorkspaceBroker } from './hosted-workspace-broker.js';
import { HostedToolSpanTracker } from './hosted-workspace-tool-tracing.js';
import { HostedWorkspaceToolTurn } from './hosted-workspace-tool-turn.js';
import { PRIVATE_ROOT_CAPABILITY_DIGEST } from './managed-private-root.js';
import { WORKSPACE_CAPABILITY_DIGEST } from './managed-workspace-activation.js';
import {
  createHttpManagedSessionStores,
  ManagedSessionStoreHttpError,
} from '@qwen-code/qwen-code-core/managed-runtime/http-managed-session-store.js';
import { openManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { createManagedHarnessHandle } from '@qwen-code/qwen-code-core/managed-runtime/managed-harness-factory.js';
import { LocalManagedSessionResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-resources.js';

describe('Hosted Harness internal trace propagation', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  it('injects traceparent and tracestate onto outbound Runtime Broker calls when an active span exists', async () => {
    vi.spyOn(trace, 'getActiveSpan').mockReturnValue(
      activeSpan('vendor=broker'),
    );
    const capturedHeaders: Array<Record<string, string>> = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      capturedHeaders.push((init?.headers ?? {}) as Record<string, string>);
      return new Response(
        JSON.stringify({
          protocolVersion: 1,
          harnessSessionId: 'sess-1',
          ready: true,
          scope: {
            tenantId: 'tenant-1',
            workspaceId: 'ws-1',
            workspaceGeneration: '1',
            isolationClass: 'session',
            capabilityDigest: PRIVATE_ROOT_CAPABILITY_DIGEST,
          },
          runtime: {
            bindingId: 'bind-1',
            generation: '1',
            provisionerKind: 'local-process',
          },
        }),
        {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        },
      );
    });

    const broker = new HostedWorkspaceBroker(
      { baseUrl: 'http://127.0.0.1:9999', token: 'broker-token' },
      { tenantId: 'tenant-1', workspaceId: 'ws-1', sessionId: 'sess-1' },
      'rs-1',
    );
    await broker.warm();

    expect(capturedHeaders).toHaveLength(1);
    expect(capturedHeaders[0]?.['traceparent']).toBe(EXPECTED_TRACEPARENT);
    expect(capturedHeaders[0]?.['tracestate']).toBe('vendor=broker');
  });

  it('omits traceparent on outbound Runtime Broker calls when no active span exists', async () => {
    vi.spyOn(trace, 'getActiveSpan').mockReturnValue(undefined);
    const capturedHeaders: Array<Record<string, string>> = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      capturedHeaders.push((init?.headers ?? {}) as Record<string, string>);
      return new Response(
        JSON.stringify({
          protocolVersion: 1,
          harnessSessionId: 'sess-1',
          ready: true,
          scope: {
            tenantId: 'tenant-1',
            workspaceId: 'ws-1',
            workspaceGeneration: '1',
            isolationClass: 'session',
            capabilityDigest: PRIVATE_ROOT_CAPABILITY_DIGEST,
          },
          runtime: {
            bindingId: 'bind-1',
            generation: '1',
            provisionerKind: 'local-process',
          },
        }),
        {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        },
      );
    });

    const broker = new HostedWorkspaceBroker(
      { baseUrl: 'http://127.0.0.1:9999', token: 'broker-token' },
      { tenantId: 'tenant-1', workspaceId: 'ws-1', sessionId: 'sess-1' },
      'rs-1',
    );
    await broker.warm();

    expect(capturedHeaders).toHaveLength(1);
    expect(capturedHeaders[0]?.['traceparent']).toBeUndefined();
  });

  it('injects traceparent and tracestate onto outbound Managed Session Store requests', async () => {
    vi.spyOn(trace, 'getActiveSpan').mockReturnValue(
      activeSpan('vendor=store'),
    );
    const capturedHeaders: Array<Record<string, string>> = [];
    const fetchFn: typeof fetch = async (_url, init) => {
      capturedHeaders.push((init?.headers ?? {}) as Record<string, string>);
      return new Response(
        JSON.stringify({
          error: 'not found',
          code: 'managed_session_not_found',
        }),
        {
          status: 404,
          headers: {
            'Content-Type': 'application/json',
            'Cache-Control': 'no-store',
          },
        },
      );
    };

    const sessionKey = {
      tenantId: 'tenant-1',
      workspaceId: 'ws-1',
      sessionId: 'sess-1',
    };
    const stores = createHttpManagedSessionStores({
      baseUrl: 'http://127.0.0.1:9998',
      sessionKey,
      writerToken: 'w'.repeat(32),
      writerId: 'writer-1',
      fetchFn,
    });
    await expect(stores.journalStore.open({ sessionKey })).rejects.toThrow();

    expect(capturedHeaders.length).toBeGreaterThanOrEqual(1);
    expect(capturedHeaders[0]?.['traceparent']).toBe(EXPECTED_TRACEPARENT);
    expect(capturedHeaders[0]?.['tracestate']).toBe('vendor=store');
  });

  it('emits tool and tool.execution spans for HostedWorkspaceToolTurn tool execution', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'hosted-otel-turn-'));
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
        Buffer.from('{}'),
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
        activationLeaseDurationMs: 60_000,
        create: { definitionRef, rootSnapshotRef, createdBy: 'test' },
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
          daemonPromptId: 'prompt-trace-1',
          model,
          message: {
            role: type === 'assistant' ? 'model' : 'user',
            parts: messageParts,
          },
        });
        parentUuid = uuid;
        return uuid;
      };

      const memory = {
        ready: vi.fn(async () => undefined),
        execute: vi.fn(async () => ({ status: 'ok', items: [] })),
      } as unknown as HostedMemorySession;

      const turn = new HostedWorkspaceToolTurn(
        { baseUrl: 'http://127.0.0.1:1', token: 'test' },
        session,
        harness,
        'prompt-trace-1',
        commit,
        () => true,
        undefined,
        undefined,
        undefined,
        { memory, memoryOnly: true },
      );

      const call = {
        name: 'context_search',
        callId: 'call-mem-1',
        args: { query: 'otel' },
        isClientInitiated: false,
        prompt_id: 'prompt-trace-1',
      };
      const parts: Part[] = [
        {
          functionCall: {
            id: call.callId,
            name: call.name,
            args: call.args,
          },
        },
      ];

      const controller = new AbortController();
      const responses = await turn.execute(
        [call],
        parts,
        'test-model',
        controller.signal,
      );
      expect(responses).toHaveLength(1);
      expect(sessionTracingSpies.startToolSpan).toHaveBeenCalledWith(
        'context_search',
        expect.objectContaining({
          'tool.call_id': 'call-mem-1',
          'gen_ai.tool.call.id': 'call-mem-1',
          'tool.type': 'native',
        }),
        undefined,
        'prompt-trace-1',
      );
      expect(sessionTracingSpies.runInToolSpanContext).toHaveBeenCalledTimes(1);
      expect(sessionTracingSpies.startToolExecutionSpan).toHaveBeenCalledWith({
        toolName: 'context_search',
        callId: 'call-mem-1',
        promptId: 'prompt-trace-1',
      });
      expect(sessionTracingSpies.endToolExecutionSpan).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          success: true,
          cancelled: false,
          executionStatus: 'success',
        }),
      );
      expect(sessionTracingSpies.endToolSpan).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          success: true,
          cancelled: false,
        }),
      );

      await turn.finish();
      await turn.close();
      await session.close();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  async function runQuestionScenario(
    promptId: string,
    callId: string,
    onAwaitingAction: (
      session: Awaited<ReturnType<typeof openManagedSession>>,
      waiters: HostedApprovalWaiters,
      actionId: string,
    ) => Promise<(() => void) | void>,
    telemetryConfig?: Config,
  ) {
    const root = await mkdtemp(path.join(tmpdir(), 'hosted-otel-question-'));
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
      const content = Buffer.from(
        JSON.stringify([{ type: 'text', text: 'Ask user question' }]),
      );
      await session.authority.submitInput(
        {
          operation: 'submitInput',
          commandId: promptId,
          sessionKey,
          contentDigest: createHash('sha256').update(content).digest('hex'),
        },
        {
          inputId: promptId,
          turnId: promptId,
          source: 'hosted-harness',
          contentRef: await resources.publish('managed-input', content),
          admissionRef: await resources.publish(
            'managed-admission',
            Buffer.from(
              JSON.stringify({
                promptId,
                approvalSelection: { mode: 'default', revision: 1 },
              }),
            ),
          ),
          deadline: null,
          wakeReason: 'input',
        },
      );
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

      const waiters = new HostedApprovalWaiters();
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

      const turn = new HostedWorkspaceToolTurn(
        { baseUrl: 'http://127.0.0.1:1', token: 'test' },
        session,
        harness,
        promptId,
        commit,
        () => true,
        undefined,
        undefined,
        {
          settings: { mode: 'default', timeoutMs: 60_000 },
          waiters,
        },
        { profile: 'hosted-workspace-files/1' },
      );
      if (telemetryConfig) {
        turn.setTelemetryConfig(telemetryConfig);
      }

      const call = {
        name: 'ask_user_question',
        callId,
        args: {
          questions: [
            {
              question: 'Continue with trace export?',
              header: 'Confirm',
              multiSelect: false,
              options: [
                { label: 'Yes', description: 'Proceed' },
                { label: 'No', description: 'Cancel' },
              ],
            },
          ],
        },
        isClientInitiated: false,
        prompt_id: promptId,
      };
      const parts: Part[] = [
        {
          functionCall: {
            id: call.callId,
            name: call.name,
            args: call.args,
          },
        },
      ];

      const controller = new AbortController();
      const running = turn.execute(
        [call],
        parts,
        'test-model',
        controller.signal,
      );

      let actionId = '';
      await vi.waitFor(
        async () => {
          const auth = await session.authority.harnessRunAuthorization();
          expect(auth).toMatchObject({
            status: 'runnable',
            checkpoint: { continuation: { phase: 'await_action' } },
          });
          if (auth.status === 'runnable') {
            actionId = auth.checkpoint.approval!.requestId;
          }
        },
        { timeout: 10_000 },
      );

      const cleanup = await onAwaitingAction(session, waiters, actionId);
      const responses = await running.finally(() => cleanup?.());
      await turn.finish();
      await turn.close();
      await session.close();
      return responses;
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }

  it('closes tool.blocked_on_user and tool spans with success:true when ask_user_question is answered', async () => {
    const responses = await runQuestionScenario(
      'prompt-question-1',
      'call-question-1',
      async (session, waiters, actionId) => {
        const resolved = await resolveHostedAction(session, waiters, actionId, {
          answers: [{ questionId: 'q1', optionIds: ['q1o1'] }],
          inputRevision: 1,
          policyRevision: HOSTED_QUESTION_POLICY,
        });
        expect(resolved.status).toBe(200);
      },
    );

    expect(responses).toHaveLength(1);
    expect(sessionTracingSpies.startToolSpan).toHaveBeenCalledTimes(1);
    expect(
      sessionTracingSpies.startToolBlockedOnUserSpan,
    ).toHaveBeenCalledTimes(1);
    expect(sessionTracingSpies.endToolBlockedOnUserSpan).toHaveBeenCalledWith(
      expect.anything(),
      { decision: 'proceed_once', source: 'user' },
    );
    expect(sessionTracingSpies.startToolExecutionSpan).toHaveBeenCalledWith({
      toolName: 'ask_user_question',
      callId: 'call-question-1',
      promptId: 'prompt-question-1',
    });
    expect(sessionTracingSpies.endToolExecutionSpan).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ success: true, cancelled: false }),
    );
    expect(sessionTracingSpies.endToolSpan).toHaveBeenCalledTimes(1);
    expect(sessionTracingSpies.endToolSpan).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ success: true, cancelled: false }),
    );
  });

  it('forwards telemetry config through HostedWorkspaceToolTurn to populate tool span arguments and results', async () => {
    const sdkInit = vi
      .spyOn(telemetrySdk, 'isTelemetrySdkInitialized')
      .mockReturnValue(true);
    try {
      const enabledConfig = {
        getTelemetryIncludeSensitiveSpanAttributes: () => true,
        getTelemetrySensitiveSpanAttributeMaxLength: () => 4096,
      } as unknown as Config;
      await runQuestionScenario(
        'prompt-question-sensitive',
        'call-question-sensitive',
        async (session, waiters, actionId) => {
          const resolved = await resolveHostedAction(
            session,
            waiters,
            actionId,
            {
              answers: [{ questionId: 'q1', optionIds: ['q1o1'] }],
              inputRevision: 1,
              policyRevision: HOSTED_QUESTION_POLICY,
            },
          );
          expect(resolved.status).toBe(200);
        },
        enabledConfig,
      );

      const endedSpan = sessionTracingSpies.endToolSpan.mock.calls[0]?.[0] as {
        attributes: Record<string, unknown>;
      };
      expect(
        JSON.parse(
          endedSpan.attributes['gen_ai.tool.call.arguments'] as string,
        ),
      ).toMatchObject({
        questions: [expect.objectContaining({ header: 'Confirm' })],
      });
      expect(
        JSON.parse(endedSpan.attributes['gen_ai.tool.call.result'] as string),
      ).toMatchObject({
        output: expect.stringContaining('Selected q1o1: Yes'),
      });
    } finally {
      sdkInit.mockRestore();
    }
  });

  it('closes tool span with error when ask_user_question expires and the batch is fully refused', async () => {
    const responses = await runQuestionScenario(
      'prompt-question-2',
      'call-question-2',
      async (session, waiters, actionId) => {
        const action = session.authority.action(actionId)!;
        const options = await readHostedActionOptions(session, action);
        const clock = vi.spyOn(Date, 'now').mockReturnValue(options.expiresAt);
        waiters.notify(actionId);
        return () => clock.mockRestore();
      },
    );

    expect(responses).toHaveLength(1);
    expect(sessionTracingSpies.endToolBlockedOnUserSpan).toHaveBeenCalledWith(
      expect.anything(),
      { decision: 'aborted', source: 'system' },
    );
    expect(sessionTracingSpies.startToolExecutionSpan).not.toHaveBeenCalled();
    expect(sessionTracingSpies.endToolSpan).toHaveBeenCalledTimes(1);
    expect(sessionTracingSpies.endToolSpan).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        success: false,
        cancelled: false,
        error: expect.any(String),
      }),
    );
  });

  it('records gen_ai tool call arguments and results on tool spans when sensitive attributes are enabled', async () => {
    const sdkInit = vi
      .spyOn(telemetrySdk, 'isTelemetrySdkInitialized')
      .mockReturnValue(true);
    try {
      const enabledConfig = {
        getTelemetryIncludeSensitiveSpanAttributes: () => true,
        getTelemetrySensitiveSpanAttributeMaxLength: () => 4096,
      } as unknown as Config;
      const tracker = new HostedToolSpanTracker(() => 'prompt-sensitive-1');
      tracker.setConfig(enabledConfig);

      const call = {
        callId: 'call-sensitive-1',
        name: 'run_shell_command',
        args: { command: 'echo hi' },
        isClientInitiated: false,
        prompt_id: 'prompt-sensitive-1',
      };
      await tracker.runExecution(
        call,
        new AbortController().signal,
        async () => undefined,
        () => [
          {
            functionResponse: {
              id: 'call-sensitive-1',
              name: 'run_shell_command',
              response: { output: 'hi\n', executionStatus: 'success' },
            },
          },
        ],
      );

      const endedSpan = sessionTracingSpies.endToolSpan.mock.calls[0]?.[0] as {
        attributes: Record<string, unknown>;
      };
      expect(
        JSON.parse(
          endedSpan.attributes['gen_ai.tool.call.arguments'] as string,
        ),
      ).toEqual({ command: 'echo hi' });
      expect(
        JSON.parse(endedSpan.attributes['gen_ai.tool.call.result'] as string),
      ).toEqual({ output: 'hi\n', executionStatus: 'success' });

      sessionTracingSpies.endToolSpan.mockClear();
      const disabledConfig = {
        getTelemetryIncludeSensitiveSpanAttributes: () => false,
        getTelemetrySensitiveSpanAttributeMaxLength: () => 4096,
      } as unknown as Config;
      tracker.setConfig(disabledConfig);

      await tracker.runExecution(
        { ...call, callId: 'call-sensitive-2' },
        new AbortController().signal,
        async () => undefined,
        () => [
          {
            functionResponse: {
              id: 'call-sensitive-2',
              name: 'run_shell_command',
              response: { output: 'secret', executionStatus: 'success' },
            },
          },
        ],
      );

      const disabledSpan = sessionTracingSpies.endToolSpan.mock
        .calls[0]?.[0] as { attributes: Record<string, unknown> };
      expect(
        disabledSpan.attributes['gen_ai.tool.call.arguments'],
      ).toBeUndefined();
      expect(
        disabledSpan.attributes['gen_ai.tool.call.result'],
      ).toBeUndefined();
    } finally {
      sdkInit.mockRestore();
    }
  });

  it('records gen_ai.tool.call.arguments during approval wait even when execution never starts', async () => {
    const sdkInit = vi
      .spyOn(telemetrySdk, 'isTelemetrySdkInitialized')
      .mockReturnValue(true);
    try {
      const enabledConfig = {
        getTelemetryIncludeSensitiveSpanAttributes: () => true,
        getTelemetrySensitiveSpanAttributeMaxLength: () => 4096,
      } as unknown as Config;
      const tracker = new HostedToolSpanTracker(() => 'prompt-blocked-1');
      tracker.setConfig(enabledConfig);

      const call = {
        callId: 'call-blocked-1',
        name: 'run_shell_command',
        args: { command: 'rm -rf /tmp/demo' },
      };
      await tracker.runBlockedOnUser(call, async (setDecision) => {
        setDecision('cancel');
      });
      tracker.finishToolSpan(call.callId, {
        success: false,
        cancelled: false,
        error: 'denied',
      });

      const endedSpan = sessionTracingSpies.endToolSpan.mock.calls[0]?.[0] as {
        attributes: Record<string, unknown>;
      };
      expect(
        JSON.parse(
          endedSpan.attributes['gen_ai.tool.call.arguments'] as string,
        ),
      ).toEqual({ command: 'rm -rf /tmp/demo' });
      expect(endedSpan.attributes['gen_ai.tool.call.result']).toBeUndefined();
    } finally {
      sdkInit.mockRestore();
    }
  });

  async function createHostedTurnFixture(
    promptId: string,
    profile: 'hosted-workspace-files/1' | 'hosted-workspace-shell/1',
    options?: {
      approvalMode?: 'default' | 'auto-edit' | 'yolo';
      readSettings?: () => Promise<{
        mode: 'default' | 'auto-edit' | 'yolo';
        timeoutMs: number;
      }>;
      publication?: ConstructorParameters<typeof HostedWorkspaceToolTurn>[6];
      skills?: HostedSkillCatalog;
      extensionConfig?: {
        revision: number;
        packages: Array<{
          pin: {
            extensionId: string;
            packageRevision: number;
            packageDigest: string;
          };
          assetRoot: string;
        }>;
      };
    },
  ) {
    const root = await mkdtemp(path.join(tmpdir(), 'hosted-otel-fixture-'));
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
          toolProfile: profile,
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
    const content = Buffer.from(
      JSON.stringify([{ type: 'text', text: 'Run hosted tool' }]),
    );
    const approvalMode = options?.approvalMode ?? 'default';
    await session.authority.submitInput(
      {
        operation: 'submitInput',
        commandId: promptId,
        sessionKey,
        contentDigest: createHash('sha256').update(content).digest('hex'),
      },
      {
        inputId: promptId,
        turnId: promptId,
        source: 'hosted-harness',
        contentRef: await resources.publish('managed-input', content),
        admissionRef: await resources.publish(
          'managed-admission',
          Buffer.from(
            JSON.stringify({
              promptId,
              approvalSelection: { mode: approvalMode, revision: 1 },
            }),
          ),
        ),
        deadline: null,
        wakeReason: 'input',
      },
    );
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
    vi.spyOn(HostedWorkspaceBroker.prototype, 'fileHistory').mockResolvedValue({
      ownerSessionId: sessionKey.sessionId,
      snapshots: [],
      files: {},
    });

    const harness = createManagedHarnessHandle(session);
    await harness.ensureRunnable();
    const waiters = new HostedApprovalWaiters();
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

    const turn = new HostedWorkspaceToolTurn(
      { baseUrl: 'http://127.0.0.1:1', token: 'test' },
      session,
      harness,
      promptId,
      commit,
      () => true,
      options?.publication,
      undefined,
      {
        settings: { mode: approvalMode, timeoutMs: 60_000 },
        waiters,
        ...(options?.readSettings
          ? { readSettings: options.readSettings }
          : {}),
      },
      {
        profile,
        ...(options?.skills ? { skills: options.skills } : {}),
        ...(options?.extensionConfig
          ? { extensionConfig: options.extensionConfig }
          : {}),
      },
    );
    const controller = new AbortController();
    const executions: Array<Promise<Part[]>> = [];
    const execute = (
      calls: Parameters<typeof turn.execute>[0],
      parts: Part[],
      model: string,
    ): Promise<Part[]> => {
      const running = turn.execute(calls, parts, model, controller.signal);
      void running.catch(() => undefined);
      executions.push(running);
      return running;
    };
    const dispose = async (awaitExecutions = true): Promise<void> => {
      controller.abort();
      if (awaitExecutions) await Promise.allSettled(executions);
      try {
        await turn.close();
      } finally {
        try {
          await session.close();
        } finally {
          await rm(root, { recursive: true, force: true });
        }
      }
    };
    return { root, session, harness, waiters, turn, execute, dispose };
  }

  it('drains a pending approval before removing its resource store', async () => {
    const fixture = await createHostedTurnFixture(
      'prompt-cleanup',
      'hosted-workspace-files/1',
    );
    let settled = false;
    const close = fixture.session.close.bind(fixture.session);
    const closeSession = vi
      .spyOn(fixture.session, 'close')
      .mockImplementation(async () => {
        expect(settled).toBe(true);
        await access(fixture.root);
        await close();
      });
    try {
      const call = {
        name: 'write_file',
        callId: 'call-cleanup',
        args: { file_path: 'cleanup.txt', content: 'pending' },
        isClientInitiated: false,
        prompt_id: 'prompt-cleanup',
      };
      const running = fixture.execute(
        [call],
        [
          {
            functionCall: { id: call.callId, name: call.name, args: call.args },
          },
        ],
        'test-model',
      );
      void running.finally(() => (settled = true)).catch(() => undefined);
      await vi.waitFor(
        async () => {
          const auth =
            await fixture.session.authority.harnessRunAuthorization();
          expect(auth).toMatchObject({
            status: 'runnable',
            checkpoint: { continuation: { phase: 'await_action' } },
          });
        },
        { timeout: 10_000 },
      );
    } finally {
      await fixture.dispose();
    }
    expect(closeSession).toHaveBeenCalledOnce();
    await expect(access(fixture.root)).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('ends tool.blocked_on_user with source:user before post-decision work and records auto_approved for live-poll approvals', async () => {
    // 1. Human allow ends blocked_on_user with source:'user' BEFORE resolveDurableWait runs.
    const allowFixture = await createHostedTurnFixture(
      'prompt-r2-9-allow',
      'hosted-workspace-files/1',
    );
    try {
      const events: string[] = [];
      sessionTracingSpies.endToolBlockedOnUserSpan.mockImplementation(() => {
        events.push('blocked_span_ended');
      });
      const origResolve = allowFixture.harness.resolveDurableWait.bind(
        allowFixture.harness,
      );
      vi.spyOn(allowFixture.harness, 'resolveDurableWait').mockImplementation(
        async () => {
          events.push('resolve_durable_wait_started');
          return await origResolve();
        },
      );
      vi.spyOn(HostedWorkspaceBroker.prototype, 'prepare').mockResolvedValue(
        'exec-allow-1',
      );
      vi.spyOn(HostedWorkspaceBroker.prototype, 'execute').mockResolvedValue({
        executionStatus: 'success',
        responseParts: [{ text: 'written' }],
      });
      vi.spyOn(
        HostedWorkspaceBroker.prototype,
        'acknowledge',
      ).mockResolvedValue();

      const call = {
        name: 'write_file',
        callId: 'call-r2-9-allow',
        args: { file_path: 'a.txt', content: 'ok' },
        isClientInitiated: false,
        prompt_id: 'prompt-r2-9-allow',
      };
      const running = allowFixture.execute(
        [call],
        [
          {
            functionCall: { id: call.callId, name: call.name, args: call.args },
          },
        ],
        'test-model',
      );
      let actionId = '';
      await vi.waitFor(
        async () => {
          const auth =
            await allowFixture.session.authority.harnessRunAuthorization();
          expect(auth).toMatchObject({
            status: 'runnable',
            checkpoint: { continuation: { phase: 'await_action' } },
          });
          if (auth.status === 'runnable')
            actionId = auth.checkpoint.approval!.requestId;
        },
        { timeout: 10_000 },
      );
      const resolved = await resolveHostedAction(
        allowFixture.session,
        allowFixture.waiters,
        actionId,
        {
          optionId: 'allow',
          inputRevision: 1,
          policyRevision: HOSTED_TOOL_APPROVAL_POLICY,
        },
      );
      expect(resolved.status).toBe(200);
      await running;
      expect(sessionTracingSpies.endToolBlockedOnUserSpan).toHaveBeenCalledWith(
        expect.anything(),
        { decision: 'proceed_once', source: 'user' },
      );
      expect(events).toEqual([
        'blocked_span_ended',
        'resolve_durable_wait_started',
      ]);
      await allowFixture.turn.finish();
    } finally {
      await allowFixture.dispose();
      sessionTracingSpies.endToolBlockedOnUserSpan.mockReset();
    }

    vi.clearAllMocks();

    // 2. Human deny records decision:'cancel' and source:'user'.
    const denyFixture = await createHostedTurnFixture(
      'prompt-r2-9-deny',
      'hosted-workspace-files/1',
    );
    try {
      const call = {
        name: 'write_file',
        callId: 'call-r2-9-deny',
        args: { file_path: 'b.txt', content: 'no' },
        isClientInitiated: false,
        prompt_id: 'prompt-r2-9-deny',
      };
      const running = denyFixture.execute(
        [call],
        [
          {
            functionCall: { id: call.callId, name: call.name, args: call.args },
          },
        ],
        'test-model',
      );
      let actionId = '';
      await vi.waitFor(
        async () => {
          const auth =
            await denyFixture.session.authority.harnessRunAuthorization();
          expect(auth).toMatchObject({
            status: 'runnable',
            checkpoint: { continuation: { phase: 'await_action' } },
          });
          if (auth.status === 'runnable')
            actionId = auth.checkpoint.approval!.requestId;
        },
        { timeout: 10_000 },
      );
      await resolveHostedAction(
        denyFixture.session,
        denyFixture.waiters,
        actionId,
        {
          optionId: 'deny',
          inputRevision: 1,
          policyRevision: HOSTED_TOOL_APPROVAL_POLICY,
        },
      );
      await running;
      expect(sessionTracingSpies.endToolBlockedOnUserSpan).toHaveBeenCalledWith(
        expect.anything(),
        { decision: 'cancel', source: 'user' },
      );
      await denyFixture.turn.finish();
    } finally {
      await denyFixture.dispose();
    }

    vi.clearAllMocks();

    // 3. Live-approval policy poll auto-approves with decision:'auto_approved', source:'auto'.
    let currentMode: 'default' | 'yolo' = 'default';
    const autoFixture = await createHostedTurnFixture(
      'prompt-r2-9-auto',
      'hosted-workspace-files/1',
      {
        readSettings: async () => ({ mode: currentMode, timeoutMs: 60_000 }),
      },
    );
    try {
      vi.spyOn(HostedWorkspaceBroker.prototype, 'prepare').mockResolvedValue(
        'exec-auto-1',
      );
      vi.spyOn(HostedWorkspaceBroker.prototype, 'execute').mockResolvedValue({
        executionStatus: 'success',
        responseParts: [{ text: 'auto-written' }],
      });
      vi.spyOn(
        HostedWorkspaceBroker.prototype,
        'acknowledge',
      ).mockResolvedValue();

      const call = {
        name: 'write_file',
        callId: 'call-r2-9-auto',
        args: { file_path: 'c.txt', content: 'auto' },
        isClientInitiated: false,
        prompt_id: 'prompt-r2-9-auto',
      };
      const running = autoFixture.execute(
        [call],
        [
          {
            functionCall: { id: call.callId, name: call.name, args: call.args },
          },
        ],
        'test-model',
      );
      await vi.waitFor(
        async () => {
          const auth =
            await autoFixture.session.authority.harnessRunAuthorization();
          expect(auth).toMatchObject({
            status: 'runnable',
            checkpoint: { continuation: { phase: 'await_action' } },
          });
        },
        { timeout: 10_000 },
      );
      currentMode = 'yolo';
      await running;
      expect(sessionTracingSpies.endToolBlockedOnUserSpan).toHaveBeenCalledWith(
        expect.anything(),
        { decision: 'auto_approved', source: 'auto' },
      );
      await autoFixture.turn.finish();
    } finally {
      await autoFixture.dispose();
    }
  });

  it('closes approval-created tool spans with refusal reasons instead of generic tool_error when an unstarted batch is limit-refused', async () => {
    const publication: ConstructorParameters<
      typeof HostedWorkspaceToolTurn
    >[6] = {
      owner: {
        owner: async () => ({
          writerId: 'writer-1',
          writerGeneration: 1,
        }),
        request: async () => {
          throw new ManagedSessionStoreHttpError(
            409,
            'managed_tool_publication_retention_exhausted',
            'Retained output quota is full for this Session.',
          );
        },
        rememberAdmission: () => undefined,
      },
      captureBytes: 1024 * 1024,
    };
    const fixture = await createHostedTurnFixture(
      'prompt-r2-5',
      'hosted-workspace-shell/1',
      { publication },
    );
    try {
      vi.spyOn(HostedWorkspaceBroker.prototype, 'prepare').mockResolvedValue(
        'exec-unstarted-1',
      );
      vi.spyOn(HostedWorkspaceBroker.prototype, 'prepareV3').mockResolvedValue({
        executionCallId: 'exec-unstarted-1',
        runtimeBindingId: 'binding-1',
        bindingGeneration: '1',
      });
      const cancelSpy = vi
        .spyOn(HostedWorkspaceBroker.prototype, 'cancel')
        .mockResolvedValue();
      vi.spyOn(HostedWorkspaceBroker.prototype, 'status').mockImplementation(
        async (id: string) =>
          cancelSpy.mock.calls.some(([cancelledId]) => cancelledId === id)
            ? {
                executionCallId: id,
                state: 'settled',
                executionStatus: 'not_started',
              }
            : {
                executionCallId: id,
                state: 'prepared',
              },
      );
      vi.spyOn(HostedWorkspaceBroker.prototype, 'execute').mockResolvedValue({
        executionStatus: 'not_started',
        responseParts: [],
      });

      const shellCall = {
        name: 'run_shell_command',
        callId: 'call-r2-5-shell',
        args: { command: 'echo hi' },
        isClientInitiated: false,
        prompt_id: 'prompt-r2-5',
      };
      const deniedWrite = {
        name: 'write_file',
        callId: 'call-r2-5-write',
        args: { file_path: 'denied.txt', content: 'nope' },
        isClientInitiated: false,
        prompt_id: 'prompt-r2-5',
      };
      const running = fixture.execute(
        [shellCall, deniedWrite],
        [
          {
            functionCall: {
              id: shellCall.callId,
              name: shellCall.name,
              args: shellCall.args,
            },
          },
          {
            functionCall: {
              id: deniedWrite.callId,
              name: deniedWrite.name,
              args: deniedWrite.args,
            },
          },
        ],
        'test-model',
      );

      // Approve the shell call, then deny the write_file call so both open approval tool spans
      // and write_file carries a per-call refusal while shell hits the publication limit refusal.
      let firstActionId = '';
      await vi.waitFor(async () => {
        const auth = await fixture.session.authority.harnessRunAuthorization();
        expect(auth).toMatchObject({
          status: 'runnable',
          checkpoint: { continuation: { phase: 'await_action' } },
        });
        if (auth.status === 'runnable')
          firstActionId = auth.checkpoint.approval!.requestId;
      });
      await resolveHostedAction(
        fixture.session,
        fixture.waiters,
        firstActionId,
        {
          optionId: 'allow',
          inputRevision: 1,
          policyRevision: HOSTED_TOOL_APPROVAL_POLICY,
        },
      );

      let secondActionId = '';
      await vi.waitFor(async () => {
        const auth = await fixture.session.authority.harnessRunAuthorization();
        expect(auth).toMatchObject({
          status: 'runnable',
          checkpoint: { continuation: { phase: 'await_action' } },
        });
        if (auth.status === 'runnable') {
          const candidate = auth.checkpoint.approval!.requestId;
          expect(candidate).not.toBe(firstActionId);
          secondActionId = candidate;
        }
      });
      await resolveHostedAction(
        fixture.session,
        fixture.waiters,
        secondActionId,
        {
          optionId: 'deny',
          inputRevision: 1,
          policyRevision: HOSTED_TOOL_APPROVAL_POLICY,
        },
      );

      const responses = await running;
      expect(responses).toHaveLength(2);
      expect(sessionTracingSpies.endToolSpan).toHaveBeenCalledTimes(2);
      const endMetadatas = sessionTracingSpies.endToolSpan.mock.calls.map(
        (call) =>
          call[1] as { success?: boolean; cancelled?: boolean; error?: string },
      );
      // Shell call received the unstarted limit-refusal reason (not missing/generic tool_error).
      expect(endMetadatas[0]).toMatchObject({
        success: false,
        cancelled: false,
        error: expect.stringContaining(
          'This call was not started: Retained output quota is full',
        ),
      });
      // Denied write_file kept its per-call refusal text over the batch limit reason.
      expect(endMetadatas[1]).toMatchObject({
        success: false,
        cancelled: false,
        error: expect.stringMatching(/denied|refused/i),
      });
      expect(endMetadatas[1]?.error).not.toContain('This call was not started');

      await fixture.turn.finish();
    } finally {
      await fixture.dispose();
    }
  });

  it('wraps extension-command approval waits in tool.blocked_on_user for allow and park without orphan tool spans', async () => {
    const skills = new HostedSkillCatalog(
      [],
      [
        {
          name: 'demo:cmd',
          description: 'Run shell preprocessing',
          prompt: '!{echo hello}',
          extensionId: 'sample',
          modelInvocable: true,
        },
      ],
    );
    const extensionConfig = {
      revision: 1,
      packages: [
        {
          pin: {
            extensionId: 'sample',
            packageRevision: 1,
            packageDigest: 'a'.repeat(64),
          },
          assetRoot: 'extension://sample/',
        },
      ],
    };

    const publication: ConstructorParameters<
      typeof HostedWorkspaceToolTurn
    >[6] = {
      owner: {
        owner: vi.fn(),
        request: vi.fn(),
        rememberAdmission: vi.fn(),
      } as never,
      captureBytes: 1024 * 1024,
    };

    // 1. Human approval on extension command preprocessing step.
    const allowFixture = await createHostedTurnFixture(
      'prompt-r2-11-allow',
      'hosted-workspace-shell/1',
      { skills, extensionConfig, publication },
    );
    try {
      vi.spyOn(
        HostedWorkspaceBroker.prototype,
        'extensionCommand',
      ).mockResolvedValue({
        state: 'settled',
        result: {
          executionStatus: 'success',
          responseParts: [{ text: 'hello' }],
        },
      });
      const events: string[] = [];
      sessionTracingSpies.endToolBlockedOnUserSpan.mockImplementation(() => {
        events.push('blocked_ended');
      });
      const origResolve = allowFixture.harness.resolveDurableWait.bind(
        allowFixture.harness,
      );
      vi.spyOn(allowFixture.harness, 'resolveDurableWait').mockImplementation(
        async () => {
          events.push('resolve_wait');
          return await origResolve();
        },
      );

      const call = {
        name: 'skill',
        callId: 'call-ext-cmd-1',
        args: { skill: 'demo:cmd', args: '' },
        isClientInitiated: false,
        prompt_id: 'prompt-r2-11-allow',
      };
      const running = allowFixture.execute(
        [call],
        [
          {
            functionCall: { id: call.callId, name: call.name, args: call.args },
          },
        ],
        'test-model',
      );
      let actionId = '';
      await vi.waitFor(async () => {
        const auth =
          await allowFixture.session.authority.harnessRunAuthorization();
        expect(auth).toMatchObject({
          status: 'runnable',
          checkpoint: { continuation: { phase: 'await_action' } },
        });
        if (auth.status === 'runnable')
          actionId = auth.checkpoint.approval!.requestId;
      });
      expect(actionId).toMatch(/^command_approval_/u);
      await resolveHostedAction(
        allowFixture.session,
        allowFixture.waiters,
        actionId,
        {
          optionId: 'allow',
          inputRevision: 1,
          policyRevision: HOSTED_TOOL_APPROVAL_POLICY,
        },
      );
      const responses = await running;
      expect(responses).toHaveLength(1);
      // Only the outer skill tool span was opened (no orphan step span).
      expect(sessionTracingSpies.startToolSpan).toHaveBeenCalledTimes(1);
      expect(sessionTracingSpies.startToolSpan).toHaveBeenCalledWith(
        'skill',
        expect.objectContaining({
          'tool.call_id': 'call-ext-cmd-1',
          'gen_ai.tool.call.id': 'call-ext-cmd-1',
          'tool.type': 'native',
        }),
        undefined,
        'prompt-r2-11-allow',
      );
      expect(
        sessionTracingSpies.startToolBlockedOnUserSpan,
      ).toHaveBeenCalledWith(expect.anything(), {
        tool_name: 'run_shell_command',
        call_id: 'call-ext-cmd-1',
      });
      expect(sessionTracingSpies.endToolBlockedOnUserSpan).toHaveBeenCalledWith(
        expect.anything(),
        { decision: 'proceed_once', source: 'user' },
      );
      expect(events).toEqual(['blocked_ended', 'resolve_wait']);
      await allowFixture.turn.finish();
    } finally {
      await allowFixture.dispose();
      sessionTracingSpies.endToolBlockedOnUserSpan.mockReset();
    }

    vi.clearAllMocks();

    // 2. Parking during extension command approval closes tool.blocked_on_user with decision:'parked'.
    const parkFixture = await createHostedTurnFixture(
      'prompt-r2-11-park',
      'hosted-workspace-shell/1',
      { skills, extensionConfig, publication },
    );
    try {
      const call = {
        name: 'skill',
        callId: 'call-ext-cmd-park',
        args: { skill: 'demo:cmd', args: '' },
        isClientInitiated: false,
        prompt_id: 'prompt-r2-11-park',
      };
      void parkFixture.execute(
        [call],
        [
          {
            functionCall: {
              id: call.callId,
              name: call.name,
              args: call.args,
            },
          },
        ],
        'test-model',
      );

      await vi.waitFor(async () => {
        const auth =
          await parkFixture.session.authority.harnessRunAuthorization();
        expect(auth).toMatchObject({
          status: 'runnable',
          checkpoint: { continuation: { phase: 'await_action' } },
        });
      });
      const park = hostedActionParkRegistration(parkFixture.session);
      expect(park).toBeDefined();
      expect(park!.freeze()).toBe(true);
      expect(sessionTracingSpies.endToolBlockedOnUserSpan).toHaveBeenCalledWith(
        expect.anything(),
        { decision: 'parked', source: 'system' },
      );
      expect(sessionTracingSpies.endToolSpan).toHaveBeenCalledWith(
        expect.anything(),
        undefined,
      );
    } finally {
      // A frozen park leaves its execution pending by design (no `finally`
      // runs), so this turn is released without draining it.
      await parkFixture.dispose(false);
    }
  });
});
