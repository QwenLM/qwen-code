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
          onLeaveCurrentStandaloneForDelete={async () => false}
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

describe('WebShellSidebar session git marker', () => {
  it('renders no worktree marker on a worktree session row', () => {
    mocks.active.sessions = [
      makeSidebarSession('wt', {
        displayName: 'Worktree session',
        worktree: {
          slug: 'feat-a',
          path: '/tmp/project/.qwen/worktrees/feat-a',
          branch: 'worktree-feat-a',
        },
      }),
    ];
    mocks.active.data = mocks.active.sessions;
    renderSidebar();
    const row = sessionRow('Worktree session');
    expect(row.querySelector('[class*="sessionGitIcon"]')).toBeNull();
    expect(row.querySelector('[aria-label="New worktree session"]')).toBeNull();
  });

  it('keeps the branch marker on a branch session row', () => {
    mocks.active.sessions = [
      makeSidebarSession('br', {
        displayName: 'Branch session',
        branch: { name: 'feat/b', baseBranch: 'main' },
      }),
    ];
    mocks.active.data = mocks.active.sessions;
    renderSidebar();
    const row = sessionRow('Branch session');
    const marker = row.querySelector('[class*="sessionGitIcon"]');
    expect(marker).not.toBeNull();
    expect(marker!.getAttribute('title')).toBe('feat/b');
    expect(marker!.querySelector('[aria-label="feat/b"]')).not.toBeNull();
  });

  it('renders no git marker on a current-branch session row', () => {
    mocks.active.sessions = [
      makeSidebarSession('plain', { displayName: 'Plain session' }),
    ];
    mocks.active.data = mocks.active.sessions;
    renderSidebar();
    const row = sessionRow('Plain session');
    expect(row.querySelector('[class*="sessionGitIcon"]')).toBeNull();
  });
});
