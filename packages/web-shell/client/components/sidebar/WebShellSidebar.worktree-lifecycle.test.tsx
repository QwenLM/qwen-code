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
  clickSidebarElement as click,
  createSidebarMocks,
  DAEMON_APPROVAL_MODES,
  flushSidebar,
  installSidebarDomShims,
  makeSidebarSession,
  sidebarSessionPage,
  staticSidebarSessionCatalogQuery,
} from '../../test/sidebarHarness';
import {
  hasAnyLiveManagedWorktree,
  hasLiveManagedWorktree,
} from './session-delete-worktree-hint';

const mocks = createSidebarMocks({
  colorOptions: [],
  searchWorkspaceSessions: true,
  connection: { capabilities: undefined },
});
const { connection, workspace, active } = mocks;
let mockLivePresence: {
  state: 'starting' | 'connected';
  coordinator?: { sessionId?: string; workspaceCwd?: string };
} | null = null;

vi.mock('../../live/live-presence', () => ({
  useLivePresence: () => mockLivePresence,
}));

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

const HINT =
  'Managed worktrees are removed automatically when clean; worktrees with uncommitted changes stay on disk.';
const LIVE_WORKTREE = {
  slug: 'feat-a',
  path: '/tmp/project/.qwen/worktrees/feat-a',
  branch: 'worktree-feat-a',
};

let root: Root;
let container: HTMLDivElement;

const openSessions = vi.fn();
const loadSession = vi.fn();

function renderSidebar(canOpenSessionsOverview = true): void {
  act(() => {
    root.render(
      <I18nProvider language="en">
        <WebShellSidebar
          collapsed={false}
          onCollapsedChange={() => {}}
          onOpenSettings={() => {}}
          onOpenDaemonStatus={() => {}}
          onOpenScheduledTasks={() => {}}
          onOpenGoals={() => {}}
          canOpenSessionsOverview={canOpenSessionsOverview}
          onOpenSessions={openSessions}
          onOpenSplitView={() => {}}
          onNewSession={() => false}
          onLoadSession={loadSession}
          onError={() => {}}
          sessionActions={{ inlineItems: ['delete'] }}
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

function deleteDialog(): HTMLElement {
  const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]');
  expect(dialog).not.toBeNull();
  return dialog!;
}

function sidebarAction(label: string): HTMLButtonElement {
  const action = Array.from(
    container.querySelectorAll<HTMLButtonElement>('button'),
  ).find(
    (button) =>
      button.textContent?.trim() === label ||
      button.getAttribute('aria-label') === label,
  );
  expect(action).toBeDefined();
  return action!;
}

beforeEach(() => {
  window.localStorage.clear();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  connection.capabilities = undefined;
  workspace.capabilities = undefined;
  mockLivePresence = null;
  active.sessions = [];
  active.data = active.sessions;
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  window.localStorage.clear();
});

describe('sidebar worktree sleep', () => {
  const removed = {
    ...LIVE_WORKTREE,
    worktreeRemoved: { archiveKey: 'snapshot' },
    canRestore: true,
  };

  beforeEach(() => {
    openSessions.mockClear();
    loadSession.mockClear();
    connection.capabilities = {
      qwenCodeVersion: '1.2.3',
      features: ['session_worktree_restore_v1'],
    };
    active.sessions = [
      makeSidebarSession('sleep', {
        displayName: 'Sleeping',
        worktree: removed,
      }),
    ];
    active.data = active.sessions;
  });

  it('navigates to overview without activating the session row and lets global shortcuts bubble', async () => {
    const windowKeys: string[] = [];
    const onWindowKeyDown = (event: KeyboardEvent) => {
      windowKeys.push(event.ctrlKey ? `Ctrl+${event.key}` : event.key);
    };
    window.addEventListener('keydown', onWindowKeyDown);
    try {
      renderSidebar();
      await flushSidebar();
      const row = sessionRow('Sleeping');
      expect(row.textContent).toContain('Worktree asleep');
      const shortcut = sidebarAction('Restore via overview');
      expect(shortcut.getAttribute('aria-label')).toContain('Sleeping');
      expect(shortcut.className).toContain('pointer-coarse:min-h-11');
      act(() => {
        shortcut.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
        );
        shortcut.dispatchEvent(
          new KeyboardEvent('keydown', { key: ' ', bubbles: true }),
        );
        shortcut.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
        );
        shortcut.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: 'b',
            ctrlKey: true,
            bubbles: true,
          }),
        );
        click(shortcut);
      });
      expect(windowKeys).toEqual(['Escape', 'Ctrl+b']);
      expect(openSessions).toHaveBeenCalledTimes(1);
      expect(loadSession).not.toHaveBeenCalled();
      await act(async () => click(row));
      expect(loadSession).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener('keydown', onWindowKeyDown);
    }
  });

  it('hides sleeping status while live-starting and omits the shortcut on untrusted rows', async () => {
    mockLivePresence = {
      state: 'starting',
      coordinator: { sessionId: 'sleep', workspaceCwd: '/tmp/project' },
    };
    renderSidebar();
    await flushSidebar();
    expect(container.textContent).not.toContain('Worktree asleep');
    expect(container.textContent).not.toContain('Restore via overview');

    mockLivePresence = null;
    connection.capabilities = {
      qwenCodeVersion: '1.2.3',
      features: ['session_worktree_restore_v1'],
      workspaceCwd: '/tmp/untrusted',
      workspaces: [
        {
          id: 'w-untrusted',
          cwd: '/tmp/untrusted',
          primary: true,
          trusted: false,
        },
      ],
    };
    workspace.capabilities = connection.capabilities;
    active.sessions = [
      makeSidebarSession('sleep', {
        displayName: 'Sleeping',
        workspaceCwd: '/tmp/untrusted',
        worktree: removed,
      }),
    ];
    active.data = active.sessions;
    renderSidebar();
    await flushSidebar();
    const row = sessionRow('Sleeping');
    expect(row.textContent).toContain('Worktree asleep');
    expect(row.textContent).not.toContain('Restore via overview');
  });

  it.each([false, undefined])(
    'does not offer recovery for canRestore=%s',
    async (canRestore) => {
      active.sessions[0].worktree = { ...removed, canRestore };
      renderSidebar();
      await flushSidebar();
      const row = sessionRow('Sleeping');
      expect(row.textContent).toContain(
        canRestore === false ? 'restore blocked' : 'restore status unknown',
      );
      expect(row.textContent).not.toContain('Restore via overview');
    },
  );

  it.each([
    { hasActivePrompt: true },
    { hasRunningBackgroundTasks: true },
    { isArchived: true },
    { isWaitingForPermission: true },
    { worktree: LIVE_WORKTREE },
  ])('does not infer sleep for %o', async (state) => {
    Object.assign(active.sessions[0], state);
    renderSidebar();
    await flushSidebar();
    expect(container.textContent).not.toContain('Worktree asleep');
    expect(container.textContent).not.toContain('Restore via overview');
  });

  it.each(['overview', 'capability'])(
    'keeps status without %s',
    async (missing) => {
      if (missing === 'capability') connection.capabilities = undefined;
      renderSidebar(missing !== 'overview');
      await flushSidebar();
      const row = sessionRow('Sleeping');
      expect(row.textContent).toContain('Worktree asleep');
      expect(row.textContent).not.toContain('Restore via overview');
    },
  );
});

