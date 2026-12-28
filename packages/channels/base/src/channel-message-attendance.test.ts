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
  it.each([
    { accepted: true, expected: 'reported' },
    { accepted: false, expected: 'human' },
  ])(
    'keeps one report across replay ($accepted)',
    async ({ accepted, expected }) => {
      const attendance = new ChannelMessageAttendance();
      const bridge = {
        reportUserMessageAccepted: vi.fn().mockResolvedValue(accepted),
      };
      const human = message('human-mention');
      const automated = message('automated');
      attendance.record(bridge, 'session', human);
      attendance.record(bridge, 'session', automated);

      const replay = message('automated');
      attendance.coalesce(replay, [human, automated]);
      attendance.record(bridge, 'session', replay);
      expect(bridge.reportUserMessageAccepted).toHaveBeenCalledExactlyOnceWith(
        'session',
      );
      expect(await attendance.forEnvelope(replay)).toBe(expected);
    },
  );

  it('still counts a human item in a batch when only other items were reported', async () => {
    const attendance = new ChannelMessageAttendance();
    const reported = message('human');
    attendance.record(
      { reportUserMessageAccepted: vi.fn().mockResolvedValue(true) },
      'session',
      reported,
    );
    const replay = message('automated');
    attendance.coalesce(replay, [reported, message(), message('automated')]);
    expect(await attendance.forEnvelope(replay)).toBe('human');
  });
});
