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
import { RequestError } from '@agentclientprotocol/sdk';
import {
  INVOCATION_CONTEXT_META_KEY,
  META_KEYS,
} from '@qwen-code/acp-protocol/child/meta-keys.js';
import {
  CHILD_NOTIFICATIONS,
  PROMPT_CANCEL_METHOD,
  RETRY_STATUS_NOTIFICATION_METHOD,
  START_TURN_METHOD,
} from '@qwen-code/acp-protocol/child/methods.js';
import { AcpServer, type AcpServerParams } from '@qwen-code/cli/acp';
import { CoreEvent, coreEvents } from '@qwen-code/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { QwenAcpServer } from './qwen-acp-server.js';
import { wrapConnectionWithUpdateMeta } from './update-meta.js';

const servers: QwenAcpServer[] = [];
const ALLOW_OPTIONS: RequestPermissionRequest['options'] = [
  { optionId: 'proceed_once', name: 'Allow', kind: 'allow_once' },
];

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function setupTurnLifecycleServer(
  options: {
    parentCapability?: string;
    extMethod?: (
      method: string,
      params: Record<string, unknown>,
    ) => Promise<Record<string, unknown>>;
    requestPermission?: (
      params: RequestPermissionRequest,
    ) => Promise<RequestPermissionResponse>;
  } = {},
) {
  const live = new Set<string>();
  const extNotification = vi.fn(
    async (_method: string, _params: Record<string, unknown>) => {},
  );
  const extMethod = vi.fn(
    options.extMethod ??
      (async (_method: string, _params: Record<string, unknown>) => ({
        accepted: true,
      })),
  );
  const sessionUpdate = vi.fn(async (_params: SessionNotification) => {});
  const requestPermission = vi.fn(
    options.requestPermission ??
      (async (_params: RequestPermissionRequest) => ({
        outcome: { outcome: 'selected' as const, optionId: 'proceed_once' },
      })),
  );
  const interrupt = vi.fn(async () => {});
  const observers: Array<(event: Record<string, unknown>) => void> = [];

  const rawConnection = {
    extNotification,
    extMethod,
    sessionUpdate,
    requestPermission,
  } as unknown as AgentSideConnection;
  const { connection, tracker } = wrapConnectionWithUpdateMeta(rawConnection, {
    daemonModeVocabulary: options.parentCapability !== undefined,
  });

  const manager: Record<string, unknown> = {
    provideHost: vi.fn(),
    subscribe: vi.fn((fn: (event: Record<string, unknown>) => void) => {
      observers.push(fn);
      return () => {};
    }),
    isLive: (id: string) => live.has(id),
    interrupt,
    requireSession: () => ({
      persistSessionCheckpoint: vi.fn(async () => {}),
    }),
    close: vi.fn(async (id: string) => void live.delete(id)),
    shutdown: vi.fn(async () => {}),
  };

  const server = new QwenAcpServer(
    {
      argv: {},
      connection,
      manager,
      managerReady: Promise.resolve(),
    } as unknown as AcpServerParams,
    {
      parentCapability: options.parentCapability,
      toolGuardInstalled: false,
      updateMeta: tracker,
    },
  );
  servers.push(server);

  const emitThreadEvent = (
    sessionId: string,
    event: Record<string, unknown>,
  ) => {
    (
      server as unknown as {
        onThreadEvent(id: string, ev: Record<string, unknown>): void;
      }
    ).onThreadEvent(sessionId, event);
  };

  const emitManagerEvent = (event: Record<string, unknown>) => {
    for (const observer of observers) observer(event);
  };

  return {
    server,
    connection,
    live,
    extNotification,
    extMethod,
    sessionUpdate,
    requestPermission,
    interrupt,
    emitThreadEvent,
    emitManagerEvent,
  };
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (servers.length > 0) {
    await servers.pop()?.dispose();
  }
});

