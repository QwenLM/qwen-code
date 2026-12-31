/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom
import { act, useRef, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ArtifactPanelTab } from './components/artifacts/ArtifactPanel';
import { createSubSessionsOverviewTab } from './components/overview/sub-sessions-overview-tab';
import { I18nProvider } from './i18n';

const mocks = vi.hoisted(() => ({
  connection: {
    sessionId: 'parent-1',
    workspaceCwd: '/ws/a',
    status: 'connected',
  } as {
    sessionId: string;
    workspaceCwd: string;
    status: string;
  },
  ownerCurrent: true,
}));

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useConnection: () => mocks.connection,
  useDaemonSessionOwnerGuard: () => ({
    capture: () => ({ isCurrent: () => mocks.ownerCurrent }),
  }),
}));

vi.mock('./components/LazyPages', () => ({
  SessionOverviewPanel: (props: {
    onOpenSessionInPanel?: (
      target: { sessionId: string; workspaceCwd: string; label: string },
      options?: { onOpened?: () => void; isCurrent?: () => boolean },
    ) => void;
  }) => (
    <div data-testid="overview-body">
      <input type="search" aria-label="Search sub-sessions" />
      <div
        data-web-shell-parent-overview-scroll
        style={{ height: 80, overflow: 'auto' }}
      >
        <button
          data-testid="mock-open-panel"
          type="button"
          onClick={() =>
            props.onOpenSessionInPanel?.({
              sessionId: 'child-a1',
              workspaceCwd: '/ws/a',
              label: 'Child A1',
            })
          }
        >
          Open child
        </button>
      </div>
    </div>
  ),
}));

const { handleDrawerCloseAutoFocus, upsertTab, useParentSubSessionOverview } =
  await import('./App-parent-sub-session-overview');
const { SubSessionsOverviewTabHost } = await import(
  './components/overview/SubSessionsOverviewTabHost'
);

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

