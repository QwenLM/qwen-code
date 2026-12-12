/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { Part } from '@google/genai';
import type { ChatRecord } from './chatRecordingService.js';
import {
  appendSparseBranchPointRecord,
  resolveBranchPoints,
  resolveBranchPointsForReplayChain,
  resolveCompletedTurnBranchCandidateFromRecords,
  type BranchPoint,
  type BranchPointBaseIdentity,
  type BranchPointRecord,
} from './branch-points.js';

function record(
  uuid: string,
  parentUuid: string | null,
  type: ChatRecord['type'],
  parts: NonNullable<ChatRecord['message']>['parts'] = [],
): ChatRecord {
  return {
    uuid,
    parentUuid,
    sessionId: '00000000-0000-4000-8000-000000000001',
    timestamp: '2026-07-30T00:00:00.000Z',
    type,
    provenance:
      type === 'user'
        ? 'real_user'
        : type === 'assistant'
          ? 'assistant_output'
          : type === 'tool_result'
            ? 'tool_result'
            : 'system',
    cwd: '/workspace',
    version: 'test',
    message: { role: type === 'assistant' ? 'model' : 'user', parts },
  };
}

function checkpoint(
  uuid: string,
  parentUuid: string,
  assistantRecordUuid: string,
  startExclusiveRecordUuid: string | null = null,
): ChatRecord {
  return {
    ...record(uuid, parentUuid, 'system'),
    subtype: 'branch_checkpoint',
    systemPayload: {
      v: 1,
      startExclusiveRecordUuid,
      assistantRecordUuid,
    },
  };
}

function resolveSingle(records: ChatRecord[]): BranchPoint | undefined {
  return resolveBranchPoints(records).values().next().value;
}

