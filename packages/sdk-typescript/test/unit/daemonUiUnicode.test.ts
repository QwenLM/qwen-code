/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  createDaemonToolPreview,
  createDaemonToolResultPreview,
  createDaemonTranscriptState,
  daemonBlockToHtml,
  daemonBlockToMarkdown,
  daemonBlockToPlainText,
  estimateDaemonTranscriptBlockBytes,
  reduceDaemonTranscriptEvents,
} from '../../src/daemon/ui/index.js';
import {
  capDetails,
  capToolName,
  sliceTextPrefix,
} from '../../src/daemon/ui/utils.js';

describe('daemon transcript Unicode truncation', () => {
  it.each([-1, 0])('returns an empty prefix for a limit of %i', (limit) => {
    expect(sliceTextPrefix('abcdef', limit)).toBe('');
  });

  it.each([
    ['Markdown', daemonBlockToMarkdown],
    ['plain text', daemonBlockToPlainText],
    ['HTML', daemonBlockToHtml],
  ] as const)(
    '%s preserves whole code points at the field limit',
    (_format, render) => {
      const block = {
        kind: 'assistant',
        id: 'a',
        text: 'abc😀tail',
        clientReceivedAt: 1,
        createdAt: 1,
        updatedAt: 1,
      } as const;
      expect(render(block, { maxFieldLength: 4 })).toContain(
        'abc… [truncated]',
      );
      expect(render(block, { maxFieldLength: 5 })).toContain(
        'abc😀… [truncated]',
      );
    },
  );

  it('cuts details before an emoji spanning the limit', () => {
    const prefix = 'x'.repeat(4095);
    expect(capDetails(prefix + '😀tail')).toBe(prefix + '... [truncated]');
  });

  it('only backs off for a complete surrogate pair crossing the tool name limit', () => {
    const prefix = 'a'.repeat(255);
    expect(capToolName(prefix + '😀tail')).toBe(prefix);
    // A lone high surrogate is normalized by UTF-8 detachment, not dropped.
    expect(capToolName(prefix + '\ud800b')).toBe(prefix + '\ufffd');
  });

  it('applies the same cut to shell output and its display text', () => {
    const prefix = 'a'.repeat(49_998);
    const preview = createDaemonToolResultPreview({
      type: 'shell_result',
      version: 1,
      text: prefix + '😀tail',
      output: prefix + '\ud800b',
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
    expect(preview).toMatchObject({
      kind: 'shell_result',
      result: { text: prefix, output: prefix + '\ufffd', truncated: true },
    });
  });

  it.each([true, false])(
    'stops the todo list at a split pair without retaining an empty item (same entry: %s)',
    (sameEntry) => {
      const prefix = 'x'.repeat(99_999);
      const contents = sameEntry ? [prefix + '😀tail'] : [prefix, '😀tail'];
      const preview = createDaemonToolPreview(
        { entries: [...contents, 'z'].map((content) => ({ content })) },
        { toolName: 'todo_write' },
      );
      expect(preview).toMatchObject({
        kind: 'todo_list',
        truncated: true,
        entries: [{ content: prefix }],
      });
    },
  );

  it('keeps duplicate todo IDs valid when reserving space for the suffix', () => {
    const prefix = 'a'.repeat(509);
    const id = prefix + '😀';
    const preview = createDaemonToolPreview(
      {
        entries: [
          { id, content: 'first' },
          { id, content: 'second' },
        ],
      },
      { toolName: 'todo_write' },
    );
    expect(preview).toMatchObject({
      kind: 'todo_list',
      entries: [{ id }, { id: prefix + '-s' }],
    });
  });

  it('keeps code points intact in short preview summaries', () => {
    const value = 'a'.repeat(59);
    const mcp = createDaemonToolPreview(
      { arg: value + '😀tail' },
      { toolName: 'mcp__test__echo' },
    );
    expect(mcp).toMatchObject({ argsSummary: 'arg=' + value + '…' });

    const field = (limit: number) => {
      const start = JSON.stringify({ value: '' }, null, 2).indexOf('""') + 1;
      return { value: 'x'.repeat(limit - start - 1) + '😀' };
    };
    const result = field(120);
    const cell = field(80);
    expect(
      createDaemonToolPreview({ query: 'x', results: [result] }),
    ).toMatchObject({
      top: [JSON.stringify(result, null, 2).split('😀')[0]],
    });
    for (const table of [
      { columns: ['a'], rows: [[cell]] },
      { data: [{ a: cell }] },
    ]) {
      expect(createDaemonToolPreview(table)).toMatchObject({
        rows: [[JSON.stringify(cell, null, 2).split('😀')[0]]],
      });
    }
  });

  it('does not treat a literal marker in the input as a truncation', () => {
    const suffix = '\n[truncated]\n';
    const text = 'x'.repeat(100_000 - suffix.length - 1) + suffix;
    const state = reduceDaemonTranscriptEvents(createDaemonTranscriptState(), [
      { type: 'assistant.text.delta', text },
      { type: 'assistant.text.delta', text: 'z' },
      { type: 'assistant.text.delta', text: 'q' },
    ]);
    expect(state.blocks[0]).toMatchObject({ text: text + 'z' });
  });

  it.each([
    'assistant.text.delta',
    'shell.output',
    'user.shell.output',
  ] as const)(
    'preserves a truncation on the first %s chunk when another chunk arrives',
    (type) => {
      const suffix = '\n[truncated]\n';
      const prefix = 'x'.repeat(100_000 - suffix.length - 1);
      const clipped = reduceDaemonTranscriptEvents(
        createDaemonTranscriptState(),
        [{ type, text: prefix + '\u{1F600}' + 'y'.repeat(20) }],
      );
      for (const snapshot of [
        clipped,
        structuredClone(clipped),
        JSON.parse(JSON.stringify(clipped)) as typeof clipped,
      ]) {
        const state = reduceDaemonTranscriptEvents(snapshot, [
          { type, text: 'z' },
        ]);
        expect(state.blocks).toMatchObject([{ text: prefix + suffix }]);
      }
    },
  );

  it.each([
    'assistant.text.delta',
    'shell.output',
    'user.shell.output',
  ] as const)(
    'reports discarded %s deltas and counts the marker once',
    (type) => {
      const suffix = '\n[truncated]\n';
      const prefix = 'x'.repeat(100_000 - suffix.length - 1);
      const onTruncation = vi.fn();
      const clipped = reduceDaemonTranscriptEvents(
        createDaemonTranscriptState({ onTruncation }),
        [
          { type, text: prefix },
          { type, text: '😀' + 'y'.repeat(20) },
        ],
      );
      const detail = expect.objectContaining({
        kind: 'text',
        blockId: clipped.blocks[0]!.id,
      });
      expect(onTruncation).toHaveBeenCalledWith(detail);
      onTruncation.mockClear();
      const state = reduceDaemonTranscriptEvents(clipped, [
        { type, text: 'z' },
      ]);
      expect(onTruncation).toHaveBeenCalledTimes(1);
      expect(onTruncation).toHaveBeenCalledWith(detail);
      expect(state.blocks).toMatchObject([{ text: prefix + suffix }]);
      expect(state.retainedBytes).toBe(
        estimateDaemonTranscriptBlockBytes(state.blocks[0]!),
      );
    },
  );
});
