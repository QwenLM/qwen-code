// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fitMock = vi.hoisted(() => vi.fn());
const xtermMock = vi.hoisted(() => ({
  options: {} as Record<string, unknown>,
  cols: 80,
  rows: 24,
  loadAddon: vi.fn(),
  open: vi.fn(),
  resize: vi.fn(),
  write: vi.fn((_text: string, callback?: () => void) => callback?.()),
  writeln: vi.fn(),
  focus: vi.fn(),
  blur: vi.fn(),
  refresh: vi.fn(),
  dispose: vi.fn(),
  onData: vi.fn(() => ({ dispose: vi.fn() })),
  parser: { registerCsiHandler: vi.fn(() => ({ dispose: vi.fn() })) },
}));

vi.mock('@xterm/xterm', () => ({ Terminal: vi.fn(() => xtermMock) }));
vi.mock('@xterm/addon-fit', () => ({
  FitAddon: vi.fn(() => ({ fit: fitMock })),
}));
vi.mock('@xterm/xterm/css/xterm.css?inline', () => ({ default: '' }));

import { I18nProvider } from '../../i18n';
import { ManagedRightPanel } from './ManagedRightPanel';
import { ManagedTerminalPanel } from './ManagedTerminalPanel';
import {
  MANAGED_RIGHT_PANEL_WIDTH_STORAGE_KEY,
  defaultManagedRightPanelKind,
  readPersistedManagedPanelSession,
  writePersistedManagedPanelSession,
} from './use-managed-right-panel-layout';
import {
  flushManagedPanel as flush,
  stubMatchMedia,
} from './managed-right-panel.test-helpers';
import type {
  ManagedAgentProvider,
  ManagedAgentTerminalProvider,
} from './managed-agent-provider';

class FakeWebSocket {
  static readonly OPEN = 1;
  static readonly CONNECTING = 0;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static instances: FakeWebSocket[] = [];
  readyState = FakeWebSocket.OPEN;
  sent: Array<string | Uint8Array> = [];
  closed = false;
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev: { code: number; reason: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  binaryType = 'arraybuffer';

  constructor(public readonly url: string) {
    FakeWebSocket.instances.push(this);
    queueMicrotask(() => this.onopen?.());
  }

  send(data: string | Uint8Array) {
    this.sent.push(data);
  }

  close() {
    this.closed = true;
    this.readyState = FakeWebSocket.CLOSED;
  }
}

describe('V2 managed right panel layout, transcript-only reachability, and embedded terminal detach vs release', () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    window.localStorage.clear();
    FakeWebSocket.instances = [];
    stubMatchMedia(true);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('supports docked drag/keyboard resize beyond 420px, docked fullscreen with Escape exit, and reload persistence', async () => {
    const provider = {
      storageKey: 'v2-host',
      getTranscript: vi.fn().mockResolvedValue({
        events: [],
        lastEventId: 0,
        olderCursor: null,
      }),
    } as unknown as ManagedAgentProvider;

    const renderPanel = async (
      props: { interactive?: boolean; initialKind?: string } = {},
    ) => {
      await act(async () => {
        root.render(
          <I18nProvider language="en">
            <ManagedRightPanel
              provider={provider}
              running={false}
              sessionId="sess-layout"
              clientId="c1"
              initialKind={props.initialKind}
              interactive={props.interactive ?? true}
              persistSessionState
              onClose={vi.fn()}
            />
          </I18nProvider>,
        );
        await flush();
      });
    };

    // Transcript-only session picks trajectory by default via host helper.
    expect(
      defaultManagedRightPanelKind(provider, {
        canSend: true,
        canCancel: false,
        artifacts: false,
        diagnostics: false,
        terminal: false,
      }),
    ).toBe('trajectory');

    await renderPanel({ initialKind: 'trajectory' });
    const aside = document.body.querySelector<HTMLElement>(
      'aside[aria-label="Right panel"]',
    );
    expect(aside).toBeTruthy();
    expect(aside!.style.width).toBe('500px');

    const separator =
      document.body.querySelector<HTMLElement>('[role="separator"]');
    expect(separator).toBeTruthy();
    expect(separator!.getAttribute('aria-valuenow')).toBe('500');

    // Keyboard resize widens past the old 420px lock and persists width.
    await act(async () => {
      separator!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }),
      );
      await flush();
    });
    expect(separator!.getAttribute('aria-valuenow')).toBe('516');
    expect(
      window.localStorage.getItem(MANAGED_RIGHT_PANEL_WIDTH_STORAGE_KEY),
    ).toBe('516');

