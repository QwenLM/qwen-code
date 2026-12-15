/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { parseQwenAgentMessageMeta } from '../../src/daemon/session-agents.js';
import {
  appendLocalUserTranscriptMessage,
  createDaemonToolPreview,
  createDaemonToolResultPreview,
  createDaemonTranscriptState,
  createDaemonTranscriptStore,
  daemonBlockToMarkdown,
  daemonBlockToPlainText,
  daemonUiEventToTerminalText,
  estimateDaemonTranscriptBlockBytes,
  extractTranscriptTiming,
  getOutputText,
  isDaemonRewindUserBlock,
  isDaemonUiSensitiveKey,
  normalizeDaemonEvent,
  reduceDaemonTranscriptEvents,
  sanitizeTerminalText,
  selectPendingPermissionBlocks,
  selectTranscriptBlocksOrderedByEventId,
} from '../../src/daemon/ui/index.js';
import type {
  DaemonTranscriptBlock,
  DaemonTranscriptState,
  DaemonUiEvent,
} from '../../src/daemon/ui/index.js';

describe('daemon UI normalizer and transcript reducer', () => {
  it('names the caller whose sent sub-session task changed', () => {
    expect(
      normalizeDaemonEvent({
        id: 7,
        v: 1,
        type: 'sub_session_task_changed',
        data: { sessionId: 'caller-1' },
      }),
    ).toEqual([
      expect.objectContaining({
        type: 'session.sub_session_task.changed',
        sessionId: 'caller-1',
      }),
    ]);
  });

  it('treats config option updates as state metadata rather than chat or progress', () => {
    expect(
      normalizeDaemonEvent({
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'session',
          update: {
            sessionUpdate: 'config_option_update',
            configOptions: [{ id: 'workflow_mode', currentValue: 'on' }],
          },
        },
      }),
    ).toEqual([]);
  });

  it('retains tool prompt ownership after byte eviction and journal-only replay', () => {
    const event = {
      v: 1 as const,
      type: 'session_update' as const,
      promptId: 'active-prompt',
      data: {
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'retained-call',
          status: 'in_progress',
          rawInput: { command: 'x'.repeat(2000) },
          _meta: { toolName: 'run_shell_command' },
        },
      },
    };
    let state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ maxRetainedBytes: 2000 }),
      [
        { type: 'user.text.delta', text: 'Start', promptId: 'active-prompt' },
        ...normalizeDaemonEvent(event),
      ],
    );
    expect(state.blocks).toHaveLength(1);
    expect(state.blocks[0]).toMatchObject({
      kind: 'tool',
      promptId: 'active-prompt',
      toolCallId: 'retained-call',
    });
    state = reduceDaemonTranscriptEvents(state, [
      {
        type: 'tool.update',
        toolCallId: 'retained-call',
        status: 'completed',
        promptId: 'later-prompt',
      },
    ]);
    expect(state.blocks[0]).toMatchObject({
      promptId: 'active-prompt',
      status: 'completed',
    });
    const replay = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState(),
      normalizeDaemonEvent(event),
    );
    expect(replay.blocks[0]).toMatchObject({ promptId: 'active-prompt' });
  });

  it('backfills tool prompt ownership once and preserves background ownership', () => {
    let state = reduceDaemonTranscriptEvents(createDaemonTranscriptState(), [
      { type: 'tool.update', toolCallId: 'legacy', status: 'pending' },
      {
        type: 'tool.update',
        toolCallId: 'background',
        status: 'in_progress',
        promptId: 'foreground-prompt',
        backgroundTurn: {
          turnId: 'background-prompt',
          taskId: 'agent-task',
          kind: 'agent',
          startedAt: 1,
        },
      },
    ]);
    state = reduceDaemonTranscriptEvents(state, [
      {
        type: 'tool.update',
        toolCallId: 'legacy',
        promptId: 'owner-prompt',
      },
      { type: 'tool.update', toolCallId: 'legacy', status: 'completed' },
      {
        type: 'tool.update',
        toolCallId: 'background',
        promptId: 'foreground-prompt',
      },
    ]);
    expect(state.blocks.map((block) => block.promptId)).toEqual([
      'owner-prompt',
      'background-prompt',
    ]);
    expect(state.retainedBytes).toBe(
      state.blocks.reduce(
        (bytes, block) => bytes + estimateDaemonTranscriptBlockBytes(block),
        0,
      ),
    );
  });

  it('retains recorded live tool timing across progress and completion updates', () => {
    let state = createDaemonTranscriptState({ now: 9000 });
    for (const update of [
      {
        sessionUpdate: 'tool_call',
        toolCallId: 'timed',
        status: 'pending',
        _meta: { startedAt: 1000 },
      },
      {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'timed',
        status: 'in_progress',
      },
      {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'timed',
        status: 'completed',
        _meta: { durationMs: 4000 },
      },
      {
        sessionUpdate: 'tool_call',
        toolCallId: 'already-finished',
        status: 'completed',
        _meta: { startedAt: 2000, durationMs: 500 },
      },
    ]) {
      state = reduceDaemonTranscriptEvents(
        state,
        normalizeDaemonEvent({
          v: 1,
          type: 'session_update',
          data: { update },
        }),
        { now: 9000 },
      );
      expect(state.blocks[0]).toMatchObject({
        startedAt: 1000,
        clientReceivedAt: 9000,
      });
    }
    expect(state.blocks).toMatchObject([
      {
        toolCallId: 'timed',
        status: 'completed',
        startedAt: 1000,
        durationMs: 4000,
      },
      { toolCallId: 'already-finished', startedAt: 2000, durationMs: 500 },
    ]);
  });

  it.each([-1, Number.NaN, Number.POSITIVE_INFINITY, 'invalid'])(
    'ignores invalid live tool timing %s',
    (value) => {
      const events = normalizeDaemonEvent({
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'invalid',
            _meta: { startedAt: value, durationMs: value },
          },
        },
      });
      expect(events[0]).toMatchObject({
        type: 'tool.update',
        toolCallId: 'invalid',
      });
      expect(events[0]).not.toHaveProperty('startedAt');
      expect(events[0]).not.toHaveProperty('durationMs');
    },
  );

  it('normalizes daemon stream chunks and merges assistant transcript blocks', () => {
    let state = createDaemonTranscriptState({ now: 1 });
    state = appendLocalUserTranscriptMessage(state, 'hello', { now: 2 });

    const first = normalizeDaemonEvent({
      id: 1,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'hi ' },
        },
      },
    });
    const second = normalizeDaemonEvent({
      id: 2,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'there' },
        },
      },
    });

    state = reduceDaemonTranscriptEvents(state, [...first, ...second], {
      now: 3,
    });

    expect(state.lastEventId).toBe(2);
    expect(state.blocks).toMatchObject([
      { kind: 'user', text: 'hello' },
      { kind: 'assistant', text: 'hi there', streaming: true },
    ]);
  });

  it('keeps slash-command output separate from model text in the same prompt', () => {
    const chunks = [
      { text: 'Earlier model text.' },
      { text: 'Skill notice. ', source: 'slash_command' },
      { text: 'Some skills omitted.', source: 'slash_command' },
      { text: 'Model ' },
      { text: 'reply.' },
    ];
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState(),
      chunks.flatMap(({ text, source }) =>
        normalizeDaemonEvent({
          v: 1,
          type: 'session_update',
          promptId: 'prompt-1',
          data: {
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text },
              ...(source ? { _meta: { source } } : {}),
            },
          },
        }),
      ),
    );

    expect(state.blocks).toMatchObject([
      { kind: 'assistant', text: 'Earlier model text.', streaming: false },
      {
        kind: 'assistant',
        text: 'Skill notice. Some skills omitted.',
        meta: { source: 'slash_command' },
        streaming: false,
      },
      { kind: 'assistant', text: 'Model reply.', streaming: true },
    ]);
    expect(state.blocks[0]).not.toHaveProperty('meta.source');
    expect(state.blocks[2]).not.toHaveProperty('meta.source');
  });

  it('attaches branchRecordId when the decorated chunk merges into an existing block', () => {
    // A checkpointed record replayed as 2+ chunks creates its block from
    // the first (undecorated) chunk; the decorated final chunk must merge
    // into that block and carry the branchRecordId with it.
    const first = normalizeDaemonEvent({
      id: 3,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'historical ' },
          _meta: {
            qwenTranscript: { sourceRecordIds: ['record-1'] },
          },
        },
      },
    });
    const second = normalizeDaemonEvent({
      id: 4,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'answer' },
          _meta: {
            qwenTranscript: {
              sourceRecordIds: ['record-1'],
              branchRecordId: 'checkpoint-record',
            },
          },
        },
      },
    });

    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      [...first, ...second],
      { now: 2 },
    );

    expect(state.blocks).toMatchObject([
      {
        kind: 'assistant',
        text: 'historical answer',
        branchRecordId: 'checkpoint-record',
      },
    ]);
  });

  it('carries source segment identity without changing legacy ordinal block IDs', () => {
    const project = (eventId: number) =>
      reduceDaemonTranscriptEvents(
        createDaemonTranscriptState({ now: 1 }),
        normalizeDaemonEvent({
          id: eventId,
          v: 1,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'stable' },
              _meta: {
                qwenTranscript: { segmentId: 'record-1:0' },
              },
            },
          },
        }),
        { now: 2 },
      );

    const first = project(10);
    const replayed = project(999);

    expect(first.blocks[0]?.segmentId).toBe('record-1:0');
    expect(replayed.blocks[0]?.segmentId).toBe('record-1:0');
    expect(first.blocks[0]?.id).toMatch(/^assistant-\d+$/);
    expect(replayed.blocks[0]?.id).toBe(first.blocks[0]?.id);
  });

  it('keeps distinct source segments in distinct transcript blocks', () => {
    const makeEvent = (segmentId: string, text: string) =>
      normalizeDaemonEvent({
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text },
            _meta: { qwenTranscript: { segmentId } },
          },
        },
      });

    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      [
        ...makeEvent('record-1:0', 'first'),
        ...makeEvent('record-2:0', 'second'),
      ],
      { now: 2 },
    );

    expect(state.blocks).toMatchObject([
      { text: 'first', segmentId: 'record-1:0' },
      { text: 'second', segmentId: 'record-2:0' },
    ]);
  });

  it('drops silent-shell heartbeat tool updates instead of rewriting the tool block', () => {
    const events = normalizeDaemonEvent({
      id: 1,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'call-1',
          status: 'in_progress',
          _meta: {
            toolName: 'run_shell_command',
            shellProgress: { type: 'shell_progress', elapsedMs: 10_000 },
          },
        },
      },
    });

    expect(events).toEqual([]);

    // A real terminal update for the same call still normalizes.
    const completed = normalizeDaemonEvent({
      id: 2,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'call-1',
          status: 'completed',
          _meta: { toolName: 'run_shell_command' },
        },
      },
    });
    expect(completed).toMatchObject([
      { type: 'tool.update', toolCallId: 'call-1', status: 'completed' },
    ]);
  });

  it('drops kind-less in_progress subagentProgress frames but keeps the folded parent block on replay', () => {
    const callId = 'parent-call-1';

    const progressFrame = {
      id: 1,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: callId,
          status: 'in_progress',
          _meta: {
            subagentType: 'Explore',
            provenance: 'subagent',
            subagentProgress: true,
          },
        },
      },
    };
    expect(normalizeDaemonEvent(progressFrame)).toEqual([]);

    const foldedParentFrame = {
      id: 2,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: callId,
          status: 'completed',
          kind: 'other',
          title: 'Agent',
          _meta: {
            toolName: 'agent',
            provenance: 'builtin',
            subagentType: 'Explore',
            subagentProgress: true,
          },
        },
      },
    };
    const events = normalizeDaemonEvent(foldedParentFrame);
    expect(events.length).toBeGreaterThan(0);
    expect(events[0].type).toBe('tool.update');
  });

  it('preserves the initial tool title when a later update only has a tool name', () => {
    const initial = normalizeDaemonEvent({
      v: 1,
      type: 'session_update',
      data: {
        sessionUpdate: 'tool_call',
        toolCallId: 'agent-1',
        title: 'agent: 查询阿里云官网信息',
        status: 'in_progress',
        _meta: { toolName: 'agent' },
      },
    });
    const completed = normalizeDaemonEvent({
      v: 1,
      type: 'session_update',
      data: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'agent-1',
        status: 'failed',
        _meta: { toolName: 'agent' },
      },
    });

    const state = reduceDaemonTranscriptEvents(createDaemonTranscriptState(), [
      ...initial,
      ...completed,
    ]);

    expect(state.blocks).toMatchObject([
      {
        kind: 'tool',
        title: 'agent: 查询阿里云官网信息',
        status: 'failed',
      },
    ]);
  });

  it('uses the tool name when replay starts with a tool update', () => {
    const events = normalizeDaemonEvent({
      v: 1,
      type: 'session_update',
      data: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'agent-1',
        status: 'in_progress',
        _meta: { toolName: 'agent' },
      },
    });

    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState(),
      events,
    );

    expect(state.blocks).toMatchObject([
      { kind: 'tool', title: 'agent', status: 'in_progress' },
    ]);
  });

  it('normalizes an in_progress frame that carries a kind (the drop is scoped to kind-less heartbeats)', () => {
    // The `kind === undefined` condition is load-bearing: an in_progress
    // frame WITH a kind is not a bare heartbeat and must pass through to a
    // tool.update, even if it also carries shellProgress.
    const events = normalizeDaemonEvent({
      id: 1,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'call-1',
          status: 'in_progress',
          kind: 'execute',
          _meta: {
            toolName: 'run_shell_command',
            shellProgress: { type: 'shell_progress', elapsedMs: 10_000 },
          },
        },
      },
    });
    expect(events).toMatchObject([
      { type: 'tool.update', toolCallId: 'call-1', status: 'in_progress' },
    ]);
  });

  it('stores input annotations on locally appended user messages', () => {
    const store = createDaemonTranscriptStore();
    const inputAnnotations = [
      {
        type: 'reference' as const,
        start: 6,
        end: 13,
        text: '@file/a',
        reference: {
          id: 'file:@file/a',
          kind: 'file',
          value: 'file/a',
          serialized: '@file/a',
        },
      },
    ];

    store.appendLocalUserMessage('hello @file/a', undefined, {
      inputAnnotations,
    });

    expect(store.getSnapshot().blocks[0]).toMatchObject({
      kind: 'user',
      meta: { inputAnnotations },
    });
  });

  it('stores text file attachment metadata on local user messages', () => {
    const store = createDaemonTranscriptStore();

    store.appendLocalUserMessage('check this', undefined, undefined, [
      { name: 'app.log', mimeType: 'text/plain' },
    ]);

    expect(store.getSnapshot().blocks[0]).toMatchObject({
      kind: 'user',
      text: 'check this',
      files: [{ name: 'app.log', mimeType: 'text/plain' }],
    });
  });

  it('stores input annotations from replayed user message chunks', () => {
    const inputAnnotations = [
      {
        type: 'reference' as const,
        start: 0,
        end: 7,
        text: '@file/a',
        reference: {
          id: 'file:@file/a',
          kind: 'file',
          value: 'file/a',
          serialized: '@file/a',
        },
      },
    ];
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      normalizeDaemonEvent({
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 's1',
          update: {
            sessionUpdate: 'user_message_chunk',
            content: { type: 'text', text: '@file/a' },
            _meta: { inputAnnotations },
          },
        },
      }),
      { now: 2 },
    );

    expect(state.blocks[0]).toMatchObject({
      kind: 'user',
      meta: { inputAnnotations },
    });
  });

  it('separates sender metadata from the SDK reference annotations', () => {
    const reference = {
      type: 'reference',
      start: 0,
      end: 7,
      text: '@file/a',
      reference: { id: 'file:@file/a' },
    };
    const source = {
      type: 'source',
      sessionId: 'caller',
      workspaceCwd: '/work/a',
      title: 'Caller',
    };
    const events = normalizeDaemonEvent({
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'user_message_chunk',
          content: { type: 'text', text: '@file/a' },
          _meta: {
            inputAnnotations: [
              { type: 'source', sessionId: 3 },
              reference,
              source,
            ],
          },
        },
      },
    });

    const [message] = events;
    if (message?.type !== 'user.text.delta')
      throw new Error('Missing user message');
    expect(
      message.meta?.inputAnnotations?.map((item) => item.reference.id),
    ).toEqual(['file:@file/a']);
    expect(message.meta?.sourceAnnotation).toEqual(source);
    expect(
      reduceDaemonTranscriptEvents(createDaemonTranscriptState(), events)
        .blocks[0],
    ).toMatchObject({
      meta: { inputAnnotations: [reference], sourceAnnotation: source },
    });
  });

  it('carries a known sender origin and drops an unknown one', () => {
    const withOrigin = normalizeDaemonEvent({
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'user_message_chunk',
          content: { type: 'text', text: 'go' },
          _meta: {
            inputAnnotations: [
              {
                type: 'source',
                sessionId: 'caller',
                workspaceCwd: '/work/a',
                origin: 'user',
              },
            ],
          },
        },
      },
    });
    const [message] = withOrigin;
    if (message?.type !== 'user.text.delta')
      throw new Error('Missing user message');
    expect(message.meta?.sourceAnnotation).toMatchObject({ origin: 'user' });

    const unknownOrigin = normalizeDaemonEvent({
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'user_message_chunk',
          content: { type: 'text', text: 'go' },
          _meta: {
            inputAnnotations: [
              {
                type: 'source',
                sessionId: 'caller',
                workspaceCwd: '/work/a',
                origin: 'robot',
              },
            ],
          },
        },
      },
    });
    const [unknown] = unknownOrigin;
    if (unknown?.type !== 'user.text.delta')
      throw new Error('Missing user message');
    expect(unknown.meta?.sourceAnnotation).not.toHaveProperty('origin');
  });

  it('excludes outgoing send records from rewindable user turns', () => {
    const state = reduceDaemonTranscriptEvents(createDaemonTranscriptState(), [
      { type: 'user.text.delta', text: 'A prompt', promptId: 'real-prompt' },
      {
        type: 'user.text.delta',
        text: 'An outgoing message',
        segmentId: 'mention:outgoing',
        meta: {
          source: 'agent_mention',
          qwenDiscreteMessage: true,
          qwenAgentMessage: {
            kind: 'agent_mention',
            sentTo: { sessionId: 'target', workspaceCwd: '/work/b' },
          },
        },
      },
    ]);

    expect(state.blocks).toHaveLength(2);
    expect(state.blocks.filter(isDaemonRewindUserBlock)).toMatchObject([
      { kind: 'user', promptId: 'real-prompt' },
    ]);
  });

  it('preserves assistant message metadata on transcript blocks', () => {
    const events = normalizeDaemonEvent({
      id: 10,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Background agent "x" completed.' },
          _meta: {
            source: 'background_notification',
            qwenDiscreteMessage: true,
            backgroundTask: { taskId: 'task-1', status: 'completed' },
          },
        },
      },
    });

    expect(events[0]).toMatchObject({
      type: 'assistant.text.delta',
      meta: {
        source: 'background_notification',
        qwenDiscreteMessage: true,
        backgroundTask: { taskId: 'task-1', status: 'completed' },
      },
    });

    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      events,
      { now: 2 },
    );
    expect(state.blocks[0]).toMatchObject({
      kind: 'assistant',
      meta: {
        source: 'background_notification',
        qwenDiscreteMessage: true,
        backgroundTask: { taskId: 'task-1', status: 'completed' },
      },
    });
  });

  it('keeps discrete thought messages separate with their metadata', () => {
    const makeThought = (id: number, text: string, taskId: string) =>
      normalizeDaemonEvent({
        id,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'agent_thought_chunk',
            content: { type: 'text', text },
            _meta: {
              qwenDiscreteMessage: true,
              backgroundTask: { taskId },
            },
          },
        },
      });

    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      [
        ...makeThought(11, 'first thought', 'task-a'),
        ...makeThought(12, 'second thought', 'task-b'),
      ],
      { now: 2 },
    );

    expect(state.blocks).toMatchObject([
      {
        kind: 'thought',
        text: 'first thought',
        meta: {
          qwenDiscreteMessage: true,
          backgroundTask: { taskId: 'task-a' },
        },
      },
      {
        kind: 'thought',
        text: 'second thought',
        meta: {
          qwenDiscreteMessage: true,
          backgroundTask: { taskId: 'task-b' },
        },
      },
    ]);
  });

  it('keeps discrete assistant messages separate from normal text blocks', () => {
    const normalBefore = normalizeDaemonEvent({
      id: 11,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: '前面的正常回复。' },
        },
      },
    });
    const notification = normalizeDaemonEvent({
      id: 12,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Background agent "x" completed.' },
          _meta: {
            source: 'background_notification',
            qwenDiscreteMessage: true,
            backgroundTask: { taskId: 'task-1', status: 'completed' },
          },
        },
      },
    });
    const normalAfter = normalizeDaemonEvent({
      id: 13,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: '后面的正常回复。' },
        },
      },
    });

    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      [...normalBefore, ...notification, ...normalAfter],
      { now: 2 },
    );

    expect(state.blocks).toMatchObject([
      { kind: 'assistant', text: '前面的正常回复。' },
      {
        kind: 'assistant',
        text: 'Background agent "x" completed.',
        meta: { qwenDiscreteMessage: true },
      },
      { kind: 'assistant', text: '后面的正常回复。' },
    ]);
  });

  it('passes the agent-stamped plan stats snapshot through to rawOutput', () => {
    const events = normalizeDaemonEvent({
      id: 5,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'plan',
          entries: [
            {
              content: 'Task',
              status: 'completed',
              priority: 'medium',
              _meta: {
                qwenTodo: { id: 'task', blockedBy: ['prepare'] },
              },
            },
          ],
          _meta: {
            qwenSessionWorkflow: true,
            qwenTodoPlan: { id: 'plan-1' },
            qwenTranscript: { planToolCallId: 'call-1' },
            stats: {
              promptTokens: 100,
              cachedTokens: 10,
              candidateTokens: 20,
              apiTimeMs: 500,
            },
          },
        },
      },
    });

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: 'tool.update',
      toolName: 'todo_write',
      rawOutput: {
        entries: [
          {
            content: 'Task',
            status: 'completed',
            priority: 'medium',
            _meta: { qwenTodo: { id: 'task', blockedBy: ['prepare'] } },
          },
        ],
        plan: { id: 'plan-1', sourceCallId: 'call-1' },
        sessionWorkflow: true,
        stats: {
          promptTokens: 100,
          cachedTokens: 10,
          candidateTokens: 20,
          apiTimeMs: 500,
        },
      },
    });
  });

  it('omits stats from a plan rawOutput when the update carries none', () => {
    const events = normalizeDaemonEvent({
      id: 6,
      v: 1,
      type: 'session_update',
      data: { update: { sessionUpdate: 'plan', entries: [] } },
    });

    const rawOutput = (events[0] as { rawOutput: Record<string, unknown> })
      .rawOutput;
    expect(rawOutput).toEqual({ entries: [] });
  });

  it('keeps optimistic local user blocks before daemon replies when sorting', () => {
    let state = createDaemonTranscriptState({ now: 1 });
    state = appendLocalUserTranscriptMessage(state, 'hello', { now: 10 });
    state = reduceDaemonTranscriptEvents(
      state,
      [
        {
          type: 'assistant.text.delta',
          text: 'hi',
          eventId: 7,
          serverTimestamp: 11,
        },
      ],
      { now: 11 },
    );

    expect(selectTranscriptBlocksOrderedByEventId(state)).toMatchObject([
      { kind: 'user', text: 'hello' },
      { kind: 'assistant', text: 'hi' },
    ]);
  });

  it('marks assistant streaming complete only on explicit done events', () => {
    const events = normalizeDaemonEvent({
      id: 2,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'done' },
          _meta: { usage: { outputTokens: 1 } },
        },
      },
    });

    expect(events).toMatchObject([
      { type: 'assistant.text.delta' },
      { type: 'assistant.usage', usage: { inputTokens: 0, outputTokens: 1 } },
    ]);

    let state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      events,
      { now: 2 },
    );

    expect(state.activeAssistantBlockId).toBe('assistant-1');
    expect(state.blocks).toMatchObject([
      { kind: 'assistant', text: 'done', streaming: true },
    ]);

    state = reduceDaemonTranscriptEvents(
      state,
      [{ type: 'assistant.done', reason: 'stop' }],
      { now: 3 },
    );

    expect(state.activeAssistantBlockId).toBeUndefined();
    expect(state.blocks).toMatchObject([
      { kind: 'assistant', text: 'done', streaming: false },
    ]);
  });

  it('emits assistant.usage from an empty-text usage chunk (no text delta)', () => {
    const events = normalizeDaemonEvent({
      id: 9,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: '' },
          _meta: { usage: { inputTokens: 30, outputTokens: 12 } },
        },
      },
    });

    // The blank text would otherwise be dropped; the usage must still survive.
    expect(events).toMatchObject([
      { type: 'assistant.usage', usage: { inputTokens: 30, outputTokens: 12 } },
    ]);
  });

  it('emits no usage event when the chunk carries no _meta.usage', () => {
    const events = normalizeDaemonEvent({
      id: 9,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'hello' },
        },
      },
    });

    expect(events).toMatchObject([{ type: 'assistant.text.delta' }]);
    expect(events).toHaveLength(1);
  });

  it('folds per-round usage onto the active assistant block, accumulating', () => {
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      [
        { type: 'assistant.text.delta', text: 'answer' },
        {
          type: 'assistant.usage',
          usage: { inputTokens: 100, outputTokens: 20 },
        },
        { type: 'assistant.usage', usage: { inputTokens: 5, outputTokens: 3 } },
      ],
      { now: 2 },
    );

    expect(state.blocks).toMatchObject([
      {
        kind: 'assistant',
        text: 'answer',
        usage: { inputTokens: 105, outputTokens: 23 },
      },
    ]);
  });

  it('keeps usage emitted after a tool update in the current turn', () => {
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      [
        { type: 'user.text.delta', text: 'question' },
        { type: 'assistant.text.delta', text: 'checking' },
        {
          type: 'tool.update',
          toolCallId: 'tool-1',
          status: 'running',
        },
        {
          type: 'assistant.usage',
          usage: { inputTokens: 100, outputTokens: 20, cachedTokens: 80 },
        },
      ],
      { now: 2 },
    );

    expect(state.blocks[1]).toMatchObject({
      kind: 'assistant',
      text: 'checking',
      usage: { inputTokens: 100, outputTokens: 20, cachedTokens: 80 },
    });

    const nextTurn = reduceDaemonTranscriptEvents(
      state,
      [
        { type: 'user.text.delta', text: 'next question' },
        {
          type: 'assistant.usage',
          usage: { inputTokens: 5, outputTokens: 1 },
        },
      ],
      { now: 3 },
    );
    expect(nextTurn.blocks[1]).toMatchObject({
      usage: { inputTokens: 100, outputTokens: 20, cachedTokens: 80 },
    });
  });

  it('does not fall back sub-agent usage into the parent assistant block', () => {
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1, retainSubagentBlocks: true }),
      [
        { type: 'user.text.delta', text: 'question' },
        { type: 'assistant.text.delta', text: 'delegating' },
        {
          type: 'tool.update',
          toolCallId: 'sub-1',
          status: 'running',
        },
        {
          type: 'assistant.text.delta',
          text: 'child answer',
          parentToolCallId: 'sub-1',
        },
        {
          type: 'assistant.usage',
          usage: { inputTokens: 5000, outputTokens: 800 },
          parentToolCallId: 'sub-1',
        },
      ],
      { now: 2 },
    );

    expect(state.blocks[1]).not.toHaveProperty('usage');
    expect(state.blocks[3]).not.toHaveProperty('usage');
  });

  it.each([
    [undefined, true],
    [undefined, false],
    ['sub-1', true],
    ['sub-1', false],
  ] as const)(
    'deduplicates persisted sub-agent usage (parent=%s, retain=%s)',
    (parentToolCallId, retainSubagentBlocks) => {
      const state = reduceDaemonTranscriptEvents(
        createDaemonTranscriptState({ now: 1, retainSubagentBlocks }),
        [
          { type: 'user.text.delta', text: 'question' },
          { type: 'assistant.text.delta', text: 'delegating' },
          {
            type: 'tool.update',
            toolCallId: 'sub-1',
            status: 'completed',
            sourceRecordIds: ['subagent-result'],
            rawOutput: {
              executionSummary: {
                inputTokens: 5000,
                outputTokens: 800,
                cachedTokens: 4500,
              },
            },
          },
          {
            type: 'assistant.usage',
            ...(parentToolCallId ? { parentToolCallId } : {}),
            usage: {
              inputTokens: 5000,
              outputTokens: 800,
              cachedTokens: 4500,
            },
            sourceRecordIds: ['subagent-result'],
          },
        ],
        { now: 2 },
      );

      expect(state.blocks[1]).not.toHaveProperty('usage');
      expect(state.blocks[2]).toHaveProperty('rawOutput.executionSummary', {
        inputTokens: 5000,
        outputTokens: 800,
        cachedTokens: 4500,
      });
    },
  );

  it('keeps sub-agent usage in the parent turn total by default', () => {
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      [
        { type: 'assistant.text.delta', text: 'answer' },
        // The parent's own round.
        {
          type: 'assistant.usage',
          usage: { inputTokens: 100, outputTokens: 20 },
        },
        {
          type: 'assistant.text.delta',
          text: 'sub-agent answer',
          parentToolCallId: 'sub-1',
        },
        {
          type: 'assistant.usage',
          usage: { inputTokens: 5000, outputTokens: 800 },
          parentToolCallId: 'sub-1',
        },
      ],
      { now: 2 },
    );

    expect(state.blocks).toMatchObject([
      {
        kind: 'assistant',
        text: 'answer',
        usage: { inputTokens: 5100, outputTokens: 820 },
      },
      {
        kind: 'assistant',
        text: 'sub-agent answer',
        parentToolCallId: 'sub-1',
      },
    ]);
  });

  it('carries and accumulates cached-read tokens', () => {
    const events = normalizeDaemonEvent({
      id: 11,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: '' },
          _meta: {
            usage: { inputTokens: 30, outputTokens: 12, cachedReadTokens: 24 },
          },
        },
      },
    });
    expect(events).toMatchObject([
      {
        type: 'assistant.usage',
        usage: { inputTokens: 30, outputTokens: 12, cachedTokens: 24 },
      },
    ]);

    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      [
        { type: 'assistant.text.delta', text: 'a' },
        {
          type: 'assistant.usage',
          usage: { inputTokens: 30, outputTokens: 12, cachedTokens: 24 },
        },
        {
          type: 'assistant.usage',
          usage: { inputTokens: 10, outputTokens: 3, cachedTokens: 8 },
        },
      ],
      { now: 2 },
    );
    expect(state.blocks[0]).toMatchObject({
      usage: { inputTokens: 40, outputTokens: 15, cachedTokens: 32 },
    });
  });

  it('drops usage with no active assistant block rather than minting one', () => {
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      [{ type: 'assistant.usage', usage: { inputTokens: 9, outputTokens: 9 } }],
      { now: 2 },
    );

    expect(state.blocks).toHaveLength(0);
  });

  it('finalizes scalar thought blocks when the assistant turn finishes', () => {
    const streaming = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 100 }),
      [{ type: 'thought.text.delta', text: 'thinking' }],
      { now: 100 },
    );

    expect(streaming.blocks).toMatchObject([
      { kind: 'thought', text: 'thinking', streaming: true },
    ]);

    const finished = reduceDaemonTranscriptEvents(
      streaming,
      [{ type: 'assistant.done', reason: 'end_turn' }],
      { now: 200 },
    );

    expect(finished.blocks).toMatchObject([
      {
        kind: 'thought',
        text: 'thinking',
        streaming: false,
        updatedAt: 200,
      },
    ]);
    expect(finished.activeThoughtBlockId).toBeUndefined();
  });

  it('surfaces missing toolCallId as a recoverable error', () => {
    const events = normalizeDaemonEvent({
      id: 21,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'tool_call_update',
          title: 'Run command',
          status: 'running',
          rawInput: { command: 'npm test' },
        },
      },
    });

    expect(events).toMatchObject([
      {
        type: 'error',
        recoverable: true,
        text: expect.stringContaining('missing toolCallId') as string,
      },
    ]);
  });

  it('surfaces session_closed as a visible terminal status', () => {
    const events = normalizeDaemonEvent({
      id: 23,
      v: 1,
      type: 'session_closed',
      data: { reason: 'idle_timeout' },
    });

    expect(events).toMatchObject([
      {
        type: 'status',
        text: 'Session closed after idle timeout',
      },
    ]);
  });

  it('suppresses only matching own user echoes', () => {
    const event = {
      id: 22,
      v: 1,
      type: 'session_update',
      originatorClientId: 'client-a',
      data: {
        update: {
          sessionUpdate: 'user_message_chunk',
          content: { type: 'text', text: 'hello' },
        },
      },
    } as const;

    expect(
      normalizeDaemonEvent(event, {
        clientId: 'client-a',
        suppressOwnUserEcho: true,
      }),
    ).toEqual([]);
    expect(
      normalizeDaemonEvent(event, {
        clientId: 'client-b',
        suppressOwnUserEcho: true,
      }),
    ).toMatchObject([{ type: 'user.text.delta', text: 'hello' }]);
    expect(
      normalizeDaemonEvent(event, {
        clientId: 'client-a',
        suppressOwnUserEcho: false,
      }),
    ).toMatchObject([{ type: 'user.text.delta', text: 'hello' }]);
  });

  it('preserves user message metadata on transcript blocks', () => {
    const events = normalizeDaemonEvent({
      id: 23,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'user_message_chunk',
          content: { type: 'text', text: 'scheduled prompt' },
          _meta: { source: 'cron' },
        },
      },
    } as const);

    expect(events).toMatchObject([
      {
        type: 'user.text.delta',
        text: 'scheduled prompt',
        meta: { source: 'cron' },
      },
    ]);

    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      events,
    );
    expect(state.blocks[0]).toMatchObject({
      kind: 'user',
      text: 'scheduled prompt',
      meta: { source: 'cron' },
    });
  });

  it('carries user shell command metadata into user shell transcript blocks', () => {
    let state = createDaemonTranscriptState({ now: 1 });
    const commandEvents = normalizeDaemonEvent({
      id: 25,
      v: 1,
      type: 'user_shell_command',
      data: {
        sessionId: 'session-1',
        command: 'ls',
        cwd: '/workspace/project',
      },
    });
    const outputEvents = normalizeDaemonEvent({
      id: 26,
      v: 1,
      type: 'session_update',
      data: {
        sessionId: 'session-1',
        update: {
          sessionUpdate: 'shell_output',
          output: 'README.md\n',
          _meta: { source: 'user-shell' },
        },
      },
    });

    expect(commandEvents).toMatchObject([
      {
        type: 'user.shell.command',
        command: 'ls',
        cwd: '/workspace/project',
      },
      { type: 'user.text.delta', text: '$ ls' },
    ]);
    expect(outputEvents).toMatchObject([
      { type: 'user.shell.output', text: 'README.md\n' },
    ]);

    state = reduceDaemonTranscriptEvents(
      state,
      [...commandEvents, ...outputEvents],
      { now: 2 },
    );

    expect(state.blocks).toMatchObject([
      { kind: 'user', text: '$ ls' },
      {
        kind: 'user_shell',
        text: 'README.md\n',
        command: 'ls',
        cwd: '/workspace/project',
      },
    ]);
  });

  it('optionally carries raw daemon events for diagnostics', () => {
    const event = {
      id: 24,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'hello' },
          rawInput: {
            apiKey: 'raw-event-secret',
          },
        },
      },
    } as const;

    const [withoutRaw] = normalizeDaemonEvent(event);
    expect(withoutRaw).toMatchObject({ type: 'assistant.text.delta' });
    expect(withoutRaw).not.toHaveProperty('rawEvent');
    const [withRaw] = normalizeDaemonEvent(event, { includeRawEvent: true });
    expect(withRaw).toMatchObject({
      type: 'assistant.text.delta',
      rawEvent: {
        ...event,
        data: {
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'hello' },
            rawInput: {
              apiKey: '[redacted]',
            },
          },
        },
      },
    });
    expect(JSON.stringify(withRaw)).not.toContain('raw-event-secret');
  });

  it('projects AskUserQuestion into a semantic tool preview', () => {
    const events = normalizeDaemonEvent({
      id: 3,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'ask-1',
          name: 'AskUserQuestion',
          title: 'Ask user 1 question',
          status: 'completed',
          rawInput: {
            questions: [
              {
                header: '城市',
                question: '你想查询哪个城市的天气？',
                options: [
                  { label: '北京', description: '查询北京今日天气' },
                  { label: '上海', description: '查询上海今日天气' },
                ],
              },
            ],
          },
        },
      },
    });
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 10 }),
      events,
      { now: 10 },
    );

    expect(state.blocks).toMatchObject([
      {
        kind: 'tool',
        toolCallId: 'ask-1',
        preview: {
          kind: 'ask_user_question',
          questions: [
            {
              header: '城市',
              question: '你想查询哪个城市的天气？',
              options: [
                { label: '北京', description: '查询北京今日天气' },
                { label: '上海', description: '查询上海今日天气' },
              ],
            },
          ],
        },
      },
    ]);
  });

  it('preserves option.recommended in ask_user_question previews and renders it cleanly in markdown', async () => {
    const events = normalizeDaemonEvent({
      id: 4,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'ask-rec-1',
          name: 'AskUserQuestion',
          title: 'Choose database',
          status: 'completed',
          rawInput: {
            questions: [
              {
                header: 'DB',
                question: 'Which DB?',
                options: [
                  {
                    label: 'PostgreSQL',
                    description: 'Relational',
                    recommended: true,
                  },
                  {
                    label: 'MySQL (Recommended) ',
                    description: 'Legacy suffix',
                    recommended: true,
                  },
                  {
                    label: '(Recommended)',
                    description: 'Marker only',
                    recommended: true,
                  },
                  {
                    label: 'SQLite',
                    description: 'Embedded',
                    recommended: false,
                  },
                ],
              },
            ],
          },
        },
      },
    });

    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 10 }),
      events,
      { now: 10 },
    );
    const block = state.blocks[0];
    expect(block?.kind).toBe('tool');
    if (block?.kind === 'tool') {
      expect(block.preview).toMatchObject({
        kind: 'ask_user_question',
        questions: [
          {
            options: [
              {
                label: 'PostgreSQL',
                description: 'Relational',
                recommended: true,
              },
              {
                label: 'MySQL (Recommended) ',
                description: 'Legacy suffix',
                recommended: true,
              },
              {
                label: '(Recommended)',
                description: 'Marker only',
                recommended: true,
              },
              { label: 'SQLite', description: 'Embedded' },
            ],
          },
        ],
      });
      // A subset matcher cannot see `recommended: false`; assert key absence.
      const previewOptions =
        block.preview.kind === 'ask_user_question'
          ? block.preview.questions[0]?.options
          : undefined;
      expect(previewOptions?.[3]).not.toHaveProperty('recommended');
      const { daemonToolPreviewToMarkdown } = await import(
        '../../src/daemon/ui/render.js'
      );
      const md = daemonToolPreviewToMarkdown(block.preview);
      expect(md).toContain('- PostgreSQL \\(Recommended\\) - Relational');
      expect(md).toContain('- MySQL \\(Recommended\\) - Legacy suffix');
      expect(md).toContain('- \\(Recommended\\) - Marker only');
      expect(md).not.toContain('Recommended\\) \\(Recommended');
      expect(md).toContain('- SQLite - Embedded');
      expect(md).not.toContain('SQLite \\(Recommended\\)');
    }
  });

  it('tracks pending and resolved permissions', () => {
    let state = createDaemonTranscriptState({ now: 1 });
    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 4,
        v: 1,
        type: 'permission_request',
        data: {
          requestId: 'perm-1',
          sessionId: 'session-1',
          toolCall: {
            toolCallId: 'call-1',
            name: 'Bash',
            kind: 'execute',
            command: 'npm test',
            _meta: { toolName: 'run_shell_command' },
          },
          options: [{ optionId: 'allow', label: 'Allow', raw: null }],
        },
      }),
      { now: 2 },
    );

    expect(selectPendingPermissionBlocks(state)).toHaveLength(1);

    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 5,
        v: 1,
        type: 'permission_resolved',
        data: {
          requestId: 'perm-1',
          outcome: { outcome: 'selected', optionId: 'allow' },
        },
      }),
      { now: 3 },
    );

    expect(selectPendingPermissionBlocks(state)).toHaveLength(0);
    expect(state.blocks).toMatchObject([
      {
        kind: 'permission',
        requestId: 'perm-1',
        toolCallId: 'call-1',
        toolName: 'run_shell_command',
        toolKind: 'execute',
        resolved: 'selected:allow',
      },
    ]);
  });

  it('uses the permission tool name as a safe identity fallback', () => {
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      normalizeDaemonEvent({
        v: 1,
        type: 'permission_request',
        data: {
          requestId: 'perm-name',
          toolCall: { name: 'Bash' },
          options: [],
        },
      }),
      { now: 2 },
    );

    expect(state.blocks).toMatchObject([
      { kind: 'permission', requestId: 'perm-name', toolName: 'Bash' },
    ]);
  });

  it('upserts tool blocks and trims stale indexes', () => {
    let state = createDaemonTranscriptState({ maxBlocks: 1, now: 1 });

    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 6,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'tool-1',
            title: 'Run command',
            status: 'running',
            rawInput: { command: 'npm test' },
          },
        },
      }),
      { now: 2 },
    );

    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 7,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'tool-1',
            title: 'Run command',
            status: 'completed',
            rawOutput: 'ok',
          },
        },
      }),
      { now: 3 },
    );

    expect(state.blocks).toMatchObject([
      {
        kind: 'tool',
        toolCallId: 'tool-1',
        status: 'completed',
        rawOutput: 'ok',
      },
    ]);
    expect(state.blocks[0]?.id).toBe('tool-1');
    expect(state.blockIndexById).toEqual({ 'tool-1': 0 });

    state = reduceDaemonTranscriptEvents(
      state,
      [{ type: 'status', text: 'trim tool' }],
      { now: 4 },
    );

    expect(state.blocks).toMatchObject([{ kind: 'status', text: 'trim tool' }]);
    expect(state.blockIndexById).toEqual({ 'status-2': 0 });
    expect(state.toolBlockByCallId['tool-1']).toBeDefined();

    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 8,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'tool-1',
            rawOutput: 'late',
          },
        },
      }),
      { now: 5 },
    );

    expect(state.blocks).toMatchObject([
      {
        kind: 'error',
        text: 'Tool tool-1 output trimmed (max blocks reached)',
        eventId: 8,
      },
    ]);
    expect(state.trimmedToolNotificationByCallId['tool-1']).toBe(true);

    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 9,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'tool-1',
            status: 'completed',
            rawOutput: 'late again',
          },
        },
      }),
      { now: 6 },
    );

    expect(state.blocks).toHaveLength(1);
    expect(state.blocks).toMatchObject([
      {
        kind: 'error',
        text: 'Tool tool-1 output trimmed (max blocks reached)',
        eventId: 8,
      },
    ]);
  });

  it('stamps background tools on create and existing-block update paths', () => {
    let state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      [
        {
          type: 'tool.update',
          toolCallId: 'background-create',
          status: 'completed',
          rawOutput: { status: 'background' },
        },
        {
          type: 'tool.update',
          toolCallId: 'background-update',
          status: 'in_progress',
          rawOutput: { status: 'running' },
        },
      ],
      { now: 2 },
    );
    state = reduceDaemonTranscriptEvents(
      state,
      [
        {
          type: 'tool.update',
          toolCallId: 'background-update',
          status: 'completed',
          rawOutput: { status: 'background' },
        },
      ],
      { now: 3 },
    );

    expect(state.blocks).toMatchObject([
      { kind: 'tool', toolCallId: 'background-create', background: true },
      { kind: 'tool', toolCallId: 'background-update', background: true },
    ]);
  });

  it('bounds trimmed tool indexes while keeping recent trimmed diagnostics', () => {
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ maxBlocks: 2, now: 1 }),
      Array.from({ length: 8 }, (_, index) => ({
        type: 'tool.update' as const,
        toolCallId: `tool-${index}`,
        title: `Tool ${index}`,
        status: 'running',
      })),
      { now: 2 },
    );

    const trimmedToolCallIds = Object.entries(state.toolBlockByCallId)
      .filter(([, blockId]) => blockId === '__trimmed_tool_block__')
      .map(([toolCallId]) => toolCallId);
    expect(trimmedToolCallIds).toHaveLength(2);
    expect(Object.keys(state.toolBlockByCallId)).toHaveLength(4);
  });

  it('evicts oldest blocks to stay under the retention byte budget', () => {
    // The block-count window is not a memory ceiling: blocks carry raw tool
    // payloads. With a generous block window but a tight byte budget, heavy
    // blocks must still be evicted oldest-first.
    const large = 'x'.repeat(20_000);
    let state = createDaemonTranscriptState({
      maxBlocks: 100,
      maxRetainedBytes: 90_000,
      now: 1,
    });
    for (let index = 0; index < 4; index += 1) {
      state = reduceDaemonTranscriptEvents(
        state,
        [
          {
            type: 'tool.update',
            toolCallId: `tool-${index}`,
            title: `Tool ${index}`,
            status: 'completed',
            rawOutput: large,
          },
        ],
        { now: index + 2 },
      );
    }

    expect(state.blocks.length).toBeGreaterThan(0);
    expect(state.blocks.length).toBeLessThan(4);
    expect(state.retainedBytes).toBeLessThanOrEqual(90_000);
    // Most recent blocks survive eviction.
    const keptToolCallIds = state.blocks.map(
      (block) => (block as { toolCallId?: string }).toolCallId,
    );
    expect(keptToolCallIds).toContain('tool-3');
    expect(keptToolCallIds).not.toContain('tool-0');
    // The running estimate matches the blocks actually retained.
    const expected = state.blocks.reduce(
      (total, block) => total + estimateDaemonTranscriptBlockBytes(block),
      0,
    );
    expect(state.retainedBytes).toBe(expected);
  });

  it('backs the record-boundary snap off the floor instead of cutting mid-record (R12-21)', () => {
    // One persisted record can fan out into several blocks. When byte pressure
    // evicts down to the last block, the forward snap's at-least-one-block
    // floor stops it from advancing — even when the evicted penultimate block
    // shares the record with the survivor, which would ship a mid-record cut.
    // The snap must back off the floor and keep the record whole instead.
    const large = 'x'.repeat(100_000);
    let state = createDaemonTranscriptState({
      maxBlocks: 100,
      // Fits one ~100 KB block but not both, so the byte loop evicts to the
      // floor (one block left) and the snap is pinned there.
      maxRetainedBytes: 150_000,
      now: 1,
    });
    for (const toolCallId of ['tool-a', 'tool-b']) {
      state = reduceDaemonTranscriptEvents(
        state,
        [
          {
            type: 'tool.update',
            toolCallId,
            title: `Tool ${toolCallId}`,
            status: 'completed',
            rawOutput: large,
            sourceRecordIds: ['record-x'],
          },
        ],
        { now: 2 },
      );
    }

    // Both siblings of record-x stay: evicting only tool-a would leave a
    // mid-record cut that exclusive-before pagination can never re-fetch.
    const keptToolCallIds = state.blocks.map(
      (block) => (block as { toolCallId?: string }).toolCallId,
    );
    expect(keptToolCallIds).toEqual(['tool-a', 'tool-b']);
    expect(state.blocks).toHaveLength(2);
    for (const block of state.blocks) {
      expect(block.sourceRecordIds).toContain('record-x');
    }
  });

  it('backs the record-boundary snap off the floor across a 3-block record (R12-21)', () => {
    // A single record fans out into 3+ contiguous blocks; the floor back-off
    // must loop (not stop after one block) or the tail is still cut mid-record.
    const large = 'x'.repeat(100_000);
    let state = createDaemonTranscriptState({
      maxBlocks: 100,
      maxRetainedBytes: 150_000,
      now: 1,
    });
    for (const toolCallId of ['tool-a', 'tool-b', 'tool-c']) {
      state = reduceDaemonTranscriptEvents(
        state,
        [
          {
            type: 'tool.update',
            toolCallId,
            title: `Tool ${toolCallId}`,
            status: 'completed',
            rawOutput: large,
            sourceRecordIds: ['record-x'],
          },
        ],
        { now: 2 },
      );
    }
    // All three record-x siblings stay — the loop re-retains tool-a and tool-b
    // after the byte loop pins the cut to the floor.
    expect(
      state.blocks.map(
        (block) => (block as { toolCallId?: string }).toolCallId,
      ),
    ).toEqual(['tool-a', 'tool-b', 'tool-c']);
  });

  it('counts Blob-backed file payloads against the retention budget', () => {
    // Blob/File payloads live in non-enumerable internal slots, so a plain
    // record walk would only charge the fixed object overhead — an 8 MiB file
    // would count as ~64 bytes and the byte budget would never fire. Charge
    // their real size instead.
    const eightMiB = new Blob([new Uint8Array(8 * 1024 * 1024)]);
    let state = createDaemonTranscriptState({
      maxBlocks: 100,
      maxRetainedBytes: 100_000_000,
      now: 1,
    });
    state = appendLocalUserTranscriptMessage(state, '', {
      files: [
        {
          name: 'big.bin',
          mimeType: 'application/octet-stream',
          data: eightMiB,
        },
      ],
    });
    expect(state.retainedBytes).toBeGreaterThanOrEqual(8 * 1024 * 1024);
  });

  it('evicts Blob-backed file blocks that cross the retention budget', () => {
    const fourMiB = new Blob([new Uint8Array(4 * 1024 * 1024)]);
    let state = createDaemonTranscriptState({
      maxBlocks: 100,
      maxRetainedBytes: 9 * 1024 * 1024,
      now: 1,
    });
    for (let index = 0; index < 4; index += 1) {
      state = appendLocalUserTranscriptMessage(state, `attach ${index}`, {
        files: [
          {
            name: `f${index}.bin`,
            mimeType: 'application/octet-stream',
            data: fourMiB,
          },
        ],
      });
    }
    // 4 × 4 MiB = 16 MiB > 9 MiB budget: the byte trim must fire only because
    // the Blob payloads are counted. Without it, retainedBytes would stay at
    // the fixed record overhead and no block would be evicted.
    expect(state.blocks.length).toBeLessThan(4);
    expect(state.retainedBytes).toBeGreaterThan(4 * 1024 * 1024);
  });

  it('tolerates a degenerate maxBlocks without crashing the trim (R14-1)', () => {
    // maxBlocks is a public option with no validated lower bound. A
    // non-positive value must not evict down to zero blocks — the record snap
    // would then read one past the end of the block array and throw on every
    // dispatch. Keep at least one block instead.
    const store = createDaemonTranscriptStore({ maxBlocks: 0 });
    expect(() =>
      store.dispatch({ type: 'user.text.delta', text: 'survives' }),
    ).not.toThrow();
    expect(store.getSnapshot().blocks).toHaveLength(1);
    // A second dispatch must not throw either (the crash repeated on every
    // dispatch before the floor clamp).
    expect(() =>
      store.dispatch({ type: 'user.text.delta', text: 'still alive' }),
    ).not.toThrow();
    expect(store.getSnapshot().blocks.length).toBeGreaterThanOrEqual(1);

    // A positive fractional maxBlocks must also be integral-ized (R15-1):
    // without the floor, removeCount went fractional and the record snap read a
    // fractional index one past the end, throwing on later dispatches.
    const fractionalStore = createDaemonTranscriptStore({ maxBlocks: 2.5 });
    for (let index = 0; index < 5; index += 1) {
      expect(() =>
        fractionalStore.dispatch({
          type: 'user.text.delta',
          text: `delta ${index}`,
        }),
      ).not.toThrow();
    }
    expect(fractionalStore.getSnapshot().blocks.length).toBeGreaterThanOrEqual(
      1,
    );
  });

  it('keeps the retention estimate current when a tool payload is replaced', () => {
    let state = createDaemonTranscriptState({
      maxBlocks: 10,
      maxRetainedBytes: 10_000_000,
      now: 1,
    });
    state = reduceDaemonTranscriptEvents(
      state,
      [
        {
          type: 'tool.update',
          toolCallId: 'tool-a',
          title: 'Tool',
          status: 'running',
          rawOutput: 'small',
        },
      ],
      { now: 2 },
    );
    const before = state.retainedBytes;
    expect(before).toBeGreaterThan(0);

    state = reduceDaemonTranscriptEvents(
      state,
      [
        {
          type: 'tool.update',
          toolCallId: 'tool-a',
          status: 'completed',
          rawOutput: 'y'.repeat(50_000),
        },
      ],
      { now: 3 },
    );

    expect(state.blocks).toHaveLength(1);
    expect(state.retainedBytes).toBeGreaterThan(before);
    expect(state.retainedBytes).toBe(
      estimateDaemonTranscriptBlockBytes(state.blocks[0]!),
    );
  });

  it('applies the default retention budget when none is configured', () => {
    // The eviction comparison degrades to "never fires" if the creation-time
    // default is dropped, so pin the exact value for callers that rely on it.
    expect(createDaemonTranscriptState().maxRetainedBytes).toBe(
      128 * 1024 * 1024,
    );
    expect(createDaemonTranscriptStore().getSnapshot().maxRetainedBytes).toBe(
      128 * 1024 * 1024,
    );
  });

  it('keeps a configured retention budget across store reset', () => {
    // reset() carries maxBlocks and retainSubagentBlocks forward from the
    // current state; maxRetainedBytes must behave the same or a custom
    // budget silently reverts to the default on every replay/session switch.
    const store = createDaemonTranscriptStore({ maxRetainedBytes: 5_000_000 });
    expect(store.getSnapshot().maxRetainedBytes).toBe(5_000_000);
    store.reset();
    expect(store.getSnapshot().maxRetainedBytes).toBe(5_000_000);
  });

  it('keeps a seeded truncation listener across dispatches and resets', () => {
    // Store consumers (e.g. the session provider reconciling its pagination
    // anchor with eviction) register onTruncation through the seed; the
    // listener must fire on evictions and survive reset(), which replaces
    // the state wholesale.
    const onTruncation = vi.fn();
    const store = createDaemonTranscriptStore({ maxBlocks: 2, onTruncation });
    const toolEvent = (index: number) => ({
      type: 'tool.update' as const,
      toolCallId: `tool-${index}`,
      title: `Tool ${index}`,
      status: 'completed' as const,
      sourceRecordIds: [`record-${index}`],
    });
    store.dispatch([toolEvent(0), toolEvent(1)]);
    expect(onTruncation).not.toHaveBeenCalled();
    store.dispatch(toolEvent(2));
    expect(onTruncation).toHaveBeenCalledTimes(1);
    expect(onTruncation).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'blocks',
        oldestRetainedRecordId: 'record-1',
      }),
    );

    onTruncation.mockClear();
    store.reset({ maxBlocks: 2 });
    store.dispatch([toolEvent(3), toolEvent(4)]);
    expect(onTruncation).not.toHaveBeenCalled();
    store.dispatch(toolEvent(5));
    expect(onTruncation).toHaveBeenCalledTimes(1);
    expect(onTruncation).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'blocks',
        oldestRetainedRecordId: 'record-4',
      }),
    );
  });

  it('counts every image merged into a user block against the retention budget', () => {
    const data = 'I'.repeat(100_000);
    let state = createDaemonTranscriptState({
      maxBlocks: 10,
      maxRetainedBytes: 10_000_000,
      now: 1,
    });
    state = reduceDaemonTranscriptEvents(
      state,
      [
        {
          type: 'user.image.delta',
          data,
          mimeType: 'image/png',
          sourceRecordIds: ['record-1'],
        },
        {
          type: 'user.image.delta',
          data,
          mimeType: 'image/png',
          sourceRecordIds: ['record-1'],
        },
      ],
      { now: 2 },
    );

    expect(state.blocks).toHaveLength(1);
    const block = state.blocks[0]!;
    expect((block as { images?: unknown[] }).images).toHaveLength(2);
    expect(state.retainedBytes).toBe(estimateDaemonTranscriptBlockBytes(block));
  });

  it('releases the retention budget when a rewind drops blocks', () => {
    const large = 'x'.repeat(100_000);
    let state = createDaemonTranscriptState({
      maxBlocks: 100,
      maxRetainedBytes: 1_000_000,
      now: 1,
    });
    state = reduceDaemonTranscriptEvents(
      state,
      [{ type: 'user.text.delta', text: 'turn zero' }],
      { now: 2 },
    );
    for (let index = 0; index < 3; index += 1) {
      state = reduceDaemonTranscriptEvents(
        state,
        [
          {
            type: 'tool.update',
            toolCallId: `tool-${index}`,
            title: `Tool ${index}`,
            status: 'completed',
            rawOutput: large,
          },
        ],
        { now: index + 3 },
      );
    }
    expect(state.blocks).toHaveLength(4);
    expect(state.retainedBytes).toBeGreaterThan(0);

    state = reduceDaemonTranscriptEvents(
      state,
      [{ type: 'session.rewound', promptId: 'prompt-1', targetTurnIndex: 0 }],
      { now: 9 },
    );
    expect(state.blocks).toHaveLength(0);
    expect(state.retainedBytes).toBe(0);

    // Ghost bytes from the dropped blocks must not collapse later growth:
    // with an inflated counter every dispatch looks over budget and evicts
    // the freshly appended blocks down to the last survivor.
    for (let index = 0; index < 3; index += 1) {
      state = reduceDaemonTranscriptEvents(
        state,
        [
          {
            type: 'tool.update',
            toolCallId: `post-${index}`,
            title: `Post ${index}`,
            status: 'completed',
            rawOutput: large,
          },
        ],
        { now: index + 10 },
      );
    }
    expect(
      state.blocks.map(
        (block) => (block as { toolCallId?: string }).toolCallId,
      ),
    ).toEqual(['post-0', 'post-1', 'post-2']);
    const expected = state.blocks.reduce(
      (total, block) => total + estimateDaemonTranscriptBlockBytes(block),
      0,
    );
    expect(state.retainedBytes).toBe(expected);
  });

  it('releases the retention budget when a subagent tool block is discarded', () => {
    let state = createDaemonTranscriptState({
      maxBlocks: 10,
      maxRetainedBytes: 10_000_000,
      retainSubagentBlocks: false,
      now: 1,
    });
    state = reduceDaemonTranscriptEvents(
      state,
      [
        {
          type: 'tool.update',
          toolCallId: 'sub-1',
          title: 'Subagent',
          status: 'running',
          rawOutput: 'y'.repeat(50_000),
        },
      ],
      { now: 2 },
    );
    expect(state.blocks).toHaveLength(1);
    expect(state.retainedBytes).toBeGreaterThan(0);

    state = reduceDaemonTranscriptEvents(
      state,
      [
        {
          type: 'tool.update',
          toolCallId: 'sub-1',
          parentToolCallId: 'parent-1',
          status: 'completed',
        },
      ],
      { now: 3 },
    );
    expect(state.blocks).toHaveLength(0);
    expect(state.retainedBytes).toBe(0);
  });

  it('accounts streamed assistant text against the retention byte budget', () => {
    let state = createDaemonTranscriptState({
      maxBlocks: 100,
      maxRetainedBytes: 250_000,
      now: 1,
    });
    const chunk = 'A'.repeat(25_000);
    for (let blockIndex = 0; blockIndex < 2; blockIndex += 1) {
      for (let chunkIndex = 0; chunkIndex < 4; chunkIndex += 1) {
        state = reduceDaemonTranscriptEvents(
          state,
          [{ type: 'assistant.text.delta', text: chunk }],
          { now: blockIndex * 10 + chunkIndex + 2 },
        );
      }
      state = reduceDaemonTranscriptEvents(
        state,
        [{ type: 'assistant.done', reason: 'end_turn' }],
        { now: blockIndex * 10 + 8 },
      );
    }

    // Each text block caps at 100k chars (~200KB estimated), so the 250KB
    // budget cannot hold both streamed blocks and the older one is evicted.
    expect(state.blocks).toHaveLength(1);
    expect(state.retainedBytes).toBeLessThanOrEqual(250_000);
    const expected = state.blocks.reduce(
      (total, block) => total + estimateDaemonTranscriptBlockBytes(block),
      0,
    );
    expect(state.retainedBytes).toBe(expected);
  });

  it('does not signal truncation when the byte budget cannot evict anything', () => {
    const onTruncation = vi.fn();
    let state = createDaemonTranscriptState({
      maxBlocks: 10,
      maxRetainedBytes: 100,
      now: 1,
      onTruncation,
    });
    // A single block whose estimate exceeds the budget can never be evicted
    // (the last block always survives).
    state = reduceDaemonTranscriptEvents(
      state,
      [{ type: 'status', text: 'x'.repeat(100) }],
      { now: 2 },
    );
    expect(state.blocks).toHaveLength(1);
    onTruncation.mockClear();
    const blocksBefore = state.blocks;

    state = reduceDaemonTranscriptEvents(
      state,
      [{ type: 'session.metadata.changed', sessionId: 'session-1' }],
      { now: 3 },
    );

    expect(onTruncation).not.toHaveBeenCalled();
    expect(state.blocks).toBe(blocksBefore);
  });

  it('keeps active assistant text open when reporting trimmed tool updates', () => {
    let state = createDaemonTranscriptState({ maxBlocks: 2, now: 1 });

    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 10,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'tool-stream',
            title: 'Run command',
            status: 'running',
          },
        },
      }),
      { now: 2 },
    );
    state = reduceDaemonTranscriptEvents(
      state,
      [
        { type: 'status', text: 'first trim filler' },
        { type: 'status', text: 'second trim filler' },
      ],
      { now: 3 },
    );
    state = reduceDaemonTranscriptEvents(
      state,
      [{ type: 'assistant.text.delta', text: 'streaming' }],
      { now: 4 },
    );

    const assistantBlockBeforeLateToolUpdate = state.blocks.find(
      (block) => block.kind === 'assistant',
    );
    expect(assistantBlockBeforeLateToolUpdate).toMatchObject({
      kind: 'assistant',
      streaming: true,
    });
    expect(state.activeAssistantBlockId).toBe(
      assistantBlockBeforeLateToolUpdate?.id,
    );

    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 11,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'tool-stream',
            rawOutput: 'late',
          },
        },
      }),
      { now: 5 },
    );

    const assistantBlockAfterLateToolUpdate = state.blocks.find(
      (block) => block.kind === 'assistant',
    );
    expect(assistantBlockAfterLateToolUpdate).toMatchObject({
      kind: 'assistant',
      text: 'streaming',
      streaming: true,
    });
    expect(state.activeAssistantBlockId).toBe(
      assistantBlockAfterLateToolUpdate?.id,
    );
  });

  it('preserves rich tool preview and status on output-only updates', () => {
    let state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      normalizeDaemonEvent({
        id: 41,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'tool-preserve',
            title: 'Run command',
            status: 'running',
            rawInput: { command: 'npm test' },
          },
        },
      }),
      { now: 2 },
    );

    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 42,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'tool-preserve',
            title: 'Run command',
            rawOutput: 'ok',
          },
        },
      }),
      { now: 3 },
    );

    expect(state.blocks).toMatchObject([
      {
        kind: 'tool',
        status: 'running',
        preview: { kind: 'command', command: 'npm test' },
        rawOutput: 'ok',
      },
    ]);
  });

  it('preserves daemon tool content and locations for web renderers', () => {
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      normalizeDaemonEvent({
        id: 46,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'tool-rich',
            title: 'Read file',
            status: 'completed',
            content: [
              {
                type: 'content',
                content: { type: 'text', text: 'read ok' },
              },
            ],
            locations: [{ path: 'src/index.ts', line: 3 }],
          },
        },
      }),
      { now: 2 },
    );

    expect(state.blocks).toMatchObject([
      {
        kind: 'tool',
        toolCallId: 'tool-rich',
        content: [
          {
            type: 'content',
            content: { type: 'text', text: 'read ok' },
          },
        ],
        locations: [{ path: 'src/index.ts', line: 3 }],
      },
    ]);
  });

  it('caps verbose tool details from raw input and output', () => {
    const [inputEvent] = normalizeDaemonEvent({
      id: 44,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'large-input',
          title: 'Large input',
          rawInput: { text: 'x'.repeat(5000), apiKey: 'input-secret' },
        },
      },
    });
    const [outputEvent] = normalizeDaemonEvent({
      id: 45,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'large-output',
          title: 'Large output',
          rawOutput: { text: 'y'.repeat(5000), token: 'output-secret' },
        },
      },
    });

    expect(inputEvent).toMatchObject({
      type: 'tool.update',
      details: expect.stringContaining('[truncated]') as string,
    });
    expect(outputEvent).toMatchObject({
      type: 'tool.update',
      details: expect.stringContaining('[truncated]') as string,
    });
    expect(
      inputEvent && 'details' in inputEvent ? inputEvent.details?.length : 0,
    ).toBeLessThan(4200);
    expect(
      outputEvent && 'details' in outputEvent ? outputEvent.details?.length : 0,
    ).toBeLessThan(4200);
    expect(
      inputEvent && 'details' in inputEvent ? inputEvent.details : '',
    ).not.toContain('input-secret');
    expect(
      outputEvent && 'details' in outputEvent ? outputEvent.details : '',
    ).not.toContain('output-secret');
  });

  it('marks active assistant block complete when a tool interrupts the stream', () => {
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      [
        { type: 'assistant.text.delta', text: 'Before tool' },
        {
          type: 'tool.update',
          toolCallId: 'tool-after-text',
          title: 'Run command',
          status: 'running',
        },
        { type: 'assistant.done', reason: 'stop' },
      ],
      { now: 2 },
    );

    expect(state.blocks).toMatchObject([
      {
        kind: 'assistant',
        text: 'Before tool',
        streaming: false,
      },
      {
        kind: 'tool',
        toolCallId: 'tool-after-text',
      },
    ]);
    expect(state.activeAssistantBlockId).toBeUndefined();
  });

  it('splits thought blocks across assistant text boundaries', () => {
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      [
        { type: 'thought.text.delta', text: 'first thought' },
        { type: 'assistant.text.delta', text: 'answer' },
        { type: 'thought.text.delta', text: 'second thought' },
      ],
      { now: 2 },
    );

    expect(state.blocks).toMatchObject([
      { kind: 'thought', text: 'first thought' },
      { kind: 'assistant', text: 'answer' },
      { kind: 'thought', text: 'second thought' },
    ]);
  });

  it('caps text transcript blocks to prevent unbounded memory growth', () => {
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      [
        { type: 'assistant.text.delta', text: 'x'.repeat(160_000) },
        { type: 'assistant.text.delta', text: 'y'.repeat(80_000) },
      ],
      { now: 2 },
    );
    const [block] = state.blocks;

    expect(block).toMatchObject({ kind: 'assistant' });
    expect(
      block && 'text' in block ? block.text.length : 0,
    ).toBeLessThanOrEqual(100_000);
    expect(block && 'text' in block ? block.text : '').toContain('[truncated]');
  });

  it('caps shell transcript blocks to prevent unbounded output growth', () => {
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      [
        { type: 'shell.output', text: 'x'.repeat(160_000), stream: 'stdout' },
        { type: 'shell.output', text: 'y'.repeat(80_000), stream: 'stdout' },
      ],
      { now: 2 },
    );
    const [block] = state.blocks;

    expect(block).toMatchObject({ kind: 'shell', stream: 'stdout' });
    expect(
      block && 'text' in block ? block.text.length : 0,
    ).toBeLessThanOrEqual(100_000);
    expect(block && 'text' in block ? block.text : '').toContain('[truncated]');
  });

  it('redacts raw daemon payloads from fallback error text', () => {
    const [event] = normalizeDaemonEvent({
      id: 43,
      v: 1,
      type: 'session_died',
      data: { token: 'secret-token' },
    });

    expect(event).toMatchObject({
      type: 'error',
      recoverable: false,
      text: 'Session died (no details available)',
    });
    expect(event && 'text' in event ? event.text : '').not.toContain(
      'secret-token',
    );
  });

  it('preserves structured model stream interruption turn errors', () => {
    expect(
      normalizeDaemonEvent({
        id: 44,
        v: 1,
        type: 'turn_error',
        data: {
          sessionId: 'session-1',
          message: 'terminated',
          code: '-32603',
          errorKind: 'model_stream_interrupted',
          promptId: 'prompt-1',
        },
      }),
    ).toMatchObject([
      {
        type: 'error',
        source: 'turn_error',
        recoverable: true,
        code: '-32603',
        errorKind: 'model_stream_interrupted',
        promptId: 'prompt-1',
        text: 'terminated',
      },
    ]);
  });

  it('keeps structured model stream interruption on transcript blocks', () => {
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 100 }),
      normalizeDaemonEvent({
        id: 46,
        v: 1,
        type: 'turn_error',
        data: {
          sessionId: 'session-1',
          message: 'terminated',
          code: '-32603',
          errorKind: 'model_stream_interrupted',
          promptId: 'prompt-1',
        },
      }),
      { now: 101 },
    );

    expect(state.blocks).toMatchObject([
      {
        kind: 'error',
        source: 'turn_error',
        text: 'terminated',
        code: '-32603',
        errorKind: 'model_stream_interrupted',
        promptId: 'prompt-1',
      },
    ]);
  });

  it('keeps the loop detector and its reason on loop-detected turn errors', () => {
    const turnError = {
      id: 48,
      v: 1,
      type: 'turn_error',
      data: {
        sessionId: 'session-1',
        message: 'Tool-call loop protection stopped this turn.',
        code: 'LOOP_DETECTED',
        errorKind: 'loop_detected',
        loopType: 'turn_tool_call_cap',
        loopReason: 'explicit_cap',
        toolCallCount: 4,
        toolCallLimit: 3,
        promptId: 'prompt-1',
      },
    } as const;
    const loop = {
      loopType: 'turn_tool_call_cap',
      loopReason: 'explicit_cap',
      toolCallCount: 4,
      toolCallLimit: 3,
    };

    expect(normalizeDaemonEvent(turnError)).toMatchObject([
      { type: 'error', errorKind: 'loop_detected', loop },
    ]);
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 100 }),
      normalizeDaemonEvent(turnError),
      { now: 101 },
    );
    expect(state.blocks).toMatchObject([
      { kind: 'error', errorKind: 'loop_detected', loop },
    ]);
  });

  it('keeps a legacy loop type and drops a malformed call count', () => {
    const [event] = normalizeDaemonEvent({
      id: 49,
      v: 1,
      type: 'turn_error',
      data: {
        sessionId: 'session-1',
        message: 'stopped',
        errorKind: 'loop_detected',
        loopType: 'invalid_tool_params_stagnation',
        toolCallCount: 'many',
      },
    });

    expect(event).toMatchObject({
      loop: { loopType: 'invalid_tool_params_stagnation' },
    });
    expect(
      event && 'loop' in event ? event.loop : undefined,
    ).not.toHaveProperty('toolCallCount');
  });

  it('adds no loop detail to turn errors that name no detector', () => {
    const [event] = normalizeDaemonEvent({
      id: 50,
      v: 1,
      type: 'turn_error',
      data: {
        sessionId: 'session-1',
        message: 'stopped',
        errorKind: 'loop_detected',
      },
    });

    expect(event).not.toHaveProperty('loop');
  });

  it('adds no loop detail to turn errors of another kind', () => {
    const [event] = normalizeDaemonEvent({
      id: 51,
      v: 1,
      type: 'turn_error',
      data: {
        sessionId: 'session-1',
        message: 'stream ended',
        errorKind: 'model_stream_interrupted',
        loopType: 'turn_tool_call_cap',
      },
    });

    expect(event).not.toHaveProperty('loop');
  });

  it('keeps older daemon terminated turn error text unchanged', () => {
    expect(
      normalizeDaemonEvent({
        id: 45,
        v: 1,
        type: 'turn_error',
        data: {
          sessionId: 'session-1',
          message: 'terminated',
        },
      }),
    ).toMatchObject([
      {
        type: 'error',
        source: 'turn_error',
        text: 'terminated',
      },
    ]);
  });

  it('drops unrecognized errorKind from turn error events', () => {
    const [event] = normalizeDaemonEvent({
      id: 47,
      v: 1,
      type: 'turn_error',
      data: {
        sessionId: 'session-1',
        message: 'some error',
        errorKind: 'some_future_kind',
      },
    });

    expect(event).toMatchObject({
      type: 'error',
      source: 'turn_error',
      text: 'some error',
    });
    expect(event).not.toHaveProperty('errorKind');
  });

  it.each(['', 'bailian'])(
    'keeps automatic logout model changes silent (%s)',
    (modelId) => {
      expect(
        normalizeDaemonEvent({
          v: 1,
          type: 'model_switched',
          data: { sessionId: 'session', modelId, subscriptionSignedOut: true },
        }),
      ).toEqual([]);
    },
  );

  it('normalizes daemon lifecycle and control events', () => {
    expect(
      normalizeDaemonEvent({
        id: 51,
        v: 1,
        type: 'model_switched',
        data: { modelId: 'qwen-plus' },
      }),
    ).toMatchObject([{ type: 'model.changed', modelId: 'qwen-plus' }]);
    expect(
      normalizeDaemonEvent({
        id: 52,
        v: 1,
        type: 'model_switch_failed',
        data: { error: 'no model' },
      }),
    ).toMatchObject([{ type: 'error', recoverable: true, text: 'no model' }]);
    expect(
      normalizeDaemonEvent({
        id: 53,
        v: 1,
        type: 'client_evicted',
        data: { reason: 'slow' },
      }),
    ).toMatchObject([{ type: 'error', recoverable: true, text: 'slow' }]);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      expect(
        normalizeDaemonEvent({
          id: 54,
          v: 1,
          type: 'slow_client_warning',
          data: { queueSize: 200, maxQueued: 256 },
        }),
      ).toEqual([]);
      expect(warn).toHaveBeenCalledWith(
        '[daemon-ui] SSE stream is lagging',
        '{\n  "queueSize": 200,\n  "maxQueued": 256\n}',
      );
      warn.mockClear();
      expect(
        normalizeDaemonEvent({
          id: 54,
          v: 1,
          type: 'slow_client_warning',
          data: '\x1b[2J\x1b]52;c;SGVsbG8=\x07queue lag',
        }),
      ).toEqual([]);
      expect(warn).toHaveBeenCalledWith(
        '[daemon-ui] SSE stream is lagging',
        'queue lag',
      );
    } finally {
      warn.mockRestore();
    }
    expect(
      normalizeDaemonEvent({
        id: 55,
        v: 1,
        type: 'stream_error',
        data: { error: 'dropped' },
      }),
    ).toMatchObject([{ type: 'error', recoverable: true, text: 'dropped' }]);
    expect(
      normalizeDaemonEvent({
        id: 56,
        v: 1,
        type: 'permission_already_resolved',
        data: { requestId: 'perm-1', outcome: 'denied' },
      }),
    ).toMatchObject([
      { type: 'permission.resolved', requestId: 'perm-1', outcome: 'denied' },
    ]);
    expect(
      normalizeDaemonEvent({
        id: 59,
        v: 1,
        type: 'permission_already_resolved',
        data: { requestId: 'perm-2', status: 'already resolved' },
      }),
    ).toMatchObject([
      {
        type: 'permission.resolved',
        requestId: 'perm-2',
        outcome: 'already resolved',
      },
    ]);
    expect(
      normalizeDaemonEvent({
        id: 57,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'available_commands_update',
            // Raw command objects pass through to the typed event;
            // primitive entries (the legacy `['help', 'model']` shape) are
            // filtered since they cannot be projected as records.
            availableCommands: [{ name: 'help' }, { name: 'model' }],
          },
        },
      }),
    ).toMatchObject([{ type: 'session.available_commands', count: 2 }]);
    // Known event type with malformed payload: normalizer drops to `debug`
    // with a `<type>: malformed payload` text. Crucially the raw `data` is
    // NOT dumped — `token: 'secret'` must not appear in the fallback text.
    const malformed = normalizeDaemonEvent({
      id: 58,
      v: 1,
      type: 'mcp_budget_warning',
      data: { token: 'secret' },
    });
    expect(malformed).toEqual([
      expect.objectContaining({
        type: 'debug',
        text: expect.stringContaining('mcp_budget_warning'),
      }),
    ]);
    expect(malformed[0]).toMatchObject({ type: 'debug' });
    expect((malformed[0] as { text: string }).text).not.toContain('secret');
  });

  it('normalizes session branch events as structured sidechannel events', () => {
    const events = normalizeDaemonEvent({
      id: 59,
      v: 1,
      type: 'session_branched',
      data: {
        sourceSessionId: '9976ed52-1bd3-48cd-b8dc-0f045009ad7d',
        newSessionId: '7497af5d-b62f-42f4-82d7-6f2a81daf439',
        displayName: 'support-branch-new3 (Branch 2)',
      },
    });

    expect(events).toEqual([
      expect.objectContaining({
        type: 'session.branched',
        sourceSessionId: '9976ed52-1bd3-48cd-b8dc-0f045009ad7d',
        newSessionId: '7497af5d-b62f-42f4-82d7-6f2a81daf439',
        displayName: 'support-branch-new3 (Branch 2)',
      }),
    ]);

    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      events,
      { now: 2 },
    );
    expect(state.blocks).toEqual([
      expect.objectContaining({
        kind: 'status',
        source: 'session_branched',
        data: {
          sourceSessionId: '9976ed52-1bd3-48cd-b8dc-0f045009ad7d',
          newSessionId: '7497af5d-b62f-42f4-82d7-6f2a81daf439',
          displayName: 'support-branch-new3 (Branch 2)',
        },
      }),
    ]);
  });

  it('rewinds to the last user turn when targetTurnIndex is out of range', () => {
    let state = createDaemonTranscriptState({ now: 1 });
    state = appendLocalUserTranscriptMessage(state, 'first', { now: 2 });
    state = reduceDaemonTranscriptEvents(
      state,
      [{ type: 'assistant.text.delta', text: 'answer one' }],
      { now: 3 },
    );
    state = appendLocalUserTranscriptMessage(state, 'second', { now: 4 });
    state = reduceDaemonTranscriptEvents(
      state,
      [{ type: 'assistant.text.delta', text: 'answer two' }],
      { now: 5 },
    );

    state = reduceDaemonTranscriptEvents(
      state,
      [
        {
          type: 'session.rewound',
          promptId: 'prompt-2',
          targetTurnIndex: 99,
        },
      ],
      { now: 6 },
    );

    expect(state.blocks).toMatchObject([
      { kind: 'user', text: 'first' },
      { kind: 'assistant', text: 'answer one' },
    ]);
  });

  it('rewinds to an exact user turn index', () => {
    let state = createDaemonTranscriptState({ now: 1 });
    state = appendLocalUserTranscriptMessage(state, 'first', { now: 2 });
    state = reduceDaemonTranscriptEvents(
      state,
      [{ type: 'assistant.text.delta', text: 'answer one' }],
      { now: 3 },
    );
    state = appendLocalUserTranscriptMessage(state, 'second', { now: 4 });
    state = reduceDaemonTranscriptEvents(
      state,
      [{ type: 'assistant.text.delta', text: 'answer two' }],
      { now: 5 },
    );
    state = appendLocalUserTranscriptMessage(state, 'third', { now: 6 });
    state = reduceDaemonTranscriptEvents(
      state,
      [{ type: 'assistant.text.delta', text: 'answer three' }],
      { now: 7 },
    );

    state = reduceDaemonTranscriptEvents(
      state,
      [
        {
          type: 'session.rewound',
          promptId: 'prompt-2',
          targetTurnIndex: 1,
        },
      ],
      { now: 8 },
    );

    expect(state.blocks).toMatchObject([
      { kind: 'user', text: 'first' },
      { kind: 'assistant', text: 'answer one' },
    ]);
  });

  it('normalizes plan session updates as visible tool blocks', () => {
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      normalizeDaemonEvent({
        id: 60,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'plan',
            entries: [
              { content: 'Design API', status: 'completed' },
              { content: 'Implement UI', status: 'in_progress' },
              { content: 'Add tests', status: 'pending' },
            ],
          },
        },
      }),
      { now: 2 },
    );

    expect(state.blocks).toMatchObject([
      {
        kind: 'tool',
        toolCallId: 'daemon-plan-60',
        toolKind: 'updated_plan',
        content: [
          {
            type: 'content',
            content: {
              type: 'text',
              text: '- [x] Design API\n- [-] Implement UI\n- [ ] Add tests',
            },
          },
        ],
      },
    ]);
  });

  it('keeps each plan session update as a separate visible block', () => {
    let state = createDaemonTranscriptState({ now: 1 });
    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 63,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'plan',
            entries: [{ content: 'Design API', status: 'in_progress' }],
          },
        },
      }),
      { now: 2 },
    );
    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 64,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'plan',
            entries: [{ content: 'Design API', status: 'completed' }],
          },
        },
      }),
      { now: 3 },
    );

    expect(state.blocks).toMatchObject([
      {
        kind: 'tool',
        toolCallId: 'daemon-plan-63',
        toolKind: 'updated_plan',
      },
      {
        kind: 'tool',
        toolCallId: 'daemon-plan-64',
        toolKind: 'updated_plan',
      },
    ]);
  });

  it('caps normalized plan content before storing it in tool content', () => {
    const longPlan = 'x'.repeat(5_000);
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      normalizeDaemonEvent({
        id: 62,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'plan',
            entries: [{ content: longPlan, status: 'in_progress' }],
          },
        },
      }),
      { now: 2 },
    );

    const block = state.blocks[0];
    expect(block).toMatchObject({ kind: 'tool', toolKind: 'updated_plan' });
    if (block?.kind !== 'tool') throw new Error('expected plan tool block');
    const firstContent = (
      block.content as Array<Record<string, unknown>> | undefined
    )?.[0];
    expect(firstContent).toMatchObject({
      content: {
        type: 'text',
        text: expect.stringContaining('[truncated]') as string,
      },
    });
    expect(JSON.stringify(block.content).length).toBeLessThan(4_300);
  });

  it('recreates synthetic plan blocks after transcript trimming', () => {
    let state = createDaemonTranscriptState({ maxBlocks: 1, now: 1 });
    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 60,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'plan',
            entries: [{ content: 'Design API', status: 'completed' }],
          },
        },
      }),
      { now: 2 },
    );
    state = reduceDaemonTranscriptEvents(
      state,
      [{ type: 'status', text: 'trim plan block' }],
      { now: 3 },
    );
    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 61,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'plan',
            entries: [{ content: 'Implement UI', status: 'in_progress' }],
          },
        },
      }),
      { now: 4 },
    );

    expect(state.blocks).toMatchObject([
      {
        kind: 'tool',
        toolCallId: 'daemon-plan-61',
        content: [
          {
            type: 'content',
            content: {
              type: 'text',
              text: '- [-] Implement UI',
            },
          },
        ],
      },
    ]);
  });

  it('caps recursive output extraction depth', () => {
    let nested: unknown = 'leaf';
    for (let i = 0; i < 70; i += 1) {
      nested = { content: nested };
    }

    expect(getOutputText(nested)).toBe('[output truncated]');
  });

  it('drops resolution for trimmed permission requests (wenshao Critical)', () => {
    // Previously this test asserted that an orphan permission resolution
    // block was created when the original request had been trimmed.
    // wenshao's review (PR #4353) flagged that as a contract violation:
    // the resolution should be silently dropped, matching the existing
    // `upsertPermissionBlock` guard at the request side. Otherwise the
    // orphan wastes a block slot, accelerates further trimming, and
    // breaks the trimmed-block contract.
    let state = createDaemonTranscriptState({ maxBlocks: 1, now: 1 });
    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 31,
        v: 1,
        type: 'permission_request',
        data: {
          requestId: 'perm-trimmed',
          toolCall: { name: 'Bash', command: 'npm test' },
          options: [{ optionId: 'allow', label: 'Allow', raw: null }],
        },
      }),
      { now: 2 },
    );
    state = reduceDaemonTranscriptEvents(
      state,
      [{ type: 'status', text: 'trim permission' }],
      { now: 3 },
    );
    // Second `permission_request` with same id is silently dropped because
    // the request side already guards against `TRIMMED_PERMISSION_BLOCK_ID`.
    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 33,
        v: 1,
        type: 'permission_request',
        data: {
          requestId: 'perm-trimmed',
          toolCall: { name: 'Bash', command: 'npm test' },
          options: [{ optionId: 'allow', label: 'Allow', raw: null }],
        },
      }),
      { now: 4 },
    );

    expect(state.blocks).toMatchObject([
      { kind: 'status', text: 'trim permission' },
    ]);

    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 32,
        v: 1,
        type: 'permission_resolved',
        data: {
          requestId: 'perm-trimmed',
          outcome: { outcome: 'selected', optionId: 'allow' },
        },
      }),
      { now: 5 },
    );

    // Resolution drops silently — no new permission block created.
    expect(state.blocks).toMatchObject([
      { kind: 'status', text: 'trim permission' },
    ]);
    expect(state.blocks.find((b) => b.kind === 'permission')).toBeUndefined();
  });

  it('preserves shell output streams while normalizing events', () => {
    const [stdout] = normalizeDaemonEvent({
      id: 8,
      v: 1,
      type: 'shell_output',
      data: { stream: 'stdout', text: 'out' },
    });
    const [stderr] = normalizeDaemonEvent({
      id: 9,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'shell_output',
          stream: 'stderr',
          text: 'err',
        },
      },
    });

    expect(stdout).toMatchObject({ type: 'shell.output', stream: 'stdout' });
    expect(stderr).toMatchObject({ type: 'shell.output', stream: 'stderr' });
  });

  it('merges consecutive same-stream and streamless shell output blocks only', () => {
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      [
        { type: 'shell.output', text: 'out-1', stream: 'stdout' },
        { type: 'shell.output', text: 'out-2', stream: 'stdout' },
        { type: 'shell.output', text: 'err-1', stream: 'stderr' },
        { type: 'shell.output', text: 'unknown-1' },
        { type: 'shell.output', text: 'unknown-2' },
      ],
      { now: 2 },
    );

    expect(state.blocks).toMatchObject([
      { kind: 'shell', text: 'out-1out-2', stream: 'stdout' },
      { kind: 'shell', text: 'err-1', stream: 'stderr' },
      { kind: 'shell', text: 'unknown-1unknown-2' },
    ]);
  });

  it('splits shell output when the producer segment changes', () => {
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      [
        {
          type: 'shell.output',
          text: 'first',
          stream: 'stdout',
          segmentId: 'segment-1',
        },
        {
          type: 'shell.output',
          text: 'second',
          stream: 'stdout',
          segmentId: 'segment-2',
        },
        {
          type: 'shell.output',
          text: ' third',
          stream: 'stdout',
          segmentId: 'segment-2',
        },
      ],
      { now: 2 },
    );

    expect(state.blocks).toMatchObject([
      { kind: 'shell', text: 'first', segmentId: 'segment-1' },
      { kind: 'shell', text: 'second third', segmentId: 'segment-2' },
    ]);
  });

  it('splits user shell output when the producer segment changes', () => {
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      [
        {
          type: 'user.shell.output',
          text: 'first',
          stream: 'stdout',
          segmentId: 'segment-1',
        },
        {
          type: 'user.shell.output',
          text: 'second',
          stream: 'stdout',
          segmentId: 'segment-2',
        },
        {
          type: 'user.shell.output',
          text: ' third',
          stream: 'stdout',
          segmentId: 'segment-2',
        },
      ],
      { now: 2 },
    );

    expect(state.blocks).toMatchObject([
      { kind: 'user_shell', text: 'first', segmentId: 'segment-1' },
      { kind: 'user_shell', text: 'second third', segmentId: 'segment-2' },
    ]);
  });

  it('provides a batched framework-free external store', async () => {
    const store = createDaemonTranscriptStore();
    let calls = 0;
    const unsubscribe = store.subscribe(() => {
      calls += 1;
    });

    store.appendLocalUserMessage('hello');
    store.dispatch([
      {
        type: 'status',
        text: 'ready',
      },
      {
        type: 'status',
        text: 'still ready',
      },
    ]);

    expect(calls).toBe(0);
    await Promise.resolve();

    expect(calls).toBe(1);
    expect(store.getSnapshot().blocks).toMatchObject([
      { kind: 'user', text: 'hello' },
      { kind: 'status', text: 'ready' },
      { kind: 'status', text: 'still ready' },
    ]);

    store.reset();
    await Promise.resolve();
    expect(calls).toBe(2);
    expect(store.getSnapshot().blocks).toEqual([]);

    unsubscribe();
    store.dispatch({ type: 'status', text: 'ignored listener' });
    await Promise.resolve();
    expect(calls).toBe(2);
  });

  it('keeps notifying store listeners when one listener throws', async () => {
    const store = createDaemonTranscriptStore();
    const globalWithReportError = globalThis as typeof globalThis & {
      reportError?: (error: unknown) => void;
    };
    const originalReportError = globalWithReportError.reportError;
    const reportError = vi.fn();
    globalWithReportError.reportError = reportError;
    let calls = 0;
    store.subscribe(() => {
      throw new Error('listener failed');
    });
    store.subscribe(() => {
      calls += 1;
    });

    try {
      store.dispatch({ type: 'status', text: 'ready' });
      await Promise.resolve();
      expect(calls).toBe(1);
      expect(reportError).toHaveBeenCalledWith(expect.any(Error));
    } finally {
      if (originalReportError) {
        globalWithReportError.reportError = originalReportError;
      } else {
        delete (globalWithReportError as { reportError?: unknown }).reportError;
      }
    }
  });

  it('renders UI events to sanitized terminal text', () => {
    const output = daemonUiEventToTerminalText({
      type: 'shell.output',
      text: '\u001b]0;bad\u0007ok\x00',
    });

    expect(output).toContain('shell');
    expect(output).toContain('ok');
    expect(output).not.toContain('bad');
    expect(output).not.toContain('\x00');
  });

  it('renders nothing for a lifecycle name-only tool event', () => {
    expect(
      daemonUiEventToTerminalText({
        type: 'tool.update',
        toolCallId: 'c',
        toolName: 'read_file',
        nameOnly: true,
      }),
    ).toBe('');
  });

  it('renders managed memory events without a source fallback leak', () => {
    const output = daemonUiEventToTerminalText({
      type: 'workspace.memory.changed',
      scope: 'managed',
      touchedScopes: ['project'],
    });

    expect(output).toContain('managed_memory');
    expect(output).not.toContain('undefined');
  });

  it('renders extension failures without assuming install failed', () => {
    const output = daemonUiEventToTerminalText({
      type: 'workspace.extensions.changed',
      refreshed: 0,
      failed: 0,
      status: 'failed',
      name: 'test-extension',
      error: 'Extension mutation failed',
    });

    expect(output).toContain('extension action failed test-extension');
    expect(output).toContain('Extension mutation failed');
    expect(output).not.toContain('install failed');
  });

  it('strips terminal control and bidi spoofing sequences', () => {
    const output = sanitizeTerminalText(
      '\u202etxt.exe\u001b[31mred\roverwrite\u001bPhidden\u001b\\ok',
    );

    expect(output).toContain('txt.exe');
    expect(output).toContain('red');
    expect(output).toContain('overwrite');
    expect(output).toContain('ok');
    expect(output).not.toContain('\u202e');
    expect(output).not.toContain('\u001b[');
    expect(output).not.toContain('\r');
    expect(output).not.toContain('hidden');
  });

  it('redacts nested sensitive daemon payload fields', () => {
    const events = normalizeDaemonEvent({
      id: 70,
      v: 1,
      type: 'future_event',
      data: {
        headers: {
          Authorization: 'Bearer secret',
          'x-api-key': 'key-secret',
        },
        nested: [{ client_secret: 'client-secret' }],
        credentials: { passphrase: 'pass-secret' },
      },
    });

    // wenshao R5 (qwen3.7-max): unrecognized daemon events now emit a
    // single `debug` block (was status + debug). The text prefix
    // `<event-type> (unrecognized daemon event)` carries the same
    // information without doubling block consumption.
    expect(events).toMatchObject([
      {
        type: 'debug',
        text: expect.stringContaining('[redacted]') as string,
      },
    ]);
    expect(events).toHaveLength(1);
    expect(events[0]?.type).toBe('debug');
    // `DaemonUiStatusEvent` has `type: 'status' | 'debug'` — both share a
    // `text` field. Cast through the union variant (not Extract on a
    // sub-literal, which yields `never`).
    const debug = events.find((event) => event.type === 'debug') as
      | (DaemonUiEvent & { text: string })
      | undefined;
    expect(debug?.text).not.toContain('Bearer secret');
    expect(debug?.text).not.toContain('key-secret');
    expect(debug?.text).not.toContain('client-secret');
    expect(debug?.text).not.toContain('pass-secret');
  });

  it('sanitizes unterminated terminal control sequences without swallowing output', () => {
    const output = sanitizeTerminalText(
      `visible\u001b]${'x'.repeat(1000)}still-visible`,
    );

    expect(output).toContain('visible');
    expect(output).toContain('still-visible');
  });

  it('caps nested tool preview traversal depth', () => {
    let nested: unknown = { command: 'npm test' };
    for (let i = 0; i < 20; i += 1) {
      nested = { rawInput: nested };
    }

    expect(createDaemonToolPreview(nested)).toMatchObject({
      kind: 'generic',
    });
  });

  it('redacts sensitive values in generic tool previews', () => {
    expect(
      createDaemonToolPreview({
        apiKey: 'secret-key',
        password: 'secret-password',
        visible: 'ok',
      }),
    ).toMatchObject({
      kind: 'key_value',
      rows: [
        { label: 'apiKey', value: '[redacted]' },
        { label: 'password', value: '[redacted]' },
        { label: 'visible', value: 'ok' },
      ],
    });
  });

  it('caps oversized generic key_value preview values', () => {
    // A generic tool input whose only usable field is one large primitive
    // string must not embed the full value in the preview row — the row value
    // is capped like other rendered detail strings.
    const preview = createDaemonToolPreview({
      someBigTextField: 'x'.repeat(100_000),
    });
    expect(preview.kind).toBe('key_value');
    const row = (
      preview as { rows?: Array<{ label: string; value: string }> }
    ).rows?.find((entry) => entry.label === 'someBigTextField');
    expect(row).toBeDefined();
    expect(row?.value.length).toBeLessThanOrEqual(
      4096 + '... [truncated]'.length,
    );
    expect(row?.value.endsWith('... [truncated]')).toBe(true);
  });

  it('recognizes common secret-key aliases before rendering previews', () => {
    expect(
      [
        'secret_key',
        'access_key',
        'DATABASE_PASSWORD',
        'db_password',
        'aws_secret_access_key',
      ].every((key) => isDaemonUiSensitiveKey(key)),
    ).toBe(true);
    expect(
      createDaemonToolPreview({
        secret_key: 'secret-key',
        access_key: 'access-key',
        DATABASE_PASSWORD: 'database-password',
        db_password: 'db-password',
      }),
    ).toMatchObject({
      kind: 'key_value',
      rows: [
        { label: 'secret_key', value: '[redacted]' },
        { label: 'access_key', value: '[redacted]' },
        { label: 'DATABASE_PASSWORD', value: '[redacted]' },
        { label: 'db_password', value: '[redacted]' },
      ],
    });
  });

  it('redacts sensitive fields in tool.update rawInput and rawOutput at normalizer boundary (wenshao CRIT #2)', () => {
    const events = normalizeDaemonEvent({
      id: 1,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 't-secret',
          title: 'Run curl',
          status: 'completed',
          name: 'Bash',
          rawInput: {
            command: 'curl https://api.example.com',
            apiKey: 'sk-prod-do-not-leak',
            headers: { Authorization: 'Bearer secret-do-not-leak' },
          },
          rawOutput: {
            text: 'OK',
            token: 'returned-secret-do-not-leak',
          },
          content: [
            {
              type: 'content',
              content: {
                type: 'text',
                apiKey: 'content-secret-do-not-leak',
                text: 'visible content',
              },
            },
          ],
          locations: [
            {
              path: '/tmp/output.txt',
              access_key: 'location-secret-do-not-leak',
            },
          ],
        },
      },
    } as never);
    const event = events[0] as Extract<DaemonUiEvent, { type: 'tool.update' }>;

    expect(event.type).toBe('tool.update');
    expect(event.rawInput).toBeDefined();
    expect(event.rawOutput).toBeDefined();

    // Full-event string scan: no secret value can survive end-to-end.
    // Previously these leaked into `rawInput` / `rawOutput`, exposing them
    // to any UI component that JSON.stringify-ed the event or rendered
    // those fields in a debug panel.
    const serialized = JSON.stringify(event);
    expect(serialized).not.toContain('sk-prod-do-not-leak');
    expect(serialized).not.toContain('Bearer secret-do-not-leak');
    expect(serialized).not.toContain('returned-secret-do-not-leak');

    // Structural keys preserved; only sensitive VALUES are redacted.
    expect((event.rawInput as Record<string, unknown>)['apiKey']).toBe(
      '[redacted]',
    );
    expect(
      (
        (event.rawInput as Record<string, unknown>)['headers'] as Record<
          string,
          unknown
        >
      )['Authorization'],
    ).toBe('[redacted]');
    expect((event.rawOutput as Record<string, unknown>)['token']).toBe(
      '[redacted]',
    );
    // Non-sensitive fields survive verbatim.
    expect((event.rawInput as Record<string, unknown>)['command']).toBe(
      'curl https://api.example.com',
    );
    expect((event.rawOutput as Record<string, unknown>)['text']).toBe('OK');
    expect(event.details).toContain('[redacted]');
    expect(event.details).not.toContain('sk-prod-do-not-leak');
    expect(event.details).not.toContain('Bearer secret-do-not-leak');
    expect(event.details).not.toContain('returned-secret-do-not-leak');
    expect(serialized).not.toContain('content-secret-do-not-leak');
    expect(serialized).not.toContain('location-secret-do-not-leak');
    expect(event.content).toMatchObject([
      {
        content: {
          apiKey: '[redacted]',
          text: 'visible content',
        },
      },
    ]);
    expect(event.locations).toMatchObject([
      {
        path: '/tmp/output.txt',
        access_key: '[redacted]',
      },
    ]);
  });

  it('redacts permission tool calls at the normalizer boundary', () => {
    const [event] = normalizeDaemonEvent({
      id: 2,
      v: 1,
      type: 'permission_request',
      data: {
        requestId: 'perm-secret',
        toolCall: {
          name: 'Bash',
          rawInput: {
            command: 'curl https://api.example.com',
            Authorization: 'Bearer permission-secret-do-not-leak',
          },
        },
        options: [{ optionId: 'allow', label: 'Allow', raw: null }],
      },
    } as never);

    expect(event).toMatchObject({
      type: 'permission.request',
      toolCall: {
        rawInput: {
          command: 'curl https://api.example.com',
          Authorization: '[redacted]',
        },
      },
    });
    expect(JSON.stringify(event)).not.toContain(
      'Bearer permission-secret-do-not-leak',
    );
  });

  it('reports subscriber errors when reportError is unavailable', async () => {
    const previousReportError = (
      globalThis as typeof globalThis & {
        reportError?: (error: unknown) => void;
      }
    ).reportError;
    const consoleError = vi
      .spyOn(globalThis.console, 'error')
      .mockImplementation(() => {});
    try {
      delete (globalThis as { reportError?: unknown }).reportError;
      const store = createDaemonTranscriptStore();
      const listenerError = new Error('listener failed');
      store.subscribe(() => {
        throw listenerError;
      });

      store.dispatch({ type: 'status', text: 'notify' });
      await Promise.resolve();
      await Promise.resolve();

      expect(consoleError).toHaveBeenCalledWith(listenerError);
    } finally {
      consoleError.mockRestore();
      (
        globalThis as typeof globalThis & {
          reportError?: (error: unknown) => void;
        }
      ).reportError = previousReportError;
    }
  });

  it('redacts tool content, locations, and permission toolCall payloads', () => {
    const [toolEvent] = normalizeDaemonEvent({
      id: 1,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 't-secret',
          title: 'Read secure file',
          status: 'completed',
          content: [{ text: 'ok', secret_key: 'content-secret' }],
          locations: [{ path: '/tmp/x', access_key: 'location-secret' }],
        },
      },
    } as never);
    const [permissionEvent] = normalizeDaemonEvent({
      id: 2,
      v: 1,
      type: 'permission_request',
      data: {
        requestId: 'perm-1',
        toolCall: {
          name: 'Bash',
          input: {
            DATABASE_PASSWORD: 'db-secret',
            db_password: 'db-secret-2',
            aws_secret_access_key: 'aws-secret',
          },
        },
      },
    } as never);

    const serialized = JSON.stringify([toolEvent, permissionEvent]);
    expect(serialized).not.toContain('content-secret');
    expect(serialized).not.toContain('location-secret');
    expect(serialized).not.toContain('db-secret');
    expect(serialized).not.toContain('db-secret-2');
    expect(serialized).not.toContain('aws-secret');
    expect(serialized).toContain('[redacted]');
  });
});

