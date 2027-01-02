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
} from '../../test/terminal-panel-harness';
import { TerminalPanel } from './TerminalPanel';

describe('TerminalPanel', () => {
  setupTerminalPanelHarness();

  it.each([
    [1013, '', 'may be starting'],
    [1006, '', 'may be starting'],
    [1013, 'Terminal input backpressure', ''],
    [1013, 'Terminal output backpressure', ''],
    [1013, 'Terminal is being created', 'may be starting'],
    [1006, 'snapshot', ''],
    [
      4001,
      'PTY capacity limit reached (QWEN_PTY_ACTIVE_LIMIT, limit 3): full',
      'Concurrent terminal limit reached',
    ],
    [4001, 'Failed to spawn shell', ''],
  ] as const)(
    'distinguishes capacity signals %s %s',
    async (code, message, notice) => {
      const manage = vi.fn();
      act(() =>
        root.render(
          <TerminalPanel terminalId="terminal:one" onManage={manage} />,
        ),
      );
      await act(async () => vi.dynamicImportSettled());
      const ws = FakeWebSocket.instances[0]!;
      act(() => {
        ws.open();
        if (message === 'snapshot')
          ws.message(
            '\x00{"type":"snapshot","replay":true,"handlesPrimaryDa":false}',
          );
        else if (code === 4001)
          ws.message('\x00' + JSON.stringify({ type: 'error', message }));
        ws.closeWith(code, code === 1013 ? message : '');
      });
      const alert = container.querySelector('[role="alert"]');
      if (!notice) return expect(alert).toBeNull();
      expect(alert?.textContent).toContain(notice);
      const button = alert?.querySelector('button');
      expect(button).toBeInstanceOf(HTMLButtonElement);
      act(() => button!.click());
      expect(manage).toHaveBeenCalledExactlyOnceWith(button);
      expect(FakeWebSocket.instances).toHaveLength(1);
      expect(
        FakeWebSocket.instances.some(
          (instance) =>
            new URL(instance.url).searchParams.get('release') === '1',
        ),
      ).toBe(false);
    },
  );

  it('keeps the busy notice mounted across retry connects until the first frame', async () => {
    const manage = vi.fn();
    act(() =>
      root.render(
        <TerminalPanel terminalId="terminal:one" onManage={manage} />,
      ),
    );
    await act(async () => vi.dynamicImportSettled());
    const first = FakeWebSocket.instances[0]!;
    act(() => {
      first.open();
      first.closeWith(1013, 'Terminal is being created');
    });
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'may have been reached',
    );
    await act(async () => vi.advanceTimersByTimeAsync(500));
    const retry = FakeWebSocket.instances[1]!;
    act(() => retry.open());
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'may have been reached',
    );
    act(() =>
      first.message(
        '\x00{"type":"snapshot","replay":true,"handlesPrimaryDa":false}',
      ),
    );
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'may have been reached',
    );
    act(() =>
      retry.message(
        '\x00{"type":"snapshot","replay":true,"handlesPrimaryDa":false}',
      ),
    );
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it('keeps the busy notice through a manual retry until the first frame', async () => {
    const manage = vi.fn();
    act(() =>
      root.render(
        <TerminalPanel terminalId="terminal:one" onManage={manage} />,
      ),
    );
    await act(async () => vi.dynamicImportSettled());
    const first = FakeWebSocket.instances[0]!;
    act(() => {
      first.open();
      first.closeWith(1013, 'Terminal is being created');
    });
    const retryButton = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === 'common.retry',
    )!;
    act(() => retryButton.click());
    await act(async () => vi.dynamicImportSettled());
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'may have been reached',
    );
    const retry = FakeWebSocket.instances[1]!;
    act(() => retry.open());
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'may have been reached',
    );
    act(() =>
      retry.message(
        '\x00{"type":"snapshot","replay":true,"handlesPrimaryDa":false}',
      ),
    );
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it('shows capacity guidance without a manager and hides it when inactive', async () => {
    act(() => root.render(<TerminalPanel terminalId="terminal:one" />));
    await act(async () => vi.dynamicImportSettled());
    const ws = FakeWebSocket.instances[0]!;
    act(() => {
      ws.open();
      ws.closeWith(1013, 'Terminal is being created');
    });
    const alert = container.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain('may have been reached');
    expect(alert?.querySelector('button')).toBeNull();
    act(() =>
      root.render(<TerminalPanel terminalId="terminal:one" active={false} />),
    );
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it('shows limit guidance without a manager', async () => {
    act(() => root.render(<TerminalPanel terminalId="terminal:one" />));
    await act(async () => vi.dynamicImportSettled());
    const ws = FakeWebSocket.instances[0]!;
    act(() => {
      ws.open();
      ws.message(
        '\x00' +
          JSON.stringify({
            type: 'error',
            message:
              'PTY capacity limit reached (QWEN_PTY_ACTIVE_LIMIT, limit 3): full',
          }),
      );
      ws.closeWith(4001);
    });
    const alert = container.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain('Concurrent terminal limit reached');
    expect(alert?.querySelector('button')).toBeNull();
  });

  it('hides limit guidance while the failed capacity socket becomes reconnecting', async () => {
    act(() => root.render(<TerminalPanel terminalId="terminal:one" />));
    await act(async () => vi.dynamicImportSettled());
    const ws = FakeWebSocket.instances[0]!;
    act(() => {
      ws.open();
      ws.message(
        '\x00' +
          JSON.stringify({
            type: 'error',
            message:
              'PTY capacity limit reached (QWEN_PTY_ACTIVE_LIMIT, limit 3): full',
          }),
      );
    });
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'Concurrent terminal limit reached',
    );
    act(() => ws.closeWith(1006));
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it('hides busy guidance when a retry fails before its first frame', async () => {
    act(() => root.render(<TerminalPanel terminalId="terminal:one" />));
    await act(async () => vi.dynamicImportSettled());
    const first = FakeWebSocket.instances[0]!;
    act(() => {
      first.open();
      first.closeWith(1013, 'Terminal is being created');
    });
    await act(async () => vi.advanceTimersByTimeAsync(500));
    const retry = FakeWebSocket.instances[1]!;
    act(() => retry.open());
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'may have been reached',
    );
    act(() => retry.closeWith(4002));
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it('uses 44px touch targets for the capacity manager action', async () => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query === '(hover: none) and (pointer: coarse)',
    }));
    act(() => {
      root.render(<TerminalPanel terminalId="terminal:one" cwd="/workspace" />);
    });
    await act(async () => vi.dynamicImportSettled());
    const ws = FakeWebSocket.instances[0]!;
    act(() => {
      root.render(
        <TerminalPanel
          terminalId="terminal:one"
          cwd="/workspace"
          onManage={vi.fn()}
        />,
      );
    });
    act(() => {
      ws.open();
      ws.closeWith(1013, 'Terminal is being created');
    });
    const manage = container.querySelector<HTMLButtonElement>(
      '[role="alert"] button',
    )!;
    expect(manage.classList.contains('h-[44px]')).toBe(true);
    expect(manage.classList.contains('min-w-[44px]')).toBe(true);
  });
});
