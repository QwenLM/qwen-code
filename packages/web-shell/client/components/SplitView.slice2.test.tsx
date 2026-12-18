// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as React from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from '../i18n';
import {
  SplitPaneDragHandle,
  SplitPaneMoveButtons,
} from './SplitPaneOrderControls';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

/* eslint-disable @typescript-eslint/no-explicit-any */
let connectionState: any;
let sessionsState: any[];
let otherSessionsState: any[];
let providerMountCounts: Map<string, number>;
let workspaceClient: {
  getStandaloneSession: ReturnType<typeof vi.fn>;
  createOrAttachSession: ReturnType<typeof vi.fn>;
  detachSession: ReturnType<typeof vi.fn>;
};
let reloadPrimaryMock: ReturnType<typeof vi.fn>;
let reloadOtherMock: ReturnType<typeof vi.fn>;

const { writeClipboardTextMock, getDaemonTokenMock } = vi.hoisted(() => ({
  writeClipboardTextMock: vi.fn<(_text: string) => Promise<void>>(),
  getDaemonTokenMock: vi.fn<() => string | undefined>(),
}));

vi.mock('../utils/clipboard', () => ({
  writeClipboardText: writeClipboardTextMock,
}));

vi.mock('../config/daemon', () => ({
  getDaemonToken: getDaemonTokenMock,
}));

const PaneSessionContext = React.createContext<string | undefined>(undefined);

function MockDaemonSessionProvider(props: any) {
  React.useEffect(() => {
    providerMountCounts.set(
      props.sessionId,
      (providerMountCounts.get(props.sessionId) ?? 0) + 1,
    );
  }, [props.sessionId]);
  return (
    <PaneSessionContext.Provider value={props.sessionId}>
      <div
        data-provider-session={props.sessionId}
        data-clientid={props.clientId}
        data-workspace={props.workspaceCwd}
      >
        {props.children}
      </div>
    </PaneSessionContext.Provider>
  );
}

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  DaemonSessionProvider: (props: any) => (
    <MockDaemonSessionProvider {...props} />
  ),
  useConnection: () => connectionState,
  useWorkspace: () => ({
    client: workspaceClient,
    capabilities: connectionState.capabilities,
    workspaceCwd: connectionState.workspaceCwd,
  }),
  useSession: () => {
    const sessionId = React.useContext(PaneSessionContext);
    return {
      connection: { status: 'connected', sessionId, error: undefined },
    };
  },
}));

vi.mock('../hooks/useScopedSessions', () => ({
  useScopedSessions: () => {
    const [settled, setSettled] = React.useState(false);
    const [sessions, setSessions] = React.useState<any[]>(() => sessionsState);
    React.useEffect(() => {
      setSettled(true);
      setSessions([...sessionsState]);
    }, []);
    const reload = React.useCallback(async () => {
      reloadPrimaryMock();
      setSessions([...sessionsState]);
      return sessionsState;
    }, []);
    return {
      sessions,
      reload,
      data: settled ? { sessions } : undefined,
      nextCursor: undefined,
      liveMergeFailed: false,
      truncated: false,
      error: undefined,
      stale: false,
    };
  },
}));

vi.mock('../hooks/useOtherWorkspaceSessions', () => ({
  useOtherWorkspaceSessions: () => ({
    sessions: otherSessionsState,
    loading: false,
    queriedCwds: Array.from(
      new Set(otherSessionsState.map((s) => s.workspaceCwd)),
    ),
    notReadyCwds: [],
    reload: async () => {
      reloadOtherMock();
    },
  }),
}));