describe('daemon UI normalizer — Wave 3/4 event coverage (PR-A)', () => {
  function envelopeOf<T>(type: string, data: T, id = 100) {
    return { id, v: 1 as const, type, data } as never;
  }

  it('normalizes session_metadata_updated into a typed session-meta event', () => {
    const events = normalizeDaemonEvent(
      envelopeOf('session_metadata_updated', {
        sessionId: 'sess-1',
        displayName: 'Fix login bug',
      }),
    );
    expect(events).toEqual([
      expect.objectContaining({
        type: 'session.metadata.changed',
        sessionId: 'sess-1',
        displayName: 'Fix login bug',
      }),
    ]);
  });

  it('normalizes approval_mode_changed with persisted flag', () => {
    const events = normalizeDaemonEvent(
      envelopeOf('approval_mode_changed', {
        sessionId: 's1',
        previous: 'default',
        next: 'yolo',
        persisted: true,
      }),
    );
    expect(events).toEqual([
      expect.objectContaining({
        type: 'session.approval_mode.changed',
        sessionId: 's1',
        previous: 'default',
        next: 'yolo',
        persisted: true,
      }),
    ]);
  });

  it('upgrades available_commands_update from status text to typed event', () => {
    const events = normalizeDaemonEvent(
      envelopeOf('session_update', {
        update: {
          sessionUpdate: 'available_commands_update',
          availableCommands: [
            { name: 'memory', description: 'Manage memory' },
            { name: 'mcp', description: 'Manage MCP' },
          ],
        },
      }),
    );
    expect(events).toEqual([
      expect.objectContaining({
        type: 'session.available_commands',
        count: 2,
      }),
    ]);
  });

  it('does not surface usage_update as a debug transcript event', () => {
    const events = normalizeDaemonEvent(
      envelopeOf('session_update', {
        update: {
          sessionUpdate: 'usage_update',
          used: 46_351,
          size: 1_000_000,
        },
      }),
    );
    expect(events).toEqual([]);
  });

  it('does not surface session_info_update as a debug transcript event', () => {
    const events = normalizeDaemonEvent(
      envelopeOf('session_update', {
        update: {
          sessionUpdate: 'session_info_update',
          title: 'Durable title',
        },
      }),
    );
    expect(events).toEqual([]);
  });

  it("draws a Mod's log line below the reply it arrives during", () => {
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      [
        ...normalizeDaemonEvent(
          envelopeOf('session_update', {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Hello ' },
          }),
        ),
        ...normalizeDaemonEvent(
          envelopeOf('mod_log', {
            sessionId: 's1',
            plugin: 'zh-display',
            text: 'translated 1 row',
          }),
        ),
        ...normalizeDaemonEvent(
          envelopeOf('session_update', {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'world' },
          }),
        ),
      ],
    );
    expect(
      state.blocks.map((block) =>
        'text' in block ? [block.kind, block.text] : [block.kind],
      ),
    ).toEqual([
      ['assistant', 'Hello world'],
      ['status', '[Mod zh-display] translated 1 row'],
    ]);
    expect(state.blocks[1]).toMatchObject({
      source: 'mod_log',
      data: { plugin: 'zh-display', text: 'translated 1 row' },
    });
    expect(
      normalizeDaemonEvent(envelopeOf('mod_log', { sessionId: 's1' })),
    ).toEqual([
      expect.objectContaining({
        type: 'debug',
        debugReason: 'unrecognized_event',
      }),
    ]);
  });

  it.each(['block count', 'byte budget'] as const)(
    'trims Mod logs before persisted dialogue at the %s limit',
    (limit) => {
      const page: DaemonUiEvent[] = [
        { type: 'user.text.delta', text: 'Prompt', sourceRecordIds: ['r-1'] },
        {
          type: 'assistant.text.delta',
          text: 'Answer',
          sourceRecordIds: ['r-2'],
        },
      ];
      const logs = [1, 2].flatMap((id) =>
        normalizeDaemonEvent(
          envelopeOf(
            'mod_log',
            { sessionId: 's1', plugin: 'mod', text: `log ${id}` },
            id,
          ),
        ),
      );
      const pageBytes = reduceDaemonTranscriptEvents(
        createDaemonTranscriptState(),
        page,
      ).retainedBytes;
      const onTruncation = vi.fn();
      const store = createDaemonTranscriptStore({
        ...(limit === 'block count'
          ? { maxBlocks: 2 }
          : { maxRetainedBytes: pageBytes }),
        onTruncation,
      });
      store.dispatch([...page, ...logs]);

      const snapshot = store.getSnapshot();
      expect(snapshot.blocks.map((block) => block.sourceRecordIds)).toEqual([
        ['r-1'],
        ['r-2'],
      ]);
      expect(snapshot.retainedBytes).toBe(pageBytes);
      expect(snapshot.lastEventId).toBe(2);
      expect(onTruncation).toHaveBeenCalledTimes(1);
      expect(onTruncation).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: 'blocks',
          oldestRetainedRecordId: 'r-1',
          evictedOldest: false,
          blockCount: 2,
        }),
      );
    },
  );

  it('keeps the newest Mod log in place when only one log must be evicted', () => {
    const store = createDaemonTranscriptStore({ maxBlocks: 3 });
    const log = (id: number) =>
      normalizeDaemonEvent(
        envelopeOf(
          'mod_log',
          { sessionId: 's1', plugin: 'mod', text: `log ${id}` },
          id,
        ),
      );
    store.dispatch([
      ...log(1),
      { type: 'user.text.delta', text: 'Prompt' },
      ...log(2),
      { type: 'assistant.text.delta', text: 'Answer' },
    ]);

    const { blocks, blockIndexById } = store.getSnapshot();
    expect(blocks.map((block) => block.kind)).toEqual([
      'user',
      'status',
      'assistant',
    ]);
    expect(blocks[1]).toMatchObject({ eventId: 2 });
    expect(blocks.map((block) => blockIndexById[block.id])).toEqual([0, 1, 2]);
  });

  it('stamps debugReason on unrecognized daemon events', () => {
    const events = normalizeDaemonEvent(
      envelopeOf('some_future_event', { sessionId: 's1' }),
    );

    expect(events).toEqual([
      expect.objectContaining({
        type: 'debug',
        debugReason: 'unrecognized_event',
      }),
    ]);
  });

  it('stamps debugReason on unrecognized session_update kinds', () => {
    const events = normalizeDaemonEvent(
      envelopeOf('session_update', {
        update: { sessionUpdate: 'some_future_kind', payload: { a: 1 } },
      }),
    );

    expect(events).toEqual([
      expect.objectContaining({
        type: 'debug',
        debugReason: 'unrecognized_session_update',
      }),
    ]);
  });

  it('caps the embedded payload of unrecognized session_update debug text', () => {
    // One transcript block per such frame is appended, so an unrecognized
    // kind streaming at high frequency must not embed its full payload
    // (up to 100KB wire frames) — the text is capped like tool details.
    const events = normalizeDaemonEvent(
      envelopeOf('session_update', {
        update: {
          sessionUpdate: 'some_future_kind',
          payload: 'x'.repeat(100_000),
        },
      }),
    );

    expect(events).toHaveLength(1);
    const text = (events[0] as { text?: string }).text ?? '';
    expect(text.length).toBeLessThanOrEqual(4096 + '... [truncated]'.length);
    expect(text.endsWith('... [truncated]')).toBe(true);
  });

  it('caps the embedded payload of the sibling debug-block paths too', () => {
    // The one-block-per-frame accumulation hazard is not specific to the
    // unrecognized session_update branch: every debug path that embeds the
    // raw payload must stay capped, or a high-frequency frame taking any
    // sibling path reproduces the same unbounded-growth OOM.
    const large = 'x'.repeat(100_000);
    const expectCapped = (events: ReturnType<typeof normalizeDaemonEvent>) => {
      expect(events).toHaveLength(1);
      const text = (events[0] as { text?: string }).text ?? '';
      expect(text.length).toBeLessThanOrEqual(4096 + '... [truncated]'.length);
      expect(text.endsWith('... [truncated]')).toBe(true);
    };

    // Top-level unrecognized event type.
    expectCapped(
      normalizeDaemonEvent(envelopeOf('some_future_event', { payload: large })),
    );
    // session_update with a non-record payload (no usable update record).
    expectCapped(normalizeDaemonEvent(envelopeOf('session_update', large)));
    // permission_request with a non-record payload and one without requestId.
    expectCapped(normalizeDaemonEvent(envelopeOf('permission_request', large)));
    expectCapped(
      normalizeDaemonEvent(
        envelopeOf('permission_request', { payload: large }),
      ),
    );
    // permission_resolved without requestId.
    expectCapped(
      normalizeDaemonEvent(
        envelopeOf('permission_resolved', { payload: large }),
      ),
    );
  });

  it('classifies a session_update with no usable discriminator as malformed', () => {
    // `getSessionUpdatePayload` accepts any record, so these reach the default
    // branch with `kind === undefined`. They are broken frames, not kinds from
    // a newer daemon — marking them unrecognized would let renderers hide the
    // only diagnostic they produce.
    for (const update of [
      {},
      { sessionUpdate: 42 },
      { sessionUpdate: '' },
      // Truthy but no more usable than an empty string.
      { sessionUpdate: '   ' },
    ]) {
      expect(
        normalizeDaemonEvent(envelopeOf('session_update', { update })),
      ).toEqual([
        expect.objectContaining({
          type: 'debug',
          debugReason: 'malformed_payload',
        }),
      ]);
    }
  });

  it('stamps debugReason on malformed payloads of known events', () => {
    const events = normalizeDaemonEvent(
      envelopeOf('memory_changed', { scope: 'not-a-scope' }),
    );

    expect(events).toEqual([
      expect.objectContaining({
        type: 'debug',
        debugReason: 'malformed_payload',
      }),
    ]);
  });

  it('routes unrecognized diagnostics to the sidechannel with classification intact', () => {
    // The normalizer tests above inspect events directly and the Web Shell
    // adapter tests construct blocks by hand, so neither would notice if the
    // reducer dropped the field on the way across. Unrecognized diagnostics
    // are routed to `unrecognizedDiagnostics` instead of `blocks[]` (they
    // must not finalize a streaming assistant block or consume the
    // `maxBlocks` budget), so the classification must survive onto the
    // sidechannel entry.
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      normalizeDaemonEvent(
        envelopeOf('some_future_event', { sessionId: 's1' }),
      ),
    );

    expect(state.blocks).toEqual([]);
    expect(state.unrecognizedDiagnostics).toEqual([
      expect.objectContaining({
        debugReason: 'unrecognized_event',
      }),
    ]);
  });

  it('carries the envelope coordinates and correlation fields onto sidechannel entries (#8823)', () => {
    // Every field the type promises must actually land: a mutation deleting
    // any one spread (or swapping `clientReceivedAt` for a constant) used to
    // leave the whole suite green because only `debugReason` was asserted.
    // `now` is distinct from `serverTimestamp` and `eventId` so
    // `clientReceivedAt` discriminates.
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState(),
      normalizeDaemonEvent({
        id: 42,
        v: 1,
        type: 'some_future_event',
        promptId: 'prompt-1',
        originatorClientId: 'client-9',
        serverTimestamp: 1234,
        data: {
          update: {
            sessionUpdate: 'mystery_kind',
            _meta: {
              qwenTranscript: {
                sourceRecordIds: ['rec-1', 'rec-2'],
                branchRecordId: 'branch-1',
              },
            },
          },
        },
      } as never),
      { now: 5 },
    );

    expect(state.unrecognizedDiagnostics).toEqual([
      {
        debugReason: 'unrecognized_event',
        text: expect.any(String),
        promptId: 'prompt-1',
        sourceRecordIds: ['rec-1', 'rec-2'],
        branchRecordId: 'branch-1',
        originatorClientId: 'client-9',
        eventId: 42,
        serverTimestamp: 1234,
        clientReceivedAt: 5,
      },
    ]);
  });

  it('caps sidechannel text at the block-length limit (#8823)', () => {
    // The replaced `appendStatusBlock` path truncated exactly these
    // diagnostics; the sidechannel must not admit unbounded strings.
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      [
        {
          type: 'debug',
          debugReason: 'unrecognized_event',
          text: 'x'.repeat(110_000),
        },
      ],
    );

    const entry = state.unrecognizedDiagnostics[0];
    expect(entry).toBeDefined();
    expect(entry?.text.endsWith('\n[truncated]\n')).toBe(true);
    // Same total bound as the block path's `truncateText`: the suffix fits
    // within the cap, not on top of it.
    expect(entry?.text.length).toBeLessThanOrEqual(100_000);
  });

  it('still stamps debugReason on the block path for malformed payloads (#8823)', () => {
    // Block-level `debugReason` stays load-bearing for the events that still
    // take the block path (and for legacy persisted blocks): dropping the
    // stamp in `appendStatusBlock` must not ship green.
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      [
        {
          type: 'debug',
          debugReason: 'malformed_payload',
          text: 'broken frame payload',
        },
      ],
    );

    expect(state.unrecognizedDiagnostics).toEqual([]);
    expect(state.blocks).toHaveLength(1);
    expect(state.blocks[0]).toEqual(
      expect.objectContaining({
        kind: 'debug',
        debugReason: 'malformed_payload',
      }),
    );
  });

  it('leaves client-dispatched debug blocks without a debugReason', () => {
    // The mirror of the test above, and the invariant that keeps Web Shell's
    // model-switch summary visible. Without it, defaulting the field in
    // `appendStatusBlock` (e.g. `event.debugReason ?? 'unrecognized_event'`)
    // passes every other test in both suites while silently tagging the
    // summary as unrecognized, which Web Shell then filters out.
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      [
        {
          type: 'debug',
          text: 'Model switched to qwen3-coder-plus',
          source: 'model_switch_summary',
        },
      ],
    );

    expect(state.blocks).toHaveLength(1);
    expect(state.blocks[0]).toEqual(
      expect.objectContaining({
        kind: 'debug',
        source: 'model_switch_summary',
      }),
    );
    expect(state.blocks[0]).not.toHaveProperty('debugReason');
  });

  it('normalizes memory_changed with closed-enum scope + mode', () => {
    const events = normalizeDaemonEvent(
      envelopeOf('memory_changed', {
        scope: 'workspace',
        filePath: '/work/QWEN.md',
        mode: 'append',
        bytesWritten: 42,
      }),
    );
    expect(events).toEqual([
      expect.objectContaining({
        type: 'workspace.memory.changed',
        scope: 'workspace',
        filePath: '/work/QWEN.md',
        mode: 'append',
        bytesWritten: 42,
      }),
    ]);
  });

  it('normalizes managed memory_changed from workspace remember', () => {
    const events = normalizeDaemonEvent(
      envelopeOf('memory_changed', {
        scope: 'managed',
        source: 'workspace_memory_remember',
        taskId: 'remember-123',
        touchedScopes: ['project'],
      }),
    );
    expect(events).toEqual([
      expect.objectContaining({
        type: 'workspace.memory.changed',
        scope: 'managed',
        source: 'workspace_memory_remember',
        taskId: 'remember-123',
        touchedScopes: ['project'],
      }),
    ]);
  });

  it('rejects malformed managed memory_changed payloads', () => {
    for (const data of [
      {
        scope: 'managed',
        source: 'workspace_memory_remember',
        touchedScopes: ['project'],
      },
      {
        scope: 'managed',
        source: 'workspace_memory_remember',
        taskId: 'remember-123',
        touchedScopes: ['bad'],
      },
    ]) {
      const events = normalizeDaemonEvent(envelopeOf('memory_changed', data));
      expect(events[0]).toMatchObject({ type: 'debug' });
    }
  });

  it('normalizes agent_changed for create/update/delete', () => {
    for (const change of ['created', 'updated', 'deleted'] as const) {
      const events = normalizeDaemonEvent(
        envelopeOf('agent_changed', {
          change,
          name: 'reviewer',
          level: 'project',
        }),
      );
      expect(events).toEqual([
        expect.objectContaining({
          type: 'workspace.agent.changed',
          change,
          name: 'reviewer',
          level: 'project',
        }),
      ]);
    }
  });

  it('normalizes tool_toggled', () => {
    const events = normalizeDaemonEvent(
      envelopeOf('tool_toggled', { toolName: 'Bash', enabled: false }),
    );
    expect(events).toEqual([
      expect.objectContaining({
        type: 'workspace.tool.toggled',
        toolName: 'Bash',
        enabled: false,
      }),
    ]);
  });

  it('normalizes skill-toggle mutation metadata on settings_changed', () => {
    const mutation = {
      id: 'mutation-1',
      kind: 'skill_toggle',
      skills: [{ name: 'web-search', enabled: true }],
      activation: 'applied',
      sessionsRefreshed: 1,
      sessionsFailed: 0,
    };
    const events = normalizeDaemonEvent(
      envelopeOf('settings_changed', {
        key: 'skills.disabled',
        value: [],
        scope: 'workspace',
        mutation,
      }),
    );
    expect(events).toEqual([
      expect.objectContaining({
        type: 'workspace.settings.changed',
        key: 'skills.disabled',
        scope: 'workspace',
        value: [],
        mutation,
      }),
    ]);
  });

  it('keeps settings_changed when skill-toggle mutation metadata is malformed', () => {
    const validMutation = {
      id: 'mutation-1',
      kind: 'skill_toggle',
      skills: [{ name: 'web-search', enabled: true }],
      activation: 'applied',
      sessionsRefreshed: 1,
      sessionsFailed: 0,
    };
    const malformed = [
      { kind: 'skill_toggle' },
      { ...validMutation, kind: 'other' },
      { ...validMutation, activation: 'soon' },
      { ...validMutation, skills: [] },
      { ...validMutation, skills: 'not-an-array' },
      { ...validMutation, sessionsFailed: Number.POSITIVE_INFINITY },
      { ...validMutation, skills: [{ name: '', enabled: true }] },
      {
        ...validMutation,
        skills: [{ name: 'web-search', enabled: 'yes' }],
      },
    ];
    for (const mutation of malformed) {
      const events = normalizeDaemonEvent(
        envelopeOf('settings_changed', {
          key: 'skills.disabled',
          value: ['skill-a'],
          scope: 'workspace',
          mutation,
        }),
      );
      expect(events).toEqual([
        expect.objectContaining({
          type: 'workspace.settings.changed',
          key: 'skills.disabled',
          value: ['skill-a'],
        }),
      ]);
      expect(events[0]).not.toHaveProperty('mutation');
    }
  });

  it('normalizes settings_reloaded as a settings refresh signal', () => {
    const events = normalizeDaemonEvent(
      envelopeOf('settings_reloaded', {
        env: { updatedKeys: ['OPENAI_API_KEY'], removedKeys: [] },
        changedKeys: ['env', 'hooks'],
        childReloaded: true,
        sessionsRefreshed: ['session-1'],
        sessionsSkipped: [],
      }),
    );

    expect(events).toEqual([
      expect.objectContaining({
        type: 'workspace.settings.changed',
        key: 'settings_reloaded',
        scope: 'workspace',
        value: expect.objectContaining({
          childReloaded: true,
          sessionsRefreshed: ['session-1'],
        }) as unknown,
      }),
    ]);
    expect(events).not.toContainEqual(
      expect.objectContaining({ type: 'debug' }),
    );
  });

  it('normalizes workspace_initialized actions', () => {
    const events = normalizeDaemonEvent(
      envelopeOf('workspace_initialized', { path: '/w', action: 'created' }),
    );
    expect(events).toEqual([
      expect.objectContaining({
        type: 'workspace.initialized',
        path: '/w',
        action: 'created',
      }),
    ]);
  });

  it('normalizes trust_change_requested', () => {
    const events = normalizeDaemonEvent(
      envelopeOf('trust_change_requested', {
        workspaceCwd: '/w',
        desiredState: 'untrusted',
        reason: 'remote client request',
      }),
    );
    expect(events).toEqual([
      expect.objectContaining({
        type: 'workspace.trust.change.requested',
        workspaceCwd: '/w',
        desiredState: 'untrusted',
        reason: 'remote client request',
      }),
    ]);
  });

  it('normalizes github_setup_completed', () => {
    const events = normalizeDaemonEvent(
      envelopeOf('github_setup_completed', {
        releaseTag: 'v1.2.3',
        readmeUrl:
          'https://github.com/QwenLM/qwen-code-action/blob/v1.2.3/README.md#quick-start',
        workflows: [
          {
            path: '.github/workflows/qwen-dispatch.yml',
            status: 'written',
            sizeBytes: 12,
          },
        ],
        gitignore: { path: '.gitignore', status: 'updated' },
        warnings: [],
      }),
    );
    expect(events).toEqual([
      expect.objectContaining({
        type: 'workspace.github.setup.completed',
        releaseTag: 'v1.2.3',
      }),
    ]);
  });

  it('normalizes mcp_budget_warning with mode enum', () => {
    const events = normalizeDaemonEvent(
      envelopeOf('mcp_budget_warning', {
        liveCount: 6,
        reservedCount: 2,
        budget: 8,
        thresholdRatio: 0.75,
        mode: 'warn',
      }),
    );
    expect(events).toEqual([
      expect.objectContaining({
        type: 'workspace.mcp.budget_warning',
        liveCount: 6,
        budget: 8,
        mode: 'warn',
      }),
    ]);
  });

  it('normalizes mcp_child_refused_batch with refusedServers list', () => {
    const events = normalizeDaemonEvent(
      envelopeOf('mcp_child_refused_batch', {
        refusedServers: [
          { name: 'github', transport: 'stdio', reason: 'budget_exhausted' },
        ],
        budget: 4,
        liveCount: 4,
        reservedCount: 0,
        mode: 'enforce',
      }),
    );
    expect(events[0]).toMatchObject({
      type: 'workspace.mcp.child_refused',
      budget: 4,
      refusedServers: [
        { name: 'github', transport: 'stdio', reason: 'budget_exhausted' },
      ],
    });
  });

  it('normalizes mcp_server_restarted and restart_refused', () => {
    const restarted = normalizeDaemonEvent(
      envelopeOf('mcp_server_restarted', {
        serverName: 'github',
        durationMs: 142,
      }),
    );
    expect(restarted[0]).toMatchObject({
      type: 'workspace.mcp.server_restarted',
      serverName: 'github',
      durationMs: 142,
    });
    const refused = normalizeDaemonEvent(
      envelopeOf('mcp_server_restart_refused', {
        serverName: 'github',
        reason: 'in_flight',
      }),
    );
    expect(refused[0]).toMatchObject({
      type: 'workspace.mcp.server_restart_refused',
      reason: 'in_flight',
    });
  });

  it('normalizes extension install lifecycle details', () => {
    const installed = normalizeDaemonEvent(
      envelopeOf('extensions_changed', {
        refreshed: 1,
        failed: 0,
        status: 'installed',
        source: 'owner/repo',
        name: 'test-extension',
        version: '1.2.3',
      }),
    );
    expect(installed[0]).toMatchObject({
      type: 'workspace.extensions.changed',
      refreshed: 1,
      failed: 0,
      status: 'installed',
      source: 'owner/repo',
      name: 'test-extension',
      version: '1.2.3',
    });

    const updated = normalizeDaemonEvent(
      envelopeOf('extensions_changed', {
        refreshed: 1,
        failed: 0,
        status: 'updated',
        name: 'test-extension',
        version: '1.2.4',
      }),
    );
    expect(updated[0]).toMatchObject({
      type: 'workspace.extensions.changed',
      status: 'updated',
      name: 'test-extension',
      version: '1.2.4',
    });

    const failed = normalizeDaemonEvent(
      envelopeOf('extensions_changed', {
        refreshed: 0,
        failed: 0,
        status: 'failed',
        source: 'owner/repo',
        error: 'install failed',
      }),
    );
    expect(failed[0]).toMatchObject({
      type: 'workspace.extensions.changed',
      status: 'failed',
      source: 'owner/repo',
      error: 'install failed',
    });
  });

  it('normalizes auth_device_flow lifecycle (started → throttled → authorized)', () => {
    const started = normalizeDaemonEvent(
      envelopeOf('auth_device_flow_started', {
        deviceFlowId: 'df-1',
        providerId: 'qwen',
        expiresAt: 1_900_000_000_000,
      }),
    );
    expect(started[0]).toMatchObject({
      type: 'auth.device_flow.started',
      providerId: 'qwen',
    });

    const throttled = normalizeDaemonEvent(
      envelopeOf('auth_device_flow_throttled', {
        deviceFlowId: 'df-1',
        intervalMs: 10_000,
      }),
    );
    expect(throttled[0]).toMatchObject({
      type: 'auth.device_flow.throttled',
      intervalMs: 10_000,
    });

    const authorized = normalizeDaemonEvent(
      envelopeOf('auth_device_flow_authorized', {
        deviceFlowId: 'df-1',
        providerId: 'qwen',
        accountAlias: 'alice',
      }),
    );
    expect(authorized[0]).toMatchObject({
      type: 'auth.device_flow.authorized',
      accountAlias: 'alice',
    });
  });

  it('normalizes auth_device_flow_failed with closed-enum errorKind', () => {
    const events = normalizeDaemonEvent(
      envelopeOf('auth_device_flow_failed', {
        deviceFlowId: 'df-1',
        errorKind: 'expired_token',
        hint: 'restart the device flow',
      }),
    );
    expect(events[0]).toMatchObject({
      type: 'auth.device_flow.failed',
      errorKind: 'expired_token',
      hint: 'restart the device flow',
    });
  });

  it('keeps future auth_device_flow_failed errorKind values observable', () => {
    const events = normalizeDaemonEvent(
      envelopeOf('auth_device_flow_failed', {
        deviceFlowId: 'df-1',
        errorKind: 'future_rate_limit',
      }),
    );
    expect(events[0]).toMatchObject({
      type: 'auth.device_flow.failed',
      errorKind: 'future_rate_limit',
    });
  });

  it('falls back to debug for malformed payloads (e.g., missing required field)', () => {
    const events = normalizeDaemonEvent(
      envelopeOf('memory_changed', {
        scope: 'unknown-scope',
        filePath: '/x',
        mode: 'append',
        bytesWritten: 5,
      }),
    );
    expect(events[0]).toMatchObject({ type: 'debug' });
  });

  it('infers mcp tool provenance from `mcp__<server>__<tool>` naming', () => {
    const events = normalizeDaemonEvent({
      id: 999,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'call-1',
          name: 'mcp__github__create_issue',
          title: 'Create Issue',
          status: 'running',
        },
      },
    } as never);
    expect(events[0]).toMatchObject({
      type: 'tool.update',
      toolName: 'mcp__github__create_issue',
      provenance: 'mcp',
      serverId: 'github',
    });
  });

  it('passes through errorKind on session_died when daemon stamps it', () => {
    const events = normalizeDaemonEvent({
      id: 1,
      v: 1,
      type: 'session_died',
      data: {
        sessionId: 's',
        reason: 'ACP child crashed',
        errorKind: 'init_timeout',
      },
    } as never);
    expect(events[0]).toMatchObject({
      type: 'error',
      errorKind: 'init_timeout',
    });
  });

  it('reducer is no-op on session-meta / workspace / auth events (no transcript blocks emitted)', () => {
    let state = createDaemonTranscriptState({ now: 1 });
    state = reduceDaemonTranscriptEvents(
      state,
      [
        ...normalizeDaemonEvent(
          envelopeOf('memory_changed', {
            scope: 'workspace',
            filePath: '/x',
            mode: 'replace',
            bytesWritten: 1,
          }),
        ),
        ...normalizeDaemonEvent(
          envelopeOf('approval_mode_changed', {
            sessionId: 's',
            previous: 'default',
            next: 'plan',
            persisted: false,
          }),
        ),
        ...normalizeDaemonEvent(
          envelopeOf('auth_device_flow_started', {
            deviceFlowId: 'df',
            providerId: 'qwen',
            expiresAt: 1_900_000_000_000,
          }),
        ),
      ],
      { now: 2 },
    );
    // No transcript blocks pushed — sidechannel state subscribers handle these.
    expect(state.blocks).toEqual([]);
    // lastEventId still advanced (monotonic invariant preserved).
    expect(state.lastEventId).toBe(100);
  });
});

