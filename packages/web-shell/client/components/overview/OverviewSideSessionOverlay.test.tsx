// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as React from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  STANDALONE_SESSIONS_CAPABILITY,
  type DaemonCapabilities,
  type DaemonSessionPrInfo,
  type DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import type { DaemonProductSessionContext } from '../../daemon/session/types';
import { I18nProvider, type WebShellLanguage } from '../../i18n';
import { WebShellPortalRootContext } from '../../portalRoot';
import { getSessionIdentity, type SessionCard } from './overview-model';
import type { OverviewSideSessionNavigation } from './overview-side-session-model';
import type { OverviewSideSessionHost } from './overview-side-session-types';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

if (!globalThis.PointerEvent) {
  globalThis.PointerEvent = MouseEvent as typeof PointerEvent;
}
if (!Element.prototype.hasPointerCapture) {
  Element.prototype.hasPointerCapture = () => false;
}
if (!Element.prototype.releasePointerCapture) {
  Element.prototype.releasePointerCapture = () => {};
}

let mockContainerWidth = 390;

class MockResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

globalThis.ResizeObserver =
  MockResizeObserver as unknown as typeof ResizeObserver;

let connectionState: {
  sessionId?: string;
  status: 'connected' | 'disconnected' | 'connecting';
  loadingTranscript?: boolean;
  catchingUp?: boolean;
  capabilities?: DaemonCapabilities;
  workspaceCwd?: string;
  sessionContext?: DaemonProductSessionContext;
};

let sessionsState: {
  sessions: DaemonSessionSummary[];
  loading: boolean;
  error?: Error;
};

const sessionCatalogController = vi.hoisted(() => ({
  refreshWorkspace: vi.fn(),
  renamed: vi.fn(),
}));
const sessionsReload = vi.fn(async () => sessionsState.sessions);
const statusReload = vi.fn(async () => ({ full: { sessions: [] } }));
const emptyStatusReport = { full: { sessions: [] } };
const emptyLiveState = new Map();

let workspaceActions: Record<string, ReturnType<typeof vi.fn>>;
let workspaceClient: Record<string, ReturnType<typeof vi.fn>>;

const NestedSessionCtx = React.createContext<{
  sessionId?: string;
  workspaceCwd?: string;
  sessionContext?: DaemonProductSessionContext;
}>({});

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  DaemonSessionProvider: ({
    sessionId,
    workspaceCwd,
    sessionContext,
    children,
  }: {
    sessionId?: string;
    workspaceCwd?: string;
    sessionContext?: DaemonProductSessionContext;
    children?: React.ReactNode;
  }) => (
    <NestedSessionCtx.Provider
      value={{ sessionId, workspaceCwd, sessionContext }}
    >
      {children}
    </NestedSessionCtx.Provider>
  ),
  useSession: () => {
    const nested = React.useContext(NestedSessionCtx);
    return {
      connection: {
        status: 'connected' as const,
        sessionId: nested.sessionId,
        sessionArchived: false,
        workspaceCwd: nested.workspaceCwd,
        sessionContext: nested.sessionContext,
      },
    };
  },
  useConnection: () => connectionState,
  useActions: () => workspaceActions,
  useStatusReport: () => ({ report: emptyStatusReport, reload: statusReload }),
  useWorkspace: () => ({
    client: workspaceClient,
    actions: workspaceActions,
    capabilities: connectionState.capabilities,
    workspaceCwd: connectionState.workspaceCwd,
  }),
}));

vi.mock('../../daemon/session/session-event-stream.js', () => ({
  useSuspendDaemonSessionEventStream: () => {},
}));

vi.mock('../ChatPane', () => ({
  ChatPane: ({ sessionId, title }: { sessionId?: string; title?: string }) => (
    <div data-testid="mock-overlay-chat-pane" data-session-id={sessionId}>
      {title ?? sessionId}
    </div>
  ),
}));

vi.mock('../../hooks/useScopedSessions', () => ({
  useScopedSessions: () => ({ ...sessionsState, reload: sessionsReload }),
}));

vi.mock('../../session-catalog/workspace-session-live-state', () => ({
  useWorkspaceSessionLiveState: () => emptyLiveState,
}));

vi.mock(
  '../../session-catalog/session-catalog-hooks',
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import('../../session-catalog/session-catalog-hooks')
    >()),
    useSessionCatalogController: () => sessionCatalogController,
  }),
);

