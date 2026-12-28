/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AcpBridge,
  CHANNEL_TOOL_CALL_CAP_CODE,
  isTerminalTaskLifecycleType,
  type ChannelAgentBridge,
  type ChannelTaskLifecycleEvent,
  type Envelope,
} from '@qwen-code/channel-base';
import { QQ_MESSAGE_CHUNK_LIMIT } from './qq-protocol.js';

interface OutboundPayload {
  markdown?: { content: string };
  content?: string;
  msg_id: string;
  msg_seq: number;
}

function outboundText(payload: OutboundPayload): string {
  return payload.markdown?.content ?? payload.content ?? '';
}

const { sendQQMessage } = vi.hoisted(() => ({ sendQQMessage: vi.fn() }));

vi.mock('./api.js', () => ({
  sendQQMessage,
  getApiBase: () => 'https://api.sgroup.qq.com',
  fetchAccessToken: vi.fn(),
  fetchGatewayUrl: vi.fn(),
}));
vi.mock('./accounts.js', () => ({
  getCredsFilePath: () => '/tmp/test-qq-turn-notice-creds.json',
  loadCredentials: () => null,
  saveCredentials: vi.fn(),
}));
vi.mock('./login.js', () => ({ qrCodeLogin: vi.fn() }));
vi.mock('node:fs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:fs')>()),
  existsSync: vi.fn(() => false),
  mkdirSync: vi.fn(),
  readFileSync: vi.fn(),
  writeFileSync: vi.fn(),
  renameSync: vi.fn(),
}));

const { QQChannel } = await import('./QQChannel.js');

class TestChannel extends QQChannel {
  terminalEvents: ChannelTaskLifecycleEvent[] = [];

  protected override onTaskLifecycle(event: ChannelTaskLifecycleEvent): void {
    if (isTerminalTaskLifecycleType(event.type)) {
      this.terminalEvents.push(event);
    }
  }

  receive(envelope: Envelope): Promise<void> {
    return this.handleInbound(envelope);
  }
}

function makeChannel(bridge: ChannelAgentBridge): TestChannel {
  const channel = new TestChannel(
    'test-bot',
    {
      type: 'qq',
      token: '',
      senderPolicy: 'open',
      allowedUsers: [],
      sessionScope: 'user',
      cwd: '/tmp',
      groupPolicy: 'disabled',
      dmPolicy: 'open',
      groups: {},
      appID: 'test-app',
      appSecret: 'test-secret',
    },
    bridge,
    { registerBridgeEvents: false },
  );
  const raw = channel as unknown as {
    accessToken: string;
    tokenExpiresAt: number;
    chatTypeMap: Map<string, string>;
  };
  raw.accessToken = 'test-token';
  raw.tokenExpiresAt = Date.now() + 3_600_000;
  raw.chatTypeMap.set('chat1', 'c2c');
  return channel;
}

