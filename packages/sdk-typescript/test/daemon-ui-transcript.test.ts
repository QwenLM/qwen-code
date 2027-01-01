import { describe, expect, it, vi } from 'vitest';
import {
  appendLocalUserTranscriptMessage,
  createDaemonTranscriptState,
  estimateDaemonTranscriptBlockBytes,
  findDaemonRewindUserBlock,
  reduceDaemonTranscriptEvents,
  selectUnrecognizedDiagnostics,
  UNRECOGNIZED_DIAGNOSTICS_LIMIT,
  updateLocalUserTranscriptMessage,
} from '../src/daemon/ui/transcript.js';
import type { DaemonUiEvent } from '../src/daemon/ui/types.js';
import { matchTurnEvent } from '../src/daemon/DaemonClient.js';
import { normalizeDaemonEvent } from '../src/daemon/ui/normalizer.js';

describe('tool cancellation', () => {
  it.each([
    ['mcp__browser__click', true, true, 'cancelled'],
    ['mcp__browser__click', true, false, 'failed'],
    ['mcp__browser__click', false, true, 'cancelled'],
    ['mcp__browser__click', false, false, 'failed'],
    ['skill', true, true, 'cancelled'],
    ['skill', false, true, 'cancelled'],
    ['skill', true, false, 'failed'],
    ['skill', false, false, 'failed'],
    ['run_shell_command', false, true, 'failed'],
  ] as const)(
    '%s prompt first %s, cancelled result %s yields %s',
    (toolName, promptFirst, wasCancelled, expected) => {
      const frame = (status: string) =>
        normalizeDaemonEvent({
          v: 1,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate:
                status === 'failed' ? 'tool_call_update' : 'tool_call',
              toolCallId: 'call',
              status,
              _meta: {
                toolName,
                ...(status === 'failed' && wasCancelled
                  ? { wasCancelled }
                  : {}),
              },
              rawOutput: { status: 'cancelled' },
            },
          },
        });
      const stop = normalizeDaemonEvent({
        v: 1,
        type: 'prompt_cancelled',
        data: {},
      });
      expect(stop[0]?.type).toBe('prompt.cancelled');
      const result = frame('failed');
      const state = reduceDaemonTranscriptEvents(
        createDaemonTranscriptState(),
        [
          ...frame('in_progress'),
          ...(promptFirst ? [...stop, ...result] : [...result, ...stop]),
        ],
      );
      expect(state.blocks[0]).toMatchObject({ kind: 'tool', status: expected });
    },
  );
});

