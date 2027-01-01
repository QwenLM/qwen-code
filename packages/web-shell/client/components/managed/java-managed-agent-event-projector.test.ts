import { getLatestSuccessfulTodos } from '../../utils/todos';
import { describe, expect, it } from 'vitest';
import {
  projectJavaAgentEvent,
  projectJavaAgentItem,
} from './java-managed-agent-event-projector';
import { result } from './managed-tool-result.test-fixtures';
import { managedEventsToMessages } from './managed-session-messages';
import javaFixture from './managed-tool-result.java-fixture.json';
import type {
  JavaAgentEvent,
  JavaAgentItem,
} from './java-managed-agent-client';

describe('java managed agent event projector', () => {
  it('rebuilds attachment-only history from materialized and snapshot attributes without losing bytes', () => {
    const prompt = [
      {
        type: 'resource',
        resource: {
          uri: 'managed-input:///notes%201.md',
          mimeType: 'text/markdown',
          text: '你好\ncontents',
        },
      },
      { type: 'image', mimeType: 'image/png', data: 'aW1hZ2U=' },
    ];
    const item: JavaAgentItem = {
      itemId: 'user-file',
      sessionId: 's',
      turnId: 't',
      type: 'message',
      role: 'user',
      status: 'completed',
      content: [],
      attributes: { inputAttachments: prompt },
      firstSequence: 2,
      lastSequence: 2,
      createdAt: 1,
      updatedAt: 1,
    };
    const snapshot = managedEventsToMessages(projectJavaAgentItem(item), '');
    const live = projectJavaAgentEvent({
      schemaVersion: 1,
      projectionVersion: 1,
      sequence: 2,
      eventId: 'accepted',
      sessionId: 's',
      turnId: 't',
      itemId: 'user-file',
      type: 'turn.accepted',
      createdAt: 1,
      terminal: false,
      data: { input: prompt },
    });
    expect(snapshot).toEqual(managedEventsToMessages([live!], ''));
    expect(snapshot[0]).toMatchObject({
      role: 'user',
      content: '',
      files: [
        {
          name: 'notes 1.md',
          mimeType: 'text/markdown',
          text: '你好\ncontents',
        },
      ],
      images: [{ data: 'aW1hZ2U=', mimeType: 'image/png' }],
    });
  });
  it.each([
    'session.context.changed',
    'session.approval.changed',
    'session.updated',
    'turn.recovery_blocked',
  ])('projects %s without creating or settling a chat message', (type) => {
    const context = projectJavaAgentEvent({
      sequence: 2,
      eventId: 'e2',
      sessionId: 's1',
      type,
      createdAt: 2,
      terminal: false,
      data: {
        workspaceId: 'ws',
        cwdRelative: 'B',
        contextRevision: 2,
        operationId: 'op',
      },
    });
    expect(context).toMatchObject({ type: 'context_changed', turnId: '' });
    const delta = {
      id: 1,
      at: 1,
      sessionId: 's1',
      turnId: 't1',
      type: 'assistant_delta' as const,
      data: { text: 'hello' },
    };
    expect(
      managedEventsToMessages(
        [delta, context!, { ...delta, id: 3, data: { text: ' world' } }],
        '',
      ),
    ).toMatchObject([
      { role: 'assistant', content: 'hello world', isStreaming: true },
    ]);
  });
  it('projects context compaction items and live events into one event type', () => {
    const contextCompression = {
      phase: 'done',
      originalTokenCount: 200,
      newTokenCount: 80,
      originalTokenCountIsEstimated: false,
      newTokenCountIsEstimated: true,
    };
    const item: JavaAgentItem = {
      itemId: 'context_compaction_7',
      sessionId: 's1',
      turnId: '',
      type: 'context_compaction',
      role: 'system',
      status: 'completed',
      content: [],
      attributes: {
        compactionRevision: 42,
        contextCompression,
      },
      firstSequence: 7,
      lastSequence: 7,
      createdAt: 5,
      updatedAt: 5,
    };
    expect(projectJavaAgentItem(item)).toMatchObject([
      {
        id: 7,
        type: 'context_compacted',
        turnId: '',
        assembledFromItem: true,
        data: {
          itemId: 'context_compaction_7',
          compactionRevision: 42,
          contextCompression,
        },
      },
    ]);
    expect(
      projectJavaAgentEvent({
        sequence: 7,
        eventId: 'event-compaction',
        sessionId: 's1',
        type: 'context.compacted',
        createdAt: 5,
        terminal: false,
        data: { compactionRevision: 42, contextCompression },
      }),
    ).toMatchObject({
      id: 7,
      type: 'context_compacted',
      turnId: '',
      data: { compactionRevision: 42, contextCompression },
    });
    expect(
      managedEventsToMessages(projectJavaAgentItem(item), '[truncated]'),
    ).toEqual([]);
  });

  it('recovers the same tool from real Java publication, snapshot and event responses', () => {
    // Exported by ManagedArtifactApiIntegrationTest after publication/receipt and SQL projection.
    const live = javaFixture.events.flatMap((event) => {
      const projected = projectJavaAgentEvent(event as JavaAgentEvent);
      return projected ? [projected] : [];
    });
    const snapshot = javaFixture.transcript.items.flatMap((item) =>
      projectJavaAgentItem(item as JavaAgentItem),
    );
    const messages = managedEventsToMessages(live, '[truncated]');
    expect(messages).toEqual(managedEventsToMessages(snapshot, '[truncated]'));
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      role: 'tool_group',
      tools: [
        {
          callId: `${javaFixture.toolResult.result.turn_id}:${javaFixture.toolResult.result.item_id}`,
          toolName: 'run_shell_command',
          status: 'completed',
          rawOutput: 'abc',
          toolResult: javaFixture.toolResult.result,
        },
      ],
    });
    expect(
      javaFixture.toolResult.result.artifacts.map((entry) => entry.byte_length),
    ).toEqual([3, 0]);
  });

  it('trims padded tool call ids on live events and materialized tool items', () => {
    const live = projectJavaAgentEvent({
      sequence: 1,
      eventId: 'event-tool',
      sessionId: 's',
      turnId: 't',
      itemId: 'item-tool',
      type: 'item.tool_call.updated',
      createdAt: 10,
      terminal: false,
      data: {
        toolCallId: '  model-call  ',
        toolName: 'read_file',
        status: 'in_progress',
      },
    });
    expect(live?.data['toolCallId']).toBe('model-call');

    const replay = projectJavaAgentItem({
      itemId: 'item-tool',
      sessionId: 's',
      turnId: 't',
      type: 'tool_call',
      role: 'assistant',
      status: 'completed',
      content: [],
      attributes: {
        toolCallId: ' call-2 ',
        toolName: 'read_file',
        status: 'completed',
      },
      firstSequence: 2,
      lastSequence: 2,
      createdAt: 20,
      updatedAt: 20,
    });
    expect(replay).toHaveLength(1);
    expect(replay[0]?.data['toolCallId']).toBe('call-2');
  });

  it('renders the same canonical result from a live event and a settled snapshot', () => {
    const cancelled = { ...result, execution_status: 'cancelled' as const };
    const live = projectJavaAgentEvent({
      sequence: 4,
      eventId: 'event-4',
      sessionId: result.session_id,
      turnId: result.turn_id,
      itemId: result.item_id,
      type: 'item.tool_result.updated',
      createdAt: 40,
      terminal: false,
      data: {
        toolCallId: 'model-call',
        input: { command: 'echo test' },
        status: 'cancelled',
        result: cancelled,
      },
    });
    const snapshot = projectJavaAgentItem({
      itemId: result.item_id,
      sessionId: result.session_id,
      turnId: result.turn_id,
      type: 'tool_call',
      role: 'assistant',
      status: 'cancelled',
      content: [],
      attributes: {
        toolCallId: 'model-call',
        input: { command: 'echo test' },
        result: cancelled,
      },
      firstSequence: 4,
      lastSequence: 4,
      createdAt: 40,
      updatedAt: 40,
    });
    const liveMessages = managedEventsToMessages([live!], '[truncated]');
    expect(liveMessages).toEqual(
      managedEventsToMessages(snapshot, '[truncated]'),
    );
    expect(liveMessages[0]).toMatchObject({
      role: 'tool_group',
      tools: [
        {
          callId: 'turn-1:item-1',
          status: 'failed',
          wasCancelled: true,
          toolResult: cancelled,
          args: { command: 'echo test' },
        },
      ],
    });
  });

  it('rebuilds a durable user message prompt from its input_text parts', () => {
    // The durable user branch was only asserted on {id, type}: its prompt
    // must be rebuilt from every input_text part, in order.
    const projected = projectJavaAgentItem({
      itemId: 'user-1',
      sessionId: 's',
      turnId: 't',
      type: 'message',
      role: 'user',
      status: 'completed',
      content: [
        {
          partId: 'part-1',
          type: 'input_text',
          text: 'first',
          firstSequence: 1,
          lastSequence: 1,
        },
        {
          partId: 'part-2',
          type: 'output_text',
          text: 'ignored',
          firstSequence: 2,
          lastSequence: 2,
        },
        {
          partId: 'part-3',
          type: 'input_text',
          text: 'second',
          firstSequence: 3,
          lastSequence: 3,
        },
      ],
      attributes: {},
      firstSequence: 1,
      lastSequence: 3,
      createdAt: 1,
      updatedAt: 1,
    });
    expect(projected).toHaveLength(1);
    expect(projected[0]).toEqual(
      expect.objectContaining({
        type: 'accepted',
        sessionId: 's',
        turnId: 't',
        assembledFromItem: true,
        data: expect.objectContaining({
          itemId: 'user-1',
          prompt: [
            { type: 'text', text: 'first' },
            { type: 'text', text: 'second' },
          ],
        }),
      }),
    );
  });

  it('preserves pending tool state in a snapshot', () => {
    expect(
      projectJavaAgentItem({
        itemId: 'item-1',
        sessionId: 's',
        turnId: 't',
        type: 'tool_call',
        role: 'assistant',
        status: 'pending',
        content: [],
        attributes: {},
        firstSequence: 1,
        lastSequence: 1,
        createdAt: 1,
        updatedAt: 1,
      })[0]?.type,
    ).toBe('tool_requested');
  });

  it('places a replayed wait at the latest item sequence and clears on pending', () => {
    const item = (status: string, lastSequence: number) =>
      projectJavaAgentItem({
        itemId: 'i',
        sessionId: 's',
        turnId: 't',
        type: 'tool_call',
        role: 'assistant',
        status: 'in_progress',
        content: [],
        attributes: { status, kind: 'tool_call_update' },
        firstSequence: 5,
        lastSequence,
        createdAt: 1,
        updatedAt: 1,
      })[0]!;
    expect(item('queued', 9)).toMatchObject({
      id: 9,
      type: 'workspace_wait',
      data: { status: 'queued' },
    });
    expect(item('pending', 12)).toMatchObject({
      id: 12,
      type: 'workspace_wait_ended',
      data: { status: 'pending' },
    });
  });

  it('distinguishes a mount wait update from ordinary queueing and release', () => {
    const tool = (kind: string, status: string) =>
      projectJavaAgentEvent({
        sequence: 1,
        eventId: 'event-tool',
        sessionId: 's',
        turnId: 't',
        itemId: 'item-tool',
        createdAt: 10,
        terminal: false,
        type: 'item.tool_call.updated',
        data: { kind, status },
      });
    const wait = tool('tool_call_update', 'queued')!;
    expect(wait.type).toBe('workspace_wait');
    expect(managedEventsToMessages([wait])).toEqual([]);
    expect(tool('tool_call', 'queued')?.type).toBe('tool_requested');
    expect(tool('tool_call', 'pending')?.type).toBe('tool_requested');
    const released = tool('tool_call_update', 'pending')!;
    expect(released.type).toBe('workspace_wait_ended');
    expect(managedEventsToMessages([wait, released])).toEqual([]);
  });

  it.each(['queued', 'pending'])(
    'settles a wait-only item without creating a tool row: %s',
    (rawStatus) => {
      for (const status of ['cancelled', 'failed', 'completed'] as const) {
        const events = projectJavaAgentItem({
          itemId: 'i',
          sessionId: 's',
          turnId: 't',
          type: 'tool_call',
          role: 'assistant',
          status,
          content: [],
          attributes: { status: rawStatus, kind: 'tool_call_update' },
          firstSequence: 1,
          lastSequence: 4,
          createdAt: 1,
          updatedAt: 1,
        });
        expect(events).toEqual([
          expect.objectContaining({ id: 4, type: 'workspace_wait_ended' }),
        ]);
        expect(managedEventsToMessages(events)).toEqual([]);
      }
    },
  );

  it('keeps a real settled tool visible and replays only active waits', () => {
    const item = (status: string, attributes: Record<string, unknown>) =>
      projectJavaAgentItem({
        itemId: 'i',
        sessionId: 's',
        turnId: 't',
        type: 'tool_call',
        role: 'assistant',
        status,
        content: [],
        attributes,
        firstSequence: 1,
        lastSequence: 4,
        createdAt: 1,
        updatedAt: 1,
      })[0]!;
    expect(
      item('in_progress', { status: 'queued', kind: 'tool_call_update' }),
    ).toMatchObject({ type: 'workspace_wait' });
    expect(
      item('in_progress', {
        status: 'in_progress',
        kind: 'tool_call_update',
      }),
    ).toMatchObject({ type: 'tool_started' });
    expect(
      item('completed', { status: 'completed', kind: 'tool_call_update' }),
    ).toMatchObject({ type: 'tool_completed' });
  });

  it('replays a store-canonicalized pending tool as requested, not started', () => {
    // The store canonicalizes any unknown status to in_progress but keeps
    // the raw value in attributes.status; an approval-gated tool must not
    // come back as already running after a reload.
    expect(
      projectJavaAgentItem({
        itemId: 'item-1',
        sessionId: 's',
        turnId: 't',
        type: 'tool_call',
        role: 'assistant',
        status: 'in_progress',
        content: [],
        attributes: { status: 'pending' },
        firstSequence: 1,
        lastSequence: 1,
        createdAt: 1,
        updatedAt: 1,
      })[0]?.type,
    ).toBe('tool_requested');
    // A genuinely running tool (no raw hint) still comes back as started.
    expect(
      projectJavaAgentItem({
        itemId: 'item-2',
        sessionId: 's',
        turnId: 't',
        type: 'tool_call',
        role: 'assistant',
        status: 'in_progress',
        content: [],
        attributes: {},
        firstSequence: 2,
        lastSequence: 2,
        createdAt: 2,
        updatedAt: 2,
      })[0]?.type,
    ).toBe('tool_started');
  });

  it('lets a settled canonical status outrank the raw hint', () => {
    // settleTurnItems rewrites item_status when the Turn ends without
    // touching attributes_json: a tool that was still pending at that
    // moment must replay by the canonical status, not its frozen hint.
    expect(
      projectJavaAgentItem({
        itemId: 'item-3',
        sessionId: 's',
        turnId: 't',
        type: 'tool_call',
        role: 'assistant',
        status: 'completed',
        content: [],
        attributes: { status: 'pending' },
        firstSequence: 3,
        lastSequence: 3,
        createdAt: 3,
        updatedAt: 3,
      })[0]?.type,
    ).toBe('tool_completed');
  });

  it('maps a stream.reconciled event to a stream_gap resynchronization', () => {
    // The Java side emits stream.reconciled on continuation retraction;
    // deleting this mapping once stayed invisible to every test.
    expect(
      projectJavaAgentEvent({
        sequence: 9,
        eventId: 'evt_9',
        sessionId: 'session-1',
        turnId: 'turn-1',
        type: 'stream.reconciled',
        createdAt: '2026-09-18T00:00:00Z',
        data: {},
        terminal: false,
      }),
    ).toEqual(
      expect.objectContaining({
        id: 9,
        type: 'stream_gap',
        sessionId: 'session-1',
        turnId: 'turn-1',
      }),
    );
  });

  it('maps canonical events without exposing Java event names', () => {
    expect(
      projectJavaAgentEvent({
        sequence: 4,
        eventId: 'evt_4',
        sessionId: 'session-1',
        turnId: 'turn-1',
        type: 'turn.accepted',
        createdAt: '2026-09-18T00:00:00Z',
        data: { input: [{ type: 'text', text: 'hello' }] },
        terminal: false,
      }),
    ).toEqual(
      expect.objectContaining({
        id: 4,
        type: 'accepted',
        data: {
          input: [{ type: 'text', text: 'hello' }],
          prompt: [{ type: 'text', text: 'hello' }],
        },
      }),
    );

    expect(
      projectJavaAgentEvent({
        sequence: 5,
        eventId: 'evt_5',
        sessionId: 'session-1',
        turnId: 'turn-1',
        type: 'item.tool_call.updated',
        createdAt: 5,
        data: { status: 'completed', toolCallId: 'call-1' },
        terminal: false,
      })?.type,
    ).toBe('tool_completed');
  });

  it('maps an approval update, which carries no Turn', () => {
    expect(
      projectJavaAgentEvent({
        sequence: 9,
        eventId: 'evt_9',
        sessionId: 'session-1',
        turnId: null,
        type: 'action.updated',
        createdAt: 9,
        data: { actionId: 'tool_approval_1', state: 'decided' },
        terminal: false,
      }),
    ).toEqual({
      id: 9,
      at: 9,
      type: 'action_updated',
      sessionId: 'session-1',
      turnId: '',
      data: { actionId: 'tool_approval_1', state: 'decided' },
    });
  });

  it('keeps failed tool status and identity in live events', () => {
    expect(
      projectJavaAgentEvent({
        sequence: 6,
        eventId: 'evt_6',
        sessionId: 'session-1',
        turnId: 'turn-1',
        type: 'item.tool_call.updated',
        createdAt: 6,
        terminal: false,
        data: { status: 'failed', callId: 'call-1', name: 'read_file' },
      }),
    ).toEqual(
      expect.objectContaining({
        type: 'tool_completed',
        data: expect.objectContaining({
          failed: true,
          toolCallId: 'call-1',
          toolName: 'read_file',
        }),
      }),
    );
  });

  it('projects a durable message part as one complete delta', () => {
    expect(
      projectJavaAgentItem({
        itemId: 'item-1',
        sessionId: 'session-1',
        turnId: 'turn-1',
        type: 'message',
        role: 'assistant',
        status: 'completed',
        content: [
          {
            partId: 'part-1',
            type: 'output_text',
            text: 'hello world',
            firstSequence: 2,
            lastSequence: 3,
          },
        ],
        attributes: {},
        firstSequence: 2,
        lastSequence: 4,
        createdAt: 20,
        updatedAt: 40,
      }),
    ).toEqual([
      expect.objectContaining({
        id: 2,
        type: 'assistant_delta',
        data: {
          itemId: 'item-1',
          contentPartId: 'part-1',
          text: 'hello world',
        },
      }),
    ]);
  });

  it('projects a user_shell item so reloads keep the !cmd row', () => {
    // Mirror UserShellAdmission.materializeUserShellCompleted: attributes
    // keyed command/output/exitCode with exitCode a JSON number.
    const projected = projectJavaAgentItem({
      itemId: 'cmd-item',
      sessionId: 's',
      turnId: 't',
      type: 'user_shell',
      status: 'completed',
      content: [],
      attributes: { command: 'pwd', output: '/workspace\n', exitCode: 0 },
      firstSequence: 1,
      lastSequence: 1,
      createdAt: 1,
      updatedAt: 1,
    });
    expect(projected).toEqual([
      expect.objectContaining({
        id: 1,
        type: 'user_shell',
        sessionId: 's',
        turnId: 't',
        assembledFromItem: true,
        data: {
          itemId: 'cmd-item',
          command: 'pwd',
          output: '/workspace\n',
          exitCode: 0,
        },
      }),
    ]);
  });

  it('maps a user_shell.completed event to a user_shell projection', () => {
    expect(
      projectJavaAgentEvent({
        sequence: 5,
        eventId: 'evt_5',
        sessionId: 's',
        turnId: 't',
        type: 'user_shell.completed',
        createdAt: 5,
        terminal: true,
        data: { command: 'pwd', output: '/workspace\n', exitCode: 0 },
      }),
    ).toEqual(
      expect.objectContaining({
        id: 5,
        type: 'user_shell',
        sessionId: 's',
        turnId: 't',
        data: { command: 'pwd', output: '/workspace\n', exitCode: 0 },
      }),
    );
  });
});

