import { describe, expect, it } from 'vitest';
import type { ManagedAgentSessionEvent } from './managed-agent-provider';
import {
  createManagedMessageProjector,
  latestManagedTurnFailure,
  managedEventsToMessages,
  mergeManagedEvents,
} from './managed-session-messages';
import { result } from './managed-tool-result.test-fixtures';

function event(
  id: number,
  type: ManagedAgentSessionEvent['type'],
  data?: Record<string, unknown>,
  turnId = 'p1',
): ManagedAgentSessionEvent {
  return {
    id,
    at: id * 100,
    type,
    sessionId: 's1',
    turnId,
    data: type.startsWith('tool_') ? { itemId: 'item-1', ...data } : data,
  };
}

describe('Managed transcript projection', () => {
  it.each([
    ['A', 'B', 'AB'],
    ['B', 'A', 'AB'],
    ['z', 'Z', 'Zz'],
    ['\u{1f600}', '\ue000', '\ue000\u{1f600}'],
  ])(
    'keeps distinct Item identities in SQL order for %s then %s',
    (left, right, expected) => {
      const first = {
        ...event(10, 'assistant_delta', { itemId: left, text: left }),
        assembledFromItem: true,
      };
      const second = {
        ...event(10, 'assistant_delta', { itemId: right, text: right }),
        assembledFromItem: true,
      };
      const merged = mergeManagedEvents([first], [second], true);
      expect(merged).toHaveLength(2);
      expect(managedEventsToMessages(merged)).toEqual([
        expect.objectContaining({ role: 'assistant', content: expected }),
      ]);
      expect(mergeManagedEvents([first], [second])).toEqual([second]);
    },
  );
  it('scopes failure codes to the latest turn through late tool and runtime updates', () => {
    const failure = {
      code: 'ssh_runtime_outcome_unknown',
      errorKind: 'remote',
    };
    const events = [
      event(1, 'failed', failure),
      event(2, 'tool_result_updated'),
      event(3, 'runtime_failed'),
    ];
    expect(latestManagedTurnFailure(events, 'p1')).toEqual(failure);
    expect(latestManagedTurnFailure(events, 'p2')).toBeUndefined();
    events.push(event(4, 'tool_completed', {}, 'p1'));
    expect(latestManagedTurnFailure(events, 'p1')).toEqual(failure);
    expect(
      latestManagedTurnFailure(
        [event(1, 'failed', failure), event(2, 'completed', {}, 'p1')],
        'p1',
      ),
    ).toBeUndefined();
    events.push(event(5, 'accepted', {}, 'p2'));
    expect(latestManagedTurnFailure(events, undefined)).toBeUndefined();
    events.push(event(6, 'failed', { code: 'model_request_timeout' }, 'p2'));
    expect(latestManagedTurnFailure(events, 'p2')?.code).toBe(
      'model_request_timeout',
    );
  });

  it('ignores a late tool update from another turn after the latest failure', () => {
    const failure = { code: 'ssh_runtime_outcome_unknown' };
    const events = [
      event(1, 'failed', failure, 'p1'),
      event(2, 'tool_result_updated', {}, 'p0'),
    ];
    expect(latestManagedTurnFailure(events, 'p1')).toEqual(failure);
    expect(latestManagedTurnFailure(events, undefined)).toEqual(failure);
    expect(
      latestManagedTurnFailure(
        [
          event(1, 'failed', failure, 'p1'),
          event(2, 'tool_result_updated', {}, 'p1'),
        ],
        'p1',
      ),
    ).toEqual(failure);
  });

  it('preserves the failed event code as errorKind data for retry classification', () => {
    const messages = managedEventsToMessages([
      event(1, 'failed', {
        message: 'Stopped for loop protection',
        code: 'loop_detected',
      }),
    ]);
    expect(messages).toEqual([
      expect.objectContaining({
        role: 'system',
        variant: 'error',
        source: 'turn_error',
        content: 'Stopped for loop protection',
        data: { errorKind: 'loop_detected' },
      }),
    ]);
  });

  it('puts what started a background Turn above its reply', () => {
    const live = [
      event(1, 'accepted', { prompt: [{ type: 'text', text: 'hi' }] }),
      event(2, 'agent_started'),
      event(3, 'assistant_delta', { text: 'Hello.' }),
      event(4, 'completed'),
      event(5, 'agent_started', { turnId: 'wake_1', source: 'loop' }, 'wake_1'),
      event(6, 'assistant_delta', { text: 'Checking.' }, 'wake_1'),
      event(7, 'assistant_delta', { text: '\n\nAll green.' }, 'wake_1'),
      event(8, 'completed', {}, 'wake_1'),
    ];
    const expected = [
      expect.objectContaining({ role: 'user', content: 'hi' }),
      expect.objectContaining({ role: 'assistant', content: 'Hello.' }),
      expect.objectContaining({
        role: 'system',
        source: 'background_notification_turn_started',
        data: { startedBy: 'loop' },
      }),
      expect.objectContaining({
        role: 'assistant',
        content: 'Checking.\n\nAll green.',
        isStreaming: false,
      }),
    ];
    expect(managedEventsToMessages(live)).toEqual(expected);
    // A history page brings the assembled reply and only the Turn's bounds.
    const reply = {
      ...event(
        6,
        'assistant_delta',
        { text: 'Checking.\n\nAll green.' },
        'wake_1',
      ),
      assembledFromItem: true,
    };
    expect(
      managedEventsToMessages([...live.slice(0, 5), reply, live[7]!]),
    ).toEqual(expected);
  });

  it('keeps distinct Items separate even when their tool call id matches', () => {
    const messages = managedEventsToMessages(
      [
        event(1, 'tool_started', {
          itemId: 'first',
          toolCallId: 'shared',
          toolName: 'read_file',
        }),
        event(2, 'tool_started', {
          itemId: 'second',
          toolCallId: 'shared',
          toolName: 'read_file',
        }),
        event(3, 'tool_completed', { itemId: 'second', toolCallId: 'shared' }),
        event(4, 'tool_completed', { itemId: 'first', toolCallId: 'shared' }),
      ],
      '[truncated]',
    );
    const tools = messages.flatMap((message) =>
      message.role === 'tool_group' ? message.tools : [],
    );
    expect(tools).toMatchObject([
      {
        callId: 'p1:first',
        toolCallId: 'shared',
        status: 'completed',
        startTime: 100,
        endTime: 400,
      },
      {
        callId: 'p1:second',
        toolCallId: 'shared',
        status: 'completed',
        startTime: 200,
        endTime: 300,
      },
    ]);
  });

  it('trims padded provider call ids on tool rows', () => {
    const messages = managedEventsToMessages(
      [
        event(1, 'tool_started', {
          itemId: 'item_tool_1',
          toolCallId: '  call-1  ',
          toolName: 'read_file',
        }),
      ],
      '[truncated]',
    );
    expect(messages[0]).toMatchObject({
      role: 'tool_group',
      sourceRecordIds: ['item_tool_1'],
      tools: [
        {
          callId: 'p1:item_tool_1',
          toolCallId: 'call-1',
          sourceRecordIds: ['item_tool_1'],
        },
      ],
    });
  });

  it('retains completed Turn duration when replayed text parts share their Item creation time', () => {
    const messages = managedEventsToMessages(
      [
        event(1, 'accepted', { prompt: [{ text: 'check' }] }),
        event(2, 'assistant_delta', { text: 'Starting' }),
        event(3, 'tool_started', {
          toolCallId: 'call',
          toolName: 'run_shell_command',
        }),
        event(4, 'tool_completed', { toolCallId: 'call' }),
        { ...event(5, 'assistant_delta', { text: 'Finished' }), at: 200 },
        event(6, 'completed', {}),
      ],
      '[truncated]',
    );
    expect(messages[0].timestamp).toBe(100);
    expect(messages.at(-1)).toMatchObject({
      role: 'assistant',
      content: 'Finished',
      timestamp: 600,
      isStreaming: false,
    });
  });

  it.each(['completed', 'cancelled', 'failed'] as const)(
    'puts the usage of a %s Turn on its last reply, even before a trailing tool',
    (terminal) => {
      const usage = {
        inputTokens: 300,
        outputTokens: 30,
        cachedReadTokens: 140,
      };
      const messages = managedEventsToMessages(
        [
          event(1, 'accepted', { prompt: [{ text: 'first' }] }),
          event(2, 'assistant_delta', { text: 'Earlier turn' }),
          event(3, 'completed', {}),
          event(4, 'accepted', { prompt: [{ text: 'second' }] }, 'p2'),
          event(5, 'assistant_delta', { text: 'Commentary' }, 'p2'),
          event(6, 'tool_started', { toolCallId: 'a' }, 'p2'),
          event(7, 'tool_completed', { toolCallId: 'a' }, 'p2'),
          event(8, 'assistant_delta', { text: 'Reply' }, 'p2'),
          event(9, 'tool_started', { itemId: 'item-2' }, 'p2'),
          event(10, terminal, { usage }, 'p2'),
        ],
        '[truncated]',
      );
      expect(
        messages.flatMap((message) =>
          message.role === 'assistant'
            ? [[message.content, message.usage]]
            : [],
        ),
      ).toEqual([
        ['Earlier turn', undefined],
        ['Commentary', undefined],
        ['Reply', { inputTokens: 300, outputTokens: 30, cachedTokens: 140 }],
      ]);
    },
  );

  it.each(['completed', 'cancelled'] as const)(
    'times a %s Turn to its end, also after a trailing tool',
    (terminal) => {
      const text = [
        event(1, 'accepted', { prompt: [{ text: 'check' }] }),
        event(2, 'assistant_delta', { text: 'Partial' }),
      ];
      const tool = [
        event(3, 'tool_started', { toolCallId: 'a' }),
        event(4, 'tool_completed', { toolCallId: 'a' }),
      ];
      for (const steps of [text, [...text, ...tool]]) {
        const messages = managedEventsToMessages(
          [...steps, event(9, terminal)],
          '[truncated]',
        );
        expect(messages.filter(({ role }) => role !== 'tool_group')).toEqual([
          expect.objectContaining({ role: 'user', timestamp: 100 }),
          expect.objectContaining({ role: 'assistant', timestamp: 900 }),
        ]);
      }
    },
  );

  it('ends a cancelled Turn without a reply at its cancellation row', () => {
    const usage = { inputTokens: 300, outputTokens: 30 };
    const messages = managedEventsToMessages(
      [
        event(1, 'accepted', { prompt: [{ text: 'first' }] }),
        event(2, 'assistant_delta', { text: 'Earlier turn' }),
        event(3, 'completed'),
        event(4, 'accepted', { prompt: [{ text: 'second' }] }, 'p2'),
        event(5, 'tool_started', { toolCallId: 'a' }, 'p2'),
        event(9, 'cancelled', { usage }, 'p2'),
      ],
      '[truncated]',
    );
    expect(messages[1]).toMatchObject({ role: 'assistant', timestamp: 300 });
    expect(messages[1]).not.toHaveProperty('usage');
    expect(messages.slice(3)).toMatchObject([
      { role: 'tool_group', tools: [{ endTime: 900 }] },
      {
        role: 'system',
        source: 'prompt_cancelled',
        data: { elapsedMs: 500 },
        timestamp: 900,
      },
    ]);
  });

  it('keeps the original tool clock through repeated progress and separates commentary', () => {
    const messages = managedEventsToMessages(
      [
        event(1, 'assistant_delta', { text: 'Starting' }),
        event(2, 'tool_started', {
          toolCallId: 'call',
          toolName: 'run_shell_command',
        }),
        event(3, 'tool_started', {
          toolCallId: 'call',
          toolName: 'run_shell_command',
        }),
        event(4, 'tool_completed', { toolCallId: 'call' }),
        event(5, 'assistant_delta', { text: 'Finished' }),
      ],
      '[truncated]',
    );
    expect(messages.map((message) => message.role)).toEqual([
      'assistant',
      'tool_group',
      'assistant',
    ]);
    expect(messages[1]).toMatchObject({
      tools: [{ startTime: 200, endTime: 400, status: 'completed' }],
    });
  });
  it('preserves existing output when a result has no preview or a shorter excerpt', () => {
    const source = { ...result, session_id: 's1', turn_id: 'p1' };
    const output = 'complete output';
    for (const preview of [undefined, { text: 'partial', truncated: true }]) {
      const messages = managedEventsToMessages(
        [
          event(1, 'tool_completed', { toolCallId: 'call', output }),
          event(2, 'tool_result_updated', {
            itemId: 'item-1',
            toolCallId: 'call',
            result: { ...source, preview },
          }),
        ],
        '[truncated]',
      );
      expect(messages[0]).toMatchObject({ tools: [{ rawOutput: output }] });
    }
  });

  it('marks a result-only excerpt as truncated and accepts later complete output', () => {
    const source = {
      ...result,
      session_id: 's1',
      turn_id: 'p1',
      preview: { text: 'partial', truncated: true },
    };
    const update = event(1, 'tool_result_updated', {
      itemId: 'item-1',
      toolCallId: 'call',
      result: source,
    });
    expect(managedEventsToMessages([update], '[truncated]')[0]).toMatchObject({
      tools: [{ rawOutput: 'partial\n[truncated]' }],
    });
    expect(
      managedEventsToMessages(
        [
          update,
          event(2, 'tool_completed', {
            toolCallId: 'call',
            output: 'complete output',
          }),
        ],
        '[truncated]',
      )[0],
    ).toMatchObject({ tools: [{ rawOutput: 'complete output' }] });
  });

  it('attaches a late result to its original turn without settling a new response', () => {
    const source = { ...result, session_id: 's1', turn_id: 'p1' };
    const events = [
      event(1, 'accepted', { prompt: [{ type: 'text', text: 'First' }] }),
      event(2, 'tool_completed', {
        toolCallId: 'call',
        toolName: 'run_shell_command',
      }),
      event(3, 'completed'),
      event(
        4,
        'accepted',
        { prompt: [{ type: 'text', text: 'Second' }] },
        'p2',
      ),
      event(5, 'assistant_delta', { text: 'Working' }, 'p2'),
      event(6, 'tool_result_updated', {
        itemId: 'item-1',
        toolCallId: 'call',
        result: source,
      }),
      event(7, 'assistant_delta', { text: ' now' }, 'p2'),
    ];
    const messages = managedEventsToMessages(events, 'truncated');
    expect(messages).toHaveLength(4);
    expect(messages[1]).toMatchObject({
      role: 'tool_group',
      tools: [{ callId: 'p1:item-1', toolResult: source }],
    });
    expect(messages[3]).toMatchObject({
      role: 'assistant',
      content: 'Working now',
      isStreaming: true,
    });
  });

  it('places a result-only tool in its original turn and ignores older projection revisions', () => {
    const source = {
      ...result,
      session_id: 's1',
      turn_id: 'p1',
      projection_revision: 2,
    };
    const messages = managedEventsToMessages(
      [
        event(1, 'accepted', { prompt: [{ type: 'text', text: 'First' }] }),
        event(2, 'completed'),
        event(
          3,
          'accepted',
          { prompt: [{ type: 'text', text: 'Second' }] },
          'p2',
        ),
        event(4, 'tool_result_updated', { itemId: 'item-1', result: source }),
        event(5, 'tool_result_updated', {
          itemId: 'item-1',
          result: {
            ...source,
            projection_revision: 1,
            execution_status: 'error',
          },
        }),
      ],
      'truncated',
    );
    expect(messages).toHaveLength(3);
    expect(messages[1]).toMatchObject({
      role: 'tool_group',
      tools: [{ status: 'completed', toolResult: source }],
    });
    expect(messages[2]).toMatchObject({ role: 'user', content: 'Second' });
  });
  it('preserves inline images admitted through the Managed API in user history', () => {
    const messages = managedEventsToMessages(
      [
        event(1, 'accepted', {
          prompt: [
            { type: 'text', text: 'Inspect this' },
            { type: 'image', mimeType: 'image/png', data: 'aW1hZ2U=' },
          ],
        }),
      ],
      '[truncated]',
    );
    expect(messages[0]).toMatchObject({
      role: 'user',
      content: 'Inspect this',
      images: [{ mimeType: 'image/png', data: 'aW1hZ2U=' }],
    });
  });

  it('deduplicates replay and preserves distinct turns without merging their answers', () => {
    const events = [
      event(1, 'accepted', { prompt: [{ type: 'text', text: 'First' }] }),
      event(2, 'assistant_delta', { text: 'Hello ' }),
      event(3, 'assistant_delta', { text: 'world' }),
      event(4, 'completed'),
      event(5, 'accepted', { prompt: [{ type: 'text', text: 'Again' }] }, 'p2'),
      event(6, 'assistant_delta', { text: 'Second' }, 'p2'),
    ];
    const merged = mergeManagedEvents(events.slice(0, 4), events.slice(2));
    const messages = managedEventsToMessages(merged, '[truncated]');
    expect(messages).toMatchObject([
      { role: 'user', content: 'First' },
      { role: 'assistant', content: 'Hello world', isStreaming: false },
      { role: 'user', content: 'Again' },
      { role: 'assistant', content: 'Second', isStreaming: true },
    ]);
    expect(new Set(messages.map((message) => message.id)).size).toBe(4);
  });

  it('appends a strictly-newer tail while preserving existing event identity', () => {
    const base = [
      event(1, 'accepted'),
      event(2, 'assistant_delta'),
      event(3, 'assistant_delta'),
    ];
    const merged = mergeManagedEvents(base, [
      event(4, 'assistant_delta'),
      event(5, 'completed'),
    ]);
    expect(merged.map((item) => item.id)).toEqual([1, 2, 3, 4, 5]);
    expect(
      merged.slice(0, 3).every((item, index) => item === base[index]),
    ).toBe(true);
  });

  it('folds only newly appended event payloads on a proven chain', () => {
    let priorReads = 0;
    const prior = {
      ...event(1, 'assistant_delta', { text: 'A' }),
      get data() {
        priorReads += 1;
        return { text: 'A' };
      },
    };
    const initial = mergeManagedEvents([], [prior]);
    const projector = createManagedMessageProjector();
    expect(projector(initial, '[truncated]')).toMatchObject([
      { role: 'assistant', content: 'A' },
    ]);
    priorReads = 0;

    const appended = mergeManagedEvents(initial, [
      event(2, 'assistant_delta', { text: 'B' }),
    ]);
    expect(projector(appended, '[truncated]')).toMatchObject([
      { role: 'assistant', content: 'AB' },
    ]);
    expect(priorReads).toBe(0);
  });

  it('rebuilds when a later raw array carries no epoch token', () => {
    // use-managed-session stores a full transcript snapshot's events array
    // directly (it never passed through mergeManagedEvents), so two
    // consecutive reads are two unregistered arrays of equal length. The
    // projector must treat the second as unproven continuity and rebuild
    // rather than reuse the first projection.
    const firstRead = [event(1, 'assistant_delta', { text: 'A' })];
    const secondRead = [event(1, 'assistant_delta', { text: 'B' })];
    const projector = createManagedMessageProjector();
    expect(projector(firstRead, '[truncated]')).toMatchObject([
      { role: 'assistant', content: 'A' },
    ]);
    expect(projector(secondRead, '[truncated]')).toMatchObject([
      { role: 'assistant', content: 'B' },
    ]);
  });

  it('rebuilds a sibling append branch instead of reusing the first branch', () => {
    const root = mergeManagedEvents(
      [],
      [event(1, 'accepted', { prompt: [{ text: 'prompt' }] })],
    );
    const firstBranch = mergeManagedEvents(root, [
      event(2, 'assistant_delta', { text: 'first branch' }),
    ]);
    const secondBranch = mergeManagedEvents(root, [
      event(3, 'assistant_delta', { text: 'second branch' }),
    ]);
    expect(firstBranch).toHaveLength(secondBranch.length);

    const projector = createManagedMessageProjector();
    expect(projector(firstBranch, '[truncated]')).toMatchObject([
      { role: 'user', content: 'prompt' },
      { role: 'assistant', content: 'first branch' },
    ]);
    const second = projector(secondBranch, '[truncated]');
    expect(second).toEqual(
      managedEventsToMessages(secondBranch, '[truncated]'),
    );
    expect(second).toMatchObject([
      { role: 'user', content: 'prompt' },
      { role: 'assistant', content: 'second branch' },
    ]);
  });

  it('does not mutate an earlier assistant or tool snapshot after append', () => {
    const projector = createManagedMessageProjector();
    let events = mergeManagedEvents(
      [],
      [
        event(1, 'tool_requested', {
          toolCallId: 'call',
          toolName: 'run_shell_command',
        }),
      ],
    );
    const before = projector(events, '[truncated]');
    if (before[0]?.role !== 'tool_group')
      throw new Error('expected a tool group snapshot');
    const beforeTool = before[0].tools[0]!;
    expect(beforeTool).toMatchObject({ status: 'pending' });

    events = mergeManagedEvents(events, [
      event(2, 'tool_started', {
        toolCallId: 'call',
        toolName: 'run_shell_command',
      }),
    ]);
    const after = projector(events, '[truncated]');
    if (after[0]?.role !== 'tool_group')
      throw new Error('expected a tool group snapshot');
    const afterTool = after[0].tools[0]!;
    expect(afterTool).toMatchObject({ status: 'in_progress', startTime: 200 });
    expect(before[0]).not.toBe(after[0]);
    expect(beforeTool).not.toBe(afterTool);
    expect(beforeTool).toMatchObject({ status: 'pending' });
  });

  it('rebuilds after replacement, overlap, prepend, or label changes', () => {
    const sharedLast = event(2, 'completed');
    const initial = mergeManagedEvents(
      [],
      [event(1, 'assistant_delta', { text: 'old' }), sharedLast],
    );
    const projector = createManagedMessageProjector();
    projector(initial, '[truncated]');

    // The first and last IDs remain the same and the last event object is
    // reused, but the raw snapshot is a new chain before its tail arrives.
    const snapshot = [event(1, 'assistant_delta', { text: 'new' }), sharedLast];
    const appended = mergeManagedEvents(snapshot, [
      event(3, 'assistant_delta', { text: 'tail' }),
    ]);
    expect(projector(appended, '[truncated]')).toEqual(
      managedEventsToMessages(appended, '[truncated]'),
    );

    const overwritten = mergeManagedEvents(appended, [
      event(1, 'assistant_delta', { text: 'replacement' }),
    ]);
    expect(projector(overwritten, '[truncated]')).toEqual(
      managedEventsToMessages(overwritten, '[truncated]'),
    );

    const prepended = mergeManagedEvents(overwritten, [
      event(0, 'accepted', { prompt: [{ text: 'Earlier' }] }, 'p0'),
    ]);
    expect(projector(prepended, '[truncated]')).toEqual(
      managedEventsToMessages(prepended, '[truncated]'),
    );

    const labelEvents = mergeManagedEvents(
      [],
      [
        event(1, 'tool_started', {
          toolCallId: 'call',
          toolName: 'run_shell_command',
          input: 'partial input',
          truncated: true,
        }),
      ],
    );
    projector(labelEvents, 'old label');
    const relabeled = projector(labelEvents, 'new label');
    expect(relabeled).toEqual(
      managedEventsToMessages(labelEvents, 'new label'),
    );
    expect(relabeled[0]).toMatchObject({
      tools: [{ args: { input: 'partial input\nnew label' } }],
    });
  });

  it('still reorders and deduplicates an overlapping or disordered tail', () => {
    const merged = mergeManagedEvents(
      [event(1, 'accepted'), event(3, 'assistant_delta')],
      [
        event(3, 'assistant_delta', { text: 'newer' }),
        event(2, 'assistant_delta'),
        event(4, 'completed'),
      ],
    );
    expect(merged.map((item) => item.id)).toEqual([1, 2, 3, 4]);
    expect(merged[2]?.data).toEqual({ text: 'newer' });
  });

  it('returns the current events unchanged for an empty incoming page', () => {
    expect(
      mergeManagedEvents([event(1, 'accepted'), event(2, 'completed')], []).map(
        (item) => item.id,
      ),
    ).toEqual([1, 2]);
    expect(mergeManagedEvents([], []).map((item) => item.id)).toEqual([]);
  });

  it('appends the first stream event onto an empty current list', () => {
    expect(
      mergeManagedEvents([], [event(1, 'accepted')]).map((item) => item.id),
    ).toEqual([1]);
  });

  it('sorts an incoming page that is newer but internally disordered', () => {
    expect(
      mergeManagedEvents(
        [event(1, 'accepted')],
        [event(5, 'assistant_delta'), event(3, 'assistant_delta')],
      ).map((item) => item.id),
    ).toEqual([1, 3, 5]);
  });

  it('deduplicates an equal boundary id in favour of the incoming event', () => {
    const merged = mergeManagedEvents(
      [event(1, 'accepted'), event(3, 'assistant_delta')],
      [event(3, 'assistant_delta', { text: 'newer' }), event(4, 'completed')],
    );
    expect(merged.map((item) => item.id)).toEqual([1, 3, 4]);
    expect(merged[1]?.data).toEqual({ text: 'newer' });
  });

  it('keeps approval updates out of the Turn being streamed', () => {
    const messages = managedEventsToMessages(
      [
        event(1, 'accepted', { prompt: [{ type: 'text', text: 'Edit it' }] }),
        event(2, 'assistant_delta', { text: 'Asking ' }),
        event(3, 'action_updated', { actionId: 'a1', state: 'requested' }, ''),
        event(4, 'assistant_delta', { text: 'first' }),
      ],
      '[truncated]',
    );
    expect(messages).toMatchObject([
      { role: 'user', content: 'Edit it' },
      { role: 'assistant', content: 'Asking first', isStreaming: true },
    ]);
    expect(messages).toHaveLength(2);
  });

  it('shows requested tools as pending until tool_started and renders bounded results', () => {
    const request = event(1, 'tool_requested', {
      toolCallId: 'call',
      toolName: 'read_file',
      input: { path: 'README.md' },
    });
    expect(managedEventsToMessages([request], '[truncated]')[0]).toMatchObject({
      tools: [{ status: 'pending', args: { path: 'README.md' } }],
    });
    const started = event(2, 'tool_started', {
      toolCallId: 'call',
      toolName: 'read_file',
    });
    expect(
      managedEventsToMessages([request, started], '[truncated]')[0],
    ).toMatchObject({ tools: [{ status: 'in_progress', startTime: 200 }] });
    const done = event(3, 'tool_completed', {
      toolCallId: 'call',
      toolName: 'read_file',
      output: 'contents',
      truncated: true,
    });
    expect(
      managedEventsToMessages([request, started, done], '[truncated]')[0],
    ).toMatchObject({
      tools: [
        {
          status: 'completed',
          rawOutput: 'contents\n[truncated]',
          endTime: 300,
        },
      ],
    });
  });

  it('names a title-only tool row from its title', () => {
    const messages = managedEventsToMessages(
      [
        event(1, 'tool_started', {
          toolCallId: 'call-title',
          title: 'Read spec.md',
        }),
      ],
      '[truncated]',
    );
    expect(messages[0]).toMatchObject({
      role: 'tool_group',
      tools: [
        {
          callId: 'p1:item-1',
          toolCallId: 'call-title',
          toolName: 'Read spec.md',
          title: 'Read spec.md',
          status: 'in_progress',
        },
      ],
    });
  });

  it('settles cancellation and keeps late Runtime failure separate from a completed answer', () => {
    const events = [
      event(1, 'assistant_delta', { text: 'Done' }),
      event(2, 'completed'),
      event(3, 'runtime_failed', { message: 'Warmup failed' }),
    ];
    expect(managedEventsToMessages(events, '[truncated]')).toMatchObject([
      { role: 'assistant', content: 'Done', isStreaming: false },
    ]);
    expect(
      managedEventsToMessages(
        [
          event(1, 'tool_requested', { toolCallId: 'c', toolName: 'run' }),
          event(2, 'cancelled'),
        ],
        '[truncated]',
      )[0],
    ).toMatchObject({ tools: [{ status: 'failed', wasCancelled: true }] });
  });

  it('marks a truncated input summary before a tool result exists', () => {
    const messages = managedEventsToMessages(
      [
        event(1, 'tool_started', {
          toolCallId: 'c',
          toolName: 'run',
          input: 'partial input',
          truncated: true,
        }),
      ],
      '[truncated]',
    );
    expect(messages[0]).toMatchObject({
      tools: [
        {
          status: 'in_progress',
          args: { input: 'partial input\n[truncated]' },
        },
      ],
    });
  });

  it.each([
    'runtime_starting',
    'runtime_ready',
    'runtime_released',
    'runtime_failed',
    'stream_gap',
    'cancelling',
  ] as const)(
    'does not split the streamed answer on a stale-Turn %s',
    (type) => {
      // The server appends an old Turn's control event above the new Turn's
      // deltas; only consumed types may settle the Turn boundary.
      const messages = managedEventsToMessages(
        [
          event(
            1,
            'accepted',
            { prompt: [{ type: 'text', text: 'Go' }] },
            'p2',
          ),
          event(2, 'assistant_delta', { text: 'A' }, 'p2'),
          event(3, type, { message: 'old control event' }, 'p1'),
          event(4, 'assistant_delta', { text: 'B' }, 'p2'),
        ],
        '[truncated]',
      );
      expect(messages).toMatchObject([
        { role: 'user', content: 'Go' },
        { role: 'assistant', content: 'AB', isStreaming: true },
      ]);
      expect(messages).toHaveLength(2);
    },
  );

  it('settles the streamed tail when the active Turn reports a Runtime failure', () => {
    const messages = managedEventsToMessages(
      [
        event(1, 'accepted', { prompt: [{ type: 'text', text: 'Go' }] }),
        event(2, 'assistant_delta', { text: 'A' }),
        event(3, 'runtime_failed', { message: 'warmup died' }),
      ],
      '[truncated]',
    );
    expect(messages[1]).toMatchObject({
      role: 'assistant',
      content: 'A',
      isStreaming: false,
    });
  });

  it('fails pending tools when the active Turn reports a Runtime failure', () => {
    const messages = managedEventsToMessages(
      [
        event(1, 'tool_requested', { toolCallId: 'c', toolName: 'run' }),
        event(2, 'runtime_failed', { message: 'warmup died' }),
      ],
      '[truncated]',
    );
    expect(messages[0]).toMatchObject({ tools: [{ status: 'failed' }] });
  });

  it('stamps the result-supplied end time on a diagnostic-failed tool that recovers', () => {
    // environment.failed is a non-fatal diagnostic: the Turn keeps running
    // and the tool recovers, so its end is the result's own timestamp.
    const source = { ...result, session_id: 's1', turn_id: 'p1' };
    const messages = managedEventsToMessages(
      [
        event(1, 'tool_requested', { toolCallId: 'c', toolName: 'run' }),
        event(2, 'runtime_failed', { message: 'warmup died' }),
        event(3, 'tool_started', { toolCallId: 'c', toolName: 'run' }),
        event(4, 'tool_result_updated', {
          itemId: 'item-1',
          toolCallId: 'c',
          result: source,
        }),
      ],
      '[truncated]',
    );
    expect(messages[0]).toMatchObject({
      tools: [{ status: 'completed', startTime: 300, endTime: 400 }],
    });
  });

  it('re-marks a diagnostic-failed tool when the Turn is cancelled afterwards', () => {
    const messages = managedEventsToMessages(
      [
        event(1, 'tool_requested', { toolCallId: 'c', toolName: 'run' }),
        event(2, 'runtime_failed', { message: 'warmup died' }),
        event(3, 'cancelled'),
      ],
      '[truncated]',
    );
    expect(messages[0]).toMatchObject({
      tools: [{ status: 'failed', wasCancelled: true }],
    });
  });

  it('stamps the Turn end on a diagnostic-failed tool that never reported', () => {
    // The diagnostic only floors the end; the terminal Turn event moves it
    // to the Turn's own end, so the duration cannot grow with the clock.
    const messages = managedEventsToMessages(
      [
        event(1, 'tool_requested', { toolCallId: 'c', toolName: 'run' }),
        event(2, 'tool_started', { toolCallId: 'c', toolName: 'run' }),
        event(3, 'runtime_failed', { message: 'warmup died' }),
        event(4, 'completed'),
      ],
      '[truncated]',
    );
    expect(messages[0]).toMatchObject({
      tools: [{ status: 'failed', startTime: 200, endTime: 400 }],
    });
  });

  it('bounds a diagnostic-failed tool at the diagnostic when the Turn never ends', () => {
    const messages = managedEventsToMessages(
      [
        event(1, 'tool_requested', { toolCallId: 'c', toolName: 'run' }),
        event(2, 'tool_started', { toolCallId: 'c', toolName: 'run' }),
        event(3, 'runtime_failed', { message: 'warmup died' }),
      ],
      '[truncated]',
    );
    expect(messages[0]).toMatchObject({
      tools: [{ status: 'failed', startTime: 200, endTime: 300 }],
    });
  });

  it('keeps the completion end time when a later result re-delivers the call', () => {
    // The projector emits tool_completed and tool_result_updated as
    // independent server events: the completion's authoritative end must
    // survive the later result.
    const source = { ...result, session_id: 's1', turn_id: 'p1' };
    const messages = managedEventsToMessages(
      [
        event(1, 'tool_requested', { toolCallId: 'c', toolName: 'run' }),
        event(2, 'tool_completed', { toolCallId: 'c', output: 'done' }),
        event(3, 'tool_result_updated', {
          itemId: 'item-1',
          toolCallId: 'c',
          result: source,
        }),
      ],
      '[truncated]',
    );
    expect(messages[0]).toMatchObject({
      tools: [{ status: 'completed', endTime: 200, toolResult: source }],
    });
  });

  it('keeps the first diagnostic end time when a second one lands on the same Turn', () => {
    const messages = managedEventsToMessages(
      [
        event(1, 'tool_requested', { toolCallId: 'c', toolName: 'run' }),
        event(2, 'tool_started', { toolCallId: 'c', toolName: 'run' }),
        event(3, 'runtime_failed', { message: 'warmup died' }),
        event(4, 'runtime_failed', { message: 'warmup died again' }),
      ],
      '[truncated]',
    );
    expect(messages[0]).toMatchObject({
      tools: [{ status: 'failed', startTime: 200, endTime: 300 }],
    });
  });

  it('lifts the diagnostic end-time floor when the same tool resumes', () => {
    // The Turn keeps streaming after the non-fatal diagnostic: a tool that
    // starts again must tick against now, not render an end before its own
    // start.
    const messages = managedEventsToMessages(
      [
        event(1, 'tool_requested', { toolCallId: 'c', toolName: 'run' }),
        event(2, 'runtime_failed', { message: 'warmup died' }),
        event(3, 'tool_started', { toolCallId: 'c', toolName: 'run' }),
      ],
      '[truncated]',
    );
    expect(messages).toHaveLength(1);
    const group = messages[0];
    const tool = group?.role === 'tool_group' ? group.tools[0] : undefined;
    expect(tool).toMatchObject({ status: 'in_progress', startTime: 300 });
    expect(tool?.endTime).toBeUndefined();
  });

  it('keeps an authoritatively failed tool failed when the Turn is cancelled afterwards', () => {
    // tool_completed already resolved the failure: the diagnostic booking
    // is retired, so the Turn's cancellation cannot relabel it.
    const messages = managedEventsToMessages(
      [
        event(1, 'tool_requested', { toolCallId: 'c', toolName: 'run' }),
        event(2, 'runtime_failed', { message: 'warmup died' }),
        event(3, 'tool_completed', {
          toolCallId: 'c',
          failed: true,
          cancelled: false,
          output: 'boom exit 1',
        }),
        event(4, 'cancelled'),
      ],
      '[truncated]',
    );
    expect(messages[0]).toMatchObject({
      tools: [
        {
          status: 'failed',
          wasCancelled: false,
          endTime: 300,
          rawOutput: 'boom exit 1',
        },
      ],
    });
  });

  it('keeps an error result authoritative when the Turn is cancelled afterwards', () => {
    const source = {
      ...result,
      session_id: 's1',
      turn_id: 'p1',
      execution_status: 'error',
    };
    const messages = managedEventsToMessages(
      [
        event(1, 'tool_requested', { toolCallId: 'c', toolName: 'run' }),
        event(2, 'runtime_failed', { message: 'warmup died' }),
        event(3, 'tool_result_updated', {
          itemId: 'item-1',
          toolCallId: 'c',
          result: source,
        }),
        event(4, 'cancelled'),
      ],
      '[truncated]',
    );
    expect(messages[0]).toMatchObject({
      tools: [{ status: 'failed', wasCancelled: false, endTime: 300 }],
    });
  });

  it('does not re-mark a tool when a different Turn is cancelled', () => {
    // The diagnostic books the p1 tool under p2 (the Turn it arrived on);
    // the authoritative completion retires the booking, so p2's
    // cancellation cannot reach back into p1.
    const messages = managedEventsToMessages(
      [
        event(1, 'tool_requested', { toolCallId: 'c', toolName: 'run' }, 'p1'),
        event(
          2,
          'accepted',
          { prompt: [{ type: 'text', text: 'Next' }] },
          'p2',
        ),
        event(3, 'runtime_failed', { message: 'warmup died' }, 'p2'),
        event(5, 'tool_completed', { toolCallId: 'c', failed: true }, 'p1'),
        event(6, 'cancelled', undefined, 'p2'),
      ],
      '[truncated]',
    );
    expect(messages[0]).toMatchObject({
      tools: [{ status: 'failed', wasCancelled: false, endTime: 500 }],
    });
  });

  it('does not split the streamed answer when the active Turn reports a Runtime failure', () => {
    // environment.failed is a non-fatal diagnostic; the Turn keeps streaming.
    const messages = managedEventsToMessages(
      [
        event(1, 'accepted', { prompt: [{ type: 'text', text: 'Go' }] }),
        event(2, 'assistant_delta', { text: 'A' }),
        event(3, 'runtime_failed', { message: 'warmup died' }),
        event(4, 'assistant_delta', { text: 'B' }),
      ],
      '[truncated]',
    );
    expect(messages).toHaveLength(2);
    expect(messages[1]).toMatchObject({
      role: 'assistant',
      content: 'AB',
      isStreaming: true,
    });
  });

  it('renders the failed event message as an error bubble', () => {
    const messages = managedEventsToMessages(
      [
        event(1, 'accepted', { prompt: [{ type: 'text', text: 'Go' }] }),
        event(2, 'failed', { message: 'boom' }),
      ],
      '[truncated]',
    );
    expect(messages[1]).toMatchObject({
      role: 'system',
      variant: 'error',
      content: 'boom',
    });
  });

  it('coalesces two assistant_thought deltas into one thinking message', () => {
    const messages = managedEventsToMessages(
      [
        event(1, 'assistant_thought', { text: 'plan ' }),
        event(2, 'assistant_thought', { text: 'step' }),
      ],
      '[truncated]',
    );
    expect(messages).toMatchObject([
      { role: 'thinking', content: 'plan step', isStreaming: true },
    ]);
    expect(messages).toHaveLength(1);
  });

  it('marks a failed tool completed from its failed flag', () => {
    const messages = managedEventsToMessages(
      [
        event(1, 'tool_started', { toolCallId: 'c' }),
        event(2, 'tool_completed', { toolCallId: 'c', failed: true }),
      ],
      '[truncated]',
    );
    expect(messages[0]).toMatchObject({ tools: [{ status: 'failed' }] });
  });
});

