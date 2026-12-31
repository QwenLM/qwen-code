// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  STANDALONE_SESSIONS_CAPABILITY,
  type DaemonClient,
  type DaemonSessionSummary,
  type DaemonStandaloneSessionSummary,
  type DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';
import { SIDEBAR_SESSION_PREVIEW_LIMIT } from '../../constants/sessions';
import { I18nProvider } from '../../i18n';
import { createSidebarMocks, flushSidebar } from '../../test/sidebarHarness';
import { writeWorkspaceExpanded } from './workspaceExpansion';

const mocks = createSidebarMocks({
  workspaceCapabilities: {
    qwenCodeVersion: '1.2.3',
    features: [STANDALONE_SESSIONS_CAPABILITY],
  },
});
const { connection, workspace } = mocks;
const listStandaloneSessionsPage = vi.fn();

Object.assign(workspace.client, {
  listStandaloneSessionsPage,
});

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useConnection: () => connection,
  useStreamingState: () => 'idle',
  useWorkspace: () => workspace,
}));

const { RecentSessions } = await import('./RecentSessions');
const { StandaloneRecents } = await import('./StandaloneRecents');

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

function makeSession(
  id: string,
  overrides: Partial<DaemonSessionSummary> = {},
): DaemonSessionSummary {
  return {
    sessionId: id,
    workspaceCwd: '/repo/demo',
    displayName: `Session ${id}`,
    createdAt: '2026-12-22T00:00:00.000Z',
    updatedAt: '2026-12-22T00:00:00.000Z',
    clientCount: 0,
    hasActivePrompt: false,
    isArchived: false,
    ...overrides,
  };
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  window.localStorage.clear();
  listStandaloneSessionsPage.mockReset();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  window.localStorage.clear();
});

