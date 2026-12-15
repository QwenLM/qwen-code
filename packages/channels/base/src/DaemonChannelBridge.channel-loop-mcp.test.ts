/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  DaemonChannelBridge,
  type DaemonChannelEvent,
  type DaemonChannelLoopMcpHost,
  type DaemonChannelSessionClient,
} from './DaemonChannelBridge.js';
import { CHANNEL_LOOP_UNAVAILABLE_NOTICE_PREFIX } from './ChannelLoopTools.js';

class EventQueue implements AsyncGenerator<DaemonChannelEvent> {
  private events: DaemonChannelEvent[] = [];
  private waiters: Array<{
    resolve: (value: IteratorResult<DaemonChannelEvent>) => void;
    reject: (error: unknown) => void;
  }> = [];
  private closed = false;
  private failure: unknown;

  async next(): Promise<IteratorResult<DaemonChannelEvent>> {
    if (this.failure) throw this.failure;
    const event = this.events.shift();
    if (event) return { done: false, value: event };
    if (this.closed) return { done: true, value: undefined };
    return await new Promise((resolve, reject) => {
      this.waiters.push({ resolve, reject });
    });
  }

  async return(): Promise<IteratorResult<DaemonChannelEvent>> {
    this.close();
    return { done: true, value: undefined };
  }

  async throw(error?: unknown): Promise<IteratorResult<DaemonChannelEvent>> {
    this.close();
    throw error;
  }

  [Symbol.asyncIterator](): AsyncGenerator<DaemonChannelEvent> {
    return this;
  }

  push(event: DaemonChannelEvent): void {
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter.resolve({ done: false, value: event });
      return;
    }
    this.events.push(event);
  }

  close(): void {
    this.closed = true;
    for (const waiter of this.waiters.splice(0)) {
      waiter.resolve({ done: true, value: undefined });
    }
  }
}

interface FakeSession extends DaemonChannelSessionClient {
  prompt: ReturnType<typeof vi.fn>;
  btw: ReturnType<typeof vi.fn>;
  uploadAttachment: ReturnType<typeof vi.fn>;
  removeAttachment: ReturnType<typeof vi.fn>;
  events: ReturnType<typeof vi.fn>;
  cancel: ReturnType<typeof vi.fn>;
  setModel: ReturnType<typeof vi.fn>;
  respondToPermission: ReturnType<typeof vi.fn>;
  respondToSessionPermission: ReturnType<typeof vi.fn>;
}

function createFakeSession(
  events: EventQueue,
  sessionId = 'session-1',
): FakeSession {
  return {
    sessionId,
    workspaceCwd: '/repo',
    lastEventId: undefined,
    prompt: vi.fn().mockImplementation(async () => ({})),
    btw: vi.fn().mockResolvedValue({ sessionId, answer: 'side answer' }),
    uploadAttachment: vi.fn(),
    removeAttachment: vi.fn().mockResolvedValue(true),
    events: vi.fn((opts?: { signal?: AbortSignal }) => {
      opts?.signal?.addEventListener('abort', () => events.close(), {
        once: true,
      });
      return events;
    }),
    cancel: vi.fn().mockResolvedValue(undefined),
    setModel: vi.fn().mockResolvedValue({}),
    respondToPermission: vi.fn().mockResolvedValue(true),
    respondToSessionPermission: vi.fn().mockResolvedValue(true),
  };
}