it('preserves the order of assistant / current-turn result / assistant', () => {
  const event = (
    id: number,
    type: ManagedAgentSessionEvent['type'],
    data: unknown,
  ): ManagedAgentSessionEvent => ({
    id,
    at: id,
    type,
    sessionId: 's1',
    turnId: 'p1',
    data,
  });
  const messages = managedEventsToMessages(
    [
      event(1, 'assistant_delta', { text: 'Before' }),
      event(2, 'tool_result_updated', {
        itemId: 'item-1',
        result: {
          ...result,
          session_id: 's1',
          turn_id: 'p1',
          artifacts: result.artifacts.map((a) => ({ ...a, session_id: 's1' })),
        },
      }),
      event(3, 'assistant_delta', { text: 'After' }),
    ],
    '[truncated]',
  );
  expect(messages.map(({ role }) => role)).toEqual([
    'assistant',
    'tool_group',
    'assistant',
  ]);
  expect(messages[0]).toMatchObject({ content: 'Before' });
  expect(messages[2]).toMatchObject({ content: 'After' });
});

it('rejects every documented malformed result identity/status arm', () => {
  const source = { ...result, session_id: 's1', turn_id: 'p1' };
  const invalid = [
    { id: 1 },
    { id: '' },
    { session_id: 'foreign' },
    { turn_id: 'foreign' },
    { item_id: 'foreign' },
    { projection_revision: 0 },
    { projection_revision: 1.5 },
    { projection_revision: 9007199254740992 },
    { execution_status: 'unknown' },
    { execution_status: ['success'] },
    { execution_status: ['cancelled'] },
    { artifacts: {} },
  ];
  for (const change of invalid) {
    const messages = managedEventsToMessages(
      [
        {
          id: 1,
          at: 1,
          type: 'tool_result_updated',
          sessionId: 's1',
          turnId: 'p1',
          data: { itemId: 'item-1', result: { ...source, ...change } },
        },
      ],
      '[truncated]',
    );
    expect(
      messages
        .flatMap((message) => ('tools' in message ? (message.tools ?? []) : []))
        .map((tool) => tool.toolResult)
        .filter(Boolean),
    ).toEqual([]);
  }
});

