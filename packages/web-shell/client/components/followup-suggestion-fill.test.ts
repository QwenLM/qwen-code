/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { fillComposerSuggestion } from './followup-suggestion-fill';

function editor(
  overrides: {
    text?: string;
    hasInput?: boolean;
    shell?: boolean;
  } = {},
) {
  let draft = overrides.text ?? '';
  const value = {
    getText: vi.fn(() => draft),
    isShellMode: vi.fn(() => overrides.shell ?? false),
    hasInput: vi.fn(() => overrides.hasInput ?? draft.trim().length > 0),
    focus: vi.fn(),
    insertText: vi.fn((text: string) => {
      draft = text;
    }),
    setText: vi.fn((text: string) => {
      draft = text;
    }),
  };
  return value;
}

describe('fillComposerSuggestion', () => {
  it('inserts into an empty editor and expands before writing', () => {
    const target = editor();
    const order: string[] = [];
    target.insertText.mockImplementation((text: string) => {
      order.push(`insert:${text}`);
      target.setText(text);
    });
    const expand = vi.fn(() => order.push('expand'));
    expect(fillComposerSuggestion(target, 'Compare costs', { expand })).toBe(
      'filled',
    );
    expect(order).toEqual(['expand', 'insert:Compare costs']);
  });

  it('refuses shell mode and an existing draft without expanding', () => {
    const expand = vi.fn();
    expect(
      fillComposerSuggestion(editor({ shell: true }), 'A', { expand }),
    ).toBe('shell');
    expect(fillComposerSuggestion(editor({ text: ' ' }), 'A', { expand })).toBe(
      'draft',
    );
    expect(
      fillComposerSuggestion(editor({ text: '', hasInput: true }), 'A', {
        apply: 'set',
        expand,
      }),
    ).toBe('draft');
    expect(expand).not.toHaveBeenCalled();
    const attachmentOnly = editor({ text: '', hasInput: true });
    expect(fillComposerSuggestion(attachmentOnly, 'A')).toBe('filled');
    expect(attachmentOnly.insertText).toHaveBeenCalledWith('A');
  });

  it('focuses the editor on the next frame after expanding', () => {
    const scheduled: Array<(time: number) => void> = [];
    vi.stubGlobal(
      'requestAnimationFrame',
      (callback: (time: number) => void) => {
        scheduled.push(callback);
        return 1;
      },
    );
    try {
      const target = editor();
      expect(fillComposerSuggestion(target, 'A', { expand: vi.fn() })).toBe(
        'filled',
      );
      expect(target.focus).not.toHaveBeenCalled();
      scheduled.forEach((callback) => callback(0));
      expect(target.focus).toHaveBeenCalledOnce();

      const withoutExpand = editor();
      expect(fillComposerSuggestion(withoutExpand, 'B')).toBe('filled');
      expect(scheduled).toHaveLength(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('reports unavailable and failed inserts without committing', () => {
    expect(fillComposerSuggestion(null, 'A')).toBe('unavailable');
    const target = editor();
    target.insertText.mockImplementation(() => {});
    expect(fillComposerSuggestion(target, 'A')).toBe('failed');
  });

  it('uses setText with optional draft replacement and history hook', () => {
    const target = editor({ text: 'old' });
    const onBeforeReplace = vi.fn();
    expect(fillComposerSuggestion(target, 'new')).toBe('draft');
    expect(
      fillComposerSuggestion(target, 'new', {
        apply: 'set',
        replaceDraft: true,
        onBeforeReplace,
      }),
    ).toBe('filled');
    expect(onBeforeReplace).toHaveBeenCalledOnce();
    expect(target.setText).toHaveBeenCalledWith('new');
    expect(onBeforeReplace.mock.invocationCallOrder[0]).toBeLessThan(
      target.setText.mock.invocationCallOrder[0],
    );
  });
});