it('reports cancellation consistently for live and restored result-less tools', () => {
  const live = [
    projectJavaAgentEvent({
      sequence: 1,
      eventId: 'e1',
      sessionId: 's',
      turnId: 't',
      itemId: 'i',
      type: 'item.tool_call.updated',
      createdAt: 100,
      terminal: false,
      data: {
        status: 'in_progress',
        toolCallId: 'call',
        toolName: 'run_shell_command',
      },
    })!,
    projectJavaAgentEvent({
      sequence: 2,
      eventId: 'e2',
      sessionId: 's',
      turnId: 't',
      type: 'turn.cancelled',
      createdAt: 200,
      terminal: true,
      data: {},
    })!,
  ];
  const snapshot = projectJavaAgentItem({
    itemId: 'i',
    sessionId: 's',
    turnId: 't',
    type: 'tool_call',
    role: 'assistant',
    status: 'cancelled',
    content: [],
    attributes: { toolCallId: 'call', toolName: 'run_shell_command' },
    firstSequence: 1,
    lastSequence: 2,
    createdAt: 100,
    updatedAt: 200,
  });
  const liveMessages = managedEventsToMessages(live, '[truncated]');
  const restoredMessages = managedEventsToMessages(snapshot, '[truncated]');
  expect(restoredMessages[0]).toMatchObject({
    tools: [{ status: 'failed', wasCancelled: true }],
  });
  expect(liveMessages[0]).toMatchObject({
    tools: [{ status: 'failed', wasCancelled: true }],
  });
});

