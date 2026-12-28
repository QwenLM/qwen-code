/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  DaemonChannelBridge,
  type DaemonChannelEvent,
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

  async next(): Promise<IteratorResult<DaemonChannelEvent>> {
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

function turnCompleteEvent(sessionId = 'session-1'): DaemonChannelEvent {
  return {
    v: 1,
    type: 'turn_complete',
    data: { sessionId, stopReason: 'end_turn' },
  };
}

describe('DaemonChannelBridge — channel_loop MCP reconciliation & notices', () => {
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

  it('reconciles MCP settings without repeating an unchanged failure and recovers on re-enable', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    const excluded = { code: -32099, message: 'excluded' };
    const register = vi.fn().mockRejectedValue(excluded);
    const unregister = vi.fn();
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
      channelLoopMcpHost: { register, unregister },
    });
    bridge.registerChannelLoopToolHandler({
      create: vi.fn(),
      list: vi.fn(),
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
    const reload = async (key = 'mcp') => {
      events.push({ v: 1, type: 'settings_changed', data: { key } });
      await new Promise((resolve) => setImmediate(resolve));
    };
    const prompt = () => bridge.prompt(session.sessionId, 'hello');
    try {
      await bridge.start();
      await bridge.newSession('/repo');
      await reload('theme');
      expect(register).toHaveBeenCalledOnce();
      await expect(prompt()).resolves.toContain('excluded');
      expect(notice).toHaveBeenCalledOnce();

      await reload();
      expect(register).toHaveBeenCalledTimes(2);
      await expect(prompt()).resolves.toBe('Model text');
      expect(notice).toHaveBeenCalledOnce();
      expect(stderr).toHaveBeenCalledOnce();

      register.mockRejectedValueOnce(new Error('timed out'));
      await reload();
      await expect(prompt()).resolves.toContain('timed out');
      expect(notice).toHaveBeenCalledTimes(2);
      expect(stderr).toHaveBeenCalledTimes(2);

      register.mockResolvedValueOnce(undefined);
      await reload();
      expect(register).toHaveBeenCalledTimes(4);
      await expect(prompt()).resolves.toBe('Model text');
      expect(notice).toHaveBeenCalledTimes(2);
      await reload();
      await expect(prompt()).resolves.toContain('excluded');
      expect(notice).toHaveBeenCalledTimes(3);
      expect(stderr).toHaveBeenCalledTimes(3);

      register.mockResolvedValue(undefined);
      await reload();
      await bridge.discardSession(session.sessionId);
      await vi.waitFor(() =>
        expect(unregister).toHaveBeenCalledExactlyOnceWith(session.sessionId),
      );
    } finally {
      stderr.mockRestore();
      bridge.stop();
    }
  });

  it('retries and cleans up after a failed forced re-registration', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    const register = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValue(new Error('IPC unavailable'));
    const unregister = vi.fn();
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
      channelLoopMcpHost: { register, unregister },
    });
    const handler = { create: vi.fn(), list: vi.fn(), cancel: vi.fn() };
    bridge.registerChannelLoopToolHandler(handler);
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    try {
      await bridge.start();
      const id = await bridge.newSession('/repo');
      expect(register).toHaveBeenCalledOnce();

      events.push({ v: 1, type: 'settings_changed', data: { key: 'mcp' } });
      await new Promise((resolve) => setImmediate(resolve));
      expect(register).toHaveBeenCalledTimes(2);

      bridge.registerChannelLoopToolHandler(handler);
      await new Promise((resolve) => setImmediate(resolve));
      expect(register).toHaveBeenCalledTimes(3);
      expect(unregister).not.toHaveBeenCalled();

      await bridge.discardSession(id);
      await new Promise((resolve) => setImmediate(resolve));
      expect(unregister).toHaveBeenCalledExactlyOnceWith(id);
    } finally {
      stderr.mockRestore();
      bridge.stop();
    }
  });

  it('warns afresh when a discarded session ID is reused', async () => {
    const firstEvents = new EventQueue();
    const secondEvents = new EventQueue();
    const secondSession = createFakeSession(secondEvents);
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi
        .fn()
        .mockResolvedValueOnce(createFakeSession(firstEvents))
        .mockResolvedValueOnce(secondSession),
      channelLoopMcpHost: {
        register: vi.fn().mockRejectedValue(new Error('excluded')),
        unregister: vi.fn(),
      },
    });
    bridge.registerChannelLoopToolHandler({
      create: vi.fn(),
      list: vi.fn(),
      cancel: vi.fn(),
    });
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const notice = vi.fn();
    bridge.on('turnNotice', notice);
    secondSession.prompt.mockImplementation(async () => {
      secondEvents.push(turnCompleteEvent());
      return { stopReason: 'end_turn' };
    });
    try {
      await bridge.start();
      const id = await bridge.newSession('/repo');
      expect(stderr).toHaveBeenCalledOnce();
      await bridge.discardSession(id);
      expect(bridge.listSessions()).toEqual([]);
      await expect(bridge.newSession('/repo')).resolves.toBe(id);
      expect(stderr).toHaveBeenCalledTimes(2);
      await expect(bridge.prompt(id, 'hello')).resolves.toContain('excluded');
      await expect(bridge.prompt(id, 'again')).resolves.toBe('');
      expect(notice).toHaveBeenCalledOnce();
    } finally {
      stderr.mockRestore();
      bridge.stop();
    }
  });

  it('keeps pending notices isolated across sessions and cancelled turns', async () => {
    const eventsA = new EventQueue();
    const eventsB = new EventQueue();
    const a = createFakeSession(eventsA, 'a');
    const b = createFakeSession(eventsB, 'b');
    const register = vi.fn().mockRejectedValue(new Error('excluded'));
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValueOnce(a).mockResolvedValueOnce(b),
      channelLoopMcpHost: { register, unregister: vi.fn() },
    });
    bridge.registerChannelLoopToolHandler({
      create: vi.fn(),
      list: vi.fn(),
      cancel: vi.fn(),
    });
    const notice = vi.fn();
    bridge.on('turnNotice', notice);
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    a.prompt
      .mockImplementationOnce(async () => {
        eventsA.push(turnCompleteEvent('a'));
        return { stopReason: 'cancelled' };
      })
      .mockImplementation(async () => {
        eventsA.push(turnCompleteEvent('a'));
        return { stopReason: 'end_turn' };
      });
    b.prompt.mockImplementation(async () => {
      eventsB.push(turnCompleteEvent('b'));
      return { stopReason: 'end_turn' };
    });
    try {
      await bridge.start();
      await bridge.newSession('/repo');
      await bridge.newSession('/repo');
      expect(stderr).toHaveBeenCalledTimes(2);
      await expect(bridge.prompt('a', 'cancel')).resolves.toBe('');
      expect(notice).not.toHaveBeenCalled();
      register.mockResolvedValue(undefined);
      eventsB.push({ v: 1, type: 'settings_changed', data: { key: 'mcp' } });
      await vi.waitFor(() => expect(register).toHaveBeenCalledTimes(3));
      await expect(bridge.prompt('b', 'recovered')).resolves.toBe('');
      expect(notice).not.toHaveBeenCalled();
      await expect(bridge.prompt('a', 'retry')).resolves.toContain('excluded');
      await expect(bridge.prompt('a', 'again')).resolves.toBe('');
      expect(notice).toHaveBeenCalledExactlyOnceWith(
        'a',
        expect.stringContaining('excluded'),
      );
    } finally {
      stderr.mockRestore();
      bridge.stop();
    }
  });
});
