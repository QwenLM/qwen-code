/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Part } from '@google/genai';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { trace, type Span } from '@opentelemetry/api';

const { EXPECTED_TRACEPARENT, activeSpan, sessionTracingSpies } = vi.hoisted(
  () => {
    const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
    const spanId = '00f067aa0ba902b7';
    return {
      EXPECTED_TRACEPARENT: `00-${traceId}-${spanId}-01`,
      activeSpan(traceStateValue?: string): Span {
        return {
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
  startToolBlockedOnUserSpan: vi.fn(() => activeSpan()),
  endToolBlockedOnUserSpan: vi.fn(),
  startSubagentSpan: vi.fn(() => activeSpan()),
  endSubagentSpan: vi.fn(),
  runInSubagentSpanContext: <T>(_span: unknown, fn: () => Promise<T>) => fn(),
}));

import type { HostedMemorySession } from './hosted-memory-session.js';
import { HostedWorkspaceBroker } from './hosted-workspace-broker.js';
import { HostedWorkspaceToolTurn } from './hosted-workspace-tool-turn.js';
import { PRIVATE_ROOT_CAPABILITY_DIGEST } from './managed-private-root.js';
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
});
