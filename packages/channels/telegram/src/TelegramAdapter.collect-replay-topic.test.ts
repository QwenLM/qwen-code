/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type {
  ChannelAgentBridge,
  ChannelConfig,
  Envelope,
} from '@qwen-code/channel-base';
import { TelegramChannel } from './TelegramAdapter.js';

const qwenHome = mkdtempSync(join(tmpdir(), 'telegram-replay-topic-'));

beforeAll(() => {
  vi.stubEnv('QWEN_HOME', qwenHome);
});

afterAll(() => {
  vi.unstubAllEnvs();
  rmSync(qwenHome, { recursive: true, force: true });
});

interface Deferred {
  promise: Promise<void>;
  resolve: () => void;
}

function deferred(): Deferred {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function createBridge(firstTurnGate: Promise<void>) {
  const emitter = new EventEmitter();
  let sessionCounter = 0;
  const prompt = vi.fn(async (_sessionId: string, text: string) => {
    if (text.includes('first topic')) {
      await firstTurnGate;
      return 'answer for first topic';
    }
    return 'answer for second topic';
  });
  const bridge = Object.assign(emitter, {
    availableCommands: [],
    newSession: vi.fn(async () => `s-${++sessionCounter}`),
    loadSession: vi.fn(async (sessionId: string) => sessionId),
    prompt,
    cancelSession: vi.fn(async () => {}),
    discardSession: vi.fn(async () => {}),
    respondToPermission: vi.fn(async () => true),
    listSessions: vi.fn(() => []),
    start: vi.fn(),
    stop: vi.fn(),
    isConnected: true,
    setBridge: vi.fn(),
  });
  return { bridge: bridge as unknown as ChannelAgentBridge, prompt };
}

function installFakeBot(channel: TelegramChannel) {
  const sendMessage = vi.fn(async () => undefined);
  (channel as unknown as { bot: unknown }).bot = {
    token: 'token',
    api: {
      getMe: vi.fn(async () => ({ id: 1, username: 'qwen_bot' })),
      getFile: vi.fn(async () => {
        throw new Error('download unavailable');
      }),
      setMyCommands: vi.fn(async () => true),
      sendChatAction: vi.fn(async () => undefined),
      sendMessage,
    },
    on: vi.fn(),
    start: vi.fn(async () => undefined),
    stop: vi.fn(),
  };
  return { sendMessage };
}

const config: ChannelConfig = {
  type: 'telegram',
  token: 'token',
  senderPolicy: 'open',
  allowedUsers: [],
  sessionScope: 'single',
  cwd: process.cwd(),
  groupPolicy: 'open',
  dmPolicy: 'open',
  groups: {},
  dispatchMode: 'collect',
};

function envelope(overrides: Partial<Envelope> = {}): Envelope {
  return {
    channelName: 'telegram',
    senderId: 'user-1',
    senderName: 'User 1',
    chatId: '-1001',
    threadId: '42',
    text: 'hello',
    isGroup: true,
    isMentioned: true,
    isReplyToBot: false,
    ...overrides,
  };
}

describe('Telegram collect replay route', () => {
  it('answers a buffered forum topic in its own topic', async () => {
    const gate = deferred();
    const { bridge, prompt } = createBridge(gate.promise);
    const channel = new TelegramChannel('telegram', config, bridge);
    const bot = installFakeBot(channel);

    try {
      const first = channel.handleInbound(
        envelope({ threadId: '42', text: 'first topic' }),
      );
      await vi.waitFor(() => expect(prompt).toHaveBeenCalledTimes(1));

      const second = channel.handleInbound(
        envelope({ threadId: '43', text: 'second topic' }),
      );
      await vi.waitFor(() => {
        const buffers = (
          channel as unknown as {
            collectBuffers: Map<string, unknown[]>;
          }
        ).collectBuffers;
        expect([...buffers.values()].flat().length).toBeGreaterThan(0);
      });

      gate.resolve();
      await first;
      await second;

      await vi.waitFor(() => expect(prompt).toHaveBeenCalledTimes(2));
      await vi.waitFor(() => {
        const answer = bot.sendMessage.mock.calls.find((call) =>
          String(call[1]).includes('answer for second topic'),
        );
        expect(answer).toBeDefined();
      });

      const answer = bot.sendMessage.mock.calls.find((call) =>
        String(call[1]).includes('answer for second topic'),
      )!;
      expect(answer[2]).toMatchObject({ message_thread_id: 43 });
    } finally {
      channel.disconnect();
    }
  });
});
