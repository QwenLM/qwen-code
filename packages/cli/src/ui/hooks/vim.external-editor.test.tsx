/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import type React from 'react';
import type { Mock } from 'vitest';
import { useVim } from './vim.js';
import type { Key } from './useKeypress.js';
import type { TextBuffer } from '../components/shared/text-buffer.js';
import { useTextBuffer } from '../components/shared/text-buffer.js';

vi.mock('child_process');

const mockEditTextInExternalEditor = vi.hoisted(() => vi.fn());

vi.mock('../utils/external-editor.js', () => ({
  editTextInExternalEditor: mockEditTextInExternalEditor,
}));

vi.mock('../../utils/program-status.js', () => ({
  releaseProgramStatus: vi.fn(),
  restoreProgramStatus: vi.fn(),
}));

const makeKey = (sequence: string, name = ''): Key => ({
  sequence,
  name,
  ctrl: false,
  meta: false,
  shift: false,
  paste: false,
});

const mockVimContext = {
  vimEnabled: true,
  vimMode: 'NORMAL' as 'NORMAL' | 'INSERT',
  toggleVimEnabled: vi.fn(),
  setVimMode: vi.fn((mode: 'NORMAL' | 'INSERT') => {
    mockVimContext.vimMode = mode;
  }),
};

vi.mock('../contexts/VimModeContext.js', () => ({
  useVimModeState: () => ({
    vimEnabled: mockVimContext.vimEnabled,
    vimMode: mockVimContext.vimMode,
  }),
  useVimModeActions: () => ({
    toggleVimEnabled: mockVimContext.toggleVimEnabled,
    setVimMode: mockVimContext.setVimMode,
  }),
  useVimMode: () => mockVimContext,
  VimModeProvider: ({ children }: { children: React.ReactNode }) => children,
}));