it.each([undefined, null, '', 1, ['item-1'], {}])(
  'rejects matching malformed Item identities %j instead of using the call ID',
  (itemId) => {
    const messages = managedEventsToMessages(
      [
        event(1, 'tool_result_updated', {
          itemId,
          toolCallId: 'call',
          result: {
            ...result,
            session_id: 's1',
            turn_id: 'p1',
            item_id: itemId,
          },
        }),
      ],
      '[truncated]',
    );
    expect(messages).toEqual([]);
  },
);

it.each([undefined, null, '', 1, ['committed'], {}, 'purged'])(
  'rejects an unknown delivery status %j',
  (delivery_status) => {
    const messages = managedEventsToMessages(
      [
        event(1, 'tool_result_updated', {
          itemId: 'item-1',
          result: {
            ...result,
            session_id: 's1',
            turn_id: 'p1',
            delivery_status,
          },
        }),
      ],
      '[truncated]',
    );
    expect(
      messages[0].role === 'tool_group' && messages[0].tools[0].toolResult,
    ).toBeUndefined();
  },
);

it.each(['pending', 'committed', 'blocked'])(
  'accepts the documented delivery status %s',
  (delivery_status) => {
    const source = {
      ...result,
      session_id: 's1',
      turn_id: 'p1',
      delivery_status,
    };
    const messages = managedEventsToMessages(
      [event(1, 'tool_result_updated', { itemId: 'item-1', result: source })],
      '[truncated]',
    );
    expect(messages[0]).toMatchObject({ tools: [{ toolResult: source }] });
  },
);

