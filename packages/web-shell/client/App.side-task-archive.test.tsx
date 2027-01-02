// @vitest-environment jsdom
import { act } from 'react';
import { describe, expect, it, vi } from 'vitest';
import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import {
  flush,
  makePendingPermissionBlock,
  mockConnection,
  mockWorkspace,
  renderApp,
  testState,
} from './test/app-fixture';

describe('App side-task archive', () => {
  it('cleans up an archived side-task tab and keeps the task restorable', async () => {
    mockConnection.capabilities.features = [
      'session_side_task',
      'session_archive',
    ];
    const sideTasks = ['archived', 'active'].map((state) => ({
      id: `side-task:${state}`,
      kind: 'side_task',
      title: `${state} side task`,
      sessionId: `${state}-side-session`,
      parentSessionId: 'session-1',
      workspaceCwd: '/tmp/project',
    }));
    const archivedSideTask = sideTasks[0];
    let archived = true;
    const unarchiveSessionsData = vi.fn(async () => {
      archived = false;
      return {
        unarchived: [archivedSideTask.sessionId],
        alreadyActive: [],
        resolvedConflicts: [],
        notFound: [],
        errors: [],
      };
    });
    mockWorkspace.client.workspaceByCwd.mockReturnValue({
      ...mockWorkspace.client.workspaceByCwd('/tmp/project'),
      unarchiveSessionsData,
    });
    window.localStorage.setItem(
      'qwen-code-web-shell-right-panel-state',
      JSON.stringify({
        '/tmp/project\0session-1': {
          open: true,
          activeTabId: sideTasks[0].id,
          tabs: sideTasks,
        },
      }),
    );
    mockWorkspace.client.listWorkspaceSessionsPage = vi.fn(
      async (_cwd: string, options?: { archiveState?: string }) => ({
        sessions: sideTasks
          .filter((tab) =>
            options?.archiveState === 'archived'
              ? tab === archivedSideTask && archived
              : tab !== archivedSideTask || !archived,
          )
          .map((tab) => ({
            sessionId: tab.sessionId,
            displayName: tab.title,
            workspaceCwd: tab.workspaceCwd,
          })),
      }),
    );

    const { container } = renderApp();
    await flush();
    await flush();

    expect(mockWorkspace.client.listWorkspaceSessionsPage).toHaveBeenCalledWith(
      '/tmp/project',
      expect.objectContaining({
        archiveState: 'archived',
        sourceId: 'session-1',
      }),
    );
    const saved = JSON.parse(
      window.localStorage.getItem('qwen-code-web-shell-right-panel-state') ??
        '{}',
    )['/tmp/project\0session-1'];
    expect(saved?.tabs.map((tab: { id: string }) => tab.id)).toEqual([
      'side-task:active',
    ]);
    expect(saved?.activeTabId).toBe('side-task:active');

    const closeActiveTab = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Close active side task"]',
    );
    expect(closeActiveTab).not.toBeNull();
    act(() => closeActiveTab!.click());

    const reopenPanel = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Toggle right panel"]',
    );
    expect(reopenPanel).not.toBeNull();
    act(() => reopenPanel!.click());
    await flush();

    const taskMenu = Array.from(
      container.querySelectorAll<HTMLButtonElement>(
        '[data-testid="right-panel-empty-actions"] button',
      ),
    ).find((button) => button.textContent?.includes('Side task'));
    expect(taskMenu).toBeDefined();
    act(() => {
      taskMenu!.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    });

    const archivedMenu = Array.from(
      document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ).find((item) => item.textContent === 'Archived (1)');
    expect(archivedMenu).toBeDefined();
    act(() => archivedMenu!.click());

    const restore = Array.from(
      document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ).find(
      (item) =>
        item.textContent?.includes(archivedSideTask.title) &&
        item.textContent.includes('Restore'),
    );
    expect(restore).toBeDefined();
    await act(async () => restore!.click());

    expect(unarchiveSessionsData).toHaveBeenCalledExactlyOnceWith([
      archivedSideTask.sessionId,
    ]);
    expect(testState.latestArtifactPanelProps?.archivedSideTasks).toEqual([]);
    expect(testState.latestArtifactPanelProps?.sideTasks).toContainEqual(
      expect.objectContaining({ sessionId: archivedSideTask.sessionId }),
    );
    expect(testState.latestArtifactPanelProps?.tabs).toEqual([]);
  });

  it.each(['open', 'closed', 'reopened', 'reopened during a scan'] as const)(
    'cleans a saved side-task tab from a later archive page with the panel %s',
    async (panel) => {
      mockConnection.capabilities.features = [
        'session_side_task',
        'session_archive',
      ];
      const tab = {
        id: 'side-task:old',
        kind: 'side_task',
        title: 'Old side task',
        sessionId: 'old-side-session',
        parentSessionId: 'session-1',
        workspaceCwd: '/tmp/project',
      };
      const storageKey = 'qwen-code-web-shell-right-panel-state';
      const sessionKey = '/tmp/project\0session-1';
      const retainedTabs =
        panel === 'reopened during a scan'
          ? [
              {
                id: 'file:notes',
                kind: 'file',
                title: 'notes.md',
                workspacePath: 'notes.md',
              },
            ]
          : [];
      window.localStorage.setItem(
        storageKey,
        JSON.stringify({
          [sessionKey]: {
            open: panel !== 'closed',
            activeTabId: tab.id,
            tabs: [...retainedTabs, tab],
          },
        }),
      );
      const reopens =
        panel === 'reopened' || panel === 'reopened during a scan';
      let archived = !reopens;
      let finishStaleScan!: () => void;
      const staleScan = new Promise<void>((resolve) => {
        finishStaleScan = resolve;
      });
      mockWorkspace.client.listWorkspaceSessionsPage = vi.fn(
        async (
          _cwd: string,
          options?: { archiveState?: string; cursor?: string },
        ) => {
          if (options?.archiveState !== 'archived') {
            return { sessions: archived ? [] : [tab] };
          }
          if (options.cursor === 'stale') {
            await staleScan;
            return { sessions: [] };
          }
          if (!archived) {
            return panel === 'reopened during a scan'
              ? { sessions: [], nextCursor: 'stale' }
              : { sessions: [] };
          }
          return options.cursor === 'next'
            ? { sessions: [tab] }
            : {
                sessions: [{ ...tab, sessionId: 'other-archived' }],
                nextCursor: 'next',
              };
        },
      );
      const savedTabs = () =>
        JSON.parse(window.localStorage.getItem(storageKey) ?? '{}')[sessionKey]
          ?.tabs ?? [];

      const { container } = renderApp();
      await flush();
      if (reopens) {
        const archivedCalls = () =>
          vi
            .mocked(mockWorkspace.client.listWorkspaceSessionsPage)
            .mock.calls.filter(
              ([, options]) => options?.archiveState === 'archived',
            ).length;
        const beforeMenu = archivedCalls();
        await act(async () => {
          testState.latestArtifactPanelProps?.onSideTaskMenuOpen?.();
        });
        await flush();
        expect(archivedCalls()).toBe(beforeMenu);
        expect(savedTabs().map((saved: { id: string }) => saved.id)).toEqual([
          ...retainedTabs.map((retained) => retained.id),
          tab.id,
        ]);
        const togglePanel = () => {
          const toggle = container.querySelector<HTMLButtonElement>(
            'button[aria-label="Toggle right panel"]',
          );
          expect(toggle).not.toBeNull();
          act(() => toggle!.click());
        };
        togglePanel();
        await flush();
        expect(archivedCalls()).toBe(beforeMenu);
        archived = true;
        togglePanel();
      }
      await flush();
      expect(
        mockWorkspace.client.listWorkspaceSessionsPage,
      ).toHaveBeenCalledWith(
        '/tmp/project',
        expect.objectContaining({ archiveState: 'archived', cursor: 'next' }),
      );
      expect(savedTabs().map((saved: { id: string }) => saved.id)).toEqual(
        retainedTabs.map((retained) => retained.id),
      );
      finishStaleScan();
      await flush();
      if (panel === 'reopened during a scan') {
        const archivedItems =
          testState.latestArtifactPanelProps?.archivedSideTasks;
        expect(archivedItems).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ sessionId: tab.sessionId }),
          ]),
        );
      }
    },
  );

  it.each(['transient', 'persistent', 'repeated cursor'] as const)(
    'handles a %s error during archived side-task pagination',
    async (failure) => {
      mockConnection.capabilities.features = [
        'session_side_task',
        'session_archive',
      ];
      const storageKey = 'qwen-code-web-shell-right-panel-state';
      const sessionKey = '/tmp/project\0session-1';
      const tab = {
        id: 'side-task:old',
        kind: 'side_task',
        title: 'Old side task',
        sessionId: 'old-side-session',
        parentSessionId: 'session-1',
        workspaceCwd: '/tmp/project',
      };
      const earlyTab = {
        ...tab,
        id: 'side-task:early',
        sessionId: 'another-archived-task',
      };
      const retainedTab = {
        id: 'file:notes',
        kind: 'file',
        title: 'notes.md',
        workspacePath: 'notes.md',
      };
      window.localStorage.setItem(
        storageKey,
        JSON.stringify({
          [sessionKey]: {
            open: true,
            activeTabId: tab.id,
            tabs: [retainedTab, earlyTab, tab],
          },
        }),
      );
      let laterPageCalls = 0;
      let recovered = false;
      let allowFirstPage!: () => void;
      const firstPage = new Promise<void>((resolve) => {
        allowFirstPage = resolve;
      });
      let allowRetry!: () => void;
      const retryPage = new Promise<void>((resolve) => {
        allowRetry = resolve;
      });
      mockWorkspace.client.listWorkspaceSessionsPage = vi.fn(
        async (
          _cwd: string,
          options?: { archiveState?: string; cursor?: string },
        ) => {
          if (options?.archiveState !== 'archived') return { sessions: [] };
          if (options.cursor === undefined) {
            if (recovered) await retryPage;
            return {
              sessions: [earlyTab],
              nextCursor: 'next',
            };
          }
          laterPageCalls += 1;
          await firstPage;
          if (recovered || (failure === 'transient' && laterPageCalls === 2)) {
            return { sessions: [tab] };
          }
          if (failure === 'repeated cursor') {
            return { sessions: [tab], nextCursor: 'next' };
          }
          throw new Error('Archived catalog unavailable');
        },
      );

      renderApp();
      await flush();
      await flush();

      expect(laterPageCalls).toBe(1);
      expect(testState.latestArtifactPanelProps?.sideTasksLoading).toBe(false);
      allowFirstPage();
      await flush();

      if (failure !== 'transient') {
        expect(testState.latestArtifactPanelProps).toMatchObject({
          archivedSideTasks: [
            expect.objectContaining({ sessionId: 'another-archived-task' }),
            ...(failure === 'repeated cursor'
              ? [expect.objectContaining({ sessionId: tab.sessionId })]
              : []),
          ],
          sideTaskArchiveLoadFailed: true,
          sideTasksLoading: false,
          tabs: [
            expect.objectContaining({ id: retainedTab.id }),
            ...(failure === 'repeated cursor'
              ? []
              : [expect.objectContaining({ id: tab.id })]),
          ],
        });
        recovered = true;
        const list = vi.mocked(mockWorkspace.client.listWorkspaceSessionsPage);
        const countFirstPageCalls = () =>
          list.mock.calls.filter(
            ([, options]) =>
              options?.archiveState === 'archived' &&
              options.cursor === undefined,
          ).length;
        const retryFirstPageCalls = countFirstPageCalls();
        await act(async () => {
          testState.latestArtifactPanelProps?.onRetrySideTaskArchive?.();
          testState.latestArtifactPanelProps?.onRetrySideTaskArchive?.();
        });
        expect(countFirstPageCalls()).toBe(retryFirstPageCalls + 1);
        expect(testState.latestArtifactPanelProps).toMatchObject({
          sideTaskArchiveLoadFailed: false,
          sideTaskArchiveRetrying: true,
        });
        allowRetry();
        await flush();
        await flush();
      }

      expect(laterPageCalls).toBe(failure === 'persistent' ? 3 : 2);
      expect(testState.latestArtifactPanelProps).toMatchObject({
        archivedSideTasks: [
          expect.objectContaining({ sessionId: 'another-archived-task' }),
          expect.objectContaining({ sessionId: tab.sessionId }),
        ],
        sideTaskArchiveLoadFailed: false,
        sideTaskArchiveRetrying: false,
      });
      const stored = JSON.parse(
        window.localStorage.getItem(storageKey) ?? '{}',
      );
      expect(stored[sessionKey]?.tabs).toEqual([
        expect.objectContaining({ id: retainedTab.id }),
      ]);
    },
  );

  it('keeps the archive catalog when a refresh fails before loading any rows', async () => {
    mockConnection.capabilities.features = [
      'session_side_task',
      'session_archive',
    ];
    const storageKey = 'qwen-code-web-shell-right-panel-state';
    const activeTask = {
      sessionId: 'active-side-session',
      displayName: 'Active side task',
      workspaceCwd: '/tmp/project',
    };
    const archivedTask = {
      ...activeTask,
      sessionId: 'archived-side-session',
      displayName: 'Archived side task',
    };
    const activeTab = {
      id: 'side-task:active',
      kind: 'side_task',
      title: activeTask.displayName,
      sessionId: activeTask.sessionId,
      parentSessionId: 'session-1',
      workspaceCwd: activeTask.workspaceCwd,
    };
    const savedPanel = () =>
      JSON.parse(window.localStorage.getItem(storageKey) ?? '{}')[
        '/tmp/project\0session-1'
      ];
    window.localStorage.setItem(
      storageKey,
      JSON.stringify({
        '/tmp/project\0session-1': {
          open: true,
          activeTabId: activeTab.id,
          tabs: [activeTab],
        },
      }),
    );
    const loadArchived = vi.fn(async () => ({ sessions: [archivedTask] }));
    mockWorkspace.client.listWorkspaceSessionsPage = vi.fn(
      async (_cwd: string, options?: { archiveState?: string }) =>
        options?.archiveState === 'archived'
          ? loadArchived()
          : { sessions: [activeTask] },
    );

    const { container } = renderApp();
    await flush();
    const previousItems = testState.latestArtifactPanelProps?.archivedSideTasks;
    expect(previousItems).toEqual([
      expect.objectContaining({ sessionId: archivedTask.sessionId }),
    ]);
    const previousPanel = savedPanel();
    expect(previousPanel).toMatchObject({
      activeTabId: activeTab.id,
      tabs: [expect.objectContaining({ id: activeTab.id })],
    });
    expect(loadArchived).toHaveBeenCalledTimes(1);

    loadArchived.mockRejectedValue(new Error('Archive first page unavailable'));
    const togglePanel = () => {
      const toggle = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Toggle right panel"]',
      );
      expect(toggle).not.toBeNull();
      act(() => toggle!.click());
    };
    togglePanel();
    await flush();
    togglePanel();
    await flush();

    expect(loadArchived).toHaveBeenCalledTimes(3);
    expect(testState.latestArtifactPanelProps).toMatchObject({
      archivedSideTasks: previousItems,
      sideTaskArchiveLoadFailed: true,
      sideTaskArchiveRetrying: false,
    });
    expect(savedPanel()).toEqual(previousPanel);
  });

  it('does not load the side-task archive for a closed panel with only a file tab', async () => {
    mockConnection.capabilities.features = [
      'session_side_task',
      'session_archive',
    ];
    window.localStorage.setItem(
      'qwen-code-web-shell-right-panel-state',
      JSON.stringify({
        '/tmp/project\0session-1': {
          open: false,
          activeTabId: 'file:notes',
          tabs: [
            {
              id: 'file:notes',
              kind: 'file',
              title: 'notes.md',
              workspacePath: 'notes.md',
            },
          ],
        },
      }),
    );
    const list = vi.fn(async () => ({ sessions: [] }));
    mockWorkspace.client.listWorkspaceSessionsPage = list;

    renderApp();
    await flush();
    const stored = JSON.parse(
      window.localStorage.getItem('qwen-code-web-shell-right-panel-state') ??
        '{}',
    );
    expect(stored['/tmp/project\0session-1']?.tabs).toContainEqual(
      expect.objectContaining({ id: 'file:notes' }),
    );
    expect(list).not.toHaveBeenCalledWith(
      '/tmp/project',
      expect.objectContaining({
        archiveState: 'archived',
        sourceType: 'side_task',
        sourceId: 'session-1',
      }),
    );
  });

  it('keeps focus on the trigger when restoring the last archived task', async () => {
    mockConnection.capabilities.features = [
      'session_side_task',
      'session_archive',
    ];
    const restored = {
      sessionId: 'archived-child',
      displayName: 'Archived child',
      workspaceCwd: '/tmp/project',
    };
    let archived = true;
    let releaseActive!: () => void;
    const activeGate = new Promise<void>((resolve) => {
      releaseActive = resolve;
    });
    const unarchiveSessionsData = vi.fn(async () => {
      archived = false;
      return {
        unarchived: [restored.sessionId],
        alreadyActive: [],
        resolvedConflicts: [],
        notFound: [],
        errors: [],
      };
    });
    mockWorkspace.client.workspaceByCwd.mockReturnValue({
      ...mockWorkspace.client.workspaceByCwd('/tmp/project'),
      unarchiveSessionsData,
    });
    mockWorkspace.client.listWorkspaceSessionsPage = vi.fn(
      async (
        _cwd: string,
        options?: { archiveState?: string; sourceId?: string },
      ) => {
        if (!options?.sourceId) return { sessions: [] };
        if (options.archiveState === 'archived') {
          return { sessions: archived ? [restored] : [] };
        }
        if (!archived) await activeGate;
        return { sessions: !archived ? [restored] : [] };
      },
    );
    window.localStorage.setItem(
      'qwen-code-web-shell-right-panel-state',
      JSON.stringify({
        '/tmp/project\0session-1': {
          open: true,
          activeTabId: null,
          tabs: [],
        },
      }),
    );
    const { container } = renderApp();
    await flush();
    await flush();
    const sideTaskButton = () =>
      Array.from(
        container.querySelectorAll<HTMLButtonElement>(
          '[data-testid="right-panel-empty-actions"] button',
        ),
      ).find((button) => button.textContent?.includes('Side task'))!;
    const entry = sideTaskButton();
    act(() => {
      entry.focus();
      entry.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    });
    await flush();
    const archivedMenu = Array.from(
      document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ).find((item) => item.textContent === 'Archived (1)');
    expect(archivedMenu).toBeDefined();
    act(() => archivedMenu!.click());
    const restore = Array.from(
      document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ).find(
      (item) =>
        item.textContent?.includes(restored.displayName) &&
        item.textContent.includes('Restore'),
    );
    expect(restore).toBeDefined();
    await act(async () => restore!.click());
    await flush();
    expect(unarchiveSessionsData).toHaveBeenCalledOnce();
    releaseActive();
    await flush();
    await flush();
    const finalEntry = sideTaskButton();
    expect(finalEntry).toBeDefined();
    expect(finalEntry.hasAttribute('data-side-task-entry')).toBe(true);
    expect(document.activeElement).toBe(finalEntry);
  });

  it('keeps focus on the trigger when archiving the last active task', async () => {
    mockConnection.capabilities.features = [
      'session_side_task',
      'session_archive',
      'session_archive_idle_guard',
    ];
    const activeTask = {
      sessionId: 'active-child',
      displayName: 'Active child',
      workspaceCwd: '/tmp/project',
    };
    let archived = false;
    let releaseArchived!: () => void;
    const archivedGate = new Promise<void>((resolve) => {
      releaseArchived = resolve;
    });
    const archiveSessionsData = vi.fn(async () => {
      archived = true;
      return {
        archived: [activeTask.sessionId],
        alreadyArchived: [],
        resolvedConflicts: [],
        notFound: [],
        errors: [],
      };
    });
    mockWorkspace.client.workspaceByCwd.mockReturnValue({
      ...mockWorkspace.client.workspaceByCwd('/tmp/project'),
      archiveSessionsData,
    });
    mockWorkspace.client.listWorkspaceSessionsPage = vi.fn(
      async (
        _cwd: string,
        options?: { archiveState?: string; sourceId?: string },
      ) => {
        if (!options?.sourceId) return { sessions: [] };
        if (options.archiveState === 'archived') {
          if (archived) await archivedGate;
          return { sessions: archived ? [activeTask] : [] };
        }
        return { sessions: archived ? [] : [activeTask] };
      },
    );
    window.localStorage.setItem(
      'qwen-code-web-shell-right-panel-state',
      JSON.stringify({
        '/tmp/project\0session-1': {
          open: true,
          activeTabId: null,
          tabs: [],
        },
      }),
    );
    const { container } = renderApp();
    await flush();
    await flush();
    const sideTaskButton = () =>
      Array.from(
        container.querySelectorAll<HTMLButtonElement>(
          '[data-testid="right-panel-empty-actions"] button',
        ),
      ).find((button) => button.textContent?.includes('Side task'))!;
    const entry = sideTaskButton();
    act(() => {
      entry.focus();
      entry.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    });
    await flush();
    const archive = Array.from(
      document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ).find((item) => item.textContent === 'Archive completed');
    expect(archive).toBeDefined();
    await act(async () => archive!.click());
    await flush();
    expect(archiveSessionsData).toHaveBeenCalledOnce();
    releaseArchived();
    await flush();
    await flush();
    const finalEntry = sideTaskButton();
    expect(finalEntry).toBeDefined();
    expect(document.activeElement).toBe(finalEntry);
  });

  it('forgets a question details child when the catalog confirms it is archived', async () => {
    mockConnection.capabilities.features = [
      'session_side_task',
      'session_archive',
    ];
    const detailsStorageKey = 'qwen-code-web-shell-details-children';
    window.localStorage.setItem(
      detailsStorageKey,
      JSON.stringify({
        v: 1,
        'session-1': {
          'req-1': 'archived-details',
          'req-other': 'active-details',
        },
      }),
    );
    mockWorkspace.client.listWorkspaceSessions.mockImplementation(
      async (_workspaceCwd, options) =>
        options?.archiveState === 'archived'
          ? [
              {
                sessionId: 'archived-details',
                workspaceCwd: '/tmp/project',
                isArchived: true,
              } as DaemonSessionSummary,
            ]
          : [],
    );
    mockWorkspace.client.createSideTaskSession.mockResolvedValueOnce({
      sessionId: 'replacement-details',
      clientId: 'side-client',
      workspaceCwd: '/tmp/project',
      displayName: 'Replacement details',
    });

    const { container, rerender } = renderApp();
    await flush();
    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Toggle right panel"]',
        )!
        .click();
    });
    await flush();

    expect(JSON.parse(window.localStorage.getItem(detailsStorageKey)!)).toEqual(
      {
        v: 1,
        'session-1': { 'req-other': 'active-details' },
      },
    );

    await act(async () => {
      testState.blocks = [
        makePendingPermissionBlock({ toolName: 'ask_user_question' }),
      ];
      rerender();
    });
    await act(async () => {
      await testState.latestAskUserQuestionOnAskDetails!();
    });
    await flush();

    expect(
      mockWorkspace.client.createSideTaskSession,
    ).toHaveBeenCalledExactlyOnceWith(
      'session-1',
      { name: 'Side task' },
      'client-1',
    );
    expect(JSON.parse(window.localStorage.getItem(detailsStorageKey)!)).toEqual(
      {
        v: 1,
        'session-1': {
          'req-1': 'replacement-details',
        },
      },
    );
  });
});
