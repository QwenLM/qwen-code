/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  createDaemonTranscriptState,
  reduceDaemonTranscriptEvents,
  type DaemonTranscriptBlock,
  type DaemonUiEvent,
} from '../../src/daemon/index.js';

function toolUpdate(
  toolCallId: string,
  fields: Omit<
    Partial<Extract<DaemonUiEvent, { type: 'tool.update' }>>,
    'type' | 'toolCallId'
  > = {},
): DaemonUiEvent {
  return { type: 'tool.update', toolCallId, ...fields } as DaemonUiEvent;
}

function toolBlocks(state: ReturnType<typeof createDaemonTranscriptState>) {
  return state.blocks.filter(
    (block): block is Extract<DaemonTranscriptBlock, { kind: 'tool' }> =>
      block.kind === 'tool',
  );
}

describe('shared transcript reducer with repeated tool call ids', () => {
  it('keeps repeated call ids from different segment ids as separate tool blocks', () => {
    const state = reduceDaemonTranscriptEvents(createDaemonTranscriptState(), [
      toolUpdate('call_shared', {
        toolName: 'read_file',
        title: 'Read README.md',
        status: 'pending',
        sourceRecordIds: ['item_tool_1'],
        segmentId: 'item_tool_1',
      }),
      toolUpdate('call_shared', {
        title: 'Read README.md',
        status: 'completed',
        sourceRecordIds: ['item_tool_1'],
        segmentId: 'item_tool_1',
      }),
      toolUpdate('call_shared', {
        toolName: 'grep_search',
        title: 'Search CHANGELOG.md',
        status: 'pending',
        sourceRecordIds: ['item_tool_2'],
        segmentId: 'item_tool_2',
      }),
      toolUpdate('call_shared', {
        title: 'Search CHANGELOG.md',
        status: 'completed',
        sourceRecordIds: ['item_tool_2'],
        segmentId: 'item_tool_2',
      }),
    ]);

    const blocks = toolBlocks(state);
    expect(blocks).toHaveLength(2);
    expect(blocks.map((block) => block.toolCallId)).toEqual([
      'call_shared',
      'call_shared',
    ]);
    expect(blocks.map((block) => block.toolName)).toEqual([
      'read_file',
      'grep_search',
    ]);
    expect(blocks.map((block) => block.title)).toEqual([
      'Read README.md',
      'Search CHANGELOG.md',
    ]);
    expect(blocks.map((block) => block.status)).toEqual([
      'completed',
      'completed',
    ]);
    expect(blocks.map((block) => block.sourceRecordIds)).toEqual([
      ['item_tool_1'],
      ['item_tool_2'],
    ]);
    expect(blocks.map((block) => block.segmentId)).toEqual([
      'item_tool_1',
      'item_tool_2',
    ]);
    expect(state.toolBlockByCallId['call_shared']).toBe(blocks[1]!.id);
  });

  it('routes a late update to its own occurrence after a newer occurrence exists', () => {
    const state = reduceDaemonTranscriptEvents(createDaemonTranscriptState(), [
      toolUpdate('call_shared', {
        toolName: 'read_file',
        title: 'Read README.md',
        status: 'pending',
        sourceRecordIds: ['item_tool_1'],
        segmentId: 'item_tool_1',
      }),
      toolUpdate('call_shared', {
        toolName: 'grep_search',
        title: 'Search CHANGELOG.md',
        status: 'pending',
        sourceRecordIds: ['item_tool_2'],
        segmentId: 'item_tool_2',
      }),
      toolUpdate('call_shared', {
        status: 'completed',
        sourceRecordIds: ['item_tool_2'],
        segmentId: 'item_tool_2',
      }),
      toolUpdate('call_shared', {
        status: 'completed',
        sourceRecordIds: ['item_tool_1'],
        segmentId: 'item_tool_1',
      }),
    ]);

    expect(
      toolBlocks(state).map((block) => [block.title, block.status]),
    ).toEqual([
      ['Read README.md', 'completed'],
      ['Search CHANGELOG.md', 'completed'],
    ]);
  });

  it('keeps the call-id mapping when either frame carries no segment id', () => {
    const legacy = reduceDaemonTranscriptEvents(createDaemonTranscriptState(), [
      toolUpdate('call_shared', { toolName: 'read_file', status: 'pending' }),
      toolUpdate('call_shared', {
        status: 'completed',
        title: 'Read README.md',
        sourceRecordIds: ['item_tool_1'],
        segmentId: 'item_tool_1',
      }),
    ]);
    expect(toolBlocks(legacy)).toHaveLength(1);
    expect(toolBlocks(legacy)[0]).toMatchObject({
      title: 'Read README.md',
      status: 'completed',
      sourceRecordIds: ['item_tool_1'],
    });

    const segmentlessUpdate = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState(),
      [
        toolUpdate('call_shared', {
          toolName: 'read_file',
          status: 'pending',
          sourceRecordIds: ['item_tool_1'],
          segmentId: 'item_tool_1',
        }),
        toolUpdate('call_shared', { status: 'completed' }),
      ],
    );
    expect(toolBlocks(segmentlessUpdate)).toHaveLength(1);
    expect(toolBlocks(segmentlessUpdate)[0]).toMatchObject({
      status: 'completed',
      sourceRecordIds: ['item_tool_1'],
    });
  });

  it('keeps Daemon tool call and result frames in one block despite different record ids', () => {
    const state = reduceDaemonTranscriptEvents(createDaemonTranscriptState(), [
      toolUpdate('call_daemon', {
        toolName: 'read_file',
        title: 'ReadFile: note.txt',
        status: 'in_progress',
        sourceRecordIds: ['assistant-record'],
      }),
      toolUpdate('call_daemon', {
        status: 'completed',
        sourceRecordIds: ['tool-result-record'],
      }),
    ]);

    const blocks = toolBlocks(state);
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toMatchObject({
      toolCallId: 'call_daemon',
      status: 'completed',
      title: 'ReadFile: note.txt',
      sourceRecordIds: ['assistant-record', 'tool-result-record'],
    });
  });

  it('settles every in-flight occurrence when the turn is cancelled', () => {
    const state = reduceDaemonTranscriptEvents(createDaemonTranscriptState(), [
      toolUpdate('call_shared', {
        toolName: 'read_file',
        status: 'in_progress',
        sourceRecordIds: ['item_tool_1'],
        segmentId: 'item_tool_1',
      }),
      toolUpdate('call_shared', {
        toolName: 'grep_search',
        status: 'in_progress',
        sourceRecordIds: ['item_tool_2'],
        segmentId: 'item_tool_2',
      }),
      {
        type: 'assistant.done',
        reason: 'cancelled',
      } as DaemonUiEvent,
    ]);

    expect(toolBlocks(state).map((block) => block.status)).toEqual([
      'cancelled',
      'cancelled',
    ]);
  });

  it('applies a segment-scoped nameOnly update to its own occurrence', () => {
    const state = reduceDaemonTranscriptEvents(createDaemonTranscriptState(), [
      toolUpdate('call_shared', {
        status: 'pending',
        segmentId: 'item_tool_1',
      }),
      toolUpdate('call_shared', {
        status: 'pending',
        segmentId: 'item_tool_2',
      }),
    ]);
    expect(toolBlocks(state).map((block) => block.toolName)).toEqual([
      undefined,
      undefined,
    ]);

    const renamed = reduceDaemonTranscriptEvents(state, [
      {
        type: 'tool.update',
        toolCallId: 'call_shared',
        toolName: 'read_file',
        nameOnly: true,
        segmentId: 'item_tool_1',
      } as DaemonUiEvent,
    ]);

    expect(toolBlocks(renamed).map((block) => block.toolName)).toEqual([
      'read_file',
      undefined,
    ]);
  });
});