it.each([true, false, 'yes', 1, {}, null, undefined])(
  'marks a preview as truncated only for boolean true: %j',
  (truncated) => {
    const messages = managedEventsToMessages(
      [
        event(1, 'tool_result_updated', {
          itemId: 'item-1',
          result: {
            ...result,
            session_id: 's1',
            turn_id: 'p1',
            preview: { text: 'abc', truncated },
          },
        }),
      ],
      '[truncated]',
    );
    expect(messages[0]).toMatchObject({
      tools: [{ rawOutput: truncated === true ? 'abc\n[truncated]' : 'abc' }],
    });
  },
);

it.each([{}, 'abc', { truncated: true }, { text: 1 }])(
  'ignores malformed preview text %j',
  (preview) => {
    const messages = managedEventsToMessages(
      [
        event(1, 'tool_result_updated', {
          itemId: 'item-1',
          result: { ...result, session_id: 's1', turn_id: 'p1', preview },
        }),
      ],
      '[truncated]',
    );
    const tools = messages.flatMap((message) =>
      'tools' in message ? (message.tools ?? []) : [],
    );
    expect(tools).toHaveLength(1);
    expect(tools[0].rawOutput).toBeUndefined();
    expect(tools[0].toolResult).toBeDefined();
  },
);

it.each([
  [0, false, false, 'completed'],
  [7, false, false, 'failed'],
  [124, true, false, 'timed_out'],
  [-1, false, true, 'aborted'],
])(
  'projects managed user-shell result (exitCode=%s, timedOut=%s, aborted=%s) as structured status',
  (exitCode, timedOut, aborted, expectedStatus) => {
    const userShell = event(1, 'user_shell', {
      command: 'pwd',
      output: '/workspace',
      exitCode,
      timedOut,
      aborted,
      truncated: true,
      durationMs: 1234,
      // Java `user_shell.completed` carries the execution id as `id`.
      id: 'exec-managed-1',
    });
    const [message] = managedEventsToMessages([userShell], '[truncated]');
    expect(message).toMatchObject({
      role: 'user_shell',
      command: 'pwd',
      output: '/workspace',
      status: expectedStatus,
      exitCode,
      truncated: true,
      executionId: 'exec-managed-1',
      ...(timedOut ? { timedOut: true } : {}),
      ...(aborted ? { aborted: true } : {}),
    });
    expect(message).not.toHaveProperty('durationMs');
  },
);

