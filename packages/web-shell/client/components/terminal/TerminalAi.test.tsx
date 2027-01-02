/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

import { act, useState, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Terminal } from '@xterm/xterm';
import { I18nProvider } from '../../i18n';
import { terminalAi } from '../../i18n/terminal-ai';
import { writeClipboardText } from '../../utils/clipboard';
import { Markdown } from '../messages/Markdown';
import { UserShellMessage } from '../messages/UserShellMessage';
import {
  TerminalTargets,
  TerminalSelection,
  TerminalPreview,
  isSafeTerminalCommand,
  normalizeTerminalCommand,
  resolveTerminalCommand,
  terminalAiComposer,
  useTerminalAi,
} from './TerminalAi';

vi.mock('../../utils/clipboard', () => ({
  writeClipboardText: vi.fn().mockResolvedValue(undefined),
  warnClipboardWriteFailure: vi.fn(),
}));
const editor = {
  insertText: vi.fn(),
  getText: vi.fn(() => 'keep'),
  isShellMode: vi.fn(() => false),
  focus: vi.fn(),
  addTags: vi.fn(),
};
const composer = {
  scope: 'one',
  enabled: true,
  isCurrent: vi.fn(() => true),
  editor: { current: editor },
};
const termFocus = vi.fn();
const term = {
  getSelection: vi.fn(() => 'selected\r\nonly'),
  getSelectionPosition: vi.fn(() => ({ end: { y: 120 } })),
  buffer: { active: { viewportY: 100 } },
  rows: 24,
  onSelectionChange: () => ({ dispose: vi.fn() }),
  clearSelection: vi.fn(),
  focus: termFocus,
} as unknown as Terminal;
let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});
function render(node: ReactNode) {
  act(() => root.render(node));
}
function button(label: string) {
  const target = Array.from(host.querySelectorAll('button')).find(
    (b) => b.textContent === label,
  );
  expect(target).toBeDefined();
  return target!;
}

