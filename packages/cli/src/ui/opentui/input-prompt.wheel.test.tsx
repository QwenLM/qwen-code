/** @jsxImportSource @opentui/react */
// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { render, waitFor } from '@testing-library/react';
import { getCachedStringWidth } from '../utils/textUtils.js';
import { OpenTuiInputPrompt } from './input-prompt.js';

type ScrollEvent = {
  scroll?: { direction?: 'up' | 'down' };
  stopPropagation?: () => void;
};

const mocks = vi.hoisted(() => {
  const state = {
    scrollHandlers: [] as Array<(e: ScrollEvent) => void>,
    inputHandlers: [] as Array<(seq: string) => boolean>,
    keyboardHandlers: [] as Array<(key: Record<string, unknown>) => void>,
    slashCommands: [
      { name: 'help', description: 'Show help', kind: 'built-in' },
      { name: 'model', description: 'Switch model', kind: 'built-in' },
      { name: 'settings', description: 'Open settings', kind: 'built-in' },
    ],
  };

  function createFakeEditor() {
    let text = '';
    const editor = {
      get plainText() {
        return text;
      },
      focus() {},
      blur() {},
      width: 80,
      cursorOffset: 0,
      handleKeyPress: () => false,
      deleteCharBackward: () => false,
      deleteWordBackward: () => false,
      insertText(t: string) {
        text += t;
        editor.cursorOffset = text.length;
      },
      setText(t: string) {
        text = t;
        editor.cursorOffset = text.length;
      },
      setCursor() {},
      setCursorByOffset(offset: number) {
        editor.cursorOffset = offset;
      },
      clear() {
        text = '';
        editor.cursorOffset = 0;
      },
      gotoLineEnd() {
        editor.cursorOffset = text.length;
      },
      replaceText(t: string) {
        text = t;
        editor.cursorOffset = text.length;
      },
      scrollY: 0,
      getSelection: () => null,
      get logicalCursor() {
        return { row: 0, col: text.length };
      },
      visualCursor: { visualRow: 0 },
      editorView: { getTotalVirtualLineCount: () => 1 },
      moveCursorUp() {},
      moveCursorDown() {},
      newLine() {},
    };
    return editor;
  }

  const renderer = {
    widthMethod: 'unicode',
    suspend: vi.fn(),
    resume: vi.fn(),
    addInputHandler(handler: (seq: string) => boolean) {
      state.inputHandlers.push(handler);
    },
    removeInputHandler(handler: (seq: string) => boolean) {
      const idx = state.inputHandlers.indexOf(handler);
      if (idx >= 0) state.inputHandlers.splice(idx, 1);
    },
    keyInput: {
      on() {},
      off() {},
    },
  };

  async function buildJsxRuntime() {
    const React = await import('react');
    const FakeTextarea = React.forwardRef(
      (_props: Record<string, unknown>, ref: React.Ref<unknown>) => {
        const editor = React.useMemo(() => createFakeEditor(), []);
        React.useImperativeHandle(ref, () => editor, [editor]);
        return null;
      },
    );
    FakeTextarea.displayName = 'FakeTextarea';
    const jsx = (
      type: unknown,
      props: {
        children?: unknown;
        key?: React.Key;
        id?: string;
        onMouseScroll?: (e: ScrollEvent) => void;
      } | null,
      key?: React.Key,
    ) => {
      const config = key === undefined ? props : { ...props, key };
      const children = (config?.children ?? null) as React.ReactNode;
      if (type === 'textarea') {
        return React.createElement(FakeTextarea, config);
      }
      if (type === 'box' || type === 'text') {
        if (typeof config?.onMouseScroll === 'function') {
          state.scrollHandlers.push(config.onMouseScroll);
        }
        return React.createElement(
          type === 'box' ? 'div' : 'span',
          {
            ...(key === undefined ? {} : { key }),
            'data-id': config?.id,
          },
          children,
        );
      }
      return React.createElement(
        type as React.ElementType,
        config as Record<string, unknown>,
        children,
      );
    };
    return { jsx, jsxs: jsx, jsxDEV: jsx, Fragment: React.Fragment };
  }

  return { state, renderer, buildJsxRuntime };
});