describe('session delete worktree lifecycle hint', () => {
  it('detects only live managed worktrees', () => {
    expect(hasLiveManagedWorktree({})).toBe(false);
    expect(hasLiveManagedWorktree({ worktree: { ...LIVE_WORKTREE } })).toBe(
      true,
    );
    expect(
      hasLiveManagedWorktree({
        worktree: { ...LIVE_WORKTREE, worktreeRemoved: { archiveKey: 'k' } },
      }),
    ).toBe(false);
    expect(
      hasAnyLiveManagedWorktree([{}, { worktree: { ...LIVE_WORKTREE } }]),
    ).toBe(true);
    expect(hasAnyLiveManagedWorktree([{}])).toBe(false);
  });

  it('shows the worktree impact hint in the delete confirmation for a live worktree session', async () => {
    active.sessions = [
      makeSidebarSession('wt', {
        displayName: 'Worktree session',
        worktree: { ...LIVE_WORKTREE },
      }),
    ];
    active.data = active.sessions;
    renderSidebar();
    await flushSidebar();

    const deleteButton = sessionRow(
      'Worktree session',
    ).querySelector<HTMLButtonElement>('button[aria-label="Delete"]');
    expect(deleteButton).not.toBeNull();
    act(() => click(deleteButton!));
    expect(deleteDialog().textContent).toContain(HINT);
  });

  it('omits the worktree impact hint when no delete target has a live worktree', async () => {
    active.sessions = [
      makeSidebarSession('removed', {
        displayName: 'Removed worktree',
        worktree: {
          ...LIVE_WORKTREE,
          worktreeRemoved: { archiveKey: 'archive-key' },
        },
      }),
      makeSidebarSession('plain', { displayName: 'Plain session' }),
    ];
    active.data = active.sessions;
    renderSidebar();
    await flushSidebar();

    for (const name of ['Removed worktree', 'Plain session']) {
      const deleteButton = sessionRow(name).querySelector<HTMLButtonElement>(
        'button[aria-label="Delete"]',
      );
      expect(deleteButton).not.toBeNull();
      act(() => click(deleteButton!));
      expect(deleteDialog().textContent).not.toContain(HINT);
      act(() => {
        deleteDialog().dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
        );
      });
    }
  });

  it('shows the hint in the bulk delete confirmation when any target has a live worktree', async () => {
    connection.capabilities = {
      qwenCodeVersion: '1.2.3',
      features: [
        'session_archive',
        'session_archive_idle_guard',
        'session_delete_idle_guard',
      ],
    };
    workspace.capabilities = connection.capabilities;
    active.sessions = [
      makeSidebarSession('wt', {
        displayName: 'Worktree session',
        worktree: { ...LIVE_WORKTREE },
      }),
      makeSidebarSession('plain', { displayName: 'Plain session' }),
    ];
    active.data = active.sessions;
    renderSidebar();
    await flushSidebar();

    act(() => click(sidebarAction('Select sessions')));
    const checkbox = container.querySelector<HTMLElement>(
      '[role="checkbox"][aria-label="Select Worktree session"]',
    );
    expect(checkbox).not.toBeNull();
    act(() => click(checkbox!));
    act(() => click(sidebarAction('Delete')));
    expect(deleteDialog().textContent).toContain(HINT);
  });
});