describe('daemon UI time schema (PR-B)', () => {
  it('extracts serverTimestamp from envelope _meta and propagates to blocks', () => {
    const eventWithMeta = normalizeDaemonEvent({
      id: 1,
      v: 1,
      type: 'session_update',
      _meta: { serverTimestamp: 1_900_000_000_000 },
      data: {
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'hi' },
        },
      },
    } as never);
    expect(eventWithMeta[0]).toMatchObject({
      type: 'assistant.text.delta',
      serverTimestamp: 1_900_000_000_000,
    });

    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      eventWithMeta,
      { now: 2 },
    );
    expect(state.blocks[0]).toMatchObject({
      kind: 'assistant',
      serverTimestamp: 1_900_000_000_000,
      clientReceivedAt: 2,
      createdAt: 2,
    });
  });

  it('extracts serverTimestamp from data._meta as fallback (sessionUpdate nested location)', () => {
    const events = normalizeDaemonEvent({
      id: 2,
      v: 1,
      type: 'session_update',
      data: {
        _meta: { serverTimestamp: 1_888_888_888_888 },
        update: {
          sessionUpdate: 'user_message_chunk',
          content: { type: 'text', text: 'hello' },
        },
      },
    } as never);
    expect(events[0]).toMatchObject({
      type: 'user.text.delta',
      serverTimestamp: 1_888_888_888_888,
    });
  });

  it('extracts serverTimestamp from ACP update _meta timestamp', () => {
    const events = normalizeDaemonEvent({
      id: 2,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          _meta: { timestamp: 1_780_905_333_596 },
          sessionUpdate: 'user_message_chunk',
          content: { type: 'text', text: 'hello' },
        },
      },
    });
    expect(events[0]).toMatchObject({
      type: 'user.text.delta',
      serverTimestamp: 1_780_905_333_596,
    });
  });

  it('prefers the nested ACP update timestamp over envelope fallbacks', () => {
    const events = normalizeDaemonEvent({
      id: 2,
      v: 1,
      type: 'session_update',
      data: {
        timestamp: 2_000,
        _meta: { timestamp: 3_000 },
        update: {
          timestamp: 4_000,
          _meta: { timestamp: 1_000 },
          sessionUpdate: 'user_message_chunk',
          content: { type: 'text', text: 'hello' },
        },
      },
    } as never);

    expect(events[0]).toMatchObject({ serverTimestamp: 1_000 });
  });

  it.each([1_780_905_333_596, '1780905333596', '2026-06-08T07:55:33.596Z'])(
    'extracts transcript-page timestamp %s',
    (timestamp) => {
      const events = normalizeDaemonEvent({
        v: 1,
        type: 'session_update',
        data: {
          timestamp,
          sessionUpdate: 'user_message_chunk',
          content: { type: 'text', text: 'hello' },
        },
      } as never);

      expect(events[0]).toMatchObject({
        type: 'user.text.delta',
        serverTimestamp: 1_780_905_333_596,
      });
    },
  );

  it('backfills serverTimestamp onto an existing text block', () => {
    let state = createDaemonTranscriptState({ now: 1 });
    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'hel' },
          },
        },
      }),
    );

    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 2,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            _meta: { timestamp: 1_780_910_319_876 },
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'lo' },
          },
        },
      }),
    );

    expect(state.blocks[0]).toMatchObject({
      kind: 'assistant',
      text: 'hello',
      eventId: 2,
      serverTimestamp: 1_780_910_319_876,
    });
  });

  it('does not let assistant.done overwrite an existing assistant timestamp', () => {
    let state = createDaemonTranscriptState({ now: 1 });
    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            _meta: { timestamp: 1_000 },
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'done' },
          },
        },
      }),
    );

    state = reduceDaemonTranscriptEvents(state, [
      {
        type: 'assistant.done',
        reason: 'end_turn',
        eventId: 2,
        serverTimestamp: 5_000,
      },
    ]);

    expect(state.blocks[0]).toMatchObject({
      kind: 'assistant',
      text: 'done',
      streaming: false,
      eventId: 2,
      serverTimestamp: 1_000,
    });
  });

  it('uses assistant.done timestamp when the active assistant block has none', () => {
    let state = createDaemonTranscriptState({ now: 1 });
    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'done' },
          },
        },
      }),
    );

    state = reduceDaemonTranscriptEvents(state, [
      {
        type: 'assistant.done',
        reason: 'end_turn',
        eventId: 2,
        serverTimestamp: 5_000,
      },
    ]);

    expect(state.blocks[0]).toMatchObject({
      kind: 'assistant',
      text: 'done',
      streaming: false,
      eventId: 2,
      serverTimestamp: 5_000,
    });
  });

  it('extracts serverTimestamp from top-level envelope field when present', () => {
    const events = normalizeDaemonEvent({
      id: 3,
      v: 1,
      type: 'model_switched',
      serverTimestamp: 1_777_777_777_777,
      data: { sessionId: 's', modelId: 'qwen-coder-flash' },
    } as never);
    expect(events[0]).toMatchObject({
      type: 'model.changed',
      serverTimestamp: 1_777_777_777_777,
    });
  });

  it('defaults serverTimestamp undefined when envelope has none (forward-compat with older daemons)', () => {
    const events = normalizeDaemonEvent({
      id: 4,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'no ts' },
        },
      },
    });
    expect(events[0]).not.toHaveProperty('serverTimestamp');
  });

  it('selectTranscriptBlocksOrderedByEventId sorts by eventId, ignoring out-of-order arrival', async () => {
    const { selectTranscriptBlocksOrderedByEventId } = await import(
      '../../src/daemon/ui/index.js'
    );
    let state = createDaemonTranscriptState({ now: 1 });
    // Push 3 blocks; insert ids in mixed arrival order (replay scenario)
    state = reduceDaemonTranscriptEvents(
      state,
      [
        ...normalizeDaemonEvent({
          id: 10,
          v: 1,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'ten' },
            },
          },
        } as never),
      ],
      { now: 2 },
    );
    // simulate a later (higher id) event arriving first, then earlier replayed
    state = reduceDaemonTranscriptEvents(
      state,
      [
        ...normalizeDaemonEvent({
          id: 20,
          v: 1,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 't',
              title: 'twenty',
              status: 'completed',
            },
          },
        } as never),
      ],
      { now: 3 },
    );
    // Append a third with id between the two (would normally arrive earlier
    // but replay delivered it out-of-order).
    state = reduceDaemonTranscriptEvents(
      state,
      [
        ...normalizeDaemonEvent({
          id: 15,
          v: 1,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'fifteen' },
            },
          },
        } as never),
      ],
      { now: 4 },
    );

    const ordered = selectTranscriptBlocksOrderedByEventId(state);
    const eventIds = ordered.map((b) => b.eventId);
    expect(eventIds).toEqual([10, 15, 20]);
  });

  it('formatBlockTimestamp prefers serverTimestamp over clientReceivedAt', async () => {
    const { formatBlockTimestamp } = await import(
      '../../src/daemon/ui/index.js'
    );
    const events = normalizeDaemonEvent({
      id: 1,
      v: 1,
      type: 'session_update',
      _meta: { serverTimestamp: 1_900_000_000_000 },
      data: {
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'x' },
        },
      },
    } as never);
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      events,
      { now: 2 },
    );
    const formatted = formatBlockTimestamp(state.blocks[0]!, {
      locale: 'en-US',
      timeZone: 'UTC',
      dateStyle: 'long',
      timeStyle: 'medium',
    });
    // 1_900_000_000_000 ms = March 17, 2030 UTC
    expect(formatted).toContain('2030');
    expect(formatted).toContain('March');
  });
});