describe('RecentSessions and StandaloneRecents working fold', () => {
  it('folds running recent sessions, keeps parents with attention children active, and reports exact sliced visibleKeys', async () => {
    writeWorkspaceExpanded('recent-sessions', true);
    const totalWorkers = SIDEBAR_SESSION_PREVIEW_LIMIT + 2;
    const workers = Array.from({ length: totalWorkers }, (_, i) =>
      makeSession(`worker-${i}`, {
        hasActivePrompt: true,
        updatedAt: `2026-12-22T0${i}:00:00.000Z`,
      }),
    );
    const sessions: DaemonSessionSummary[] = [
      makeSession('idle-1', { updatedAt: '2026-12-22T12:00:00.000Z' }),
      makeSession('parent-with-approval-child', {
        hasActivePrompt: true,
        updatedAt: '2026-12-22T11:00:00.000Z',
      }),
      makeSession('child-approval', {
        parentSessionId: 'parent-with-approval-child',
        isWaitingForPermission: true,
        updatedAt: '2026-12-22T11:30:00.000Z',
      }),
      ...workers,
    ];
    const client = {
      listWorkspaceSessionsPage: vi.fn().mockResolvedValue({ sessions }),
      listStandaloneSessionsPage: vi.fn().mockResolvedValue({ sessions: [] }),
    } as unknown as DaemonClient;
    const workspaces: DaemonWorkspaceCapability[] = [
      { id: 'ws-1', cwd: '/repo/demo', trusted: true, primary: true },
    ];
    const onVisibleRowsChange = vi.fn();

    await act(async () => {
      root.render(
        <I18nProvider locale="en">
          <RecentSessions
            client={client}
            workspaces={workspaces}
            includeStandalone={false}
            sourceMetadataEnabled={false}
            organizationEnabled={false}
            refreshKey={0}
            onNewSession={vi.fn()}
            newSessionDisabled={false}
            foldWorking
            onVisibleRowsChange={onVisibleRowsChange}
            renderSession={(entry) => (
              <div
                key={entry.session.sessionId}
                data-testid="recent-row"
                data-session-id={entry.session.sessionId}
              >
                {entry.session.displayName}
              </div>
            )}
          />
        </I18nProvider>,
      );
    });
    await flushSidebar();

    // Only idle-1 and parent-with-approval-child stay active; all workers are folded.
    const activeIds = Array.from(
      container.querySelectorAll('[data-testid="recent-row"]'),
    ).map((n) => n.getAttribute('data-session-id'));
    expect(activeIds.sort()).toEqual(['idle-1', 'parent-with-approval-child']);

    const fold = container.querySelector('[data-web-shell-working-fold]');
    expect(fold?.querySelector('button')?.textContent).toBe(
      `Working· ${totalWorkers}`,
    );

    // Expanding Working slices to SIDEBAR_SESSION_PREVIEW_LIMIT and visibleKeys matches exact rendered row count.
    await act(async () => {
      fold?.querySelector('button')?.click();
    });
    const renderedAfterExpand = container.querySelectorAll(
      '[data-testid="recent-row"]',
    );
    expect(renderedAfterExpand).toHaveLength(2 + SIDEBAR_SESSION_PREVIEW_LIMIT);
    const lastReportedKeys = JSON.parse(
      onVisibleRowsChange.mock.calls.at(-1)?.[0] ?? '[]',
    ) as string[];
    expect(lastReportedKeys).toHaveLength(2 + SIDEBAR_SESSION_PREVIEW_LIMIT);
  });

  it('folds active standalone sessions, auto-expands on search, and leaves archived standalone untouched', async () => {
    const standaloneRows: DaemonStandaloneSessionSummary[] = [
      {
        sessionId: 'st-idle',
        displayName: 'Standalone notes',
        createdAt: '2026-12-22T00:00:00.000Z',
        updatedAt: '2026-12-22T02:00:00.000Z',
        hasActivePrompt: false,
      },
      {
        sessionId: 'st-work',
        displayName: 'Standalone deploy job',
        createdAt: '2026-12-22T00:00:00.000Z',
        updatedAt: '2026-12-22T03:00:00.000Z',
        hasActivePrompt: true,
      },
    ];
    listStandaloneSessionsPage.mockResolvedValue({ sessions: standaloneRows });

    const renderStandalone = (
      archiveState: 'active' | 'archived',
      searchQuery = '',
    ) =>
      act(async () => {
        root.render(
          <I18nProvider locale="en">
            <StandaloneRecents
              archiveState={archiveState}
              searchQuery={searchQuery}
              refreshKey={0}
              foldWorking
              renderSession={(s) => (
                <div
                  key={s.sessionId}
                  data-testid="standalone-row"
                  data-session-id={s.sessionId}
                >
                  {s.displayName}
                </div>
              )}
              onLoadSession={vi.fn()}
              onError={vi.fn()}
              onNotice={vi.fn()}
            />
          </I18nProvider>,
        );
      });

    await renderStandalone('active');
    await flushSidebar();

    expect(
      Array.from(
        container.querySelectorAll('[data-testid="standalone-row"]'),
      ).map((n) => n.getAttribute('data-session-id')),
    ).toEqual(['st-idle']);
    expect(
      container
        .querySelector('[data-web-shell-working-fold]')
        ?.getAttribute('data-expanded'),
    ).toBe('false');

    // Searching auto-expands the Working fold so the matching standalone session is visible.
    await renderStandalone('active', 'deploy');
    await flushSidebar();
    expect(
      container
        .querySelector('[data-web-shell-working-fold]')
        ?.getAttribute('data-expanded'),
    ).toBe('true');
    expect(
      Array.from(
        container.querySelectorAll('[data-testid="standalone-row"]'),
      ).map((n) => n.getAttribute('data-session-id')),
    ).toEqual(['st-work']);

    // Archived standalone list never folds into Working.
    await renderStandalone('archived');
    await flushSidebar();
    expect(container.querySelector('[data-web-shell-working-fold]')).toBeNull();
  });

  it('keeps a Recent parent active when a transitive grandchild requires approval', async () => {
    writeWorkspaceExpanded('recent-sessions', true);
    const sessions: DaemonSessionSummary[] = [
      makeSession('root-running', {
        hasActivePrompt: true,
        updatedAt: '2026-12-22T05:00:00.000Z',
      }),
      makeSession('child-idle', {
        parentSessionId: 'root-running',
        updatedAt: '2026-12-22T04:00:00.000Z',
      }),
      makeSession('grandchild-approval', {
        parentSessionId: 'child-idle',
        isWaitingForPermission: true,
        updatedAt: '2026-12-22T03:00:00.000Z',
      }),
    ];
    const client = {
      listWorkspaceSessionsPage: vi.fn().mockResolvedValue({ sessions }),
      listStandaloneSessionsPage: vi.fn().mockResolvedValue({ sessions: [] }),
    } as unknown as DaemonClient;
    const workspaces: DaemonWorkspaceCapability[] = [
      { id: 'ws-1', cwd: '/repo/demo', trusted: true, primary: true },
    ];

    await act(async () => {
      root.render(
        <I18nProvider locale="en">
          <RecentSessions
            client={client}
            workspaces={workspaces}
            includeStandalone={false}
            sourceMetadataEnabled={false}
            organizationEnabled={false}
            refreshKey={0}
            onNewSession={vi.fn()}
            newSessionDisabled={false}
            foldWorking
            renderSession={(entry) => (
              <div
                key={entry.session.sessionId}
                data-testid="recent-row"
                data-session-id={entry.session.sessionId}
              >
                {entry.session.displayName}
              </div>
            )}
          />
        </I18nProvider>,
      );
    });
    await flushSidebar();

    expect(
      Array.from(container.querySelectorAll('[data-testid="recent-row"]')).map(
        (n) => n.getAttribute('data-session-id'),
      ),
    ).toEqual(['root-running']);
    expect(container.querySelector('[data-web-shell-working-fold]')).toBeNull();
  });

  it('keeps a Standalone parent active when a transitive grandchild requires approval', async () => {
    const standaloneRows: DaemonStandaloneSessionSummary[] = [
      {
        sessionId: 'st-root',
        workspaceCwd: '/standalone/workspace',
        displayName: 'Standalone root',
        createdAt: '2026-12-22T05:00:00.000Z',
        updatedAt: '2026-12-22T05:00:00.000Z',
        hasActivePrompt: true,
      },
      {
        sessionId: 'st-child',
        workspaceCwd: '/standalone/workspace',
        parentSessionId: 'st-root',
        displayName: 'Standalone child',
        createdAt: '2026-12-22T04:00:00.000Z',
        updatedAt: '2026-12-22T04:00:00.000Z',
      },
      {
        sessionId: 'st-grandchild',
        workspaceCwd: '/standalone/workspace',
        parentSessionId: 'st-child',
        displayName: 'Standalone grandchild',
        createdAt: '2026-12-22T03:00:00.000Z',
        updatedAt: '2026-12-22T03:00:00.000Z',
        isWaitingForPermission: true,
      },
    ];
    listStandaloneSessionsPage.mockResolvedValue({
      sessions: standaloneRows,
    });

    await act(async () => {
      root.render(
        <I18nProvider locale="en">
          <StandaloneRecents
            archiveState="active"
            refreshKey={0}
            foldWorking
            renderSession={(s) => (
              <div
                key={s.sessionId}
                data-testid="standalone-row"
                data-session-id={s.sessionId}
              >
                {s.displayName}
              </div>
            )}
            onLoadSession={vi.fn()}
            onError={vi.fn()}
            onNotice={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    await flushSidebar();

    expect(
      Array.from(
        container.querySelectorAll('[data-testid="standalone-row"]'),
      ).map((n) => n.getAttribute('data-session-id')),
    ).toEqual(['st-root']);
    expect(container.querySelector('[data-web-shell-working-fold]')).toBeNull();
  });

  it('suspends the Working fold in RecentSessions while bulk selection mode is active', async () => {
    writeWorkspaceExpanded('recent-sessions', true);
    const sessions: DaemonSessionSummary[] = [
      makeSession('idle-1', {
        updatedAt: '2026-12-22T06:00:00.000Z',
      }),
      makeSession('work-1', {
        hasActivePrompt: true,
        updatedAt: '2026-12-22T05:00:00.000Z',
      }),
      makeSession('work-2', {
        hasRunningBackgroundTasks: true,
        updatedAt: '2026-12-22T04:00:00.000Z',
      }),
    ];
    const client = {
      listWorkspaceSessionsPage: vi.fn().mockResolvedValue({ sessions }),
      listStandaloneSessionsPage: vi.fn().mockResolvedValue({ sessions: [] }),
    } as unknown as DaemonClient;
    const workspaces: DaemonWorkspaceCapability[] = [
      { id: 'ws-1', cwd: '/repo/demo', trusted: true, primary: true },
    ];

    const renderRecent = (selectionMode: boolean) =>
      act(async () => {
        root.render(
          <I18nProvider locale="en">
            <RecentSessions
              client={client}
              workspaces={workspaces}
              includeStandalone={false}
              sourceMetadataEnabled={false}
              organizationEnabled={false}
              refreshKey={0}
              onNewSession={vi.fn()}
              newSessionDisabled={false}
              foldWorking
              selectionMode={selectionMode}
              renderSession={(entry) => (
                <div
                  key={entry.session.sessionId}
                  data-testid="recent-row"
                  data-session-id={entry.session.sessionId}
                >
                  {entry.session.displayName}
                </div>
              )}
            />
          </I18nProvider>,
        );
      });
    const visibleIds = () =>
      Array.from(container.querySelectorAll('[data-testid="recent-row"]'))
        .map((node) => node.getAttribute('data-session-id'))
        .sort();

    await renderRecent(false);
    await flushSidebar();
    expect(
      container.querySelector('[data-web-shell-working-fold]'),
    ).not.toBeNull();
    expect(visibleIds()).toEqual(['idle-1']);

    await renderRecent(true);
    await flushSidebar();
    expect(container.querySelector('[data-web-shell-working-fold]')).toBeNull();
    expect(visibleIds()).toEqual(['idle-1', 'work-1', 'work-2']);

    await renderRecent(false);
    await flushSidebar();
    expect(
      container.querySelector('[data-web-shell-working-fold]'),
    ).not.toBeNull();
    expect(visibleIds()).toEqual(['idle-1']);
  });

  it('reveals a Recent editing row beyond the preview quota and syncs visible keys', async () => {
    writeWorkspaceExpanded('recent-sessions', true);
    const sessions: DaemonSessionSummary[] = [
      ...Array.from({ length: SIDEBAR_SESSION_PREVIEW_LIMIT }, (_, i) =>
        makeSession(`idle-${i + 1}`, {
          updatedAt: `2026-12-22T0${6 - i}:00:00.000Z`,
        }),
      ),
      makeSession('work-old', {
        hasActivePrompt: true,
        updatedAt: '2026-12-21T00:00:00.000Z',
      }),
    ];
    const client = {
      listWorkspaceSessionsPage: vi.fn().mockResolvedValue({ sessions }),
      listStandaloneSessionsPage: vi.fn().mockResolvedValue({ sessions: [] }),
    } as unknown as DaemonClient;
    const workspaces: DaemonWorkspaceCapability[] = [
      { id: 'ws-1', cwd: '/repo/demo', trusted: true, primary: true },
    ];
    const onVisibleRowsChange = vi.fn();
    const renderRecent = (editing: boolean, editingRecent = true) =>
      act(async () => {
        root.render(
          <I18nProvider locale="en">
            <RecentSessions
              client={client}
              workspaces={workspaces}
              includeStandalone={false}
              sourceMetadataEnabled={false}
              organizationEnabled={false}
              refreshKey={0}
              onNewSession={vi.fn()}
              newSessionDisabled={false}
              onVisibleRowsChange={onVisibleRowsChange}
              foldWorking
              editingRecent={editingRecent}
              isEditingSession={(session) =>
                editing && session.sessionId === 'work-old'
              }
              renderSession={(entry) =>
                entry.session.sessionId === 'work-old' &&
                editing &&
                editingRecent ? (
                  <input
                    key={entry.session.sessionId}
                    data-testid="rename-input"
                    value="Renaming"
                    readOnly
                  />
                ) : (
                  <div
                    key={entry.session.sessionId}
                    data-testid="recent-row"
                    data-session-id={entry.session.sessionId}
                  >
                    {entry.session.displayName}
                  </div>
                )
              }
            />
          </I18nProvider>,
        );
      });

    await renderRecent(false);
    await flushSidebar();
    expect(
      container.querySelector('[data-web-shell-working-fold]'),
    ).not.toBeNull();
    expect(
      Array.from(container.querySelectorAll('[data-testid="recent-row"]')).map(
        (node) => node.getAttribute('data-session-id'),
      ),
    ).toEqual(['idle-1', 'idle-2', 'idle-3', 'idle-4', 'idle-5']);

    // Editing hosted by the workspace must not expand Recent's preview.
    await renderRecent(true, false);
    await flushSidebar();
    expect(container.querySelector('[data-testid="rename-input"]')).toBeNull();
    expect(container.textContent).toContain('Show 1 more');
    expect(
      container.querySelectorAll('[data-testid="recent-row"]'),
    ).toHaveLength(SIDEBAR_SESSION_PREVIEW_LIMIT);

    onVisibleRowsChange.mockClear();
    await renderRecent(true);
    await flushSidebar();
    expect(container.querySelector('[data-web-shell-working-fold]')).toBeNull();
    expect(
      container.querySelector('[data-testid="rename-input"]'),
    ).not.toBeNull();
    expect(container.textContent).not.toContain('Show 1 more');
    const lastReportedKeys = JSON.parse(
      onVisibleRowsChange.mock.calls.at(-1)?.[0] ?? '[]',
    ) as string[];
    expect(lastReportedKeys.some((key) => key.includes('work-old'))).toBe(true);
  });
});
