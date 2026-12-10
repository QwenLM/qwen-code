import { describe, expect, it, vi } from 'vitest';
import type {
  RequestPermissionRequest,
  RequestPermissionResponse,
} from '@agentclientprotocol/sdk';
import {
  DaemonChannelBridge,
  type DaemonChannelEvent,
  type DaemonChannelLoopMcpHost,
  type DaemonChannelSessionClient,
} from './DaemonChannelBridge.js';
import {
  CHANNEL_PROMPT_AUTHORIZATION_META_KEY,
  CHANNEL_PROMPT_META_KEY,
  CHANNEL_OUTPUT_MODE_META_KEY,
  CHANNEL_TASK_OUTPUT_META_KEY,
  CHANNEL_WORKFLOW_ORIGIN_META_KEY,
  ChannelPromptCancelledError,
  type ChannelPromptImage,
} from './ChannelAgentBridge.js';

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
    if (this.failure) {
      throw this.failure;
    }
    const event = this.events.shift();
    if (event) {
      return { done: false, value: event };
    }
    if (this.closed) {
      return { done: true, value: undefined };
    }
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

  fail(error: unknown): void {
    this.failure = error;
    for (const waiter of this.waiters.splice(0)) {
      waiter.reject(error);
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

async function drainMicrotasks(): Promise<void> {
  for (let index = 0; index < 20; index++) {
    await Promise.resolve();
  }
}

function turnCompleteEvent(sessionId = 'session-1'): DaemonChannelEvent {
  return {
    v: 1,
    type: 'turn_complete',
    data: { sessionId, stopReason: 'end_turn' },
  };
}

describe('DaemonChannelBridge', () => {
  it('forwards BTW to the exact daemon session with its abort signal', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
    });
    const controller = new AbortController();

    await bridge.start();
    await bridge.newSession('/repo');
    await expect(
      bridge.btw('session-1', 'what changed?', controller.signal),
    ).resolves.toEqual({ sessionId: 'session-1', answer: 'side answer' });
    expect(session.btw).toHaveBeenCalledWith('what changed?', {
      signal: controller.signal,
    });
    events.close();
    bridge.stop();
  });

  it('fails closed when the daemon session has no BTW method', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    delete (session as Partial<FakeSession>).btw;
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
    });

    await bridge.start();
    await bridge.newSession('/repo');
    await expect(bridge.btw('session-1', 'question')).rejects.toThrow(
      'not supported',
    );
    events.close();
    bridge.stop();
  });

  it('rejects worktree creation before calling an unsupported daemon factory', async () => {
    const factory = vi.fn();
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: factory,
      sessionWorktreePersistence: false,
    });

    await expect(bridge.newSession('/repo', { worktree: {} })).rejects.toThrow(
      'does not support durable Channel worktree sessions',
    );
    expect(factory).not.toHaveBeenCalled();
  });

  it('forwards and lists an attested worktree session', async () => {
    const events = new EventQueue();
    const session = {
      ...createFakeSession(events),
      worktree: { slug: 'task', path: '/repo-wt', branch: 'task' },
      worktreeState: 'persisted-v1' as const,
    };
    const factory = vi.fn().mockResolvedValue(session);
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: factory,
      sessionWorktreePersistence: true,
    });

    await bridge.start();
    await bridge.newSession('/repo', { worktree: {} });

    expect(factory).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceCwd: '/repo', worktree: {} }),
    );
    expect(bridge.listSessions()[0]).toMatchObject({
      sessionId: 'session-1',
      worktree: session.worktree,
      worktreeState: 'persisted-v1',
    });
    events.close();
    bridge.stop();
  });

  it('rejects worktree reset before calling an unsupported daemon factory', async () => {
    const factory = vi.fn();
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: factory,
      sessionWorktreeReset: false,
    });

    await expect(
      bridge.resetWorktreeSession('session-1', '/repo'),
    ).rejects.toThrow('does not support worktree reset');
    expect(factory).not.toHaveBeenCalled();
  });

  it('transfers a worktree session through the factory and registers loop tools for the replacement', async () => {
    const events = new EventQueue();
    const session = {
      ...createFakeSession(events, 'session-2'),
      worktree: { slug: 'task', path: '/repo-wt', branch: 'task' },
      worktreeState: 'persisted-v1' as const,
    };
    const factory = vi.fn().mockResolvedValue(session);
    const host: DaemonChannelLoopMcpHost = {
      register: vi.fn().mockResolvedValue(undefined),
      unregister: vi.fn().mockResolvedValue(undefined),
    };
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: factory,
      sessionWorktreeReset: true,
      channelLoopMcpHost: host,
    });
    bridge.registerChannelLoopToolHandler({
      create: vi.fn(async () => ({ text: 'created' })),
      list: vi.fn(async () => ({ text: 'listed' })),
      cancel: vi.fn(async () => ({ text: 'cancelled' })),
    });

    await bridge.start();
    const replacementId = await bridge.resetWorktreeSession(
      'session-1',
      '/repo',
      { sourceId: 'feishu-main' },
    );

    expect(replacementId).toBe('session-2');
    expect(factory).toHaveBeenCalledWith({
      workspaceCwd: '/repo',
      modelServiceId: undefined,
      sessionScope: 'thread',
      sourceId: 'feishu-main',
      worktreeReset: { sessionId: 'session-1' },
    });
    expect(bridge.listSessions()[0]).toMatchObject({
      sessionId: 'session-2',
      worktree: session.worktree,
      worktreeState: 'persisted-v1',
    });
    // The replacement must get the same loop-tool registration a loaded
    // session gets, or channel loops silently stop working after a reset.
    await waitFor(() =>
      expect(host.register).toHaveBeenCalledWith(
        'session-2',
        expect.any(Function),
      ),
    );
    events.close();
    bridge.stop();
  });

  it('deletes an internal session through its owning workspace', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    const deleteSessionData = vi.fn().mockResolvedValue(undefined);
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
      deleteSessionData,
    });

    await bridge.start();
    await bridge.newSession('/repo');
    await bridge.deleteSessionData?.('session-1');

    expect(deleteSessionData).toHaveBeenCalledWith('session-1');
    expect(bridge.listSessions()).toEqual([]);
    events.close();
    bridge.stop();
  });

  it('deletes session data after the live binding has already died', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    const deleteSessionData = vi.fn().mockResolvedValue(undefined);
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
      deleteSessionData,
    });

    await bridge.start();
    await bridge.newSession('/repo');
    events.push({
      v: 1,
      type: 'session_died',
      data: { sessionId: 'session-1', reason: 'child_exit' },
    });
    await waitFor(() => expect(bridge.listSessions()).toEqual([]));

    await bridge.deleteSessionData?.('session-1');

    expect(deleteSessionData).toHaveBeenCalledWith('session-1');
    events.close();
    bridge.stop();
  });

  it('keeps the live binding when permanent deletion fails', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    const deleteSessionData = vi.fn().mockRejectedValue(new Error('locked'));
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
      deleteSessionData,
    });

    await bridge.start();
    await bridge.newSession('/repo');
    await expect(bridge.deleteSessionData?.('session-1')).rejects.toThrow(
      'locked',
    );

    expect(bridge.listSessions()).toHaveLength(1);
    events.close();
    bridge.stop();
  });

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

  it.each([false, true])(
    'ignores a channel loop reconcile rejection after discarding the session (recreated: %s)',
    async (recreate) => {
      const events = new EventQueue();
      const replacementEvents = new EventQueue();
      const registration = Promise.withResolvers<void>();
      const replacementRegistration = Promise.withResolvers<void>();
      const register = vi
        .fn()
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
        await waitFor(() => expect(register).toHaveBeenCalledOnce());
        await bridge.discardSession('s-1');
        expect(bridge.listSessions()).toEqual([]);
        if (recreate) {
          replacement = bridge.newSession('/repo');
          await waitFor(() =>
            expect(bridge.listSessions()).toEqual([
              expect.objectContaining({ sessionId: 's-1' }),
            ]),
          );
        }
        registration.reject(new Error('late registration failure'));
        await creating;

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

  it('registers the loop MCP server for the exact daemon session', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    const handlers = new Map<
      string,
      (
        message: Record<string, unknown>,
      ) => Promise<Record<string, unknown> | undefined>
    >();
    const host: DaemonChannelLoopMcpHost = {
      register: vi.fn(async (sessionId, handler) => {
        handlers.set(sessionId, handler);
      }),
      unregister: vi.fn(async (sessionId) => {
        handlers.delete(sessionId);
      }),
    };
    const create = vi.fn(async () => ({ text: 'created' }));
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
      channelLoopMcpHost: host,
    });
    bridge.registerChannelLoopToolHandler({
      create,
      list: vi.fn(async () => ({ text: 'listed' })),
      cancel: vi.fn(async () => ({ text: 'cancelled' })),
    });

    await bridge.start();
    await bridge.newSession('/repo');

    expect(host.register).toHaveBeenCalledWith(
      'session-1',
      expect.any(Function),
    );
    await expect(
      handlers.get('session-1')?.({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'channel_loop_create',
          arguments: { cron: '*/5 * * * *', prompt: 'check status' },
        },
      }),
    ).resolves.toMatchObject({
      id: 1,
      result: { content: [{ type: 'text', text: 'created' }] },
    });
    expect(create).toHaveBeenCalledWith('session-1', {
      cron: '*/5 * * * *',
      prompt: 'check status',
    });

    await bridge.discardSession('session-1');
    await waitFor(() =>
      expect(host.unregister).toHaveBeenCalledWith('session-1'),
    );
    expect(handlers.has('session-1')).toBe(false);
    bridge.stop();
  });

  it('serves adapter channel tools on the same client MCP server', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    const handlers = new Map<
      string,
      (
        message: Record<string, unknown>,
      ) => Promise<Record<string, unknown> | undefined>
    >();
    const host: DaemonChannelLoopMcpHost = {
      register: vi.fn(async (sessionId, handler) => {
        handlers.set(sessionId, handler);
      }),
      unregister: vi.fn(async (sessionId) => {
        handlers.delete(sessionId);
      }),
    };
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
      channelLoopMcpHost: host,
    });
    bridge.registerChannelLoopToolHandler({
      create: vi.fn(async () => ({ text: 'created' })),
      list: vi.fn(async () => ({ text: 'listed' })),
      cancel: vi.fn(async () => ({ text: 'cancelled' })),
    });
    const recall = vi.fn(async () => 'Message recalled.');
    bridge.registerChannelTool({
      name: 'qq_recall_message',
      description: 'Recall a QQ message.',
      inputSchema: { type: 'object', properties: {} },
      handler: recall,
    });

    await bridge.start();
    await bridge.newSession('/repo');

    const list = await handlers.get('session-1')?.({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
    });
    const names = (
      list as { result: { tools: Array<{ name: string }> } }
    ).result.tools.map((tool) => tool.name);
    expect(names).toContain('channel_loop_create');
    expect(names).toContain('qq_recall_message');

    await expect(
      handlers.get('session-1')?.({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'qq_recall_message', arguments: { message_id: 'M1' } },
      }),
    ).resolves.toMatchObject({
      result: { content: [{ type: 'text', text: 'Message recalled.' }] },
    });
    expect(recall).toHaveBeenCalledWith(
      { message_id: 'M1' },
      { sessionId: 'session-1' },
    );

    events.close();
    bridge.stop();
  });

  it('keeps adapter tools reachable on a loop-opted-out session', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    const handlers = new Map<
      string,
      (
        message: Record<string, unknown>,
      ) => Promise<Record<string, unknown> | undefined>
    >();
    const host: DaemonChannelLoopMcpHost = {
      register: vi.fn(async (sessionId, handler) => {
        handlers.set(sessionId, handler);
      }),
      unregister: vi.fn(async (sessionId) => {
        handlers.delete(sessionId);
      }),
    };
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
      channelLoopMcpHost: host,
    });
    bridge.registerChannelLoopToolHandler({
      create: vi.fn(async () => ({ text: 'created' })),
      list: vi.fn(async () => ({ text: 'listed' })),
      cancel: vi.fn(async () => ({ text: 'cancelled' })),
    });
    bridge.registerChannelTool({
      name: 'qq_recall_message',
      description: 'Recall a QQ message.',
      inputSchema: { type: 'object', properties: {} },
      handler: vi.fn(async () => 'Message recalled.'),
    });

    await bridge.start();
    await bridge.newSession('/repo', { enableChannelLoops: false });
    await waitFor(() => expect(host.register).toHaveBeenCalled());

    const list = await handlers.get('session-1')?.({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
    });
    const names = (
      list as { result: { tools: Array<{ name: string }> } }
    ).result.tools.map((tool) => tool.name);
    expect(names).toEqual(['qq_recall_message']);

    events.close();
    bridge.stop();
  });

  it("does not register another channel's owned tools on a loop-opted-out session", async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    const host: DaemonChannelLoopMcpHost = {
      register: vi.fn(async () => {}),
      unregister: vi.fn(async () => {}),
    };
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
      channelLoopMcpHost: host,
    });
    bridge.registerChannelTool({
      name: 'qq_recall_message',
      description: 'Recall a QQ message.',
      inputSchema: { type: 'object', properties: {} },
      handler: vi.fn(async () => 'Message recalled.'),
      owner: 'qq-main',
    });

    await bridge.start();
    await bridge.newSession('/repo', {
      enableChannelLoops: false,
      sourceId: 'feishu-main',
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(host.register).not.toHaveBeenCalled();

    events.close();
    bridge.stop();
  });

  it('ignores duplicate and reserved adapter tool names', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    const handlers = new Map<
      string,
      (
        message: Record<string, unknown>,
      ) => Promise<Record<string, unknown> | undefined>
    >();
    const host: DaemonChannelLoopMcpHost = {
      register: vi.fn(async (sessionId, handler) => {
        handlers.set(sessionId, handler);
      }),
      unregister: vi.fn(async (sessionId) => {
        handlers.delete(sessionId);
      }),
    };
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
      channelLoopMcpHost: host,
    });
    const first = vi.fn(async () => 'first');
    const second = vi.fn(async () => 'second');
    bridge.registerChannelLoopToolHandler({
      create: vi.fn(async () => ({ text: 'created' })),
      list: vi.fn(async () => ({ text: 'listed' })),
      cancel: vi.fn(async () => ({ text: 'cancelled' })),
    });
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    try {
      bridge.registerChannelTool({
        name: 'qq_recall_message',
        description: 'first',
        inputSchema: { type: 'object', properties: {} },
        handler: first,
      });
      bridge.registerChannelTool({
        name: 'qq_recall_message',
        description: 'second',
        inputSchema: { type: 'object', properties: {} },
        handler: second,
      });
      bridge.registerChannelTool({
        name: 'channel_loop_create',
        description: 'shadow the loop tool',
        inputSchema: { type: 'object', properties: {} },
        handler: second,
      });
    } finally {
      stderr.mockRestore();
    }

    await bridge.start();
    await bridge.newSession('/repo');

    const list = await handlers.get('session-1')?.({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
    });
    const names = (
      list as { result: { tools: Array<{ name: string }> } }
    ).result.tools.map((tool) => tool.name);
    expect(names.filter((name) => name === 'qq_recall_message')).toHaveLength(
      1,
    );
    expect(names.filter((name) => name === 'channel_loop_create')).toHaveLength(
      1,
    );

    await handlers.get('session-1')?.({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'qq_recall_message', arguments: {} },
    });
    expect(first).toHaveBeenCalled();
    expect(second).not.toHaveBeenCalled();

    events.close();
    bridge.stop();
  });

  it('scopes same-named adapter tools to their owning channel', async () => {
    const events = new EventQueue();
    let created = 0;
    const sessionFactory = vi.fn(async () =>
      createFakeSession(events, `session-${++created}`),
    );
    const handlers = new Map<
      string,
      (
        message: Record<string, unknown>,
      ) => Promise<Record<string, unknown> | undefined>
    >();
    const host: DaemonChannelLoopMcpHost = {
      register: vi.fn(async (sessionId, handler) => {
        handlers.set(sessionId, handler);
      }),
      unregister: vi.fn(async (sessionId) => {
        handlers.delete(sessionId);
      }),
    };
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory,
      channelLoopMcpHost: host,
    });
    const tool = (owner: string, marker: string) => ({
      name: 'qq_recall_message',
      description: `owned by ${owner}`,
      inputSchema: { type: 'object', properties: {} },
      owner,
      handler: vi.fn(async () => marker),
    });
    // Two channels of the same type on one bridge: the second registration
    // must not be dropped, and each session only sees its own channel's tool.
    bridge.registerChannelTool(tool('bot-a', 'a'));
    bridge.registerChannelTool(tool('bot-b', 'b'));

    await bridge.start();
    await bridge.newSession('/repo', { sourceId: 'bot-a' });
    await bridge.newSession('/repo', { sourceId: 'bot-b' });

    const list = async (sessionId: string) =>
      (
        (await handlers.get(sessionId)?.({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/list',
        })) as {
          result: { tools: Array<{ name: string; description: string }> };
        }
      ).result.tools;
    expect(await list('session-1')).toEqual([
      expect.objectContaining({ description: 'owned by bot-a' }),
    ]);
    expect(await list('session-2')).toEqual([
      expect.objectContaining({ description: 'owned by bot-b' }),
    ]);

    await expect(
      handlers.get('session-1')?.({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'qq_recall_message', arguments: {} },
      }),
    ).resolves.toMatchObject({
      result: { content: [{ type: 'text', text: 'a' }] },
    });
    await expect(
      handlers.get('session-2')?.({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'qq_recall_message', arguments: {} },
      }),
    ).resolves.toMatchObject({
      result: { content: [{ type: 'text', text: 'b' }] },
    });

    events.close();
    bridge.stop();
  });

  it.each(['new', 'load'] as const)(
    'does not attach loop tools to an opted-out %s session',
    async (operation) => {
      const events = new EventQueue();
      const session = createFakeSession(events);
      const host: DaemonChannelLoopMcpHost = {
        register: vi.fn().mockResolvedValue(undefined),
        unregister: vi.fn().mockResolvedValue(undefined),
      };
      const bridge = new DaemonChannelBridge({
        cwd: '/repo',
        sessionFactory: vi.fn().mockResolvedValue(session),
        channelLoopMcpHost: host,
      });
      bridge.registerChannelLoopToolHandler({
        create: vi.fn(async () => ({ text: 'created' })),
        list: vi.fn(async () => ({ text: 'listed' })),
        cancel: vi.fn(async () => ({ text: 'cancelled' })),
      });

      await bridge.start();
      if (operation === 'new') {
        await bridge.newSession('/repo', { enableChannelLoops: false });
      } else {
        await bridge.loadSession('session-1', '/repo', {
          enableChannelLoops: false,
        });
      }

      expect(host.register).not.toHaveBeenCalled();
      events.close();
      bridge.stop();
    },
  );

  it.each(['new', 'load'] as const)(
    'keeps an opted-out %s session excluded when the loop handler registers later',
    async (operation) => {
      const events = new EventQueue();
      const session = createFakeSession(events);
      const host: DaemonChannelLoopMcpHost = {
        register: vi.fn().mockResolvedValue(undefined),
        unregister: vi.fn().mockResolvedValue(undefined),
      };
      const bridge = new DaemonChannelBridge({
        cwd: '/repo',
        sessionFactory: vi.fn().mockResolvedValue(session),
        channelLoopMcpHost: host,
      });

      await bridge.start();
      if (operation === 'new') {
        await bridge.newSession('/repo', { enableChannelLoops: false });
      } else {
        await bridge.loadSession('session-1', '/repo', {
          enableChannelLoops: false,
        });
      }
      bridge.registerChannelLoopToolHandler({
        create: vi.fn(async () => ({ text: 'created' })),
        list: vi.fn(async () => ({ text: 'listed' })),
        cancel: vi.fn(async () => ({ text: 'cancelled' })),
      });
      await Promise.resolve();

      expect(host.register).not.toHaveBeenCalled();
      events.close();
      bridge.stop();
    },
  );

  it('revokes loop tools when an enabled session is replaced by an opted-out binding', async () => {
    const firstEvents = new EventQueue();
    const secondEvents = new EventQueue();
    const firstSession = createFakeSession(firstEvents);
    const secondSession = createFakeSession(secondEvents);
    let registeredHandler!:
      | ((
          message: Record<string, unknown>,
        ) => Promise<Record<string, unknown> | undefined>)
      | undefined;
    const host: DaemonChannelLoopMcpHost = {
      register: vi.fn(async (_sessionId, handler) => {
        registeredHandler = handler;
      }),
      unregister: vi.fn().mockResolvedValue(undefined),
    };
    const create = vi.fn(async () => ({ text: 'created' }));
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi
        .fn()
        .mockResolvedValueOnce(firstSession)
        .mockResolvedValueOnce(secondSession),
      channelLoopMcpHost: host,
    });
    bridge.registerChannelLoopToolHandler({
      create,
      list: vi.fn(async () => ({ text: 'listed' })),
      cancel: vi.fn(async () => ({ text: 'cancelled' })),
    });

    await bridge.start();
    await bridge.newSession('/repo');
    const staleHandler = registeredHandler!;
    await bridge.loadSession('session-1', '/repo', {
      enableChannelLoops: false,
    });

    await waitFor(() =>
      expect(host.unregister).toHaveBeenCalledWith('session-1'),
    );
    await expect(
      staleHandler({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'channel_loop_create',
          arguments: { cron: '*/5 * * * *', prompt: 'check status' },
        },
      }),
    ).resolves.toMatchObject({ id: 1, error: expect.any(Object) });
    expect(create).not.toHaveBeenCalled();
    secondEvents.close();
    bridge.stop();
  });

  it('fails loop tools closed when an in-flight registration is replaced by an opted-out binding', async () => {
    const firstEvents = new EventQueue();
    const secondEvents = new EventQueue();
    const firstSession = createFakeSession(firstEvents);
    const secondSession = createFakeSession(secondEvents);
    let finishRegistration!: () => void;
    const registration = new Promise<void>((resolve) => {
      finishRegistration = resolve;
    });
    let registeredHandler!:
      | ((
          message: Record<string, unknown>,
        ) => Promise<Record<string, unknown> | undefined>)
      | undefined;
    const host: DaemonChannelLoopMcpHost = {
      register: vi.fn((_sessionId, handler) => {
        registeredHandler = handler;
        return registration;
      }),
      unregister: vi.fn().mockResolvedValue(undefined),
    };
    const create = vi.fn(async () => ({ text: 'created' }));
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi
        .fn()
        .mockResolvedValueOnce(firstSession)
        .mockResolvedValueOnce(secondSession),
      channelLoopMcpHost: host,
    });
    bridge.registerChannelLoopToolHandler({
      create,
      list: vi.fn(async () => ({ text: 'listed' })),
      cancel: vi.fn(async () => ({ text: 'cancelled' })),
    });

    await bridge.start();
    const enabled = bridge.newSession('/repo');
    await waitFor(() => expect(host.register).toHaveBeenCalledTimes(1));
    await bridge.loadSession('session-1', '/repo', {
      enableChannelLoops: false,
    });
    await expect(
      registeredHandler!({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'channel_loop_create',
          arguments: { cron: '*/5 * * * *', prompt: 'check status' },
        },
      }),
    ).resolves.toMatchObject({ id: 1, error: expect.any(Object) });
    expect(create).not.toHaveBeenCalled();

    finishRegistration();
    await enabled;
    await waitFor(() =>
      expect(host.unregister).toHaveBeenCalledWith('session-1'),
    );
    secondEvents.close();
    bridge.stop();
  });

  it('re-registers loop tools after a pending opt-out unregister is superseded', async () => {
    const firstEvents = new EventQueue();
    const secondEvents = new EventQueue();
    const thirdEvents = new EventQueue();
    const firstSession = createFakeSession(firstEvents);
    const secondSession = createFakeSession(secondEvents);
    const thirdSession = createFakeSession(thirdEvents);
    let finishUnregister!: () => void;
    const unregister = new Promise<void>((resolve) => {
      finishUnregister = resolve;
    });
    let registeredHandler:
      | ((
          message: Record<string, unknown>,
        ) => Promise<Record<string, unknown> | undefined>)
      | undefined;
    const host: DaemonChannelLoopMcpHost = {
      register: vi.fn(async (_sessionId, handler) => {
        registeredHandler = handler;
      }),
      unregister: vi.fn(() => unregister),
    };
    const create = vi.fn(async () => ({ text: 'created' }));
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
      create,
      list: vi.fn(async () => ({ text: 'listed' })),
      cancel: vi.fn(async () => ({ text: 'cancelled' })),
    });

    await bridge.start();
    await bridge.newSession('/repo');
    await bridge.loadSession('session-1', '/repo', {
      enableChannelLoops: false,
    });
    await waitFor(() => expect(host.unregister).toHaveBeenCalledTimes(1));

    const enabled = bridge.loadSession('session-1', '/repo');
    expect(host.register).toHaveBeenCalledTimes(1);
    finishUnregister();
    await enabled;

    expect(host.register).toHaveBeenCalledTimes(2);
    await expect(
      registeredHandler!({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'channel_loop_create',
          arguments: { cron: '*/5 * * * *', prompt: 'check status' },
        },
      }),
    ).resolves.toMatchObject({
      id: 1,
      result: { content: [{ type: 'text', text: 'created' }] },
    });
    expect(create).toHaveBeenCalledTimes(1);
    thirdEvents.close();
    bridge.stop();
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

  it('surfaces the parent Agent tool call when a compacted frame carries subagentProgress', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    session.prompt.mockImplementation(async () => {
      events.push({
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'session-1',
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'parent-call-1',
            status: 'completed',
            kind: 'other',
            title: 'Agent',
            _meta: {
              toolName: 'agent',
              provenance: 'builtin',
              subagentType: 'Explore',
              subagentProgress: true,
            },
          },
        },
      });
      events.push({
        id: 2,
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'session-1',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Done.' },
          },
        },
      });
      events.push(turnCompleteEvent());
      return { stopReason: 'end_turn' };
    });

    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
    });
    const toolCalls: Array<{ toolCallId: string }> = [];
    bridge.on('toolCall', (e) => toolCalls.push(e as { toolCallId: string }));
    await bridge.start();
    await bridge.newSession('/repo');
    await expect(bridge.prompt('session-1', 'run')).resolves.toBe('Done.');

    expect(toolCalls).toHaveLength(1);
    expect(toolCalls[0].toolCallId).toBe('parent-call-1');

    events.close();
    bridge.stop();
  });

  it('binds a daemon session and collects assistant chunks during prompt', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    let resolvePrompt: () => void = () => {};
    session.prompt.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolvePrompt = () => resolve({ stopReason: 'end_turn' });
          events.push({
            id: 1,
            v: 1,
            type: 'session_update',
            data: {
              sessionId: 'session-1',
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'hello' },
              },
            },
          });
        }),
    );
    const factory = vi.fn().mockResolvedValue(session);
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: factory,
    });
    const promptComplete = vi.fn();
    bridge.on('promptComplete', promptComplete);

    await bridge.start();
    const sessionId = await bridge.newSession('/repo');
    const promptPromise = bridge.prompt(sessionId, 'summarize');
    await waitFor(() => expect(session.prompt).toHaveBeenCalledOnce());
    resolvePrompt();
    events.push(turnCompleteEvent());

    await expect(promptPromise).resolves.toBe('hello');
    expect(promptComplete).toHaveBeenCalledWith({
      sessionId: 'session-1',
      text: 'hello',
      stopReason: 'end_turn',
    });
    expect(factory).toHaveBeenCalledWith({
      workspaceCwd: '/repo',
      modelServiceId: undefined,
      sessionScope: 'thread',
    });
    expect(session.prompt).toHaveBeenCalledWith(
      {
        prompt: [{ type: 'text', text: 'summarize' }],
        _meta: { [CHANNEL_PROMPT_META_KEY]: true },
      },
      expect.any(AbortSignal),
    );

    events.close();
    bridge.stop();
  });

  it('passes approval mode to the session factory', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    const factory = vi.fn().mockResolvedValue(session);
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: factory,
    });

    await bridge.start();
    await bridge.newSession('/repo', { approvalMode: 'yolo' });
    await bridge.loadSession('session-1', '/repo', { approvalMode: 'yolo' });

    expect(factory).toHaveBeenNthCalledWith(1, {
      workspaceCwd: '/repo',
      modelServiceId: undefined,
      sessionScope: 'thread',
      approvalMode: 'yolo',
    });
    expect(factory).toHaveBeenNthCalledWith(2, {
      workspaceCwd: '/repo',
      modelServiceId: undefined,
      sessionId: 'session-1',
      sessionScope: 'thread',
      approvalMode: 'yolo',
    });

    events.close();
    bridge.stop();
  });

  it('forwards source IDs to the session factory for new and loaded sessions', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    const factory = vi.fn().mockResolvedValue(session);
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: factory,
    });

    await bridge.start();
    await bridge.newSession('/repo', {
      sourceId: 'feishu-main',
    });
    await bridge.loadSession('session-1', '/repo', {
      sourceId: 'feishu-main',
    });

    expect(factory).toHaveBeenNthCalledWith(1, {
      workspaceCwd: '/repo',
      modelServiceId: undefined,
      sessionScope: 'thread',
      sourceId: 'feishu-main',
    });
    expect(factory).toHaveBeenNthCalledWith(2, {
      workspaceCwd: '/repo',
      modelServiceId: undefined,
      sessionId: 'session-1',
      sessionScope: 'thread',
      sourceId: 'feishu-main',
    });

    events.close();
    bridge.stop();
  });

  it('records the owning channel for new, loaded and worktree-reset sessions', async () => {
    const events = new EventQueue();
    const factory = vi
      .fn()
      .mockResolvedValueOnce(createFakeSession(events, 's-new'))
      .mockResolvedValueOnce(createFakeSession(events, 's-load'))
      .mockResolvedValueOnce({
        ...createFakeSession(events, 's-reset'),
        worktree: { slug: 'task', path: '/repo-wt', branch: 'task' },
        worktreeState: 'persisted-v1' as const,
      });
    const host: DaemonChannelLoopMcpHost = {
      register: vi.fn().mockResolvedValue(undefined),
      unregister: vi.fn().mockResolvedValue(undefined),
    };
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: factory,
      sessionWorktreeReset: true,
      channelLoopMcpHost: host,
    });
    const owners = (bridge as unknown as { sessionOwners: Map<string, string> })
      .sessionOwners;

    await bridge.start();
    await bridge.newSession('/repo', { sourceId: 'bot-a' });
    await bridge.loadSession('s-load', '/repo', { sourceId: 'bot-b' });
    await bridge.resetWorktreeSession('s-new', '/repo', { sourceId: 'bot-c' });

    expect(owners.get('s-new')).toBe('bot-a');
    expect(owners.get('s-load')).toBe('bot-b');
    expect(owners.get('s-reset')).toBe('bot-c');
    events.close();
    bridge.stop();
  });

  it('drains daemon chunks queued with prompt completion', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    session.prompt.mockImplementation(async () => {
      setTimeout(() => {
        events.push({
          id: 1,
          v: 1,
          type: 'session_update',
          data: {
            sessionId: 'session-1',
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'late chunk' },
            },
          },
        });
        events.push(turnCompleteEvent());
      }, 0);
      return { stopReason: 'end_turn' };
    });
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
    });

    await bridge.start();
    await bridge.newSession('/repo');

    await expect(bridge.prompt('session-1', 'summarize')).resolves.toBe(
      'late chunk',
    );

    events.close();
    bridge.stop();
  });

  it('returns only the final turn text after daemon tool calls', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    session.prompt.mockImplementation(async () => {
      events.push({
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'session-1',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Let me search. ' },
          },
        },
      });
      events.push({
        id: 2,
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'session-1',
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'call-1',
            kind: 'search',
            title: 'Search',
            status: 'pending',
          },
        },
      });
      events.push({
        id: 3,
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'session-1',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Final answer.' },
          },
        },
      });
      events.push(turnCompleteEvent());
      return { stopReason: 'end_turn' };
    });
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
    });

    await bridge.start();
    await bridge.newSession('/repo');

    await expect(bridge.prompt('session-1', 'summarize')).resolves.toBe(
      'Final answer.',
    );

    events.close();
    bridge.stop();
  });

  it.each(['started', 'ended', 'unknown'])(
    'ignores metadata-only tool lifecycle %s without output cards',
    async (phase) => {
      const events = new EventQueue();
      const session = createFakeSession(events);
      session.prompt.mockImplementation(async () => {
        events.push({
          id: 1,
          v: 1,
          type: 'session_update',
          data: {
            sessionId: 'session-1',
            update: {
              sessionUpdate: 'tool_call_update',
              toolCallId: 'call',
              _meta: {
                toolLifecycle: {
                  v: phase === 'unknown' ? 99 : 1,
                  phase,
                  kind: 'tool',
                },
              },
            },
          },
        });
        events.push({
          id: 2,
          v: 1,
          type: 'session_update',
          data: {
            sessionId: 'session-1',
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'Done.' },
            },
          },
        });
        events.push(turnCompleteEvent());
        return { stopReason: 'end_turn' };
      });
      const bridge = new DaemonChannelBridge({
        cwd: '/repo',
        sessionFactory: vi.fn().mockResolvedValue(session),
      });
      const errors: Error[] = [];
      const tools: unknown[] = [];
      const texts: string[] = [];
      bridge.on('error', (error) => errors.push(error));
      bridge.on('toolCall', (event) => tools.push(event));
      bridge.on('textChunk', (_sessionId, text) => texts.push(text));
      await bridge.start();
      await bridge.newSession('/repo');
      await expect(bridge.prompt('session-1', 'run it')).resolves.toBe('Done.');
      expect(errors).toEqual([]);
      expect(tools).toEqual([]);
      expect(texts).toEqual(['Done.']);
      events.close();
      bridge.stop();
    },
  );

  it('drops kind-less in_progress heartbeats without flagging the session as malformed', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    session.prompt.mockImplementation(async () => {
      events.push({
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'session-1',
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'call-1',
            status: 'in_progress',
            _meta: {
              toolName: 'run_shell_command',
              shellProgress: { type: 'shell_progress', elapsedMs: 10_000 },
            },
          },
        },
      });
      events.push({
        id: 2,
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'session-1',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Done.' },
          },
        },
      });
      events.push(turnCompleteEvent());
      return { stopReason: 'end_turn' };
    });
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
    });
    const errors: Error[] = [];
    const toolCalls: unknown[] = [];
    bridge.on('error', (err) => errors.push(err));
    bridge.on('toolCall', (event) => toolCalls.push(event));

    await bridge.start();
    await bridge.newSession('/repo');

    await expect(bridge.prompt('session-1', 'run it')).resolves.toBe('Done.');
    expect(errors).toHaveLength(0);
    expect(toolCalls).toHaveLength(0);

    events.close();
    bridge.stop();
  });

  // A background workflow's approval belongs to no turn: it must not cut
  // the turn's collected reply, and its terminal update is no tool card.
  it('keeps background workflow approvals out of the turn and its tool cards', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
    });
    const permissionRequest = vi.fn();
    const responseBoundary = vi.fn();
    const toolCalls: unknown[] = [];
    bridge.on('permissionRequest', permissionRequest);
    bridge.on('responseBoundary', responseBoundary);
    bridge.on('toolCall', (event) => toolCalls.push(event));

    await bridge.start();
    await bridge.newSession('/repo');

    const approval = (requestId: string, background: boolean) =>
      ({
        requestId,
        sessionId: 'session-1',
        toolCall: {
          toolCallId: `${requestId}-tool`,
          kind: 'execute',
          title: 'Run command',
          rawInput: {},
          _meta: {
            workflowApproval: true,
            ...(background ? { backgroundWorkflowApproval: true } : {}),
          },
        },
        options: [
          { optionId: 'proceed_once', kind: 'allow_once', name: 'Allow' },
        ],
      }) as RequestPermissionRequest & { requestId: string };
    const finished = (toolCallId: string, background: boolean) => ({
      sessionId: 'session-1',
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId,
        kind: 'execute',
        status: 'completed',
        _meta: {
          workflowApproval: true,
          ...(background ? { backgroundWorkflowApproval: true } : {}),
        },
      },
    });

    events.push({
      id: 1,
      v: 1,
      type: 'permission_request',
      data: approval('req-bg', true),
    });
    events.push({
      id: 2,
      v: 1,
      type: 'session_update',
      data: finished('req-bg-tool', true),
    });
    await waitFor(() => expect(permissionRequest).toHaveBeenCalledTimes(1));
    // The control pair: an attached approval does both.
    events.push({
      id: 3,
      v: 1,
      type: 'permission_request',
      data: approval('req-fg', false),
    });
    events.push({
      id: 4,
      v: 1,
      type: 'session_update',
      data: finished('req-fg-tool', false),
    });
    await waitFor(() => expect(toolCalls).toHaveLength(1));

    expect(permissionRequest).toHaveBeenCalledTimes(2);
    expect(responseBoundary).toHaveBeenCalledOnce();
    expect(toolCalls).toEqual([
      expect.objectContaining({ toolCallId: 'req-fg-tool' }),
    ]);

    events.close();
    bridge.stop();
  });

  it('drops kind-less in_progress subagent progress without flagging the session as malformed', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    session.prompt.mockImplementation(async () => {
      events.push({
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'session-1',
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'parent-call-1',
            status: 'in_progress',
            _meta: {
              subagentType: 'Explore',
              provenance: 'subagent',
              subagentProgress: true,
            },
          },
        },
      });
      events.push({
        id: 2,
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'session-1',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Done.' },
          },
        },
      });
      events.push(turnCompleteEvent());
      return { stopReason: 'end_turn' };
    });
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
    });
    const errors: Error[] = [];
    const toolCalls: unknown[] = [];
    bridge.on('error', (err) => errors.push(err));
    bridge.on('toolCall', (event) => toolCalls.push(event));

    await bridge.start();
    await bridge.newSession('/repo');

    await expect(bridge.prompt('session-1', 'run it')).resolves.toBe('Done.');
    expect(errors).toHaveLength(0);
    expect(toolCalls).toHaveLength(0);

    events.close();
    bridge.stop();
  });

  it('flags a kind-less in_progress frame WITHOUT shellProgress as malformed', async () => {
    // The heartbeat drop is scoped to frames carrying _meta.shellProgress, so
    // a genuinely malformed kind-less tool_call still reaches emitProtocolError
    // instead of being silently swallowed.
    const events = new EventQueue();
    const session = createFakeSession(events);
    session.prompt.mockImplementation(async () => {
      events.push({
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'session-1',
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'call-1',
            status: 'in_progress',
            _meta: { toolName: 'run_shell_command' },
          },
        },
      });
      events.push({
        id: 2,
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'session-1',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Done.' },
          },
        },
      });
      events.push(turnCompleteEvent());
      return { stopReason: 'end_turn' };
    });
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
    });
    const errors: Error[] = [];
    bridge.on('error', (err) => errors.push(err));

    await bridge.start();
    await bridge.newSession('/repo');

    await expect(bridge.prompt('session-1', 'run it')).resolves.toBe('Done.');
    expect(errors.length).toBeGreaterThan(0);
    expect(errors[0].message).toContain('Malformed');

    events.close();
    bridge.stop();
  });

  it('restores the initial kind on a kindless terminal tool update', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    session.prompt.mockImplementation(async () => {
      events.push({
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'session-1',
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'call-1',
            kind: 'execute',
            title: 'Run shell',
            status: 'in_progress',
          },
        },
      });
      events.push({
        id: 2,
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'session-1',
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'call-1',
            status: 'completed',
          },
        },
      });
      events.push({
        id: 3,
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'session-1',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Done.' },
          },
        },
      });
      events.push(turnCompleteEvent());
      return { stopReason: 'end_turn' };
    });
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
    });
    const errors: Error[] = [];
    const toolCalls: Array<{ kind: string; status: string }> = [];
    bridge.on('error', (err) => errors.push(err));
    bridge.on('toolCall', (event) => toolCalls.push(event));

    await bridge.start();
    await bridge.newSession('/repo');

    await expect(bridge.prompt('session-1', 'run it')).resolves.toBe('Done.');
    expect(errors).toHaveLength(0);
    expect(toolCalls.map(({ kind, status }) => [kind, status])).toEqual([
      ['execute', 'in_progress'],
      ['execute', 'completed'],
    ]);
    // The terminal frame also retires the remembered kind.
    expect(
      (
        bridge as unknown as {
          toolCallKindsBySession: Map<string, Map<string, string>>;
        }
      ).toolCallKindsBySession.has('session-1'),
    ).toBe(false);

    events.close();
    bridge.stop();
  });

  it('drops remembered tool kinds when the session drops', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    session.prompt.mockImplementation(async () => {
      events.push({
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'session-1',
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'call-1',
            kind: 'execute',
            title: 'Run shell',
            status: 'in_progress',
          },
        },
      });
      events.push({
        id: 2,
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'session-1',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Done.' },
          },
        },
      });
      events.push(turnCompleteEvent());
      return { stopReason: 'end_turn' };
    });
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
    });
    const kinds = () =>
      (
        bridge as unknown as {
          toolCallKindsBySession: Map<string, Map<string, string>>;
        }
      ).toolCallKindsBySession;

    await bridge.start();
    await bridge.newSession('/repo');
    await expect(bridge.prompt('session-1', 'run it')).resolves.toBe('Done.');
    expect(kinds().get('session-1')?.get('call-1')).toBe('execute');

    events.close();
    bridge.stop();
    expect(kinds().has('session-1')).toBe(false);
  });

  it('excludes nested subagent text from the daemon response', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    session.prompt.mockImplementation(async () => {
      events.push({
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'session-1',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Nested research report.' },
            _meta: {
              parentToolCallId: 'agent-call-1',
              subagentType: 'Explore',
            },
          },
        },
      });
      events.push({
        id: 2,
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'session-1',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Final answer.' },
          },
        },
      });
      events.push(turnCompleteEvent());
      return { stopReason: 'end_turn' };
    });
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
    });

    await bridge.start();
    await bridge.newSession('/repo');

    await expect(bridge.prompt('session-1', 'summarize')).resolves.toBe(
      'Final answer.',
    );

    events.close();
    bridge.stop();
  });

  it('excludes discrete background notifications from the daemon response', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    session.prompt.mockImplementation(async () => {
      events.push({
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'session-1',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Final answer.' },
          },
        },
      });
      events.push({
        id: 2,
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'session-1',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: {
              type: 'text',
              text: 'Background agent "Explore" completed.',
            },
            _meta: {
              source: 'background_notification',
              qwenDiscreteMessage: true,
            },
          },
        },
      });
      events.push(turnCompleteEvent());
      return { stopReason: 'end_turn' };
    });
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
    });

    await bridge.start();
    await bridge.newSession('/repo');

    await expect(bridge.prompt('session-1', 'summarize')).resolves.toBe(
      'Final answer.',
    );

    events.close();
    bridge.stop();
  });

  it('emits the completed background response without appending it to the active turn', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    session.prompt.mockImplementation(async () => {
      events.push({
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'session-1',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Initial answer.' },
          },
        },
      });
      events.push(turnCompleteEvent());
      return { stopReason: 'end_turn' };
    });
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
    });
    const backgroundResponses: unknown[][] = [];
    bridge.on('backgroundResponse', (sessionId, text, context) => {
      backgroundResponses.push([sessionId, text, context]);
    });

    await bridge.start();
    await bridge.newSession('/repo');
    await expect(bridge.prompt('session-1', 'investigate')).resolves.toBe(
      'Initial answer.',
    );

    events.push({
      id: 2,
      v: 1,
      type: 'session_update',
      data: {
        sessionId: 'session-1',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Background final answer.' },
          _meta: {
            source: 'background_notification_response',
            qwenDiscreteMessage: true,
            backgroundTask: {
              taskId: 'agent-1',
              status: 'completed',
              kind: 'agent',
              label: 'dependency check',
              turnComplete: false,
            },
          },
        },
      },
    });
    events.push({
      id: 3,
      v: 1,
      type: 'session_update',
      data: {
        sessionId: 'session-1',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: '' },
          _meta: {
            source: 'background_notification_response',
            qwenDiscreteMessage: true,
            backgroundTask: {
              taskId: 'agent-1',
              status: 'completed',
              kind: 'agent',
              label: 'dependency check',
              turnComplete: true,
            },
          },
        },
      },
    });
    for (const [id, backgroundTask] of [
      [4, undefined],
      [5, { taskId: '', status: 'completed', kind: 'agent' }],
    ] as const) {
      events.push({
        id,
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'session-1',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Legacy background answer.' },
            _meta: {
              source: 'background_notification_response',
              qwenDiscreteMessage: true,
              ...(backgroundTask ? { backgroundTask } : {}),
            },
          },
        },
      });
    }

    await vi.waitFor(() => {
      expect(backgroundResponses).toEqual([
        [
          'session-1',
          'Background final answer.',
          {
            taskId: 'agent-1',
            status: 'completed',
            kind: 'agent',
            label: 'dependency check',
            turnComplete: false,
          },
        ],
        [
          'session-1',
          '',
          {
            taskId: 'agent-1',
            status: 'completed',
            kind: 'agent',
            label: 'dependency check',
            turnComplete: true,
          },
        ],
        ['session-1', 'Legacy background answer.', undefined],
        ['session-1', 'Legacy background answer.', undefined],
      ]);
    });

    events.close();
    bridge.stop();
  });

  it('emits discrete vision bridge notices as text chunks', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
    });
    const textChunks: Array<[string, string]> = [];
    bridge.on('textChunk', (sessionId, text) => {
      textChunks.push([sessionId, text]);
    });

    await bridge.start();
    await bridge.newSession('/repo');
    events.push({
      id: 1,
      v: 1,
      type: 'session_update',
      data: {
        sessionId: 'session-1',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Vision bridge cancelled.' },
          _meta: {
            source: 'vision_bridge_notice',
            qwenDiscreteMessage: true,
          },
        },
      },
    });

    await vi.waitFor(() => {
      expect(textChunks).toEqual([['session-1', 'Vision bridge cancelled.']]);
    });

    events.close();
    bridge.stop();
  });

  it('returns only the final slash-command output from the daemon', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    session.prompt.mockImplementation(async () => {
      events.push({
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'session-1',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Compressing context...' },
            _meta: { source: 'slash_command' },
          },
        },
      });
      events.push({
        id: 2,
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'session-1',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Context compressed.' },
            _meta: { source: 'slash_command' },
          },
        },
      });
      events.push(turnCompleteEvent());
      return { stopReason: 'end_turn' };
    });
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
    });

    await bridge.start();
    await bridge.newSession('/repo');

    await expect(bridge.prompt('session-1', 'summarize')).resolves.toBe(
      'Context compressed.',
    );

    events.close();
    bridge.stop();
  });

  it('prefers daemon model text over slash-command output', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    session.prompt.mockImplementation(async () => {
      events.push({
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'session-1',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Slash output' },
            _meta: { source: 'slash_command' },
          },
        },
      });
      events.push({
        id: 2,
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'session-1',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Model text' },
          },
        },
      });
      events.push(turnCompleteEvent());
      return { stopReason: 'end_turn' };
    });
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
    });

    await bridge.start();
    await bridge.newSession('/repo');

    await expect(bridge.prompt('session-1', 'summarize')).resolves.toBe(
      'Model text',
    );

    events.close();
    bridge.stop();
  });

  it('drops slash-command updates from another daemon session', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    session.prompt.mockImplementation(async () => {
      events.push({
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'session-2',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Other session output' },
            _meta: { source: 'slash_command' },
          },
        },
      });
      events.push(turnCompleteEvent());
      return { stopReason: 'end_turn' };
    });
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
    });

    await bridge.start();
    await bridge.newSession('/repo');

    await expect(bridge.prompt('session-1', 'summarize')).resolves.toBe('');

    events.close();
    bridge.stop();
  });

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

  it('carries a turn notice ahead of the model text instead of shadowing it', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    session.prompt.mockImplementation(async () => {
      events.push({
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'session-1',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: {
              type: 'text',
              text: 'Only the first 5 skills were loaded.',
            },
            _meta: { source: 'slash_command', turnNotice: true },
          },
        },
      });
      events.push({
        id: 2,
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'session-1',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Model text' },
          },
        },
      });
      events.push(turnCompleteEvent());
      return { stopReason: 'end_turn' };
    });
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
    });

    await bridge.start();
    await bridge.newSession('/repo');

    await expect(bridge.prompt('session-1', 'summarize')).resolves.toBe(
      'Only the first 5 skills were loaded.\n\nModel text',
    );

    events.close();
    bridge.stop();
  });

  it('keeps the turn notice across a response boundary', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    session.prompt.mockImplementation(async () => {
      events.push({
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'session-1',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: {
              type: 'text',
              text: 'Only the first 5 skills were loaded.',
            },
            _meta: { source: 'slash_command', turnNotice: true },
          },
        },
      });
      // Drive the boundary from inside the turn: an out-of-band emit runs
      // before the queued notice is consumed, so it would clear nothing.
      events.push({
        id: 2,
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'session-1',
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'call-1',
            kind: 'read',
            title: 'Read',
            status: 'in_progress',
          },
        },
      });
      events.push({
        id: 3,
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'session-1',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Model text' },
          },
        },
      });
      events.push(turnCompleteEvent());
      return { stopReason: 'end_turn' };
    });
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
    });

    await bridge.start();
    await bridge.newSession('/repo');

    await expect(bridge.prompt('session-1', 'summarize')).resolves.toBe(
      'Only the first 5 skills were loaded.\n\nModel text',
    );

    events.close();
    bridge.stop();
  });

  it('does not add a blank paragraph after a notice-only turn', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    session.prompt.mockImplementation(async () => {
      events.push({
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'session-1',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: {
              type: 'text',
              text: 'Only the first 5 skills were loaded.',
            },
            _meta: { source: 'slash_command', turnNotice: true },
          },
        },
      });
      events.push(turnCompleteEvent());
      return { stopReason: 'end_turn' };
    });
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
    });

    await bridge.start();
    await bridge.newSession('/repo');

    await expect(bridge.prompt('session-1', 'summarize')).resolves.toBe(
      'Only the first 5 skills were loaded.',
    );

    events.close();
    bridge.stop();
  });

  it('ignores emitted slash-command output for another prompt session', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    session.prompt.mockImplementation(async () => {
      bridge.emit('slashCommandOutput', 'session-2', 'Other session output');
      return { stopReason: 'end_turn' };
    });
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
    });

    await bridge.start();
    await bridge.newSession('/repo');

    await expect(bridge.prompt('session-1', 'summarize')).resolves.toBe('');

    events.close();
    bridge.stop();
  });

  it('ignores a turn notice for another prompt session', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    session.prompt.mockImplementation(async () => {
      events.push({
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'session-2',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: {
              type: 'text',
              text: 'Only the first 5 skills were loaded.',
            },
            _meta: { source: 'slash_command', turnNotice: true },
          },
        },
      });
      events.push({
        id: 2,
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'session-1',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Model text' },
          },
        },
      });
      events.push(turnCompleteEvent());
      return { stopReason: 'end_turn' };
    });
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
    });

    await bridge.start();
    await bridge.newSession('/repo');

    await expect(bridge.prompt('session-1', 'summarize')).resolves.toBe(
      'Model text',
    );

    events.close();
    bridge.stop();
  });

  it('ignores an emitted turn notice aimed at another prompt session', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    session.prompt.mockImplementation(async () => {
      // Reach onTurnNotice directly: a session_update for session-2 never gets
      // this far, so only the session filter keeps the notice out.
      bridge.emit(
        'turnNotice',
        'session-2',
        'Only the first 5 skills were loaded.',
      );
      events.push({
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'session-1',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Model text' },
          },
        },
      });
      events.push(turnCompleteEvent());
      return { stopReason: 'end_turn' };
    });
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
    });

    await bridge.start();
    await bridge.newSession('/repo');

    await expect(bridge.prompt('session-1', 'summarize')).resolves.toBe(
      'Model text',
    );

    events.close();
    bridge.stop();
  });

  it('returns only the final turn text after daemon auto-approved tool calls', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    session.prompt.mockImplementation(async () => {
      events.push({
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'session-1',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Let me inspect. ' },
          },
        },
      });
      events.push({
        id: 2,
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'session-1',
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'call-1',
            kind: 'read',
            title: 'Read',
            status: 'in_progress',
          },
        },
      });
      events.push({
        id: 3,
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'session-1',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Final answer.' },
          },
        },
      });
      events.push(turnCompleteEvent());
      return { stopReason: 'end_turn' };
    });
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
    });

    await bridge.start();
    await bridge.newSession('/repo');

    await expect(bridge.prompt('session-1', 'summarize')).resolves.toBe(
      'Final answer.',
    );

    events.close();
    bridge.stop();
  });

  it('treats daemon permission requests as turn boundaries', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    const permissionRequest: RequestPermissionRequest & { requestId: string } =
      {
        requestId: 'req-1',
        sessionId: 'session-1',
        toolCall: {
          toolCallId: 'tool-1',
          kind: 'shell',
          title: 'Run command',
        },
        options: [
          { optionId: 'proceed_once', kind: 'allow_once', name: 'Allow' },
        ],
      } as RequestPermissionRequest & { requestId: string };
    session.prompt.mockImplementation(async () => {
      events.push({
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'session-1',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'I need permission. ' },
          },
        },
      });
      events.push({
        id: 2,
        v: 1,
        type: 'permission_request',
        data: permissionRequest,
      });
      events.push({
        id: 3,
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'session-1',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Final answer.' },
          },
        },
      });
      events.push(turnCompleteEvent());
      return { stopReason: 'end_turn' };
    });
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
    });
    bridge.on('permissionRequest', (event) => {
      void bridge.respondToPermission(event.requestId, {
        outcome: { outcome: 'selected', optionId: 'proceed_once' },
      });
    });

    await bridge.start();
    await bridge.newSession('/repo');

    await expect(bridge.prompt('session-1', 'summarize')).resolves.toBe(
      'Final answer.',
    );

    events.close();
    bridge.stop();
  });

  it('treats daemon plan updates as turn boundaries', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    session.prompt.mockImplementation(async () => {
      events.push({
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'session-1',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Updating todos. ' },
          },
        },
      });
      events.push({
        id: 2,
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'session-1',
          update: {
            sessionUpdate: 'plan',
            entries: [{ content: 'Task', status: 'pending' }],
          },
        },
      });
      events.push({
        id: 3,
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'session-1',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Done.' },
          },
        },
      });
      events.push(turnCompleteEvent());
      return { stopReason: 'end_turn' };
    });
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
    });

    await bridge.start();
    await bridge.newSession('/repo');

    await expect(bridge.prompt('session-1', 'summarize')).resolves.toBe(
      'Done.',
    );

    events.close();
    bridge.stop();
  });

  it('rejects prompt and emits protocol error on turn_error', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    session.prompt.mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          setTimeout(() => {
            events.push({
              v: 1,
              type: 'turn_error',
              data: {
                sessionId: 'session-1',
                message: 'model_overloaded',
                code: 'overloaded',
              },
            });
            reject(new Error('model_overloaded'));
          }, 0);
        }),
    );
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
    });
    const errors = vi.fn();
    bridge.on('error', errors);

    await bridge.start();
    await bridge.newSession('/repo');

    await expect(bridge.prompt('session-1', 'summarize')).rejects.toThrow(
      'model_overloaded',
    );
    expect(errors).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.stringContaining('turn error'),
      }),
    );

    events.close();
    bridge.stop();
  });

  it('does not release the main turn barrier for a background terminal', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    let resolvePrompt!: () => void;
    session.prompt.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolvePrompt = () => resolve({ stopReason: 'end_turn' });
        }),
    );
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
    });
    await bridge.start();
    await bridge.newSession('/repo');
    let finished = false;
    const prompt = bridge.prompt('session-1', 'work').then((result) => {
      finished = true;
      return result;
    });
    await waitFor(() => expect(session.prompt).toHaveBeenCalledOnce());
    events.push({
      v: 1,
      type: 'turn_complete',
      data: {
        promptId: 'background-1',
        backgroundTurn: { turnId: 'background-1' },
      },
    });
    await drainMicrotasks();
    resolvePrompt();
    await drainMicrotasks();
    expect(finished).toBe(false);
    events.push({
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'answer' },
        },
      },
    });
    events.push(turnCompleteEvent());
    await expect(prompt).resolves.toBe('answer');
    events.close();
    bridge.stop();
  });

  it('resolves the turn barrier when a session is cancelled during prompt drain', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    let resolvePrompt: () => void = () => {};
    session.prompt.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolvePrompt = () => resolve({ stopReason: 'end_turn' });
        }),
    );
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
    });

    await bridge.start();
    await bridge.newSession('/repo');

    const promptPromise = bridge.prompt('session-1', 'hello');
    await waitFor(() => expect(session.prompt).toHaveBeenCalledOnce());
    resolvePrompt();
    await bridge.cancelSession('session-1');
    await expect(promptPromise).resolves.toBe('');

    events.close();
    bridge.stop();
  });

  it('emits tool, thought, model, commands, and session lifecycle events', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
    });
    const thoughtChunk = vi.fn();
    const toolCall = vi.fn();
    const modelSwitched = vi.fn();
    const modelSwitchFailed = vi.fn();
    const sessionDied = vi.fn();

    bridge.on('thoughtChunk', thoughtChunk);
    bridge.on('toolCall', toolCall);
    bridge.on('modelSwitched', modelSwitched);
    bridge.on('modelSwitchFailed', modelSwitchFailed);
    bridge.on('sessionDied', sessionDied);

    await bridge.start();
    await bridge.newSession('/repo');

    events.push({
      id: 2,
      v: 1,
      type: 'session_update',
      data: {
        sessionId: 'session-1',
        update: {
          sessionUpdate: 'agent_thought_chunk',
          content: { type: 'text', text: 'thinking' },
        },
      },
    });
    events.push({
      id: 3,
      v: 1,
      type: 'session_update',
      data: {
        sessionId: 'session-1',
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tool-1',
          kind: 'read_file',
          title: 'Read file',
          status: 'completed',
          rawInput: { path: 'README.md' },
        },
      },
    });
    events.push({
      id: 4,
      v: 1,
      type: 'session_update',
      data: {
        sessionId: 'session-1',
        update: {
          sessionUpdate: 'available_commands_update',
          availableCommands: [
            { name: '/help', description: 'Show help', input: null },
            null,
            { description: 'Missing name', input: null },
          ],
        },
      },
    });
    await waitFor(() =>
      expect(bridge.getAvailableCommands('session-1')).toEqual([
        { name: '/help', description: 'Show help', input: null },
      ]),
    );
    expect(bridge.availableCommands).toEqual([
      { name: '/help', description: 'Show help', input: null },
    ]);

    events.push({
      id: 5,
      v: 1,
      type: 'model_switched',
      data: { sessionId: 'session-1', modelId: 'qwen3-coder-plus' },
    });
    events.push({
      id: 6,
      v: 1,
      type: 'model_switch_failed',
      data: {
        sessionId: 'session-1',
        requestedModelId: 'missing-model',
        error: 'not configured',
      },
    });
    events.push({
      id: 7,
      v: 1,
      type: 'session_died',
      data: { sessionId: 'session-1', reason: 'agent exited' },
    });

    await waitFor(() =>
      expect(thoughtChunk).toHaveBeenCalledWith('session-1', 'thinking'),
    );
    expect(toolCall).toHaveBeenCalledWith({
      sessionId: 'session-1',
      toolCallId: 'tool-1',
      kind: 'read_file',
      title: 'Read file',
      status: 'completed',
      rawInput: { path: 'README.md' },
    });
    await waitFor(() =>
      expect(modelSwitched).toHaveBeenCalledWith({
        sessionId: 'session-1',
        modelId: 'qwen3-coder-plus',
      }),
    );
    await waitFor(() =>
      expect(modelSwitchFailed).toHaveBeenCalledWith({
        sessionId: 'session-1',
        requestedModelId: 'missing-model',
        error: 'not configured',
      }),
    );
    await waitFor(() =>
      expect(sessionDied).toHaveBeenCalledWith({
        sessionId: 'session-1',
        reason: 'agent exited',
      }),
    );
    expect(bridge.getAvailableCommands('session-1')).toEqual([]);

    events.close();
  });

  it('keeps available commands scoped per daemon session', async () => {
    const firstEvents = new EventQueue();
    const secondEvents = new EventQueue();
    const firstSession = createFakeSession(firstEvents, 'session-1');
    const secondSession = createFakeSession(secondEvents, 'session-2');
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi
        .fn()
        .mockResolvedValueOnce(firstSession)
        .mockResolvedValueOnce(secondSession),
    });

    await bridge.start();
    await bridge.newSession('/repo');
    await bridge.newSession('/repo');

    firstEvents.push({
      id: 1,
      v: 1,
      type: 'session_update',
      data: {
        sessionId: 'session-1',
        update: {
          sessionUpdate: 'available_commands_update',
          availableCommands: [
            { name: '/one', description: 'First', input: null },
          ],
        },
      },
    });
    secondEvents.push({
      id: 2,
      v: 1,
      type: 'session_update',
      data: {
        sessionId: 'session-2',
        update: {
          sessionUpdate: 'available_commands_update',
          availableCommands: [
            { name: '/two', description: 'Second', input: null },
          ],
        },
      },
    });

    await waitFor(() =>
      expect(bridge.getAvailableCommands('session-2')).toEqual([
        { name: '/two', description: 'Second', input: null },
      ]),
    );
    expect(bridge.getAvailableCommands('session-1')).toEqual([
      { name: '/one', description: 'First', input: null },
    ]);
    expect(bridge.availableCommands).toEqual([
      { name: '/two', description: 'Second', input: null },
    ]);

    secondEvents.push({
      id: 3,
      v: 1,
      type: 'session_died',
      data: { reason: 'gone' },
    });
    await waitFor(() =>
      expect(bridge.getAvailableCommands('session-2')).toEqual([]),
    );
    expect(bridge.availableCommands).toEqual([
      { name: '/one', description: 'First', input: null },
    ]);

    firstEvents.close();
    secondEvents.close();
    bridge.stop();
  });

  it('surfaces command aliases (altNames) carried in the wire snapshot', async () => {
    // The producer carries aliases in _meta.altNames (ACP's extension point); a
    // top-level altNames is also accepted for forward-compat. Both must be lifted
    // onto the stored command so attribution can recognize an aliased command.
    const events = new EventQueue();
    const session = createFakeSession(events);
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
    });

    await bridge.start();
    await bridge.newSession('/repo');

    events.push({
      id: 1,
      v: 1,
      type: 'session_update',
      data: {
        sessionId: 'session-1',
        update: {
          sessionUpdate: 'available_commands_update',
          availableCommands: [
            {
              name: '/compress',
              description: 'Compress context',
              input: null,
              _meta: { altNames: ['summarize'] },
            },
            {
              name: '/auth',
              description: 'Authenticate',
              input: null,
              altNames: ['login', 'connect'],
            },
            { name: '/help', description: 'Show help', input: null },
          ],
        },
      },
    });

    await waitFor(() => {
      const commands = bridge.getAvailableCommands('session-1');
      expect(commands).toHaveLength(3);
      expect(commands[0]).toMatchObject({
        name: '/compress',
        altNames: ['summarize'],
      });
      expect(commands[1]).toMatchObject({
        name: '/auth',
        altNames: ['login', 'connect'],
      });
      // A command with no aliases stays alias-free (the field is omitted).
      expect(commands[2].altNames).toBeUndefined();
    });

    events.close();
    bridge.stop();
  });

  it('drops a command whose altNames is a malformed (non-array) wire value', async () => {
    // isAvailableCommand validates altNames' SHAPE (not just `name`): a malformed
    // payload — e.g. `altNames: 5` — would otherwise survive onto the command and
    // throw at the downstream `altNames.some(...)` recognition site. The malformed
    // entry is rejected; valid commands in the same snapshot are unaffected.
    const events = new EventQueue();
    const session = createFakeSession(events);
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
    });

    await bridge.start();
    await bridge.newSession('/repo');

    events.push({
      id: 1,
      v: 1,
      type: 'session_update',
      data: {
        sessionId: 'session-1',
        update: {
          sessionUpdate: 'available_commands_update',
          availableCommands: [
            { name: '/bad', description: 'malformed', altNames: 5 },
            { name: '/help', description: 'Show help', input: null },
          ],
        },
      },
    });

    await waitFor(() => {
      const commands = bridge.getAvailableCommands('session-1');
      // Only the well-formed command survives; the malformed one is filtered out.
      expect(commands).toHaveLength(1);
      expect(commands[0]!.name).toBe('/help');
    });

    events.close();
    bridge.stop();
  });

  it.each([
    {
      name: 'uses session-scoped permission voting when supported',
      sessionPermissionVote: true,
      sessionMethod: true,
    },
    {
      name: 'uses legacy permission voting for older daemons',
      sessionPermissionVote: false,
      sessionMethod: true,
    },
    {
      name: 'uses legacy permission voting for older clients',
      sessionPermissionVote: true,
      sessionMethod: false,
    },
  ])('$name', async ({ sessionPermissionVote, sessionMethod }) => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    const scopedVote = session.respondToSessionPermission;
    if (!sessionMethod) {
      delete (session as { respondToSessionPermission?: unknown })
        .respondToSessionPermission;
    }
    if (sessionPermissionVote && sessionMethod) {
      session.respondToPermission.mockResolvedValue(false);
    }
    const expectedVote =
      sessionPermissionVote && sessionMethod
        ? scopedVote
        : session.respondToPermission;
    const unexpectedVote =
      expectedVote === scopedVote ? session.respondToPermission : scopedVote;
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
      sessionPermissionVote,
    });
    const permissionRequest = vi.fn();
    bridge.on('permissionRequest', permissionRequest);

    await bridge.start();
    await bridge.newSession('/repo');

    const request: RequestPermissionRequest & { requestId: string } = {
      requestId: 'req-1',
      sessionId: 'session-1',
      toolCall: {
        toolCallId: 'tool-1',
        kind: 'edit',
        title: 'Edit file',
        rawInput: {},
      },
      options: [
        { optionId: 'proceed_once', kind: 'allow_once', name: 'Allow' },
      ],
    } as RequestPermissionRequest & { requestId: string };
    events.push({
      id: 6,
      v: 1,
      type: 'permission_request',
      data: request,
    });

    await waitFor(() =>
      expect(permissionRequest).toHaveBeenCalledWith({
        requestId: 'req-1',
        sessionId: 'session-1',
        request,
      }),
    );

    const response: RequestPermissionResponse = {
      outcome: { outcome: 'selected', optionId: 'proceed_once' },
    };
    await expect(bridge.respondToPermission('req-1', response)).resolves.toBe(
      true,
    );
    expect(expectedVote).toHaveBeenCalledWith('req-1', response);
    expect(unexpectedVote).not.toHaveBeenCalled();
    await expect(bridge.respondToPermission('req-1', response)).resolves.toBe(
      false,
    );

    const resolved = vi.fn();
    bridge.on('permissionResolved', resolved);
    events.push({
      id: 7,
      v: 1,
      type: 'permission_resolved',
      data: { requestId: 'req-1', outcome: response.outcome },
    });
    await waitFor(() =>
      expect(resolved).toHaveBeenCalledWith({
        requestId: 'req-1',
        outcome: response.outcome,
      }),
    );
    await expect(bridge.respondToPermission('req-1', response)).resolves.toBe(
      false,
    );

    events.push({
      id: 8,
      v: 1,
      type: 'permission_request',
      data: request,
    });
    await waitFor(() => expect(permissionRequest).toHaveBeenCalledTimes(2));
    let staleResponse: Promise<boolean> | undefined;
    bridge.once('sessionDied', () => {
      staleResponse = bridge.respondToPermission('req-1', response);
    });
    events.push({
      id: 9,
      v: 1,
      type: 'session_died',
      data: { reason: 'gone' },
    });
    await waitFor(() => expect(staleResponse).toBeDefined());
    await expect(staleResponse).resolves.toBe(false);

    events.close();
    bridge.stop();
  });

  it('rejects malformed permission resolution outcomes', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
    });
    const permissionRequest = vi.fn();
    const permissionResolved = vi.fn();
    const errors = vi.fn();
    bridge.on('permissionRequest', permissionRequest);
    bridge.on('permissionResolved', permissionResolved);
    bridge.on('error', errors);

    await bridge.start();
    await bridge.newSession('/repo');

    events.push({
      id: 10,
      v: 1,
      type: 'permission_request',
      data: {
        requestId: 'req-bad-outcome',
        toolCall: {
          toolCallId: 'tool-1',
          kind: 'edit',
          title: 'Edit file',
          rawInput: {},
        },
        options: [
          { optionId: 'proceed_once', kind: 'allow_once', name: 'Allow' },
        ],
      },
    });
    await waitFor(() => expect(permissionRequest).toHaveBeenCalledOnce());

    events.push({
      id: 11,
      v: 1,
      type: 'permission_resolved',
      data: {
        requestId: 'req-bad-outcome',
        outcome: { outcome: 'selected' },
      },
    });

    await waitFor(() =>
      expect(errors).toHaveBeenCalledWith(
        expect.objectContaining({
          message: 'Malformed daemon permission_resolved outcome',
        }),
      ),
    );
    expect(permissionResolved).not.toHaveBeenCalled();

    events.close();
    bridge.stop();
  });

  it('ignores permission resolution events from non-owning sessions', async () => {
    const firstEvents = new EventQueue();
    const secondEvents = new EventQueue();
    const firstSession = createFakeSession(firstEvents, 'session-1');
    const secondSession = createFakeSession(secondEvents, 'session-2');
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi
        .fn()
        .mockResolvedValueOnce(firstSession)
        .mockResolvedValueOnce(secondSession),
    });
    const permissionResolved = vi.fn();
    const permissionRequest = vi.fn();
    const errors = vi.fn();
    bridge.on('permissionRequest', permissionRequest);
    bridge.on('permissionResolved', permissionResolved);
    bridge.on('error', errors);

    await bridge.start();
    await bridge.newSession('/repo');
    await bridge.newSession('/repo');

    firstEvents.push({
      id: 1,
      v: 1,
      type: 'permission_request',
      data: {
        requestId: 'req-1',
        toolCall: {
          toolCallId: 'tool-1',
          kind: 'edit',
          title: 'Edit file',
          rawInput: {},
        },
        options: [
          { optionId: 'proceed_once', kind: 'allow_once', name: 'Allow' },
        ],
      },
    });
    await waitFor(() => expect(permissionRequest).toHaveBeenCalledOnce());
    await expect(
      bridge.respondToPermission('req-1', {
        outcome: { outcome: 'selected', optionId: 'proceed_once' },
      }),
    ).resolves.toBe(true);

    secondEvents.push({
      id: 2,
      v: 1,
      type: 'permission_resolved',
      data: { requestId: 'req-1', outcome: { outcome: 'selected' } },
    });

    await waitFor(() =>
      expect(errors).toHaveBeenCalledWith(
        expect.objectContaining({
          message: expect.stringContaining('non-owning session session-2'),
        }),
      ),
    );
    expect(permissionResolved).not.toHaveBeenCalled();
    expect(firstSession.respondToPermission).toHaveBeenCalledWith('req-1', {
      outcome: { outcome: 'selected', optionId: 'proceed_once' },
    });
    expect(secondSession.respondToPermission).not.toHaveBeenCalled();
    await expect(
      bridge.respondToPermission('req-1', {
        outcome: { outcome: 'selected', optionId: 'proceed_once' },
      }),
    ).resolves.toBe(false);

    firstEvents.close();
    secondEvents.close();
    bridge.stop();
  });

  it('replaces duplicate daemon sessions and clears stale ownership state', async () => {
    const firstEvents = new EventQueue();
    const secondEvents = new EventQueue();
    const firstSession = createFakeSession(firstEvents, 'session-1');
    firstSession.events.mockImplementation(() => firstEvents);
    const secondSession = createFakeSession(secondEvents, 'session-1');
    secondSession.prompt.mockResolvedValue({ stopReason: 'end_turn' });
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi
        .fn()
        .mockResolvedValueOnce(firstSession)
        .mockResolvedValueOnce(secondSession),
    });
    const sessionDied = vi.fn();
    const permissionRequest = vi.fn();
    bridge.on('sessionDied', sessionDied);
    bridge.on('permissionRequest', permissionRequest);

    await bridge.start();
    await bridge.newSession('/repo');

    firstEvents.push({
      id: 1,
      v: 1,
      type: 'permission_request',
      data: {
        requestId: 'req-1',
        toolCall: {
          toolCallId: 'tool-1',
          kind: 'edit',
          title: 'Edit file',
          rawInput: {},
        },
        options: [
          { optionId: 'proceed_once', kind: 'allow_once', name: 'Allow' },
        ],
      },
    });
    await waitFor(() => expect(permissionRequest).toHaveBeenCalledOnce());
    await expect(
      bridge.respondToPermission('req-1', {
        outcome: { outcome: 'selected', optionId: 'proceed_once' },
      }),
    ).resolves.toBe(true);

    await expect(bridge.newSession('/repo')).resolves.toBe('session-1');

    await waitFor(() =>
      expect(sessionDied).toHaveBeenCalledWith({
        sessionId: 'session-1',
        reason: 'session_replaced',
      }),
    );
    await waitFor(() => expect(firstSession.cancel).toHaveBeenCalledOnce());
    await expect(
      bridge.respondToPermission('req-1', {
        outcome: { outcome: 'selected', optionId: 'proceed_once' },
      }),
    ).resolves.toBe(false);

    firstEvents.push({
      id: 2,
      v: 1,
      type: 'session_died',
      data: { reason: 'old pump finished late' },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(sessionDied).toHaveBeenCalledTimes(1);
    const promptPromise = bridge.prompt('session-1', 'still alive');
    secondEvents.push(turnCompleteEvent());
    await expect(promptPromise).resolves.toBe('');
    expect(secondSession.prompt).toHaveBeenCalledOnce();

    firstEvents.close();
    secondEvents.close();
    bridge.stop();
  });

  it('rejects unknown sessions and concurrent prompts for one session', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    let resolvePrompt: () => void = () => {};
    session.prompt.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolvePrompt = () => resolve({ stopReason: 'end_turn' });
        }),
    );
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
    });
    const promptComplete = vi.fn();
    bridge.on('promptComplete', promptComplete);

    await bridge.start();
    await bridge.newSession('/repo');

    await expect(bridge.cancelSession('missing')).rejects.toThrow(
      'No daemon session bound for missing',
    );
    await expect(bridge.prompt('missing', 'hello')).rejects.toThrow(
      'No daemon session bound for missing',
    );
    await expect(
      bridge.setSessionModel('missing', 'qwen3-coder-plus'),
    ).rejects.toThrow('No daemon session bound for missing');

    const firstPrompt = bridge.prompt('session-1', 'first');
    await waitFor(() => expect(session.prompt).toHaveBeenCalledOnce());
    await expect(bridge.prompt('session-1', 'second')).rejects.toThrow(
      'Prompt already in flight for daemon session session-1',
    );
    resolvePrompt();
    events.push(turnCompleteEvent());
    await expect(firstPrompt).resolves.toBe('');
    expect(promptComplete).toHaveBeenCalledWith({
      sessionId: 'session-1',
      text: '',
      stopReason: 'end_turn',
    });

    events.close();
    bridge.stop();
  });

  it('stores channel images so the daemon can replay them to Web Shell', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    session.uploadAttachment
      .mockResolvedValueOnce({
        type: 'image',
        attachmentId: 'image.png',
        mimeType: 'image/png',
        size: 12,
      })
      .mockResolvedValueOnce({
        type: 'image',
        attachmentId: 'image-2.jpeg',
        mimeType: 'image/jpeg',
        size: 13,
      });
    session.prompt.mockImplementation(
      (_req: unknown, signal?: AbortSignal) =>
        new Promise((_resolve, reject) => {
          signal?.addEventListener(
            'abort',
            () => reject(new DOMException('aborted', 'AbortError')),
            { once: true },
          );
        }),
    );
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
      sessionAttachments: true,
    });

    await bridge.start();
    await bridge.newSession('/repo');

    const promptPromise = bridge.prompt('session-1', 'describe', {
      images: [
        { data: 'AQID', mimeType: 'image/png' },
        { data: 'BAUG', mimeType: 'image/jpeg' },
      ],
    });
    await waitFor(() => expect(session.prompt).toHaveBeenCalledOnce());
    expect(session.uploadAttachment).toHaveBeenNthCalledWith(
      1,
      expect.any(Blob),
      'image.png',
      'image/png',
      expect.any(AbortSignal),
    );
    expect(session.uploadAttachment).toHaveBeenNthCalledWith(
      2,
      expect.any(Blob),
      'image-2.jpeg',
      'image/jpeg',
      expect.any(AbortSignal),
    );
    const firstBlob = session.uploadAttachment.mock.calls[0]![0] as Blob;
    const secondBlob = session.uploadAttachment.mock.calls[1]![0] as Blob;
    expect(Buffer.from(await firstBlob.arrayBuffer())).toEqual(
      Buffer.from([1, 2, 3]),
    );
    expect(Buffer.from(await secondBlob.arrayBuffer())).toEqual(
      Buffer.from([4, 5, 6]),
    );
    expect(session.prompt).toHaveBeenCalledWith(
      {
        prompt: [
          {
            type: 'image',
            attachmentId: 'image.png',
            mimeType: 'image/png',
            size: 12,
          },
          {
            type: 'image',
            attachmentId: 'image-2.jpeg',
            mimeType: 'image/jpeg',
            size: 13,
          },
          { type: 'text', text: 'describe' },
        ],
        _meta: { [CHANNEL_PROMPT_META_KEY]: true },
      },
      expect.any(AbortSignal),
    );

    events.push({
      id: 10,
      v: 1,
      type: 'session_died',
      data: { reason: 'agent exited' },
    });
    await expect(promptPromise).rejects.toThrow('aborted');

    events.close();
    bridge.stop();
  });

  it('releases prompt state when a channel image upload fails', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    session.uploadAttachment
      .mockRejectedValueOnce(new Error('upload failed'))
      .mockResolvedValueOnce({
        type: 'image',
        attachmentId: 'image.png',
        mimeType: 'image/png',
        size: 12,
      });
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
      sessionAttachments: true,
    });

    await bridge.start();
    await bridge.newSession('/repo');

    await expect(
      bridge.prompt('session-1', 'first', {
        images: [{ data: 'first-image', mimeType: 'image/png' }],
      }),
    ).rejects.toThrow('upload failed');
    expect(bridge.listSessions()).toEqual([
      {
        sessionId: 'session-1',
        workspaceCwd: '/repo',
        hasActivePrompt: false,
      },
    ]);
    await expect(
      bridge.prompt('session-1', 'second', {
        images: [{ data: 'second-image', mimeType: 'image/png' }],
      }),
    ).resolves.toBe('');

    events.close();
    bridge.stop();
  });

  it('removes uploaded channel images when a later upload fails', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    session.uploadAttachment
      .mockResolvedValueOnce({
        type: 'image',
        attachmentId: 'image.png',
        mimeType: 'image/png',
        size: 12,
      })
      .mockRejectedValueOnce(new Error('second upload failed'));
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
      sessionAttachments: true,
    });

    await bridge.start();
    await bridge.newSession('/repo');

    await expect(
      bridge.prompt('session-1', 'describe', {
        images: [
          { data: 'first-image', mimeType: 'image/png' },
          { data: 'second-image', mimeType: 'image/jpeg' },
        ],
      }),
    ).rejects.toThrow('second upload failed');
    expect(session.removeAttachment).toHaveBeenCalledWith('image.png');

    events.close();
    bridge.stop();
  });

  it('releases prompt state before a failed upload rollback settles', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    session.uploadAttachment
      .mockResolvedValueOnce({
        type: 'image',
        attachmentId: 'image.png',
        mimeType: 'image/png',
        size: 12,
      })
      .mockRejectedValueOnce(new Error('second upload failed'));
    let resolveRemoval: (removed: boolean) => void = () => {};
    session.removeAttachment.mockReturnValueOnce(
      new Promise<boolean>((resolve) => {
        resolveRemoval = resolve;
      }),
    );
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
      sessionAttachments: true,
    });

    await bridge.start();
    await bridge.newSession('/repo');

    const promptPromise = bridge.prompt('session-1', 'describe', {
      images: [
        { data: 'first-image', mimeType: 'image/png' },
        { data: 'second-image', mimeType: 'image/jpeg' },
      ],
    });
    await waitFor(() =>
      expect(session.removeAttachment).toHaveBeenCalledOnce(),
    );
    expect(bridge.listSessions()[0]?.hasActivePrompt).toBe(false);
    resolveRemoval(true);
    await expect(promptPromise).rejects.toThrow('second upload failed');

    events.close();
    bridge.stop();
  });

  it('normalizes channel image MIME types before uploading', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    session.uploadAttachment.mockResolvedValueOnce({
      type: 'image',
      attachmentId: 'image.png',
      mimeType: 'image/png',
      size: 12,
    });
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
      sessionAttachments: true,
    });

    await bridge.start();
    await bridge.newSession('/repo');

    await bridge.prompt('session-1', 'describe', {
      images: [{ data: 'base64-image', mimeType: 'IMAGE/PNG; charset=binary' }],
    });
    expect(session.uploadAttachment).toHaveBeenCalledWith(
      expect.any(Blob),
      'image.png',
      'image/png',
      expect.any(AbortSignal),
    );

    events.close();
    bridge.stop();
  });

  it('normalizes the image/jpg alias before uploading', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    session.uploadAttachment
      .mockResolvedValueOnce({
        type: 'image',
        attachmentId: 'image.png',
        mimeType: 'image/png',
        size: 12,
      })
      .mockResolvedValueOnce({
        type: 'image',
        attachmentId: 'image-2.jpeg',
        mimeType: 'image/jpeg',
        size: 13,
      });
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
      sessionAttachments: true,
    });

    await bridge.start();
    await bridge.newSession('/repo');

    await bridge.prompt('session-1', 'describe', {
      images: [
        { data: 'AQID', mimeType: 'image/png' },
        { data: 'BAUG', mimeType: 'Image/JPG' },
      ],
    });
    expect(session.uploadAttachment).toHaveBeenNthCalledWith(
      2,
      expect.any(Blob),
      'image-2.jpeg',
      'image/jpeg',
      expect.any(AbortSignal),
    );
    expect(session.prompt).toHaveBeenCalledWith(
      {
        prompt: [
          {
            type: 'image',
            attachmentId: 'image.png',
            mimeType: 'image/png',
            size: 12,
          },
          {
            type: 'image',
            attachmentId: 'image-2.jpeg',
            mimeType: 'image/jpeg',
            size: 13,
          },
          { type: 'text', text: 'describe' },
        ],
        _meta: { [CHANNEL_PROMPT_META_KEY]: true },
      },
      expect.any(AbortSignal),
    );

    events.close();
    bridge.stop();
  });

  it('skips channel images with unrecognized MIME subtypes instead of failing the turn', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    session.uploadAttachment.mockResolvedValueOnce({
      type: 'image',
      attachmentId: 'image.png',
      mimeType: 'image/png',
      size: 12,
    });
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
      sessionAttachments: true,
    });

    await bridge.start();
    await bridge.newSession('/repo');

    let skippedWarning = '';
    try {
      await bridge.prompt('session-1', 'describe', {
        images: [
          { data: 'AQID', mimeType: 'image/png' },
          { data: 'BAUG', mimeType: 'image/tiff' },
        ],
      });
      skippedWarning = stderr.mock.calls.join('');
    } finally {
      stderr.mockRestore();
    }
    expect(session.uploadAttachment).toHaveBeenCalledOnce();
    expect(skippedWarning).toContain('image/tiff');
    expect(skippedWarning).toContain('for session session-1');
    expect(session.prompt).toHaveBeenCalledWith(
      {
        prompt: [
          {
            type: 'image',
            attachmentId: 'image.png',
            mimeType: 'image/png',
            size: 12,
          },
          { type: 'text', text: 'describe' },
        ],
        _meta: { [CHANNEL_PROMPT_META_KEY]: true },
      },
      expect.any(AbortSignal),
    );

    events.close();
    bridge.stop();
  });

  it('skips channel images above the daemon attachment size limit instead of failing the turn', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    session.uploadAttachment.mockResolvedValueOnce({
      type: 'image',
      attachmentId: 'image.png',
      mimeType: 'image/png',
      size: 12,
    });
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
      sessionAttachments: true,
    });

    await bridge.start();
    await bridge.newSession('/repo');

    let skippedWarning = '';
    try {
      await bridge.prompt('session-1', 'describe', {
        images: [
          { data: 'AQID', mimeType: 'image/png' },
          {
            data: Buffer.alloc(8 * 1024 * 1024 + 1, 1).toString('base64'),
            mimeType: 'image/jpeg',
          },
        ],
      });
      skippedWarning = stderr.mock.calls.join('');
    } finally {
      stderr.mockRestore();
    }
    expect(session.uploadAttachment).toHaveBeenCalledOnce();
    expect(skippedWarning).toContain('image/jpeg');
    expect(skippedWarning).toContain('for session session-1');
    expect(session.prompt).toHaveBeenCalledWith(
      {
        prompt: [
          {
            type: 'image',
            attachmentId: 'image.png',
            mimeType: 'image/png',
            size: 12,
          },
          { type: 'text', text: 'describe' },
        ],
        _meta: { [CHANNEL_PROMPT_META_KEY]: true },
      },
      expect.any(AbortSignal),
    );

    events.close();
    bridge.stop();
  });

  it('skips channel images that decode to zero bytes instead of failing the turn', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    session.uploadAttachment.mockResolvedValueOnce({
      type: 'image',
      attachmentId: 'image.png',
      mimeType: 'image/png',
      size: 12,
    });
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
      sessionAttachments: true,
    });

    await bridge.start();
    await bridge.newSession('/repo');

    let skippedWarning = '';
    try {
      await bridge.prompt('session-1', 'describe', {
        images: [
          { data: 'AQID', mimeType: 'image/png' },
          // Invalid base64 decodes to zero bytes; the daemon attachment
          // store rejects empty images with 400, which would fail the
          // whole turn.
          { data: 'A', mimeType: 'image/jpeg' },
        ],
      });
      skippedWarning = stderr.mock.calls.join('');
    } finally {
      stderr.mockRestore();
    }
    expect(session.uploadAttachment).toHaveBeenCalledOnce();
    expect(skippedWarning).toContain('image/jpeg');
    expect(skippedWarning).toContain('for session session-1');
    expect(session.prompt).toHaveBeenCalledWith(
      {
        prompt: [
          {
            type: 'image',
            attachmentId: 'image.png',
            mimeType: 'image/png',
            size: 12,
          },
          { type: 'text', text: 'describe' },
        ],
        _meta: { [CHANNEL_PROMPT_META_KEY]: true },
      },
      expect.any(AbortSignal),
    );

    events.close();
    bridge.stop();
  });

  it('uploads a channel image at exactly the daemon attachment size limit', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    session.uploadAttachment.mockResolvedValueOnce({
      type: 'image',
      attachmentId: 'image.png',
      mimeType: 'image/png',
      size: 8 * 1024 * 1024,
    });
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
      sessionAttachments: true,
    });

    await bridge.start();
    await bridge.newSession('/repo');

    await bridge.prompt('session-1', 'describe', {
      images: [
        {
          data: Buffer.alloc(8 * 1024 * 1024, 1).toString('base64'),
          mimeType: 'image/png',
        },
      ],
    });
    expect(session.uploadAttachment).toHaveBeenCalledOnce();

    events.close();
    bridge.stop();
  });

  it('rejects oversized channel images from the base64 length without decoding them', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const bufferFrom = vi.spyOn(Buffer, 'from');
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
      sessionAttachments: true,
    });

    await bridge.start();
    await bridge.newSession('/repo');

    const oversized = Buffer.alloc(8 * 1024 * 1024 + 1, 1).toString('base64');
    bufferFrom.mockClear();
    let decodedOversized = false;
    try {
      await bridge.prompt('session-1', 'describe', {
        images: [{ data: oversized, mimeType: 'image/jpeg' }],
      });
      decodedOversized = bufferFrom.mock.calls.some(
        (call) => call[0] === oversized,
      );
    } finally {
      stderr.mockRestore();
      bufferFrom.mockRestore();
    }
    expect(session.uploadAttachment).not.toHaveBeenCalled();
    expect(decodedOversized).toBe(false);

    events.close();
    bridge.stop();
  });

  it('skips malformed-padded channel images that decode past the size limit', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    session.uploadAttachment.mockRejectedValue(
      new Error('daemon 413: Request body too large (max 8 MiB)'),
    );
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
      sessionAttachments: true,
    });

    await bridge.start();
    await bridge.newSession('/repo');

    // Node's lenient base64 decoder ignores trailing padding that does not
    // complete a quantum, so both inputs decode to the 8 MiB limit plus one
    // byte even though a padding-counting length estimate stays at the limit.
    const malformedOnePad = 'A'.repeat(11184812) + '=';
    const malformedTwoPad = 'A'.repeat(11184812) + '==';
    let skippedWarning = '';
    try {
      await bridge.prompt('session-1', 'describe', {
        images: [
          { data: malformedOnePad, mimeType: 'image/png' },
          { data: malformedTwoPad, mimeType: 'image/jpeg' },
        ],
      });
      skippedWarning = stderr.mock.calls.join('');
    } finally {
      stderr.mockRestore();
    }
    expect(session.uploadAttachment).not.toHaveBeenCalled();
    expect(skippedWarning).toContain('above the daemon attachment size limit');
    expect(session.prompt).toHaveBeenCalledWith(
      {
        prompt: [{ type: 'text', text: 'describe' }],
        _meta: { [CHANNEL_PROMPT_META_KEY]: true },
      },
      expect.any(AbortSignal),
    );

    events.close();
    bridge.stop();
  });

  it('keeps prompt images inline when the daemon lacks session attachments', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
    });

    await bridge.start();
    await bridge.newSession('/repo');

    await bridge.prompt('session-1', 'describe', {
      images: [
        { data: 'AQID', mimeType: 'image/png' },
        { data: 'BAUG', mimeType: 'image/jpeg' },
      ],
    });
    expect(session.uploadAttachment).not.toHaveBeenCalled();
    expect(session.prompt).toHaveBeenCalledWith(
      {
        prompt: [
          { type: 'image', data: 'AQID', mimeType: 'image/png' },
          { type: 'image', data: 'BAUG', mimeType: 'image/jpeg' },
          { type: 'text', text: 'describe' },
        ],
        _meta: { [CHANNEL_PROMPT_META_KEY]: true },
      },
      expect.any(AbortSignal),
    );

    events.close();
    bridge.stop();
  });

  it('keeps legacy session clients compatible when attachment methods are absent', async () => {
    const events = new EventQueue();
    const prompt = vi.fn().mockResolvedValue({});
    const legacySession = {
      sessionId: 'session-1',
      workspaceCwd: '/repo',
      lastEventId: undefined,
      prompt,
      events: vi.fn(() => events),
      cancel: vi.fn().mockResolvedValue(undefined),
      setModel: vi.fn().mockResolvedValue({}),
      respondToPermission: vi.fn().mockResolvedValue(true),
    };
    const sessionFactory = async (): Promise<DaemonChannelSessionClient> =>
      legacySession;
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory,
      sessionAttachments: true,
    });

    await bridge.start();
    await bridge.newSession('/repo');

    await bridge.prompt('session-1', 'describe', {
      images: [{ data: 'AQID', mimeType: 'image/png' }],
    });
    expect(prompt).toHaveBeenCalledWith(
      {
        prompt: [
          { type: 'image', data: 'AQID', mimeType: 'image/png' },
          { type: 'text', text: 'describe' },
        ],
        _meta: { [CHANNEL_PROMPT_META_KEY]: true },
      },
      expect.any(AbortSignal),
    );

    events.close();
    bridge.stop();
  });

  it('bounds the inline image payload for daemons without session attachments', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
    });

    await bridge.start();
    await bridge.newSession('/repo');

    // Three of these inflate to ~14 MiB of base64, past the daemon's
    // 10mb prompt-body limit, so only the first fits the inline budget.
    const large = Buffer.alloc(3.5 * 1024 * 1024, 1).toString('base64');
    let skippedWarning = '';
    try {
      await bridge.prompt('session-1', 'describe', {
        images: [
          { data: large, mimeType: 'image/png' },
          { data: large, mimeType: 'image/jpeg' },
          { data: large, mimeType: 'image/webp' },
        ],
      });
      skippedWarning = stderr.mock.calls.join('');
    } finally {
      stderr.mockRestore();
    }
    expect(session.uploadAttachment).not.toHaveBeenCalled();
    expect(skippedWarning).toContain('image/jpeg');
    expect(skippedWarning).toContain('for session session-1');
    const promptCall = session.prompt.mock.calls[0]?.[0] as {
      prompt: Array<Record<string, unknown>>;
    };
    expect(
      promptCall.prompt.filter((block) => block['type'] === 'image'),
    ).toEqual([{ type: 'image', data: large, mimeType: 'image/png' }]);
    expect(promptCall.prompt).toContainEqual({
      type: 'text',
      text: 'describe',
    });

    events.close();
    bridge.stop();
  });

  it('names the inline budget when skipping oversized inline channel images', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
    });

    await bridge.start();
    await bridge.newSession('/repo');

    // A daemon without session_attachments has no attachment store, so the
    // skip line must name the inline budget, not the store's size limit.
    const oversized = Buffer.alloc(8 * 1024 * 1024 + 1, 1).toString('base64');
    let skippedWarning = '';
    try {
      await bridge.prompt('session-1', 'describe', {
        images: [{ data: oversized, mimeType: 'image/jpeg' }],
      });
      skippedWarning = stderr.mock.calls.join('');
    } finally {
      stderr.mockRestore();
    }
    expect(skippedWarning).toContain('above the inline image budget');
    expect(skippedWarning).not.toContain(
      'above the daemon attachment size limit',
    );
    expect(session.prompt).toHaveBeenCalledWith(
      {
        prompt: [{ type: 'text', text: 'describe' }],
        _meta: { [CHANNEL_PROMPT_META_KEY]: true },
      },
      expect.any(AbortSignal),
    );

    events.close();
    bridge.stop();
  });

  it('skips inline channel images that decode to nothing', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
    });

    await bridge.start();
    await bridge.newSession('/repo');

    let skippedWarning = '';
    try {
      await bridge.prompt('session-1', 'describe', {
        images: [{ data: 'A', mimeType: 'image/png' }],
      });
      skippedWarning = stderr.mock.calls.join('');
    } finally {
      stderr.mockRestore();
    }
    expect(skippedWarning).toContain('image/png');
    expect(session.prompt).toHaveBeenCalledWith(
      {
        prompt: [{ type: 'text', text: 'describe' }],
        _meta: { [CHANNEL_PROMPT_META_KEY]: true },
      },
      expect.any(AbortSignal),
    );

    events.close();
    bridge.stop();
  });

  it('uploads a legacy-only prompt image pair', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    session.uploadAttachment.mockResolvedValueOnce({
      type: 'image',
      attachmentId: 'image.png',
      mimeType: 'image/png',
      size: 12,
    });
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
      sessionAttachments: true,
    });

    await bridge.start();
    await bridge.newSession('/repo');

    await bridge.prompt('session-1', 'describe', {
      imageBase64: 'AQID',
      imageMimeType: 'image/png',
    });
    expect(session.uploadAttachment).toHaveBeenCalledWith(
      expect.any(Blob),
      'image.png',
      'image/png',
      expect.any(AbortSignal),
    );

    events.close();
    bridge.stop();
  });

  it('uploads the legacy pair when images is empty', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    session.uploadAttachment.mockResolvedValueOnce({
      type: 'image',
      attachmentId: 'image.png',
      mimeType: 'image/png',
      size: 12,
    });
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
      sessionAttachments: true,
    });

    await bridge.start();
    await bridge.newSession('/repo');

    await bridge.prompt('session-1', 'describe', {
      images: [],
      imageBase64: 'AQID',
      imageMimeType: 'image/png',
    });
    expect(session.uploadAttachment).toHaveBeenCalledWith(
      expect.any(Blob),
      'image.png',
      'image/png',
      expect.any(AbortSignal),
    );

    events.close();
    bridge.stop();
  });

  it('drops malformed prompt image entries instead of failing the turn', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    session.uploadAttachment.mockResolvedValueOnce({
      type: 'image',
      attachmentId: 'image.png',
      mimeType: 'image/png',
      size: 12,
    });
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
      sessionAttachments: true,
    });

    await bridge.start();
    await bridge.newSession('/repo');

    await bridge.prompt('session-1', 'describe', {
      images: [
        { data: 'AQID', mimeType: 'image/png' },
        // Extension adapters are out-of-contract input: entries can lack
        // fields the type declares required, be empty, or be null.
        { data: 'BAUG' } as ChannelPromptImage,
        { mimeType: 'image/jpeg' } as ChannelPromptImage,
        { data: '', mimeType: 'image/webp' },
        { data: 'BAUG', mimeType: '' },
        null as unknown as ChannelPromptImage,
      ],
    });
    expect(session.uploadAttachment).toHaveBeenCalledOnce();
    expect(session.prompt).toHaveBeenCalledWith(
      {
        prompt: [
          {
            type: 'image',
            attachmentId: 'image.png',
            mimeType: 'image/png',
            size: 12,
          },
          { type: 'text', text: 'describe' },
        ],
        _meta: { [CHANNEL_PROMPT_META_KEY]: true },
      },
      expect.any(AbortSignal),
    );

    events.close();
    bridge.stop();
  });

  it('skips channel images whose MIME type is not an image type', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    session.uploadAttachment.mockResolvedValueOnce({
      type: 'image',
      attachmentId: 'image.png',
      mimeType: 'image/png',
      size: 12,
    });
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
      sessionAttachments: true,
    });

    await bridge.start();
    await bridge.newSession('/repo');

    let skippedWarning = '';
    try {
      await bridge.prompt('session-1', 'describe', {
        images: [
          { data: 'AQID', mimeType: 'image/png' },
          { data: 'BAUG', mimeType: 'audio/png' },
        ],
      });
      skippedWarning = stderr.mock.calls.join('');
    } finally {
      stderr.mockRestore();
    }
    expect(session.uploadAttachment).toHaveBeenCalledOnce();
    expect(skippedWarning).toContain('audio/png');
    expect(session.prompt).toHaveBeenCalledWith(
      {
        prompt: [
          {
            type: 'image',
            attachmentId: 'image.png',
            mimeType: 'image/png',
            size: 12,
          },
          { type: 'text', text: 'describe' },
        ],
        _meta: { [CHANNEL_PROMPT_META_KEY]: true },
      },
      expect.any(AbortSignal),
    );

    events.close();
    bridge.stop();
  });

  it('uploads channel images concurrently and keeps prompt order', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    let releaseFirst: ((value: Record<string, unknown>) => void) | undefined;
    session.uploadAttachment
      .mockImplementationOnce(
        () =>
          new Promise<Record<string, unknown>>((resolve) => {
            releaseFirst = resolve;
          }),
      )
      .mockResolvedValueOnce({
        type: 'image',
        attachmentId: 'image-2.jpeg',
        mimeType: 'image/jpeg',
        size: 13,
      });
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
      sessionAttachments: true,
    });

    await bridge.start();
    await bridge.newSession('/repo');

    const promptPromise = bridge.prompt('session-1', 'describe', {
      images: [
        { data: 'AQID', mimeType: 'image/png' },
        { data: 'BAUG', mimeType: 'image/jpeg' },
      ],
    });
    // Sequential uploads would not start the second one while the first is
    // still pending.
    await waitFor(() =>
      expect(session.uploadAttachment).toHaveBeenCalledTimes(2),
    );
    releaseFirst?.({
      type: 'image',
      attachmentId: 'image.png',
      mimeType: 'image/png',
      size: 12,
    });
    await promptPromise;
    expect(session.prompt).toHaveBeenCalledWith(
      {
        prompt: [
          {
            type: 'image',
            attachmentId: 'image.png',
            mimeType: 'image/png',
            size: 12,
          },
          {
            type: 'image',
            attachmentId: 'image-2.jpeg',
            mimeType: 'image/jpeg',
            size: 13,
          },
          { type: 'text', text: 'describe' },
        ],
        _meta: { [CHANNEL_PROMPT_META_KEY]: true },
      },
      expect.any(AbortSignal),
    );

    events.close();
    bridge.stop();
  });

  it('removes uploaded channel images when cancelled before prompt admission', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    let finishUpload!: (value: Record<string, unknown>) => void;
    session.uploadAttachment.mockImplementationOnce(
      () =>
        new Promise<Record<string, unknown>>((resolve) => {
          finishUpload = resolve;
        }),
    );
    session.prompt.mockImplementationOnce(async (_request, signal) => {
      signal?.throwIfAborted();
      return {};
    });
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
      sessionAttachments: true,
    });

    await bridge.start();
    await bridge.newSession('/repo');

    const promptPromise = bridge.prompt('session-1', 'describe', {
      images: [{ data: 'AQID', mimeType: 'image/png' }],
    });
    await waitFor(() =>
      expect(session.uploadAttachment).toHaveBeenCalledOnce(),
    );
    finishUpload({
      type: 'image',
      attachmentId: 'image.png',
      mimeType: 'image/png',
      size: 3,
    });
    await bridge.cancelSession('session-1');

    await expect(promptPromise).rejects.toThrow('aborted');
    expect(session.prompt).not.toHaveBeenCalled();
    expect(session.removeAttachment).toHaveBeenCalledOnce();
    expect(session.removeAttachment).toHaveBeenCalledWith('image.png');

    events.close();
    bridge.stop();
  });

  it('removes uploaded channel images when the daemon rejects prompt admission', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    session.uploadAttachment
      .mockResolvedValueOnce({
        type: 'image',
        attachmentId: 'image.png',
        mimeType: 'image/png',
        size: 12,
      })
      .mockResolvedValueOnce({
        type: 'image',
        attachmentId: 'image-2.jpeg',
        mimeType: 'image/jpeg',
        size: 13,
      });
    session.prompt.mockRejectedValueOnce(
      Object.assign(new Error('daemon 400: prompt admission denied'), {
        name: 'DaemonHttpError',
        status: 400,
      }),
    );
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
      sessionAttachments: true,
    });

    await bridge.start();
    await bridge.newSession('/repo');

    await expect(
      bridge.prompt('session-1', 'describe', {
        images: [
          { data: 'AQID', mimeType: 'image/png' },
          { data: 'BAUG', mimeType: 'image/jpeg' },
        ],
      }),
    ).rejects.toThrow('prompt admission denied');
    expect(session.removeAttachment).toHaveBeenCalledTimes(2);
    expect(session.removeAttachment).toHaveBeenCalledWith('image.png');
    expect(session.removeAttachment).toHaveBeenCalledWith('image-2.jpeg');

    events.close();
    bridge.stop();
  });

  it('removes uploaded channel images when the local prompt queue is full', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    session.uploadAttachment.mockResolvedValueOnce({
      type: 'image',
      attachmentId: 'image.png',
      mimeType: 'image/png',
      size: 12,
    });
    session.prompt.mockRejectedValueOnce(
      Object.assign(new Error('Pending prompts full: "session-1" (1/1)'), {
        name: 'DaemonPendingPromptLimitError',
      }),
    );
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
      sessionAttachments: true,
    });

    await bridge.start();
    await bridge.newSession('/repo');

    await expect(
      bridge.prompt('session-1', 'describe', {
        images: [{ data: 'AQID', mimeType: 'image/png' }],
      }),
    ).rejects.toThrow('Pending prompts full');
    expect(session.removeAttachment).toHaveBeenCalledWith('image.png');

    events.close();
    bridge.stop();
  });

  it('keeps uploaded channel images when an admitted turn errors', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    session.uploadAttachment.mockResolvedValueOnce({
      type: 'image',
      attachmentId: 'image.png',
      mimeType: 'image/png',
      size: 12,
    });
    session.prompt.mockRejectedValueOnce(
      Object.assign(new Error('model_overloaded'), {
        name: 'DaemonHttpError',
        status: 500,
        _daemonTurnError: true,
      }),
    );
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
      sessionAttachments: true,
    });

    await bridge.start();
    await bridge.newSession('/repo');

    await expect(
      bridge.prompt('session-1', 'describe', {
        images: [{ data: 'AQID', mimeType: 'image/png' }],
      }),
    ).rejects.toThrow('model_overloaded');
    expect(session.removeAttachment).not.toHaveBeenCalled();

    events.close();
    bridge.stop();
  });

  it('keeps uploaded channel images when the prompt fails with an unrecognized error', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    session.uploadAttachment.mockResolvedValueOnce({
      type: 'image',
      attachmentId: 'image.png',
      mimeType: 'image/png',
      size: 12,
    });
    session.prompt.mockRejectedValueOnce(new Error('connection reset'));
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
      sessionAttachments: true,
    });

    await bridge.start();
    await bridge.newSession('/repo');

    await expect(
      bridge.prompt('session-1', 'describe', {
        images: [{ data: 'AQID', mimeType: 'image/png' }],
      }),
    ).rejects.toThrow('connection reset');
    expect(session.removeAttachment).not.toHaveBeenCalled();

    events.close();
    bridge.stop();
  });

  it('logs failed attachment removals while rolling back uploads', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    session.uploadAttachment
      .mockResolvedValueOnce({
        type: 'image',
        attachmentId: 'image.png',
        mimeType: 'image/png',
        size: 12,
      })
      .mockRejectedValueOnce(new Error('second upload failed'));
    session.removeAttachment.mockRejectedValueOnce(new Error('daemon gone'));
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
      sessionAttachments: true,
    });

    await bridge.start();
    await bridge.newSession('/repo');

    let rollbackLog = '';
    try {
      await expect(
        bridge.prompt('session-1', 'describe', {
          images: [
            { data: 'AQID', mimeType: 'image/png' },
            { data: 'BAUG', mimeType: 'image/jpeg' },
          ],
        }),
      ).rejects.toThrow('second upload failed');
      rollbackLog = stderr.mock.calls.join('');
    } finally {
      stderr.mockRestore();
    }
    expect(session.removeAttachment).toHaveBeenCalledWith('image.png');
    expect(rollbackLog).toContain('daemon gone');
    expect(rollbackLog).toContain('image.png');
    expect(rollbackLog).toContain('session-1');

    events.close();
    bridge.stop();
  });

  it('removes uploaded channel images when cancelled before prompt admission', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    let resolveUpload: (attachment: Record<string, unknown>) => void = () => {};
    const upload = new Promise<Record<string, unknown>>((resolve) => {
      resolveUpload = resolve;
    });
    session.uploadAttachment.mockReturnValueOnce(upload);
    let promptAdmissions = 0;
    session.prompt.mockImplementation(
      async (_req: unknown, signal?: AbortSignal) => {
        // Mirrors DaemonSessionClient.prompt: an already-aborted signal is
        // rejected before any admission request reaches the daemon.
        signal?.throwIfAborted();
        promptAdmissions += 1;
        return {};
      },
    );
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
      sessionAttachments: true,
    });

    await bridge.start();
    await bridge.newSession('/repo');

    const promptPromise = bridge.prompt('session-1', 'describe', {
      images: [{ data: 'AQID', mimeType: 'image/png' }],
    });
    await waitFor(() =>
      expect(session.uploadAttachment).toHaveBeenCalledOnce(),
    );
    // Attached after the bridge's own reaction on the upload promise, so
    // the cancellation runs once the upload fulfills but before the bridge
    // resumes into session.prompt.
    void upload.then(() => bridge.cancelSession('session-1'));
    resolveUpload({
      type: 'image',
      attachmentId: 'image.png',
      mimeType: 'image/png',
      size: 12,
    });

    await expect(promptPromise).rejects.toMatchObject({ name: 'AbortError' });
    expect(promptAdmissions).toBe(0);
    expect(session.removeAttachment).toHaveBeenCalledOnce();
    expect(session.removeAttachment).toHaveBeenCalledWith('image.png');

    events.close();
    bridge.stop();
  });

  it.each([undefined, 'per_task'] as const)(
    'consumes a task result only for %s',
    async (outputMode) => {
      const workflowOrigin = {
        channelName: 'telegram',
        chatId: 'launch-chat',
        senderId: 'launch-user',
        threadId: 'launch-thread',
        userInitiated: true as const,
      };
      const events = new EventQueue();
      const session = createFakeSession(events);
      session.prompt.mockImplementation(async () => {
        events.push({
          v: 1,
          type: 'session_update',
          data: {
            sessionId: 'session-1',
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'Main result' },
            },
          },
        });
        for (const [claimed, text, rewritten] of [
          [true, 'Task result', false],
          [false, 'Unrelated result', false],
          [true, 'Rewritten task result', true],
          [false, 'Rewritten unrelated result', true],
        ] as const) {
          events.push({
            v: 1,
            type: 'session_update',
            data: {
              sessionId: 'session-1',
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text },
                _meta: {
                  qwenDiscreteMessage: true,
                  source: 'background_notification_response',
                  rewritten,
                  [CHANNEL_TASK_OUTPUT_META_KEY]: claimed,
                  backgroundTask: {
                    taskId: 'task-1',
                    kind: 'workflow',
                    status: 'completed',
                    turnComplete: true,
                    [CHANNEL_WORKFLOW_ORIGIN_META_KEY]: workflowOrigin,
                  },
                },
              },
            },
          });
        }
        events.push(turnCompleteEvent());
        return { stopReason: 'end_turn' };
      });
      const bridge = new DaemonChannelBridge({
        cwd: '/repo',
        sessionFactory: vi.fn().mockResolvedValue(session),
      });
      const backgroundResponse = vi.fn();
      bridge.on('backgroundResponse', backgroundResponse);
      await bridge.start();
      await bridge.newSession('/repo');
      await expect(
        bridge.prompt('session-1', 'question', { outputMode, workflowOrigin }),
      ).resolves.toBe(outputMode ? 'Task result' : 'Main result');
      expect(
        session.prompt.mock.calls[0]?.[0]?._meta?.[
          CHANNEL_OUTPUT_MODE_META_KEY
        ],
      ).toBe(outputMode);
      expect(
        session.prompt.mock.calls[0]?.[0]?._meta?.[
          CHANNEL_WORKFLOW_ORIGIN_META_KEY
        ],
      ).toEqual(workflowOrigin);
      expect(backgroundResponse).toHaveBeenCalledOnce();
      expect(backgroundResponse).toHaveBeenCalledWith(
        'session-1',
        'Unrelated result',
        expect.objectContaining({ channelWorkflowOrigin: workflowOrigin }),
      );
      events.close();
      bridge.stop();
    },
  );

  it.each(['same', 'unrelated', 'replaced'] as const)(
    'keeps partiality attached to the selected background reply (%s)',
    async (terminal) => {
      const events = new EventQueue();
      const session = createFakeSession(events);
      session.prompt.mockImplementation(async () => {
        const emit = (
          text: string,
          turnId: string,
          turnComplete: boolean,
          partial = false,
        ) =>
          events.push({
            v: 1,
            type: 'session_update',
            data: {
              sessionId: 'session-1',
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text },
                _meta: {
                  qwenDiscreteMessage: true,
                  source: 'background_notification_response',
                  [CHANNEL_TASK_OUTPUT_META_KEY]: true,
                  backgroundTask: {
                    taskId: 'task-1',
                    kind: 'agent',
                    status: 'completed',
                    turnId,
                    turnComplete,
                    partial,
                  },
                },
              },
            },
          });
        emit('Retained result', 'turn-1', false);
        emit('', terminal === 'unrelated' ? 'turn-2' : 'turn-1', true, true);
        if (terminal === 'replaced') emit('Complete result', 'turn-3', true);
        events.push(turnCompleteEvent());
        return { stopReason: 'end_turn' };
      });
      const bridge = new DaemonChannelBridge({
        cwd: '/repo',
        sessionFactory: vi.fn().mockResolvedValue(session),
      });
      const onTaskResult = vi.fn();
      await bridge.start();
      await bridge.newSession('/repo');
      try {
        await expect(
          bridge.prompt('session-1', 'question', {
            outputMode: 'per_task',
            onTaskResult,
          }),
        ).resolves.toBe(
          terminal === 'replaced' ? 'Complete result' : 'Retained result',
        );
        expect(onTaskResult).toHaveBeenCalledExactlyOnceWith({
          partial: terminal === 'same',
        });
      } finally {
        events.close();
        bridge.stop();
      }
    },
  );

  it('does not deliver captured task output after remote cancellation', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    session.prompt.mockImplementation(async () => {
      events.push({
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'session-1',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Stale task result' },
            _meta: {
              qwenDiscreteMessage: true,
              source: 'background_notification_response',
              [CHANNEL_TASK_OUTPUT_META_KEY]: true,
            },
          },
        },
      });
      events.push(turnCompleteEvent());
      return { stopReason: 'cancelled' };
    });
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
    });
    await bridge.start();
    await bridge.newSession('/repo');
    await expect(
      bridge.prompt('session-1', 'question', { outputMode: 'per_task' }),
    ).rejects.toBeInstanceOf(ChannelPromptCancelledError);
    session.prompt.mockResolvedValue({ stopReason: 'end_turn' });
    await expect(
      bridge.prompt('session-1', 'fresh', { outputMode: 'per_task' }),
    ).resolves.toBe('');
    events.close();
    bridge.stop();
  });

  it('keeps a newer task claim while a cancelled prompt finishes unwinding', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    let finishFirst!: (result: { stopReason: string }) => void;
    let finishSecond!: (result: { stopReason: string }) => void;
    session.prompt
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishFirst = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishSecond = resolve;
          }),
      );
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
    });
    await bridge.start();
    await bridge.newSession('/repo');
    const claims = (bridge as unknown as { taskOutputs: Map<string, unknown> })
      .taskOutputs;
    const first = bridge.prompt('session-1', 'first', {
      outputMode: 'per_task',
    });
    const firstCancelled = expect(first).rejects.toBeInstanceOf(
      ChannelPromptCancelledError,
    );
    let second: Promise<string> | undefined;
    try {
      await vi.waitFor(() => expect(session.prompt).toHaveBeenCalledTimes(1));
      await bridge.cancelSession('session-1');
      second = bridge.prompt('session-1', 'second', { outputMode: 'per_task' });
      await vi.waitFor(() => expect(session.prompt).toHaveBeenCalledTimes(2));
      finishFirst({ stopReason: 'cancelled' });
      await firstCancelled;
      // Arrive after the old finally: an unconditional delete loses this reply.
      events.push({
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'session-1',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Second task result' },
            _meta: {
              qwenDiscreteMessage: true,
              source: 'background_notification_response',
              [CHANNEL_TASK_OUTPUT_META_KEY]: true,
              backgroundTask: {
                taskId: 'second-task',
                turnId: 'second-turn',
                turnComplete: true,
              },
            },
          },
        },
      });
      events.push(turnCompleteEvent());
      finishSecond({ stopReason: 'end_turn' });
      await expect(second).resolves.toBe('Second task result');
      expect(claims.has('session-1')).toBe(false);
    } finally {
      finishFirst?.({ stopReason: 'cancelled' });
      finishSecond?.({ stopReason: 'end_turn' });
      await firstCancelled;
      await second?.catch(() => undefined);
      events.close();
      bridge.stop();
    }
  });

  it('forwards a distinct user-facing prompt text in daemon metadata', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
      promptAuthorization: 'worker-token',
    });

    await bridge.start();
    await bridge.newSession('/repo');

    const promptPromise = bridge.prompt(
      'session-1',
      'internal context\n\nhello',
      {
        displayText: 'hello',
      },
    );
    await waitFor(() => expect(session.prompt).toHaveBeenCalledOnce());
    expect(session.prompt).toHaveBeenCalledWith(
      {
        prompt: [{ type: 'text', text: 'internal context\n\nhello' }],
        _meta: {
          [CHANNEL_PROMPT_META_KEY]: true,
          [CHANNEL_PROMPT_AUTHORIZATION_META_KEY]: 'worker-token',
          'qwen.daemon.promptDisplayText': 'hello',
        },
      },
      expect.any(AbortSignal),
    );

    events.push(turnCompleteEvent());
    await promptPromise;
    events.close();
    bridge.stop();
  });

  it('presents the prompt authorization even without a display text', async () => {
    // The daemon validates the token for the channel-turn classification
    // too; a channel prompt without display text still needs it to keep
    // its classification (and the loop-rejection opt-out that rides it).
    const events = new EventQueue();
    const session = createFakeSession(events);
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
      promptAuthorization: 'worker-token',
    });

    await bridge.start();
    await bridge.newSession('/repo');

    const promptPromise = bridge.prompt('session-1', 'hello');
    await waitFor(() => expect(session.prompt).toHaveBeenCalledOnce());
    expect(session.prompt).toHaveBeenCalledWith(
      {
        prompt: [{ type: 'text', text: 'hello' }],
        _meta: {
          [CHANNEL_PROMPT_META_KEY]: true,
          [CHANNEL_PROMPT_AUTHORIZATION_META_KEY]: 'worker-token',
        },
      },
      expect.any(AbortSignal),
    );

    events.push(turnCompleteEvent());
    await promptPromise;
    events.close();
    bridge.stop();
  });

  it('aborts in-flight prompts when the bridge stops', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    session.prompt.mockImplementation(
      (_req: unknown, signal?: AbortSignal) =>
        new Promise((_resolve, reject) => {
          signal?.addEventListener(
            'abort',
            () => reject(new DOMException('aborted', 'AbortError')),
            { once: true },
          );
        }),
    );
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
    });
    const sessionDied = vi.fn();
    bridge.on('sessionDied', sessionDied);

    await bridge.start();
    await bridge.newSession('/repo');
    const promptPromise = bridge.prompt('session-1', 'hello');
    await waitFor(() => expect(session.prompt).toHaveBeenCalledOnce());

    bridge.stop();
    await expect(promptPromise).rejects.toThrow('aborted');
    expect(session.cancel).toHaveBeenCalledOnce();
    expect(sessionDied).toHaveBeenCalledWith({
      sessionId: 'session-1',
      reason: 'bridge_stopped',
    });
  });

  it('aborts in-flight prompts when cancelling a session', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    const order: string[] = [];
    session.cancel.mockImplementation(async () => {
      order.push('cancel');
    });
    session.prompt.mockImplementation(
      (_req: unknown, signal?: AbortSignal) =>
        new Promise((_resolve, reject) => {
          signal?.addEventListener(
            'abort',
            () => {
              order.push('abort');
              reject(new DOMException('aborted', 'AbortError'));
            },
            { once: true },
          );
        }),
    );
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
    });

    await bridge.start();
    await bridge.newSession('/repo');
    const promptPromise = bridge.prompt('session-1', 'hello');
    await waitFor(() => expect(session.prompt).toHaveBeenCalledOnce());

    await bridge.cancelSession('session-1');

    await expect(promptPromise).rejects.toThrow('aborted');
    expect(session.cancel).toHaveBeenCalledOnce();
    expect(order).toEqual(['abort', 'cancel']);

    events.close();
    bridge.stop();
  });

  it('clears permission ownership when daemon permission responses fail', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
    });
    const permissionRequest = vi.fn();
    bridge.on('permissionRequest', permissionRequest);

    await bridge.start();
    await bridge.newSession('/repo');

    events.push({
      id: 1,
      v: 1,
      type: 'permission_request',
      data: {
        requestId: 'req-fail',
        toolCall: {
          toolCallId: 'tool-1',
          kind: 'edit',
          title: 'Edit file',
          rawInput: {},
        },
        options: [
          { optionId: 'proceed_once', kind: 'allow_once', name: 'Allow' },
        ],
      },
    });
    await waitFor(() => expect(permissionRequest).toHaveBeenCalledOnce());

    session.respondToPermission.mockRejectedValueOnce(
      new Error('permission failed'),
    );
    const response: RequestPermissionResponse = {
      outcome: { outcome: 'selected', optionId: 'proceed_once' },
    };
    await expect(
      bridge.respondToPermission('req-fail', response),
    ).rejects.toThrow('permission failed');
    await expect(
      bridge.respondToPermission('req-fail', response),
    ).resolves.toBe(false);

    events.close();
    bridge.stop();
  });

  it('passes refused and failed session-scoped permission votes through', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
      sessionPermissionVote: true,
    });
    const permissionRequest = vi.fn();
    bridge.on('permissionRequest', permissionRequest);

    await bridge.start();
    await bridge.newSession('/repo');

    events.push({
      id: 1,
      v: 1,
      type: 'permission_request',
      data: {
        requestId: 'req-refused',
        toolCall: {
          toolCallId: 'tool-1',
          kind: 'edit',
          title: 'Edit file',
          rawInput: {},
        },
        options: [
          { optionId: 'proceed_once', kind: 'allow_once', name: 'Allow' },
        ],
      },
    });
    await waitFor(() => expect(permissionRequest).toHaveBeenCalledOnce());

    const response: RequestPermissionResponse = {
      outcome: { outcome: 'selected', optionId: 'proceed_once' },
    };
    session.respondToSessionPermission.mockResolvedValueOnce(false);
    await expect(
      bridge.respondToPermission('req-refused', response),
    ).resolves.toBe(false);
    expect(session.respondToSessionPermission).toHaveBeenCalledWith(
      'req-refused',
      response,
    );

    events.push({
      id: 2,
      v: 1,
      type: 'permission_request',
      data: {
        requestId: 'req-failed',
        toolCall: {
          toolCallId: 'tool-1',
          kind: 'edit',
          title: 'Edit file',
          rawInput: {},
        },
        options: [
          { optionId: 'proceed_once', kind: 'allow_once', name: 'Allow' },
        ],
      },
    });
    await waitFor(() => expect(permissionRequest).toHaveBeenCalledTimes(2));

    session.respondToSessionPermission.mockRejectedValueOnce(
      new Error('permission failed'),
    );
    await expect(
      bridge.respondToPermission('req-failed', response),
    ).rejects.toThrow('permission failed');
    await expect(
      bridge.respondToPermission('req-failed', response),
    ).resolves.toBe(false);

    events.close();
    bridge.stop();
  });

  it('treats terminal stream frames and completion as session death', async () => {
    const failedEvents = new EventQueue();
    failedEvents.fail(new Error('network down'));
    const failedSession = createFakeSession(failedEvents);
    const failedBridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(failedSession),
    });
    const failedDied = vi.fn();
    failedBridge.on('sessionDied', failedDied);

    await failedBridge.start();
    await failedBridge.newSession('/repo');
    await waitFor(() =>
      expect(failedDied).toHaveBeenCalledWith({
        sessionId: 'session-1',
        reason: 'network down',
      }),
    );
    expect(failedBridge.lastDaemonError).toMatchObject({
      message: 'network down',
    });
    await expect(failedBridge.prompt('session-1', 'hello')).rejects.toThrow(
      'No daemon session bound for session-1',
    );

    const endedEvents = new EventQueue();
    const endedSession = createFakeSession(endedEvents);
    const endedBridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(endedSession),
    });
    const endedDied = vi.fn();
    endedBridge.on('sessionDied', endedDied);

    await endedBridge.start();
    await endedBridge.newSession('/repo');
    endedEvents.close();
    await waitFor(() =>
      expect(endedDied).toHaveBeenCalledWith({
        sessionId: 'session-1',
        reason: 'stream_ended',
      }),
    );

    const terminalEvents = new EventQueue();
    const terminalSession = createFakeSession(terminalEvents);
    const terminalBridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(terminalSession),
    });
    const terminalDied = vi.fn();
    terminalBridge.on('sessionDied', terminalDied);

    await terminalBridge.start();
    await terminalBridge.newSession('/repo');
    terminalEvents.push({
      id: 20,
      v: 1,
      type: 'stream_error',
      data: { error: 'subscriber limit reached' },
    });
    await waitFor(() =>
      expect(terminalDied).toHaveBeenCalledWith({
        sessionId: 'session-1',
        reason: 'subscriber limit reached',
      }),
    );
    await expect(terminalBridge.prompt('session-1', 'hello')).rejects.toThrow(
      'No daemon session bound for session-1',
    );

    const evictedEvents = new EventQueue();
    const evictedSession = createFakeSession(evictedEvents);
    const evictedBridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(evictedSession),
    });
    const evictedDied = vi.fn();
    evictedBridge.on('sessionDied', evictedDied);

    await evictedBridge.start();
    await evictedBridge.newSession('/repo');
    evictedEvents.push({
      id: 21,
      v: 1,
      type: 'client_evicted',
      data: { reason: 'queue_overflow' },
    });
    await waitFor(() =>
      expect(evictedDied).toHaveBeenCalledWith({
        sessionId: 'session-1',
        reason: 'queue_overflow',
      }),
    );
  });

  it('loads an existing daemon session and forwards cancel/model changes', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events, 'existing-session');
    const factory = vi.fn().mockResolvedValue(session);
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      modelServiceId: 'default',
      sessionScope: 'user',
      sessionFactory: factory,
    });

    await bridge.start();
    await expect(bridge.loadSession('existing-session', '/repo')).resolves.toBe(
      'existing-session',
    );
    await bridge.cancelSession('existing-session');
    await bridge.setSessionModel('existing-session', 'qwen3-coder-plus');

    expect(factory).toHaveBeenCalledWith({
      workspaceCwd: '/repo',
      modelServiceId: 'default',
      sessionId: 'existing-session',
      sessionScope: 'user',
    });
    expect(session.cancel).toHaveBeenCalledOnce();
    expect(session.setModel).toHaveBeenCalledWith('qwen3-coder-plus');

    events.close();
    bridge.stop();
  });

  it('rejects and detaches a new session factory result that arrives after stop', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    session.detach = vi.fn().mockResolvedValue(undefined);
    let finishFactory!: (session: FakeSession) => void;
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn(
        () =>
          new Promise<DaemonChannelSessionClient>((resolve) => {
            finishFactory = resolve;
          }),
      ),
    });

    await bridge.start();
    const creating = bridge.newSession('/repo');
    await Promise.resolve();
    bridge.stop();
    finishFactory(session);

    await expect(creating).rejects.toThrow('stopped');
    expect(session.detach).toHaveBeenCalledOnce();
    expect(session.cancel).not.toHaveBeenCalled();
    expect(bridge.listSessions()).toEqual([]);
  });

  it('rejects and detaches a load factory result that arrives after stop', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events, 'existing-session');
    session.detach = vi.fn().mockResolvedValue(undefined);
    let finishFactory!: (session: FakeSession) => void;
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn(
        () =>
          new Promise<DaemonChannelSessionClient>((resolve) => {
            finishFactory = resolve;
          }),
      ),
    });

    await bridge.start();
    const loading = bridge.loadSession('existing-session', '/repo');
    await Promise.resolve();
    bridge.stop();
    finishFactory(session);

    await expect(loading).rejects.toThrow('stopped');
    expect(session.detach).toHaveBeenCalledOnce();
    expect(session.cancel).not.toHaveBeenCalled();
    expect(bridge.listSessions()).toEqual([]);
  });

  it.each(['unavailable', 'rejected'] as const)(
    'falls back to cancel when detach is %s for a stale factory result',
    async (detachState) => {
      const events = new EventQueue();
      const session = createFakeSession(events, 'stale-session');
      if (detachState === 'rejected') {
        session.detach = vi.fn().mockRejectedValue(new Error('detach failed'));
      }
      let finishFactory!: (session: FakeSession) => void;
      const bridge = new DaemonChannelBridge({
        cwd: '/repo',
        sessionFactory: vi.fn(
          () =>
            new Promise<DaemonChannelSessionClient>((resolve) => {
              finishFactory = resolve;
            }),
        ),
      });

      await bridge.start();
      const creating = bridge.newSession('/repo');
      await Promise.resolve();
      bridge.stop();
      finishFactory(session);

      await expect(creating).rejects.toThrow('stopped');
      if (session.detach) {
        expect(session.detach).toHaveBeenCalledOnce();
      }
      expect(session.cancel).toHaveBeenCalledOnce();
      expect(bridge.listSessions()).toEqual([]);
    },
  );

  it.each([
    ['new', 'detach'],
    ['load', 'cancel'],
  ] as const)(
    'rejects stale %s without waiting for hanging %s',
    async (operation, cleanup) => {
      const events = new EventQueue();
      const sessionId =
        operation === 'new' ? 'new-session' : 'existing-session';
      const session = createFakeSession(events, sessionId);
      const neverSettles = vi.fn(() => new Promise<void>(() => undefined));
      if (cleanup === 'detach') {
        session.detach = neverSettles;
      } else {
        session.cancel = neverSettles;
      }
      let finishFactory!: (session: FakeSession) => void;
      const bridge = new DaemonChannelBridge({
        cwd: '/repo',
        sessionFactory: vi.fn(
          () =>
            new Promise<DaemonChannelSessionClient>((resolve) => {
              finishFactory = resolve;
            }),
        ),
      });
      const sessionDied = vi.fn();
      bridge.on('sessionDied', sessionDied);

      await bridge.start();
      const pending =
        operation === 'new'
          ? bridge.newSession('/repo')
          : bridge.loadSession(sessionId, '/repo');
      let rejection: unknown;
      void pending.catch((error: unknown) => {
        rejection = error;
      });
      await Promise.resolve();
      bridge.stop();
      finishFactory(session);
      await drainMicrotasks();

      expect(rejection).toEqual(
        expect.objectContaining({
          message: 'Daemon channel bridge stopped during session creation',
        }),
      );
      expect(neverSettles).toHaveBeenCalledOnce();
      expect(bridge.listSessions()).toEqual([]);
      expect(sessionDied).not.toHaveBeenCalled();
    },
  );

  it.each(['new', 'load'] as const)(
    'does not attach a %s factory result after a queued stop',
    async (operation) => {
      const events = new EventQueue();
      const sessionId =
        operation === 'new' ? 'new-session' : 'existing-session';
      const session = createFakeSession(events, sessionId);
      let finishFactory!: (session: FakeSession) => void;
      const bridge = new DaemonChannelBridge({
        cwd: '/repo',
        sessionFactory: vi.fn(
          () =>
            new Promise<DaemonChannelSessionClient>((resolve) => {
              finishFactory = resolve;
            }),
        ),
      });

      await bridge.start();
      const creating =
        operation === 'new'
          ? bridge.newSession('/repo')
          : bridge.loadSession(sessionId, '/repo');
      await Promise.resolve();
      finishFactory(session);
      queueMicrotask(() => bridge.stop());

      await expect(creating).resolves.toBe(sessionId);
      expect(session.cancel).toHaveBeenCalledOnce();
      expect(bridge.listSessions()).toEqual([]);
    },
  );

  it('keeps a pre-stop factory result stale after restart', async () => {
    const staleEvents = new EventQueue();
    const staleSession = createFakeSession(staleEvents, 'stale-session');
    staleSession.detach = vi.fn().mockResolvedValue(undefined);
    const currentEvents = new EventQueue();
    const currentSession = createFakeSession(currentEvents, 'current-session');
    let finishStaleFactory!: (session: FakeSession) => void;
    const factory = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<DaemonChannelSessionClient>((resolve) => {
            finishStaleFactory = resolve;
          }),
      )
      .mockResolvedValueOnce(currentSession);
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: factory,
    });

    await bridge.start();
    const staleCreation = bridge.newSession('/repo');
    await Promise.resolve();
    bridge.stop();
    await bridge.start();
    finishStaleFactory(staleSession);

    await expect(staleCreation).rejects.toThrow('stopped');
    await expect(bridge.newSession('/repo')).resolves.toBe('current-session');
    expect(staleSession.detach).toHaveBeenCalledOnce();
    expect(staleSession.cancel).not.toHaveBeenCalled();
    expect(bridge.listSessions()).toEqual([
      {
        sessionId: 'current-session',
        workspaceCwd: '/repo',
        hasActivePrompt: false,
      },
    ]);

    currentEvents.close();
    bridge.stop();
  });

  it('conditionally discards only the binding owned by the expected token', async () => {
    const firstEvents = new EventQueue();
    const secondEvents = new EventQueue();
    const firstSession = createFakeSession(firstEvents, 'shared-session');
    const secondSession = createFakeSession(secondEvents, 'shared-session');
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi
        .fn()
        .mockResolvedValueOnce(firstSession)
        .mockResolvedValueOnce(secondSession),
    });
    const bindingBridge = bridge as unknown as {
      newSession(
        cwd: string,
        options: undefined,
        bindingToken: object,
      ): Promise<string>;
      discardSession(sessionId: string, expectedToken: object): Promise<void>;
    };
    const firstToken = {};
    const secondToken = {};

    await bridge.start();
    await bindingBridge.newSession('/repo', undefined, firstToken);
    await bindingBridge.newSession('/repo', undefined, secondToken);
    await bindingBridge.discardSession('shared-session', firstToken);

    expect(bridge.listSessions()).toEqual([
      {
        sessionId: 'shared-session',
        workspaceCwd: '/repo',
        hasActivePrompt: false,
      },
    ]);
    expect(secondSession.cancel).not.toHaveBeenCalled();

    await bindingBridge.discardSession('shared-session', secondToken);
    expect(bridge.listSessions()).toEqual([]);
    expect(secondSession.cancel).toHaveBeenCalledOnce();
    expect(
      (
        bridge as unknown as {
          sessionBindingTokens: Map<string, object | undefined>;
        }
      ).sessionBindingTokens.size,
    ).toBe(0);
  });

  it('rejects mismatched daemon session ids while loading', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events, 'different-session');
    session.detach = vi.fn().mockResolvedValue(undefined);
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
    });

    await bridge.start();
    await expect(
      bridge.loadSession('existing-session', '/repo'),
    ).rejects.toThrow(
      'Daemon returned session different-session while loading existing-session',
    );
    await expect(bridge.prompt('different-session', 'hello')).rejects.toThrow(
      'No daemon session bound for different-session',
    );
    expect(session.detach).toHaveBeenCalledOnce();

    events.close();
    bridge.stop();
  });

  it('surfaces malformed daemon events through the error channel', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
    });
    const errors = vi.fn();
    bridge.on('error', errors);

    await bridge.start();
    await bridge.newSession('/repo');

    events.push({
      id: 1,
      v: 1,
      type: 'permission_request',
      data: { requestId: 'req-1' },
    });
    events.push({
      id: 2,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'available_commands_update',
          availableCommands: 'not-an-array',
        },
      },
    });
    events.push({
      id: 3,
      v: 1,
      type: 'model_switched',
      data: {},
    });
    events.push({
      id: 4,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'tool_call_update',
          status: 'running',
        },
      },
    });

    await waitFor(() => expect(errors).toHaveBeenCalledTimes(4));
    expect(errors).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        message: 'Malformed daemon permission_request event',
      }),
    );
    expect(errors).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        message: 'Malformed daemon available_commands_update event',
      }),
    );
    expect(errors).toHaveBeenNthCalledWith(
      3,
      expect.objectContaining({
        message: 'Malformed daemon model_switched event',
      }),
    );
    expect(errors).toHaveBeenNthCalledWith(
      4,
      expect.objectContaining({
        message: 'Malformed daemon tool_call_update event',
      }),
    );
    expect(bridge.lastDaemonError).toMatchObject({
      message: 'Malformed daemon tool_call_update event',
    });

    events.close();
    bridge.stop();
  });

  it('listSessions returns empty array when no sessions are attached', async () => {
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn(),
    });
    await bridge.start();

    expect(bridge.listSessions()).toEqual([]);

    bridge.stop();
  });

  it('listSessions returns attached sessions with hasActivePrompt status', async () => {
    const firstEvents = new EventQueue();
    const secondEvents = new EventQueue();
    const firstSession = createFakeSession(firstEvents, 'session-1');
    const secondSession = createFakeSession(secondEvents, 'session-2');
    let resolvePrompt: () => void = () => {};
    firstSession.prompt.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolvePrompt = () => resolve({ stopReason: 'end_turn' });
        }),
    );
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi
        .fn()
        .mockResolvedValueOnce(firstSession)
        .mockResolvedValueOnce(secondSession),
    });
    await bridge.start();

    await bridge.newSession('/repo');
    await bridge.newSession('/repo');

    const sessions = bridge.listSessions();
    expect(sessions).toHaveLength(2);
    expect(sessions).toEqual(
      expect.arrayContaining([
        {
          sessionId: 'session-1',
          workspaceCwd: '/repo',
          hasActivePrompt: false,
        },
        {
          sessionId: 'session-2',
          workspaceCwd: '/repo',
          hasActivePrompt: false,
        },
      ]),
    );

    const promptPromise = bridge.prompt('session-1', 'hello');
    await waitFor(() => expect(firstSession.prompt).toHaveBeenCalledOnce());

    const during = bridge.listSessions();
    expect(
      during.find((s) => s.sessionId === 'session-1')?.hasActivePrompt,
    ).toBe(true);
    expect(
      during.find((s) => s.sessionId === 'session-2')?.hasActivePrompt,
    ).toBe(false);

    resolvePrompt();
    await promptPromise;

    expect(
      bridge.listSessions().find((s) => s.sessionId === 'session-1')
        ?.hasActivePrompt,
    ).toBe(false);

    firstEvents.close();
    secondEvents.close();
    bridge.stop();
  });

  it('listSessions excludes dropped sessions', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
    });
    await bridge.start();

    await bridge.newSession('/repo');
    expect(bridge.listSessions()).toHaveLength(1);

    events.push({
      id: 1,
      v: 1,
      type: 'session_died',
      data: { reason: 'gone' },
    });
    await waitFor(() => expect(bridge.listSessions()).toEqual([]));

    events.close();
    bridge.stop();
  });

  it('releases a session client when the daemon reports it dead', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    const detach = vi.fn().mockResolvedValue(undefined);
    session.detach = detach;
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
    });
    await bridge.start();

    await bridge.newSession('/repo');
    events.push({
      id: 1,
      v: 1,
      type: 'session_died',
      data: { reason: 'gone' },
    });

    await waitFor(() => expect(detach).toHaveBeenCalledOnce());

    events.close();
    bridge.stop();
  });

  it('listSessions shows hasActivePrompt false after cancelSession', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    let resolvePrompt: () => void = () => {};
    session.prompt.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolvePrompt = () => resolve({ stopReason: 'cancelled' });
        }),
    );
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
    });
    await bridge.start();
    await bridge.newSession('/repo');

    const promptPromise = bridge.prompt('session-1', 'hello');
    await waitFor(() => expect(session.prompt).toHaveBeenCalledOnce());
    expect(
      bridge.listSessions().find((s) => s.sessionId === 'session-1')
        ?.hasActivePrompt,
    ).toBe(true);

    await bridge.cancelSession('session-1');
    resolvePrompt();
    await promptPromise;

    expect(
      bridge.listSessions().find((s) => s.sessionId === 'session-1')
        ?.hasActivePrompt,
    ).toBe(false);

    events.close();
    bridge.stop();
  });

  it.each(['stop', 'detach-fallback', 'explicit-cancel'] as const)(
    'keeps %s cancellation provenance distinct',
    async (operation) => {
      const events = new EventQueue();
      const session = createFakeSession(events);
      const interrupt = vi.fn().mockResolvedValue(undefined);
      session.interrupt = interrupt;
      session.detach = vi.fn().mockRejectedValue(new Error('detach failed'));
      const bridge = new DaemonChannelBridge({
        cwd: '/repo',
        sessionFactory: vi.fn().mockResolvedValue(session),
      });
      await bridge.start();
      await bridge.newSession('/repo');
      if (operation === 'stop') bridge.stop();
      else if (operation === 'detach-fallback') {
        await bridge.discardSession(session.sessionId);
        expect(session.detach).toHaveBeenCalledOnce();
      } else await bridge.cancelSession(session.sessionId);
      expect(interrupt).toHaveBeenCalledTimes(
        operation === 'explicit-cancel' ? 0 : 1,
      );
      expect(session.cancel).toHaveBeenCalledTimes(
        operation === 'explicit-cancel' ? 1 : 0,
      );
      events.close();
    },
  );

  it('listSessions returns empty after bridge stop', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
    });
    await bridge.start();
    await bridge.newSession('/repo');
    expect(bridge.listSessions()).toHaveLength(1);

    bridge.stop();

    expect(bridge.listSessions()).toEqual([]);
    events.close();
  });

  it('listSessions reflects session replacement with same ID', async () => {
    const firstEvents = new EventQueue();
    const secondEvents = new EventQueue();
    const firstSession = createFakeSession(firstEvents, 'session-1');
    const secondSession = createFakeSession(secondEvents, 'session-1');
    (secondSession as { workspaceCwd: string }).workspaceCwd = '/other';
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi
        .fn()
        .mockResolvedValueOnce(firstSession)
        .mockResolvedValueOnce(secondSession),
    });
    await bridge.start();
    await bridge.newSession('/repo');
    expect(bridge.listSessions()).toEqual([
      { sessionId: 'session-1', workspaceCwd: '/repo', hasActivePrompt: false },
    ]);

    await bridge.newSession('/other');
    const sessions = bridge.listSessions();
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toEqual({
      sessionId: 'session-1',
      workspaceCwd: '/other',
      hasActivePrompt: false,
    });

    firstEvents.close();
    secondEvents.close();
    bridge.stop();
  });
});
