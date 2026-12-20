/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  createDaemonTranscriptState,
  daemonBlockToHtml,
  daemonBlockToMarkdown,
  daemonBlockToPlainText,
  reduceDaemonTranscriptEvents,
} from '../../src/daemon/ui/index.js';
import { capDetails, sliceTextPrefix } from '../../src/daemon/ui/utils.js';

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
      const state = reduceDaemonTranscriptEvents(clipped, [
        { type, text: 'z' },
      ]);
      expect(state.blocks).toMatchObject([{ text: prefix + suffix }]);
    },
  );

  it('keeps the transcript marker intact across subsequent deltas', () => {
    const suffix = '\n[truncated]\n';
    const prefix = 'x'.repeat(100_000 - suffix.length - 1);
    const clipped = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState(),
      [
        { type: 'assistant.text.delta', text: prefix },
        { type: 'assistant.text.delta', text: '😀' + 'y'.repeat(20) },
      ],
    );
    const state = reduceDaemonTranscriptEvents(clipped, [
      { type: 'assistant.text.delta', text: 'z' },
    ]);
    expect(state.blocks[0]).toMatchObject({ text: prefix + suffix });
  });
});
