/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { Terminal } from '@xterm/xterm';
import type { SearchAddon } from '@xterm/addon-search';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { TerminalToolbar } from './TerminalToolbar';

vi.mock('../../i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));

// Russian layout reports these characters for physical KeyC / KeyF.
const NON_LATIN_C = 'с'; // U+0441
const NON_LATIN_F = 'а'; // U+0430

let root: Root;
let host: HTMLDivElement;
let selectionListener: (() => void) | undefined;
let termHasSelection = true;
const term = {
  element: document.createElement('div'),
  onSelectionChange: vi.fn((listener: () => void) => {
    selectionListener = listener;
    return { dispose: vi.fn() };
  }),
  getSelection: () => 'selected text',
  hasSelection: vi.fn(() => termHasSelection),
  modes: { applicationCursorKeysMode: false },
  input: vi.fn(),
  loadAddon: vi.fn(),
  paste: vi.fn(),
  clear: vi.fn(),
  clearSelection: vi.fn(() => {
    termHasSelection = false;
  }),
  focus: vi.fn(),
};
const next = vi.fn();
const previous = vi.fn();
const searchInstances: Search[] = [];
class Search {
  findNext = next;
  findPrevious = previous;
  clearDecorations = vi.fn();
  dispose = vi.fn();
  constructor() {
    searchInstances.push(this);
  }
  onDidChangeResults(
    fn: (value: { resultIndex: number; resultCount: number }) => void,
  ) {
    next.mockImplementation(() => fn({ resultIndex: 0, resultCount: 3 }));
    return { dispose: vi.fn() };
  }
}
let mobile = false;
function render(status = 'connected', active = true, renderedTerm = term) {
  act(() =>
    root.render(
      <TerminalToolbar
        term={renderedTerm as unknown as Terminal}
        cwd="/start"
        SearchAddon={Search as unknown as typeof SearchAddon}
        touch={mobile}
        active={active}
        status={status}
        scopeRef={{ current: document.body }}
      >
        State
      </TerminalToolbar>,
    ),
  );
}
function select(hasSelection = true) {
  termHasSelection = hasSelection;
  act(() => selectionListener?.());
}
function click(label: string) {
  act(() =>
    host
      .querySelector<HTMLButtonElement>(
        `button[aria-label="terminal.surface.${label}"]`,
      )!
      .click(),
  );
}
function key(
  key: string,
  ctrlKey = false,
  shiftKey = false,
  init: KeyboardEventInit = {},
  target?: EventTarget,
) {
  const event = new KeyboardEvent('keydown', {
    key,
    ctrlKey,
    shiftKey,
    ...init,
    cancelable: true,
    bubbles: true,
  });
  act(() => {
    (target ?? host.querySelector('input') ?? host).dispatchEvent(event);
  });
  return event.defaultPrevented;
}
function stagePaste(text: string) {
  const event = new Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'clipboardData', {
    value: { getData: () => text },
  });
  act(() => term.element.dispatchEvent(event));
}
function setQuery(value: string) {
  const input = host.querySelector('input')!;
  act(() => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
beforeEach(() => {
  mobile = false;
  vi.clearAllMocks();
  selectionListener = undefined;
  termHasSelection = true;
  searchInstances.length = 0;
  document.body.append(term.element);
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  render();
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  term.element.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function touch() {
  expect(host.textContent).not.toContain('Ctrl+C');
  mobile = true;
  render();
}

function tap(label: string) {
  act(() =>
    host.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!.click(),
  );
}

it('toggles the copy action with terminal selection changes', () => {
  const copy = host.querySelector<HTMLButtonElement>(
    'button[aria-label="terminal.surface.copy"]',
  )!;
  expect(copy.disabled).toBe(true);
  select();
  expect(copy.disabled).toBe(false);
  select(false);
  expect(copy.disabled).toBe(true);
});

it('uses live cursor mode and explicit one-shot Ctrl without stealing selection', () => {
  touch();
  termHasSelection = false;
  term.hasSelection.mockReturnValueOnce(true);
  tap('Esc');
  expect(term.focus).not.toHaveBeenCalled();
  tap('Tab');
  expect(term.focus).toHaveBeenCalledOnce();
  tap('Ctrl+C');
  tap('Ctrl');
  tap('Ctrl+D');
  tap('←');
  tap('↑');
  tap('↓');
  term.modes.applicationCursorKeysMode = true;
  tap('→');
  term.modes.applicationCursorKeysMode = false;
  expect(term.input.mock.calls).toEqual([
    ['\x1b', false],
    ...['\t', '\x03', '\x04', '\x1b[D', '\x1b[A', '\x1b[B', '\x1bOC'].map(
      (data) => [data, true],
    ),
  ]);
});

it('drops pending Ctrl across recovery and does not intercept composition or search', () => {
  touch();
  tap('Ctrl');
  render('reconnecting');
  tap('Tab');
  render('restoring');
  tap('Ctrl+C');
  render('connected', false);
  tap('Esc');
  render();
  expect(
    host.querySelector('[aria-label="Ctrl"]')?.getAttribute('aria-pressed'),
  ).toBe('false');
  act(() => {
    term.element.dispatchEvent(new CompositionEvent('compositionstart'));
  });
  tap('Ctrl+C');
  expect(key('f', false, false, { metaKey: true, isComposing: true })).toBe(
    false,
  );
  expect(host.querySelector('input')).toBeNull();
  click('search');
  const search = host.querySelector('input')!;
  expect(document.activeElement).toBe(search);
  expect(key('Escape', false, false, { isComposing: true })).toBe(false);
  expect(host.querySelector('input')).toBe(search);
  act(() => {
    term.element.dispatchEvent(new CompositionEvent('compositionend'));
  });
  search.blur();
  render('connected', false);
  render();
  expect(document.activeElement).not.toBe(search);
  key('Escape');
  expect(host.querySelector('input')).toBeNull();
  click('search');
  expect(document.activeElement).toBe(host.querySelector('input'));
  tap('Tab');
  expect(term.input).not.toHaveBeenCalled();
  key('Escape');
  tap('Esc');
  expect(term.input).toHaveBeenCalledExactlyOnceWith('\x1b', true);
});

it('blocks native paste and clipboard reads during composition', () => {
  touch();
  const readText = vi.fn(async () => 'x');
  vi.stubGlobal('navigator', {
    clipboard: { readText, writeText: vi.fn() },
  });
  render();
  act(() => {
    term.element.dispatchEvent(new CompositionEvent('compositionstart'));
  });
  const paste = new Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(paste, 'clipboardData', {
    value: { getData: () => 'line1\nline2' },
  });
  act(() => {
    term.element.dispatchEvent(paste);
  });
  expect(host.querySelector('pre')).toBeNull();
  expect(term.paste).not.toHaveBeenCalled();
  const pasteButton = host.querySelector<HTMLButtonElement>(
    '[aria-label="terminal.surface.paste"]',
  )!;
  expect(pasteButton.disabled).toBe(true);
  act(() => pasteButton.click());
  expect(readText).not.toHaveBeenCalled();
  act(() => {
    term.element.dispatchEvent(new CompositionEvent('compositionend'));
  });
});

it('does not refocus the terminal after an async touch paste', async () => {
  touch();
  const read = Promise.withResolvers<string>();
  vi.stubGlobal('navigator', {
    clipboard: { readText: () => read.promise, writeText: vi.fn() },
  });
  render();
  term.focus.mockClear();
  click('paste');
  await act(async () => read.resolve('echo ok'));
  expect(term.paste).toHaveBeenCalledExactlyOnceWith('echo ok');
  expect(term.focus).not.toHaveBeenCalled();
});

it('blocks clipboard paste while search is open and invalidates pending reads', async () => {
  touch();
  const first = Promise.withResolvers<string>();
  const second = Promise.withResolvers<string>();
  const readText = vi
    .fn()
    .mockReturnValueOnce(first.promise)
    .mockReturnValueOnce(second.promise);
  vi.stubGlobal('navigator', {
    clipboard: { readText, writeText: vi.fn() },
  });
  render();
  click('paste');
  click('search');
  const search = host.querySelector('input')!;
  expect(document.activeElement).toBe(search);
  expect(
    host.querySelector<HTMLButtonElement>(
      '[aria-label="terminal.surface.paste"]',
    )!.disabled,
  ).toBe(true);
  await act(async () => first.resolve('a\nb'));
  expect(host.querySelector('pre')).toBeNull();
  expect(term.paste).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(search);
  const paste = new Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(paste, 'clipboardData', {
    value: { getData: () => 'x\ny' },
  });
  act(() => term.element.dispatchEvent(paste));
  expect(host.querySelector('pre')).toBeNull();
  expect(term.paste).not.toHaveBeenCalled();
  key('Escape');
  click('paste');
  click('search');
  key('Escape');
  await act(async () => second.resolve('z'));
  expect(term.paste).not.toHaveBeenCalled();
  expect(readText).toHaveBeenCalledTimes(2);
});

it('keeps preview confirmation usable while search is open', () => {
  touch();
  const paste = new Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(paste, 'clipboardData', {
    value: { getData: () => 'a\nb' },
  });
  act(() => term.element.dispatchEvent(paste));
  click('search');
  const search = host.querySelector('input')!;
  const confirm = host.querySelector<HTMLButtonElement>(
    '[role="group"] button:last-child',
  )!;
  expect(confirm.disabled).toBe(false);
  act(() => confirm.click());
  expect(term.paste).toHaveBeenCalledWith('a\nb');
  expect(host.querySelector('pre')).toBeNull();
  expect(host.querySelector('input')).toBe(search);
  expect(document.activeElement).toBe(search);
});

it('closes search from its X without discarding a visible preview', () => {
  touch();
  const paste = new Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(paste, 'clipboardData', {
    value: { getData: () => 'a\nb' },
  });
  act(() => term.element.dispatchEvent(paste));
  click('search');
  expect(host.querySelector('input')).not.toBeNull();
  term.focus.mockClear();
  act(() =>
    host
      .querySelector<HTMLButtonElement>('[aria-label="common.close"]')!
      .click(),
  );
  expect(term.focus).not.toHaveBeenCalled();
  expect(host.querySelector('input')).toBeNull();
  expect(host.querySelector('pre')?.textContent).toBe('a\nb');
  expect(document.activeElement).toBe(
    host.querySelector('[role="group"] button'),
  );
  act(() =>
    host.querySelector<HTMLButtonElement>('[role="group"] button')!.click(),
  );
  click('search');
  act(() =>
    host
      .querySelector<HTMLButtonElement>('[aria-label="common.close"]')!
      .click(),
  );
  expect(host.querySelector('input')).toBeNull();
});

it('keeps desktop search focused when the shortcut reopens search with a staged preview', () => {
  const paste = new Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(paste, 'clipboardData', {
    value: { getData: () => 'a\nb' },
  });
  act(() => term.element.dispatchEvent(paste));
  click('search');
  const input = host.querySelector('input')!;
  expect(document.activeElement).toBe(input);
  const selectSpy = vi.spyOn(HTMLInputElement.prototype, 'select');
  try {
    expect(key('f', false, false, { metaKey: true, code: 'KeyF' })).toBe(true);
    expect(selectSpy).toHaveBeenCalled();
    expect(document.activeElement).toBe(input);
    expect(host.querySelector('pre')?.textContent).toBe('a\nb');
  } finally {
    selectSpy.mockRestore();
  }
});

it('keeps desktop paste available during a composition event', async () => {
  const read = Promise.withResolvers<string>();
  const readText = vi.fn(() => read.promise);
  vi.stubGlobal('navigator', {
    clipboard: { readText, writeText: vi.fn() },
  });
  render();
  act(() => {
    term.element.dispatchEvent(new CompositionEvent('compositionstart'));
  });
  expect(
    host.querySelector<HTMLButtonElement>(
      '[aria-label="terminal.surface.paste"]',
    )!.disabled,
  ).toBe(false);
  click('paste');
  await act(async () => read.resolve('hello'));
  expect(term.paste).toHaveBeenCalledWith('hello');
  const paste = new Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(paste, 'clipboardData', {
    value: { getData: () => 'line1\nline2' },
  });
  act(() => term.element.dispatchEvent(paste));
  expect(host.querySelector('pre')?.textContent).toBe('line1\nline2');
});

it('prevents mousedown from moving focus off touch keys and the Ctrl toggle', () => {
  touch();
  for (const label of ['Esc', 'Ctrl']) {
    const button = host.querySelector<HTMLButtonElement>(
      `button[aria-label="${label}"]`,
    )!;
    const event = new MouseEvent('mousedown', {
      bubbles: true,
      cancelable: true,
    });
    act(() => button.dispatchEvent(event));
    expect(event.defaultPrevented).toBe(true);
  }
});

it('keeps desktop paste available while search is open', async () => {
  const readText = vi.fn(async () => 'x');
  vi.stubGlobal('navigator', {
    clipboard: { readText, writeText: vi.fn() },
  });
  render();
  await act(async () => click('paste'));
  expect(term.paste).toHaveBeenCalledWith('x');
  click('search');
  expect(
    host.querySelector<HTMLButtonElement>(
      '[aria-label="terminal.surface.paste"]',
    )!.disabled,
  ).toBe(false);
  await act(async () => click('paste'));
  expect(term.paste).toHaveBeenCalledTimes(2);
  expect(readText).toHaveBeenCalledTimes(2);
});

it('wraps main touch keys into a 4-column grid with 44px minimums', () => {
  touch();
  const ctrl = host.querySelector<HTMLButtonElement>('[aria-label="Ctrl"]')!;
  const grid = ctrl.parentElement!;
  expect(grid.className).toContain('grid-cols-4');
  expect(grid.className).not.toContain('sm:grid-cols-8');
  expect(grid.querySelectorAll('button')).toHaveLength(8);
  for (const button of grid.querySelectorAll('button')) {
    expect(button.classList.contains('h-[44px]')).toBe(true);
    expect(button.classList.contains('min-w-[44px]')).toBe(true);
  }
  tap('Ctrl');
  const letters = host.querySelector('[aria-label="Ctrl+A"]')!.parentElement!;
  expect(letters.className).toContain('gap-px');
});

it('keeps a touch multiline preview when another native paste arrives', () => {
  touch();
  stagePaste('a\nb');
  expect(host.querySelector('pre')?.textContent).toBe('a\nb');
  stagePaste('c\nd');
  expect(host.querySelector('pre')?.textContent).toBe('a\nb');
});

it('keeps a visible multiline paste preview when IME composition starts', async () => {
  touch();
  vi.stubGlobal('navigator', {
    clipboard: {
      readText: vi.fn(async () => 'a\nb'),
      writeText: vi.fn(),
    },
  });
  render();
  await act(async () => click('paste'));
  expect(host.querySelector('pre')?.textContent).toBe('a\nb');
  const confirm = () =>
    host.querySelector<HTMLButtonElement>('[role="group"] button:last-child')!;
  const ctrlDisabled = () => ({
    ctrl: host.querySelector<HTMLButtonElement>('[aria-label="Ctrl"]')!
      .disabled,
    ctrlC: host.querySelector<HTMLButtonElement>('[aria-label="Ctrl+C"]')!
      .disabled,
  });
  const textarea = document.createElement('textarea');
  term.element.appendChild(textarea);
  try {
    expect(confirm().disabled).toBe(false);
    act(() => {
      textarea.dispatchEvent(new CompositionEvent('compositionstart'));
    });
    expect(host.querySelector('pre')?.textContent).toBe('a\nb');
    expect(confirm().disabled).toBe(true);
    expect(ctrlDisabled()).toEqual({ ctrl: true, ctrlC: true });
    act(() => {
      textarea.dispatchEvent(new Event('blur'));
    });
    expect(confirm().disabled).toBe(false);
    act(() => {
      textarea.dispatchEvent(new CompositionEvent('compositionstart'));
    });
    expect(confirm().disabled).toBe(true);
    act(() => {
      textarea.dispatchEvent(new CompositionEvent('compositionend'));
    });
    expect(confirm().disabled).toBe(false);
  } finally {
    textarea.remove();
  }
});

it('keeps preview focus over search and returns to search when the preview closes', () => {
  touch();
  const paste = new Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(paste, 'clipboardData', {
    value: { getData: () => 'a\nb' },
  });
  act(() => {
    term.element.dispatchEvent(paste);
  });
  expect(host.querySelector('pre')?.textContent).toBe('a\nb');
  const cancel = host.querySelector<HTMLButtonElement>(
    '[role="group"] button',
  )!;
  expect(document.activeElement).toBe(cancel);
  click('search');
  expect(host.querySelector('input')).not.toBeNull();
  expect(document.activeElement).toBe(cancel);
  // Toggling search closed keeps the preview and Cancel; reopening keeps Cancel.
  click('search');
  expect(host.querySelector('input')).toBeNull();
  expect(host.querySelector('pre')?.textContent).toBe('a\nb');
  expect(document.activeElement).toBe(cancel);
  click('search');
  const reopened = host.querySelector('input')!;
  expect(document.activeElement).toBe(cancel);
  act(() => cancel.click());
  expect(host.querySelector('input')).toBe(reopened);
  expect(document.activeElement).toBe(reopened);
});

it('does not refocus touch search when the tab reactivates', () => {
  touch();
  click('search');
  const search = host.querySelector('input')!;
  expect(document.activeElement).toBe(search);
  search.blur();
  render('connected', false);
  render();
  expect(document.activeElement).not.toBe(search);
});

it('keeps touch preview cancel focused when the search shortcut is pressed again', () => {
  touch();
  stagePaste('a\nb');
  click('search');
  const cancel = host.querySelector<HTMLButtonElement>(
    '[role="group"] button',
  )!;
  const input = host.querySelector('input')!;
  expect(document.activeElement).toBe(cancel);
  expect(key('f', false, false, { metaKey: true, code: 'KeyF' })).toBe(true);
  expect(host.querySelector('input')).toBe(input);
  expect(document.activeElement).toBe(cancel);
});

it('does not refocus search when the terminal is replaced after reopening search', () => {
  touch();
  click('search');
  const search = host.querySelector('input')!;
  key('f', false, false, { metaKey: true, code: 'KeyF' });
  search.blur();
  const nextTerm = { ...term, element: document.createElement('div') };
  render('connected', true, nextTerm);
  expect(document.activeElement).not.toBe(search);
});

it('sizes touch toolbar actions, search and preview controls to the 44px target', () => {
  touch();
  expect((host.firstElementChild as HTMLElement).style.touchAction).toBe(
    'pan-y',
  );
  expect(
    host
      .querySelector('[aria-label^="terminal.surface.copyPath"]')!
      .classList.contains('h-[44px]'),
  ).toBe(true);
  for (const label of ['search', 'copy', 'paste', 'clear']) {
    const button = host.querySelector<HTMLButtonElement>(
      `[aria-label="terminal.surface.${label}"]`,
    )!;
    expect(button.classList.contains('size-[44px]')).toBe(true);
  }
  click('search');
  expect(
    host
      .querySelector<HTMLInputElement>(
        'input[aria-label="terminal.surface.search"]',
      )!
      .classList.contains('h-[44px]'),
  ).toBe(true);
  for (const label of [
    'terminal.surface.case',
    'terminal.surface.regex',
    'terminal.surface.previous',
    'terminal.surface.next',
    'common.close',
  ]) {
    expect(
      host
        .querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!
        .classList.contains('size-[44px]'),
    ).toBe(true);
  }
  key('Escape');
  const paste = new Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(paste, 'clipboardData', {
    value: { getData: () => 'a\nb' },
  });
  act(() => {
    term.element.dispatchEvent(paste);
  });
  for (const button of host.querySelectorAll<HTMLButtonElement>(
    '[role="group"] button',
  )) {
    expect(button.classList.contains('h-[44px]')).toBe(true);
  }
});

it('keeps toolbar controls compact on desktop', () => {
  expect((host.firstElementChild as HTMLElement).style.touchAction ?? '').toBe(
    '',
  );
  for (const label of ['search', 'copy', 'paste', 'clear']) {
    const button = host.querySelector<HTMLButtonElement>(
      `[aria-label="terminal.surface.${label}"]`,
    )!;
    expect(button.classList.contains('size-[44px]')).toBe(false);
  }
  expect(
    host
      .querySelector('[aria-label^="terminal.surface.copyPath"]')!
      .classList.contains('h-[44px]'),
  ).toBe(false);
  click('search');
  const input = host.querySelector<HTMLInputElement>(
    'input[aria-label="terminal.surface.search"]',
  )!;
  expect(input.classList.contains('h-7')).toBe(true);
  expect(input.classList.contains('h-[44px]')).toBe(false);
  for (const label of [
    'terminal.surface.case',
    'terminal.surface.regex',
    'terminal.surface.previous',
    'terminal.surface.next',
    'common.close',
  ]) {
    expect(
      host
        .querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!
        .classList.contains('size-[44px]'),
    ).toBe(false);
  }
  const paste = new Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(paste, 'clipboardData', {
    value: { getData: () => 'a\nb' },
  });
  act(() => term.element.dispatchEvent(paste));
  for (const button of host.querySelectorAll<HTMLButtonElement>(
    '[role="group"] button',
  )) {
    expect(button.classList.contains('h-[44px]')).toBe(false);
  }
});

it('keeps keyboard focus on Ctrl while opening and closing the letter picker', () => {
  touch();
  const ctrl = host.querySelector<HTMLButtonElement>('[aria-label="Ctrl"]')!;
  ctrl.focus();
  tap('Ctrl');
  expect(ctrl.getAttribute('aria-pressed')).toBe('true');
  expect(document.activeElement).toBe(ctrl);
  tap('Ctrl');
  expect(ctrl.getAttribute('aria-pressed')).toBe('false');
  expect(document.activeElement).toBe(ctrl);
});

it('returns focus to Ctrl after choosing a letter with a selection', () => {
  touch();
  termHasSelection = true;
  tap('Ctrl');
  const letter = host.querySelector<HTMLButtonElement>(
    '[aria-label="Ctrl+A"]',
  )!;
  letter.focus();
  act(() => letter.click());
  expect(term.input).toHaveBeenLastCalledWith('\x01', false);
  expect(document.activeElement).toBe(
    host.querySelector<HTMLButtonElement>('[aria-label="Ctrl"]'),
  );
});

it('wraps all 26 Ctrl letters in a grid and sends one-shot Ctrl+Z', () => {
  touch();
  termHasSelection = false;
  tap('Ctrl');
  expect(host.querySelectorAll('[aria-label^="Ctrl+"]')).toHaveLength(26);
  const strip = host.querySelector('[aria-label="Ctrl+A"]')!.parentElement!;
  expect(strip.className).toContain('grid');
  expect(strip.className).toContain('minmax(44px,1fr)');
  expect(strip.className).not.toContain('overflow-x-auto');
  tap('Ctrl+Z');
  expect(term.input).toHaveBeenLastCalledWith('\x1a', true);
  expect(host.querySelector('[aria-label="Ctrl+Z"]')).toBeNull();
});

it('shares the multiline paste preview and invalidates reads when IME starts', async () => {
  touch();
  const read = Promise.withResolvers<string>();
  vi.stubGlobal('navigator', {
    clipboard: {
      readText: vi
        .fn()
        .mockReturnValueOnce(read.promise)
        .mockResolvedValue('a\nb'),
    },
  });
  render();
  click('paste');
  act(() => {
    term.element.dispatchEvent(new CompositionEvent('compositionstart'));
  });
  act(() => {
    term.element.dispatchEvent(new CompositionEvent('compositionend'));
  });
  await act(async () => read.resolve('late'));
  await act(async () => click('paste'));
  expect(host.querySelector('pre')?.textContent).toBe('a\nb');
  tap('Ctrl+C');
  expect(term.input).not.toHaveBeenCalled();
  expect(term.paste).not.toHaveBeenCalled();
  act(() =>
    host
      .querySelector<HTMLButtonElement>('[role="group"] button:last-child')!
      .click(),
  );
  expect(term.paste).toHaveBeenCalledExactlyOnceWith('a\nb');
});

it('keeps Ctrl+C for the PTY and routes search keys without typing into it', () => {
  expect(key('c', true)).toBe(false);
  expect(key('F', true, true)).toBe(true);
  const input = host.querySelector('input')!;
  expect(document.activeElement).toBe(input);
  act(() => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!.call(input, 'needle');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  expect(host.textContent).toContain('1/3');
  click('case');
  click('regex');
  key('Enter');
  key('Enter', false, true);
  expect(next).toHaveBeenLastCalledWith(
    'needle',
    expect.objectContaining({
      caseSensitive: true,
      regex: true,
      incremental: false,
    }),
  );
  expect(previous).toHaveBeenCalledOnce();
  const clearSelectionCallsBeforeInvalid =
    term.clearSelection.mock.calls.length;
  setQuery('[');
  expect(host.textContent).toContain('terminal.surface.invalid');
  expect(term.clearSelection.mock.calls.length).toBe(
    clearSelectionCallsBeforeInvalid + 1,
  );
  key('Escape');
  expect(host.querySelector('input')).toBeNull();
  expect(term.focus).toHaveBeenCalled();
  click('clear');
  expect(term.clear).toHaveBeenCalledOnce();
});

it('previews even a trailing newline, dismisses on disconnect and never replays a late clipboard read', async () => {
  const event = new Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'clipboardData', {
    value: { getData: () => 'echo hello\r' },
  });
  act(() => {
    term.element.dispatchEvent(event);
  });
  expect(event.defaultPrevented).toBe(true);
  expect(host.querySelector('pre')?.textContent).toBe('echo hello\r');
  expect(term.paste).not.toHaveBeenCalled();
  render('reconnecting');
  render();
  expect(host.querySelector('pre')).toBeNull();
  const read = Promise.withResolvers<string>();
  vi.stubGlobal('navigator', { clipboard: { readText: () => read.promise } });
  render();
  click('paste');
  render('restoring');
  render();
  await act(async () => read.resolve('late'));
  expect(term.paste).not.toHaveBeenCalled();
  act(() => {
    term.element.dispatchEvent(event);
  });
  act(() =>
    host
      .querySelector<HTMLButtonElement>('[role="group"] button:last-child')!
      .click(),
  );
  expect(term.paste).toHaveBeenCalledExactlyOnceWith('echo hello\r');
});

it('replaces a staged multiline paste with newer multiline text', () => {
  stagePaste('echo first\r');
  expect(host.querySelector('pre')?.textContent).toBe('echo first\r');
  stagePaste('echo corrected\r');
  expect(host.querySelector('pre')?.textContent).toBe('echo corrected\r');
  expect(term.paste).not.toHaveBeenCalled();
});

it('copies via the execCommand fallback and returns focus to the terminal', async () => {
  vi.stubGlobal('navigator', {});
  const originalExec = document.execCommand;
  const copied: string[] = [];
  const exec = vi.fn(() => {
    copied.push(document.querySelector('textarea')?.value ?? '');
    return true;
  });
  Object.defineProperty(document, 'execCommand', {
    configurable: true,
    value: exec,
  });
  try {
    select();
    await act(async () => {
      host
        .querySelector<HTMLButtonElement>(
          'button[aria-label="terminal.surface.copy"]',
        )!
        .click();
    });
    expect(exec).toHaveBeenCalledWith('copy');
    expect(copied).toEqual(['selected text']);
    expect(host.textContent).toContain('terminal.surface.copied');
    expect(term.focus).toHaveBeenCalledExactlyOnceWith();
  } finally {
    if (originalExec === undefined) {
      delete (document as unknown as { execCommand?: unknown }).execCommand;
    } else {
      Object.defineProperty(document, 'execCommand', {
        configurable: true,
        value: originalExec,
      });
    }
  }
});

it('closes only the search row from its X while keeping a staged paste preview', () => {
  key('F', true, true);
  expect(host.querySelector('input')).not.toBeNull();
  const event = new Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'clipboardData', {
    value: { getData: () => 'echo hello\r' },
  });
  act(() => term.element.dispatchEvent(event));
  expect(host.querySelector('pre')?.textContent).toBe('echo hello\r');
  act(() =>
    host
      .querySelector<HTMLButtonElement>('button[aria-label="common.close"]')!
      .click(),
  );
  expect(host.querySelector('input')).toBeNull();
  expect(host.querySelector('pre')?.textContent).toBe('echo hello\r');
});

it('toggles the find row from the find button without dismissing a preview', () => {
  key('F', true, true);
  expect(host.querySelector('input')).not.toBeNull();
  click('search');
  expect(host.querySelector('input')).toBeNull();
  expect(
    host
      .querySelector('button[aria-label="terminal.surface.search"]')
      ?.getAttribute('aria-expanded'),
  ).toBe('false');
  click('search');
  expect(host.querySelector('input')).not.toBeNull();
  const event = new Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'clipboardData', {
    value: { getData: () => 'echo hello\r' },
  });
  act(() => term.element.dispatchEvent(event));
  click('search');
  expect(host.querySelector('input')).toBeNull();
  expect(host.querySelector('pre')).not.toBeNull();
  click('search');
  expect(host.querySelector('input')).not.toBeNull();
  expect(document.activeElement).toBe(host.querySelector('input'));
  expect(host.querySelector('pre')).not.toBeNull();
});

it('focuses search input when opened while a paste preview is staged', () => {
  stagePaste('echo hello\r');
  expect(host.querySelector('pre')).not.toBeNull();
  expect(document.activeElement).toBe(
    host.querySelector('[role="group"] button'),
  );
  expect(key('F', true, true)).toBe(true);
  expect(host.querySelector('pre')?.textContent).toBe('echo hello\r');
  expect(document.activeElement).toBe(host.querySelector('input'));
});

it('closes Find on Escape without discarding a staged paste', () => {
  stagePaste('echo hello\r');
  expect(key('F', true, true)).toBe(true);
  expect(key('Escape')).toBe(true);
  expect(host.querySelector('input')).toBeNull();
  expect(host.querySelector('pre')?.textContent).toBe('echo hello\r');
  expect(document.activeElement).toBe(
    host.querySelector('[role="group"] button'),
  );
});

it('leaves Cmd+V and editable-field copy native while copying from the terminal', async () => {
  const readText = vi.fn();
  const writeText = vi.fn(async () => {});
  vi.stubGlobal('navigator', { clipboard: { readText, writeText } });
  expect(key('v', false, false, { metaKey: true, code: 'KeyV' })).toBe(false);
  expect(readText).not.toHaveBeenCalled();
  expect(key('F', true, true)).toBe(true);
  const input = host.querySelector('input')!;
  expect(document.activeElement).toBe(input);
  expect(key('f', false, false, { metaKey: true, code: 'KeyF' })).toBe(true);
  expect(host.querySelector('input')).toBe(input);

  writeText.mockClear();
  term.focus.mockClear();
  expect(key('c', false, false, { metaKey: true, code: 'KeyC' })).toBe(false);
  expect(key(NON_LATIN_C, true, true, { code: 'KeyC' })).toBe(false);
  await act(async () => {});
  expect(writeText).not.toHaveBeenCalled();
  expect(term.focus).not.toHaveBeenCalled();

  act(() =>
    host
      .querySelector<HTMLButtonElement>('button[aria-label="common.close"]')!
      .click(),
  );
  expect(host.querySelector('input')).toBeNull();
  termHasSelection = true;
  writeText.mockClear();
  term.focus.mockClear();
  const textarea = document.createElement('textarea');
  term.element.appendChild(textarea);
  try {
    expect(
      key('c', false, false, { metaKey: true, code: 'KeyC' }, textarea),
    ).toBe(true);
    await act(async () => {});
    expect(writeText).toHaveBeenCalledWith('selected text');
    expect(term.focus).toHaveBeenCalled();

    writeText.mockClear();
    expect(key(NON_LATIN_C, true, true, { code: 'KeyC' }, textarea)).toBe(true);
    await act(async () => {});
    expect(writeText).toHaveBeenCalledWith('selected text');
  } finally {
    textarea.remove();
  }
});

it('opens find via the physical KeyF fallback on non-Latin layouts', () => {
  expect(host.querySelector('input')).toBeNull();
  expect(key(NON_LATIN_F, true, true, { code: 'KeyF' })).toBe(true);
  expect(host.querySelector('input')).not.toBeNull();
});

it('leaves DOM selections outside the terminal to native copy', async () => {
  const writeText = vi.fn(async () => {});
  vi.stubGlobal('navigator', { clipboard: { writeText } });
  stagePaste('echo hello\r');
  const pre = host.querySelector('pre')!;
  const range = document.createRange();
  range.selectNodeContents(pre);
  const selection = window.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(range);
  try {
    expect(key('c', false, false, { metaKey: true, code: 'KeyC' }, pre)).toBe(
      false,
    );
    await act(async () => {});
    expect(writeText).not.toHaveBeenCalled();

    selection.removeAllRanges();
    termHasSelection = false;
    expect(key('c', false, false, { metaKey: true, code: 'KeyC' }, host)).toBe(
      false,
    );
    await act(async () => {});
    expect(writeText).not.toHaveBeenCalled();
  } finally {
    selection.removeAllRanges();
  }
});

it('pastes single-line text directly and blocks it while a preview is staged', () => {
  stagePaste('echo single');
  expect(term.paste).toHaveBeenCalledExactlyOnceWith('echo single');
  expect(term.focus).toHaveBeenCalled();

  term.paste.mockClear();
  term.focus.mockClear();
  stagePaste('echo staged\nnext');
  expect(host.querySelector('pre')?.textContent).toBe('echo staged\nnext');
  stagePaste('echo blocked');
  expect(term.paste).not.toHaveBeenCalled();
  expect(host.querySelector('pre')?.textContent).toBe('echo staged\nnext');
});

it('strips control bytes and bracketed-paste markers before pasting', () => {
  stagePaste('echo\u0003 ok\u001b[201~');
  expect(term.paste).toHaveBeenCalledExactlyOnceWith('echo ok');

  term.paste.mockClear();
  stagePaste('line1\nline2\u001b[200~');
  expect(host.querySelector('pre')?.textContent).toBe('line1\nline2');
  act(() =>
    host
      .querySelector<HTMLButtonElement>('[role="group"] button:last-child')!
      .click(),
  );
  expect(term.paste).toHaveBeenCalledExactlyOnceWith('line1\nline2');
});

it('disables paste when clipboard reads are unavailable and keeps copy usable', () => {
  vi.stubGlobal('navigator', {});
  render();
  const paste = host.querySelector<HTMLButtonElement>(
    'button[aria-label="terminal.surface.paste"]',
  )!;
  const copyPath = host.querySelector<HTMLButtonElement>(
    'button[aria-label^="terminal.surface.copyPath:"]',
  )!;
  expect(paste.disabled).toBe(true);
  expect(copyPath.disabled).toBe(false);
});

it('reports clipboard read and write failures', async () => {
  const readText = vi.fn(async () => {
    throw new Error('denied');
  });
  vi.stubGlobal('navigator', { clipboard: { readText } });
  render();
  click('paste');
  await act(async () => {});
  expect(host.textContent).toContain('terminal.surface.clipboard');
  expect(term.paste).not.toHaveBeenCalled();

  const writeText = vi.fn(async () => {
    throw new Error('denied');
  });
  vi.stubGlobal('navigator', { clipboard: { writeText } });
  render();
  await act(async () => {
    host
      .querySelector<HTMLButtonElement>(
        'button[aria-label^="terminal.surface.copyPath:"]',
      )!
      .click();
  });
  expect(host.textContent).toContain('terminal.surface.clipboard');
});

it('clears search decorations and selection on empty query and disposes the addon on close', () => {
  key('F', true, true);
  const instance = searchInstances.at(-1)!;
  expect(instance).toBeDefined();
  select();
  setQuery('needle');
  termHasSelection = true;
  instance.clearDecorations.mockClear();
  term.clearSelection.mockClear();
  setQuery('');
  expect(term.clearSelection).toHaveBeenCalledOnce();
  expect(term.hasSelection()).toBe(false);
  expect(instance.clearDecorations).toHaveBeenCalledTimes(2);
  act(() =>
    host
      .querySelector<HTMLButtonElement>('button[aria-label="common.close"]')!
      .click(),
  );
  expect(host.querySelector('input')).toBeNull();
  expect(instance.dispose).toHaveBeenCalledOnce();
});

it('keeps focus in an open find row when copying', async () => {
  const textarea = document.createElement('textarea');
  term.element.appendChild(textarea);
  term.focus.mockImplementation(() => textarea.focus());
  const writeText = vi.fn(async () => {});
  vi.stubGlobal('navigator', { clipboard: { writeText } });
  try {
    click('search');
    const find = host.querySelector('input')!;
    expect(document.activeElement).toBe(find);
    termHasSelection = true;
    select();
    term.focus.mockClear();
    await act(async () => {
      host
        .querySelector<HTMLButtonElement>(
          'button[aria-label="terminal.surface.copy"]',
        )!
        .click();
    });
    expect(document.activeElement).toBe(find);
    expect(term.focus).not.toHaveBeenCalled();
  } finally {
    textarea.remove();
    term.focus.mockReset();
  }
});

it('restarts the copy feedback timeout when the same message repeats', async () => {
  vi.useFakeTimers();
  const writeText = vi.fn(async () => {});
  vi.stubGlobal('navigator', { clipboard: { writeText } });
  const copyPath = host.querySelector<HTMLButtonElement>(
    'button[aria-label^="terminal.surface.copyPath:"]',
  )!;
  await act(async () => copyPath.click());
  expect(host.textContent).toContain('terminal.surface.copied');
  act(() => vi.advanceTimersByTime(1500));
  await act(async () => copyPath.click());
  act(() => vi.advanceTimersByTime(600));
  expect(host.textContent).toContain('terminal.surface.copied');
  act(() => vi.advanceTimersByTime(1500));
  expect(host.textContent).not.toContain('terminal.surface.copied');
});

it('keeps focus in Find when a pending copy finishes', async () => {
  const textarea = document.createElement('textarea');
  term.element.appendChild(textarea);
  term.focus.mockImplementation(() => textarea.focus());
  const write = Promise.withResolvers<void>();
  vi.stubGlobal('navigator', { clipboard: { writeText: () => write.promise } });
  try {
    select();
    click('copy');
    click('search');
    const find = host.querySelector('input');
    expect(document.activeElement).toBe(find);
    await act(async () => write.resolve());
    expect(document.activeElement).toBe(find);
    expect(host.textContent).toContain('terminal.surface.copied');
  } finally {
    textarea.remove();
    term.focus.mockReset();
  }
});