const { OverviewSideSessionPane } = await import('./OverviewSideSessionPane');
const { OverviewWithSideSession } = await import('./OverviewSplitShell');
const { SessionOverviewPanel } = await import('../SessionOverviewPanel');

const registeredWorkspaces = [
  {
    cwd: '/ws-primary',
    displayName: 'Primary Repo',
    primary: true,
    trusted: true,
  },
];

function makeRect(top: number, height: number, width = 390): DOMRect {
  return {
    x: 0,
    y: top,
    top,
    left: 0,
    right: width,
    bottom: top + height,
    width,
    height,
    toJSON: () => ({}),
  } as DOMRect;
}

function resetDaemonMocks(sessions: DaemonSessionSummary[] = []) {
  connectionState = {
    sessionId: 's-other',
    status: 'connected',
    loadingTranscript: false,
    catchingUp: false,
    workspaceCwd: '/ws-primary',
    capabilities: {
      features: [
        'session_archive',
        'workspace_session_metadata',
        STANDALONE_SESSIONS_CAPABILITY,
      ],
      workspaces: registeredWorkspaces,
    },
  };
  sessionsState = { sessions, loading: false };
  workspaceActions = {
    deleteSession: vi.fn(async () => {}),
    archiveSession: vi.fn(async () => {}),
    renameSession: vi.fn(async () => {}),
    bindSessionPr: vi.fn(async () => {}),
    exportSession: vi.fn(async () => ({
      filename: 'a.html',
      mimeType: 'text/html',
      content: '',
    })),
    restoreWorktreeSession: vi.fn(),
    cancel: vi.fn(async () => {}),
    releaseSession: vi.fn(async () => {}),
  };
  workspaceClient = {
    listWorkspaceSessionsPage: vi.fn(async () => ({
      sessions: [],
      hasMore: false,
    })),
    workspaceByCwd: vi.fn(() => workspaceClient),
    listStandaloneSessionsPage: vi.fn(async () => ({
      sessions: [],
      hasMore: false,
    })),
  };
}

function makeCard(
  sessionId: string,
  extra: Partial<SessionCard> = {},
): SessionCard {
  return {
    sessionId,
    workspaceCwd: '/ws-primary',
    label: `Session ${sessionId}`,
    status: 'idle',
    updatedAt: '2026-12-17T10:00:00.000Z',
    isCurrent: false,
    isLive: false,
    gitBranch: 'feat/long-feature-branch-name-for-mobile-overlay',
    ...extra,
  };
}

function makePr(number: number, url?: string): DaemonSessionPrInfo {
  return {
    number,
    url: url ?? `https://github.com/QwenLM/qwen-code/pull/${number}`,
    state: 'open',
  };
}

function makeSession(
  id: string,
  extra: Partial<DaemonSessionSummary> = {},
): DaemonSessionSummary {
  return {
    sessionId: id,
    workspaceCwd: '/ws-primary',
    updatedAt: '2026-12-17T10:00:00.000Z',
    ...extra,
  };
}

function makeSideSession(options: {
  activeCard: SessionCard | null;
  setActiveCard: (card: SessionCard | null) => void;
  capturedScrollTop: number;
  sideBySideActive?: boolean;
}) {
  return {
    supported: true,
    sidePanelEnabled: true,
    toggleSidePanelEnabled: vi.fn(),
    activeIdentity: options.activeCard
      ? getSessionIdentity(options.activeCard)
      : null,
    activeCard: options.activeCard,
    sideOpen: Boolean(options.activeCard),
    capturedScrollTop: options.capturedScrollTop,
    sideBySideActive: options.sideBySideActive ?? false,
    setSideBySideActive: vi.fn(),
    canOpenActiveInNewTab: true,
    tryOpenInSidePane: vi.fn(() => true),
    navigateToCard: options.setActiveCard,
    closeSideSession: () => options.setActiveCard(null),
    clearIfRemoved: vi.fn(),
  };
}

function q(root: ParentNode, attr: string): HTMLElement | null {
  return root.querySelector<HTMLElement>(
    `[data-web-shell-overview-side-${attr}]`,
  );
}

function openDropdown(trigger: HTMLElement) {
  trigger.dispatchEvent(
    new PointerEvent('pointerdown', {
      bubbles: true,
      cancelable: true,
      button: 0,
    }),
  );
}

function click(el: Element) {
  el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
}

