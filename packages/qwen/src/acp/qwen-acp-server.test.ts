/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type {
  NewSessionRequest,
  PromptRequest,
  PromptResponse,
} from '@agentclientprotocol/sdk';
import {
  INVOCATION_CONTEXT_META_KEY,
  PROMPT_CANCEL_REASON_META_KEY,
} from '@qwen-code/acp-protocol/child/meta-keys.js';
import {
  CHILD_NOTIFICATIONS,
  PROMPT_CANCEL_METHOD,
  SERVE_CONTROL_EXT_METHODS,
} from '@qwen-code/acp-protocol/child/methods.js';
import { AcpServer, type AcpServerParams } from '@qwen-code/cli/acp';
import {
  CoreEvent,
  coreEvents,
  getSessionTranscriptPath,
  Storage,
  type InterTurnDrainScope,
} from '@qwen-code/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { QwenAcpAppFramework } from './qwen-acp-app-framework.js';
import { QwenAcpServer } from './qwen-acp-server.js';
import {
  createdQwenAcpServers,
  disposeCreatedQwenAcpServers,
  setupQwenAcpServer,
} from './qwen-acp-server.test-helpers.js';

const ID = '11111111-1111-4111-8111-11111111111a';
const CLOSE = 'qwen/control/session/close';
const PING = 'qwen/status/channel/ping';
const CAPABILITY = 'qwen-code/private-parent-capability';
const LIVENESS = 'qwen.daemon.channelLiveness';
const GUARD_READY = 'qwen-code/external-tool-guard-ready';

const createdServers = createdQwenAcpServers;
const setup = setupQwenAcpServer;

const init = (_meta?: Record<string, unknown>) => ({
  protocolVersion: 1,
  ...(_meta ? { _meta } : {}),
});

const request = (sessionId?: unknown, cwd = '/work'): NewSessionRequest => ({
  cwd,
  mcpServers: [],
  ...(sessionId === undefined
    ? {}
    : { _meta: { 'qwen-code/sessionId': sessionId } }),
});

/** Replaces the kernel's session creation and reports the id it was given. */
function stubCreation() {
  return vi
    .spyOn(AcpServer.prototype, 'newSession')
    .mockImplementation(async function (this: AcpServer, params) {
      return {
        sessionId: (
          this as unknown as {
            resolveNewSessionId(p: NewSessionRequest): string;
          }
        ).resolveNewSessionId(params),
      };
    });
}

afterEach(async () => {
  await disposeCreatedQwenAcpServers();
  vi.restoreAllMocks();
});

describe('send now', () => {
  const SEND_NOW = 'craft/midTurnSendNow';

  it('leaves a session that is gone alone', async () => {
    const { server } = setup();
    await expect(
      server.extMethod(SEND_NOW, { sessionId: ID }),
    ).resolves.toEqual({});
  });

  it.each([{}, { sessionId: '' }, { sessionId: 1 }])(
    'rejects %j',
    async (params) => {
      const { server } = setup();
      await expect(server.extMethod(SEND_NOW, params)).rejects.toMatchObject({
        code: -32602,
      });
    },
  );
});