describe('QQ turn notice delivery', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it.each([
    ['buffered', true],
    ['flushed', true],
    ['boundary', true],
    ['deferred', true],
    ['buffered', false],
    ['flushed', false],
    ['boundary', false],
    ['deferred', false],
  ] as const)(
    'delivers text once (%s, overflow=%s)',
    async (mode, overflow) => {
      vi.useFakeTimers();
      sendQQMessage.mockResolvedValue({
        ok: true,
        status: 200,
        text: async () => '',
      });
      let resolvePreviousSend: (() => void) | undefined;
      if (mode === 'deferred') {
        sendQQMessage.mockReturnValueOnce(
          new Promise((resolve) => {
            resolvePreviousSend = () =>
              resolve({ ok: true, status: 200, text: async () => '' });
          }),
        );
      }
      const notice =
        'Only the first 5 skills were loaded. Additional /skill tokens were treated as prompt text.';
      const body = 'MODEL_RESPONSE';
      const bridge = Object.assign(new EventEmitter(), {
        newSession: vi.fn().mockResolvedValue('s1'),
        prompt: vi.fn(async () => {
          if (overflow) bridge.emit('turnNotice', 's1', notice);
          bridge.emit('textChunk', 's1', body);
          if (mode === 'flushed') await vi.advanceTimersByTimeAsync(2_000);
          if (mode === 'boundary' || mode === 'deferred') {
            bridge.emit('responseBoundary', 's1');
            bridge.emit('textChunk', 's1', 'FINAL_RESPONSE');
          }
          const result =
            mode === 'boundary' || mode === 'deferred'
              ? 'FINAL_RESPONSE'
              : body;
          return overflow ? `${notice}\n\n${result}` : result;
        }),
      });
      const channel = makeChannel(bridge as unknown as ChannelAgentBridge);

      if (mode === 'deferred') {
        bridge.prompt.mockImplementationOnce(async () => {
          bridge.emit('textChunk', 's1', 'PREVIOUS_RESPONSE');
          await vi.advanceTimersByTimeAsync(2_000);
          bridge.emit('textChunk', 's1', 'PREVIOUS_RESIDUAL');
          return 'PREVIOUS_RESPONSEPREVIOUS_RESIDUAL';
        });
        await channel.receive({
          channelName: 'test-bot',
          senderId: 'user1',
          senderName: 'Test user',
          chatId: 'chat1',
          messageId: 'previous-message',
          text: 'previous request',
          isGroup: false,
          isMentioned: false,
          isReplyToBot: false,
        });
      }

      await channel.receive({
        channelName: 'test-bot',
        senderId: 'user1',
        senderName: 'Test user',
        chatId: 'chat1',
        messageId: 'message1',
        text: overflow
          ? '/one /two /three /four /five /six request'
          : '/one /two /three /four /five request',
        isGroup: false,
        isMentioned: false,
        isReplyToBot: false,
      });

      if (resolvePreviousSend) {
        resolvePreviousSend();
        await vi.advanceTimersByTimeAsync(2_000);
      }
      expect(bridge.prompt).toHaveBeenCalledTimes(mode === 'deferred' ? 2 : 1);
      const delivered = sendQQMessage.mock.calls
        .map((call) => {
          const payload = call[3] as {
            markdown?: { content: string };
            content?: string;
          };
          return payload.markdown?.content ?? payload.content ?? '';
        })
        .join('\n');
      expect(delivered.split(body)).toHaveLength(2);
      if (mode === 'boundary' || mode === 'deferred') {
        expect(delivered.split('FINAL_RESPONSE')).toHaveLength(2);
      }
      if (mode === 'deferred') {
        expect(delivered.split('PREVIOUS_RESPONSE')).toHaveLength(2);
        expect(delivered.split('PREVIOUS_RESIDUAL')).toHaveLength(2);
      }
      expect(delivered.split(notice), delivered).toHaveLength(overflow ? 2 : 1);
    },
  );

  it.each([
    'empty',
    'buffered',
    'flushed',
    'in-flight',
    'long-buffered',
    'long-in-flight',
    'long-retry-buffered',
    'long-retry-in-flight',
    'space-buffered',
    'space-in-flight',
  ] as const)(
    'sends the tool-cap notice once on the original reply (%s)',
    async (mode) => {
      vi.useFakeTimers();
      const sent = { ok: true, status: 200, text: async () => '' };
      const inFlight = mode.endsWith('in-flight');
      const firstSend = inFlight
        ? Promise.withResolvers<typeof sent>()
        : undefined;
      const notice = 'Reached the per-turn tool-call limit.';
      const accepted: OutboundPayload[] = [];
      const retryNotice = mode.includes('-retry-');
      let throttleNotice = retryNotice;
      sendQQMessage.mockImplementation(
        async (_, __, ___, payload: OutboundPayload) => {
          const body = outboundText(payload);
          if (!body.trim() || body.length > QQ_MESSAGE_CHUNK_LIMIT) {
            return {
              ok: false,
              status: 400,
              text: async () => 'message too long',
            };
          }
          if (throttleNotice && body.includes(notice)) {
            throttleNotice = false;
            return { ok: false, status: 429, text: async () => 'rate limited' };
          }
          accepted.push(payload);
          return sent;
        },
      );
      if (firstSend) {
        sendQQMessage.mockImplementationOnce(
          async (_, __, ___, payload: OutboundPayload) => {
            const result = await firstSend.promise;
            accepted.push(payload);
            return result;
          },
        );
      }
      const opening =
        mode === 'empty' || (!inFlight && mode.includes('-'))
          ? ''
          : 'Partial draft from the model.';
      const residual =
        mode.startsWith('long-') || mode.startsWith('space-')
          ? (mode.startsWith('space-') ? ' ' : 'x').repeat(
              QQ_MESSAGE_CHUNK_LIMIT - 8,
            )
          : '';
      const bridge = new AcpBridge({ cliEntryPath: '/tmp/qwen', cwd: '/tmp' });
      vi.spyOn(bridge, 'newSession').mockResolvedValue('s1');
      const channel = makeChannel(bridge);
      const replyAddress = channel as unknown as {
        setReplyMsgId(chatId: string, messageId: string): void;
      };
      replyAddress.setReplyMsgId('chat1', 'message1');
      Object.assign(bridge, {
        child: { killed: false, exitCode: null },
        connection: {
          prompt: async () => {
            if (opening) bridge.emit('textChunk', 's1', opening);
            if (mode === 'flushed' || inFlight) {
              await vi.advanceTimersByTimeAsync(2_000);
            }
            if (residual) bridge.emit('textChunk', 's1', residual);
            replyAddress.setReplyMsgId('chat1', 'later-message');
            throw Object.assign(new Error(notice), {
              data: { code: CHANNEL_TOOL_CALL_CAP_CODE },
            });
          },
        },
      });

      try {
        const run = channel.receive({
          channelName: 'test-bot',
          senderId: 'user1',
          senderName: 'Test user',
          chatId: 'chat1',
          messageId: 'message1',
          text: 'inspect this',
          isGroup: false,
          isMentioned: false,
          isReplyToBot: false,
        });
        if (retryNotice && !inFlight) await vi.advanceTimersByTimeAsync(8_000);
        await run;
        if (firstSend) expect(sendQQMessage).toHaveBeenCalledTimes(1);
      } finally {
        firstSend?.resolve(sent);
      }
      await vi.advanceTimersByTimeAsync(8_000);

      const attempted = sendQQMessage.mock.calls.map((call) =>
        outboundText(call[3] as OutboundPayload),
      );
      expect(
        attempted.every(
          (chunk) => chunk.trim() && chunk.length <= QQ_MESSAGE_CHUNK_LIMIT,
        ),
      ).toBe(true);
      expect(attempted.filter((chunk) => chunk.includes(notice))).toHaveLength(
        retryNotice ? 2 : 1,
      );
      const text = accepted.map(outboundText).join('\n');
      expect(text.split(notice)).toHaveLength(2);
      for (const draft of [opening, residual].filter((text) => text.trim())) {
        expect(text.split(draft)).toHaveLength(2);
        expect(text.indexOf(draft)).toBeLessThan(text.indexOf(notice));
      }
      expect(accepted.map((payload) => payload.msg_id)).toEqual(
        accepted.map(() => 'message1'),
      );
      expect(accepted.map((payload) => payload.msg_seq)).toEqual(
        accepted.map((_, index) => index + 1),
      );
      expect(channel.terminalEvents).toEqual([
        expect.objectContaining({
          type: 'failed',
          phase: 'agent',
          error: notice,
        }),
      ]);
    },
  );
});
