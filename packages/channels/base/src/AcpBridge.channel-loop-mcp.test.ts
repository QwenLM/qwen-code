/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { Client } from '@agentclientprotocol/sdk';
import { AcpBridge } from './AcpBridge.js';
import {
  CHANNEL_LOOP_UNAVAILABLE_NOTICE_PREFIX,
  CLIENT_MCP_MESSAGE_METHOD,
  SESSION_MCP_RUNTIME_ADD_METHOD,
  SESSION_MCP_RUNTIME_REMOVE_METHOD,
} from './ChannelLoopTools.js';

const child = vi.hoisted(() => {
  class MockEmitter {
    private listeners = new Map<string, Array<(...args: unknown[]) => void>>();
    on(eventName: string, listener: (...args: unknown[]) => void): this {
      const list = this.listeners.get(eventName) ?? [];
      list.push(listener);
      this.listeners.set(eventName, list);
      return this;
    }
    emit(eventName: string, ...args: unknown[]): boolean {
      const list = this.listeners.get(eventName) ?? [];
      for (const listener of list) listener(...args);
      return list.length > 0;
    }
  }
  class MockChild extends MockEmitter {
    stdout = {};
    stdin = {};
    stderr = new MockEmitter();
    killed = false;
    exitCode: number | null = null;
    kill = vi.fn(() => {
      this.killed = true;
      return true;
    });
  }
  return {
    instances: [] as MockChild[],
    connections: [] as Array<{
      client: Client;
      initialize: ReturnType<typeof vi.fn>;
      cancel: ReturnType<typeof vi.fn>;
    }>,
    spawn: vi.fn(() => {
      const instance = new MockChild();
      child.instances.push(instance);
      return instance;
    }),
  };
});

vi.mock('node:child_process', () => ({ spawn: child.spawn }));
vi.mock('node:stream', () => ({
  Readable: { toWeb: vi.fn(() => ({})) },
  Writable: { toWeb: vi.fn(() => ({})) },
}));
vi.mock('@agentclientprotocol/sdk', async (importOriginal) => ({
  RequestError: (
    await importOriginal<typeof import('@agentclientprotocol/sdk')>()
  ).RequestError,
  PROTOCOL_VERSION: 1,
  ndJsonStream: vi.fn(() => ({})),
  ClientSideConnection: vi
    .fn()
    .mockImplementation((createClient: () => Client) => {
      const connection = {
        client: createClient(),
        initialize: vi.fn().mockResolvedValue(undefined),
        cancel: vi.fn().mockResolvedValue(undefined),
      };
      child.connections.push(connection);
      return connection;
    }),
}));

type TestableAcpBridge = AcpBridge & {
  child: { killed: boolean; exitCode: number | null };
  connection: {
    extMethod: ReturnType<typeof vi.fn>;
    newSession?: ReturnType<typeof vi.fn>;
    loadSession?: ReturnType<typeof vi.fn>;
    unstable_resumeSession?: ReturnType<typeof vi.fn>;
    setSessionMode?: ReturnType<typeof vi.fn>;
    prompt?: ReturnType<typeof vi.fn>;
  };
  knownSessionIds: Set<string>;
  channelLoopMcpServer: unknown;
  channelLoopMcpBoundSessions: Set<string>;
  channelLoopMcpBindClaims: Map<string, object>;
  channelLoopMcpWarnedReasonBySession: Map<string, Set<string>>;
  pendingChannelLoopMcpNoticeBySession: Map<string, string>;
  channelLoopMcpBindings: Map<string, Promise<boolean>>;
  registerChannelLoopMcpServer(sessionId: string): Promise<boolean>;
};