describe('beforeInterTurnDrain', () => {
  const DRAIN = 'craft/drainMidTurnQueue';
  const SEND_NOW = 'craft/midTurnSendNow';

  type HostRequests = {
    beforeInterTurnDrain?: (scope: InterTurnDrainScope) => Promise<void>;
  };

  function setupMidTurnServer(
    drain: () => Promise<Record<string, unknown>> = async () => ({
      items: [{ content: [{ type: 'text', text: 'queued-msg' }] }],
    }),
  ) {
    const live = new Set<string>([ID]);
    const extMethod = vi.fn(drain);
    const submitMessage = vi.fn(async () => {});
    const cancelQueuedMessage = vi.fn();
    const subscribers: Array<(event: Record<string, unknown>) => void> = [];
    const manager = {
      provideHost: vi.fn(),
      subscribe: vi.fn((fn: (event: Record<string, unknown>) => void) => {
        subscribers.push(fn);
        return () => {};
      }),
      isLive: (id: string) => live.has(id),
      get: (id: string) =>
        live.has(id)
          ? {
              cancelQueuedMessage,
              requireConfig: () => ({}),
            }
          : undefined,
      submitMessage,
      requireSession: () => ({
        cancelQueuedMessage,
        requireConfig: () => ({}),
      }),
      interrupt: vi.fn(async () => {}),
      close: vi.fn(async (id: string) => void live.delete(id)),
      shutdown: vi.fn(async () => {}),
    };
    const server = new QwenAcpServer(
      {
        argv: {},
        connection: {
          extMethod,
          extNotification: vi.fn(async () => {}),
          sessionUpdate: vi.fn(async () => {}),
        },
        manager,
        managerReady: Promise.resolve(),
      } as unknown as AcpServerParams,
      {
        parentCapability: undefined,
        toolGuardInstalled: false,
      },
    );
    createdServers.push(server);
    const state = (
      server as unknown as {
        createSessionState(input: {
          sessionId: string;
          cwd: string;
          mcpServers: readonly unknown[];
          additionalDirectories: readonly string[];
        }): { host: { requests: HostRequests } };
      }
    ).createSessionState({
      sessionId: ID,
      cwd: '/work',
      mcpServers: [],
      additionalDirectories: [],
    });
    return {
      server,
      live,
      extMethod,
      submitMessage,
      cancelQueuedMessage,
      beforeDrain: state.host.requests.beforeInterTurnDrain!,
      emitManagerEvent: (event: Record<string, unknown>) => {
        for (const fn of subscribers) fn(event);
      },
    };
  }

  it('wires beforeInterTurnDrain on session host requests instead of an AppPlugin tool hook', async () => {
    const framework = new QwenAcpAppFramework(new AbortController().signal);
    const plugins = (
      framework as unknown as {
        createAppPlugins(): ReadonlyArray<{ id: string }>;
      }
    ).createAppPlugins();
    expect(plugins.map((p) => p.id)).not.toContain('qwen-daemon-mid-turn');

    const { beforeDrain, extMethod, submitMessage } = setupMidTurnServer();
    expect(beforeDrain).toBeTypeOf('function');

    await beforeDrain({
      sessionId: ID,
      isSubagent: false,
      signal: new AbortController().signal,
    });

    expect(extMethod).toHaveBeenCalledExactlyOnceWith(DRAIN, { sessionId: ID });
    expect(submitMessage).toHaveBeenCalledTimes(1);
    expect(submitMessage).toHaveBeenCalledWith(
      expect.anything(),
      ID,
      expect.objectContaining({
        type: 'user',
        message: {
          role: 'user',
          content: [{ type: 'text', text: 'queued-msg' }],
        },
      }),
    );
  });

  it('skips draining for subagents, closed sessions, and while send-now is in flight', async () => {
    const { server, live, beforeDrain, extMethod, submitMessage } =
      setupMidTurnServer();

    await beforeDrain({
      sessionId: ID,
      isSubagent: true,
      agentId: 'sub-1',
      signal: new AbortController().signal,
    });
    expect(extMethod).not.toHaveBeenCalled();

    const cancelGate = Promise.withResolvers<void>();
    vi.spyOn(AcpServer.prototype, 'cancel').mockReturnValueOnce(
      cancelGate.promise,
    );
    const sending = server.extMethod(SEND_NOW, { sessionId: ID });
    await beforeDrain({
      sessionId: ID,
      isSubagent: false,
      signal: new AbortController().signal,
    });
    expect(extMethod).not.toHaveBeenCalled();

    cancelGate.resolve();
    await sending;

    // Resumes after send-now completes on a live session.
    await beforeDrain({
      sessionId: ID,
      isSubagent: false,
      signal: new AbortController().signal,
    });
    expect(extMethod).toHaveBeenCalledTimes(1);
    expect(submitMessage).toHaveBeenCalledTimes(1);

    // Closed session must not pull.
    live.delete(ID);
    await beforeDrain({
      sessionId: ID,
      isSubagent: false,
      signal: new AbortController().signal,
    });
    expect(extMethod).toHaveBeenCalledTimes(1);
  });

  it('recalls unread messages on turn end, prepends them to the next prompt, and safely handles torn-down sessions', async () => {
    const {
      server,
      live,
      beforeDrain,
      submitMessage,
      cancelQueuedMessage,
      emitManagerEvent,
    } = setupMidTurnServer();

    await beforeDrain({
      sessionId: ID,
      isSubagent: false,
      signal: new AbortController().signal,
    });
    const submittedUuid = (
      submitMessage.mock.calls[0] as unknown as [
        unknown,
        string,
        { uuid: string },
      ]
    )[2].uuid;

    const internal = server as unknown as {
      onThreadEvent(sessionId: string, event: Record<string, unknown>): void;
      decorateUserMessage(
        params: PromptRequest,
        message: Record<string, unknown>,
      ): { message: { content: unknown[] } };
    };
    cancelQueuedMessage.mockImplementationOnce((uuid: string) => {
      internal.onThreadEvent(ID, {
        kind: 'commandLifecycle',
        commandUuid: uuid,
        state: 'cancelled',
      });
    });

    internal.onThreadEvent(ID, {
      kind: 'threadMessage',
      message: { type: 'result' },
    });
    expect(cancelQueuedMessage).toHaveBeenCalledExactlyOnceWith(submittedUuid);

    const decorated = internal.decorateUserMessage(
      {
        sessionId: ID,
        prompt: [{ type: 'text', text: 'next prompt' }],
      },
      {
        type: 'user',
        uuid: 'prompt-next',
        message: {
          role: 'user',
          content: [{ type: 'text', text: 'next prompt' }],
        },
        parent_tool_use_id: null,
      },
    );
    expect(decorated.message.content).toEqual([
      { type: 'text', text: 'queued-msg' },
      { type: 'text', text: 'next prompt' },
    ]);

    // A terminal event arriving after the session is gone must not throw.
    await beforeDrain({
      sessionId: ID,
      isSubagent: false,
      signal: new AbortController().signal,
    });
    live.delete(ID);
    expect(() =>
      internal.onThreadEvent(ID, { kind: 'turnFailed' }),
    ).not.toThrow();

    emitManagerEvent({ type: 'sessionClosed', sessionId: ID });
  });
});

