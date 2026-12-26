// @vitest-environment jsdom
import {
  mockConnection,
  mockSessionActions,
  mockWorkspace,
  mockWorkspaceActions,
  mockMcp,
  mockStore,
  testState,
  rawEnqueuePrompt,
  editorFocus,
  sessionCatalogController,
  McpStatusMessage,
  I18nProvider,
  mounted,
  renderApp,
  flush,
  clickSubmit,
  deferred,
  makePendingPermissionBlock,
  mockDetailsChildActive,
} from './test/app-fixture';
import { describe, expect, it, vi } from 'vitest';
import { act, type CSSProperties } from 'react';
import { createRoot } from 'react-dom/client';

import {
  type DaemonInputAnnotation,
  type DaemonWorkspaceMcpServerStatus,
} from '@qwen-code/sdk/daemon';

import { offlineDaemon } from './daemon/availability.test-fixtures.js';
import {
  continueGuardedNavigation,
  registerUnsavedNavigationGuard,
} from './unsaved-navigation-guard';

describe('App session callbacks', () => {
  it('focuses the existing details side task on repeat clicks', async () => {
    mockConnection.capabilities.features = ['session_side_task'];
    mockWorkspace.client.createSideTaskSession.mockResolvedValue({
      sessionId: 'details-side-task',
      clientId: 'side-client',
      workspaceCwd: '/tmp/project',
      displayName: 'Details side task',
    });
    mockDetailsChildActive();
    const { rerender } = renderApp();
    await flush();

    await act(async () => {
      testState.blocks = [
        makePendingPermissionBlock({ toolName: 'ask_user_question' }),
      ];
      rerender();
      await Promise.resolve();
    });

    // A double click (or an impatient re-click) must not provision a second
    // child session for the same pending question.
    await act(async () => {
      await testState.latestAskUserQuestionOnAskDetails!();
    });
    await flush();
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
    const sideTaskTabs = (
      testState.latestArtifactPanelProps?.tabs ?? []
    ).filter((tab) => tab.kind === 'side_task');
    expect(sideTaskTabs).toHaveLength(1);
  });

  it('reopens the existing details child after its tab is closed', async () => {
    mockConnection.capabilities.features = ['session_side_task'];
    mockWorkspace.client.createSideTaskSession.mockResolvedValue({
      sessionId: 'details-side-task',
      clientId: 'side-client',
      workspaceCwd: '/tmp/project',
      displayName: 'Details side task',
    });
    mockDetailsChildActive();
    const { container, rerender } = renderApp();
    await flush();

    await act(async () => {
      testState.blocks = [
        makePendingPermissionBlock({ toolName: 'ask_user_question' }),
      ];
      rerender();
      await Promise.resolve();
    });

    await act(async () => {
      await testState.latestAskUserQuestionOnAskDetails!();
    });
    await flush();
    const panel = testState.latestArtifactPanelProps!;
    const createdTab = panel.tabs.find((tab) => tab.kind === 'side_task')!;
    expect(createdTab).toEqual(
      expect.objectContaining({ sessionId: 'details-side-task' }),
    );
    // The association is persisted, so it survives tab close and reloads.
    expect(
      window.localStorage.getItem('qwen-code-web-shell-details-children'),
    ).toContain('details-side-task');

    act(() => panel.onCloseTab(createdTab.id));
    await flush();
    // The panel unmounts when its last tab closes, so assert on the DOM
    // rather than the captured (now stale) panel props.
    expect(
      container.querySelector('button[title="Details side task"]'),
    ).toBeNull();

    await act(async () => {
      await testState.latestAskUserQuestionOnAskDetails!();
    });
    await flush();

    // Closing the tab must not orphan the child: the second click reopens
    // the same session instead of provisioning another one.
    expect(
      mockWorkspace.client.createSideTaskSession,
    ).toHaveBeenCalledExactlyOnceWith(
      'session-1',
      { name: 'Side task' },
      'client-1',
    );
    const reopened = testState.latestArtifactPanelProps?.tabs.find(
      (tab) => tab.kind === 'side_task',
    );
    expect(reopened).toEqual(
      expect.objectContaining({ sessionId: 'details-side-task' }),
    );
    // The prompt rides along: creation resolves before the pane admits it,
    // so a tab closed in that window leaves an empty child. The pane's
    // empty-session guard sends it only if it was never admitted.
    expect(
      reopened?.kind === 'side_task' ? reopened.initialPrompt : undefined,
    ).toContain('Pick one');
  });

  it('records the details association when creation resolves after the tab closed', async () => {
    mockConnection.capabilities.features = ['session_side_task'];
    let resolveCreation!: (value: {
      sessionId: string;
      clientId: string;
      workspaceCwd: string;
      displayName: string;
    }) => void;
    mockWorkspace.client.createSideTaskSession.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveCreation = resolve;
        }),
    );
    mockDetailsChildActive();
    const { container, rerender } = renderApp();
    await flush();

    await act(async () => {
      testState.blocks = [
        makePendingPermissionBlock({ toolName: 'ask_user_question' }),
      ];
      rerender();
      await Promise.resolve();
    });

    await act(async () => {
      await testState.latestAskUserQuestionOnAskDetails!();
    });
    await flush();
    const panel = testState.latestArtifactPanelProps!;
    const draftTab = panel.tabs.find((tab) => tab.kind === 'side_task')!;
    // Close the loading tab BEFORE creation resolves; server-side creation
    // is not cancelled, so the association must still be recorded.
    act(() => panel.onCloseTab(draftTab.id));
    await flush();
    await act(async () => {
      resolveCreation({
        sessionId: 'details-side-task',
        clientId: 'side-client',
        workspaceCwd: '/tmp/project',
        displayName: 'Details side task',
      });
      await Promise.resolve();
    });
    await flush();
    expect(
      window.localStorage.getItem('qwen-code-web-shell-details-children'),
    ).toContain('details-side-task');

    await act(async () => {
      await testState.latestAskUserQuestionOnAskDetails!();
    });
    await flush();
    expect(mockWorkspace.client.createSideTaskSession).toHaveBeenCalledTimes(1);
    const reopened = testState.latestArtifactPanelProps?.tabs.find(
      (tab) => tab.kind === 'side_task',
    );
    expect(reopened).toEqual(
      expect.objectContaining({ sessionId: 'details-side-task' }),
    );
    // The draft closed before creation resolved, so the display name never
    // landed on the tab; it reopens under the generic side-task title.
    expect(container.querySelector('button[title="Side task"]')).not.toBeNull();
  });

  it('drops the details association when the child is archived', async () => {
    mockConnection.capabilities.features = [
      'session_side_task',
      'session_archive',
      'session_archive_idle_guard',
    ];
    mockWorkspace.client.createSideTaskSession.mockResolvedValue({
      sessionId: 'details-side-task',
      clientId: 'side-client',
      workspaceCwd: '/tmp/project',
      displayName: 'Details side task',
    });
    mockWorkspace.client.workspaceByCwd.mockImplementation(() => ({
      getSessionToolCalls: vi.fn(),
      getSessionTurnIndexPage: vi.fn(),
      workspaceGit: vi.fn().mockResolvedValue({ branch: 'main' }),
      workspaceSkills: mockWorkspaceActions.loadSkillsStatus,
      workspaceGitHubPullRequests: vi.fn().mockResolvedValue({
        v: 1,
        workspaceCwd: '/tmp/project',
        available: true,
        pullRequests: [],
      }),
      archiveSessionsData: vi.fn().mockResolvedValue({
        archived: ['details-side-task'],
        alreadyArchived: [],
        resolvedConflicts: [],
        notFound: [],
        errors: [],
      }),
    }));
    const { rerender } = renderApp();
    await flush();

    await act(async () => {
      testState.blocks = [
        makePendingPermissionBlock({ toolName: 'ask_user_question' }),
      ];
      rerender();
      await Promise.resolve();
    });

    await act(async () => {
      await testState.latestAskUserQuestionOnAskDetails!();
    });
    await flush();
    expect(
      window.localStorage.getItem('qwen-code-web-shell-details-children'),
    ).toContain('details-side-task');

    // Archive the idle child while the question is still pending.
    await act(async () => {
      await testState.latestArtifactPanelProps?.onArchiveSideTasks?.([
        {
          sessionId: 'details-side-task',
          title: 'Details side task',
          workspaceCwd: '/tmp/project',
          updatedAt: new Date().toISOString(),
          archivable: true,
        },
      ]);
      await Promise.resolve();
    });
    await flush();
    // The archived child can no longer be attached (load 409s); the stored
    // binding must be gone so the next click provisions a fresh child.
    expect(
      window.localStorage.getItem('qwen-code-web-shell-details-children'),
    ).not.toContain('details-side-task');

    mockWorkspace.client.createSideTaskSession.mockResolvedValue({
      sessionId: 'details-side-task-2',
      clientId: 'side-client-2',
      workspaceCwd: '/tmp/project',
      displayName: 'Details side task 2',
    });
    await act(async () => {
      await testState.latestAskUserQuestionOnAskDetails!();
    });
    await flush();
    expect(mockWorkspace.client.createSideTaskSession).toHaveBeenCalledTimes(2);
    const reopened = testState.latestArtifactPanelProps?.tabs.find(
      (tab) => tab.kind === 'side_task',
    );
    expect(reopened).toEqual(
      expect.objectContaining({ sessionId: 'details-side-task-2' }),
    );
  });

  it('keeps the derived details clientId within the daemon budget with uuid ids', async () => {
    // The daemon rejects client ids over 128 chars. With uuid-length parent
    // and request ids, the derived side-task:<parent>:<tabId> must fit; the
    // pre-fix double-uuid tab id measured 138 and 400s the pane's load.
    mockConnection.sessionId = 'da424824-c6a7-4ce5-a5fd-9b12c9255bef';
    mockConnection.capabilities.features = ['session_side_task'];
    mockWorkspace.client.createSideTaskSession.mockResolvedValue({
      sessionId: 'details-side-task',
      clientId: 'side-client',
      workspaceCwd: '/tmp/project',
      displayName: 'Details side task',
    });
    const { rerender } = renderApp();
    await flush();

    await act(async () => {
      testState.blocks = [
        makePendingPermissionBlock({
          toolName: 'ask_user_question',
          requestId: '06a69fb6-7293-4f61-a279-e7b3963b1cd3',
        }),
      ];
      rerender();
      await Promise.resolve();
    });

    await act(async () => {
      await testState.latestAskUserQuestionOnAskDetails!();
    });
    await flush();
    const tab = testState.latestArtifactPanelProps?.tabs.find(
      (t) => t.kind === 'side_task',
    );
    expect(tab).toBeDefined();
    const derivedClientId = `side-task:${mockConnection.sessionId}:${tab!.id}`;
    expect(derivedClientId.length).toBeLessThanOrEqual(128);
  });

  it('focuses a catalog-reopened details child and supplies the unsent prompt', async () => {
    mockConnection.capabilities.features = ['session_side_task'];
    mockWorkspace.client.createSideTaskSession.mockResolvedValue({
      sessionId: 'details-side-task',
      clientId: 'side-client',
      workspaceCwd: '/tmp/project',
      displayName: 'Details side task',
    });
    mockDetailsChildActive();
    const { rerender } = renderApp();
    await flush();

    await act(async () => {
      testState.blocks = [
        makePendingPermissionBlock({ toolName: 'ask_user_question' }),
      ];
      rerender();
      await Promise.resolve();
    });

    await act(async () => {
      await testState.latestAskUserQuestionOnAskDetails!();
    });
    await flush();
    const panel = testState.latestArtifactPanelProps!;
    const createdTab = panel.tabs.find((tab) => tab.kind === 'side_task')!;
    act(() => panel.onCloseTab(createdTab.id));
    await flush();

    // Reopen the same child from the side-task catalog: its tab id is
    // side-task:<sessionId>, not the details-request id.
    act(() => {
      testState.latestArtifactPanelProps?.onOpenSideTask?.({
        sessionId: 'details-side-task',
        title: 'Details side task',
        workspaceCwd: '/tmp/project',
      });
    });
    await flush();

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
    const sideTaskTabs = (
      testState.latestArtifactPanelProps?.tabs ?? []
    ).filter((tab) => tab.kind === 'side_task');
    expect(sideTaskTabs).toHaveLength(1);
    expect(testState.latestArtifactPanelProps?.activeTabId).toBe(
      sideTaskTabs[0]!.id,
    );
    // The catalog tab carries no prompt of its own. If the original tab was
    // closed before the pane admitted the prompt, the child is still empty;
    // the click must supply the pending explanation on the matched tab so
    // the pane's empty-session guard can deliver it.
    expect(sideTaskTabs[0]!.id).toBe('side-task:details-side-task');
    expect(
      sideTaskTabs[0]!.kind === 'side_task'
        ? sideTaskTabs[0]!.initialPrompt
        : undefined,
    ).toContain('Pick one');
  });

  it('provisions a fresh child when the bound child was archived outside the panel', async () => {
    // F5: archive can happen from the sidebar / overview / activity catalog /
    // another tab, none of which prune the binding. The read-site check must
    // notice the child is no longer active and provision a fresh one instead
    // of attaching an archived child whose load 409s.
    mockConnection.capabilities.features = ['session_side_task'];
    mockWorkspace.client.createSideTaskSession
      .mockResolvedValueOnce({
        sessionId: 'details-side-task',
        clientId: 'side-client',
        workspaceCwd: '/tmp/project',
        displayName: 'Details side task',
      })
      .mockResolvedValueOnce({
        sessionId: 'details-side-task-2',
        clientId: 'side-client-2',
        workspaceCwd: '/tmp/project',
        displayName: 'Details side task 2',
      });
    mockDetailsChildActive();
    const { rerender } = renderApp();
    await flush();

    await act(async () => {
      testState.blocks = [
        makePendingPermissionBlock({ toolName: 'ask_user_question' }),
      ];
      rerender();
      await Promise.resolve();
    });

    await act(async () => {
      await testState.latestAskUserQuestionOnAskDetails!();
    });
    await flush();
    expect(
      window.localStorage.getItem('qwen-code-web-shell-details-children'),
    ).toContain('details-side-task');

    // The child is archived through a surface that does not touch the binding:
    // it simply stops appearing in the active side-task list. The details tab
    // is left OPEN: the fresh draft must replace the stale same-id tab (still
    // bound to the archived child), not re-focus an unloadable pane.
    mockWorkspace.client.listWorkspaceSessionsPage = vi.fn(async () => ({
      sessions: [],
    }));

    await act(async () => {
      await testState.latestAskUserQuestionOnAskDetails!();
    });
    await flush();

    expect(mockWorkspace.client.createSideTaskSession).toHaveBeenCalledTimes(2);
    const sideTaskTabs = (
      testState.latestArtifactPanelProps?.tabs ?? []
    ).filter((t) => t.kind === 'side_task');
    expect(sideTaskTabs).toHaveLength(1);
    expect(sideTaskTabs[0]).toEqual(
      expect.objectContaining({ sessionId: 'details-side-task-2' }),
    );
    expect(
      window.localStorage.getItem('qwen-code-web-shell-details-children'),
    ).toContain('details-side-task-2');
  });

  it('replaces a restored details tab bound to a different child than the binding', async () => {
    // F2: a binding copied from another browser tab (or read on reload) can name
    // an active child while the persisted same-id tab still shows a different,
    // archived child. The openTab lookup matches by sessionId, so it misses the
    // stale tab; the upsert must replace it rather than keep an unloadable pane.
    window.localStorage.setItem(
      'qwen-code-web-shell-details-children',
      JSON.stringify({ v: 1, 'session-1': { 'req-1': 'details-new' } }),
    );
    window.localStorage.setItem(
      'qwen-code-web-shell-right-panel-state',
      JSON.stringify({
        '/tmp/project\0session-1': {
          open: true,
          activeTabId: 'side-task:details:req-1',
          tabs: [
            {
              id: 'side-task:details:req-1',
              kind: 'side_task',
              title: 'Details side task',
              sessionId: 'details-old',
              parentSessionId: 'session-1',
              workspaceCwd: '/tmp/project',
            },
          ],
        },
      }),
    );
    mockConnection.capabilities.features = ['session_side_task'];
    mockDetailsChildActive('details-new');
    const { rerender } = renderApp();
    await flush();

    await act(async () => {
      testState.blocks = [
        makePendingPermissionBlock({ toolName: 'ask_user_question' }),
      ];
      rerender();
      await Promise.resolve();
    });

    // The restored tab is bound to the archived details-old; confirm the seed.
    const restored = testState.latestArtifactPanelProps?.tabs.find(
      (tab) => tab.id === 'side-task:details:req-1',
    );
    expect(restored).toEqual(
      expect.objectContaining({ sessionId: 'details-old' }),
    );

    await act(async () => {
      await testState.latestAskUserQuestionOnAskDetails!();
    });
    await flush();

    // The click reuses the active details-new: the stale same-id tab must be
    // replaced, not kept bound to details-old, and no new child is provisioned.
    const sideTaskTabs = (
      testState.latestArtifactPanelProps?.tabs ?? []
    ).filter((tab) => tab.kind === 'side_task');
    expect(sideTaskTabs).toHaveLength(1);
    expect(sideTaskTabs[0]).toEqual(
      expect.objectContaining({
        id: 'side-task:details:req-1',
        sessionId: 'details-new',
      }),
    );
    expect(mockWorkspace.client.createSideTaskSession).not.toHaveBeenCalled();
  });

  it('does not open a details tab when the question resolves during the liveness check', async () => {
    // F1: the read-site query is async; if the question is answered/ignored
    // during the round-trip, the continuation must not add a details tab.
    window.localStorage.setItem(
      'qwen-code-web-shell-details-children',
      JSON.stringify({ v: 1, 'session-1': { 'req-1': 'details-side-task' } }),
    );
    mockConnection.capabilities.features = ['session_side_task'];
    mockWorkspace.client.createSideTaskSession.mockResolvedValue({
      sessionId: 'details-side-task',
      clientId: 'side-client',
      workspaceCwd: '/tmp/project',
      displayName: 'Details side task',
    });
    let releaseQuery!: (value: { sessions: unknown[] }) => void;
    mockWorkspace.client.listWorkspaceSessionsPage = vi.fn(
      () =>
        new Promise((resolve) => {
          releaseQuery = resolve;
        }),
    );
    const { rerender } = renderApp();
    await flush();

    await act(async () => {
      testState.blocks = [
        makePendingPermissionBlock({ toolName: 'ask_user_question' }),
      ];
      rerender();
      await Promise.resolve();
    });

    // Start the click; it suspends on the in-flight catalog query.
    let clickDone!: Promise<void>;
    act(() => {
      clickDone = testState.latestAskUserQuestionOnAskDetails!();
    });
    // Resolve the question while the query is still in flight.
    await act(async () => {
      testState.blocks = [];
      rerender();
      await Promise.resolve();
    });
    await act(async () => {
      releaseQuery({ sessions: [{ sessionId: 'details-side-task' }] });
      await clickDone;
    });
    await flush();

    const sideTaskTabs = (
      testState.latestArtifactPanelProps?.tabs ?? []
    ).filter((t) => t.kind === 'side_task');
    expect(sideTaskTabs).toHaveLength(0);
    expect(mockWorkspace.client.createSideTaskSession).not.toHaveBeenCalled();
  });

  it('keeps the persisted binding when the liveness query fails', async () => {
    // R2-2: the catch fallback keeps Ask for details working when the catalog
    // query fails — it attaches the bound child rather than provisioning fresh.
    window.localStorage.setItem(
      'qwen-code-web-shell-details-children',
      JSON.stringify({ v: 1, 'session-1': { 'req-1': 'details-side-task' } }),
    );
    mockConnection.capabilities.features = ['session_side_task'];
    mockWorkspace.client.listWorkspaceSessionsPage = vi.fn(async () => {
      throw new Error('daemon restarting');
    });
    const { rerender } = renderApp();
    await flush();

    await act(async () => {
      testState.blocks = [
        makePendingPermissionBlock({ toolName: 'ask_user_question' }),
      ];
      rerender();
      await Promise.resolve();
    });

    await act(async () => {
      await testState.latestAskUserQuestionOnAskDetails!();
    });
    await flush();

    expect(mockWorkspace.client.createSideTaskSession).not.toHaveBeenCalled();
    const tab = testState.latestArtifactPanelProps?.tabs.find(
      (t) => t.kind === 'side_task',
    );
    expect(tab).toEqual(
      expect.objectContaining({ sessionId: 'details-side-task' }),
    );
  });

  it('forgets the binding when the active list holds other children but not the bound one', async () => {
    // R2-11: the positive predicate matches by session id, not merely a
    // non-empty page. A page of siblings without the bound child means it is gone.
    mockConnection.capabilities.features = ['session_side_task'];
    mockWorkspace.client.createSideTaskSession
      .mockResolvedValueOnce({
        sessionId: 'details-side-task',
        clientId: 'side-client',
        workspaceCwd: '/tmp/project',
        displayName: 'Details side task',
      })
      .mockResolvedValueOnce({
        sessionId: 'details-side-task-2',
        clientId: 'side-client-2',
        workspaceCwd: '/tmp/project',
        displayName: 'Details side task 2',
      });
    mockDetailsChildActive();
    const { rerender } = renderApp();
    await flush();

    await act(async () => {
      testState.blocks = [
        makePendingPermissionBlock({ toolName: 'ask_user_question' }),
      ];
      rerender();
      await Promise.resolve();
    });

    await act(async () => {
      await testState.latestAskUserQuestionOnAskDetails!();
    });
    await flush();

    // A non-empty active list that does not contain the bound child.
    mockWorkspace.client.listWorkspaceSessionsPage = vi.fn(async () => ({
      sessions: [{ sessionId: 'some-other-child', isArchived: false }],
    }));
    await act(async () => {
      await testState.latestAskUserQuestionOnAskDetails!();
    });
    await flush();

    expect(mockWorkspace.client.createSideTaskSession).toHaveBeenCalledTimes(2);
    const tab = testState.latestArtifactPanelProps?.tabs.find(
      (t) => t.kind === 'side_task',
    );
    expect(tab).toEqual(
      expect.objectContaining({ sessionId: 'details-side-task-2' }),
    );
  });

  it('queries the parent active side-task list with the panel listing shape', async () => {
    // R2-3: pin the read-site query's archiveState/sourceType/sourceId so a
    // wrong query (e.g. archiveState 'archived') cannot keep the tests green.
    window.localStorage.setItem(
      'qwen-code-web-shell-details-children',
      JSON.stringify({ v: 1, 'session-1': { 'req-1': 'details-side-task' } }),
    );
    mockConnection.capabilities.features = ['session_side_task'];
    const listPage = vi.fn(async () => ({
      sessions: [{ sessionId: 'details-side-task', isArchived: false }],
    }));
    mockWorkspace.client.listWorkspaceSessionsPage = listPage;
    const { rerender } = renderApp();
    await flush();

    await act(async () => {
      testState.blocks = [
        makePendingPermissionBlock({ toolName: 'ask_user_question' }),
      ];
      rerender();
      await Promise.resolve();
    });

    await act(async () => {
      await testState.latestAskUserQuestionOnAskDetails!();
    });
    await flush();

    const checkCall = listPage.mock.calls.find(
      ([, options]) =>
        (options as Record<string, unknown>)?.sourceId === 'session-1' &&
        (options as Record<string, unknown>)?.archiveState === 'active',
    );
    expect(checkCall).toBeDefined();
    expect(checkCall![1]).toEqual(
      expect.objectContaining({
        archiveState: 'active',
        sourceType: 'side_task',
        sourceId: 'session-1',
      }),
    );
  });

  it('ignores a persisted association written by a newer payload version', async () => {
    // R2-9: readStoredDetailsChildren's version gate keeps a newer build's
    // payload from being honoured verbatim; a v:2 payload provisions fresh.
    window.localStorage.setItem(
      'qwen-code-web-shell-details-children',
      JSON.stringify({ v: 2, 'session-1': { 'req-1': 'details-side-task' } }),
    );
    mockConnection.capabilities.features = ['session_side_task'];
    mockWorkspace.client.createSideTaskSession.mockResolvedValue({
      sessionId: 'details-side-task',
      clientId: 'side-client',
      workspaceCwd: '/tmp/project',
      displayName: 'Details side task',
    });
    const { rerender } = renderApp();
    await flush();

    await act(async () => {
      testState.blocks = [
        makePendingPermissionBlock({ toolName: 'ask_user_question' }),
      ];
      rerender();
      await Promise.resolve();
    });

    await act(async () => {
      await testState.latestAskUserQuestionOnAskDetails!();
    });
    await flush();

    // v:2 is ignored, so no bound child is reused — a fresh child is created.
    expect(mockWorkspace.client.createSideTaskSession).toHaveBeenCalledOnce();
  });

  it('binds a child per pending question, not per parent session', async () => {
    // R2-5: a binding for one request must not be reused for a different
    // pending question in the same parent — the invariant the feature rests on.
    window.localStorage.setItem(
      'qwen-code-web-shell-details-children',
      JSON.stringify({ v: 1, 'session-1': { 'req-1': 'child-for-req-1' } }),
    );
    mockConnection.capabilities.features = ['session_side_task'];
    mockWorkspace.client.createSideTaskSession.mockResolvedValue({
      sessionId: 'child-for-req-2',
      clientId: 'side-client',
      workspaceCwd: '/tmp/project',
      displayName: 'Details side task',
    });
    const { rerender } = renderApp();
    await flush();

    // A different pending question (req-2) in the same parent session.
    await act(async () => {
      testState.blocks = [
        makePendingPermissionBlock({
          toolName: 'ask_user_question',
          requestId: 'req-2',
        }),
      ];
      rerender();
      await Promise.resolve();
    });

    await act(async () => {
      await testState.latestAskUserQuestionOnAskDetails!();
    });
    await flush();

    // req-2 has no binding, so a fresh child is provisioned (req-1's child is
    // not reused).
    expect(mockWorkspace.client.createSideTaskSession).toHaveBeenCalledOnce();
    const tab = testState.latestArtifactPanelProps?.tabs.find(
      (t) => t.kind === 'side_task',
    );
    expect(tab).toEqual(
      expect.objectContaining({ sessionId: 'child-for-req-2' }),
    );
  });

  it('evicts the oldest parent when a new parent exceeds the association cap', async () => {
    // R2-8: seed exactly the cap, then record a NEW parent so the writer's
    // eviction loop actually runs and drops the oldest key.
    const seeded: Record<string, Record<string, string>> = {};
    for (let i = 0; i < 20; i++)
      seeded[`parent-${i}`] = { 'old-req': `child-${i}` };
    window.localStorage.setItem(
      'qwen-code-web-shell-details-children',
      JSON.stringify({ v: 1, ...seeded }),
    );
    mockConnection.sessionId = 'parent-20';
    mockConnection.capabilities.features = ['session_side_task'];
    mockWorkspace.client.createSideTaskSession.mockResolvedValue({
      sessionId: 'details-side-task',
      clientId: 'side-client',
      workspaceCwd: '/tmp/project',
      displayName: 'Details side task',
    });
    const { rerender } = renderApp();
    await flush();

    await act(async () => {
      testState.blocks = [
        makePendingPermissionBlock({ toolName: 'ask_user_question' }),
      ];
      rerender();
      await Promise.resolve();
    });

    await act(async () => {
      await testState.latestAskUserQuestionOnAskDetails!();
    });
    await flush();

    const stored = JSON.parse(
      window.localStorage.getItem('qwen-code-web-shell-details-children') ??
        '{}',
    ) as Record<string, unknown>;
    const keys = Object.keys(stored).filter((k) => k !== 'v');
    expect(keys).toHaveLength(20);
    expect(keys).not.toContain('parent-0');
    expect(keys[keys.length - 1]).toBe('parent-20');
  });

  it('forgets only the archived child across multiple parent bindings', async () => {
    // R2-13: forgetDetailsChildren must filter by child id across all parents,
    // not rebuild the store — another parent's binding survives.
    window.localStorage.setItem(
      'qwen-code-web-shell-details-children',
      JSON.stringify({
        v: 1,
        'session-1': { 'req-1': 'details-side-task' },
        'session-2': { 'req-9': 'other-child' },
      }),
    );
    mockConnection.capabilities.features = [
      'session_side_task',
      'session_archive',
      'session_archive_idle_guard',
    ];
    mockWorkspace.client.createSideTaskSession.mockResolvedValue({
      sessionId: 'details-side-task',
      clientId: 'side-client',
      workspaceCwd: '/tmp/project',
      displayName: 'Details side task',
    });
    mockDetailsChildActive();
    mockWorkspace.client.workspaceByCwd.mockImplementation(() => ({
      getSessionToolCalls: vi.fn(),
      getSessionTurnIndexPage: vi.fn(),
      workspaceGit: vi.fn().mockResolvedValue({ branch: 'main' }),
      workspaceSkills: mockWorkspaceActions.loadSkillsStatus,
      workspaceGitHubPullRequests: vi.fn().mockResolvedValue({
        v: 1,
        workspaceCwd: '/tmp/project',
        available: true,
        pullRequests: [],
      }),
      archiveSessionsData: vi.fn().mockResolvedValue({
        archived: ['details-side-task'],
        alreadyArchived: [],
        resolvedConflicts: [],
        notFound: [],
        errors: [],
      }),
    }));
    const { rerender } = renderApp();
    await flush();

    await act(async () => {
      testState.blocks = [
        makePendingPermissionBlock({ toolName: 'ask_user_question' }),
      ];
      rerender();
      await Promise.resolve();
    });

    // Open the panel (and bind session-1's child) so the archive path is wired.
    await act(async () => {
      await testState.latestAskUserQuestionOnAskDetails!();
    });
    await flush();

    await act(async () => {
      await testState.latestArtifactPanelProps?.onArchiveSideTasks?.([
        {
          sessionId: 'details-side-task',
          title: 'Details side task',
          workspaceCwd: '/tmp/project',
          updatedAt: new Date().toISOString(),
          archivable: true,
        },
      ]);
      await Promise.resolve();
    });
    await flush();

    const stored = window.localStorage.getItem(
      'qwen-code-web-shell-details-children',
    );
    expect(stored).not.toContain('details-side-task');
    expect(stored).toContain('other-child');
    expect(stored).toContain('session-2');
  });

  it('moves a re-recorded parent to the newest association slot', async () => {
    // R1-4: the writer evicts the oldest key. Re-recording a parent must move
    // it to the newest slot, or a live, frequently used parent is evicted first
    // and its next details click provisions a duplicate child.
    const seeded: Record<string, Record<string, string>> = {};
    for (let i = 0; i < 20; i++)
      seeded[`parent-${i}`] = { 'old-req': `child-${i}` };
    window.localStorage.setItem(
      'qwen-code-web-shell-details-children',
      JSON.stringify({ v: 1, ...seeded }),
    );
    mockConnection.sessionId = 'parent-0';
    mockConnection.capabilities.features = ['session_side_task'];
    mockWorkspace.client.createSideTaskSession.mockResolvedValue({
      sessionId: 'details-side-task',
      clientId: 'side-client',
      workspaceCwd: '/tmp/project',
      displayName: 'Details side task',
    });
    const { rerender } = renderApp();
    await flush();

    await act(async () => {
      testState.blocks = [
        makePendingPermissionBlock({ toolName: 'ask_user_question' }),
      ];
      rerender();
      await Promise.resolve();
    });

    // A new pending request for parent-0 creates a child and re-records it.
    await act(async () => {
      await testState.latestAskUserQuestionOnAskDetails!();
    });
    await flush();

    const stored = JSON.parse(
      window.localStorage.getItem('qwen-code-web-shell-details-children') ??
        '{}',
    ) as Record<string, unknown>;
    const keys = Object.keys(stored).filter((k) => k !== 'v');
    expect(keys).toHaveLength(20);
    expect(keys[keys.length - 1]).toBe('parent-0');
  });

  it('reuses a persisted association seeded before render', async () => {
    // R1-5: the reload contract — the association is read once at mount, so a
    // binding persisted by a previous page load must reuse the child without
    // provisioning a new one.
    window.localStorage.setItem(
      'qwen-code-web-shell-details-children',
      JSON.stringify({ v: 1, 'session-1': { 'req-1': 'details-side-task' } }),
    );
    mockConnection.capabilities.features = ['session_side_task'];
    mockDetailsChildActive();
    const { rerender } = renderApp();
    await flush();

    await act(async () => {
      testState.blocks = [
        makePendingPermissionBlock({ toolName: 'ask_user_question' }),
      ];
      rerender();
      await Promise.resolve();
    });

    await act(async () => {
      await testState.latestAskUserQuestionOnAskDetails!();
    });
    await flush();

    expect(mockWorkspace.client.createSideTaskSession).not.toHaveBeenCalled();
    const tab = testState.latestArtifactPanelProps?.tabs.find(
      (t) => t.kind === 'side_task',
    );
    expect(tab).toEqual(
      expect.objectContaining({ sessionId: 'details-side-task' }),
    );
  });

  it('refocuses the details tab when another tab is active', async () => {
    // R1-7: repeat clicks must observably focus the details tab, not just avoid
    // provisioning a duplicate. Move focus to another tab first.
    mockConnection.capabilities.features = ['session_side_task'];
    mockWorkspace.client.createSideTaskSession.mockResolvedValue({
      sessionId: 'details-side-task',
      clientId: 'side-client',
      workspaceCwd: '/tmp/project',
      displayName: 'Details side task',
    });
    mockDetailsChildActive();
    const { rerender } = renderApp();
    await flush();

    await act(async () => {
      testState.blocks = [
        makePendingPermissionBlock({ toolName: 'ask_user_question' }),
      ];
      rerender();
      await Promise.resolve();
    });

    await act(async () => {
      await testState.latestAskUserQuestionOnAskDetails!();
    });
    await flush();
    const detailsTabId = testState.latestArtifactPanelProps?.tabs.find(
      (t) => t.kind === 'side_task',
    )!.id;

    // Activate a different session's side task so focus is elsewhere.
    act(() => {
      testState.latestArtifactPanelProps?.onOpenSideTask?.({
        sessionId: 'other-session',
        title: 'Other side task',
        workspaceCwd: '/tmp/project',
      });
    });
    await flush();
    expect(testState.latestArtifactPanelProps?.activeTabId).not.toBe(
      detailsTabId,
    );

    await act(async () => {
      await testState.latestAskUserQuestionOnAskDetails!();
    });
    await flush();

    expect(testState.latestArtifactPanelProps?.activeTabId).toBe(detailsTabId);
    expect(mockWorkspace.client.createSideTaskSession).toHaveBeenCalledOnce();
  });

  it('passes a directive to /fork as a regular background-agent directive', async () => {
    mockSessionActions.forkSession.mockResolvedValue({
      sessionId: 'session-1',
      description: 'delegate',
      launched: true,
    });
    const { container } = renderApp();
    await flush();

    testState.prompt = '/fork delegate';
    await clickSubmit(container);
    await flush();

    expect(mockSessionActions.forkSession).toHaveBeenCalledWith('delegate');
    expect(container.querySelector('button[title="Side task"]')).toBeNull();
  });

  it('notifies the host before forwarding a slash command', async () => {
    const onSlashCommand = vi.fn();
    const { container } = renderApp({ onSlashCommand });
    await flush();

    testState.prompt = '/Deploy staging';
    await clickSubmit(container);
    await flush();

    expect(onSlashCommand).toHaveBeenCalledWith({
      command: 'deploy',
      args: 'staging',
      input: '/Deploy staging',
    });
    expect(mockSessionActions.sendPrompt).toHaveBeenCalledWith(
      '/Deploy staging',
      expect.any(Object),
    );
  });

  it.each([true, false])(
    'calls the local slash handler while offline, without daemon dispatch (handled=%s)',
    async (handled) => {
      const { availability } = offlineDaemon();
      try {
        await availability.check(true);
        const onSlashCommand = vi.fn(() => handled);
        const { container } = renderApp(
          { onSlashCommand },
          undefined,
          false,
          false,
          availability,
        );
        await flush();
        testState.prompt = '/deploy production';
        await clickSubmit(container);
        expect(onSlashCommand).toHaveBeenCalledOnce();
        testState.prompt = 'Ordinary offline draft';
        await clickSubmit(container);
        expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
        expect(onSlashCommand).toHaveBeenCalledOnce();
      } finally {
        availability.dispose();
      }
    },
  );

  it('runs built-in local slash commands while offline', async () => {
    const { availability } = offlineDaemon();
    const onThemeChange = vi.fn();
    try {
      await availability.check(true);
      const { container } = renderApp(
        { onThemeChange },
        undefined,
        false,
        false,
        availability,
      );
      await flush();
      testState.prompt = '/theme dark';
      await clickSubmit(container);
      await flush();
      expect(onThemeChange).toHaveBeenCalledWith('dark');
      testState.prompt = '!echo hello';
      await clickSubmit(container);
      await flush();
      await flush();
      expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
      expect(mockSessionActions.sendShellCommand).not.toHaveBeenCalled();
      await act(async () => {
        testState.latestChatEditorProps?.onSubmit('/help');
        await Promise.resolve();
      });
      await flush();
      expect(
        container.querySelector('[data-dialog-title="Help"]'),
      ).not.toBeNull();
    } finally {
      availability.dispose();
    }
  });

  it('keeps actionable connection notices while offline and suppresses stream noise', async () => {
    const { availability } = offlineDaemon();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await availability.check(true);
      testState.notices = [
        {
          id: 'journal',
          severity: 'warning',
          category: 'connection',
          operation: 'load_session',
          code: 'daemon.live_journal_repair.failed',
          message: 'Could not restore the complete turn.',
          createdAt: 0,
        },
        {
          id: 'stream',
          severity: 'error',
          category: 'connection',
          operation: 'stream',
          code: 'daemon.session_died',
          message: 'Session died.',
          createdAt: 0,
        },
      ];
      testState.dismissNotice.mockClear();
      renderApp({}, undefined, false, false, availability);
      await flush();
      expect(warn).toHaveBeenCalledWith(
        '[web-shell] daemon notice',
        expect.objectContaining({ id: 'journal' }),
      );
      expect(warn).not.toHaveBeenCalledWith(
        '[web-shell] daemon notice',
        expect.objectContaining({ id: 'stream' }),
      );
      expect(testState.dismissNotice).toHaveBeenCalledWith('journal');
      expect(testState.dismissNotice).toHaveBeenCalledWith('stream');
    } finally {
      warn.mockRestore();
      availability.dispose();
    }
  });

  it('keeps stream notices for a healthy daemon', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      testState.notices = [
        {
          id: 'stream',
          severity: 'error',
          category: 'connection',
          operation: 'stream',
          code: 'daemon.session_died',
          message: 'Session died.',
          createdAt: 0,
        },
      ];
      testState.dismissNotice.mockClear();
      renderApp();
      await flush();
      expect(warn).toHaveBeenCalledWith(
        '[web-shell] daemon notice',
        expect.objectContaining({ id: 'stream' }),
      );
      expect(testState.dismissNotice).toHaveBeenCalledWith('stream');
    } finally {
      warn.mockRestore();
    }
  });

  it('shows the release banner after a session-limit create failure', async () => {
    const previousSessionContext = mockConnection.sessionContext;
    mockConnection.sessionContext = { kind: 'workspace', cwd: '/tmp/project' };
    try {
      testState.notices = [
        {
          id: 'limit',
          severity: 'error',
          category: 'user_action',
          operation: 'create_session',
          code: 'session_limit_exceeded',
          message: 'Session limit reached (64)',
          createdAt: 0,
        },
      ];
      const { container } = renderApp();
      await flush();

      const banner = container.querySelector(
        '[data-testid="session-limit-banner"]',
      );
      expect(banner).not.toBeNull();
      expect(banner?.textContent).toContain('live-session limit');

      const release = [...(banner?.querySelectorAll('button') ?? [])].find(
        (button) => button.textContent === 'Release idle sessions',
      );
      expect(release).toBeDefined();
      await act(async () => {
        release?.click();
      });
      await flush();

      expect(
        container.querySelector('[data-dialog-title="Release Session"]'),
      ).not.toBeNull();
    } finally {
      mockConnection.sessionContext = previousSessionContext;
    }
  });

  it('lets the host handle a slash command instead of forwarding it', async () => {
    const onSlashCommand = vi.fn(() => true);
    const { container } = renderApp({ onSlashCommand });
    await flush();

    testState.prompt = '/deploy production';
    await clickSubmit(container);
    await flush();

    expect(onSlashCommand).toHaveBeenCalledWith({
      command: 'deploy',
      args: 'production',
      input: '/deploy production',
    });
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
  });

  it('lets the host override a built-in slash command', async () => {
    const onSlashCommand = vi.fn(() => true);
    const { container } = renderApp({ onSlashCommand });
    await flush();

    testState.prompt = '/settings';
    await clickSubmit(container);
    await flush();

    expect(onSlashCommand).toHaveBeenCalledWith({
      command: 'settings',
      args: '',
      input: '/settings',
    });
    expect(container.querySelector('[data-testid="inline-panel"]')).toBeNull();
  });

  it('does not treat an absolute path as a slash command', async () => {
    const onSlashCommand = vi.fn(() => true);
    const { container } = renderApp({ onSlashCommand });
    await flush();

    testState.prompt = '/usr/local/bin/tool';
    await clickSubmit(container);
    await flush();

    expect(onSlashCommand).not.toHaveBeenCalled();
    expect(mockSessionActions.sendPrompt).toHaveBeenCalledWith(
      '/usr/local/bin/tool',
      expect.any(Object),
    );
  });

  it('lets the host handle a slash command while the daemon is unavailable', async () => {
    mockConnection.status = 'error';
    const onSlashCommand = vi.fn(() => true);
    const onToast = vi.fn();
    const { container } = renderApp({ onSlashCommand, onToast });
    await flush();

    testState.prompt = '/deploy production';
    await clickSubmit(container);
    await flush();

    expect(onSlashCommand).toHaveBeenCalledTimes(1);
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
    expect(onToast).not.toHaveBeenCalled();
  });

  it('reports a host slash command error and continues default handling', async () => {
    const error = new Error('host handler exploded');
    const onSlashCommand = vi.fn(() => {
      throw error;
    });
    const onToast = vi.fn();
    const { container } = renderApp({ onSlashCommand, onToast });
    await flush();

    testState.prompt = '/deploy staging';
    await clickSubmit(container);
    await flush();

    expect(onToast).toHaveBeenCalledWith('error', 'host handler exploded');
    expect(mockSessionActions.sendPrompt).toHaveBeenCalledWith(
      '/deploy staging',
      expect.any(Object),
    );
  });

  it('uses the latest slash command handler after a rerender', async () => {
    const firstHandler = vi.fn();
    const secondHandler = vi.fn(() => true);
    const { container, rerender } = renderApp({
      onSlashCommand: firstHandler,
    });
    await flush();

    rerender({ onSlashCommand: secondHandler });
    await flush();

    testState.prompt = '/deploy staging';
    await clickSubmit(container);
    await flush();
    expect(firstHandler).not.toHaveBeenCalled();
    expect(secondHandler).toHaveBeenCalledTimes(1);
  });

  it('keeps a named sub-session approval pending when switching to yolo', async () => {
    testState.blocks = [
      makePendingPermissionBlock({
        toolName: 'create_sub_session',
        kind: 'other',
        rawInput: { workspace: '/repos/b' },
        options: [
          {
            optionId: 'proceed_once',
            label: 'Allow',
            raw: { kind: 'allow_once' },
          },
        ],
      }),
    ];
    renderApp();
    await flush();
    await act(async () => {
      testState.latestChatEditorProps?.onSelectMode?.('yolo');
    });

    expect(mockSessionActions.setApprovalMode).toHaveBeenCalledWith('yolo', {
      planMode: false,
    });
    expect(mockSessionActions.submitPermission).not.toHaveBeenCalled();
  });

  it.each(['default', 'auto-edit', 'auto', 'yolo'])(
    'shows selected %s separately from Plan and follows approved completion',
    async (mode) => {
      mockConnection.currentMode = 'plan';
      mockConnection.planExecutionMode = mode;
      const { rerender } = renderApp({
        composerToolbarAdditionalActions: ['plan'],
      });
      await flush();
      expect(testState.latestChatEditorProps?.currentMode).toBe(mode);
      expect(testState.latestChatEditorProps?.planMode).toBe(true);
      expect(testState.latestChatEditorProps?.visibleToolbarActions).toContain(
        'plan',
      );
      mockConnection.currentMode = mode;
      rerender();
      await flush();
      expect(testState.latestChatEditorProps?.currentMode).toBe(mode);
      expect(testState.latestChatEditorProps?.planMode).toBe(false);
    },
  );

  it('shares the Plan toggle with on/off commands without sending control words as prompts', async () => {
    mockConnection.currentMode = 'yolo';
    renderApp();
    await flush();
    await act(async () => {
      testState.latestChatEditorProps?.onTogglePlan?.();
    });
    expect(mockSessionActions.setApprovalMode).toHaveBeenLastCalledWith(
      'yolo',
      { planMode: true },
    );
    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('/plan off');
    });
    expect(mockSessionActions.setApprovalMode).toHaveBeenLastCalledWith(
      'yolo',
      { planMode: false },
    );
    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('/plan on');
    });
    expect(mockSessionActions.setApprovalMode).toHaveBeenLastCalledWith(
      'yolo',
      { planMode: true },
    );
    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('/plan');
    });
    expect(mockSessionActions.setApprovalMode).toHaveBeenLastCalledWith(
      'yolo',
      { planMode: false },
    );
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
  });

  it.each(['/plan', '/plan on', '/plan off', '/plan exit'])(
    'retains %s during a pending mode request and accepts it after completion',
    async (command) => {
      const pendingMode = deferred<{ mode: string }>();
      mockSessionActions.setApprovalMode.mockReturnValueOnce(
        pendingMode.promise,
      );
      const onToast = vi.fn();
      renderApp({ onToast });
      await flush();
      act(() => {
        testState.latestChatEditorProps?.onSelectMode?.('yolo');
      });
      expect(testState.latestChatEditorProps?.modeControlsDisabled).toBe(true);
      onToast.mockClear();

      let accepted: boolean | void;
      act(() => {
        accepted = testState.latestChatEditorProps?.onSubmit(command);
      });
      expect(accepted).toBe(false);
      expect(mockSessionActions.setApprovalMode).toHaveBeenCalledTimes(1);
      expect(onToast).toHaveBeenCalled();
      expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();

      await act(async () => {
        pendingMode.resolve({ mode: 'yolo' });
      });
      await act(async () => {
        accepted = testState.latestChatEditorProps?.onSubmit(command);
      });
      expect(accepted).toBe(true);
      expect(mockSessionActions.setApprovalMode).toHaveBeenCalledTimes(2);
      expect(mockSessionActions.setApprovalMode).toHaveBeenLastCalledWith(
        'yolo',
        { planMode: command === '/plan' || command === '/plan on' },
      );
    },
  );

  it('retains both welcome Plan and execution permission when defaults hydrate late', async () => {
    mockConnection.sessionId = undefined;
    mockConnection.currentMode = undefined;
    const { rerender } = renderApp();
    await flush();
    act(() => {
      testState.latestChatEditorProps?.onSelectMode?.('auto-edit');
      testState.latestChatEditorProps?.onTogglePlan?.();
    });
    expect(testState.latestChatEditorProps?.currentMode).toBe('auto-edit');
    expect(testState.latestChatEditorProps?.planMode).toBe(true);
    mockConnection.currentMode = 'yolo';
    rerender();
    await flush();
    expect(testState.latestChatEditorProps?.currentMode).toBe('auto-edit');
    expect(testState.latestChatEditorProps?.planMode).toBe(true);
    expect(mockSessionActions.setApprovalMode).not.toHaveBeenCalled();
  });

  it('takes both mode axes from a newly selected session after welcome Plan', async () => {
    mockConnection.sessionId = undefined;
    mockConnection.currentMode = undefined;
    const { rerender } = renderApp();
    await flush();
    act(() => {
      testState.latestChatEditorProps?.onSelectMode?.('yolo');
      testState.latestChatEditorProps?.onTogglePlan?.();
    });
    expect(testState.latestChatEditorProps?.planMode).toBe(true);
    mockConnection.sessionId = 'replacement-session';
    mockConnection.currentMode = 'auto-edit';
    testState.ownerVersion += 1;
    rerender();
    await flush();
    expect(testState.latestChatEditorProps?.currentMode).toBe('auto-edit');
    expect(testState.latestChatEditorProps?.planMode).toBe(false);
  });

  it.each([false, true])('sends plan annotations (%s)', async (hasSource) => {
    const source = '@session:source';
    const prefix = hasSource ? `${source}\n\n` : '';
    const commandText = '/plan @.husky/ explain';
    const annotation: DaemonInputAnnotation = {
      type: 'reference',
      text: '@.husky/',
      start: 0,
      end: 8,
      reference: {
        id: '.husky/',
        value: '.husky/',
        serialized: '@.husky/',
      },
    };
    const { container } = renderApp();
    await flush();

    if (hasSource) {
      const start = prefix.length + '/plan '.length;
      act(() => {
        testState.latestChatEditorProps?.onSubmit(
          prefix + commandText,
          undefined,
          undefined,
          undefined,
          {
            continuationCommand: { text: commandText, referenceId: source },
            inputAnnotations: [{ ...annotation, start, end: start + 8 }],
          },
        );
      });
    } else {
      testState.prompt = commandText;
      testState.inputAnnotations = [annotation];
      await clickSubmit(container);
    }
    await flush();

    expect(mockSessionActions.setApprovalMode).toHaveBeenCalledWith('default', {
      planMode: true,
    });
    expect(mockSessionActions.sendPrompt).toHaveBeenCalledWith(
      prefix + '@.husky/ explain',
      expect.objectContaining({
        inputAnnotations: [
          { ...annotation, start: prefix.length, end: prefix.length + 8 },
        ],
      }),
    );
  });

  it('does not send a deferred plan prompt into a replacement owner', async () => {
    const approval = deferred<{ mode: string; planExecutionMode: string }>();
    mockSessionActions.setApprovalMode.mockReturnValueOnce(approval.promise);
    const { container, rerender } = renderApp();
    await flush();

    testState.prompt = '/plan explain the migration';
    await clickSubmit(container);
    expect(mockSessionActions.setApprovalMode).toHaveBeenCalledWith('default', {
      planMode: true,
    });

    act(() => {
      testState.ownerVersion += 1;
      mockConnection.sessionId = 'session-2';
      rerender();
    });
    await act(async () => {
      approval.resolve({ mode: 'plan', planExecutionMode: 'default' });
      await approval.promise;
    });

    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
    expect(testState.latestChatEditorProps?.isPreparing).toBe(false);
  });

  it('does not send a deferred plan prompt after an interrupted navigation', async () => {
    const approval = deferred<{ mode: string; planExecutionMode: string }>();
    mockSessionActions.setApprovalMode.mockReturnValueOnce(approval.promise);
    const { container, rerender } = renderApp();
    await flush();

    testState.prompt = '/plan explain the migration';
    await clickSubmit(container);
    expect(mockSessionActions.setApprovalMode).toHaveBeenCalledWith('default', {
      planMode: true,
    });

    act(() => {
      mockConnection.loadingTranscript = true;
      rerender({});
    });
    act(() => {
      mockConnection.loadingTranscript = false;
      rerender({});
    });
    await act(async () => {
      approval.resolve({ mode: 'plan', planExecutionMode: 'default' });
      await approval.promise;
    });

    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
    expect(testState.prompt).toBe('/plan explain the migration');
    expect(testState.latestChatEditorProps?.isPreparing).toBe(false);
  });

  it('clears deferred plan preparation after a same-session reattach', async () => {
    const approval = deferred<{ mode: string; planExecutionMode: string }>();
    mockSessionActions.setApprovalMode.mockReturnValueOnce(approval.promise);
    const { container, rerender } = renderApp();
    await flush();

    testState.prompt = '/plan explain the migration';
    await clickSubmit(container);
    expect(testState.latestChatEditorProps?.isPreparing).toBe(true);

    act(() => {
      testState.ownerVersion += 1;
      rerender();
    });
    await act(async () => {
      approval.resolve({ mode: 'plan', planExecutionMode: 'default' });
      await approval.promise;
    });

    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
    expect(testState.latestChatEditorProps?.isPreparing).toBe(false);
  });

  it('does not let an A-to-B-to-A plan completion clear newer preparation', async () => {
    const firstApproval = deferred<{
      mode: string;
      planExecutionMode: string;
    }>();
    const secondApproval = deferred<{
      mode: string;
      planExecutionMode: string;
    }>();
    mockSessionActions.setApprovalMode
      .mockReturnValueOnce(firstApproval.promise)
      .mockReturnValueOnce(secondApproval.promise);
    const { container, rerender } = renderApp();
    await flush();

    testState.prompt = '/plan first';
    await clickSubmit(container);

    act(() => {
      testState.ownerVersion += 1;
      mockConnection.sessionId = 'session-2';
      rerender();
    });
    await flush();
    act(() => {
      testState.ownerVersion += 1;
      mockConnection.sessionId = 'session-1';
      rerender();
    });
    await flush();

    testState.prompt = '/plan second';
    await clickSubmit(container);
    expect(testState.latestChatEditorProps?.isPreparing).toBe(true);

    await act(async () => {
      firstApproval.resolve({ mode: 'plan', planExecutionMode: 'default' });
      await firstApproval.promise;
    });
    expect(testState.latestChatEditorProps?.isPreparing).toBe(true);

    await act(async () => {
      secondApproval.resolve({ mode: 'plan', planExecutionMode: 'default' });
      await secondApproval.promise;
    });
    expect(testState.latestChatEditorProps?.isPreparing).toBe(false);
  });

  it('dispatches turn_complete only for the session that was streaming', async () => {
    const onSessionChange = vi.fn();
    const { container, rerender } = renderApp({ onSessionChange });
    await flush();

    testState.prompt = 'first';
    await clickSubmit(container);
    onSessionChange.mockClear();

    act(() => {
      testState.streamingState = 'responding';
      rerender({ onSessionChange });
    });
    act(() => {
      testState.blocks = [
        { kind: 'error', source: 'turn_error', id: 'turn-error-1' },
      ];
      testState.streamingState = 'idle';
      rerender({ onSessionChange });
    });

    expect(onSessionChange).toHaveBeenCalledWith({
      type: 'turn_complete',
      sessionId: 'session-1',
      error: expect.objectContaining({
        message: 'Turn error (block turn-error-1)',
      }),
    });
    expect(sessionCatalogController.turnCompleted).toHaveBeenCalledWith(
      '/tmp/project',
      'session-1',
    );

    onSessionChange.mockClear();
    act(() => {
      testState.streamingState = 'responding';
      rerender({ onSessionChange });
    });
    act(() => {
      mockConnection.sessionId = 'session-2';
      testState.streamingState = 'idle';
      rerender({ onSessionChange });
    });

    expect(onSessionChange).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'turn_complete' }),
    );

    sessionCatalogController.turnCompleted.mockClear();
    act(() => {
      mockConnection.sessionId = 'same-session';
      mockConnection.workspaceCwd = '/tmp/project';
      testState.streamingState = 'responding';
      rerender({ onSessionChange });
    });
    act(() => {
      mockConnection.workspaceCwd = '/tmp/other';
      testState.streamingState = 'idle';
      rerender({ onSessionChange });
    });
    expect(sessionCatalogController.turnCompleted).not.toHaveBeenCalled();
  });

  it('captures a main-session workspace that becomes available mid-turn', async () => {
    mockConnection.sessionId = 'session-late';
    mockConnection.workspaceCwd = undefined;
    const onSessionChange = vi.fn();
    const { rerender } = renderApp({ onSessionChange });
    await flush();

    act(() => {
      testState.streamingState = 'responding';
      rerender({ onSessionChange });
    });
    act(() => {
      mockConnection.workspaceCwd = '/tmp/project';
      rerender({ onSessionChange });
    });
    act(() => {
      testState.streamingState = 'idle';
      rerender({ onSessionChange });
    });

    expect(sessionCatalogController.turnCompleted).toHaveBeenCalledWith(
      '/tmp/project',
      'session-late',
    );
    expect(onSessionChange).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'turn_complete',
        sessionId: 'session-late',
      }),
    );
  });

  it('keeps retry state when the active workspace becomes available mid-turn', async () => {
    mockConnection.sessionId = 'session-late';
    mockConnection.workspaceCwd = undefined;
    const { container, rerender } = renderApp();
    await flush();

    testState.prompt = 'first';
    await clickSubmit(container);
    act(() => {
      testState.streamingState = 'responding';
      rerender();
    });
    act(() => {
      mockConnection.workspaceCwd = '/tmp/project';
      rerender();
    });
    act(() => {
      testState.blocks = [
        { kind: 'error', source: 'turn_error', id: 'turn-error-1' },
      ];
      testState.streamingState = 'idle';
      rerender();
    });
    await flush();

    expect(container.querySelector('[data-testid="retry"]')).not.toBeNull();
    act(() => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="retry"]')
        ?.click();
    });
    await flush();

    expect(mockSessionActions.sendPrompt).toHaveBeenCalledTimes(2);
    expect(mockSessionActions.sendPrompt).toHaveBeenLastCalledWith(
      'first',
      expect.objectContaining({
        optimisticUserMessage: false,
        retry: true,
      }),
    );
  });

  it('restores a pending retry when the active workspace becomes available', async () => {
    let approveRetry: (() => void) | undefined;
    let admissionCount = 0;
    const onSubmitBefore = vi.fn(() => {
      admissionCount += 1;
      if (admissionCount === 1) return Promise.resolve();
      return new Promise<void>((resolve) => {
        approveRetry = resolve;
      });
    });
    mockConnection.sessionId = 'session-late';
    mockConnection.workspaceCwd = undefined;
    const { container, rerender } = renderApp({ onSubmitBefore });
    await flush();

    testState.prompt = 'first';
    await clickSubmit(container);
    act(() => {
      testState.blocks = [
        { kind: 'error', source: 'turn_error', id: 'turn-error-1' },
      ];
      rerender({ onSubmitBefore });
    });
    act(() => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="retry"]')
        ?.click();
    });
    act(() => {
      mockConnection.workspaceCwd = '/tmp/project';
      rerender({ onSubmitBefore });
    });
    await act(async () => {
      approveRetry?.();
      await Promise.resolve();
    });
    await flush();

    expect(mockSessionActions.sendPrompt).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-testid="retry"]')).not.toBeNull();
  });

  it('migrates a cached retry when the active workspace becomes available', async () => {
    const retryApproval = deferred<void>();
    let admissionCount = 0;
    const onSubmitBefore = vi.fn(() => {
      admissionCount += 1;
      return admissionCount === 1 ? Promise.resolve() : retryApproval.promise;
    });
    mockConnection.sessionId = 'session-late';
    mockConnection.workspaceCwd = undefined;
    const { container, rerender } = renderApp({ onSubmitBefore });
    await flush();

    testState.prompt = 'first';
    await clickSubmit(container);
    act(() => {
      testState.blocks = [
        { kind: 'error', source: 'turn_error', id: 'turn-error-1' },
      ];
      rerender({ onSubmitBefore });
    });
    act(() => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="retry"]')
        ?.click();
      mockConnection.loadingTranscript = true;
      rerender({ onSubmitBefore });
    });
    await act(async () => {
      retryApproval.resolve();
      await retryApproval.promise;
    });
    expect(mockSessionActions.sendPrompt).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-testid="retry"]')).toBeNull();

    act(() => {
      mockConnection.workspaceCwd = '/tmp/project';
      mockConnection.loadingTranscript = true;
      rerender({ onSubmitBefore });
    });
    act(() => {
      mockConnection.loadingTranscript = false;
      rerender({ onSubmitBefore });
    });
    await flush();

    expect(mockSessionActions.sendPrompt).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-testid="retry"]')).not.toBeNull();
  });

  it('clears retry state when a new owner supplies the workspace', async () => {
    mockConnection.sessionId = 'session-late';
    mockConnection.workspaceCwd = undefined;
    const { container, rerender } = renderApp();
    await flush();

    testState.prompt = 'first';
    await clickSubmit(container);
    act(() => {
      testState.blocks = [
        { kind: 'error', source: 'turn_error', id: 'turn-error-1' },
      ];
      rerender();
    });
    expect(container.querySelector('[data-testid="retry"]')).not.toBeNull();

    act(() => {
      testState.ownerVersion += 1;
      mockConnection.workspaceCwd = '/tmp/project-2';
      rerender();
    });
    await flush();

    expect(container.querySelector('[data-testid="retry"]')).toBeNull();
  });

  it('prefers the active retry when its workspace becomes available', async () => {
    const oldRetryApproval = deferred<void>();
    const activeRetryApproval = deferred<void>();
    let admissionCount = 0;
    const onSubmitBefore = vi.fn(() => {
      admissionCount += 1;
      if (admissionCount === 2) return oldRetryApproval.promise;
      if (admissionCount === 4) return activeRetryApproval.promise;
      return Promise.resolve();
    });
    const oldError = {
      kind: 'error',
      source: 'turn_error',
      id: 'turn-error-1',
      eventId: 100,
      promptId: 'prompt-old',
    } as const;
    const activeError = {
      kind: 'error',
      source: 'turn_error',
      id: 'turn-error-2',
      eventId: 200,
      promptId: 'prompt-active',
    } as const;
    const { container, rerender } = renderApp({ onSubmitBefore });
    await flush();

    testState.prompt = 'first';
    await clickSubmit(container);
    act(() => {
      testState.blocks = [oldError];
      rerender({ onSubmitBefore });
    });
    act(() => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="retry"]')
        ?.click();
      mockConnection.loadingTranscript = true;
      rerender({ onSubmitBefore });
    });
    await act(async () => {
      oldRetryApproval.resolve();
      await oldRetryApproval.promise;
    });
    expect(mockSessionActions.sendPrompt).toHaveBeenCalledOnce();

    act(() => {
      testState.ownerVersion += 1;
      mockConnection.workspaceCwd = undefined;
      testState.blocks = [];
      mockConnection.loadingTranscript = false;
      rerender({ onSubmitBefore });
    });
    testState.prompt = 'second';
    await clickSubmit(container);
    act(() => {
      testState.blocks = [activeError];
      rerender({ onSubmitBefore });
    });
    act(() => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="retry"]')
        ?.click();
      mockConnection.loadingTranscript = true;
      rerender({ onSubmitBefore });
    });
    await act(async () => {
      activeRetryApproval.resolve();
      await activeRetryApproval.promise;
    });
    expect(mockSessionActions.sendPrompt).toHaveBeenCalledTimes(2);

    act(() => {
      mockConnection.workspaceCwd = '/tmp/project';
      mockConnection.loadingTranscript = true;
      rerender({ onSubmitBefore });
    });
    act(() => {
      mockConnection.loadingTranscript = false;
      rerender({ onSubmitBefore });
    });
    await flush();

    expect(mockSessionActions.sendPrompt).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[data-testid="retry"]')).not.toBeNull();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="retry"]')
        ?.click();
      await Promise.resolve();
    });
    expect(mockSessionActions.sendPrompt).toHaveBeenCalledTimes(3);
    expect(mockSessionActions.sendPrompt).toHaveBeenLastCalledWith(
      'second',
      expect.objectContaining({ retry: true }),
    );
  });

  it('drops a known-workspace retry when a replacement reuses its local error id', async () => {
    const { container, rerender } = renderApp();
    await flush();

    testState.prompt = 'first';
    await clickSubmit(container);
    act(() => {
      testState.blocks = [
        { kind: 'error', source: 'turn_error', id: 'turn-error-1' },
      ];
      rerender();
    });
    expect(container.querySelector('[data-testid="retry"]')).not.toBeNull();
    const retry = testState.latestMessageListProps?.onRetryClick;

    act(() => {
      testState.ownerVersion += 1;
      testState.blocks = [
        { kind: 'error', source: 'turn_error', id: 'turn-error-1' },
      ];
      retry?.();
      rerender();
    });
    await flush();

    expect(container.querySelector('[data-testid="retry"]')).toBeNull();
    expect(mockSessionActions.sendPrompt).toHaveBeenCalledTimes(1);
  });

  it('drops an uncertain retry response after a known-workspace transcript replacement', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const retrySend = deferred<void>();
    mockSessionActions.sendPrompt
      .mockResolvedValueOnce(undefined)
      .mockReturnValueOnce(retrySend.promise);
    const { container, rerender } = renderApp();
    await flush();

    testState.prompt = 'first';
    await clickSubmit(container);
    act(() => {
      testState.blocks = [
        { kind: 'error', source: 'turn_error', id: 'turn-error-1' },
      ];
      rerender();
    });
    act(() => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="retry"]')
        ?.click();
    });
    await vi.waitFor(() => {
      expect(mockSessionActions.sendPrompt).toHaveBeenCalledTimes(2);
    });
    const retryOptions = mockSessionActions.sendPrompt.mock.calls[1]?.[1];

    act(() => {
      retryOptions?.onAdmissionStarted?.();
      testState.ownerVersion += 1;
      testState.blocks = [
        { kind: 'error', source: 'turn_error', id: 'turn-error-1' },
      ];
      rerender();
    });
    await act(async () => {
      retrySend.reject(new Error('response lost'));
      await Promise.resolve();
    });

    expect(container.querySelector('[data-testid="retry"]')).toBeNull();
    expect(warn).not.toHaveBeenCalledWith(
      '[WebShell] post-turn retry admission outcome is unknown',
      expect.anything(),
    );
  });

  it('keeps a known-workspace retry across a stable error replay', async () => {
    const firstError = {
      kind: 'error',
      source: 'turn_error',
      id: 'turn-error-1',
      promptId: 'prompt-1',
    } as const;
    const replayedError = {
      kind: 'error',
      source: 'turn_error',
      id: 'turn-error-2',
      promptId: 'prompt-1',
    } as const;
    const { container, rerender } = renderApp();
    await flush();

    testState.prompt = 'first';
    await clickSubmit(container);
    act(() => {
      testState.blocks = [firstError];
      rerender();
    });
    expect(container.querySelector('[data-testid="retry"]')).not.toBeNull();

    act(() => {
      testState.ownerVersion += 1;
      testState.blocks = [replayedError];
      rerender();
    });
    await flush();
    expect(container.querySelector('[data-testid="retry"]')).not.toBeNull();
    act(() => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="retry"]')
        ?.click();
    });
    await flush();

    expect(mockSessionActions.sendPrompt).toHaveBeenCalledTimes(2);
    expect(mockSessionActions.sendPrompt).toHaveBeenLastCalledWith(
      'first',
      expect.objectContaining({ retry: true }),
    );
  });

  it('does not expose a duplicate retry when a stable replay passes through an empty transcript', async () => {
    const retrySend = deferred<void>();
    mockSessionActions.sendPrompt
      .mockResolvedValueOnce(undefined)
      .mockReturnValueOnce(retrySend.promise);
    const { container, rerender } = renderApp();
    await flush();

    testState.prompt = 'first';
    await clickSubmit(container);
    act(() => {
      testState.blocks = [
        {
          kind: 'error',
          source: 'turn_error',
          id: 'turn-error-1',
          promptId: 'prompt-1',
        },
      ];
      rerender();
    });
    act(() => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="retry"]')
        ?.click();
    });
    await vi.waitFor(() => {
      expect(mockSessionActions.sendPrompt).toHaveBeenCalledTimes(2);
    });

    act(() => {
      testState.ownerVersion += 1;
      testState.blocks = [];
      rerender();
    });
    await flush();
    act(() => {
      testState.blocks = [
        {
          kind: 'error',
          source: 'turn_error',
          id: 'turn-error-2',
          promptId: 'prompt-1',
        },
      ];
      rerender();
    });
    await flush();

    expect(container.querySelector('[data-testid="retry"]')).toBeNull();
    expect(mockSessionActions.sendPrompt).toHaveBeenCalledTimes(2);
    await act(async () => {
      retrySend.resolve();
      await retrySend.promise;
    });
  });

  it('drops a visible workspace-unknown retry after its attachment is replaced', async () => {
    mockConnection.sessionId = 'session-1';
    mockConnection.workspaceCwd = undefined;
    const { container, rerender } = renderApp();
    await flush();

    testState.prompt = 'first';
    await clickSubmit(container);
    act(() => {
      testState.blocks = [
        { kind: 'error', source: 'turn_error', id: 'turn-error-1' },
      ];
      rerender();
    });
    expect(container.querySelector('[data-testid="retry"]')).not.toBeNull();
    const retry = testState.latestMessageListProps?.onRetryClick;

    act(() => {
      testState.ownerVersion += 1;
      rerender();
    });
    expect(container.querySelector('[data-testid="retry"]')).toBeNull();
    act(() => retry?.());
    await flush();

    expect(mockSessionActions.sendPrompt).toHaveBeenCalledTimes(1);
  });

  it('does not let an in-flight workspace-unknown retry suppress a replacement attachment', async () => {
    mockConnection.sessionId = 'session-1';
    mockConnection.workspaceCwd = undefined;
    const retrySend = deferred<void>();
    let retryAdmitted: (() => void) | undefined;
    mockSessionActions.sendPrompt
      .mockResolvedValueOnce(undefined)
      .mockImplementationOnce(
        (
          _text: string,
          options?: {
            onAdmitted?: () => void;
          },
        ) => {
          retryAdmitted = options?.onAdmitted;
          return retrySend.promise;
        },
      );
    const { container, rerender } = renderApp();
    await flush();

    testState.prompt = 'first';
    await clickSubmit(container);
    act(() => {
      testState.blocks = [
        { kind: 'error', source: 'turn_error', id: 'turn-error-1' },
      ];
      rerender();
    });
    act(() => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="retry"]')
        ?.click();
    });
    await vi.waitFor(() => {
      expect(mockSessionActions.sendPrompt).toHaveBeenCalledTimes(2);
    });

    await act(async () => {
      testState.ownerVersion += 1;
      testState.streamingState = 'responding';
      rerender();
      retryAdmitted?.();
      retrySend.resolve();
      await retrySend.promise;
      await Promise.resolve();
    });
    await flush();

    expect(testState.latestMessageListProps?.isResponding).toBe(true);
  });

  it('drops a workspace-unknown retry when its owner changes', async () => {
    const retryApproval = deferred<void>();
    let admissionCount = 0;
    const onSubmitBefore = vi.fn(() => {
      admissionCount += 1;
      return admissionCount === 1 ? Promise.resolve() : retryApproval.promise;
    });
    mockConnection.sessionId = 'session-1';
    mockConnection.workspaceCwd = undefined;
    const { container, rerender } = renderApp({ onSubmitBefore });
    await flush();

    testState.prompt = 'first';
    await clickSubmit(container);
    act(() => {
      testState.blocks = [
        { kind: 'error', source: 'turn_error', id: 'turn-error-1' },
      ];
      rerender({ onSubmitBefore });
    });
    act(() => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="retry"]')
        ?.click();
      mockConnection.loadingTranscript = true;
      rerender({ onSubmitBefore });
    });
    await act(async () => {
      retryApproval.resolve();
      await retryApproval.promise;
    });
    expect(mockSessionActions.sendPrompt).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-testid="retry"]')).toBeNull();
    act(() => {
      mockConnection.sessionId = 'session-1';
      mockConnection.workspaceCwd = '/tmp/project-2';
      testState.blocks = [
        { kind: 'error', source: 'turn_error', id: 'turn-error-1' },
      ];
      testState.ownerVersion += 1;
      mockConnection.loadingTranscript = false;
      rerender({ onSubmitBefore });
    });
    expect(container.querySelector('[data-testid="retry"]')).toBeNull();
    act(() => {
      mockConnection.sessionId = 'session-1';
      mockConnection.workspaceCwd = '/tmp/project';
      testState.blocks = [
        { kind: 'error', source: 'turn_error', id: 'turn-error-1' },
      ];
      testState.ownerVersion += 1;
      rerender({ onSubmitBefore });
    });
    await flush();

    expect(mockSessionActions.sendPrompt).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-testid="retry"]')).toBeNull();
  });

  it('auto-closes an open Settings/Status panel when a tool approval becomes pending', async () => {
    // Regression: the approval overlay lives in the chat footer, which is
    // hidden (display:none) while a panel is shown. If a gated tool call
    // arrives while Settings/Status is open, the panel must step aside so the
    // approval is visible instead of the turn hanging behind it.
    const { container, rerender } = renderApp();
    await flush();

    // Open the Settings panel via the /settings command; the panel host carries
    // data-testid="inline-panel", so its presence tracks the panel.
    testState.prompt = '/settings';
    await clickSubmit(container);
    await flush();
    expect(
      container.querySelector('[data-testid="inline-panel"]'),
    ).not.toBeNull();

    // A gated tool call arrives.
    await act(async () => {
      testState.blocks = [makePendingPermissionBlock()];
      rerender();
      await Promise.resolve();
    });

    expect(container.querySelector('[data-testid="inline-panel"]')).toBeNull();
  });

  it('gives extension install usage and its echo one restorable local identity', async () => {
    const { container } = renderApp();
    await flush();
    testState.prompt = '/extensions install';
    await clickSubmit(container);
    await flush();
    const echo = mockStore.appendLocalUserMessage.mock.calls.find(
      (call) => call[0] === '/extensions install',
    );
    expect(echo).toEqual([
      '/extensions install',
      undefined,
      { localCommandId: expect.stringMatching(/^local-command:/) },
    ]);
    expect(mockStore.dispatch).toHaveBeenCalledWith([
      expect.objectContaining({
        type: 'error',
        promptId: echo![2].localCommandId,
      }),
    ]);
  });

  it('does not open the extensions manager page with /extension manage', async () => {
    const { container } = renderApp();
    await flush();

    testState.prompt = '/extension manage';
    await clickSubmit(container);
    await flush();

    expect(
      container.querySelector('[data-testid="extensions-manager-page"]'),
    ).toBeNull();
  });

  it('opens the extensions manager page with /extensions manage', async () => {
    const { container } = renderApp();
    await flush();

    testState.prompt = '/extensions manage';
    await clickSubmit(container);
    await flush();

    expect(
      container.querySelector('[data-testid="extensions-manager-page"]'),
    ).not.toBeNull();
    const backButton = container.querySelector(
      '[data-testid="extensions-manager-back"]',
    );
    expect(document.activeElement).not.toBe(backButton);
    expect(document.activeElement).toBe(
      container.querySelector('[data-testid="extensions-manager-heading"]'),
    );

    editorFocus.mockClear();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="extensions-manager-back"]',
        )
        ?.click();
      await Promise.resolve();
    });
    expect(
      container.querySelector('[data-testid="extensions-manager-page"]'),
    ).toBeNull();
    expect(editorFocus).toHaveBeenCalled();
  });

  it.each(['/skills', '/skills detail', '/skills details'])(
    'opens the Skill manager page with %s',
    async (command) => {
      const { container } = renderApp();
      await flush();

      testState.prompt = command;
      await clickSubmit(container);
      await flush();

      expect(
        container
          .querySelector('[data-testid="inline-panel"]')
          ?.getAttribute('aria-label'),
      ).toBe('Skills');
      expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
    },
  );

  it.each(['idle', 'responding'] as const)(
    'preserves the original /skills submission when %s',
    async (streamingState) => {
      testState.streamingState = streamingState;
      const { container } = renderApp();
      await flush();
      testState.prompt = '/skills bugfix';
      await clickSubmit(container);
      await flush();
      if (streamingState === 'idle') {
        expect(mockSessionActions.sendPrompt).toHaveBeenCalledWith(
          '/bugfix',
          expect.objectContaining({ submittedPrompt: '/skills bugfix' }),
        );
      } else {
        expect(rawEnqueuePrompt).toHaveBeenCalledWith(
          '/bugfix',
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          '/skills bugfix',
          undefined,
        );
      }
      expect(
        container.querySelector('[data-testid="inline-panel"]'),
      ).toBeNull();
    },
  );

  it('opens plugin management tabs from the sidebar', async () => {
    mockWorkspaceActions.loadMcpStatus.mockResolvedValue({
      initialized: true,
      discoveryState: 'completed',
      servers: [],
    });
    const { container } = renderApp();
    await flush();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="open-plugins"]')
        ?.click();
      await Promise.resolve();
    });
    await flush();

    const panel = container.querySelector('[data-testid="inline-panel"]');
    const extensionsTab =
      panel?.querySelector<HTMLButtonElement>('button[role="tab"]');
    const tabs =
      panel?.querySelectorAll<HTMLButtonElement>('button[role="tab"]');
    expect(panel?.getAttribute('aria-label')).toBe('Plugins');
    expect(Array.from(tabs ?? []).map((tab) => tab.textContent)).toEqual([
      'Extensions',
      'MCP',
      'Skills',
      'Agents',
    ]);
    expect(extensionsTab?.getAttribute('aria-selected')).toBe('true');
    expect(document.activeElement).toBe(extensionsTab);

    await act(async () => {
      tabs?.[2]?.focus();
      tabs?.[2]?.click();
      await Promise.resolve();
    });
    expect(
      panel
        ?.querySelectorAll<HTMLButtonElement>('button[role="tab"]')[2]
        ?.getAttribute('aria-selected'),
    ).toBe('true');
  });

  it('restarts the Plugins manager when the sidebar Plugins entry is clicked again', async () => {
    const { container } = renderApp();
    await flush();
    const clickPlugins = async () => {
      await act(async () => {
        container
          .querySelector<HTMLButtonElement>('[data-testid="open-plugins"]')
          ?.click();
        await Promise.resolve();
      });
      await flush();
    };

    await clickPlugins();
    expect(testState.latestPluginManagerProps?.initialTab).toBe('extensions');
    expect(testState.latestPluginManagerProps?.navigationRequest).toBe(1);

    await clickPlugins();
    expect(testState.latestPluginManagerProps?.initialTab).toBe('extensions');
    expect(testState.latestPluginManagerProps?.navigationRequest).toBe(2);
  });

  it('defers Plugins navigation reset until an unsaved navigation guard confirms', async () => {
    const guarded: Array<() => void> = [];
    const unregister = registerUnsavedNavigationGuard((proceed) => {
      guarded.push(proceed);
    });
    try {
      const { container } = renderApp();
      await flush();
      const clickPlugins = async () => {
        await act(async () => {
          container
            .querySelector<HTMLButtonElement>('[data-testid="open-plugins"]')
            ?.click();
          await Promise.resolve();
        });
        await flush();
      };

      await clickPlugins();
      expect(testState.latestPluginManagerProps).toBeNull();
      expect(guarded).toHaveLength(1);

      await act(async () => {
        continueGuardedNavigation(guarded[0]!);
      });
      await flush();
      expect(testState.latestPluginManagerProps?.initialTab).toBe('extensions');
      expect(testState.latestPluginManagerProps?.navigationRequest).toBe(1);

      await clickPlugins();
      expect(testState.latestPluginManagerProps?.navigationRequest).toBe(1);
      expect(guarded).toHaveLength(2);

      await act(async () => {
        continueGuardedNavigation(guarded[1]!);
      });
      await flush();
      expect(testState.latestPluginManagerProps?.navigationRequest).toBe(2);
    } finally {
      unregister();
    }
  });

  it('keeps sidebar project management available during standalone sessions', async () => {
    const { container, rerender } = renderApp();
    await flush();

    mockConnection.sessionContext = { kind: 'standalone' };
    mockConnection.workspaceCwd = '';
    mockConnection.standaloneSession = {
      sessionId: 'session-1',
      context: { kind: 'standalone' },
    };
    rerender();
    await flush();

    expect(
      container
        .querySelector('[data-testid="sidebar"]')
        ?.getAttribute('data-project-features-enabled'),
    ).toBe('true');
    const sidebar = container.querySelector('[data-testid="sidebar"]');
    expect(sidebar?.getAttribute('data-can-open-sessions-overview')).toBe(
      'true',
    );
    expect(sidebar?.getAttribute('data-can-open-split-view')).toBe('true');
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="open-plugins"]')
        ?.click();
      await Promise.resolve();
    });
    await flush();

    expect(
      container
        .querySelector('[data-testid="inline-panel"]')
        ?.getAttribute('aria-label'),
    ).toBe('Plugins');

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="open-sessions-overview"]',
        )
        ?.click();
      await Promise.resolve();
    });
    expect(
      container
        .querySelector('[data-testid="inline-panel"]')
        ?.getAttribute('aria-label'),
    ).toBe('Session Overview');

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="open-split-view"]')
        ?.click();
      await Promise.resolve();
    });
    expect(
      container.querySelector('[data-testid="split-view-page"]'),
    ).not.toBeNull();
  });

  it('clears a draft workspace target when opening a standalone session', async () => {
    mockConnection.sessionId = undefined;
    mockConnection.sessionContext = { kind: 'workspace', cwd: '/tmp/project' };
    mockWorkspace.capabilities = {
      workspaces: [
        {
          id: 'primary',
          cwd: '/tmp/project',
          primary: true,
          trusted: true,
        },
        {
          id: 'secondary',
          cwd: '/work/secondary',
          primary: false,
          trusted: true,
        },
      ],
    } as typeof mockWorkspace.capabilities;
    const { container } = renderApp();
    await flush();
    await act(async () => {
      testState.latestChatEditorProps?.onSelectWorkspace?.('/work/secondary');
      await Promise.resolve();
    });
    expect(testState.latestChatEditorProps?.selectedWorkspaceCwd).toBe(
      '/work/secondary',
    );

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="load-standalone-session"]',
        )
        ?.click();
      await Promise.resolve();
    });

    expect(mockSessionActions.loadSession).toHaveBeenCalledWith(
      'standalone-session-2',
      {
        workspaceCwd: undefined,
        sessionContext: { kind: 'standalone' },
      },
    );
    expect(
      testState.latestChatEditorProps?.selectedWorkspaceCwd,
    ).toBeUndefined();
  });

  it('restores a draft workspace target when standalone loading fails', async () => {
    mockConnection.sessionId = undefined;
    mockConnection.sessionContext = { kind: 'workspace', cwd: '/tmp/project' };
    mockWorkspace.capabilities = {
      workspaces: [
        {
          id: 'primary',
          cwd: '/tmp/project',
          primary: true,
          trusted: true,
        },
        {
          id: 'secondary',
          cwd: '/work/secondary',
          primary: false,
          trusted: true,
        },
      ],
    } as typeof mockWorkspace.capabilities;
    mockSessionActions.loadSession.mockRejectedValueOnce(new Error('boom'));
    const { container } = renderApp();
    await flush();
    act(() => {
      testState.latestChatEditorProps?.onSelectWorkspace?.('/work/secondary');
    });

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="load-standalone-session"]',
        )
        ?.click();
      await Promise.resolve();
    });

    expect(testState.latestChatEditorProps?.selectedWorkspaceCwd).toBe(
      '/work/secondary',
    );
  });

  it('restores composer interaction after closing Plugins on the MCP tab', async () => {
    mockMcp.reload.mockResolvedValue({
      v: 1,
      workspaceCwd: '/workspace',
      initialized: true,
      runtimeEpoch: 1,
      source: 'live',
      discoveryState: 'completed',
      servers: [],
    });
    const { container } = renderApp();
    await flush();
    expect(testState.latestChatEditorProps?.dialogOpen).toBe(false);

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="open-plugins"]')
        ?.click();
      await Promise.resolve();
    });
    await flush();
    const panel = container.querySelector('[data-testid="inline-panel"]');
    const tabs =
      panel?.querySelectorAll<HTMLButtonElement>('button[role="tab"]');
    expect(Array.from(tabs ?? []).map((tab) => tab.textContent)).toEqual([
      'Extensions',
      'MCP',
      'Skills',
      'Agents',
    ]);
    const mcpTab = Array.from(tabs ?? []).find(
      (tab) => tab.textContent === 'MCP',
    );
    await act(async () => {
      mcpTab?.focus();
      mcpTab?.click();
      await Promise.resolve();
    });
    await flush();
    expect(mockMcp.reload).toHaveBeenCalled();
    expect(testState.latestChatEditorProps?.dialogOpen).toBe(true);

    const mcpPanel = container.querySelector('[data-testid="inline-panel"]');
    await act(async () => {
      mcpPanel?.dispatchEvent(
        new KeyboardEvent('keydown', {
          bubbles: true,
          cancelable: true,
          key: 'Escape',
        }),
      );
      await Promise.resolve();
    });
    await flush();

    expect(container.querySelector('[data-testid="inline-panel"]')).toBeNull();
    expect(testState.latestChatEditorProps?.dialogOpen).toBe(false);
  });

  it('ensures the MCP runtime when the manager is refreshed', async () => {
    mockMcp.reload.mockResolvedValue({
      v: 1,
      workspaceCwd: '/workspace',
      initialized: true,
      runtimeEpoch: 1,
      source: 'live',
      discoveryState: 'completed',
      servers: [],
    });
    const { container } = renderApp();
    await flush();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="open-plugins"]')
        ?.click();
      await Promise.resolve();
    });
    await flush();
    const panel = container.querySelector('[data-testid="inline-panel"]');
    const mcpTab =
      panel?.querySelectorAll<HTMLButtonElement>('button[role="tab"]')[1];
    await act(async () => {
      mcpTab?.dispatchEvent(
        new MouseEvent('mousedown', { bubbles: true, button: 0 }),
      );
      mcpTab?.click();
      await Promise.resolve();
    });
    await vi.waitFor(() => expect(mockMcp.reload).toHaveBeenCalled());
    mockMcp.ensureRuntime.mockClear();

    const refresh = Array.from(
      panel?.querySelectorAll<HTMLButtonElement>('button') ?? [],
    ).find((button) => button.textContent === 'Refresh');
    await act(async () => refresh?.click());

    await vi.waitFor(() => {
      expect(mockMcp.ensureRuntime).toHaveBeenCalledOnce();
    });
  });

  it('opens Channel management from the sidebar with the host setup types', async () => {
    const { container } = renderApp({
      channelSetupTypes: ['dingtalk-webhook'],
    });
    await flush();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="open-channels"]')
        ?.click();
      await Promise.resolve();
    });
    await flush();

    const panel = container.querySelector('[data-testid="inline-panel"]');
    expect(panel?.getAttribute('aria-label')).toBe('Settings');
    const hubBefore = panel?.querySelector('[data-testid="channels-hub-page"]');
    expect(hubBefore).not.toBeNull();
    expect(
      panel?.querySelector('[data-testid="channels-manager-page"]'),
    ).not.toBeNull();
    expect(testState.latestChannelsManagerProps).toMatchObject({
      channelSetupTypes: ['dingtalk-webhook'],
      embedded: true,
    });

    const logsTab = panel?.querySelector<HTMLButtonElement>(
      '[role="tab"][id*="logs"], [role="tab"]:nth-of-type(2)',
    );
    expect(logsTab?.textContent).toBe('Activity logs');
    await act(async () => {
      logsTab!.dispatchEvent(
        new MouseEvent('mousedown', { bubbles: true, button: 0 }),
      );
      logsTab!.click();
      await Promise.resolve();
    });
    await flush();

    // Switching between Configuration and Activity logs keeps ChannelsHubPage
    // mounted (shared workspace and channel-filter state survive the URL change).
    const hubAfter = panel?.querySelector('[data-testid="channels-hub-page"]');
    expect(hubAfter).toBe(hubBefore);
    expect(hubAfter?.isConnected).toBe(true);
    expect(
      panel?.querySelector('[data-testid="channel-events-page"]'),
    ).not.toBeNull();
    expect(panel?.getAttribute('aria-label')).toBe('Activity logs');
  });

  it('shadow-isolates the unified plugin manager body when plugins is enabled', async () => {
    const { container } = renderApp({
      shadowDom: {
        plugins: true,
        portals: false,
        styles: '.plugin-shadow-content { color: rebeccapurple; }',
      },
    });
    await flush();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="open-plugins"]')
        ?.click();
      await Promise.resolve();
    });
    await flush();

    const panel = container.querySelector('[data-testid="inline-panel"]');
    const host = panel?.querySelector<HTMLElement>(
      '[data-web-shell-shadow-host="plugins"]',
    );
    const extensionsTab =
      host?.shadowRoot?.querySelector<HTMLButtonElement>('button[role="tab"]');
    expect(host?.shadowRoot).not.toBeNull();
    expect(host?.shadowRoot?.firstElementChild?.tagName).toBe('STYLE');
    expect(panel?.querySelector('button[role="tab"]')).toBeNull();
    expect(extensionsTab?.textContent).toBe('Extensions');
    expect(host?.shadowRoot?.activeElement).toBe(extensionsTab);
    expect(
      document.querySelector('[data-web-shell-portal-root]'),
    ).not.toBeNull();
  });

  it.each([
    ['/extensions manage', 'Manage Extensions'],
    ['/mcp', 'MCP Servers'],
    ['/skills details', 'Skills'],
  ])(
    'shadow-isolates the %s compatibility page when plugins is enabled',
    async (command, panelLabel) => {
      mockWorkspaceActions.loadMcpStatus.mockResolvedValue({
        initialized: true,
        discoveryState: 'completed',
        servers: [],
      });
      const { container } = renderApp({
        shadowDom: {
          plugins: true,
          portals: false,
        },
      });
      await flush();

      testState.prompt = command;
      await clickSubmit(container);
      await flush();

      const panel = container.querySelector('[data-testid="inline-panel"]');
      const host = panel?.querySelector<HTMLElement>(
        '[data-web-shell-shadow-host="plugins"]',
      );
      expect(panel?.getAttribute('aria-label')).toBe(panelLabel);
      expect(host?.shadowRoot).not.toBeNull();
      expect(
        host?.shadowRoot?.querySelector(
          '[data-web-shell-shadow-root="plugins"]',
        ),
      ).not.toBeNull();
      expect(panel?.querySelector('button')).toBeNull();
    },
  );

  it('uses one shadow root for all portals without moving plugin content', async () => {
    const { container } = renderApp({
      shadowDom: {
        plugins: false,
        portals: true,
        styles: '.consumer-shadow-content { color: rebeccapurple; }',
      },
      style: {
        '--web-shell-portal-root-z-index': '2345',
      } as CSSProperties,
    });
    await flush();

    const portalHost = document.querySelector<HTMLElement>(
      '[data-web-shell-shadow-host="portals"]',
    );
    const portalRoot = portalHost?.shadowRoot?.querySelector(
      '[data-web-shell-portal-root]',
    );
    expect(portalRoot).not.toBeNull();
    expect(portalHost?.style.zIndex).toBe(
      'var(--web-shell-portal-root-z-index, 1000)',
    );
    expect(portalHost?.style.getPropertyPriority('z-index')).toBe('important');
    expect(
      portalHost?.style.getPropertyValue('--web-shell-portal-root-z-index'),
    ).toBe('2345');
    expect(portalHost?.shadowRoot?.firstElementChild?.tagName).toBe('STYLE');
    expect(portalHost?.shadowRoot?.lastElementChild).toBe(portalRoot);
    expect(document.querySelector('[data-web-shell-portal-root]')).toBeNull();
    expect(
      Array.from(portalHost?.shadowRoot?.querySelectorAll('style') ?? []).some(
        (style) => style.textContent?.includes('.consumer-shadow-content'),
      ),
    ).toBe(true);

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="open-plugins"]')
        ?.click();
      await Promise.resolve();
    });
    await flush();

    const panel = container.querySelector('[data-testid="inline-panel"]');
    expect(panel?.querySelector('button[role="tab"]')).not.toBeNull();
    expect(
      panel?.querySelector('[data-web-shell-shadow-host="plugins"]'),
    ).toBeNull();
  });

  it('only shows server startup progress during MCP discovery', async () => {
    mockWorkspaceActions.loadMcpStatus.mockResolvedValue({
      initialized: true,
      discoveryState: 'starting',
      servers: [
        {
          name: 'filesystem',
          source: 'project',
          configOrigin: 'workspace_settings',
          disabled: false,
          mcpStatus: 'connecting',
        },
      ],
    });
    const { container } = renderApp();
    await flush();

    testState.prompt = '/mcp';
    await clickSubmit(container);
    await flush();

    expect(container.textContent).toContain(
      'MCP servers are starting up (1 initializing)',
    );
    expect(container.textContent).not.toContain('Loading MCP tools...');
    expect(
      container.querySelector('[role="button"][aria-label="filesystem"]'),
    ).toHaveProperty('tabIndex', 0);
  });

  it('prioritizes MCP approval and authentication labels over connection labels', async () => {
    const servers: DaemonWorkspaceMcpServerStatus[] = [
      {
        name: 'disabled-server',
        configOrigin: 'workspace_settings',
        disabled: true,
        approvalState: 'pending',
        requiresAuth: true,
        mcpStatus: 'connected',
      },
      {
        name: 'approval',
        configOrigin: 'workspace_settings',
        disabled: false,
        approvalState: 'pending',
        requiresAuth: true,
        mcpStatus: 'connected',
      },
      {
        name: 'authenticating',
        configOrigin: 'workspace_settings',
        disabled: false,
        authenticationState: 'pending',
        mcpStatus: 'connected',
      },
      {
        name: 'auth-failed',
        configOrigin: 'workspace_settings',
        disabled: false,
        authenticationState: 'failed',
        mcpStatus: 'connected',
      },
      {
        name: 'needs-auth',
        configOrigin: 'workspace_settings',
        disabled: false,
        requiresAuth: true,
        mcpStatus: 'connecting',
      },
      {
        name: 'connected-server',
        configOrigin: 'workspace_settings',
        disabled: false,
        authenticationState: 'succeeded',
        requiresAuth: true,
        mcpStatus: 'connected',
      },
    ];
    mockWorkspaceActions.loadMcpStatus.mockResolvedValue({
      initialized: true,
      discoveryState: 'completed',
      workspaceCwd: '/workspace',
      source: 'live',
      runtimeEpoch: 1,
      servers,
    });
    const { container } = renderApp();
    await flush();

    testState.prompt = '/mcp';
    await clickSubmit(container);
    await flush();

    const labelFor = (name: string) =>
      container.querySelector(`[aria-label="${name}"]`)?.textContent;
    expect(labelFor('disabled-server')).toContain('disabled');
    expect(labelFor('approval')).toContain('Needs approval');
    expect(labelFor('authenticating')).toContain('Authenticating');
    expect(labelFor('auth-failed')).toContain('Authentication failed');
    expect(labelFor('needs-auth')).toContain('Needs authentication');
    expect(labelFor('connected-server')).toContain('connected');

    const messageContainer = document.createElement('div');
    document.body.appendChild(messageContainer);
    const root = createRoot(messageContainer);
    mounted.push({ root, container: messageContainer });
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <McpStatusMessage
            message={{
              status: {
                v: 1,
                initialized: true,
                discoveryState: 'completed',
                workspaceCwd: '/workspace',
                servers,
              },
              toolsByServer: {},
              showDescriptions: false,
              showSchema: false,
              showTips: false,
            }}
          />
        </I18nProvider>,
      );
    });
    expect(messageContainer.textContent).toContain('Needs approval');
    expect(messageContainer.textContent).toContain('Authenticating');
    expect(messageContainer.textContent).toContain('Authentication failed');
    expect(messageContainer.textContent).toContain('Needs authentication');
  });

  it('shows server operations without duplicating tools and resources tabs', async () => {
    mockMcp.reload.mockResolvedValue({
      initialized: true,
      discoveryState: 'completed',
      workspaceCwd: '/workspace',
      source: 'live',
      runtimeEpoch: 1,
      servers: [
        {
          name: 'filesystem',
          source: 'project',
          configOrigin: 'workspace_settings',
          disabled: false,
          mcpStatus: 'disconnected',
          resourceCount: 1,
          removable: true,
        },
      ],
    });
    mockMcp.loadTools.mockResolvedValue({
      serverName: 'filesystem',
      tools: [{ name: 'read_file', description: 'Read a file' }],
    });
    mockMcp.loadResources.mockResolvedValue({
      serverName: 'filesystem',
      resources: [{ uri: 'file:///README.md', name: 'README' }],
    });
    const { container } = renderApp();
    await flush();

    testState.prompt = '/mcp';
    await clickSubmit(container);
    await flush();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[aria-label="filesystem"]')
        ?.click();
      await Promise.resolve();
    });
    await flush();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="mcp-server-actions"]')
        ?.dispatchEvent(
          new MouseEvent('pointerdown', {
            bubbles: true,
            cancelable: true,
            button: 0,
          }),
        );
      await Promise.resolve();
    });

    expect(document.body.textContent).not.toContain('View tools');
    expect(document.body.textContent).not.toContain('View resources');
    expect(document.body.textContent).toContain('Reconnect');
    expect(document.body.textContent).not.toContain('Authenticate');
    expect(document.body.textContent).toContain('Disable');
    expect(document.body.textContent).toContain('Delete');

    await act(async () => {
      document
        .querySelector<HTMLElement>(
          '[data-testid="mcp-server-action-reconnect"]',
        )
        ?.click();
      await Promise.resolve();
    });
    await flush();
    expect(mockMcp.restartServer).toHaveBeenCalledWith('filesystem');
  });

  it('observes MCP config reconciliation and reports a timeout', async () => {
    const server = {
      name: 'filesystem',
      source: 'project' as const,
      configOrigin: 'workspace_settings' as const,
      disabled: false,
      mcpStatus: 'connected' as const,
      resourceCount: 0,
    };
    mockMcp.reload.mockResolvedValue({
      initialized: true,
      discoveryState: 'completed',
      workspaceCwd: '/workspace',
      source: 'live',
      runtimeEpoch: 1,
      servers: [server],
    });
    mockMcp.loadTools.mockResolvedValue({
      serverName: 'filesystem',
      runtimeEpoch: 1,
      tools: [],
    });
    mockMcp.setConfigServerEnabled.mockResolvedValue({
      changed: true,
      activation: 'reconciling',
    });
    const { container } = renderApp();
    await flush();

    testState.prompt = '/mcp';
    await clickSubmit(container);
    await flush();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[aria-label="filesystem"]')
        ?.click();
      await Promise.resolve();
    });
    await flush();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="mcp-server-actions"]')
        ?.dispatchEvent(
          new MouseEvent('pointerdown', {
            bubbles: true,
            cancelable: true,
            button: 0,
          }),
        );
      await Promise.resolve();
    });

    mockMcp.reload.mockClear();
    mockMcp.reload.mockResolvedValue({
      initialized: true,
      discoveryState: 'completed',
      workspaceCwd: '/workspace',
      source: 'live',
      runtimeEpoch: 1,
      servers: [{ ...server, disabled: true }],
    });
    await act(async () => {
      document
        .querySelector<HTMLElement>('[data-testid="mcp-server-action-disable"]')
        ?.click();
      await Promise.resolve();
    });
    await vi.waitFor(() => {
      expect(mockMcp.setConfigServerEnabled).toHaveBeenCalledWith(
        'filesystem',
        'workspace',
        false,
      );
    });

    expect(mockMcp.reloadConfig).not.toHaveBeenCalled();
    expect(mockMcp.reload).toHaveBeenCalled();
    vi.useFakeTimers();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="mcp-server-actions"]')
        ?.dispatchEvent(
          new MouseEvent('pointerdown', {
            bubbles: true,
            cancelable: true,
            button: 0,
          }),
        );
      await Promise.resolve();
    });

    mockMcp.runtimeStatus.mockResolvedValue({
      runtimeLive: true,
      runtimeEpoch: 1,
      capabilities: {
        mcp: { state: 'starting', revision: 1, runtimeEpoch: 1 },
      },
    });
    await act(async () => {
      document
        .querySelector<HTMLElement>('[data-testid="mcp-server-action-enable"]')
        ?.click();
      await Promise.resolve();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(81 * 1_500);
    });
    await flush();

    expect(container.textContent).toContain(
      'Configuration was saved, but the current session was not updated.',
    );
    expect(container.textContent).not.toContain('Enable complete.');
  });

  it('waits for the current MCP runtime before refreshing a status message', async () => {
    vi.useFakeTimers();
    mockMcp.manageServer.mockResolvedValue({
      serverName: 'filesystem',
      action: 'enable',
      ok: true,
    });
    mockMcp.runtimeStatus
      .mockResolvedValueOnce({
        runtimeLive: true,
        runtimeEpoch: 2,
        capabilities: {
          mcp: { state: 'starting', revision: 1, runtimeEpoch: 2 },
        },
      })
      .mockResolvedValue({
        runtimeLive: true,
        runtimeEpoch: 2,
        capabilities: {
          mcp: { state: 'ready', revision: 1, runtimeEpoch: 2 },
        },
      });
    mockMcp.reload.mockResolvedValue({
      initialized: true,
      discoveryState: 'completed',
      workspaceCwd: '/workspace',
      source: 'live',
      runtimeEpoch: 2,
      servers: [
        {
          name: 'filesystem',
          disabled: false,
          mcpStatus: 'connected',
        },
      ],
    });
    mockMcp.loadTools.mockResolvedValue({
      serverName: 'filesystem',
      runtimeEpoch: 2,
      tools: [],
    });
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <McpStatusMessage
            message={{
              status: {
                v: 1,
                workspaceCwd: '/workspace',
                initialized: true,
                discoveryState: 'completed',
                servers: [
                  {
                    name: 'filesystem',
                    disabled: true,
                    mcpStatus: 'disconnected',
                  },
                ],
              },
              toolsByServer: {},
              showDescriptions: false,
              showSchema: false,
              showTips: false,
            }}
          />
        </I18nProvider>,
      );
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
      await Promise.resolve();
    });

    expect(mockMcp.manageServer).toHaveBeenCalledWith('filesystem', 'enable');
    expect(mockMcp.ensureRuntime).toHaveBeenCalledOnce();
    expect(mockMcp.runtimeStatus).toHaveBeenCalledOnce();
    expect(mockMcp.reload).not.toHaveBeenCalled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_500);
    });
    await flush();

    expect(mockMcp.runtimeStatus).toHaveBeenCalledTimes(2);
    expect(mockMcp.reload).toHaveBeenCalledOnce();
    expect(container.textContent).toContain('Enable complete.');
  });

  it('polls workspace MCP status until browser authentication completes', async () => {
    vi.useFakeTimers();
    const disconnectedServer = {
      name: 'yuque',
      source: 'project' as const,
      configOrigin: 'workspace_settings' as const,
      disabled: false,
      mcpStatus: 'disconnected' as const,
      requiresAuth: true,
      resourceCount: 0,
    };
    mockWorkspaceActions.loadMcpStatus.mockResolvedValue({
      initialized: true,
      discoveryState: 'completed',
      workspaceCwd: '/workspace',
      runtimeEpoch: 1,
      source: 'live',
      servers: [disconnectedServer],
    });
    mockMcp.loadTools.mockResolvedValue({ serverName: 'yuque', tools: [] });
    mockMcp.manageServer.mockResolvedValue({
      serverName: 'yuque',
      action: 'authenticate',
      ok: true,
      pending: true,
      messages: ['Open the browser to authenticate.'],
      authUrl: 'https://example.com/oauth',
    });
    mockMcp.reload
      .mockResolvedValueOnce({
        initialized: true,
        discoveryState: 'completed',
        workspaceCwd: '/workspace',
        runtimeEpoch: 1,
        source: 'live',
        servers: [
          { ...disconnectedServer, authenticationState: 'pending' as const },
        ],
      })
      .mockResolvedValueOnce({
        initialized: true,
        discoveryState: 'completed',
        workspaceCwd: '/workspace',
        runtimeEpoch: 1,
        source: 'live',
        servers: [
          {
            ...disconnectedServer,
            mcpStatus: 'connected' as const,
            hasOAuthTokens: true,
            authenticationState: 'succeeded' as const,
          },
        ],
      });
    const { container } = renderApp();
    await flush();

    testState.prompt = '/mcp';
    await clickSubmit(container);
    await flush();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[aria-label="yuque"]')
        ?.click();
      await Promise.resolve();
    });
    await flush();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="mcp-server-actions"]')
        ?.dispatchEvent(
          new MouseEvent('pointerdown', {
            bubbles: true,
            cancelable: true,
            button: 0,
          }),
        );
      await Promise.resolve();
    });
    await act(async () => {
      document
        .querySelector<HTMLElement>(
          '[data-testid="mcp-server-action-authenticate"]',
        )
        ?.click();
      await Promise.resolve();
    });

    expect(container.textContent).toContain(
      'Open the browser to authenticate.',
    );
    expect(mockMcp.reload).not.toHaveBeenCalled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_500);
    });
    expect(mockMcp.reload).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain('Authenticating');

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_500);
    });
    await flush();
    expect(mockMcp.reload).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain('Authenticate complete.');
  });

  it('does not show MCP discovery progress', async () => {
    mockWorkspaceActions.loadMcpStatus.mockResolvedValue({
      initialized: true,
      discoveryState: 'starting',
      servers: [],
    });
    const { container } = renderApp();
    await flush();

    testState.prompt = '/mcp';
    await clickSubmit(container);
    await flush();

    expect(container.querySelector('[role="status"]')).not.toBeNull();
    expect(container.textContent).toContain('Loading MCP status...');
    expect(
      container.querySelector('input[placeholder="Search MCP…"]'),
    ).not.toBeNull();
    expect(container.textContent).not.toContain('Initializing MCP servers');
    expect(container.textContent).not.toContain(
      'The first startup can take longer',
    );
    expect(container.textContent).not.toContain('Loading MCP tools...');
  });

  it('does not initialize MCP discovery when it is already complete', async () => {
    mockWorkspaceActions.loadMcpStatus.mockResolvedValue({
      initialized: true,
      discoveryState: 'completed',
      source: 'live',
      runtimeEpoch: 1,
      servers: [],
    });
    const { container } = renderApp();
    await flush();

    testState.prompt = '/mcp';
    await clickSubmit(container);
    await flush();

    expect(mockMcp.ensureRuntime).not.toHaveBeenCalled();
    expect(mockMcp.runtimeStatus).toHaveBeenCalledOnce();
    expect(mockMcp.initialize).not.toHaveBeenCalled();
    expect(mockMcp.reloadConfig).not.toHaveBeenCalled();
    expect(container.textContent).not.toContain('MCP tools are ready.');
    expect(container.textContent).not.toContain('Loading MCP tools...');
  });

  it('does not show MCP discovery progress before or after completion', async () => {
    vi.useFakeTimers();
    mockWorkspaceActions.loadMcpStatus.mockResolvedValue({
      initialized: true,
      discoveryState: 'starting',
      servers: [],
    });
    mockMcp.reload.mockResolvedValue({
      initialized: true,
      discoveryState: 'completed',
      runtimeEpoch: 1,
      source: 'live',
      servers: [],
    });
    const { container } = renderApp();
    await flush();

    testState.prompt = '/mcp';
    await clickSubmit(container);
    await flush();
    expect(mockMcp.reload).toHaveBeenCalledTimes(1);
    expect(container.textContent).not.toContain('Loading MCP tools...');

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_500);
    });
    await flush();

    expect(mockMcp.reload).toHaveBeenCalledTimes(1);
    expect(container.textContent).not.toContain('Loading MCP tools...');
    expect(container.textContent).not.toContain('MCP tools are ready.');
  });
});