describe('useParentSubSessionOverview', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    mocks.connection = {
      sessionId: 'parent-1',
      workspaceCwd: '/ws/a',
      status: 'connected',
    };
    mocks.ownerCurrent = true;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it('stays open across a transient disconnect and closes on identity change', () => {
    let latest: ReturnType<typeof useParentSubSessionOverview> | undefined;
    let currentTabs: ArtifactPanelTab[] = [];
    function Probe({
      locked,
      panelKeyMatchesSession = true,
    }: {
      locked?: string;
      panelKeyMatchesSession?: boolean;
    }) {
      const [tabs, setTabs] = useState<ArtifactPanelTab[]>([]);
      currentTabs = tabs;
      latest = useParentSubSessionOverview(
        false,
        locked,
        {
          tabs,
          open: tabs.length > 0,
          openTab: (tab) => setTabs((prev) => upsertTab(prev, tab)),
          closeTab: (id) =>
            setTabs((prev) => prev.filter((item) => item.id !== id)),
          panelKeyMatchesSession,
        },
        'Sub-sessions',
      );
      return null;
    }
    const trigger = document.createElement('button');
    act(() => root.render(<Probe />));
    expect(latest?.open).toBeTypeOf('function');
    act(() => latest!.open!(trigger));
    expect(currentTabs).toHaveLength(1);
    expect(latest?.focusRequest).toBe(1);

    mocks.connection = { ...mocks.connection, status: 'disconnected' };
    act(() => root.render(<Probe />));
    expect(latest?.open).toBeUndefined();
    expect(currentTabs).toHaveLength(1);

    mocks.connection = { ...mocks.connection, status: 'connected' };
    act(() => root.render(<Probe />));
    expect(currentTabs).toHaveLength(1);

    act(() => root.render(<Probe locked="/ws/b" />));
    expect(currentTabs).toHaveLength(0);

    act(() => root.render(<Probe locked="/ws/a" />));
    const reopened = document.createElement('button');
    act(() => latest!.open!(reopened));
    expect(currentTabs).toHaveLength(1);
    expect(latest?.focusRequest).toBe(2);

    // During a session swap before App's tab-swap effect commits, do not prune.
    mocks.connection = { ...mocks.connection, sessionId: 'parent-2' };
    act(() => root.render(<Probe panelKeyMatchesSession={false} />));
    expect(currentTabs).toHaveLength(1);

    act(() => root.render(<Probe panelKeyMatchesSession={true} />));
    expect(currentTabs).toHaveLength(0);
  });

  it('closes for a stale owner or a changed workspace', () => {
    let latest: ReturnType<typeof useParentSubSessionOverview> | undefined;
    let currentTabs: ArtifactPanelTab[] = [];
    function Probe() {
      const [tabs, setTabs] = useState<ArtifactPanelTab[]>([]);
      currentTabs = tabs;
      latest = useParentSubSessionOverview(
        false,
        undefined,
        {
          tabs,
          open: tabs.length > 0,
          openTab: (tab) => setTabs((prev) => upsertTab(prev, tab)),
          closeTab: (id) =>
            setTabs((prev) => prev.filter((item) => item.id !== id)),
        },
        'Sub-sessions',
      );
      return null;
    }
    const trigger = document.createElement('button');
    act(() => root.render(<Probe />));
    act(() => latest!.open!(trigger));
    expect(currentTabs).toHaveLength(1);

    mocks.connection = { ...mocks.connection, workspaceCwd: '/ws/b' };
    act(() => root.render(<Probe />));
    expect(currentTabs).toHaveLength(0);

    mocks.connection = { ...mocks.connection, workspaceCwd: '/ws/a' };
    act(() => root.render(<Probe />));
    expect(currentTabs).toHaveLength(0);

    const reopened = document.createElement('button');
    act(() => latest!.open!(reopened));
    expect(currentTabs).toHaveLength(1);

    mocks.ownerCurrent = false;
    act(() => root.render(<Probe />));
    expect(currentTabs).toHaveLength(0);
  });

  it('restores focus to the trigger when docked panel closes, or falls back to editor if disconnected', () => {
    const trigger = document.createElement('button');
    document.body.appendChild(trigger);
    const onReturnFocus = vi.fn();
    let latest: ReturnType<typeof useParentSubSessionOverview> | undefined;
    let setOpenPanel!: (open: boolean) => void;

    function Probe() {
      const [tabs, setTabs] = useState<ArtifactPanelTab[]>([]);
      const [open, setOpen] = useState(false);
      setOpenPanel = setOpen;
      const triggerRef = useRef<HTMLElement | null>(null);
      latest = useParentSubSessionOverview(
        false,
        undefined,
        {
          tabs,
          open,
          dockedOpen: open,
          openTab: (tab) => {
            setTabs((prev) => upsertTab(prev, tab));
            setOpen(true);
          },
          closeTab: (id) =>
            setTabs((prev) => prev.filter((item) => item.id !== id)),
          triggerRef,
          onReturnFocus,
        },
        'Sub-sessions',
      );
      return null;
    }

    act(() => root.render(<Probe />));
    act(() => latest!.open!(trigger));
    // Simulate closing the docked panel after focus leaves the unmounted panel.
    (document.activeElement as HTMLElement | null)?.blur?.();
    act(() => setOpenPanel(false));
    expect(document.activeElement).toBe(trigger);
    expect(onReturnFocus).not.toHaveBeenCalled();

    // Reopen and remove the trigger before closing: fallback focuses editor.
    act(() => latest!.open!(trigger));
    trigger.remove();
    (document.activeElement as HTMLElement | null)?.blur?.();
    act(() => setOpenPanel(false));
    expect(onReturnFocus).toHaveBeenCalledTimes(1);
  });

  it('keeps the trigger ref intact when docked panel hands over to a floating drawer and falls back if trigger is hidden', () => {
    const hiddenHost = document.createElement('div');
    const trigger = document.createElement('button');
    hiddenHost.appendChild(trigger);
    document.body.appendChild(hiddenHost);
    const onReturnFocus = vi.fn();
    let latest: ReturnType<typeof useParentSubSessionOverview> | undefined;
    let triggerRefOut!: { current: HTMLElement | null };
    let setPanelState!: (next: { open: boolean; dockedOpen: boolean }) => void;

    function Probe() {
      const [tabs, setTabs] = useState<ArtifactPanelTab[]>([]);
      const [panelState, setState] = useState({
        open: false,
        dockedOpen: false,
      });
      setPanelState = setState;
      const triggerRef = useRef<HTMLElement | null>(null);
      triggerRefOut = triggerRef;
      latest = useParentSubSessionOverview(
        false,
        undefined,
        {
          tabs,
          open: panelState.open,
          dockedOpen: panelState.dockedOpen,
          openTab: (tab) => {
            setTabs((prev) => upsertTab(prev, tab));
            setState({ open: true, dockedOpen: true });
          },
          closeTab: (id) =>
            setTabs((prev) => prev.filter((item) => item.id !== id)),
          triggerRef,
          onReturnFocus,
        },
        'Sub-sessions',
      );
      return null;
    }

    act(() => root.render(<Probe />));
    act(() => latest!.open!(trigger));
    // Hand over from docked panel to floating drawer: panel stays open, triggerRef stays intact.
    act(() => setPanelState({ open: true, dockedOpen: false }));
    expect(triggerRefOut.current).toBe(trigger);
    expect(onReturnFocus).not.toHaveBeenCalled();

    // Hide the trigger ancestor and close via drawer auto-focus handler: falls back to editor.
    hiddenHost.hidden = true;
    const composerFocusRef = { current: null as (() => void) | null };
    const event = new Event('close', { cancelable: true });
    handleDrawerCloseAutoFocus(
      event,
      composerFocusRef,
      triggerRefOut,
      onReturnFocus,
    );
    expect(event.defaultPrevented).toBe(true);
    expect(onReturnFocus).toHaveBeenCalledTimes(1);
    hiddenHost.remove();
  });

  it('falls back to editor in handleDrawerCloseAutoFocus when trigger is disconnected', () => {
    const composerFocusRef = { current: null as (() => void) | null };
    const detached = document.createElement('button');
    const triggerRef = { current: detached as HTMLElement | null };
    const returnToEditor = vi.fn();
    const event = new Event('close', { cancelable: true });
    handleDrawerCloseAutoFocus(
      event,
      composerFocusRef,
      triggerRef,
      returnToEditor,
    );
    expect(event.defaultPrevented).toBe(true);
    expect(returnToEditor).toHaveBeenCalledTimes(1);
    expect(triggerRef.current).toBeNull();
  });
});

