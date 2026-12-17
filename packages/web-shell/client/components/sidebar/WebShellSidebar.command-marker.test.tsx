// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, type Root } from 'react';
import { createRoot } from 'react-dom/client';
import type { DaemonClient } from '@qwen-code/sdk/daemon';
import { getSessionCatalogStore } from '../../session-catalog/session-catalog-store';
import {
  DAEMON_APPROVAL_MODES,
  createSidebarMocks,
  flushSidebar,
  installSidebarDomShims,
  makeSidebarSession,
  sidebarSessionPage,
  staticSidebarSessionCatalogQuery,
} from '../../test/sidebarHarness';

const mocks = createSidebarMocks({
  connectionCapabilities: { qwenCodeVersion: '1.2.3', features: [] },
});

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
  useWebShellSessions: (options?: { archiveState?: string; group?: string }) =>
    sidebarSessionPage(mocks, options),
  useSessionCatalogController: () => ({
    refreshQueries: mocks.refreshSessionCatalogQueries,
    invalidateWorkspace: vi.fn(),
    refreshWorkspace: vi.fn(),
    renamed: vi.fn(),
  }),
  useSessionCatalogPolling: () => undefined,
  useSessionCatalogQuery: () => staticSidebarSessionCatalogQuery(),
  useSessionCatalogQueries: mocks.useSessionCatalogQueries,
}));

const { I18nProvider } = await import('../../i18n');
const { WebShellSidebar } = await import('./WebShellSidebar');

installSidebarDomShims();

let root: Root;
let container: HTMLDivElement;

function renderSidebar(
  options: {
    onLoadStandaloneSession?: (sessionId: string) => void;
    onStandaloneNotice?: (message: string) => void;
  } = {},
): void {
  act(() => {
    root.render(
      <I18nProvider language="en">
        <WebShellSidebar
          collapsed={false}
          onCollapsedChange={() => {}}
          onOpenSettings={() => {}}
          onOpenDaemonStatus={() => {}}
          onOpenScheduledTasks={() => {}}
          onOpenWorkflows={() => {}}
          onOpenGoals={() => {}}
          onOpenSessions={() => {}}
          onOpenSplitView={() => {}}
          onNewSession={() => false}
          onLoadSession={vi.fn()}
          onLoadStandaloneSession={options.onLoadStandaloneSession}
          onStandaloneNotice={options.onStandaloneNotice}
          onError={() => {}}
        />
      </I18nProvider>,
    );
  });
}

function sessionRow(displayName: string): HTMLElement {
  const title = Array.from(
    container.querySelectorAll('[data-web-shell-session-title]'),
  ).find((node) => node.textContent === displayName);
  expect(title).toBeDefined();
  const row = title!.closest<HTMLElement>('[class*="sessionRow"]');
  expect(row).not.toBeNull();
  return row!;
}

beforeEach(() => {
  window.localStorage.clear();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  mocks.connection.capabilities = { qwenCodeVersion: '1.2.3', features: [] };
  mocks.workspace.capabilities = undefined;
  mocks.connection.sessionContext = undefined;
  mocks.connection.sessionId = null;
  mocks.workspace.client.listWorkspaceSessionsPage.mockResolvedValue({
    sessions: [],
  });
  mocks.workspace.client.listStandaloneSessionsPage.mockResolvedValue({
    sessions: [],
  });
  mocks.active.sessions = [];
  mocks.active.data = mocks.active.sessions;
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  window.localStorage.clear();
});

