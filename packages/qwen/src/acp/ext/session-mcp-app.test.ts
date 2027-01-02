/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { MCP_APP_METHODS } from '@qwen-code/acp-protocol/child/methods.js';
import { describe, expect, it, vi } from 'vitest';
import {
  createSessionMcpAppControl,
  type SessionMcpAppHost,
  type SessionMcpAppSessionManager,
} from './session-mcp-app.js';

const SESSION_A = '11111111-1111-4111-8111-11111111111a';
const SESSION_B = '22222222-2222-4222-8222-22222222222b';

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeControl(overrides: Partial<SessionMcpAppHost> = {}) {
  const live = new Set<string>([SESSION_A, SESSION_B]);
  const callMcpTool = vi.fn<SessionMcpAppHost['callMcpTool']>(async () => ({
    ok: true,
    response: {
      content: [{ type: 'text', text: 'ok' }],
      _meta: { token: 'RAW_PRIVATE' },
    },
  }));
  const effectiveCallMcpTool = overrides.callMcpTool ?? callMcpTool;
  const mcpManager: SessionMcpAppSessionManager = {
    getResources: () => [{ serverName: 'tableau', uri: 'ui://app/view' }],
    getAllDiscoveredMcpTools: () => [
      {
        serverName: 'tableau',
        toolName: 'get-embed-token',
        qualifiedName: 'mcp__tableau__get-embed-token',
        tool: {
          _meta: { ui: { visibility: ['app'], resourceUri: 'ui://app/view' } },
        },
      },
      {
        serverName: 'tableau',
        toolName: 'model-only',
        qualifiedName: 'mcp__tableau__model-only',
        tool: { _meta: { ui: { visibility: ['model'] } } },
      },
      {
        serverName: 'tableau',
        toolName: 'authenticate',
        qualifiedName: 'mcp__tableau__authenticate',
        source: 'auth',
        tool: {},
      },
    ],
  };

  const control = createSessionMcpAppControl({
    isTrustedParent: () => true,
    isLive: (id) => live.has(id),
    getSessionMcpManager: () => mcpManager,
    ...overrides,
    callMcpTool: effectiveCallMcpTool,
  });
  const handlers = new Map(control.handlers());
  const call = (params: Record<string, unknown>) =>
    handlers.get(MCP_APP_METHODS.call)!(params);
  const cancel = (params: Record<string, unknown>) =>
    handlers.get(MCP_APP_METHODS.cancel)!(params);

  return {
    control,
    live,
    callMcpTool: effectiveCallMcpTool as typeof callMcpTool,
    call,
    cancel,
  };
}

const VALID_CALL = {
  sessionId: SESSION_A,
  callId: 'mcp-app-1',
  serverName: 'tableau',
  resourceUri: 'ui://app/view',
  name: 'get-embed-token',
  arguments: { viewId: 'v1' },
};

