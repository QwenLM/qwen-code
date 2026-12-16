// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, type Root } from 'react';
import { createRoot } from 'react-dom/client';
import {
  DAEMON_APPROVAL_MODES,
  createSidebarMocks,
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

function renderSidebar(): void {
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
});