describe('daemon transcript rewind', () => {
  it('projects a Stop hook notice outside the assistant answer and its branch anchor', () => {
    const promptId = 'prompt';
    const notice = normalizeDaemonEvent({
      v: 1,
      type: 'session_update',
      promptId,
      data: {
        sessionId: 'session',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: '' },
          _meta: {
            source: 'stop_hook_notice',
            qwenDiscreteMessage: true,
            stopReason: 'Build is red.',
          },
        },
      },
    });
    const state = reduceDaemonTranscriptEvents(createDaemonTranscriptState(), [
      { type: 'assistant.text.delta', text: '{"ok":true}', promptId },
      ...notice,
      {
        type: 'assistant.done',
        reason: 'end_turn',
        promptId,
        branchRecordId: 'model-record',
      },
    ]);

    expect(state.blocks).toMatchObject([
      {
        kind: 'assistant',
        text: '{"ok":true}',
        branchRecordId: 'model-record',
      },
      { kind: 'status', source: 'stop_hook_notice', text: 'Build is red.' },
    ]);
  });

  it('retains subscription quota display context through normalization and replay', () => {
    const subscriptionQuota = {
      type: 'subscription_quota',
      memberType: 'pro',
      resetAt: 1800000000,
    };
    const events = normalizeDaemonEvent({
      v: 1,
      type: 'turn_error',
      data: {
        sessionId: 'session',
        message: 'quota fallback',
        subscriptionQuota,
      },
    });
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState(),
      events,
    );
    expect(state.blocks).toHaveLength(1);
    expect(state.blocks[0]).toMatchObject({
      kind: 'error',
      text: 'quota fallback',
      data: { subscriptionQuota },
    });
  });
  it.each([
    { v: 1, type: 'session_rewound', data: {} },
    { v: 1, type: 'session_update', data: { sessionId: 'other-session' } },
    {
      v: 1,
      type: 'approval_mode_changed',
      data: {
        sessionId: 'other-session',
        previous: 'default',
        next: 'plan',
        persisted: false,
      },
    },
  ])('rejects a nested or cross-session authoritative prefix: %j', (frame) => {
    const events = normalizeDaemonEvent({
      v: 1,
      type: 'session_rewound',
      data: {
        sessionId: 'session',
        promptId: 'native-A',
        daemonPromptId: 'daemon-A',
        targetTurnIndex: 0,
        filesChanged: [],
        filesFailed: [],
        replay: [frame],
      },
    });
    expect(events.some((event) => event.type === 'session.rewound')).toBe(
      false,
    );
  });

  it('accepts a persisted workspace approval broadcast in another session prefix', () => {
    const events = normalizeDaemonEvent({
      v: 1,
      type: 'session_rewound',
      data: {
        sessionId: 'session',
        promptId: 'native-A',
        targetTurnIndex: 0,
        filesChanged: [],
        filesFailed: [],
        replay: [
          {
            v: 1,
            type: 'approval_mode_changed',
            data: {
              sessionId: 'other-session',
              previous: 'default',
              next: 'plan',
              persisted: true,
            },
          },
        ],
      },
    });
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState(),
      events,
    );
    expect(events.some((event) => event.type === 'session.rewound')).toBe(true);
    expect(state.approvalMode).toBe('plan');
  });

  it('reports a tail-only replay replacement without evicting its oldest anchor', () => {
    const onTruncation = vi.fn();
    const before = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ onTruncation }),
      [
        { type: 'user.text.delta', text: 'ROOT', sourceRecordIds: ['root'] },
        { type: 'assistant.done' },
        { type: 'user.text.delta', text: 'A', promptId: 'a' },
      ],
    );
    onTruncation.mockClear();
    const after = reduceDaemonTranscriptEvents(before, [
      {
        type: 'session.rewound',
        promptId: 'a',
        targetTurnIndex: 1,
        replay: [
          { type: 'user.text.delta', text: 'ROOT', sourceRecordIds: ['root'] },
        ],
      },
    ]);
    expect(after.blocks.map((block) => 'text' in block && block.text)).toEqual([
      'ROOT',
    ]);
    expect(onTruncation).toHaveBeenCalledWith(
      expect.objectContaining({
        evictedOldest: false,
        oldestRetainedRecordId: 'root',
      }),
    );
  });

  it('restores the authoritative prefix after the target was evicted locally', () => {
    const turns: DaemonUiEvent[] = ['ROOT', 'A', 'B', 'C'].flatMap((text) => [
      {
        type: 'user.text.delta',
        text,
        promptId: `daemon-${text}`,
        sourceRecordIds: [`record-${text}`],
      },
      { type: 'assistant.text.delta', text: `${text} reply` },
      { type: 'assistant.done' },
    ]);
    const onTruncation = vi.fn();
    const before = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ maxBlocks: 4, onTruncation }),
      turns,
    );
    expect(before.blocks.map((block) => 'text' in block && block.text)).toEqual(
      ['B', 'B reply', 'C', 'C reply'],
    );
    onTruncation.mockClear();
    const replay = [
      {
        v: 1,
        id: 100,
        type: 'session_update',
        promptId: 'daemon-ROOT',
        originatorClientId: 'own-client',
        data: {
          sessionId: 'session',
          update: {
            sessionUpdate: 'user_message_chunk',
            content: { type: 'text', text: 'ROOT' },
            _meta: { qwenTranscript: { sourceRecordIds: ['record-ROOT'] } },
          },
        },
      },
      {
        v: 1,
        id: 101,
        type: 'session_update',
        data: {
          sessionId: 'session',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'ROOT reply' },
          },
        },
      },
    ];
    const after = reduceDaemonTranscriptEvents(
      before,
      normalizeDaemonEvent(
        {
          v: 1,
          id: 102,
          type: 'session_rewound',
          data: {
            sessionId: 'session',
            promptId: 'native-A',
            daemonPromptId: 'daemon-A',
            targetTurnIndex: 7,
            filesChanged: [],
            filesFailed: ['locked.txt'],
            replay,
          },
        },
        { clientId: 'own-client', suppressOwnUserEcho: true },
      ),
    );
    expect(after.blocks.map((block) => 'text' in block && block.text)).toEqual([
      'ROOT',
      'ROOT reply',
    ]);
    expect(after.blocks[0]).toMatchObject({
      kind: 'user',
      promptId: 'daemon-ROOT',
    });
    expect(findDaemonRewindUserBlock(after.blocks, 'daemon-ROOT')).toBe(
      after.blocks[0],
    );
    expect(after.lastEventId).toBe(102);
    expect(after.activeUserBlockId).toBeUndefined();
    expect(after.activeAssistantBlockId).toBeUndefined();
    expect(onTruncation).toHaveBeenCalledTimes(1);
    expect(onTruncation).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'blocks',
        blockCount: 2,
        evictedOldest: true,
        oldestRetainedRecordId: 'record-ROOT',
        retainedBytes: after.retainedBytes,
      }),
    );
    expect(before.blocks.map((block) => 'text' in block && block.text)).toEqual(
      ['B', 'B reply', 'C', 'C reply'],
    );
    const continued = reduceDaemonTranscriptEvents(after, [
      {
        type: 'user.text.delta',
        text: 'D',
        promptId: 'daemon-D',
        eventId: 103,
      },
    ]);
    expect(
      continued.blocks.map((block) => 'text' in block && block.text),
    ).toEqual(['ROOT', 'ROOT reply', 'D']);
  });

  it.each([
    { maxBlocks: 2, maxRetainedBytes: 1_000_000 },
    { maxBlocks: 100, maxRetainedBytes: 1 },
  ])(
    'applies retention and rebuilds indexes when installing a prefix ($maxBlocks blocks)',
    (budget) => {
      const replay: DaemonUiEvent[] = [
        {
          type: 'user.text.delta',
          text: 'ROOT',
          promptId: 'root',
          sourceRecordIds: ['root-record'],
        },
        { type: 'assistant.text.delta', text: 'root answer' },
        { type: 'assistant.done' },
        { type: 'user.text.delta', text: 'A', promptId: 'a' },
        {
          type: 'tool.update',
          toolCallId: 'kept-tool',
          status: 'completed',
          title: 'Read',
        },
        { type: 'assistant.text.delta', text: 'A answer' },
        { type: 'assistant.done' },
      ];
      const onTruncation = vi.fn();
      const before = reduceDaemonTranscriptEvents(
        createDaemonTranscriptState({
          ...budget,
          onTruncation,
        }),
        [
          {
            type: 'tool.update',
            toolCallId: 'discarded-tool',
            status: 'running',
            title: 'Old',
          },
          { type: 'assistant.text.delta', text: 'discarded streaming answer' },
        ],
      );
      onTruncation.mockClear();
      const after = reduceDaemonTranscriptEvents(before, [
        {
          type: 'session.rewound',
          promptId: 'native-B',
          targetTurnIndex: 5,
          eventId: 500,
          replay,
        },
      ]);
      const expected = reduceDaemonTranscriptEvents(
        createDaemonTranscriptState(budget),
        replay,
      );
      expect(after.blocks.map((block) => block.kind)).toEqual(
        expected.blocks.map((block) => block.kind),
      );
      expect(
        after.blocks.map((block) =>
          block.kind === 'tool'
            ? block.toolCallId
            : 'text' in block
              ? block.text
              : block.kind,
        ),
      ).toEqual(
        budget.maxBlocks === 2 ? ['kept-tool', 'A answer'] : ['A answer'],
      );
      expect(after.retainedBytes).toBe(expected.retainedBytes);
      expect(after.lastEventId).toBe(500);
      expect(after.toolBlockByCallId['discarded-tool']).toBeUndefined();
      expect(after.currentToolCallId).toBeUndefined();
      expect(after.activeAssistantBlockId).toBeUndefined();
      expect(after.activeUserBlockId).toBeUndefined();
      for (const [index, block] of after.blocks.entries()) {
        expect(after.blockIndexById[block.id]).toBe(index);
        if (block.kind === 'tool')
          expect(after.toolBlockByCallId[block.toolCallId]).toBe(block.id);
      }
      expect(onTruncation.mock.calls.length).toBeGreaterThan(0);
      for (const [notification] of onTruncation.mock.calls) {
        expect(notification.blockCount).toBe(after.blocks.length);
        expect(notification.retainedBytes).toBe(after.retainedBytes);
      }
    },
  );

  it.each([
    { name: 'empty', replay: [] },
    {
      name: 'non-empty',
      replay: [
        { type: 'user.text.delta', text: 'ROOT', promptId: 'daemon-ROOT' },
        { type: 'assistant.text.delta', text: 'ROOT reply' },
      ] satisfies DaemonUiEvent[],
    },
  ])(
    'installs a $name authoritative prefix over a resync latch',
    ({ name, replay }) => {
      const before = reduceDaemonTranscriptEvents(
        createDaemonTranscriptState(),
        [
          {
            type: 'user.text.delta',
            text: 'paged stale turn',
            promptId: 'stale',
          },
          {
            type: 'session.state_resync_required',
            reason: 'test',
            lastDeliveredId: 2,
            earliestAvailableId: 9,
          },
        ],
      );
      const after = reduceDaemonTranscriptEvents(before, [
        {
          type: 'session.rewound',
          promptId: 'native-first',
          targetTurnIndex: 0,
          eventId: 20,
          replay,
        },
      ]);
      if (name === 'empty') {
        expect(after.blocks).toEqual([]);
        expect(after.retainedBytes).toBe(0);
        expect(Object.keys(after.blockIndexById)).toEqual([]);
      } else {
        expect(
          after.blocks.map((block) => 'text' in block && block.text),
        ).toEqual(['ROOT', 'ROOT reply']);
        expect(after.retainedBytes).toBeGreaterThan(0);
      }
      expect(after.awaitingResync).toBe(false);
      expect(after.lastResyncRequired).toBeUndefined();
      expect(after.lastEventId).toBe(20);
      const continued = reduceDaemonTranscriptEvents(after, [
        { type: 'user.text.delta', text: 'fresh' },
      ]);
      expect(continued.blocks).toHaveLength(name === 'empty' ? 1 : 3);
    },
  );

  it('keeps a replay-less rewind blocked while resync is pending', () => {
    const before = reduceDaemonTranscriptEvents(createDaemonTranscriptState(), [
      { type: 'user.text.delta', text: 'A' },
      { type: 'assistant.text.delta', text: 'A reply' },
      { type: 'user.text.delta', text: 'B' },
      {
        type: 'session.state_resync_required',
        reason: 'test',
        lastDeliveredId: 2,
        earliestAvailableId: 9,
      },
    ]);
    const after = reduceDaemonTranscriptEvents(before, [
      { type: 'session.rewound', promptId: 'native-A', targetTurnIndex: 0 },
    ]);
    expect(after.blocks).toEqual(before.blocks);
    expect(after.awaitingResync).toBe(true);
    expect(after.lastResyncRequired).toEqual(before.lastResyncRequired);
  });

  it('drops the target user turn and later transcript blocks', () => {
    const events: DaemonUiEvent[] = [
      { type: 'user.text.delta', text: 'first' },
      { type: 'assistant.text.delta', text: 'first answer' },
      { type: 'assistant.done' },
      { type: 'user.text.delta', text: 'second' },
      { type: 'assistant.text.delta', text: 'second answer' },
      { type: 'assistant.done' },
      {
        type: 'session.rewound',
        promptId: 'session########1',
        targetTurnIndex: 1,
      },
    ];

    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      events,
      { now: 1 },
    );

    expect(state.blocks.map((block) => block.kind)).toEqual([
      'user',
      'assistant',
    ]);
    expect(
      state.blocks.map((block) => ('text' in block ? block.text : '')),
    ).toEqual(['first', 'first answer']);
    expect(state.activeUserBlockId).toBeUndefined();
    expect(state.activeAssistantBlockId).toBeUndefined();
  });

  it('numbers a legacy rewind target past an injected mid-turn row', () => {
    // The renderer never numbers `mid_turn_message_injected` (it renders as a
    // system row), so the legacy turn index must skip it too: index 1 is the
    // second real prompt, not the row injected during the first turn.
    const events: DaemonUiEvent[] = [
      { type: 'user.text.delta', text: 'first' },
      { type: 'assistant.done' },
      {
        type: 'user.text.delta',
        text: 'injected',
        meta: {
          source: 'mid_turn_message_injected',
          qwenDiscreteMessage: true,
        },
      },
      { type: 'user.text.delta', text: 'second' },
      { type: 'assistant.text.delta', text: 'second answer' },
      { type: 'assistant.done' },
      {
        type: 'session.rewound',
        promptId: 'session########1',
        targetTurnIndex: 1,
      },
    ];

    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      events,
      { now: 1 },
    );

    expect(
      state.blocks.map((block) => ('text' in block ? block.text : '')),
    ).toEqual(['first', 'injected']);
  });

  it('preserves earlier background notifications and replies when rewinding a user turn', () => {
    const retainedEvents: DaemonUiEvent[] = [
      { type: 'user.text.delta', text: 'review' },
      { type: 'assistant.text.delta', text: 'review conclusion' },
      { type: 'assistant.done' },
      {
        type: 'user.text.delta',
        text: 'typecheck completed',
        meta: { source: 'background_notification', qwenDiscreteMessage: true },
      },
      { type: 'assistant.text.delta', text: 'typecheck confirmed' },
      { type: 'assistant.done' },
      {
        type: 'user.text.delta',
        text: 'tests completed',
        meta: { source: 'background_notification', qwenDiscreteMessage: true },
      },
      { type: 'assistant.text.delta', text: '943 tests passed' },
      { type: 'assistant.done' },
    ];
    const replayed = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      retainedEvents,
      { now: 1 },
    );
    expect(replayed.blocks).toHaveLength(6);

    const rewound = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      [
        ...retainedEvents,
        { type: 'user.text.delta', text: 'hello' },
        { type: 'assistant.text.delta', text: 'hello answer' },
        { type: 'assistant.done' },
        {
          type: 'session.rewound',
          promptId: 'session########1',
          targetTurnIndex: 1,
        },
      ],
      { now: 1 },
    );

    expect(rewound.blocks).toEqual(replayed.blocks);
    expect(rewound.activeUserBlockId).toBeUndefined();
    expect(rewound.activeAssistantBlockId).toBeUndefined();
  });

  it('preserves the unrecognized diagnostics sidechannel on rewind (#8823)', () => {
    // Diagnostics have no per-turn association to prune by. Keep the bounded
    // sidechannel intact instead of dropping retained-turn forward-compat
    // signals.
    const turnEvents: DaemonUiEvent[] = [
      { type: 'user.text.delta', text: 'first' },
      {
        type: 'debug',
        debugReason: 'unrecognized_event',
        text: 'future frame during the retained turn',
      },
      { type: 'assistant.text.delta', text: 'first answer' },
      { type: 'assistant.done' },
      { type: 'user.text.delta', text: 'second' },
      {
        type: 'debug',
        debugReason: 'unrecognized_event',
        text: 'future frame during the erased turn',
      },
    ];

    const beforeRewind = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      turnEvents,
      { now: 1 },
    );
    expect(beforeRewind.unrecognizedDiagnostics).toHaveLength(2);

    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      [
        ...turnEvents,
        {
          type: 'session.rewound',
          promptId: 'session########1',
          targetTurnIndex: 1,
        },
      ],
      { now: 1 },
    );

    expect(state.blocks.map((block) => block.kind)).toEqual([
      'user',
      'assistant',
    ]);
    expect(state.unrecognizedDiagnostics.map((entry) => entry.text)).toEqual([
      'future frame during the retained turn',
      'future frame during the erased turn',
    ]);
  });

  it('attaches a completed-turn branch anchor to the active Assistant block', () => {
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      [
        {
          type: 'assistant.text.delta',
          text: 'answer',
          promptId: 'prompt-1',
        },
        {
          type: 'assistant.done',
          reason: 'end_turn',
          promptId: 'prompt-1',
          sourceRecordIds: ['assistant-record'],
          branchRecordId: 'checkpoint-record',
        },
      ],
      { now: 1 },
    );

    expect(state.blocks[0]).toMatchObject({
      kind: 'assistant',
      promptId: 'prompt-1',
      sourceRecordIds: ['assistant-record'],
      branchRecordId: 'checkpoint-record',
    });
  });

  it('attaches a branch anchor after a passive observer completion', () => {
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      [
        {
          type: 'assistant.text.delta',
          text: 'answer',
          promptId: 'prompt-1',
        },
        {
          type: 'assistant.done',
          reason: 'passive_observer',
          promptId: 'prompt-1',
        },
        {
          type: 'assistant.done',
          reason: 'end_turn',
          promptId: 'prompt-1',
          sourceRecordIds: ['assistant-record'],
          branchRecordId: 'checkpoint-record',
        },
      ],
      { now: 1 },
    );

    expect(state.blocks[0]).toMatchObject({
      kind: 'assistant',
      promptId: 'prompt-1',
      branchRecordId: 'checkpoint-record',
    });
  });

  it('does not attach a branch anchor when the completed prompt differs', () => {
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      [
        {
          type: 'assistant.text.delta',
          text: 'answer',
          promptId: 'prompt-1',
        },
        {
          type: 'assistant.done',
          reason: 'end_turn',
          promptId: 'prompt-2',
          sourceRecordIds: ['assistant-record'],
          branchRecordId: 'checkpoint-record',
        },
      ],
      { now: 1 },
    );

    expect(state.blocks[0]).not.toHaveProperty('branchRecordId');
  });

  it('does not attach a branch anchor to an errored Assistant block', () => {
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      [
        {
          type: 'assistant.text.delta',
          text: 'partial answer',
          promptId: 'prompt-1',
        },
        {
          type: 'assistant.done',
          reason: 'error',
          promptId: 'prompt-1',
          sourceRecordIds: ['assistant-record'],
          branchRecordId: 'checkpoint-record',
        },
      ],
      { now: 1 },
    );

    expect(state.blocks[0]).not.toHaveProperty('branchRecordId');
  });

  it('does not merge text deltas with different promptIds', () => {
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      [
        {
          type: 'assistant.text.delta',
          text: 'first ',
          promptId: 'prompt-1',
        },
        {
          type: 'assistant.text.delta',
          text: 'second',
          promptId: 'prompt-2',
        },
      ],
      { now: 1 },
    );

    expect(state.blocks).toHaveLength(2);
    expect(state.blocks[0]).toMatchObject({
      kind: 'assistant',
      text: 'first ',
      promptId: 'prompt-1',
    });
    expect(state.blocks[1]).toMatchObject({
      kind: 'assistant',
      text: 'second',
      promptId: 'prompt-2',
    });
  });

  it('merges text deltas when one side lacks a promptId', () => {
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      [
        {
          type: 'assistant.text.delta',
          text: 'first ',
        },
        {
          type: 'assistant.text.delta',
          text: 'second',
          promptId: 'prompt-1',
        },
      ],
      { now: 1 },
    );

    expect(state.blocks).toHaveLength(1);
    expect(state.blocks[0]).toMatchObject({
      kind: 'assistant',
      text: 'first second',
    });
  });

  it('backfills the merged promptId so assistant.done attaches the checkpoint', () => {
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      [
        {
          type: 'assistant.text.delta',
          text: 'first ',
        },
        {
          type: 'assistant.text.delta',
          text: 'second',
          promptId: 'prompt-1',
        },
        {
          type: 'assistant.done',
          reason: 'end_turn',
          promptId: 'prompt-1',
          sourceRecordIds: ['assistant-record'],
          branchRecordId: 'checkpoint-record',
        },
      ],
      { now: 1 },
    );

    expect(state.blocks).toHaveLength(1);
    expect(state.blocks[0]).toMatchObject({
      kind: 'assistant',
      text: 'first second',
      promptId: 'prompt-1',
      sourceRecordIds: ['assistant-record'],
      branchRecordId: 'checkpoint-record',
    });
  });

  it('does not attach replay branch metadata to a user block', () => {
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      [
        {
          type: 'user.text.delta',
          text: 'question',
          branchRecordId: 'checkpoint-record',
        },
      ],
      { now: 1 },
    );

    expect(state.blocks[0]).not.toHaveProperty('branchRecordId');
  });

  it('drops malformed or non-completed branch point metadata', () => {
    for (const [stopReason, assistantRecordUuid, checkpointUuid] of [
      ['end_turn', '11111111-1111-4111-8111-111111111111', 'not-a-uuid'],
      [
        'error',
        '11111111-1111-4111-8111-111111111111',
        '22222222-2222-4222-8222-222222222222',
      ],
      ['end_turn', 'not-a-uuid', '22222222-2222-4222-8222-222222222222'],
    ] as const) {
      expect(
        matchTurnEvent(
          {
            v: 1,
            type: 'turn_complete',
            data: {
              promptId: 'prompt-1',
              stopReason,
              branchPoint: {
                assistantRecordUuid,
                checkpointUuid,
              },
            },
          },
          'prompt-1',
        ),
      ).toEqual({ stopReason });
    }
  });
});

