// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { RecentSessions } from './RecentSessions';

type RenderRecentSession = Parameters<
  typeof RecentSessions
>[0]['renderSession'];

let ambiguousRecentRows: Parameters<RenderRecentSession>[0][] = [];
let isAmbiguousRecentEntry: (
  entry: Parameters<RenderRecentSession>[0],
) => boolean = () => true;

import {
  clickSidebarElement as click,
  createSidebarMocks,
  DAEMON_APPROVAL_MODES,
  flushSidebar,
  installSidebarDomShims,
  sidebarSessionPage,
  useResolvedWebShellSessions,
  useSidebarSessionCatalogQuery,
} from '../../test/sidebarHarness';

const mocks = createSidebarMocks({
  connection: { capabilities: undefined },
});
const {
  active,
  refreshSessionCatalogQueries,
  useSessionCatalogQueries,
  loadSession,
} = mocks;

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  DAEMON_APPROVAL_MODES,
  useConnection: () => mocks.connection,
  useActions: () => mocks.actions,
  useWorkspace: () => mocks.workspace,
  useWorkspaceActions: () => mocks.workspaceActions,
  useChannels: () => mocks.channels,
  useStreamingState: () => 'idle',
  useSessions: (options?: { archiveState?: string; group?: string }) =>
    sidebarSessionPage(mocks, options),
}));

vi.mock('../../session-catalog/session-catalog-hooks', () => ({
  useWebShellSessions: (options?: {
    enabled?: boolean;
    archiveState?: string;
    group?: string;
  }) => useResolvedWebShellSessions(mocks, options),
  useSessionCatalogController: () => ({
    refreshQueries: refreshSessionCatalogQueries,
    invalidateWorkspace: vi.fn(),
    refreshWorkspace: vi.fn(),
    renamed: vi.fn(),
    toggleSessionPinned: vi.fn(),
  }),
  useSessionCatalogPolling: () => undefined,
  useSessionCatalogQuery: (
    client: typeof mocks.workspace.client,
    query: { workspaceCwd: string; options?: Record<string, unknown> },
    options: { autoLoad?: boolean; enabled?: boolean },
  ) => useSidebarSessionCatalogQuery(client, query, options),
  useSessionCatalogQueries,
}));

vi.mock('../../live/live-presence', () => ({
  useLivePresence: () => null,
}));

vi.mock('./RecentSessions', () => ({
  RecentSessions: ({
    renderSession,
  }: {
    renderSession: RenderRecentSession;
  }) => (
    <>
      {ambiguousRecentRows.map((entry) => (
        <div key={entry.workspaceCwd} data-recent-scope={entry.workspaceCwd}>
          {renderSession(entry, isAmbiguousRecentEntry(entry))}
        </div>
      ))}
    </>
  ),
}));

const { I18nProvider } = await import('../../i18n');
const { WebShellPortalRootContext } = await import('../../portalRoot');
const { WebShellSidebar } = await import('./WebShellSidebar');
const { useSplitViewBridge } = await import('../../hooks/useSplitViewBridge');

installSidebarDomShims();

let root: Root | undefined;
let container: HTMLDivElement;
let portalRoot: HTMLDivElement;

function sidebarElement(
  props: Partial<React.ComponentProps<typeof WebShellSidebar>> = {},
) {
  return (
    <I18nProvider language="en">
      <WebShellPortalRootContext.Provider value={portalRoot}>
        <WebShellSidebar
          collapsed={false}
          onCollapsedChange={() => {}}
          onOpenSettings={() => {}}
          onOpenDaemonStatus={() => {}}
          onOpenScheduledTasks={() => {}}
          onOpenGoals={() => {}}
          onOpenSessions={() => {}}
          onOpenSplitView={() => {}}
          onNewSession={() => false}
          onLoadSession={loadSession}
          onError={() => {}}
          {...props}
        />
      </WebShellPortalRootContext.Provider>
    </I18nProvider>
  );
}

function renderSidebar(
  props: Partial<React.ComponentProps<typeof WebShellSidebar>> = {},
): void {
  act(() => root?.render(sidebarElement(props)));
}

function installCoarsePointer(): () => void {
  const originalMatchMedia = window.matchMedia;
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: vi.fn((query: string) => ({
      matches: query.includes('pointer: coarse'),
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  });
  return () => {
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: originalMatchMedia,
    });
  };
}

