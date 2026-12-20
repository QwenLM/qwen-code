/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  setupSessionTests,
  createStreamWithChunks,
  mockChat,
  mockClient,
  mockConfig,
  mockToolRegistry,
  mockChatRecordingService,
  session,
} from './__tests__/session-test-fixture.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SessionUpdate } from '@agentclientprotocol/sdk';
import * as core from '@qwen-code/qwen-code-core';
import {
  ApprovalMode,
  backgroundTurnContext,
  StreamEventType,
} from '@qwen-code/qwen-code-core';
import type { MessageEmitter } from './emitters/MessageEmitter.js';

function emittedUpdates(): SessionUpdate[] {
  return vi
    .mocked(mockClient.sessionUpdate)
    .mock.calls.map(([notification]) => notification.update);
}

function updateText(update: SessionUpdate): string {
  return 'content' in update &&
    update.content &&
    typeof update.content === 'object' &&
    'text' in update.content &&
    typeof update.content.text === 'string'
    ? update.content.text
    : '';
}

describe('Session streaming delta coalescing wiring', () => {
  setupSessionTests();

  afterEach(() => {
    vi.useRealTimers();
  });

  it('coalesces tiny streamed deltas while keeping 0ms first chunk and flushing on prompt settle', async () => {
    const tokens = [
      'He',
      'llo',
      ', ',
      'wo',
      'rld',
      '! ',
      'Th',
      'is ',
      'is ',
      'st',
      're',
      'am.',
    ];

    vi.mocked(mockChat.sendMessageStream).mockResolvedValueOnce(
      createStreamWithChunks(
        tokens.map((text) => ({
          type: StreamEventType.CHUNK,
          value: { candidates: [{ content: { parts: [{ text }] } }] },
        })),
      ) as never,
    );

    const result = await session.prompt({
      sessionId: 'test-session-id',
      prompt: [{ type: 'text', text: 'greet' }],
    });

    expect(result).toEqual({ stopReason: 'end_turn' });
    const messageChunks = emittedUpdates().filter(
      (u) => u.sessionUpdate === 'agent_message_chunk',
    );
    // First token emitted immediately + remaining 11 tokens coalesced into 1 frame.
    expect(messageChunks).toHaveLength(2);
    expect(updateText(messageChunks[0])).toBe('He');
    expect(messageChunks.map(updateText).join('')).toBe(tokens.join(''));
  });

  it('flushes buffered thought and text deltas strictly before tool_call updates', async () => {
    mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.YOLO);
    mockToolRegistry.getTool.mockReturnValue({
      name: 'read_file',
      displayName: 'ReadFile',
      kind: core.Kind.Read,
      build: vi.fn((params: Record<string, unknown> = {}) => ({
        params,
        getDefaultPermission: vi.fn().mockResolvedValue('allow'),
        getDescription: vi.fn().mockReturnValue('read'),
        toolLocations: vi.fn().mockReturnValue([]),
        execute: vi.fn().mockResolvedValue({
          llmContent: 'file contents',
          returnDisplay: 'file contents',
        }),
      })),
    });

    vi.mocked(mockChat.sendMessageStream)
      .mockResolvedValueOnce(
        createStreamWithChunks([
          {
            type: StreamEventType.CHUNK,
            value: {
              candidates: [
                { content: { parts: [{ text: 't1', thought: true }] } },
              ],
            },
          },
          {
            type: StreamEventType.CHUNK,
            value: {
              candidates: [
                { content: { parts: [{ text: 't2', thought: true }] } },
              ],
            },
          },
          {
            type: StreamEventType.CHUNK,
            value: {
              candidates: [
                { content: { parts: [{ text: 't3', thought: true }] } },
              ],
            },
          },
          {
            type: StreamEventType.CHUNK,
            value: {
              candidates: [{ content: { parts: [{ text: 'm1' }] } }],
            },
          },
          {
            type: StreamEventType.CHUNK,
            value: {
              candidates: [{ content: { parts: [{ text: 'm2' }] } }],
            },
          },
          {
            type: StreamEventType.CHUNK,
            value: {
              candidates: [{ content: { parts: [{ text: 'm3' }] } }],
              functionCalls: [{ id: 'call-1', name: 'read_file', args: {} }],
            },
          },
        ]) as never,
      )
      .mockResolvedValueOnce(
        createStreamWithChunks([
          {
            type: StreamEventType.CHUNK,
            value: {
              candidates: [{ content: { parts: [{ text: 'Done' }] } }],
            },
          },
          {
            type: StreamEventType.CHUNK,
            value: {
              candidates: [{ content: { parts: [{ text: '!' }] } }],
            },
          },
        ]) as never,
      );

    const result = await session.prompt({
      sessionId: 'test-session-id',
      prompt: [{ type: 'text', text: 'check file' }],
    });

    expect(result).toEqual({ stopReason: 'end_turn' });
    const sequence = emittedUpdates()
      .filter(
        (u) =>
          u.sessionUpdate === 'agent_thought_chunk' ||
          u.sessionUpdate === 'agent_message_chunk' ||
          u.sessionUpdate === 'tool_call' ||
          u.sessionUpdate === 'tool_call_update',
      )
      .map((u) => [u.sessionUpdate, updateText(u)]);

    const toolCallIndex = sequence.findIndex(([kind]) => kind === 'tool_call');
    expect(toolCallIndex).toBeGreaterThan(0);
    expect(sequence.slice(0, toolCallIndex)).toEqual([
      ['agent_thought_chunk', 't1'],
      ['agent_thought_chunk', 't2t3'],
      ['agent_message_chunk', 'm1'],
      ['agent_message_chunk', 'm2m3'],
    ]);
    const trailingMessages = sequence
      .slice(toolCallIndex + 1)
      .filter(([kind]) => kind === 'agent_message_chunk')
      .map(([, text]) => text);
    expect(trailingMessages.join('')).toBe('Done!');
  });

  it('snapshots backgroundTurn at enqueue time and flushes before Session.sendUpdate from another turn', async () => {
    const turnA = {
      turnId: 'turn-a',
      taskId: 'task-a',
      kind: 'agent' as const,
      status: 'completed' as const,
      startedAt: 1_700_000_000_000,
    };
    const turnB = {
      turnId: 'turn-b',
      taskId: 'task-b',
      kind: 'shell' as const,
      status: 'completed' as const,
      startedAt: 1_700_000_001_000,
    };
    const emitter = (session as unknown as { messageEmitter: MessageEmitter })
      .messageEmitter;

    const storeA = {
      sessionId: 'test-session-id',
      turn: turnA,
      active: true,
    };
    await backgroundTurnContext.run(storeA, async () => {
      await emitter.emitAgentThought('bg-first');
      await emitter.emitAgentThought('bg-second');
    });
    storeA.active = false;

    const storeB = {
      sessionId: 'test-session-id',
      turn: turnB,
      active: true,
    };
    await backgroundTurnContext.run(storeB, async () => {
      await session.sendUpdate({
        sessionUpdate: 'tool_call',
        toolCallId: 'tool-b',
        title: 'Shell',
        status: 'in_progress',
      } as SessionUpdate);
    });

    expect(emittedUpdates()).toEqual([
      {
        sessionUpdate: 'agent_thought_chunk',
        content: { type: 'text', text: 'bg-first' },
        _meta: { backgroundTurn: turnA },
      },
      {
        sessionUpdate: 'agent_thought_chunk',
        content: { type: 'text', text: 'bg-second' },
        _meta: { backgroundTurn: turnA },
      },
      {
        sessionUpdate: 'tool_call',
        toolCallId: 'tool-b',
        title: 'Shell',
        status: 'in_progress',
        _meta: { backgroundTurn: turnB },
      },
    ]);
  });

  it.each([StreamEventType.RETRY, StreamEventType.MODEL_FALLBACK])(
    'separates attempts at %s without a usage frame',
    async (type) => {
      const chunk = (text: string) => ({
        type: StreamEventType.CHUNK,
        value: { candidates: [{ content: { parts: [{ text }] } }] },
      });
      const boundary =
        type === StreamEventType.MODEL_FALLBACK
          ? { type, info: { fromModel: 'a', toModel: 'b', fallbackIndex: 1 } }
          : { type };
      vi.mocked(mockChat.sendMessageStream).mockResolvedValueOnce(
        createStreamWithChunks([
          chunk('head'),
          chunk('old'),
          boundary,
          chunk('new'),
          chunk('tail'),
        ]) as never,
      );
      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'retry' }],
      });
      expect(emittedUpdates().map(updateText).filter(Boolean)).toEqual([
        'head',
        'old',
        'new',
        'tail',
      ]);
      // The boundary must flush, not emit usage metadata (which would
      // double-count tokens into the per-task stats on every retry).
      expect(
        emittedUpdates().some(
          (u) => u.sessionUpdate === 'usage_update' || u._meta?.['usage'],
        ),
      ).toBe(false);
    },
  );

  it('drains on reversible close before reopening a fresh stream', async () => {
    vi.useFakeTimers();
    const emitter = (session as unknown as { messageEmitter: MessageEmitter })
      .messageEmitter;
    await emitter.emitAgentMessage('head');
    await emitter.emitAgentMessage('tail');
    expect(vi.getTimerCount()).toBe(1);
    const reopen = session.beginClose();
    expect(vi.getTimerCount()).toBe(0);
    expect(emittedUpdates().map(updateText)).toEqual(['head', 'tail']);
    reopen();
    await emitter.emitAgentMessage('new');
    expect(emittedUpdates().map(updateText)).toEqual(['head', 'tail', 'new']);
  });

  it('flushes buffered chunks on cancelPendingPrompt and clears active timers on dispose', async () => {
    let onBuffered!: () => void;
    const buffered = new Promise<void>((resolve) => {
      onBuffered = resolve;
    });
    let releaseStream!: () => void;
    const streamGate = new Promise<void>((resolve) => {
      releaseStream = resolve;
    });

    vi.mocked(mockChat.sendMessageStream).mockResolvedValueOnce(
      (async function* () {
        yield {
          type: StreamEventType.CHUNK,
          value: { candidates: [{ content: { parts: [{ text: 'part1' }] } }] },
        };
        yield {
          type: StreamEventType.CHUNK,
          value: { candidates: [{ content: { parts: [{ text: 'part2' }] } }] },
        };
        onBuffered();
        await streamGate;
      })() as never,
    );

    const promptPromise = session.prompt({
      sessionId: 'test-session-id',
      prompt: [{ type: 'text', text: 'stream then cancel' }],
    });

    await buffered;
    try {
      expect(emittedUpdates().map(updateText)).not.toContain('part2');
      await session.cancelPendingPrompt();
      expect(emittedUpdates().map(updateText)).toContain('part2');
    } finally {
      releaseStream();
    }
    const res = await promptPromise;
    expect(res).toEqual({ stopReason: 'cancelled' });

    const combinedText = emittedUpdates()
      .filter((u) => u.sessionUpdate === 'agent_message_chunk')
      .map(updateText)
      .join('');
    expect(combinedText).toBe('part1part2');

    // Verify dispose clears any active coalescing timer cleanly.
    vi.useFakeTimers();
    const emitter = (session as unknown as { messageEmitter: MessageEmitter })
      .messageEmitter;
    await emitter.emitMessage('d1', 'assistant');
    await emitter.emitMessage('d2', 'assistant');
    expect(vi.getTimerCount()).toBe(1);
    session.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not stamp backgroundTurn when the ambient turn is inactive', async () => {
    const emitter = (session as unknown as { messageEmitter: MessageEmitter })
      .messageEmitter;
    const store = {
      sessionId: 'test-session-id',
      turn: {
        turnId: 'turn-a',
        taskId: 'task-a',
        kind: 'agent' as const,
        status: 'completed' as const,
        startedAt: 1_700_000_000_000,
      },
      active: false,
    };
    await backgroundTurnContext.run(store, async () => {
      await emitter.emitAgentMessage('inactive');
    });
    expect(emittedUpdates()[0]._meta).toBeUndefined();
  });

  it('does not stamp backgroundTurn from a foreign session store', async () => {
    const emitter = (session as unknown as { messageEmitter: MessageEmitter })
      .messageEmitter;
    const store = {
      sessionId: 'some-other-session',
      turn: {
        turnId: 'turn-a',
        taskId: 'task-a',
        kind: 'agent' as const,
        status: 'completed' as const,
        startedAt: 1_700_000_000_000,
      },
      active: true,
    };
    await backgroundTurnContext.run(store, async () => {
      await emitter.emitAgentMessage('foreign');
    });
    expect(emittedUpdates()[0]._meta).toBeUndefined();
  });

  it('orders a recorded title after buffered stream text', async () => {
    vi.useFakeTimers();
    const emitter = (session as unknown as { messageEmitter: MessageEmitter })
      .messageEmitter;
    await emitter.emitAgentThought('thought#1');
    await emitter.emitAgentThought('thought#2');
    const callback = mockChatRecordingService.setTitleRecordedCallback.mock
      .calls[0]?.[0] as
      | ((title: string, source: string, sessionId: string) => void)
      | undefined;
    expect(callback).toBeDefined();
    callback?.('A title', 'auto', 'test-session-id');
    await vi.advanceTimersByTimeAsync(0);
    expect(emittedUpdates().map((u) => u.sessionUpdate)).toEqual([
      'agent_thought_chunk',
      'agent_thought_chunk',
      'session_info_update',
    ]);
    expect(emittedUpdates().map(updateText).slice(0, 2)).toEqual([
      'thought#1',
      'thought#2',
    ]);
  });

  it('coalesces and flushes before tool_call on the unified (default) loop', async () => {
    mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.YOLO);
    mockToolRegistry.getTool.mockReturnValue({
      name: 'read_file',
      displayName: 'ReadFile',
      kind: core.Kind.Read,
      build: vi.fn((params: Record<string, unknown> = {}) => ({
        params,
        getDefaultPermission: vi.fn().mockResolvedValue('allow'),
        getDescription: vi.fn().mockReturnValue('read'),
        toolLocations: vi.fn().mockReturnValue([]),
        execute: vi.fn().mockResolvedValue({
          llmContent: 'file contents',
          returnDisplay: 'file contents',
        }),
      })),
    });
    vi.mocked(mockChat.sendMessageStream)
      .mockResolvedValueOnce(
        createStreamWithChunks([
          {
            type: StreamEventType.CHUNK,
            value: {
              candidates: [{ content: { parts: [{ text: 'u1' }] } }],
            },
          },
          {
            type: StreamEventType.CHUNK,
            value: {
              candidates: [{ content: { parts: [{ text: 'u2' }] } }],
            },
          },
          {
            type: StreamEventType.CHUNK,
            value: {
              candidates: [{ content: { parts: [{ text: 'u3' }] } }],
              functionCalls: [{ id: 'call-u', name: 'read_file', args: {} }],
            },
          },
        ]) as never,
      )
      .mockResolvedValueOnce(
        createStreamWithChunks([
          {
            type: StreamEventType.CHUNK,
            value: {
              candidates: [{ content: { parts: [{ text: 'End' }] } }],
            },
          },
        ]) as never,
      );
    const result = await session.prompt({
      sessionId: 'test-session-id',
      prompt: [{ type: 'text', text: 'unified check' }],
    });
    expect(result).toEqual({ stopReason: 'end_turn' });
    const sequence = emittedUpdates()
      .filter(
        (u) =>
          u.sessionUpdate === 'agent_message_chunk' ||
          u.sessionUpdate === 'tool_call',
      )
      .map((u) => [u.sessionUpdate, updateText(u)]);
    const toolCallIndex = sequence.findIndex(([kind]) => kind === 'tool_call');
    expect(toolCallIndex).toBeGreaterThan(0);
    expect(sequence.slice(0, toolCallIndex)).toEqual([
      ['agent_message_chunk', 'u1'],
      ['agent_message_chunk', 'u2u3'],
    ]);
  });
});
