/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Terminal } from '@xterm/xterm';
import { I18nProvider } from '../../i18n';
import { writeClipboardText } from '../../utils/clipboard';
import { TerminalPreview } from './TerminalAi';
import { TerminalSelection } from './TerminalSelection';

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
  expect(host.querySelector('section')?.style.bottom).toBe('');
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
  expect(prePress.defaultPrevented).toBe(true);
  expect(document.activeElement).toBe(copy);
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
it('places the selection actions at the bottom when the selection ends in the upper half', () => {
  vi.mocked(term.getSelectionPosition).mockReturnValueOnce({
    end: { y: 105 },
  } as never);
  render(<TerminalSelection composer={composer} term={term} />);
  const section = host.querySelector('section')!;
  expect(section.style.bottom).toBe('calc(var(--spacing) * 2)');
  expect(section.style.maxHeight).toBe('40%');
  expect(section.classList.contains('top-2')).toBe(false);
  expect(section.style.bottom).toBe('');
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
it('shows only Copy and the link action without a composer', () => {
  const openFile = vi.fn();
  vi.mocked(term.getSelection)
    .mockReturnValueOnce('src/a.ts:4:2')
    .mockReturnValueOnce('src/a.ts:4:2');
  render(
    <I18nProvider language="en">
      <TerminalSelection
        term={term}
        links={{
          baseUrl: 'http://localhost:4171',
          cwd: '/work',
          remote: false,
          openFile,
        }}
      />
    </I18nProvider>,
  );
  expect(host.textContent).not.toContain('Check for secrets');
  expect(host.textContent).not.toContain('Add to chat');
  expect(host.textContent).not.toContain('Ask AI');
  expect(host.querySelector('section')?.getAttribute('aria-label')).toBe(
    'Selection actions',
  );
  expect(button('Copy')).toBeDefined();
  const preview = Array.from(host.querySelectorAll('button')).find((b) =>
    b.textContent?.includes('/work/src/a.ts:4:2'),
  );
  expect(preview).toBeDefined();
  act(() => preview!.click());
  expect(openFile).toHaveBeenCalledExactlyOnceWith('src/a.ts', {
    line: 4,
    column: 2,
  });
});
it('hides chat-only clip copy in link-only mode', () => {
  vi.mocked(term.getSelection).mockReturnValueOnce('x'.repeat(4097));
  render(
    <I18nProvider language="en">
      <TerminalSelection
        term={term}
        links={{
          baseUrl: 'http://localhost:4171',
          cwd: '/work',
          remote: false,
          openFile: vi.fn(),
        }}
      />
    </I18nProvider>,
  );
  expect(host.textContent).not.toContain('4096');
  expect(host.textContent).not.toContain('Check for secrets');
  render(
    <I18nProvider language="en">
      <TerminalSelection
        composer={composer}
        term={term}
        links={{
          baseUrl: 'http://localhost:4171',
          cwd: '/work',
          remote: false,
          openFile: vi.fn(),
        }}
      />
    </I18nProvider>,
  );
  expect(host.textContent).toContain('4096');
});
