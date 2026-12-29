/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { SpanStatusCode } from '@opentelemetry/api';

const mockState = vi.hoisted(() => ({
  sdkInitialized: true,
}));

vi.mock('./sdk-state.js', () => ({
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

  function createMockSpan(
    name: string,
    opts?: { attributes?: Record<string, unknown> },
  ) {
    const id = String(++seq).padStart(16, '0');
    const record: MockSpanRecord = {
      name,
      attributes: { ...(opts?.attributes ?? {}) },
      statuses: [],
      ended: false,
    };
    mockSpans.push(record);
    return {
      ...record,
      spanContext: () => ({
        traceId: '1'.repeat(32),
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
  }

  return {
    ...actual,
    trace: {
      ...actual.trace,
      getTracer: () => ({
        startSpan: (
          name: string,
          opts?: { attributes?: Record<string, unknown> },
        ) => createMockSpan(name, opts),
      }),
    },
  };
});

import {
  clearSessionTracingForTesting,
  endSubagentSpan,
  endToolBlockedOnUserSpan,
  endToolExecutionSpan,
  endToolSpan,
  runInSubagentSpanContext,
  runInToolSpanContext,
  setToolSpanApproval,
  startInteractionSpan,
  startSubagentSpan,
  startToolBlockedOnUserSpan,
  startToolExecutionSpan,
  startToolSpan,
} from './session-tracing.js';

describe('session-tracing tool span correlation and metadata', () => {
  beforeEach(() => {
    mockSpans.length = 0;
    mockState.sdkInitialized = true;
    clearSessionTracingForTesting();
  });

  afterEach(() => {
    clearSessionTracingForTesting();
  });

  it('stamps qwen-code.prompt_id on standalone tool spans without an active interaction parent', () => {
    const span = startToolSpan(
      'run_shell_command',
      {
        'tool.call_id': 'call-standalone-1',
        'gen_ai.tool.call.id': 'provider-call-1',
        'tool.type': 'native',
      },
      undefined,
      'prompt-orphan-1',
    );
    endToolSpan(span, {
      success: false,
      failureKind: 'permission_denied',
      approvalOutcome: 'denied',
      approvalSource: 'policy',
      error: 'Denied by session policy',
    });

    const toolRecord = mockSpans.find((s) => s.name === 'qwen-code.tool');
    expect(toolRecord).toBeDefined();
    expect(toolRecord?.attributes).toMatchObject({
      'qwen-code.prompt_id': 'prompt-orphan-1',
      'tool.call_id': 'call-standalone-1',
      'gen_ai.tool.call.id': 'provider-call-1',
      'tool.type': 'native',
      'tool.failure_kind': 'permission_denied',
      'error.type': 'permission_denied',
      'tool.approval.outcome': 'denied',
      'tool.approval.source': 'policy',
      success: false,
    });
    expect(toolRecord?.statuses).toEqual([
      { code: SpanStatusCode.ERROR, message: 'Denied by session policy' },
    ]);
  });

  it('inherits qwen-code.prompt_id across nested tool, execution, and blocked spans', () => {
    startInteractionSpan(
      {
        getSessionId: () => 'sess-1',
        getApprovalMode: () => 'default',
      },
      {
        promptId: 'prompt-owned-1',
        model: 'qwen-max',
        messageType: 'userQuery',
      },
    );

    const outer = startToolSpan('code_mode', { 'tool.call_id': 'outer-1' });
    const blocked = startToolBlockedOnUserSpan(outer, {
      tool_name: 'code_mode',
      call_id: 'outer-1',
    });
    endToolBlockedOnUserSpan(blocked, {
      decision: 'proceed_once',
      source: 'user',
    });
    setToolSpanApproval(outer, 'proceed_once', 'user');

    runInToolSpanContext(outer, () => {
      const exec = startToolExecutionSpan({
        toolName: 'code_mode',
        callId: 'outer-1',
      });
      const nested = startToolSpan('read_file', {
        'tool.call_id': 'inner-1',
        'tool.parent_call_id': 'outer-1',
        'tool.source': 'code_mode',
      });
      endToolSpan(nested, { success: true });
      endToolExecutionSpan(exec, { success: true });
    });
    endToolSpan(outer, { success: true });

    const outerRecord = mockSpans.find(
      (s) =>
        s.attributes['tool.call_id'] === 'outer-1' &&
        s.name === 'qwen-code.tool',
    );
    const blockedRecord = mockSpans.find(
      (s) => s.name === 'qwen-code.tool.blocked_on_user',
    );
    const execRecord = mockSpans.find(
      (s) => s.name === 'qwen-code.tool.execution',
    );
    const nestedRecord = mockSpans.find(
      (s) => s.attributes['tool.call_id'] === 'inner-1',
    );

    expect(outerRecord?.attributes['qwen-code.prompt_id']).toBe(
      'prompt-owned-1',
    );
    expect(outerRecord?.attributes['tool.approval.outcome']).toBe(
      'proceed_once',
    );
    expect(outerRecord?.attributes['tool.approval.source']).toBe('user');
    expect(blockedRecord?.attributes['qwen-code.prompt_id']).toBe(
      'prompt-owned-1',
    );
    expect(execRecord?.attributes['qwen-code.prompt_id']).toBe(
      'prompt-owned-1',
    );
    expect(nestedRecord?.attributes['qwen-code.prompt_id']).toBe(
      'prompt-owned-1',
    );
    expect(nestedRecord?.attributes['tool.parent_call_id']).toBe('outer-1');
  });

  it('inherits invoking_request_id as qwen-code.prompt_id inside a subagent span when explicit promptId is omitted', async () => {
    const subagent = startSubagentSpan({
      agentId: 'sub-1',
      subagentName: 'Explore',
      invocationKind: 'foreground',
      isBuiltIn: true,
      depth: 0,
      invokingRequestId: 'prompt-parent-sub-1',
      sessionId: 'sess-1',
    });

    await runInSubagentSpanContext(subagent, async () => {
      const span = startToolSpan('read_file', { 'tool.call_id': 'sub-tool-1' });
      endToolSpan(span, { success: true });
    });
    endSubagentSpan(subagent, { status: 'completed' });

    const toolRecord = mockSpans.find((s) => s.name === 'qwen-code.tool');
    expect(toolRecord?.attributes['qwen-code.prompt_id']).toBe(
      'prompt-parent-sub-1',
    );
  });

  it('preserves UNSET status while recording approval outcome on cancelled tool spans', () => {
    const span = startToolSpan(
      'run_shell_command',
      { 'tool.call_id': 'call-cancel-1' },
      undefined,
      'prompt-cancel-1',
    );
    endToolSpan(span, {
      success: false,
      cancelled: true,
      approvalOutcome: 'cancel',
      approvalSource: 'user',
    });

    const toolRecord = mockSpans.find((s) => s.name === 'qwen-code.tool');
    expect(toolRecord?.attributes).toMatchObject({
      'qwen-code.prompt_id': 'prompt-cancel-1',
      'tool.failure_kind': 'cancelled',
      'tool.approval.outcome': 'cancel',
      'tool.approval.source': 'user',
      success: false,
    });
    expect(toolRecord?.attributes['error.type']).toBeUndefined();
    expect(toolRecord?.statuses).toHaveLength(0);
  });

  it('prefers explicit errorType over failureKind for error.type on failed tool spans', () => {
    const span = startToolSpan(
      'run_shell_command',
      { 'tool.call_id': 'call-errtype-1' },
      undefined,
      'prompt-errtype-1',
    );
    endToolSpan(span, {
      success: false,
      failureKind: 'tool_error',
      errorType: 'EXECUTION_FAILED',
      error: 'exit code 1',
    });

    const toolRecord = mockSpans.find((s) => s.name === 'qwen-code.tool');
    expect(toolRecord?.attributes['tool.failure_kind']).toBe('tool_error');
    expect(toolRecord?.attributes['error.type']).toBe('EXECUTION_FAILED');
  });
});
