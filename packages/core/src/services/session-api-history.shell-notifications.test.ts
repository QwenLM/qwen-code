/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { ApprovalMode } from '../config/approval-mode.js';
import { getPermissionContextSnapshot } from '../core/permission-context.js';
import { buildSessionRecoveryPlanFromApiHistory } from '../core/session-recovery.js';
import { CompressionStatus } from '../core/turn.js';
import { getAutoMemorySnapshot } from '../memory/request-context.js';
import {
  isApiHistoryDeliveredNotificationTurn,
  SHELL_NOTIFICATION_ID_METADATA,
} from '../utils/api-history-metadata.js';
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

const sentShell = {
  text: shellText,
  partMetadata: { [SHELL_NOTIFICATION_ID_METADATA]: 'bg_1234abcd' },
};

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

  it('keeps the tool result and unrelated notices when replaying a rejected continuation', () => {
    const call = { id: 'call', name: 'read_file' };
    const result = {
      functionResponse: { ...call, response: { output: 'ok' } },
    };
    const earlierNotice = {
      ...sentShell,
      partMetadata: { [SHELL_NOTIFICATION_ID_METADATA]: 'bg_abcd1234' },
    };
    const records: ChatRecord[] = [
      { ...user('input', null, 'Question'), promptId: 'prompt-1' },
      {
        ...notification('earlier', 'input', shellText),
        message: { role: 'user', parts: [earlierNotice] },
      },
      {
        ...base,
        uuid: 'call',
        parentUuid: 'earlier',
        type: 'assistant',
        message: { role: 'model', parts: [{ functionCall: call }] },
      },
      {
        ...base,
        uuid: 'tool',
        parentUuid: 'call',
        type: 'tool_result',
        message: { role: 'user', parts: [result] },
      },
      {
        ...notification('shell', 'tool', shellText),
        message: { role: 'user', parts: [sentShell] },
      },
      {
        ...base,
        uuid: 'rejection',
        parentUuid: 'shell',
        type: 'system',
        subtype: 'input_rejected',
        systemPayload: { shellNotificationIds: ['bg_1234abcd'] },
      },
    ];
    const restored = buildSessionHistoryFromConversation({ messages: records });
    expect(restored.apiHistory.map(({ parts }) => parts)).toEqual([
      [{ text: 'Question' }],
      [earlierNotice],
      [{ functionCall: call }],
      [result],
    ]);

    const { records: kept } = deleteTranscriptMessageGroups(
      records,
      ['input'],
      {
        ...base,
        uuid: 'deletion',
        parentUuid: null,
        type: 'system',
      },
    );
    expect(kept.map(({ uuid }) => uuid)).toContain('rejection');
    expect(
      buildSessionHistoryFromConversation({ messages: kept }).apiHistory.map(
        ({ parts }) => parts,
      ),
    ).toEqual([[earlierNotice]]);
  });

  it('removes only the rejected Shell part of a delivered notification or checkpoint', () => {
    const other = { text: 'Another task finished' };
    const message = { role: 'user', parts: [sentShell, other] };
    const records: ChatRecord[] = [
      {
        ...notification('automated', 'prior', shellText),
        deliveredTurn: true,
        message,
      },
      {
        ...base,
        uuid: 'rejection',
        parentUuid: 'automated',
        type: 'system',
        subtype: 'input_rejected',
        systemPayload: { shellNotificationIds: ['bg_1234abcd'] },
      },
    ];
    const restored = buildSessionHistoryFromConversation({ messages: records });
    expect(restored.apiHistory.map(({ parts }) => parts)).toEqual([[other]]);
    expect(isApiHistoryDeliveredNotificationTurn(restored.apiHistory[0]!)).toBe(
      true,
    );

    const compacted = buildSessionHistoryFromConversation({
      messages: [
        {
          ...base,
          uuid: 'automated',
          parentUuid: 'prior',
          type: 'system',
          subtype: 'chat_compression',
          systemPayload: {
            info: {
              originalTokenCount: 100,
              newTokenCount: 80,
              compressionStatus: CompressionStatus.COMPRESSED,
            },
            compressedHistory: [message],
          },
        },
        records[1]!,
      ],
    });
    expect(compacted.apiHistory.map(({ parts }) => parts)).toEqual([[other]]);
  });

  it.each(['permission_context_snapshot', 'memory_catalog_snapshot'] as const)(
    'keeps the tool continuation recoverable with a %s after the rejected Shell notice',
    (subtype) => {
      const call = { id: 'call', name: 'read_file' };
      const result = {
        functionResponse: { ...call, response: { output: 'ok' } },
      };
      const snapshot =
        subtype === 'permission_context_snapshot'
          ? getPermissionContextSnapshot([], ApprovalMode.DEFAULT)!
          : getAutoMemorySnapshot([], '## /workspace/MEMORY.md\n\nNotes')!;
      const messages: ChatRecord[] = [
        {
          ...base,
          uuid: 'compaction',
          parentUuid: null,
          type: 'system',
          subtype: 'chat_compression',
          systemPayload: {
            info: {
              originalTokenCount: 100,
              newTokenCount: 80,
              compressionStatus: CompressionStatus.COMPRESSED,
            },
            compressedHistory: [
              { role: 'user', parts: [{ text: 'Summary' }] },
              { role: 'model', parts: [{ functionCall: call }] },
              { role: 'user', parts: [result] },
            ],
          },
        },
        {
          ...notification('shell', 'compaction', shellText),
          message: { role: 'user', parts: [sentShell] },
        },
        {
          ...base,
          uuid: 'snapshot',
          parentUuid: 'shell',
          type: 'system',
          subtype,
          message: { role: 'user', parts: [snapshot] },
        },
        {
          ...base,
          uuid: 'rejection',
          parentUuid: 'snapshot',
          type: 'system',
          subtype: 'input_rejected',
          systemPayload: { shellNotificationIds: ['bg_1234abcd'] },
        },
      ];
      const { apiHistory, completedToolCallIds } =
        buildSessionHistoryFromConversation({ messages });
      const plan = buildSessionRecoveryPlanFromApiHistory({
        sessionId: base.sessionId,
        apiHistory,
        completedToolCallIds,
      });
      expect(plan.apiHistory.at(-1)?.parts).toEqual([result, snapshot]);
      expect(plan.continuation?.parts).toEqual([result, snapshot]);
    },
  );
});
