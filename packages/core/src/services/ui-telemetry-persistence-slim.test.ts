/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { slimUiTelemetryEventForPersistence } from './ui-telemetry-persistence-slim.js';
import type { HookLifecycleRecord } from '../telemetry/hook-lifecycle-contract.js';
import type { RequestLifecycleRecord } from '../telemetry/request-lifecycle.js';
import type { ToolLifecycleRecord } from '../telemetry/tool-lifecycle.js';
import type { UiEvent } from '../telemetry/uiTelemetry.js';

const toolCall = {
  'event.name': 'qwen-code.tool_call',
  'event.timestamp': '2026-12-14T00:00:00.000Z',
  call_id: 'call-1',
  function_name: 'edit',
  function_args: { file_path: '/a.ts', old_string: 'x'.repeat(40_000) },
  duration_ms: 12,
  duration_attributed_ms: 8,
  duration_overlap_ms: 4,
  started_at_ms: 1_700_000_000_000,
  status: 'success',
  execution_status: 'success',
  success: true,
  decision: 'auto_accept',
  prompt_id: 'sess########1',
  response_id: 'resp-1',
  tool_type: 'native',
  content_length: 10,
  metadata: { model_added_lines: 3, model_removed_lines: 1 },
  subagent_id: 'agent-1',
} as unknown as UiEvent;

const apiResponse = {
  'event.name': 'qwen-code.api_response',
  'event.timestamp': '2026-12-14T00:00:01.000Z',
  response_id: 'resp-2',
  execution_id: 'exec-2',
  model: 'qwen-plus',
  status_code: 200,
  duration_ms: 35,
  input_token_count: 50_000,
  output_token_count: 120,
  cached_content_token_count: 10,
  thoughts_token_count: 5,
  total_token_count: 50_135,
  response_text: 'y'.repeat(4_096),
  prompt_id: 'sess########1',
  auth_type: 'openai',
  ttft_ms: 11,
  generation_ms: 20,
  first_visible_offset_ms: 34,
} as unknown as UiEvent;

const apiError = {
  'event.name': 'qwen-code.api_error',
  'event.timestamp': '2026-12-14T00:00:02.000Z',
  execution_id: 'exec-3',
  model: 'qwen-plus',
  duration_ms: 50,
  prompt_id: 'sess########1',
  error_message: 'Request failed with status 429',
  error_type: 'RateLimitError',
  status_code: 429,
  failure_reason: 'rate_limited',
} as unknown as UiEvent;

const hookLifecycle = {
  'event.name': 'hook_lifecycle',
  v: 1,
  kind: 'hook',
  executionId: 'exec-h',
  runtimeId: 'rt-1',
  sessionId: 'sess',
  promptId: 'sess########1',
  agentId: null,
  eventName: 'PreToolUse',
  hookType: 'command',
  source: 'user',
  name: 'cmd',
  startedAt: 1_700_000_000_000,
  phase: 'ended',
  endedAt: 1_700_000_000_010,
  durationMs: 10,
  outcome: 'success',
} as unknown as HookLifecycleRecord;

const toolLifecycle = {
  'event.name': 'tool_lifecycle',
  v: 1,
  kind: 'tool',
  sessionId: 'sess',
  executionId: 'exec-t',
  callId: 'call-1',
  toolName: 'edit',
  phase: 'started',
  executionStatus: 'running',
  startedAt: 1_700_000_000_000,
} as unknown as ToolLifecycleRecord;

const requestLifecycle = {
  'event.name': 'request_lifecycle',
  v: 1,
  kind: 'request',
  sessionId: 'sess',
  executionId: 'exec-r',
  promptId: 'sess########1',
  model: 'qwen-plus',
  startedAt: 1_700_000_000_000,
  phase: 'started',
} as unknown as RequestLifecycleRecord;

