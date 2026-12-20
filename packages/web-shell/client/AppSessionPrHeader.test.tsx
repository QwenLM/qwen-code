// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  mockConnection,
  mockFollowup,
  mockSessionActions,
  mockWorkspace,
  renderApp,
  flush,
  sessionCatalogController,
  testState,
} from './test/app-fixture';
import type {
  DaemonSessionSummary,
  DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';
import { describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import type { ChatHeaderRenderInfo } from './customization';
import { getSessionCatalogStore } from './session-catalog/session-catalog-store';
import { useHeaderParentSession } from './components/sidebar/SessionTreeControls';

// Keep the real hook while recording the source context supplied by App.
vi.mock('./components/sidebar/SessionTreeControls', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('./components/sidebar/SessionTreeControls')
    >();
  return {
    ...actual,
    useHeaderParentSession: vi.fn(actual.useHeaderParentSession),
  };
});

describe('App conversation header PR entry', () => {
  it('resolves and opens a trusted live-workspace parent from the built-in header', async () => {
    const workspaceCwd = '/tmp/project';
    const parentCwd = '/tmp/live-parent';
    const child: DaemonSessionSummary = {
      sessionId: 'session-1',
      workspaceCwd,
      displayName: 'Child session',
      parentSessionId: 'parent-live',
    };
    const parent: DaemonSessionSummary = {
      sessionId: 'parent-live',
      workspaceCwd: parentCwd,
      displayName: 'Live Parent',
      artifactCount: 4,
    };
    const liveWorkspace: DaemonWorkspaceCapability = {
      id: parentCwd,
      cwd: parentCwd,
      primary: false,
      trusted: true,
      kind: 'live',
    };
    mockConnection.workspaceCwd = workspaceCwd;
    const connectionOnlyWorkspace: DaemonWorkspaceCapability = {
      id: '/tmp/connection-only',
      cwd: '/tmp/connection-only',
      primary: true,
      trusted: true,
    };
    Object.assign(mockConnection.capabilities, {
      workspaces: [connectionOnlyWorkspace],
    });
    mockWorkspace.capabilities = {
      workspaceCwd,
      workspaces: [
        { id: 'primary', cwd: workspaceCwd, primary: true, trusted: true },
        liveWorkspace,
      ],
    } as typeof mockWorkspace.capabilities;
    mockWorkspace.client.sessionStatus.mockResolvedValue(child);
    mockWorkspace.client.listWorkspaceSessionsPage = vi.fn(
      async (cwd: string) => {
        const sessions =
          cwd === parentCwd ? [parent] : cwd === workspaceCwd ? [child] : [];
        return { sessions, hasMore: false, total: sessions.length };
      },
    );
    const store = getSessionCatalogStore(mockWorkspace.client);
    store.dispose();
    await store.loadOnce(
      {
        routeKind: 'legacy',
        workspaceCwd: parentCwd,
        options: { pageSize: 200 },
      },
      { fresh: true },
    );
    const view = renderApp({
      language: 'en',
      sidebar: false,
      header: { items: ['title'] },
    });
    try {
      await flush();
      await vi.waitFor(() => {
        expect(
          vi
            .mocked(useHeaderParentSession)
            .mock.calls.some(([options]) =>
              options.workspaces?.some(
                (entry) =>
                  entry.kind === 'live' &&
                  entry.cwd === parentCwd &&
                  entry.trusted,
              ),
            ),
        ).toBe(true);
      });
      expect(
        vi
          .mocked(useHeaderParentSession)
          .mock.calls.some(
            ([options]) =>
              options.workspace === mockWorkspace &&
              options.connection === mockConnection &&
              options.workspaces === mockWorkspace.capabilities.workspaces &&
              !options.workspaces?.includes(connectionOnlyWorkspace),
          ),
      ).toBe(true);
      await vi.waitFor(() => {
        expect(
          view.container.querySelector<HTMLButtonElement>(
            'button[data-testid="chat-header-parent-session"]',
          )?.textContent,
        ).toContain('Live Parent');
      });
      const breadcrumb = view.container.querySelector<HTMLButtonElement>(
        'button[data-testid="chat-header-parent-session"]',
      );
      expect(breadcrumb).not.toBeNull();
      mockSessionActions.loadSession.mockClear();
      await act(async () => {
        breadcrumb!.click();
      });
      await vi.waitFor(() => {
        expect(mockSessionActions.loadSession).toHaveBeenCalledExactlyOnceWith(
          'parent-live',
          {
            workspaceCwd: undefined,
            sessionContext: { kind: 'live' },
            artifactCountHint: 4,
          },
        );
      });
    } finally {
      try {
        view.unmount();
      } finally {
        store.dispose();
      }
    }
  });

  it('does not issue a status refresh from the header pill while the transcript is catching up', async () => {
    const boundPr = {
      number: 314,
      url: 'https://github.com/example/repo/pull/314',
      state: 'open' as const,
    };
    // Seed the catalog so the pill renders from cache even while the restore
    // effect is gated by catchingUp.
    const store = getSessionCatalogStore(mockWorkspace.client);
    mockWorkspace.client.listWorkspaceSessionsPage = vi.fn().mockResolvedValue({
      sessions: [
        {
          sessionId: 'session-1',
          workspaceCwd: '/tmp/project',
          prs: [boundPr],
        },
      ],
    });
    const unsub = store.subscribe(
      {
        routeKind: 'legacy',
        workspaceCwd: '/tmp/project',
        options: { pageSize: 200 },
      },
      vi.fn(),
      { autoLoad: true },
    );
    mockConnection.catchingUp = true;
    mockWorkspace.client.sessionStatus.mockResolvedValue({
      sessionId: 'session-1',
      workspaceCwd: '/tmp/project',
      displayName: 'Session One',
      prs: [boundPr],
    });
    const { container, unmount } = renderApp({
      sidebar: false,
      header: { items: ['title', 'sessionPr'] },
    });
    await flush();
    const pill = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-session-pr-summary]',
    );
    expect(pill).not.toBeNull();
    mockWorkspace.client.sessionStatus.mockClear();
    await act(async () => {
      pill!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    // Tapping during replay must not supersede the in-flight restore request.
    expect(mockWorkspace.client.sessionStatus).not.toHaveBeenCalled();
    unsub();
    store.dispose();
    unmount();
    mockConnection.catchingUp = false;
  });

  it('honours header.items sessionPr gating for built-in and custom chat headers', async () => {
    const boundPr = {
      number: 314,
      url: 'https://github.com/example/repo/pull/314',
      state: 'open' as const,
    };
    mockWorkspace.client.sessionStatus.mockResolvedValue({
      sessionId: 'session-1',
      workspaceCwd: '/tmp/project',
      displayName: 'Session One',
      prs: [
        {
          number: 999,
          url: 'javascript:alert(1)',
          state: 'open' as const,
        },
        boundPr,
      ],
    });

    // Host header.items omitting `sessionPr` hides the built-in PR entry even
    // when the sidebar is disabled.
    const { container, unmount } = renderApp({
      sidebar: false,
      header: { items: ['title'] },
    });
    await flush();
    expect(
      container.querySelector('[data-web-shell-session-pr-summary]'),
    ).toBeNull();
    unmount();

    // Host header.items including `sessionPr` renders the built-in trigger when
    // the sidebar is disabled.
    const enabled = renderApp({
      sidebar: false,
      header: { items: ['title', 'sessionPr'] },
    });
    await flush();
    expect(
      enabled.container.querySelector('[data-web-shell-session-pr-summary]'),
    ).not.toBeNull();
    enabled.unmount();

    // Custom renderChatHeader receives sessionPrs and onRefreshSessionPrs only
    // when `sessionPr` is enabled in header.items.
    const renderChatHeader = vi.fn((_info: ChatHeaderRenderInfo) => (
      <header>Custom</header>
    ));
    const custom = renderApp({
      header: { items: ['title', 'sessionPr'] },
      renderChatHeader,
    });
    await flush();
    const info = renderChatHeader.mock.lastCall?.[0];
    expect(info?.sessionPrs).toEqual([boundPr]);
    expect(typeof info?.onRefreshSessionPrs).toBe('function');
    custom.unmount();

    renderChatHeader.mockClear();
    const customExcluded = renderApp({
      header: { items: ['title'] },
      renderChatHeader,
    });
    await flush();
    const excludedInfo = renderChatHeader.mock.lastCall?.[0];
    expect(excludedInfo).toBeDefined();
    expect(excludedInfo?.sessionPrs).toBeUndefined();
    expect(excludedInfo?.onRefreshSessionPrs).toBeUndefined();
    customExcluded.unmount();
  });

  const refreshPr = {
    number: 314,
    url: 'https://github.com/example/repo/pull/314',
    state: 'open' as const,
  };

  function configureRefreshHost({
    features = ['workspace_qualified_rest_core', 'session_pr_refresh'],
    trusted = true,
    sessionContext,
  }: {
    features?: string[];
    trusted?: boolean;
    sessionContext?: { kind: 'standalone' };
  } = {}) {
    mockWorkspace.capabilities = {
      workspaceCwd: '/tmp/project',
      workspaces: [
        { id: 'primary', cwd: '/tmp/project', primary: true, trusted },
      ],
    } as typeof mockWorkspace.capabilities;
    mockConnection.capabilities = { qwenCodeVersion: '1.2.3', features };
    mockConnection.sessionContext = sessionContext;
    mockWorkspace.client.sessionStatus.mockResolvedValue({
      sessionId: 'session-1',
      workspaceCwd: '/tmp/project',
      displayName: 'Session One',
      prs: [refreshPr],
    });
    if (sessionContext?.kind === 'standalone') {
      mockWorkspace.client.getStandaloneSession.mockResolvedValue({
        sessionId: 'session-1',
        workspaceCwd: '/tmp/project',
        displayName: 'Session One',
        prs: [refreshPr],
        sourceType: 'standalone',
        context: { kind: 'standalone' },
        isArchived: false,
      });
    }
    const refreshSessionPr = vi.fn(
      async (_sessionId: string, prNumber: number) => ({
        ...refreshPr,
        number: prNumber,
      }),
    );
    const originalByCwd =
      mockWorkspace.client.workspaceByCwd.getMockImplementation()!;
    mockWorkspace.client.workspaceByCwd.mockImplementation((cwd: string) => ({
      ...originalByCwd(cwd),
      refreshSessionPr,
    }));
    return { refreshSessionPr };
  }

  // A plain click on the desktop summary opens the in-app PR decision console,
  // so the details popover (and its refresh affordance) is reached by hovering.
  async function openDetailsFromSummary(container: HTMLElement) {
    const summary = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-session-pr-summary]',
    );
    expect(summary).not.toBeNull();
    await act(async () => {
      summary!.dispatchEvent(
        new MouseEvent('pointerover', { bubbles: true, cancelable: true }),
      );
      await new Promise((resolve) => setTimeout(resolve, 350));
    });
    await flush();
    const details = document.querySelector<HTMLElement>(
      '[data-web-shell-session-details-content]',
    );
    expect(details).not.toBeNull();
    return details!;
  }

  it('wires PR refresh into desktop header details and honours every gate', async () => {
    const { refreshSessionPr } = configureRefreshHost();
    const enabled = renderApp({
      sidebar: false,
      header: { items: ['title', 'sessionPr'] },
    });
    await flush();
    const details = await openDetailsFromSummary(enabled.container);
    const refreshButton = details.querySelector<HTMLButtonElement>(
      '[data-web-shell-session-pr-refresh]',
    );
    expect(refreshButton).not.toBeNull();
    sessionCatalogController.refreshWorkspace.mockClear();
    await act(async () => {
      refreshButton!.click();
      await Promise.resolve();
    });
    await flush();
    expect(refreshSessionPr).toHaveBeenCalledWith('session-1', 314);
    expect(sessionCatalogController.refreshWorkspace).toHaveBeenCalledWith(
      '/tmp/project',
    );
    enabled.unmount();

    // Older daemon without the refresh feature withholds the affordance.
    configureRefreshHost({ features: ['workspace_qualified_rest_core'] });
    const legacy = renderApp({
      sidebar: false,
      header: { items: ['title', 'sessionPr'] },
    });
    await flush();
    const legacyDetails = await openDetailsFromSummary(legacy.container);
    expect(
      legacyDetails.querySelector('[data-web-shell-session-pr-refresh]'),
    ).toBeNull();
    legacy.unmount();

    // Standalone sessions never offer daemon-backed refresh.
    configureRefreshHost({ sessionContext: { kind: 'standalone' } });
    const standalone = renderApp({
      sidebar: false,
      header: { items: ['title', 'sessionPr'] },
    });
    await flush();
    const standaloneDetails = await openDetailsFromSummary(
      standalone.container,
    );
    expect(
      standaloneDetails.querySelector('[data-web-shell-session-pr-refresh]'),
    ).toBeNull();
    standalone.unmount();

    // Untrusted workspaces withhold the daemon-mutating refresh.
    configureRefreshHost({ trusted: false });
    const untrusted = renderApp({
      sidebar: false,
      header: { items: ['title', 'sessionPr'] },
    });
    await flush();
    const untrustedDetails = await openDetailsFromSummary(untrusted.container);
    expect(
      untrustedDetails.querySelector('[data-web-shell-session-pr-refresh]'),
    ).toBeNull();
    untrusted.unmount();
  });

  it('wires PR refresh into compact header details and honours every gate', async () => {
    const originalResizeObserver = globalThis.ResizeObserver;
    const observers = new Map<Element, ResizeObserverCallback>();
    globalThis.ResizeObserver = class {
      constructor(private readonly callback: ResizeObserverCallback) {}
      observe(element: Element) {
        observers.set(element, this.callback);
      }
      unobserve(element: Element) {
        observers.delete(element);
      }
      disconnect() {}
    } as typeof ResizeObserver;

    async function renderCompact(
      options: Parameters<typeof configureRefreshHost>[0] = {},
    ) {
      observers.clear();
      const host = configureRefreshHost(options);
      const view = renderApp({
        sidebar: true,
        header: { items: ['title', 'sessionPr'] },
      });
      await flush();
      const layout = view.container.querySelector(
        '[data-sidebar-shell]',
      )!.parentElement!;
      const resize = observers.get(layout)!;
      Object.defineProperty(layout, 'clientWidth', {
        configurable: true,
        value: 560,
      });
      await act(async () => {
        resize([], {} as ResizeObserver);
      });
      await flush();
      const summary = view.container.querySelector<HTMLButtonElement>(
        '[data-web-shell-session-pr-summary]',
      );
      expect(summary).not.toBeNull();
      await act(async () => {
        summary!.click();
        await Promise.resolve();
      });
      await flush();
      const sheet = document.querySelector<HTMLElement>(
        '[data-web-shell-session-action-sheet]',
      );
      expect(sheet).not.toBeNull();
      return { ...view, host, sheet: sheet! };
    }

    try {
      const enabled = await renderCompact();
      const refreshButton = enabled.sheet.querySelector<HTMLButtonElement>(
        '[data-web-shell-session-pr-refresh]',
      );
      expect(refreshButton).not.toBeNull();
      sessionCatalogController.refreshWorkspace.mockClear();
      await act(async () => {
        refreshButton!.click();
        await Promise.resolve();
      });
      await flush();
      expect(enabled.host.refreshSessionPr).toHaveBeenCalledWith(
        'session-1',
        314,
      );
      expect(sessionCatalogController.refreshWorkspace).toHaveBeenCalledWith(
        '/tmp/project',
      );
      enabled.unmount();

      const legacy = await renderCompact({
        features: ['workspace_qualified_rest_core'],
      });
      expect(
        legacy.sheet.querySelector('[data-web-shell-session-pr-refresh]'),
      ).toBeNull();
      legacy.unmount();

      const standalone = await renderCompact({
        sessionContext: { kind: 'standalone' },
      });
      expect(
        standalone.sheet.querySelector('[data-web-shell-session-pr-refresh]'),
      ).toBeNull();
      standalone.unmount();

      const untrusted = await renderCompact({ trusted: false });
      expect(
        untrusted.sheet.querySelector('[data-web-shell-session-pr-refresh]'),
      ).toBeNull();
      untrusted.unmount();
    } finally {
      globalThis.ResizeObserver = originalResizeObserver;
    }
  });

  async function expectCompactPrSuggestions(
    overrides: NonNullable<Parameters<typeof renderApp>[0]>,
  ) {
    const originalResizeObserver = globalThis.ResizeObserver;
    const previousSessionContext = mockConnection.sessionContext;
    const previousCapabilities = mockWorkspace.capabilities;
    const observers = new Map<Element, ResizeObserverCallback>();
    globalThis.ResizeObserver = class {
      constructor(private readonly callback: ResizeObserverCallback) {}
      observe(element: Element) {
        observers.set(element, this.callback);
      }
      unobserve(element: Element) {
        observers.delete(element);
      }
      disconnect() {}
    } as typeof ResizeObserver;
    mockConnection.sessionContext = { kind: 'workspace', cwd: '/tmp/project' };
    mockWorkspace.capabilities = {
      workspaceCwd: '/tmp/project',
      workspaces: [
        { id: 'primary', cwd: '/tmp/project', primary: true, trusted: true },
      ],
    } as typeof mockWorkspace.capabilities;
    const observedAt = new Date().toISOString();
    mockWorkspace.client.sessionStatus.mockResolvedValue({
      sessionId: 'session-1',
      workspaceCwd: '/tmp/project',
      displayName: 'Session One',
      prs: [
        {
          number: 314,
          url: 'https://github.com/example/repo/pull/314',
          state: 'open' as const,
          activity: {
            observedAt,
            commentsObservedAt: observedAt,
            headSha: 'a'.repeat(40),
            unresolvedReviewThreads: 1,
            checks: 'failing' as const,
            mergeable: 'conflicting' as const,
          },
        },
      ],
    });
    mockFollowup.followupSuggestions = ['Run tests'];
    const view = renderApp({ sidebar: true, ...overrides });
    try {
      await flush();
      const layout = view.container.querySelector(
        '[data-sidebar-shell]',
      )!.parentElement!;
      const resize = observers.get(layout)!;
      Object.defineProperty(layout, 'clientWidth', {
        configurable: true,
        value: 560,
      });
      await act(async () => {
        resize([], {} as ResizeObserver);
      });
      await flush();
      const strip = () =>
        view.container.querySelector<HTMLElement>(
          '[data-web-shell-pr-event-strip]',
        );
      await vi.waitFor(() => {
        expect(strip()).not.toBeNull();
      });
      expect(
        view.container.querySelector('[data-web-shell-session-pr-summary]'),
      ).toBeNull();
      expect(view.container.textContent).not.toContain('Run tests');
      expect(strip()!.textContent).toContain('#314');
      const primary = strip()!.querySelector<HTMLButtonElement>(
        '[data-web-shell-pr-event-primary]',
      );
      expect(primary).not.toBeNull();
      const more = strip()!.querySelector<HTMLButtonElement>(
        '[data-web-shell-pr-event-more]',
      )!;
      await act(async () => {
        more.dispatchEvent(
          new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
        );
      });
      const menuActions = document.querySelectorAll(
        '[data-web-shell-pr-event-menu-action]',
      );
      expect(menuActions).toHaveLength(2);
    } finally {
      view.unmount();
      globalThis.ResizeObserver = originalResizeObserver;
      mockConnection.sessionContext = previousSessionContext;
      mockWorkspace.capabilities = previousCapabilities;
      mockFollowup.followupSuggestions = [];
    }
  }

  it.each([
    ['the header PR item is disabled', { header: { items: ['title'] } }],
    ['the header is omitted', { header: undefined }],
    [
      'a custom renderChatHeader replaces the built-in header',
      {
        renderChatHeader: () => <div data-testid="custom-chat-header" />,
      },
    ],
    [
      'a custom renderChatHeader works when header is omitted',
      {
        header: undefined,
        renderChatHeader: () => <div data-testid="custom-chat-header" />,
      },
    ],
    [
      'a custom renderChatHeader overrides explicit header items',
      {
        header: { items: ['title', 'sessionPr'] },
        renderChatHeader: () => <div data-testid="custom-chat-header" />,
      },
    ],
  ] as const)(
    'keeps every PR suggestion reachable in a compact shell when %s',
    async (_label, overrides) => {
      await expectCompactPrSuggestions(overrides);
    },
  );

  it('hides the header PR refresh across a session switch until the new summary catches up', async () => {
    const { refreshSessionPr } = configureRefreshHost();
    const view = renderApp({
      sidebar: false,
      header: { items: ['title', 'sessionPr'] },
    });
    await flush();
    const firstDetails = await openDetailsFromSummary(view.container);
    expect(
      firstDetails.querySelector('[data-web-shell-session-pr-refresh]'),
    ).not.toBeNull();

    const nextSummaryValue = {
      sessionId: 'session-2',
      workspaceCwd: '/tmp/project',
      displayName: 'Session Two',
      prs: [refreshPr],
    };
    let resolveNextSummary!: (value: typeof nextSummaryValue) => void;
    const nextSummary = new Promise<typeof nextSummaryValue>((resolve) => {
      resolveNextSummary = resolve;
    });
    mockWorkspace.client.sessionStatus.mockReturnValue(nextSummary);

    mockConnection.sessionId = 'session-2';
    view.rerender();
    await flush();
    expect(
      view.container.querySelector('[data-web-shell-session-pr-summary]'),
    ).toBeNull();
    expect(
      document.querySelector('[data-web-shell-session-pr-refresh]'),
    ).toBeNull();

    resolveNextSummary(nextSummaryValue);
    await flush();
    await flush();
    const details = await openDetailsFromSummary(view.container);
    const refreshButton = details.querySelector<HTMLButtonElement>(
      '[data-web-shell-session-pr-refresh]',
    );
    expect(refreshButton).not.toBeNull();
    refreshSessionPr.mockClear();
    await act(async () => {
      refreshButton!.click();
      await Promise.resolve();
    });
    await flush();
    expect(refreshSessionPr).toHaveBeenCalledWith('session-2', 314);
    view.unmount();
  });

  it('wires inline PR event strip refresh to refreshSessionPr and sessionStatus to clear stale state', async () => {
    const staleAt = new Date(Date.now() - 6 * 60_000).toISOString();
    const freshAt = new Date(Date.now() + 2_000).toISOString();
    const stalePr = {
      ...refreshPr,
      activity: {
        observedAt: staleAt,
        commentsObservedAt: staleAt,
        headSha: 'a'.repeat(40),
        mergeable: 'conflicting' as const,
      },
    };
    const freshPr = {
      ...refreshPr,
      activity: {
        observedAt: freshAt,
        commentsObservedAt: freshAt,
        headSha: 'a'.repeat(40),
        mergeable: 'conflicting' as const,
      },
    };
    const { refreshSessionPr } = configureRefreshHost();
    mockConnection.sessionContext = { kind: 'workspace', cwd: '/tmp/project' };
    let currentPr = stalePr;
    mockWorkspace.client.sessionStatus.mockImplementation(async () => ({
      sessionId: 'session-1',
      workspaceCwd: '/tmp/project',
      displayName: 'Session One',
      prs: [currentPr],
    }));
    refreshSessionPr.mockImplementation(async () => {
      currentPr = freshPr;
      return freshPr;
    });

    const view = renderApp({
      sidebar: false,
      header: { items: ['title', 'sessionPr'] },
    });
    try {
      await flush();
      const strip = () =>
        view.container.querySelector<HTMLElement>(
          '[data-web-shell-pr-event-strip]',
        );
      await vi.waitFor(() => {
        expect(strip()?.getAttribute('data-stale')).toBe('true');
      });
      const refreshButton = strip()!.querySelector<HTMLButtonElement>(
        '[data-web-shell-pr-event-refresh]',
      );
      expect(refreshButton).not.toBeNull();

      mockWorkspace.client.sessionStatus.mockClear();
      await act(async () => {
        refreshButton!.click();
        await Promise.resolve();
      });
      await flush();
      await flush();

      expect(refreshSessionPr).toHaveBeenCalledWith('session-1', 314);
      expect(mockWorkspace.client.sessionStatus).toHaveBeenCalledWith(
        'session-1',
      );
      await vi.waitFor(() => {
        expect(strip()?.getAttribute('data-stale')).toBeNull();
      });
      expect(
        strip()!.querySelector('[data-web-shell-pr-event-refresh]'),
      ).toBeNull();
    } finally {
      view.unmount();
    }
  });

  it('drops stale inline PR refresh status reload when the user switches sessions before refresh settles', async () => {
    const staleAt = new Date(Date.now() - 6 * 60_000).toISOString();
    const stalePr = {
      ...refreshPr,
      activity: {
        observedAt: staleAt,
        commentsObservedAt: staleAt,
        headSha: 'a'.repeat(40),
        mergeable: 'conflicting' as const,
      },
    };
    const sessionBPr = {
      number: 999,
      url: 'https://github.com/example/repo/pull/999',
      state: 'open' as const,
      activity: {
        observedAt: new Date().toISOString(),
        commentsObservedAt: new Date().toISOString(),
        headSha: 'b'.repeat(40),
        checks: 'failing' as const,
      },
    };
    const { refreshSessionPr } = configureRefreshHost();
    mockConnection.sessionContext = { kind: 'workspace', cwd: '/tmp/project' };
    mockWorkspace.client.sessionStatus.mockImplementation(
      async (sessionId: string) =>
        sessionId === 'session-2'
          ? {
              sessionId: 'session-2',
              workspaceCwd: '/tmp/project',
              displayName: 'Session Two',
              prs: [sessionBPr],
            }
          : {
              sessionId: 'session-1',
              workspaceCwd: '/tmp/project',
              displayName: 'Session One',
              prs: [stalePr],
            },
    );

    let resolveRefresh!: (value: typeof stalePr) => void;
    refreshSessionPr.mockReturnValue(
      new Promise<typeof stalePr>((resolve) => {
        resolveRefresh = resolve;
      }),
    );

    const view = renderApp({
      sidebar: false,
      header: { items: ['title', 'sessionPr'] },
    });
    try {
      await flush();
      const refreshButton = await vi.waitFor(() => {
        const btn = view.container.querySelector<HTMLButtonElement>(
          '[data-web-shell-pr-event-refresh]',
        );
        expect(btn).not.toBeNull();
        return btn!;
      });

      await act(async () => {
        refreshButton.click();
        await Promise.resolve();
      });
      expect(refreshSessionPr).toHaveBeenCalledWith('session-1', 314);

      // Switch to session-2 while session-1's refreshSessionPr is still pending.
      mockConnection.sessionId = 'session-2';
      testState.ownerVersion += 1;
      mockWorkspace.client.sessionStatus.mockClear();
      view.rerender();
      await flush();
      await flush();
      await vi.waitFor(() => {
        expect(
          view.container.querySelector('[data-web-shell-pr-event-strip]')
            ?.textContent,
        ).toContain('PR #999');
      });

      mockWorkspace.client.sessionStatus.mockClear();
      // Now settle session-1's refresh: must NOT call sessionStatus('session-1')
      // or overwrite session-2's strip/summary.
      resolveRefresh(stalePr);
      await flush();
      await flush();

      expect(mockWorkspace.client.sessionStatus).not.toHaveBeenCalledWith(
        'session-1',
      );
      expect(
        view.container.querySelector('[data-web-shell-pr-event-strip]')
          ?.textContent,
      ).toContain('PR #999');
    } finally {
      view.unmount();
    }
  });
});
