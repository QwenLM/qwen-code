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
    hasSelection: vi.fn(() => true),
    clearSelection: vi.fn(),
    textarea: document.createElement('textarea'),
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

import { Terminal } from '@xterm/xterm';
import type { TerminalBridge } from './TerminalAi';
import {
  releaseDetachedWebTerminal,
  releaseWebTerminal,
  TerminalPanel,
} from './TerminalPanel';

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

  closeWith(code: number): void {
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.({ code } as CloseEvent);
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

  const onUnavailable = vi.fn();
  const onLive = vi.fn();

  async function render(
    active = true,
    bridge?: TerminalBridge,
  ): Promise<FakeWebSocket> {
    act(() => {
      root.render(
        <TerminalPanel
          terminalId="terminal:one"
          cwd="/workspace"
          active={active}
          onUnavailable={onUnavailable}
          onLive={onLive}
          bridge={bridge}
        />,
      );
    });
    await act(async () => vi.dynamicImportSettled());
    return FakeWebSocket.instances[0]!;
  }

  function renderWithBridge(bridge: TerminalBridge): Promise<FakeWebSocket> {
    return render(true, bridge);
  }

  function connectLiveTerminal(ws: FakeWebSocket): void {
    act(() => ws.open());
    act(() => {
      ws.message(
        '\x00{"type":"snapshot","replay":true,"handlesPrimaryDa":false}',
      );
      ws.message(new ArrayBuffer(0));
      terminalInstances[1]!.write.mock.calls[0]![1]!();
    });
  }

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

  it('shows link-only selection actions and keeps toolbar and card out of drawer drag', async () => {
    terminal.getSelection.mockReturnValue('src/a.ts:4:2');
    const openFile = vi.fn();
    act(() => {
      root.render(
        <TerminalPanel
          terminalId="terminal:one"
          cwd="/workspace"
          links={{
            baseUrl: 'http://localhost',
            cwd: '/workspace',
            remote: false,
            openFile,
          }}
        />,
      );
    });
    await act(async () => vi.dynamicImportSettled());
    expect(
      container
        .querySelector('[data-web-terminal]')
        ?.hasAttribute('data-vaul-no-drag'),
    ).toBe(true);
    const status = container.querySelector('[data-terminal-status]');
    expect(status).not.toBeNull();
    expect(status!.closest('[data-vaul-no-drag]')).not.toBeNull();
    expect(container.textContent).not.toContain('Add to chat');
    expect(container.textContent).not.toContain('Ask AI');
    expect(container.textContent).not.toContain('Check for secrets');
    const section = container.querySelector('section');
    expect(section).not.toBeNull();
    expect(section!.closest('[data-terminal-viewport]')).not.toBeNull();
    expect(section!.closest('[data-terminal-ai]')).not.toBeNull();
    const copy = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent === 'code.copy',
    );
    expect(copy).toBeDefined();
    expect(copy!.closest('[data-vaul-no-drag]')).not.toBeNull();
    const preview = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('/workspace/src/a.ts:4:2'),
    );
    expect(preview).toBeDefined();
    expect(preview!.closest('[data-vaul-no-drag]')).not.toBeNull();
    const enter = new KeyboardEvent('keydown', {
      key: 'Enter',
      bubbles: true,
      cancelable: true,
    });
    act(() => preview!.dispatchEvent(enter));
    expect(enter.defaultPrevented).toBe(false);
    act(() => preview!.click());
    expect(openFile).toHaveBeenCalledExactlyOnceWith('src/a.ts', {
      line: 4,
      column: 2,
    });
  });

  it('restores terminal focus when a link-only overlay unmounts', async () => {
    terminal.getSelection.mockReturnValue('src/a.ts:4');
    act(() => {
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
      );
    });
    await act(async () => vi.dynamicImportSettled());
    const preview = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('/workspace/src/a.ts:4'),
    );
    expect(preview).toBeDefined();
    act(() => preview!.focus());
    expect(document.activeElement).toBe(preview);
    terminal.focus.mockClear();
    act(() => {
      root.render(<TerminalPanel terminalId="terminal:one" cwd="/workspace" />);
    });
    expect(terminal.focus).toHaveBeenCalled();
  });

  it('does not restore terminal focus when a touch overlay unmounts', async () => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query === '(hover: none) and (pointer: coarse)',
    }));
    terminal.getSelection.mockReturnValue('src/a.ts:4');
    act(() => {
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
      );
    });
    await act(async () => vi.dynamicImportSettled());
    const preview = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('/workspace/src/a.ts:4'),
    );
    expect(preview).toBeDefined();
    act(() => preview!.focus());
    expect(document.activeElement).toBe(preview);
    terminal.focus.mockClear();
    act(() => {
      root.render(<TerminalPanel terminalId="terminal:one" cwd="/workspace" />);
    });
    expect(terminal.focus).not.toHaveBeenCalled();
  });

  it('releases a terminal closed before its runtime loads without attaching', async () => {
    act(() => root.render(<TerminalPanel terminalId="terminal:one" />));
    expect(FakeWebSocket.instances).toHaveLength(0);
    expect(container.querySelector('[role="status"]')).not.toBeNull();

    act(() => {
      releaseWebTerminal('terminal:one');
      root.render(null);
    });
    await act(async () => vi.dynamicImportSettled());

    expect(terminalInstances).toHaveLength(0);
    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(
      new URL(FakeWebSocket.instances[0]!.url).searchParams.get('release'),
    ).toBe('1');
  });

  it('waits for shared recovery without rebuilding the terminal and releases detached PTYs on recovery', async () => {
    availabilityMock.enabled = true;
    availabilityMock.available = false;
    await render();
    expect(FakeWebSocket.instances).toHaveLength(0);
    act(() => container.querySelector('button')!.click());
    expect(availabilityMock.controller.check).toHaveBeenCalledWith(true);
    releaseDetachedWebTerminal('http://localhost', 'detached');
    expect(FakeWebSocket.instances).toHaveLength(0);
    act(() => vi.advanceTimersByTime(60_000));
    expect(FakeWebSocket.instances).toHaveLength(0);
    expect(terminalInstances).toHaveLength(1);
    expect(terminal.writeln).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining('Connection lost'),
    );
    await act(async () => {
      availabilityMock.available = true;
      for (const resume of availabilityMock.resumes) resume();
      availabilityMock.resumes.clear();
    });
    expect(FakeWebSocket.instances).toHaveLength(2);
    expect(
      new URL(FakeWebSocket.instances[1]!.url).searchParams.get('release'),
    ).toBe('1');
    expect(terminalInstances).toHaveLength(1);
    expect(terminal.dispose).not.toHaveBeenCalled();
  });

  it('closes a live socket when the shared daemon becomes unavailable', async () => {
    availabilityMock.enabled = true;
    const ws = await render();
    act(() => ws.open());
    act(() => {
      availabilityMock.available = false;
      for (const listener of availabilityMock.listeners) listener();
    });
    expect(ws.close).toHaveBeenCalled();
    expect(FakeWebSocket.instances).toHaveLength(1);
  });

  it('checks an unexpected close once and parks websocket retries until shared recovery', async () => {
    availabilityMock.enabled = true;
    const ws = await render();
    act(() => ws.open());
    availabilityMock.controller.check.mockImplementationOnce(async () => {
      availabilityMock.available = false;
    });
    await act(async () => {
      ws.closeWith(1006);
    });
    await act(async () => {
      vi.advanceTimersByTime(60_000);
    });
    expect(availabilityMock.controller.check).toHaveBeenCalledTimes(1);
    expect(FakeWebSocket.instances).toHaveLength(1);
    await act(async () => {
      availabilityMock.available = true;
      for (const resume of availabilityMock.resumes) resume();
      availabilityMock.resumes.clear();
    });
    expect(FakeWebSocket.instances).toHaveLength(2);
    expect(terminalInstances).toHaveLength(1);
  });

  it.each([false, true])(
    'preserves a release across outage and component removal (late close: %s)',
    async (lateClose) => {
      availabilityMock.enabled = true;
      const ws = await render();
      act(() => ws.open());
      availabilityMock.available = false;
      if (lateClose) ws.close();
      else {
        await act(async () => ws.closeWith(1006));
        await act(async () => vi.advanceTimersByTimeAsync(500));
      }
      act(() => {
        releaseWebTerminal('terminal:one');
        root.render(null);
      });
      if (lateClose) await act(async () => ws.closeWith(1006));
      await act(async () => vi.advanceTimersByTimeAsync(60_000));
      expect(FakeWebSocket.instances).toHaveLength(1);
      await act(async () => {
        availabilityMock.available = true;
        for (const resume of availabilityMock.resumes) resume();
        availabilityMock.resumes.clear();
      });
      expect(FakeWebSocket.instances).toHaveLength(2);
      expect(
        new URL(FakeWebSocket.instances[1]!.url).searchParams.get('release'),
      ).toBe('1');
    },
  );

  it('parks a failed detached release and finishes it once the daemon recovers', async () => {
    availabilityMock.enabled = true;
    releaseDetachedWebTerminal(
      'http://localhost',
      'terminal:detached',
      '/workspace',
    );
    availabilityMock.controller.check.mockImplementationOnce(async () => {
      availabilityMock.available = false;
    });
    await act(async () => FakeWebSocket.instances[0]!.closeWith(1006));
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(FakeWebSocket.instances).toHaveLength(1);
    await act(async () => {
      availabilityMock.available = true;
      for (const resume of availabilityMock.resumes) resume();
      availabilityMock.resumes.clear();
    });
    expect(FakeWebSocket.instances).toHaveLength(2);
    await act(async () => FakeWebSocket.instances[1]!.closeWith(4004));
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(FakeWebSocket.instances).toHaveLength(2);
  });

  it('does not claim touch keyboard focus at mount, restore or tab activation', async () => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query === '(hover: none) and (pointer: coarse)',
    }));
    const ws = await render();
    expect(terminal.focus).not.toHaveBeenCalled();
    act(() => ws.open());
    const interrupt = container.querySelector<HTMLButtonElement>(
      '[aria-label="Ctrl+C"]',
    )!;
    expect(interrupt.disabled).toBe(true);
    act(() => {
      ws.message(
        '\x00{"type":"snapshot","replay":true,"handlesPrimaryDa":false}',
      );
      ws.message(new ArrayBuffer(0));
      terminalInstances[1]!.write.mock.calls[0]![1]!();
    });
    expect(interrupt.disabled).toBe(false);
    await render(false);
    expect(interrupt.disabled).toBe(true);
    await render();
    expect(interrupt.disabled).toBe(false);
    expect(terminalInstances[1]!.focus).not.toHaveBeenCalled();
  });

  it('focuses the terminal on desktop after mount and snapshot restore', async () => {
    const ws = await render();
    expect(terminal.focus).toHaveBeenCalledOnce();
    act(() => ws.open());
    terminal.focus.mockClear();
    act(() => {
      ws.message(
        '\x00{"type":"snapshot","replay":true,"handlesPrimaryDa":false}',
      );
      ws.message(new ArrayBuffer(0));
      terminalInstances[1]!.write.mock.calls[0]![1]!();
    });
    expect(terminalInstances[1]!.focus).toHaveBeenCalledOnce();
  });

  it('reserves the visual viewport inset only on active touch terminals', async () => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query === '(hover: none) and (pointer: coarse)',
    }));
    const originalVisualViewport = Object.getOwnPropertyDescriptor(
      window,
      'visualViewport',
    );
    Object.defineProperty(window, 'visualViewport', {
      configurable: true,
      value: {
        height: 400,
        width: 390,
        offsetTop: 0,
        offsetLeft: 0,
        scale: 1,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      },
    });
    const rectSpy = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockImplementation(function (this: HTMLElement) {
        const rect = this.hasAttribute('data-web-terminal')
          ? { bottom: 844, height: 844, right: 390, width: 390 }
          : {};
        return {
          top: 0,
          left: 0,
          x: 0,
          y: 0,
          bottom: 0,
          height: 0,
          right: 0,
          width: 0,
          ...rect,
          toJSON: () => ({}),
        } as DOMRect;
      });
    try {
      await render();
      const panel = container.querySelector<HTMLElement>(
        '[data-web-terminal]',
      )!;
      expect(panel.style.paddingBottom).toBe(
        'var(--web-shell-visual-viewport-inset-bottom, 0px)',
      );
      expect(
        panel.style.getPropertyValue(
          '--web-shell-visual-viewport-inset-bottom',
        ),
      ).toBe('444px');
      expect(panel.hasAttribute('data-visual-viewport-occluded')).toBe(true);

      await render(false);
      expect(
        panel.style.getPropertyValue(
          '--web-shell-visual-viewport-inset-bottom',
        ),
      ).toBe('');
      expect(panel.hasAttribute('data-visual-viewport-occluded')).toBe(false);
    } finally {
      rectSpy.mockRestore();
      if (originalVisualViewport) {
        Object.defineProperty(window, 'visualViewport', originalVisualViewport);
      } else {
        delete (window as { visualViewport?: unknown }).visualViewport;
      }
    }
  });

  it('does not reserve the touch inset on desktop', async () => {
    const originalVisualViewport = Object.getOwnPropertyDescriptor(
      window,
      'visualViewport',
    );
    Object.defineProperty(window, 'visualViewport', {
      configurable: true,
      value: {
        height: 400,
        width: 390,
        offsetTop: 0,
        offsetLeft: 0,
        scale: 1,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      },
    });
    const rectSpy = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockImplementation(function (this: HTMLElement) {
        const rect = this.hasAttribute('data-web-terminal')
          ? { bottom: 844, height: 844, right: 390, width: 390 }
          : {};
        return {
          top: 0,
          left: 0,
          x: 0,
          y: 0,
          bottom: 0,
          height: 0,
          right: 0,
          width: 0,
          ...rect,
          toJSON: () => ({}),
        } as DOMRect;
      });
    try {
      await render();
      const panel = container.querySelector<HTMLElement>(
        '[data-web-terminal]',
      )!;
      expect(panel.style.paddingBottom).toBe('');
      expect(
        panel.style.getPropertyValue(
          '--web-shell-visual-viewport-inset-bottom',
        ),
      ).toBe('');
      expect(panel.hasAttribute('data-visual-viewport-occluded')).toBe(false);
    } finally {
      rectSpy.mockRestore();
      if (originalVisualViewport) {
        Object.defineProperty(window, 'visualViewport', originalVisualViewport);
      } else {
        delete (window as { visualViewport?: unknown }).visualViewport;
      }
    }
  });

  it('uses 44px touch targets for the reconnecting retry action', async () => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query === '(hover: none) and (pointer: coarse)',
    }));
    const ws = await render();
    act(() => ws.open());
    act(() => {
      ws.message(
        '\x00{"type":"snapshot","replay":true,"handlesPrimaryDa":false}',
      );
      ws.message(new ArrayBuffer(0));
      terminalInstances[1]!.write.mock.calls[0]![1]!();
      ws.closeWith(1006);
    });
    expect(
      container
        .querySelector('[data-terminal-status]')
        ?.getAttribute('data-terminal-status'),
    ).toBe('reconnecting');
    const retry = container.querySelector<HTMLButtonElement>('button')!;
    expect(retry.classList.contains('h-[44px]')).toBe(true);
    expect(retry.classList.contains('min-w-[44px]')).toBe(true);
  });

  it('uses 44px touch targets for the restart action', async () => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query === '(hover: none) and (pointer: coarse)',
    }));
    const ws = await render();
    const restart = vi.fn();
    act(() => {
      root.render(
        <TerminalPanel
          terminalId="terminal:one"
          cwd="/workspace"
          onRestart={restart}
        />,
      );
    });
    act(() => {
      ws.open();
      ws.message(
        '\x00{"type":"snapshot","replay":true,"handlesPrimaryDa":true}',
      );
      ws.message(new ArrayBuffer(0));
      ws.message('\x00{"type":"exit","exitCode":7}');
      ws.closeWith(4000);
      terminalInstances[1]!.write.mock.calls[0]![1]!();
    });
    const button = container.querySelector<HTMLButtonElement>(
      '[aria-label="terminal.surface.restart"]',
    )!;
    expect(button.classList.contains('h-[44px]')).toBe(true);
    expect(button.classList.contains('min-w-[44px]')).toBe(true);
  });

  it('keeps binary PTY output distinct from text control frames', async () => {
    const ws = await render();
    act(() => ws.open());
    act(() => {
      ws.message(
        '\x00{"type":"snapshot","replay":true,"handlesPrimaryDa":false}',
      );
      ws.message(new ArrayBuffer(0));
      terminalInstances[1]!.write.mock.calls[0]?.[1]?.();
    });
    const restored = terminalInstances[1]!;

    await act(async () => {
      ws.message(
        new TextEncoder().encode('\x00{"type":"exit","exitCode":0}').buffer,
      );
      await Promise.resolve();
    });

    expect(restored.write).toHaveBeenCalledWith(
      '\x00{"type":"exit","exitCode":0}',
    );

    const handleInput = restored.onData.mock.calls.at(-1)?.[0];
    ws.send.mockClear();
    act(() => handleInput?.('\x00{"type":"release"}'));
    const sent = ws.send.mock.calls[0]?.[0];
    expect(ArrayBuffer.isView(sent)).toBe(true);
    expect(new TextDecoder().decode(sent as Uint8Array)).toBe(
      '\x00{"type":"release"}',
    );
    act(() => ws.message('\x00{"type":"error","message":"denied"}'));
    expect(restored.writeln).toHaveBeenCalledWith(
      expect.stringContaining('[Error: denied]'),
    );
    ws.send.mockClear();
    act(() => handleInput?.('blocked'));
    expect(ws.send).not.toHaveBeenCalled();
  });

  it.each(['held\r\n', ''])(
    'replays failed-session output %j without a protocol mismatch',
    async (output) => {
      const ws = await render();
      act(() => {
        ws.open();
        ws.message(
          '\x00{"type":"snapshot","replay":true,"handlesPrimaryDa":false}',
        );
      });
      expect(terminalInstances).toHaveLength(1);

      act(() => ws.message(new TextEncoder().encode(output).buffer));
      expect(terminalInstances).toHaveLength(2);
      const restored = terminalInstances[1]!;
      expect(restored.write).toHaveBeenCalledExactlyOnceWith(
        output,
        expect.any(Function),
      );
      expect(terminal.dispose).not.toHaveBeenCalled();

      act(() => {
        ws.message('\x00{"type":"error","message":"resource limit reached"}');
        ws.closeWith(4001);
      });
      expect(restored.writeln).toHaveBeenCalledExactlyOnceWith(
        expect.stringContaining('[Error: resource limit reached]'),
      );
      expect(terminal.writeln).not.toHaveBeenCalled();
      expect(ws.send).not.toHaveBeenCalledWith('\x00{"type":"release"}');
      expect(ws.close).not.toHaveBeenCalled();
      expect(restored.dispose).not.toHaveBeenCalled();

      act(() => restored.write.mock.calls[0]![1]!());
      expect(terminal.dispose).toHaveBeenCalledOnce();
      expect(restored.onData).toHaveBeenCalledOnce();
      await act(async () => vi.advanceTimersByTimeAsync(30_000));
      expect(FakeWebSocket.instances).toHaveLength(1);
      expect(ws.send).not.toHaveBeenCalledWith('\x00{"type":"release"}');
    },
  );

  it('does not reconnect a terminal that was already unavailable at mount', async () => {
    act(() => {
      root.render(
        <TerminalPanel
          terminalId="terminal:one"
          cwd="/workspace"
          unavailable
        />,
      );
    });
    await act(async () => vi.dynamicImportSettled());
    expect(FakeWebSocket.instances).toHaveLength(0);
    expect(container.textContent).toContain(
      'This terminal is no longer available.',
    );
  });

  it('keeps the mounted surface but stays inert after becoming unavailable', async () => {
    const ws = await render();
    const count = terminalInstances.length;
    act(() => {
      root.render(
        <TerminalPanel
          terminalId="terminal:one"
          cwd="/workspace"
          unavailable
        />,
      );
    });
    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(ws.close).not.toHaveBeenCalled();
    expect(terminalInstances).toHaveLength(count);
    expect(terminalInstances[0]!.dispose).not.toHaveBeenCalled();

    act(() => {
      root.render(
        <TerminalPanel
          terminalId="terminal:one"
          cwd="/workspace"
          enabled={false}
          unavailable
        />,
      );
    });
    act(() => {
      root.render(
        <TerminalPanel
          terminalId="terminal:one"
          cwd="/workspace"
          unavailable
        />,
      );
    });
    expect(FakeWebSocket.instances).toHaveLength(1);
    const pane = container.querySelector('[data-terminal-container]')!;
    expect(pane.children).toHaveLength(1);
    expect(pane.firstElementChild?.getAttribute('role')).toBe('status');
    expect(container.textContent).toContain(
      'This terminal is no longer available.',
    );
  });

  it('keeps a reconnect eligible and restores it without reporting unavailable', async () => {
    const ws = await render();
    act(() => ws.open());
    act(() => ws.closeWith(1006));
    await act(async () => vi.advanceTimersByTimeAsync(500));
    const next = FakeWebSocket.instances[1]!;
    act(() => {
      next.open();
      next.message(
        '\x00{"type":"snapshot","replay":true,"handlesPrimaryDa":false}',
      );
      next.message(new ArrayBuffer(0));
      terminalInstances[1]!.write.mock.calls[0]![1]!();
    });
    expect(terminalInstances[0]!.dispose).toHaveBeenCalledOnce();
    expect(onUnavailable).not.toHaveBeenCalled();
  });

  it('keeps a transient error close retryable', async () => {
    const ws = await render();
    act(() => ws.open());
    act(() => {
      ws.message(
        '\x00{"type":"snapshot","replay":true,"handlesPrimaryDa":false}',
      );
      ws.message(new ArrayBuffer(0));
      terminalInstances[1]!.write.mock.calls[0]![1]!();
      ws.message(
        '\x00{"type":"error","message":"Terminal input backpressure"}',
      );
      ws.closeWith(1013);
    });
    expect(onUnavailable).not.toHaveBeenCalled();
    await act(async () => vi.advanceTimersByTimeAsync(500));
    expect(FakeWebSocket.instances).toHaveLength(2);
    const next = FakeWebSocket.instances[1]!;
    act(() => next.open());
    act(() => {
      next.message(
        '\x00{"type":"snapshot","replay":true,"handlesPrimaryDa":false}',
      );
      next.message(new ArrayBuffer(0));
      terminalInstances[2]!.write.mock.calls[0]![1]!();
    });
    const restored = terminalInstances[2]!;
    const handler = restored.onData.mock.calls.at(-1)?.[0];
    next.send.mockClear();
    act(() => handler?.('after retry'));
    expect(next.send).toHaveBeenCalledOnce();
    expect(new TextDecoder().decode(next.send.mock.calls[0]![0])).toBe(
      'after retry',
    );
  });

  it('keeps the retry control mounted while scheduled reconnect attempts connect', async () => {
    const ws = await render();
    const retryButton = () =>
      Array.from(container.querySelectorAll('button')).find(
        (button) => button.textContent?.trim() === 'common.retry',
      );
    act(() => ws.open());
    act(() => ws.closeWith(1006));
    expect(retryButton()).toBeDefined();
    for (const delay of [500, 1000, 2000]) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(delay);
      });
      const pending = FakeWebSocket.instances.at(-1)!;
      expect(pending.readyState).toBe(FakeWebSocket.CONNECTING);
      expect(retryButton()).toBeDefined();
      act(() => pending.closeWith(1006));
      expect(retryButton()).toBeDefined();
    }
  });

  it('disables retry while probing an unavailable daemon', async () => {
    availabilityMock.enabled = true;
    availabilityMock.available = false;
    await render();
    const retryButton = () =>
      Array.from(container.querySelectorAll('button')).find(
        (button) => button.textContent?.trim() === 'common.retry',
      ) as HTMLButtonElement | undefined;
    expect(retryButton()?.disabled).toBe(false);
    const check = Promise.withResolvers<void>();
    availabilityMock.controller.check.mockImplementationOnce(
      () => check.promise,
    );
    act(() => retryButton()!.click());
    expect(availabilityMock.controller.check).toHaveBeenCalledWith(true);
    expect(retryButton()?.disabled).toBe(true);
    await act(async () => {
      check.resolve();
    });
    expect(retryButton()?.disabled).toBe(false);
  });

  it('clears live registration on disconnect and on unmount', async () => {
    const disconnect = vi.fn();
    const unmount = vi.fn();
    onLive.mockReturnValueOnce(disconnect).mockReturnValueOnce(unmount);
    const ws = await render();
    const snapshot =
      '\x00{"type":"snapshot","replay":true,"handlesPrimaryDa":false,"exited":false}';
    act(() => ws.open());
    act(() => ws.message(snapshot));
    expect(disconnect).not.toHaveBeenCalled();
    act(() => ws.closeWith(1006));
    expect(disconnect).toHaveBeenCalledOnce();
    await act(async () => vi.advanceTimersByTimeAsync(500));
    const next = FakeWebSocket.instances[1]!;
    act(() => {
      next.open();
      next.message(snapshot);
      ws.closeWith(1006);
    });
    await act(async () => vi.advanceTimersByTimeAsync(1000));
    expect(FakeWebSocket.instances).toHaveLength(2);
    expect(unmount).not.toHaveBeenCalled();
    act(() => root.render(null));
    expect(unmount).toHaveBeenCalledOnce();
    act(() => next.closeWith(1006));
    expect(unmount).toHaveBeenCalledOnce();
    expect(disconnect).toHaveBeenCalledOnce();
  });

  it('reports exit before close and ignores late restore', async () => {
    const ws = await render();
    act(() => ws.open());
    act(() => {
      ws.message(
        '\x00{"type":"snapshot","replay":true,"handlesPrimaryDa":false,"exited":true}',
      );
      ws.message(new ArrayBuffer(0));
      ws.message('\x00{"type":"exit","exitCode":0}');
    });
    expect(onUnavailable).toHaveBeenCalledExactlyOnceWith(
      'terminal:one',
      true,
      true,
    );
    expect(onLive).not.toHaveBeenCalled();
    act(() => terminalInstances[1]!.write.mock.calls[0]![1]!());
    expect(onUnavailable).toHaveBeenCalledOnce();
  });

  it('does not flag a live exit after user input as a replayed exit', async () => {
    const ws = await render();
    act(() => ws.open());
    act(() => {
      ws.message(
        '\x00{"type":"snapshot","replay":true,"handlesPrimaryDa":false,"exited":false}',
      );
      ws.message(new ArrayBuffer(0));
      terminalInstances[1]!.write.mock.calls[0]![1]!();
    });
    act(() => terminalInstances[1]!.onData.mock.calls[0]![0]('exit\r'));
    act(() => ws.message('\x00{"type":"exit","exitCode":0}'));
    expect(onUnavailable).toHaveBeenCalledExactlyOnceWith('terminal:one', true);
    expect(onLive).toHaveBeenCalledExactlyOnceWith('terminal:one');
  });

  it('does not flag an exit after reconnecting to a live shell as a replayed exit', async () => {
    const ws = await render();
    act(() => ws.open());
    act(() => {
      ws.message(
        '\x00{"type":"snapshot","replay":true,"handlesPrimaryDa":false,"exited":false}',
      );
      ws.message(new TextEncoder().encode('REVIEW_DONE\r\n').buffer);
      terminalInstances[1]!.write.mock.calls[0]![1]!();
    });
    act(() => ws.message('\x00{"type":"exit","exitCode":7}'));
    expect(onUnavailable).toHaveBeenCalledExactlyOnceWith('terminal:one', true);
    expect(onLive).toHaveBeenCalledExactlyOnceWith('terminal:one');
  });

  it('reports a non-retryable failure on close and ignores late restore', async () => {
    const ws = await render();
    act(() => ws.open());
    act(() => {
      ws.message(
        '\x00{"type":"snapshot","replay":true,"handlesPrimaryDa":false}',
      );
      ws.message(new ArrayBuffer(0));
      ws.message('\x00{"type":"error","message":"resource limit reached"}');
    });
    expect(onUnavailable).not.toHaveBeenCalled();
    act(() => ws.closeWith(4001));
    expect(onUnavailable).toHaveBeenCalledExactlyOnceWith('terminal:one', true);
    act(() => terminalInstances[1]!.write.mock.calls[0]![1]!());
    expect(onUnavailable).toHaveBeenCalledOnce();
  });

  it.each([4000, 4001, 4002, 4004])(
    'does not reconnect after non-retryable close code %s',
    async (code) => {
      const ws = await render();
      act(() => ws.open());
      act(() => ws.closeWith(code));
      expect(onUnavailable).toHaveBeenCalledExactlyOnceWith(
        'terminal:one',
        true,
      );
      await act(async () => vi.advanceTimersByTimeAsync(30_000));
      expect(FakeWebSocket.instances).toHaveLength(1);
    },
  );

  it('confirms an unacknowledged connecting release without reconnecting a PTY', async () => {
    const ws = await render();
    act(() => releaseWebTerminal('terminal:one'));

    act(() => ws.open());
    expect(ws.send).toHaveBeenCalledWith('\x00{"type":"release"}');
    act(() => ws.closeWith(1000));
    expect(FakeWebSocket.instances).toHaveLength(2);
    expect(
      new URL(FakeWebSocket.instances[1]!.url).searchParams.get('release'),
    ).toBe('1');
    await act(async () => FakeWebSocket.instances[1]!.closeWith(4004));
    await act(async () => vi.advanceTimersByTimeAsync(30_000));
    expect(FakeWebSocket.instances).toHaveLength(2);
  });

  it('drops old input before, during and after reconnect replay', async () => {
    const ws = await render();
    act(() => ws.open());
    act(() => ws.closeWith(1006));

    expect(terminal.writeln).toHaveBeenCalledWith(
      expect.stringContaining('Connection lost'),
    );
    expect(terminal.dispose).not.toHaveBeenCalled();
    await act(async () => vi.advanceTimersByTimeAsync(500));
    expect(FakeWebSocket.instances).toHaveLength(2);
    act(() => FakeWebSocket.instances[1]!.open());
    const reconnected = FakeWebSocket.instances[1]!;
    act(() => {
      reconnected.message(
        '\x00{"type":"snapshot","replay":true,"handlesPrimaryDa":true}',
      );
      reconnected.message(
        new TextEncoder().encode('history\x1b]11;?\x07').buffer,
      );
      reconnected.message(new TextEncoder().encode('live\x1b]11;?\x07').buffer);
    });
    const restored = terminalInstances[1]!;
    expect(restored.write.mock.calls.map(([text]) => text)).toEqual([
      'history\x1b]11;?\x07',
      'live\x1b]11;?\x07',
    ]);
    expect(restored.onData).not.toHaveBeenCalled();
    const oldInput = terminal.onData.mock.calls[0]![0];
    reconnected.send.mockClear();
    act(() => oldInput('k'));
    expect(reconnected.send).not.toHaveBeenCalled();
    expect(terminal.dispose).not.toHaveBeenCalled();

    act(() => restored.write.mock.calls[0]![1]!());
    expect(terminal.dispose).toHaveBeenCalledOnce();
    expect(restored.onData).toHaveBeenCalledOnce();
    expect(restored.parser.registerCsiHandler.mock.calls[0]![1]()).toBe(true);
    act(() => oldInput('late'));
    expect(
      reconnected.send.mock.calls.filter(([data]) => ArrayBuffer.isView(data)),
    ).toHaveLength(0);
    act(() => restored.onData.mock.calls[0]![0]('live reply'));
    expect(
      new TextDecoder().decode(reconnected.send.mock.calls.at(-1)![0]),
    ).toBe('live reply');
  });

  it('allows first-connection queries and leaves DA to the browser without a server responder', async () => {
    const ws = await render();
    act(() => {
      ws.open();
      ws.message(
        '\x00{"type":"snapshot","replay":false,"handlesPrimaryDa":false}',
      );
      ws.message(new TextEncoder().encode('\x1b[c').buffer);
    });
    const next = terminalInstances[1]!;
    expect(next.onData).toHaveBeenCalledOnce();
    expect(next.parser.registerCsiHandler.mock.calls[0]![1]()).toBe(false);
    act(() => next.onData.mock.calls[0]![0]('\x1b[?1;2c'));
    expect(new TextDecoder().decode(ws.send.mock.calls.at(-1)![0])).toBe(
      '\x1b[?1;2c',
    );
  });

  it('disposes an interrupted replay and ignores its late write callback', async () => {
    const ws = await render();
    act(() => {
      ws.open();
      ws.message(
        '\x00{"type":"snapshot","replay":true,"handlesPrimaryDa":true}',
      );
      ws.message(new TextEncoder().encode('history').buffer);
      ws.closeWith(1006);
    });
    const next = terminalInstances[1]!;
    expect(next.dispose).toHaveBeenCalledOnce();
    act(() => next.write.mock.calls[0]![1]!());
    expect(terminal.dispose).not.toHaveBeenCalled();
    expect(next.onData).not.toHaveBeenCalled();
    await act(async () => vi.advanceTimersByTimeAsync(500));
    act(() => {
      FakeWebSocket.instances[1]!.open();
      FakeWebSocket.instances[1]!.closeWith(1006);
    });
    expect(terminal.writeln).toHaveBeenCalledOnce();
  });

  it('rejects an old server that does not mark the snapshot boundary', async () => {
    const ws = await render();
    act(() => {
      ws.open();
      ws.message(new TextEncoder().encode('unmarked history').buffer);
    });
    expect(ws.send).toHaveBeenCalledWith('\x00{"type":"release"}');
    expect(ws.send.mock.invocationCallOrder.at(-1)).toBeLessThan(
      ws.close.mock.invocationCallOrder[0]!,
    );
    expect(ws.close).toHaveBeenCalledWith(4002, 'Terminal protocol mismatch');
    act(() => ws.closeWith(4002));
    expect(onUnavailable).toHaveBeenCalledExactlyOnceWith('terminal:one', true);
    // The localized restart notice is a named deliverable; without pinning it
    // the mock's `?? key` fallback would silently render the raw key instead.
    expect(terminal.writeln).toHaveBeenCalledWith(
      expect.stringContaining('Terminal protocol changed'),
    );
    const sent = ws.send.mock.calls.length;
    act(() => releaseWebTerminal('terminal:one'));
    expect(ws.send).toHaveBeenCalledTimes(sent);
    // The mismatch branch already released this PTY: the releaseRequested flag
    // must keep release() from opening a second, release-only socket.
    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(terminal.write).not.toHaveBeenCalled();
  });

  it('sends an explicit release control when the tab is closed', async () => {
    const ws = await render();
    act(() => ws.open());

    act(() => releaseWebTerminal('terminal:one'));

    expect(ws.send).toHaveBeenCalledWith('\x00{"type":"release"}');
  });

  it('releases a detached terminal through a release-only socket', () => {
    releaseDetachedWebTerminal(
      'http://localhost/base',
      'terminal:detached',
      '/workspace',
    );

    expect(FakeWebSocket.instances[0]?.url).toBe(
      'ws://localhost/base/terminal?terminalId=terminal%3Adetached&replay=1&cwd=%2Fworkspace&release=1',
    );
  });

  it('does not connect a restored inactive terminal until it is enabled', async () => {
    act(() => {
      root.render(
        <TerminalPanel
          terminalId="terminal:one"
          cwd="/workspace"
          active={false}
          enabled={false}
        />,
      );
    });

    expect(FakeWebSocket.instances).toHaveLength(0);
    act(() => {
      root.render(
        <TerminalPanel
          terminalId="terminal:one"
          cwd="/workspace"
          active
          enabled
        />,
      );
    });
    await act(async () => vi.dynamicImportSettled());
    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(
      new URL(FakeWebSocket.instances[0]!.url).searchParams.has('release'),
    ).toBe(false);
  });

  it('releases a restored terminal that was never enabled', () => {
    act(() => {
      root.render(
        <TerminalPanel
          terminalId="terminal:one"
          cwd="/workspace"
          active={false}
          enabled={false}
        />,
      );
    });

    act(() => releaseWebTerminal('terminal:one'));
    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(
      new URL(FakeWebSocket.instances[0]!.url).searchParams.get('release'),
    ).toBe('1');
  });

  it('releases an exited session through a release handshake', async () => {
    const ws = await render();
    act(() => ws.open());
    act(() => ws.closeWith(4000));

    act(() => releaseWebTerminal('terminal:one'));

    const releaseSocket = FakeWebSocket.instances[1]!;
    expect(new URL(releaseSocket.url).searchParams.get('release')).toBe('1');
    act(() => releaseSocket.open());
    expect(releaseSocket.send).toHaveBeenCalledWith('\x00{"type":"release"}');
    act(() => releaseSocket.closeWith(4004));
    await act(async () => vi.advanceTimersByTimeAsync(30_000));
    expect(FakeWebSocket.instances).toHaveLength(2);
  });

  it('retries a failed release handshake a bounded number of times', async () => {
    const ws = await render();
    act(() => ws.open());
    act(() => ws.closeWith(4000));
    act(() => releaseWebTerminal('terminal:one'));

    act(() => FakeWebSocket.instances[1]!.closeWith(1006));
    await act(async () => vi.advanceTimersByTimeAsync(500));

    expect(FakeWebSocket.instances).toHaveLength(3);
    expect(
      new URL(FakeWebSocket.instances[2]!.url).searchParams.get('release'),
    ).toBe('1');
    await act(async () => FakeWebSocket.instances[2]!.closeWith(1006));
    await act(async () => vi.advanceTimersByTimeAsync(500));
    expect(FakeWebSocket.instances).toHaveLength(4);
    await act(async () => FakeWebSocket.instances[3]!.closeWith(1006));
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(FakeWebSocket.instances).toHaveLength(4);
  });

  it('sends the connection contract and initial terminal size', async () => {
    const ws = await render();

    expect(ws.binaryType).toBe('arraybuffer');
    const url = new URL(ws.url);
    expect(url.pathname).toBe('/terminal');
    expect(url.searchParams.get('terminalId')).toBe('terminal:one');
    expect(url.searchParams.get('cwd')).toBe('/workspace');
    expect(url.searchParams.get('replay')).toBe('1');

    act(() => ws.open());
    expect(ws.send).toHaveBeenCalledWith(
      '\x00{"type":"resize","cols":80,"rows":24}',
    );
  });

  it('uses the configured daemon origin and base path', async () => {
    workspace.baseUrl = 'https://daemon.example/qwen/';
    const ws = await render();
    const url = new URL(ws.url);

    expect(url.origin).toBe('wss://daemon.example');
    expect(url.pathname).toBe('/qwen/terminal');
  });

  it('retries with the original ID and keeps the previous screen until replay finishes', async () => {
    const ws = await render();
    const status = () =>
      container
        .querySelector('[data-terminal-status]')
        ?.getAttribute('data-terminal-status');
    expect(status()).toBe('connecting');
    act(() => ws.open());
    expect(status()).toBe('restoring');
    ws.send.mockClear();
    act(() => terminal.onData.mock.calls[0]![0]('early'));
    expect(ws.send).not.toHaveBeenCalled();
    const snapshot =
      '\x00{"type":"snapshot","replay":true,"handlesPrimaryDa":false}';
    act(() => {
      ws.message(snapshot);
      ws.message(new TextEncoder().encode('previous output').buffer);
      terminalInstances[1]!.write.mock.calls[0]![1]!();
    });
    const previous = terminalInstances[1]!;
    const host = container.querySelector('[data-terminal-container]')!;
    const previousScreen = host.firstElementChild;
    expect(status()).toBe('connected');
    act(() => ws.closeWith(1006));
    expect(status()).toBe('reconnecting');
    const retry = container.querySelector<HTMLButtonElement>('button')!;
    expect(retry.classList.contains('h-[44px]')).toBe(false);
    expect(retry.classList.contains('min-w-[44px]')).toBe(false);
    act(() => retry.click());
    const next = FakeWebSocket.instances[1]!;
    expect(next.url).toBe(ws.url);
    act(() => {
      next.open();
      ws.message('\x00{"type":"exit","exitCode":5}');
      ws.closeWith(1006);
      next.message(snapshot);
      next.message(new TextEncoder().encode('replayed output').buffer);
    });
    await act(async () => vi.advanceTimersByTimeAsync(5000));
    expect(status()).toBe('restoring');
    expect(FakeWebSocket.instances).toHaveLength(2);
    expect(host.firstElementChild).toBe(previousScreen);
    expect(previous.dispose).not.toHaveBeenCalled();
    act(() => terminalInstances[2]!.write.mock.calls[0]![1]!());
    expect(previous.dispose).toHaveBeenCalledOnce();
    expect(host.firstElementChild).not.toBe(previousScreen);
    expect(status()).toBe('connected');
  });

  it('ignores a daemon check from a connection replaced by manual retry', async () => {
    availabilityMock.enabled = true;
    const ws = await render();
    const oldCheck = Promise.withResolvers<void>();
    availabilityMock.controller.check.mockReturnValueOnce(oldCheck.promise);
    act(() => ws.closeWith(1006));
    act(() => container.querySelector('button')!.click());
    const retried = FakeWebSocket.instances[1]!;
    expect(retried.url).toBe(ws.url);

    await act(async () => retried.closeWith(1006));
    await act(async () => oldCheck.resolve());
    await act(async () => vi.advanceTimersByTimeAsync(500));
    expect(FakeWebSocket.instances).toHaveLength(3);
    await act(async () => FakeWebSocket.instances[2]!.closeWith(1006));
    await act(async () => vi.advanceTimersByTimeAsync(999));
    expect(FakeWebSocket.instances).toHaveLength(3);
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(FakeWebSocket.instances).toHaveLength(4);
  });

  it('keeps a replayed exit visible and offers explicit restart', async () => {
    const ws = await render();
    const restart = vi.fn();
    act(() => {
      root.render(
        <TerminalPanel
          terminalId="terminal:one"
          cwd="/workspace"
          onRestart={restart}
        />,
      );
      ws.open();
      ws.message(
        '\x00{"type":"snapshot","replay":true,"handlesPrimaryDa":true}',
      );
      ws.message(new ArrayBuffer(0));
      ws.message('\x00{"type":"exit","exitCode":7}');
      ws.closeWith(4000);
      terminalInstances[1]!.write.mock.calls[0]![1]!();
    });
    expect(
      container.querySelector('[data-terminal-status="exited"]')?.textContent,
    ).toContain('code 7');
    expect(restart).not.toHaveBeenCalled();
    act(() =>
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="terminal.surface.restart"]',
        )!
        .click(),
    );
    expect(restart).toHaveBeenCalledExactlyOnceWith('terminal:one');
  });

  it('offers restart when mounting unavailable without opening a socket', async () => {
    const restart = vi.fn();
    act(() => {
      root.render(
        <TerminalPanel
          terminalId="terminal:one"
          cwd="/workspace"
          unavailable
          onRestart={restart}
        />,
      );
    });
    await act(async () => vi.dynamicImportSettled());
    const button = container.querySelector<HTMLButtonElement>(
      'button[aria-label="terminal.surface.restart"]',
    );
    expect(button).not.toBeNull();
    expect(FakeWebSocket.instances).toHaveLength(0);
    act(() => button!.click());
    expect(restart).toHaveBeenCalledExactlyOnceWith('terminal:one');
    expect(FakeWebSocket.instances).toHaveLength(0);
  });

  it('does not reconnect after an exit control frame', async () => {
    const ws = await render();
    act(() => ws.open());

    act(() => ws.message('\x00{"type":"exit","exitCode":0}'));
    act(() => ws.closeWith(1006));
    await act(async () => vi.advanceTimersByTimeAsync(30_000));

    expect(terminal.writeln).toHaveBeenCalledWith(
      expect.stringContaining('Process exited with code 0'),
    );
    expect(FakeWebSocket.instances).toHaveLength(1);
  });

  it('restores focus when its terminal tab becomes active', async () => {
    const ws = await render(false);
    act(() => ws.open());
    terminal.focus.mockClear();
    terminal.refresh.mockClear();
    fit.mockClear();
    ws.send.mockClear();

    act(() => {
      root.render(
        <TerminalPanel terminalId="terminal:one" cwd="/workspace" active />,
      );
    });

    expect(terminal.focus).toHaveBeenCalledOnce();
    expect(terminal.refresh).toHaveBeenCalledWith(0, 23);
    expect(fit).toHaveBeenCalledOnce();
    expect(ws.send).toHaveBeenCalledWith(
      '\x00{"type":"resize","cols":80,"rows":24}',
    );
  });

  it('blurs and suppresses input while its terminal tab is inactive', async () => {
    const ws = await render();
    act(() => ws.open());
    const handleInput = terminal.onData.mock.calls.at(-1)?.[0];

    act(() => {
      root.render(
        <TerminalPanel
          terminalId="terminal:one"
          cwd="/workspace"
          active={false}
        />,
      );
    });
    ws.send.mockClear();
    act(() => handleInput?.('hidden input'));

    expect(terminal.blur).toHaveBeenCalledOnce();
    expect(ws.send).not.toHaveBeenCalled();
  });

  it('does not release or close the PTY when its tab loses focus', async () => {
    const ws = await render();
    act(() => ws.open());

    act(() => {
      root.render(
        <TerminalPanel
          terminalId="terminal:one"
          cwd="/workspace"
          active={false}
        />,
      );
    });
    act(() => {
      root.render(
        <TerminalPanel terminalId="terminal:one" cwd="/workspace" active />,
      );
    });

    // Losing focus is a visibility change, not a close: the live socket must
    // survive the round-trip without a release frame or a reconnect.
    expect(ws.close).not.toHaveBeenCalled();
    expect(ws.send).not.toHaveBeenCalledWith('\x00{"type":"release"}');
    expect(FakeWebSocket.instances).toHaveLength(1);
  });

  it('renders reconnect notices in the current locale after a language switch', async () => {
    const ws = await render();
    act(() => ws.open());
    uiMock.locale = 'zh-CN';
    act(() => {
      root.render(
        <TerminalPanel terminalId="terminal:one" cwd="/workspace" active />,
      );
    });
    terminal.writeln.mockClear();
    act(() => ws.closeWith(1006));
    expect(terminal.writeln).toHaveBeenCalledWith(
      expect.stringContaining('连接已断开，正在重连…'),
    );
  });

  it('applies a theme switch to the live terminal without a remount', async () => {
    const ws = await render();
    act(() => ws.open());
    const instancesBefore = terminalInstances.length;
    const socketsBefore = FakeWebSocket.instances.length;
    uiMock.theme = 'dark';
    act(() => {
      root.render(
        <TerminalPanel terminalId="terminal:one" cwd="/workspace" active />,
      );
    });
    expect(terminal.options.theme).toEqual(
      expect.objectContaining({ background: '#0a0a0a' }),
    );
    uiMock.theme = 'ink';
    act(() =>
      root.render(
        <TerminalPanel terminalId="terminal:one" cwd="/workspace" active />,
      ),
    );
    expect(terminal.options.theme).toEqual(
      expect.objectContaining({ background: '#0d1625' }),
    );
    expect(terminalInstances.length).toBe(instancesBefore);
    expect(FakeWebSocket.instances.length).toBe(socketsBefore);
  });

  it('passes a visible selection background to xterm in the light theme', async () => {
    // xterm falls back to white rgba(255,255,255,0.3) for an unset
    // selectionBackground, which blends into the white terminal background
    // and leaves text selection invisible in the light theme.
    await render();

    expect(Terminal).toHaveBeenCalledWith(
      expect.objectContaining({
        theme: expect.objectContaining({ selectionBackground: '#bdd8fe' }),
      }),
    );
  });

  it('cancels reconnect backoff immediately when the browser comes back online', async () => {
    vi.useFakeTimers();
    const ws1 = await render();
    act(() => ws1.open());

    // First close schedules 500ms backoff; second close without opening escalates to 1,000ms.
    await act(async () => ws1.closeWith(1006));
    await act(async () => vi.advanceTimersByTimeAsync(500));
    expect(FakeWebSocket.instances).toHaveLength(2);
    const ws2 = FakeWebSocket.instances[1]!;
    await act(async () => ws2.closeWith(1006));
    expect(FakeWebSocket.instances).toHaveLength(2);

    // Mid-backoff, browser regains connectivity -> reconnect immediately without waiting 1,000ms.
    await act(async () => {
      window.dispatchEvent(new Event('online'));
    });
    expect(FakeWebSocket.instances).toHaveLength(3);

    // Backoff delay was also reset to the initial 500ms interval.
    const ws3 = FakeWebSocket.instances[2]!;
    await act(async () => ws3.closeWith(1006));
    await act(async () => vi.advanceTimersByTimeAsync(499));
    expect(FakeWebSocket.instances).toHaveLength(3);
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(FakeWebSocket.instances).toHaveLength(4);
  });

  it('parks on waitUntilAvailable immediately after an unexpected close when daemon is unavailable so recovery reconnects without backoff lag', async () => {
    vi.useFakeTimers();
    availabilityMock.enabled = true;
    const ws = await render();
    act(() => ws.open());

    availabilityMock.controller.check.mockImplementationOnce(async () => {
      availabilityMock.available = false;
    });
    await act(async () => ws.closeWith(1006));

    // Must already be registered on waitUntilAvailable without waiting for RECONNECT_INITIAL_MS.
    expect(availabilityMock.resumes.size).toBe(1);
    expect(FakeWebSocket.instances).toHaveLength(1);

    await act(async () => {
      availabilityMock.available = true;
      for (const resume of availabilityMock.resumes) resume();
      availabilityMock.resumes.clear();
    });
    expect(FakeWebSocket.instances).toHaveLength(2);
  });

  it('positions terminal selection actions inside the terminal viewport below the toolbar', async () => {
    const bridge = stageBridge('');
    bridge.command = undefined;
    await render(true, bridge);
    const section = container.querySelector('section');
    const viewport = container.querySelector('[data-terminal-viewport]');
    const rootElement = container.querySelector('[data-web-terminal]');
    expect(section).not.toBeNull();
    expect(section?.closest('[data-terminal-viewport]')).toBe(viewport);
    expect(viewport?.hasAttribute('data-vaul-no-drag')).toBe(true);
    expect(viewport).not.toBe(rootElement);
    expect(
      viewport?.contains(container.querySelector('[data-terminal-status]')),
    ).toBe(false);
    expect((viewport as HTMLElement).style.position).toBe('relative');
    expect((rootElement as HTMLElement).style.position).not.toBe('relative');
  });

  it('stages the command preview out of flow inside the terminal viewport', async () => {
    await renderWithBridge(stageBridge('echo test'));
    const preview = container.querySelector('[data-terminal-ai] section')!;
    expect(preview).not.toBeNull();
    expect(preview.classList.contains('absolute')).toBe(true);
    expect((preview as HTMLElement).style.bottom).toBe(
      'calc(var(--spacing) * 2)',
    );
    expect(
      container.querySelector('[data-terminal-viewport]')?.contains(preview),
    ).toBe(true);
  });

  it('keeps focus on the staged preview when the terminal connects', async () => {
    const bridge = stageBridge('echo test');
    const ws = await renderWithBridge(bridge);
    const textarea = container.querySelector('textarea');
    expect(document.activeElement).toBe(textarea);
    terminal.focus.mockClear();
    connectLiveTerminal(ws);
    expect(document.activeElement).toBe(textarea);
    expect(terminal.focus).not.toHaveBeenCalled();
    expect(terminalInstances[1]!.focus).not.toHaveBeenCalled();
  });

  it('forwards terminal query replies while the staged preview holds focus', async () => {
    const ws = await renderWithBridge(stageBridge('echo test'));
    const textarea = container.querySelector('textarea');
    expect(document.activeElement).toBe(textarea);
    connectLiveTerminal(ws);
    const next = terminalInstances[1]!;
    ws.send.mockClear();
    act(() => next.onData.mock.calls[0]![0]('\x1b[?1;2c'));
    expect(ws.send).toHaveBeenCalledOnce();
    expect(
      new TextDecoder().decode(ws.send.mock.calls[0]![0] as Uint8Array),
    ).toBe('\x1b[?1;2c');
  });

  it('restores terminal focus when the staged preview unmounts externally', async () => {
    await renderWithBridge(stageBridge('echo test'));
    expect(document.activeElement?.tagName).toBe('TEXTAREA');
    terminal.focus.mockClear();
    await render(true, undefined);
    expect(terminal.focus).toHaveBeenCalled();
  });

  it('fills a staged command into the live PTY as UTF-8 bytes without Enter', async () => {
    const dismiss = vi.fn();
    const bridge = stageBridge('echo 测试', dismiss);
    const ws = await renderWithBridge(bridge);
    connectLiveTerminal(ws);
    ws.send.mockClear();
    const fill = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button'),
    ).find((candidate) => candidate.textContent === 'Fill without Enter');
    expect(fill).toBeDefined();
    act(() => fill!.click());
    expect(ws.send).toHaveBeenCalledOnce();
    const payload = ws.send.mock.calls[0]![0] as Uint8Array;
    expect(ArrayBuffer.isView(payload)).toBe(true);
    expect(new TextDecoder().decode(payload)).toBe('echo 测试');
    expect(new TextDecoder().decode(payload)).not.toMatch(/[\r\n]/);
    expect(dismiss).toHaveBeenCalledOnce();
  });

  it('does not fill or dismiss when the terminal socket is closed', async () => {
    const dismiss = vi.fn();
    const ws = await renderWithBridge(stageBridge('echo test', dismiss));
    connectLiveTerminal(ws);
    ws.send.mockClear();
    ws.readyState = FakeWebSocket.CLOSED;
    const fill = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button'),
    ).find((candidate) => candidate.textContent === 'Fill without Enter');
    act(() => fill!.click());
    expect(ws.send).not.toHaveBeenCalled();
    expect(dismiss).not.toHaveBeenCalled();
  });

  it('does not fill or dismiss after the terminal exits', async () => {
    const dismiss = vi.fn();
    const ws = await renderWithBridge(stageBridge('echo test', dismiss));
    connectLiveTerminal(ws);
    ws.send.mockClear();
    const fill = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button'),
    ).find((candidate) => candidate.textContent === 'Fill without Enter');
    act(() => {
      ws.message('\x00{"type":"exit","exitCode":0}');
      fill!.click();
    });
    expect(ws.send).not.toHaveBeenCalled();
    expect(dismiss).not.toHaveBeenCalled();
  });

  it('leaves terminal copy and search shortcuts to the staged preview field', async () => {
    await renderWithBridge(stageBridge('echo test'));
    const textarea = container.querySelector('textarea')!;
    expect(document.activeElement).toBe(textarea);
    terminal.focus.mockClear();
    for (const init of [
      { key: 'c', metaKey: true, code: 'KeyC' },
      { key: 'f', metaKey: true, code: 'KeyF' },
      { key: 'C', ctrlKey: true, shiftKey: true, code: 'KeyC' },
      { key: 'F', ctrlKey: true, shiftKey: true, code: 'KeyF' },
    ]) {
      const event = new KeyboardEvent('keydown', {
        ...init,
        bubbles: true,
        cancelable: true,
      });
      act(() => textarea.dispatchEvent(event));
      expect(event.defaultPrevented).toBe(false);
    }
    expect(terminal.focus).not.toHaveBeenCalled();
    expect(container.querySelector('input')).toBeNull();
  });

  it('routes terminal copy shortcuts from a focused selection action', async () => {
    const bridge = stageBridge('');
    bridge.command = undefined;
    await render(true, bridge);
    const copy = container.querySelector<HTMLButtonElement>(
      '[data-terminal-ai] section button',
    )!;
    expect(copy).not.toBeNull();
    copy.focus();
    expect(document.activeElement).toBe(copy);
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    terminal.getSelection.mockClear();
    terminal.focus.mockClear();
    const outside = document.createElement('p');
    outside.textContent = 'outside selection';
    document.body.append(outside);
    const range = document.createRange();
    range.selectNodeContents(outside);
    const domSelection = window.getSelection()!;
    domSelection.removeAllRanges();
    domSelection.addRange(range);
    const event = new KeyboardEvent('keydown', {
      key: 'c',
      metaKey: true,
      code: 'KeyC',
      bubbles: true,
      cancelable: true,
    });
    act(() => copy.dispatchEvent(event));
    expect(event.defaultPrevented).toBe(true);
    expect(terminal.getSelection).toHaveBeenCalled();
    await act(async () => {});
    expect(writeText).toHaveBeenCalledWith('selected\r\nonly');
    expect(copy.textContent).toBe('code.copied');
    expect(document.activeElement).toBe(copy);
    expect(terminal.focus).not.toHaveBeenCalled();
    outside.remove();
    domSelection.removeAllRanges();
    const findEvent = new KeyboardEvent('keydown', {
      key: 'f',
      metaKey: true,
      code: 'KeyF',
      bubbles: true,
      cancelable: true,
    });
    act(() => copy.dispatchEvent(findEvent));
    expect(findEvent.defaultPrevented).toBe(true);
    expect(container.querySelector('input')).not.toBeNull();
  });

  it('announces clipboard failure from a focused selection action', async () => {
    const bridge = stageBridge('');
    bridge.command = undefined;
    await render(true, bridge);
    const copy = container.querySelector<HTMLButtonElement>(
      '[data-terminal-ai] section button',
    )!;
    copy.focus();
    const writeText = vi.fn().mockRejectedValue(new Error('denied'));
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    const event = new KeyboardEvent('keydown', {
      key: 'c',
      metaKey: true,
      code: 'KeyC',
      bubbles: true,
      cancelable: true,
    });
    act(() => copy.dispatchEvent(event));
    await act(async () => {});
    expect(writeText).toHaveBeenCalled();
    expect(container.textContent).toContain('terminal.surface.clipboard');
    expect(document.activeElement).toBe(copy);
  });

  it('remounts the staged preview when a new command is staged for the same target', async () => {
    const ws = await renderWithBridge({
      ...stageBridge('echo one'),
      revision: 1,
    });
    connectLiveTerminal(ws);
    expect(container.querySelector('textarea')!.value).toBe('echo one');
    await render(true, { ...stageBridge('echo two'), revision: 2 });
    const restaged = container.querySelector('textarea')!;
    expect(restaged.value).toBe('echo two');
    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        'value',
      )!.set!.call(restaged, 'echo edited');
      restaged.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(restaged.value).toBe('echo edited');
    await render(true, { ...stageBridge('echo two'), revision: 3 });
    expect(container.querySelector('textarea')!.value).toBe('echo two');
    ws.send.mockClear();
    const fill = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button'),
    ).find((candidate) => candidate.textContent === 'Fill without Enter');
    expect(fill).toBeDefined();
    act(() => fill!.click());
    expect(ws.send).toHaveBeenCalledOnce();
    expect(
      new TextDecoder().decode(ws.send.mock.calls[0]![0] as Uint8Array),
    ).toBe('echo two');
  });
});