vi.mock('./ChatPane', () => ({
  ChatPane: (props: any) => {
    const sessionId = React.useContext(PaneSessionContext);
    const showOrder =
      props.onMovePane &&
      props.paneOrderIndex !== undefined &&
      props.paneOrderCount !== undefined &&
      props.paneOrderCount > 1 &&
      !props.isMaximized;
    return (
      <section
        data-testid="chat-pane"
        data-pane-id={sessionId}
        data-pane-active={props.isActive ? '' : undefined}
        data-maximized={props.isMaximized ? 'true' : 'false'}
      >
        {showOrder && (
          <SplitPaneDragHandle
            title={props.title ?? sessionId ?? ''}
            canMoveEarlier={props.paneOrderIndex > 0}
            canMoveLater={props.paneOrderIndex + 1 < props.paneOrderCount}
            keyboardReorderEnabled={props.keyboardReorderEnabled}
            onMove={props.onMovePane}
            onDragStart={props.onPaneDragStart}
            onDragEnd={props.onPaneDragEnd}
          />
        )}
        <span data-testid="pane-title">{props.title ?? sessionId}</span>
        {showOrder && (
          <SplitPaneMoveButtons
            canMoveEarlier={props.paneOrderIndex > 0}
            canMoveLater={props.paneOrderIndex + 1 < props.paneOrderCount}
            onMove={props.onMovePane}
          />
        )}
        {props.onToggleMaximize && (
          <button
            type="button"
            data-testid="pane-maximize"
            onClick={props.onToggleMaximize}
          >
            max
          </button>
        )}
        <button type="button" data-testid="pane-close" onClick={props.onClose}>
          close
        </button>
      </section>
    );
  },
}));
/* eslint-enable @typescript-eslint/no-explicit-any */

import { SplitView, type SplitViewProps } from './SplitView';

function makeSession(
  id: string,
  displayName: string,
  workspaceCwd = '/repo/primary',
) {
  return {
    sessionId: id,
    displayName,
    workspaceCwd,
    updatedAt: '2026-12-10T10:00:00Z',
  };
}

