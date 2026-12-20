/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { ManagedSessionEvent } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import type { ChatRecord } from '@qwen-code/qwen-code-core/services/chatRecordingService.js';
import {
  canProjectHostedHistoryFromCompaction,
  consumedHostedModelRounds,
  excludedHostedPrompts,
  filterHostedTurnHistory,
  isExcludedHostedRecord,
  lastManagedProjectedRecordUuid,
  normalizeHostedTurnRecords,
} from './hosted-turn-history.js';
import { buildSessionHistoryFromConversation } from '@qwen-code/qwen-code-core/services/session-api-history.js';
import { getApiHistoryPromptId } from '@qwen-code/qwen-code-core/utils/api-history-metadata.js';
import { CompressionStatus } from '@qwen-code/qwen-code-core/core/turn.js';

describe('Hosted committed-work exclusions', () => {
  it.each([
    ['cancelled', 'harness_interruption', 'assistant', false],
    ['cancelled', 'harness_interruption', 'tool_result', false],
    ['cancelled', 'harness_interruption', 'user', true],
    ['cancelled', 'cancelled', 'assistant', true],
    ['error', 'error', 'assistant', true],
    ['completed', 'end_turn', 'user', false],
  ] as const)(
    'exclusion for %s/%s with only %s work is %s',
    (outcome, stopReason, type, excluded) => {
      const event = {
        kind: 'turn.settled',
        payload: { turnId: 'turn-a', outcome, stopReason },
      } as unknown as ManagedSessionEvent;
      const record = {
        uuid: 'record-a',
        parentUuid: null,
        sessionId: 'session',
        timestamp: '2026-11-10T00:00:00.000Z',
        cwd: '/workspace',
        version: 'test',
        daemonPromptId: 'turn-a',
        type,
        message: {
          role: type === 'assistant' ? 'model' : 'user',
          parts: [{ text: 'committed content' }],
        },
      } satisfies ChatRecord;
      expect(excludedHostedPrompts([event], [record]).has('turn-a')).toBe(
        excluded,
      );
    },
  );

  it('scopes committed work to the interrupted turn, not the whole session', () => {
    const envelope = {
      parentUuid: null,
      sessionId: 'session',
      timestamp: '2026-11-12T00:00:00.000Z',
      cwd: '/workspace',
      version: 'test',
    };
    const events = [
      {
        kind: 'turn.settled',
        payload: {
          turnId: 'turn-a',
          outcome: 'cancelled',
          stopReason: 'harness_interruption',
        },
      },
      {
        kind: 'turn.settled',
        payload: {
          turnId: 'turn-b',
          outcome: 'completed',
          stopReason: 'end_turn',
        },
      },
    ] as unknown as ManagedSessionEvent[];
    const records = [
      {
        ...envelope,
        uuid: 'a-user',
        daemonPromptId: 'turn-a',
        type: 'user',
        message: { role: 'user', parts: [{ text: 'abandoned input' }] },
      },
      {
        ...envelope,
        uuid: 'b-assistant',
        daemonPromptId: 'turn-b',
        type: 'assistant',
        message: { role: 'model', parts: [{ text: 'committed work' }] },
      },
    ] satisfies ChatRecord[];
    const excluded = excludedHostedPrompts(events, records);
    // turn-b's committed work must not exempt turn-a's bare interrupted input.
    expect(excluded.has('turn-a')).toBe(true);
    expect(excluded.has('turn-b')).toBe(false);
  });
});

