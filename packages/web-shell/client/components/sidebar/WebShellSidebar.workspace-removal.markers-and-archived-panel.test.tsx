// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { type DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import { makeSidebarSession } from '../../test/sidebarHarness';
import {
  createDaemonSdkMock,
  createSessionCatalogHooksMock,
  setupWorkspaceRemovalSidebarSuite,
  active,
  archived,
  capabilities,
  connection,
  useSessions,
  workspace,
} from '../../test/workspaceRemovalSidebarHarness';

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => createDaemonSdkMock());
vi.mock('../../session-catalog/session-catalog-hooks', () =>
  createSessionCatalogHooksMock(),
);

const { I18nProvider } = await import('../../i18n');
const { WebShellSidebar } = await import('./WebShellSidebar');

let container: HTMLDivElement;
let archivedSessionsTarget: HTMLDivElement;

const {
  renderSidebar,
  click,
  ensureWorkspaceExpanded,
  openArchiveSettings,
  useWorkspaceSessionCatalog,
} = setupWorkspaceRemovalSidebarSuite(
  { I18nProvider, WebShellSidebar },
  {
    setContainer: (value) => {
      container = value;
    },
    setArchivedSessionsTarget: (value) => {
      archivedSessionsTarget = value;
    },
  },
);

describe('WebShellSidebar goal markers', () => {
  const goalSession = (
    goal: NonNullable<DaemonSessionSummary['goal']>,
  ): DaemonSessionSummary =>
    makeSidebarSession('goal-session', { displayName: 'Goal session', goal });

  const rowFor = (label: string, root: ParentNode = container) =>
    Array.from(
      root.querySelectorAll<HTMLElement>('[class*="sessionRow"]'),
    ).find((row) => row.textContent?.includes(label));

  it('renders the running marker and opens the session on marker click', async () => {
    active.sessions.push(
      goalSession({
        status: 'active',
        objective: 'ship it',
        updatedAt: '2026-11-17T00:00:00.000Z',
      }),
    );
    const onLoadSession = vi.fn();
    renderSidebar({ onLoadSession });
    await ensureWorkspaceExpanded('project');

    const row = rowFor('Goal session');
    expect(row).toBeDefined();
    const marker = row!.querySelector<HTMLElement>(
      '[data-testid="session-goal-marker"]',
    );
    expect(marker).not.toBeNull();
    expect(marker!.querySelector('svg')!.getAttribute('data-status')).toBe(
      'running',
    );
    expect(marker!.tagName).toBe('BUTTON');
    expect(marker!.getAttribute('aria-label')).toBe(
      'Goal: In progress — ship it',
    );

    await act(async () => click(marker!));
    expect(onLoadSession).toHaveBeenCalledOnce();
    expect(onLoadSession).toHaveBeenCalledWith('goal-session', '/tmp/project');
  });

  it('reserves the actions width for a goal-only row without a PR badge', async () => {
    active.sessions.push(
      goalSession({
        status: 'active',
        objective: 'ship it',
        updatedAt: '2026-11-17T00:00:00.000Z',
      }),
      {
        sessionId: 'plain-session',
        workspaceCwd: '/tmp/project',
        displayName: 'Plain session',
      },
    );
    renderSidebar();
    await ensureWorkspaceExpanded('project');

    const goalRow = rowFor('Goal session')!;
    // No PR badge is rendered, so the reservation must come from the goal
    // marker alone (reserveActionsWidth's `|| hasGoalMarker` arm).
    expect(goalRow.querySelector('[class*="sessionPrBadge"]')).toBeNull();
    expect(
      goalRow.querySelector('[data-testid="session-goal-marker"]'),
    ).not.toBeNull();
    expect(
      goalRow.querySelector('[class*="sessionMetaSlotReserved"]'),
    ).not.toBeNull();

    // A goal-less, PR-less row reserves nothing.
    expect(
      rowFor('Plain session')!.querySelector(
        '[class*="sessionMetaSlotReserved"]',
      ),
    ).toBeNull();
  });

  it('paints the attention tone for a paused goal', async () => {
    active.sessions.push(
      goalSession({
        status: 'paused',
        objective: 'ship it',
        updatedAt: '2026-11-17T00:00:00.000Z',
      }),
    );
    renderSidebar();
    await ensureWorkspaceExpanded('project');

    const marker = rowFor('Goal session')!.querySelector(
      '[data-testid="session-goal-marker"]',
    );
    expect(marker?.querySelector('svg')?.getAttribute('data-status')).toBe(
      'attention',
    );
  });

  it('renders no marker for a completed goal or a goal-less session', async () => {
    active.sessions.push(
      goalSession({
        status: 'complete',
        objective: 'done',
        updatedAt: '2026-11-17T00:00:00.000Z',
      }),
      {
        sessionId: 'plain-session',
        workspaceCwd: '/tmp/project',
        displayName: 'Plain session',
      },
    );
    renderSidebar();
    await ensureWorkspaceExpanded('project');

    expect(
      rowFor('Goal session')!.querySelector(
        '[data-testid="session-goal-marker"]',
      ),
    ).toBeNull();
    expect(
      rowFor('Plain session')!.querySelector(
        '[data-testid="session-goal-marker"]',
      ),
    ).toBeNull();
    // The goal-only reservation above already pins the || hasGoalMarker arm
    // (a goal without a PR badge forces the reservation). This case adds the
    // completed-specific arm: dropping status !== 'complete' would reserve
    // the hover-actions slot on every completed row, shifting its icons left.
    for (const name of ['Goal session', 'Plain session']) {
      expect(
        rowFor(name)!.querySelector('[class*="sessionMetaSlotReserved"]'),
      ).toBeNull();
    }
  });

  it('renders the archived-row marker as a pure indicator', async () => {
    archived.sessions.push({
      ...goalSession({
        status: 'paused',
        objective: 'ship it',
        updatedAt: '2026-11-17T00:00:00.000Z',
      }),
      isArchived: true,
    });
    renderSidebar();
    await openArchiveSettings();

    const marker = archivedSessionsTarget.querySelector<HTMLElement>(
      '[data-testid="session-goal-marker"]',
    );
    expect(marker).not.toBeNull();
    expect(marker!.tagName).toBe('SPAN');
    expect(marker!.querySelector('svg')!.getAttribute('data-status')).toBe(
      'attention',
    );
  });
});

