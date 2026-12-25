// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  DaemonSessionSummary,
  DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';
import {
  flushSidebar,
  installSidebarDomShims,
  resolveWebShellSessions,
} from '../../test/sidebarHarness';
import { SESSION_FOLD_WORKING_STORAGE_KEY } from './session-display-options';
import { COLLAPSED_SESSION_SECTIONS_STORAGE_KEY } from './collapsedSessionSections';
import { writeWorkspaceExpanded } from './workspaceExpansion';
import type { ActivityEntry } from './activity-model';

const { connection, workspace, workspaceActions, active, activity } =
  vi.hoisted(() => {
    const active = {
      sessions: [] as DaemonSessionSummary[],
      data: [] as DaemonSessionSummary[] | undefined,
      loading: false,
      error: null as Error | null,
      reload: vi.fn().mockResolvedValue(undefined),
      deleteSession: vi.fn().mockResolvedValue(true),
      archiveSession: vi.fn().mockResolvedValue(true),
      unarchiveSession: vi.fn().mockResolvedValue(true),
      exportSession: vi.fn(),
    };
    return {
      connection: {
        status: 'connected',
        sessionId: null as string | null,
        workspaceCwd: '/tmp/project',
        capabilities: undefined as
          | {
              qwenCodeVersion: string;
              features: string[];
              workspaces?: DaemonWorkspaceCapability[];
            }
          | undefined,
      },
      workspace: {
        baseUrl: '',
        capabilities: undefined as
          | {
              qwenCodeVersion: string;
              features: string[];
              workspaces?: DaemonWorkspaceCapability[];
            }
          | undefined,
        client: {
          getWorkspaceOrder: vi.fn().mockResolvedValue({ cwds: [] }),
          setWorkspaceOrder: vi.fn().mockResolvedValue({ cwds: [] }),
          searchWorkspaceSessions: vi.fn().mockResolvedValue({ results: [] }),
          listWorkspaceSessionsPage: vi.fn(() =>
            Promise.resolve({ sessions: active.sessions }),
          ),
          listStandaloneSessionsPage: vi.fn(() =>
            Promise.resolve({ sessions: [] }),
          ),
          workspaceByCwd: vi.fn(() => ({
            listWorkspaceSessions: vi.fn().mockResolvedValue([]),
            workspaceGit: vi
              .fn()
              .mockResolvedValue({ v: 2, workspaceCwd: '', branch: null }),
            listSessionGroups: vi
              .fn()
              .mockResolvedValue({ groups: [], colorOptions: [] }),
            updateSessionOrganization: vi.fn().mockResolvedValue({}),
            workspaceChannelTypes: vi.fn().mockResolvedValue([]),
            workspaceChannels: vi
              .fn()
              .mockResolvedValue({ revision: '0', instances: {} }),
          })),
        },
        refreshCapabilities: vi.fn(),
      },
      workspaceActions: {
        addWorkspace: vi.fn(),
        updateWorkspace: vi.fn(),
        removeWorkspace: vi.fn(),
        listSessionGroups: vi
          .fn()
          .mockResolvedValue({ groups: [], colorOptions: [] }),
        updateSessionOrganization: vi.fn().mockResolvedValue({}),
      },
      active,
      activity: {
        entries: [] as ActivityEntry[],
        open: false,
        loading: false,
        unavailable: false,
        hasMore: false,
        retry: vi.fn(),
        archive: vi.fn(),
        undo: vi.fn(),
        loadPreview: vi.fn().mockResolvedValue(undefined),
      },
    };
  });

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  DAEMON_APPROVAL_MODES: ['default', 'plan', 'auto-edit', 'auto', 'yolo'],
  useConnection: () => connection,
  useActions: () => ({ renameSession: vi.fn() }),
  useWorkspace: () => workspace,
  useWorkspaceActions: () => workspaceActions,
  useSessions: () => active,
  useChannels: () => ({ data: undefined, catalog: [], channels: {} }),
}));

