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

let root: Root;
let host: HTMLDivElement;
const term = {
  element: document.createElement('div'),
  onSelectionChange: vi.fn(() => ({ dispose: vi.fn() })),
  getSelection: () => 'selected text',
  loadAddon: vi.fn(),
  paste: vi.fn(),
  clear: vi.fn(),
  clearSelection: vi.fn(),
  focus: vi.fn(),
};
const next = vi.fn();
const previous = vi.fn();
class Search {
  findNext = next;
  findPrevious = previous;
  clearDecorations = vi.fn();
  dispose = vi.fn();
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
      >
        State
      </TerminalToolbar>,
    ),
  );
}
function click(label: string) {
  act(() =>
    host
      .querySelector<HTMLButtonElement>(
        `[aria-label="terminal.surface.${label}"]`,
      )!
      .click(),
  );
}
function key(key: string, ctrlKey = false, shiftKey = false) {
  const event = new KeyboardEvent('keydown', {
    key,
    ctrlKey,
    shiftKey,
    cancelable: true,
    bubbles: true,
  });
  act(() => {
    (host.querySelector('input') ?? term.element).dispatchEvent(event);
  });
  return event.defaultPrevented;
}
beforeEach(() => {
  vi.clearAllMocks();
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  render();
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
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
  act(() => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!.call(input, '[');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  expect(host.textContent).toContain('terminal.surface.invalid');
  expect(term.clearSelection).toHaveBeenCalledOnce();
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