vi.mock('@opentui/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@opentui/core')>();
  return {
    ...actual,
    resolveRenderLib: () => ({
      encodeUnicode: (text: string) => ({
        data: [{ width: getCachedStringWidth(text) }],
      }),
      freeUnicode: vi.fn(),
    }),
  };
});
vi.mock('@opentui/react', () => ({
  useRenderer: () => mocks.renderer,
  useKeyboard: (handler: (key: Record<string, unknown>) => void) => {
    mocks.state.keyboardHandlers.push(handler);
  },
  useTerminalDimensions: () => ({ width: 100, height: 30 }),
}));
vi.mock('@opentui/react/jsx-runtime', () => mocks.buildJsxRuntime());
vi.mock('@opentui/react/jsx-dev-runtime', () => mocks.buildJsxRuntime());
vi.mock('./theme.js', () => ({
  C: new Proxy({}, { get: () => '#ffffff' }),
}));
vi.mock('./slash-dispatch.js', () => ({
  loadInteractiveCommands: async () => mocks.state.slashCommands,
}));
vi.mock('@qwen-code/qwen-code-core/qwen/subscription-session.js', () => ({
  QwenSubscriptionSession: class {
    isSignedIn = () => false;
    onChange = () => () => {};
  },
}));
vi.mock('../hooks/use-voice-input.js', () => ({
  useVoiceInput: () => ({
    status: 'idle',
    interimText: '',
    audioLevel: 0,
    handleKeypress: () => false,
    cancel: () => {},
  }),
}));

describe('OpenTuiInputPrompt dropdown mouse wheel scrolling', () => {
  beforeEach(() => {
    mocks.state.scrollHandlers.length = 0;
    mocks.state.inputHandlers.length = 0;
    mocks.state.keyboardHandlers.length = 0;
  });

  it('scrolls slash suggestions with mouse wheel and stops propagation to the transcript', async () => {
    const fakeConfig = {
      getTargetDir: () => process.cwd(),
      getProjectRoot: () => process.cwd(),
      getEnableRecursiveFileSearch: () => false,
    } as never;
    const { container } = render(
      <OpenTuiInputPrompt
        onSubmit={() => true}
        userMessages={[]}
        config={fakeConfig}
      />,
    );

    // Wait for async loadInteractiveCommands to resolve, then type `/`.
    await act(async () => {});
    act(() => {
      const handler = mocks.state.keyboardHandlers.at(-1);
      handler?.({
        name: '/',
        sequence: '/',
        ctrl: false,
        meta: false,
        shift: false,
        option: false,
        super: false,
        hyper: false,
        eventType: 'press',
        preventDefault: () => {},
        stopPropagation: () => {},
      });
    });

    await waitFor(() => {
      expect(
        container.querySelector('[data-id="screen-reader-selected-suggestion"]')
          ?.textContent,
      ).toContain('help');
    });

    const onScroll = mocks.state.scrollHandlers.at(-1);
    expect(onScroll).toBeTypeOf('function');

    const stopPropagation = vi.fn();
    // Scrolling up at the very top clamps at the first item (no wrap-around).
    act(() => {
      onScroll?.({ scroll: { direction: 'up' }, stopPropagation });
    });
    expect(stopPropagation).toHaveBeenCalledTimes(1);
    expect(
      container.querySelector('[data-id="screen-reader-selected-suggestion"]')
        ?.textContent,
    ).toContain('help');

    act(() => {
      onScroll?.({ scroll: { direction: 'down' }, stopPropagation });
    });
    expect(stopPropagation).toHaveBeenCalledTimes(2);
    expect(
      container.querySelector('[data-id="screen-reader-selected-suggestion"]')
        ?.textContent,
    ).toContain('model');

    // Scroll to the last item and verify further wheel-down clamps at the bottom.
    act(() => {
      onScroll?.({ scroll: { direction: 'down' }, stopPropagation });
      onScroll?.({ scroll: { direction: 'down' }, stopPropagation });
      onScroll?.({ scroll: { direction: 'down' }, stopPropagation });
    });
    expect(
      container.querySelector('[data-id="screen-reader-selected-suggestion"]')
        ?.textContent,
    ).toContain('settings');

    // Scroll back up to top and verify it clamps at `help`.
    act(() => {
      onScroll?.({ scroll: { direction: 'up' }, stopPropagation });
      onScroll?.({ scroll: { direction: 'up' }, stopPropagation });
      onScroll?.({ scroll: { direction: 'up' }, stopPropagation });
    });
    expect(
      container.querySelector('[data-id="screen-reader-selected-suggestion"]')
        ?.textContent,
    ).toContain('help');
  });
});