vi.mock('../../session-catalog/session-catalog-hooks', () => ({
  useWebShellSessions: (options?: {
    enabled?: boolean;
    archiveState?: string;
  }) =>
    resolveWebShellSessions(active, options?.enabled !== false, {
      routeKind: 'legacy',
      workspaceCwd: connection.workspaceCwd,
      options,
    }),
  useSessionCatalogController: () => ({
    refreshQueries: vi.fn(),
    invalidateWorkspace: vi.fn(),
    refreshWorkspace: vi.fn(),
    renamed: vi.fn(),
    toggleSessionPinned: vi.fn(),
  }),
  useSessionCatalogPolling: () => undefined,
  useSessionCatalogQuery: () => ({
    sessions: [],
    loading: false,
    error: undefined,
    reload: vi.fn().mockResolvedValue({ sessions: [] }),
  }),
  useSessionCatalogQueries: () => [],
}));

vi.mock('./use-activity-catalog', () => ({
  activityKey: (workspaceCwd: string, sessionId: string) =>
    JSON.stringify([workspaceCwd, sessionId]),
  useActivityCatalog: () => activity,
}));

const { I18nProvider } = await import('../../i18n');
const { WebShellSidebar } = await import('./WebShellSidebar');
const { SessionSortMenu } = await import('./SessionSortMenu');
const { ActivityDateSessions } = await import('./ActivityDateSessions');

installSidebarDomShims();

const baseCapabilities = {
  qwenCodeVersion: '1.2.3',
  features: ['session_recency_sort', 'session_created_at_sort'],
  workspaces: [
    {
      id: 'ws-primary',
      cwd: '/tmp/project',
      trusted: true,
      primary: true,
    },
  ],
};

function makeSession(
  id: string,
  overrides: Partial<DaemonSessionSummary> = {},
): DaemonSessionSummary {
  return {
    sessionId: id,
    workspaceCwd: '/tmp/project',
    displayName: `Session ${id}`,
    createdAt: '2026-12-22T00:00:00.000Z',
    updatedAt: '2026-12-22T00:00:00.000Z',
    clientCount: 0,
    hasActivePrompt: false,
    isArchived: false,
    isPinned: false,
    groupId: null,
    color: null,
    ...overrides,
  };
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  window.localStorage.clear();
  connection.sessionId = null;
  connection.workspaceCwd = '/tmp/project';
  connection.capabilities = baseCapabilities;
  workspace.capabilities = baseCapabilities;
  workspaceActions.listSessionGroups.mockResolvedValue({
    groups: [],
    colorOptions: [],
  });
  active.sessions = [];
  active.data = [];
  active.loading = false;
  active.error = null;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  window.localStorage.clear();
});

async function renderSidebar(
  props: Partial<ComponentProps<typeof WebShellSidebar>> = {},
) {
  await act(async () => {
    root.render(
      <I18nProvider locale="en">
        <WebShellSidebar
          open
          onClose={vi.fn()}
          onNewSession={vi.fn()}
          onLoadSession={vi.fn()}
          onError={vi.fn()}
          {...props}
        />
      </I18nProvider>,
    );
  });
  await flushSidebar();
}

async function pointerClick(element: HTMLElement): Promise<void> {
  await act(async () => {
    element.dispatchEvent(
      new PointerEvent('pointerdown', { bubbles: true, button: 0 }),
    );
    element.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }));
    element.click();
    await Promise.resolve();
  });
}