describe('status event while an assistant block is streaming', () => {
  it('finalizes the active assistant block by default', () => {
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      [
        { type: 'user.text.delta', text: 'question' },
        { type: 'assistant.text.delta', text: 'answering' },
        { type: 'status', text: 'mid-stream status' },
        { type: 'assistant.text.delta', text: ' more' },
        { type: 'assistant.done' },
      ],
      { now: 1 },
    );

    expect(state.blocks.map((block) => block.kind)).toEqual([
      'user',
      'assistant',
      'status',
      'assistant',
    ]);
  });

  it('keeps the assistant block active when clearActiveText is false', () => {
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      [
        { type: 'user.text.delta', text: 'question' },
        { type: 'assistant.text.delta', text: 'answering' },
        { type: 'status', text: 'mid-stream status', clearActiveText: false },
        { type: 'assistant.text.delta', text: ' more' },
        {
          type: 'assistant.usage',
          usage: { inputTokens: 3, outputTokens: 5 },
        },
        { type: 'assistant.done' },
      ],
      { now: 1 },
    );

    expect(state.blocks.map((block) => block.kind)).toEqual([
      'user',
      'assistant',
      'status',
    ]);
    const assistant = state.blocks[1];
    if (assistant.kind !== 'assistant') throw new Error('expected assistant');
    expect(assistant.text).toBe('answering more');
    expect(assistant.usage).toEqual({
      inputTokens: 3,
      outputTokens: 5,
      cachedTokens: 0,
    });
  });

  it('resets the active user block even when clearActiveText is false', () => {
    let state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      [{ type: 'user.text.delta', text: '/stats' }],
      { now: 1 },
    );
    state = reduceDaemonTranscriptEvents(
      state,
      [{ type: 'status', text: 'stats output', clearActiveText: false }],
      { now: 1 },
    );

    expect(state.activeUserBlockId).toBeUndefined();

    // A peer client's prompt echo must open its own user block instead of
    // merging into the local command echo.
    state = reduceDaemonTranscriptEvents(
      state,
      [{ type: 'user.text.delta', text: 'fix the bug' }],
      { now: 1 },
    );

    expect(state.blocks.map((block) => block.kind)).toEqual([
      'user',
      'status',
      'user',
    ]);
    expect(
      state.blocks.map((block) => ('text' in block ? block.text : '')),
    ).toEqual(['/stats', 'stats output', 'fix the bug']);
  });
});

