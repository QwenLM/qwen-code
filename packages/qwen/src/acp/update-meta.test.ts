/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  AgentSideConnection,
  RequestPermissionRequest,
  RequestPermissionResponse,
  SessionNotification,
} from '@agentclientprotocol/sdk';
import {
  BRAND_PROTOCOL_NAMESPACE,
  CoreEvent,
  coreEvents,
} from '@qwen-code/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { wrapConnectionWithUpdateMeta } from './update-meta.js';

const ID = '11111111-1111-4111-8111-11111111111a';

class FakeConnection {
  readonly updates: SessionNotification[] = [];
  readonly permissions: RequestPermissionRequest[] = [];
  readonly extCalls: Array<{
    method: string;
    params: Record<string, unknown>;
  }> = [];

  async sessionUpdate(notification: SessionNotification): Promise<void> {
    this.updates.push(notification);
  }

  async requestPermission(
    params: RequestPermissionRequest,
  ): Promise<RequestPermissionResponse> {
    this.permissions.push(params);
    return { outcome: { outcome: 'selected', optionId: 'proceed_once' } };
  }

  async extMethod(
    method: string,
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    this.extCalls.push({ method, params });
    return { ok: true };
  }
}

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
  vi.restoreAllMocks();
});

function setup() {
  const raw = new FakeConnection();
  const { connection, tracker } = wrapConnectionWithUpdateMeta(
    raw as unknown as AgentSideConnection,
  );
  cleanups.push(() => tracker.dispose());
  return { raw, connection, tracker };
}

