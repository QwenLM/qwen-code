// @vitest-environment jsdom
/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const workspace = vi.hoisted(() => ({ baseUrl: 'http://localhost' }));
const uiMock = vi.hoisted(() => ({ locale: 'en', theme: 'light' }));
const availabilityMock = vi.hoisted(() => ({
  enabled: false,
  available: true,
  resumes: new Set<() => void>(),
  listeners: new Set<() => void>(),
  controller: {
    getSnapshot: () =>
      availabilityMock.available ? 'available' : 'unavailable',
    subscribe: (listener: () => void) => {
      availabilityMock.listeners.add(listener);
      return () => availabilityMock.listeners.delete(listener);
    },
    check: vi.fn(async () => {}),
    waitUntilAvailable: vi.fn(
      () =>
        new Promise<void>((resolve) => {
          availabilityMock.resumes.add(resolve);
        }),
    ),
  },
}));
vi.mock('../../daemon/availability-context', () => ({
  useDaemonAvailabilityController: () =>
    availabilityMock.enabled ? availabilityMock.controller : undefined,
}));
vi.mock('../../daemon/availability', () => ({
  findDaemonAvailability: () =>
    availabilityMock.enabled ? availabilityMock.controller : undefined,
}));

const fit = vi.hoisted(() => vi.fn());
const { terminal, terminalInstances, createMockTerminal } = vi.hoisted(() => {
  const createMockTerminal = () => ({
    options: {} as Record<string, unknown>,
    cols: 80,
    rows: 24,
    loadAddon: vi.fn(),
    onSelectionChange: vi.fn(() => ({ dispose: vi.fn() })),
    getSelection: vi.fn(() => 'selected\r\nonly'),
    getSelectionPosition: vi.fn(() => ({ end: { y: 1 } })),
    hasSelection: vi.fn(() => false),
    clearSelection: vi.fn(),
    buffer: { active: { viewportY: 0 } },
    paste: vi.fn(),
    clear: vi.fn(),
    element: document.createElement('div'),
    open: vi.fn(),
    resize: vi.fn(),
    write: vi.fn<(text: string, callback?: () => void) => void>(),
    writeln: vi.fn(),
    focus: vi.fn(),
    blur: vi.fn(),
    refresh: vi.fn(),
    dispose: vi.fn(),
    onData: vi.fn((_listener: (data: string) => void) => ({
      dispose: vi.fn(),
    })),
    parser: {
      registerCsiHandler: vi.fn(
        (_id: { final: string }, _handler: () => boolean) => ({
          dispose: vi.fn(),
        }),
      ),
    },
  });
  return {
    terminal: createMockTerminal(),
    terminalInstances: [] as Array<ReturnType<typeof createMockTerminal>>,
    createMockTerminal,
  };
});

vi.mock('@xterm/xterm', () => ({
  Terminal: vi.fn((options: Record<string, unknown>) => {
    const instance = terminalInstances.length ? createMockTerminal() : terminal;
    instance.options = options;
    terminalInstances.push(instance);
    return instance;
  }),
}));
vi.mock('@xterm/addon-fit', () => ({
  FitAddon: vi.fn(() => ({ fit })),
}));
vi.mock('../../themeContext', () => ({
  usePresetId: () =>
    uiMock.theme === 'light'
      ? 'graphite-light'
      : uiMock.theme === 'ink'
        ? 'ink-dark'
        : 'qwen-dark',
}));
vi.mock('../../config/daemon', () => ({ getDaemonToken: () => '' }));
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspace: () => workspace,
}));
vi.mock('../../i18n', () => {
  // A fresh translator bound to the locale at render time, mirroring useI18n
  // rebuilding `t` on a language switch (so a captured `t` stays stale).
  const makeT =
    (locale: string) => (key: string, values?: Record<string, string>) => {
      const en: Record<string, string> = {
        'terminal.notice.exited': `Process exited with code ${values?.['exitCode'] ?? '?'}`,
        'terminal.notice.error': `Error: ${values?.['message'] ?? ''}`,
        'terminal.notice.unknownError': 'Unknown error',
        'terminal.notice.reconnecting': 'Connection lost — reconnecting…',
        'terminal.notice.lost': 'This terminal is no longer available.',
        'terminal.notice.protocolMismatch':
          'Terminal protocol changed; restart the daemon and reload this page.',
      };
      const zh: Record<string, string> = {
        'terminal.notice.reconnecting': '连接已断开，正在重连…',
      };
      return (locale === 'zh-CN' ? zh : en)[key] ?? en[key] ?? key;
    };
  return {
    useI18n: () => ({ language: uiMock.locale, t: makeT(uiMock.locale) }),
  };
});

import { TerminalPanel } from './TerminalPanel';

class FakeWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static readonly instances: FakeWebSocket[] = [];

  readyState = FakeWebSocket.CONNECTING;
  binaryType: BinaryType = 'blob';
  onopen: (() => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  readonly send = vi.fn();
  readonly close = vi.fn((_code?: number, _reason?: string) => {
    this.readyState = FakeWebSocket.CLOSED;
  });

  constructor(
    readonly url: string,
    readonly protocols?: string | string[],
  ) {
    FakeWebSocket.instances.push(this);
  }

  open(): void {
    this.readyState = FakeWebSocket.OPEN;
    this.onopen?.();
  }

  message(data: string | Blob | ArrayBuffer): void {
    this.onmessage?.({ data } as MessageEvent);
  }

  closeWith(code: number, reason = ''): void {
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.({ code, reason } as CloseEvent);
  }
}

describe('TerminalPanel', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    availabilityMock.enabled = false;
    availabilityMock.available = true;
    availabilityMock.resumes.clear();
    availabilityMock.listeners.clear();
    terminalInstances.length = 0;
    terminal.getSelection.mockReturnValue('selected\r\nonly');
    workspace.baseUrl = 'http://localhost';
    uiMock.locale = 'en';
    uiMock.theme = 'light';
    FakeWebSocket.instances.length = 0;
    vi.stubGlobal('WebSocket', FakeWebSocket);
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {}
      },
    );
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      callback(16);
      return 1;
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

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
