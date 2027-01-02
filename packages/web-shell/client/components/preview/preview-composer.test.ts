/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { insertPreviewText } from './preview-composer';

type Editor = NonNullable<Parameters<typeof insertPreviewText>[0]>;

function makeEditor(draft: string) {
  return {
    getText: vi.fn(() => draft),
    insertText: vi.fn(),
  } as unknown as Editor;
}

describe('insertPreviewText', () => {
  it('inserts picked preview context at the caret without reading the draft', () => {
    const editor = makeEditor('existing draft');
    insertPreviewText(editor, 'picked element');
    expect(editor.getText).not.toHaveBeenCalled();
    expect(editor.insertText).toHaveBeenCalledWith('picked element');
  });

  it('appends repair drafts at the end with a newline only when needed', () => {
    for (const [draft, expected] of [
      ['', 'request'],
      ['existing draft', '\nrequest'],
      ['existing draft\n', 'request'],
    ] as const) {
      const editor = makeEditor(draft);
      insertPreviewText(editor, 'request', 'web');
      expect(editor.insertText).toHaveBeenCalledWith(expected, {
        position: 'end',
      });
    }
  });

  it('ignores missing editors', () => {
    expect(() => insertPreviewText(null, 'request', 'web')).not.toThrow();
  });
});