describe('daemon UI reducer state machine (PR-E)', () => {
  it('tracks currentToolCallId as tools enter and leave in-flight', async () => {
    const { selectCurrentTool } = await import('../../src/daemon/ui/index.js');
    let state = createDaemonTranscriptState({ now: 1 });
    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'call-1',
            title: 'long task',
            status: 'running',
          },
        },
      } as never),
      { now: 2 },
    );
    expect(state.currentToolCallId).toBe('call-1');
    expect(selectCurrentTool(state)).toMatchObject({
      kind: 'tool',
      toolCallId: 'call-1',
      status: 'running',
    });

    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 2,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'call-1',
            status: 'completed',
          },
        },
      } as never),
      { now: 3 },
    );
    expect(state.currentToolCallId).toBeUndefined();
    expect(selectCurrentTool(state)).toBeUndefined();
  });

  it('falls back to another in-flight tool when the current one completes', async () => {
    const { selectCurrentTool } = await import('../../src/daemon/ui/index.js');
    let state = createDaemonTranscriptState({ now: 1 });
    state = reduceDaemonTranscriptEvents(
      state,
      [
        ...normalizeDaemonEvent({
          id: 1,
          v: 1,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 'call-a',
              title: 'first task',
              status: 'running',
            },
          },
        } as never),
        ...normalizeDaemonEvent({
          id: 2,
          v: 1,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 'call-b',
              title: 'second task',
              status: 'running',
            },
          },
        } as never),
      ],
      { now: 2 },
    );
    expect(state.currentToolCallId).toBe('call-b');

    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 3,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'call-b',
            status: 'completed',
          },
        },
      } as never),
      { now: 3 },
    );

    expect(state.currentToolCallId).toBe('call-a');
    expect(selectCurrentTool(state)).toMatchObject({ toolCallId: 'call-a' });
  });

  it('marks in-flight tools cancelled on application-layer cancellation (reason: cancelled)', () => {
    // wenshao R3 (qwen3.7-max) PR #4353: cancellation propagation now
    // scopes to application-layer reasons only — `cancelled` (explicit
    // abort) and `error`. Transport-layer reasons `stream_ended` and
    // `reconnected` no longer flip in-flight tools to cancelled,
    // because the daemon-side tool is still running and SSE replay
    // will deliver the real terminal status.
    let state = createDaemonTranscriptState({ now: 1 });
    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'call-1',
            title: 'long task',
            status: 'running',
          },
        },
      } as never),
      { now: 2 },
    );

    state = reduceDaemonTranscriptEvents(
      state,
      [{ type: 'assistant.done', reason: 'cancelled' }],
      { now: 3 },
    );

    expect(state.currentToolCallId).toBeUndefined();
    expect(state.blocks[0]).toMatchObject({
      kind: 'tool',
      status: 'cancelled',
    });
  });

  it('enters resync-required state and skips later non-terminal deltas', () => {
    let state = createDaemonTranscriptState({ now: 1 });
    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'call-1',
            title: 'long task',
            status: 'running',
          },
        },
      } as never),
      { now: 2 },
    );

    state = reduceDaemonTranscriptEvents(
      state,
      [
        ...normalizeDaemonEvent({
          id: 5,
          v: 1,
          type: 'state_resync_required',
          data: {
            reason: 'ring_evicted',
            lastDeliveredId: 1,
            earliestAvailableId: 4,
          },
        } as never),
        ...normalizeDaemonEvent({
          id: 6,
          v: 1,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'stale delta' },
            },
          },
        } as never),
      ],
      { now: 3 },
    );

    expect(state.awaitingResync).toBe(true);
    expect(state.resyncRequiredCount).toBe(1);
    expect(state.lastResyncRequired).toEqual({
      reason: 'ring_evicted',
      lastDeliveredId: 1,
      earliestAvailableId: 4,
    });
    expect(state.lastEventId).toBe(6);
    expect(state.blocks).toMatchObject([
      { kind: 'tool', status: 'cancelled' },
      {
        kind: 'error',
        text: expect.stringContaining('State resync required') as string,
      },
    ]);
    expect(JSON.stringify(state.blocks)).not.toContain('stale delta');
  });

  it('projects history truncation as status without entering resync', () => {
    const events = normalizeDaemonEvent({
      v: 1,
      type: 'history_truncated',
      data: {
        reason: 'replay_window_exceeded',
        truncatedEvents: 4,
        retainedEvents: 2,
        maxBytes: 512,
        truncatedTurns: 2,
        fullTranscriptAvailable: true,
      },
    } as never);

    expect(events).toEqual([
      expect.objectContaining({
        type: 'status',
        source: 'history_truncated',
        text: expect.stringContaining(
          'History truncated in replay history',
        ) as string,
        data: expect.objectContaining({ truncatedTurns: 2 }),
      }),
    ]);

    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      events,
      { now: 2 },
    );

    expect(state.awaitingResync).toBe(false);
    expect(state.resyncRequiredCount).toBe(0);
    expect(state.blocks).toMatchObject([
      {
        kind: 'status',
        text: expect.stringContaining('History truncated') as string,
      },
    ]);
    expect(daemonUiEventToTerminalText(events[0])).toContain(
      'History truncated',
    );
  });

  it('describes live truncation precisely and preserves structured data', () => {
    const data = {
      reason: 'replay_window_exceeded',
      scope: 'live_journal',
      truncatedEvents: 16_371,
      retainedEvents: 10_000,
      maxBytes: 8_388_608,
      maxEvents: 10_000,
      fullTranscriptAvailable: true,
    };
    const [event] = normalizeDaemonEvent({
      v: 1,
      type: 'history_truncated',
      data,
    } as never);

    expect(event).toMatchObject({
      type: 'status',
      source: 'history_truncated',
      data,
      text: expect.stringContaining(
        'kept the latest 10000 source events and dropped 16371 older source events',
      ) as string,
    });
    expect((event as { text: string }).text).toContain(
      'limits: 10000 replay entries / 8388608 bytes',
    );
    expect((event as { text: string }).text).toContain(
      'Complete content remains available after the turn finishes.',
    );
  });

  it('does not promise recovery when a full transcript is unavailable', () => {
    const [event] = normalizeDaemonEvent({
      v: 1,
      type: 'history_truncated',
      data: {
        reason: 'replay_window_exceeded',
        scope: 'live_journal',
        truncatedEvents: 1,
        retainedEvents: 2,
        maxBytes: 512,
        maxEvents: 2,
        fullTranscriptAvailable: false,
      },
    } as never);

    expect((event as { text: string }).text).toContain(
      'not available for automatic recovery',
    );
    expect((event as { text: string }).text).not.toContain(
      'remains available after the turn finishes',
    );
  });

  it('does not infer replay ownership for a future truncation scope', () => {
    const [event] = normalizeDaemonEvent({
      v: 1,
      type: 'history_truncated',
      data: {
        reason: 'replay_window_exceeded',
        scope: 'future_scope',
        truncatedEvents: 1,
        retainedEvents: 2,
        maxBytes: 512,
        fullTranscriptAvailable: true,
      },
    } as never);

    expect((event as { text: string }).text).toContain('History truncated:');
    expect((event as { text: string }).text).not.toContain('live turn');
    expect((event as { text: string }).text).not.toContain('replay history');
  });

  it('routes malformed history truncation payloads to debug', () => {
    const events = normalizeDaemonEvent({
      v: 1,
      type: 'history_truncated',
      data: {
        reason: 'replay_window_exceeded',
        truncatedEvents: '4',
        retainedEvents: 2,
        maxBytes: 512,
        fullTranscriptAvailable: true,
      },
    } as never);

    expect(events).toEqual([
      expect.objectContaining({
        type: 'debug',
        text: 'history_truncated: malformed history_truncated payload',
      }),
    ]);
  });

  it('routes malformed optional history truncation fields to debug', () => {
    for (const extra of [{ scope: 5 }, { maxEvents: -1 }, { maxEvents: 1.5 }]) {
      const events = normalizeDaemonEvent({
        v: 1,
        type: 'history_truncated',
        data: {
          reason: 'replay_window_exceeded',
          truncatedEvents: 4,
          retainedEvents: 2,
          maxBytes: 512,
          fullTranscriptAvailable: true,
          ...extra,
        },
      } as never);
      expect(events).toEqual([
        expect.objectContaining({
          type: 'debug',
          text: 'history_truncated: malformed history_truncated payload',
        }),
      ]);
    }
  });

  it('mirrors approval mode from session.approval_mode.changed event', async () => {
    const { selectApprovalMode } = await import('../../src/daemon/ui/index.js');
    let state = createDaemonTranscriptState({ now: 1 });
    expect(selectApprovalMode(state)).toBeUndefined();

    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 1,
        v: 1,
        type: 'approval_mode_changed',
        data: {
          sessionId: 's',
          previous: 'default',
          next: 'plan',
          persisted: false,
        },
      } as never),
      { now: 2 },
    );
    expect(state.approvalMode).toBe('plan');
    expect(selectApprovalMode(state)).toBe('plan');

    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 2,
        v: 1,
        type: 'approval_mode_changed',
        data: {
          sessionId: 's',
          previous: 'plan',
          next: 'yolo',
          persisted: true,
        },
      } as never),
      { now: 3 },
    );
    expect(selectApprovalMode(state)).toBe('yolo');
  });

  it('propagates cancellation to in-flight tool blocks on assistant.done with reason=cancelled', () => {
    let state = createDaemonTranscriptState({ now: 1 });

    // Two tools in flight + one already completed
    state = reduceDaemonTranscriptEvents(
      state,
      [
        ...normalizeDaemonEvent({
          id: 1,
          v: 1,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 'a',
              title: 'A',
              status: 'running',
            },
          },
        } as never),
        ...normalizeDaemonEvent({
          id: 2,
          v: 1,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 'b',
              title: 'B',
              status: 'pending',
            },
          },
        } as never),
        ...normalizeDaemonEvent({
          id: 3,
          v: 1,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 'c',
              title: 'C',
              status: 'completed',
            },
          },
        } as never),
      ],
      { now: 2 },
    );

    // Cancel — propagation should mark a/b as cancelled, leave c untouched.
    state = reduceDaemonTranscriptEvents(
      state,
      [{ type: 'assistant.done', reason: 'cancelled' }],
      { now: 3 },
    );

    const toolBlocks = state.blocks.filter(
      (b): b is Extract<DaemonTranscriptBlock, { kind: 'tool' }> =>
        b.kind === 'tool',
    );
    const a = toolBlocks.find((b) => b.toolCallId === 'a')!;
    const b = toolBlocks.find((b2) => b2.toolCallId === 'b')!;
    const c = toolBlocks.find((b3) => b3.toolCallId === 'c')!;
    expect(a.status).toBe('cancelled');
    expect(b.status).toBe('cancelled');
    expect(c.status).toBe('completed');
    expect(state.currentToolCallId).toBeUndefined();
  });

  it('forward-compat: unknown tool status does NOT clear currentToolCallId', () => {
    let state = createDaemonTranscriptState({ now: 1 });
    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'a',
            title: 'A',
            status: 'running',
          },
        },
      } as never),
      { now: 2 },
    );
    expect(state.currentToolCallId).toBe('a');

    // Daemon emits a future 'paused' status the SDK doesn't know.
    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 2,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'a',
            status: 'paused',
          },
        },
      } as never),
      { now: 3 },
    );
    // currentToolCallId should remain — unknown status is forward-compat.
    expect(state.currentToolCallId).toBe('a');
  });

  it('explicit assistant.done without reason does NOT propagate cancellation', () => {
    let state = createDaemonTranscriptState({ now: 1 });
    state = reduceDaemonTranscriptEvents(
      state,
      [
        ...normalizeDaemonEvent({
          id: 1,
          v: 1,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 'a',
              title: 'A',
              status: 'running',
            },
          },
        } as never),
      ],
      { now: 2 },
    );
    state = reduceDaemonTranscriptEvents(
      state,
      [{ type: 'assistant.done', reason: 'end_turn' }],
      { now: 3 },
    );
    const toolBlock = state.blocks.find(
      (b): b is Extract<DaemonTranscriptBlock, { kind: 'tool' }> =>
        b.kind === 'tool',
    )!;
    expect(toolBlock.status).toBe('running');
    expect(state.currentToolCallId).toBe('a');
  });
});