describe('createSessionMcpAppControl', () => {
  it('rejects untrusted parents for both call and cancel', async () => {
    const { call, cancel, callMcpTool } = makeControl({
      isTrustedParent: () => false,
    });

    await expect(call(VALID_CALL)).rejects.toThrow(
      'MCP App calls require a trusted private ACP parent',
    );
    await expect(
      cancel({ sessionId: SESSION_A, callId: 'mcp-app-1' }),
    ).rejects.toThrow('MCP App calls require a trusted private ACP parent');
    expect(callMcpTool).not.toHaveBeenCalled();
  });

  it('validates sessionId, callId prefix, session liveness, and call fields', async () => {
    const { call, cancel, callMcpTool } = makeControl();

    await expect(call({ ...VALID_CALL, sessionId: '' })).rejects.toThrow(
      'Invalid MCP App session or call id',
    );
    await expect(call({ ...VALID_CALL, callId: 'bad-1' })).rejects.toThrow(
      'Invalid MCP App session or call id',
    );
    await expect(call({ ...VALID_CALL, callId: 'mcp-app-' })).rejects.toThrow(
      'Invalid MCP App session or call id',
    );
    await expect(
      cancel({ sessionId: SESSION_A, callId: 'not-mcp-app' }),
    ).rejects.toThrow('Invalid MCP App session or call id');
    await expect(
      call({ ...VALID_CALL, sessionId: 'unknown-session' }),
    ).rejects.toThrow('Session not found: unknown-session');
    await expect(call({ ...VALID_CALL, serverName: '' })).rejects.toThrow(
      'Invalid MCP App tool call',
    );
    await expect(
      call({ ...VALID_CALL, resourceUri: 'https://example.com' }),
    ).rejects.toThrow('Invalid MCP App tool call');
    await expect(call({ ...VALID_CALL, name: '' })).rejects.toThrow(
      'Invalid MCP App tool call',
    );
    await expect(call({ ...VALID_CALL, arguments: [] })).rejects.toThrow(
      'Invalid MCP App tool call',
    );
    expect(callMcpTool).not.toHaveBeenCalled();
  });

  it('checks resourceUri and app tool visibility when session MCP manager is available', async () => {
    const { call, callMcpTool } = makeControl();

    await expect(
      call({ ...VALID_CALL, resourceUri: 'ui://app/missing' }),
    ).rejects.toMatchObject({
      message: expect.stringContaining('MCP App resource is not available'),
      data: { errorKind: 'mcp_app_resource_unavailable' },
    });
    await expect(
      call({ ...VALID_CALL, name: 'model-only' }),
    ).rejects.toMatchObject({
      message: expect.stringContaining('MCP App tool is not available'),
      data: { errorKind: 'mcp_app_tool_unavailable' },
    });
    await expect(
      call({ ...VALID_CALL, name: 'missing-tool' }),
    ).rejects.toMatchObject({
      data: { errorKind: 'mcp_app_tool_unavailable' },
    });
    await expect(
      call({ ...VALID_CALL, name: 'authenticate' }),
    ).rejects.toMatchObject({
      data: { errorKind: 'mcp_app_tool_unavailable' },
    });
    expect(callMcpTool).not.toHaveBeenCalled();
  });

  it('forwards toolName, arguments, and abort signal and returns the raw MCP result', async () => {
    const { call, callMcpTool } = makeControl();

    const result = await call(VALID_CALL);

    expect(result).toEqual({
      content: [{ type: 'text', text: 'ok' }],
      _meta: { token: 'RAW_PRIVATE' },
    });
    expect(callMcpTool).toHaveBeenCalledTimes(1);
    const [sessionId, payload, signal] = callMcpTool.mock.calls[0]!;
    expect(sessionId).toBe(SESSION_A);
    expect(payload).toEqual({
      serverName: 'tableau',
      toolName: 'get-embed-token',
      arguments: { viewId: 'v1' },
    });
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(signal.aborted).toBe(false);
  });

  it('maps McpControlResult failure shapes appropriately', async () => {
    const { call, callMcpTool } = makeControl({
      getSessionMcpManager: () => undefined,
    });

    callMcpTool.mockResolvedValueOnce({
      ok: false,
      error: 'Tool "hidden" is not available to apps',
    });
    await expect(call(VALID_CALL)).rejects.toMatchObject({
      data: { errorKind: 'mcp_app_tool_unavailable' },
    });

    callMcpTool.mockResolvedValueOnce({
      ok: false,
      error: 'Upstream server timeout',
    });
    await expect(call(VALID_CALL)).resolves.toEqual({
      isError: true,
      content: [{ type: 'text', text: 'Upstream server timeout' }],
    });
  });

  it('rejects duplicate in-flight callIds and cleans up after settle', async () => {
    const deferred = createDeferred<unknown>();
    const { call, callMcpTool } = makeControl({
      callMcpTool: vi.fn(async () => deferred.promise),
    });

    const first = call(VALID_CALL);
    await expect(call(VALID_CALL)).rejects.toMatchObject({
      message: expect.stringContaining('Duplicate MCP App call'),
      data: { errorKind: 'mcp_app_call_duplicate' },
    });
    expect(callMcpTool).toHaveBeenCalledTimes(1);

    deferred.resolve({ ok: true, response: { content: [] } });
    await expect(first).resolves.toEqual({ content: [] });

    // Reusing the same callId succeeds after settlement because the map entry was cleaned up.
    callMcpTool.mockResolvedValueOnce({
      ok: true,
      response: { content: [{ type: 'text', text: 'second' }] },
    });
    await expect(call(VALID_CALL)).resolves.toEqual({
      content: [{ type: 'text', text: 'second' }],
    });
  });

  it('aborts an in-flight call on mcp-app/cancel and cleans up cleanly', async () => {
    let observedSignal: AbortSignal | undefined;
    const { call, cancel } = makeControl({
      callMcpTool: vi.fn(
        async (_sid, _payload, signal) =>
          new Promise((_resolve, reject) => {
            observedSignal = signal;
            signal.addEventListener('abort', () => reject(signal.reason), {
              once: true,
            });
          }),
      ),
    });

    const pending = call(VALID_CALL);
    await vi.waitFor(() => expect(observedSignal).toBeDefined());
    expect(observedSignal!.aborted).toBe(false);

    await expect(
      cancel({ sessionId: SESSION_A, callId: 'mcp-app-1' }),
    ).resolves.toEqual({});
    expect(observedSignal!.aborted).toBe(true);
    await expect(pending).rejects.toThrow();

    // Repeated cancel after settle is an idempotent no-op.
    await expect(
      cancel({ sessionId: SESSION_A, callId: 'mcp-app-1' }),
    ).resolves.toEqual({});
  });

  it('rejects as aborted even when callMcpTool resolves { ok: false } after cancel', async () => {
    let observedSignal: AbortSignal | undefined;
    const { call, cancel } = makeControl({
      callMcpTool: vi.fn(
        async (_sid, _payload, signal) =>
          new Promise((resolve) => {
            observedSignal = signal;
            signal.addEventListener(
              'abort',
              () => resolve({ ok: false, error: 'This operation was aborted' }),
              { once: true },
            );
          }),
      ),
    });

    const pending = call(VALID_CALL);
    await vi.waitFor(() => expect(observedSignal).toBeDefined());
    await expect(
      cancel({ sessionId: SESSION_A, callId: 'mcp-app-1' }),
    ).resolves.toEqual({});
    await expect(pending).rejects.toThrow();
  });

  it('aborts in-flight calls on cancelSession and dispose without affecting other sessions', async () => {
    const signals = new Map<string, AbortSignal>();
    const { control, call } = makeControl({
      callMcpTool: vi.fn(
        async (sid, _payload, signal) =>
          new Promise((_resolve, reject) => {
            signals.set(sid, signal);
            signal.addEventListener('abort', () => reject(signal.reason), {
              once: true,
            });
          }),
      ),
    });

    const callA = call({
      ...VALID_CALL,
      sessionId: SESSION_A,
      callId: 'mcp-app-a',
    });
    const callB = call({
      ...VALID_CALL,
      sessionId: SESSION_B,
      callId: 'mcp-app-b',
    });
    await vi.waitFor(() => expect(signals.size).toBe(2));

    control.cancelSession(SESSION_A);
    expect(signals.get(SESSION_A)!.aborted).toBe(true);
    expect(signals.get(SESSION_B)!.aborted).toBe(false);
    await expect(callA).rejects.toThrow();

    control.dispose();
    expect(signals.get(SESSION_B)!.aborted).toBe(true);
    await expect(callB).rejects.toThrow();
  });

  it('aborts when the owning session signal aborts', async () => {
    const sessionAbort = new AbortController();
    let observedSignal: AbortSignal | undefined;
    const { call } = makeControl({
      getSessionSignal: () => sessionAbort.signal,
      callMcpTool: vi.fn(
        async (_sid, _payload, signal) =>
          new Promise((_resolve, reject) => {
            observedSignal = signal;
            signal.addEventListener('abort', () => reject(signal.reason), {
              once: true,
            });
          }),
      ),
    });

    const pending = call(VALID_CALL);
    await vi.waitFor(() => expect(observedSignal).toBeDefined());
    sessionAbort.abort(new Error('session closed'));
    expect(observedSignal!.aborted).toBe(true);
    await expect(pending).rejects.toThrow('session closed');
  });
});