describe('initialize', () => {
  it('leaves a direct client’s response unchanged', async () => {
    const { server } = setup();
    expect(await server.initialize(init())).not.toHaveProperty('_meta');
  });

  it.each([undefined, 'wrong', 'secreT', 1])(
    'rejects the parent capability %s for good',
    async (supplied) => {
      const { server } = setup({ parentCapability: 'secret' });
      const rejected = {
        code: -32602,
        message: expect.stringContaining(
          'Invalid private ACP parent capability',
        ),
      };
      await expect(
        server.initialize(init({ [CAPABILITY]: supplied })),
      ).rejects.toMatchObject(rejected);
      await expect(
        server.initialize(init({ [CAPABILITY]: 'secret' })),
      ).rejects.toMatchObject(rejected);
    },
  );

  it('echoes only the capabilities it has', async () => {
    const { server } = setup({
      parentCapability: 'secret',
      toolGuardInstalled: true,
    });
    const response = await server.initialize(
      init({
        [CAPABILITY]: 'secret',
        [LIVENESS]: { v: 1 },
        'qwen.daemon.activeWorkHeartbeat': { v: 1, intervalMs: 1000 },
        'qwen.dev/sessionRetirementReceipt': 1,
      }),
    );
    expect(response._meta).toEqual({
      'qwen/control/channel/prepare_shutdown': 1,
      [LIVENESS]: { v: 1 },
      'qwen.daemon.activeWorkHeartbeat': {
        v: 1,
        intervalMs: 5000,
        categories: ['agent', 'notification'],
      },
      [GUARD_READY]: 'required-v1',
    });
  });

  it('does not claim a liveness version or a guard it does not have', async () => {
    const { server } = setup();
    expect(
      await server.initialize(init({ [LIVENESS]: { v: 2 } })),
    ).not.toHaveProperty('_meta');
  });
});