describe('status event while a thought block is streaming', () => {
  it('keeps the thought block active when clearActiveText is false', () => {
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      [
        { type: 'user.text.delta', text: 'question' },
        { type: 'thought.text.delta', text: 'thinking' },
        { type: 'status', text: 'mid-stream status', clearActiveText: false },
        { type: 'thought.text.delta', text: ' more' },
        { type: 'assistant.done' },
      ],
      { now: 1 },
    );

    expect(state.blocks.map((block) => block.kind)).toEqual([
      'user',
      'thought',
      'status',
    ]);
    const thought = state.blocks[1];
    if (thought.kind !== 'thought') throw new Error('expected thought');
    expect(thought.text).toBe('thinking more');
  });
});

describe('unrecognized diagnostics stay out of the chat transcript', () => {
  it('preserves the active assistant block and usage across an unrecognized diagnostic', () => {
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      [
        { type: 'user.text.delta', text: 'question' },
        { type: 'assistant.text.delta', text: 'hello' },
        {
          type: 'debug',
          text: 'language_changed (unrecognized daemon event): {"language":"en"}',
          debugReason: 'unrecognized_event',
        },
        {
          type: 'assistant.usage',
          usage: { inputTokens: 10, outputTokens: 5 },
        },
        { type: 'assistant.done' },
      ],
      { now: 1 },
    );

    expect(state.blocks.map((block) => block.kind)).toEqual([
      'user',
      'assistant',
    ]);
    const assistant = state.blocks[1];
    if (assistant.kind !== 'assistant') throw new Error('expected assistant');
    expect(assistant.text).toBe('hello');
    expect(assistant.usage).toEqual({
      inputTokens: 10,
      outputTokens: 5,
      cachedTokens: 0,
    });

    expect(state.unrecognizedDiagnostics).toHaveLength(1);
    expect(state.unrecognizedDiagnostics[0]?.debugReason).toBe(
      'unrecognized_event',
    );
    expect(state.unrecognizedDiagnostics[0]?.text).toBe(
      'language_changed (unrecognized daemon event): {"language":"en"}',
    );
  });

  it('does not let hidden diagnostics evict conversation blocks through maxBlocks', () => {
    let state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      [
        { type: 'user.text.delta', text: 'question' },
        { type: 'assistant.text.delta', text: 'answer' },
        { type: 'assistant.done' },
      ],
      { now: 1, maxBlocks: 2 },
    );

    state = reduceDaemonTranscriptEvents(
      state,
      [
        {
          type: 'debug',
          text: 'some_future_event (unrecognized daemon event): {"a":1}',
          debugReason: 'unrecognized_event',
        },
        {
          type: 'debug',
          text: 'some_future_update (unrecognized session update): {"b":2}',
          debugReason: 'unrecognized_session_update',
        },
      ],
      { now: 1, maxBlocks: 2 },
    );

    expect(state.blocks.map((block) => block.kind)).toEqual([
      'user',
      'assistant',
    ]);
    expect(
      state.blocks.map((block) => ('text' in block ? block.text : '')),
    ).toEqual(['question', 'answer']);
    expect(
      state.unrecognizedDiagnostics.map((entry) => entry.debugReason),
    ).toEqual(['unrecognized_event', 'unrecognized_session_update']);
  });

  it('resets the active user pointer across a sidechanneled diagnostic', () => {
    // The replaced `appendStatusBlock` path reset `activeUserBlockId` for
    // every non-user block; the sidechannel must keep that reset. Without
    // it, a later mergeable `user.text.delta` with no promptId stamp (e.g.
    // a peer client's `$ <cmd>` echo) appends onto the earlier user block
    // across the diagnostic, collapsing two user turns into one and
    // skewing `rewindTranscriptToUserTurn`'s turn indexing.
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      [
        { type: 'user.text.delta', text: '$ cmd1' },
        {
          type: 'debug',
          text: 'some_future_event (unrecognized daemon event): {"a":1}',
          debugReason: 'unrecognized_event',
        },
        { type: 'user.text.delta', text: '$ cmd2' },
      ],
      { now: 1 },
    );

    expect(state.blocks.map((block) => block.kind)).toEqual(['user', 'user']);
    expect(
      state.blocks.map((block) => ('text' in block ? block.text : '')),
    ).toEqual(['$ cmd1', '$ cmd2']);
    // The pointer follows the latest user block, not the pre-diagnostic one.
    expect(state.activeUserBlockId).toBe(state.blocks[1]?.id);
    expect(state.unrecognizedDiagnostics).toHaveLength(1);
  });

  it('keeps malformed-payload diagnostics in the transcript', () => {
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      [
        { type: 'assistant.text.delta', text: 'answering' },
        {
          type: 'debug',
          text: 'session_rewound (malformed payload): {"oops":true}',
          debugReason: 'malformed_payload',
        },
      ],
      { now: 1 },
    );

    expect(state.blocks.map((block) => block.kind)).toEqual([
      'assistant',
      'debug',
    ]);
    expect(state.unrecognizedDiagnostics).toHaveLength(0);
    expect(state.activeAssistantBlockId).toBeUndefined();
  });

  it('keeps client-dispatched debug events in the transcript', () => {
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      [
        { type: 'assistant.text.delta', text: 'answering' },
        { type: 'debug', text: 'Model switched: qwen3-max' },
      ],
      { now: 1 },
    );

    expect(state.blocks.map((block) => block.kind)).toEqual([
      'assistant',
      'debug',
    ]);
    expect(state.unrecognizedDiagnostics).toHaveLength(0);
    expect(state.activeAssistantBlockId).toBeUndefined();
  });

  it('bounds the unrecognized diagnostics sidechannel', () => {
    const events: DaemonUiEvent[] = [];
    for (let index = 0; index < UNRECOGNIZED_DIAGNOSTICS_LIMIT + 5; index++) {
      events.push({
        type: 'debug',
        text: `event_${index} (unrecognized daemon event): {}`,
        debugReason: 'unrecognized_event',
      });
    }

    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      events,
      { now: 1 },
    );

    expect(state.unrecognizedDiagnostics).toHaveLength(
      UNRECOGNIZED_DIAGNOSTICS_LIMIT,
    );
    expect(state.unrecognizedDiagnostics.at(-1)?.text).toBe(
      `event_${UNRECOGNIZED_DIAGNOSTICS_LIMIT + 4} (unrecognized daemon event): {}`,
    );
    expect(state.unrecognizedDiagnostics[0]?.text).toBe(
      'event_5 (unrecognized daemon event): {}',
    );
  });

  it('selectUnrecognizedDiagnostics returns the routed sidechannel itself', () => {
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      [
        {
          type: 'debug',
          text: 'language_changed (unrecognized daemon event): {"language":"en"}',
          debugReason: 'unrecognized_event',
        },
      ],
      { now: 1 },
    );

    // The documented read path must return the live sidechannel, not a copy
    // or a stub: `toBe` discriminates a `return []` or shallow-copy
    // regression that would compile and export green.
    expect(selectUnrecognizedDiagnostics(state)).toBe(
      state.unrecognizedDiagnostics,
    );
    expect(selectUnrecognizedDiagnostics(state)).toHaveLength(1);
  });
});