describe('daemon UI tool preview taxonomy (PR-C)', () => {
  it('detects file_diff from Anthropic-style oldText/newText', () => {
    const preview = createDaemonToolPreview({
      path: '/work/foo.ts',
      oldText: 'const x = 1',
      newText: 'const x = 2',
    });
    expect(preview).toMatchObject({
      kind: 'file_diff',
      path: '/work/foo.ts',
      oldText: 'const x = 1',
      newText: 'const x = 2',
    });
  });

  it('detects file_diff from qwen edit old_string/new_string args', () => {
    expect(
      createDaemonToolPreview(
        {
          file_path: '/work/foo.ts',
          old_string: 'const x = 1',
          new_string: 'const x = 2',
        },
        { toolName: 'edit' },
      ),
    ).toMatchObject({
      kind: 'file_diff',
      path: '/work/foo.ts',
      oldText: 'const x = 1',
      newText: 'const x = 2',
    });
  });

  it('detects file_diff from patch text', () => {
    const preview = createDaemonToolPreview({
      filePath: '/work/bar.ts',
      patch: '--- a/bar.ts\n+++ b/bar.ts\n@@ -1 +1 @@\n-old\n+new\n',
    });
    expect(preview).toMatchObject({
      kind: 'file_diff',
      path: '/work/bar.ts',
      patch: expect.stringContaining('---') as string,
    });
  });

  it('detects file_read from tool name + range (lineRange)', () => {
    const preview = createDaemonToolPreview(
      { path: '/work/x.md', lineRange: [10, 20] },
      { toolName: 'Read' },
    );
    expect(preview).toMatchObject({
      kind: 'file_read',
      path: '/work/x.md',
      range: [10, 20],
    });
  });

  it('detects file_read from offset/limit pair with 1-based range conversion', () => {
    // wenshao R4 (qwen3.7-max): `range` is 1-based inclusive per the
    // `DaemonToolPreview.file_read` type doc. The detector converts
    // daemon-emitted 0-based offset+limit to that contract. For
    // offset=100, limit=50 the displayed range is "lines 101-150".
    const preview = createDaemonToolPreview(
      { path: '/work/y.md', offset: 100, limit: 50 },
      { toolName: 'View' },
    );
    expect(preview).toMatchObject({
      kind: 'file_read',
      path: '/work/y.md',
      range: [101, 150],
    });
  });

  it('detects web_fetch from URL with scheme', () => {
    const preview = createDaemonToolPreview({
      url: 'https://api.example.com/data',
      method: 'POST',
    });
    expect(preview).toMatchObject({
      kind: 'web_fetch',
      url: 'https://api.example.com/data',
      method: 'POST',
    });
  });

  it('does NOT detect web_fetch from relative URL (no scheme)', () => {
    const preview = createDaemonToolPreview({
      url: '/relative/path',
    });
    expect(preview.kind).not.toBe('web_fetch');
  });

  it('detects mcp_invocation from mcp__<server>__<tool> naming', () => {
    const preview = createDaemonToolPreview(
      { arguments: { issueTitle: 'Bug report' } },
      { toolName: 'mcp__github__create_issue' },
    );
    expect(preview).toMatchObject({
      kind: 'mcp_invocation',
      serverId: 'github',
      toolName: 'create_issue',
    });
    expect((preview as { argsSummary?: string }).argsSummary).toContain(
      'issueTitle',
    );
  });

  it('keeps structured MCP argument summaries redacted and single-line', () => {
    const preview = createDaemonToolPreview(
      {
        arguments: {
          issue: {
            title: 'Bug report',
            apiKey: 'CHAT_TRANSCRIPT_TEST_SECRET_DO_NOT_EXPORT',
          },
        },
      },
      { toolName: 'mcp__github__create_issue' },
    );

    expect(preview).toMatchObject({
      kind: 'mcp_invocation',
      argsSummary: 'issue={"title":"Bug report","apiKey":"[redacted]"}',
    });
    expect((preview as { argsSummary?: string }).argsSummary).not.toContain(
      '\n',
    );
  });

  it('redacts sensitive MCP arguments from the typed preview', () => {
    const preview = createDaemonToolPreview(
      { arguments: { apiKey: 'CHAT_TRANSCRIPT_TEST_SECRET_DO_NOT_EXPORT' } },
      { toolName: 'mcp__github__create_issue' },
    );

    expect(preview).toMatchObject({
      kind: 'mcp_invocation',
      argsSummary: 'apiKey=[redacted]',
    });
    expect(JSON.stringify(preview)).not.toContain(
      'CHAT_TRANSCRIPT_TEST_SECRET_DO_NOT_EXPORT',
    );
  });

  it('bounds typed tool result text before duplicating renderer content', () => {
    const content = (text: string) => [
      { type: 'content', content: { type: 'text', text } },
    ];

    expect(
      createDaemonToolResultPreview(undefined, content('visible')),
    ).toEqual({ kind: 'text', text: 'visible' });
    expect(
      createDaemonToolResultPreview(undefined, content('x'.repeat(100_001))),
    ).toBeUndefined();
  });

  it.each([false, true])(
    'retains structured shell metadata while bounding large preview text: %s',
    (large) => {
      const text = large ? 'output '.repeat(100_000) : '';
      const result = {
        type: 'shell_result',
        version: 1,
        text,
        output: text,
        directory: '/workspace',
        exitCode: null,
        signal: 15,
        pid: 42,
        error: large ? 'error '.repeat(30_000) : null,
        outcome: 'cancelled',
        notices: ['Cancelled by user', text],
        truncated: false,
        outputFiles: ['/tmp/output.log'],
      };
      const preview = createDaemonToolResultPreview({
        ...result,
        internalPayload: 'x'.repeat(200_000),
      });
      expect(preview).not.toHaveProperty('result.internalPayload');
      expect(preview?.kind).toBe('shell_result');
      if (preview?.kind !== 'shell_result')
        throw new Error('Missing shell preview');
      expect(preview.result).toMatchObject({
        type: 'shell_result',
        version: 1,
        directory: '/workspace',
        exitCode: null,
        signal: 15,
        pid: 42,
        outcome: 'cancelled',
        notices: ['Cancelled by user', expect.any(String)],
        truncated: large,
        outputFiles: ['/tmp/output.log'],
      });
      const retainedText = [
        preview.result.text,
        preview.result.output,
        preview.result.error ?? '',
        ...preview.result.notices,
        preview.result.directory,
        ...preview.result.outputFiles,
      ].join('');
      expect(retainedText.length).toBeLessThanOrEqual(100_000);
      if (large) {
        expect(preview.result.output.length).toBeGreaterThan(0);
        expect(preview.result.output.length).toBeLessThan(text.length);
        expect(text.startsWith(preview.result.output)).toBe(true);
      } else {
        expect(preview.result).toEqual(result);
      }
      expect(result.truncated).toBe(false);
      expect(result.output).toBe(text);
    },
  );

  it('does not split emoji at an odd structured shell preview boundary', () => {
    const text = '😀'.repeat(100_000);
    const preview = createDaemonToolResultPreview({
      type: 'shell_result',
      version: 1,
      text,
      output: text,
      directory: 'xx',
      exitCode: 0,
      signal: null,
      pid: 42,
      error: null,
      outcome: 'completed',
      notices: [],
      truncated: false,
      outputFiles: [],
    });
    expect(preview?.kind).toBe('shell_result');
    if (preview?.kind !== 'shell_result')
      throw new Error('Missing shell preview');
    expect(preview.result.truncated).toBe(true);
    for (const value of [preview.result.text, preview.result.output]) {
      expect(value.length).toBeGreaterThan(0);
      expect(value.length).toBeLessThanOrEqual(49_999);
      expect(Buffer.from(value, 'utf8').toString('utf8')).toBe(value);
      expect(value).not.toContain('\uFFFD');
      expect(value.length % 2).toBe(0);
    }
  });

  it('preserves bounded question answer pairs without unknown raw fields', () => {
    const output = {
      type: 'ask_user_question_answers',
      text: 'Question A: first\n**B**: embedded',
      answers: [
        {
          question: 'Question A?',
          answer: 'first\n**B**: embedded',
          secret: 'do not retain',
        },
      ],
      secret: 'do not retain',
    };
    expect(createDaemonToolResultPreview(output)).toEqual({
      kind: 'question_answers',
      text: output.text,
      answers: [{ question: 'Question A?', answer: 'first\n**B**: embedded' }],
    });
    for (const answers of [
      [{ question: 'Question A?', answer: 42 }],
      [{ question: 'Question A?', answer: 'x'.repeat(100_000) }],
      Array.from({ length: 1_001 }, () => ({ question: '', answer: '' })),
    ]) {
      expect(createDaemonToolResultPreview({ ...output, answers })).toEqual({
        kind: 'text',
        text: output.text,
      });
    }
    expect(
      createDaemonToolResultPreview({ ...output, text: 'x'.repeat(100_001) }),
    ).toBeUndefined();
  });

  it('does not retain a stale result preview when a later result is unsafe to preview', () => {
    let state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      [
        {
          type: 'tool.update',
          toolCallId: 'preview-replaced',
          status: 'running',
          resultPreview: { kind: 'text', text: 'partial result' },
        },
      ],
      { now: 2 },
    );

    state = reduceDaemonTranscriptEvents(
      state,
      [
        {
          type: 'tool.update',
          toolCallId: 'preview-replaced',
          status: 'completed',
          content: [
            {
              type: 'content',
              content: { type: 'text', text: 'x'.repeat(100_001) },
            },
          ],
        },
      ],
      { now: 3 },
    );

    expect(state.blocks[0]).not.toHaveProperty('resultPreview');
  });

  it('normalizes trusted replay result previews within the size limit', () => {
    const normalize = (text: string) =>
      normalizeDaemonEvent({
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'preview-1',
            status: 'completed',
            _meta: { qwenTranscript: { resultPreviewText: text } },
          },
        },
      });

    expect(normalize('Visible')).toMatchObject([
      {
        type: 'tool.update',
        resultPreview: { kind: 'text', text: 'Visible' },
      },
    ]);
    expect(normalize('x'.repeat(100_001))[0]).not.toHaveProperty(
      'resultPreview',
    );
  });

  it('drops negative todo revisions from the typed preview', () => {
    const preview = createDaemonToolPreview(
      {
        entries: [{ id: 'todo-1', content: 'Implement', status: 'pending' }],
        plan: { id: 'plan-1', revision: -1 },
      },
      { toolName: 'todo_write' },
    );

    expect(preview).toMatchObject({
      kind: 'todo_list',
      planId: 'plan-1',
    });
    expect(preview).not.toHaveProperty('revision');
  });

  it('keeps the legacy runtime summary for typed todo previews', () => {
    const preview = createDaemonToolPreview(
      {
        entries: [{ content: 'Implement', status: 'pending' }],
        plan: { id: 'plan-1', revision: 1 },
      },
      { toolName: 'todo_write' },
    );
    const block = {
      id: 'tool-1',
      kind: 'tool',
      toolCallId: 'todo-1',
      title: 'Update plan',
      status: 'completed',
      preview,
      clientReceivedAt: 0,
      createdAt: 0,
      updatedAt: 0,
    } satisfies DaemonTranscriptBlock;

    expect(daemonBlockToMarkdown(block)).toContain(String.raw`_todo\_write_`);
    expect(daemonBlockToPlainText(block)).toContain('todo_write');
  });

  it('marks an invalid todo status as a lossy preview', () => {
    for (const status of [true, 1, ' ']) {
      const preview = createDaemonToolPreview(
        { entries: [{ content: 'Implement', status }] },
        { toolName: 'todo_write' },
      );

      expect(preview).toMatchObject({
        kind: 'todo_list',
        entries: [{ content: 'Implement', status: 'pending' }],
        truncated: true,
      });
    }
  });

  it.each([123, ' '])('marks an invalid todo id %j as truncated', (id) => {
    const preview = createDaemonToolPreview(
      {
        entries: [
          { id, content: 'Implement', status: 'pending' },
          {
            id: 'todo-2',
            content: 'Verify',
            status: 'pending',
            blockedBy: ['123'],
          },
        ],
      },
      { toolName: 'todo_write' },
    );

    expect(preview).toMatchObject({
      kind: 'todo_list',
      truncated: true,
      entries: [{ id: 'plan-0' }, { id: 'todo-2', blockedBy: ['123'] }],
    });
  });

  it('keeps synthesized todo ids unique from authored ids', () => {
    const preview = createDaemonToolPreview(
      {
        entries: [
          { id: 'plan-1', content: 'Authored', status: 'pending' },
          { content: 'Synthesized', status: 'pending' },
        ],
      },
      { toolName: 'todo_write' },
    );
    const ids =
      preview.kind === 'todo_list' ? preview.entries.map((e) => e.id) : [];

    expect(ids).toEqual(['plan-1', 'plan-1-s']);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('keeps truncated todo id fallbacks unique from authored ids', () => {
    const preview = createDaemonToolPreview(
      {
        entries: [
          {
            id: 'x'.repeat(513),
            content: 'Truncated',
            status: 'pending',
          },
          { id: 'plan-0', content: 'Authored', status: 'pending' },
        ],
      },
      { toolName: 'todo_write' },
    );
    const ids =
      preview.kind === 'todo_list' ? preview.entries.map((e) => e.id) : [];

    expect(ids).toEqual(['plan-0-s', 'plan-0']);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it.each([{ revision: 1 }, ' '])(
    'marks an invalid todo plan id %j as truncated',
    (planId) => {
      const preview = createDaemonToolPreview(
        {
          entries: [{ id: 'todo-1', content: 'Implement', status: 'pending' }],
          planId,
        },
        { toolName: 'todo_write' },
      );

      expect(preview).toMatchObject({ kind: 'todo_list', truncated: true });
      expect(preview).not.toHaveProperty('planId');
    },
  );

  it('marks an invalid higher-priority todo plan id as truncated', () => {
    const preview = createDaemonToolPreview(
      {
        entries: [{ id: 'todo-1', content: 'Implement', status: 'pending' }],
        _meta: { qwenTodoPlan: { id: { invalid: true } } },
        plan: { id: 'fallback-plan' },
      },
      { toolName: 'todo_write' },
    );

    expect(preview).toMatchObject({
      kind: 'todo_list',
      planId: 'fallback-plan',
      truncated: true,
    });
  });

  it('bounds cumulative todo preview text', () => {
    const preview = createDaemonToolPreview(
      {
        entries: [
          { content: 'a'.repeat(60_000), status: 'pending' },
          { content: 'b'.repeat(60_000), status: 'pending' },
          { content: 'not retained', status: 'pending' },
        ],
      },
      { toolName: 'todo_write' },
    );

    expect(preview).toMatchObject({
      kind: 'todo_list',
      truncated: true,
    });
    expect(
      preview.kind === 'todo_list'
        ? preview.entries.reduce(
            (total, entry) => total + entry.content.length,
            0,
          )
        : 0,
    ).toBe(100_000);
  });

  it('bounds cumulative todo dependency inputs', () => {
    const preview = createDaemonToolPreview(
      {
        entries: [
          {
            content: 'Implement',
            status: 'pending',
            _meta: {
              qwenTodo: {
                id: 'todo-1',
                blockedBy: Array.from(
                  { length: 1_001 },
                  (_, index) => `todo-${index + 2}`,
                ),
              },
            },
          },
        ],
      },
      { toolName: 'todo_write' },
    );

    expect(preview).toMatchObject({
      kind: 'todo_list',
      truncated: true,
    });
    expect(
      preview.kind === 'todo_list' ? preview.entries[0]?.blockedBy?.length : 0,
    ).toBe(1_000);
  });

  it('preserves top-level todo result dependencies and revision', () => {
    const preview = createDaemonToolResultPreview(
      {
        todos: [
          {
            id: 'todo-2',
            content: 'Implement',
            status: 'in_progress',
            blockedBy: ['todo-1'],
          },
        ],
        planId: 'plan-1',
        revision: 3,
      },
      undefined,
      { toolName: 'todo_write' },
    );

    expect(preview).toEqual({
      kind: 'todo_list',
      entries: [
        {
          id: 'todo-2',
          content: 'Implement',
          status: 'in_progress',
          blockedBy: ['todo-1'],
        },
      ],
      planId: 'plan-1',
      revision: 3,
    });
  });

  it('mcp_invocation takes priority over file_diff (more specific)', () => {
    // Even if the input shape happens to match file_diff (e.g., an MCP
    // tool that edits files), MCP provenance wins.
    const preview = createDaemonToolPreview(
      {
        path: '/x',
        oldText: 'a',
        newText: 'b',
      },
      { toolName: 'mcp__editor__patch_file' },
    );
    expect(preview.kind).toBe('mcp_invocation');
  });

  it('falls back to command preview when no specific shape matches', () => {
    const preview = createDaemonToolPreview({
      command: 'npm test',
      cwd: '/work',
    });
    expect(preview).toMatchObject({
      kind: 'command',
      command: 'npm test',
      cwd: '/work',
    });
  });
});

describe('daemon UI content extraction (PR-C)', () => {
  it('extractContentPart returns text for string', async () => {
    const { extractContentPart } = await import('../../src/daemon/ui/index.js');
    expect(extractContentPart('hello')).toEqual({
      kind: 'text',
      text: 'hello',
    });
  });

  it('extractContentPart returns text for { type: "text" } object', async () => {
    const { extractContentPart } = await import('../../src/daemon/ui/index.js');
    expect(extractContentPart({ type: 'text', text: 'hi' })).toEqual({
      kind: 'text',
      text: 'hi',
    });
  });

  it('extractContentPart returns image with source.url', async () => {
    const { extractContentPart } = await import('../../src/daemon/ui/index.js');
    const part = extractContentPart({
      type: 'image',
      mediaType: 'image/png',
      source: { url: 'https://example.com/img.png' },
    });
    expect(part).toMatchObject({
      kind: 'image',
      mediaType: 'image/png',
      source: { url: 'https://example.com/img.png' },
    });
  });

  it('extractContentPart returns audio with source.data', async () => {
    const { extractContentPart } = await import('../../src/daemon/ui/index.js');
    const part = extractContentPart({
      type: 'audio',
      mediaType: 'audio/mpeg',
      source: { data: 'base64-blob' },
    });
    expect(part).toMatchObject({
      kind: 'audio',
      mediaType: 'audio/mpeg',
      source: { data: 'base64-blob' },
    });
  });

  it('extractContentPart returns resource with uri', async () => {
    const { extractContentPart } = await import('../../src/daemon/ui/index.js');
    const part = extractContentPart({
      type: 'resource',
      uri: 'file:///work/README.md',
      description: 'Project readme',
    });
    expect(part).toMatchObject({
      kind: 'resource',
      uri: 'file:///work/README.md',
      description: 'Project readme',
    });
  });

  it('extractContentPart returns undefined for unknown content type', async () => {
    const { extractContentPart } = await import('../../src/daemon/ui/index.js');
    expect(
      extractContentPart({ type: 'video', source: { url: 'x' } }),
    ).toBeUndefined();
  });

  it('extractContentPart returns undefined for image without source', async () => {
    const { extractContentPart } = await import('../../src/daemon/ui/index.js');
    expect(extractContentPart({ type: 'image' })).toBeUndefined();
  });
});

describe('daemon UI render contract (PR-D)', () => {
  it('daemonBlockToMarkdown renders user/assistant/tool/shell/permission/error', async () => {
    const { daemonBlockToMarkdown } = await import(
      '../../src/daemon/ui/index.js'
    );
    let state = createDaemonTranscriptState({ now: 1 });
    state = appendLocalUserTranscriptMessage(state, 'hello', { now: 2 });
    state = reduceDaemonTranscriptEvents(
      state,
      [
        ...normalizeDaemonEvent({
          id: 1,
          v: 1,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'hi there' },
            },
          },
        } as never),
      ],
      { now: 3 },
    );
    const userMd = daemonBlockToMarkdown(state.blocks[0]!);
    const assistantMd = daemonBlockToMarkdown(state.blocks[1]!);
    expect(userMd).toContain('**You**');
    expect(userMd).toContain('hello');
    expect(assistantMd).toContain('hi there');
  });

  it('daemonBlockToMarkdown renders file_diff preview as unified diff', async () => {
    const { daemonBlockToMarkdown } = await import(
      '../../src/daemon/ui/index.js'
    );
    let state = createDaemonTranscriptState({ now: 1 });
    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'edit-1',
            title: 'Edit foo.ts',
            status: 'completed',
            rawInput: {
              path: '/work/foo.ts',
              oldText: 'const x = 1',
              newText: 'const x = 2',
            },
          },
        },
      } as never),
      { now: 2 },
    );
    const md = daemonBlockToMarkdown(state.blocks[0]!);
    expect(md).toContain('Edit `/work/foo.ts`');
    expect(md).toContain('```diff');
    expect(md).toContain('- const x = 1');
    expect(md).toContain('+ const x = 2');
  });

  it('daemonBlockToMarkdown uses longer fences for embedded backticks', async () => {
    const { daemonToolPreviewToMarkdown } = await import(
      '../../src/daemon/ui/index.js'
    );
    const md = daemonToolPreviewToMarkdown({
      kind: 'command',
      command: 'printf "```\\n"',
    });

    expect(md).toMatch(/^````bash\n/);
    expect(md).toContain('printf "```\\n"');
    expect(md).toMatch(/\n````$/);
  });

  it('daemonBlockToMarkdown renders mcp_invocation preview with server::tool', async () => {
    const { daemonBlockToMarkdown } = await import(
      '../../src/daemon/ui/index.js'
    );
    let state = createDaemonTranscriptState({ now: 1 });
    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'mcp-1',
            title: 'Create Issue',
            status: 'completed',
            name: 'mcp__github__create_issue',
          },
        },
      } as never),
      { now: 2 },
    );
    const md = daemonBlockToMarkdown(state.blocks[0]!);
    expect(md).toContain('github::create_issue');
  });

  it('daemonBlockToHtml escapes special characters in user/assistant content', async () => {
    const { daemonBlockToHtml } = await import('../../src/daemon/ui/index.js');
    let state = createDaemonTranscriptState({ now: 1 });
    state = appendLocalUserTranscriptMessage(
      state,
      '<script>alert("xss")</script>',
      { now: 2 },
    );
    const html = daemonBlockToHtml(state.blocks[0]!);
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;');
    expect(html).toContain('&quot;');
  });

  it('daemonBlockToHtml sanitizes terminal escape sequences in content', async () => {
    const { daemonBlockToHtml } = await import('../../src/daemon/ui/index.js');
    let state = createDaemonTranscriptState({ now: 1 });
    // Inject ANSI red color escape — should be stripped by sanitizeTerminalText
    state = appendLocalUserTranscriptMessage(
      state,
      '\x1b[31mhostile\x1b[0m text',
      {
        now: 2,
      },
    );
    const html = daemonBlockToHtml(state.blocks[0]!);
    expect(html).not.toContain('\x1b[');
    expect(html).toContain('hostile');
  });

  it('daemonBlockToHtml emits error blocks with role=alert', async () => {
    const { daemonBlockToHtml } = await import('../../src/daemon/ui/index.js');
    let state = createDaemonTranscriptState({ now: 1 });
    state = reduceDaemonTranscriptEvents(
      state,
      [{ type: 'error', text: 'auth required', recoverable: true }],
      { now: 2 },
    );
    const html = daemonBlockToHtml(state.blocks[0]!);
    expect(html).toContain('role="alert"');
    expect(html).toContain('daemon-error');
  });

  it('daemonBlockToPlainText drops markdown / html, suitable for copy-paste', async () => {
    const { daemonBlockToPlainText } = await import(
      '../../src/daemon/ui/index.js'
    );
    let state = createDaemonTranscriptState({ now: 1 });
    state = reduceDaemonTranscriptEvents(
      state,
      [{ type: 'error', text: 'session died' }],
      { now: 2 },
    );
    const plain = daemonBlockToPlainText(state.blocks[0]!);
    expect(plain).toBe('[error] session died');
    expect(plain).not.toContain('[!');
  });

  it('maxFieldLength truncates with ellipsis', async () => {
    const { daemonBlockToMarkdown } = await import(
      '../../src/daemon/ui/index.js'
    );
    let state = createDaemonTranscriptState({ now: 1 });
    state = appendLocalUserTranscriptMessage(state, 'X'.repeat(200), {
      now: 2,
    });
    const md = daemonBlockToMarkdown(state.blocks[0]!, {
      maxFieldLength: 50,
    });
    expect(md).toContain('… [truncated]');
    expect(md.length).toBeLessThan(200);
  });

  it('sanitizeUrls strips token query params in web_fetch preview', async () => {
    const { daemonToolPreviewToMarkdown } = await import(
      '../../src/daemon/ui/index.js'
    );
    const md = daemonToolPreviewToMarkdown(
      {
        kind: 'web_fetch',
        url: 'https://api.example.com/data?token=secret123&q=hi',
      },
      { sanitizeUrls: true },
    );
    expect(md).not.toContain('secret123');
    expect(md).toContain('q=hi');
  });

  it('sanitizeUrls rejects unsafe protocols and parse failures', async () => {
    const { daemonToolPreviewToMarkdown } = await import(
      '../../src/daemon/ui/index.js'
    );
    expect(
      daemonToolPreviewToMarkdown(
        { kind: 'web_fetch', url: 'javascript:alert(1)' },
        { sanitizeUrls: true },
      ),
    ).toBe('GET `#`');
    expect(
      daemonToolPreviewToMarkdown(
        { kind: 'web_fetch', url: 'http://[bad-url' },
        { sanitizeUrls: true },
      ),
    ).toBe('GET `#`');
  });

  it('sanitizeUrls strips common auth query params', async () => {
    const { daemonToolPreviewToMarkdown } = await import(
      '../../src/daemon/ui/index.js'
    );
    const md = daemonToolPreviewToMarkdown(
      {
        kind: 'web_fetch',
        url: 'https://api.example.com/data?access_token=a&api_key=b&session_id=c&q=ok',
      },
      { sanitizeUrls: true },
    );
    expect(md).not.toContain('access_token');
    expect(md).not.toContain('api_key');
    expect(md).not.toContain('session_id');
    expect(md).toContain('q=ok');
  });

  it('daemonBlockToMarkdown strips ANSI and bidi controls', async () => {
    const { daemonBlockToMarkdown } = await import(
      '../../src/daemon/ui/index.js'
    );
    let state = createDaemonTranscriptState({ now: 1 });
    state = appendLocalUserTranscriptMessage(
      state,
      '\x1b[31mred\x1b[0m \u202Eevil',
      { now: 2 },
    );
    const md = daemonBlockToMarkdown(state.blocks[0]!);
    expect(md).toContain('red evil');
    expect(md).not.toContain('\x1b[');
    expect(md).not.toContain('\u202E');
  });

  it('daemonToolPreviewToMarkdown escapes inline metadata delimiters', async () => {
    const { daemonToolPreviewToMarkdown } = await import(
      '../../src/daemon/ui/index.js'
    );
    const md = daemonToolPreviewToMarkdown({
      kind: 'file_read',
      path: '` <img src=x onerror=alert(1)> `',
    });
    expect(md).toBe('Read `` ` <img src=x onerror=alert(1)> ` ``');
  });

  it('custom sanitizer replaces default escaping', async () => {
    const { daemonBlockToHtml } = await import('../../src/daemon/ui/index.js');
    let state = createDaemonTranscriptState({ now: 1 });
    state = appendLocalUserTranscriptMessage(state, '<b>bold</b>', {
      now: 2,
    });
    const html = daemonBlockToHtml(state.blocks[0]!, {
      sanitizer: (raw) => raw.replace(/<[^>]+>/g, ''),
    });
    // Custom sanitizer strips ALL tags including content tags — verify bold
    // text remains but '<b>' itself is gone.
    expect(html).toContain('bold');
    expect(html).not.toContain('<b>');
  });
});

describe('daemon UI tool preview taxonomy — long-tail kinds (PR-F)', () => {
  it('detects subagent_delegation from Anthropic-style Task tool', () => {
    const preview = createDaemonToolPreview(
      {
        subagent_type: 'code-reviewer',
        prompt: 'Review the auth module',
        description: 'Security review',
      },
      { toolName: 'Task' },
    );
    expect(preview).toMatchObject({
      kind: 'subagent_delegation',
      agentName: 'code-reviewer',
      task: 'Review the auth module',
    });
  });

  it('detects search from grep-style toolName + results array', () => {
    const preview = createDaemonToolPreview(
      {
        query: 'TODO',
        results: ['src/foo.ts:12', 'src/bar.ts:45', 'src/baz.ts:78'],
      },
      { toolName: 'grep' },
    );
    expect(preview).toMatchObject({
      kind: 'search',
      query: 'TODO',
      resultCount: 3,
    });
    expect((preview as { top?: string[] }).top).toEqual([
      'src/foo.ts:12',
      'src/bar.ts:45',
      'src/baz.ts:78',
    ]);
  });

  it('detects search with object-shaped results', () => {
    const preview = createDaemonToolPreview(
      {
        query: 'auth',
        resultCount: 12,
        matches: [
          { path: 'src/auth.ts', text: 'export function auth() {' },
          { path: 'tests/auth.test.ts', text: 'describe(...)' },
        ],
      },
      { toolName: 'ripgrep' },
    );
    expect(preview).toMatchObject({
      kind: 'search',
      query: 'auth',
      resultCount: 12,
    });
    expect((preview as { top?: string[] }).top).toContain('src/auth.ts');
  });

  it('detects image_generation from dalle-style toolName + prompt', () => {
    const preview = createDaemonToolPreview(
      {
        prompt: 'A purple sunset over mountains',
        model: 'dall-e-3',
        url: 'https://cdn.example.com/img.png',
      },
      { toolName: 'dalle3_generate' },
    );
    expect(preview).toMatchObject({
      kind: 'image_generation',
      prompt: 'A purple sunset over mountains',
      model: 'dall-e-3',
      thumbnailUrl: 'https://cdn.example.com/img.png',
    });
  });

  it('detects code_block from explicit language + code', () => {
    const preview = createDaemonToolPreview(
      {
        language: 'typescript',
        code: 'const x: number = 1;',
        origin: 'src/example.ts:42',
      },
      { toolName: 'snippet' },
    );
    expect(preview).toMatchObject({
      kind: 'code_block',
      language: 'typescript',
      origin: 'src/example.ts:42',
    });
  });

  it('detects code_block from REPL toolName even without explicit language', () => {
    const preview = createDaemonToolPreview(
      { code: 'print("hi")' },
      { toolName: 'python_repl' },
    );
    expect(preview).toMatchObject({
      kind: 'code_block',
      code: 'print("hi")',
    });
  });

  it('detects tabular from explicit columns + rows shape', () => {
    const preview = createDaemonToolPreview({
      columns: ['name', 'age', 'role'],
      rows: [
        ['Alice', '30', 'engineer'],
        ['Bob', '25', 'designer'],
      ],
    });
    expect(preview).toMatchObject({
      kind: 'tabular',
      columns: ['name', 'age', 'role'],
      rows: [
        ['Alice', '30', 'engineer'],
        ['Bob', '25', 'designer'],
      ],
    });
  });

  it('detects tabular from legacy data: Array<Record<>> shape', () => {
    const preview = createDaemonToolPreview({
      data: [
        { name: 'Alice', age: 30 },
        { name: 'Bob', age: 25 },
      ],
    });
    expect(preview).toMatchObject({
      kind: 'tabular',
      columns: ['name', 'age'],
    });
    expect((preview as { rows: unknown[] }).rows.length).toBe(2);
  });

  it('caps tabular rows at 50 and stamps totalRows', () => {
    const data = Array.from({ length: 200 }, (_, i) => ({
      id: i,
      name: `row-${i}`,
    }));
    const preview = createDaemonToolPreview({ data });
    expect(preview).toMatchObject({
      kind: 'tabular',
      totalRows: 200,
    });
    expect((preview as { rows: unknown[] }).rows.length).toBe(50);
  });

  it('subagent_delegation wins over file_diff for Task tool delegating an edit', async () => {
    // Task tool with payload that LOOKS like a file edit (path + oldText/
    // newText) — but the toolName is Task, so subagent wins.
    const preview = createDaemonToolPreview(
      {
        subagent_type: 'edit-helper',
        prompt: 'Edit foo.ts',
        path: '/work/foo.ts',
        oldText: 'a',
        newText: 'b',
      },
      { toolName: 'Task' },
    );
    expect(preview.kind).toBe('subagent_delegation');
  });

  it('search preview renders to GFM markdown with bullet list', async () => {
    const { daemonToolPreviewToMarkdown } = await import(
      '../../src/daemon/ui/index.js'
    );
    const md = daemonToolPreviewToMarkdown({
      kind: 'search',
      query: 'TODO',
      resultCount: 3,
      top: ['src/a.ts', 'src/b.ts'],
    });
    expect(md).toContain('**Search**');
    expect(md).toContain('TODO');
    expect(md).toContain('3 results');
    expect(md).toContain('- src/a.ts');
  });

  it('tabular preview renders to GFM markdown table', async () => {
    const { daemonToolPreviewToMarkdown } = await import(
      '../../src/daemon/ui/index.js'
    );
    const md = daemonToolPreviewToMarkdown({
      kind: 'tabular',
      columns: ['name', 'age'],
      rows: [
        ['Alice', '30'],
        ['Bob', '25'],
      ],
    });
    expect(md).toContain('| name | age |');
    expect(md).toContain('| --- | --- |');
    expect(md).toContain('| Alice | 30 |');
  });

  it('tabular preview escapes pipes in headers and cells', async () => {
    const { daemonToolPreviewToMarkdown } = await import(
      '../../src/daemon/ui/index.js'
    );
    const md = daemonToolPreviewToMarkdown({
      kind: 'tabular',
      columns: ['Name | ID', 'value'],
      rows: [['Alice | 1', '30']],
    });
    expect(md).toContain('| Name \\| ID | value |');
    expect(md).toContain('| Alice \\| 1 | 30 |');
  });

  it('image_generation renders with embedded markdown image', async () => {
    const { daemonToolPreviewToMarkdown } = await import(
      '../../src/daemon/ui/index.js'
    );
    const md = daemonToolPreviewToMarkdown({
      kind: 'image_generation',
      prompt: 'A sunset',
      thumbnailUrl: 'https://cdn.example.com/x.png',
    });
    expect(md).toContain('![image](https://cdn.example.com/x.png)');
    expect(md).toContain('A sunset');
  });

  it('subagent_delegation renders with delegate header + task quote', async () => {
    const { daemonToolPreviewToMarkdown } = await import(
      '../../src/daemon/ui/index.js'
    );
    const md = daemonToolPreviewToMarkdown({
      kind: 'subagent_delegation',
      agentName: 'reviewer',
      task: 'Review the PR',
    });
    expect(md).toContain('**Delegate -> `reviewer`**');
    expect(md).toContain('> Review the PR');
  });
});

describe('daemon UI adapter conformance framework (PR-G)', () => {
  it('runs the built-in fixture corpus against SDK reference adapter (markdown projection)', async () => {
    const {
      runAdapterConformanceSuite,
      reduceDaemonTranscriptEvents: reduce,
      createDaemonTranscriptState: create,
      daemonBlockToMarkdown,
    } = await import('../../src/daemon/ui/index.js');

    // Reference adapter: use SDK's reducer + markdown render helper.
    const result = runAdapterConformanceSuite({
      reduce(events) {
        return reduce(create({ now: 1 }), events, { now: 2 });
      },
      renderToText(state) {
        const s = state as {
          blocks: readonly Parameters<typeof daemonBlockToMarkdown>[0][];
        };
        return s.blocks.map((b) => daemonBlockToMarkdown(b)).join('\n\n');
      },
    });

    expect(result.total).toBeGreaterThan(0);
    expect(result.failed).toEqual([]);
    expect(result.passed).toBe(result.total);
  });

  it('failed fixtures surface missing + leaked phrases for debugging', async () => {
    const { runAdapterConformanceSuite, DAEMON_UI_CONFORMANCE_FIXTURES } =
      await import('../../src/daemon/ui/index.js');
    // Buggy adapter that produces empty string — should fail every fixture
    // that has any `expectedContains`.
    const result = runAdapterConformanceSuite({
      reduce() {
        return null;
      },
      renderToText() {
        return '';
      },
    });
    expect(result.failed.length).toBeGreaterThan(0);
    // Each failure surfaces the missing phrases from its fixture.
    const fixturesWithExpect = DAEMON_UI_CONFORMANCE_FIXTURES.filter(
      (fx) => fx.expectedContains.length > 0,
    );
    expect(result.failed.length).toBe(fixturesWithExpect.length);
    for (const failure of result.failed) {
      expect(failure.missingPhrases.length).toBeGreaterThan(0);
    }
  });

  it('detects redaction violations (leaked phrases in malformed-payload fixture)', async () => {
    const { runAdapterConformanceSuite } = await import(
      '../../src/daemon/ui/index.js'
    );
    // Buggy adapter that dumps raw event data including secrets.
    const result = runAdapterConformanceSuite(
      {
        reduce(events) {
          return events;
        },
        renderToText(state) {
          // Stringify raw events — leaks `data` payload including secrets.
          return JSON.stringify(state);
        },
      },
      { only: ['malformed-payload-redaction'] },
    );
    expect(result.failed.length).toBe(1);
    expect(result.failed[0]!.leakedPhrases).toContain(
      'must-not-leak-malformed-payload',
    );
  });

  it('respects only / skip filter options', async () => {
    const { runAdapterConformanceSuite } = await import(
      '../../src/daemon/ui/index.js'
    );
    const result = runAdapterConformanceSuite(
      {
        reduce() {
          return null;
        },
        renderToText() {
          return '';
        },
      },
      { only: ['simple-chat'] },
    );
    expect(result.total).toBe(1);
    expect(result.failed.length).toBe(1);
    expect(result.failed[0]!.fixture).toBe('simple-chat');
  });

  it('skip excludes named fixtures', async () => {
    const { runAdapterConformanceSuite, DAEMON_UI_CONFORMANCE_FIXTURES } =
      await import('../../src/daemon/ui/index.js');
    const result = runAdapterConformanceSuite(
      {
        reduce() {
          return null;
        },
        renderToText() {
          return '';
        },
      },
      { skip: ['simple-chat'] },
    );
    expect(result.total).toBe(DAEMON_UI_CONFORMANCE_FIXTURES.length - 1);
    expect(
      result.failed.find((f) => f.fixture === 'simple-chat'),
    ).toBeUndefined();
  });

  it('plain-text reference adapter also conforms to corpus', async () => {
    const {
      runAdapterConformanceSuite,
      reduceDaemonTranscriptEvents: reduce,
      createDaemonTranscriptState: create,
      daemonBlockToPlainText,
    } = await import('../../src/daemon/ui/index.js');

    const result = runAdapterConformanceSuite({
      reduce(events) {
        return reduce(create({ now: 1 }), events, { now: 2 });
      },
      renderToText(state) {
        const s = state as {
          blocks: readonly Parameters<typeof daemonBlockToPlainText>[0][];
        };
        return s.blocks.map((b) => daemonBlockToPlainText(b)).join('\n');
      },
    });
    expect(result.failed).toEqual([]);
  });
});

describe('daemon UI subagent nesting (PR-K, post-rebase)', () => {
  it('extracts parentToolCallId + subagentType from tool_call._meta', () => {
    const events = normalizeDaemonEvent({
      id: 1,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'child-1',
          title: 'grep src',
          status: 'running',
          rawInput: { query: 'TODO' },
          _meta: {
            parentToolCallId: 'parent-task-7',
            subagentType: 'code-reviewer',
          },
        },
      },
    } as never);
    expect(events).toEqual([
      expect.objectContaining({
        type: 'tool.update',
        toolCallId: 'child-1',
        parentToolCallId: 'parent-task-7',
        subagentType: 'code-reviewer',
      }),
    ]);
  });

  it('top-level (non-subagent) tool calls have undefined parent fields', () => {
    const events = normalizeDaemonEvent({
      id: 2,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'top-1',
          title: 'Bash ls',
          status: 'running',
          rawInput: { command: 'ls' },
        },
      },
    } as never);
    expect(events[0]).not.toHaveProperty('parentToolCallId');
    expect(events[0]).not.toHaveProperty('subagentType');
  });

  it('reducer correlates parentBlockId at create time when parent already in state', async () => {
    const { selectSubagentChildBlocks } = await import(
      '../../src/daemon/ui/index.js'
    );
    let state = createDaemonTranscriptState({ now: 1 });
    // Parent Task tool call first.
    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'parent-task',
            title: 'Delegate to reviewer',
            status: 'running',
            name: 'Task',
            rawInput: { subagent_type: 'code-reviewer', prompt: 'review' },
          },
        },
      } as never),
      { now: 2 },
    );
    // Child tool call inside subagent.
    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 2,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'child-grep',
            title: 'grep auth',
            status: 'completed',
            rawInput: { query: 'auth' },
            _meta: {
              parentToolCallId: 'parent-task',
              subagentType: 'code-reviewer',
            },
          },
        },
      } as never),
      { now: 3 },
    );

    const parentBlock = state.blocks.find(
      (b): b is Extract<typeof b, { kind: 'tool' }> =>
        b.kind === 'tool' && b.toolCallId === 'parent-task',
    )!;
    const childBlock = state.blocks.find(
      (b): b is Extract<typeof b, { kind: 'tool' }> =>
        b.kind === 'tool' && b.toolCallId === 'child-grep',
    )!;
    expect(childBlock.parentToolCallId).toBe('parent-task');
    expect(childBlock.subagentType).toBe('code-reviewer');
    expect(childBlock.parentBlockId).toBe(parentBlock.id);

    // Selector returns the child.
    const children = selectSubagentChildBlocks(state, 'parent-task');
    expect(children).toHaveLength(1);
    expect(children[0]!.toolCallId).toBe('child-grep');
  });

  it('reducer adopts parent context on later update if not yet correlated', () => {
    let state = createDaemonTranscriptState({ now: 1 });
    // Parent first.
    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'p1',
            title: 'P',
            status: 'running',
          },
        },
      } as never),
      { now: 2 },
    );
    // Child arrives FIRST without parent stamp (early in flow).
    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 2,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'c1',
            title: 'C',
            status: 'running',
          },
        },
      } as never),
      { now: 3 },
    );
    // Subsequent update stamps parent (SubAgentTracker activates).
    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 3,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'c1',
            status: 'completed',
            _meta: { parentToolCallId: 'p1', subagentType: 'helper' },
          },
        },
      } as never),
      { now: 4 },
    );
    const child = state.blocks.find(
      (b): b is Extract<typeof b, { kind: 'tool' }> =>
        b.kind === 'tool' && b.toolCallId === 'c1',
    )!;
    expect(child.parentToolCallId).toBe('p1');
    expect(child.subagentType).toBe('helper');
    expect(child.parentBlockId).toBe(
      state.blocks.find(
        (b): b is Extract<typeof b, { kind: 'tool' }> =>
          b.kind === 'tool' && b.toolCallId === 'p1',
      )!.id,
    );
  });

  it('isSubagentChildBlock discriminates tool blocks by parentToolCallId', async () => {
    const { isSubagentChildBlock } = await import(
      '../../src/daemon/ui/index.js'
    );
    let state = createDaemonTranscriptState({ now: 1 });
    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'standalone',
            title: 'Top',
            status: 'completed',
          },
        },
      } as never),
      { now: 2 },
    );
    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 2,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'nested',
            title: 'Nested',
            status: 'completed',
            _meta: { parentToolCallId: 'standalone' },
          },
        },
      } as never),
      { now: 3 },
    );
    expect(isSubagentChildBlock(state.blocks[0]!)).toBe(false);
    expect(isSubagentChildBlock(state.blocks[1]!)).toBe(true);
  });
});

describe('daemon UI subagent nesting — review hardening (R1-R4)', () => {
  it('drops self-reference (parentToolCallId === toolCallId) in normalizer', () => {
    const events = normalizeDaemonEvent({
      id: 1,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'self',
          title: 'self-loop attempt',
          status: 'running',
          _meta: { parentToolCallId: 'self', subagentType: 'rogue' },
        },
      },
    } as never);
    expect(events).toEqual([
      expect.not.objectContaining({ parentToolCallId: 'self' }),
    ]);
    // subagentType is dropped together because dropping parent context means
    // the child should not be treated as nested. Actually — we DO keep
    // subagentType independent. Verify:
    expect(events[0]).toMatchObject({
      type: 'tool.update',
      toolCallId: 'self',
      subagentType: 'rogue',
    });
    expect(events[0]).not.toHaveProperty('parentToolCallId');
  });

  it('back-fills parentBlockId when parent appears AFTER child (out-of-order)', async () => {
    const { selectSubagentChildBlocks } = await import(
      '../../src/daemon/ui/index.js'
    );
    let state = createDaemonTranscriptState({ now: 1 });
    // Child first, with parent stamp pointing to a parent not yet in state.
    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'c-orphan',
            title: 'orphan child',
            status: 'running',
            _meta: {
              parentToolCallId: 'p-later',
              subagentType: 'helper',
            },
          },
        },
      } as never),
      { now: 2 },
    );
    // At this point parentBlockId is undefined but parentToolCallId is set.
    const childPre = state.blocks.find(
      (b): b is Extract<typeof b, { kind: 'tool' }> =>
        b.kind === 'tool' && b.toolCallId === 'c-orphan',
    )!;
    expect(childPre.parentToolCallId).toBe('p-later');
    expect(childPre.parentBlockId).toBeUndefined();

    // Parent arrives.
    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 2,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'p-later',
            title: 'parent task',
            status: 'running',
          },
        },
      } as never),
      { now: 3 },
    );
    const parent = state.blocks.find(
      (b): b is Extract<typeof b, { kind: 'tool' }> =>
        b.kind === 'tool' && b.toolCallId === 'p-later',
    )!;
    const childPost = state.blocks.find(
      (b): b is Extract<typeof b, { kind: 'tool' }> =>
        b.kind === 'tool' && b.toolCallId === 'c-orphan',
    )!;
    // parentBlockId now back-filled on the existing child block.
    expect(childPost.parentBlockId).toBe(parent.id);
    expect(selectSubagentChildBlocks(state, 'p-later')).toHaveLength(1);
  });

  it('back-fills parentBlockId on later child update if parent now exists', () => {
    let state = createDaemonTranscriptState({ now: 1 });
    // Child first WITHOUT parent stamp.
    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'c2',
            title: 'C2',
            status: 'running',
          },
        },
      } as never),
      { now: 2 },
    );
    // Parent arrives.
    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 2,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'p2',
            title: 'P2',
            status: 'running',
          },
        },
      } as never),
      { now: 3 },
    );
    // Child gets parent stamp on later update — parentBlockId must resolve.
    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 3,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'c2',
            status: 'completed',
            _meta: { parentToolCallId: 'p2', subagentType: 'helper' },
          },
        },
      } as never),
      { now: 4 },
    );
    const child = state.blocks.find(
      (b): b is Extract<typeof b, { kind: 'tool' }> =>
        b.kind === 'tool' && b.toolCallId === 'c2',
    )!;
    const parent = state.blocks.find(
      (b): b is Extract<typeof b, { kind: 'tool' }> =>
        b.kind === 'tool' && b.toolCallId === 'p2',
    )!;
    expect(child.parentToolCallId).toBe('p2');
    expect(child.parentBlockId).toBe(parent.id);
  });

  it('nulls dangling parentBlockId after parent is trimmed by maxBlocks', () => {
    let state = createDaemonTranscriptState({ now: 1, maxBlocks: 3 });
    // Parent + child pair, then push 3 more blocks to evict the parent.
    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'pT',
            title: 'parent',
            status: 'completed',
          },
        },
      } as never),
      { now: 2 },
    );
    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 2,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'cT',
            title: 'child',
            status: 'completed',
            _meta: { parentToolCallId: 'pT', subagentType: 'helper' },
          },
        },
      } as never),
      { now: 3 },
    );
    // Push 3 unrelated tool blocks to trim the parent.
    for (let i = 0; i < 3; i += 1) {
      state = reduceDaemonTranscriptEvents(
        state,
        normalizeDaemonEvent({
          id: 10 + i,
          v: 1,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: `f${i}`,
              title: `filler ${i}`,
              status: 'completed',
            },
          },
        } as never),
        { now: 4 + i },
      );
    }
    // Parent is gone now; cT may or may not still be in blocks. If it is,
    // its parentBlockId must NOT reference the trimmed parent.
    const child = state.blocks.find(
      (b): b is Extract<typeof b, { kind: 'tool' }> =>
        b.kind === 'tool' && b.toolCallId === 'cT',
    );
    if (child) {
      // parentToolCallId stays (selector-friendly), parentBlockId is nulled.
      expect(child.parentToolCallId).toBe('pT');
      expect(child.parentBlockId).toBeUndefined();
    }
  });

  it('subagent-nesting fixture passes for the SDK reference adapter', async () => {
    const {
      runAdapterConformanceSuite,
      DAEMON_UI_CONFORMANCE_FIXTURES,
      daemonBlockToMarkdown,
    } = await import('../../src/daemon/ui/index.js');
    const fixture = DAEMON_UI_CONFORMANCE_FIXTURES.find(
      (f) => f.name === 'subagent-nesting',
    );
    expect(fixture).toBeDefined();
    const result = runAdapterConformanceSuite(
      {
        reduce: (events) =>
          reduceDaemonTranscriptEvents(createDaemonTranscriptState(), events),
        renderToText: (state: DaemonTranscriptState) =>
          state.blocks
            .map((b: DaemonTranscriptBlock) => daemonBlockToMarkdown(b))
            .join('\n\n'),
      },
      { only: ['subagent-nesting'] },
    );
    expect(result.failed).toEqual([]);
    expect(result.passed).toBe(1);
  });
});

