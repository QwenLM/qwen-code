/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { NewSessionRequest } from '@agentclientprotocol/sdk';
import { AcpServer, type AcpServerParams } from '@qwen-code/cli/acp';
import { getSessionTranscriptPath, Storage } from '@qwen-code/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { QwenAcpServer, type QwenAcpServerOptions } from './qwen-acp-server.js';

const ID = '11111111-1111-4111-8111-11111111111a';
const CLOSE = 'qwen/control/session/close';
const PING = 'qwen/status/channel/ping';
const CAPABILITY = 'qwen-code/private-parent-capability';
const LIVENESS = 'qwen.daemon.channelLiveness';
const GUARD_READY = 'qwen-code/external-tool-guard-ready';

function setup(options: Partial<QwenAcpServerOptions> = {}) {
  const live = new Set<string>();
  const persistSessionCheckpoint = vi.fn(async () => {});
  const manager = {
    provideHost: vi.fn(),
    subscribe: vi.fn(),
    isLive: (id: string) => live.has(id),
    requireSession: () => ({ persistSessionCheckpoint }),
    close: vi.fn(async (id: string) => void live.delete(id)),
  };
  const server = new QwenAcpServer(
    {
      argv: {},
      connection: {},
      manager,
      managerReady: Promise.resolve(),
    } as unknown as AcpServerParams,
    { parentCapability: undefined, toolGuardInstalled: false, ...options },
  );
  return { server, live, manager, persistSessionCheckpoint };
}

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

afterEach(() => vi.restoreAllMocks());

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
      [LIVENESS]: { v: 1 },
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

  it('refuses conditional closes it cannot answer', async () => {
    const { server, live, manager } = setup();
    live.add(ID);
    expect(
      await server.extMethod(CLOSE, { sessionId: ID, onlyIfUnheld: true }),
    ).toEqual({ sessionId: ID, closed: false, holds: [] });
    expect(await server.extMethod(CLOSE, retirement)).toEqual({
      sessionId: ID,
      closed: false,
      holds: [],
      retirementUnavailable: true,
      retirementOperationId: operationId,
    });
    expect(manager.close).not.toHaveBeenCalled();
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
    };

    new QwenAcpServer(
      {
        argv: {},
        connection: { extNotification },
        manager,
        managerReady: Promise.resolve(),
      } as unknown as AcpServerParams,
      { parentCapability: 'secret', toolGuardInstalled: false },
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
    };

    new QwenAcpServer(
      {
        argv: {},
        connection: { extNotification: vi.fn(async () => {}) },
        manager,
        managerReady: Promise.resolve(),
      } as unknown as AcpServerParams,
      { parentCapability: 'secret', toolGuardInstalled: false },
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