it('restores a committed Todo snapshot from live events and materialized Items', () => {
  const todos = [{ id: 'a', content: 'first', status: 'pending' }];
  const attributes = {
    kind: 'tool_call_update',
    toolCallId: 'call-1',
    name: 'todo_write',
    status: 'completed',
    sourceSequence: 5,
    itemId: 'todo-item',
    todoSnapshot: JSON.stringify(todos),
  };
  const live = projectJavaAgentEvent({
    sequence: 5,
    eventId: 'evt-5',
    sessionId: 's',
    turnId: 't',
    type: 'item.tool_call.updated',
    createdAt: 5,
    terminal: false,
    data: attributes,
  })!;
  const replay = projectJavaAgentItem({
    itemId: 'todo-item',
    sessionId: 's',
    turnId: 't',
    type: 'tool_call',
    role: 'assistant',
    status: 'completed',
    content: [],
    attributes,
    firstSequence: 5,
    lastSequence: 5,
    createdAt: 5,
    updatedAt: 5,
  });
  for (const events of [[live], replay]) {
    expect(
      getLatestSuccessfulTodos(managedEventsToMessages(events, '[truncated]')),
    ).toEqual(todos);
  }
  const stale = {
    ...live,
    id: 6,
    data: {
      ...attributes,
      toolName: 'todo_write',
      sourceSequence: 4,
      todoSnapshot: '[]',
    },
  };
  expect(
    getLatestSuccessfulTodos(
      managedEventsToMessages([live, stale], '[truncated]'),
    ),
  ).toEqual(todos);
});