describe('QwenAcpServer turn lifecycle (_qwencode/start_turn & _qwencode/end_turn)', () => {
  it('does not emit start_turn or end_turn for foreground prompts and captures afterPromptId', async () => {
    const { server, live, extMethod, extNotification, emitThreadEvent } =
      setupTurnLifecycleServer({ parentCapability: 'secret' });
    live.add('s1');

    vi.spyOn(AcpServer.prototype, 'prompt').mockImplementation(async () => {
      emitThreadEvent('s1', {
        kind: 'commandLifecycle',
        commandUuid: 'fg-1',
        state: 'started',
      });
      emitThreadEvent('s1', {
        kind: 'messageReplay',
        commandUuid: 'fg-1',
        message: { type: 'user', message: { role: 'user', content: 'hello' } },
      });
      emitThreadEvent('s1', {
        kind: 'threadMessage',
        message: { type: 'result', subtype: 'success' },
      });
      emitThreadEvent('s1', {
        kind: 'commandLifecycle',
        commandUuid: 'fg-1',
        state: 'completed',
      });
      return { stopReason: 'end_turn', userMessageId: 'fg-1' };
    });

    const response = await server.prompt({
      sessionId: 's1',
      prompt: [{ type: 'text', text: 'hello' }],
      _meta: {
        [INVOCATION_CONTEXT_META_KEY]: { promptId: 'fg-1' },
      },
    });
    expect(response.stopReason).toBe('end_turn');
    await flushMicrotasks();

    expect(extMethod).not.toHaveBeenCalled();
    expect(
      extNotification.mock.calls.filter(
        ([method]) =>
          method === START_TURN_METHOD ||
          method === CHILD_NOTIFICATIONS.endTurn,
      ),
    ).toEqual([]);

    // Next background notification turn carries afterPromptId & sourceTurnId from fg-1.
    emitThreadEvent('s1', {
      kind: 'messageReplay',
      commandUuid: 'bg-1',
      message: {
        isSynthetic: true,
        commandMode: 'task-notification',
        origin: { kind: 'task-notification', taskType: 'local_bash' },
        message: {
          role: 'user',
          content: [
            {
              type: 'text',
              text: '<task-notification>\n<task-id>task-42</task-id>\n<tool-use-id>call-7</tool-use-id>\n<status>completed</status>\n<summary>Background command "npm test" completed (exit code 0)</summary>\n</task-notification>',
            },
          ],
        },
      },
    });
    await flushMicrotasks();

    expect(extMethod).toHaveBeenCalledWith(
      START_TURN_METHOD,
      expect.objectContaining({
        sessionId: 's1',
        source: 'background_notification',
        turnId: 'bg-1',
        taskId: 'task-42',
        kind: 'shell',
        toolUseId: 'call-7',
        sourceTurnId: 'fg-1',
        afterPromptId: 'fg-1',
        label: 'Background command "npm test" completed (exit code 0)',
        startedAt: expect.any(Number),
      }),
    );
  });

  it('gates sessionUpdate and requestPermission on start_turn admission, stamps backgroundTurn, and emits end_turn once', async () => {
    const admission = createDeferred<Record<string, unknown>>();
    const order: string[] = [];
    const {
      connection,
      live,
      extMethod,
      extNotification,
      sessionUpdate,
      requestPermission,
      emitThreadEvent,
    } = setupTurnLifecycleServer({
      parentCapability: 'secret',
      extMethod: async (method) => {
        order.push(`extMethod:${method}`);
        return admission.promise;
      },
    });
    sessionUpdate.mockImplementation(async () => {
      order.push('sessionUpdate');
    });
    requestPermission.mockImplementation(async () => {
      order.push('requestPermission');
      return { outcome: { outcome: 'selected', optionId: 'proceed_once' } };
    });
    extNotification.mockImplementation(async (method) => {
      order.push(`extNotification:${method}`);
    });
    live.add('s1');

    emitThreadEvent('s1', {
      kind: 'commandLifecycle',
      commandUuid: 'bg-2',
      state: 'started',
    });
    emitThreadEvent('s1', {
      kind: 'messageReplay',
      commandUuid: 'bg-2',
      message: {
        isSynthetic: true,
        commandMode: 'task-notification',
        origin: { kind: 'task-notification', taskType: 'local_agent' },
        message: {
          role: 'user',
          content:
            '<task-notification><task-id>agent-9</task-id><summary>Subagent done</summary></task-notification>',
        },
      },
    });

    const updatePromise = connection.sessionUpdate({
      sessionId: 's1',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Done!' },
      },
    });
    const permPromise = connection.requestPermission({
      sessionId: 's1',
      toolCall: { toolCallId: 'tc-1', title: 'Run', kind: 'execute' },
      options: ALLOW_OPTIONS,
    });

    await flushMicrotasks();
    expect(extMethod).toHaveBeenCalledTimes(1);
    expect(sessionUpdate).not.toHaveBeenCalled();
    expect(requestPermission).not.toHaveBeenCalled();

    admission.resolve({ accepted: true });
    await Promise.all([updatePromise, permPromise]);

    expect(order.slice(0, 3)).toEqual([
      `extMethod:${START_TURN_METHOD}`,
      'sessionUpdate',
      'requestPermission',
    ]);

    const sentUpdate = sessionUpdate.mock.calls[0]?.[0];
    expect(sentUpdate?.update._meta?.['backgroundTurn']).toMatchObject({
      turnId: 'bg-2',
      taskId: 'agent-9',
      kind: 'agent',
      label: 'Subagent done',
    });

    const sentPerm = requestPermission.mock.calls[0]?.[0];
    expect(sentPerm?._meta?.['backgroundTurn']).toMatchObject({
      turnId: 'bg-2',
      taskId: 'agent-9',
      kind: 'agent',
    });
    expect(typeof sentPerm?._meta?.[META_KEYS.childPermissionRequestId]).toBe(
      'string',
    );

    // Emit both result and commandLifecycle(completed) -> end_turn fires once.
    emitThreadEvent('s1', {
      kind: 'threadMessage',
      message: { type: 'result', subtype: 'success' },
    });
    emitThreadEvent('s1', {
      kind: 'commandLifecycle',
      commandUuid: 'bg-2',
      state: 'completed',
    });
    await flushMicrotasks();

    const endTurnCalls = extNotification.mock.calls.filter(
      ([method]) => method === CHILD_NOTIFICATIONS.endTurn,
    );
    expect(endTurnCalls).toEqual([
      [
        CHILD_NOTIFICATIONS.endTurn,
        {
          sessionId: 's1',
          source: 'background_notification',
          turnId: 'bg-2',
          reason: 'end_turn',
        },
      ],
    ]);
  });

  it('interrupts and suppresses output when daemon rejects start_turn with accepted:false', async () => {
    const {
      server,
      connection,
      live,
      extNotification,
      sessionUpdate,
      requestPermission,
      interrupt,
      emitThreadEvent,
    } = setupTurnLifecycleServer({
      parentCapability: 'secret',
      extMethod: async () => ({ accepted: false }),
    });
    live.add('s1');
    const fakeCallContext = { signal: new AbortController().signal, host: {} };
    (
      server as unknown as {
        sessions: Map<
          string,
          { callContext: unknown; host: { dispose(): Promise<void> } }
        >;
      }
    ).sessions.set('s1', {
      callContext: fakeCallContext,
      host: { dispose: vi.fn(async () => {}) },
    });

    emitThreadEvent('s1', {
      kind: 'messageReplay',
      commandUuid: 'bg-rej',
      message: {
        isSynthetic: true,
        commandMode: 'task-notification',
        message: {
          role: 'user',
          content:
            '<task-notification><task-id>t1</task-id></task-notification>',
        },
      },
    });

    const updateDone = connection.sessionUpdate({
      sessionId: 's1',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'should not leak' },
      },
    });
    const permResult = await connection.requestPermission({
      sessionId: 's1',
      toolCall: { toolCallId: 'tc-rej', title: 'Run', kind: 'execute' },
      options: ALLOW_OPTIONS,
    });
    await updateDone;

    expect(permResult).toEqual({ outcome: { outcome: 'cancelled' } });
    expect(sessionUpdate).not.toHaveBeenCalled();
    expect(requestPermission).not.toHaveBeenCalled();
    expect(interrupt).toHaveBeenCalledWith(fakeCallContext, 's1', {
      cancelQueued: false,
    });

    emitThreadEvent('s1', {
      kind: 'commandLifecycle',
      commandUuid: 'bg-rej',
      state: 'cancelled',
    });
    await flushMicrotasks();

    expect(
      extNotification.mock.calls.filter(
        ([method]) => method === CHILD_NOTIFICATIONS.endTurn,
      ),
    ).toEqual([]);
  });

  it('falls back cleanly on -32601 and for non-daemon (VS Code) direct ACP clients', async () => {
    const daemon = setupTurnLifecycleServer({
      parentCapability: 'secret',
      extMethod: async () => {
        throw RequestError.methodNotFound(START_TURN_METHOD);
      },
    });
    daemon.live.add('s1');
    daemon.emitThreadEvent('s1', {
      kind: 'messageReplay',
      commandUuid: 'bg-legacy',
      message: {
        isSynthetic: true,
        commandMode: 'task-notification',
        message: { role: 'user', content: 'done' },
      },
    });
    daemon.emitThreadEvent('s1', {
      kind: 'commandLifecycle',
      commandUuid: 'bg-legacy',
      state: 'discarded',
    });
    await flushMicrotasks();
    expect(daemon.interrupt).not.toHaveBeenCalled();
    expect(daemon.extNotification).toHaveBeenCalledWith(
      CHILD_NOTIFICATIONS.endTurn,
      {
        sessionId: 's1',
        source: 'background_notification',
        reason: 'cancelled',
      },
    );

    const vscode = setupTurnLifecycleServer({ parentCapability: undefined });
    vscode.live.add('s2');
    vscode.emitThreadEvent('s2', {
      kind: 'messageReplay',
      commandUuid: 'bg-vscode',
      message: {
        isSynthetic: true,
        commandMode: 'task-notification',
        message: { role: 'user', content: 'done' },
      },
    });
    vscode.emitThreadEvent('s2', {
      kind: 'threadMessage',
      message: { type: 'result', subtype: 'success' },
    });
    await flushMicrotasks();
    expect(vscode.extMethod).not.toHaveBeenCalled();
    expect(vscode.extNotification).toHaveBeenCalledWith(
      CHILD_NOTIFICATIONS.endTurn,
      {
        sessionId: 's2',
        source: 'background_notification',
        reason: 'end_turn',
      },
    );
  });

  it('emits goal start_turn notification, stamps goalTurnId on permissions, and emits goal end_turn', async () => {
    const {
      connection,
      live,
      extNotification,
      requestPermission,
      emitThreadEvent,
    } = setupTurnLifecycleServer({ parentCapability: 'secret' });
    live.add('s1');

    emitThreadEvent('s1', {
      kind: 'messageReplay',
      commandUuid: 'goal-turn-1',
      message: {
        isSynthetic: true,
        commandMode: 'prompt',
        isMeta: true,
        message: { role: 'user', content: 'Continue working toward goal' },
      },
    });

    await connection.requestPermission({
      sessionId: 's1',
      toolCall: { toolCallId: 'tc-g', title: 'Edit', kind: 'edit' },
      options: ALLOW_OPTIONS,
    });

    expect(requestPermission.mock.calls[0]?.[0]?._meta?.['goalTurnId']).toBe(
      'goal-turn-1',
    );

    // Harness goal-loop stop hook increments turns_used on goalChanged -> rotates turn.
    emitThreadEvent('s1', {
      kind: 'notice',
      notice: {
        kind: 'goalChanged',
        goal: { id: 'g1', status: 'active', turns_used: 1 },
      },
    });
    await flushMicrotasks();

    const startCalls = extNotification.mock.calls.filter(
      ([method]) => method === START_TURN_METHOD,
    );
    expect(startCalls).toHaveLength(2);
    const secondTurnId = startCalls[1]?.[1]?.['turnId'] as string;
    expect(secondTurnId).toBeTruthy();
    expect(secondTurnId).not.toBe('goal-turn-1');

    emitThreadEvent('s1', {
      kind: 'commandLifecycle',
      commandUuid: 'goal-turn-1',
      state: 'completed',
    });
    await flushMicrotasks();

    expect(extNotification.mock.calls).toContainEqual([
      START_TURN_METHOD,
      {
        sessionId: 's1',
        source: 'goal',
        turnId: 'goal-turn-1',
      },
    ]);
    expect(extNotification.mock.calls).toContainEqual([
      CHILD_NOTIFICATIONS.endTurn,
      {
        sessionId: 's1',
        source: 'goal',
        turnId: 'goal-turn-1',
        promptId: 'goal-turn-1',
        reason: 'end_turn',
      },
    ]);
    expect(extNotification.mock.calls).toContainEqual([
      CHILD_NOTIFICATIONS.endTurn,
      {
        sessionId: 's1',
        source: 'goal',
        turnId: secondTurnId,
        promptId: secondTurnId,
        reason: 'end_turn',
      },
    ]);
  });
});