describe('wrapConnectionWithUpdateMeta', () => {
  it('preserves prototype methods and caches available_commands_update', async () => {
    const { raw, connection, tracker } = setup();

    await connection.sessionUpdate({
      sessionId: ID,
      update: {
        sessionUpdate: 'available_commands_update',
        availableCommands: [{ name: 'rename', description: 'Rename session' }],
      },
    });
    expect(raw.updates).toHaveLength(1);
    expect(tracker.getAvailableCommands(ID)).toEqual([
      { name: 'rename', description: 'Rename session' },
    ]);

    expect(await connection.extMethod('test/ping', { v: 1 })).toEqual({
      ok: true,
    });
    expect(raw.extCalls).toEqual([{ method: 'test/ping', params: { v: 1 } }]);
  });

  it('emits live _meta.usage with durationMs, apiErrors, and apiRetries', async () => {
    const { raw, tracker } = setup();
    let now = 1_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);

    tracker.onThreadEvent(ID, { kind: 'commandLifecycle', state: 'started' });
    coreEvents.emit(CoreEvent.RetryAttempt, {
      sessionId: ID,
      attempt: 1,
      maxAttempts: 3,
      delayMs: 100,
      model: 'test-model',
    });
    coreEvents.emit(CoreEvent.RetryAttempt, {
      sessionId: 'other-session',
      attempt: 1,
      maxAttempts: 3,
      delayMs: 100,
      model: 'test-model',
    });

    now = 1_250;
    tracker.onThreadEvent(ID, {
      kind: 'threadMessage',
      message: {
        type: 'assistant',
        uuid: 'msg-1',
        isApiErrorMessage: true,
        message: {
          usage: {
            input_tokens: 120,
            output_tokens: 30,
            cache_read_input_tokens: 40,
            cache_creation_input_tokens: 10,
          },
        },
      },
    });

    expect(raw.updates).toHaveLength(1);
    expect(raw.updates[0]).toEqual({
      sessionId: ID,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: '' },
        _meta: {
          usage: {
            inputTokens: 120,
            outputTokens: 30,
            totalTokens: 150,
            cachedReadTokens: 40,
            cachedWriteTokens: 10,
          },
          durationMs: 250,
          apiErrors: 1,
          apiRetries: 1,
        },
      },
    });

    // Duplicate message uuid is ignored.
    tracker.onThreadEvent(ID, {
      kind: 'threadMessage',
      message: {
        type: 'assistant',
        uuid: 'msg-1',
        message: { usage: { input_tokens: 120, output_tokens: 30 } },
      },
    });
    expect(raw.updates).toHaveLength(1);

    // Next round drains cleanly without carrying stale error/retry counts.
    now = 1_400;
    tracker.onThreadEvent(ID, {
      kind: 'threadMessage',
      message: {
        type: 'assistant',
        uuid: 'msg-2',
        parent_tool_use_id: 'tool-9',
        message: { usage: { input_tokens: 50, output_tokens: 15 } },
      },
    });
    expect(raw.updates).toHaveLength(2);
    expect(raw.updates[1]).toEqual({
      sessionId: ID,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: '' },
        _meta: {
          usage: {
            inputTokens: 50,
            outputTokens: 15,
            totalTokens: 65,
          },
          durationMs: 150,
          parentToolCallId: 'tool-9',
        },
      },
    });
  });

  it('merges message_start and message_delta usage on streamed rounds and skips zero-usage intermediate assistant blocks', () => {
    const { raw, tracker } = setup();
    let now = 2_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);

    tracker.onThreadEvent(ID, { kind: 'commandLifecycle', state: 'started' });
    tracker.onThreadEvent(ID, {
      kind: 'threadMessage',
      message: {
        type: 'stream_event',
        event: {
          type: 'message_start',
          message: { usage: { input_tokens: 0, output_tokens: 0 } },
        },
      },
    });
    // Per-block assistant messages arrive before message_delta with 0 usage.
    tracker.onThreadEvent(ID, {
      kind: 'threadMessage',
      message: {
        type: 'assistant',
        uuid: 'block-1',
        message: { usage: { input_tokens: 0, output_tokens: 0 } },
      },
    });
    expect(raw.updates).toHaveLength(0);

    now = 2_450;
    tracker.onThreadEvent(ID, {
      kind: 'threadMessage',
      message: {
        type: 'stream_event',
        event: {
          type: 'message_delta',
          usage: {
            input_tokens: 22_420,
            output_tokens: 23,
            cache_read_input_tokens: 1_000,
          },
        },
      },
    });
    tracker.onThreadEvent(ID, {
      kind: 'threadMessage',
      message: { type: 'stream_event', event: { type: 'message_stop' } },
    });

    expect(raw.updates).toHaveLength(1);
    expect(raw.updates[0]).toEqual({
      sessionId: ID,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: '' },
        _meta: {
          usage: {
            inputTokens: 22_420,
            outputTokens: 23,
            totalTokens: 22_443,
            cachedReadTokens: 1_000,
          },
          durationMs: 450,
        },
      },
    });
  });

  it('reads unmasked durable runner assistant usage on result when SDK stream usage is masked to 0', () => {
    const { raw, tracker } = setup();
    let now = 3_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);

    const history: Array<Record<string, unknown>> = [
      {
        type: 'assistant',
        uuid: 'resumed-old',
        message: { usage: { input_tokens: 99_999, output_tokens: 1 } },
      },
    ];
    tracker.setMessageReader(() => history);

    tracker.onThreadEvent(ID, { kind: 'commandLifecycle', state: 'started' });
    // Simulated masked stream_event frames (0 tokens) at t=3_500; roundStartedAt
    // must stay at 3_000 so durationMs reflects the full round, not just post-stop.
    now = 3_500;
    tracker.onThreadEvent(ID, {
      kind: 'threadMessage',
      message: {
        type: 'stream_event',
        event: {
          type: 'message_start',
          message: { usage: { input_tokens: 0, output_tokens: 0 } },
        },
      },
    });
    tracker.onThreadEvent(ID, {
      kind: 'threadMessage',
      message: {
        type: 'stream_event',
        event: {
          type: 'message_delta',
          usage: { input_tokens: 0, output_tokens: 0 },
        },
      },
    });
    tracker.onThreadEvent(ID, {
      kind: 'threadMessage',
      message: { type: 'stream_event', event: { type: 'message_stop' } },
    });

    // Runner appends durable unmasked assistant message before yielding result.
    history.push({
      type: 'assistant',
      uuid: 'live-round-1',
      message: {
        usage: {
          input_tokens: 22_420,
          output_tokens: 23,
          cache_read_input_tokens: 500,
        },
      },
    });
    now = 3_600;
    tracker.onThreadEvent(ID, {
      kind: 'threadMessage',
      message: {
        type: 'result',
        subtype: 'success',
        duration_api_ms: 600,
        usage: { input_tokens: 0, output_tokens: 0 },
      },
    });

    // Resumed message was seeded and ignored; only live-round-1 is emitted.
    expect(raw.updates).toHaveLength(1);
    expect(raw.updates[0]).toEqual({
      sessionId: ID,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: '' },
        _meta: {
          usage: {
            inputTokens: 22_420,
            outputTokens: 23,
            totalTokens: 22_443,
            cachedReadTokens: 500,
          },
          durationMs: 600,
        },
      },
    });
  });

  it('does not double-emit usage when stream_event already reported usage and durable reader holds the same assistant message', () => {
    const { raw, tracker } = setup();
    let now = 4_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);

    const history: Array<Record<string, unknown>> = [];
    tracker.setMessageReader(() => history);

    tracker.onThreadEvent(ID, { kind: 'commandLifecycle', state: 'started' });
    tracker.onThreadEvent(ID, {
      kind: 'threadMessage',
      message: {
        type: 'stream_event',
        event: {
          type: 'message_start',
          message: {
            id: 'msg-stream-1',
            usage: { input_tokens: 100, output_tokens: 0 },
          },
        },
      },
    });
    tracker.onThreadEvent(ID, {
      kind: 'threadMessage',
      message: {
        type: 'assistant',
        uuid: 'asst-uuid-1',
        message: {
          id: 'msg-stream-1',
          usage: { input_tokens: 100, output_tokens: 0 },
        },
      },
    });
    now = 4_200;
    tracker.onThreadEvent(ID, {
      kind: 'threadMessage',
      message: {
        type: 'stream_event',
        event: {
          type: 'message_delta',
          usage: { input_tokens: 100, output_tokens: 25 },
        },
      },
    });
    tracker.onThreadEvent(ID, {
      kind: 'threadMessage',
      message: { type: 'stream_event', event: { type: 'message_stop' } },
    });

    history.push({
      type: 'assistant',
      uuid: 'asst-uuid-1',
      message: {
        id: 'msg-stream-1',
        usage: { input_tokens: 100, output_tokens: 25 },
      },
    });
    tracker.onThreadEvent(ID, {
      kind: 'threadMessage',
      message: {
        type: 'result',
        subtype: 'success',
        duration_api_ms: 200,
        usage: { input_tokens: 100, output_tokens: 25 },
      },
    });

    expect(raw.updates).toHaveLength(1);
    expect(raw.updates[0]).toMatchObject({
      update: {
        _meta: {
          usage: { inputTokens: 100, outputTokens: 25, totalTokens: 125 },
          durationMs: 200,
        },
      },
    });
  });

  it('tracks SDK system api_retry events, avoids double-counting isApiErrorMessage, and flushes zero-token error turns on result', () => {
    const { raw, tracker } = setup();
    let now = 5_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);

    const history: Array<Record<string, unknown>> = [];
    tracker.setMessageReader(() => history);

    tracker.onThreadEvent(ID, { kind: 'commandLifecycle', state: 'started' });
    tracker.onThreadEvent(ID, {
      kind: 'threadMessage',
      message: { type: 'system', subtype: 'api_retry', attempt: 1 },
    });
    tracker.onThreadEvent(ID, {
      kind: 'threadMessage',
      message: { type: 'system', subtype: 'api_retry', attempt: 2 },
    });
    tracker.onThreadEvent(ID, {
      kind: 'threadMessage',
      message: {
        type: 'assistant',
        uuid: 'err-uuid-1',
        isApiErrorMessage: true,
        message: { usage: { input_tokens: 0, output_tokens: 0 } },
      },
    });
    history.push({
      type: 'assistant',
      uuid: 'err-uuid-1',
      isApiErrorMessage: true,
      message: { usage: { input_tokens: 0, output_tokens: 0 } },
    });
    now = 5_300;
    tracker.onThreadEvent(ID, {
      kind: 'threadMessage',
      message: {
        type: 'result',
        subtype: 'error_during_execution',
        duration_api_ms: 300,
        usage: { input_tokens: 0, output_tokens: 0 },
      },
    });

    expect(raw.updates).toHaveLength(1);
    expect(raw.updates[0]).toMatchObject({
      update: {
        _meta: {
          usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
          durationMs: 300,
          apiErrors: 1,
          apiRetries: 2,
        },
      },
    });
  });

  it('normalizes UUID case for cached commands and session cleanup', async () => {
    const { connection, tracker } = setup();
    await connection.sessionUpdate({
      sessionId: ID.toUpperCase(),
      update: {
        sessionUpdate: 'available_commands_update',
        availableCommands: [{ name: 'goal', description: 'Goal' }],
      },
    });
    expect(tracker.getAvailableCommands(ID)).toEqual([
      { name: 'goal', description: 'Goal' },
    ]);
    tracker.clearSession(ID);
    expect(tracker.getAvailableCommands(ID.toUpperCase())).toBeUndefined();
  });

  it('promotes namespaced toolName and kind on tool_call and inherits them onto tool_call_update', async () => {
    const { raw, connection } = setup();
    const original: SessionNotification = {
      sessionId: ID,
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'call-1',
        status: 'pending',
        title: 'echo ok',
        kind: 'other',
        _meta: {
          [BRAND_PROTOCOL_NAMESPACE]: { toolName: 'Bash' },
        },
      },
    };

    await connection.sessionUpdate(original);
    await connection.sessionUpdate({
      sessionId: ID,
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call-1',
        status: 'in_progress',
      },
    });
    await connection.sessionUpdate({
      sessionId: ID,
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call-1',
        status: 'completed',
        rawOutput: 'ok\n',
      },
    });

    // Does not mutate caller object.
    expect(original.update._meta).not.toHaveProperty('toolName');
    expect(raw.updates).toEqual([
      {
        sessionId: ID,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'call-1',
          status: 'pending',
          title: 'echo ok',
          kind: 'execute',
          _meta: {
            [BRAND_PROTOCOL_NAMESPACE]: { toolName: 'Bash' },
            toolName: 'Bash',
          },
        },
      },
      {
        sessionId: ID,
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'call-1',
          status: 'in_progress',
          kind: 'execute',
          _meta: { toolName: 'Bash' },
        },
      },
      {
        sessionId: ID,
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'call-1',
          status: 'completed',
          rawOutput: 'ok\n',
          kind: 'execute',
          _meta: { toolName: 'Bash' },
        },
      },
    ]);
  });

  it('normalizes requestPermission and propagates toolName/kind to follow-up tool_call_update frames', async () => {
    const { raw, connection, tracker } = setup();

    await connection.requestPermission({
      sessionId: ID.toUpperCase(),
      options: [
        { optionId: 'proceed_once', name: 'Allow', kind: 'allow_once' },
      ],
      toolCall: {
        toolCallId: 'perm-call-1',
        status: 'pending',
        title: 'echo m8-acceptance-ok',
        kind: 'other',
        rawInput: { command: 'echo m8-acceptance-ok' },
        _meta: {
          [BRAND_PROTOCOL_NAMESPACE]: { toolName: 'Bash' },
        },
      },
    });

    await connection.sessionUpdate({
      sessionId: ID,
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'perm-call-1',
        status: 'completed',
        rawOutput: 'm8-acceptance-ok\n',
      },
    });

    expect(raw.permissions).toHaveLength(1);
    expect(raw.permissions[0].toolCall).toMatchObject({
      toolCallId: 'perm-call-1',
      kind: 'execute',
      _meta: {
        [BRAND_PROTOCOL_NAMESPACE]: { toolName: 'Bash' },
        toolName: 'Bash',
      },
    });
    expect(raw.updates[0]).toMatchObject({
      sessionId: ID,
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'perm-call-1',
        status: 'completed',
        kind: 'execute',
        _meta: { toolName: 'Bash' },
      },
    });

    tracker.clearSession(ID);
    await connection.sessionUpdate({
      sessionId: ID,
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'perm-call-1',
        status: 'completed',
      },
    });
    expect(raw.updates[1].update._meta).toBeUndefined();
    expect(raw.updates[1].update).not.toHaveProperty('kind');
  });

  it('leaves metadata-only toolLifecycle and autoApproval frames untouched', async () => {
    const { raw, connection } = setup();
    const lifecycleFrame: SessionNotification = {
      sessionId: ID,
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'sub-1',
        _meta: { toolLifecycle: { toolName: 'Read', callId: 'sub-1' } },
      },
    };
    await connection.sessionUpdate(lifecycleFrame);
    expect(raw.updates[0]).toBe(lifecycleFrame);
    const autoApprovalFrame: SessionNotification = {
      sessionId: ID,
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call-1',
        _meta: {
          toolName: 'Bash',
          autoApproval: {
            id: '2f000000-0000-4000-8000-000000000004',
            source: 'classifier',
            result: 'approved',
            stages: [],
          },
        },
      },
    };
    await connection.sessionUpdate(autoApprovalFrame);
    expect(raw.updates[1]).toBe(autoApprovalFrame);
  });

  it('still tracks hybrid toolLifecycle frames that carry payload fields', async () => {
    const { raw, connection } = setup();
    const hybridFrame: SessionNotification = {
      sessionId: ID,
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'sub-2',
        rawInput: { file_path: 'a.ts' },
        _meta: {
          toolName: 'Read',
          toolLifecycle: { toolName: 'Read', callId: 'sub-2' },
        },
      },
    };
    await connection.sessionUpdate(hybridFrame);
    expect(raw.updates[0]).not.toBe(hybridFrame);
    expect(raw.updates[0].update).toMatchObject({
      toolCallId: 'sub-2',
      rawInput: { file_path: 'a.ts' },
      kind: 'read',
    });
  });

  it('does not synthesize requestPermission on connections that omit it and maps shell/NotebookRead kinds', async () => {
    const minimal = {
      updates: [] as SessionNotification[],
      async sessionUpdate(n: SessionNotification) {
        this.updates.push(n);
      },
    };
    const { connection, tracker } = wrapConnectionWithUpdateMeta(
      minimal as unknown as AgentSideConnection,
    );
    cleanups.push(() => tracker.dispose());
    expect(connection.requestPermission).toBeUndefined();

    await connection.sessionUpdate({
      sessionId: ID,
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'nb-1',
        status: 'pending',
        title: 'Read notebook',
        kind: 'other',
        _meta: { [BRAND_PROTOCOL_NAMESPACE]: { toolName: 'NotebookRead' } },
      },
    });
    await connection.sessionUpdate({
      sessionId: ID,
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'sh-1',
        status: 'pending',
        title: 'ls',
        kind: 'other',
        _meta: { [BRAND_PROTOCOL_NAMESPACE]: { toolName: 'shell' } },
      },
    });
    expect(minimal.updates[0].update).toMatchObject({
      kind: 'read',
      _meta: { toolName: 'NotebookRead' },
    });
    expect(minimal.updates[1].update).toMatchObject({
      kind: 'execute',
      _meta: { toolName: 'shell' },
    });

    for (const [idx, toolName] of [
      'EnterPlanMode',
      'ExitPlanMode',
      'enter_plan_mode',
      'exit_plan_mode',
    ].entries()) {
      await connection.sessionUpdate({
        sessionId: ID,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: `plan-${idx}`,
          status: 'pending',
          title: toolName,
          kind: 'other',
          _meta: { [BRAND_PROTOCOL_NAMESPACE]: { toolName } },
        },
      });
      expect(minimal.updates[2 + idx].update).toMatchObject({
        kind: 'switch_mode',
        _meta: { toolName },
      });
    }
  });

  it('leaves outbound mode updates untouched for standalone ACP (including dontAsk)', async () => {
    const { raw, connection, tracker } = setup();
    tracker.setConfigReader(() => ({
      getPermissionMode: () => 'dontAsk',
      isPlanMode: () => false,
    }));

    const modeUpdate: SessionNotification = {
      sessionId: ID,
      update: {
        sessionUpdate: 'current_mode_update',
        currentModeId: 'dontAsk',
      },
    };
    const configUpdate: SessionNotification = {
      sessionId: ID,
      update: {
        sessionUpdate: 'config_option_update',
        configOptions: [
          {
            type: 'select',
            id: 'mode',
            name: 'Mode',
            category: 'mode',
            currentValue: 'dontAsk',
            options: [{ value: 'dontAsk', name: "Don't Ask" }],
          },
        ],
      },
    };

    await connection.sessionUpdate(modeUpdate);
    await connection.sessionUpdate(configUpdate);

    expect(raw.updates[0]).toBe(modeUpdate);
    expect(raw.updates[1]).toBe(configUpdate);
  });

  it('normalizes outbound current_mode_update and config_option_update to daemon mode vocabulary when enabled', async () => {
    const { raw, connection, tracker } = setup();
    tracker.setDaemonModeVocabulary(true);

    // Without config reader, translates kernel mode ids directly.
    await connection.sessionUpdate({
      sessionId: ID,
      update: {
        sessionUpdate: 'current_mode_update',
        currentModeId: 'acceptEdits',
      },
    });
    await connection.sessionUpdate({
      sessionId: ID,
      update: {
        sessionUpdate: 'config_option_update',
        configOptions: [
          {
            type: 'select',
            id: 'mode',
            name: 'Mode',
            category: 'mode',
            currentValue: 'dontAsk',
            options: [{ value: 'dontAsk', name: "Don't Ask" }],
          },
        ],
      },
    });

    expect(raw.updates[0]).toEqual({
      sessionId: ID,
      update: {
        sessionUpdate: 'current_mode_update',
        currentModeId: 'auto-edit',
      },
    });
    expect(raw.updates[1].update).toMatchObject({
      sessionUpdate: 'config_option_update',
      configOptions: [
        expect.objectContaining({
          id: 'mode',
          currentValue: 'default',
          options: expect.arrayContaining([
            expect.objectContaining({ value: 'plan' }),
            expect.objectContaining({ value: 'auto-edit' }),
          ]),
        }),
      ],
    });

    // With config reader in plan mode, reports 'plan' even when harness emits 'acceptEdits'.
    tracker.setConfigReader(() => ({
      getPermissionMode: () => 'acceptEdits',
      isPlanMode: () => true,
    }));
    await connection.sessionUpdate({
      sessionId: ID,
      update: {
        sessionUpdate: 'current_mode_update',
        currentModeId: 'acceptEdits',
      },
    });
    await connection.sessionUpdate({
      sessionId: ID,
      update: {
        sessionUpdate: 'config_option_update',
        configOptions: [
          {
            type: 'select',
            id: 'mode',
            name: 'Mode',
            category: 'mode',
            currentValue: 'acceptEdits',
            options: [{ value: 'acceptEdits', name: 'Accept Edits' }],
          },
        ],
      },
    });
    expect(raw.updates[2]).toEqual({
      sessionId: ID,
      update: {
        sessionUpdate: 'current_mode_update',
        currentModeId: 'plan',
      },
    });
    expect(raw.updates[3].update).toMatchObject({
      sessionUpdate: 'config_option_update',
      configOptions: [
        expect.objectContaining({
          id: 'mode',
          currentValue: 'plan',
          options: expect.arrayContaining([
            expect.objectContaining({ value: 'plan' }),
            expect.objectContaining({ value: 'auto-edit' }),
          ]),
        }),
      ],
    });
  });
});