describe('OverviewSideSessionPane overlay header & split parity', () => {
  let container: HTMLDivElement | null = null;
  let portalRoot: HTMLDivElement | null = null;
  let root: Root | null = null;

  const defaultHost: OverviewSideSessionHost = {
    onError: vi.fn(),
    onSlashCommand: vi.fn(),
  };

  beforeEach(() => resetDaemonMocks());

  afterEach(() => {
    if (root) {
      act(() => root!.unmount());
      root = null;
    }
    container?.remove();
    container = null;
    portalRoot?.remove();
    portalRoot = null;
    vi.clearAllMocks();
  });

  async function renderPane(options: {
    card?: SessionCard;
    overlay: boolean;
    navigation?: OverviewSideSessionNavigation;
    canOpenInNewTab?: boolean;
    language?: WebShellLanguage;
    onNavigate?: (card: SessionCard) => void;
    onOpenFullScreen?: (card: SessionCard) => void;
    onOpenInNewTab?: (sessionId: string) => void;
    onClose?: () => void;
  }) {
    if (!container) {
      container = document.createElement('div');
      document.body.appendChild(container);
      root = createRoot(container);
    }
    if (!portalRoot) {
      portalRoot = document.createElement('div');
      portalRoot.setAttribute('data-testid', 'test-portal-root');
      document.body.appendChild(portalRoot);
    }
    const card = options.card ?? makeCard('s-3', { prs: [makePr(20987)] });
    const prevCard = makeCard('s-2');
    const nextCard = makeCard('s-4');
    const navigation: OverviewSideSessionNavigation = options.navigation ?? {
      position: 3,
      total: 12,
      previous: prevCard,
      next: nextCard,
      departed: false,
    };

    await act(async () => {
      root!.render(
        <I18nProvider language={options.language ?? 'en'}>
          <WebShellPortalRootContext.Provider value={portalRoot}>
            <OverviewSideSessionPane
              card={card}
              identity={getSessionIdentity(card)}
              registeredWorkspaces={registeredWorkspaces}
              scopeByWorkspace={false}
              overlay={options.overlay}
              host={defaultHost}
              navigation={navigation}
              canOpenInNewTab={options.canOpenInNewTab ?? true}
              onNavigate={options.onNavigate ?? vi.fn()}
              onOpenFullScreen={options.onOpenFullScreen ?? vi.fn()}
              onOpenInNewTab={options.onOpenInNewTab ?? vi.fn()}
              onClose={options.onClose ?? vi.fn()}
            />
          </WebShellPortalRootContext.Provider>
        </I18nProvider>,
      );
      await Promise.resolve();
    });

    return { card, prevCard, nextCard };
  }

  it('renders streamlined overlay header with back + 3 action buttons, title-only first row, and prioritized metadata row', async () => {
    const onNavigate = vi.fn();
    const onClose = vi.fn();
    const { prevCard, nextCard } = await renderPane({
      overlay: true,
      onNavigate,
      onClose,
    });

    const header = container!.querySelector('header')!;
    const headerButtons = Array.from(header.querySelectorAll('button'));
    expect(headerButtons.length).toBe(4);
    expect(
      headerButtons.map((btn) =>
        [
          'data-web-shell-overview-side-back',
          'data-web-shell-overview-side-prev',
          'data-web-shell-overview-side-next',
          'data-web-shell-overview-side-more',
        ].find((attr) => btn.hasAttribute(attr)),
      ),
    ).toEqual([
      'data-web-shell-overview-side-back',
      'data-web-shell-overview-side-prev',
      'data-web-shell-overview-side-next',
      'data-web-shell-overview-side-more',
    ]);

    expect(q(header, 'open-full')).toBeNull();
    expect(q(header, 'open-tab')).toBeNull();
    expect(q(header, 'close')).toBeNull();

    const titleEl = q(header, 'title')!;
    const titleRow = titleEl.parentElement!;
    expect(titleRow.querySelector('[data-web-shell-pr-badge]')).toBeNull();

    const metaRow = titleRow.nextElementSibling!;
    const prBadge = metaRow.querySelector('[data-web-shell-pr-badge]')!;
    const counter = q(metaRow, 'counter')!;
    const branchGroup = q(metaRow, 'branch')!;
    expect(prBadge).not.toBeNull();
    expect(counter.textContent).toBe('3/12');
    expect(branchGroup.getAttribute('data-secondary')).toBe('true');

    const actionsRow = header.lastElementChild!;
    expect(q(actionsRow, 'counter')).toBeNull();

    const workspaceEl = metaRow.firstElementChild!;
    expect(workspaceEl.textContent).toBe('Primary Repo');
    expect(
      workspaceEl.compareDocumentPosition(prBadge) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      prBadge.compareDocumentPosition(counter) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      counter.compareDocumentPosition(branchGroup) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    act(() => {
      click(q(header, 'prev')!);
      click(q(header, 'next')!);
      click(q(header, 'back')!);
    });
    expect(onNavigate).toHaveBeenNthCalledWith(1, prevCard);
    expect(onNavigate).toHaveBeenNthCalledWith(2, nextCard);
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('keeps branch primary when no openable PR exists and omits prev/next when navigation total is 0', async () => {
    await renderPane({
      overlay: true,
      card: makeCard('s-no-pr', {
        prs: [makePr(999, 'javascript:alert(1)')],
        gitBranch: 'fix/mobile-scroll',
      }),
      navigation: {
        position: null,
        total: 0,
        previous: null,
        next: null,
        departed: false,
      },
    });

    const header = container!.querySelector('header')!;
    expect(header.querySelectorAll('button').length).toBe(2);
    expect(q(header, 'prev')).toBeNull();
    expect(q(header, 'next')).toBeNull();
    expect(q(header, 'counter')).toBeNull();
    expect(header.querySelector('[data-web-shell-pr-badge]')).toBeNull();

    const branchGroup = q(header, 'branch')!;
    expect(branchGroup.getAttribute('data-secondary')).toBeNull();
    expect(branchGroup.textContent).toContain('fix/mobile-scroll');
  });

  it('renders compact counter with en-dash when position is null and preserves disabled nav buttons', async () => {
    await renderPane({
      overlay: true,
      card: makeCard('s-unlisted', { prs: [] }),
      navigation: {
        position: null,
        total: 4,
        previous: null,
        next: makeCard('s-next'),
        departed: true,
      },
    });

    const header = container!.querySelector('header')!;
    expect(q(header, 'counter')?.textContent).toBe('–/4');
    expect((q(header, 'prev') as HTMLButtonElement | null)?.disabled).toBe(
      true,
    );
    expect((q(header, 'next') as HTMLButtonElement | null)?.disabled).toBe(
      false,
    );
  });

  it('exposes Open full screen and Open in new tab in portalRoot DropdownMenu and guards Escape while open', async () => {
    const onOpenFullScreen = vi.fn();
    const onOpenInNewTab = vi.fn();
    const onClose = vi.fn();
    const { card } = await renderPane({
      overlay: true,
      canOpenInNewTab: true,
      language: 'zh-CN',
      onOpenFullScreen,
      onOpenInNewTab,
      onClose,
    });

    const moreButton = q(container!, 'more')!;
    expect(moreButton.getAttribute('aria-label')).toBe('更多操作');

    act(() => openDropdown(moreButton));

    const fullItem = q(portalRoot!, 'open-full');
    const tabItem = q(portalRoot!, 'open-tab');
    expect(fullItem?.textContent).toContain('全屏打开');
    expect(tabItem?.textContent).toContain('新标签页打开');

    // Escape closes the open menu without closing the overlay pane underneath.
    act(() => {
      fullItem!.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Escape',
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(onClose).not.toHaveBeenCalled();

    // Once the menu is closed, Escape closes the overlay pane normally.
    act(() => {
      q(container!, 'title')!.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Escape',
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(onClose).toHaveBeenCalledOnce();

    act(() => openDropdown(moreButton));
    act(() => click(q(portalRoot!, 'open-full')!));
    expect(onOpenFullScreen).toHaveBeenCalledExactlyOnceWith(card);

    act(() => openDropdown(moreButton));
    act(() => click(q(portalRoot!, 'open-tab')!));
    expect(onOpenInNewTab).toHaveBeenCalledExactlyOnceWith(card.sessionId);
  });

  it('hides Open in new tab inside the overlay More menu when canOpenInNewTab is false', async () => {
    await renderPane({ overlay: true, canOpenInNewTab: false });
    act(() => openDropdown(q(container!, 'more')!));
    expect(q(portalRoot!, 'open-full')).not.toBeNull();
    expect(q(portalRoot!, 'open-tab')).toBeNull();
  });

  it('preserves desktop split header untouched when overlay is false', async () => {
    await renderPane({ overlay: false, canOpenInNewTab: true });

    const header = container!.querySelector('header')!;
    expect(q(header, 'back')).toBeNull();
    expect(q(header, 'more')).toBeNull();

    const titleRow = q(header, 'title')!.parentElement!;
    expect(titleRow.querySelector('[data-web-shell-pr-badge]')).not.toBeNull();

    const actionsRow = header.lastElementChild!;
    expect(q(actionsRow, 'counter')?.textContent).toBe('3 / 12');
    for (const attr of ['prev', 'next', 'open-full', 'open-tab', 'close']) {
      expect(q(actionsRow, attr)).not.toBeNull();
    }
  });

  it('keeps overlay stylesheet compliant with font-scale, touch targets, and no duplicate safe-area insets', () => {
    const css = readFileSync(
      resolve(__dirname, './OverviewSideSessionPane.module.css'),
      'utf8',
    );
    expect(css).toContain('padding: 6px 8px;');
    expect(css).toContain('gap: 4px;');
    expect(css).toContain('touch-action: manipulation;');
    expect(css).toContain('--web-shell-font-scale');
    expect(css).toContain('min-height: 44px;');
    expect(css).toContain('min-width: 44px;');
    expect(css).not.toContain('env(safe-area-inset-');
  });
});

describe('Overview overlay return-to-list scroll positioning', () => {
  let hostViewport: HTMLDivElement | null = null;
  let root: Root | null = null;
  let rectSpy: ReturnType<typeof vi.spyOn>;

  const defaultHost: OverviewSideSessionHost = {
    onError: vi.fn(),
    onSlashCommand: vi.fn(),
  };

  beforeEach(() => {
    window.localStorage.clear();
    mockContainerWidth = 390;
    resetDaemonMocks(
      Array.from({ length: 4 }, (_, index) =>
        makeSession(`s-${index + 1}`, {
          displayName: `Task ${index + 1}`,
          updatedAt: `2026-12-17T10:${String(20 - index).padStart(2, '0')}:00.000Z`,
        }),
      ),
    );
  });

  afterEach(() => {
    if (root) {
      act(() => root!.unmount());
      root = null;
    }
    hostViewport?.remove();
    hostViewport = null;
    rectSpy?.mockRestore();
    vi.clearAllMocks();
  });

  async function mountRowHarness(options: {
    cards: SessionCard[];
    capturedScrollTop: number;
    sideBySideActive?: boolean;
    useTitleButtons?: boolean;
    onRemoveRef?: { current: (() => void) | null };
    replacementCard?: SessionCard;
  }) {
    hostViewport = document.createElement('div');
    document.body.appendChild(hostViewport);
    root = createRoot(hostViewport);
    const sessionByIdentity = new Map<string, DaemonSessionSummary>();

    function Harness() {
      const panelRef = React.useRef<HTMLDivElement>(null);
      const [rows, setRows] = React.useState(() =>
        options.cards.map((card) => ({ card, depth: 0 })),
      );
      const [activeCard, setActiveCard] = React.useState<SessionCard | null>(
        options.cards[0]!,
      );
      if (options.onRemoveRef && options.replacementCard) {
        options.onRemoveRef.current = () => {
          setRows([
            { card: options.cards[0]!, depth: 0 },
            { card: options.replacementCard!, depth: 0 },
          ]);
          setActiveCard(null);
        };
      }
      const sideSession = makeSideSession({
        activeCard,
        setActiveCard,
        capturedScrollTop: options.capturedScrollTop,
        sideBySideActive: options.sideBySideActive,
      });
      return (
        <I18nProvider language="en">
          <OverviewWithSideSession
            sideSession={sideSession}
            host={defaultHost}
            displayRows={rows}
            sessionByIdentity={sessionByIdentity}
            scopeByWorkspace={false}
            panelRef={panelRef}
            onOpenFullScreen={vi.fn()}
            onOpenInNewTab={vi.fn()}
          >
            <div ref={panelRef}>
              {rows.map(({ card }) =>
                options.useTitleButtons ? (
                  <button
                    key={getSessionIdentity(card)}
                    type="button"
                    data-web-shell-session-title=""
                    aria-current={
                      sideSession.activeIdentity === getSessionIdentity(card)
                        ? 'true'
                        : undefined
                    }
                  >
                    {card.label}
                  </button>
                ) : (
                  <div
                    key={getSessionIdentity(card)}
                    data-web-shell-overview-row-id={getSessionIdentity(card)}
                  >
                    {card.label}
                  </div>
                ),
              )}
            </div>
          </OverviewWithSideSession>
        </I18nProvider>
      );
    }

    await act(async () => {
      root!.render(<Harness />);
      await Promise.resolve();
    });
    return hostViewport;
  }

  it('scrolls the last stepped-to row into view on overlay return when off-screen while preserving search and scroll fallback', async () => {
    hostViewport = document.createElement('div');
    document.body.appendChild(hostViewport);
    root = createRoot(hostViewport);

    const scrollCalls: Array<{
      label: string;
      options: ScrollIntoViewOptions | boolean | undefined;
    }> = [];
    const origScrollIntoView = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = function (
      options?: ScrollIntoViewOptions | boolean,
    ) {
      const title =
        this.querySelector('[data-web-shell-session-title]')?.textContent ??
        this.textContent ??
        '';
      scrollCalls.push({ label: title, options });
    };

    rectSpy = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockImplementation(function (this: HTMLElement) {
        if (this.hasAttribute('data-web-shell-overview-split')) {
          return makeRect(0, 500, mockContainerWidth);
        }
        if (this === hostViewport) return makeRect(0, 140, 390);
        if (this.tagName === 'TR') {
          const title =
            this.querySelector('[data-web-shell-session-title]')?.textContent ??
            '';
          const match = /^Task (\d+)$/.exec(title);
          if (match) {
            const idx = Number(match[1]) - 1;
            return makeRect(idx * 60 - (hostViewport?.scrollTop ?? 0), 56, 390);
          }
        }
        return makeRect(0, 40, 390);
      });

    try {
      await act(async () => {
        root!.render(
          <I18nProvider language="en">
            <SessionOverviewPanel
              onOpenSession={vi.fn()}
              includeOtherWorkspaces={false}
              manageLiveState={false}
              sideSessionHost={defaultHost}
            />
          </I18nProvider>,
        );
        await Promise.resolve();
      });

      const search = hostViewport.querySelector<HTMLInputElement>(
        'input[aria-label="Search title, branch, PR or ID…"]',
      )!;
      act(() => {
        Object.getOwnPropertyDescriptor(
          HTMLInputElement.prototype,
          'value',
        )?.set?.call(search, 'Task');
        search.dispatchEvent(new Event('input', { bubbles: true }));
      });

      hostViewport.scrollTop = 24;
      const findTitle = (text: string) =>
        Array.from(
          hostViewport!.querySelectorAll<HTMLButtonElement>(
            '[data-web-shell-session-title]',
          ),
        ).find((btn) => btn.textContent === text)!;

      // Direct return without switching preserves capturedScrollTop without scrollIntoView.
      act(() => click(findTitle('Task 1')));
      expect(
        hostViewport
          .querySelector('[data-web-shell-overview-side-pane]')
          ?.getAttribute('data-web-shell-overview-side-mode'),
      ).toBe('overlay');
      hostViewport.scrollTop = 0;
      act(() =>
        click(
          hostViewport!.querySelector('[data-web-shell-overview-side-back]')!,
        ),
      );
      expect(hostViewport.scrollTop).toBe(24);
      expect(scrollCalls).toEqual([]);

      // Stepping to Task 2 (top=36..92, still inside 0..140 viewport) skips scrollIntoView.
      act(() => click(findTitle('Task 1')));
      act(() =>
        click(
          hostViewport!.querySelector('[data-web-shell-overview-side-next]')!,
        ),
      );
      expect(
        hostViewport.querySelector('[data-web-shell-overview-side-title]')
          ?.textContent,
      ).toBe('Task 2');
      act(() =>
        click(
          hostViewport!.querySelector('[data-web-shell-overview-side-back]')!,
        ),
      );
      expect(hostViewport.scrollTop).toBe(24);
      expect(scrollCalls).toEqual([]);

      // Stepping 3 times to Task 4 (top=156, below 140px viewport) calls scrollIntoView({ block: 'nearest' }).
      act(() => click(findTitle('Task 1')));
      for (let step = 0; step < 3; step += 1) {
        act(() =>
          click(
            hostViewport!.querySelector('[data-web-shell-overview-side-next]')!,
          ),
        );
      }
      expect(
        hostViewport.querySelector('[data-web-shell-overview-side-title]')
          ?.textContent,
      ).toBe('Task 4');

      act(() =>
        click(
          hostViewport!.querySelector('[data-web-shell-overview-side-back]')!,
        ),
      );
      expect(scrollCalls).toEqual([
        { label: 'Task 4', options: { block: 'nearest' } },
      ]);
      expect(
        hostViewport.querySelector<HTMLInputElement>(
          'input[aria-label="Search title, branch, PR or ID…"]',
        )?.value,
      ).toBe('Task');
    } finally {
      Element.prototype.scrollIntoView = origScrollIntoView;
    }
  });

  it('locates data-web-shell-overview-row-id rows directly on overlay exit', async () => {
    const cards = [makeCard('r-1'), makeCard('r-2'), makeCard('r-3')];
    const scrolledRowIds: string[] = [];
    const origScrollIntoView = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = function () {
      const id = this.getAttribute('data-web-shell-overview-row-id');
      if (id) scrolledRowIds.push(id);
    };
    rectSpy = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockImplementation(function (this: HTMLElement) {
        if (this.hasAttribute('data-web-shell-overview-split')) {
          return makeRect(0, 400, 390);
        }
        if (this === hostViewport) return makeRect(0, 200, 390);
        if (
          this.getAttribute('data-web-shell-overview-row-id')?.endsWith('r-3')
        ) {
          return makeRect(600, 50, 390);
        }
        return makeRect(0, 50, 390);
      });

    try {
      const vp = await mountRowHarness({ cards, capturedScrollTop: 40 });
      act(() =>
        click(vp.querySelector('[data-web-shell-overview-side-next]')!),
      );
      act(() =>
        click(vp.querySelector('[data-web-shell-overview-side-next]')!),
      );
      act(() =>
        click(vp.querySelector('[data-web-shell-overview-side-back]')!),
      );
      expect(vp.scrollTop).toBe(40);
      expect(scrolledRowIds).toEqual([getSessionIdentity(cards[2]!)]);
    } finally {
      Element.prototype.scrollIntoView = origScrollIntoView;
    }
  });

  it('does not trigger overlay scrollIntoView when closing from desktop split mode', async () => {
    mockContainerWidth = 1280;
    const scrollIntoViewSpy = vi.fn();
    const origScrollIntoView = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = scrollIntoViewSpy;
    rectSpy = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockImplementation(function (this: HTMLElement) {
        if (this.hasAttribute('data-web-shell-overview-split')) {
          return makeRect(0, 800, 1280);
        }
        return makeRect(900, 50, 600);
      });

    try {
      const vp = await mountRowHarness({
        cards: [makeCard('d-1'), makeCard('d-2')],
        capturedScrollTop: 120,
        sideBySideActive: true,
      });
      act(() =>
        click(vp.querySelector('[data-web-shell-overview-side-next]')!),
      );
      act(() =>
        click(vp.querySelector('[data-web-shell-overview-side-close]')!),
      );
      expect(vp.scrollTop).toBe(120);
      expect(scrollIntoViewSpy).not.toHaveBeenCalled();
    } finally {
      Element.prototype.scrollIntoView = origScrollIntoView;
    }
  });

  it('skips scrollIntoView on overlay close when the last active session is no longer in displayRows', async () => {
    const scrollIntoViewSpy = vi.fn();
    const origScrollIntoView = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = scrollIntoViewSpy;
    rectSpy = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockImplementation(function (this: HTMLElement) {
        if (this.hasAttribute('data-web-shell-overview-split')) {
          return makeRect(0, 400, 390);
        }
        if (this === hostViewport) return makeRect(0, 120, 390);
        return makeRect(600, 50, 390);
      });

    const onRemoveRef: { current: (() => void) | null } = { current: null };
    try {
      const vp = await mountRowHarness({
        cards: [
          makeCard('gone-1', { label: 'Alpha' }),
          makeCard('gone-2', { label: 'Shared title' }),
        ],
        capturedScrollTop: 32,
        useTitleButtons: true,
        onRemoveRef,
        replacementCard: makeCard('gone-3', { label: 'Shared title' }),
      });
      act(() =>
        click(vp.querySelector('[data-web-shell-overview-side-next]')!),
      );
      act(() => onRemoveRef.current?.());
      expect(vp.scrollTop).toBe(32);
      expect(scrollIntoViewSpy).not.toHaveBeenCalled();
    } finally {
      Element.prototype.scrollIntoView = origScrollIntoView;
    }
  });
});
