/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it } from 'vitest';
import { CompressionStatus } from '../core/turn.js';
import type { ChatRecord } from '../services/chatRecordingService.js';
import { buildApiHistoryFromConversation } from '../services/session-api-history.js';
import { getApiHistoryPromptId } from './api-history-metadata.js';
import {
  deleteTranscriptMessageGroups,
  getTranscriptMessageGroups,
} from './message-group-deletion.js';

const base = {
  sessionId: 's',
  timestamp: '2026-10-15T00:00:00Z',
  cwd: '/project',
  version: '1',
  type: 'system',
} as const;
const anchor = { ...base, uuid: 'anchor', parentUuid: null };
const rawCommand = '/probe sample';
const promptId = 's########2';
const input = { role: 'user', parts: [{ text: 'expanded' }] };
const reply = { role: 'model', parts: [{ text: 'OK' }] };
const invocation: ChatRecord = {
  ...base,
  uuid: 'invocation',
  parentUuid: null,
  subtype: 'slash_command',
  promptId,
  systemPayload: { phase: 'invocation', rawCommand, sentToModel: false },
};
const turn: ChatRecord[] = [
  invocation,
  {
    ...base,
    uuid: 'result',
    parentUuid: 'invocation',
    subtype: 'slash_command',
    systemPayload: { phase: 'result', rawCommand, outputHistoryItems: [] },
  },
  {
    ...base,
    uuid: 'user',
    parentUuid: 'result',
    type: 'user',
    promptId,
    message: input,
    systemPayload: {
      displayText: rawCommand,
      hookContext: '',
      skillActivation: { trigger: 'manual' },
    },
  },
  {
    ...base,
    uuid: 'reply',
    parentUuid: 'user',
    type: 'assistant',
    message: reply,
  },
];
const snapshot: ChatRecord = {
  ...base,
  uuid: 'files',
  parentUuid: 'reply',
  subtype: 'file_history_snapshot',
  systemPayload: {
    snapshots: [
      { promptId, timestamp: base.timestamp, trackedFileBackups: {} },
    ],
  },
};
const compression = {
  ...base,
  uuid: 'compressed',
  parentUuid: 'files',
  subtype: 'chat_compression',
  systemPayload: {
    info: {
      originalTokenCount: 20,
      newTokenCount: 5,
      compressionStatus: CompressionStatus.COMPRESSED,
    },
    compressedHistory: [input, reply],
    summaryPrefixLength: 0,
    promptIds: [promptId, null],
  },
} satisfies ChatRecord;

it('deletes a skill and its command together, independently of an interrupted invocation', () => {
  const records = [
    { ...invocation, uuid: 'interrupted', promptId: 's########1' },
    { ...invocation, parentUuid: 'interrupted' },
    ...turn.slice(1),
    snapshot,
    compression,
  ];
  expect(getTranscriptMessageGroups(records)).toEqual([
    { id: 'interrupted', recordIds: ['interrupted'] },
    { id: 'user', recordIds: ['invocation', 'result', 'user', 'reply'] },
  ]);
  const { records: kept, result } = deleteTranscriptMessageGroups(
    records,
    ['interrupted'],
    anchor,
  );
  expect(result.removedApiPromptIds).toEqual([]);
  const history = buildApiHistoryFromConversation({ messages: kept });
  expect(history).toMatchObject([input, reply]);
  expect(getApiHistoryPromptId(history[0])).toBe(promptId);
  expect(kept.find((r) => r.uuid === 'files')).toEqual(snapshot);
  const deleted = deleteTranscriptMessageGroups(records, ['user'], anchor);
  expect(deleted.records.map((r) => r.uuid)).toEqual([
    'interrupted',
    'files',
    'compressed',
    'anchor',
  ]);
  expect(deleted.records[1].systemPayload).toEqual({ snapshots: [] });
  expect(deleted.result.removedApiPromptIds).toEqual([promptId]);
  expect(
    buildApiHistoryFromConversation({ messages: deleted.records }),
  ).toEqual([]);
});

it('does not pair an untagged user turn that reused the same ID', () => {
  const records = [...turn, snapshot, compression];
  records[2] = { ...records[2], systemPayload: undefined };
  const { records: kept } = deleteTranscriptMessageGroups(
    records,
    ['invocation'],
    anchor,
  );
  expect(buildApiHistoryFromConversation({ messages: kept })).toMatchObject([
    input,
    reply,
  ]);
  expect(kept.find((r) => r.uuid === 'files')).toEqual(snapshot);
});

it('still checks compression ownership when deleting a skill turn', () => {
  const checkpoint = {
    ...compression,
    systemPayload: { ...compression.systemPayload, promptIds: undefined },
  };
  expect(() =>
    deleteTranscriptMessageGroups(
      [...turn, snapshot, checkpoint],
      ['user'],
      anchor,
    ),
  ).toThrow('no reliable raw input identities');
});