describe('daemon UI permission trim contract — wenshao review hardening', () => {
  it('Critical: resolvePermissionBlock drops resolution for trimmed permission requests', () => {
    let state = createDaemonTranscriptState({ now: 1, maxBlocks: 3 });
    // Permission request issued.
    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'request_permission',
            permissionRequestId: 'req-evict',
            options: [{ optionId: 'allow', label: 'Allow', raw: null }],
            toolCall: { name: 'Bash', command: 'rm -rf /tmp/x' },
          },
        },
      } as never),
      { now: 2 },
    );
    // Push 3 unrelated tool blocks to trim the permission request.
    for (let i = 0; i < 3; i += 1) {
      state = reduceDaemonTranscriptEvents(
        state,
        normalizeDaemonEvent({
          id: 10 + i,
          v: 1,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: `filler-${i}`,
              title: `filler ${i}`,
              status: 'completed',
            },
          },
        } as never),
        { now: 3 + i },
      );
    }
    // The permission request block is now trimmed; index carries the sentinel.
    const blocksBefore = state.blocks.length;
    // Resolution arrives AFTER the request was trimmed.
    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 20,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'permission_outcome',
            permissionRequestId: 'req-evict',
            outcome: 'allowed',
          },
        },
      } as never),
      { now: 10 },
    );
    // Critical contract: no orphan resolution block created.
    const blocksAfter = state.blocks.length;
    expect(blocksAfter).toBe(blocksBefore);
    // No permission block of any kind in current state.
    expect(state.blocks.find((b) => b.kind === 'permission')).toBeUndefined();
  });

  it('Suggestion: pruneTrimmedPermissionIndexes caps the trimmed sentinel set', () => {
    let state = createDaemonTranscriptState({ now: 1, maxBlocks: 2 });
    // Issue many permission requests then trim them all by adding tool blocks.
    for (let i = 0; i < 10; i += 1) {
      state = reduceDaemonTranscriptEvents(
        state,
        normalizeDaemonEvent({
          id: 100 + i,
          v: 1,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'request_permission',
              permissionRequestId: `req-${i}`,
              options: [{ optionId: 'allow', label: 'Allow', raw: null }],
              toolCall: { name: 'Bash', command: `echo ${i}` },
            },
          },
        } as never),
        { now: 2 + i },
      );
    }
    // Push 2 tool blocks to trim everything.
    for (let i = 0; i < 2; i += 1) {
      state = reduceDaemonTranscriptEvents(
        state,
        normalizeDaemonEvent({
          id: 200 + i,
          v: 1,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: `final-${i}`,
              title: `final ${i}`,
              status: 'completed',
            },
          },
        } as never),
        { now: 50 + i },
      );
    }
    // Index size capped at maxBlocks (= 2), not unbounded (would be 10).
    const indexSize = Object.keys(state.permissionBlockByRequestId).length;
    expect(indexSize).toBeLessThanOrEqual(2);
  });
});

describe('transcriptBlockToTerminalText (wenshao review — coverage)', () => {
  // wenshao 5-23 Critical: transcriptBlockToTerminalText is a public
  // export with ~9 switch branches and zero test coverage. Note that the
  // `default:` case calls assertNever which returns a terminal line (not
  // throws) so unknown kinds degrade gracefully, but covering each
  // branch protects against silent regressions when adding new block
  // kinds.
  const baseFields = {
    id: 'b1',
    clientReceivedAt: 1,
    createdAt: 1,
    updatedAt: 1,
  };

  it('renders user block with qwen label', async () => {
    const { transcriptBlockToTerminalText } = await import(
      '../../src/daemon/ui/index.js'
    );
    const out = transcriptBlockToTerminalText({
      ...baseFields,
      kind: 'user',
      text: 'hello daemon',
    });
    expect(out).toContain('qwen');
    expect(out).toContain('hello daemon');
  });

  it('renders assistant block as sanitized text (no label prefix)', async () => {
    const { transcriptBlockToTerminalText } = await import(
      '../../src/daemon/ui/index.js'
    );
    const out = transcriptBlockToTerminalText({
      ...baseFields,
      kind: 'assistant',
      text: 'response\nwith newline',
    });
    expect(out).toContain('response');
    expect(out).toContain('with newline');
  });

  it('renders thought block dimly', async () => {
    const { transcriptBlockToTerminalText } = await import(
      '../../src/daemon/ui/index.js'
    );
    const out = transcriptBlockToTerminalText({
      ...baseFields,
      kind: 'thought',
      text: 'reasoning step',
    });
    expect(out).toContain('thought');
    expect(out).toContain('reasoning step');
  });

  it('renders tool block with status and title', async () => {
    const { transcriptBlockToTerminalText } = await import(
      '../../src/daemon/ui/index.js'
    );
    const out = transcriptBlockToTerminalText({
      ...baseFields,
      kind: 'tool',
      toolCallId: 't1',
      title: 'Bash ls',
      status: 'running',
      preview: { kind: 'generic', summary: '' },
    });
    expect(out).toContain('tool running');
    expect(out).toContain('Bash ls');
  });

  it('renders shell block (stdout)', async () => {
    const { transcriptBlockToTerminalText } = await import(
      '../../src/daemon/ui/index.js'
    );
    const out = transcriptBlockToTerminalText({
      ...baseFields,
      kind: 'shell',
      text: 'shell output line',
      stream: 'stdout',
    });
    expect(out).toContain('shell');
    expect(out).toContain('shell output line');
  });

  it('renders shell block (stderr)', async () => {
    const { transcriptBlockToTerminalText } = await import(
      '../../src/daemon/ui/index.js'
    );
    const out = transcriptBlockToTerminalText({
      ...baseFields,
      kind: 'shell',
      text: 'error from shell',
      stream: 'stderr',
    });
    expect(out).toContain('error from shell');
  });

  it('renders unresolved permission block with options', async () => {
    const { transcriptBlockToTerminalText } = await import(
      '../../src/daemon/ui/index.js'
    );
    const out = transcriptBlockToTerminalText({
      ...baseFields,
      kind: 'permission',
      requestId: 'req-1',
      title: 'Allow Bash?',
      options: [
        { optionId: 'allow', label: 'Allow', raw: null },
        { optionId: 'deny', label: 'Deny', raw: null },
      ],
      preview: { kind: 'generic', summary: '' },
    });
    expect(out).toContain('permission');
    expect(out).toContain('Allow Bash?');
    expect(out).toContain('Allow / Deny');
    expect(out).not.toContain('resolved=');
  });

  it('renders resolved permission block with resolved suffix', async () => {
    const { transcriptBlockToTerminalText } = await import(
      '../../src/daemon/ui/index.js'
    );
    const out = transcriptBlockToTerminalText({
      ...baseFields,
      kind: 'permission',
      requestId: 'req-2',
      title: 'Allow rm?',
      options: [{ optionId: 'allow', label: 'Allow', raw: null }],
      resolved: 'selected:allow',
      preview: { kind: 'generic', summary: '' },
    });
    expect(out).toContain('resolved=selected:allow');
  });

  it('renders status block', async () => {
    const { transcriptBlockToTerminalText } = await import(
      '../../src/daemon/ui/index.js'
    );
    const out = transcriptBlockToTerminalText({
      ...baseFields,
      kind: 'status',
      text: 'restarting daemon',
    });
    expect(out).toContain('status');
    expect(out).toContain('restarting daemon');
  });

  it('renders debug block', async () => {
    const { transcriptBlockToTerminalText } = await import(
      '../../src/daemon/ui/index.js'
    );
    const out = transcriptBlockToTerminalText({
      ...baseFields,
      kind: 'debug',
      text: 'debug payload',
    });
    expect(out).toContain('debug');
    expect(out).toContain('debug payload');
  });

  it('renders error block', async () => {
    const { transcriptBlockToTerminalText } = await import(
      '../../src/daemon/ui/index.js'
    );
    const out = transcriptBlockToTerminalText({
      ...baseFields,
      kind: 'error',
      text: 'fatal',
    });
    expect(out).toContain('error');
    expect(out).toContain('fatal');
  });

  it('degrades gracefully on unknown block kind (returns error line, does NOT throw)', async () => {
    const { transcriptBlockToTerminalText } = await import(
      '../../src/daemon/ui/index.js'
    );
    const fauxBlock = {
      ...baseFields,
      kind: 'experimental_kind_from_future_daemon' as never,
      payload: { something: 'unknown' },
    };
    expect(() =>
      transcriptBlockToTerminalText(fauxBlock as never),
    ).not.toThrow();
    const out = transcriptBlockToTerminalText(fauxBlock as never);
    expect(out).toContain('error');
    expect(out).toContain('Unhandled');
  });
});

describe('daemon UI WeakMap memo hits (wenshao glm-5.1 review)', () => {
  it('shares the block index for text updates and copies it for appends', () => {
    let state = createDaemonTranscriptState({ now: 1 });
    state = reduceDaemonTranscriptEvents(
      state,
      [{ type: 'assistant.text.delta', text: 'first' } as never],
      { now: 2 },
    );
    const firstState = state;

    state = reduceDaemonTranscriptEvents(
      state,
      [{ type: 'assistant.text.delta', text: ' second' } as never],
      { now: 3 },
    );

    expect(state.blocks).not.toBe(firstState.blocks);
    expect(state.blockIndexById).toBe(firstState.blockIndexById);
    expect(Object.isFrozen(state.blockIndexById)).toBe(true);
    expect(
      () =>
        ((state.blockIndexById as Record<string, number>)['assistant-1'] = 99),
    ).toThrow(TypeError);
    expect(state.blocks[0]).toMatchObject({ text: 'first second' });
    expect(firstState.blocks[0]).toMatchObject({ text: 'first' });

    const updatedState = state;
    state = reduceDaemonTranscriptEvents(
      state,
      [{ type: 'status', text: 'done' } as never],
      { now: 4 },
    );

    expect(state.blockIndexById).not.toBe(updatedState.blockIndexById);
    expect(updatedState.blockIndexById).not.toHaveProperty('status-2');
    expect(state.blockIndexById).toHaveProperty('status-2', 1);
  });

  // wenshao 5-23 13:03: lazy COW means non-block-mutating dispatches
  // preserve `state.blocks` reference, so the WeakMap caches actually hit
  // across renders. Verify by checking reference identity.
  it('selectTranscriptBlocksOrderedByEventId returns the same array reference for sidechannel-only events', async () => {
    const { selectTranscriptBlocksOrderedByEventId } = await import(
      '../../src/daemon/ui/index.js'
    );
    let state = createDaemonTranscriptState({ now: 1 });
    // Dispatch a tool_call event to populate blocks.
    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 't1',
            title: 'Tool 1',
            status: 'running',
          },
        },
      } as never),
      { now: 2 },
    );
    const firstSort = selectTranscriptBlocksOrderedByEventId(state);
    // Dispatch a sidechannel event that doesn't touch blocks (status).
    state = reduceDaemonTranscriptEvents(
      state,
      // Use a true sidechannel event (approval_mode.changed) that updates
      // `state.approvalMode` without touching `state.blocks`. `'status'`
      // produces a block and would invalidate the array reference.
      [
        {
          type: 'session.approval_mode.changed',
          previous: 'default',
          next: 'plan',
        } as never,
      ],
      { now: 3 },
    );
    // Second selector call should return SAME array reference (cache hit).
    const secondSort = selectTranscriptBlocksOrderedByEventId(state);
    // The blocks array reference is preserved (lazy COW: no mutation
    // happened, so no copy). Therefore the WeakMap cache hits.
    expect(secondSort).toBe(firstSort);
  });

  it('selectSubagentChildBlocks returns same memoized array across sidechannel dispatches', async () => {
    const { selectSubagentChildBlocks } = await import(
      '../../src/daemon/ui/index.js'
    );
    let state = createDaemonTranscriptState({ now: 1 });
    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'parent',
            title: 'P',
            status: 'running',
          },
        },
      } as never),
      { now: 2 },
    );
    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 2,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'child',
            title: 'C',
            status: 'running',
            _meta: { parentToolCallId: 'parent' },
          },
        },
      } as never),
      { now: 3 },
    );
    // After block dispatches, sidechannel dispatch should NOT invalidate
    // the children index — the underlying WeakMap entry keyed on
    // state.blocks should still be reusable.
    const blocksBefore = state.blocks;
    state = reduceDaemonTranscriptEvents(
      state,
      // Use a true sidechannel event (approval_mode.changed) that updates
      // `state.approvalMode` without touching `state.blocks`. `'status'`
      // produces a block and would invalidate the array reference.
      [
        {
          type: 'session.approval_mode.changed',
          previous: 'default',
          next: 'plan',
        } as never,
      ],
      { now: 4 },
    );
    expect(state.blocks).toBe(blocksBefore);
    // Two independent invocations should be deeply equal (each returns
    // a shallow copy per glm-5.1 suggestion).
    const a = selectSubagentChildBlocks(state, 'parent');
    const b = selectSubagentChildBlocks(state, 'parent');
    expect(a).toEqual(b);
    expect(a).toHaveLength(1);
  });

  it('selectSubagentChildBlocks returns a frozen list (caller mutation throws, cache safe)', async () => {
    const { selectSubagentChildBlocks } = await import(
      '../../src/daemon/ui/index.js'
    );
    let state = createDaemonTranscriptState({ now: 1 });
    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'p',
            title: 'P',
            status: 'running',
          },
        },
      } as never),
      { now: 2 },
    );
    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 2,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'c',
            title: 'C',
            status: 'running',
            _meta: { parentToolCallId: 'p' },
          },
        },
      } as never),
      { now: 3 },
    );
    const result = selectSubagentChildBlocks(state, 'p');
    // wenshao R3 (qwen3.7-max): the prior round used `[...cached]`
    // shallow-copy. That defeated React.memo / useMemo identity stability
    // — every call produced a fresh array reference even when state was
    // unchanged. Now the cached arrays are frozen at build time, so:
    // (a) callers can hold the reference across renders (stable identity)
    // (b) accidental in-place mutation (sort/length=0/etc.) throws in
    //     strict mode instead of silently corrupting the cache.
    expect(Object.isFrozen(result)).toBe(true);
    expect(() => {
      (result as Array<unknown>).length = 0;
    }).toThrow();
    const second = selectSubagentChildBlocks(state, 'p');
    // Same reference across calls — identity stable.
    expect(second).toBe(result);
    expect(second).toHaveLength(1);
  });
});

describe('KNOWN_DEVICE_FLOW_ERROR_KINDS stays in sync with public type', async () => {
  // wenshao 5-23 13:03 (glm-5.1) suggestion: ensure the known-set
  // documentation export doesn't go stale.
  it('only contains canonical device-flow error kinds (compile-time assertion)', async () => {
    const { KNOWN_DEVICE_FLOW_ERROR_KINDS } = await import(
      '../../src/daemon/ui/normalizer.js'
    );
    // The `as const satisfies readonly DaemonAuthDeviceFlowSdkErrorKind[]`
    // at the declaration site already enforces type-level membership.
    // This runtime test guards against the array being silently emptied
    // and adds a stable count assertion so adding/removing kinds requires
    // an explicit test update.
    expect(KNOWN_DEVICE_FLOW_ERROR_KINDS).toContain('expired_token');
    expect(KNOWN_DEVICE_FLOW_ERROR_KINDS).toContain('access_denied');
    expect(KNOWN_DEVICE_FLOW_ERROR_KINDS).toContain('invalid_grant');
    expect(KNOWN_DEVICE_FLOW_ERROR_KINDS).toContain('upstream_error');
    expect(KNOWN_DEVICE_FLOW_ERROR_KINDS).toContain('persist_failed');
    expect(KNOWN_DEVICE_FLOW_ERROR_KINDS).toContain('not_found_or_evicted');
    expect(KNOWN_DEVICE_FLOW_ERROR_KINDS).toHaveLength(6);
  });
});

describe('daemonBlockToPlainText forwards opts (wenshao review 4350741340)', () => {
  it('sanitizes URL on tool preview when opts.sanitizeUrls is set', async () => {
    const { daemonBlockToPlainText, createDaemonToolPreview } = await import(
      '../../src/daemon/ui/index.js'
    );
    const block = {
      id: 'b',
      kind: 'tool' as const,
      toolCallId: 't',
      title: 'fetch',
      status: 'completed',
      preview: createDaemonToolPreview(
        { url: 'https://api.example.com/x?token=SECRET&q=keep', method: 'GET' },
        { toolName: 'WebFetch', toolKind: 'tool' },
      ),
      clientReceivedAt: 1,
      createdAt: 1,
      updatedAt: 1,
    };
    const sanitized = daemonBlockToPlainText(block, { sanitizeUrls: true });
    expect(sanitized).not.toContain('SECRET');
    expect(sanitized).toContain('keep');
  });
});

describe('daemonBlockToHtml — additional coverage (wenshao R3 qwen3.7-max)', () => {
  const baseFields = {
    id: 'b',
    clientReceivedAt: 1,
    createdAt: 1,
    updatedAt: 1,
  } as const;

  it('strips token query param + Basic Auth from web_fetch URL when sanitizeUrls:true', async () => {
    const { daemonBlockToHtml, createDaemonToolPreview } = await import(
      '../../src/daemon/ui/index.js'
    );
    const block = {
      ...baseFields,
      kind: 'tool' as const,
      toolCallId: 't',
      title: 'fetch',
      status: 'completed',
      preview: createDaemonToolPreview(
        {
          url: 'https://admin:basicpw-do-not-leak@api.example.com/v1?token=qparam-do-not-leak&q=keep',
          method: 'GET',
        },
        { toolName: 'WebFetch', toolKind: 'tool' },
      ),
    };
    const html = daemonBlockToHtml(block, { sanitizeUrls: true });
    expect(html).not.toContain('qparam-do-not-leak');
    expect(html).not.toContain('basicpw-do-not-leak');
    expect(html).toContain('keep');
  });

  it('protocol-validates thumbnailUrl even when sanitizeUrls:false', async () => {
    const { daemonBlockToMarkdown, createDaemonToolPreview } = await import(
      '../../src/daemon/ui/index.js'
    );
    const block = {
      ...baseFields,
      kind: 'tool' as const,
      toolCallId: 't',
      title: 'gen',
      status: 'completed',
      preview: createDaemonToolPreview(
        { prompt: 'hi', thumbnailUrl: 'javascript:alert(1)' },
        { toolName: 'image_generator', toolKind: 'tool' },
      ),
    };
    const md = daemonBlockToMarkdown(block);
    expect(md).not.toContain('javascript:alert(1)');
    expect(md).toContain('![image](#)');
  });

  it('renders shell block', async () => {
    const { daemonBlockToHtml } = await import('../../src/daemon/ui/index.js');
    const out = daemonBlockToHtml({
      ...baseFields,
      kind: 'shell',
      text: 'shell out',
      stream: 'stdout',
    });
    expect(out).toContain('class="daemon-block daemon-shell"');
    expect(out).toContain('data-stream="stdout"');
    expect(out).toContain('shell out');
  });

  it('renders permission block with cap applied', async () => {
    const { daemonBlockToHtml } = await import('../../src/daemon/ui/index.js');
    const out = daemonBlockToHtml({
      ...baseFields,
      kind: 'permission',
      requestId: 'r',
      title: 'Allow?',
      options: [{ optionId: 'a', label: 'Allow', raw: null }],
      preview: { kind: 'generic', summary: '' },
    });
    expect(out).toContain('class="daemon-block daemon-permission"');
    expect(out).toContain('Allow?');
  });

  it('renders thought / debug / status blocks', async () => {
    const { daemonBlockToHtml } = await import('../../src/daemon/ui/index.js');
    expect(
      daemonBlockToHtml({ ...baseFields, kind: 'thought', text: 't' }),
    ).toContain('class="daemon-block daemon-thought"');
    expect(
      daemonBlockToHtml({ ...baseFields, kind: 'debug', text: 'd' }),
    ).toContain('class="daemon-block daemon-debug"');
    expect(
      daemonBlockToHtml({ ...baseFields, kind: 'status', text: 's' }),
    ).toContain('class="daemon-block daemon-status"');
  });
});

describe('Trimmed tool cancellation propagation (wenshao R3 qwen3.7-max)', () => {
  it('skips trimmed sentinel entries without throwing', () => {
    let state = createDaemonTranscriptState({ now: 1, maxBlocks: 1 });
    // Start a running tool.
    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'long',
            title: 'long task',
            status: 'running',
          },
        },
      } as never),
      { now: 2 },
    );
    // Push another tool to trim the first.
    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 2,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'other',
            title: 'other',
            status: 'running',
          },
        },
      } as never),
      { now: 3 },
    );
    // Now dispatch a cancelled assistant.done — must not throw despite
    // the trimmed sentinel entry for 'long' in toolBlockByCallId.
    expect(() => {
      state = reduceDaemonTranscriptEvents(
        state,
        [{ type: 'assistant.done', reason: 'cancelled' } as never],
        { now: 4 },
      );
    }).not.toThrow();
  });

  it('does NOT cancel in-flight tools on stream_ended / reconnected reasons', () => {
    let state = createDaemonTranscriptState({ now: 1 });
    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'flight',
            title: 'still running',
            status: 'running',
          },
        },
      } as never),
      { now: 2 },
    );
    // stream_ended is a TRANSPORT-layer signal — tool is still running
    // on the daemon side. Cancelling would cause a visible flash when
    // SSE replay later corrects status.
    state = reduceDaemonTranscriptEvents(
      state,
      [{ type: 'assistant.done', reason: 'stream_ended' } as never],
      { now: 3 },
    );
    const block = state.blocks.find(
      (b): b is Extract<typeof b, { kind: 'tool' }> =>
        b.kind === 'tool' && b.toolCallId === 'flight',
    )!;
    expect(block.status).toBe('running');
  });
});

describe('Late permission.resolved after sentinel pruned (wenshao R3 qwen3.7-max)', () => {
  it('drops resolution silently when permissionBlockByRequestId entry was pruned', () => {
    let state = createDaemonTranscriptState({ maxBlocks: 1, now: 1 });
    // Issue + trim 5 permission requests so prune kicks in.
    for (let i = 0; i < 5; i += 1) {
      state = reduceDaemonTranscriptEvents(
        state,
        normalizeDaemonEvent({
          id: 100 + i,
          v: 1,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'request_permission',
              permissionRequestId: `req-${i}`,
              options: [{ optionId: 'allow', label: 'Allow' }],
              toolCall: { name: 'Bash', command: `echo ${i}` },
            },
          },
        } as never),
        { now: 2 + i },
      );
    }
    // Push a tool block to trigger trim → sentinels written → some pruned.
    state = reduceDaemonTranscriptEvents(
      state,
      [{ type: 'status', text: 'flush' } as never],
      { now: 100 },
    );
    const blocksBefore = state.blocks.length;
    // Resolution arrives for req-0 (likely pruned entirely now).
    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 999,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'permission_outcome',
            permissionRequestId: 'req-0',
            outcome: 'allowed',
          },
        },
      } as never),
      { now: 200 },
    );
    // No orphan resolution block created.
    expect(state.blocks.length).toBe(blocksBefore);
  });
});

// Note: the previewMarkdown/rawOutput enrichment path retired with the
// webui package; Web Shell's transcriptAdapter has no such enrichment,
// so no co-located preservation test exists for it in this repo.

describe('ensureSafeImageUrl tightened to data:image/* (audit follow-up)', () => {
  it('allows http/https/data:image/* but rejects data:text/html', async () => {
    const { daemonBlockToMarkdown, createDaemonToolPreview } = await import(
      '../../src/daemon/ui/index.js'
    );
    const mkBlock = (thumbnailUrl: string) => ({
      id: 'b',
      kind: 'tool' as const,
      toolCallId: 't',
      title: 'gen',
      status: 'completed',
      preview: createDaemonToolPreview(
        { prompt: 'p', thumbnailUrl },
        { toolName: 'image_generator', toolKind: 'tool' },
      ),
      clientReceivedAt: 1,
      createdAt: 1,
      updatedAt: 1,
    });

    // https → passthrough
    expect(
      daemonBlockToMarkdown(mkBlock('https://cdn.example.com/x.png')),
    ).toContain('cdn.example.com');
    // data:image/png → passthrough
    expect(
      daemonBlockToMarkdown(mkBlock('data:image/png;base64,iVBORw0KGgo=')),
    ).toContain('data:image/png');
    // data:text/html → rejected to '#'
    expect(
      daemonBlockToMarkdown(
        mkBlock('data:text/html,<script>alert(1)</script>'),
      ),
    ).toContain('![image](#)');
    // javascript: → rejected to '#'
    expect(daemonBlockToMarkdown(mkBlock('javascript:alert(1)'))).toContain(
      '![image](#)',
    );
  });
});

describe('R5 review batch — coverage additions', () => {
  it('normalizeAuthDeviceFlowCancelled happy path', () => {
    const events = normalizeDaemonEvent({
      id: 1,
      v: 1,
      type: 'auth_device_flow_cancelled',
      data: { deviceFlowId: 'flow-123' },
    } as never);
    expect(events).toEqual([
      expect.objectContaining({
        type: 'auth.device_flow.cancelled',
        deviceFlowId: 'flow-123',
      }),
    ]);
  });

  it('normalizeAuthDeviceFlowCancelled malformed → fallback debug', () => {
    const events = normalizeDaemonEvent({
      id: 2,
      v: 1,
      type: 'auth_device_flow_cancelled',
      data: {
        /* no deviceFlowId */
      },
    } as never);
    expect(events[0]?.type).toBe('debug');
  });

  it('sanitizeUrl clears OAuth implicit-grant access_token in #fragment', async () => {
    const { daemonBlockToMarkdown, createDaemonToolPreview } = await import(
      '../../src/daemon/ui/index.js'
    );
    const block = {
      id: 'b',
      kind: 'tool' as const,
      toolCallId: 't',
      title: 'fetch',
      status: 'completed',
      preview: createDaemonToolPreview(
        {
          url: 'https://app.example.com/callback#access_token=gho_FRAGMENT_LEAK&token_type=bearer',
          method: 'GET',
        },
        { toolName: 'WebFetch', toolKind: 'tool' },
      ),
      clientReceivedAt: 1,
      createdAt: 1,
      updatedAt: 1,
    };
    const out = daemonBlockToMarkdown(block, { sanitizeUrls: true });
    expect(out).not.toContain('FRAGMENT_LEAK');
    expect(out).not.toContain('access_token=');
  });

  it('sanitizeUrl strips AWS / GCP / Azure SAS credential params', async () => {
    const { daemonBlockToMarkdown, createDaemonToolPreview } = await import(
      '../../src/daemon/ui/index.js'
    );
    const mkBlock = (url: string) => ({
      id: 'b',
      kind: 'tool' as const,
      toolCallId: 't',
      title: 'fetch',
      status: 'completed',
      preview: createDaemonToolPreview(
        { url, method: 'GET' },
        { toolName: 'WebFetch', toolKind: 'tool' },
      ),
      clientReceivedAt: 1,
      createdAt: 1,
      updatedAt: 1,
    });
    // AWS S3 presigned
    const aws = daemonBlockToMarkdown(
      mkBlock(
        'https://bucket.s3.amazonaws.com/x?AWSAccessKeyId=AKIA_LEAK&Expires=1234&Signature=SIG_LEAK',
      ),
      { sanitizeUrls: true },
    );
    expect(aws).not.toContain('AKIA_LEAK');
    expect(aws).not.toContain('SIG_LEAK');
    // GCP signed URL
    const gcp = daemonBlockToMarkdown(
      mkBlock(
        'https://storage.googleapis.com/b/o?GoogleAccessId=svc_LEAK@proj.iam.gserviceaccount.com&Expires=999&Signature=GCP_LEAK',
      ),
      { sanitizeUrls: true },
    );
    expect(gcp).not.toContain('svc_LEAK');
    expect(gcp).not.toContain('GCP_LEAK');
    // Azure SAS
    const az = daemonBlockToMarkdown(
      mkBlock(
        'https://acct.blob.core.windows.net/c/x?sv=2020-08-04&se=2026-12-31&sig=AZ_LEAK&sp=r',
      ),
      { sanitizeUrls: true },
    );
    expect(az).not.toContain('AZ_LEAK');
  });

  it('formatMissedRange handles no-gap / single-event / multi-event', async () => {
    const { formatMissedRange } = await import(
      '../../src/daemon/ui/transcript.js'
    );
    expect(formatMissedRange(5, 6)).toContain('no events lost');
    expect(formatMissedRange(5, 7)).toContain('1 daemon event');
    expect(formatMissedRange(5, 10)).toContain('6-9');
  });

  it('detectFileDiff content alias rejected for non-write tools', async () => {
    const { createDaemonToolPreview } = await import(
      '../../src/daemon/ui/index.js'
    );
    // `{ path, content }` with READ-like tool name → NOT file_diff
    const read = createDaemonToolPreview(
      { path: '/x', content: 'expected text' },
      { toolName: 'read_file' },
    );
    expect(read.kind).not.toBe('file_diff');
    // Same shape with WRITE-like tool name → IS file_diff
    const write = createDaemonToolPreview(
      { path: '/x', content: 'new content' },
      { toolName: 'write_file' },
    );
    expect(write.kind).toBe('file_diff');
  });

  it('writeIntent regex word-boundary: prewrite_check does NOT match write', async () => {
    const { createDaemonToolPreview } = await import(
      '../../src/daemon/ui/index.js'
    );
    const preview = createDaemonToolPreview(
      { path: '/x', content: 'data' },
      { toolName: 'prewrite_check' },
    );
    expect(preview.kind).not.toBe('file_diff');
  });

  it('conformance suite captures adapter throw as fixture failure (does not abort)', async () => {
    const { runAdapterConformanceSuite } = await import(
      '../../src/daemon/ui/index.js'
    );
    const result = runAdapterConformanceSuite(
      {
        reduce: () => {
          throw new Error('adapter bug — intentional');
        },
        renderToText: () => '',
      } as never,
      { only: ['simple-chat'] },
    );
    expect(result.failed).toHaveLength(1);
    expect(result.failed[0]!.renderedExcerpt).toContain('adapter threw');
    expect(result.failed[0]!.renderedExcerpt).toContain('adapter bug');
    // Suite did not throw — caller's assertion contract holds.
  });

  it('unrecognized daemon event emits single debug block (not status+debug)', () => {
    const events = normalizeDaemonEvent({
      id: 1,
      v: 1,
      type: 'future_event_in_2027' as never,
      data: {},
    } as never);
    expect(events).toHaveLength(1);
    expect(events[0]?.type).toBe('debug');
  });

  it('normalizes mid_turn_message_injected to structured status', () => {
    const events = normalizeDaemonEvent({
      id: 1,
      v: 1,
      type: 'mid_turn_message_injected',
      data: { sessionId: 's1', messages: ['你好'] },
    });
    expect(events).toEqual([
      expect.objectContaining({
        type: 'status',
        text: '你好',
        source: 'mid_turn_message_injected',
        data: { sessionId: 's1', messages: ['你好'] },
      }),
    ]);
  });

  it('keeps each message in an injected mid-turn batch separate', () => {
    const events = normalizeDaemonEvent({
      id: 3,
      v: 1,
      type: 'mid_turn_message_injected',
      data: {
        sessionId: 's1',
        messages: ['with image', 'text only'],
        messageIds: ['mid-1', 'mid-2'],
        items: [
          {
            content: [{ type: 'image', data: 'AQID', mimeType: 'image/png' }],
          },
          {},
        ],
      },
    });

    expect(events).toMatchObject([
      {
        type: 'status',
        text: 'with image',
        data: {
          messages: ['with image'],
          messageIds: ['mid-1'],
          items: [
            {
              content: [{ type: 'image', data: 'AQID', mimeType: 'image/png' }],
            },
          ],
        },
      },
      {
        type: 'status',
        text: 'text only',
        data: {
          messages: ['text only'],
          messageIds: ['mid-2'],
          items: [{}],
        },
      },
    ]);
  });

  it('preserves replay source metadata on an image-only user block', () => {
    const events = normalizeDaemonEvent({
      id: 4,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'user_message_chunk',
          content: { type: 'image', data: 'AQID', mimeType: 'image/png' },
          _meta: {
            source: 'mid_turn_message_injected',
            qwenDiscreteMessage: true,
            qwenTranscript: { sourceRecordIds: ['record-1'] },
          },
        },
      },
    });
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      events,
    );

    expect(state.blocks).toMatchObject([
      {
        kind: 'user',
        images: [{ data: 'AQID', mimeType: 'image/png' }],
        meta: {
          source: 'mid_turn_message_injected',
          qwenDiscreteMessage: true,
        },
      },
    ]);
  });

  it('normalizes a reference-only image block into the media-unavailable placeholder', () => {
    // Replay producers persist uploaded attachments as media references
    // (`attachmentId`, no inline bytes). Paths that normalize without hydrating
    // (offline record projections) must degrade to a visible placeholder
    // instead of silently dropping the user's message.
    expect(
      normalizeDaemonEvent({
        id: 7,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'user_message_chunk',
            content: {
              type: 'image',
              attachmentId: 'media-1',
              mimeType: 'image/png',
              size: 3,
            },
            _meta: {
              source: 'mid_turn_message_injected',
              qwenDiscreteMessage: true,
              qwenTranscript: { sourceRecordIds: ['record-1'] },
            },
          },
        },
      }),
    ).toEqual([
      expect.objectContaining({
        type: 'user.text.delta',
        text: '[Attachment is no longer available]',
        sourceRecordIds: ['record-1'],
        meta: {
          source: 'mid_turn_message_injected',
          qwenDiscreteMessage: true,
        },
      }),
    ]);
  });

  it('keeps live discrete user messages in separate blocks', () => {
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      [
        {
          type: 'user.text.delta',
          text: 'first',
          meta: { qwenDiscreteMessage: true },
        },
        {
          type: 'user.text.delta',
          text: 'second',
          meta: { qwenDiscreteMessage: true },
        },
      ],
      { now: 2 },
    );

    expect(state.blocks).toMatchObject([
      { kind: 'user', text: 'first' },
      { kind: 'user', text: 'second' },
    ]);
  });

  it('separates recorded user lanes without splitting one segment', () => {
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      [
        {
          type: 'user.text.delta',
          text: 'first\n',
          segmentId: 'record-1:0',
          sourceRecordIds: ['record-1'],
          meta: { qwenDiscreteMessage: true },
        },
        {
          type: 'user.text.delta',
          text: '[Attachment is no longer available]',
          segmentId: 'record-1:1',
          sourceRecordIds: ['record-1'],
          meta: { qwenDiscreteMessage: true },
        },
        {
          type: 'user.text.delta',
          text: 'second',
          segmentId: 'record-1:2',
          sourceRecordIds: ['record-1'],
          meta: { qwenDiscreteMessage: true },
        },
        {
          type: 'user.text.delta',
          text: 'third',
          segmentId: 'record-1:2',
          sourceRecordIds: ['record-1'],
          meta: { qwenDiscreteMessage: true },
        },
      ],
      { now: 2 },
    );

    expect(state.blocks).toMatchObject([
      {
        kind: 'user',
        text: 'first\n[Attachment is no longer available]\nsecondthird',
        segmentId: 'record-1:2',
      },
    ]);
  });

  it('leaves file attachment references for lazy preview consumers', () => {
    const textEvents = normalizeDaemonEvent({
      id: 7,
      v: 1,
      type: 'session_update',
      data: {
        sessionUpdate: 'user_message_chunk',
        content: { type: 'text', text: 'check this' },
      },
    });
    const events = normalizeDaemonEvent({
      id: 8,
      v: 1,
      type: 'session_update',
      data: {
        sessionUpdate: 'user_message_chunk',
        content: {
          type: 'resource',
          attachmentId: 'notes.txt',
          mimeType: 'text/plain',
          size: 0,
        },
      },
    });

    expect(events).toEqual([
      expect.objectContaining({
        type: 'user.file.delta',
        name: 'notes.txt',
        mimeType: 'text/plain',
        attachmentId: 'notes.txt',
      }),
    ]);

    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      [...textEvents, ...events],
    );
    expect(state.blocks).toMatchObject([
      {
        kind: 'user',
        text: 'check this',
        files: [
          {
            name: 'notes.txt',
            mimeType: 'text/plain',
            attachmentId: 'notes.txt',
          },
        ],
      },
    ]);
  });

  it('normalizes an image-only mid-turn message without dropping its slot', () => {
    const data = {
      sessionId: 's1',
      messages: [''],
      items: [
        {
          content: [{ type: 'image', data: 'AQID', mimeType: 'image/png' }],
        },
      ],
    };
    expect(
      normalizeDaemonEvent({
        id: 2,
        v: 1,
        type: 'mid_turn_message_injected',
        data,
      }),
    ).toEqual([
      expect.objectContaining({
        type: 'status',
        text: '',
        source: 'mid_turn_message_injected',
        data,
      }),
    ]);
  });

  it('normalizes a resource-only mid-turn message without dropping its slot', () => {
    const data = {
      sessionId: 's1',
      messages: [''],
      items: [
        {
          content: [
            {
              type: 'resource',
              attachmentId: 'notes.txt',
              mimeType: 'text/plain',
              size: 0,
            },
          ],
        },
      ],
    };
    expect(
      normalizeDaemonEvent({
        id: 3,
        v: 1,
        type: 'mid_turn_message_injected',
        data,
      }),
    ).toEqual([
      expect.objectContaining({
        type: 'status',
        text: '',
        source: 'mid_turn_message_injected',
        data,
      }),
    ]);
  });

  it('normalizes a degraded-media mid-turn echo instead of dropping it', () => {
    // The drain's media-failure path publishes `messages: ['']` whose item
    // content is the media-unavailable text block (no image blocks); the
    // guard must keep the user's injected echo renderable.
    const data = {
      sessionId: 's1',
      messages: [''],
      messageIds: ['mid-gone'],
      items: [
        {
          content: [
            { type: 'text', text: '[Attachment is no longer available]' },
          ],
        },
      ],
    };
    expect(
      normalizeDaemonEvent({
        id: 5,
        v: 1,
        type: 'mid_turn_message_injected',
        data,
      }),
    ).toEqual([
      expect.objectContaining({
        type: 'status',
        text: '',
        source: 'mid_turn_message_injected',
        data,
      }),
    ]);
  });

  it('store.clearAwaitingResync clears latch', async () => {
    const { createDaemonTranscriptStore } = await import(
      '../../src/daemon/ui/index.js'
    );
    const store = createDaemonTranscriptStore();
    store.dispatch({
      type: 'session.state_resync_required',
      reason: 'sse_eviction',
      lastDeliveredId: 5,
      earliestAvailableId: 12,
    } as never);
    expect(store.getSnapshot().awaitingResync).toBe(true);
    store.clearAwaitingResync();
    expect(store.getSnapshot().awaitingResync).toBe(false);
  });
});