describe('slimUiTelemetryEventForPersistence', () => {
  it('drops function_args from tool_call but keeps every consumed field', () => {
    const slim = slimUiTelemetryEventForPersistence(
      toolCall,
    ) as unknown as Record<string, unknown>;
    expect(slim).not.toHaveProperty('function_args');
    expect(slim).toMatchObject({
      'event.name': 'qwen-code.tool_call',
      call_id: 'call-1',
      function_name: 'edit',
      duration_ms: 12,
      duration_attributed_ms: 8,
      duration_overlap_ms: 4,
      started_at_ms: 1_700_000_000_000,
      status: 'success',
      success: true,
      decision: 'auto_accept',
      prompt_id: 'sess########1',
      response_id: 'resp-1',
      tool_type: 'native',
      content_length: 10,
      subagent_id: 'agent-1',
    });
    expect(slim['metadata']).toEqual({
      model_added_lines: 3,
      model_removed_lines: 1,
    });
  });

  it('drops response_text from api_response but keeps tokens and timing', () => {
    const slim = slimUiTelemetryEventForPersistence(
      apiResponse,
    ) as unknown as Record<string, unknown>;
    expect(slim).not.toHaveProperty('response_text');
    expect(slim).toMatchObject({
      'event.name': 'qwen-code.api_response',
      response_id: 'resp-2',
      execution_id: 'exec-2',
      model: 'qwen-plus',
      status_code: 200,
      duration_ms: 35,
      input_token_count: 50_000,
      output_token_count: 120,
      cached_content_token_count: 10,
      thoughts_token_count: 5,
      total_token_count: 50_135,
      prompt_id: 'sess########1',
      auth_type: 'openai',
      ttft_ms: 11,
      generation_ms: 20,
      first_visible_offset_ms: 34,
    });
  });

  it('never mutates the input event (live OTel/UI payload stays intact)', () => {
    const toolBefore = JSON.stringify(toolCall);
    const responseBefore = JSON.stringify(apiResponse);
    slimUiTelemetryEventForPersistence(toolCall);
    slimUiTelemetryEventForPersistence(apiResponse);
    expect(JSON.stringify(toolCall)).toBe(toolBefore);
    expect(JSON.stringify(apiResponse)).toBe(responseBefore);
    expect(toolCall).toHaveProperty('function_args');
    expect(apiResponse).toHaveProperty('response_text');
  });

  it('returns a new object for slimmed events, not the input reference', () => {
    expect(slimUiTelemetryEventForPersistence(toolCall)).not.toBe(toolCall);
    expect(slimUiTelemetryEventForPersistence(apiResponse)).not.toBe(
      apiResponse,
    );
  });

  it('keeps api_error untouched (error text is small and display-relevant)', () => {
    const slim = slimUiTelemetryEventForPersistence(apiError);
    expect(slim).toBe(apiError);
    expect(slim).toHaveProperty('error_message');
    expect(slim).toHaveProperty('failure_reason', 'rate_limited');
  });

  it.each([
    ['hook_lifecycle', hookLifecycle],
    ['tool_lifecycle', toolLifecycle],
    ['request_lifecycle', requestLifecycle],
  ])('keeps the %s contract byte-for-byte', (_name, event) => {
    const before = JSON.stringify(event);
    const slim = slimUiTelemetryEventForPersistence(event);
    expect(slim).toBe(event);
    expect(JSON.stringify(slim)).toBe(before);
  });

  it('passes through unrelated events unchanged', () => {
    const feedback = {
      'event.name': 'qwen-code.user_feedback',
      'event.timestamp': '2026-12-14T00:00:03.000Z',
      rating: 5,
      session_id: 'sess',
    } as unknown as UiEvent;
    expect(slimUiTelemetryEventForPersistence(feedback)).toBe(feedback);
  });

  it('still drops function_args for structured_output redacted args', () => {
    const structured = {
      ...(toolCall as unknown as Record<string, unknown>),
      function_name: 'structured_output',
      function_args: { redacted: true },
    } as unknown as UiEvent;
    const slim = slimUiTelemetryEventForPersistence(
      structured,
    ) as unknown as Record<string, unknown>;
    expect(slim).not.toHaveProperty('function_args');
    expect(slim['function_name']).toBe('structured_output');
  });
});
