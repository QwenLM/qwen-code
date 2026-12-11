/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  createStreamingChatRecordProjector,
  projectChatRecordsToDaemonTranscript,
  projectChatRecordsToDaemonTranscriptAsync,
  TranscriptProjectionInputError,
} from '../../src/daemon/transcript.js';

function record(
  uuid: string,
  parentUuid: string | null,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    uuid,
    parentUuid,
    sessionId: 'session-1',
    timestamp: '2026-07-14T00:00:00.000Z',
    type: 'user',
    message: { role: 'user', parts: [{ text: uuid }] },
    ...overrides,
  };
}

describe('projectChatRecordsToDaemonTranscript', () => {
  it('restores explicit cancellation timing from the persisted turn result', () => {
    const projection = projectChatRecordsToDaemonTranscript([
      record('user-1', null),
      record('cancel-1', 'user-1', {
        type: 'system',
        subtype: 'turn_result',
        message: undefined,
        systemPayload: {
          promptId: 'p1',
          state: 'cancelled',
          startedAt: 1000,
          cancelledAt: 11999,
          endedAt: 20000,
        },
      }),
    ]);
    expect(projection.complete).toBe(true);
    expect(projection.blocks).toHaveLength(2);
    expect(projection.blocks[1]).toMatchObject({
      kind: 'prompt_cancelled',
      promptId: 'p1',
      elapsedMs: 10999,
      serverTimestamp: 11999,
      sourceRecordIds: ['cancel-1'],
    });
  });

  it.each([
    { state: 'completed', cancelledAt: 2000 },
    { state: 'error', cancelledAt: 2000 },
    { state: 'cancelled' },
    { state: 'cancelled', cancelledAt: '2000' },
    { state: 'cancelled', cancelledAt: 2000, startedAt: '1000' },
  ])('does not invent a user cancellation for %j', (payload) => {
    const projection = projectChatRecordsToDaemonTranscript([
      record('cancel-1', null, {
        type: 'system',
        subtype: 'turn_result',
        message: undefined,
        systemPayload: {
          promptId: 'p1',
          startedAt: 1000,
          endedAt: 3000,
          ...payload,
        },
      }),
    ]);
    expect(projection.blocks).toEqual([]);
  });

  it('projects the active branch with deterministic record boundaries', () => {
    const records = [
      record('root', null, {
        message: { role: 'user', parts: [{ text: 'hello' }] },
      }),
      record('abandoned', 'root', {
        type: 'assistant',
        message: { role: 'model', parts: [{ text: 'old answer' }] },
      }),
      record('active', 'root', {
        type: 'assistant',
        message: {
          role: 'model',
          parts: [{ text: 'thinking', thought: true }, { text: 'new answer' }],
        },
      }),
    ];

    const first = projectChatRecordsToDaemonTranscript(records);
    const second = projectChatRecordsToDaemonTranscript(records);
    expect(first).toEqual(second);
    expect(first.complete).toBe(true);
    expect(first.blocks.map((block) => block.kind)).toEqual([
      'user',
      'thought',
      'assistant',
    ]);
    expect(first.blocks.map((block) => block.sourceRecordIds)).toEqual([
      ['root'],
      ['active'],
      ['active'],
    ]);
    expect(first.blocks.every((block) => block.clientReceivedAt === 0)).toBe(
      true,
    );
    expect(
      first.blocks.every(
        (block) => !('meta' in block) || !block.meta?.['qwenTranscript'],
      ),
    ).toBe(true);
  });

  it('keeps persisted source identity when earlier history is prepended', () => {
    const tail = [
      record('root', null),
      record('answer', 'root', {
        type: 'assistant',
        message: { role: 'model', parts: [{ text: 'stable answer' }] },
      }),
    ];
    const prepended = [
      record('earlier', null),
      record('root', 'earlier'),
      tail[1],
    ];

    const tailAnswer = projectChatRecordsToDaemonTranscript(tail).blocks.find(
      (block) => block.kind === 'assistant',
    );
    const prependedAnswer = projectChatRecordsToDaemonTranscript(
      prepended,
    ).blocks.find((block) => block.kind === 'assistant');

    expect(tailAnswer?.sourceRecordIds).toEqual(['answer']);
    expect(prependedAnswer?.sourceRecordIds).toEqual(['answer']);
    expect(tailAnswer?.segmentId).toBe('answer:0');
    expect(prependedAnswer?.segmentId).toBe('answer:0');
  });

  it('finalizes earlier assistant blocks when record boundaries prevent merging', () => {
    const projection = projectChatRecordsToDaemonTranscript([
      record('root', null),
      record('answer-1', 'root', {
        type: 'assistant',
        message: { role: 'model', parts: [{ text: 'first' }] },
      }),
      record('answer-2', 'answer-1', {
        type: 'assistant',
        message: { role: 'model', parts: [{ text: 'second' }] },
      }),
    ]);

    const assistantBlocks = projection.blocks.filter(
      (block) => block.kind === 'assistant',
    );
    expect(assistantBlocks).toHaveLength(2);
    expect(assistantBlocks.every((block) => block.streaming === false)).toBe(
      true,
    );
  });

  it('keeps image-only user records in separate provenance blocks', () => {
    const projection = projectChatRecordsToDaemonTranscript([
      record('image-1', null, {
        message: {
          role: 'user',
          parts: [{ inlineData: { data: 'a', mimeType: 'image/png' } }],
        },
      }),
      record('image-2', 'image-1', {
        message: {
          role: 'user',
          parts: [{ inlineData: { data: 'b', mimeType: 'image/png' } }],
        },
      }),
    ]);

    expect(projection.blocks.map((block) => block.sourceRecordIds)).toEqual([
      ['image-1'],
      ['image-2'],
    ]);
  });

  it('unions tool start and result provenance on one block', () => {
    const projection = projectChatRecordsToDaemonTranscript([
      record('root', null),
      record('tool-start', 'root', {
        type: 'assistant',
        message: {
          role: 'model',
          parts: [
            {
              functionCall: {
                id: '__proto__',
                name: 'read_file',
                args: { path: '/tmp/a' },
              },
            },
          ],
        },
      }),
      record('tool-result', 'tool-start', {
        type: 'tool_result',
        message: {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: '__proto__',
                name: 'read_file',
                response: { output: 'contents' },
              },
            },
          ],
        },
        toolCallResult: { callId: '__proto__', resultDisplay: 'contents' },
      }),
    ]);

    const tool = projection.blocks.find((block) => block.kind === 'tool');
    expect(tool).toMatchObject({
      kind: 'tool',
      toolCallId: '__proto__',
      status: 'completed',
      sourceRecordIds: ['tool-start', 'tool-result'],
    });
  });

  it('keeps Vision Bridge disclosure in rendered tool content', () => {
    const projection = projectChatRecordsToDaemonTranscript([
      record('tool-start', null, {
        type: 'assistant',
        message: {
          role: 'model',
          parts: [
            {
              functionCall: {
                id: 'read-1',
                name: 'read_file',
                args: { path: '/tmp/a.pdf' },
              },
            },
          ],
        },
      }),
      record('tool-result', 'tool-start', {
        type: 'tool_result',
        message: {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: 'read-1',
                name: 'read_file',
                response: { output: 'contents' },
              },
            },
          ],
        },
        toolCallResult: {
          callId: 'read-1',
          resultDisplay: {
            type: 'vision_bridge_notice',
            summary: 'Transcribed PDF pages 1-2',
            notice: 'Converted 2 images via qwen3-vl-plus.',
          },
        },
      }),
    ]);

    expect(projection.blocks.find((block) => block.kind === 'tool')).toEqual(
      expect.objectContaining({
        content: expect.arrayContaining([
          {
            type: 'content',
            content: {
              type: 'text',
              text:
                'Transcribed PDF pages 1-2\n' +
                'Converted 2 images via qwen3-vl-plus.',
            },
          },
        ]),
      }),
    );
  });

  it('treats persisted identifiers as data, including prototype names', () => {
    const identifiers = [
      '__proto__',
      'constructor',
      'prototype',
      'toString',
      'x'.repeat(8_192),
    ];
    const records: Record<string, unknown>[] = [record('__proto__', null)];
    let parentUuid = '__proto__';
    identifiers.forEach((callId, index) => {
      const startUuid = `start-${index}`;
      records.push(
        record(startUuid, parentUuid, {
          type: 'assistant',
          message: {
            role: 'model',
            parts: [
              {
                functionCall: {
                  id: callId,
                  name: 'read_file',
                  args: {},
                },
              },
            ],
          },
        }),
      );
      const resultUuid = `result-${index}`;
      records.push(
        record(resultUuid, startUuid, {
          type: 'tool_result',
          message: {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  id: callId,
                  name: 'read_file',
                  response: { output: 'ok' },
                },
              },
            ],
          },
          toolCallResult: { callId, resultDisplay: 'ok' },
        }),
      );
      parentUuid = resultUuid;
    });

    const projection = projectChatRecordsToDaemonTranscript(records);
    expect(
      projection.blocks
        .filter((block) => block.kind === 'tool')
        .map((block) => block.toolCallId),
    ).toEqual(identifiers);
    expect(projection.complete).toBe(true);
  });

  it('finalizes dangling tools as failed and marks the projection incomplete', () => {
    const projection = projectChatRecordsToDaemonTranscript([
      record('tool-start', null, {
        type: 'assistant',
        message: {
          role: 'model',
          parts: [{ functionCall: { name: 'read_file', args: {} } }],
        },
      }),
    ]);

    expect(projection.blocks[0]).toMatchObject({
      kind: 'tool',
      status: 'failed',
      toolCallId: 'qwen-replay-tool:tool-start:0',
    });
    expect(projection.complete).toBe(false);
    expect(projection.diagnostics).toContainEqual(
      expect.objectContaining({
        code: 'missing_tool_result',
        affectsCompleteness: true,
        recordId: 'tool-start',
      }),
    );
  });

  it('preserves assistant usage when the record ends with a tool call', () => {
    const projection = projectChatRecordsToDaemonTranscript([
      record('assistant', null, {
        type: 'assistant',
        message: {
          role: 'model',
          parts: [
            { text: 'I will read it' },
            {
              functionCall: {
                id: 'read-1',
                name: 'read_file',
                args: { path: '/tmp/a' },
              },
            },
          ],
        },
        usageMetadata: {
          promptTokenCount: 11,
          candidatesTokenCount: 7,
        },
      }),
    ]);

    expect(
      projection.blocks.find((block) => block.kind === 'assistant'),
    ).toMatchObject({
      kind: 'assistant',
      text: 'I will read it',
      usage: { inputTokens: 11, outputTokens: 7, cachedTokens: 0 },
    });
  });

  it('preserves each todo plan snapshot as a separate block', () => {
    const projection = projectChatRecordsToDaemonTranscript([
      record('plan-1', null, {
        type: 'tool_result',
        message: {
          role: 'user',
          parts: [{ functionResponse: { name: 'todo_write', response: {} } }],
        },
        toolCallResult: {
          callId: 'todo-1',
          resultDisplay: {
            type: 'todo_list',
            todos: [{ content: 'A', status: 'in_progress' }],
          },
        },
      }),
      record('plan-2', 'plan-1', {
        type: 'tool_result',
        message: {
          role: 'user',
          parts: [{ functionResponse: { name: 'todo_write', response: {} } }],
        },
        toolCallResult: {
          callId: 'todo-2',
          resultDisplay: {
            type: 'todo_list',
            todos: [
              { content: 'A', status: 'completed' },
              { content: 'B', status: 'pending' },
            ],
          },
        },
      }),
    ]);

    const plans = projection.blocks.filter(
      (block) => block.kind === 'tool' && block.toolName === 'todo_write',
    );
    expect(plans).toHaveLength(2);
    expect(plans.map((block) => block.sourceRecordIds)).toEqual([
      ['plan-1'],
      ['plan-2'],
    ]);
    expect(new Set(plans.map((block) => block.toolCallId)).size).toBe(2);
    expect(plans[0]).toMatchObject({
      resultPreview: {
        kind: 'todo_list',
        entries: [{ content: 'A', status: 'in_progress' }],
      },
    });
  });

  it('marks a bounded todo preview as truncated', () => {
    const projection = projectChatRecordsToDaemonTranscript([
      record('large-plan', null, {
        type: 'tool_result',
        message: {
          role: 'user',
          parts: [{ functionResponse: { name: 'todo_write', response: {} } }],
        },
        toolCallResult: {
          callId: 'todo-large',
          resultDisplay: {
            type: 'todo_list',
            todos: Array.from({ length: 1_001 }, (_, index) => ({
              content: `Task ${index}`,
              status: 'pending',
            })),
          },
        },
      }),
    ]);
    const plan = projection.blocks.find(
      (block) => block.kind === 'tool' && block.toolName === 'todo_write',
    );

    expect(plan?.resultPreview).toMatchObject({
      kind: 'todo_list',
      truncated: true,
    });
    expect(
      plan?.resultPreview?.kind === 'todo_list'
        ? plan.resultPreview.entries.length
        : 0,
    ).toBe(1_000);
  });

  it('does not merge a todo plan into a persisted daemon-plan tool id', () => {
    const projection = projectChatRecordsToDaemonTranscript([
      record('tool-start', null, {
        type: 'assistant',
        message: {
          role: 'model',
          parts: [
            {
              functionCall: {
                id: 'daemon-plan',
                name: 'read_file',
                args: { path: '/tmp/a' },
              },
            },
          ],
        },
      }),
      record('tool-result', 'tool-start', {
        type: 'tool_result',
        message: {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: 'daemon-plan',
                name: 'read_file',
                response: { output: 'contents' },
              },
            },
          ],
        },
        toolCallResult: { callId: 'daemon-plan', resultDisplay: 'contents' },
      }),
      record('plan', 'tool-result', {
        type: 'tool_result',
        message: {
          role: 'user',
          parts: [{ functionResponse: { name: 'todo_write', response: {} } }],
        },
        toolCallResult: {
          callId: 'todo-1',
          resultDisplay: {
            type: 'todo_list',
            todos: [{ content: 'A', status: 'completed' }],
          },
        },
      }),
    ]);

    const tools = projection.blocks.filter((block) => block.kind === 'tool');
    expect(tools).toHaveLength(2);
    expect(tools).toContainEqual(
      expect.objectContaining({
        toolCallId: 'daemon-plan',
        toolName: 'read_file',
        rawInput: { path: '/tmp/a' },
        rawOutput: 'contents',
      }),
    );
    expect(tools).toContainEqual(
      expect.objectContaining({
        toolCallId: 'todo-1',
        toolName: 'todo_write',
        sourceRecordIds: ['plan'],
      }),
    );
  });

  it('returns diagnostics for gaps and partial input', () => {
    const projection = projectChatRecordsToDaemonTranscript([
      { broken: true },
      record('leaf', 'missing', {
        type: 'assistant',
        message: {
          role: 'model',
          parts: [null, { futurePart: true }, { text: 'kept' }],
        },
      }),
    ]);

    expect(projection.complete).toBe(false);
    expect(projection.diagnostics.map((item) => item.code)).toEqual(
      expect.arrayContaining([
        'invalid_record',
        'history_gap',
        'malformed_part',
        'unknown_record_or_part',
      ]),
    );
    expect(projection.blocks.at(-1)).toMatchObject({ text: 'kept' });
  });

  it('reports block and text truncation without scanning visible text', () => {
    const blocks = projectChatRecordsToDaemonTranscript(
      [
        record('root', null),
        record('answer', 'root', {
          type: 'assistant',
          message: { role: 'model', parts: [{ text: 'answer' }] },
        }),
      ],
      { maxBlocks: 1 },
    );
    expect(blocks).toMatchObject({ complete: false, truncated: true });
    expect(blocks.diagnostics).toContainEqual(
      expect.objectContaining({
        code: 'transcript_blocks_truncated',
      }),
    );

    const text = projectChatRecordsToDaemonTranscript([
      record('root', null, {
        message: { role: 'user', parts: [{ text: 'x'.repeat(100_001) }] },
      }),
    ]);
    expect(text).toMatchObject({ complete: false, truncated: true });
    expect(text.diagnostics).toContainEqual(
      expect.objectContaining({
        code: 'transcript_text_truncated',
        recordId: 'root',
        path: expect.stringMatching(/^blocks\./),
      }),
    );

    const boundary = projectChatRecordsToDaemonTranscript([
      record('root', null, {
        message: {
          role: 'user',
          parts: [{ text: 'x'.repeat(100_000) }, { text: 'lost' }],
        },
      }),
    ]);
    expect(boundary).toMatchObject({ complete: false, truncated: true });
    expect(boundary.diagnostics).toContainEqual(
      expect.objectContaining({ code: 'transcript_text_truncated' }),
    );
  });

  it('returns an empty complete projection for empty and artifact-only input', () => {
    expect(projectChatRecordsToDaemonTranscript([])).toEqual({
      blocks: [],
      diagnostics: [],
      complete: true,
      truncated: false,
    });
    const artifact = projectChatRecordsToDaemonTranscript([
      record('artifact', null, {
        type: 'system',
        subtype: 'session_artifact_event',
        message: undefined,
      }),
    ]);
    expect(artifact.blocks).toEqual([]);
    expect(artifact.complete).toBe(true);
    expect(artifact.diagnostics).toContainEqual(
      expect.objectContaining({ code: 'artifact_only' }),
    );
  });

  it('rejects invalid options, mixed sessions, and missing explicit leaves', () => {
    expect(() =>
      projectChatRecordsToDaemonTranscript([], { maxBlocks: 0 }),
    ).toThrowError(
      expect.objectContaining<Partial<TranscriptProjectionInputError>>({
        code: 'invalid_max_blocks',
      }),
    );
    expect(() =>
      projectChatRecordsToDaemonTranscript([
        record('a', null),
        record('b', 'a', { sessionId: 'session-2' }),
      ]),
    ).toThrowError(
      expect.objectContaining<Partial<TranscriptProjectionInputError>>({
        code: 'mixed_session_ids',
      }),
    );
    expect(() =>
      projectChatRecordsToDaemonTranscript([record('a', null)], {
        leafUuid: 'missing',
      }),
    ).toThrowError(
      expect.objectContaining<Partial<TranscriptProjectionInputError>>({
        code: 'leaf_not_found',
      }),
    );
    expect(() =>
      projectChatRecordsToDaemonTranscript([record('a', null)], {
        leafUuid: '',
      }),
    ).toThrowError(
      expect.objectContaining<Partial<TranscriptProjectionInputError>>({
        code: 'leaf_not_found',
      }),
    );
  });

  it('projects reference-only media records as unavailable placeholders', () => {
    const projection = projectChatRecordsToDaemonTranscript([
      record('mid-text-plus-image', null, {
        subtype: 'mid_turn_user_message',
        message: { role: 'user', parts: [{ text: 'look at this' }] },
        systemPayload: {
          displayText: 'look at this',
          attachmentReferences: [
            {
              type: 'image',
              attachmentId: 'media-1',
              mimeType: 'image/png',
              size: 3,
            },
          ],
        },
      }),
      record('mid-image-only', 'mid-text-plus-image', {
        subtype: 'mid_turn_user_message',
        message: {
          role: 'user',
          parts: [{ text: '[User message received during tool execution]: ' }],
        },
        systemPayload: {
          displayText: '',
          attachmentReferences: [
            {
              type: 'image',
              attachmentId: 'media-2',
              mimeType: 'image/png',
              size: 3,
            },
          ],
        },
      }),
    ]);

    const userBlocks = projection.blocks.filter(
      (block) => block.kind === 'user',
    );
    expect(userBlocks.map((block) => block.text)).toEqual([
      'look at this\n[Attachment is no longer available]',
      '[Attachment is no longer available]',
    ]);
    expect(userBlocks.map((block) => block.sourceRecordIds)).toEqual([
      ['mid-text-plus-image'],
      ['mid-image-only'],
    ]);
  });

  it('produces identical results for async and sync projection across trimmed history', async () => {
    const records: Array<Record<string, unknown>> = [];
    let parentUuid: string | null = null;
    for (let i = 0; i < 60; i += 1) {
      const userId = `u-${i}`;
      records.push(
        record(userId, parentUuid, {
          type: 'user',
          message: { role: 'user', parts: [{ text: `prompt ${i}` }] },
        }),
      );
      const assistantId = `a-${i}`;
      const callId = `call-${i}`;
      records.push(
        record(assistantId, userId, {
          type: 'assistant',
          message: {
            role: 'model',
            parts: [
              { text: `reply ${i}` },
              {
                functionCall: {
                  id: callId,
                  name: 'read_file',
                  args: { file_path: `/tmp/file-${i}.ts` },
                },
              },
            ],
          },
        }),
      );
      const toolId = `t-${i}`;
      records.push(
        record(toolId, assistantId, {
          type: 'tool_result',
          message: {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  id: callId,
                  name: 'read_file',
                  response: { output: `content ${i}` },
                },
              },
            ],
          },
          toolCallResult: {
            callId,
            resultDisplay: `content ${i}`,
          },
        }),
      );
      parentUuid = toolId;
    }

    const syncProjection = projectChatRecordsToDaemonTranscript(records, {
      maxBlocks: 25,
    });
    const asyncProjection = await projectChatRecordsToDaemonTranscriptAsync(
      records,
      { maxBlocks: 25 },
    );

    expect(syncProjection.truncated).toBe(true);
    expect(asyncProjection).toEqual(syncProjection);
    await expect(
      projectChatRecordsToDaemonTranscriptAsync([], { maxBlocks: 0 }),
    ).rejects.toMatchObject({ code: 'invalid_max_blocks' });
  });

  it('yields to the event loop on the 12 ms slice budget per record and before finalize', async () => {
    const records: Array<Record<string, unknown>> = [];
    let parentUuid: string | null = null;
    for (let i = 0; i < 600; i += 1) {
      const id = `yield-${i}`;
      records.push(
        record(id, parentUuid, {
          message: { role: 'user', parts: [{ text: `prompt ${i}` }] },
        }),
      );
      parentUuid = id;
    }
    // Drive the clock instead of relying on it: each Date.now call advances 6 ms,
    // so every second record crosses the 12 ms budget (~300 yields + 1 before
    // finalize). That pins per-record budgeted yielding — masking by 16 drops
    // yields to ~18, removing the budget check yields on every record (>600),
    // and removing the yield yields zero.
    let now = 0;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => (now += 6));
    const immediateSpy = vi.spyOn(globalThis, 'setImmediate');
    let yields = 0;
    try {
      const projection = await projectChatRecordsToDaemonTranscriptAsync(
        records,
        { maxBlocks: 1_000 },
      );
      expect(projection.blocks.length).toBeGreaterThan(0);
      yields = immediateSpy.mock.calls.length;
    } finally {
      immediateSpy.mockRestore();
      nowSpy.mockRestore();
    }
    expect(yields).toBeGreaterThan(100);
    expect(yields).toBeLessThan(records.length);

    // A single-record non-empty projection still yields once before finalize().
    let singleYields = 0;
    const singleNow = vi.spyOn(Date, 'now').mockReturnValue(0);
    const singleImmediate = vi.spyOn(globalThis, 'setImmediate');
    try {
      await projectChatRecordsToDaemonTranscriptAsync([records[0]!], {
        maxBlocks: 1_000,
      });
      singleYields = singleImmediate.mock.calls.length;
    } finally {
      singleImmediate.mockRestore();
      singleNow.mockRestore();
    }
    expect(singleYields).toBe(1);
  });

  it('createStreamingChatRecordProjector matches batch projection including maxBlocks truncation', () => {
    const records = [
      record('r1', null, {
        type: 'user',
        message: { role: 'user', parts: [{ text: 'first' }] },
      }),
      record('r2', 'r1', {
        type: 'assistant',
        message: { role: 'model', parts: [{ text: 'reply 1' }] },
      }),
      record('r3', 'r2', {
        type: 'user',
        message: { role: 'user', parts: [{ text: 'second' }] },
      }),
      record('r4', 'r3', {
        type: 'assistant',
        message: { role: 'model', parts: [{ text: 'reply 2' }] },
      }),
      record('r5', 'r4', {
        type: 'user',
        message: { role: 'user', parts: [{ text: 'third' }] },
      }),
    ];

    const batch = projectChatRecordsToDaemonTranscript(records, {
      maxBlocks: 3,
    });
    const streaming = createStreamingChatRecordProjector({ maxBlocks: 3 });
    for (const r of records) {
      streaming.addRecord(r);
    }
    expect(streaming.finalize()).toEqual(batch);

    expect(() =>
      createStreamingChatRecordProjector({ maxBlocks: 0 }),
    ).toThrowError(
      expect.objectContaining<Partial<TranscriptProjectionInputError>>({
        code: 'invalid_max_blocks',
      }),
    );
  });
});