describe('WebShellSidebar working fold integration', () => {
  it('toggles Fold working sessions from the desktop display options menu, persists it, and resets on Restore defaults', async () => {
    const onFoldWorkingChange = vi.fn();
    const onDetailedChange = vi.fn();
    const onChange = vi.fn();
    const onWorkspaceChange = vi.fn();
    const onGroupChange = vi.fn();

    await act(async () => {
      root.render(
        <I18nProvider locale="en">
          <SessionSortMenu
            detailed={false}
            onDetailedChange={onDetailedChange}
            foldWorking={false}
            onFoldWorkingChange={onFoldWorkingChange}
            value="updatedAt"
            onChange={onChange}
            workspaceValue="all"
            onWorkspaceChange={onWorkspaceChange}
            groupValue="workspace"
            onGroupChange={onGroupChange}
            groupEnabled={false}
            workspaces={baseCapabilities.workspaces}
          />
        </I18nProvider>,
      );
    });

    const trigger = container.querySelector(
      'button[aria-label="Display options"]',
    ) as HTMLButtonElement;
    expect(trigger).not.toBeNull();
    await pointerClick(trigger);

    const checkbox = Array.from(
      document.querySelectorAll<HTMLElement>('[role="menuitemcheckbox"]'),
    ).find((el) => el.textContent?.includes('Fold working sessions'));
    expect(checkbox).toBeDefined();
    expect(checkbox?.getAttribute('aria-checked')).toBe('false');
    await pointerClick(checkbox!);
    expect(onFoldWorkingChange).toHaveBeenCalledWith(true);

    // Re-open with foldWorking=true and click Restore defaults.
    onFoldWorkingChange.mockClear();
    await act(async () => {
      root.render(
        <I18nProvider locale="en">
          <SessionSortMenu
            detailed={false}
            onDetailedChange={onDetailedChange}
            foldWorking
            onFoldWorkingChange={onFoldWorkingChange}
            value="updatedAt"
            onChange={onChange}
            workspaceValue="all"
            onWorkspaceChange={onWorkspaceChange}
            groupValue="workspace"
            onGroupChange={onGroupChange}
            groupEnabled={false}
            workspaces={baseCapabilities.workspaces}
          />
        </I18nProvider>,
      );
    });
    await pointerClick(
      container.querySelector<HTMLElement>(
        'button[aria-label="Display options"]',
      )!,
    );
    const restore = Array.from(
      document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ).find((el) => el.textContent?.includes('Restore defaults'));
    expect(restore).toBeDefined();
    await pointerClick(restore!);
    expect(onFoldWorkingChange).toHaveBeenCalledWith(false);
  });

  it('exposes the Fold working sessions toggle in the mobile touch sheet', async () => {
    const onFoldWorkingChange = vi.fn();
    await act(async () => {
      root.render(
        <I18nProvider locale="en">
          <SessionSortMenu
            detailed={false}
            onDetailedChange={vi.fn()}
            foldWorking={false}
            onFoldWorkingChange={onFoldWorkingChange}
            value="updatedAt"
            onChange={vi.fn()}
            workspaceValue="all"
            onWorkspaceChange={vi.fn()}
            groupValue="workspace"
            onGroupChange={vi.fn()}
            groupEnabled={false}
            workspaces={baseCapabilities.workspaces}
            touchFriendly
          />
        </I18nProvider>,
      );
    });

    const trigger = container.querySelector(
      'button[aria-label="Display options"]',
    ) as HTMLButtonElement;
    await pointerClick(trigger);

    const checkbox = Array.from(
      document.querySelectorAll<HTMLElement>('[role="menuitemcheckbox"]'),
    ).find((el) => el.textContent?.includes('Fold working sessions'));
    expect(checkbox).toBeDefined();
    expect(checkbox?.getAttribute('aria-checked')).toBe('false');
    await pointerClick(checkbox!);
    expect(onFoldWorkingChange).toHaveBeenCalledWith(true);
  });

  it('folds running primary-workspace sessions and immediately wakes them when they finish or request approval', async () => {
    window.localStorage.setItem(SESSION_FOLD_WORKING_STORAGE_KEY, 'true');
    connection.sessionId = 'current-running';
    active.sessions = [
      makeSession('idle-review', { displayName: 'Needs review' }),
      makeSession('current-running', {
        displayName: 'Current open',
        hasActivePrompt: true,
      }),
      makeSession('bg-worker', {
        displayName: 'Background build',
        hasActivePrompt: true,
      }),
      makeSession('bg-job', {
        displayName: 'Subagent runner',
        hasRunningBackgroundTasks: true,
      }),
      makeSession('pinned-worker', {
        displayName: 'Pinned build',
        hasActivePrompt: true,
        isPinned: true,
      }),
    ];
    active.data = active.sessions;

    await renderSidebar();

    // Active list has idle, current-running, and pinned; bg-worker & bg-job are folded.
    expect(container.textContent).toContain('Needs review');
    expect(container.textContent).toContain('Current open');
    expect(container.textContent).toContain('Pinned build');
    expect(container.textContent).not.toContain('Background build');
    expect(container.textContent).not.toContain('Subagent runner');

    const fold = container.querySelector('[data-web-shell-working-fold]');
    expect(fold?.getAttribute('data-expanded')).toBe('false');
    expect(fold?.querySelector('button')?.textContent).toBe('Working· 2');

    // Waking bg-worker into approval immediately surfaces it out of Working.
    active.sessions = active.sessions.map((s) =>
      s.sessionId === 'bg-worker' ? { ...s, isWaitingForPermission: true } : s,
    );
    active.data = active.sessions;
    await renderSidebar();

    expect(container.textContent).toContain('Background build');
    expect(container.textContent).not.toContain('Subagent runner');
    expect(
      container.querySelector('[data-web-shell-working-fold] button')
        ?.textContent,
    ).toBe('Working· 1');

    // Completing the last working session removes the Working fold entirely (zero empty chrome).
    active.sessions = active.sessions.map((s) =>
      s.sessionId === 'bg-job' ? { ...s, hasRunningBackgroundTasks: false } : s,
    );
    active.data = active.sessions;
    await renderSidebar();

    expect(container.textContent).toContain('Subagent runner');
    expect(container.querySelector('[data-web-shell-working-fold]')).toBeNull();
  });

  it('toggles working fold end-to-end from WebShellSidebar Display options menu and resets on Restore defaults', async () => {
    active.sessions = [
      makeSession('idle-top', { displayName: 'Idle review' }),
      makeSession('run-a', {
        displayName: 'Autopilot alpha',
        hasActivePrompt: true,
      }),
      makeSession('run-b', {
        displayName: 'Autopilot beta',
        hasRunningBackgroundTasks: true,
      }),
    ];
    active.data = active.sessions;

    await renderSidebar();
    // Default off: all sessions visible, no Working fold rendered.
    expect(container.querySelector('[data-web-shell-working-fold]')).toBeNull();
    expect(container.textContent).toContain('Autopilot alpha');
    expect(container.textContent).toContain('Autopilot beta');

    // Open Display options in the live sidebar and enable Fold working sessions.
    const trigger = container.querySelector<HTMLElement>(
      'button[aria-label="Display options"]',
    );
    expect(trigger).not.toBeNull();
    await pointerClick(trigger!);
    const checkbox = Array.from(
      document.querySelectorAll<HTMLElement>('[role="menuitemcheckbox"]'),
    ).find((el) => el.textContent?.includes('Fold working sessions'));
    expect(checkbox).toBeDefined();
    await pointerClick(checkbox!);
    await flushSidebar();

    expect(window.localStorage.getItem(SESSION_FOLD_WORKING_STORAGE_KEY)).toBe(
      'true',
    );
    expect(container.textContent).toContain('Idle review');
    expect(container.textContent).not.toContain('Autopilot alpha');
    expect(container.textContent).not.toContain('Autopilot beta');
    expect(
      container.querySelector('[data-web-shell-working-fold] button')
        ?.textContent,
    ).toBe('Working· 2');

    // Restore defaults turns folding back off and un-folds both sessions.
    await pointerClick(
      container.querySelector<HTMLElement>(
        'button[aria-label="Display options"]',
      )!,
    );
    const restore = Array.from(
      document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ).find((el) => el.textContent?.includes('Restore defaults'));
    expect(restore).toBeDefined();
    await pointerClick(restore!);
    await flushSidebar();

    expect(window.localStorage.getItem(SESSION_FOLD_WORKING_STORAGE_KEY)).toBe(
      'false',
    );
    expect(container.querySelector('[data-web-shell-working-fold]')).toBeNull();
    expect(container.textContent).toContain('Autopilot alpha');
    expect(container.textContent).toContain('Autopilot beta');
  });

  it('aggregates working entries into a single Working fold in ActivityDateSessions without empty notice', async () => {
    const entries: ActivityEntry[] = [
      {
        key: '["/tmp/a","w1"]',
        session: makeSession('w1', {
          workspaceCwd: '/tmp/a',
          displayName: 'Alpha running',
          hasActivePrompt: true,
          updatedAt: new Date().toISOString(),
        }),
      },
      {
        key: '["/tmp/b","w2"]',
        session: makeSession('w2', {
          workspaceCwd: '/tmp/b',
          displayName: 'Beta running',
          hasRunningBackgroundTasks: true,
          updatedAt: new Date(Date.now() - 86_400_000 * 3).toISOString(),
        }),
      },
    ];

    await act(async () => {
      root.render(
        <I18nProvider locale="en">
          <ActivityDateSessions
            entries={entries}
            sortBy="updatedAt"
            loading={false}
            unavailable={false}
            hasMore={false}
            onRetry={vi.fn()}
            sessionIdentity={(s) => `${s.workspaceCwd}:${s.sessionId}`}
            foldWorking
            renderSession={(entry) => (
              <div key={entry.key} data-testid="activity-row">
                {entry.session.displayName}
              </div>
            )}
          />
        </I18nProvider>,
      );
    });

    // Only one Working fold exists across date buckets, and no false "No sessions" text renders.
    const folds = container.querySelectorAll('[data-web-shell-working-fold]');
    expect(folds).toHaveLength(1);
    expect(folds[0]?.querySelector('button')?.textContent).toBe('Working· 2');
    expect(container.textContent).not.toContain('No sessions');
    expect(
      container.querySelectorAll('[data-testid="activity-row"]'),
    ).toHaveLength(0);

    act(() => {
      folds[0]?.querySelector('button')?.click();
    });
    expect(
      container.querySelectorAll('[data-testid="activity-row"]'),
    ).toHaveLength(2);
  });

  it('does not show the empty-state notice when every primary workspace session is working', async () => {
    window.localStorage.setItem(SESSION_FOLD_WORKING_STORAGE_KEY, 'true');
    active.sessions = [
      makeSession('worker-a', {
        displayName: 'Worker alpha',
        hasActivePrompt: true,
      }),
      makeSession('worker-b', {
        displayName: 'Worker beta',
        hasRunningBackgroundTasks: true,
      }),
    ];
    active.data = active.sessions;

    await renderSidebar();

    expect(container.textContent).not.toContain('No sessions');
    expect(
      container.querySelector('[data-web-shell-working-fold] button')
        ?.textContent,
    ).toBe('Working· 2');
    expect(
      container
        .querySelector('[data-web-shell-working-fold]')
        ?.getAttribute('data-expanded'),
    ).toBe('false');
  });

  it('keeps Ungrouped and color sections expanded when a folded session wakes for approval', async () => {
    window.localStorage.setItem(SESSION_FOLD_WORKING_STORAGE_KEY, 'true');
    const orgCapabilities = {
      ...baseCapabilities,
      features: [...baseCapabilities.features, 'session_organization'],
    };
    connection.capabilities = orgCapabilities;
    workspace.capabilities = orgCapabilities;
    workspaceActions.listSessionGroups.mockResolvedValue({
      groups: [{ id: 'group-1', name: 'Work', color: 'blue' }],
      colorOptions: ['blue'],
    });
    active.sessions = [
      makeSession('group-idle', {
        displayName: 'Group idle',
        groupId: 'group-1',
      }),
      makeSession('ungrouped-running', {
        displayName: 'Ungrouped running',
        hasActivePrompt: true,
      }),
      makeSession('blue-running', {
        displayName: 'Blue running',
        color: 'blue',
        hasActivePrompt: true,
      }),
    ];
    active.data = active.sessions;

    await renderSidebar();
    await flushSidebar();
    expect(
      container.querySelector('[data-web-shell-working-fold] button')
        ?.textContent,
    ).toBe('Working· 2');

    active.sessions = active.sessions.map((session) =>
      session.hasActivePrompt
        ? {
            ...session,
            hasActivePrompt: false,
            isWaitingForPermission: true,
          }
        : session,
    );
    active.data = active.sessions;
    await renderSidebar();

    expect(container.querySelector('[data-web-shell-working-fold]')).toBeNull();
    expect(container.textContent).toContain('Ungrouped running');
    expect(container.textContent).toContain('Blue running');
    const findSectionHeader = (label: string) =>
      Array.from(container.querySelectorAll('button')).find((button) =>
        button.textContent?.includes(label),
      );
    expect(findSectionHeader('Ungrouped')?.getAttribute('aria-expanded')).toBe(
      'true',
    );
    expect(findSectionHeader('Blue')?.getAttribute('aria-expanded')).toBe(
      'true',
    );
    const collapsed = JSON.parse(
      window.localStorage.getItem(COLLAPSED_SESSION_SECTIONS_STORAGE_KEY) ??
        '[]',
    ) as string[];
    expect(collapsed).not.toContain('recent');
    expect(collapsed).not.toContain('color:blue');
  });

  it('suspends the Recent Working fold during bulk selection mode through WebShellSidebar', async () => {
    const caps = {
      ...baseCapabilities,
      features: [
        ...baseCapabilities.features,
        'session_organization',
        'workspace_qualified_rest_core',
      ],
    };
    connection.capabilities = caps;
    workspace.capabilities = caps;
    window.localStorage.setItem(SESSION_FOLD_WORKING_STORAGE_KEY, 'true');
    writeWorkspaceExpanded('recent-sessions', true);
    active.sessions = [
      makeSession('recent-idle', { displayName: 'Recent idle' }),
      makeSession('recent-work', {
        displayName: 'Recent work',
        hasActivePrompt: true,
      }),
    ];
    active.data = active.sessions;

    await renderSidebar();
    await flushSidebar();
    const recent = container.querySelector('[data-testid="recent-sessions"]');
    expect(recent).not.toBeNull();
    expect(
      recent?.querySelector('[data-web-shell-working-fold] button')
        ?.textContent,
    ).toBe('Working· 1');

    const selectButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Select sessions"]',
    );
    expect(selectButton).not.toBeNull();
    await pointerClick(selectButton!);
    await flushSidebar();
    expect(
      container.querySelector(
        '[data-testid="recent-sessions"] [data-web-shell-working-fold]',
      ),
    ).toBeNull();
  });

  it('starts a brand-new color section collapsed when a session is colored mid-session', async () => {
    window.localStorage.setItem(SESSION_FOLD_WORKING_STORAGE_KEY, 'true');
    const orgCapabilities = {
      ...baseCapabilities,
      features: [...baseCapabilities.features, 'session_organization'],
    };
    connection.capabilities = orgCapabilities;
    workspace.capabilities = orgCapabilities;
    workspaceActions.listSessionGroups.mockResolvedValue({
      groups: [{ id: 'group-1', name: 'Work', color: 'blue' }],
      colorOptions: ['blue'],
    });
    active.sessions = [
      makeSession('group-idle', {
        displayName: 'Group idle',
        groupId: 'group-1',
      }),
      makeSession('plain-idle', { displayName: 'Plain idle' }),
    ];
    active.data = active.sessions;

    await renderSidebar();
    await flushSidebar();
    expect(
      Array.from(container.querySelectorAll('button')).find((button) =>
        button.textContent?.includes('Blue'),
      ),
    ).toBeUndefined();

    active.sessions = active.sessions.map((session) =>
      session.sessionId === 'plain-idle'
        ? { ...session, color: 'blue' }
        : session,
    );
    active.data = active.sessions;
    await renderSidebar();
    await flushSidebar();

    const blueHeader = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.includes('Blue'),
    );
    expect(blueHeader).toBeDefined();
    expect(blueHeader?.getAttribute('aria-expanded')).toBe('false');
    const collapsed = JSON.parse(
      window.localStorage.getItem(COLLAPSED_SESSION_SECTIONS_STORAGE_KEY) ??
        '[]',
    ) as string[];
    expect(collapsed).toContain('color:blue');
  });

  it('keeps a running parent of a pinned child active in the flat primary list', async () => {
    window.localStorage.setItem(SESSION_FOLD_WORKING_STORAGE_KEY, 'true');
    active.sessions = [
      makeSession('parent-running', {
        displayName: 'Parent running',
        hasActivePrompt: true,
      }),
      makeSession('pinned-child', {
        displayName: 'Pinned child',
        parentSessionId: 'parent-running',
        isPinned: true,
      }),
    ];
    active.data = active.sessions;

    await renderSidebar();
    await flushSidebar();

    expect(container.querySelector('[data-web-shell-working-fold]')).toBeNull();
    expect(container.textContent).toContain('Parent running');
  });

  it('keeps a running parent of a pinned child active in a grouped primary list', async () => {
    window.localStorage.setItem(SESSION_FOLD_WORKING_STORAGE_KEY, 'true');
    const orgCapabilities = {
      ...baseCapabilities,
      features: [...baseCapabilities.features, 'session_organization'],
    };
    connection.capabilities = orgCapabilities;
    workspace.capabilities = orgCapabilities;
    workspaceActions.listSessionGroups.mockResolvedValue({
      groups: [{ id: 'group-1', name: 'Work', color: 'blue' }],
      colorOptions: ['blue'],
    });
    active.sessions = [
      makeSession('parent-running', {
        displayName: 'Parent running',
        hasActivePrompt: true,
      }),
      makeSession('pinned-child', {
        displayName: 'Pinned child',
        parentSessionId: 'parent-running',
        isPinned: true,
      }),
    ];
    active.data = active.sessions;

    await renderSidebar();
    await flushSidebar();

    expect(container.querySelector('[data-web-shell-working-fold]')).toBeNull();
    expect(container.textContent).toContain('Parent running');
  });

  it('temporarily expands a collapsed group while renaming a session moved from Working', async () => {
    window.localStorage.setItem(SESSION_FOLD_WORKING_STORAGE_KEY, 'true');
    const renameCapabilities = {
      ...baseCapabilities,
      features: [
        ...baseCapabilities.features,
        'session_organization',
        'workspace_session_metadata',
      ],
    };
    connection.capabilities = renameCapabilities;
    workspace.capabilities = renameCapabilities;
    workspaceActions.listSessionGroups.mockResolvedValue({
      groups: [{ id: 'group-1', name: 'Work', color: 'blue' }],
      colorOptions: ['blue'],
    });
    active.sessions = [
      makeSession('group-idle', {
        displayName: 'Group idle',
        groupId: 'group-1',
      }),
      makeSession('group-running', {
        displayName: 'Group running',
        groupId: 'group-1',
        hasActivePrompt: true,
      }),
    ];
    active.data = active.sessions;

    await renderSidebar();
    await flushSidebar();
    const workHeader = () =>
      Array.from(container.querySelectorAll('button')).find((button) =>
        (button.textContent ?? '').startsWith('Work·'),
      );
    expect(workHeader()?.getAttribute('aria-expanded')).toBe('true');
    await pointerClick(workHeader()!);
    await flushSidebar();
    expect(workHeader()?.getAttribute('aria-expanded')).toBe('false');

    const foldButton = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-working-fold] > div > button',
    );
    expect(foldButton).not.toBeNull();
    await pointerClick(foldButton!);
    await flushSidebar();

    const runningTitle = Array.from(
      container.querySelectorAll('[data-web-shell-session-title]'),
    ).find((title) => title.textContent?.includes('Group running'));
    expect(runningTitle).toBeDefined();
    act(() => {
      runningTitle!.dispatchEvent(
        new MouseEvent('dblclick', { bubbles: true }),
      );
    });
    await flushSidebar();

    const renameInput = container.querySelector<HTMLInputElement>(
      'input[aria-label^="Rename:"]',
    );
    expect(renameInput).not.toBeNull();
    expect(workHeader()?.getAttribute('aria-expanded')).toBe('true');
    const collapsed = JSON.parse(
      window.localStorage.getItem(COLLAPSED_SESSION_SECTIONS_STORAGE_KEY) ??
        '[]',
    ) as string[];
    expect(collapsed).toContain('group:group-1');

    act(() => {
      renameInput!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      );
    });
    await flushSidebar();
    expect(container.querySelector('input[aria-label^="Rename:"]')).toBeNull();
    expect(workHeader()?.getAttribute('aria-expanded')).toBe('false');
  });

  it('expands the Recent preview when a rename is started from Recent', async () => {
    const caps = {
      ...baseCapabilities,
      features: [
        ...baseCapabilities.features,
        'session_organization',
        'workspace_qualified_rest_core',
        'workspace_session_metadata',
      ],
    };
    connection.capabilities = caps;
    workspace.capabilities = caps;
    window.localStorage.setItem(SESSION_FOLD_WORKING_STORAGE_KEY, 'true');
    writeWorkspaceExpanded('recent-sessions', true);
    active.sessions = [
      ...Array.from({ length: 5 }, (_, i) =>
        makeSession(`recent-idle-${i + 1}`, {
          displayName: `Recent idle ${i + 1}`,
          updatedAt: `2026-12-22T0${6 - i}:00:00.000Z`,
        }),
      ),
      makeSession('recent-work-old', {
        displayName: 'Recent work old',
        hasActivePrompt: true,
        updatedAt: '2026-12-21T00:00:00.000Z',
      }),
    ];
    active.data = active.sessions;

    await renderSidebar();
    await flushSidebar();
    const recent = container.querySelector<HTMLElement>(
      '[data-testid="recent-sessions"]',
    );
    expect(recent).not.toBeNull();
    const foldButton = recent!.querySelector<HTMLButtonElement>(
      '[data-web-shell-working-fold] > div > button',
    );
    expect(foldButton).not.toBeNull();
    await pointerClick(foldButton!);
    await flushSidebar();

    const title = Array.from(
      recent!.querySelectorAll('[data-web-shell-session-title]'),
    ).find((node) => node.textContent?.includes('Recent work old'));
    expect(title).toBeDefined();
    const row = title!.parentElement?.parentElement;
    const more = row?.querySelector<HTMLButtonElement>(
      'button[aria-label="More actions"]',
    );
    expect(more).not.toBeNull();
    act(() => {
      more!.dispatchEvent(
        new PointerEvent('pointerdown', { bubbles: true, button: 0 }),
      );
    });
    await flushSidebar();
    const menu = document.querySelector<HTMLElement>('[role="menu"]');
    expect(menu).not.toBeNull();
    const renameItem = Array.from(
      menu!.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ).find((item) => item.textContent?.trim() === 'Rename');
    expect(renameItem).not.toBeUndefined();
    act(() => {
      renameItem!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flushSidebar();

    expect(
      recent!.querySelector('input[aria-label^="Rename:"]'),
    ).not.toBeNull();
    expect(recent!.textContent).not.toContain('Show 1 more');
  });
});