describe('Hosted snapshot turn identities', () => {
  it('excludes a cancelled group from raw history without record filtering', () => {
    const raw: ChatRecord[] = (
      [
        ['cancelled-user', 'cancelled', 'user', 'cancelled instruction'],
        ['cancelled-answer', 'cancelled', 'assistant', 'cancelled answer'],
        ['completed-user', 'completed', 'user', 'completed instruction'],
        ['completed-answer', 'completed', 'assistant', 'completed answer'],
      ] as const
    ).map(([uuid, daemonPromptId, type, text]) => ({
      uuid,
      daemonPromptId,
      type,
      parentUuid: null,
      sessionId: 'session',
      timestamp: '2026-11-11T00:00:00.000Z',
      cwd: '/workspace',
      version: 'hosted-harness/1',
      message: {
        role: type === 'assistant' ? 'model' : 'user',
        parts: [{ text }],
      },
    }));
    const original = structuredClone(raw);
    const excluded = new Set(['cancelled']);
    const history = filterHostedTurnHistory(
      buildSessionHistoryFromConversation({
        messages: normalizeHostedTurnRecords(raw, excluded),
      }).apiHistory,
      excluded,
    );

    expect(history.map((entry) => entry.parts?.[0].text)).toEqual([
      'completed instruction',
      'completed answer',
    ]);
    expect(raw).toEqual(original);
  });

  it.each(
    [false, true].flatMap((canonical) =>
      [false, true].map((wake) => ({ canonical, wake })),
    ),
  )(
    'keeps a later wake-only group after exclusion (canonical=$canonical, excluded wake=$wake)',
    ({ canonical, wake }) => {
      const envelope = {
        parentUuid: null,
        sessionId: 'session',
        timestamp: '2026-11-10T00:00:00.000Z',
        cwd: '/workspace',
        version: 'hosted-harness/1',
      };
      const raw: ChatRecord[] = [
        {
          ...envelope,
          uuid: 'cancelled-user',
          type: 'user',
          daemonPromptId: 'cancelled',
          message: { role: 'user', parts: [{ text: 'cancelled instruction' }] },
        },
        {
          ...envelope,
          uuid: 'cancelled-answer',
          type: 'assistant',
          daemonPromptId: 'cancelled',
          message: { role: 'model', parts: [{ text: 'cancelled answer' }] },
        },
        {
          ...envelope,
          uuid: 'wake-attempt',
          type: 'system',
          subtype: 'turn_attempt',
          daemonPromptId: 'wake',
        },
        {
          ...envelope,
          uuid: 'wake-answer',
          type: 'assistant',
          daemonPromptId: 'wake',
          message: {
            role: 'model',
            parts: [{ text: 'completed wake answer' }],
          },
        },
      ];
      if (wake)
        raw[0] = {
          ...envelope,
          uuid: 'cancelled-attempt',
          type: 'system',
          subtype: 'turn_attempt',
          daemonPromptId: 'cancelled',
        };
      const projected = buildSessionHistoryFromConversation({
        messages: canonical ? normalizeHostedTurnRecords(raw) : raw,
      }).apiHistory;
      const prefix = [
        { role: 'user', parts: [{ text: 'compressed summary' }] },
        { role: 'model', parts: [{ text: 'Understood.' }] },
      ];
      const snapshot: ChatRecord = JSON.parse(
        JSON.stringify({
          ...envelope,
          uuid: 'snapshot',
          type: 'system',
          subtype: 'chat_compression',
          systemPayload: {
            info: {
              compressionStatus: CompressionStatus.COMPRESSED,
              originalTokenCount: 100,
              newTokenCount: 10,
            },
            compressedHistory: [...prefix, ...projected],
            promptIds: [
              null,
              null,
              ...projected.map((entry) => getApiHistoryPromptId(entry) ?? null),
            ],
            summaryPrefixLength: 2,
          },
        }),
      );
      const records = [...raw, snapshot];
      const original = structuredClone(records);
      const excluded = new Set(['cancelled']);
      const normalized = normalizeHostedTurnRecords(records, excluded);
      const history = filterHostedTurnHistory(
        buildSessionHistoryFromConversation({
          messages: normalized.filter(
            (record) => !isExcludedHostedRecord(record, excluded),
          ),
        }).apiHistory,
        excluded,
      );
      expect(history.map((entry) => entry.parts?.[0].text)).toEqual(
        canonical
          ? ['compressed summary', 'Understood.', 'completed wake answer']
          : ['completed wake answer'],
      );
      expect(getApiHistoryPromptId(history.at(-1)!)).toBe('wake');
      expect(records).toEqual(original);
    },
  );

  it('counts only non-client-initiated assistant records for the active prompt', () => {
    const base = {
      parentUuid: null,
      sessionId: 'session',
      timestamp: '2026-12-06T00:00:00.000Z',
      cwd: '/workspace',
      version: 'hosted-harness/1',
    };
    const records: ChatRecord[] = [
      { ...base, uuid: 'p0-a', type: 'assistant', daemonPromptId: 'other' },
      { ...base, uuid: 'p1-u', type: 'user', daemonPromptId: 'p1' },
      {
        ...base,
        uuid: 'p1-skill',
        type: 'assistant',
        daemonPromptId: 'p1',
        clientInitiatedSkills: true,
      },
      { ...base, uuid: 'p1-tr0', type: 'tool_result', daemonPromptId: 'p1' },
      { ...base, uuid: 'p1-a1', type: 'assistant', daemonPromptId: 'p1' },
      { ...base, uuid: 'p1-tr1', type: 'tool_result', daemonPromptId: 'p1' },
      { ...base, uuid: 'p1-a2', type: 'assistant', daemonPromptId: 'p1' },
      { ...base, uuid: 'p1-sys', type: 'system', daemonPromptId: 'p1' },
    ];
    expect(consumedHostedModelRounds(records, 'p1')).toBe(2);
    expect(consumedHostedModelRounds(records, 'missing')).toBe(0);
  });

  it('resumes after the round stamped on the last batch, not the record count', () => {
    const base = {
      parentUuid: null,
      sessionId: 'session',
      timestamp: '2026-12-06T00:00:00.000Z',
      cwd: '/workspace',
      version: 'hosted-harness/1',
      daemonPromptId: 'p1',
    };
    // Rounds 0 and 2 were Stop-hook continuations that committed nothing.
    const records: ChatRecord[] = [
      { ...base, uuid: 'p1-u', type: 'user' },
      {
        ...base,
        uuid: 'p1-skill',
        type: 'assistant',
        clientInitiatedSkills: true,
      },
      { ...base, uuid: 'p1-a1', type: 'assistant', hostedModelRound: 1 },
      { ...base, uuid: 'p1-tr1', type: 'tool_result' },
      { ...base, uuid: 'p1-a3', type: 'assistant', hostedModelRound: 3 },
      { ...base, uuid: 'p1-tr3', type: 'tool_result' },
    ];
    expect(consumedHostedModelRounds(records, 'p1')).toBe(4);
  });

  describe('canProjectHostedHistoryFromCompaction & lastManagedProjectedRecordUuid', () => {
    const base = {
      parentUuid: null,
      sessionId: 'session',
      timestamp: '2026-12-20T00:00:00.000Z',
      cwd: '/workspace',
      version: 'hosted-harness/1',
    };

    const event = (
      sequence: number,
      kind: string,
      payload: Record<string, unknown>,
    ) => ({ sequence, kind, payload }) as unknown as ManagedSessionEvent;

    const compaction = (
      overrides: Record<string, unknown> = {},
    ): ChatRecord => ({
      ...base,
      uuid: 'compaction-1',
      type: 'system',
      subtype: 'chat_compression',
      systemPayload: {
        info: {
          compressionStatus: CompressionStatus.COMPRESSED,
          originalTokenCount: 1000,
          newTokenCount: 200,
        },
        compressedHistory: [
          { role: 'user', parts: [{ text: 'summary' }] },
          { role: 'model', parts: [{ text: 'Understood.' }] },
          { role: 'user', parts: [{ text: 'recent' }] },
        ],
        summaryPrefixLength: 2,
        promptIds: [null, null, 'turn-2'],
        ...overrides,
      },
    });

    it('allows skipping pre-compaction reads for canonical snapshots with settled history', () => {
      const events = [
        event(2, 'input.accepted', { inputId: 'turn-1', turnId: 'turn-1' }),
        event(4, 'turn.settled', { turnId: 'turn-1', outcome: 'completed' }),
        event(5, 'input.accepted', { inputId: 'turn-2', turnId: 'turn-2' }),
        event(7, 'turn.settled', { turnId: 'turn-2', outcome: 'completed' }),
        event(8, 'context.compacted', {}),
      ];
      expect(
        canProjectHostedHistoryFromCompaction(events, compaction(), 8),
      ).toBe(true);
    });

    it('allows skipping pre-compaction reads after automatic mid-turn compression once that turn settles', () => {
      const events = [
        event(2, 'input.accepted', { inputId: 'turn-1', turnId: 'turn-1' }),
        event(4, 'context.compacted', {}),
        event(6, 'turn.settled', { turnId: 'turn-1', outcome: 'completed' }),
      ];
      expect(
        canProjectHostedHistoryFromCompaction(
          events,
          compaction({ promptIds: [null, null, 'turn-1'] }),
          4,
        ),
      ).toBe(true);
    });

    it('allows skipping for plain/imported snapshots without promptIds when no turns were excluded', () => {
      const events = [
        event(2, 'turn.settled', { turnId: 'turn-1', outcome: 'completed' }),
        event(3, 'context.compacted', {}),
      ];
      const importedSnapshot = compaction({
        summaryPrefixLength: undefined,
        promptIds: undefined,
      });
      expect(
        canProjectHostedHistoryFromCompaction(events, importedSnapshot, 3),
      ).toBe(true);
    });

    it('falls back when an unmarked legacy tail coexists with an excluded turn', () => {
      const events = [
        event(2, 'input.accepted', { inputId: 'turn-1', turnId: 'turn-1' }),
        event(3, 'turn.settled', { turnId: 'turn-1', outcome: 'error' }),
        event(4, 'context.compacted', {}),
      ];
      const legacySnapshot = compaction({
        promptIds: [null, null, null],
      });
      expect(
        canProjectHostedHistoryFromCompaction(events, legacySnapshot, 4),
      ).toBe(false);
    });

    it('falls back when snapshot promptIds contain an unmapped legacy rewind id', () => {
      const events = [
        event(2, 'input.accepted', { inputId: 'turn-1', turnId: 'turn-1' }),
        event(4, 'turn.settled', { turnId: 'turn-1', outcome: 'completed' }),
        event(5, 'context.compacted', {}),
      ];
      const legacySnapshot = compaction({
        promptIds: [null, null, 'legacy-record-uuid'],
      });
      expect(
        canProjectHostedHistoryFromCompaction(events, legacySnapshot, 5),
      ).toBe(false);
    });

    it('falls back when any turn settled as a harness_interruption cancellation or remains unsettled before compaction', () => {
      const interruptedEvents = [
        event(2, 'input.accepted', { inputId: 'turn-1', turnId: 'turn-1' }),
        event(4, 'turn.settled', {
          turnId: 'turn-1',
          outcome: 'cancelled',
          stopReason: 'harness_interruption',
        }),
        event(5, 'context.compacted', {}),
      ];
      expect(
        canProjectHostedHistoryFromCompaction(
          interruptedEvents,
          compaction({ promptIds: [null, null, 'turn-1'] }),
          5,
        ),
      ).toBe(false);

      const unsettledEvents = [
        event(2, 'input.accepted', { inputId: 'turn-1', turnId: 'turn-1' }),
        event(5, 'context.compacted', {}),
      ];
      expect(
        canProjectHostedHistoryFromCompaction(
          unsettledEvents,
          compaction({ promptIds: [null, null, 'turn-1'] }),
          5,
        ),
      ).toBe(false);
    });

    it('resolves lastManagedProjectedRecordUuid from message and branch-checkpoint events only', () => {
      const events = [
        event(2, 'message.committed', { messageId: 'msg-1' }),
        event(3, 'checkpoint.committed', {
          checkpointId: 'ckpt-state',
          stateRef: { kind: 'managed-checkpoint' },
        }),
        event(4, 'checkpoint.committed', {
          checkpointId: 'branch-1',
          stateRef: { kind: 'managed-branch-checkpoint' },
        }),
        event(5, 'context.compacted', {}),
        event(6, 'message.committed', { messageId: 'msg-2' }),
      ];
      expect(lastManagedProjectedRecordUuid(events, 5)).toBe('branch-1');
      expect(lastManagedProjectedRecordUuid(events, 6)).toBe('msg-2');
      expect(lastManagedProjectedRecordUuid(events, 3)).toBe('msg-1');
      expect(lastManagedProjectedRecordUuid(events, 1)).toBeNull();
    });
  });
});