async function expandWorkspace(name: string): Promise<void> {
  const button = Array.from(
    container.querySelectorAll<HTMLButtonElement>('button'),
  ).find((candidate) => candidate.textContent?.includes(name));
  expect(button).toBeDefined();
  await act(async () => {
    if (button?.getAttribute('aria-expanded') !== 'true') click(button);
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe('WebShellSidebar split coordination', () => {
  beforeEach(async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    portalRoot = document.createElement('div');
    document.body.appendChild(portalRoot);
    root = createRoot(container);
    ambiguousRecentRows = [];
    isAmbiguousRecentEntry = () => true;
    const capabilities = {
      qwenCodeVersion: '1.2.3',
      features: [
        'session_organization',
        'session_export',
        'session_archive',
        'workspace_session_metadata',
        'workspace_qualified_rest_core',
      ],
    };
    mocks.connection.capabilities = capabilities;
    mocks.connection.sessionId = null;
    mocks.connection.workspaceCwd = '/tmp/project';
    mocks.workspace.capabilities = capabilities;
    mocks.workspace.workspaceCwd = '/tmp/project';
    mocks.workspace.baseUrl = '';
    mocks.workspace.refreshCapabilities.mockResolvedValue(capabilities);
    active.sessions.length = 0;
    await flushSidebar();
  });

  afterEach(() => {
    act(() => root?.unmount());
    root = undefined;
    container.remove();
    portalRoot.remove();
    vi.clearAllMocks();
  });

  it('renders numbered pane badges and one-click add actions without hijacking row click', async () => {
    active.sessions.push(
      {
        sessionId: 'current',
        workspaceCwd: '/tmp/project',
        displayName: 'Current session',
      },
      {
        sessionId: 'pane-two',
        workspaceCwd: '/tmp/project',
        displayName: 'Second pane',
      },
      {
        sessionId: 'candidate',
        workspaceCwd: '/tmp/project',
        displayName: 'Candidate session',
      },
    );
    const onLoadSession = vi.fn();
    const onFocusSplitPane = vi.fn();
    const onAddSessionToSplitView = vi.fn();
    renderSidebar({
      canOpenSplitView: true,
      splitSessionIds: ['current', 'pane-two'],
      splitPaneWorkspaceCwds: new Map([
        ['current', '/tmp/project'],
        ['pane-two', '/tmp/project'],
      ]),
      onLoadSession,
      onFocusSplitPane,
      onAddSessionToSplitView,
    });
    await expandWorkspace('project');

    const badges = Array.from(
      container.querySelectorAll<HTMLButtonElement>(
        '[data-testid="sidebar-split-badge"]',
      ),
    );
    expect(
      badges.map((b) => b.getAttribute('data-web-shell-split-pane-index')),
    ).toEqual(['1', '2']);
    const splitMetaSlot = badges[0]!.parentElement!.querySelector(
      '[class*="sessionMetaSlot"]',
    )!;
    expect(splitMetaSlot.className).toContain('sessionMetaSlotReserved');

    // Clicking a pane badge focuses that split pane instead of loading single chat.
    await act(async () => click(badges[1]!));
    expect(onFocusSplitPane).toHaveBeenCalledExactlyOnceWith('pane-two');
    expect(onLoadSession).not.toHaveBeenCalled();

    // Non-split session exposes a one-click add-to-split action naming its row.
    const quickAdd = container.querySelector<HTMLButtonElement>(
      '[data-testid="sidebar-split-quick-add"]',
    )!;
    expect(quickAdd.getAttribute('aria-label')).toBe(
      'Add to Split View — Candidate session',
    );
    expect(
      quickAdd.parentElement!.querySelector('[class*="sessionMetaSlot"]')!
        .className,
    ).toContain('sessionMetaSlotReserved');
    await act(async () => click(quickAdd));
    expect(onAddSessionToSplitView).toHaveBeenCalledExactlyOnceWith(
      'candidate',
    );
    expect(onLoadSession).not.toHaveBeenCalled();

    // Clicking the row body itself still opens single-session chat as before.
    const candidateText = Array.from(
      container.querySelectorAll('[data-web-shell-session-title]'),
    ).find((el) => el.textContent?.includes('Candidate session'))!;
    await act(async () => click(candidateText as HTMLElement));
    expect(onLoadSession).toHaveBeenCalledWith('candidate', '/tmp/project');
  });

  it('uses the pending intent count without inventing focus badges or quick-add', async () => {
    const paneIds = [
      'current',
      'pane-two',
      'pane-three',
      'pane-four',
      'pane-five',
    ];
    active.sessions.push(
      ...paneIds.map((sessionId, index) => ({
        sessionId,
        workspaceCwd: '/tmp/project',
        displayName: `Pane ${index + 1}`,
      })),
      {
        sessionId: 'candidate',
        workspaceCwd: '/tmp/project',
        displayName: 'Candidate session',
      },
    );
    const onAddSessionToSplitView = vi.fn();
    let bridge!: ReturnType<typeof useSplitViewBridge>;
    function Harness() {
      bridge = useSplitViewBridge({
        mainView: 'split',
        overloadPaused: false,
        sessionId: paneIds[0],
        closeUsageTabsRef: { current: vi.fn() },
        splitSessionIdsRef: { current: paneIds },
        externalSplitControlled: true,
        externalSplitRequestedIds: paneIds,
        setSplitSessionIds: vi.fn(),
        setOuterSplitPanePending: vi.fn(),
        reconcileExternalSplitIntentRef: { current: undefined },
        onSplitSessionIdsChangeRef: { current: vi.fn() },
      });
      return sidebarElement({
        canOpenSplitView: true,
        splitSessionIds: paneIds,
        splitPaneWorkspaceCwds: new Map(
          paneIds.map((sessionId) => [sessionId, '/tmp/project']),
        ),
        onFocusSplitPane: vi.fn(),
        onAddSessionToSplitView,
        ...bridge.sidebarProps,
      });
    }
    act(() => root?.render(<Harness />));
    await expandWorkspace('project');
    const showMore = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent === 'Show 1 more');
    expect(showMore).toBeDefined();
    await act(async () => click(showMore!));
    expect(
      container.querySelector('[data-testid="sidebar-split-quick-add"]'),
    ).not.toBeNull();

    act(() => bridge.onPanesChange([...paneIds, 'pending-sixth']));

    expect(
      Array.from(
        container.querySelectorAll('[data-web-shell-split-pane-index]'),
      ).map((element) =>
        element.getAttribute('data-web-shell-split-pane-index'),
      ),
    ).toEqual(['1', '2', '3', '4', '5']);
    expect(
      container.querySelector('[data-testid="sidebar-split-quick-add"]'),
    ).toBeNull();
    expect(onAddSessionToSplitView).not.toHaveBeenCalled();
  });

  it('withholds ambiguous Recent badges while keeping a unique workspace pane focusable', async () => {
    ambiguousRecentRows = [
      {
        workspaceCwd: '/tmp/project',
        session: {
          sessionId: 'duplicate-session',
          displayName: 'Duplicate primary',
        },
      },
      {
        workspaceCwd: '/tmp/other-workspace',
        session: {
          sessionId: 'duplicate-session',
          displayName: 'Duplicate other',
        },
      },
    ];
    active.sessions.push({
      sessionId: 'target-unique',
      workspaceCwd: '/tmp/project',
      displayName: 'Unambiguous workspace pane',
    });
    const onFocusSplitPane = vi.fn();
    renderSidebar({
      canOpenSplitView: true,
      splitSessionIds: ['duplicate-session', 'target-unique'],
      splitPaneWorkspaceCwds: new Map([
        ['duplicate-session', '/tmp/project'],
        ['target-unique', '/tmp/project'],
      ]),
      onFocusSplitPane,
      onAddSessionToSplitView: vi.fn(),
    });
    await expandWorkspace('project');

    const titles = Array.from(
      container.querySelectorAll('[data-web-shell-session-title]'),
    ).map((node) => node.textContent);
    expect(titles).toContain('Duplicate primary');
    expect(titles).toContain('Duplicate other');
    expect(titles).toContain('Unambiguous workspace pane');
    const badges = Array.from(
      container.querySelectorAll('[data-testid="sidebar-split-badge"]'),
    );
    expect(badges).toHaveLength(1);
    expect(badges[0]!.getAttribute('data-web-shell-split-pane-index')).toBe(
      '2',
    );
    await act(async () => click(badges[0]!));
    expect(onFocusSplitPane).toHaveBeenCalledExactlyOnceWith('target-unique');
  });

  it('focuses a same-id pane only from the row whose workspace owns the pane', async () => {
    const sessionId = 'shared-session';
    isAmbiguousRecentEntry = () => false;
    ambiguousRecentRows = [
      {
        workspaceCwd: '/tmp/other-workspace',
        session: { sessionId, displayName: 'Recent in another workspace' },
      },
    ];
    active.sessions.push({
      sessionId,
      workspaceCwd: '/tmp/project',
      displayName: 'Ordinary workspace pane',
    });
    const onFocusSplitPane = vi.fn();
    renderSidebar({
      canOpenSplitView: true,
      splitSessionIds: [sessionId],
      splitPaneWorkspaceCwds: new Map([[sessionId, '/tmp/project']]),
      onFocusSplitPane,
      onAddSessionToSplitView: vi.fn(),
    });
    await expandWorkspace('project');

    const foreignRow = container.querySelector(
      '[data-recent-scope="/tmp/other-workspace"]',
    )!;
    expect(
      foreignRow.querySelector('[data-testid="sidebar-split-badge"]'),
    ).toBeNull();
    expect(
      container.querySelectorAll('[data-testid="sidebar-split-badge"]'),
    ).toHaveLength(1);

    renderSidebar({
      canOpenSplitView: true,
      splitSessionIds: [sessionId],
      splitPaneWorkspaceCwds: new Map([[sessionId, '/tmp/other-workspace']]),
      onFocusSplitPane,
      onAddSessionToSplitView: vi.fn(),
    });
    const matchedBadge = foreignRow.querySelector<HTMLButtonElement>(
      '[data-testid="sidebar-split-badge"]',
    );
    expect(matchedBadge).not.toBeNull();
    expect(
      container.querySelectorAll('[data-testid="sidebar-split-badge"]'),
    ).toHaveLength(1);
    await act(async () => click(matchedBadge!));
    expect(onFocusSplitPane).toHaveBeenCalledExactlyOnceWith(sessionId);
  });

  it('keeps numbered pane badges reachable in touch/action-sheet mode without inline quick-add', async () => {
    const originalMatchMedia = window.matchMedia;
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: vi.fn((query: string) => ({
        matches: query.includes('pointer: coarse'),
        media: query,
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });
    try {
      active.sessions.push(
        {
          sessionId: 'current',
          workspaceCwd: '/tmp/project',
          displayName: 'Current session',
        },
        {
          sessionId: 'pane-two',
          workspaceCwd: '/tmp/project',
          displayName: 'Second pane',
        },
        {
          sessionId: 'candidate',
          workspaceCwd: '/tmp/project',
          displayName: 'Candidate session',
        },
      );
      const onFocusSplitPane = vi.fn();
      const onLoadSession = vi.fn();
      renderSidebar({
        canOpenSplitView: true,
        splitSessionIds: ['current', 'pane-two'],
        splitPaneWorkspaceCwds: new Map([
          ['current', '/tmp/project'],
          ['pane-two', '/tmp/project'],
        ]),
        onFocusSplitPane,
        onLoadSession,
        onAddSessionToSplitView: vi.fn(),
      });
      await expandWorkspace('project');

      const badges = Array.from(
        container.querySelectorAll<HTMLButtonElement>(
          '[data-testid="sidebar-split-badge"]',
        ),
      );
      expect(
        badges.map((b) => b.getAttribute('data-web-shell-split-pane-index')),
      ).toEqual(['1', '2']);
      expect(
        container.querySelector('[data-testid="sidebar-split-quick-add"]'),
      ).toBeNull();

      await act(async () => click(badges[1]!));
      expect(onFocusSplitPane).toHaveBeenCalledExactlyOnceWith('pane-two');

      const findSecondPaneMore = () =>
        Array.from(
          container.querySelectorAll<HTMLButtonElement>(
            'button[aria-label="More actions"]',
          ),
        ).find((button) =>
          button
            .closest('[class*="sessionRow"]')
            ?.textContent?.includes('Second pane'),
        );
      const selectSecondPaneFromSheet = async () => {
        const more = findSecondPaneMore();
        expect(more).toBeDefined();
        await act(async () => click(more!));
        const sheet = await vi.waitFor(() => {
          const element = portalRoot.querySelector<HTMLElement>(
            '[data-web-shell-session-action-sheet]',
          );
          expect(element).not.toBeNull();
          return element!;
        });
        const focus = Array.from(sheet.querySelectorAll('button')).find(
          (button) => button.textContent?.includes('Focus pane 2'),
        );
        expect(focus).toBeDefined();
        await act(async () => click(focus!));
        await vi.waitFor(() => {
          expect(onFocusSplitPane).toHaveBeenCalledTimes(2);
          const current = portalRoot.querySelector(
            '[data-web-shell-session-action-sheet]',
          );
          expect(
            current === null || current.getAttribute('data-state') === 'closed',
          ).toBe(true);
        });
      };
      await selectSecondPaneFromSheet();

      renderSidebar({
        canOpenSplitView: true,
        splitSessionIds: ['current', 'pane-two'],
        splitPaneWorkspaceCwds: new Map([
          ['current', '/tmp/other-workspace'],
          ['pane-two', '/tmp/other-workspace'],
        ]),
        onFocusSplitPane,
        onLoadSession,
        onAddSessionToSplitView: vi.fn(),
      });
      expect(
        container.querySelectorAll('[data-testid="sidebar-split-badge"]'),
      ).toHaveLength(0);
      const more = findSecondPaneMore();
      expect(more).toBeDefined();
      await act(async () => click(more!));
      const mismatchedSheet = await vi.waitFor(() => {
        const element = portalRoot.querySelector<HTMLElement>(
          '[data-web-shell-session-action-sheet]',
        );
        expect(element).not.toBeNull();
        return element!;
      });
      expect(
        Array.from(mismatchedSheet.querySelectorAll('button')).some((button) =>
          button.textContent?.includes('Focus pane'),
        ),
      ).toBe(false);
      expect(onLoadSession).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(window, 'matchMedia', {
        configurable: true,
        writable: true,
        value: originalMatchMedia,
      });
    }
  });

  it('hides touch ActionSheet split focus when the host disables the split action', async () => {
    const restoreMatchMedia = installCoarsePointer();
    try {
      active.sessions.push(
        {
          sessionId: 'current',
          workspaceCwd: '/tmp/project',
          displayName: 'Current session',
        },
        {
          sessionId: 'pane-two',
          workspaceCwd: '/tmp/project',
          displayName: 'Second pane',
        },
      );
      renderSidebar({
        canOpenSplitView: true,
        sessionActions: { items: ['rename'] },
        splitSessionIds: ['current', 'pane-two'],
        splitPaneWorkspaceCwds: new Map([
          ['current', '/tmp/project'],
          ['pane-two', '/tmp/project'],
        ]),
        onFocusSplitPane: vi.fn(),
        onAddSessionToSplitView: vi.fn(),
      });
      await expandWorkspace('project');

      const more = Array.from(
        container.querySelectorAll<HTMLButtonElement>(
          'button[aria-label="More actions"]',
        ),
      ).find((button) =>
        button
          .closest('[class*="sessionRow"]')
          ?.textContent?.includes('Second pane'),
      );
      expect(more).toBeDefined();
      await act(async () => click(more!));
      const sheet = await vi.waitFor(() => {
        const element = portalRoot.querySelector<HTMLElement>(
          '[data-web-shell-session-action-sheet]',
        );
        expect(element).not.toBeNull();
        return element!;
      });
      const labels = Array.from(sheet.querySelectorAll('button')).map(
        (button) => button.textContent ?? '',
      );
      expect(labels.some((label) => label.includes('Focus pane'))).toBe(false);
      expect(labels.some((label) => label.includes('Add to Split View'))).toBe(
        false,
      );
    } finally {
      restoreMatchMedia();
    }
  });

  it('hides touch ActionSheet split focus when canOpenSplitView is false', async () => {
    const restoreMatchMedia = installCoarsePointer();
    try {
      active.sessions.push(
        {
          sessionId: 'current',
          workspaceCwd: '/tmp/project',
          displayName: 'Current session',
        },
        {
          sessionId: 'pane-two',
          workspaceCwd: '/tmp/project',
          displayName: 'Second pane',
        },
      );
      renderSidebar({
        canOpenSplitView: false,
        splitSessionIds: ['current', 'pane-two'],
        splitPaneWorkspaceCwds: new Map([
          ['current', '/tmp/project'],
          ['pane-two', '/tmp/project'],
        ]),
        onFocusSplitPane: vi.fn(),
        onAddSessionToSplitView: vi.fn(),
      });
      await expandWorkspace('project');

      const more = Array.from(
        container.querySelectorAll<HTMLButtonElement>(
          'button[aria-label="More actions"]',
        ),
      ).find((button) =>
        button
          .closest('[class*="sessionRow"]')
          ?.textContent?.includes('Second pane'),
      );
      expect(more).toBeDefined();
      await act(async () => click(more!));
      const sheet = await vi.waitFor(() => {
        const element = portalRoot.querySelector<HTMLElement>(
          '[data-web-shell-session-action-sheet]',
        );
        expect(element).not.toBeNull();
        return element!;
      });
      const labels = Array.from(sheet.querySelectorAll('button')).map(
        (button) => button.textContent ?? '',
      );
      expect(labels.some((label) => label.includes('Focus pane'))).toBe(false);
      expect(labels.some((label) => label.includes('Add to Split View'))).toBe(
        false,
      );
    } finally {
      restoreMatchMedia();
    }
  });
});