describe('vim external editor hand-off', () => {
  let mockBuffer: Partial<TextBuffer>;
  let mockHandleFinalSubmit: Mock;

  const createMockBuffer = (
    text = 'hello world',
    cursor: [number, number] = [0, 5],
  ) => {
    const cursorState = { pos: cursor };
    const lines = text.split('\n');
    return {
      lines,
      get cursor() {
        return cursorState.pos;
      },
      set cursor(newPos: [number, number]) {
        cursorState.pos = newPos;
      },
      text,
      move: vi.fn(),
      del: vi.fn(),
      moveToOffset: vi.fn(),
      insert: vi.fn(),
      newline: vi.fn(),
      replaceRangeByOffset: vi.fn(),
      replaceRange: vi.fn(),
      handleInput: vi.fn(),
      setText: vi.fn(),
      undo: vi.fn(),
      redo: vi.fn(),
      vimDeleteWordForward: vi.fn(),
      vimDeleteWordBackward: vi.fn(),
      vimDeleteWordEnd: vi.fn(),
      vimChangeWordForward: vi.fn(),
      vimChangeWordBackward: vi.fn(),
      vimChangeWordEnd: vi.fn(),
      vimDeleteLine: vi.fn(),
      vimChangeLine: vi.fn(),
      vimDeleteToEndOfLine: vi.fn(),
      vimChangeToEndOfLine: vi.fn(),
      vimChangeMovement: vi.fn(),
      vimDeleteMovement: vi.fn(),
      vimMoveLeft: vi.fn(),
      vimMoveRight: vi.fn(),
      vimMoveUp: vi.fn(),
      vimMoveDown: vi.fn(),
      vimMoveWordForward: vi.fn(),
      vimMoveWordBackward: vi.fn(),
      vimMoveWordEnd: vi.fn(),
      vimDeleteChar: vi.fn(),
      vimInsertAtCursor: vi.fn(),
      vimAppendAtCursor: vi.fn(),
      vimOpenLineBelow: vi.fn(),
      vimOpenLineAbove: vi.fn(),
      vimAppendAtLineEnd: vi.fn(),
      vimInsertAtLineStart: vi.fn(),
      vimMoveToLineStart: vi.fn(),
      vimMoveToLineEnd: vi.fn(),
      vimMoveToFirstNonWhitespace: vi.fn(),
      vimMoveToFirstLine: vi.fn(),
      vimMoveToLastLine: vi.fn(),
      vimMoveToLine: vi.fn(),
      vimEscapeInsertMode: vi.fn(),
    };
  };

  const renderVimHook = (buffer?: Partial<TextBuffer>) =>
    renderHook(() =>
      useVim((buffer || mockBuffer) as TextBuffer, mockHandleFinalSubmit),
    );

  beforeEach(() => {
    vi.clearAllMocks();
    mockHandleFinalSubmit = vi.fn();
    mockBuffer = createMockBuffer();
    mockVimContext.vimEnabled = true;
    mockVimContext.vimMode = 'NORMAL';
  });

  describe('Ctrl+X passthrough', () => {
    const ctrlXShapes: Array<{ name: string; key: Key }> = [
      { name: 'name-only', key: { ...makeKey('x', 'x'), ctrl: true } },
      { name: 'sequence-only', key: { ...makeKey('\x18', ''), ctrl: true } },
    ];

    it.each(ctrlXShapes)(
      'lets Ctrl+X through in INSERT mode ($name)',
      ({ key }) => {
        const { result } = renderVimHook();
        act(() => {
          result.current.handleInput(makeKey('i', 'i'));
        });

        let handled = true;
        act(() => {
          handled = result.current.handleInput(key);
        });

        expect(handled).toBe(false);
        expect(mockBuffer.handleInput).not.toHaveBeenCalled();
      },
    );

    it.each(ctrlXShapes)(
      'lets Ctrl+X through in NORMAL mode ($name)',
      ({ key }) => {
        const { result } = renderVimHook();

        let handled = true;
        act(() => {
          handled = result.current.handleInput(key);
        });

        expect(handled).toBe(false);
        expect(mockBuffer.handleInput).not.toHaveBeenCalled();
      },
    );

    it('clears a pending operator before handing Ctrl+X to the editor', () => {
      const { result } = renderVimHook();
      act(() => {
        result.current.handleInput(makeKey('d'));
      });

      let handled = true;
      act(() => {
        handled = result.current.handleInput({
          ...makeKey('\x18', ''),
          ctrl: true,
        });
      });
      expect(handled).toBe(false);

      act(() => {
        result.current.handleInput(makeKey('w'));
      });
      expect(mockBuffer.vimDeleteWordForward).not.toHaveBeenCalled();
      expect(mockBuffer.vimMoveWordForward).toHaveBeenCalledWith(1);
    });

    it('clears a count before handing Ctrl+X to the editor', () => {
      const { result } = renderVimHook();
      act(() => {
        result.current.handleInput(makeKey('3'));
      });

      let handled = true;
      act(() => {
        handled = result.current.handleInput({
          ...makeKey('\x18', ''),
          ctrl: true,
        });
      });
      expect(handled).toBe(false);

      act(() => {
        result.current.handleInput(makeKey('x'));
      });
      expect(mockBuffer.vimDeleteChar).toHaveBeenCalledWith(1);
    });
  });

  it.each(['NORMAL', 'INSERT'] as const)(
    'clamps the real buffer cursor after an external edit in %s mode',
    async (mode) => {
      mockVimContext.vimMode = mode;
      mockEditTextInExternalEditor.mockReturnValue('world');
      const { result } = renderHook(() => {
        const buffer = useTextBuffer({
          initialText: 'hello',
          initialCursorOffset: 0,
          viewport: { width: 80, height: 12 },
          isValidPath: () => false,
        });
        const vim = useVim(buffer, vi.fn());
        return { buffer, vim };
      });

      await act(async () => {
        await result.current.buffer.openInExternalEditor({ vimMode: mode });
      });

      expect(result.current.buffer.text).toBe('world');
      expect(result.current.buffer.cursor).toEqual([
        0,
        mode === 'NORMAL' ? 4 : 5,
      ]);
      if (mode === 'NORMAL') {
        act(() => {
          result.current.vim.handleInput(makeKey('x'));
        });
        expect(result.current.buffer.text).toBe('worl');
      }
    },
  );
});