async function waitFor(assertion: () => void): Promise<void> {
  let lastError: unknown;
  for (let i = 0; i < 20; i += 1) {
    try {
      assertion();
      return;
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  }
  throw lastError;
}

function turnCompleteEvent(sessionId = 'session-1'): DaemonChannelEvent {
  return {
    v: 1,
    type: 'turn_complete',
    data: { sessionId, stopReason: 'end_turn' },
  };
}

describe('DaemonChannelBridge — channel_loop MCP reconciliation & notices', () => {
  it.each(['initial conflict', 'new conflict', 'unrelated change'])(
    'revalidates on MCP reload after %s',
    async (scenario) => {
      const events = new EventQueue();
      const session = createFakeSession(events);
      const register = vi
        .fn<DaemonChannelLoopMcpHost['register']>()
        .mockResolvedValue(undefined);
      const listing = Promise.withResolvers<string>();
      const unregister = vi.fn();
      const conflict = new Error(
        'channel loop MCP server conflicts with a configured MCP server',
      );
      if (scenario === 'initial conflict')
        register.mockRejectedValueOnce(conflict);
      const bridge = new DaemonChannelBridge({
        cwd: '/repo',
        sessionFactory: vi.fn().mockResolvedValue(session),
        channelLoopMcpHost: { register, unregister },
      });
      bridge.registerChannelLoopToolHandler({
        create: vi.fn(),
        list: () => listing.promise,
        cancel: vi.fn(),
      });
      const notice = vi.fn();
      bridge.on('turnNotice', notice);
      session.prompt.mockImplementation(async () => {
        bridge.emit('textChunk', session.sessionId, 'Model text');
        events.push(turnCompleteEvent());
        return { stopReason: 'end_turn' };
      });
      const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
      const reload = () =>
        events.push({ v: 1, type: 'settings_changed', data: { key: 'mcp' } });
      try {
        await bridge.start();
        await bridge.newSession('/repo');
        events.push({ v: 1, type: 'settings_changed', data: { key: 'theme' } });
        await new Promise((resolve) => setImmediate(resolve));
        expect(register).toHaveBeenCalledOnce();
        if (scenario === 'new conflict') {
          register.mockRejectedValueOnce(conflict);
          reload();
          await waitFor(() =>
            expect(stderr).toHaveBeenCalledWith(
              expect.stringContaining(conflict.message),
            ),
          );
          await expect(
            bridge.prompt(session.sessionId, 'conflict'),
          ).resolves.toContain(conflict.message);
          expect(notice).toHaveBeenCalledExactlyOnceWith(
            session.sessionId,
            expect.stringContaining(conflict.message),
          );
          notice.mockClear();
        }
        stderr.mockClear();
        const inFlight =
          scenario === 'unrelated change'
            ? register.mock.calls[0][1]({
                jsonrpc: '2.0',
                id: 1,
                method: 'tools/call',
                params: { name: 'channel_loop_list', arguments: {} },
              })
            : undefined;
        reload();
        await waitFor(() =>
          expect(register).toHaveBeenCalledTimes(
            scenario === 'new conflict' ? 3 : 2,
          ),
        );
        if (scenario === 'unrelated change') {
          listing.resolve('still connected');
          await expect(inFlight).resolves.toMatchObject({
            id: 1,
            result: { content: [{ type: 'text', text: 'still connected' }] },
          });
        }
        await expect(bridge.prompt(session.sessionId, 'hello')).resolves.toBe(
          'Model text',
        );
        expect(stderr).not.toHaveBeenCalled();
        expect(notice).not.toHaveBeenCalled();
        expect(unregister).not.toHaveBeenCalled();
        await bridge.discardSession(session.sessionId);
        await waitFor(() =>
          expect(unregister).toHaveBeenCalledExactlyOnceWith(session.sessionId),
        );
      } finally {
        stderr.mockRestore();
        bridge.stop();
      }
    },
  );

  it('warns when daemon channel loop MCP registration rejects', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    const error = new Error('registration rejected\n\u001b[31mforged');
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
      channelLoopMcpHost: {
        register: vi.fn().mockRejectedValue(error),
        unregister: vi.fn(),
      },
    });
    bridge.registerChannelLoopToolHandler({
      create: vi.fn(),
      list: vi.fn(),
      cancel: vi.fn(),
    });
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);

    try {
      await bridge.start();
      await expect(bridge.newSession('/repo')).resolves.toBe('session-1');

      const notice = vi.fn();
      bridge.on('turnNotice', notice);
      session.prompt.mockImplementation(async () => {
        events.push(turnCompleteEvent());
        return { stopReason: 'end_turn' };
      });
      const reply = await bridge.prompt('session-1', 'hello');
      expect(notice).toHaveBeenCalledExactlyOnceWith(
        'session-1',
        expect.any(String),
      );
      for (const text of [reply, notice.mock.calls[0]![1]]) {
        expect(text.startsWith(CHANNEL_LOOP_UNAVAILABLE_NOTICE_PREFIX)).toBe(
          true,
        );
        expect(text).toContain('registration rejected\\n');
        expect(text).not.toContain('\u001b');
      }
      expect(bridge.lastDaemonError).toBe(error);
      expect(stderr).toHaveBeenCalledExactlyOnceWith(
        expect.stringMatching(
          /^\[DaemonChannelBridge\] Warning: .*session-1.*registration rejected\\n.*forged\n$/,
        ),
      );
      const output = stderr.mock.calls.flat().join('');
      expect(output.trimEnd()).not.toContain('\n');
      expect(output).not.toContain('\u001b');
    } finally {
      stderr.mockRestore();
      events.close();
      bridge.stop();
    }
  });

  it('deduplicates reconcile warnings per session and reason, then resets after recovery', async () => {
    const eventsA = new EventQueue();
    const eventsB = new EventQueue();
    const sessionA = createFakeSession(eventsA, 'session-a');
    const sessionB = createFakeSession(eventsB, 'session-b');
    const reason = { code: -32099, message: 'excluded' };
    const timedOut = { code: -32098, message: 'timed out' };
    let rejection: typeof reason | undefined = reason;
    const host: DaemonChannelLoopMcpHost = {
      register: vi.fn(() =>
        rejection ? Promise.reject(rejection) : Promise.resolve(),
      ),
      unregister: vi.fn(),
    };
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi
        .fn()
        .mockResolvedValueOnce(sessionA)
        .mockResolvedValueOnce(sessionB),
      channelLoopMcpHost: host,
    });
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const handler = () => ({
      create: vi.fn(),
      list: vi.fn(),
      cancel: vi.fn(),
    });

    try {
      bridge.registerChannelLoopToolHandler(handler());
      await bridge.start();
      await bridge.newSession('/repo');
      await bridge.newSession('/repo');
      expect(stderr).toHaveBeenCalledTimes(2);
      expect(stderr).toHaveBeenNthCalledWith(
        1,
        expect.stringContaining('session-a'),
      );
      expect(stderr).toHaveBeenNthCalledWith(
        2,
        expect.stringContaining('session-b'),
      );

      bridge.registerChannelLoopToolHandler(handler());
      await waitFor(() => expect(host.register).toHaveBeenCalledTimes(4));
      expect(stderr).toHaveBeenCalledTimes(2);

      const internals = bridge as unknown as {
        channelLoopDisabledSessions: Set<string>;
        reconcileChannelLoopMcpForSession(sessionId: string): Promise<void>;
      };
      rejection = timedOut;
      await internals.reconcileChannelLoopMcpForSession('session-a');
      expect(stderr).toHaveBeenCalledTimes(3);
      expect(stderr).toHaveBeenLastCalledWith(
        expect.stringMatching(/failed: timed out\n$/),
      );

      rejection = reason;
      await internals.reconcileChannelLoopMcpForSession('session-a');
      expect(stderr).toHaveBeenCalledTimes(3);

      rejection = undefined;
      await internals.reconcileChannelLoopMcpForSession('session-a');
      expect(stderr).toHaveBeenCalledTimes(3);

      internals.channelLoopDisabledSessions.add('session-a');
      await internals.reconcileChannelLoopMcpForSession('session-a');
      expect(host.unregister).toHaveBeenCalledWith('session-a');

      internals.channelLoopDisabledSessions.delete('session-a');
      rejection = reason;
      await internals.reconcileChannelLoopMcpForSession('session-a');
      expect(host.register).toHaveBeenCalledTimes(8);

      const output = stderr.mock.calls.flat().join('');
      expect(stderr).toHaveBeenCalledTimes(4);
      expect(stderr).toHaveBeenLastCalledWith(
        expect.stringMatching(/failed: excluded\n$/),
      );
      expect(output).not.toContain('[object Object]');
    } finally {
      stderr.mockRestore();
      eventsA.close();
      eventsB.close();
      bridge.stop();
    }
  });

  it.each(['discard', 'reopen', 'reload then reopen'])(
    'isolates a late channel loop registration rejection (%s)',
    async (action) => {
      const events = new EventQueue();
      const replacementEvents = new EventQueue();
      const registration = Promise.withResolvers<void>();
      const replacementRegistration = Promise.withResolvers<void>();
      const register = vi.fn();
      if (action === 'reload then reopen')
        register.mockResolvedValueOnce(undefined);
      register
        .mockReturnValueOnce(registration.promise)
        .mockReturnValue(replacementRegistration.promise);
      const bridge = new DaemonChannelBridge({
        cwd: '/repo',
        sessionFactory: vi
          .fn()
          .mockResolvedValueOnce(createFakeSession(events, 's-1'))
          .mockResolvedValueOnce(createFakeSession(replacementEvents, 's-1')),
        channelLoopMcpHost: { register, unregister: vi.fn() },
      });
      const internals = bridge as unknown as {
        pendingChannelLoopMcpNoticeBySession: Map<string, string>;
        channelLoopMcpWarnedReasonBySession: Map<string, Set<string>>;
      };
      bridge.registerChannelLoopToolHandler({
        create: vi.fn(),
        list: vi.fn(),
        cancel: vi.fn(),
      });
      const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
      let replacement: Promise<string> | undefined;

      try {
        await bridge.start();
        const creating = bridge.newSession('/repo');
        if (action === 'reload then reopen') {
          await creating;
          events.push({ v: 1, type: 'settings_changed', data: { key: 'mcp' } });
          await waitFor(() => expect(register).toHaveBeenCalledTimes(2));
        } else {
          await waitFor(() => expect(register).toHaveBeenCalledOnce());
        }
        await bridge.discardSession('s-1');
        expect(bridge.listSessions()).toEqual([]);
        if (action !== 'discard') {
          replacement = bridge.newSession('/repo');
          await waitFor(() =>
            expect(bridge.listSessions()).toEqual([
              expect.objectContaining({ sessionId: 's-1' }),
            ]),
          );
        }
        registration.reject(new Error('late registration failure'));
        await creating;
        if (action === 'reload then reopen') {
          replacementRegistration.resolve();
          await expect(replacement).resolves.toBe('s-1');
          expect(register).toHaveBeenCalledTimes(3);
        }

        expect.soft(stderr).not.toHaveBeenCalled();
        expect
          .soft(internals.pendingChannelLoopMcpNoticeBySession.has('s-1'))
          .toBe(false);
        expect(internals.channelLoopMcpWarnedReasonBySession.has('s-1')).toBe(
          false,
        );
      } finally {
        registration.resolve();
        replacementRegistration.resolve();
        await replacement;
        stderr.mockRestore();
        events.close();
        replacementEvents.close();
        bridge.stop();
      }
    },
  );

  it('warns again for a reused session ID after discarding the session', async () => {
    const firstEvents = new EventQueue();
    const secondEvents = new EventQueue();
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi
        .fn()
        .mockResolvedValueOnce(createFakeSession(firstEvents, 's-1'))
        .mockResolvedValueOnce(createFakeSession(secondEvents, 's-1')),
      channelLoopMcpHost: {
        register: vi.fn().mockRejectedValue(new Error('runtime add failed')),
        unregister: vi.fn().mockResolvedValue(undefined),
      },
    });
    const {
      channelLoopMcpWarnedReasonBySession,
      pendingChannelLoopMcpNoticeBySession,
    } = bridge as unknown as {
      channelLoopMcpWarnedReasonBySession: Map<string, Set<string>>;
      pendingChannelLoopMcpNoticeBySession: Map<string, string>;
    };
    bridge.registerChannelLoopToolHandler({
      create: vi.fn(),
      list: vi.fn(),
      cancel: vi.fn(),
    });
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);

    try {
      await bridge.start();
      await expect(bridge.newSession('/repo')).resolves.toBe('s-1');
      expect(stderr).toHaveBeenCalledExactlyOnceWith(
        expect.stringMatching(/s-1.*runtime add failed/),
      );
      expect(channelLoopMcpWarnedReasonBySession.has('s-1')).toBe(true);

      expect(pendingChannelLoopMcpNoticeBySession.has('s-1')).toBe(true);

      await bridge.discardSession('s-1');
      expect(bridge.listSessions()).toEqual([]);
      expect(channelLoopMcpWarnedReasonBySession.has('s-1')).toBe(false);
      expect(pendingChannelLoopMcpNoticeBySession.has('s-1')).toBe(false);

      await expect(bridge.newSession('/repo')).resolves.toBe('s-1');
      expect(stderr).toHaveBeenCalledTimes(2);
      expect(stderr).toHaveBeenLastCalledWith(
        expect.stringMatching(/s-1.*runtime add failed/),
      );
    } finally {
      stderr.mockRestore();
      firstEvents.close();
      secondEvents.close();
      bridge.stop();
    }
  });

  it('preserves registration for retry without warning when unregister fails after stop', async () => {
    const events = new EventQueue();
    const error = new Error('unregister failed');
    const host = {
      register: vi.fn().mockResolvedValue(undefined),
      unregister: vi.fn().mockRejectedValue(error),
    };
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(createFakeSession(events)),
      channelLoopMcpHost: host,
    });
    bridge.registerChannelLoopToolHandler({
      create: vi.fn(),
      list: vi.fn(),
      cancel: vi.fn(),
    });
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);

    try {
      await bridge.start();
      await bridge.newSession('/repo');
      expect(host.register).toHaveBeenCalledWith(
        'session-1',
        expect.any(Function),
      );

      const internals = bridge as unknown as {
        channelLoopMcpOperations: Map<string, Promise<void>>;
        channelLoopMcpWarnedReasonBySession: Map<string, unknown>;
        registeredChannelLoopMcpSessions: Set<string>;
      };
      bridge.stop();
      await internals.channelLoopMcpOperations.get('session-1');

      expect(host.unregister).toHaveBeenCalledExactlyOnceWith('session-1');
      expect(bridge.lastDaemonError).toBeUndefined();
      expect(
        stderr.mock.calls.filter(([chunk]) =>
          String(chunk).startsWith('[DaemonChannelBridge] Warning:'),
        ),
      ).toHaveLength(0);
      expect(internals.channelLoopMcpWarnedReasonBySession.size).toBe(0);
      expect(internals.registeredChannelLoopMcpSessions.has('session-1')).toBe(
        true,
      );
    } finally {
      stderr.mockRestore();
      events.close();
      bridge.stop();
    }
  });

  it.each(['dispose', 're-enable', 'failed re-enable'] as const)(
    'isolates loop unregistration failures from notices and recovers on %s',
    async (nextAction) => {
      const firstEvents = new EventQueue();
      const secondEvents = new EventQueue();
      const thirdEvents = new EventQueue();
      const firstSession = createFakeSession(firstEvents);
      const secondSession = createFakeSession(secondEvents);
      const thirdSession = createFakeSession(thirdEvents);
      const register = vi.fn().mockResolvedValue(undefined);
      const host: DaemonChannelLoopMcpHost = {
        register,
        unregister: vi
          .fn()
          .mockRejectedValueOnce(new Error('host busy'))
          .mockResolvedValue(undefined),
      };
      const bridge = new DaemonChannelBridge({
        cwd: '/repo',
        sessionFactory: vi
          .fn()
          .mockResolvedValueOnce(firstSession)
          .mockResolvedValueOnce(secondSession)
          .mockResolvedValueOnce(thirdSession),
        channelLoopMcpHost: host,
      });
      bridge.registerChannelLoopToolHandler({
        create: vi.fn(async () => ({ text: 'created' })),
        list: vi.fn(async () => ({ text: 'listed' })),
        cancel: vi.fn(async () => ({ text: 'cancelled' })),
      });

      const notice = vi.fn();
      bridge.on('turnNotice', notice);
      firstSession.prompt.mockImplementation(async () => {
        firstEvents.push(turnCompleteEvent());
        return { stopReason: 'end_turn' };
      });
      secondSession.prompt.mockImplementation(async () => {
        secondEvents.push(turnCompleteEvent());
        return { stopReason: 'end_turn' };
      });
      const internals = bridge as unknown as {
        channelLoopMcpOperations: Map<string, Promise<void>>;
        pendingChannelLoopMcpNoticeBySession: Map<string, string>;
        registeredChannelLoopMcpSessions: Set<string>;
      };
      const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
      try {
        await bridge.start();
        await bridge.newSession('/repo');
        await expect(bridge.prompt('session-1', 'first turn')).resolves.toBe(
          '',
        );
        expect(host.register).toHaveBeenCalledOnce();
        await bridge.loadSession('session-1', '/repo', {
          enableChannelLoops: false,
        });
        await internals.channelLoopMcpOperations.get('session-1');
        expect(host.unregister).toHaveBeenCalledExactlyOnceWith('session-1');
        expect
          .soft(internals.registeredChannelLoopMcpSessions.has('session-1'))
          .toBe(true);
        expect
          .soft(internals.pendingChannelLoopMcpNoticeBySession.size)
          .toBe(0);
        expect
          .soft(stderr)
          .not.toHaveBeenCalledWith(
            expect.stringContaining('Channel loop MCP server reconciliation'),
          );
        await expect(bridge.prompt('session-1', 'next turn')).resolves.toBe('');
        expect(notice).not.toHaveBeenCalled();

        if (nextAction === 'dispose') {
          await bridge.discardSession('session-1');
          await internals.channelLoopMcpOperations.get('session-1');
          expect(host.unregister).toHaveBeenCalledTimes(2);
          expect(
            internals.registeredChannelLoopMcpSessions.has('session-1'),
          ).toBe(false);
        } else {
          if (nextAction === 'failed re-enable') {
            register.mockRejectedValueOnce(new Error('register refused'));
          }
          await bridge.loadSession('session-1', '/repo');
          expect(host.register).toHaveBeenCalledTimes(2);
          expect(host.unregister).toHaveBeenCalledOnce();
          if (nextAction === 're-enable') {
            bridge.registerChannelLoopToolHandler({
              create: vi.fn(async () => ({ text: 'created' })),
              list: vi.fn(async () => ({ text: 'listed' })),
              cancel: vi.fn(async () => ({ text: 'cancelled' })),
            });
            await internals.channelLoopMcpOperations.get('session-1');
            expect(host.register).toHaveBeenCalledTimes(2);
          } else if (nextAction === 'failed re-enable') {
            thirdSession.prompt.mockImplementation(async () => {
              thirdEvents.push(turnCompleteEvent());
              return { stopReason: 'end_turn' };
            });
            await expect(
              bridge.prompt('session-1', 'after refresh'),
            ).resolves.toContain('register refused');
            expect(notice).toHaveBeenCalledExactlyOnceWith(
              'session-1',
              expect.stringContaining('register refused'),
            );
          }
        }
      } finally {
        stderr.mockRestore();
        firstEvents.close();
        secondEvents.close();
        thirdEvents.close();
        bridge.stop();
      }
    },
  );

  it.each([
    'deliver',
    'defer',
    'cancelled',
    'recover',
    'shadowedSettings',
  ] as const)(
    'handles a pending reconcile turn notice: %s',
    async (scenario) => {
      const sessionId = 'session-1';
      const events = new EventQueue();
      const session = createFakeSession(events);
      const register = vi
        .fn()
        .mockRejectedValue(
          new Error(
            scenario === 'shadowedSettings'
              ? "client MCP server 'channel_loop' conflicts with a configured MCP server"
              : 'excluded',
          ),
        );
      const bridge = new DaemonChannelBridge({
        cwd: '/repo',
        sessionFactory: vi.fn().mockResolvedValue(session),
        channelLoopMcpHost: { register, unregister: vi.fn() },
      });
      const handler = { create: vi.fn(), list: vi.fn(), cancel: vi.fn() };
      const notice = vi.fn();
      const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
      bridge.on('turnNotice', notice);
      session.prompt.mockImplementation(async () => {
        bridge.emit('textChunk', sessionId, 'Model text');
        events.push(turnCompleteEvent());
        return { stopReason: 'end_turn' };
      });
      try {
        bridge.registerChannelLoopToolHandler(handler);
        await bridge.start();
        await bridge.newSession('/repo');
        expect(register).toHaveBeenCalledOnce();
        if (scenario === 'recover') {
          register.mockResolvedValue(undefined);
          bridge.registerChannelLoopToolHandler(handler);
          await waitFor(() => expect(register).toHaveBeenCalledTimes(2));
          const { pendingChannelLoopMcpNoticeBySession } =
            bridge as unknown as {
              pendingChannelLoopMcpNoticeBySession: Map<string, string>;
            };
          expect(pendingChannelLoopMcpNoticeBySession.has(sessionId)).toBe(
            false,
          );
          await expect(bridge.prompt(sessionId, 'hello')).resolves.toBe(
            'Model text',
          );
          expect(notice).not.toHaveBeenCalled();
          return;
        }
        if (scenario === 'cancelled') {
          session.prompt.mockImplementationOnce(async () => {
            events.push(turnCompleteEvent());
            return { stopReason: 'cancelled' };
          });
          await expect(bridge.prompt(sessionId, 'cancel me')).resolves.toBe('');
          expect(notice).not.toHaveBeenCalled();
        }
        if (scenario === 'defer') {
          session.prompt.mockImplementationOnce(async () => {
            bridge.emit('turnNotice', sessionId, 'Existing notice');
            bridge.emit('textChunk', sessionId, 'Model text');
            events.push(turnCompleteEvent());
            return { stopReason: 'end_turn' };
          });
          await expect(bridge.prompt(sessionId, 'hello')).resolves.toBe(
            'Existing notice\n\nModel text',
          );
          expect(notice.mock.calls).toEqual([[sessionId, 'Existing notice']]);
          notice.mockClear();
        }
        const warning = expect.stringContaining(
          'Warning: Channel loop tools are unavailable for this session',
        );
        const reply = await bridge.prompt(sessionId, 'hello');
        expect(notice.mock.calls).toEqual([[sessionId, warning]]);
        expect(reply).toBe(notice.mock.calls[0]![1] + '\n\nModel text');
        if (scenario === 'shadowedSettings') {
          expect(reply).toContain('conflicts with a configured MCP server');
          await expect(bridge.prompt(sessionId, 'hello')).resolves.toBe(
            'Model text',
          );
          expect(notice).toHaveBeenCalledOnce();
          expect(register).toHaveBeenCalledOnce();
          return;
        }
        bridge.registerChannelLoopToolHandler(handler);
        await waitFor(() => expect(register).toHaveBeenCalledTimes(2));
        await expect(bridge.prompt(sessionId, 'hello')).resolves.toBe(
          'Model text',
        );
        expect(notice).toHaveBeenCalledOnce();
      } finally {
        events.close();
        bridge.stop();
        stderr.mockRestore();
      }
    },
  );
});