describe('branch points', () => {
  it('creates and recovers checkpoints for turns with internal Code Mode evidence', () => {
    const records = [
      record('calls', null, 'assistant', [
        { functionCall: { id: 'outer', name: 'exec', args: {} } },
      ]),
      ...[
        ['nested-read', 'read_file'],
        ['nested-goal', 'get_goal'],
      ].map(
        ([id, name], index): ChatRecord => ({
          ...record(id, index === 0 ? 'calls' : 'nested-read', 'tool_result', [
            {
              functionResponse: { id, name, response: { output: 'internal' } },
            },
          ]),
          subtype: 'code_mode_tool_result',
          provenance: name === 'get_goal' ? 'goal_runtime' : 'tool_result',
        }),
      ),
      record('outer-result', 'nested-goal', 'tool_result', [
        {
          functionResponse: {
            id: 'outer',
            name: 'exec',
            response: { output: 'ok' },
          },
        },
      ]),
      record('answer', 'outer-result', 'assistant', [{ text: 'done' }]),
    ];
    expect(
      resolveCompletedTurnBranchCandidateFromRecords({
        records,
        startExclusiveRecordUuid: null,
        pendingCallsAtStart: [],
      }),
    ).toEqual({
      startExclusiveRecordUuid: null,
      endInclusiveRecordUuid: 'answer',
      assistantRecordUuid: 'answer',
    });
    expect(
      resolveSingle([...records, checkpoint('c1', 'answer', 'answer')]),
    ).toMatchObject({ checkpointUuid: 'c1', assistantRecordUuid: 'answer' });
  });
  it('resolves a durable checkpoint for a completed text turn', () => {
    const user = record('u1', null, 'user', [{ text: 'question' }]);
    const assistant = record('a1', 'u1', 'assistant', [{ text: 'answer' }]);

    expect(
      resolveSingle([user, assistant, checkpoint('c1', 'a1', 'a1')]),
    ).toEqual({
      startExclusiveRecordUuid: null,
      endInclusiveRecordUuid: 'a1',
      assistantRecordUuid: 'a1',
      checkpointUuid: 'c1',
    });
  });

  it('accepts a closed tool loop with null transcript parts', () => {
    const records = [
      record('u1', null, 'user', [{ text: 'question' }]),
      record('a-tool', 'u1', 'assistant', [
        null,
        { functionCall: { id: 'call-1', name: 'read_file', args: {} } },
      ] as unknown as Part[]),
      record('tool', 'a-tool', 'tool_result', [
        null,
        {
          functionResponse: {
            id: 'call-1',
            name: 'read_file',
            response: { output: 'ok' },
          },
        },
      ] as unknown as Part[]),
      record('a-final', 'tool', 'assistant', [
        null,
        { text: 'done' },
      ] as unknown as Part[]),
    ];

    expect(
      resolveSingle([...records, checkpoint('c1', 'a-final', 'a-final')])
        ?.assistantRecordUuid,
    ).toBe('a-final');
  });

  it.each([
    {
      name: 'a dangling tool call',
      records: () => [
        record('u1', null, 'user', [{ text: 'question' }]),
        record('a1', 'u1', 'assistant', [
          { functionCall: { id: 'call-1', name: 'read_file', args: {} } },
        ]),
      ],
    },
    {
      name: 'a mismatched tool response',
      records: () => [
        record('u1', null, 'user', [{ text: 'question' }]),
        record('a-tool', 'u1', 'assistant', [
          { functionCall: { id: 'call-1', name: 'read_file', args: {} } },
        ]),
        record('tool', 'a-tool', 'tool_result', [
          {
            functionResponse: {
              id: 'wrong-id',
              name: 'read_file',
              response: {},
            },
          },
        ]),
        record('a1', 'tool', 'assistant', [{ text: 'done' }]),
      ],
    },
    {
      name: 'an ambiguous name-only response',
      records: () => [
        record('u1', null, 'user', [{ text: 'question' }]),
        record('a-tool', 'u1', 'assistant', [
          { functionCall: { name: 'read_file', args: { path: 'a' } } },
          { functionCall: { name: 'read_file', args: { path: 'b' } } },
        ]),
        record('tool', 'a-tool', 'tool_result', [
          {
            functionResponse: {
              name: 'read_file',
              response: {},
            },
          },
        ]),
        record('a1', 'tool', 'assistant', [{ text: 'done' }]),
      ],
    },
    {
      name: 'an orphan tool response',
      records: () => [
        record('u1', null, 'user', [{ text: 'question' }]),
        record('tool', 'u1', 'tool_result', [
          {
            functionResponse: {
              id: 'ghost',
              name: 'read_file',
              response: {},
            },
          },
        ]),
        record('a1', 'tool', 'assistant', [{ text: 'done' }]),
      ],
    },
    {
      name: 'two visible assistants',
      records: () => [
        record('u1', null, 'user', [{ text: 'question' }]),
        record('a1', 'u1', 'assistant', [{ text: 'first' }]),
        record('a2', 'a1', 'assistant', [{ text: 'second' }]),
      ],
    },
    {
      name: 'a thought-only assistant',
      records: () => [
        record('u1', null, 'user', [{ text: 'question' }]),
        record('a1', 'u1', 'assistant', [{ thought: true, text: 'internal' }]),
      ],
    },
  ])('rejects $name', ({ records: makeRecords }) => {
    const records = makeRecords();
    const end = records.at(-1)!.uuid;
    expect(
      resolveBranchPoints([...records, checkpoint('c1', end, end)]),
    ).toEqual(new Map());
  });

  it('allows later balanced turns after an earlier dangling call', () => {
    const chain: ChatRecord[] = [
      record('u0', null, 'user', [{ text: 'first' }]),
      record('a-dangling', 'u0', 'assistant', [
        { functionCall: { id: 'crashed', name: 'read_file', args: {} } },
      ]),
      record('u1', 'a-dangling', 'user', [{ text: 'second' }]),
      record('a1', 'u1', 'assistant', [{ text: 'answer' }]),
      checkpoint('c1', 'a1', 'a1'),
      record('u2', 'c1', 'user', [{ text: 'third' }]),
      record('a2', 'u2', 'assistant', [{ text: 'third answer' }]),
      checkpoint('c2', 'a2', 'a2', 'c1'),
    ];

    const points = resolveBranchPoints(chain);
    expect(points.has('c1')).toBe(false);
    expect(points.get('c2')?.assistantRecordUuid).toBe('a2');
  });

  it('keeps carried pending calls separate from calls in the new turn', () => {
    const records = [
      record('u1', 'old-tail', 'user', [{ text: 'continue' }]),
      record('a-tool', 'u1', 'assistant', [
        { functionCall: { name: 'read_file', args: {} } },
      ]),
      record('tool', 'a-tool', 'tool_result', [
        {
          functionResponse: { name: 'read_file', response: { output: 'ok' } },
        },
      ]),
      record('a1', 'tool', 'assistant', [{ text: 'done' }]),
    ];

    expect(
      resolveCompletedTurnBranchCandidateFromRecords({
        records,
        startExclusiveRecordUuid: 'old-tail',
        pendingCallsAtStart: [{ name: 'read_file' }],
      })?.assistantRecordUuid,
    ).toBe('a1');
  });

  it('rejects duplicate record and checkpoint identifiers', () => {
    const duplicateRecord = [
      record('duplicate', null, 'user', [{ text: 'question' }]),
      record('duplicate', 'duplicate', 'assistant', [{ text: 'answer' }]),
      checkpoint('c1', 'duplicate', 'duplicate'),
    ];
    const user = record('u1', null, 'user', [{ text: 'question' }]);
    const assistant = record('a1', 'u1', 'assistant', [{ text: 'answer' }]);
    const first = checkpoint('c1', 'a1', 'a1');
    const second = checkpoint('c2', 'c1', 'a1');

    expect(resolveBranchPoints(duplicateRecord)).toEqual(new Map());
    expect(resolveBranchPoints([user, assistant, first, second])).toEqual(
      new Map(),
    );
  });

  it.each([
    {
      name: 'detached from its parent',
      checkpoint: checkpoint('c1', 'u1', 'a1'),
    },
    {
      name: 'using a missing start boundary',
      checkpoint: checkpoint('c1', 'a1', 'a1', 'missing'),
    },
    {
      name: 'claiming a different assistant',
      checkpoint: checkpoint('c1', 'a1', 'other'),
    },
  ])('rejects a checkpoint $name', ({ checkpoint: invalid }) => {
    const user = record('u1', null, 'user', [{ text: 'question' }]);
    const assistant = record('a1', 'u1', 'assistant', [{ text: 'answer' }]);
    expect(resolveBranchPoints([user, assistant, invalid])).toEqual(new Map());
  });

  it.each([
    { v: 2, startExclusiveRecordUuid: null, assistantRecordUuid: 'a1' },
    { v: 1, startExclusiveRecordUuid: null, assistantRecordUuid: '' },
    { v: 1, startExclusiveRecordUuid: 42, assistantRecordUuid: 'a1' },
  ])('rejects malformed checkpoint payload %#', (payload) => {
    const user = record('u1', null, 'user', [{ text: 'question' }]);
    const assistant = record('a1', 'u1', 'assistant', [{ text: 'answer' }]);
    const invalid: ChatRecord = {
      ...record('c1', 'a1', 'system'),
      subtype: 'branch_checkpoint',
      systemPayload: payload as ChatRecord['systemPayload'],
    };
    expect(resolveBranchPoints([user, assistant, invalid])).toEqual(new Map());
  });

  it('resolves successive checkpoints without rescanning through a wrapper API', () => {
    const chain = [
      record('u1', null, 'user', [{ text: 'first' }]),
      record('a1', 'u1', 'assistant', [{ text: 'first answer' }]),
      checkpoint('c1', 'a1', 'a1'),
      record('u2', 'c1', 'user', [{ text: 'second' }]),
      record('a2', 'u2', 'assistant', [{ text: 'second answer' }]),
      checkpoint('c2', 'a2', 'a2', 'c1'),
    ];

    expect([...resolveBranchPoints(chain).keys()]).toEqual(['c1', 'c2']);
  });

  it('sparse branchPointRecords omits non-branch records, merges duplicate parts fragments with first-wins identity, and matches full resolveBranchPoints', () => {
    const sparse = new Map<string, BranchPointRecord>();
    const byUuid = new Map<string, BranchPointBaseIdentity>();
    const allRecords: ChatRecord[] = [];
    const feed = (rec: ChatRecord) => {
      allRecords.push(rec);
      const existing = byUuid.get(rec.uuid);
      appendSparseBranchPointRecord(sparse, rec, existing);
      if (!existing) {
        byUuid.set(rec.uuid, {
          parentUuid: rec.parentUuid,
          type: rec.type,
          ...(rec.subtype !== undefined ? { subtype: rec.subtype } : {}),
        });
      }
    };

    const u1 = record('u1', null, 'user', [{ text: 'question' }]);
    const uiTel: ChatRecord = {
      ...record('tel-1', 'u1', 'system'),
      subtype: 'ui_telemetry',
    };
    // Fragment 1 of a1 has no visible text (thought only); fragment 2 has type='user'
    // (projects nothing for assistant branch-point parts); fragment 3 adds call-1 and
    // fragment 4 merges call-2 onto existing sparse['a1']. Similarly tr-1 merges two
    // functionResponse fragments; dropping existing.message.parts breaks tool closure
    // and makes the checkpoint below unresolvable.
    const a1Frag1 = record('a1', 'tel-1', 'assistant', [
      { text: 'thinking', thought: true },
    ]);
    const a1Frag2 = record('a1', 'wrong-parent', 'user', [
      { text: 'ignored user fragment' },
    ]);
    const a1Frag3 = record('a1', 'wrong-parent-2', 'assistant', [
      { functionCall: { id: 'call-1', name: 'read_file', args: {} } },
    ]);
    const a1Frag4 = record('a1', 'wrong-parent-3', 'assistant', [
      { functionCall: { id: 'call-2', name: 'grep_search', args: {} } },
    ]);
    const tr1Frag1 = record('tr-1', 'a1', 'tool_result', [
      { functionResponse: { id: 'call-1', name: 'read_file', response: {} } },
    ]);
    const tr1Frag2 = record('tr-1', 'wrong-parent-4', 'tool_result', [
      { functionResponse: { id: 'call-2', name: 'grep_search', response: {} } },
    ]);
    const a2 = record('a2', 'tr-1', 'assistant', [{ text: 'final answer' }]);
    // Fragment 1 of cp-bad has no payload; fragment 2 attempts to inject one (must stay ignored).
    const cpEmptyFrag1: ChatRecord = {
      ...record('cp-bad', 'a2', 'system'),
      subtype: 'branch_checkpoint',
    };
    const cpEmptyFrag2 = checkpoint('cp-bad', 'a2', 'a2');
    const cpValid = checkpoint('cp-1', 'a2', 'a2');

    for (const r of [
      u1,
      uiTel,
      a1Frag1,
      a1Frag2,
      a1Frag3,
      a1Frag4,
      tr1Frag1,
      tr1Frag2,
      a2,
      cpEmptyFrag1,
      cpEmptyFrag2,
    ]) {
      feed(r);
    }

    // Non-branch records (u1, uiTel, cp-bad) were omitted from sparse map.
    expect(sparse.has('u1')).toBe(false);
    expect(sparse.has('tel-1')).toBe(false);
    expect(sparse.has('cp-bad')).toBe(false);
    // a1 and tr-1 kept first-wins identity and merged parts across both fragments.
    expect(sparse.get('a1')?.parentUuid).toBe('tel-1');
    expect(sparse.get('a1')?.type).toBe('assistant');
    expect(sparse.get('a1')?.message?.parts).toEqual([
      { functionCall: { id: 'call-1', name: 'read_file' } },
      { functionCall: { id: 'call-2', name: 'grep_search' } },
    ]);
    expect(sparse.get('tr-1')?.parentUuid).toBe('a1');
    expect(sparse.get('tr-1')?.message?.parts).toEqual([
      { functionResponse: { id: 'call-1', name: 'read_file' } },
      { functionResponse: { id: 'call-2', name: 'grep_search' } },
    ]);

    // Without any valid checkpoint, O(1) fast path returns empty Map matching full resolver.
    const preChainIds = ['u1', 'tel-1', 'a1', 'tr-1', 'a2', 'cp-bad'];
    expect(
      resolveBranchPointsForReplayChain(preChainIds, byUuid, sparse),
    ).toEqual(new Map());

    // Adding valid checkpoint resolves assistant 'a2' -> 'cp-1' and matches full resolveBranchPoints
    // over the aggregated replay chain records.
    feed(cpValid);
    const replayChainIds = ['u1', 'tel-1', 'a1', 'tr-1', 'a2', 'cp-1'];
    const aggregatedChain: ChatRecord[] = [
      u1,
      uiTel,
      record('a1', 'tel-1', 'assistant', [
        { text: 'thinking', thought: true },
        { text: 'ignored user fragment' },
        { functionCall: { id: 'call-1', name: 'read_file', args: {} } },
        { functionCall: { id: 'call-2', name: 'grep_search', args: {} } },
      ]),
      record('tr-1', 'a1', 'tool_result', [
        { functionResponse: { id: 'call-1', name: 'read_file', response: {} } },
        {
          functionResponse: { id: 'call-2', name: 'grep_search', response: {} },
        },
      ]),
      a2,
      cpValid,
    ];
    const resolvedSparse = resolveBranchPointsForReplayChain(
      replayChainIds,
      byUuid,
      sparse,
    );
    const resolvedFull = resolveBranchPoints(aggregatedChain);
    const fullByAssistant = new Map(
      [...resolvedFull.values()].map((bp) => [
        bp.assistantRecordUuid,
        bp.checkpointUuid,
      ]),
    );
    expect(resolvedSparse).toEqual(new Map([['a2', 'cp-1']]));
    expect(resolvedSparse).toEqual(fullByAssistant);
  });

  it('takes the checkpoint-free O(1) exit without touching byUuid, and consults it once a valid checkpoint exists', () => {
    // Asserting only the empty-Map outcome cannot pin the early exit: the
    // fall-through rebuilds the same chain and also returns an empty Map.
    class CountingIdentityMap extends Map<string, BranchPointBaseIdentity> {
      gets = 0;
      override get(key: string): BranchPointBaseIdentity | undefined {
        this.gets += 1;
        return super.get(key);
      }
    }
    const countingByUuid = new CountingIdentityMap([
      ['u1', { parentUuid: null, type: 'user' }],
      ['a1', { parentUuid: 'u1', type: 'assistant' }],
    ]);
    const checkpointFree = new Map<string, BranchPointRecord>([
      [
        'a1',
        {
          uuid: 'a1',
          parentUuid: 'u1',
          type: 'assistant',
          message: { parts: [{ text: 'visible' }] },
        },
      ],
    ]);

    expect(
      resolveBranchPointsForReplayChain(
        ['u1', 'a1'],
        countingByUuid,
        checkpointFree,
      ),
    ).toEqual(new Map());
    expect(countingByUuid.gets).toBe(0);

    checkpointFree.set('cp-1', {
      uuid: 'cp-1',
      parentUuid: 'a1',
      type: 'system',
      subtype: 'branch_checkpoint',
      systemPayload: {
        v: 1,
        startExclusiveRecordUuid: null,
        assistantRecordUuid: 'a1',
      },
    });
    resolveBranchPointsForReplayChain(
      ['u1', 'a1', 'cp-1'],
      countingByUuid,
      checkpointFree,
    );
    expect(countingByUuid.gets).toBeGreaterThan(0);
  });
});