describe('WebShellSidebar status dot precedence', () => {
  const findRow = (name: string) =>
    Array.from(
      container.querySelectorAll<HTMLElement>('[class*="sessionRow"]'),
    ).find((r) => r.textContent?.includes(name));

  it('lets the background dot own the slot over the unread dot', async () => {
    const session = {
      sessionId: 'bg-unread',
      workspaceCwd: '/tmp/project',
      displayName: 'BG unread',
      hasRunningBackgroundTasks: true,
    };
    active.sessions = [{ ...session, hasActivePrompt: true }];
    renderSidebar();
    await act(async () => Promise.resolve());
    expect(
      findRow('BG unread')?.querySelector('[data-web-shell-session-running]'),
    ).not.toBeNull();
    active.sessions = [{ ...session, hasActivePrompt: false }];
    renderSidebar();
    await act(async () => Promise.resolve());
    // Control phase: prove the running→idle promotion actually marked the
    // row unread — with no background work the unread dot owns the slot.
    active.sessions = [
      { ...session, hasActivePrompt: false, hasRunningBackgroundTasks: false },
    ];
    renderSidebar();
    await act(async () => Promise.resolve());
    expect(
      findRow('BG unread')?.querySelector(
        '[data-web-shell-session-completed-unread]',
      ),
    ).not.toBeNull();
    active.sessions = [{ ...session, hasActivePrompt: false }];
    renderSidebar();
    await act(async () => Promise.resolve());
    const bgRow = findRow('BG unread');
    expect(bgRow).toBeDefined();
    expect(
      bgRow!.querySelector('[data-web-shell-session-background-running]'),
    ).not.toBeNull();
    expect(
      bgRow!.querySelector('[data-web-shell-session-completed-unread]'),
    ).toBeNull();
    // The running dot's !completedUnread guard is defensive for the
    // render-before-effect transient; the unread-over-running leg is pinned
    // at hover level by the tooltip unread matrix, and the resume cleanup is
    // pinned directly below.
  });

  it('lets the unread dot own the slot over the active-work dot', async () => {
    const unreadSession = {
      sessionId: 'unread-active',
      workspaceCwd: '/tmp/project',
      displayName: 'Unread active',
    };
    const controlSession = {
      sessionId: 'active-only',
      workspaceCwd: '/tmp/project',
      displayName: 'Active control',
      hasActivePrompt: false,
      activeWorkState: 'active' as const,
    };
    active.sessions = [
      { ...unreadSession, hasActivePrompt: true },
      controlSession,
    ];
    renderSidebar();
    await act(async () => Promise.resolve());
    expect(
      findRow('Unread active')?.querySelector(
        '[data-web-shell-session-running]',
      ),
    ).not.toBeNull();
    active.sessions = [
      {
        ...unreadSession,
        hasActivePrompt: false,
        activeWorkState: 'active' as const,
      },
      controlSession,
    ];
    renderSidebar();
    await act(async () => Promise.resolve());
    const unreadRow = findRow('Unread active');
    const controlRow = findRow('Active control');
    expect(unreadRow).toBeDefined();
    expect(controlRow).toBeDefined();
    // Control row proves activeWorkState='active' actually drives the
    // active-work dot in this render, so the null check below is non-vacuous.
    expect(
      controlRow!.querySelector('[data-web-shell-session-active-work]'),
    ).not.toBeNull();
    expect(
      unreadRow!.querySelector('[data-web-shell-session-completed-unread]'),
    ).not.toBeNull();
    expect(
      unreadRow!.querySelector('[data-web-shell-session-active-work]'),
    ).toBeNull();
  });

  it('clears the unread dot when a completed session starts running again', async () => {
    const session = {
      sessionId: 'unread-resume',
      workspaceCwd: '/tmp/project',
      displayName: 'Unread resume',
    };
    active.sessions = [{ ...session, hasActivePrompt: true }];
    renderSidebar();
    await act(async () => Promise.resolve());
    expect(
      findRow('Unread resume')?.querySelector(
        '[data-web-shell-session-running]',
      ),
    ).not.toBeNull();
    // Control phase: prove the running→idle promotion marked the row unread.
    active.sessions = [{ ...session, hasActivePrompt: false }];
    renderSidebar();
    await act(async () => Promise.resolve());
    expect(
      findRow('Unread resume')?.querySelector(
        '[data-web-shell-session-completed-unread]',
      ),
    ).not.toBeNull();
    // Resume phase: once the session runs again, the tracker clears unread
    // and the running dot reclaims the slot.
    active.sessions = [{ ...session, hasActivePrompt: true }];
    renderSidebar();
    await act(async () => Promise.resolve());
    const resumedRow = findRow('Unread resume');
    expect(resumedRow).toBeDefined();
    expect(
      resumedRow!.querySelector('[data-web-shell-session-completed-unread]'),
    ).toBeNull();
    expect(
      resumedRow!.querySelector('[data-web-shell-session-running]'),
    ).not.toBeNull();
  });
});

