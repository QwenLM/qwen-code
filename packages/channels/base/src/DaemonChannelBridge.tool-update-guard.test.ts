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

function createFakeSession(events: EventQueue): DaemonChannelSessionClient {
  return {
    sessionId: 'session-1',
    workspaceCwd: '/repo',
    lastEventId: undefined,
    prompt: vi.fn().mockImplementation(async () => ({})),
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
  } as unknown as DaemonChannelSessionClient;
}

function turnCompleteEvent(): DaemonChannelEvent {
  return {
    v: 1,
    type: 'turn_complete',
    data: { sessionId: 'session-1', stopReason: 'end_turn' },
  };
}

describe('DaemonChannelBridge status-less tool updates', () => {
  it('keeps single-field tool updates on a known call', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    session.prompt.mockImplementation(async () => {
      const updates = [
        {
          sessionUpdate: 'tool_call',
          toolCallId: 'call',
          kind: 'execute',
          status: 'in_progress',
        },
        {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'call',
          title: 'Read config.yaml',
        },
        {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'call',
          kind: 'fetch',
        },
        {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'call',
          rawInput: { path: 'a' },
        },
        {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'call',
          rawOutput: 'ok',
        },
        {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'call',
          locations: [{ path: 'a.ts', line: 1 }],
        },
        {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Done.' },
        },
      ];
      for (const [index, update] of updates.entries()) {
        events.push({
          id: index + 1,
          v: 1,
          type: 'session_update',
          data: { sessionId: 'session-1', update },
        });
      }
      events.push(turnCompleteEvent());
      return { stopReason: 'end_turn' };
    });
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
    });
    const errors: Error[] = [];
    const tools: unknown[] = [];
    bridge.on('error', (error) => errors.push(error));
    bridge.on('toolCall', (event) => tools.push(event));
    await bridge.start();
    await bridge.newSession('/repo');
    await expect(bridge.prompt('session-1', 'run it')).resolves.toBe('Done.');
    expect(errors).toEqual([]);
    expect(tools).toHaveLength(6);
    events.close();
    bridge.stop();
  });
});