describe('session/new', () => {
  it('uses the requested id in lower case, or a random one', async () => {
    stubCreation();
    const { server } = setup();
    expect(await server.newSession(request(ID.toUpperCase()))).toEqual({
      sessionId: ID,
    });
    const { sessionId } = await server.newSession(request());
    expect(sessionId).toMatch(/^[0-9a-f-]{36}$/);
    expect(sessionId).not.toBe(ID);
  });

  it.each(['', 'abc', 7, '11111111-1111-7111-8111-111111111111', `${ID}-x`])(
    'rejects the invalid id %j',
    async (id) => {
      const { server } = setup();
      await expect(server.newSession(request(id))).rejects.toMatchObject({
        code: -32602,
        message: '`_meta["qwen-code/sessionId"]` must be an RFC UUID v1-v5',
        data: { errorKind: 'invalid_session_id', httpStatus: 400 },
      });
    },
  );

  const conflict = {
    code: -32602,
    data: { errorKind: 'session_id_conflict', sessionId: ID },
  };

  it('rejects an id that is live or still starting', async () => {
    const { server, live } = setup();
    live.add(ID);
    await expect(server.newSession(request(ID))).rejects.toMatchObject(
      conflict,
    );
    live.clear();

    const creation = stubCreation();
    const first = server.newSession(request(ID));
    await expect(
      server.newSession(request(ID.toUpperCase())),
    ).rejects.toMatchObject(conflict);
    await expect(first).resolves.toEqual({ sessionId: ID });
    expect(creation).toHaveBeenCalledOnce();
  });

  it('releases the id when creation fails', async () => {
    const creation = stubCreation().mockRejectedValueOnce(new Error('boom'));
    const { server } = setup();
    await expect(server.newSession(request(ID))).rejects.toThrow('boom');
    await expect(server.newSession(request(ID))).resolves.toEqual({
      sessionId: ID,
    });
    expect(creation).toHaveBeenCalledTimes(2);
  });

  it('rejects an id with a transcript on disk', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'qwen-acp-'));
    vi.spyOn(Storage, 'getGlobalConfigDir').mockReturnValue(root);
    try {
      const file = getSessionTranscriptPath('/work', ID);
      expect(file.startsWith(root)).toBe(true);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, '');
      const creation = stubCreation();
      await expect(
        setup().server.newSession(request(ID)),
      ).rejects.toMatchObject(conflict);
      expect(creation).not.toHaveBeenCalled();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('extMethod', () => {
  it.each(['qwen/status/workspace/preflight', 'toString', ''])(
    'answers -32601 for %j',
    async (method) => {
      await expect(setup().server.extMethod(method, {})).rejects.toMatchObject({
        code: -32601,
      });
    },
  );

  it('echoes a ping', async () => {
    const { server } = setup();
    expect(await server.extMethod(PING, { v: 1, nonce: 0 })).toEqual({
      v: 1,
      nonce: 0,
    });
  });

  it.each([{}, { v: 2, nonce: 1 }, { v: 1, nonce: -1 }, { v: 1, nonce: 1.5 }])(
    'rejects the ping %j',
    async (params) => {
      await expect(
        setup().server.extMethod(PING, params),
      ).rejects.toMatchObject({ code: -32602 });
    },
  );

  it('reports process resources', async () => {
    const result = await setup().server.extMethod(
      'qwen/status/workspace/resource',
      {},
    );
    expect(result).toEqual({
      rssBytes: expect.any(Number),
      cpuPercent: expect.any(Number),
      ...(process.platform === 'linux' ? { shellRoots: [] } : {}),
    });
    expect(result['rssBytes']).toBeGreaterThan(0);
    expect(result['cpuPercent']).toBeGreaterThanOrEqual(0);
    expect(result['cpuPercent']).toBeLessThanOrEqual(100);
  });
});

describe('session close', () => {
  const operationId = '22222222-2222-4222-8222-222222222222';
  const retirement = {
    sessionId: ID,
    requireFlush: true,
    onlyIfUnheld: true,
    retirementOperationId: operationId,
  };

  it('closes a live session, whatever the case of its id', async () => {
    const { server, live, manager, persistSessionCheckpoint } = setup();
    live.add(ID);
    expect(
      await server.extMethod(CLOSE, {
        sessionId: ID.toUpperCase(),
        drainTimeoutMs: 8000,
        cancelReason: 'user',
      }),
    ).toEqual({ sessionId: ID, closed: true });
    expect(manager.close).toHaveBeenCalledExactlyOnceWith(ID);
    expect(persistSessionCheckpoint).not.toHaveBeenCalled();
  });

  it('reports an unknown session as closed', async () => {
    expect(
      await setup().server.extMethod(CLOSE, {
        sessionId: ID,
        requireFlush: true,
        onlyIfUnheld: true,
      }),
    ).toEqual({ sessionId: ID, closed: true });
  });

  it('keeps the session open when a required flush fails', async () => {
    const { server, live, manager, persistSessionCheckpoint } = setup();
    live.add(ID);
    persistSessionCheckpoint.mockRejectedValueOnce(new Error('disk full'));
    await expect(
      server.extMethod(CLOSE, { sessionId: ID, requireFlush: true }),
    ).rejects.toThrow('disk full');
    expect(manager.close).not.toHaveBeenCalled();
  });

  it('closes an idle live session on onlyIfUnheld and refuses strict retirement', async () => {
    const { server, live, manager } = setup();
    live.add(ID);
    expect(await server.extMethod(CLOSE, retirement)).toEqual({
      sessionId: ID,
      closed: false,
      holds: [],
      retirementUnavailable: true,
      retirementOperationId: operationId,
    });
    expect(manager.close).not.toHaveBeenCalled();
    expect(
      await server.extMethod(CLOSE, { sessionId: ID, onlyIfUnheld: true }),
    ).toEqual({ sessionId: ID, closed: true });
    expect(manager.close).toHaveBeenCalledExactlyOnceWith(ID);
    live.clear();
    await expect(server.extMethod(CLOSE, retirement)).rejects.toThrow(
      'Retirement requires a live native session',
    );
  });

  it.each([
    {},
    { sessionId: '' },
    { sessionId: ID, drainTimeoutMs: 0 },
    { sessionId: ID, drainTimeoutMs: 2 ** 31 },
    { sessionId: ID, cancelReason: 'other' },
    { ...retirement, requireFlush: false },
    { ...retirement, cancelReason: 'user' },
    { ...retirement, retirementOperationId: 'short' },
  ])('rejects %j', async (params) => {
    await expect(setup().server.extMethod(CLOSE, params)).rejects.toMatchObject(
      { code: -32602 },
    );
  });
});

describe('workspace status ext methods and mcp-changed notification', () => {
  it('routes all 8 Class-F workspace status methods through QwenAcpServer', async () => {
    const { server } = setup();
    const methods = [
      'qwen/status/workspace/mcp',
      'qwen/status/workspace/skills',
      'qwen/status/workspace/tools',
      'qwen/status/workspace/providers',
      'qwen/status/workspace/hooks',
      'qwen/status/workspace/extensions',
    ];
    for (const method of methods) {
      const result = await server.extMethod(method, { cwd: '/work' });
      expect(result).toMatchObject({ v: 1, workspaceCwd: '/work' });
    }
    expect(
      await server.extMethod('qwen/status/workspace/mcp/tools', {
        cwd: '/work',
        serverName: 'missing',
      }),
    ).toMatchObject({
      v: 1,
      workspaceCwd: '/work',
      serverName: 'missing',
      tools: [],
    });
    expect(
      await server.extMethod('qwen/status/workspace/mcp/resources', {
        cwd: '/work',
        serverName: 'missing',
      }),
    ).toMatchObject({
      v: 1,
      workspaceCwd: '/work',
      serverName: 'missing',
      resources: [],
    });
  });

  it('emits qwen/notify/session/mcp-changed on live session MCP events and cleans up on close', () => {
    const live = new Set<string>([ID]);
    let observer:
      | ((event: { type: string; sessionId: string }) => void)
      | undefined;
    let mcpListener:
      | ((key: { name: string }, event: { type: string }) => void)
      | undefined;
    const unsubscribeMcp = vi.fn();
    const extNotification = vi.fn(async () => {});
    const manager = {
      provideHost: vi.fn(),
      subscribe: vi.fn((cb) => {
        observer = cb;
        return vi.fn();
      }),
      isLive: (id: string) => live.has(id),
      get: (id: string) =>
        id === ID
          ? {
              getSessionMcpManager: () => ({
                onServerEvent: (
                  cb: (key: { name: string }, event: { type: string }) => void,
                ) => {
                  mcpListener = cb;
                  return unsubscribeMcp;
                },
              }),
            }
          : undefined,
      requireSession: () => ({}),
      close: vi.fn(),
      shutdown: vi.fn(async () => {}),
    };

    createdServers.push(
      new QwenAcpServer(
        {
          argv: {},
          connection: { extNotification },
          manager,
          managerReady: Promise.resolve(),
        } as unknown as AcpServerParams,
        { parentCapability: 'secret', toolGuardInstalled: false },
      ),
    );

    observer?.({ type: 'sessionOpened', sessionId: ID });
    expect(mcpListener).toBeDefined();

    mcpListener?.({ name: 'srv' }, { type: 'status' });
    mcpListener?.({ name: 'srv' }, { type: 'tools' });
    mcpListener?.({ name: 'srv' }, { type: 'resource_updated' });

    expect(extNotification).toHaveBeenCalledTimes(2);
    expect(extNotification).toHaveBeenNthCalledWith(
      1,
      'qwen/notify/session/mcp-changed',
      { sessionId: ID },
    );
    expect(extNotification).toHaveBeenNthCalledWith(
      2,
      'qwen/notify/session/mcp-changed',
      { sessionId: ID },
    );

    live.delete(ID);
    observer?.({ type: 'sessionClosed', sessionId: ID });
    expect(unsubscribeMcp).toHaveBeenCalledOnce();
  });

  it('keeps a reopened same-ID session MCP listener when an older generation closes late', () => {
    const live = new Set<string>([ID]);
    let observer:
      | ((event: { type: string; sessionId: string }) => void)
      | undefined;
    const unsubscribeOld = vi.fn();
    const unsubscribeNew = vi.fn();
    const oldSession = {
      getSessionMcpManager: () => ({
        onServerEvent: () => unsubscribeOld,
      }),
    };
    const newSession = {
      getSessionMcpManager: () => ({
        onServerEvent: () => unsubscribeNew,
      }),
    };
    let currentSession: object | undefined = oldSession;
    const manager = {
      provideHost: vi.fn(),
      subscribe: vi.fn((cb) => {
        observer = cb;
        return vi.fn();
      }),
      isLive: (id: string) => live.has(id),
      get: (id: string) => (id === ID ? currentSession : undefined),
      requireSession: () => ({}),
      close: vi.fn(),
      shutdown: vi.fn(async () => {}),
    };

    createdServers.push(
      new QwenAcpServer(
        {
          argv: {},
          connection: { extNotification: vi.fn(async () => {}) },
          manager,
          managerReady: Promise.resolve(),
        } as unknown as AcpServerParams,
        { parentCapability: 'secret', toolGuardInstalled: false },
      ),
    );

    observer?.({ type: 'sessionOpened', sessionId: ID });
    currentSession = newSession;
    observer?.({ type: 'sessionOpened', sessionId: ID });
    expect(unsubscribeOld).toHaveBeenCalledOnce();

    // Late sessionClosed from oldSession's background teardown arrives while
    // newSession is already live under the same ID.
    observer?.({ type: 'sessionClosed', sessionId: ID });
    expect(unsubscribeNew).not.toHaveBeenCalled();

    live.delete(ID);
    currentSession = undefined;
    observer?.({ type: 'sessionClosed', sessionId: ID });
    expect(unsubscribeNew).toHaveBeenCalledOnce();
  });

  it('emits mcp-changed via the mcpServerUpdated notice fallback when no session MCP listener is attached', () => {
    const live = new Set<string>([ID]);
    const extNotification = vi.fn(async () => {});
    const manager = {
      provideHost: vi.fn(),
      subscribe: vi.fn(() => vi.fn()),
      isLive: (id: string) => live.has(id),
      get: (id: string) => (id === ID ? {} : undefined),
      requireSession: () => ({}),
      close: vi.fn(),
      shutdown: vi.fn(async () => {}),
    };
    const server = new QwenAcpServer(
      {
        argv: {},
        connection: { extNotification },
        manager,
        managerReady: Promise.resolve(),
      } as unknown as AcpServerParams,
      { parentCapability: 'secret', toolGuardInstalled: false },
    );
    createdServers.push(server);

    (
      server as unknown as {
        onThreadEvent(sessionId: string, event: unknown): void;
      }
    ).onThreadEvent(ID, { notice: { kind: 'mcpServerUpdated' } });

    expect(extNotification).toHaveBeenCalledExactlyOnceWith(
      'qwen/notify/session/mcp-changed',
      { sessionId: ID },
    );
  });
});

describe('promptId mapping, turn status, and cancelPendingPrompt', () => {
  it('maps daemon invocation promptId to params.messageId and records turn_status', async () => {
    const { server, live } = setup();
    live.add(ID);
    const seen: PromptRequest[] = [];
    vi.spyOn(AcpServer.prototype, 'prompt').mockImplementation(
      async (params): Promise<PromptResponse> => {
        seen.push(params);
        (
          server as unknown as {
            onThreadEvent(id: string, ev: Record<string, unknown>): void;
          }
        ).onThreadEvent(ID, {
          kind: 'threadMessage',
          message: {
            type: 'stream_event',
            event: {
              type: 'content_block_delta',
              delta: { type: 'text_delta', text: 'PONG' },
            },
          },
        });
        return { stopReason: 'end_turn', userMessageId: params.messageId };
      },
    );

    const response = await server.prompt({
      sessionId: ID,
      prompt: [{ type: 'text', text: 'PING' }],
      _meta: {
        [INVOCATION_CONTEXT_META_KEY]: {
          version: 1,
          sessionId: ID,
          promptId: 'prompt-123',
          originatorClientId: 'client-a',
        },
      },
    });

    expect(seen).toHaveLength(1);
    expect(seen[0]?.messageId).toBe('prompt-123');
    expect(response.userMessageId).toBe('prompt-123');

    const status = await server.extMethod(
      SERVE_CONTROL_EXT_METHODS.sessionTurnStatus,
      { sessionId: ID, promptId: 'prompt-123' },
    );
    expect(status).toMatchObject({
      v: 1,
      sessionId: ID,
      turnResult: {
        promptId: 'prompt-123',
        state: 'completed',
        stopReason: 'end_turn',
        promptText: 'PING',
        resultText: 'PONG',
        originatorClientId: 'client-a',
      },
    });
  });

  it('cancels an active prompt via craft/cancelPendingPrompt and waits for settlement', async () => {
    const { server, live } = setup();
    live.add(ID);
    let resolvePrompt!: (response: PromptResponse) => void;
    vi.spyOn(AcpServer.prototype, 'prompt').mockImplementation(
      () =>
        new Promise<PromptResponse>((resolve) => {
          resolvePrompt = resolve;
        }),
    );
    const cancelSpy = vi
      .spyOn(AcpServer.prototype, 'cancel')
      .mockImplementation(async () => {
        resolvePrompt({
          stopReason: 'cancelled',
          userMessageId: 'prompt-cancel',
        });
      });

    const turn = server.prompt({
      sessionId: ID,
      prompt: [{ type: 'text', text: 'Long task' }],
      _meta: {
        [INVOCATION_CONTEXT_META_KEY]: {
          version: 1,
          sessionId: ID,
          promptId: 'prompt-cancel',
        },
      },
    });

    const cancelRes = await server.extMethod(PROMPT_CANCEL_METHOD, {
      sessionId: ID,
      _meta: { [PROMPT_CANCEL_REASON_META_KEY]: 'user' },
    });
    expect(cancelSpy).toHaveBeenCalledWith({ sessionId: ID });
    expect(cancelRes).toEqual({ cancelled: true });
    expect((await turn).stopReason).toBe('cancelled');

    const status = await server.extMethod(
      SERVE_CONTROL_EXT_METHODS.sessionTurnStatus,
      { sessionId: ID, promptId: 'prompt-cancel' },
    );
    expect(status).toMatchObject({
      v: 1,
      sessionId: ID,
      turnResult: {
        promptId: 'prompt-cancel',
        state: 'cancelled',
        cancelReason: 'user',
      },
    });
  });

  it('isolates resultText per executing prompt when two prompts overlap and captures direct result text', async () => {
    const { server, live } = setup();
    live.add(ID);
    const resolvers: Array<(res: PromptResponse) => void> = [];
    vi.spyOn(AcpServer.prototype, 'prompt').mockImplementation(
      () =>
        new Promise<PromptResponse>((resolve) => {
          resolvers.push(resolve);
        }),
    );
    const emit = (sessionId: string, event: Record<string, unknown>) =>
      (
        server as unknown as {
          onThreadEvent(id: string, ev: Record<string, unknown>): void;
        }
      ).onThreadEvent(sessionId, event);

    const p1 = server.prompt({
      sessionId: ID,
      prompt: [{ type: 'text', text: 'First' }],
      _meta: {
        [INVOCATION_CONTEXT_META_KEY]: {
          version: 1,
          sessionId: ID,
          promptId: 'p-1',
        },
      },
    });
    const p2 = server.prompt({
      sessionId: ID,
      prompt: [{ type: 'text', text: '/rename Demo' }],
      _meta: {
        [INVOCATION_CONTEXT_META_KEY]: {
          version: 1,
          sessionId: ID,
          promptId: 'p-2',
        },
      },
    });

    // Even if thread events arrive with uppercase sessionId, they target p-1 only.
    emit(ID.toUpperCase(), {
      kind: 'commandLifecycle',
      commandUuid: 'p-1',
      state: 'started',
    });
    emit(ID.toUpperCase(), {
      kind: 'threadMessage',
      message: {
        type: 'stream_event',
        event: {
          type: 'content_block_delta',
          delta: { type: 'text_delta', text: 'Answer One' },
        },
      },
    });
    resolvers[0]!({ stopReason: 'end_turn', userMessageId: 'p-1' });
    await p1;

    // Second prompt produces non-streamed direct result (num_turns === 0).
    emit(ID, {
      kind: 'commandLifecycle',
      commandUuid: 'p-2',
      state: 'started',
    });
    emit(ID, {
      kind: 'threadMessage',
      message: {
        type: 'result',
        subtype: 'success',
        num_turns: 0,
        result: 'Renamed to Demo',
      },
    });
    resolvers[1]!({ stopReason: 'end_turn', userMessageId: 'p-2' });
    await p2;

    expect(
      await server.extMethod(SERVE_CONTROL_EXT_METHODS.sessionTurnStatus, {
        sessionId: ID,
        promptId: 'p-1',
      }),
    ).toMatchObject({
      turnResult: { promptId: 'p-1', resultText: 'Answer One' },
    });
    expect(
      await server.extMethod(SERVE_CONTROL_EXT_METHODS.sessionTurnStatus, {
        sessionId: ID,
        promptId: 'p-2',
      }),
    ).toMatchObject({
      turnResult: { promptId: 'p-2', resultText: 'Renamed to Demo' },
    });
  });

  it('preserves titleSource across overlapping session/title requests', async () => {
    const { server, live, extNotification, manager } = setup({
      parentCapability: 'secret',
    });
    live.add(ID);
    vi.spyOn(
      server as unknown as { getCallContext(id: string): unknown },
      'getCallContext',
    ).mockReturnValue({ signal: new AbortController().signal });
    (
      manager as unknown as { requireSession: ReturnType<typeof vi.fn> }
    ).requireSession = vi.fn(() => ({
      requireConfig: () => ({
        topicState: { getTopic: () => undefined },
        getSessionArtifactProjectRoot: () => '/work',
      }),
    }));

    let resolveFirstPersist!: () => void;
    const firstPersistDone = new Promise<void>((resolve) => {
      resolveFirstPersist = resolve;
    });
    let resolveSecondSet!: () => void;
    const secondSetReady = new Promise<void>((resolve) => {
      resolveSecondSet = resolve;
    });
    let setCalls = 0;
    (
      manager as unknown as {
        setSessionTitle: ReturnType<typeof vi.fn>;
        renameSession: ReturnType<typeof vi.fn>;
      }
    ).setSessionTitle = vi.fn(
      async (_ctx, sessionId: string, title: string) => {
        setCalls += 1;
        if (setCalls === 2) await secondSetReady;
        coreEvents.emit(CoreEvent.SessionTitleChanged, { sessionId, title });
      },
    );
    let persistCalls = 0;
    (
      manager as unknown as {
        renameSession: ReturnType<typeof vi.fn>;
      }
    ).renameSession = vi.fn(async () => {
      persistCalls += 1;
      if (persistCalls === 1) await firstPersistDone;
    });

    const first = server.extMethod(SERVE_CONTROL_EXT_METHODS.sessionTitle, {
      sessionId: ID,
      displayName: 'Manual Title',
      titleSource: 'manual',
    });
    const second = server.extMethod(SERVE_CONTROL_EXT_METHODS.sessionTitle, {
      sessionId: ID,
      displayName: 'Auto Title',
      titleSource: 'auto',
    });
    resolveFirstPersist();
    await first;
    resolveSecondSet();
    await second;

    expect(extNotification).toHaveBeenCalledWith(
      CHILD_NOTIFICATIONS.titleUpdate,
      {
        v: 1,
        sessionId: ID,
        title: 'Auto Title',
        titleSource: 'auto',
      },
    );
  });
});

describe('W1 child notifications', () => {
  it('emits last-user-prompt, model-update, and title-update notifications', () => {
    const { server, live, extNotification, sessionUpdate } = setup({
      parentCapability: 'secret',
    });
    live.add(ID);
    const emit = (event: Record<string, unknown>) =>
      (
        server as unknown as {
          onThreadEvent(id: string, ev: Record<string, unknown>): void;
        }
      ).onThreadEvent(ID, event);

    // Non-synthetic user prompt emits strict ISO-8601 timestamp; synthetic does not.
    emit({
      kind: 'messageReplay',
      commandUuid: 'u-1',
      message: { isSynthetic: true },
    });
    expect(extNotification).not.toHaveBeenCalled();
    emit({ kind: 'messageReplay', commandUuid: 'u-2', message: {} });
    expect(extNotification).toHaveBeenCalledWith(
      CHILD_NOTIFICATIONS.lastUserPrompt,
      expect.objectContaining({
        v: 1,
        sessionId: ID,
        timestamp: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T.*Z$/),
      }),
    );

    // First model notice seeds baseline without firing; change emits model-update.
    extNotification.mockClear();
    emit({
      kind: 'notice',
      notice: { kind: 'availableModelsChanged', currentModel: 'model-a' },
    });
    expect(extNotification).not.toHaveBeenCalled();
    emit({
      kind: 'notice',
      notice: { kind: 'availableModelsChanged', currentModel: 'model-b' },
    });
    expect(extNotification).toHaveBeenCalledWith(
      CHILD_NOTIFICATIONS.modelUpdate,
      { v: 1, sessionId: ID, currentModelId: 'model-b' },
    );

    // Kernel-originated title changes (topic tool, plan auto-naming, resume
    // hydration) default to titleSource: 'auto' so they never overwrite manual
    // renames in BridgeClient.
    extNotification.mockClear();
    sessionUpdate.mockClear();
    coreEvents.emit(CoreEvent.SessionTitleChanged, {
      sessionId: ID,
      title: 'Auto Topic Title',
    });
    expect(extNotification).toHaveBeenCalledWith(
      CHILD_NOTIFICATIONS.titleUpdate,
      {
        v: 1,
        sessionId: ID,
        title: 'Auto Topic Title',
        titleSource: 'auto',
      },
    );
    expect(sessionUpdate).toHaveBeenCalledWith({
      sessionId: ID,
      update: {
        sessionUpdate: 'session_info_update',
        title: 'Auto Topic Title',
      },
    });
  });

  it('labels explicit /rename prompts as manual while keeping subsequent kernel titles auto', async () => {
    const { server, live, extNotification } = setup({
      parentCapability: 'secret',
    });
    live.add(ID);
    vi.spyOn(AcpServer.prototype, 'prompt').mockImplementation(async () => {
      coreEvents.emit(CoreEvent.SessionTitleChanged, {
        sessionId: ID,
        title: 'Explicit User Title',
      });
      return { stopReason: 'end_turn', userMessageId: 'u-rename' };
    });

    await server.prompt({
      sessionId: ID,
      prompt: [{ type: 'text', text: '/rename Explicit User Title' }],
    });
    expect(extNotification).toHaveBeenCalledWith(
      CHILD_NOTIFICATIONS.titleUpdate,
      {
        v: 1,
        sessionId: ID,
        title: 'Explicit User Title',
        titleSource: 'manual',
      },
    );

    // After /rename finishes, kernel-originated titles revert to 'auto'.
    extNotification.mockClear();
    coreEvents.emit(CoreEvent.SessionTitleChanged, {
      sessionId: ID,
      title: 'Background Topic Title',
    });
    expect(extNotification).toHaveBeenCalledWith(
      CHILD_NOTIFICATIONS.titleUpdate,
      {
        v: 1,
        sessionId: ID,
        title: 'Background Topic Title',
        titleSource: 'auto',
      },
    );
  });
});