describe('WebShellSidebar archived panel controls', () => {
  it('omits organized view from archived queries, follows workspace order, persists sort independently, and paginates Load more', async () => {
    const projectSessions: DaemonSessionSummary[] = [
      {
        sessionId: 'primary-1',
        workspaceCwd: '/tmp/project',
        displayName: 'Primary Alpha',
        isArchived: true,
        createdAt: '2026-10-01T00:00:00Z',
        updatedAt: '2026-10-05T00:00:00Z',
      },
      {
        sessionId: 'primary-2',
        workspaceCwd: '/tmp/project',
        displayName: 'Primary Zulu',
        isArchived: true,
        createdAt: '2026-10-02T00:00:00Z',
        updatedAt: '2026-10-04T00:00:00Z',
      },
    ];
    const otherSessions: DaemonSessionSummary[] = [
      {
        sessionId: 'other-1',
        workspaceCwd: '/tmp/other',
        displayName: 'Other repo item',
        isArchived: true,
        createdAt: '2026-10-03T00:00:00Z',
        updatedAt: '2026-10-03T00:00:00Z',
      },
    ];
    connection.capabilities = {
      ...capabilities,
      features: [
        ...capabilities.features,
        'session_organization',
        'session_last_user_prompt_sort',
        'workspace_qualified_rest_core',
      ],
    };
    const hostScope = window.location.origin.replace(/\/+$/, '');
    window.localStorage.setItem(
      `qwen.web-shell.sidebar.workspace-order:${hostScope}`,
      JSON.stringify(['/tmp/other', '/tmp/project']),
    );
    window.localStorage.setItem(
      `web-shell:session-sort:${hostScope}`,
      'lastUserPromptAt',
    );
    archived.sessions = projectSessions;
    archived.nextCursor = 'cursor-page-2';
    useWorkspaceSessionCatalog(async (cwd, options) =>
      options?.archiveState === 'archived' && cwd === '/tmp/other'
        ? otherSessions
        : [],
    );
    let failCursorPage = true;
    workspace.client.listWorkspaceSessionsPage.mockImplementation(
      async (_cwd: string, options?: { cursor?: string }) => {
        if (options?.cursor === 'cursor-page-2') {
          if (failCursorPage) {
            failCursorPage = false;
            throw new Error('Page 2 failed');
          }
          return {
            sessions: [
              ...projectSessions,
              {
                sessionId: 'primary-3',
                workspaceCwd: '/tmp/project',
                displayName: 'Primary Beta',
                isArchived: true,
                createdAt: '2026-10-04T00:00:00Z',
                updatedAt: '2026-10-01T00:00:00Z',
              },
            ],
            nextCursor: undefined,
          };
        }
        return { sessions: [] };
      },
    );

    renderSidebar({
      workspaces: [
        { id: 'primary', cwd: '/tmp/project', primary: true, trusted: true },
        { id: 'other', cwd: '/tmp/other', primary: false, trusted: true },
      ],
    });
    await openArchiveSettings();

    const archivedCalls = useSessions.mock.calls.filter(
      ([options]) => options?.archiveState === 'archived',
    );
    expect(archivedCalls.length).toBeGreaterThan(0);
    for (const [options] of archivedCalls) {
      expect(options).not.toHaveProperty('view');
      expect(options).not.toHaveProperty('group');
    }

    const sectionLabels = Array.from(
      archivedSessionsTarget.querySelectorAll<HTMLElement>(
        'section[aria-label]',
      ),
    ).map((section) => section.getAttribute('aria-label'));
    expect(sectionLabels).toEqual(['Archived: other', 'Archived: project']);

    // Archived sort starts at Updated even when sidebar sort is Last question.
    const filterTrigger =
      archivedSessionsTarget.querySelector<HTMLButtonElement>(
        'button[aria-label="Filter and sort archived conversations"]',
      )!;
    await act(async () => {
      clickSidebarElement(filterTrigger, true);
      await Promise.resolve();
    });
    const alphabeticalItem = Array.from(
      document.body.querySelectorAll<HTMLElement>('[role="menuitemradio"]'),
    ).find((item) => item.textContent?.trim() === 'Alphabetical')!;
    await act(async () => {
      clickSidebarElement(alphabeticalItem, true);
      await Promise.resolve();
    });
    expect(
      window.localStorage.getItem(`web-shell:session-sort:${hostScope}`),
    ).toBe('lastUserPromptAt');
    expect(
      window.localStorage.getItem(
        `web-shell:archived-session-sort:${hostScope}`,
      ),
    ).toBe('alphabetical');

    // Load more fails once, shows error alert, and succeeds on retry.
    const loadMoreBtn = Array.from(
      archivedSessionsTarget.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent?.trim() === 'Load more')!;
    expect(loadMoreBtn).toBeDefined();
    await act(async () => {
      loadMoreBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(archivedSessionsTarget.textContent).toContain('Page 2 failed');

    const retryBtn = Array.from(
      archivedSessionsTarget.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent?.trim() === 'Try again')!;
    await act(async () => {
      retryBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(archivedSessionsTarget.textContent).toContain('Primary Beta');

    const projectSection = archivedSessionsTarget.querySelector<HTMLElement>(
      'section[aria-label="Archived: project"]',
    )!;
    const orderedTitles = Array.from(
      projectSection.querySelectorAll('[data-web-shell-session-title]'),
    ).map((el) => el.textContent);
    expect(orderedTitles).toEqual([
      'Primary Alpha',
      'Primary Beta',
      'Primary Zulu',
    ]);
  });
});