it('copies the selection and appends quoted lines without replacing the draft', async () => {
  render(
    <I18nProvider language="en">
      <TerminalSelection composer={composer} term={term} />
    </I18nProvider>,
  );
  expect(host.textContent).toContain('secrets');
  expect(host.querySelector('section')?.classList.contains('absolute')).toBe(
    true,
  );
  expect(host.querySelector('section')?.classList.contains('top-2')).toBe(true);
  await act(async () => button('Copy').click());
  expect(writeClipboardText).toHaveBeenCalledWith('selected\r\nonly');
  act(() => button('Add to chat').click());
  expect(editor.insertText).toHaveBeenCalledWith('\n> selected\n> only\n', {
    position: 'end',
    suppressSessionSuggestion: true,
  });
  expect(term.clearSelection).toHaveBeenCalledOnce();
});
it('escapes @ mentions in selected terminal output before insertion', () => {
  vi.mocked(term.getSelection).mockReturnValueOnce(
    'see @.env and @src/index.ts',
  );
  render(
    <I18nProvider language="en">
      <TerminalSelection composer={composer} term={term} />
    </I18nProvider>,
  );
  act(() => button('Add to chat').click());
  expect(editor.insertText).toHaveBeenCalledWith(
    '\n> see \\u0040.env and \\u0040src/index.ts\n',
    { position: 'end', suppressSessionSuggestion: true },
  );
});
it('preserves joiners when escaping mentions in selected output', () => {
  vi.mocked(term.getSelection).mockReturnValueOnce('family 👨‍👩‍👧\u200c @.env');
  render(
    <I18nProvider language="en">
      <TerminalSelection composer={composer} term={term} />
    </I18nProvider>,
  );
  act(() => button('Add to chat').click());
  expect(editor.insertText).toHaveBeenCalledWith(
    '\n> family 👨‍👩‍👧\u200c \\u0040.env\n',
    { position: 'end', suppressSessionSuggestion: true },
  );
});
it('limits analysis and avoids splitting a surrogate pair', () => {
  vi.mocked(term.getSelection).mockReturnValueOnce(
    'a'.repeat(4095) + '🧪secret',
  );
  render(<TerminalSelection composer={composer} term={term} />);
  expect(host.textContent).toContain('4096');
  act(() => button('Ask AI').click());
  expect(editor.insertText).toHaveBeenCalledWith(
    '\nAnalyze this terminal output:\n> ' + 'a'.repeat(4095) + '\n',
    { position: 'end', suppressSessionSuggestion: true },
  );
});
it('does not mutate command drafts or a replaced owner', () => {
  render(<TerminalSelection composer={composer} term={term} />);
  editor.getText.mockReturnValueOnce('！ls');
  act(() => button('Ask AI').click());
  expect(host.querySelector('[role="alert"]')?.textContent).toContain('/');
  expect(host.querySelector('[role="alert"]')?.textContent).toContain('!');
  expect(host.querySelector('[role="alert"]')?.textContent).toContain('！');
  composer.isCurrent.mockReturnValueOnce(false);
  act(() => button('Add to chat').click());
  expect(host.querySelector('[role="alert"]')?.textContent).toContain(
    'not available',
  );
  expect(editor.insertText).not.toHaveBeenCalled();
});
it('reports shell-mode drafts and unavailable composers separately from prefix drafts', () => {
  vi.mocked(editor.isShellMode).mockReturnValueOnce(true);
  render(<TerminalSelection composer={composer} term={term} />);
  act(() => button('Add to chat').click());
  expect(host.querySelector('[role="alert"]')?.textContent).toContain(
    'message draft',
  );
  composer.enabled = false;
  try {
    act(() => button('Add to chat').click());
    expect(host.querySelector('[role="alert"]')?.textContent).toContain(
      'not available',
    );
  } finally {
    composer.enabled = true;
  }
  expect(editor.insertText).not.toHaveBeenCalled();
});
it('shows the full excerpt in an LTR scrollable preview', () => {
  const longSelection = `first line\n${'x'.repeat(300)}\ntail marker`;
  vi.mocked(term.getSelection).mockReturnValueOnce(longSelection);
  render(<TerminalSelection composer={composer} term={term} />);
  const pre = host.querySelector('pre');
  expect(pre?.getAttribute('dir')).toBe('ltr');
  expect(pre?.textContent).toContain('tail marker');
  expect(pre?.textContent?.length).toBeGreaterThan(300);
  expect(pre?.classList.contains('whitespace-pre-wrap')).toBe(true);
});
it('dismisses the selection actions with Escape and restores terminal focus', () => {
  render(
    <I18nProvider language="en">
      <TerminalSelection composer={composer} term={term} />
    </I18nProvider>,
  );
  const copy = button('Copy');
  copy.focus();
  act(() => {
    copy.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
    );
  });
  expect(term.clearSelection).toHaveBeenCalled();
  expect(termFocus).toHaveBeenCalled();
  expect(host.querySelector('section')).toBeNull();
});
it('ignores composing Escape on the selection actions', () => {
  render(<TerminalSelection composer={composer} term={term} />);
  const section = host.querySelector('section')!;
  const webkit = new KeyboardEvent('keydown', {
    key: 'Escape',
    bubbles: true,
  });
  Object.defineProperty(webkit, 'keyCode', { get: () => 229 });
  act(() => {
    section.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'Escape',
        bubbles: true,
        isComposing: true,
      }),
    );
    section.dispatchEvent(webkit);
  });
  expect(term.clearSelection).not.toHaveBeenCalled();
  expect(host.querySelector('section')).not.toBeNull();
});
it('keeps terminal keystrokes with xterm and uses Tab to reach a visible selection action', () => {
  const element = document.createElement('div');
  const textarea = document.createElement('textarea');
  const terminalKey = vi.fn<(event: KeyboardEvent) => void>();
  textarea.addEventListener('keydown', terminalKey, true);
  element.append(textarea);
  host.before(element);
  try {
    const terminal = { ...term, element, textarea } as Terminal;
    textarea.focus();
    render(
      <I18nProvider language="en">
        <TerminalSelection composer={composer} term={terminal} />
      </I18nProvider>,
    );
    expect(document.activeElement).toBe(textarea);

    const keydown = (key: string, modifiers: KeyboardEventInit = {}) =>
      textarea.dispatchEvent(
        new KeyboardEvent('keydown', {
          key,
          bubbles: true,
          cancelable: true,
          ...modifiers,
        }),
      );
    keydown('ArrowUp');
    keydown('Backspace');
    keydown('Enter');
    keydown('c', { ctrlKey: true });
    keydown('Tab', { shiftKey: true });
    keydown('Tab', { isComposing: true });
    expect(terminalKey.mock.calls.map(([event]) => event.key)).toEqual([
      'ArrowUp',
      'Backspace',
      'Enter',
      'c',
      'Tab',
      'Tab',
    ]);
    expect(keydown('Tab')).toBe(false);
    expect(terminalKey).toHaveBeenCalledTimes(6);
    expect(document.activeElement).toBe(button('Copy'));

    vi.mocked(term.getSelection).mockReturnValueOnce('');
    render(
      <I18nProvider language="en">
        <TerminalSelection composer={composer} term={{ ...terminal }} />
      </I18nProvider>,
    );
    textarea.focus();
    expect(keydown('Tab')).toBe(true);
    expect(terminalKey).toHaveBeenCalledTimes(7);
    expect(document.activeElement).toBe(textarea);
  } finally {
    element.remove();
  }
});
it('routes shell keys from a focused selection action through xterm keyboard events', () => {
  const element = document.createElement('div');
  const textarea = document.createElement('textarea');
  const events: KeyboardEvent[] = [];
  const presses: KeyboardEvent[] = [];
  const terminalKey = vi.fn((event: KeyboardEvent) => {
    events.push(event);
    if (event.key !== 'A' && event.key !== '{') event.preventDefault();
  });
  textarea.addEventListener('keydown', terminalKey, true);
  textarea.addEventListener('keypress', (event) => presses.push(event), true);
  element.append(textarea);
  host.before(element);
  try {
    const terminal = {
      ...term,
      element,
      textarea,
      hasSelection: () => true,
    } as unknown as Terminal;
    termFocus.mockClear();
    render(
      <I18nProvider language="en">
        <TerminalSelection composer={composer} term={terminal} />
      </I18nProvider>,
    );
    const copy = button('Copy');
    copy.focus();
    const dispatch = (key: string, init: KeyboardEventInit = {}) => {
      const event = new KeyboardEvent('keydown', {
        key,
        bubbles: true,
        cancelable: true,
        ...init,
      });
      act(() => copy.dispatchEvent(event));
      return event;
    };
    for (const [key, init] of [
      ['ArrowUp', {}],
      ['Backspace', {}],
      ['c', { ctrlKey: true, code: 'KeyC' }],
      ['с', { ctrlKey: true, code: 'KeyC' }],
      ['u', { ctrlKey: true, code: 'KeyU' }],
      [' ', { ctrlKey: true, code: 'Space' }],
      ['\\', { ctrlKey: true, code: 'Backslash' }],
      ['F5', {}],
      ['A', { shiftKey: true, code: 'KeyA' }],
      ['{', { ctrlKey: true, altKey: true, code: 'Digit7' }],
    ] as const) {
      expect(dispatch(key, init).defaultPrevented).toBe(true);
    }
    expect(
      events.map((event) => [
        event.key,
        (event as KeyboardEvent & { keyCode: number }).keyCode,
        event.ctrlKey,
      ]),
    ).toEqual([
      ['ArrowUp', 38, false],
      ['Backspace', 8, false],
      ['c', 67, true],
      ['с', 67, true],
      ['u', 85, true],
      [' ', 32, true],
      ['\\', 220, true],
      ['F5', 116, false],
      ['A', 0, false],
      ['{', 0, true],
    ]);
    expect(
      presses.map((event) => [
        event.key,
        event.charCode,
        (event as KeyboardEvent & { keyCode: number }).keyCode,
      ]),
    ).toEqual([
      ['A', 65, 0],
      ['{', 123, 0],
    ]);
    expect(events.every((event) => event.target === textarea)).toBe(true);
    expect(termFocus).toHaveBeenCalled();
    events.length = 0;
    presses.length = 0;
    const space = dispatch(' ');
    expect(space.defaultPrevented).toBe(false);
    const enter = dispatch('Enter');
    expect(enter.defaultPrevented).toBe(false);
    expect(events).toHaveLength(0);
    const ctrlShiftR = dispatch('R', {
      ctrlKey: true,
      shiftKey: true,
      code: 'KeyR',
    });
    expect(ctrlShiftR.defaultPrevented).toBe(false);
    const ctrlShiftBracket = dispatch('{', {
      ctrlKey: true,
      shiftKey: true,
      code: 'BracketLeft',
    });
    expect(ctrlShiftBracket.defaultPrevented).toBe(false);
    expect(events).toHaveLength(0);

    events.length = 0;
    presses.length = 0;
    const altGraph = new KeyboardEvent('keydown', {
      key: '{',
      code: 'Digit7',
      ctrlKey: true,
      altKey: true,
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(altGraph, 'keyCode', { get: () => 55 });
    Object.defineProperty(altGraph, 'getModifierState', {
      value: (key: string) => key === 'AltGraph',
    });
    act(() => copy.dispatchEvent(altGraph));
    expect(events).toHaveLength(1);
    expect(events[0]!.key).toBe('{');
    expect((events[0] as KeyboardEvent & { keyCode: number }).keyCode).toBe(55);
    expect(events[0]!.altKey).toBe(false);
    expect(events[0]!.ctrlKey).toBe(false);
    expect(events[0]!.getModifierState('AltGraph')).toBe(true);
    expect(presses).toHaveLength(1);
    expect(presses[0]!.charCode).toBe(123);

    events.length = 0;
    presses.length = 0;
    const ctrlAlt = new KeyboardEvent('keydown', {
      key: 'k',
      code: 'KeyK',
      ctrlKey: true,
      altKey: true,
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(ctrlAlt, 'keyCode', { get: () => 75 });
    act(() => copy.dispatchEvent(ctrlAlt));
    expect(events).toHaveLength(1);
    expect(events[0]!.key).toBe('k');
    expect((events[0] as KeyboardEvent & { keyCode: number }).keyCode).toBe(75);
    expect(events[0]!.ctrlKey).toBe(true);
    expect(events[0]!.altKey).toBe(true);
    expect(events[0]!.getModifierState('AltGraph')).toBe(false);

    events.length = 0;
    presses.length = 0;
    const excerpt = host.querySelector('pre')!;
    expect(excerpt.getAttribute('tabindex')).toBe('0');
    const scroll = new KeyboardEvent('keydown', {
      key: 'PageDown',
      bubbles: true,
      cancelable: true,
    });
    act(() => excerpt.dispatchEvent(scroll));
    expect(scroll.defaultPrevented).toBe(false);
    expect(events).toHaveLength(0);
    expect(presses).toHaveLength(0);
    excerpt.focus();
    for (const key of ['Enter', ' ', 'x']) {
      const typed = new KeyboardEvent('keydown', {
        key,
        bubbles: true,
        cancelable: true,
      });
      act(() => excerpt.dispatchEvent(typed));
      expect(typed.defaultPrevented).toBe(false);
      expect(events).toHaveLength(0);
      expect(presses).toHaveLength(0);
      expect(document.activeElement).toBe(excerpt);
    }
  } finally {
    element.remove();
  }
});
it('keeps overlay focus when clicking non-interactive content', () => {
  render(
    <I18nProvider language="en">
      <TerminalSelection composer={composer} term={term} />
      <TerminalPreview
        bridge={{ composer, cwd: '/a', command: 'ls', dismiss: vi.fn() }}
        term={term}
        fill={vi.fn()}
      />
    </I18nProvider>,
  );
  const copy = button('Copy');
  copy.focus();
  const prePress = new MouseEvent('mousedown', {
    bubbles: true,
    cancelable: true,
  });
  act(() => host.querySelector('pre')!.dispatchEvent(prePress));
  expect(prePress.defaultPrevented).toBe(false);
  const buttonPress = new MouseEvent('mousedown', {
    bubbles: true,
    cancelable: true,
  });
  act(() => copy.dispatchEvent(buttonPress));
  expect(buttonPress.defaultPrevented).toBe(false);
  const preview = host.querySelectorAll('section')[1]!;
  const previewPress = new MouseEvent('mousedown', {
    bubbles: true,
    cancelable: true,
  });
  act(() => preview.dispatchEvent(previewPress));
  expect(previewPress.defaultPrevented).toBe(true);
  const textarea = preview.querySelector('textarea')!;
  expect(textarea.getAttribute('autocapitalize')).toBe('off');
  expect(textarea.getAttribute('autocorrect')).toBe('off');
  expect(textarea.getAttribute('spellcheck')).toBe('false');
  const textareaPress = new MouseEvent('mousedown', {
    bubbles: true,
    cancelable: true,
  });
  act(() => textarea.dispatchEvent(textareaPress));
  expect(textareaPress.defaultPrevented).toBe(false);
});
it('lets Tab bubble from selection actions and the staged preview', () => {
  const parentTab = vi.fn();
  render(
    <I18nProvider language="en">
      <div
        onKeyDown={(event) => {
          if (event.key === 'Tab') parentTab();
        }}
      >
        <TerminalSelection composer={composer} term={term} />
        <TerminalPreview
          bridge={{ composer, cwd: '/a', command: 'ls', dismiss: vi.fn() }}
          term={term}
          fill={vi.fn()}
        />
      </div>
    </I18nProvider>,
  );
  const copy = button('Copy');
  const copyTab = new KeyboardEvent('keydown', {
    key: 'Tab',
    bubbles: true,
    cancelable: true,
  });
  act(() => copy.dispatchEvent(copyTab));
  const previewTab = new KeyboardEvent('keydown', {
    key: 'Tab',
    shiftKey: true,
    bubbles: true,
    cancelable: true,
  });
  act(() => host.querySelector('textarea')!.dispatchEvent(previewTab));
  expect(parentTab).toHaveBeenCalledTimes(2);
  expect(copyTab.defaultPrevented).toBe(false);
  expect(previewTab.defaultPrevented).toBe(false);
});
it('clears copied feedback when the selection changes', async () => {
  let notify: (() => void) | undefined;
  let selected = 'first';
  const liveTerm = {
    getSelection: vi.fn(() => selected),
    hasSelection: () => true,
    getSelectionPosition: () => ({ end: { y: 1 } }),
    buffer: { active: { viewportY: 0 } },
    rows: 24,
    onSelectionChange: vi.fn((listener: () => void) => {
      notify = listener;
      return { dispose: vi.fn() };
    }),
    clearSelection: vi.fn(),
    focus: vi.fn(),
  } as unknown as Terminal;
  render(
    <I18nProvider language="en">
      <TerminalSelection composer={composer} term={liveTerm} />
    </I18nProvider>,
  );
  await act(async () => button('Copy').click());
  expect(host.querySelector('section button')?.textContent).toBe('Copied!');
  selected = 'second';
  act(() => notify?.());
  expect(host.querySelector('section button')?.textContent).toBe('Copy');
  selected = 'first';
  act(() => notify?.());
  expect(host.querySelector('section button')?.textContent).toBe('Copy');
});
it('scrolls long selection excerpts inside the overlay actions', () => {
  vi.mocked(term.getSelection).mockReturnValueOnce('line\n'.repeat(100));
  render(
    <I18nProvider language="en">
      <TerminalSelection composer={composer} term={term} />
    </I18nProvider>,
  );
  const section = host.querySelector('section')!;
  expect(section.classList.contains('overflow-auto')).toBe(true);
  const pre = host.querySelector('pre')!;
  expect(pre.style.overflow).toBe('auto');
  expect(pre.style.minHeight).toBe('0px');
  expect(pre.style.flex).toBe('1 1 auto');
});
it('places the selection actions at the bottom when the selection ends in the upper half', () => {
  vi.mocked(term.getSelectionPosition).mockReturnValueOnce({
    end: { y: 105 },
  } as never);
  render(<TerminalSelection composer={composer} term={term} />);
  const section = host.querySelector('section')!;
  expect(section.style.bottom).toBe('calc(var(--spacing) * 2)');
  expect(section.classList.contains('top-2')).toBe(false);
});
it('tracks selection changes and resets xterm coordinates after a native clear', () => {
  let notify: (() => void) | undefined;
  let selected = '';
  let hasSelection = false;
  const liveFocus = vi.fn();
  const resetSelection = vi.fn(() => notify?.());
  const liveTerm = {
    getSelection: vi.fn(() => selected),
    hasSelection: () => hasSelection,
    getSelectionPosition: () => ({ end: { y: 1 } }),
    buffer: { active: { viewportY: 0 } },
    rows: 24,
    onSelectionChange: vi.fn((listener: () => void) => {
      notify = listener;
      return { dispose: vi.fn() };
    }),
    clearSelection: vi.fn(),
    select: resetSelection,
    focus: liveFocus,
  } as unknown as Terminal;
  render(
    <I18nProvider language="en">
      <TerminalSelection composer={composer} term={liveTerm} />
    </I18nProvider>,
  );
  expect(host.querySelector('section')).toBeNull();
  hasSelection = true;
  selected = 'ls -la';
  act(() => notify?.());
  expect(host.querySelector('section')?.textContent).toContain('ls -la');
  button('Copy').focus();
  hasSelection = false;
  selected = '';
  act(() => notify?.());
  expect(host.querySelector('section')).toBeNull();
  expect(liveFocus).toHaveBeenCalled();
  expect(resetSelection).toHaveBeenCalledExactlyOnceWith(0, 0, 0);

  hasSelection = true;
  selected = 'ls -la';
  act(() => notify?.());
  expect(host.querySelector('section')?.textContent).toContain('ls -la');
  selected = '';
  act(() => notify?.());
  expect(host.querySelector('section')).toBeNull();
  expect(resetSelection).toHaveBeenCalledTimes(1);
});
it('restores editor focus when a docked reveal ignores its callback', () => {
  const reveal = vi.fn();
  const frame = vi.fn((callback: FrameRequestCallback) => {
    callback(0);
    return 1;
  });
  vi.stubGlobal('requestAnimationFrame', frame);
  render(<TerminalSelection composer={{ ...composer, reveal }} term={term} />);
  act(() => button('Add to chat').click());
  expect(reveal).toHaveBeenCalledWith(expect.any(Function));
  expect(editor.focus).toHaveBeenCalledOnce();
});
it('focuses the staged preview and dismisses it with Escape', () => {
  const dismiss = vi.fn();
  const bridge = { composer, cwd: '/a', command: 'ls', dismiss };
  render(<TerminalPreview bridge={bridge} term={term} fill={vi.fn()} />);
  const section = host.querySelector('section')!;
  expect(section.classList.contains('absolute')).toBe(true);
  expect(section.style.bottom).toBe('calc(var(--spacing) * 2)');
  expect(section.style.maxHeight).toBe('45%');
  const textarea = host.querySelector('textarea');
  expect(document.activeElement).toBe(textarea);
  act(() => {
    textarea!.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
    );
  });
  expect(dismiss).toHaveBeenCalledOnce();
  expect(termFocus).toHaveBeenCalled();
});
it('ignores composing Escape in the staged preview', () => {
  const dismiss = vi.fn();
  render(
    <TerminalPreview
      bridge={{ composer, cwd: '/a', command: 'ls', dismiss }}
      term={term}
      fill={vi.fn()}
    />,
  );
  const composing = new KeyboardEvent('keydown', {
    key: 'Escape',
    bubbles: true,
    isComposing: true,
  });
  const webkit = new KeyboardEvent('keydown', {
    key: 'Escape',
    bubbles: true,
  });
  Object.defineProperty(webkit, 'keyCode', { get: () => 229 });
  act(() => {
    host.querySelector('textarea')!.dispatchEvent(composing);
    host.querySelector('textarea')!.dispatchEvent(webkit);
  });
  expect(dismiss).not.toHaveBeenCalled();
});
it('fills the edited preview text and re-runs the safe gate', () => {
  const fill = vi.fn(() => true);
  const dismiss = vi.fn();
  const editCommand = vi.fn();
  render(
    <TerminalPreview
      bridge={{
        composer,
        cwd: '/a',
        command: 'echo test',
        dismiss,
        editCommand,
      }}
      term={term}
      fill={fill}
    />,
  );
  const textarea = host.querySelector('textarea')!;
  const setValue = (value: string) => {
    Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      'value',
    )!.set!.call(textarea, value);
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
  };
  act(() => setValue('echo edited'));
  expect(editCommand).toHaveBeenCalledWith('echo edited');
  expect(textarea.value).toBe('echo edited');
  act(() => button('Fill without Enter').click());
  expect(fill).toHaveBeenCalledWith('echo edited');
  expect(dismiss).toHaveBeenCalledOnce();
  act(() => setValue('a\nb'));
  expect(button('Fill without Enter').disabled).toBe(true);
});
it('restores terminal focus on dismiss before the terminal connects', () => {
  const dismiss = vi.fn();
  const focusTerminal = vi.fn();
  const bridge = { composer, cwd: '/a', command: 'ls', dismiss };
  render(
    <TerminalPreview
      bridge={bridge}
      term={null}
      fill={vi.fn()}
      focusTerminal={focusTerminal}
    />,
  );
  act(() => {
    host
      .querySelector('textarea')!
      .dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      );
  });
  expect(dismiss).toHaveBeenCalledOnce();
  expect(focusTerminal).toHaveBeenCalledOnce();
});
it.each([
  'a\nb',
  'a\rb',
  '\x1b[31m',
  'a\tb',
  '\x00',
  '\x7f',
  '\u0085',
  '\u2028',
  '\u2029',
  '\u202e',
  ' ',
])('blocks unsafe input %j', (command) => {
  const fill = vi.fn();
  render(
    <TerminalPreview
      bridge={{ composer, cwd: '/a', command, dismiss: vi.fn() }}
      term={term}
      fill={fill}
    />,
  );
  expect(button('Fill without Enter').disabled).toBe(true);
  button('Fill without Enter').click();
  expect(fill).not.toHaveBeenCalled();
});
it('requires explicit fill on a live, current target even after reconnect', () => {
  const fill = vi.fn(() => true);
  const bridge = {
    composer,
    cwd: '/a',
    command: 'echo test',
    dismiss: vi.fn(),
  };
  render(<TerminalPreview bridge={bridge} term={null} fill={fill} />);
  button('Fill without Enter').click();
  render(<TerminalPreview bridge={bridge} term={term} fill={fill} />);
  expect(fill).not.toHaveBeenCalled();
  composer.isCurrent.mockReturnValueOnce(false);
  button('Fill without Enter').click();
  expect(fill).not.toHaveBeenCalled();
  button('Fill without Enter').click();
  expect(fill).toHaveBeenCalledWith('echo test');
  expect(bridge.dismiss).toHaveBeenCalledOnce();
});
it('fills a staged command while the chat composer is temporarily unavailable', () => {
  const fill = vi.fn(() => true);
  const dismiss = vi.fn();
  render(
    <TerminalPreview
      bridge={{
        composer: { ...composer, enabled: false },
        cwd: '/a',
        command: 'echo test',
        dismiss,
      }}
      term={term}
      fill={fill}
    />,
  );
  button('Fill without Enter').click();
  expect(fill).toHaveBeenCalledWith('echo test');
  expect(dismiss).toHaveBeenCalledOnce();
});
it('keeps terminal AI copy complete and non-empty for every locale', () => {
  expect(terminalAi.en['terminal.ai.clip']).toContain('UTF-16');
  const keys = Object.keys(terminalAi.en).sort();
  for (const [language, messages] of Object.entries(terminalAi)) {
    expect({ language, keys: Object.keys(messages).sort() }).toEqual({
      language,
      keys,
    });
    expect({
      language,
      empty: Object.entries(messages).filter(
        ([, value]) => value.trim().length === 0,
      ),
    }).toEqual({ language, empty: [] });
  }
});
it('hands focus from the target menu to the staged preview', async () => {
  function Harness() {
    const [current, setCurrent] = useState('one');
    const bridge = useTerminalAi(
      composer,
      '/a',
      [
        {
          id: 'one',
          kind: 'terminal',
          title: 'One',
          workspaceCwd: '/a',
        },
      ],
      current,
      () => 'new',
      setCurrent,
    );
    return (
      <I18nProvider language="en">
        <TerminalTargets.Provider value={bridge.menu}>
          <Markdown content={'```bash\necho hi\n```'} />
        </TerminalTargets.Provider>
        {bridge.panel?.command ? (
          <TerminalPreview
            bridge={bridge.panel}
            term={null}
            fill={() => false}
          />
        ) : null}
      </I18nProvider>
    );
  }
  render(<Harness />);
  const trigger = button('To terminal');
  act(() => {
    trigger.focus();
    trigger.dispatchEvent(
      new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
    );
    trigger.dispatchEvent(new MouseEvent('pointerup', { bubbles: true }));
    trigger.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
  const item = [
    ...document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
  ].find((candidate) => candidate.textContent?.includes('One'));
  expect(item).toBeDefined();
  act(() => {
    item!.focus();
    item!.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
    );
  });
  expect(host.querySelector('textarea')).not.toBeNull();
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(document.activeElement?.tagName).toBe('TEXTAREA');
});
it('reclaims preview focus from a closing dropdown menu', () => {
  let frame: FrameRequestCallback | undefined;
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    frame = callback;
    return 1;
  });
  vi.stubGlobal('cancelAnimationFrame', vi.fn());
  const menuContent = document.createElement('div');
  menuContent.dataset.slot = 'dropdown-menu-content';
  menuContent.dataset.state = 'closed';
  menuContent.tabIndex = -1;
  document.body.append(menuContent);
  try {
    render(
      <TerminalPreview
        bridge={{ composer, cwd: '/a', command: 'ls', dismiss: vi.fn() }}
        term={null}
        fill={vi.fn()}
      />,
    );
    const textarea = host.querySelector('textarea')!;
    expect(document.activeElement).toBe(textarea);
    act(() => menuContent.focus());
    expect(frame).toBeDefined();
    act(() => frame!(0));
    expect(document.activeElement).toBe(textarea);
  } finally {
    menuContent.remove();
  }
});
it('does not reclaim preview focus from an open dropdown menu', () => {
  let frame: FrameRequestCallback | undefined;
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    frame = callback;
    return 1;
  });
  vi.stubGlobal('cancelAnimationFrame', vi.fn());
  const menuContent = document.createElement('div');
  menuContent.dataset.slot = 'dropdown-menu-content';
  menuContent.dataset.state = 'open';
  menuContent.tabIndex = -1;
  document.body.append(menuContent);
  try {
    render(
      <TerminalPreview
        bridge={{ composer, cwd: '/a', command: 'ls', dismiss: vi.fn() }}
        term={null}
        fill={vi.fn()}
      />,
    );
    act(() => menuContent.focus());
    expect(frame).toBeUndefined();
    expect(document.activeElement).toBe(menuContent);
  } finally {
    menuContent.remove();
  }
});
it('hides the terminal trigger for a multi-line shell fence', () => {
  render(
    <TerminalTargets.Provider value={{ tabs: [], stage: vi.fn() }}>
      <I18nProvider language="en">
        <Markdown
          content={'```bash\n$ npm ci\nnpm test\n```\n\n```sh\necho ok\n```'}
        />
      </I18nProvider>
    </TerminalTargets.Provider>,
  );
  expect(host.textContent?.match(/To terminal/g)).toHaveLength(1);
});
function stageFirstFence(content: string) {
  const stage = vi.fn();
  render(
    <TerminalTargets.Provider value={{ tabs: [], stage }}>
      <I18nProvider language="en">
        <Markdown content={content} />
      </I18nProvider>
    </TerminalTargets.Provider>,
  );
  const trigger = button('To terminal');
  act(() => {
    trigger.focus();
    trigger.dispatchEvent(
      new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
    );
    trigger.dispatchEvent(new MouseEvent('pointerup', { bubbles: true }));
    trigger.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
  const item = document.querySelector<HTMLElement>('[role="menuitem"]');
  expect(item).toBeDefined();
  act(() => {
    item!.focus();
    item!.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
    );
  });
  return stage;
}
it('strips a leading shell prompt before staging a fenced command', () => {
  expect(normalizeTerminalCommand('$ npm run build', 'bash')).toBe(
    'npm run build',
  );
  expect(normalizeTerminalCommand('user@host:~$ npm test', 'bash')).toBe(
    'npm test',
  );
  expect(normalizeTerminalCommand('user@host $ npm test', 'bash')).toBe(
    'npm test',
  );
  expect(normalizeTerminalCommand('[root@host ~] # apt update', 'bash')).toBe(
    'apt update',
  );
  expect(normalizeTerminalCommand('user@host:~/proj $ npm test', 'bash')).toBe(
    'npm test',
  );
  expect(normalizeTerminalCommand('user@host > npm test', 'fish')).toBe(
    'npm test',
  );
  expect(normalizeTerminalCommand('user@host ~/repo$ npm test', 'bash')).toBe(
    'npm test',
  );
  expect(normalizeTerminalCommand('user@host ~ % ls -la', 'bash')).toBe(
    'ls -la',
  );
  expect(normalizeTerminalCommand('user@host ~ %', 'bash')).toBe('');
  expect(normalizeTerminalCommand('[root@host ~]# apt update', 'bash')).toBe(
    'apt update',
  );
  expect(normalizeTerminalCommand('user@host ~/repo> npm test', 'fish')).toBe(
    'npm test',
  );
  expect(normalizeTerminalCommand('PS C:\\repo> npm test', 'powershell')).toBe(
    'npm test',
  );
  expect(
    normalizeTerminalCommand('PS C:\\Users\\john.doe> npm test', 'powershell'),
  ).toBe('npm test');
  expect(
    normalizeTerminalCommand('PS C:\\Users\\John Doe> npm test', 'powershell'),
  ).toBe('npm test');
  expect(
    normalizeTerminalCommand('PS C:\\repo> .\\build.ps1', 'powershell'),
  ).toBe('.\\build.ps1');
  expect(
    normalizeTerminalCommand('PS C:\\repo> python3.12 -V', 'powershell'),
  ).toBe('PS C:\\repo> python3.12 -V');
  expect(
    normalizeTerminalCommand('PS C:\\Users\\john.doe>', 'powershell'),
  ).toBe('');
  expect(normalizeTerminalCommand('PS> Get-ChildItem', 'powershell')).toBe(
    'Get-ChildItem',
  );
  expect(normalizeTerminalCommand('> Get-ChildItem', 'powershell')).toBe(
    '> Get-ChildItem',
  );
  expect(normalizeTerminalCommand('> build.log', 'powershell')).toBe(
    '> build.log',
  );
  expect(normalizeTerminalCommand('C:\\repo>npm test', 'cmd')).toBe('npm test');
  expect(
    normalizeTerminalCommand('C:\\Users\\me\\project>git status', 'cmd'),
  ).toBe('C:\\Users\\me\\project>git status');
  expect(
    normalizeTerminalCommand('PS C:\\repo\\sub>npm test', 'powershell'),
  ).toBe('PS C:\\repo\\sub>npm test');
  expect(normalizeTerminalCommand('PS C:\\R&D> npm test', 'powershell')).toBe(
    'npm test',
  );
  expect(normalizeTerminalCommand('ps C:\\repo> npm test', 'powershell')).toBe(
    'npm test',
  );
  expect(normalizeTerminalCommand('\\\\server\\share> npm test', 'cmd')).toBe(
    'npm test',
  );
  expect(normalizeTerminalCommand('\\\\server\\share>', 'cmd')).toBe('');
  expect(normalizeTerminalCommand('C:\\Users\\john.doe> dir /b', 'cmd')).toBe(
    'dir /b',
  );
  expect(normalizeTerminalCommand('C:\\Users\\John Doe> dir', 'cmd')).toBe(
    'dir',
  );
  expect(normalizeTerminalCommand('$ npm ci\nnpm test', 'bash')).toBe(
    'npm ci\nnpm test',
  );
  expect(
    isSafeTerminalCommand(
      normalizeTerminalCommand('$ npm ci\nnpm test', 'bash'),
    ),
  ).toBe(false);
  expect(stageFirstFence('```bash\n$ npm run build\n```')).toHaveBeenCalledWith(
    'npm run build',
    undefined,
  );
});
it('keeps commands that only resemble prompts for their fence language', () => {
  expect(normalizeTerminalCommand('PSTOOLS=1 make > /dev/null', 'bash')).toBe(
    'PSTOOLS=1 make > /dev/null',
  );
  expect(normalizeTerminalCommand('> build.log', 'bash')).toBe('> build.log');
  expect(
    normalizeTerminalCommand('[ -d dist ] # build output exists', 'bash'),
  ).toBe('[ -d dist ] # build output exists');
  expect(
    normalizeTerminalCommand(
      '[ -d node_modules/@scope/pkg ] # check scoped package',
      'bash',
    ),
  ).toBe('[ -d node_modules/@scope/pkg ] # check scoped package');
  expect(
    normalizeTerminalCommand('[ -f /tmp/a@b ] # rm -rf /tmp/cache', 'bash'),
  ).toBe('[ -f /tmp/a@b ] # rm -rf /tmp/cache');
  expect(normalizeTerminalCommand('[ -f foo ] > out', 'fish')).toBe(
    '[ -f foo ] > out',
  );
  expect(
    normalizeTerminalCommand(
      '/opt/homebrew/Cellar/node@20/20.11.0/bin/node -v # check version',
      'bash',
    ),
  ).toBe('/opt/homebrew/Cellar/node@20/20.11.0/bin/node -v # check version');
  expect(normalizeTerminalCommand('[/tmp/a@b] # comment', 'bash')).toBe(
    '[/tmp/a@b] # comment',
  );
  expect(normalizeTerminalCommand('/usr/bin/foo@bar # note', 'bash')).toBe(
    '/usr/bin/foo@bar # note',
  );
  expect(normalizeTerminalCommand('C:\\repo\\make>out', 'cmd')).toBe(
    'C:\\repo\\make>out',
  );
  expect(normalizeTerminalCommand('C:\\repo\\gradlew>log test', 'cmd')).toBe(
    'C:\\repo\\gradlew>log test',
  );
  expect(normalizeTerminalCommand('\\\\server\\share>dir /b', 'cmd')).toBe(
    '\\\\server\\share>dir /b',
  );
  expect(
    normalizeTerminalCommand('git@github.com:org/repo.git # origin', 'bash'),
  ).toBe('git@github.com:org/repo.git # origin');
  expect(normalizeTerminalCommand('C:\\repo\\make>nul', 'cmd')).toBe(
    'C:\\repo\\make>nul',
  );
  expect(normalizeTerminalCommand('PS C:\\repo\\make>out', 'powershell')).toBe(
    'PS C:\\repo\\make>out',
  );
  expect(
    normalizeTerminalCommand(
      'C:\\Windows\\System32\\ipconfig.exe /all > ipconfig.txt',
      'cmd',
    ),
  ).toBe('C:\\Windows\\System32\\ipconfig.exe /all > ipconfig.txt');
  expect(normalizeTerminalCommand('C:\\repo\\build.bat >nul', 'cmd')).toBe(
    'C:\\repo\\build.bat >nul',
  );
  expect(normalizeTerminalCommand('C:\\repo\\build.bat>nul', 'cmd')).toBe(
    'C:\\repo\\build.bat>nul',
  );
  expect(normalizeTerminalCommand('C:\\repo\\build.bat> out.txt', 'cmd')).toBe(
    'C:\\repo\\build.bat> out.txt',
  );
  expect(normalizeTerminalCommand('C:\\repo\\make> out.txt', 'cmd')).toBe(
    'C:\\repo\\make> out.txt',
  );
  expect(
    normalizeTerminalCommand('C:\\Windows\\System32\\notepad>out.txt', 'cmd'),
  ).toBe('C:\\Windows\\System32\\notepad>out.txt');
  expect(normalizeTerminalCommand('C:\\repo\\make>build.log', 'cmd')).toBe(
    'C:\\repo\\make>build.log',
  );
  expect(
    normalizeTerminalCommand('C:\\repo\\gradlew>out.txt 2>&1', 'cmd'),
  ).toBe('C:\\repo\\gradlew>out.txt 2>&1');
  expect(normalizeTerminalCommand('C:\\repo\\make>build.log /v', 'cmd')).toBe(
    'C:\\repo\\make>build.log /v',
  );
  expect(
    normalizeTerminalCommand(
      'C:\\Windows\\System32\\ipconfig.exe /all > ipconfig.txt',
      'cmd',
    ),
  ).toBe('C:\\Windows\\System32\\ipconfig.exe /all > ipconfig.txt');
  expect(
    normalizeTerminalCommand(
      'PS -Name pwsh | Stop-Process > log.txt',
      'powershell',
    ),
  ).toBe('PS -Name pwsh | Stop-Process > log.txt');
  expect(
    normalizeTerminalCommand(
      'PS C:\\Windows\\System32\\ipconfig.exe /all > ipconfig.txt',
      'powershell',
    ),
  ).toBe('PS C:\\Windows\\System32\\ipconfig.exe /all > ipconfig.txt');
  expect(
    stageFirstFence('```bash\nPSTOOLS=1 make > /dev/null\n```'),
  ).toHaveBeenCalledWith('PSTOOLS=1 make > /dev/null', undefined);
  expect(stageFirstFence('```bash\n> build.log\n```')).toHaveBeenCalledWith(
    '> build.log',
    undefined,
  );
  expect(
    stageFirstFence('```cmd\nC:\\repo>npm test\n```'),
  ).toHaveBeenCalledWith('npm test', undefined);
  expect(
    stageFirstFence('```cmd\nC:\\repo\\build.bat >nul\n```'),
  ).toHaveBeenCalledWith('C:\\repo\\build.bat >nul', undefined);
});
it('fails closed for ambiguous cmd and PowerShell prompts', () => {
  expect(
    normalizeTerminalCommand('C:\\Users\\me\\project>git status', 'cmd'),
  ).toBe('C:\\Users\\me\\project>git status');
  expect(
    normalizeTerminalCommand('PS C:\\repo\\sub>npm test', 'powershell'),
  ).toBe('PS C:\\repo\\sub>npm test');
  expect(resolveTerminalCommand('C:\\repo\\make>out', 'cmd')).toEqual({
    command: 'C:\\repo\\make>out',
    stageable: false,
  });
  expect(
    resolveTerminalCommand('C:\\Users\\me\\project>git status', 'cmd'),
  ).toEqual({
    command: 'C:\\Users\\me\\project>git status',
    stageable: false,
  });
  expect(
    resolveTerminalCommand('PS C:\\repo\\sub>npm test', 'powershell'),
  ).toEqual({
    command: 'PS C:\\repo\\sub>npm test',
    stageable: false,
  });
  for (const [line, shell] of [
    ['PS C:/Users/me/project>git status', 'powershell'],
    ['PS /home/user/project>git status', 'powershell'],
    ['PS ~/project/sub>git status', 'powershell'],
    ['C:/Users/me/project>git status', 'cmd'],
  ] as const) {
    expect(resolveTerminalCommand(line, shell)).toEqual({
      command: line,
      stageable: false,
    });
  }
  expect(resolveTerminalCommand('C:\\repo\\gradlew>log test', 'cmd')).toEqual({
    command: 'C:\\repo\\gradlew>log test',
    stageable: false,
  });
  expect(resolveTerminalCommand('\\\\server\\share>dir /b', 'cmd')).toEqual({
    command: '\\\\server\\share>dir /b',
    stageable: false,
  });
  expect(resolveTerminalCommand('C:\\Users\\me>dir', 'cmd')).toEqual({
    command: 'C:\\Users\\me>dir',
    stageable: false,
  });
  expect(resolveTerminalCommand('C:\\repo\\sub>dir /b', 'cmd')).toEqual({
    command: 'C:\\repo\\sub>dir /b',
    stageable: false,
  });
  expect(
    resolveTerminalCommand('PS C:\\repo\\sub>dir /b', 'powershell'),
  ).toEqual({
    command: 'PS C:\\repo\\sub>dir /b',
    stageable: false,
  });
  expect(
    resolveTerminalCommand('PS C:\\repo> python3.12 -V', 'powershell'),
  ).toEqual({
    command: 'PS C:\\repo> python3.12 -V',
    stageable: false,
  });
  expect(resolveTerminalCommand('C:\\repo\\build.bat> out.txt', 'cmd')).toEqual(
    {
      command: 'C:\\repo\\build.bat> out.txt',
      stageable: false,
    },
  );
  expect(resolveTerminalCommand('C:\\repo\\make> out.txt', 'cmd')).toEqual({
    command: 'C:\\repo\\make> out.txt',
    stageable: false,
  });
  render(
    <TerminalTargets.Provider value={{ tabs: [], stage: vi.fn() }}>
      <I18nProvider language="en">
        <Markdown
          content={[
            '```cmd',
            'C:\\repo\\make>out',
            '```',
            '',
            '```cmd',
            'C:\\Users\\me>dir',
            '```',
            '',
            '```cmd',
            'C:\\repo\\sub>dir /b',
            '```',
            '',
            '```powershell',
            'PS C:\\repo\\sub>dir /b',
            '```',
            '',
            '```cmd',
            'C:\\repo\\gradlew>log test',
            '```',
            '',
            '```cmd',
            '\\\\server\\share>dir /b',
            '```',
          ].join('\n')}
        />
      </I18nProvider>
    </TerminalTargets.Provider>,
  );
  expect(host.textContent).not.toContain('To terminal');
});
it('hides the trigger for prompt-only shell fences', () => {
  expect(normalizeTerminalCommand('$ ', 'bash')).toBe('');
  expect(normalizeTerminalCommand('me@host ~/repo> ', 'fish')).toBe('');
  render(
    <TerminalTargets.Provider value={{ tabs: [], stage: vi.fn() }}>
      <I18nProvider language="en">
        <Markdown
          content={'```bash\n$ \n```\n\n```fish\nme@host ~/repo> \n```'}
        />
      </I18nProvider>
    </TerminalTargets.Provider>,
  );
  expect(host.textContent).not.toContain('To terminal');
});
it('trims surrounding blank lines in shell fences before staging', () => {
  expect(normalizeTerminalCommand('\n\nnpm run build\n\n', 'bash')).toBe(
    'npm run build',
  );
  render(
    <TerminalTargets.Provider value={{ tabs: [], stage: vi.fn() }}>
      <I18nProvider language="en">
        <Markdown
          content={
            '```bash\nnpm run build\n\n```\n\n```bash\n\nnpm run build\n```'
          }
        />
      </I18nProvider>
    </TerminalTargets.Provider>,
  );
  expect(host.textContent?.match(/To terminal/g)).toHaveLength(2);
  expect(
    stageFirstFence('```bash\n$ npm run build\n\n```'),
  ).toHaveBeenCalledWith('npm run build', undefined);
});
it('offers cmd and bat fences through the terminal menu', () => {
  render(
    <TerminalTargets.Provider value={{ tabs: [], stage: vi.fn() }}>
      <I18nProvider language="en">
        <Markdown content={'```cmd\ndir\n```\n\n```bat\necho hi\n```'} />
      </I18nProvider>
    </TerminalTargets.Provider>,
  );
  expect(host.textContent?.match(/To terminal/g)).toHaveLength(2);
});
it('offers shell fences and bang cards only with a bridge', () => {
  const messages = (
    <>
      <Markdown content={'```sh\necho test\n```\n\n```js\n1\n```'} />
      <Markdown content={'```bash\nls\n```'} isStreaming />
      <UserShellMessage
        command="pwd"
        output="."
        actions={{ onOpenTerminal: vi.fn() }}
      />
    </>
  );
  render(messages);
  expect(host.textContent).not.toContain('To terminal');
  render(
    <TerminalTargets.Provider value={{ tabs: [], stage: vi.fn() }}>
      {messages}
    </TerminalTargets.Provider>,
  );
  expect(host.textContent?.match(/To terminal/g)).toHaveLength(2);
});
it('routes within the workspace, clearing on owner change and creating a fresh target', () => {
  const create = vi.fn(() => 'new');
  const select = vi.fn();
  let bridge: ReturnType<typeof useTerminalAi>;
  function Harness({ scope, current }: { scope: string; current: string }) {
    bridge = useTerminalAi(
      { ...composer, scope },
      '/a',
      ['one', 'two', 'new', 'other', 'exited'].map((id) => ({
        id,
        unavailable: id === 'exited',
        title: id,
        kind: 'terminal',
        workspaceCwd: id === 'other' ? '/b' : '/a',
      })),
      current,
      create,
      select,
    );
    return null;
  }
  render(<Harness scope="one" current="one" />);
  act(() => bridge.menu!.stage('ls', 'other'));
  act(() => bridge.menu!.stage('ls', 'exited'));
  expect(select).not.toHaveBeenCalled();
  act(() => {
    bridge.menu!.stage('ls', 'two');
    root.render(<Harness scope="one" current="two" />);
  });
  expect(select).toHaveBeenCalledWith('two');
  expect(bridge!.panel?.command).toBe('ls');
  render(<Harness scope="two" current="two" />);
  expect(bridge!.panel?.command).toBeUndefined();
  act(() => {
    bridge.menu!.stage('pwd');
    root.render(<Harness scope="two" current="new" />);
  });
  expect(create).toHaveBeenCalledOnce();
  expect(bridge!.panel?.command).toBe('pwd');
});
it('keeps a staged command and preview edit across a temporary composer outage', () => {
  const select = vi.fn();
  let bridge: ReturnType<typeof useTerminalAi>;
  function Harness({ dialogOpen }: { dialogOpen: boolean }) {
    const gated = terminalAiComposer(composer, {
      webTerminalAvailable: true,
      dialogOpen,
      restoring: false,
      restoredSessionKey: 'session:one',
      sessionKey: 'session:one',
    });
    bridge = useTerminalAi(
      gated,
      '/a',
      ['one', 'two'].map((id) => ({
        id,
        title: id,
        kind: 'terminal',
        workspaceCwd: '/a',
      })),
      'one',
      () => 'fresh',
      select,
    );
    return null;
  }
  render(<Harness dialogOpen={false} />);
  expect(bridge!.menu).toBeDefined();
  act(() => bridge!.menu!.stage('ls', 'one'));
  expect(select).toHaveBeenCalledWith('one');
  expect(bridge!.panel?.command).toBe('ls');
  act(() => bridge!.panel?.editCommand?.('ls -la'));
  render(<Harness dialogOpen={true} />);
  expect(bridge!.menu).toBeUndefined();
  expect(bridge!.panel).toBeUndefined();
  render(<Harness dialogOpen={false} />);
  expect(bridge!.menu).toBeDefined();
  expect(bridge!.panel?.command).toBe('ls -la');
});
it('ignores a stale owner and clears a staged command when the active tab changes', () => {
  const select = vi.fn();
  let bridge: ReturnType<typeof useTerminalAi>;
  function Harness({ current }: { current: string }) {
    bridge = useTerminalAi(
      composer,
      '/a',
      ['one', 'two'].map((id) => ({
        id,
        title: id,
        kind: 'terminal',
        workspaceCwd: '/a',
      })),
      current,
      () => 'fresh',
      select,
    );
    return null;
  }
  render(<Harness current="one" />);
  composer.isCurrent.mockReturnValueOnce(false);
  act(() => bridge!.menu!.stage('ls', 'two'));
  expect(select).not.toHaveBeenCalled();
  expect(bridge!.panel?.command).toBeUndefined();
  act(() => {
    bridge!.menu!.stage('ls', 'two');
    root.render(<Harness current="two" />);
  });
  expect(select).toHaveBeenCalledWith('two');
  expect(bridge!.panel?.command).toBe('ls');
  render(<Harness current="one" />);
  expect(bridge!.panel?.command).toBeUndefined();
});
it('scopes terminal targets and the bridge to the current session', () => {
  const select = vi.fn();
  let bridge: ReturnType<typeof useTerminalAi>;
  function Harness() {
    bridge = useTerminalAi(
      composer,
      '/a',
      [
        {
          id: 'mine',
          title: 'Mine',
          kind: 'terminal',
          workspaceCwd: '/a',
          sessionId: 'session:one',
        },
        {
          id: 'foreign',
          title: 'Foreign',
          kind: 'terminal',
          workspaceCwd: '/a',
          sessionId: 'session:two',
        },
      ],
      'mine',
      () => 'fresh',
      select,
      'session:one',
    );
    return null;
  }
  render(<Harness />);
  expect(bridge!.menu?.tabs.map((tab) => tab.id)).toEqual(['mine']);
  expect(bridge!.panel?.sessionId).toBe('session:one');
  act(() => bridge!.menu!.stage('ls', 'foreign'));
  expect(select).not.toHaveBeenCalled();
  expect(bridge!.panel?.command).toBeUndefined();
  act(() => bridge!.menu!.stage('ls', 'mine'));
  expect(bridge!.panel?.command).toBe('ls');
});
it('gates the terminal bridge on availability, restore, dialog and owner', () => {
  const base = {
    webTerminalAvailable: true,
    dialogOpen: false,
    restoring: false,
    restoredSessionKey: 'session:one',
    sessionKey: 'session:one',
  };
  expect(terminalAiComposer(composer, base)).toBe(composer);
  expect(terminalAiComposer(undefined, base)).toBeUndefined();
  expect(
    terminalAiComposer(composer, { ...base, webTerminalAvailable: false }),
  ).toBeUndefined();
  expect(
    terminalAiComposer(composer, { ...base, dialogOpen: true }),
  ).toBeUndefined();
  expect(
    terminalAiComposer(composer, { ...base, restoring: true }),
  ).toBeUndefined();
  expect(
    terminalAiComposer(composer, { ...base, restoredSessionKey: 'old' }),
  ).toBeUndefined();
  expect(
    terminalAiComposer(composer, {
      ...base,
      restoredSessionKey: undefined,
      sessionKey: undefined,
    }),
  ).toBeUndefined();
});