describe('AcpBridge — channel_loop MCP bind & notices', () => {
  it('warns once per channel loop bind failure reason until a successful bind', async () => {
    const excluded = new Error(
      "server 'channel_loop' is in excludedMcpServers",
    );
    const extMethod = vi
      .fn()
      .mockRejectedValueOnce(excluded)
      .mockRejectedValueOnce(excluded)
      .mockRejectedValueOnce(new Error('runtime add timed out'))
      .mockRejectedValueOnce(excluded)
      .mockResolvedValueOnce({})
      .mockRejectedValueOnce(excluded);
    const newSession = vi.fn().mockResolvedValue({ sessionId: 's-1' });
    const prompt = vi.fn(async () => {
      await bridge.channelLoopMcpBindings.get('s-1');
      return { stopReason: 'end_turn' };
    });
    const bridge = new AcpBridge({
      cliEntryPath: '/tmp/qwen',
      cwd: '/tmp',
    }) as unknown as TestableAcpBridge;
    bridge.child = { killed: false, exitCode: null };
    bridge.connection = { extMethod, newSession, prompt };
    bridge.channelLoopMcpServer = {};
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const warningLines = () =>
      stderr.mock.calls
        .map(([chunk]) => String(chunk))
        .filter((line) => line.startsWith('[AcpBridge] Warning:'));

    try {
      await bridge.newSession('/tmp');
      expect(warningLines()).toEqual([
        expect.stringContaining(excluded.message),
      ]);

      await bridge.prompt('s-1', 'first');
      expect(extMethod).toHaveBeenCalledTimes(2);
      expect(warningLines()).toHaveLength(1);

      await bridge.prompt('s-1', 'second');
      expect(extMethod).toHaveBeenCalledTimes(3);
      expect(warningLines()).toHaveLength(2);
      expect(warningLines().at(-1)).toContain('runtime add timed out');

      await bridge.prompt('s-1', 'third');
      expect(extMethod).toHaveBeenCalledTimes(4);
      expect(warningLines()).toHaveLength(2);

      await bridge.prompt('s-1', 'bind succeeds');
      expect(bridge.channelLoopMcpBoundSessions.has('s-1')).toBe(true);
      expect(extMethod).toHaveBeenCalledTimes(5);
      expect(warningLines()).toHaveLength(2);

      // Simulate losing the binding while the same session remains open.
      expect(bridge.channelLoopMcpBoundSessions.delete('s-1')).toBe(true);
      await bridge.prompt('s-1', 'bind fails again');
      expect(extMethod).toHaveBeenCalledTimes(6);
      expect(warningLines()).toHaveLength(3);
      expect(warningLines().at(-1)).toContain(excluded.message);
    } finally {
      stderr.mockRestore();
    }
  });

  it.each(['child exit', 'stop'])(
    'warns again for a reused session ID after %s',
    async (shutdown) => {
      vi.useFakeTimers();
      const bridge = new AcpBridge({
        cliEntryPath: '/tmp/qwen',
        cwd: '/tmp',
      }) as unknown as TestableAcpBridge;
      bridge.channelLoopMcpServer = {};
      const extMethod = vi
        .fn()
        .mockRejectedValue(new Error('runtime add failed'));
      const newSession = vi
        .fn()
        .mockResolvedValueOnce({ sessionId: 's-failed' })
        .mockResolvedValueOnce({ sessionId: 's-1' })
        .mockResolvedValueOnce({ sessionId: 's-1' })
        .mockResolvedValue({ sessionId: 's-failed' });
      const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
      const warningLines = () =>
        stderr.mock.calls
          .map(([chunk]) => String(chunk))
          .filter((line) => line.startsWith('[AcpBridge] Warning:'));
      const start = async () => {
        const starting = bridge.start();
        await vi.advanceTimersByTimeAsync(1000);
        await starting;
        Object.assign(child.connections.at(-1)!, { extMethod, newSession });
      };

      try {
        await start();
        await expect(bridge.newSession('/tmp')).resolves.toBe('s-failed');
        expect(warningLines()).toEqual([
          expect.stringMatching(/s-failed.*runtime add failed/),
        ]);
        expect(bridge.channelLoopMcpWarnedReasonBySession.has('s-failed')).toBe(
          true,
        );

        expect(
          bridge.pendingChannelLoopMcpNoticeBySession.has('s-failed'),
        ).toBe(true);

        extMethod.mockResolvedValueOnce({});
        await expect(bridge.newSession('/tmp')).resolves.toBe('s-1');
        expect(bridge.channelLoopMcpBoundSessions.has('s-1')).toBe(true);

        if (shutdown === 'child exit') {
          child.instances.at(-1)!.emit('exit', 1, null);
        } else {
          bridge.stop();
        }
        expect(bridge.channelLoopMcpBoundSessions.size).toBe(0);
        expect(bridge.channelLoopMcpWarnedReasonBySession.size).toBe(0);

        expect(bridge.pendingChannelLoopMcpNoticeBySession.size).toBe(0);

        await start();
        extMethod.mockResolvedValueOnce({});
        await expect(bridge.newSession('/tmp')).resolves.toBe('s-1');
        expect(
          extMethod.mock.calls.filter(
            ([method, params]) =>
              method === SESSION_MCP_RUNTIME_ADD_METHOD &&
              params.sessionId === 's-1',
          ),
        ).toHaveLength(2);
        expect(bridge.channelLoopMcpBoundSessions.has('s-1')).toBe(true);
        await expect(bridge.newSession('/tmp')).resolves.toBe('s-failed');
        expect(warningLines()).toEqual([
          expect.stringMatching(/s-failed.*runtime add failed/),
          expect.stringMatching(/s-failed.*runtime add failed/),
        ]);
      } finally {
        bridge.stop();
        stderr.mockRestore();
        vi.useRealTimers();
      }
    },
  );

  it.each([
    { scenario: 'another session', secondSession: 's-2' },
    { scenario: 'a discarded session ID', secondSession: 's-1' },
  ])(
    'warns again for the same failure on $scenario',
    async ({ secondSession }) => {
      const error = new Error('runtime add failed');
      const extMethod = vi.fn().mockRejectedValue(error);
      const newSession = vi
        .fn()
        .mockResolvedValueOnce({ sessionId: 's-1' })
        .mockResolvedValueOnce({ sessionId: secondSession });
      const bridge = new AcpBridge({
        cliEntryPath: '/tmp/qwen',
        cwd: '/tmp',
      }) as unknown as TestableAcpBridge;
      bridge.child = { killed: false, exitCode: null };
      bridge.connection = { extMethod, newSession };
      bridge.channelLoopMcpServer = {};
      const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
      const warningLines = () =>
        stderr.mock.calls
          .map(([chunk]) => String(chunk))
          .filter((line) => line.startsWith('[AcpBridge] Warning:'));

      try {
        await bridge.newSession('/tmp');
        expect(warningLines()).toEqual([
          expect.stringMatching(/s-1.*runtime add failed/),
        ]);

        await expect(bridge.registerChannelLoopMcpServer('s-1')).resolves.toBe(
          false,
        );
        expect(warningLines()).toHaveLength(1);

        if (secondSession === 's-1') {
          extMethod.mockResolvedValueOnce({});
          await bridge.discardSession('s-1');
          expect(extMethod).toHaveBeenLastCalledWith(
            'qwen/control/session/close',
            { sessionId: 's-1' },
          );
        }
        await bridge.newSession('/tmp');
        expect(warningLines()).toEqual([
          expect.stringMatching(/s-1.*runtime add failed/),
          expect.stringContaining(`session ${secondSession}`),
        ]);
        expect(warningLines()[1]).toContain(error.message);
      } finally {
        stderr.mockRestore();
      }
    },
  );

  it.each([
    { label: 'stale failed bind', outcome: 'failure' },
    { label: 'stale conflicting bind', outcome: 'conflict' },
    { label: 'stale successful bind', outcome: 'success' },
  ])('preserves the current bind state after a $label', async ({ outcome }) => {
    const pending: Array<{
      resolve: (value: unknown) => void;
      reject: (error: unknown) => void;
    }> = [];
    let addCalls = 0;
    const extMethod = vi.fn((method: string) => {
      if (method !== SESSION_MCP_RUNTIME_ADD_METHOD) {
        return Promise.resolve({});
      }
      addCalls += 1;
      if (addCalls === 1) {
        return new Promise((resolve, reject) =>
          pending.push({ resolve, reject }),
        );
      }
      return outcome === 'success'
        ? Promise.reject(new Error('current failure'))
        : Promise.resolve({});
    });
    const newSession = vi.fn().mockResolvedValue({ sessionId: 's-1' });
    const bridge = new AcpBridge({
      cliEntryPath: '/tmp/qwen',
      cwd: '/tmp',
    }) as unknown as TestableAcpBridge;
    bridge.child = { killed: false, exitCode: null };
    bridge.connection = { extMethod, newSession };
    bridge.channelLoopMcpServer = {};

    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const warnings = () =>
      stderr.mock.calls.filter(([line]) =>
        String(line).startsWith('[AcpBridge] Warning:'),
      );
    try {
      const firstSession = bridge.newSession('/tmp');
      await vi.waitFor(() => expect(addCalls).toBe(1));

      await bridge.discardSession('s-1');
      await expect(bridge.newSession('/tmp')).resolves.toBe('s-1');
      const currentBound = outcome !== 'success';
      expect(bridge.channelLoopMcpBoundSessions.has('s-1')).toBe(currentBound);
      const currentReasons = [
        ...(bridge.channelLoopMcpWarnedReasonBySession.get('s-1') ?? []),
      ];
      const currentNotice =
        bridge.pendingChannelLoopMcpNoticeBySession.get('s-1');
      if (!currentBound) {
        expect(currentReasons).toEqual([
          expect.stringContaining('current failure'),
        ]);
        expect(currentNotice).toContain('current failure');
      }
      stderr.mockClear();
      extMethod.mockClear();

      if (outcome === 'conflict')
        pending[0]!.resolve({ toolCount: 0, shadowedSettings: true });
      else if (outcome === 'success')
        pending[0]!.resolve({ replaced: false, toolCount: 3 });
      else pending[0]!.reject(new Error('connection closed'));
      await expect(firstSession).resolves.toBe('s-1');
      expect(extMethod).not.toHaveBeenCalled();
      expect(warnings()).toHaveLength(0);
      expect(bridge.channelLoopMcpBoundSessions.has('s-1')).toBe(currentBound);
      expect([
        ...(bridge.channelLoopMcpWarnedReasonBySession.get('s-1') ?? []),
      ]).toEqual(currentReasons);
      expect(bridge.pendingChannelLoopMcpNoticeBySession.get('s-1')).toBe(
        currentNotice,
      );

      extMethod.mockRejectedValueOnce(new Error('owning failure'));
      await expect(bridge.registerChannelLoopMcpServer('s-2')).resolves.toBe(
        false,
      );
      expect(warnings()).toEqual([[expect.stringContaining('owning failure')]]);
    } finally {
      stderr.mockRestore();
    }
  });

  it.each([
    'inactive settings',
    'MCP reload',
    'rollback pending',
    'live settings on reload',
    'reload during successful rollback',
    'reload during failed rollback',
  ])('keeps the right channel loop binding after %s', async (scenario) => {
    vi.useFakeTimers();
    const bridge = new AcpBridge({ cliEntryPath: '/tmp/qwen', cwd: '/tmp' });
    const notice = vi.fn();
    bridge.on('turnNotice', notice);
    bridge.registerChannelLoopToolHandler({
      create: vi.fn(),
      list: vi.fn(),
      cancel: vi.fn(),
    });
    const extMethod = vi.fn().mockResolvedValue({
      shadowedSettings: true,
      shadowedLiveSettings: false,
    });
    if (scenario === 'MCP reload' || scenario === 'rollback pending') {
      extMethod.mockResolvedValueOnce({
        shadowedSettings: true,
        shadowedLiveSettings: true,
      });
      if (scenario === 'rollback pending')
        extMethod.mockRejectedValueOnce(new Error('rollback failed'));
      else extMethod.mockResolvedValueOnce({ removed: true });
    }
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    try {
      const start = bridge.start();
      await vi.advanceTimersByTimeAsync(1000);
      await start;
      const connection = child.connections.at(-1)!;
      Object.assign(connection, {
        extMethod,
        newSession: async () => ({ sessionId: 's-1' }),
        prompt: async () => {
          bridge.emit('textChunk', 's-1', 'Model text');
          return { stopReason: 'end_turn' };
        },
      });
      await bridge.newSession('/tmp');
      const client = connection.client;
      const reload = 'qwen/notify/session/mcp-changed';
      const methods = () => extMethod.mock.calls.map(([method]) => method);
      await client.extNotification!(reload, { sessionId: 'unknown' });
      await client.extNotification!('other', { sessionId: 's-1' });
      await client.extNotification!(
        reload,
        null as unknown as Record<string, unknown>,
      );
      expect(methods()).toEqual(
        scenario === 'MCP reload' || scenario === 'rollback pending'
          ? [SESSION_MCP_RUNTIME_ADD_METHOD, SESSION_MCP_RUNTIME_REMOVE_METHOD]
          : [SESSION_MCP_RUNTIME_ADD_METHOD],
      );
      const duringRollback = scenario.startsWith('reload during');
      const removal = Promise.withResolvers<object>();
      if (scenario === 'live settings on reload' || duringRollback) {
        extMethod
          .mockResolvedValueOnce({
            shadowedSettings: true,
            shadowedLiveSettings: true,
          })
          .mockReturnValueOnce(removal.promise);
        await client.extNotification!(reload, { sessionId: 's-1' });
        await vi.advanceTimersByTimeAsync(0);
        expect(methods()).toEqual([
          SESSION_MCP_RUNTIME_ADD_METHOD,
          SESSION_MCP_RUNTIME_ADD_METHOD,
          SESSION_MCP_RUNTIME_REMOVE_METHOD,
        ]);
      }
      if (scenario === 'live settings on reload') {
        removal.resolve({ removed: true });
        await vi.advanceTimersByTimeAsync(0);
        const conflict = 'conflicts with a configured MCP server';
        expect(stderr).toHaveBeenCalledWith(expect.stringContaining(conflict));
        await expect(bridge.prompt('s-1', 'hello')).resolves.toContain(
          conflict,
        );
        expect(notice).toHaveBeenCalledExactlyOnceWith(
          's-1',
          expect.stringContaining(conflict),
        );
        notice.mockClear();
      }
      stderr.mockClear();
      const beforeReload = methods();
      await client.extNotification!(reload, { sessionId: 's-1' });
      await vi.advanceTimersByTimeAsync(0);
      if (duringRollback) {
        expect(methods()).toEqual(beforeReload);
        if (scenario === 'reload during failed rollback') {
          const error = new Error('remove refused');
          removal.reject(error);
          await vi.advanceTimersByTimeAsync(0);
          expect(methods()).toEqual(beforeReload);
          expect(stderr).toHaveBeenCalledWith(
            expect.stringContaining(error.message),
          );
          extMethod.mockRejectedValueOnce(error);
          await expect(bridge.prompt('s-1', 'hello')).resolves.toContain(
            error.message,
          );
          expect(notice).toHaveBeenCalledExactlyOnceWith(
            's-1',
            expect.stringContaining(error.message),
          );
          expect(stderr).toHaveBeenCalledOnce();
          return;
        }
        removal.resolve({ removed: true });
        await vi.advanceTimersByTimeAsync(0);
        expect(stderr).toHaveBeenCalledExactlyOnceWith(
          expect.stringContaining('conflicts with a configured MCP server'),
        );
        stderr.mockClear();
      }
      if (scenario === 'rollback pending') {
        expect(extMethod).toHaveBeenCalledTimes(2);
        return;
      }
      expect(methods()).toEqual([
        ...beforeReload,
        SESSION_MCP_RUNTIME_ADD_METHOD,
      ]);
      expect(stderr).not.toHaveBeenCalled();
      await expect(
        client.extMethod!(CLIENT_MCP_MESSAGE_METHOD, {
          sessionId: 's-1',
          server: 'channel_loop',
          payload: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
        }),
      ).resolves.toMatchObject({
        payload: {
          result: {
            tools: expect.arrayContaining([
              expect.objectContaining({ name: 'channel_loop_list' }),
            ]),
          },
        },
      });
      await expect(bridge.prompt('s-1', 'hello')).resolves.toBe('Model text');
      expect(notice).not.toHaveBeenCalled();
    } finally {
      stderr.mockRestore();
      bridge.stop();
      vi.useRealTimers();
    }
  });

  it.each(['keep', 'discard', 'reopen'])(
    'queues MCP reload during a bind (%s session)',
    async (action) => {
      vi.useFakeTimers();
      const bridge = new AcpBridge({ cliEntryPath: '/tmp/qwen', cwd: '/tmp' });
      bridge.registerChannelLoopToolHandler({
        create: vi.fn(),
        list: vi.fn(),
        cancel: vi.fn(),
      });
      const pending = Promise.withResolvers<object>();
      const extMethod = vi
        .fn()
        .mockReturnValueOnce(pending.promise)
        .mockResolvedValue({});
      try {
        const start = bridge.start();
        await vi.advanceTimersByTimeAsync(1000);
        await start;
        const connection = child.connections.at(-1)!;
        Object.assign(connection, {
          extMethod,
          newSession: async () => ({ sessionId: 's-1' }),
        });
        const reload = 'qwen/notify/session/mcp-changed';
        const opening = bridge.newSession('/tmp');
        await vi.advanceTimersByTimeAsync(0);
        const adds = () =>
          extMethod.mock.calls.filter(
            ([method]) => method === SESSION_MCP_RUNTIME_ADD_METHOD,
          );
        expect(adds()).toHaveLength(1);
        await connection.client.extNotification!(reload, { sessionId: 's-1' });
        await vi.advanceTimersByTimeAsync(0);
        expect(adds()).toHaveLength(1);
        if (action !== 'keep') await bridge.discardSession('s-1');
        if (action === 'reopen') await bridge.newSession('/tmp');
        expect(adds()).toHaveLength(action === 'reopen' ? 2 : 1);
        pending.resolve({});
        await opening;
        await vi.advanceTimersByTimeAsync(0);
        expect(adds()).toHaveLength(action === 'discard' ? 1 : 2);
      } finally {
        bridge.stop();
        vi.useRealTimers();
      }
    },
  );

  it('rolls back an owning channel loop bind that conflicts with settings', async () => {
    const extMethod = vi
      .fn()
      .mockResolvedValueOnce({ toolCount: 0, shadowedSettings: true })
      .mockResolvedValueOnce({});
    const bridge = new AcpBridge({
      cliEntryPath: '/tmp/qwen',
      cwd: '/tmp',
    }) as unknown as TestableAcpBridge;
    bridge.connection = { extMethod };
    bridge.channelLoopMcpServer = {};
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    try {
      await expect(bridge.registerChannelLoopMcpServer('s-1')).resolves.toBe(
        false,
      );
      expect(extMethod).toHaveBeenLastCalledWith(
        SESSION_MCP_RUNTIME_REMOVE_METHOD,
        {
          sessionId: 's-1',
          name: 'channel_loop',
          originatorClientId: 'channel',
          firstParty: true,
        },
      );
      expect(
        stderr.mock.calls.filter(([line]) =>
          String(line).startsWith('[AcpBridge] Warning:'),
        ),
      ).toEqual([
        [expect.stringContaining('conflicts with a configured MCP server')],
      ]);
      bridge.knownSessionIds.add('s-1');
      for (let i = 0; i < 2; i++) {
        bridge.registerChannelLoopToolHandler({
          create: vi.fn(),
          list: vi.fn(),
          cancel: vi.fn(),
        });
        await bridge.channelLoopMcpBindings.get('s-1');
      }
      expect(extMethod.mock.calls.map(([method]) => method)).toEqual([
        SESSION_MCP_RUNTIME_ADD_METHOD,
        SESSION_MCP_RUNTIME_REMOVE_METHOD,
      ]);
      expect(bridge.channelLoopMcpBoundSessions.size).toBe(0);
    } finally {
      stderr.mockRestore();
    }
  });

  it.each(['register', 'prompt', 'close'])(
    'retries a failed channel loop rollback on %s',
    async (action) => {
      const extMethod = vi
        .fn()
        .mockResolvedValue({})
        .mockResolvedValueOnce({ shadowedSettings: true })
        .mockRejectedValueOnce(new Error('rollback unavailable'));
      const bridge = new AcpBridge({
        cliEntryPath: '/tmp/qwen',
        cwd: '/tmp',
      }) as unknown as TestableAcpBridge;
      bridge.child = { killed: false, exitCode: null };
      bridge.connection = {
        extMethod,
        newSession: vi.fn().mockResolvedValue({ sessionId: 's-1' }),
        prompt: vi.fn(async () => {
          await bridge.channelLoopMcpBindings.get('s-1');
          return { stopReason: 'end_turn' };
        }),
      };
      bridge.channelLoopMcpServer = {};
      const notice = vi.fn();
      bridge.on('turnNotice', notice);
      const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
      const expectedWarning =
        'Warning: Channel loop tools are unavailable for this session (failed: conflicts with a configured MCP server (rollback failed): rollback unavailable).';
      try {
        await bridge.newSession('/tmp');
        expect(bridge.pendingChannelLoopMcpNoticeBySession.get('s-1')).toBe(
          expectedWarning,
        );
        expect(stderr).toHaveBeenCalledWith(
          expect.stringContaining('rollback unavailable'),
        );

        if (action === 'register') {
          bridge.registerChannelLoopToolHandler({
            create: vi.fn(),
            list: vi.fn(),
            cancel: vi.fn(),
          });
        } else if (action === 'prompt') {
          extMethod.mockRejectedValueOnce(new Error('rollback unavailable'));
          await expect(bridge.prompt('s-1', 'hello')).resolves.toBe(
            expectedWarning,
          );
          extMethod.mockRejectedValueOnce(new Error('rollback unavailable'));
          await expect(bridge.prompt('s-1', 'again')).resolves.toBe('');
          const removalFailures = () =>
            stderr.mock.calls.filter(([line]) =>
              String(line).includes('rollback '),
            );
          expect(removalFailures()).toEqual([
            [expect.stringContaining('rollback unavailable')],
          ]);
          expect(notice).toHaveBeenCalledExactlyOnceWith(
            's-1',
            expectedWarning,
          );
          extMethod.mockRejectedValueOnce(new Error('rollback timed out'));
          const timeoutWarning = expectedWarning.replace(
            'rollback unavailable',
            'rollback timed out',
          );
          await expect(bridge.prompt('s-1', 'retry')).resolves.toBe(
            timeoutWarning,
          );
          expect(removalFailures()).toEqual([
            [expect.stringContaining('rollback unavailable')],
            [expect.stringContaining('rollback timed out')],
          ]);
          expect(notice.mock.calls).toEqual([
            ['s-1', expectedWarning],
            ['s-1', timeoutWarning],
          ]);
          await bridge.prompt('s-1', 'finish rollback');
        } else {
          await bridge.discardSession('s-1');
        }
        await bridge.channelLoopMcpBindings.get('s-1');

        const methods = extMethod.mock.calls.map(([method]) => method);
        expect(
          methods.filter((method) => method === SESSION_MCP_RUNTIME_ADD_METHOD),
        ).toHaveLength(1);
        expect(
          methods.filter(
            (method) => method === SESSION_MCP_RUNTIME_REMOVE_METHOD,
          ),
        ).toHaveLength(action === 'prompt' ? 5 : 2);
        expect(bridge.channelLoopMcpBoundSessions.has('s-1')).toBe(false);
      } finally {
        stderr.mockRestore();
      }
    },
  );

  it.each([false, true])(
    'keeps a terminal bind conflict notice scoped to its session (second session: %s)',
    async (secondSession) => {
      const bridge = new AcpBridge({
        cliEntryPath: '/tmp/qwen',
        cwd: '/tmp',
      }) as unknown as TestableAcpBridge;
      const extMethod = vi.fn(
        async (method: string, params: { sessionId: string }) =>
          method === SESSION_MCP_RUNTIME_ADD_METHOD &&
          params.sessionId === 's-1'
            ? { shadowedSettings: true }
            : {},
      );
      bridge.child = { killed: false, exitCode: null };
      bridge.connection = {
        extMethod,
        newSession: vi
          .fn()
          .mockResolvedValueOnce({ sessionId: 's-1' })
          .mockResolvedValueOnce({ sessionId: 's-2' }),
        prompt: vi.fn(async ({ sessionId }: { sessionId: string }) => {
          await bridge.channelLoopMcpBindings.get(sessionId);
          bridge.emit('textChunk', sessionId, 'Model text');
          return { stopReason: 'end_turn' };
        }),
      };
      bridge.channelLoopMcpServer = {};
      const notice = vi.fn();
      bridge.on('turnNotice', notice);

      await bridge.newSession('/tmp');
      if (secondSession) {
        await bridge.newSession('/tmp');
        await expect(bridge.prompt('s-2', 'hello')).resolves.toBe('Model text');
        expect(notice).not.toHaveBeenCalled();
      }
      const warning =
        'Warning: Channel loop tools are unavailable for this session (skipped: conflicts with a configured MCP server).';
      await expect(bridge.prompt('s-1', 'hello')).resolves.toBe(
        `${warning}\n\nModel text`,
      );
      await expect(bridge.prompt('s-1', 'again')).resolves.toBe('Model text');
      expect(notice.mock.calls).toEqual([['s-1', warning]]);
      expect(
        extMethod.mock.calls
          .filter(([, params]) => params.sessionId === 's-1')
          .map(([method]) => method),
      ).toEqual([
        SESSION_MCP_RUNTIME_ADD_METHOD,
        SESSION_MCP_RUNTIME_REMOVE_METHOD,
      ]);
    },
  );

  it.each([
    'deliver',
    'plain RPC error',
    'defer',
    'cancelled',
    'retrying',
    'recover',
    'discard',
  ] as const)('handles a pending bind turn notice: %s', async (scenario) => {
    const sessionId = 's-1';
    const bridge = new AcpBridge({
      cliEntryPath: '/tmp/qwen',
      cwd: '/tmp',
    }) as unknown as TestableAcpBridge;
    const reason =
      scenario === 'plain RPC error' ? 'excluded by policy' : 'excluded';
    const extMethod = vi
      .fn()
      .mockRejectedValue(
        scenario === 'plain RPC error'
          ? { code: -32099, message: reason }
          : new Error(reason),
      );
    const prompt = vi.fn(async () => {
      await bridge.channelLoopMcpBindings.get(sessionId);
      bridge.emit('textChunk', sessionId, 'Model text');
      return { stopReason: 'end_turn' };
    });
    bridge.child = { killed: false, exitCode: null };
    bridge.connection = {
      extMethod,
      prompt,
      newSession: vi.fn().mockResolvedValue({ sessionId }),
    };
    bridge.channelLoopMcpServer = {};
    const notice = vi.fn();
    bridge.on('turnNotice', notice);
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    try {
      await bridge.newSession('/tmp');
      if (scenario === 'plain RPC error') {
        expect(stderr).toHaveBeenCalledExactlyOnceWith(
          expect.stringContaining(reason),
        );
        expect(stderr.mock.calls[0]?.[0]).not.toContain('"code"');
      }
      if (scenario === 'recover' || scenario === 'discard') {
        extMethod.mockResolvedValue({});
        if (scenario === 'recover') {
          await expect(
            bridge.registerChannelLoopMcpServer(sessionId),
          ).resolves.toBe(true);
          bridge.channelLoopMcpBoundSessions.delete(sessionId);
        } else {
          await bridge.discardSession(sessionId);
        }
        bridge.channelLoopMcpServer = undefined;
        await expect(bridge.prompt(sessionId, 'hello')).resolves.toBe(
          'Model text',
        );
        expect(notice).not.toHaveBeenCalled();
        return;
      }
      if (scenario === 'cancelled') {
        prompt.mockImplementationOnce(async () => {
          await bridge.channelLoopMcpBindings.get(sessionId);
          return { stopReason: 'cancelled' };
        });
        await expect(bridge.prompt(sessionId, 'cancel me')).resolves.toBe('');
        expect(notice).not.toHaveBeenCalled();
      }
      if (scenario === 'defer') {
        prompt.mockImplementationOnce(async () => {
          await bridge.channelLoopMcpBindings.get(sessionId);
          bridge.emit('turnNotice', sessionId, 'Existing notice');
          bridge.emit('textChunk', sessionId, 'Model text');
          return { stopReason: 'end_turn' };
        });
        await expect(bridge.prompt(sessionId, 'hello')).resolves.toBe(
          'Existing notice\n\nModel text',
        );
        expect(notice.mock.calls).toEqual([[sessionId, 'Existing notice']]);
        notice.mockClear();
      }
      if (scenario === 'retrying') {
        let rejectRetry!: (error: Error) => void;
        extMethod.mockReturnValueOnce(
          new Promise<never>((_resolve, reject) => {
            rejectRetry = reject;
          }),
        );
        prompt.mockImplementationOnce(async () => {
          bridge.emit('textChunk', sessionId, 'Model text');
          return { stopReason: 'end_turn' };
        });
        await expect(bridge.prompt(sessionId, 'hello')).resolves.toBe(
          'Model text',
        );
        expect(notice).not.toHaveBeenCalled();
        const binding = bridge.channelLoopMcpBindings.get(sessionId);
        rejectRetry(new Error('excluded'));
        await expect(binding).resolves.toBe(false);
      }
      const warning = `Warning: Channel loop tools are unavailable for this session (failed: ${reason}).`;
      await expect(bridge.prompt(sessionId, 'hello')).resolves.toBe(
        warning + '\n\nModel text',
      );
      expect(notice.mock.calls).toEqual([[sessionId, warning]]);
      await expect(bridge.prompt(sessionId, 'hello')).resolves.toBe(
        'Model text',
      );
      expect(notice).toHaveBeenCalledOnce();
    } finally {
      stderr.mockRestore();
    }
  });

  it('re-arms channel loop bind warnings on loadSession', async () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const extMethod = vi
      .fn()
      .mockResolvedValue({ skipped: true, reason: 'budget_warning_only' });
    const bridge = new AcpBridge({
      cliEntryPath: '/tmp/qwen',
      cwd: '/tmp',
    }) as unknown as TestableAcpBridge;
    bridge.child = { killed: false, exitCode: null };
    bridge.connection = {
      extMethod,
      unstable_resumeSession: vi.fn().mockResolvedValue({}),
    };
    bridge.channelLoopMcpServer = {};
    try {
      await bridge.registerChannelLoopMcpServer('s-1');
      await bridge.loadSession('s-1', '/tmp');
      expect(
        stderr.mock.calls.filter(([message]) =>
          String(message).includes('budget_warning_only'),
        ),
      ).toHaveLength(2);
    } finally {
      stderr.mockRestore();
    }
  });

  it.each(['skipped', 'failed'])(
    'sanitizes %s session binding reasons',
    async (outcome) => {
      const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
      const reason = 'budget\n\u001b[31mforged';
      const extMethod =
        outcome === 'skipped'
          ? vi.fn().mockResolvedValue({ skipped: true, reason })
          : vi.fn().mockRejectedValue(new Error(reason + 'x'.repeat(600)));
      const bridge = new AcpBridge({
        cliEntryPath: '/tmp/qwen',
        cwd: '/tmp',
      }) as unknown as TestableAcpBridge;
      bridge.child = { killed: false, exitCode: null };
      bridge.connection = {
        extMethod,
        prompt: vi.fn(async () => {
          bridge.emit('textChunk', 's-1', 'Model text');
          return { stopReason: 'end_turn' };
        }),
      };
      const notice = vi.fn();
      bridge.on('turnNotice', notice);
      bridge.channelLoopMcpServer = {};

      try {
        await bridge.registerChannelLoopMcpServer('s-1');
        const reply = await bridge.prompt('s-1', 'hello');
        expect(notice).toHaveBeenCalledExactlyOnceWith(
          's-1',
          expect.any(String),
        );
        for (const text of [reply, notice.mock.calls[0]![1]]) {
          expect(text.startsWith(CHANNEL_LOOP_UNAVAILABLE_NOTICE_PREFIX)).toBe(
            true,
          );
          expect(text).toContain('budget\\n');
          expect(text).not.toContain('\u001b');
        }
        expect(stderr).toHaveBeenCalledOnce();
        const output = stderr.mock.calls.flat().join('');
        const prefix =
          '[AcpBridge] Warning: Channel loop MCP server binding for session s-1 ';
        expect(output.startsWith(prefix + outcome + ': budget\\n')).toBe(true);
        expect(
          Array.from(output.trimEnd().slice(prefix.length)).length,
        ).toBeLessThanOrEqual(512);
        expect(output).not.toContain('budget\n');
        expect(output.trimEnd()).not.toContain('\n');
        expect(output).not.toContain('\u001b');
      } finally {
        stderr.mockRestore();
      }
    },
  );

  it('formats plain JSON-RPC errors into distinct bind warnings', async () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const extMethod = vi
      .fn()
      .mockRejectedValueOnce({ code: -32099, message: 'excluded' })
      .mockRejectedValueOnce({ code: -32603, message: 'internal' });
    const bridge = new AcpBridge({
      cliEntryPath: '/tmp/qwen',
      cwd: '/tmp',
    }) as unknown as TestableAcpBridge;
    bridge.connection = { extMethod };
    bridge.channelLoopMcpServer = {};

    try {
      await bridge.registerChannelLoopMcpServer('s-1');
      await bridge.registerChannelLoopMcpServer('s-1');

      const output = stderr.mock.calls.flat().join('');
      expect(stderr).toHaveBeenCalledTimes(2);
      expect(output).toContain('excluded');
      expect(output).toContain('internal');
      expect(output).not.toContain('[object Object]');
    } finally {
      stderr.mockRestore();
    }
  });
});
