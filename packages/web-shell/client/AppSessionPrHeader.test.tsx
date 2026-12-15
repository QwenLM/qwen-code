// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  mockConnection,
  mockWorkspace,
  renderApp,
  flush,
  sessionCatalogController,
} from './test/app-fixture';
import { describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import type { ChatHeaderRenderInfo } from './customization';
import { getSessionCatalogStore } from './session-catalog/session-catalog-store';

describe('App conversation header PR entry', () => {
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
    const renderChatHeader = vi.fn(() => <header>Custom</header>);
    const custom = renderApp({
      header: { items: ['title', 'sessionPr'] },
      renderChatHeader,
    });
    await flush();
    const info = renderChatHeader.mock.lastCall?.[0] as
      | ChatHeaderRenderInfo
      | undefined;
    expect(info?.sessionPrs).toEqual([boundPr]);
    expect(typeof info?.onRefreshSessionPrs).toBe('function');
    custom.unmount();

    renderChatHeader.mockClear();
    const customExcluded = renderApp({
      header: { items: ['title'] },
      renderChatHeader,
    });
    await flush();
    const excludedInfo = renderChatHeader.mock.lastCall?.[0] as
      | ChatHeaderRenderInfo
      | undefined;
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

  async function openDetailsFromSummary(container: HTMLElement) {
    const summary = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-session-pr-summary]',
    );
    expect(summary).not.toBeNull();
    await act(async () => {
      summary!.click();
      await Promise.resolve();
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
    const summary = view.container.querySelector<HTMLButtonElement>(
      '[data-web-shell-session-pr-summary]',
    );
    expect(summary).not.toBeNull();
    await act(async () => {
      summary!.click();
      await Promise.resolve();
    });
    await flush();
    const details = document.querySelector<HTMLElement>(
      '[data-web-shell-session-details-content]',
    );
    expect(details).not.toBeNull();
    const refreshButton = details!.querySelector<HTMLButtonElement>(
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
});
