/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { CompressionStatus } from '../core/turn.js';
import { isApiHistoryDeliveredNotificationTurn } from '../utils/api-history-metadata.js';
import { deleteTranscriptMessageGroups } from '../utils/message-group-deletion.js';
import type { ChatRecord } from './chatRecordingService.js';
import { buildSessionHistoryFromConversation } from './session-api-history.js';

const base = {
  sessionId: 'session',
  timestamp: '2026-12-29T00:00:00.000Z',
  cwd: '/workspace',
  version: 'test',
};

const shellText = [
  '<task-notification>',
  '<task-id>bg_1234abcd</task-id>',
  '<kind>shell</kind>',
  '<status>failed</status>',
  '</task-notification>',
].join('\n');

function user(uuid: string, parentUuid: string | null, text: string) {
  return {
    ...base,
    uuid,
    parentUuid,
    type: 'user',
    message: { role: 'user', parts: [{ text }] },
  } satisfies ChatRecord;
}

function notification(
  uuid: string,
  parentUuid: string,
  text: string,
): ChatRecord {
  return {
    ...user(uuid, parentUuid, text),
    subtype: 'notification',
    provenance: 'system',
  };
}

describe('Shell notifications in session API history', () => {
  it.each(['legacy', 'current', 'compacted'])(
    'removes rejected input and its Shell notice while preserving independent notices (%s)',
    (source) => {
      const prompt = {
        ...user('input', null, 'Question'),
        promptId: 'prompt-1',
      };
      const records: ChatRecord[] = [prompt];
      if (source === 'compacted') {
        records.push({
          ...base,
          uuid: 'compaction',
          parentUuid: 'input',
          type: 'system',
          subtype: 'chat_compression',
          systemPayload: {
            info: {
              originalTokenCount: 100,
              newTokenCount: 80,
              compressionStatus: CompressionStatus.COMPRESSED,
            },
            compressedHistory: [prompt.message],
            promptIds: [prompt.promptId],
          },
        });
      }
      const otherText = shellText.replace('bg_1234abcd', 'bg_abcd1234');
      records.push(
        {
          ...notification('independent', records.at(-1)!.uuid, otherText),
          notificationAwaitingDelivery: true,
          systemPayload: {
            displayText: 'Other Shell finished',
            backgroundTask: {
              taskId: 'bg_abcd1234',
              kind: 'shell',
              status: 'failed',
            },
          },
        },
        {
          ...notification('attached', 'independent', shellText),
          ...(source === 'legacy' ? {} : { promptId: 'prompt-1' }),
        },
      );

      const accepted = buildSessionHistoryFromConversation({
        messages: records,
      });
      expect(accepted.apiHistory.map(({ parts }) => parts)).toEqual(
        source === 'legacy'
          ? [
              [{ text: 'Question' }],
              [{ text: otherText }],
              [{ text: shellText }],
            ]
          : [
              [{ text: 'Question' }, { text: shellText }],
              [{ text: otherText }],
            ],
      );

      const rejected: ChatRecord = {
        ...base,
        uuid: 'rejection',
        parentUuid: 'attached',
        type: 'system',
        subtype: 'input_rejected',
        promptId: 'prompt-1',
      };
      records.push(rejected, {
        ...rejected,
        uuid: 'delivery',
        parentUuid: 'rejection',
        subtype: 'background_notification_delivery',
        systemPayload: { taskId: 'bg_abcd1234', deliveredTurn: true },
      });
      const restored = buildSessionHistoryFromConversation({
        messages: records,
      });
      expect(restored.apiHistory.map(({ parts }) => parts)).toEqual([
        [{ text: otherText }],
      ]);
      expect(
        isApiHistoryDeliveredNotificationTurn(restored.apiHistory[0]!),
      ).toBe(true);
    },
  );

  it('keeps an unowned legacy Shell notice separate after deleting another turn', () => {
    const records: ChatRecord[] = [
      { ...user('first', null, 'Interrupted question'), promptId: 'prompt-1' },
      { ...user('second', 'first', 'Deleted question'), promptId: 'prompt-2' },
      notification('shell', 'second', shellText),
      {
        ...base,
        uuid: 'reply',
        parentUuid: 'shell',
        type: 'assistant',
        message: { role: 'model', parts: [{ text: 'Deleted reply' }] },
      },
    ];
    const { records: kept } = deleteTranscriptMessageGroups(
      records,
      ['second'],
      {
        ...base,
        uuid: 'deletion',
        parentUuid: null,
        type: 'system',
      },
    );
    const restored = buildSessionHistoryFromConversation({ messages: kept });
    expect(restored.apiHistory.map(({ parts }) => parts)).toEqual([
      [{ text: 'Interrupted question' }],
      [{ text: shellText }],
    ]);
    expect(restored.trailingSystemNotifications).toBe(1);
  });
});