describe('SplitView slice 2 (layout, resize, reorder, new session, focus, share)', () => {
  let container: HTMLDivElement;
  let root: Root;
  const originalUrl = window.location.href;
  const scrollIntoViewMock = vi.fn();

  beforeEach(() => {
    sessionStorage.clear();
    scrollIntoViewMock.mockReset();
    HTMLElement.prototype.scrollIntoView = scrollIntoViewMock;
    providerMountCounts = new Map();
    reloadPrimaryMock = vi.fn();
    reloadOtherMock = vi.fn();
    writeClipboardTextMock.mockReset();
    writeClipboardTextMock.mockResolvedValue(undefined);
    getDaemonTokenMock.mockReset();
    getDaemonTokenMock.mockReturnValue('secret-bearer-token');

    workspaceClient = {
      getStandaloneSession: vi.fn().mockRejectedValue(new Error('not found')),
      createOrAttachSession: vi.fn(),
      detachSession: vi.fn().mockResolvedValue(undefined),
    };

    connectionState = {
      sessionId: 's1',
      workspaceCwd: '/repo/primary',
      capabilities: {
        features: [],
        workspaces: [
          {
            id: 'ws-primary',
            cwd: '/repo/primary',
            primary: true,
            trusted: true,
          },
        ],
      },
    };
    sessionsState = [
      makeSession('s1', 'One'),
      makeSession('s2', 'Two'),
      makeSession('s3', 'Three'),
      makeSession('s4', 'Four'),
      makeSession('s5', 'Five'),
      makeSession('s6', 'Six'),
    ];
    otherSessionsState = [];

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    act(() => root.unmount());
    container.remove();
    sessionStorage.clear();
    window.history.replaceState({}, '', originalUrl);
  });

  function renderSplit(props: Partial<SplitViewProps> = {}) {
    act(() => {
      root.render(
        <I18nProvider language="en">
          <SplitView onExit={vi.fn()} {...props} />
        </I18nProvider>,
      );
    });
  }

  function paneSlots(): HTMLDivElement[] {
    return Array.from(
      container.querySelectorAll<HTMLDivElement>('[data-pane-session-id]'),
    );
  }

  function paneOrder(): string[] {
    return paneSlots().map((el) => el.getAttribute('data-pane-session-id')!);
  }

  it('does not render a draggable reorder handle when only one pane is open', () => {
    renderSplit({ sessionIds: ['s1'] });
    expect(
      container.querySelector('[data-testid="pane-drag-handle"]'),
    ).toBeNull();
  });

  it('toggles columns/grid layout for 3-6 panes, persists per tab, and preserves solo maximize', () => {
    // 2 panes: toggle stays hidden and layout is columns.
    renderSplit({ sessionIds: ['s1', 's2'] });
    expect(
      container.querySelector('[data-testid="split-layout-grid"]'),
    ).toBeNull();
    const panesEl = container.querySelector<HTMLDivElement>('[data-layout]')!;
    expect(panesEl.getAttribute('data-layout')).toBe('columns');

    // 4 panes: toggle appears; switching to grid yields 2 columns and disables
    // horizontal arrow shortcuts on drag handles while keeping columns enabled.
    renderSplit({ sessionIds: ['s1', 's2', 's3', 's4'] });
    expect(
      container
        .querySelector('[data-testid="pane-drag-handle"]')!
        .getAttribute('aria-keyshortcuts'),
    ).toBe('ArrowLeft ArrowRight');
    const gridBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="split-layout-grid"]',
    )!;
    act(() => gridBtn.click());
    expect(panesEl.getAttribute('data-layout')).toBe('grid');
    expect(panesEl.getAttribute('data-grid-columns')).toBe('2');
    expect(
      container.querySelectorAll('[data-testid="split-view-divider"]'),
    ).toHaveLength(0);
    const gridHandles = container.querySelectorAll<HTMLButtonElement>(
      '[data-testid="pane-drag-handle"]',
    );
    expect(
      Array.from(gridHandles).every(
        (h) => h.getAttribute('aria-keyshortcuts') === null,
      ),
    ).toBe(true);
    act(() => {
      gridHandles[0]!.dispatchEvent(
        new KeyboardEvent('keydown', {
          bubbles: true,
          cancelable: true,
          key: 'ArrowRight',
        }),
      );
    });
    expect(paneOrder()).toEqual(['s1', 's2', 's3', 's4']);

    // 5 panes: auto-expands grid to 3 columns.
    renderSplit({ sessionIds: ['s1', 's2', 's3', 's4', 's5'] });
    expect(panesEl.getAttribute('data-layout')).toBe('grid');
    expect(panesEl.getAttribute('data-grid-columns')).toBe('3');

    // Maximizing switches to solo and hides toggle; restoring returns to grid.
    act(() => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="pane-maximize"]')!
        .click();
    });
    expect(panesEl.getAttribute('data-layout')).toBe('solo');
    expect(
      container.querySelector('[data-testid="split-layout-grid"]'),
    ).toBeNull();

    act(() => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="pane-maximize"]')!
        .click();
    });
    expect(panesEl.getAttribute('data-layout')).toBe('grid');

    // Remount restores persisted grid preference from sessionStorage.
    act(() => root.unmount());
    root = createRoot(container);
    renderSplit({ sessionIds: ['s1', 's2', 's3'] });
    expect(
      container.querySelector('[data-layout]')!.getAttribute('data-layout'),
    ).toBe('grid');
  });

  it('resizes adjacent columns via divider drag, keyboard nudge, and double-click reset', () => {
    renderSplit({ sessionIds: ['s1', 's2', 's3'] });
    const panesEl = container.querySelector<HTMLDivElement>('[data-layout]')!;
    Object.defineProperty(panesEl, 'clientWidth', {
      configurable: true,
      value: 1220,
    });

    const dividers = container.querySelectorAll<HTMLDivElement>(
      '[data-testid="split-view-divider"]',
    );
    expect(dividers).toHaveLength(2);

    // Drag first divider 120px right: s1 widens, s2 narrows, s3 untouched.
    act(() => {
      dividers[0]!.dispatchEvent(
        new MouseEvent('pointerdown', {
          bubbles: true,
          button: 0,
          clientX: 400,
        }),
      );
      window.dispatchEvent(
        new MouseEvent('pointermove', { bubbles: true, clientX: 520 }),
      );
      window.dispatchEvent(new MouseEvent('pointerup', { bubbles: true }));
    });

    const slotsAfterDrag = paneSlots();
    const w0 = Number(slotsAfterDrag[0]!.style.flexGrow);
    const w1 = Number(slotsAfterDrag[1]!.style.flexGrow);
    const w2 = Number(slotsAfterDrag[2]!.style.flexGrow);
    expect(w0).toBeGreaterThan(1);
    expect(w1).toBeLessThan(1);
    expect(w2).toBeCloseTo(1, 5);

    // Skew pane 3 before resetting: without this the third pane is already ~1,
    // so a pair-local reset would also satisfy the assertion below.
    act(() => {
      dividers[1]!.dispatchEvent(
        new KeyboardEvent('keydown', { bubbles: true, key: 'ArrowRight' }),
      );
    });
    expect(Number(paneSlots()[2]!.style.flexGrow)).not.toBeCloseTo(1, 5);

    // Double-click restores equal proportions.
    act(() => {
      dividers[0]!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    });
    for (const slot of paneSlots()) {
      expect(Number(slot.style.flexGrow)).toBeCloseTo(1, 5);
    }

    // Keyboard ArrowRight widens left pane; Home/End jump pair to min/max
    // without disturbing pane 3; Enter resets all panes to equal widths.
    act(() => {
      dividers[0]!.dispatchEvent(
        new KeyboardEvent('keydown', { bubbles: true, key: 'ArrowRight' }),
      );
    });
    expect(Number(paneSlots()[0]!.style.flexGrow)).toBeGreaterThan(1);

    act(() => {
      dividers[0]!.dispatchEvent(
        new KeyboardEvent('keydown', { bubbles: true, key: 'Home' }),
      );
    });
    expect(Number(paneSlots()[0]!.style.flexGrow)).toBeLessThan(1);
    expect(Number(paneSlots()[2]!.style.flexGrow)).toBeCloseTo(1, 5);

    act(() => {
      dividers[0]!.dispatchEvent(
        new KeyboardEvent('keydown', { bubbles: true, key: 'End' }),
      );
    });
    expect(Number(paneSlots()[0]!.style.flexGrow)).toBeGreaterThan(1);
    expect(Number(paneSlots()[2]!.style.flexGrow)).toBeCloseTo(1, 5);

    act(() => {
      dividers[1]!.dispatchEvent(
        new KeyboardEvent('keydown', { bubbles: true, key: 'ArrowRight' }),
      );
    });
    expect(Number(paneSlots()[2]!.style.flexGrow)).not.toBeCloseTo(1, 5);

    act(() => {
      dividers[0]!.dispatchEvent(
        new KeyboardEvent('keydown', { bubbles: true, key: 'Enter' }),
      );
    });
    for (const slot of paneSlots()) {
      expect(Number(slot.style.flexGrow)).toBeCloseTo(1, 5);
    }
  });

  it('reorders panes via move buttons and drag-and-drop with private MIME isolation without remounting DaemonSessionProvider', () => {
    const onPanesChange = vi.fn();

    function ControlledHarness() {
      const [ids, setIds] = React.useState(['s1', 's2', 's3']);
      return (
        <I18nProvider language="en">
          <SplitView
            sessionIds={ids}
            onPanesChange={(next) => {
              onPanesChange(next);
              setIds(next);
            }}
            onExit={vi.fn()}
          />
        </I18nProvider>
      );
    }

    act(() => root.render(<ControlledHarness />));
    expect(paneOrder()).toEqual(['s1', 's2', 's3']);
    expect(providerMountCounts.get('s1')).toBe(1);
    expect(providerMountCounts.get('s2')).toBe(1);
    expect(providerMountCounts.get('s3')).toBe(1);

    // Move first pane later using move button.
    const firstMoveLater = paneSlots()[0]!.querySelector<HTMLButtonElement>(
      '[data-testid="pane-move-later"]',
    )!;
    act(() => firstMoveLater.click());
    expect(paneOrder()).toEqual(['s2', 's1', 's3']);
    expect(onPanesChange).toHaveBeenLastCalledWith(['s2', 's1', 's3']);

    // Drag third pane ('s3') onto first slot ('s2'): must use private MIME type,
    // never text/plain (so descendant editors never insert the session id).
    const payload = new Map<string, string>();
    const dataTransfer = {
      effectAllowed: '',
      dropEffect: '',
      get types() {
        return Array.from(payload.keys());
      },
      setData: (type: string, data: string) => {
        payload.set(type, data);
      },
      getData: (type: string) => payload.get(type) ?? '',
    };
    const makeDragEvent = (type: string) => {
      const event = new Event(type, { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'dataTransfer', { value: dataTransfer });
      return event;
    };

    const dragHandle = paneSlots()[2]!.querySelector<HTMLButtonElement>(
      '[data-testid="pane-drag-handle"]',
    )!;
    expect(dragHandle.getAttribute('draggable')).toBe('true');
    const firstSlot = paneSlots()[0]!;
    act(() => {
      dragHandle.dispatchEvent(makeDragEvent('dragstart'));
      firstSlot.dispatchEvent(makeDragEvent('dragover'));
      firstSlot.dispatchEvent(makeDragEvent('drop'));
      dragHandle.dispatchEvent(makeDragEvent('dragend'));
    });
    expect(dataTransfer.getData('text/plain')).toBe('');
    expect(dataTransfer.getData('application/x-qwen-split-pane')).toBe('s3');
    expect(paneOrder()).toEqual(['s3', 's2', 's1']);
    expect(onPanesChange).toHaveBeenLastCalledWith(['s3', 's2', 's1']);

    // Dropping a pane back onto itself still calls preventDefault so editors never receive the drop.
    payload.clear();
    const selfHandle = paneSlots()[0]!.querySelector<HTMLButtonElement>(
      '[data-testid="pane-drag-handle"]',
    )!;
    const selfSlot = paneSlots()[0]!;
    const selfDrop = makeDragEvent('drop');
    act(() => {
      selfHandle.dispatchEvent(makeDragEvent('dragstart'));
      selfSlot.dispatchEvent(makeDragEvent('dragover'));
      selfSlot.dispatchEvent(selfDrop);
      selfHandle.dispatchEvent(makeDragEvent('dragend'));
    });
    expect(selfDrop.defaultPrevented).toBe(true);
    expect(paneOrder()).toEqual(['s3', 's2', 's1']);

    // Keyboard arrow reorder on drag handle (s3 at index 0 -> ArrowRight -> index 1).
    const s3Handle = paneSlots()[0]!.querySelector<HTMLButtonElement>(
      '[data-testid="pane-drag-handle"]',
    )!;
    act(() => {
      s3Handle.dispatchEvent(
        new KeyboardEvent('keydown', { bubbles: true, key: 'ArrowRight' }),
      );
    });
    expect(paneOrder()).toEqual(['s2', 's3', 's1']);

    // No DaemonSessionProvider was remounted across all three reorders!
    expect(providerMountCounts.get('s1')).toBe(1);
    expect(providerMountCounts.get('s2')).toBe(1);
    expect(providerMountCounts.get('s3')).toBe(1);
  });

  it('applies the column floor when restoring from maximize after a pane is removed', () => {
    renderSplit({ sessionIds: ['s1', 's2', 's3'] });
    const panesEl = container.querySelector<HTMLDivElement>('[data-layout]')!;
    Object.defineProperty(panesEl, 'clientWidth', {
      configurable: true,
      writable: true,
      value: 1000,
    });
    const divider = container.querySelector(
      '[data-testid="split-view-divider"]',
    )!;
    act(() => {
      divider.dispatchEvent(
        new KeyboardEvent('keydown', { bubbles: true, key: 'End' }),
      );
    });
    act(() => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="pane-maximize"]')!
        .click();
    });
    renderSplit({ sessionIds: ['s1', 's2'] });
    panesEl.clientWidth = 610;
    act(() => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="pane-maximize"]')!
        .click();
    });
    for (const slot of paneSlots()) {
      expect(Number(slot.style.flexGrow)).toBeCloseTo(1, 5);
    }
  });

  it('measures pane width inside the row padding so the model floor matches the rendered floor', () => {
    renderSplit({ sessionIds: ['s1', 's2'] });
    const row = container.querySelector('[data-pane-session-id="s1"]')!
      .parentElement as HTMLElement;
    const clientWidth = vi
      .spyOn(row, 'clientWidth', 'get')
      .mockReturnValue(1220);
    const originalStyle = window.getComputedStyle.bind(window);
    const computedStyle = vi.spyOn(window, 'getComputedStyle');
    computedStyle.mockImplementation((element, pseudo) => {
      const actual = originalStyle(element, pseudo);
      return element === row
        ? ({
            ...actual,
            paddingInlineStart: '10px',
            paddingInlineEnd: '10px',
          } as CSSStyleDeclaration)
        : actual;
    });
    try {
      const divider = container.querySelector('[role="separator"]')!;
      act(() => {
        divider.dispatchEvent(
          new KeyboardEvent('keydown', {
            bubbles: true,
            cancelable: true,
            key: 'Home',
          }),
        );
      });
      const weights = [
        ...container.querySelectorAll<HTMLElement>('[data-pane-session-id]'),
      ].map((node) => Number(node.style.flexGrow));
      expect(weights.every(Number.isFinite)).toBe(true);
      expect(
        (weights[0]! / weights.reduce((a, b) => a + b, 0)) * (1200 - 10),
      ).toBeGreaterThanOrEqual(300 - 1e-6);
    } finally {
      computedStyle.mockRestore();
      clientWidth.mockRestore();
    }
  });

  it('scroll-focuses a pane appended by a controlled parent', () => {
    renderSplit({ sessionIds: ['s1', 's2', 's3'] });
    scrollIntoViewMock.mockClear();
    renderSplit({ sessionIds: ['s1', 's2', 's3', 's4'] });
    expect(paneOrder()).toEqual(['s1', 's2', 's3', 's4']);
    expect(scrollIntoViewMock).toHaveBeenCalled();
    expect(document.activeElement).toBe(paneSlots()[3]);
  });

  it('releases replaced DOM observation targets', async () => {
    const observed = new Set<Element>();
    vi.spyOn(globalThis, 'ResizeObserver').mockImplementation(() => ({
      observe(target) {
        observed.add(target);
      },
      unobserve(target) {
        observed.delete(target);
      },
      disconnect() {
        observed.clear();
      },
    }));
    renderSplit({ sessionIds: ['s1', 's2'] });
    const previous = paneSlots()[0]!;
    expect(observed.has(previous)).toBe(true);

    await act(async () => {
      previous.replaceWith(previous.cloneNode(true));
    });

    const replacement = paneSlots()[0]!;
    expect(replacement).not.toBe(previous);
    expect(observed.has(replacement)).toBe(true);
    expect(observed.has(previous)).toBe(false);
  });

  it('focuses and switches maximized target when focusPaneRequest arrives from sidebar', () => {
    renderSplit({ sessionIds: ['s1', 's2', 's3'] });
    // Maximize s1 first.
    act(() => {
      paneSlots()[0]!
        .querySelector<HTMLButtonElement>('[data-testid="pane-maximize"]')!
        .click();
    });
    expect(paneSlots()[0]!.hasAttribute('data-pane-hidden')).toBe(false);
    expect(paneSlots()[1]!.hasAttribute('data-pane-hidden')).toBe(true);

    // Sidebar badge click requests focus on s2 -> switches maximize to s2 & scrolls into view.
    renderSplit({
      sessionIds: ['s1', 's2', 's3'],
      focusPaneRequest: { sessionId: 's2', nonce: 1 },
    });
    expect(paneSlots()[1]!.hasAttribute('data-pane-hidden')).toBe(false);
    expect(paneSlots()[0]!.hasAttribute('data-pane-hidden')).toBe(true);
    expect(scrollIntoViewMock).toHaveBeenCalled();

    // Remounting SplitView with the same stale focusPaneRequest must not replay it.
    scrollIntoViewMock.mockClear();
    act(() => root.unmount());
    root = createRoot(container);
    renderSplit({
      sessionIds: ['s1', 's2', 's3'],
      focusPaneRequest: { sessionId: 's2', nonce: 1 },
    });
    expect(scrollIntoViewMock).not.toHaveBeenCalled();
  });

  it('wires safe share controls into the toolbar (no token leak on copy)', async () => {
    window.history.replaceState({}, '', '/session/s1?token=leak-me#token=frag');
    renderSplit({ sessionIds: ['s1', 's2'] });

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="split-copy-link"]')!
        .click();
      await Promise.resolve();
    });
    expect(writeClipboardTextMock).toHaveBeenCalledOnce();
    const copied = writeClipboardTextMock.mock.calls[0]![0];
    expect(copied).toContain('split=s1%2Cs2');
    expect(copied).not.toContain('leak-me');
    expect(copied).not.toContain('frag');
    expect(copied).not.toContain('secret-bearer-token');
  });
});
