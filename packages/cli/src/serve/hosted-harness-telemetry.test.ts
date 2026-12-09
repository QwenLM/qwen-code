/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtemp, rm } from 'node:fs/promises';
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
import {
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
import { createHttpManagedSessionStores } from '@qwen-code/qwen-code-core/managed-runtime/http-managed-session-store.js';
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
        { 'tool.call_id': 'call-mem-1' },
        undefined,
        'prompt-trace-1',
      );
      expect(sessionTracingSpies.runInToolSpanContext).toHaveBeenCalledTimes(1);
      expect(sessionTracingSpies.startToolExecutionSpan).toHaveBeenCalledWith({
        toolName: 'context_search',
        callId: 'call-mem-1',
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
      { decision: 'proceed_once', source: 'system' },
    );
    expect(sessionTracingSpies.startToolExecutionSpan).toHaveBeenCalledWith({
      toolName: 'ask_user_question',
      callId: 'call-question-1',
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
});