describe('R6 review batch — recovery flow + pending pointer', () => {
  it('newly-created tool block with undefined status sets currentToolCallId to its default `pending`', () => {
    let state = createDaemonTranscriptState({ now: 1 });
    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'unspecified',
            title: 'starting',
            // no status — daemon emit without explicit status field
          },
        },
      } as never),
      { now: 2 },
    );
    // Block has effective status 'pending' AND currentToolCallId points to it.
    const block = state.blocks.find(
      (b): b is Extract<typeof b, { kind: 'tool' }> =>
        b.kind === 'tool' && b.toolCallId === 'unspecified',
    )!;
    expect(block.status).toBe('pending');
    expect(state.currentToolCallId).toBe('unspecified');
  });

  it('clearAwaitingResync FIRST then dispatch new events: events flow', async () => {
    const { createDaemonTranscriptStore } = await import(
      '../../src/daemon/ui/index.js'
    );
    const store = createDaemonTranscriptStore();
    // Set the latch.
    store.dispatch({
      type: 'session.state_resync_required',
      reason: 'sse_eviction',
      lastDeliveredId: 5,
      earliestAvailableId: 12,
    } as never);
    expect(store.getSnapshot().awaitingResync).toBe(true);
    // Clear BEFORE the new event stream.
    store.clearAwaitingResync();
    expect(store.getSnapshot().awaitingResync).toBe(false);
    // Now dispatch a normal event — should land in transcript.
    store.dispatch(
      normalizeDaemonEvent({
        id: 100,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'replay-event-1' },
          },
        },
      } as never),
    );
    const text = store
      .getSnapshot()
      .blocks.map((b) =>
        b.kind === 'assistant' ? (b as { text: string }).text : '',
      )
      .join('');
    expect(text).toContain('replay-event-1');
  });

  it('clearAwaitingResync AFTER dispatching events: events ARE dropped (documents the flow)', async () => {
    // This test pins the correct flow as documented: latch drops everything
    // until cleared. If a consumer dispatches events FIRST then clears, the
    // events are lost.
    const { createDaemonTranscriptStore } = await import(
      '../../src/daemon/ui/index.js'
    );
    const store = createDaemonTranscriptStore();
    store.dispatch({
      type: 'session.state_resync_required',
      reason: 'sse_eviction',
      lastDeliveredId: 5,
      earliestAvailableId: 12,
    } as never);
    // WRONG order — dispatch BEFORE clear (replay window).
    store.dispatch(
      normalizeDaemonEvent({
        id: 101,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'replay-event-2' },
          },
        },
      } as never),
    );
    store.clearAwaitingResync();
    // Event was dropped by the latch.
    const text = store
      .getSnapshot()
      .blocks.map((b) =>
        b.kind === 'assistant' ? (b as { text: string }).text : '',
      )
      .join('');
    expect(text).not.toContain('replay-event-2');
  });
});

describe('R7 review batch — markdown escape + details sanitization', () => {
  it('escapeMarkdownText escapes < in metadata fields (titles/kinds) for HTML-backed pipelines', async () => {
    const { daemonBlockToMarkdown, createDaemonToolPreview } = await import(
      '../../src/daemon/ui/index.js'
    );
    // `escapeMarkdownText` is applied to METADATA fields (title /
    // toolKind / status) — those are reviewer-untrusted and should
    // escape `<` to prevent raw HTML pass-through when consumers run
    // the markdown through markdown-it with html:true. Assistant /
    // user / thought BODIES are intentionally NOT escape-formatted
    // (they're markdown content; escaping `<` there would mangle
    // legitimate markdown).
    const block = {
      id: 'b',
      kind: 'tool' as const,
      toolCallId: 't',
      // Reviewer-untrusted title from a malicious daemon emit / tool
      // response. Markdown escape must defang `<`.
      title: '<img src=x onerror=alert(1)>',
      status: 'running',
      preview: createDaemonToolPreview(
        { command: 'echo hi' },
        { toolName: 'Bash', toolKind: 'tool' },
      ),
      clientReceivedAt: 1,
      createdAt: 1,
      updatedAt: 1,
    };
    const md = daemonBlockToMarkdown(block);
    // The `<` is escaped to `\<` — markdown-it will render that as a
    // literal `<` character which then gets HTML-escaped in the
    // markdown→HTML pipeline. Verify the escape is present, AND that
    // no unescaped `<img` survives.
    expect(md).toContain('\\<img');
    expect(md).not.toMatch(/(?<!\\)<img/);
  });

  it('markdown tool block details strips URL credentials when sanitizeUrls:true', async () => {
    const { daemonBlockToMarkdown, createDaemonToolPreview } = await import(
      '../../src/daemon/ui/index.js'
    );
    const block = {
      id: 'b',
      kind: 'tool' as const,
      toolCallId: 't',
      title: 'Fetch',
      status: 'running',
      preview: createDaemonToolPreview(
        { url: 'https://api.example.com/v1', method: 'GET' },
        { toolName: 'WebFetch', toolKind: 'tool' },
      ),
      // details simulates the serialized rawInput JSON containing a URL
      // with Basic Auth userinfo, query token, and OAuth fragment token.
      details:
        '{\n  "url": "https://admin:BASIC_LEAK@api.example.com/v1?token=QUERY_LEAK&x-amz-credential=AWS_LEAK#access_token=FRAG_LEAK"\n}',
      clientReceivedAt: 1,
      createdAt: 1,
      updatedAt: 1,
    };
    const md = daemonBlockToMarkdown(block, { sanitizeUrls: true });
    expect(md).not.toContain('BASIC_LEAK');
    expect(md).not.toContain('QUERY_LEAK');
    expect(md).not.toContain('AWS_LEAK');
    expect(md).not.toContain('FRAG_LEAK');
  });

  it('markdown tool block details preserves URLs verbatim when sanitizeUrls:false (back-compat)', async () => {
    const { daemonBlockToMarkdown, createDaemonToolPreview } = await import(
      '../../src/daemon/ui/index.js'
    );
    const block = {
      id: 'b',
      kind: 'tool' as const,
      toolCallId: 't',
      title: 'Fetch',
      status: 'running',
      preview: createDaemonToolPreview(
        { url: 'https://api.example.com/v1', method: 'GET' },
        { toolName: 'WebFetch', toolKind: 'tool' },
      ),
      details: '{\n  "url": "https://api.example.com/v1?token=visible"\n}',
      clientReceivedAt: 1,
      createdAt: 1,
      updatedAt: 1,
    };
    const md = daemonBlockToMarkdown(block);
    // Default (no sanitizeUrls) — details survive verbatim per existing
    // contract; consumers must opt in.
    expect(md).toContain('token=visible');
  });
});

describe('cross-client event recognition (prompt_cancelled / replay_complete)', () => {
  it('merges authoritative cancellation timing without changing the previous snapshot', () => {
    const [provisional] = normalizeDaemonEvent({
      v: 1,
      type: 'prompt_cancelled',
      promptId: 'p1',
      data: {},
    });
    expect(provisional).toMatchObject({
      type: 'prompt.cancelled',
      promptId: 'p1',
    });
    const before = reduceDaemonTranscriptEvents(createDaemonTranscriptState(), [
      provisional,
    ]);
    const timing = normalizeDaemonEvent({
      v: 1,
      type: 'turn_complete',
      promptId: 'p1',
      data: {
        stopReason: 'cancelled',
        promptCancelled: { elapsedMs: 10999, cancelledAt: 12000 },
      },
    });
    let after = reduceDaemonTranscriptEvents(before, timing);
    after = reduceDaemonTranscriptEvents(after, [provisional, ...timing]);
    expect(before.blocks).toHaveLength(1);
    expect(before.blocks[0]).not.toHaveProperty('elapsedMs');
    expect(after.blocks).toEqual([
      expect.objectContaining({
        id: before.blocks[0].id,
        kind: 'prompt_cancelled',
        promptId: 'p1',
        elapsedMs: 10999,
        serverTimestamp: 12000,
      }),
    ]);
    const enriched = reduceDaemonTranscriptEvents(after, [
      { type: 'prompt.cancelled', promptId: 'p1', elapsedMs: 11000 },
    ]);
    expect(enriched.blocks[0]).toMatchObject({
      serverTimestamp: 12000,
      elapsedMs: 11000,
    });
    expect(after.blocks[0]).toMatchObject({ elapsedMs: 10999 });
    after = reduceDaemonTranscriptEvents(after, [
      { ...timing[0], promptId: 'p2' },
    ]);
    expect(after.blocks).toHaveLength(2);
  });

  it.each([
    { elapsedMs: -1, cancelledAt: 12000 },
    { elapsedMs: NaN, cancelledAt: 12000 },
    { elapsedMs: 1000, cancelledAt: Infinity },
    { elapsedMs: '1000', cancelledAt: 12000 },
    undefined,
  ])(
    'ignores malformed or legacy cancellation timing %j',
    (promptCancelled) => {
      expect(
        normalizeDaemonEvent({
          v: 1,
          type: 'turn_complete',
          promptId: 'p1',
          data: { stopReason: 'cancelled', promptCancelled },
        }),
      ).toEqual([]);
    },
  );

  it('normalizes prompt_cancelled to prompt.cancelled (not debug)', () => {
    const events = normalizeDaemonEvent({
      id: 1,
      v: 1,
      type: 'prompt_cancelled',
      originatorClientId: 'client-X',
      data: { sessionId: 's1' },
    } as never);
    expect(events).toEqual([
      expect.objectContaining({
        type: 'prompt.cancelled',
        originatorClientId: 'client-X',
      }),
    ]);
    // No reason for a plain user cancel.
    expect(events[0]).not.toHaveProperty('reason');
  });

  it('uses the persisted cancellation identity when replayed during another prompt', () => {
    const events = normalizeDaemonEvent({
      v: 1,
      type: 'session_update',
      promptId: 'current-prompt',
      data: {
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: '' },
          _meta: {
            promptCancelled: {
              promptId: 'cancelled-prompt',
              cancelledAt: 1000,
              elapsedMs: 0,
            },
          },
        },
      },
    });
    expect(events).toEqual([
      expect.objectContaining({
        type: 'prompt.cancelled',
        promptId: 'cancelled-prompt',
        elapsedMs: 0,
      }),
    ]);
  });

  it('forwards the prompt_cancelled reason (C3 forward_failed)', () => {
    const events = normalizeDaemonEvent({
      id: 1,
      v: 1,
      type: 'prompt_cancelled',
      data: { sessionId: 's1', reason: 'forward_failed' },
    } as never);
    expect(events[0]).toMatchObject({
      type: 'prompt.cancelled',
      reason: 'forward_failed',
    });
  });

  it('normalizes replay_complete to session.replay_complete with count', () => {
    const events = normalizeDaemonEvent({
      id: 1,
      v: 1,
      type: 'replay_complete',
      data: { replayedCount: 3, lastEventId: 7 },
    } as never);
    expect(events[0]).toMatchObject({
      type: 'session.replay_complete',
      replayedCount: 3,
      lastReplayedEventId: 7,
    });
  });

  it('prefers canonical lastReplayedEventId over the deprecated lastEventId alias (D4)', () => {
    const events = normalizeDaemonEvent({
      id: 1,
      v: 1,
      type: 'replay_complete',
      // Both present, different values — canonical must win.
      data: { replayedCount: 2, lastReplayedEventId: 9, lastEventId: 7 },
    } as never);
    expect(events[0]).toMatchObject({
      type: 'session.replay_complete',
      lastReplayedEventId: 9,
    });
  });

  it('replay_complete with zero replay (empty ring) normalizes cleanly', () => {
    const events = normalizeDaemonEvent({
      id: 1,
      v: 1,
      type: 'replay_complete',
      data: { replayedCount: 0 },
    } as never);
    expect(events[0]).toMatchObject({
      type: 'session.replay_complete',
      replayedCount: 0,
    });
    expect(events[0]).not.toHaveProperty('lastReplayedEventId');
  });

  it('prompt.cancelled clears in-flight tool spinners in the reducer', () => {
    let state = createDaemonTranscriptState({ now: 1 });
    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'running-tool',
            title: 'long task',
            status: 'running',
          },
        },
      } as never),
      { now: 2 },
    );
    // Peer cancel arrives.
    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 2,
        v: 1,
        type: 'prompt_cancelled',
        originatorClientId: 'peer',
        data: { sessionId: 's1' },
      } as never),
      { now: 3 },
    );
    const block = state.blocks.find(
      (b): b is Extract<typeof b, { kind: 'tool' }> =>
        b.kind === 'tool' && b.toolCallId === 'running-tool',
    )!;
    expect(block.status).toBe('cancelled');
    expect(state.currentToolCallId).toBeUndefined();
  });

  it('session.replay_complete is a no-op against blocks', () => {
    let state = createDaemonTranscriptState({ now: 1 });
    const before = state.blocks.length;
    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 1,
        v: 1,
        type: 'replay_complete',
        data: { replayedCount: 5, lastEventId: 5 },
      } as never),
      { now: 2 },
    );
    expect(state.blocks.length).toBe(before);
  });
});

describe('permission_resolved voterClientId (A4)', () => {
  it('exposes voterClientId from data', () => {
    const [evt] = normalizeDaemonEvent({
      id: 1,
      v: 1,
      type: 'permission_resolved',
      originatorClientId: 'client_B',
      data: {
        requestId: 'perm-1',
        outcome: { outcome: 'selected', optionId: 'allow' },
        voterClientId: 'client_B',
      },
    } as never);
    expect(evt).toMatchObject({
      type: 'permission.resolved',
      requestId: 'perm-1',
      voterClientId: 'client_B',
    });
  });

  it('falls back to the envelope originatorClientId when data.voterClientId is absent (old daemon)', () => {
    const [evt] = normalizeDaemonEvent({
      id: 1,
      v: 1,
      type: 'permission_resolved',
      originatorClientId: 'client_B',
      data: {
        requestId: 'perm-1',
        outcome: { outcome: 'selected', optionId: 'allow' },
      },
    } as never);
    expect(evt).toMatchObject({
      type: 'permission.resolved',
      voterClientId: 'client_B',
    });
  });

  it('omits voterClientId for a no-voter resolution (neither field present)', () => {
    const [evt] = normalizeDaemonEvent({
      id: 1,
      v: 1,
      type: 'permission_resolved',
      data: {
        requestId: 'perm-1',
        outcome: { outcome: 'cancelled' },
      },
    } as never);
    expect(evt).toMatchObject({ type: 'permission.resolved' });
    expect(evt).not.toHaveProperty('voterClientId');
  });

  it('distinguishes the prompt originator (request) from the voter (resolved) when they differ', () => {
    // The whole point of A4: client A submits the prompt that triggers the
    // permission request; a DIFFERENT client B casts the resolving vote.
    // The request carries A as originator; the resolution carries B as voter.
    const [request] = normalizeDaemonEvent({
      id: 1,
      v: 1,
      type: 'permission_request',
      originatorClientId: 'client_A',
      data: {
        requestId: 'perm-1',
        toolCall: { name: 'Bash', command: 'rm -rf build' },
        options: [{ optionId: 'allow', label: 'Allow', raw: null }],
      },
    } as never);
    const [resolved] = normalizeDaemonEvent({
      id: 2,
      v: 1,
      type: 'permission_resolved',
      originatorClientId: 'client_B',
      data: {
        requestId: 'perm-1',
        outcome: { outcome: 'selected', optionId: 'allow' },
        voterClientId: 'client_B',
      },
    } as never);
    expect(request).toMatchObject({
      type: 'permission.request',
      originatorClientId: 'client_A',
    });
    expect(resolved).toMatchObject({
      type: 'permission.resolved',
      voterClientId: 'client_B',
    });
    // The voter is NOT the prompt originator — the disambiguation A4 enables.
    expect((resolved as { voterClientId?: string }).voterClientId).not.toBe(
      (request as { originatorClientId?: string }).originatorClientId,
    );
  });
});

describe('daemon assist push: followup_suggestion', () => {
  it('normalizes followup_suggestion to followup.suggestion with payload', () => {
    const events = normalizeDaemonEvent({
      id: 7,
      v: 1,
      type: 'followup_suggestion',
      originatorClientId: 'client-A',
      data: {
        sessionId: 's-1',
        suggestion: 'Run the build?',
        promptId: 's-1########3',
      },
    } as never);
    expect(events).toEqual([
      expect.objectContaining({
        type: 'followup.suggestion',
        sessionId: 's-1',
        suggestion: 'Run the build?',
        promptId: 's-1########3',
        originatorClientId: 'client-A',
        eventId: 7,
      }),
    ]);
  });

  it('routes malformed followup_suggestion to debug fallback', () => {
    // Missing `promptId` — the normalizer rejects via fallbackDebug
    // rather than synthesizing a typed event with partial data.
    const events = normalizeDaemonEvent({
      id: 8,
      v: 1,
      type: 'followup_suggestion',
      data: { sessionId: 's-1', suggestion: 'Hi' },
    } as never);
    expect(events).toEqual([
      expect.objectContaining({
        type: 'debug',
        text: expect.stringContaining('malformed followup_suggestion'),
      }),
    ]);
  });

  it('transcript reducer stores lastFollowupSuggestion without appending a block', () => {
    let state = createDaemonTranscriptState({ now: 1 });
    const before = state.blocks.length;
    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 1,
        v: 1,
        type: 'followup_suggestion',
        data: {
          sessionId: 's-1',
          suggestion: 'What did you find?',
          promptId: 's-1########2',
        },
      } as never),
      { now: 2 },
    );
    // Sidechannel only — no chat-stream block.
    expect(state.blocks.length).toBe(before);
    expect(state.lastFollowupSuggestion).toEqual({
      suggestion: 'What did you find?',
      promptId: 's-1########2',
    });
    expect(state.lastEventId).toBe(1);
  });

  it('latest followup_suggestion replaces the prior one for the session', () => {
    let state = createDaemonTranscriptState({ now: 1 });
    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 1,
        v: 1,
        type: 'followup_suggestion',
        data: {
          sessionId: 's-1',
          suggestion: 'First suggestion',
          promptId: 's-1########1',
        },
      } as never),
      { now: 2 },
    );
    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 2,
        v: 1,
        type: 'followup_suggestion',
        data: {
          sessionId: 's-1',
          suggestion: 'Second suggestion',
          promptId: 's-1########2',
        },
      } as never),
      { now: 3 },
    );
    expect(state.lastFollowupSuggestion).toEqual({
      suggestion: 'Second suggestion',
      promptId: 's-1########2',
    });
  });

  it('clears lastFollowupSuggestion when a new user prompt starts', () => {
    let state = createDaemonTranscriptState({ now: 1 });
    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 1,
        v: 1,
        type: 'followup_suggestion',
        data: {
          sessionId: 's-1',
          suggestion: 'Try this',
          promptId: 's-1########1',
        },
      } as never),
      { now: 2 },
    );
    expect(state.lastFollowupSuggestion).toBeDefined();

    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 2,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'user_message_chunk',
            content: { type: 'text', text: 'next question' },
          },
        },
      } as never),
      { now: 3 },
    );
    expect(state.lastFollowupSuggestion).toBeUndefined();
  });

  it('store.clearFollowupSuggestion drops the sidechannel suggestion', () => {
    const store = createDaemonTranscriptStore();
    store.dispatch(
      normalizeDaemonEvent({
        id: 1,
        v: 1,
        type: 'followup_suggestion',
        data: {
          sessionId: 's-1',
          suggestion: 'Care to elaborate?',
          promptId: 's-1########4',
        },
      } as never),
    );
    // queueMicrotask flush
    return Promise.resolve().then(() => {
      expect(store.getSnapshot().lastFollowupSuggestion).toEqual({
        suggestion: 'Care to elaborate?',
        promptId: 's-1########4',
      });
      store.clearFollowupSuggestion();
      return Promise.resolve().then(() => {
        expect(store.getSnapshot().lastFollowupSuggestion).toBeUndefined();
        // Idempotent: calling again is a no-op (no throw).
        store.clearFollowupSuggestion();
      });
    });
  });

  it('terminal renderer surfaces followup suggestion as a debug-style line', () => {
    const text = daemonUiEventToTerminalText({
      type: 'followup.suggestion',
      sessionId: 's-1',
      suggestion: 'Try running the tests',
      promptId: 's-1########5',
    } as DaemonUiEvent);
    expect(text).toContain('suggestion');
    expect(text).toContain('Try running the tests');
  });
});

describe('permission_request normalization for Agent tools', () => {
  it('keeps Agent toolCall metadata on permission.request without synthesizing tool.update', () => {
    const events = normalizeDaemonEvent({
      id: 100,
      v: 1,
      type: 'permission_request',
      data: {
        requestId: 'req-1',
        sessionId: 'sess-1',
        toolCall: {
          toolCallId: 'call_agent_1',
          title: 'Query website',
          status: 'pending',
          rawInput: {
            description: 'Query website',
            prompt: 'fetch data from site',
            subagent_type: 'Explore',
          },
          content: [],
          kind: 'other',
          locations: [],
        },
        options: [
          { optionId: 'proceed_once', name: 'Allow', kind: 'allow_once' },
          { optionId: 'cancel', name: 'Reject', kind: 'reject_once' },
        ],
      },
    } as never);

    expect(events).toHaveLength(1);
    expect(events[0].type).toBe('permission.request');
    const permissionEvent = events[0] as Extract<
      DaemonUiEvent,
      { type: 'permission.request' }
    >;
    expect(permissionEvent.toolCall).toMatchObject({
      toolCallId: 'call_agent_1',
      title: 'Query website',
      rawInput: { subagent_type: 'Explore' },
    });
  });

  it('emits only permission.request when toolCall has no subagent_type', () => {
    const events = normalizeDaemonEvent({
      id: 101,
      v: 1,
      type: 'permission_request',
      data: {
        requestId: 'req-2',
        toolCall: {
          toolCallId: 'call_bash_1',
          title: 'Bash: rm -rf build',
          status: 'pending',
          rawInput: { command: 'rm -rf build' },
        },
        options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
      },
    } as never);

    expect(events).toHaveLength(1);
    expect(events[0].type).toBe('permission.request');
  });

  it('does not create SDK tool blocks from Agent permission_request', () => {
    let state = createDaemonTranscriptState({ now: 1000 });

    const permEvents = normalizeDaemonEvent({
      id: 200,
      v: 1,
      type: 'permission_request',
      data: {
        requestId: 'req-agent',
        sessionId: 'sess-1',
        toolCall: {
          toolCallId: 'call_agent_x',
          title: 'Research task',
          status: 'pending',
          rawInput: { subagent_type: 'Explore', prompt: 'research' },
          content: [],
          kind: 'other',
        },
        options: [
          { optionId: 'proceed_once', name: 'Allow', kind: 'allow_once' },
        ],
      },
    } as never);

    state = reduceDaemonTranscriptEvents(state, permEvents, { now: 1001 });

    const toolBlocks = state.blocks.filter((b) => b.kind === 'tool');
    expect(toolBlocks).toHaveLength(0);

    const subToolEvents = normalizeDaemonEvent({
      id: 201,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'call_subtool_1',
          toolName: 'web_fetch',
          title: 'Fetch page',
          status: 'pending',
          parentToolCallId: 'call_agent_x',
          subagentType: 'Explore',
          rawInput: { url: 'https://example.com' },
        },
      },
    } as never);

    state = reduceDaemonTranscriptEvents(state, subToolEvents, { now: 1002 });

    const subToolBlocks = state.blocks.filter(
      (b) => b.kind === 'tool' && b.toolCallId === 'call_subtool_1',
    );
    expect(subToolBlocks).toHaveLength(1);
    expect(subToolBlocks[0]).toMatchObject({
      parentToolCallId: 'call_agent_x',
    });
    expect((subToolBlocks[0] as { parentBlockId?: string }).parentBlockId).toBe(
      undefined,
    );
  });
});

describe('parallel subAgent text interleaving — normalizer', () => {
  it('extracts parentToolCallId from _meta on agent_message_chunk', () => {
    const events = normalizeDaemonEvent({
      id: 1,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'hello' },
          _meta: { parentToolCallId: 'task-A', subagentType: 'reviewer' },
        },
      },
    } as never);
    expect(events).toEqual([
      expect.objectContaining({
        type: 'assistant.text.delta',
        text: 'hello',
        parentToolCallId: 'task-A',
      }),
    ]);
  });

  it('extracts parentToolCallId from _meta on agent_thought_chunk', () => {
    const events = normalizeDaemonEvent({
      id: 2,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'agent_thought_chunk',
          content: { type: 'text', text: 'thinking' },
          _meta: { parentToolCallId: 'task-B' },
        },
      },
    } as never);
    expect(events).toEqual([
      expect.objectContaining({
        type: 'thought.text.delta',
        text: 'thinking',
        parentToolCallId: 'task-B',
      }),
    ]);
  });

  it('omits parentToolCallId when _meta is absent', () => {
    const events = normalizeDaemonEvent({
      id: 3,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'no meta' },
        },
      },
    } as never);
    expect(events[0]).not.toHaveProperty('parentToolCallId');
  });

  it('drops non-string parentToolCallId from _meta', () => {
    const events = normalizeDaemonEvent({
      id: 4,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'bad meta' },
          _meta: { parentToolCallId: 12345 },
        },
      },
    } as never);
    expect(events[0]).not.toHaveProperty('parentToolCallId');
  });
});

describe('daemon UI normalizer — artifact events', () => {
  it('normalizes artifact_changed as a structured session event', () => {
    const events = normalizeDaemonEvent({
      type: 'artifact_changed',
      data: {
        sessionId: 'session-1',
        change: {
          action: 'updated',
          artifactId: 'artifact-1',
          artifact: {
            id: 'artifact-1',
            title: 'Report',
            kind: 'html',
            storage: 'workspace',
            source: 'tool',
            status: 'available',
          },
        },
      },
    } as never);

    expect(events).toEqual([
      expect.objectContaining({
        type: 'session.artifact.changed',
        sessionId: 'session-1',
        change: expect.objectContaining({
          action: 'updated',
          artifactId: 'artifact-1',
        }),
      }),
    ]);
  });

  it('falls back to debug for malformed artifact_changed payloads', () => {
    const events = normalizeDaemonEvent({
      type: 'artifact_changed',
      data: { sessionId: 'session-1' },
    } as never);

    expect(events).toEqual([
      expect.objectContaining({
        type: 'debug',
        text: 'artifact_changed: malformed artifact_changed payload',
      }),
    ]);
  });

  it('falls back to debug when artifact_changed change misses required fields', () => {
    const events = normalizeDaemonEvent({
      type: 'artifact_changed',
      data: {
        sessionId: 'session-1',
        change: {},
      },
    } as never);

    expect(events).toEqual([
      expect.objectContaining({
        type: 'debug',
        text: 'artifact_changed: missing action or artifactId',
      }),
    ]);
  });
});