it('preserves authoritative contentPartId across live events and materialized assistant parts', () => {
  const live = projectJavaAgentEvent({
    sequence: 10,
    eventId: 'evt-10',
    sessionId: 's',
    turnId: 't1',
    itemId: 'item_t1_assistant',
    contentPartId: 'part_t1_output_text_10',
    type: 'item.output_text.delta',
    createdAt: 10,
    terminal: false,
    data: {
      itemId: 'item_t1_assistant',
      contentPartId: 'part_t1_output_text',
      text: 'before tool',
    },
  });
  expect(live?.data).toMatchObject({
    itemId: 'item_t1_assistant',
    contentPartId: 'part_t1_output_text_10',
    text: 'before tool',
  });

  const replay = projectJavaAgentItem({
    itemId: 'item_t1_assistant',
    sessionId: 's',
    turnId: 't1',
    type: 'message',
    role: 'assistant',
    status: 'completed',
    content: [
      {
        partId: 'part_t1_output_text_10',
        type: 'output_text',
        text: 'before tool',
        firstSequence: 10,
        lastSequence: 10,
      },
      {
        partId: 'part_t1_output_text_12',
        type: 'output_text',
        text: 'after tool',
        firstSequence: 12,
        lastSequence: 12,
      },
    ],
    attributes: {},
    firstSequence: 10,
    lastSequence: 12,
    createdAt: 10,
    updatedAt: 12,
  });
  expect(replay.map((entry) => entry.data)).toEqual([
    {
      itemId: 'item_t1_assistant',
      contentPartId: 'part_t1_output_text_10',
      text: 'before tool',
    },
    {
      itemId: 'item_t1_assistant',
      contentPartId: 'part_t1_output_text_12',
      text: 'after tool',
    },
  ]);
});