    // Docked fullscreen button toggles fullscreen, Escape exits back to 516px.
    const fullscreenBtn = [...document.body.querySelectorAll('button')].find(
      (b) => b.getAttribute('aria-label')?.toLowerCase().includes('full'),
    );
    expect(fullscreenBtn).toBeTruthy();
    await act(async () => {
      fullscreenBtn!.click();
      await flush();
    });
    expect(
      document.body.querySelector('[data-managed-right-panel-fullscreen]'),
    ).toBeTruthy();

    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      );
      await flush();
    });
    expect(
      document.body.querySelector('[data-managed-right-panel-fullscreen]'),
    ).toBeNull();
    expect(
      document.body
        .querySelector<HTMLElement>('[role="separator"]')
        ?.getAttribute('aria-valuenow'),
    ).toBe('516');

    // Switching away from Managed mode exits docked fullscreen automatically.
    const fullscreenBtnAgain = [
      ...document.body.querySelectorAll('button'),
    ].find((b) => b.getAttribute('aria-label')?.toLowerCase().includes('full'));
    expect(fullscreenBtnAgain).toBeTruthy();
    await act(async () => {
      fullscreenBtnAgain!.click();
      await flush();
    });
    expect(
      document.body.querySelector('[data-managed-right-panel-fullscreen]'),
    ).toBeTruthy();
    // A topmost modal dialog's bubble-phase Escape handler (preventDefault)
    // takes priority over shrinking the fullscreen panel.
    const modalChild = document.createElement('div');
    document.body.appendChild(modalChild);
    const modalEscape = (event: KeyboardEvent) => event.preventDefault();
    modalChild.addEventListener('keydown', modalEscape);
    await act(async () => {
      modalChild.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Escape',
          bubbles: true,
          cancelable: true,
        }),
      );
      await flush();
    });
    expect(
      document.body.querySelector('[data-managed-right-panel-fullscreen]'),
    ).toBeTruthy();
    modalChild.removeEventListener('keydown', modalEscape);
    modalChild.remove();
    await renderPanel({ interactive: false, initialKind: 'trajectory' });
    expect(
      document.body.querySelector('[data-managed-right-panel-fullscreen]'),
    ).toBeNull();

    // Persisted open state and tabs survive unmount/remount (reload).
    const persisted = readPersistedManagedPanelSession('v2-host:sess-layout');
    expect(persisted?.open).toBe(true);
    expect(persisted?.tabs.map((tab) => tab.kind)).toEqual(['trajectory']);
  });

  function stubTerminal(): ManagedAgentTerminalProvider {
    vi.stubGlobal('WebSocket', FakeWebSocket);
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {}
      },
    );
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      cb(16);
      return 1;
    });
    vi.stubGlobal('cancelAnimationFrame', vi.fn());
    return {
      ticket: vi.fn().mockResolvedValue({
        ticket: 't-1',
        expiresInSeconds: 30,
      }),
      webSocketUrl: vi.fn(
        (sid: string, tid: string) =>
          `ws://127.0.0.1:9999/sessions/${sid}/terminal?terminalId=${tid}`,
      ),
    };
  }

  it('releases a restored terminal closed before its tab is selected', async () => {
    const terminal = stubTerminal();
    const provider = {
      storageKey: 'v2-host',
      terminal,
      toolResults: {
        listArtifacts: vi.fn().mockResolvedValue({ data: [], hasMore: false }),
      },
    } as unknown as ManagedAgentProvider;
    writePersistedManagedPanelSession('v2-host:s-term', {
      open: true,
      activeTabId: 'tool_results:all',
      tabs: [
        { id: 'tool_results:all', kind: 'tool_results' },
        { id: 'terminal', kind: 'terminal' },
      ],
    });
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ManagedRightPanel
            provider={provider}
            reader={provider.toolResults}
            running={false}
            sessionId="s-term"
            terminalId="term-keep-alive"
            clientId="c1"
            persistSessionState
            onClose={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    await act(async () => vi.dynamicImportSettled());
    expect(container.querySelector('[aria-selected="true"]')?.textContent).toBe(
      'Outputs',
    );
    const releasedIds = () =>
      FakeWebSocket.instances.flatMap((socket) =>
        socket.sent
          .filter((frame) => String(frame).includes('"release"'))
          .map(() => new URL(socket.url).searchParams.get('terminalId')),
      );
    expect(releasedIds()).toEqual([]);
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[aria-label="Close Terminal"]')!
        .click();
      await flush();
    });
    expect(releasedIds()).toEqual(['term-keep-alive']);
  });

  it('detaches embedded terminal without sending release on unmount, and sends release only on explicit release', async () => {
    const terminal = stubTerminal();
    let registeredRelease: (() => void) | null = null;

    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ManagedTerminalPanel
            terminal={terminal}
            sessionId="s-term"
            terminalId="term-keep-alive"
            clientId="c1"
            embedded
            releaseOnUnmount={false}
            onRegisterRelease={(fn) => {
              registeredRelease = fn;
            }}
            onClose={vi.fn()}
            restoreFocus={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    await act(async () => vi.dynamicImportSettled());
    await flush();

    // Unmount without explicit release -> socket connects, then detaches only (zero release frames).
    expect(FakeWebSocket.instances.length).toBeGreaterThan(0);
    await act(async () => {
      root.unmount();
      await flush();
    });
    const sentOnDetach = FakeWebSocket.instances.flatMap((ws) => ws.sent);
    expect(
      sentOnDetach.some((frame) => String(frame).includes('"release"')),
    ).toBe(false);

    // Remount and invoke explicit release -> must deterministically send release frame.
    root = createRoot(container);
    FakeWebSocket.instances = [];
    registeredRelease = null;
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ManagedTerminalPanel
            terminal={terminal}
            sessionId="s-term"
            terminalId="term-explicit"
            clientId="c1"
            embedded
            releaseOnUnmount={false}
            onRegisterRelease={(fn) => {
              registeredRelease = fn;
            }}
            onClose={vi.fn()}
            restoreFocus={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    await act(async () => vi.dynamicImportSettled());
    await flush();
    expect(FakeWebSocket.instances.length).toBeGreaterThan(0);
    expect(typeof registeredRelease).toBe('function');
    await act(async () => {
      registeredRelease!();
      await flush();
    });
    const sentOnRelease = FakeWebSocket.instances.flatMap((ws) => ws.sent);
    expect(
      sentOnRelease.some((frame) => String(frame).includes('"release"')),
    ).toBe(true);
  });
});