it('reads managed user-shell executionId from id or executionId, preferring executionId', () => {
  const project = (extra: Record<string, unknown>) => {
    const [message] = managedEventsToMessages(
      [
        event(1, 'user_shell', {
          command: 'pwd',
          output: '/workspace',
          exitCode: 0,
          ...extra,
        }),
      ],
      '[truncated]',
    );
    return message;
  };
  expect(project({ id: 'exec-java' })).toMatchObject({
    role: 'user_shell',
    executionId: 'exec-java',
  });
  expect(project({ executionId: 'exec-camel' })).toMatchObject({
    role: 'user_shell',
    executionId: 'exec-camel',
  });
  expect(project({ executionId: 'exec-camel', id: 'exec-java' })).toMatchObject(
    {
      role: 'user_shell',
      executionId: 'exec-camel',
    },
  );
});

it('re-projects when the truncated label changes', () => {
  const truncatedTool = event(1, 'tool_completed', {
    output: 'abc',
    truncated: true,
  });
  const projector = createManagedMessageProjector();
  const tagged = mergeManagedEvents([], [truncatedTool]);
  const outputOf = (label: string) => {
    const messages = projector(tagged, label);
    const tool = messages.find((message) => message.role === 'tool_group');
    return tool?.role === 'tool_group' ? tool.tools[0]?.rawOutput : undefined;
  };
  expect(outputOf('отрезано')).toBe('abc\nотрезано');
  expect(outputOf('[truncated]')).toBe('abc\n[truncated]');
});
