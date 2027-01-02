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
  hasSelection: () => termHasSelection,
  getSelection: () => 'selected text',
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
function render(status = 'connected') {
  act(() =>
    root.render(
      <TerminalToolbar
        term={term as unknown as Terminal}
        cwd="/start"
        SearchAddon={Search as unknown as typeof SearchAddon}
        active
        status={status}
        scopeRef={{ current: document.body }}
      >
        State
      </TerminalToolbar>,
    ),
  );
}
function select() {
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