describe('QwenAcpServer retry-status notifications', () => {
  it('emits active retry-status from CoreEvent.RetryAttempt and clears once on stream recovery', async () => {
    const { server, live, extNotification, emitThreadEvent } =
      setupTurnLifecycleServer({ parentCapability: 'secret' });
    live.add('s1');

    // Non-live session is ignored.
    coreEvents.emit(CoreEvent.RetryAttempt, {
      sessionId: 'not-live',
      attempt: 1,
      maxAttempts: 5,
      delayMs: 2_000,
      model: 'qwen3',
    });
    expect(extNotification).not.toHaveBeenCalled();

    coreEvents.emit(CoreEvent.RetryAttempt, {
      sessionId: 's1',
      attempt: 2,
      maxAttempts: 5,
      delayMs: 4_500,
      error: '429 Too Many Requests Bearer secret-token-123\n  sk-abcdef123456',
      model: 'qwen3',
    });

    const retryCalls = () =>
      extNotification.mock.calls.filter(
        ([method]) => method === RETRY_STATUS_NOTIFICATION_METHOD,
      );

    expect(retryCalls()).toHaveLength(1);
    const activePayload = retryCalls()[0]?.[1];
    expect(activePayload).toMatchObject({
      v: 1,
      sessionId: 's1',
      active: true,
      attempt: 2,
      maxRetries: 5,
      delayMs: 4_500,
      statusCode: 429,
      phase: 'rate_limit',
      errorMessage: '429 Too Many Requests Bearer [REDACTED] [REDACTED]',
    });
    expect(typeof activePayload?.['retryAt']).toBe('number');
    expect(activePayload?.['retryAt']).toBeGreaterThan(0);

    // Stream recovery clears once; subsequent frames do not duplicate clears.
    emitThreadEvent('s1', {
      kind: 'threadMessage',
      message: {
        type: 'stream_event',
        event: {
          type: 'content_block_delta',
          delta: { type: 'text_delta', text: 'ok' },
        },
      },
    });
    emitThreadEvent('s1', {
      kind: 'threadMessage',
      message: { type: 'result', subtype: 'success' },
    });

    expect(retryCalls()).toHaveLength(2);
    expect(retryCalls()[1]?.[1]).toEqual({
      v: 1,
      sessionId: 's1',
      active: false,
    });

    await server.dispose();
    // Unsubscribed after dispose.
    coreEvents.emit(CoreEvent.RetryAttempt, {
      sessionId: 's1',
      attempt: 3,
      maxAttempts: 5,
      delayMs: 1_000,
      model: 'qwen3',
    });
    expect(retryCalls()).toHaveLength(2);
  });

  it('emits active retry-status from system/api_retry messages and clears on cancel', async () => {
    const { server, live, extNotification, emitThreadEvent } =
      setupTurnLifecycleServer({ parentCapability: 'secret' });
    live.add('s1');

    emitThreadEvent('s1', {
      kind: 'threadMessage',
      message: {
        type: 'system',
        subtype: 'api_retry',
        attempt: 1,
        max_retries: 3,
        retry_delay_ms: 1_200,
        error_status: 503,
        error: 'server_error',
      },
    });

    const retryCalls = () =>
      extNotification.mock.calls.filter(
        ([method]) => method === RETRY_STATUS_NOTIFICATION_METHOD,
      );
    expect(retryCalls()).toHaveLength(1);
    expect(retryCalls()[0]?.[1]).toMatchObject({
      v: 1,
      sessionId: 's1',
      active: true,
      attempt: 1,
      maxRetries: 3,
      delayMs: 1_200,
      statusCode: 503,
      phase: 'http',
      errorMessage: 'server_error',
    });

    await server.cancel({ sessionId: 's1' });
    expect(retryCalls()).toHaveLength(2);
    expect(retryCalls()[1]?.[1]).toEqual({
      v: 1,
      sessionId: 's1',
      active: false,
    });
  });
});

