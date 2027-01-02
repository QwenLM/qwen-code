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
  FakeWebSocket,
  root,
  setupTerminalPanelHarness,
  stageBridge,
  terminal,
} from '../../test/terminal-panel-harness';
import { TerminalPanel } from './TerminalPanel';

describe('TerminalPanel', () => {
  setupTerminalPanelHarness();

  it('refocuses the same terminal without reconnecting when selected again', async () => {
    const focus = { current: null as (() => void) | null };
    act(() =>
      root.render(<TerminalPanel terminalId="terminal:one" focusRef={focus} />),
    );
    await act(async () => vi.dynamicImportSettled());
    terminal.focus.mockClear();
    act(() => focus.current?.());
    expect(terminal.focus).toHaveBeenCalledOnce();
    expect(FakeWebSocket.instances).toHaveLength(1);
  });

  it('does not focus through the imperative handle on coarse pointer devices', async () => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query === '(hover: none) and (pointer: coarse)',
    }));
    const focus = { current: null as (() => void) | null };
    act(() =>
      root.render(<TerminalPanel terminalId="terminal:one" focusRef={focus} />),
    );
    await act(async () => vi.dynamicImportSettled());
    terminal.focus.mockClear();
    act(() => focus.current?.());
    expect(terminal.focus).not.toHaveBeenCalled();
  });

  it('does not focus through the imperative handle when inactive', async () => {
    const focus = { current: null as (() => void) | null };
    act(() =>
      root.render(
        <TerminalPanel
          terminalId="terminal:one"
          active={false}
          focusRef={focus}
        />,
      ),
    );
    await act(async () => vi.dynamicImportSettled());
    terminal.focus.mockClear();
    act(() => focus.current?.());
    expect(terminal.focus).not.toHaveBeenCalled();
  });

  it('keeps focus in the command preview when the imperative focus handle runs', async () => {
    const focus = { current: null as (() => void) | null };
    const bridge = stageBridge('echo test');
    act(() =>
      root.render(
        <TerminalPanel
          terminalId="terminal:one"
          cwd="/workspace"
          focusRef={focus}
          bridge={bridge}
        />,
      ),
    );
    await act(async () => vi.dynamicImportSettled());
    const preview = container.querySelector<HTMLTextAreaElement>('textarea')!;
    expect(preview).not.toBeNull();
    const outside = document.createElement('button');
    document.body.append(outside);
    outside.focus();
    terminal.focus.mockClear();
    act(() => focus.current?.());
    expect(terminal.focus).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(preview);
    outside.remove();
  });

  it('focuses the selection overlay when the imperative focus handle runs', async () => {
    terminal.getSelection.mockReturnValue('src/a.ts:4:2');
    const focus = { current: null as (() => void) | null };
    act(() =>
      root.render(
        <TerminalPanel
          terminalId="terminal:one"
          cwd="/workspace"
          focusRef={focus}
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
    const section = container.querySelector<HTMLElement>(
      '[data-terminal-ai] section',
    )!;
    expect(section).not.toBeNull();
    const outside = document.createElement('button');
    document.body.append(outside);
    outside.focus();
    terminal.focus.mockClear();
    act(() => focus.current?.());
    expect(terminal.focus).not.toHaveBeenCalled();
    expect(section.contains(document.activeElement)).toBe(true);
    expect(document.activeElement?.tagName).toBe('BUTTON');
    outside.remove();
  });
});
