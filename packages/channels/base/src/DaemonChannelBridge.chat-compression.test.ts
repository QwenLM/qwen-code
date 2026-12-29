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

describe('DaemonChannelBridge — discrete chat compression notices', () => {
  it('emits discrete chat compression notices as text chunks', async () => {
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
          content: { type: 'text', text: 'Context compressed.' },
          _meta: {
            source: 'chat_compression',
            qwenDiscreteMessage: true,
          },
        },
      },
    });

    await vi.waitFor(() => {
      expect(textChunks).toEqual([['session-1', 'Context compressed.']]);
    });

    events.close();
    bridge.stop();
  });
});