describe('WebShellSidebar running command marker', () => {
  it('renders the longest reported command on a live session row', () => {
    mocks.active.sessions = [
      makeSidebarSession('live', {
        displayName: 'Live session',
        runningCommands: [
          { kind: 'foreground', runtimeMs: 2000, silentMs: 500 },
          { kind: 'background', runtimeMs: 9000, silentMs: 100 },
        ],
      }),
    ];
    mocks.active.data = mocks.active.sessions;
    renderSidebar();
    const row = sessionRow('Live session');
    expect(row.querySelector('[data-command-marker]')?.textContent).toContain(
      'BG Shell 9s',
    );
    expect(
      row.querySelector('[class*="sessionMetaSlotReserved"]'),
    ).not.toBeNull();
  });

  it('hides the marker for a removed-worktree session', () => {
    mocks.active.sessions = [
      makeSidebarSession('removed', {
        displayName: 'Removed session',
        worktree: {
          slug: 'old',
          path: '/tmp/project/.qwen/worktrees/old',
          branch: '',
          worktreeRemoved: { archiveKey: 'snap.tar.gz' },
        },
        runningCommands: [{ kind: 'foreground', runtimeMs: 888000 }],
      }),
    ];
    mocks.active.data = mocks.active.sessions;
    renderSidebar();
    const row = sessionRow('Removed session');
    expect(row.querySelector('[data-command-marker]')).toBeNull();
  });

  it('overlays live samples on direct-page Recent rows and wakes on live updates', async () => {
    mocks.connection.capabilities = {
      qwenCodeVersion: '1.2.3',
      features: ['workspace_qualified_rest_core'],
    };
    mocks.workspace.client.listWorkspaceSessionsPage.mockResolvedValue({
      sessions: [
        makeSidebarSession('recent-live', { displayName: 'Recent live' }),
      ],
    });
    renderSidebar();
    await flushSidebar();
    const recent = container.querySelector('[data-testid="recent-sessions"]');
    expect(recent).not.toBeNull();
    const recentRow = () => {
      const title = Array.from(
        recent!.querySelectorAll('[data-web-shell-session-title]'),
      ).find((node) => node.textContent === 'Recent live');
      expect(title).toBeDefined();
      return title!.closest<HTMLElement>('[class*="sessionRow"]')!;
    };
    expect(recentRow().querySelector('[data-command-marker]')).toBeNull();
    const store = getSessionCatalogStore(
      mocks.workspace.client as unknown as DaemonClient,
    );
    await act(async () => {
      store.applyLiveState('/tmp/project', [
        {
          sessionId: 'recent-live',
          clientCount: 1,
          hasActivePrompt: false,
          isWaitingForPermission: false,
          isWaitingForUserQuestion: false,
          runningCommands: [
            { kind: 'background', runtimeMs: 9000, silentMs: 100 },
          ],
        },
      ]);
      await flushSidebar();
    });
    expect(
      recentRow().querySelector('[data-command-marker]')?.textContent,
    ).toContain('BG Shell 9s');
  });

  it('hides the marker for standalone rows even with live samples', async () => {
    const capabilities = {
      qwenCodeVersion: '1.2.3',
      features: [
        'session_organization',
        'session_archive',
        'workspace_qualified_rest_core',
        'standalone_sessions_v1',
      ],
    };
    mocks.connection.capabilities = capabilities;
    mocks.workspace.capabilities = capabilities;
    mocks.connection.sessionContext = { kind: 'standalone' };
    mocks.connection.sessionId = 'standalone-1';
    mocks.workspace.client.listStandaloneSessionsPage.mockResolvedValue({
      sessions: [
        makeSidebarSession('standalone-1', {
          displayName: 'Standalone live',
          workspaceCwd: '/conversations',
          sourceType: 'standalone',
        }),
      ],
    });
    const store = getSessionCatalogStore(
      mocks.workspace.client as unknown as DaemonClient,
    );
    await act(async () => {
      store.applyLiveState('/conversations', [
        {
          sessionId: 'standalone-1',
          clientCount: 1,
          hasActivePrompt: false,
          isWaitingForPermission: false,
          isWaitingForUserQuestion: false,
          runningCommands: [
            { kind: 'foreground', runtimeMs: 5000, silentMs: 100 },
          ],
        },
      ]);
    });
    renderSidebar({
      onLoadStandaloneSession: vi.fn(),
      onStandaloneNotice: vi.fn(),
    });
    await flushSidebar();
    const titles = Array.from(
      container.querySelectorAll('[data-web-shell-session-title]'),
    ).filter((node) => node.textContent === 'Standalone live');
    expect(titles.length).toBeGreaterThan(0);
    for (const title of titles) {
      const row = title.closest<HTMLElement>('[class*="sessionRow"]');
      expect(row?.querySelector('[data-command-marker]')).toBeNull();
    }
  });
});