describe('SubSessionsOverviewTabHost', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    mocks.connection = {
      sessionId: 'parent-1',
      workspaceCwd: '/ws/a',
      status: 'connected',
    };
    mocks.ownerCurrent = true;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it('keeps the overview tab open when opening a child session in the panel and guards stale owners', () => {
    const onClose = vi.fn();
    const onOpenSessionInPanel = vi.fn();
    const tab = createSubSessionsOverviewTab(
      'parent-1',
      '/ws/a',
      'Sub-sessions',
    );
    act(() =>
      root.render(
        <I18nProvider language="en">
          <SubSessionsOverviewTabHost
            tab={tab}
            active
            onClose={onClose}
            context={{
              tasks: [],
              refresh: vi.fn(),
              onOpenSession: vi.fn(),
              onOpenSessionInPanel,
              focusRequest: 1,
            }}
          />
        </I18nProvider>,
      ),
    );
    const search = document.querySelector<HTMLInputElement>(
      'input[type="search"]',
    )!;
    expect(document.activeElement).toBe(search);

    const open = document.querySelector<HTMLButtonElement>(
      '[data-testid="mock-open-panel"]',
    )!;
    act(() => open.click());
    expect(onOpenSessionInPanel).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();

    const options = onOpenSessionInPanel.mock.calls[0]![1] as {
      onOpened?: () => void;
      isCurrent: () => boolean;
    };
    expect(options.onOpened).toBeUndefined();
    expect(options.isCurrent()).toBe(true);

    mocks.ownerCurrent = false;
    expect(options.isCurrent()).toBe(false);
  });

  it('preserves scrollTop when hidden and restored across tab switches', () => {
    const tab = createSubSessionsOverviewTab(
      'parent-1',
      '/ws/a',
      'Sub-sessions',
    );
    const render = (active: boolean) =>
      act(() =>
        root.render(
          <I18nProvider language="en">
            <SubSessionsOverviewTabHost
              tab={tab}
              active={active}
              onClose={vi.fn()}
              context={{
                tasks: [],
                refresh: vi.fn(),
                onOpenSession: vi.fn(),
              }}
            />
          </I18nProvider>,
        ),
      );
    render(true);
    const scroller = document.querySelector<HTMLDivElement>(
      '[data-web-shell-parent-overview-scroll]',
    )!;
    scroller.scrollTop = 140;
    act(() => {
      scroller.dispatchEvent(new Event('scroll', { bubbles: false }));
    });
    render(false);
    // Simulate browser resetting scrollTop while hidden (`display: none`).
    scroller.scrollTop = 0;
    render(true);
    expect(scroller.scrollTop).toBe(140);
  });
});