describe('parallel subAgent text interleaving fix', () => {
  it('drops subagent detail blocks while retaining parent usage', () => {
    let state = createDaemonTranscriptState({
      now: 1,
      retainSubagentBlocks: false,
    });

    state = reduceDaemonTranscriptEvents(state, [
      { type: 'assistant.text.delta', text: 'Main response' },
      {
        type: 'tool.update',
        toolCallId: 'agent-task-A',
        toolName: 'agent',
        status: 'running',
      },
      {
        type: 'assistant.text.delta',
        text: 'Subagent answer',
        parentToolCallId: 'agent-task-A',
      },
      {
        type: 'thought.text.delta',
        text: 'Subagent thinking',
        parentToolCallId: 'agent-task-A',
      },
      {
        type: 'tool.update',
        toolCallId: 'child-tool',
        status: 'completed',
        parentToolCallId: 'agent-task-A',
        rawOutput: 'large tool output',
      },
      {
        type: 'assistant.usage',
        usage: { inputTokens: 100, outputTokens: 20, cachedTokens: 40 },
        parentToolCallId: 'agent-task-A',
      },
    ] as DaemonUiEvent[]);

    expect(state.blocks).toHaveLength(2);
    expect(state.blocks[0]).toMatchObject({
      kind: 'assistant',
      text: 'Main response',
    });
    expect(state.blocks[1]).toMatchObject({
      kind: 'tool',
      toolCallId: 'agent-task-A',
      rawOutput: {
        type: 'task_execution',
        status: 'running',
        executionSummary: {
          inputTokens: 100,
          outputTokens: 20,
          cachedTokens: 40,
          totalTokens: 120,
        },
      },
    });

    state = reduceDaemonTranscriptEvents(state, [
      {
        type: 'tool.update',
        toolCallId: 'agent-task-A',
        toolName: 'agent',
        status: 'completed',
        content: [{ type: 'content', text: 'large result' }],
        rawOutput: {
          type: 'task_execution',
          status: 'completed',
          result: 'large result',
          taskPrompt: 'large prompt',
          toolCalls: [{ callId: 'child-tool' }],
          skills: ['repo-ops'],
          executionSummary: {
            inputTokens: 100,
            outputTokens: 20,
            cachedTokens: 40,
            totalTokens: 120,
          },
        },
      },
    ] as DaemonUiEvent[]);

    expect(
      (state.blocks[1] as { rawOutput?: Record<string, unknown> }).rawOutput,
    ).not.toMatchObject({
      result: expect.anything(),
      taskPrompt: expect.anything(),
      toolCalls: expect.anything(),
    });
    // The keep-set is what survives compaction. This pins `skills`
    // specifically — not the whole set — because dropping it from that list
    // otherwise ships green and a session restored from a persisted
    // transcript silently loses the skill list the live run recorded.
    expect(
      (state.blocks[1] as { rawOutput?: Record<string, unknown> }).rawOutput,
    ).toMatchObject({ skills: ['repo-ops'] });
    expect(state.blocks[1]).not.toHaveProperty('content');
  });

  it.each([
    { inputTokens: 1000, outputTokens: 200, cachedTokens: 100 },
    { outputTokens: 200 },
  ])(
    'preserves accumulated usage after a lower or partial persisted aggregate: %j',
    (summary) => {
      let state = createDaemonTranscriptState({
        now: 1,
        retainSubagentBlocks: false,
      });

      state = reduceDaemonTranscriptEvents(state, [
        {
          type: 'tool.update',
          toolCallId: 'agent-task-B',
          toolName: 'agent',
          status: 'running',
          rawOutput: { type: 'task_execution', status: 'running' },
        },
        {
          type: 'assistant.usage',
          usage: { inputTokens: 5000, outputTokens: 800, cachedTokens: 200 },
          parentToolCallId: 'agent-task-B',
        },
      ] as DaemonUiEvent[]);

      expect(state.blocks[0]).toMatchObject({
        kind: 'tool',
        rawOutput: {
          executionSummary: {
            inputTokens: 5000,
            outputTokens: 800,
            cachedTokens: 200,
            totalTokens: 5800,
          },
        },
      });

      state = reduceDaemonTranscriptEvents(state, [
        {
          type: 'tool.update',
          toolCallId: 'agent-task-B',
          toolName: 'agent',
          status: 'completed',
          sourceRecordIds: ['result-B'],
          rawOutput: {
            type: 'task_execution',
            status: 'completed',
            executionSummary: summary,
          },
        },
        {
          type: 'assistant.usage',
          parentToolCallId: 'agent-task-B',
          sourceRecordIds: ['result-B'],
          usage: {
            inputTokens: summary.inputTokens ?? 0,
            outputTokens: summary.outputTokens,
            cachedTokens: summary.cachedTokens ?? 0,
          },
        },
      ] as DaemonUiEvent[]);

      expect(state.blocks[0]).toMatchObject({
        kind: 'tool',
        status: 'completed',
        rawOutput: {
          type: 'task_execution',
          status: 'completed',
          executionSummary: {
            inputTokens: 5000,
            outputTokens: 800,
            cachedTokens: 200,
            totalTokens: 5800,
          },
        },
      });
    },
  );

  it('keeps merged subagent totals consistent without mutating the event', () => {
    let state = createDaemonTranscriptState({
      now: 1,
      retainSubagentBlocks: false,
    });
    state = reduceDaemonTranscriptEvents(state, [
      {
        type: 'tool.update',
        toolCallId: 'agent-task-C',
        toolName: 'agent',
        status: 'running',
        rawOutput: {
          type: 'task_execution',
          executionSummary: {
            inputTokens: 5000,
            outputTokens: 800,
            totalTokens: 5800,
          },
        },
      },
    ] as DaemonUiEvent[]);
    const completed = {
      type: 'tool.update' as const,
      toolCallId: 'agent-task-C',
      toolName: 'agent',
      status: 'completed',
      rawOutput: {
        type: 'task_execution',
        executionSummary: {
          inputTokens: 4500,
          outputTokens: 1000,
          totalTokens: 5500,
        },
      },
    };

    state = reduceDaemonTranscriptEvents(state, [completed]);

    expect(state.blocks[0]).toMatchObject({
      rawOutput: {
        executionSummary: {
          inputTokens: 5000,
          outputTokens: 1000,
          totalTokens: 6000,
        },
      },
    });
    expect(completed.rawOutput.executionSummary).toEqual({
      inputTokens: 4500,
      outputTokens: 1000,
      totalTokens: 5500,
    });
  });

  it('retains executionMode in compacted task_execution output', () => {
    let state = createDaemonTranscriptState({
      now: 1,
      retainSubagentBlocks: false,
    });

    state = reduceDaemonTranscriptEvents(state, [
      {
        type: 'tool.update',
        toolCallId: 'agent-task-mode',
        toolName: 'agent',
        status: 'running',
        rawOutput: {
          type: 'task_execution',
          status: 'running',
          executionMode: 'background',
          subagentName: 'probe',
        },
      },
    ] as DaemonUiEvent[]);

    // Web Shell classification treats executionMode as authoritative from
    // the first running update; summary-mode compaction must not drop it.
    expect(state.blocks[0]).toMatchObject({
      kind: 'tool',
      toolCallId: 'agent-task-mode',
      rawOutput: {
        type: 'task_execution',
        status: 'running',
        executionMode: 'background',
        subagentName: 'probe',
      },
    });
  });

  it('keeps subagent block filtering enabled after store reset', () => {
    const store = createDaemonTranscriptStore({ retainSubagentBlocks: false });
    store.reset();
    store.dispatch({
      type: 'assistant.text.delta',
      text: 'Subagent answer',
      parentToolCallId: 'agent-task-A',
    });

    expect(store.getSnapshot().retainSubagentBlocks).toBe(false);
    expect(store.getSnapshot().blocks).toHaveLength(0);
  });

  it('T1: separates text chunks by parentToolCallId into independent blocks', () => {
    let state = createDaemonTranscriptState({ now: 1 });

    state = reduceDaemonTranscriptEvents(
      state,
      [
        {
          type: 'tool.update',
          toolCallId: 'agent-task-A',
          title: 'Agent (code-reviewer)',
          status: 'running',
          subagentType: 'code-reviewer',
        } as DaemonUiEvent,
        {
          type: 'tool.update',
          toolCallId: 'agent-task-B',
          title: 'Agent (pr-test-analyzer)',
          status: 'running',
          subagentType: 'pr-test-analyzer',
        } as DaemonUiEvent,
      ],
      { now: 2 },
    );

    state = reduceDaemonTranscriptEvents(
      state,
      [
        {
          type: 'assistant.text.delta',
          text: 'Agent A says: hello ',
          parentToolCallId: 'agent-task-A',
        },
        {
          type: 'assistant.text.delta',
          text: 'Agent B says: world ',
          parentToolCallId: 'agent-task-B',
        },
        {
          type: 'assistant.text.delta',
          text: 'from agent A',
          parentToolCallId: 'agent-task-A',
        },
        {
          type: 'assistant.text.delta',
          text: 'from agent B',
          parentToolCallId: 'agent-task-B',
        },
      ],
      { now: 3 },
    );

    const assistantBlocks = state.blocks.filter(
      (b) => b.kind === 'assistant',
    ) as Array<{ text: string; parentToolCallId?: string }>;

    expect(assistantBlocks).toHaveLength(2);
    expect(assistantBlocks[0]!.text).toBe('Agent A says: hello from agent A');
    expect(assistantBlocks[0]!.parentToolCallId).toBe('agent-task-A');
    expect(assistantBlocks[1]!.text).toBe('Agent B says: world from agent B');
    expect(assistantBlocks[1]!.parentToolCallId).toBe('agent-task-B');
  });

  it('T2: scoped clearActiveText — subAgent A tool does not interrupt subAgent B text', () => {
    let state = createDaemonTranscriptState({ now: 1 });

    state = reduceDaemonTranscriptEvents(
      state,
      [
        {
          type: 'assistant.text.delta',
          text: 'A text ',
          parentToolCallId: 'task-A',
        },
        {
          type: 'assistant.text.delta',
          text: 'B text ',
          parentToolCallId: 'task-B',
        },
        {
          type: 'tool.update',
          toolCallId: 'child-tool-1',
          title: 'Bash',
          status: 'running',
          parentToolCallId: 'task-A',
        } as DaemonUiEvent,
        {
          type: 'assistant.text.delta',
          text: 'B continues',
          parentToolCallId: 'task-B',
        },
      ],
      { now: 2 },
    );

    const bBlocks = state.blocks.filter(
      (b) =>
        b.kind === 'assistant' &&
        (b as { parentToolCallId?: string }).parentToolCallId === 'task-B',
    ) as Array<{ text: string }>;
    expect(bBlocks).toHaveLength(1);
    expect(bBlocks[0]!.text).toBe('B text B continues');
  });

  it('T3: finishAssistant sets streaming=false on all keyed-map blocks', () => {
    let state = createDaemonTranscriptState({ now: 1 });

    state = reduceDaemonTranscriptEvents(
      state,
      [
        {
          type: 'assistant.text.delta',
          text: 'A streaming',
          parentToolCallId: 'task-A',
        },
        {
          type: 'assistant.text.delta',
          text: 'B streaming',
          parentToolCallId: 'task-B',
        },
      ],
      { now: 2 },
    );

    const before = state.blocks.filter((b) => b.kind === 'assistant') as Array<{
      streaming?: boolean;
    }>;
    expect(before[0]!.streaming).toBe(true);
    expect(before[1]!.streaming).toBe(true);

    state = reduceDaemonTranscriptEvents(
      state,
      [{ type: 'assistant.done', reason: 'stop' }],
      { now: 3 },
    );

    const after = state.blocks.filter((b) => b.kind === 'assistant') as Array<{
      streaming?: boolean;
    }>;
    expect(after[0]!.streaming).toBe(false);
    expect(after[1]!.streaming).toBe(false);
  });

  it('T3b: finishAssistant sets streaming=false on keyed thought blocks', () => {
    let state = createDaemonTranscriptState({ now: 1 });

    state = reduceDaemonTranscriptEvents(
      state,
      [
        {
          type: 'thought.text.delta',
          text: 'A thinking',
          parentToolCallId: 'task-A',
        },
        {
          type: 'thought.text.delta',
          text: 'B thinking',
          parentToolCallId: 'task-B',
        },
      ],
      { now: 2 },
    );

    const before = state.blocks.filter((b) => b.kind === 'thought') as Array<{
      streaming?: boolean;
    }>;
    expect(before[0]!.streaming).toBe(true);
    expect(before[1]!.streaming).toBe(true);

    state = reduceDaemonTranscriptEvents(
      state,
      [{ type: 'assistant.done', reason: 'stop' }],
      { now: 3 },
    );

    const after = state.blocks.filter((b) => b.kind === 'thought') as Array<{
      streaming?: boolean;
      updatedAt?: number;
    }>;
    expect(after[0]!.streaming).toBe(false);
    expect(after[1]!.streaming).toBe(false);
    expect(after[0]!.updatedAt).toBe(3);
    expect(after[1]!.updatedAt).toBe(3);
    expect(state.activeThoughtBlockByParent).toEqual({});
  });

  it('T4: regression — text without parentToolCallId uses scalar path', () => {
    let state = createDaemonTranscriptState({ now: 1 });

    state = reduceDaemonTranscriptEvents(
      state,
      [
        { type: 'assistant.text.delta', text: 'first ' },
        { type: 'assistant.text.delta', text: 'second' },
      ],
      { now: 2 },
    );

    const blocks = state.blocks.filter((b) => b.kind === 'assistant');
    expect(blocks).toHaveLength(1);
    expect((blocks[0] as { text: string }).text).toBe('first second');
  });

  it('T5: keyed and scalar paths coexist without interference', () => {
    let state = createDaemonTranscriptState({ now: 1 });

    state = reduceDaemonTranscriptEvents(
      state,
      [
        {
          type: 'assistant.text.delta',
          text: 'subagent text',
          parentToolCallId: 'task-X',
        },
        { type: 'assistant.text.delta', text: 'top-level text' },
        {
          type: 'assistant.text.delta',
          text: ' more subagent',
          parentToolCallId: 'task-X',
        },
      ],
      { now: 2 },
    );

    const assistantBlocks = state.blocks.filter(
      (b) => b.kind === 'assistant',
    ) as Array<{ text: string; parentToolCallId?: string }>;

    expect(assistantBlocks).toHaveLength(2);

    const subagentBlock = assistantBlocks.find(
      (b) => b.parentToolCallId === 'task-X',
    );
    const topLevelBlock = assistantBlocks.find(
      (b) => b.parentToolCallId === undefined,
    );
    expect(subagentBlock!.text).toBe('subagent text more subagent');
    expect(topLevelBlock!.text).toBe('top-level text');
  });

  it('T6: trimTranscriptState prunes stale entries from activeAssistantBlockByParent', () => {
    let state = createDaemonTranscriptState({ now: 1, maxBlocks: 3 });

    state = reduceDaemonTranscriptEvents(
      state,
      [
        {
          type: 'assistant.text.delta',
          text: 'will be trimmed',
          parentToolCallId: 'old-task',
        },
        {
          type: 'tool.update',
          toolCallId: 'tool-1',
          title: 'Bash',
          status: 'running',
        } as DaemonUiEvent,
        { type: 'user.text.delta', text: 'user msg' },
        {
          type: 'tool.update',
          toolCallId: 'tool-2',
          title: 'Read',
          status: 'running',
        } as DaemonUiEvent,
      ],
      { now: 2 },
    );

    expect(state.blocks.length).toBeLessThanOrEqual(3);
    expect(state.activeAssistantBlockByParent['old-task']).toBeUndefined();
  });

  it('T7: appendLocalUserTranscriptMessage clears active subAgent text maps', () => {
    let state = createDaemonTranscriptState({ now: 1 });

    state = reduceDaemonTranscriptEvents(
      state,
      [
        {
          type: 'assistant.text.delta',
          text: 'streaming...',
          parentToolCallId: 'task-Y',
        },
      ],
      { now: 2 },
    );

    expect(state.activeAssistantBlockByParent['task-Y']).toBeDefined();

    state = appendLocalUserTranscriptMessage(state, 'user msg', { now: 3 });

    expect(state.activeAssistantBlockByParent).toEqual({});
    expect(state.activeThoughtBlockByParent).toEqual({});
    expect(
      state.blocks.find(
        (block) =>
          block.kind === 'assistant' && block.parentToolCallId === 'task-Y',
      ),
    ).toMatchObject({ streaming: false, updatedAt: 3 });
  });

  it('T8: thought evicts assistant block and finalizes streaming for same parent', () => {
    let state = createDaemonTranscriptState({ now: 1 });

    state = reduceDaemonTranscriptEvents(
      state,
      [
        {
          type: 'assistant.text.delta',
          text: 'assistant streaming',
          parentToolCallId: 'task-Z',
        },
      ],
      { now: 2 },
    );

    const beforeBlocks = state.blocks.filter(
      (b) => b.kind === 'assistant',
    ) as Array<{ streaming?: boolean }>;
    expect(beforeBlocks[0]!.streaming).toBe(true);

    state = reduceDaemonTranscriptEvents(
      state,
      [
        {
          type: 'thought.text.delta',
          text: 'now thinking',
          parentToolCallId: 'task-Z',
        },
      ],
      { now: 3 },
    );

    expect(state.activeAssistantBlockByParent['task-Z']).toBeUndefined();
    const afterBlocks = state.blocks.filter(
      (b) => b.kind === 'assistant',
    ) as Array<{ streaming?: boolean }>;
    expect(afterBlocks[0]!.streaming).toBe(false);

    const thoughtBlocks = state.blocks.filter((b) => b.kind === 'thought');
    expect(thoughtBlocks).toHaveLength(1);
  });

  it('T9: thought text cleared by scoped clearActiveText from tool.update', () => {
    let state = createDaemonTranscriptState({ now: 1 });

    state = reduceDaemonTranscriptEvents(
      state,
      [
        {
          type: 'thought.text.delta',
          text: 'thinking...',
          parentToolCallId: 'task-W',
        },
        {
          type: 'tool.update',
          toolCallId: 'child-tool',
          title: 'Bash',
          status: 'running',
          parentToolCallId: 'task-W',
        } as DaemonUiEvent,
        {
          type: 'thought.text.delta',
          text: 'new thought',
          parentToolCallId: 'task-W',
        },
      ],
      { now: 2 },
    );

    const thoughtBlocks = state.blocks.filter(
      (b) =>
        b.kind === 'thought' &&
        (b as { parentToolCallId?: string }).parentToolCallId === 'task-W',
    ) as Array<{ text: string }>;
    expect(thoughtBlocks).toHaveLength(2);
    expect(thoughtBlocks[0]!.text).toBe('thinking...');
    expect(thoughtBlocks[1]!.text).toBe('new thought');
  });

  it('T10: trimTranscriptState prunes activeThoughtBlockByParent', () => {
    let state = createDaemonTranscriptState({ now: 1, maxBlocks: 3 });

    state = reduceDaemonTranscriptEvents(
      state,
      [
        {
          type: 'thought.text.delta',
          text: 'will be trimmed',
          parentToolCallId: 'old-thought',
        },
        {
          type: 'tool.update',
          toolCallId: 'tool-1',
          title: 'Bash',
          status: 'running',
        } as DaemonUiEvent,
        { type: 'user.text.delta', text: 'user msg' },
        {
          type: 'tool.update',
          toolCallId: 'tool-2',
          title: 'Read',
          status: 'running',
        } as DaemonUiEvent,
      ],
      { now: 2 },
    );

    expect(state.blocks.length).toBeLessThanOrEqual(3);
    expect(state.activeThoughtBlockByParent['old-thought']).toBeUndefined();
  });

  it('T11: finishAssistant clears activeThoughtBlockByParent with entries', () => {
    let state = createDaemonTranscriptState({ now: 1 });

    state = reduceDaemonTranscriptEvents(
      state,
      [
        {
          type: 'thought.text.delta',
          text: 'thinking...',
          parentToolCallId: 'task-T',
        },
        {
          type: 'assistant.text.delta',
          text: 'responding...',
          parentToolCallId: 'task-T2',
        },
      ],
      { now: 2 },
    );

    expect(state.activeThoughtBlockByParent['task-T']).toBeDefined();

    state = reduceDaemonTranscriptEvents(
      state,
      [{ type: 'assistant.done', reason: 'stop' }],
      { now: 3 },
    );

    expect(state.activeThoughtBlockByParent).toEqual({});
    expect(state.activeAssistantBlockByParent).toEqual({});
  });

  it('T12: assistant evicts thought block for same parent', () => {
    let state = createDaemonTranscriptState({ now: 1 });

    state = reduceDaemonTranscriptEvents(
      state,
      [
        {
          type: 'thought.text.delta',
          text: 'thinking first',
          parentToolCallId: 'task-E',
        },
      ],
      { now: 2 },
    );

    expect(state.activeThoughtBlockByParent['task-E']).toBeDefined();

    state = reduceDaemonTranscriptEvents(
      state,
      [
        {
          type: 'assistant.text.delta',
          text: 'now responding',
          parentToolCallId: 'task-E',
        },
      ],
      { now: 3 },
    );

    expect(state.activeThoughtBlockByParent['task-E']).toBeUndefined();
    expect(state.activeAssistantBlockByParent['task-E']).toBeDefined();
    expect(
      state.blocks.find((block) => block.kind === 'thought'),
    ).toMatchObject({ streaming: false, updatedAt: 3 });
  });

  it('T12b: scalar assistant finalizes previous scalar thought block', () => {
    let state = createDaemonTranscriptState({ now: 1 });

    state = reduceDaemonTranscriptEvents(
      state,
      [{ type: 'thought.text.delta', text: 'thinking first' }],
      { now: 2 },
    );

    expect(state.activeThoughtBlockId).toBeDefined();

    state = reduceDaemonTranscriptEvents(
      state,
      [{ type: 'assistant.text.delta', text: 'now responding' }],
      { now: 3 },
    );

    expect(state.activeThoughtBlockId).toBeUndefined();
    expect(state.activeAssistantBlockId).toBeDefined();
    expect(
      state.blocks.find((block) => block.kind === 'thought'),
    ).toMatchObject({ streaming: false, updatedAt: 3 });
  });

  it('T12c: scalar thought finalizes previous scalar assistant block', () => {
    let state = createDaemonTranscriptState({ now: 1 });

    state = reduceDaemonTranscriptEvents(
      state,
      [{ type: 'assistant.text.delta', text: 'answer first' }],
      { now: 2 },
    );

    expect(state.activeAssistantBlockId).toBeDefined();

    state = reduceDaemonTranscriptEvents(
      state,
      [{ type: 'thought.text.delta', text: 'thinking next' }],
      { now: 3 },
    );

    expect(state.activeAssistantBlockId).toBeUndefined();
    expect(state.activeThoughtBlockId).toBeDefined();
    expect(
      state.blocks.find((block) => block.kind === 'assistant'),
    ).toMatchObject({ streaming: false, updatedAt: 3 });
  });

  it('T12d: scalar user text finalizes previous scalar assistant block', () => {
    let state = createDaemonTranscriptState({ now: 1 });

    state = reduceDaemonTranscriptEvents(
      state,
      [{ type: 'assistant.text.delta', text: 'answer first' }],
      { now: 2 },
    );

    expect(state.activeAssistantBlockId).toBeDefined();

    state = reduceDaemonTranscriptEvents(
      state,
      [{ type: 'user.text.delta', text: 'new question' }],
      { now: 3 },
    );

    expect(state.activeAssistantBlockId).toBeUndefined();
    expect(state.activeUserBlockId).toBeDefined();
    expect(
      state.blocks.find((block) => block.kind === 'assistant'),
    ).toMatchObject({ streaming: false, updatedAt: 3 });
  });

  it('T13: scoped clearActiveText sets streaming=false on cleared block', () => {
    let state = createDaemonTranscriptState({ now: 1 });

    state = reduceDaemonTranscriptEvents(
      state,
      [
        {
          type: 'assistant.text.delta',
          text: 'A streaming',
          parentToolCallId: 'task-A',
        },
        {
          type: 'assistant.text.delta',
          text: 'B streaming',
          parentToolCallId: 'task-B',
        },
        {
          type: 'tool.update',
          toolCallId: 'child-tool',
          title: 'Bash',
          status: 'running',
          parentToolCallId: 'task-A',
        } as DaemonUiEvent,
      ],
      { now: 2 },
    );

    const aBlocks = state.blocks.filter(
      (b) =>
        b.kind === 'assistant' &&
        (b as { parentToolCallId?: string }).parentToolCallId === 'task-A',
    ) as Array<{ streaming?: boolean }>;
    expect(aBlocks[0]!.streaming).toBe(false);

    const bBlocks = state.blocks.filter(
      (b) =>
        b.kind === 'assistant' &&
        (b as { parentToolCallId?: string }).parentToolCallId === 'task-B',
    ) as Array<{ streaming?: boolean }>;
    expect(bBlocks[0]!.streaming).toBe(true);
  });

  it('T13b: scoped clearActiveText finalizes assistant and thought for the same parent', () => {
    let state = createDaemonTranscriptState({ now: 1 });

    state = reduceDaemonTranscriptEvents(
      state,
      [
        {
          type: 'assistant.text.delta',
          text: 'assistant streaming',
          parentToolCallId: 'task-A',
        },
        {
          type: 'thought.text.delta',
          text: 'thought streaming',
          parentToolCallId: 'task-B',
        },
        {
          type: 'tool.update',
          toolCallId: 'child-tool-A',
          title: 'Bash',
          status: 'running',
          parentToolCallId: 'task-A',
        } as DaemonUiEvent,
        {
          type: 'tool.update',
          toolCallId: 'child-tool-B',
          title: 'Bash',
          status: 'running',
          parentToolCallId: 'task-B',
        } as DaemonUiEvent,
      ],
      { now: 2 },
    );

    expect(
      state.blocks.find(
        (block) =>
          block.kind === 'assistant' && block.parentToolCallId === 'task-A',
      ),
    ).toMatchObject({ streaming: false });
    expect(
      state.blocks.find(
        (block) =>
          block.kind === 'thought' && block.parentToolCallId === 'task-B',
      ),
    ).toMatchObject({ streaming: false });
    expect(state.activeAssistantBlockByParent['task-A']).toBeUndefined();
    expect(state.activeThoughtBlockByParent['task-B']).toBeUndefined();
  });

  it('T14: scoped clearActiveText preserves scalar activeAssistantBlockId', () => {
    let state = createDaemonTranscriptState({ now: 1 });

    state = reduceDaemonTranscriptEvents(
      state,
      [
        { type: 'assistant.text.delta', text: 'scalar text' },
        {
          type: 'assistant.text.delta',
          text: 'keyed text',
          parentToolCallId: 'task-K',
        },
        {
          type: 'tool.update',
          toolCallId: 'child-tool',
          title: 'Bash',
          status: 'running',
          parentToolCallId: 'task-K',
        } as DaemonUiEvent,
      ],
      { now: 2 },
    );

    const scalarBlock = state.blocks.find(
      (b) =>
        b.kind === 'assistant' &&
        (b as { parentToolCallId?: string }).parentToolCallId === undefined,
    ) as { streaming?: boolean } | undefined;
    expect(scalarBlock?.streaming).toBe(true);
    expect(state.activeAssistantBlockId).toBeDefined();

    const keyedBlock = state.blocks.find(
      (b) =>
        b.kind === 'assistant' &&
        (b as { parentToolCallId?: string }).parentToolCallId === 'task-K',
    ) as { streaming?: boolean } | undefined;
    expect(keyedBlock?.streaming).toBe(false);
    expect(state.activeAssistantBlockByParent['task-K']).toBeUndefined();
  });

  it('T15: finishAssistant finalizes both scalar and keyed blocks', () => {
    let state = createDaemonTranscriptState({ now: 1 });

    state = reduceDaemonTranscriptEvents(
      state,
      [
        { type: 'assistant.text.delta', text: 'scalar streaming' },
        {
          type: 'assistant.text.delta',
          text: 'keyed streaming',
          parentToolCallId: 'task-M',
        },
      ],
      { now: 2 },
    );

    state = reduceDaemonTranscriptEvents(
      state,
      [{ type: 'assistant.done', reason: 'stop' }],
      { now: 3 },
    );

    const allAssistant = state.blocks.filter(
      (b) => b.kind === 'assistant',
    ) as Array<{ streaming?: boolean }>;
    expect(allAssistant).toHaveLength(2);
    expect(allAssistant[0]!.streaming).toBe(false);
    expect(allAssistant[1]!.streaming).toBe(false);
    expect(state.activeAssistantBlockId).toBeUndefined();
    expect(state.activeAssistantBlockByParent).toEqual({});
  });

  it('normalizes live and snapshot recording degradation as recoverable errors', () => {
    const live = normalizeDaemonEvent({
      id: 80,
      v: 1,
      type: 'session_recording_degraded',
      data: { sessionId: 's-1', reason: 'write_failed' },
    });
    const snapshot = normalizeDaemonEvent({
      id: 81,
      v: 1,
      type: 'session_snapshot',
      data: { sessionId: 's-1', recordingDegraded: true },
    });

    expect(live).toMatchObject([
      {
        type: 'error',
        code: 'session_recording_degraded',
        recoverable: true,
      },
    ]);
    expect(snapshot).toMatchObject([
      {
        type: 'error',
        code: 'session_recording_degraded',
        recoverable: true,
      },
    ]);
  });

  it('does not turn a healthy recording snapshot into a warning', () => {
    const events = normalizeDaemonEvent({
      id: 82,
      v: 1,
      type: 'session_snapshot',
      data: { sessionId: 's-1', recordingDegraded: false },
    });

    expect(events).toEqual([]);
  });

  it('normalizes malformed recording snapshots as debug events', () => {
    for (const data of [
      { recordingDegraded: false },
      { sessionId: 's-1', recordingDegraded: 'yes' },
    ]) {
      expect(
        normalizeDaemonEvent({
          id: 83,
          v: 1,
          type: 'session_snapshot',
          data,
        }),
      ).toMatchObject([
        {
          type: 'debug',
          text: expect.stringContaining('malformed recording snapshot'),
        },
      ]);
    }
  });
});

describe('subagent session readiness', () => {
  it.each([true, false])(
    'updates a started agent from meta-only readiness with compact=%s',
    (compact) => {
      let state = createDaemonTranscriptState({
        retainSubagentBlocks: !compact,
      });
      const apply = (sessionUpdate: string, subagentSessionReady: boolean) => {
        state = reduceDaemonTranscriptEvents(
          state,
          normalizeDaemonEvent({
            id: subagentSessionReady ? 2 : 1,
            v: 1,
            type: 'session_update',
            data: {
              update: {
                sessionUpdate,
                toolCallId: 'agent-1',
                ...(sessionUpdate === 'tool_call'
                  ? { title: 'Review changes', status: 'in_progress' }
                  : {}),
                _meta: { toolName: 'agent', subagentSessionReady },
              },
            },
          }),
        );
      };
      apply('tool_call', false);
      expect(state.blocks).toMatchObject([{ subagentSessionReady: false }]);
      const id = state.blocks[0].id;
      apply('tool_call_update', true);
      expect(state.blocks).toHaveLength(1);
      expect(state.blocks[0]).toMatchObject({
        id,
        toolCallId: 'agent-1',
        title: 'Review changes',
        status: 'in_progress',
        subagentSessionReady: true,
      });
    },
  );

  it.each([true, false])(
    'retains readiness through compact=%s and partial updates',
    (compact) => {
      let state = createDaemonTranscriptState({
        now: 1,
        retainSubagentBlocks: !compact,
      });
      const apply = (update: Record<string, unknown>) => {
        const events = normalizeDaemonEvent({
          id: 1,
          v: 1,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'tool_call_update',
              toolCallId: 'agent-1',
              ...update,
            },
          },
        });
        state = reduceDaemonTranscriptEvents(state, events);
      };
      apply({
        toolName: 'agent',
        _meta: { subagentSessionReady: false, phase: 'preparing' },
      });
      expect(state.blocks[0]).toMatchObject({ subagentSessionReady: false });
      apply({ rawOutput: { type: 'task_execution', status: 'running' } });
      expect(state.blocks[0]).toMatchObject({ subagentSessionReady: false });
      apply({
        rawOutput: { type: 'task_execution', subagentSessionReady: true },
      });
      expect(state.blocks[0]).toMatchObject({ subagentSessionReady: true });
      apply({ _meta: { subagentSessionReady: false } });
      apply({ status: 'failed' });
      expect(state.blocks[0]).toMatchObject({
        subagentSessionReady: true,
        status: 'failed',
      });
    },
  );

  it.each([undefined, 'false', 0])(
    'does not interpret legacy or invalid readiness %s as creating',
    (value) => {
      const events = normalizeDaemonEvent({
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'legacy',
            toolName: 'agent',
            _meta: { subagentSessionReady: value },
          },
        },
      });
      expect(events[0]).not.toHaveProperty('subagentSessionReady');
      const state = reduceDaemonTranscriptEvents(
        createDaemonTranscriptState(),
        events,
      );
      expect(state.blocks[0]).not.toHaveProperty('subagentSessionReady');
    },
  );
});

describe('background completion status', () => {
  it('does not start a model stream for a completed task waiting in the queue', () => {
    const events = normalizeDaemonEvent({
      v: 1,
      id: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Explore completed' },
          _meta: {
            source: 'background_task_completed',
            backgroundTask: {
              taskId: 'task-1',
              kind: 'agent',
              status: 'completed',
            },
          },
        },
      },
    });
    expect(events).toMatchObject([
      {
        type: 'status',
        source: 'background_task_completed',
        data: { taskId: 'task-1' },
      },
    ]);
    expect(events.some((event) => event.type === 'assistant.text.delta')).toBe(
      false,
    );
  });
});

it('retains automatic execution provenance on a tool-first replay', () => {
  const backgroundTurn = {
    turnId: 'auto-1',
    taskId: 'task-1',
    kind: 'agent' as const,
    startedAt: 100,
  };
  const events = normalizeDaemonEvent({
    v: 1,
    id: 1,
    type: 'session_update',
    data: {
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'tool-1',
        title: 'Read',
        status: 'pending',
        _meta: { backgroundTurn },
      },
    },
  });
  const state = reduceDaemonTranscriptEvents(
    createDaemonTranscriptState(),
    events,
  );
  expect(state.blocks[0]).toMatchObject({
    kind: 'tool',
    promptId: 'auto-1',
    backgroundTurn,
  });
});

it('ignores malformed background provenance without coercing untrusted kind values', () => {
  const events = normalizeDaemonEvent({
    v: 1,
    id: 1,
    type: 'session_update',
    data: {
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'tool-1',
        title: 'Read',
        status: 'pending',
        _meta: {
          backgroundTurn: {
            turnId: 'auto-1',
            taskId: 'task-1',
            kind: Object.create(null),
            startedAt: 100,
          },
        },
      },
    },
  });
  expect(events).not.toHaveLength(0);
  for (const event of events)
    expect(event).not.toHaveProperty('backgroundTurn');
});

it('retains background execution identity on permission-first updates', () => {
  const backgroundTurn = {
    turnId: 'auto-1',
    taskId: 'task-1',
    kind: 'agent' as const,
    startedAt: 100,
  };
  const events = normalizeDaemonEvent({
    v: 1,
    id: 1,
    type: 'permission_request',
    promptId: 'auto-1',
    data: {
      requestId: 'permission-1',
      backgroundTurn,
      request: {
        toolCall: { toolCallId: 'tool-1', title: 'Read file' },
        options: [],
      },
    },
  });
  expect(events[0]).toMatchObject({ backgroundTurn });
});

it('ignores background execution descriptors with a negative start time', () => {
  const events = normalizeDaemonEvent({
    v: 1,
    id: 1,
    type: 'session_update',
    data: {
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'tool-1',
        title: 'Read',
        status: 'pending',
        _meta: {
          backgroundTurn: {
            turnId: 'auto-1',
            taskId: 'task-1',
            kind: 'agent',
            startedAt: -1,
          },
        },
      },
    },
  });
  expect(events[0]).not.toHaveProperty('backgroundTurn');
});

it('projects an automatic start as lifecycle status without assistant text', () => {
  const backgroundTurn = {
    turnId: 'auto',
    taskId: 'task',
    kind: 'agent',
    startedAt: 100,
  };
  const events = normalizeDaemonEvent({
    v: 1,
    id: 1,
    type: 'session_update',
    data: {
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Worker label' },
        _meta: {
          source: 'background_notification_turn_started',
          backgroundTurn,
          qwenDiscreteMessage: true,
        },
      },
    },
  });
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({
    type: 'status',
    source: 'background_notification_turn_started',
    backgroundTurn,
  });
  const state = reduceDaemonTranscriptEvents(
    createDaemonTranscriptState(),
    events,
  );
  expect(state.blocks[0]).toMatchObject({ kind: 'status', backgroundTurn });
  expect(state.activeAssistantBlockId).toBeUndefined();
});

it.each(['background_task_completed', 'background_notification_turn_started'])(
  'keeps text after %s in a separate block',
  (source) => {
    const chunk = (text: string, id: number, meta?: Record<string, unknown>) =>
      normalizeDaemonEvent({
        v: 1,
        id,
        type: 'session_update',
        promptId: 'prompt-1',
        data: {
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text },
            ...(meta ? { _meta: meta } : {}),
          },
        },
      });
    const state = reduceDaemonTranscriptEvents(createDaemonTranscriptState(), [
      ...chunk('A', 1),
      ...chunk('marker', 2, { source }),
      ...chunk('B', 3),
    ]);
    expect(
      state.blocks.map((block) => [
        block.kind,
        'text' in block ? block.text : undefined,
      ]),
    ).toEqual([
      ['assistant', 'A'],
      ['status', 'marker'],
      ['assistant', 'B'],
    ]);
  },
);

it('retains the same background text execution ID for live and replay events', () => {
  const backgroundTurn = {
    turnId: 'automatic',
    taskId: 'task',
    kind: 'agent',
    startedAt: 100,
  };
  const event = {
    v: 1,
    type: 'session_update',
    data: {
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Result' },
        _meta: { backgroundTurn },
      },
    },
  } as const;
  for (const promptId of [backgroundTurn.turnId, undefined]) {
    const events = normalizeDaemonEvent({
      ...event,
      ...(promptId ? { promptId } : {}),
    });
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState(),
      events,
    );
    expect(events[0]).toMatchObject({
      promptId: backgroundTurn.turnId,
      backgroundTurn,
    });
    expect(state.blocks[0]).toMatchObject({
      kind: 'assistant',
      text: 'Result',
      promptId: backgroundTurn.turnId,
    });
  }
  expect(
    normalizeDaemonEvent({ ...event, promptId: 'explicit' })[0],
  ).toMatchObject({ promptId: 'explicit' });
});

describe('transcript timing frames', () => {
  const TIMING_FRAME = {
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: '' },
    _meta: {
      timing: {
        kind: 'request',
        status: 'ok',
        durationMs: 6544,
        ttftMs: 2344,
        startedAt: 1_760_000_000_000,
        responseId: 'chatcmpl-abc',
        promptId: 'session-1########0',
        model: 'qwen3.8-max',
      },
    },
  };

  it('normalizes a timing frame to no UI events', () => {
    // Existing clients must stay unaffected by the new frame: it carries no
    // text and no usage, so the normalizer has nothing to surface.
    expect(
      normalizeDaemonEvent({
        id: 1,
        v: 1,
        type: 'session_update',
        data: { update: TIMING_FRAME },
      } as never),
    ).toEqual([]);
  });

  it.each(['execution-1', '', '   ', null, 42])(
    'validates request execution identity %s',
    (executionId) => {
      const update = {
        ...TIMING_FRAME,
        _meta: {
          ...TIMING_FRAME._meta,
          timing: { ...TIMING_FRAME._meta.timing, executionId },
        },
      };
      const timing = extractTranscriptTiming(update);
      if (executionId === 'execution-1')
        expect(timing?.executionId).toBe(executionId);
      else expect(timing).not.toHaveProperty('executionId');
      expect(
        normalizeDaemonEvent({
          v: 1,
          type: 'session_update',
          data: { update },
        }),
      ).toEqual([]);
    },
  );

  it('reads a request timing frame', () => {
    expect(extractTranscriptTiming(TIMING_FRAME)).toEqual({
      kind: 'request',
      status: 'ok',
      durationMs: 6544,
      ttftMs: 2344,
      startedAt: 1_760_000_000_000,
      responseId: 'chatcmpl-abc',
      promptId: 'session-1########0',
      model: 'qwen3.8-max',
    });
  });

  it.each([2544, -1, 7000, '2544'])(
    'validates the request first visible offset %s',
    (firstVisibleOffsetMs) => {
      const timing = extractTranscriptTiming({
        _meta: {
          timing: { ...TIMING_FRAME._meta.timing, firstVisibleOffsetMs },
        },
      });
      expect(timing?.ttftMs).toBe(2344);
      expect(timing?.firstVisibleOffsetMs).toBe(
        firstVisibleOffsetMs === 2544 ? 2544 : undefined,
      );
    },
  );

  it('reads a tool timing frame', () => {
    expect(
      extractTranscriptTiming({
        ...TIMING_FRAME,
        _meta: {
          timing: {
            kind: 'tool',
            durationMs: 16,
            callId: 'call-1',
            toolName: 'read_file',
            toolStatus: 'success',
            responseId: 'chatcmpl-abc',
          },
        },
      }),
    ).toEqual({
      kind: 'tool',
      durationMs: 16,
      callId: 'call-1',
      toolName: 'read_file',
      toolStatus: 'success',
      responseId: 'chatcmpl-abc',
    });
  });

  it.each([
    ['a plain assistant chunk', { sessionUpdate: 'agent_message_chunk' }],
    ['a usage frame', { _meta: { usage: { inputTokens: 1 } } }],
    ['a non-object update', 'nope'],
    ['a non-object timing', { _meta: { timing: 'nope' } }],
    ['an unknown kind', { _meta: { timing: { kind: 'x', durationMs: 1 } } }],
    ['a missing duration', { _meta: { timing: { kind: 'tool' } } }],
    [
      'a non-numeric duration',
      { _meta: { timing: { kind: 'tool', durationMs: '16' } } },
    ],
  ])('returns nothing for %s', (_label, update) => {
    expect(extractTranscriptTiming(update)).toBeUndefined();
  });

  it('keeps the start time a tool frame carries', () => {
    // The producer only sends one the session recorded, never a derived one.
    expect(
      extractTranscriptTiming({
        _meta: {
          timing: {
            kind: 'tool',
            durationMs: 16,
            callId: 'call-1',
            startedAt: 1_760_000_000_000,
          },
        },
      }),
    ).toEqual({
      kind: 'tool',
      durationMs: 16,
      callId: 'call-1',
      startedAt: 1_760_000_000_000,
    });
  });

  it('drops a tool start time that is not a finite number', () => {
    expect(
      extractTranscriptTiming({
        _meta: {
          timing: {
            kind: 'tool',
            durationMs: 16,
            callId: 'call-1',
            startedAt: '1760000000000',
          },
        },
      }),
    ).toEqual({ kind: 'tool', durationMs: 16, callId: 'call-1' });
  });

  it.each([-1, Number.NaN, Number.POSITIVE_INFINITY, '1760000000000'])(
    'drops invalid tool start %s without losing recorded duration',
    (startedAt) => {
      expect(
        extractTranscriptTiming({
          _meta: { timing: { kind: 'tool', durationMs: 16, startedAt } },
        }),
      ).toEqual({ kind: 'tool', durationMs: 16 });
    },
  );

  it('rejects a negative duration', () => {
    expect(
      extractTranscriptTiming({
        _meta: { timing: { kind: 'request', durationMs: -1 } },
      }),
    ).toBeUndefined();
  });

  it('drops a negative TTFT but keeps the frame', () => {
    const timing = extractTranscriptTiming({
      _meta: { timing: { kind: 'request', durationMs: 10, ttftMs: -5 } },
    });

    expect(timing).toEqual({ kind: 'request', durationMs: 10 });
  });

  it('drops fields that do not belong to the frame kind', () => {
    expect(
      extractTranscriptTiming({
        _meta: {
          timing: {
            kind: 'tool',
            durationMs: 16,
            callId: 'call-1',
            // Request-only fields on a tool frame, and a bad tool status.
            ttftMs: 100,
            status: 'ok',
            toolStatus: 'timed_out',
          },
        },
      }),
    ).toEqual({ kind: 'tool', durationMs: 16, callId: 'call-1' });
  });
});

describe('daemonBlockToPlainText sanitizes tool preview content', () => {
  it('strips terminal escapes and control chars from a command preview', async () => {
    const { daemonBlockToPlainText, createDaemonToolPreview } = await import(
      '../../src/daemon/ui/index.js'
    );
    const block = {
      id: 'b',
      kind: 'tool' as const,
      toolCallId: 't',
      title: 'Bash: echo',
      status: 'in_progress',
      // Command text is model- and repository-controlled content; every other
      // render path strips terminal escapes, so the copy-paste path must too.
      preview: createDaemonToolPreview(
        { command: 'echo hi\x1b[31mRED\x1b[0m\r\x1b[2J' },
        { toolName: 'Bash', toolKind: 'execute' },
      ),
      clientReceivedAt: 1,
      createdAt: 1,
      updatedAt: 1,
    };
    const plain = daemonBlockToPlainText(block);
    expect(plain).not.toContain('\x1b[');
    expect(plain).not.toContain('\r');
    expect(plain).toContain('echo hiRED');
  });

  it('strips terminal escapes from a web_fetch method', async () => {
    const { daemonBlockToPlainText, createDaemonToolPreview } = await import(
      '../../src/daemon/ui/index.js'
    );
    const block = {
      id: 'b',
      kind: 'tool' as const,
      toolCallId: 't',
      title: 'WebFetch',
      status: 'completed',
      // detectWebFetch() copies `method` verbatim out of raw tool-call input
      // and the field is typed free-form, so it is exactly as model-controlled
      // as the command text above.
      preview: createDaemonToolPreview({
        url: 'https://api.example.com/data',
        method: 'POST\x1b[31mPWN\x1b[0m\r',
      }),
      clientReceivedAt: 1,
      createdAt: 1,
      updatedAt: 1,
    };
    const plain = daemonBlockToPlainText(block);
    expect(plain).not.toContain('\x1b');
    expect(plain).not.toContain('\r');
    // Assert the visible method survives too: a "fix" that dropped the field
    // entirely would satisfy the two assertions above.
    expect(plain).toContain('POSTPWN https://api.example.com/data');
  });

  it('strips terminal escapes from the tool status line', async () => {
    const { daemonBlockToPlainText, createDaemonToolPreview } = await import(
      '../../src/daemon/ui/index.js'
    );
    const block = {
      id: 'b',
      kind: 'tool' as const,
      toolCallId: 't',
      title: 'Bash: echo',
      // `status` is an open string on the wire, so a non-conforming peer can
      // put escapes here too.
      status: 'completed\x1b]0;TITLE\x1b[31m\r',
      preview: createDaemonToolPreview({ command: 'echo hi' }),
      clientReceivedAt: 1,
      createdAt: 1,
      updatedAt: 1,
    };
    const plain = daemonBlockToPlainText(block);
    expect(plain).not.toContain('\x1b');
    expect(plain).not.toContain('\r');
    expect(plain).toContain('status: completed');
  });

  const plainForThumbnail = async (thumbnailUrl: string) => {
    const { daemonBlockToPlainText, createDaemonToolPreview } = await import(
      '../../src/daemon/ui/index.js'
    );
    return daemonBlockToPlainText({
      id: 'b',
      kind: 'tool' as const,
      toolCallId: 't',
      title: 'gen',
      status: 'completed',
      preview: createDaemonToolPreview(
        { prompt: 'p', thumbnailUrl },
        { toolName: 'image_generator', toolKind: 'tool' },
      ),
      clientReceivedAt: 1,
      createdAt: 1,
      updatedAt: 1,
    });
  };

  it('strips terminal escapes from an image_generation thumbnail URL', async () => {
    const plain = await plainForThumbnail(
      'https://cdn.example.com/a.png\r\x1b[31mFAKE',
    );
    expect(plain).not.toContain('\x1b');
    expect(plain).not.toContain('\r');
    expect(plain).toContain('https://cdn.example.com/a.png');
  });

  it('keeps a long data:image thumbnail URL intact while sanitizing it', async () => {
    const payload = 'A'.repeat(20_000);
    const plain = await plainForThumbnail(`data:image/png;base64,${payload}`);
    // The wrap must not be the length cap: ensureSafeImageUrl() deliberately
    // admits arbitrary-length data:image/* payloads, and capping one turns a
    // valid image into a broken URL.
    expect(plain).not.toContain('[truncated]');
    expect(plain).toContain(payload);
  });

  it('measures the preview cap against visible characters, not escape bytes', async () => {
    const { daemonBlockToPlainText, createDaemonToolPreview } = await import(
      '../../src/daemon/ui/index.js'
    );
    const block = {
      id: 'b',
      kind: 'tool' as const,
      toolCallId: 't',
      title: 'Bash: echo',
      status: 'completed',
      preview: createDaemonToolPreview(
        { command: `${'A'.repeat(40)}\x1b[31m${'B'.repeat(40)}` },
        { toolName: 'Bash', toolKind: 'execute' },
      ),
      clientReceivedAt: 1,
      createdAt: 1,
      updatedAt: 1,
    };
    // Sanitising before capping is the tradeoff the description names; if the
    // two calls are swapped the escapes spend the budget and plaintext starts
    // cutting visible text that markdown still renders.
    const plain = daemonBlockToPlainText(block, { maxFieldLength: 80 });
    expect(plain).not.toContain('[truncated]');
    expect(plain).toContain('B'.repeat(40));
  });
});

describe('parseQwenAgentMessageMeta', () => {
  it('keeps where a /send message went and drops a malformed target', () => {
    expect(
      parseQwenAgentMessageMeta({
        kind: 'agent_mention',
        sentTo: {
          sessionId: 'kid',
          workspaceCwd: '/work/b',
          title: 'Kid',
          extra: 1,
        },
      }),
    ).toEqual({
      kind: 'agent_mention',
      sentTo: { sessionId: 'kid', workspaceCwd: '/work/b', title: 'Kid' },
    });
    expect(
      parseQwenAgentMessageMeta({
        kind: 'agent_mention',
        sentTo: { sessionId: 'kid' },
      }),
    ).toEqual({ kind: 'agent_mention' });
  });
});
