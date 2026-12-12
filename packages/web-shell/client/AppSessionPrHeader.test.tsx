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
});
