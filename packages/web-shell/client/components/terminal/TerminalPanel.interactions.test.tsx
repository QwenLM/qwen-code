// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { describe, expect, it, vi } from 'vitest';
import {
  container,
  connectLiveTerminal,
  FakeWebSocket,
  render,
  root,
  searchAddon,
  setupTerminalPanelHarness,
  terminal,
} from '../../test/terminal-panel-harness';
import { releaseWebTerminal, TerminalPanel } from './TerminalPanel';

describe('TerminalPanel interactions', () => {
  setupTerminalPanelHarness();

  it('previews a selected loopback URL through links.openWeb', async () => {
    terminal.getSelection.mockReturnValue('https://localhost:3000/path');
    const openWeb = vi.fn();
    act(() =>
      root.render(
        <TerminalPanel
          terminalId="terminal:one"
          cwd="/workspace"
          links={{
            baseUrl: 'http://localhost',
            cwd: '/workspace',
            remote: false,
            openWeb,
          }}
        />,
      ),
    );
    await act(async () => vi.dynamicImportSettled());
    const preview = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.includes('https://localhost:3000/path'),
    );
    expect(preview).toBeDefined();
    act(() => preview!.click());
    expect(openWeb).toHaveBeenCalledWith('https://localhost:3000/path');
  });

  it('sends a mobile arrow key sequence through the live socket', async () => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query === '(hover: none) and (pointer: coarse)',
    }));
    const ws = await render();
    connectLiveTerminal(ws);
    const up = container.querySelector<HTMLButtonElement>(
      'button[aria-label="↑"]',
    );
    expect(up).not.toBeNull();
    act(() => up!.click());
    expect(ws.send).toHaveBeenCalled();
    expect(
      new TextDecoder().decode(ws.send.mock.calls.at(-1)![0] as Uint8Array),
    ).toBe('\x1b[A');
  });

  it('clears cached xterm selection coordinates when a selection disappears', async () => {
    terminal.getSelection.mockReturnValue('src/a.ts:4:2');
    act(() =>
      root.render(
        <TerminalPanel
          terminalId="terminal:one"
          cwd="/workspace"
          links={{
            baseUrl: 'http://localhost',
            cwd: '/workspace',
            remote: false,
            openFile: vi.fn(),
          }}
        />,
      ),
    );
    await act(async () => vi.dynamicImportSettled());
    expect(
      container.querySelector('[data-terminal-ai] section'),
    ).not.toBeNull();
    const listener = terminal.onSelectionChange.mock.calls.at(-1)?.[0] as
      | (() => void)
      | undefined;
    expect(listener).toBeDefined();
    terminal.getSelection.mockReturnValue('');
    terminal.hasSelection.mockReturnValue(false);
    act(() => listener!());
    expect(terminal.select).toHaveBeenCalledWith(0, 0, 0);
  });

  it('runs terminal search queries against the mocked search addon', async () => {
    await render();
    const searchButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="terminal.surface.search"]',
    );
    expect(searchButton).not.toBeNull();
    act(() => searchButton!.click());
    const input = container.querySelector<HTMLInputElement>(
      'input[aria-label="terminal.surface.search"]',
    );
    expect(input).not.toBeNull();
    const setValue = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!;
    act(() => {
      setValue.call(input, 'abc');
      input!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    act(() => {
      input!.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Enter',
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(searchAddon.findNext).toHaveBeenCalledWith(
      'abc',
      expect.objectContaining({ incremental: false }),
    );
  });

  it('opens a release-only socket when closing a live terminal without acknowledgement', async () => {
    const ws = await render();
    act(() => ws.open());
    act(() => releaseWebTerminal('terminal:one'));
    expect(ws.send).toHaveBeenCalledWith('\x00{"type":"release"}');
    await act(async () => {});
    expect(FakeWebSocket.instances).toHaveLength(2);
    expect(
      new URL(FakeWebSocket.instances[1]!.url).searchParams.get('release'),
    ).toBe('1');
  });
});
