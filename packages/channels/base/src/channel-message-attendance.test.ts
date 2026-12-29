/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { ChannelMessageAttendance } from './channel-message-attendance.js';
import type { Envelope } from './types.js';

function message(inputSource?: Envelope['inputSource']): Envelope {
  return {
    channelName: 'channel',
    chatId: 'chat',
    senderId: 'sender',
    senderName: 'Sender',
    isGroup: false,
    isMentioned: false,
    isReplyToBot: false,
    text: 'message',
    inputSource,
  };
}

describe('ChannelMessageAttendance', () => {
  it('keeps the same key when the worker reconstructs a message', () => {
    const first = { ...message('human-mention'), messageId: 'one' };
    const keys = new ChannelMessageAttendance().forEnvelope(first);
    const restarted = new ChannelMessageAttendance();
    expect(keys).toEqual([expect.stringMatching(/^[0-9a-f]{64}$/)]);
    expect(restarted.forEnvelope({ ...first })).toEqual(keys);
    expect(restarted.forEnvelope({ ...first, messageId: 'two' })).not.toEqual(
      keys,
    );
    expect(restarted.forEnvelope({ ...first, chatId: 'another' })).not.toEqual(
      keys,
    );
  });

  it('uses the source event identity across distinct document deliveries', () => {
    const first = {
      ...message(),
      attendanceEventId: 'document-comment',
      messageId: 'first-delivery',
    };
    expect(
      new ChannelMessageAttendance().forEnvelope({
        ...first,
        messageId: 'another-delivery',
      }),
    ).toEqual(new ChannelMessageAttendance().forEnvelope(first));
  });

  it('carries each human key into replay regardless of the early report result', () => {
    const attendance = new ChannelMessageAttendance();
    const bridge = {
      reportUserMessageAccepted: vi.fn().mockRejectedValue(new Error('closed')),
    };
    const human = message('human-mention');
    const second = message();
    const automated = message('automated');
    const peer = { ...message(), senderTag: 'bot' };
    attendance.record(bridge, 'session', human);
    attendance.record(bridge, 'session', automated);
    attendance.record(bridge, 'session', peer);
    expect(bridge.reportUserMessageAccepted).toHaveBeenCalledExactlyOnceWith(
      'session',
      attendance.forEnvelope(human),
    );

    const replay = message();
    attendance.coalesce(replay, [human, second, automated, peer]);
    const keys = attendance.forEnvelope(replay);
    expect(keys).toEqual([
      ...attendance.forEnvelope(human),
      ...attendance.forEnvelope(second),
    ]);
    expect(new Set(keys).size).toBe(2);
  });
});
