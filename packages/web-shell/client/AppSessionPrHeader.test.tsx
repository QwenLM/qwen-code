// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  mockConnection,
  mockSessionActions,
  mockWorkspace,
  renderApp,
  flush,
} from './test/app-fixture';
import type {
  DaemonSessionSummary,
  DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';
import { describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import type { ChatHeaderRenderInfo } from './customization';
import { getSessionCatalogStore } from './session-catalog/session-catalog-store';
import { resolveParentNavigationWorkspaceFacts } from './components/sidebar/SessionTreeControls';

// Keep the real helper; record the source list supplied to the App header.
vi.mock('./components/sidebar/SessionTreeControls', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('./components/sidebar/SessionTreeControls')
    >();
  return {
    ...actual,
    resolveParentNavigationWorkspaceFacts: vi.fn(
      actual.resolveParentNavigationWorkspaceFacts,
    ),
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
            .mocked(resolveParentNavigationWorkspaceFacts)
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
          .mocked(resolveParentNavigationWorkspaceFacts)
          .mock.calls.some(
            ([options]) =>
              options.workspaceCapabilities === mockWorkspace.capabilities &&
              options.connectionCapabilities === mockConnection.capabilities &&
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
    expect(excludedInfo?.sessionPrs).toBeUndefined();
    expect(excludedInfo?.onRefreshSessionPrs).toBeUndefined();
    customExcluded.unmount();
  });
});