it('preserves local command identity on read-only status results', () => {
  const state = reduceDaemonTranscriptEvents(
    createDaemonTranscriptState({ now: 1 }),
    [
      {
        type: 'user.text.delta',
        text: '/tools',
        promptId: 'local-command:tools',
      },
      {
        type: 'status',
        text: 'Tools list',
        promptId: 'local-command:tools',
        clearActiveText: false,
      },
    ],
    { now: 1 },
  );
  expect(state.blocks.map((block) => block.promptId)).toEqual([
    'local-command:tools',
    'local-command:tools',
  ]);
  expect(
    state.blocks.every((block) => block.id.startsWith('local-command:tools:')),
  ).toBe(true);
  expect(new Set(state.blocks.map((block) => block.id)).size).toBe(2);
});

describe('tool name carried only by the lifecycle metadata', () => {
  const producerFrame = (patch: Record<string, unknown> = {}) => ({
    v: 1 as const,
    id: 1,
    type: 'session_update' as const,
    data: {
      update: {
        sessionUpdate: 'tool_call_update' as const,
        toolCallId: 'call-1',
        _meta: {
          toolLifecycle: {
            v: 1,
            kind: 'tool',
            sessionId: 'session',
            executionId: 'exec-1',
            callId: 'call-1',
            toolName: 'read_file',
            phase: 'ended',
            executionStatus: 'success',
            startedAt: 100,
            endedAt: 120,
            executionDurationMs: 20,
            outcome: 'success',
          },
        },
        ...patch,
      },
    },
  });
  const createdFrame = {
    v: 1 as const,
    id: 0,
    type: 'session_update' as const,
    data: {
      update: {
        sessionUpdate: 'tool_call' as const,
        toolCallId: 'call-1',
        status: 'in_progress',
      },
    },
  };

  it('names an existing block from the producer lifecycle frame', () => {
    const created = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      normalizeDaemonEvent(createdFrame),
      { now: 1 },
    );
    expect(created.blocks).toHaveLength(1);
    expect(created.blocks[0]).toMatchObject({ kind: 'tool', title: 'Tool' });

    const named = reduceDaemonTranscriptEvents(
      created,
      normalizeDaemonEvent(producerFrame()),
      { now: 2 },
    );
    expect(named.blocks).toHaveLength(1);
    expect(named.blocks[0]).toMatchObject({
      kind: 'tool',
      toolName: 'read_file',
      // The human-readable title is never replaced by the bare tool name.
      title: 'Tool',
    });
  });

  it('keeps an explicit title and _meta.toolName ahead of the lifecycle name', () => {
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      normalizeDaemonEvent(
        producerFrame({
          status: 'completed',
          title: 'Output retained',
          _meta: {
            toolLifecycle: producerFrame().data.update._meta.toolLifecycle,
            toolName: 'explicit_tool',
          },
        }),
      ),
      { now: 1 },
    );
    expect(state.blocks[0]).toMatchObject({
      kind: 'tool',
      toolName: 'explicit_tool',
      title: 'Output retained',
    });
  });

  it('does not rename an already-named block from a later lifecycle frame', () => {
    const explicit = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      normalizeDaemonEvent(
        producerFrame({
          status: 'completed',
          title: 'Output retained',
          _meta: {
            toolLifecycle: producerFrame().data.update._meta.toolLifecycle,
            toolName: 'explicit_tool',
          },
        }),
      ),
      { now: 1 },
    );
    const afterLifecycle = reduceDaemonTranscriptEvents(
      explicit,
      // The lifecycle stream normally ends after the result frame; the name
      // must not overwrite the explicit one.
      normalizeDaemonEvent(producerFrame()),
      { now: 2 },
    );
    expect(afterLifecycle.blocks).toHaveLength(1);
    expect(afterLifecycle.blocks[0]).toMatchObject({
      kind: 'tool',
      toolName: 'explicit_tool',
      title: 'Output retained',
    });
  });

  it('drops a lifecycle name that fails the v1 validator when a status rides along', () => {
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      normalizeDaemonEvent(
        producerFrame({
          status: 'completed',
          title: 'Output retained',
          _meta: {
            // Schema bump: the metadata-only arm already rejects `v !== 1`;
            // the status-bearing path must make the same decision.
            toolLifecycle: {
              ...producerFrame().data.update._meta.toolLifecycle,
              v: 2,
            },
          },
        }),
      ),
      { now: 1 },
    );
    expect(state.blocks[0]).toMatchObject({
      kind: 'tool',
      title: 'Output retained',
    });
    expect(state.blocks[0].toolName).toBeUndefined();
  });

  // Producer-shaped create frame: the literal `createTranscriptToolCallStartUpdate`
  // emits (title + content + locations + kind + rawInput + `_meta.toolName`).
  const startFrame = {
    v: 1 as const,
    id: 2,
    type: 'session_update' as const,
    data: {
      update: {
        sessionUpdate: 'tool_call' as const,
        toolCallId: 'call-1',
        status: 'pending',
        title: 'Read file',
        content: [],
        locations: [],
        kind: 'read',
        rawInput: {},
        _meta: { toolName: 'read_file', provenance: 'builtin' },
      },
    },
  };
  const lifecycleFrame = (phase: 'started' | 'ended') => ({
    v: 1 as const,
    id: 3,
    type: 'session_update' as const,
    data: {
      update: {
        sessionUpdate: 'tool_call_update' as const,
        toolCallId: 'call-1',
        _meta: {
          toolLifecycle: {
            v: 1,
            kind: 'tool',
            sessionId: 'session',
            executionId: 'exec-1',
            callId: 'call-1',
            toolName: 'read_file',
            phase,
            executionStatus: phase === 'ended' ? 'success' : 'running',
            startedAt: 100,
            ...(phase === 'ended'
              ? {
                  endedAt: 120,
                  executionDurationMs: 20,
                  outcome: 'success',
                }
              : {}),
          },
        },
      },
    },
  });

  it('a name-only frame for an unseen call id creates no card and a later create frame still builds one', () => {
    const attached = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      normalizeDaemonEvent(lifecycleFrame('started')),
      { now: 1 },
    );
    // Name-only frames never create a card, even for an unseen call id.
    expect(attached.blocks).toHaveLength(0);

    const created = reduceDaemonTranscriptEvents(
      attached,
      normalizeDaemonEvent(startFrame),
      { now: 2 },
    );
    expect(created.blocks).toHaveLength(1);
    expect(created.blocks[0]).toMatchObject({
      kind: 'tool',
      toolName: 'read_file',
      title: 'Read file',
    });
  });

  it('seeds the late name when the status frame carries none', () => {
    const attached = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      normalizeDaemonEvent(lifecycleFrame('started')),
      { now: 1 },
    );
    const completed = reduceDaemonTranscriptEvents(
      attached,
      normalizeDaemonEvent({
        v: 1 as const,
        id: 4,
        type: 'session_update' as const,
        data: {
          update: {
            sessionUpdate: 'tool_call_update' as const,
            toolCallId: 'call-1',
            status: 'completed',
          },
        },
      }),
      { now: 2 },
    );
    expect(completed.blocks).toHaveLength(1);
    expect(completed.blocks[0]).toMatchObject({
      kind: 'tool',
      toolName: 'read_file',
      title: 'Tool',
      status: 'completed',
    });
  });

  it('bounds the parked names and evicts the oldest first', () => {
    let state = createDaemonTranscriptState({ now: 1 });
    for (let i = 0; i < 257; i += 1) {
      state = reduceDaemonTranscriptEvents(
        state,
        normalizeDaemonEvent({
          v: 1 as const,
          id: 100 + i,
          type: 'session_update' as const,
          data: {
            update: {
              sessionUpdate: 'tool_call_update' as const,
              toolCallId: `call-${i}`,
              _meta: {
                toolLifecycle: {
                  v: 1,
                  kind: 'tool',
                  sessionId: 'session',
                  executionId: `exec-${i}`,
                  callId: `call-${i}`,
                  toolName: 'read_file',
                  phase: 'started',
                  executionStatus: 'running',
                  startedAt: 100,
                },
              },
            },
          },
        }),
        { now: 2 },
      );
    }
    const parked = Object.keys(state.pendingToolNameByCallId);
    expect(parked).toHaveLength(256);
    // Oldest first: `call-0` is evicted, the newest entry survives.
    expect(
      state.pendingToolNameByCallId[JSON.stringify([null, 'call-0'])],
    ).toBeUndefined();
    expect(
      state.pendingToolNameByCallId[JSON.stringify([null, 'call-256'])],
    ).toBe('read_file');
    // Parking a name must never create a card on its own.
    expect(state.blocks).toHaveLength(0);
  });
});

