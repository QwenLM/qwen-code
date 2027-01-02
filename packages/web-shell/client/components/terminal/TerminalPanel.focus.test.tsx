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

import type { TerminalBridge } from './TerminalAi';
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

  function stageBridge(command: string, dismiss = vi.fn()): TerminalBridge {
    return {
      composer: {
        scope: 'session:one',
        enabled: true,
        isCurrent: () => true,
        editor: { current: null },
      } as unknown as TerminalBridge['composer'],
      cwd: '/workspace',
      command,
      dismiss,
    };
  }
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
    expect(document.activeElement).toBe(section);
    outside.remove();
  });
});