describe('QwenAcpServer permission-cancelled notifications', () => {
  it('injects childPermissionRequestId and emits permission-cancelled on cancel / cancelPendingPrompt', async () => {
    const pendingRpc = createDeferred<RequestPermissionResponse>();
    const { server, connection, live, extNotification, requestPermission } =
      setupTurnLifecycleServer({
        parentCapability: 'secret',
        requestPermission: () => pendingRpc.promise,
      });
    live.add('s1');

    const rpcPromise = connection.requestPermission({
      sessionId: 's1',
      toolCall: { toolCallId: 'tc-perm-1', title: 'Bash', kind: 'execute' },
      options: ALLOW_OPTIONS,
    });
    await flushMicrotasks();

    const childRequestId =
      requestPermission.mock.calls[0]?.[0]?._meta?.[
        META_KEYS.childPermissionRequestId
      ];
    expect(typeof childRequestId).toBe('string');

    await server.cancel({ sessionId: 's1' });
    // Calling cancel again must not duplicate permission-cancelled.
    await server.cancel({ sessionId: 's1' });

    const cancelledCalls = extNotification.mock.calls.filter(
      ([method]) => method === CHILD_NOTIFICATIONS.permissionCancelled,
    );
    expect(cancelledCalls).toEqual([
      [
        CHILD_NOTIFICATIONS.permissionCancelled,
        { sessionId: 's1', childRequestId },
      ],
    ]);

    pendingRpc.resolve({ outcome: { outcome: 'cancelled' } });
    await rpcPromise;
  });

  it('emits permission-cancelled via craft/cancelPendingPrompt while prompt is active', async () => {
    const pendingRpc = createDeferred<RequestPermissionResponse>();
    const promptDeferred = createDeferred<{ stopReason: 'cancelled' }>();
    const { server, connection, live, extNotification, requestPermission } =
      setupTurnLifecycleServer({
        parentCapability: 'secret',
        requestPermission: () => pendingRpc.promise,
      });
    live.add('s1');

    vi.spyOn(AcpServer.prototype, 'prompt').mockReturnValue(
      promptDeferred.promise,
    );
    vi.spyOn(AcpServer.prototype, 'cancel').mockImplementation(async () => {
      promptDeferred.resolve({ stopReason: 'cancelled' });
    });

    const promptPromise = server.prompt({
      sessionId: 's1',
      prompt: [{ type: 'text', text: 'run' }],
    });
    const permPromise = connection.requestPermission({
      sessionId: 's1',
      toolCall: { toolCallId: 'tc-p2', title: 'Bash', kind: 'execute' },
      options: ALLOW_OPTIONS,
    });
    await flushMicrotasks();

    const childRequestId =
      requestPermission.mock.calls[0]?.[0]?._meta?.[
        META_KEYS.childPermissionRequestId
      ];
    const cancelRes = await server.extMethod(PROMPT_CANCEL_METHOD, {
      sessionId: 's1',
    });
    expect(cancelRes).toEqual({ cancelled: true });
    await promptPromise;

    expect(extNotification).toHaveBeenCalledWith(
      CHILD_NOTIFICATIONS.permissionCancelled,
      { sessionId: 's1', childRequestId },
    );

    pendingRpc.resolve({ outcome: { outcome: 'cancelled' } });
    await permPromise;
  });

  it('cancels only the aborted tool call permission when tool_call_update settles mid-turn', async () => {
    const permA = createDeferred<RequestPermissionResponse>();
    const permB = createDeferred<RequestPermissionResponse>();
    let callIdx = 0;
    const { connection, live, extNotification, requestPermission } =
      setupTurnLifecycleServer({
        parentCapability: 'secret',
        requestPermission: () =>
          callIdx++ === 0 ? permA.promise : permB.promise,
      });
    live.add('s1');

    const reqA = connection.requestPermission({
      sessionId: 's1',
      toolCall: { toolCallId: 'tool-a', title: 'A', kind: 'execute' },
      options: ALLOW_OPTIONS,
    });
    const reqB = connection.requestPermission({
      sessionId: 's1',
      toolCall: { toolCallId: 'tool-b', title: 'B', kind: 'execute' },
      options: ALLOW_OPTIONS,
    });
    await flushMicrotasks();

    const idA =
      requestPermission.mock.calls[0]?.[0]?._meta?.[
        META_KEYS.childPermissionRequestId
      ];
    const idB =
      requestPermission.mock.calls[1]?.[0]?._meta?.[
        META_KEYS.childPermissionRequestId
      ];

    await connection.sessionUpdate({
      sessionId: 's1',
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tool-a',
        status: 'failed',
      },
    });

    const cancelledCalls = extNotification.mock.calls.filter(
      ([method]) => method === CHILD_NOTIFICATIONS.permissionCancelled,
    );
    expect(cancelledCalls).toEqual([
      [
        CHILD_NOTIFICATIONS.permissionCancelled,
        { sessionId: 's1', childRequestId: idA },
      ],
    ]);

    // Settling B normally must not emit permission-cancelled for B.
    permA.resolve({ outcome: { outcome: 'cancelled' } });
    permB.resolve({
      outcome: { outcome: 'selected', optionId: 'proceed_once' },
    });
    await Promise.all([reqA, reqB]);
    expect(
      extNotification.mock.calls.filter(
        ([method]) => method === CHILD_NOTIFICATIONS.permissionCancelled,
      ),
    ).toHaveLength(1);
    expect(idB).not.toBe(idA);
  });

  it('does not inject childPermissionRequestId for non-daemon ACP clients', async () => {
    const { connection, requestPermission } = setupTurnLifecycleServer({
      parentCapability: undefined,
    });

    await connection.requestPermission({
      sessionId: 's1',
      toolCall: { toolCallId: 'tc-standalone', title: 'Bash', kind: 'execute' },
      options: ALLOW_OPTIONS,
    });

    expect(
      requestPermission.mock.calls[0]?.[0]?._meta?.[
        META_KEYS.childPermissionRequestId
      ],
    ).toBeUndefined();
  });

  it('ignores mid-turn queued command lifecycle events while the main turn has an active permission or retry', async () => {
    const pendingRpc = createDeferred<RequestPermissionResponse>();
    const { connection, live, extNotification, emitThreadEvent } =
      setupTurnLifecycleServer({
        parentCapability: 'secret',
        requestPermission: () => pendingRpc.promise,
      });
    live.add('s1');

    emitThreadEvent('s1', {
      kind: 'commandLifecycle',
      commandUuid: 'main-turn',
      state: 'started',
    });
    coreEvents.emit(CoreEvent.RetryAttempt, {
      sessionId: 's1',
      attempt: 1,
      maxAttempts: 3,
      delayMs: 2_000,
      model: 'qwen3',
    });
    const permPromise = connection.requestPermission({
      sessionId: 's1',
      toolCall: { toolCallId: 'tc-main', title: 'Bash', kind: 'execute' },
      options: ALLOW_OPTIONS,
    });
    await flushMicrotasks();

    // Mid-turn command completion must not cancel main turn's permission or clear retry status.
    emitThreadEvent('s1', {
      kind: 'commandLifecycle',
      commandUuid: 'mid-turn-msg',
      state: 'completed',
    });
    expect(
      extNotification.mock.calls.filter(
        ([method]) => method === CHILD_NOTIFICATIONS.permissionCancelled,
      ),
    ).toEqual([]);
    expect(
      extNotification.mock.calls.filter(
        ([method, p]) =>
          method === RETRY_STATUS_NOTIFICATION_METHOD && p['active'] === false,
      ),
    ).toEqual([]);

    // Main turn completion cancels permission and clears retry status.
    emitThreadEvent('s1', {
      kind: 'commandLifecycle',
      commandUuid: 'main-turn',
      state: 'completed',
    });
    expect(
      extNotification.mock.calls.filter(
        ([method]) => method === CHILD_NOTIFICATIONS.permissionCancelled,
      ),
    ).toHaveLength(1);
    expect(
      extNotification.mock.calls.filter(
        ([method, p]) =>
          method === RETRY_STATUS_NOTIFICATION_METHOD && p['active'] === false,
      ),
    ).toHaveLength(1);

    pendingRpc.resolve({ outcome: { outcome: 'cancelled' } });
    await permPromise;
  });

  it('does not suppress session-level metadata updates when a background turn is rejected', async () => {
    const { connection, live, sessionUpdate, emitThreadEvent } =
      setupTurnLifecycleServer({
        parentCapability: 'secret',
        extMethod: async () => ({ accepted: false }),
      });
    live.add('s1');

    emitThreadEvent('s1', {
      kind: 'messageReplay',
      commandUuid: 'bg-rej-meta',
      message: {
        isSynthetic: true,
        commandMode: 'task-notification',
        message: {
          role: 'user',
          content:
            '<task-notification><task-id>t9</task-id></task-notification>',
        },
      },
    });
    await connection.sessionUpdate({
      sessionId: 's1',
      update: {
        sessionUpdate: 'session_info_update',
        title: 'Still delivered',
      },
    });

    expect(sessionUpdate).toHaveBeenCalledWith({
      sessionId: 's1',
      update: {
        sessionUpdate: 'session_info_update',
        title: 'Still delivered',
      },
    });
  });
});