describe('incremental trimmed tool and permission eviction', () => {
  it('caps TRIMMED_TOOL_BLOCK_ID sentinels in FIFO order, clears dangling parentBlockId, and matches deserialized fallback', () => {
    const maxBlocks = 4;
    let fast = createDaemonTranscriptState({
      maxBlocks,
      retainSubagentBlocks: true,
      now: 0,
    });
    // Build a parent tool block (call-0), a child tool block referencing it (call-1),
    // then push enough tool calls to evict call-0 and overflow maxBlocks trimmed entries.
    const events = [
      {
        type: 'tool.update' as const,
        toolCallId: 'call-0',
        title: 'parent',
        status: 'completed' as const,
      },
      {
        type: 'tool.update' as const,
        toolCallId: 'call-1',
        title: 'child',
        status: 'completed' as const,
        parentToolCallId: 'call-0',
      },
      ...Array.from({ length: 12 }, (_, idx) => ({
        type: 'tool.update' as const,
        toolCallId: `call-${idx + 2}`,
        title: `tool-${idx + 2}`,
        status: 'completed' as const,
      })),
    ];

    // Feed events one by one (driving repeated trimTranscriptState evictions).
    for (let i = 0; i < events.length; i += 1) {
      fast = reduceDaemonTranscriptEvents(fast, [events[i]!], {
        maxBlocks,
        retainSubagentBlocks: true,
        now: i + 1,
      });
      if (i === 1) {
        const child = fast.blocks.find(
          (b) => b.kind === 'tool' && b.toolCallId === 'call-1',
        );
        expect(child?.kind).toBe('tool');
        expect(
          child?.kind === 'tool' ? child.parentBlockId : undefined,
        ).toBeDefined();
      }
      if (i === 4) {
        // Right after call-0 is evicted while call-1 still survives,
        // call-1's dangling parentBlockId must be cleared.
        const child = fast.blocks.find(
          (b) => b.kind === 'tool' && b.toolCallId === 'call-1',
        );
        expect(child?.kind).toBe('tool');
        expect(
          child?.kind === 'tool' ? child.parentBlockId : 'missing',
        ).toBeUndefined();
      }
    }

    expect(fast.blocks).toHaveLength(maxBlocks);
    // Live entries: call-10..call-13 (4). Trimmed sentinels capped to maxBlocks (4): call-6..call-9.
    const trimmedCallIds = Object.entries(fast.toolBlockByCallId)
      .filter(([, blockId]) => blockId === '__trimmed_tool_block__')
      .map(([callId]) => callId);
    expect(trimmedCallIds).toEqual(['call-6', 'call-7', 'call-8', 'call-9']);
    expect(fast.toolBlockByCallId['call-0']).toBeUndefined();
    expect(fast.toolBlockByCallId['call-5']).toBeUndefined();

    // Deserialized state (no WeakMap entry) falls back to full scan and yields identical trimming.
    const deserialized = JSON.parse(JSON.stringify(fast)) as typeof fast;
    const afterDeserializedTrim = reduceDaemonTranscriptEvents(
      deserialized,
      [
        {
          type: 'tool.update',
          toolCallId: 'call-14',
          title: 'tool-14',
          status: 'completed',
        },
      ],
      { maxBlocks, now: 99 },
    );
    const afterFastTrim = reduceDaemonTranscriptEvents(
      fast,
      [
        {
          type: 'tool.update',
          toolCallId: 'call-14',
          title: 'tool-14',
          status: 'completed',
        },
      ],
      { maxBlocks, now: 99 },
    );
    expect(afterFastTrim.toolBlockByCallId).toEqual(
      afterDeserializedTrim.toolBlockByCallId,
    );
    expect(afterFastTrim.blocks).toEqual(afterDeserializedTrim.blocks);
  });

  it('removes a recreated trimmed tool call from the FIFO eviction set before end-of-dispatch trim', () => {
    const maxBlocks = 3;
    let fast = createDaemonTranscriptState({ maxBlocks, now: 0 });
    let oracle = JSON.parse(JSON.stringify(fast)) as typeof fast;
    const steps = [
      {
        type: 'tool.update' as const,
        toolCallId: 'call-a',
        title: 'a',
        status: 'completed' as const,
      },
      {
        type: 'tool.update' as const,
        toolCallId: 'plan-1',
        toolKind: 'updated_plan' as const,
        title: 'plan 1',
        status: 'completed' as const,
      },
      {
        type: 'tool.update' as const,
        toolCallId: 'call-b',
        title: 'b',
        status: 'completed' as const,
      },
      // Evicts call-a -> tracked = [call-a]
      {
        type: 'tool.update' as const,
        toolCallId: 'call-c',
        title: 'c',
        status: 'completed' as const,
      },
      // Evicts plan-1 -> tracked = [call-a, plan-1]
      {
        type: 'tool.update' as const,
        toolCallId: 'call-d',
        title: 'd',
        status: 'completed' as const,
      },
      // Evicts call-b -> tracked = [call-a, plan-1, call-b] (size 3 === maxBlocks)
      {
        type: 'tool.update' as const,
        toolCallId: 'call-e',
        title: 'e',
        status: 'completed' as const,
      },
      // Recreates plan-1 via shouldRecreateTrimmedToolBlock (toolKind === 'updated_plan').
      // Deleting plan-1 from trimmedToolCallIdSets when the recreated block is registered keeps
      // tracked = [call-a, call-b, call-c] (size 3 === maxBlocks), so call-a survives end-of-dispatch trim.
      // Without that delete, end-of-dispatch trim sees size 4 and evicts call-a early.
      {
        type: 'tool.update' as const,
        toolCallId: 'plan-1',
        toolKind: 'updated_plan' as const,
        title: 'plan 2',
        status: 'completed' as const,
      },
    ];

    for (let i = 0; i < steps.length; i += 1) {
      fast = reduceDaemonTranscriptEvents(fast, [steps[i]!], {
        maxBlocks,
        now: i + 1,
      });
      oracle = reduceDaemonTranscriptEvents(
        JSON.parse(JSON.stringify(oracle)) as typeof fast,
        [steps[i]!],
        { maxBlocks, now: i + 1 },
      );
    }

    expect(fast.toolBlockByCallId['call-a']).toBe('__trimmed_tool_block__');
    expect(fast.toolBlockByCallId['call-b']).toBe('__trimmed_tool_block__');
    expect(fast.toolBlockByCallId['call-c']).toBe('__trimmed_tool_block__');
    expect(fast.toolBlockByCallId['plan-1']).not.toBe('__trimmed_tool_block__');
    expect(fast.toolBlockByCallId).toEqual(oracle.toolBlockByCallId);
  });
});

describe('updateLocalUserTranscriptMessage', () => {
  it('replaces files on an existing local user block and adjusts retainedBytes', () => {
    const seed = createDaemonTranscriptState();
    const withUser = appendLocalUserTranscriptMessage(seed, 'hello', {
      files: [
        {
          name: 'a.txt',
          mimeType: 'text/plain',
          text: 'hi',
          data: new Blob(['hi']),
        },
      ],
    });
    const blockId = withUser.blocks[0]!.id;
    const beforeBytes = withUser.retainedBytes;
    const updated = updateLocalUserTranscriptMessage(withUser, blockId, {
      files: [
        {
          name: 'a.txt',
          mimeType: 'text/plain',
          text: 'hi',
          attachmentId: 'att-1',
        },
      ],
    });
    expect(updated).not.toBe(withUser);
    expect(updated.blocks[0]).toMatchObject({
      kind: 'user',
      text: 'hello',
      files: [
        {
          name: 'a.txt',
          mimeType: 'text/plain',
          text: 'hi',
          attachmentId: 'att-1',
        },
      ],
    });
    expect(
      (updated.blocks[0] as { files?: Array<{ data?: unknown }> }).files?.[0]
        ?.data,
    ).toBeUndefined();
    const expectedDelta =
      estimateDaemonTranscriptBlockBytes(updated.blocks[0]!) -
      estimateDaemonTranscriptBlockBytes(withUser.blocks[0]!);
    expect(updated.retainedBytes).toBe(beforeBytes + expectedDelta);
    expect(withUser.blocks[0]).toMatchObject({
      files: [
        {
          name: 'a.txt',
          mimeType: 'text/plain',
          text: 'hi',
          data: expect.any(Blob),
        },
      ],
    });
  });

  it('returns the same state when blockId is missing or not a user block', () => {
    const seed = createDaemonTranscriptState();
    const withUser = appendLocalUserTranscriptMessage(seed, 'hello');
    expect(
      updateLocalUserTranscriptMessage(withUser, 'missing', { files: [] }),
    ).toBe(withUser);
    const withAssistant = reduceDaemonTranscriptEvents(withUser, [
      { type: 'assistant.text.delta', text: 'reply' },
    ]);
    const assistantId = withAssistant.blocks.find(
      (b) => b.kind === 'assistant',
    )!.id;
    expect(
      updateLocalUserTranscriptMessage(withAssistant, assistantId, {
        files: [],
      }),
    ).toBe(withAssistant);
  });

  it('clears files when patch.files is an empty array', () => {
    const seed = createDaemonTranscriptState();
    const withUser = appendLocalUserTranscriptMessage(seed, 'hello', {
      files: [{ name: 'a.txt', mimeType: 'text/plain', text: 'hi' }],
    });
    const blockId = withUser.blocks[0]!.id;
    const cleared = updateLocalUserTranscriptMessage(withUser, blockId, {
      files: [],
    });
    expect((cleared.blocks[0] as { files?: unknown }).files).toBeUndefined();
  });
});
