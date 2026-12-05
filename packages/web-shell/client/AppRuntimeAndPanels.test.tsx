// @vitest-environment jsdom
import type { App } from './test/app-fixture';
import {
  mockConnection,
  mockPaneSessionActions,
  mockSessionActions,
  paneContextFixture,
  mockWorkspace,
  mockWorkspaceActions,
  mockMcp,
  mockStore,
  mockFollowup,
  testState,
  editorClear,
  editorCommit,
  editorFocus,
  sessionCatalogController,
  overloadPauseStub,
  I18nProvider,
  SessionSearchDialog,
  mounted,
  renderApp,
  flush,
  clickSubmit,
  deferred,
  makePendingPermissionBlock,
} from './test/app-fixture';
import { describe, expect, it, vi } from 'vitest';
import { act, createRef } from 'react';
import { createRoot } from 'react-dom/client';

import {
  DaemonHttpError,
  type DaemonSessionSummary,
  type DaemonSessionStatsStatus,
} from '@qwen-code/sdk/daemon';
import type { WebShellApi } from './App';

import { loadSplitSessions, saveSplitSessions } from './utils/splitUrl';

describe('App session callbacks', () => {
  it('waits for a live MCP catalog from the current runtime epoch', async () => {
    vi.useFakeTimers();
    mockWorkspaceActions.loadMcpStatus.mockResolvedValue({
      initialized: true,
      discoveryState: 'starting',
      servers: [],
    });
    mockMcp.reload
      .mockResolvedValueOnce({
        initialized: true,
        discoveryState: 'completed',
        runtimeEpoch: 0,
        source: 'cache',
        servers: [{ name: 'stale' }],
      })
      .mockResolvedValueOnce({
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
    expect(container.textContent).not.toContain('stale');
    expect(container.querySelector('[role="status"]')).not.toBeNull();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_500);
    });
    await flush();

    expect(mockMcp.reload).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[role="status"]')).toBeNull();
  });

  it('auto-closes an open panel when an AskUserQuestion approval becomes pending', async () => {
    // The auto-close effect gates on pendingToolApproval || pendingAskUserApproval;
    // this covers the second branch (ask_user_question resolves to
    // pendingAskUserApproval), whose overlay is also hidden behind the panel.
    const { container, rerender } = renderApp();
    await flush();

    testState.prompt = '/settings';
    await clickSubmit(container);
    await flush();
    expect(
      container.querySelector('[data-testid="inline-panel"]'),
    ).not.toBeNull();

    await act(async () => {
      testState.blocks = [
        makePendingPermissionBlock({ toolName: 'ask_user_question' }),
      ];
      rerender();
      await Promise.resolve();
    });

    expect(container.querySelector('[data-testid="inline-panel"]')).toBeNull();
  });

  it('opens the Daemon Status panel and auto-closes it on a pending approval', async () => {
    // Covers the activePanel === 'status' branch (DaemonStatusDialog); the other
    // panel tests all open via /settings, so this guards the 'status' literal and
    // confirms the auto-close is panel-type-agnostic.
    const { container, rerender } = renderApp();
    await flush();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="open-daemon-status"]')
        ?.click();
      await Promise.resolve();
    });
    expect(
      container.querySelector('[data-testid="inline-panel"]'),
    ).not.toBeNull();

    await act(async () => {
      testState.blocks = [makePendingPermissionBlock()];
      rerender();
      await Promise.resolve();
    });
    expect(container.querySelector('[data-testid="inline-panel"]')).toBeNull();
  });

  it('opens the Session Overview panel from the sidebar', async () => {
    const { container } = renderApp();
    await flush();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="open-sessions-overview"]',
        )
        ?.click();
      await Promise.resolve();
    });
    const panel = container.querySelector('[data-testid="inline-panel"]');
    expect(panel).not.toBeNull();
    // The panelHost aria-label distinguishes which panel is up.
    expect(panel?.getAttribute('aria-label')).toBe('Session Overview');
  });

  it('clears the current session without closing the Session Overview', async () => {
    const onSessionIdChange = vi.fn();
    const { container } = renderApp({ onSessionIdChange });
    await flush();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="open-sessions-overview"]',
        )
        ?.click();
      await Promise.resolve();
    });
    await act(async () => {
      await testState.latestSessionOverviewProps?.onCurrentSessionRemoved?.({
        sessionId: 'session-1',
        workspaceCwd: '/tmp/project',
      });
    });

    expect(mockSessionActions.clearSession).toHaveBeenCalledOnce();
    expect(onSessionIdChange).toHaveBeenCalledWith(undefined);
    expect(
      container.querySelector('[data-testid="inline-panel"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="session-overview-panel"]'),
    ).not.toBeNull();
    expect(testState.latestSessionOverviewProps?.manageLiveState).toBe(false);
  });

  it('clears a removed current session without allocating during overload', async () => {
    overloadPauseStub.paused = true;
    const onSessionIdChange = vi.fn();
    const { container } = renderApp({ onSessionIdChange });
    await flush();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="open-sessions-overview"]',
        )
        ?.click();
      await Promise.resolve();
    });
    await act(async () => {
      await testState.latestSessionOverviewProps?.onCurrentSessionRemoved?.({
        sessionId: 'session-1',
        workspaceCwd: '/tmp/project',
      });
    });

    expect(mockSessionActions.clearSession).toHaveBeenCalledOnce();
    expect(mockSessionActions.createSession).not.toHaveBeenCalled();
    expect(onSessionIdChange).toHaveBeenCalledWith(undefined);
    expect(
      container.querySelector('[data-testid="session-overview-panel"]'),
    ).not.toBeNull();
  });

  it('clears a removed standalone session during pause without a workspace cwd', async () => {
    overloadPauseStub.paused = true;
    mockConnection.sessionId = 'standalone-old';
    mockConnection.sessionContext = { kind: 'standalone' };
    mockConnection.workspaceCwd = '';
    mockWorkspace.capabilities = {
      features: ['standalone_sessions_v1'],
      workspaces: [
        {
          id: 'primary',
          cwd: '/tmp/project',
          primary: true,
          trusted: true,
        },
      ],
    } as typeof mockWorkspace.capabilities;
    const onSessionIdChange = vi.fn();
    const { container } = renderApp({ onSessionIdChange });
    await flush();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="open-sessions-overview"]',
        )
        ?.click();
      await Promise.resolve();
    });
    expect(testState.latestSessionOverviewProps).not.toBeNull();
    await act(async () => {
      await testState.latestSessionOverviewProps?.onCurrentSessionRemoved?.({
        sessionId: 'standalone-old',
        workspaceCwd: '',
      });
    });

    expect(mockSessionActions.clearSession).toHaveBeenCalledOnce();
    expect(mockSessionActions.createSession).not.toHaveBeenCalled();
    expect(onSessionIdChange).toHaveBeenCalledWith(undefined);
  });

  it('clears a legacy current session without a connection workspace cwd', async () => {
    mockConnection.workspaceCwd = '';
    mockWorkspace.capabilities = {
      workspaces: [{ id: 'primary', cwd: '/tmp/project', primary: true }],
    };
    const onSessionIdChange = vi.fn();
    const { container } = renderApp({ onSessionIdChange });
    await flush();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="open-sessions-overview"]',
        )
        ?.click();
      await Promise.resolve();
    });
    await act(async () => {
      await testState.latestSessionOverviewProps?.onCurrentSessionRemoved?.({
        sessionId: 'session-1',
        workspaceCwd: '/tmp/project',
      });
    });

    expect(mockSessionActions.clearSession).toHaveBeenCalledOnce();
    expect(onSessionIdChange).toHaveBeenCalledWith(undefined);
  });

  it.each([false, true])(
    'requires the attached standalone session to detach before sidebar deletion (overload paused: %s)',
    async (paused) => {
      overloadPauseStub.paused = paused;
      mockConnection.sessionContext = { kind: 'standalone' };
      mockConnection.workspaceCwd = '';
      mockConnection.capabilities.features = ['standalone_sessions_v1'];
      mockWorkspace.capabilities = {
        features: ['standalone_sessions_v1'],
        workspaces: [],
      } as typeof mockWorkspace.capabilities;
      const onToast = vi.fn();
      renderApp({ onToast });
      await flush();

      const leave = testState.latestLeaveCurrentStandaloneForDelete;
      expect(leave).toBeTypeOf('function');
      mockConnection.loadingTranscript = true;
      expect(await leave?.('another-session')).toBe(false);
      mockConnection.loadingTranscript = false;
      expect(mockSessionActions.clearSession).not.toHaveBeenCalled();
      expect(onToast).toHaveBeenCalledWith(
        'warning',
        expect.stringContaining('Deletion was cancelled'),
      );

      let left = false;
      await act(async () => {
        left = (await leave?.('session-1')) ?? false;
      });
      expect(left).toBe(true);
      expect(mockSessionActions.clearSession).toHaveBeenCalledWith({
        requireDetachSessionId: 'session-1',
      });
      expect(mockSessionActions.createSession).not.toHaveBeenCalled();
    },
  );

  it('stops sidebar deletion when the required standalone detach fails', async () => {
    mockConnection.sessionContext = { kind: 'standalone' };
    mockConnection.workspaceCwd = '';
    mockConnection.capabilities.features = ['standalone_sessions_v1'];
    mockWorkspace.capabilities = {
      features: ['standalone_sessions_v1'],
      workspaces: [],
    } as typeof mockWorkspace.capabilities;
    mockSessionActions.clearSession.mockRejectedValueOnce(
      new Error('detach failed'),
    );
    const onToast = vi.fn();
    renderApp({ onToast });
    await flush();

    let left = true;
    await act(async () => {
      left =
        (await testState.latestLeaveCurrentStandaloneForDelete?.(
          'session-1',
        )) ?? true;
    });
    expect(left).toBe(false);
    expect(onToast).toHaveBeenCalledWith(
      'error',
      expect.stringContaining('Nothing was deleted'),
    );
  });

  it('does not leave a standalone chat that became active after its list loaded', async () => {
    mockConnection.sessionContext = { kind: 'standalone' };
    mockConnection.workspaceCwd = '';
    mockConnection.capabilities.features = ['standalone_sessions_v1'];
    mockWorkspace.capabilities = {
      features: ['standalone_sessions_v1'],
      workspaces: [],
    } as typeof mockWorkspace.capabilities;
    const onToast = vi.fn();
    const { container, rerender } = renderApp({ onToast });
    await flush();
    expect(
      container
        .querySelector('[data-testid="sidebar"]')
        ?.getAttribute('data-current-session-running'),
    ).toBe('false');

    act(() => {
      testState.streamingState = 'responding';
      rerender();
    });
    await flush();
    expect(
      container
        .querySelector('[data-testid="sidebar"]')
        ?.getAttribute('data-current-session-running'),
    ).toBe('true');

    let left = true;
    await act(async () => {
      left =
        (await testState.latestLeaveCurrentStandaloneForDelete?.(
          'session-1',
        )) ?? true;
    });
    expect(left).toBe(false);
    expect(mockSessionActions.clearSession).not.toHaveBeenCalled();
    expect(onToast).toHaveBeenCalledWith('warning', expect.any(String));
  });

  it('does not finish a standalone deletion after another session is opened', async () => {
    mockConnection.sessionContext = { kind: 'standalone' };
    mockConnection.workspaceCwd = '';
    mockConnection.capabilities.features = ['standalone_sessions_v1'];
    mockWorkspace.capabilities = {
      features: ['standalone_sessions_v1'],
      workspaces: [],
    } as typeof mockWorkspace.capabilities;
    const clear = deferred<void>();
    mockSessionActions.clearSession.mockReturnValueOnce(clear.promise);
    const onToast = vi.fn();
    const { container } = renderApp({ onToast });
    await flush();

    let leaving!: Promise<boolean>;
    act(() => {
      leaving = testState.latestLeaveCurrentStandaloneForDelete!('session-1');
    });
    await vi.waitFor(() => {
      expect(mockSessionActions.clearSession).toHaveBeenCalledWith({
        requireDetachSessionId: 'session-1',
      });
    });
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="load-standalone-session"]',
        )
        ?.click();
      await Promise.resolve();
    });
    await act(async () => clear.resolve());

    expect(await leaving).toBe(false);
    expect(onToast).toHaveBeenCalledWith(
      'warning',
      expect.stringContaining('Deletion was cancelled'),
    );
  });

  it.each([undefined, 'replacement-session'])(
    'does not leave a settled attachment %s to delete a different session',
    async (sessionId) => {
      mockConnection.sessionId = sessionId;
      const onToast = vi.fn();
      renderApp({ onToast });
      await flush();
      expect(
        await testState.latestLeaveCurrentStandaloneForDelete?.('session-a'),
      ).toBe(true);
      expect(mockSessionActions.clearSession).not.toHaveBeenCalled();
      expect(onToast).not.toHaveBeenCalled();
    },
  );

  it.each([
    { status: 'connecting' },
    { error: 'Unauthorized' },
    { loadingTranscript: true },
    { catchingUp: true },
    { sessionId: 'replacement-session', clientId: undefined },
  ])(
    'does not certify a missing deletion attachment during %j',
    async (state) => {
      mockConnection.sessionId = undefined;
      Object.assign(mockConnection, state);
      renderApp();
      await flush();
      expect(
        await testState.latestLeaveCurrentStandaloneForDelete?.('session-a'),
      ).toBe(false);
      expect(mockSessionActions.clearSession).not.toHaveBeenCalled();
    },
  );

  it('allows a stable draft to retry deletion after a successful superseded detach', async () => {
    mockConnection.sessionContext = { kind: 'standalone' };
    mockConnection.workspaceCwd = '';
    mockConnection.capabilities.features = ['standalone_sessions_v1'];
    mockWorkspace.capabilities = {
      features: ['standalone_sessions_v1'],
      workspaces: [],
    } as typeof mockWorkspace.capabilities;
    const clear = deferred<void>();
    mockSessionActions.clearSession.mockReturnValueOnce(clear.promise);
    const onToast = vi.fn();
    const { container, rerender } = renderApp({ onToast });
    await flush();

    let leaving!: Promise<boolean>;
    act(() => {
      leaving = testState.latestLeaveCurrentStandaloneForDelete!('session-1');
    });
    await vi.waitFor(() => {
      expect(mockSessionActions.clearSession).toHaveBeenCalledWith({
        requireDetachSessionId: 'session-1',
      });
    });
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="load-standalone-session"]',
        )
        ?.click();
      await Promise.resolve();
    });
    await act(async () => clear.resolve());

    expect(await leaving).toBe(false);
    act(() => {
      mockConnection.sessionId = undefined;
      rerender();
    });
    await flush();
    let retry: boolean | undefined;
    await act(async () => {
      retry =
        await testState.latestLeaveCurrentStandaloneForDelete?.('session-1');
    });
    expect(retry).toBe(true);
    expect(mockSessionActions.clearSession).toHaveBeenCalledOnce();
    expect(onToast).toHaveBeenCalledWith(
      'warning',
      expect.stringContaining('Deletion was cancelled'),
    );
  });

  it('lands in the no-workspace area after deleting the current standalone session', async () => {
    // #12619: an attached standalone session carries no connection cwd, so
    // the sidebar/picker delete call sites substitute the primary workspace
    // cwd for the missing one. The post-delete landing must stay in the
    // no-workspace area instead of following that fallback into the primary
    // workspace.
    mockConnection.sessionContext = { kind: 'standalone' };
    mockConnection.workspaceCwd = '';
    mockConnection.capabilities.features = ['standalone_sessions_v1'];
    mockWorkspace.capabilities = {
      features: ['standalone_sessions_v1'],
      workspaces: [
        { id: 'primary', cwd: '/tmp/project', primary: true, trusted: true },
      ],
    } as typeof mockWorkspace.capabilities;
    const onSessionIdChange = vi.fn();
    const { container, rerender } = renderApp({ onSessionIdChange });
    await flush();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="delete-session"]')!
        .click();
      await Promise.resolve();
    });

    expect(mockSessionActions.clearSession).toHaveBeenCalledOnce();
    expect(onSessionIdChange).toHaveBeenCalledWith(undefined);
    act(() => {
      mockConnection.sessionId = undefined;
      rerender();
    });
    await flush();
    expect(
      testState.latestChatEditorProps?.selectedWorkspaceCwd,
    ).toBeUndefined();
    expect(onSessionIdChange).toHaveBeenLastCalledWith(
      undefined,
      undefined,
      undefined,
      { kind: 'standalone' },
    );
  });

  it('still leaves the deleted conversation when session_closed clears the attachment first', async () => {
    // Real-stack ordering from the maintainer verification of #12619: the
    // daemon publishes the terminal `session_closed` frame shortly before it
    // answers POST /sessions/delete, so `connection.sessionId` is already
    // undefined when the sidebar reports the removal. Reading the attachment
    // at that point makes the call site return early, and the page keeps
    // showing the deleted transcript with no way to send another prompt.
    mockWorkspace.capabilities = {
      workspaces: [
        { id: 'primary', cwd: '/tmp/project', primary: true, trusted: true },
      ],
    } as typeof mockWorkspace.capabilities;
    const onSessionIdChange = vi.fn();
    const { container, rerender } = renderApp({ onSessionIdChange });
    await flush();

    // The terminal frame lands before the delete response resolves.
    act(() => {
      mockConnection.sessionId = undefined;
      rerender();
    });
    await flush();
    expect(mockSessionActions.clearSession).not.toHaveBeenCalled();

    // The sidebar reports the removal with the id it captured at confirm time.
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="delete-session-after-close"]',
        )!
        .click();
      await Promise.resolve();
    });

    expect(mockSessionActions.clearSession).toHaveBeenCalledOnce();
    expect(onSessionIdChange).toHaveBeenCalledWith(undefined);
  });

  it("keeps the deleted current session's workspace for the next chat", async () => {
    mockConnection.workspaceCwd = '/work/secondary';
    mockWorkspace.capabilities = {
      workspaces: [
        { id: 'primary', cwd: '/tmp/project', primary: true, trusted: true },
        {
          id: 'secondary',
          cwd: '/work/secondary',
          primary: false,
          trusted: true,
        },
      ],
    } as typeof mockWorkspace.capabilities;
    const onSessionIdChange = vi.fn();
    const { container, rerender } = renderApp({ onSessionIdChange });
    await flush();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="open-sessions-overview"]',
        )
        ?.click();
      await Promise.resolve();
    });
    await act(async () => {
      await testState.latestSessionOverviewProps?.onCurrentSessionRemoved?.({
        sessionId: 'session-1',
        workspaceCwd: '/work/secondary',
      });
    });

    expect(mockSessionActions.clearSession).toHaveBeenCalledOnce();
    expect(onSessionIdChange).toHaveBeenCalledWith(undefined);
    expect(
      container.querySelector('[data-testid="session-overview-panel"]'),
    ).not.toBeNull();
    // The daemon cleared the session; the next chat's workspace target now
    // comes from the shell's selected-workspace state, which must stay in
    // the removed session's workspace instead of bouncing to the primary.
    mockConnection.sessionId = undefined;
    rerender();
    await flush();
    expect(testState.latestChatEditorProps?.selectedWorkspaceCwd).toBe(
      '/work/secondary',
    );
  });

  it('does not clear a different session after an overview mutation finishes', async () => {
    const onSessionIdChange = vi.fn();
    const { container, rerender } = renderApp({ onSessionIdChange });
    await flush();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="open-sessions-overview"]',
        )
        ?.click();
      await Promise.resolve();
    });
    mockConnection.workspaceCwd = '/other/project';
    rerender();
    await flush();
    onSessionIdChange.mockClear();

    await act(async () => {
      await testState.latestSessionOverviewProps?.onCurrentSessionRemoved?.({
        sessionId: 'session-1',
        workspaceCwd: '/tmp/project',
      });
    });

    expect(mockSessionActions.clearSession).not.toHaveBeenCalled();
    expect(onSessionIdChange).not.toHaveBeenCalled();
  });

  it('does not clear a session opened while the current session is being cleared', async () => {
    let resolveClear!: () => void;
    mockSessionActions.clearSession.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        resolveClear = resolve;
      }),
    );
    const onSessionIdChange = vi.fn();
    const { container, rerender } = renderApp({ onSessionIdChange });
    await flush();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="open-sessions-overview"]',
        )
        ?.click();
      await Promise.resolve();
    });
    let removal: Promise<boolean | void> | boolean | void = undefined;
    act(() => {
      removal = testState.latestSessionOverviewProps?.onCurrentSessionRemoved?.(
        {
          sessionId: 'session-1',
          workspaceCwd: '/tmp/project',
        },
      );
    });
    expect(mockSessionActions.clearSession).toHaveBeenCalledOnce();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="load-session"]')
        ?.click();
      await Promise.resolve();
    });
    mockConnection.sessionId = 'session-2';
    rerender();
    await flush();
    onSessionIdChange.mockClear();
    await act(async () => {
      resolveClear();
      await removal;
    });

    expect(onSessionIdChange).not.toHaveBeenCalled();
  });

  it('reports failure when the current session cannot be cleared', async () => {
    const onSessionIdChange = vi.fn();
    mockSessionActions.clearSession.mockRejectedValueOnce(new Error('locked'));
    const { container } = renderApp({ onSessionIdChange });
    await flush();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="open-sessions-overview"]',
        )
        ?.click();
      await Promise.resolve();
    });
    onSessionIdChange.mockClear();
    let cleared: boolean | void;
    await act(async () => {
      cleared =
        await testState.latestSessionOverviewProps?.onCurrentSessionRemoved?.({
          sessionId: 'session-1',
          workspaceCwd: '/tmp/project',
        });
    });

    expect(cleared).toBe(false);
    expect(onSessionIdChange).not.toHaveBeenCalled();
    expect(
      container.querySelector('[data-testid="session-overview-panel"]'),
    ).not.toBeNull();
  });

  it('leaves the Session Overview during overload without creating a new task', async () => {
    overloadPauseStub.paused = true;
    const onSessionIdChange = vi.fn();
    const { container } = renderApp({ onSessionIdChange });
    await flush();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="open-sessions-overview"]',
        )
        ?.click();
      await Promise.resolve();
    });
    onSessionIdChange.mockClear();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="panel-back"]')
        ?.click();
      await Promise.resolve();
    });

    expect(container.querySelector('[data-testid="inline-panel"]')).toBeNull();
    expect(mockSessionActions.clearSession).not.toHaveBeenCalled();
    expect(mockSessionActions.createSession).not.toHaveBeenCalled();
    expect(onSessionIdChange).not.toHaveBeenCalledWith(undefined);
  });

  it('starts a new session when leaving the Session Overview with Back', async () => {
    mockConnection.workspaceCwd = '/work/secondary';
    mockWorkspace.capabilities = {
      workspaces: [
        { id: 'primary', cwd: '/tmp/project', primary: true, trusted: true },
        {
          id: 'secondary',
          cwd: '/work/secondary',
          primary: false,
          trusted: true,
        },
      ],
    } as typeof mockWorkspace.capabilities;
    const onSessionIdChange = vi.fn();
    const { container } = renderApp({ onSessionIdChange });
    await flush();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="open-sessions-overview"]',
        )
        ?.click();
      await Promise.resolve();
    });
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="panel-back"]')
        ?.click();
      await Promise.resolve();
    });

    expect(mockSessionActions.clearSession).toHaveBeenCalledOnce();
    expect(onSessionIdChange).toHaveBeenCalledWith(undefined);
    expect(testState.latestChatEditorProps?.selectedWorkspaceCwd).toBe(
      '/work/secondary',
    );
    expect(container.querySelector('[data-testid="inline-panel"]')).toBeNull();
  });

  it('leaves the Session Overview when a legacy workspace resolves during Back', async () => {
    mockConnection.workspaceCwd = '';
    mockWorkspace.capabilities = {
      workspaces: [{ id: 'primary', cwd: '/tmp/project', primary: true }],
    };
    let resolveClear!: () => void;
    mockSessionActions.clearSession.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        resolveClear = resolve;
      }),
    );
    const onSessionIdChange = vi.fn();
    const { container, rerender } = renderApp({ onSessionIdChange });
    await flush();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="open-sessions-overview"]',
        )
        ?.click();
      await Promise.resolve();
    });
    act(() => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="panel-back"]')
        ?.click();
    });
    mockConnection.workspaceCwd = '/tmp/project';
    rerender();
    await flush();
    await act(async () => {
      resolveClear();
      await Promise.resolve();
    });

    expect(onSessionIdChange).toHaveBeenCalledWith(undefined);
    expect(container.querySelector('[data-testid="inline-panel"]')).toBeNull();
  });

  it('does not clear a session opened while leaving the Session Overview', async () => {
    let resolveClear!: () => void;
    mockSessionActions.clearSession.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        resolveClear = resolve;
      }),
    );
    const onSessionIdChange = vi.fn();
    const { container, rerender } = renderApp({ onSessionIdChange });
    await flush();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="open-sessions-overview"]',
        )
        ?.click();
      await Promise.resolve();
    });
    act(() => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="panel-back"]')
        ?.click();
    });
    expect(mockSessionActions.clearSession).toHaveBeenCalledOnce();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="load-session"]')
        ?.click();
      await Promise.resolve();
    });
    mockConnection.sessionId = 'session-2';
    rerender();
    await flush();
    onSessionIdChange.mockClear();
    await act(async () => {
      resolveClear();
      await Promise.resolve();
    });

    expect(onSessionIdChange).not.toHaveBeenCalled();
  });

  it('forwards the session-source switch customization to the sidebar', async () => {
    const { container, rerender } = renderApp({
      sidebar: { enabled: true, showSessionSourceSwitch: false },
    });
    await flush();

    expect(
      container
        .querySelector('[data-testid="sidebar"]')
        ?.getAttribute('data-show-session-source-switch'),
    ).toBe('false');

    rerender({ sidebar: { enabled: true } });
    await flush();

    expect(
      container
        .querySelector('[data-testid="sidebar"]')
        ?.getAttribute('data-show-session-source-switch'),
    ).toBe('true');

    rerender({ sidebar: true });
    await flush();

    expect(
      container
        .querySelector('[data-testid="sidebar"]')
        ?.getAttribute('data-show-session-source-switch'),
    ).toBe('true');
  });

  it('forwards the Live visibility customization to the sidebar', async () => {
    const { container, rerender } = renderApp({
      sidebar: { enabled: true, showLive: false },
    });
    await flush();

    expect(
      container
        .querySelector('[data-testid="sidebar"]')
        ?.getAttribute('data-show-live'),
    ).toBe('false');

    rerender({ sidebar: { enabled: true } });
    await flush();
    expect(
      container
        .querySelector('[data-testid="sidebar"]')
        ?.getAttribute('data-show-live'),
    ).toBe('false');

    rerender({ sidebar: true });
    await flush();
    expect(
      container
        .querySelector('[data-testid="sidebar"]')
        ?.getAttribute('data-show-live'),
    ).toBe('false');
  });

  it('opens the split view from the sidebar', async () => {
    const { container } = renderApp();
    await flush();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="open-split-view"]')
        ?.click();
      await Promise.resolve();
    });
    expect(
      container.querySelector('[data-testid="split-view-page"]'),
    ).not.toBeNull();
    // The outer chat subtree is hidden (display:none + aria-hidden) behind the
    // split, so keyboard/AT can't reach the outer composer/toolbar. Assert the
    // node is present first, so a missing subtree fails rather than passing
    // vacuously through the optional chain.
    const messages = container.querySelector('[data-testid="messages"]');
    expect(messages).not.toBeNull();
    expect(messages?.closest('[aria-hidden="true"]')).not.toBeNull();
  });

  it('preserves the legacy split Voice workspace fallback', async () => {
    mockWorkspace.capabilities = {
      features: ['voice_transcribe'],
      workspaceCwd: '/workspace',
    } as typeof mockWorkspace.capabilities;
    saveSplitSessions(['s1']);

    const { container } = renderApp();
    await flush();

    expect(
      container.querySelector('[data-testid="split-voice-workspaces"]')
        ?.textContent,
    ).toBe('legacy');
  });

  it('opens current and selected sessions from the sidebar split action', async () => {
    const { container } = renderApp();
    await flush();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="add-split-s1"]')!
        .click();
    });
    await flush();
    expect(
      container.querySelector('[data-testid="split-initial"]')?.textContent,
    ).toBe('session-1,s1');
  });

  it('appends sidebar sessions without replacing or duplicating existing panes', async () => {
    saveSplitSessions(['s1']);
    const { container } = renderApp();
    await flush();
    for (const id of ['s2', 's1']) {
      await act(async () => {
        container
          .querySelector<HTMLButtonElement>(`[data-testid="add-split-${id}"]`)!
          .click();
      });
      await flush();
      expect(
        container.querySelector('[data-testid="split-initial"]')?.textContent,
      ).toBe('s1,s2');
    }
  });

  it.each(['standalone', 'live'] as const)(
    'does not seed the split with the current %s session',
    async (kind) => {
      mockConnection.sessionContext = { kind };
      const { container } = renderApp();
      await flush();
      await act(async () => {
        container
          .querySelector<HTMLButtonElement>('[data-testid="add-split-s1"]')!
          .click();
      });
      await flush();
      expect(
        container.querySelector('[data-testid="split-initial"]')?.textContent,
      ).toBe('s1');
    },
  );

  it.each(['standalone', 'live'] as const)(
    'opens the split from the sidebar with the %s context and a panel open',
    async (kind) => {
      // openPanel bumps the classification generation, and the panel-close
      // commit re-runs the non-workspace teardown effect: the pending open
      // started by the click must survive both instead of being superseded.
      mockConnection.sessionContext = { kind };
      const { container } = renderApp();
      await flush();
      await act(async () => {
        container
          .querySelector<HTMLButtonElement>(
            '[data-testid="open-sessions-overview"]',
          )!
          .click();
        await Promise.resolve();
      });
      await flush();
      expect(
        container.querySelector('[data-testid="session-overview-panel"]'),
      ).not.toBeNull();
      await act(async () => {
        container
          .querySelector<HTMLButtonElement>('[data-testid="add-split-s1"]')!
          .click();
      });
      await flush();
      expect(
        container.querySelector('[data-testid="split-view-page"]'),
      ).not.toBeNull();
      expect(
        container.querySelector('[data-testid="split-initial"]')?.textContent,
      ).toBe('s1');
    },
  );

  it('notifies when a sidebar-added session fails transient classification', async () => {
    const onToast = vi.fn();
    const notStandalone = new DaemonHttpError(
      404,
      { code: 'standalone_session_not_found' },
      'not found',
    );
    const serverError = new DaemonHttpError(
      500,
      { code: 'internal_error' },
      'boom',
    );
    mockWorkspace.capabilities = {
      ...mockWorkspace.capabilities,
      features: ['standalone_sessions_v1'],
    };
    mockWorkspace.client.getStandaloneSession.mockImplementation(
      (sessionId: string) =>
        sessionId === 's1'
          ? Promise.reject(serverError)
          : Promise.reject(notStandalone),
    );
    const { container } = renderApp({ onToast });
    await flush();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="add-split-s1"]')!
        .click();
    });
    await flush();
    // The seed session is kept, the transiently-failed one is dropped —
    // with a user-visible notice instead of a silent partial split.
    expect(
      container.querySelector('[data-testid="split-view-page"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="split-initial"]')?.textContent,
    ).toBe('session-1');
    expect(onToast).toHaveBeenCalledWith(
      'info',
      'Some sessions could not be added to Split View. Please try again.',
    );
  });

  it.each([
    { selected: ['s2'], expected: 's1,s2' },
    { selected: ['s1'], expected: 's1' },
    { selected: ['s2', 's7'], expected: 's1,s2,s7' },
  ])(
    'keeps mounted panes while adding sidebar sessions to an open split: $selected',
    async ({ selected, expected }) => {
      saveSplitSessions(['s1']);
      const { container } = renderApp();
      await flush();
      const initialSplit = container.querySelector(
        '[data-testid="split-view-page"]',
      );
      expect(initialSplit).not.toBeNull();
      const observedPanes: Array<Element | null> = [];
      for (const id of selected) {
        await act(async () => {
          container
            .querySelector<HTMLButtonElement>(
              `[data-testid="add-split-${id}"]`,
            )!
            .click();
        });
        await flush();
        observedPanes.push(
          container.querySelector('[data-testid="split-view-page"]'),
        );
      }
      for (const pane of observedPanes) expect(pane).toBe(initialSplit);
      expect(container.querySelector('[data-testid="split-view-page"]')).toBe(
        initialSplit,
      );
      expect(
        container.querySelector('[data-testid="split-initial"]')?.textContent,
      ).toBe(expected);
    },
  );

  it.each([
    { selected: ['s1', 's2'], expected: 'session-1,s1,s2', calls: 3 },
    { selected: ['s1', 's1', 's2'], expected: 'session-1,s1,s2', calls: 3 },
    {
      selected: ['s1', 's2', 's3', 's4', 's5', 's6', 's7'],
      expected: 'session-1,s1,s2,s3,s4,s5',
      calls: 6,
    },
  ])(
    'keeps sidebar additions while the first split is opening: $selected',
    async ({ selected, expected, calls }) => {
      const classification = deferred<never>();
      mockWorkspace.capabilities = {
        ...mockWorkspace.capabilities,
        features: ['standalone_sessions_v1'],
      };
      mockWorkspace.client.getStandaloneSession.mockClear();
      mockWorkspace.client.getStandaloneSession.mockReturnValue(
        classification.promise,
      );
      const { container } = renderApp();
      await flush();
      for (const id of selected) {
        await act(async () => {
          container
            .querySelector<HTMLButtonElement>(
              `[data-testid="add-split-${id}"]`,
            )!
            .click();
        });
      }
      expect(
        container.querySelector('[data-testid="split-view-page"]'),
      ).toBeNull();
      // While the first open is still classifying, the sidebar already sees
      // the merged pane list mirrored from the live pending open.
      expect(
        container
          .querySelector('[data-testid="sidebar"]')
          ?.getAttribute('data-split-session-ids'),
      ).toBe(JSON.stringify(expected.split(',')));
      await act(async () => {
        classification.reject(
          new DaemonHttpError(
            404,
            { code: 'standalone_session_not_found' },
            'not found',
          ),
        );
      });
      await flush();
      expect(
        container.querySelector('[data-testid="split-initial"]')?.textContent,
      ).toBe(expected);
      // One classification per distinct id — merged re-opens reuse the
      // memoized in-flight promise instead of re-classifying the list.
      expect(mockWorkspace.client.getStandaloneSession).toHaveBeenCalledTimes(
        calls,
      );
    },
  );

  it('discards pending sidebar additions after navigation cancels opening', async () => {
    const classification = deferred<never>();
    const notStandalone = new DaemonHttpError(
      404,
      { code: 'standalone_session_not_found' },
      'not found',
    );
    mockWorkspace.capabilities = {
      ...mockWorkspace.capabilities,
      features: ['standalone_sessions_v1'],
    };
    mockWorkspace.client.getStandaloneSession.mockReturnValue(
      classification.promise,
    );
    const { container } = renderApp();
    await flush();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="add-split-s1"]')!
        .click();
    });
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="load-session"]')!
        .click();
    });
    mockWorkspace.client.getStandaloneSession.mockRejectedValue(notStandalone);
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="add-split-s2"]')!
        .click();
    });
    await flush();
    const split = container.querySelector('[data-testid="split-initial"]');
    expect(split?.textContent).toBe('session-1,s2');
    await act(async () => classification.reject(notStandalone));
    await flush();
    expect(
      container.querySelector('[data-testid="split-initial"]')?.textContent,
    ).toBe('session-1,s2');
  });

  it('keeps all six panes when the sidebar requests another session', async () => {
    saveSplitSessions(['s1', 's2', 's3', 's4', 's5', 's6']);
    const { container } = renderApp();
    await flush();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="add-split-s7"]')!
        .click();
    });
    await flush();
    expect(
      container.querySelector('[data-testid="split-initial"]')?.textContent,
    ).toBe('s1,s2,s3,s4,s5,s6');
  });

  it('requests sidebar split changes without overriding a controlled host', async () => {
    const onSplitSessionIdsChange = vi.fn();
    const { container, rerender } = renderApp({
      splitSessionIds: [],
      onSplitSessionIdsChange,
    });
    await flush();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="add-split-s1"]')!
        .click();
    });
    await flush();
    expect(onSplitSessionIdsChange).toHaveBeenLastCalledWith([
      'session-1',
      's1',
    ]);
    expect(
      container.querySelector('[data-testid="split-view-page"]'),
    ).toBeNull();
    rerender({
      splitSessionIds: ['session-1', 's1'],
      onSplitSessionIdsChange,
    });
    await flush();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="add-split-s2"]')!
        .click();
    });
    await flush();
    expect(onSplitSessionIdsChange).toHaveBeenLastCalledWith([
      'session-1',
      's1',
      's2',
    ]);
    expect(
      container.querySelector('[data-testid="split-initial"]')?.textContent,
    ).toBe('session-1,s1');
  });

  it.each([
    { initial: [], selected: 's1', next: 's2' },
    { initial: ['session-1', 's1'], selected: 's2', next: 's7' },
  ])(
    'includes host-accepted panes while controlled split classification is pending: $initial',
    async ({ initial, selected, next }) => {
      const classification = deferred<never>();
      const notStandalone = new DaemonHttpError(
        404,
        { code: 'standalone_session_not_found' },
        'not found',
      );
      mockWorkspace.capabilities = {
        ...mockWorkspace.capabilities,
        features: ['standalone_sessions_v1'],
      };
      mockWorkspace.client.getStandaloneSession.mockRejectedValue(
        notStandalone,
      );
      const onSplitSessionIdsChange = vi.fn();
      const { container, rerender } = renderApp({
        splitSessionIds: initial,
        onSplitSessionIdsChange,
      });
      await flush();
      mockWorkspace.client.getStandaloneSession.mockReturnValue(
        classification.promise,
      );
      await act(async () => {
        container
          .querySelector<HTMLButtonElement>(
            `[data-testid="add-split-${selected}"]`,
          )!
          .click();
      });
      const accepted = [
        ...(initial.length ? initial : ['session-1']),
        selected,
      ];
      expect(onSplitSessionIdsChange).toHaveBeenLastCalledWith(accepted);
      rerender({ splitSessionIds: accepted, onSplitSessionIdsChange });
      await flush();
      await act(async () => {
        container
          .querySelector<HTMLButtonElement>(
            `[data-testid="add-split-${next}"]`,
          )!
          .click();
      });
      expect(onSplitSessionIdsChange).toHaveBeenLastCalledWith([
        ...accepted,
        next,
      ]);
      await act(async () => classification.reject(notStandalone));
      await flush();
      expect(
        container.querySelector('[data-testid="split-initial"]')?.textContent,
      ).toBe(accepted.join(','));
    },
  );

  it('starts a closed split with current and selected sessions even after a full split', async () => {
    saveSplitSessions(['s1', 's2', 's3', 's4', 's5', 's6']);
    const { container, rerender } = renderApp();
    await flush();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="split-back"]')!
        .click();
    });
    mockConnection.sessionId = 'current-after-split';
    rerender();
    await flush();
    expect(
      container
        .querySelector('[data-testid="sidebar"]')
        ?.getAttribute('data-split-session-ids'),
    ).toBe('[]');
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="add-split-s7"]')!
        .click();
    });
    await flush();
    expect(
      container.querySelector('[data-testid="split-initial"]')?.textContent,
    ).toBe('current-after-split,s7');
  });

  it('restores a persisted split on load (survives a refresh)', async () => {
    // Simulate the storage left behind by a split that was open before a refresh.
    saveSplitSessions(['s1', 's2']);
    const { container } = renderApp();
    await flush();
    expect(
      container.querySelector('[data-testid="split-view-page"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="split-initial"]')?.textContent,
    ).toBe('s1,s2');
  });

  it('does not open the split when nothing was persisted', async () => {
    const { container } = renderApp();
    await flush();
    expect(
      container.querySelector('[data-testid="split-view-page"]'),
    ).toBeNull();
  });

  it('clears the persisted split when the user leaves the split view', async () => {
    saveSplitSessions(['s1', 's2']);
    const { container } = renderApp();
    await flush();
    // Restored into the split; leaving via its back button must clear storage
    // so a later refresh doesn't bring the split back uninvited.
    expect(
      container.querySelector('[data-testid="split-view-page"]'),
    ).not.toBeNull();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="split-back"]')
        ?.click();
      await Promise.resolve();
    });
    expect(loadSplitSessions()).toEqual([]);
  });

  it('syncs the split view from external session ids without the sidebar', async () => {
    const { container, rerender } = renderApp({
      sidebar: false,
      splitSessionIds: ['s1'],
      renderPaneHeaderActions: () => null,
    });
    await flush();

    expect(container.querySelector('[data-testid="sidebar"]')).toBeNull();
    expect(
      container.querySelector('[data-testid="split-view-page"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="split-initial"]')?.textContent,
    ).toBe('s1');
    expect(
      container.querySelector('[data-testid="split-has-header-actions"]')
        ?.textContent,
    ).toBe('yes');

    rerender({ sidebar: false, splitSessionIds: ['s1', 's2'] });
    await flush();
    expect(
      container.querySelector('[data-testid="split-initial"]')?.textContent,
    ).toBe('s1,s2');

    rerender({ sidebar: false, splitSessionIds: [] });
    await flush();
    expect(
      container.querySelector('[data-testid="split-view-page"]'),
    ).toBeNull();

    rerender({ sidebar: false, splitSessionIds: ['s1', 's2'] });
    await flush();
    expect(
      container.querySelector('[data-testid="split-view-page"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="split-initial"]')?.textContent,
    ).toBe('s1,s2');
  });

  it('waits for workspace capabilities before classifying controlled split ids', async () => {
    mockWorkspace.capabilities =
      undefined as unknown as typeof mockWorkspace.capabilities;
    const onSplitSessionIdsChange = vi.fn();
    const props = {
      sidebar: false as const,
      splitSessionIds: ['workspace-session'],
      onSplitSessionIdsChange,
    };
    const { container, rerender } = renderApp(props);
    await flush();

    expect(onSplitSessionIdsChange).not.toHaveBeenCalled();
    expect(
      container.querySelector('[data-testid="split-view-page"]'),
    ).toBeNull();

    mockWorkspace.capabilities = {
      workspaces: [{ id: 'primary', cwd: '/workspace', primary: true }],
    };
    rerender(props);
    await flush();

    expect(onSplitSessionIdsChange).not.toHaveBeenCalled();
    expect(
      container.querySelector('[data-testid="split-initial"]')?.textContent,
    ).toBe('workspace-session');
  });

  it('dedupes and caps external split session ids', async () => {
    const { container } = renderApp({
      sidebar: false,
      splitSessionIds: ['s1', 's1', 's2', 's3', 's4', 's5', 's6', 's7'],
    });
    await flush();

    expect(
      container.querySelector('[data-testid="split-initial"]')?.textContent,
    ).toBe('s1,s2,s3,s4,s5,s6');
  });

  it('opens the token usage panel from the default pane header action', async () => {
    const statsFixture: DaemonSessionStatsStatus = {
      v: 1,
      sessionId: 's1',
      workspaceCwd: '/tmp/project',
      sessionStartTimeMs: 1000,
      durationMs: 60000,
      promptCount: 2,
      models: {
        'qwen-plus::hybrid': {
          api: { totalRequests: 2, totalErrors: 0, totalLatencyMs: 1000 },
          tokens: {
            prompt: 500000,
            candidates: 100000,
            total: 600000,
            cached: 50000,
            thoughts: 10000,
          },
        },
      },
      tools: {
        totalCalls: 3,
        totalSuccess: 3,
        totalFail: 0,
        totalDurationMs: 900,
        byName: {},
      },
      files: { totalLinesAdded: 12, totalLinesRemoved: 4 },
      sources: [],
    };
    mockPaneSessionActions.getStats.mockResolvedValue(statsFixture);
    const { container } = renderApp({
      sidebar: false,
      splitSessionIds: ['s1'],
      header: { items: ['tokenUsage'] },
    });
    await flush();

    const entry = container.querySelector<HTMLButtonElement>(
      '[aria-label="Session usage and time"]',
    );
    expect(entry).not.toBeNull();
    await act(async () => {
      entry!.click();
      await Promise.resolve();
    });
    await flush();

    expect(mockPaneSessionActions.getStats).toHaveBeenCalled();
    // The right panel (floating drawer on split view) opened with the token
    // usage tab and its live data, portaled into document.body.
    expect(document.body.textContent).toContain('Usage & Time');
    expect(document.body.textContent).toContain('qwen-plus::hybrid');
    expect(document.body.textContent).toContain('600K');

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="split-remove-panes"]')!
        .click();
    });
    expect(document.body.textContent).not.toContain('qwen-plus::hybrid');
  });

  it.each(['header', 'composer'] as const)(
    'opens context usage from a split pane %s and closes it when the pane is removed',
    async (entry) => {
      mockPaneSessionActions.getContextUsage.mockClear();
      const { container } = renderApp({
        sidebar: false,
        splitSessionIds: ['s1'],
        header: { items: entry === 'header' ? ['contextUsage'] : [] },
      });
      await flush();
      await act(async () => {
        if (entry === 'composer') {
          testState.latestSplitViewProps!.onOpenContextUsage!(
            's1',
            mockPaneSessionActions,
          );
          return;
        }
        container
          .querySelector<HTMLButtonElement>(
            '[data-testid="split-header-actions"] [aria-label="Context Usage"]',
          )!
          .click();
      });
      await flush();
      // The pane opener must bind the pane's own session actions, not the
      // main session's: only the pane mock resolves a renderable payload.
      expect(mockPaneSessionActions.getContextUsage).toHaveBeenCalledWith({
        detail: true,
        silent: true,
      });
      expect(mockSessionActions.getContextUsage).not.toHaveBeenCalled();
      expect(document.body.textContent).toContain('pane-only-model');
      const compressionButton = () =>
        Array.from(document.body.querySelectorAll('button')).find(
          (button) => button.textContent === 'Compress context',
        )!;
      expect(compressionButton().disabled).toBe(true);
      const compress = vi.fn().mockResolvedValue(undefined);
      const controls = {
        sessionId: 's1',
        captureOwner: () => ({ isCurrent: () => true }),
        canCompress: true,
        compressing: false,
        compress,
        getContextUsage: mockPaneSessionActions.getContextUsage,
      };
      let unregister!: () => void;
      act(() => {
        unregister =
          testState.latestSplitViewProps!.registerContextUsageControls!(
            controls,
          );
      });
      expect(compressionButton().disabled).toBe(false);
      await act(async () => compressionButton().click());
      expect(compress).toHaveBeenCalledOnce();
      expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
      const replacementCompress = vi.fn().mockResolvedValue(undefined);
      let unregisterReplacement!: () => void;
      act(() => {
        unregisterReplacement = testState.latestSplitViewProps!
          .registerContextUsageControls!({
          ...controls,
          compress: replacementCompress,
        });
      });
      act(() => unregister());
      expect(compressionButton().disabled).toBe(false);
      await act(async () => compressionButton().click());
      expect(replacementCompress).toHaveBeenCalledOnce();
      act(() => unregisterReplacement());
      expect(compressionButton().disabled).toBe(true);

      expect(mockStore.appendLocalUserMessage).not.toHaveBeenCalled();
      expect(mockStore.dispatch).not.toHaveBeenCalledWith([
        expect.objectContaining({
          type: 'status',
          data: expect.objectContaining({
            type: 'web-shell:context-usage:v1:',
          }),
        }),
      ]);
      expect(
        document.body.querySelector('button[aria-label="Close Context Usage"]'),
      ).not.toBeNull();
      // The pane-bound flag must survive serialization, or the reclaim
      // machinery can never recognize the tab after a refresh.
      const persisted = JSON.parse(
        window.localStorage.getItem('qwen-code-web-shell-right-panel-state') ??
          '{}',
      );
      expect(persisted['/tmp/project\0session-1'].tabs).toContainEqual({
        id: 'context-usage:s1',
        kind: 'context_usage',
        title: 'Context Usage',
        sessionId: 's1',
        closeWithPane: true,
      });
      await act(async () => {
        container
          .querySelector<HTMLButtonElement>(
            '[data-testid="split-remove-panes"]',
          )!
          .click();
      });
      expect(
        document.body.querySelector('button[aria-label="Close Context Usage"]'),
      ).toBeNull();
    },
  );

  it('blocks context compression while the main approval overlay is open', async () => {
    mockConnection.commands = [
      { name: 'compress', description: '', source: 'builtin-command' },
    ];
    mockSessionActions.getContextUsage.mockResolvedValue({
      ...paneContextFixture,
      sessionId: 'session-1',
    });
    const props: React.ComponentProps<typeof App> = {
      header: { items: ['contextUsage'] },
    };
    const { container, rerender } = renderApp(props);
    await flush();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="chat-context-header"] [aria-label="Context Usage"]',
        )!
        .click();
    });
    await flush();
    const compress = () =>
      Array.from(document.body.querySelectorAll('button')).find(
        (button) => button.textContent === 'Compress context',
      )!;
    expect(compress().disabled).toBe(false);
    act(() => {
      testState.blocks = [makePendingPermissionBlock()];
      rerender(props);
    });
    expect(
      container.querySelector('[data-testid="approval-overlay"]'),
    ).not.toBeNull();
    expect(compress().disabled).toBe(true);
    act(() => {
      testState.blocks = [];
      rerender(props);
    });
    expect(compress().disabled).toBe(false);
  });

  it.each(['main', 'pane'])(
    'does not retry the previous prompt after %s context compression fails',
    async (owner) => {
      mockConnection.commands = [
        { name: 'compress', description: '', source: 'builtin-command' },
      ];
      mockSessionActions.getContextUsage.mockResolvedValue({
        ...paneContextFixture,
        sessionId: 'session-1',
      });
      mockSessionActions.sendPrompt.mockResolvedValue({
        stopReason: 'end_turn',
      });
      const props: React.ComponentProps<typeof App> = {
        header: { items: ['contextUsage'] },
      };
      const { container, rerender } = renderApp(props);
      await flush();
      const images = [{ data: 'Ym1w', media_type: 'image/bmp' }];
      const files = [
        { name: 'app.log', media_type: 'text/plain', text: 'log' },
      ];
      await act(async () => {
        testState.latestChatEditorProps!.onSubmit(
          'previous successful prompt',
          images,
          files,
          editorCommit,
        );
      });
      await flush();
      expect(mockSessionActions.sendPrompt).toHaveBeenCalledWith(
        'previous successful prompt',
        expect.objectContaining({ images, files }),
      );
      testState.prompt = 'Keep this draft';
      editorClear.mockClear();
      editorCommit.mockClear();
      mockFollowup.clear.mockClear();
      await act(async () => {
        container
          .querySelector<HTMLButtonElement>(
            '[data-testid="chat-context-header"] [aria-label="Context Usage"]',
          )!
          .click();
      });
      await flush();
      mockSessionActions.sendPrompt.mockRejectedValueOnce(
        Object.assign(new Error('compression failed'), {
          _daemonTurnError: true,
        }),
      );
      if (owner === 'pane') {
        rerender({ ...props, splitSessionIds: ['session-1'] });
        await flush();
        act(() => {
          testState.latestSplitViewProps!.registerContextUsageControls!({
            sessionId: 'session-1',
            captureOwner: () => ({ isCurrent: () => true }),
            canCompress: true,
            compressing: false,
            getContextUsage: mockSessionActions.getContextUsage,
            compress: async () => {
              testState.latestSplitViewProps!.onBeforeContextCompress!(
                'session-1',
              );
              await mockSessionActions
                .sendPrompt('/compress', { suppressInputHistory: true })
                .catch(() => undefined);
            },
          });
        });
      }
      const compress = Array.from(
        document.body.querySelectorAll('button'),
      ).find((button) => button.textContent === 'Compress context')!;
      expect(compress.disabled).toBe(false);
      await act(async () => compress.click());
      expect(mockSessionActions.sendPrompt).toHaveBeenLastCalledWith(
        '/compress',
        { suppressInputHistory: true },
      );
      if (owner === 'pane') {
        await act(async () => {
          container
            .querySelector<HTMLButtonElement>(
              '[data-testid="select-current-session"]',
            )!
            .click();
        });
        await flush();
        expect(
          container
            .querySelector('[data-testid="messages"]')!
            .closest('[aria-hidden="true"]'),
        ).toBeNull();
      }
      act(() => {
        testState.blocks = [
          {
            kind: 'error',
            source: 'turn_error',
            id: 'compression-error',
            errorKind: 'internal_error',
            text: 'compression failed',
          },
        ];
        rerender(props);
      });
      expect(container.querySelector('[data-testid="retry"]')).toBeNull();
      expect(mockFollowup.clear).toHaveBeenCalledOnce();
      expect(editorClear).not.toHaveBeenCalled();
      expect(editorCommit).not.toHaveBeenCalled();
      expect(testState.prompt).toBe('Keep this draft');
      expect(mockSessionActions.sendPrompt).toHaveBeenCalledTimes(2);
    },
  );

  it('keeps the primary context owner when split panes contain other sessions', async () => {
    mockPaneSessionActions.getContextUsage.mockClear();
    mockConnection.commands = [
      { name: 'compress', description: '', source: 'builtin-command' },
    ];
    mockSessionActions.getContextUsage.mockResolvedValue({
      ...paneContextFixture,
      sessionId: 'session-1',
    });
    mockSessionActions.sendPrompt.mockResolvedValue({ stopReason: 'end_turn' });
    const props: React.ComponentProps<typeof App> = {
      header: { items: ['contextUsage'] },
    };
    const { container, rerender } = renderApp(props);
    await flush();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="chat-context-header"] [aria-label="Context Usage"]',
        )!
        .click();
    });
    await flush();
    rerender({ ...props, splitSessionIds: ['s1', 's2'] });
    await flush();
    expect(
      container.querySelector('[data-testid="split-initial"]')?.textContent,
    ).toBe('s1,s2');
    const compress = Array.from(document.body.querySelectorAll('button')).find(
      (button) => button.textContent === 'Compress context',
    )!;
    expect(compress.disabled).toBe(false);
    await act(async () => compress.click());
    expect(mockSessionActions.sendPrompt).toHaveBeenCalledExactlyOnceWith(
      '/compress',
      { suppressInputHistory: true },
    );
    expect(mockSessionActions.getContextUsage).toHaveBeenLastCalledWith({
      detail: true,
      silent: true,
      syncCounters: true,
    });
    expect(mockPaneSessionActions.getContextUsage).not.toHaveBeenCalled();
    rerender({ ...props, splitSessionIds: ['session-1'] });
    await flush();
    expect(
      Array.from(document.body.querySelectorAll('button')).find(
        (button) => button.textContent === 'Compress context',
      )!.disabled,
    ).toBe(true);
  });

  it.each(['failed', 'refreshFailed'] as const)(
    'keeps a newer panel reading when a second compression is %s',
    async (outcome) => {
      mockConnection.commands = [
        { name: 'compress', description: '', source: 'builtin-command' },
      ];
      const initial = { ...paneContextFixture, sessionId: 'session-1' };
      const reading = (tokens: number) => ({
        ...initial,
        usage: {
          ...initial.usage,
          totalTokens: tokens,
          breakdown: {
            ...initial.usage.breakdown,
            messages: tokens - 20,
            freeSpace: 90 - tokens,
          },
        },
      });
      mockSessionActions.getContextUsage.mockResolvedValue(initial);
      mockSessionActions.sendPrompt.mockResolvedValue({
        stopReason: 'end_turn',
      });
      const { container } = renderApp({ header: { items: ['contextUsage'] } });
      await flush();
      await act(async () => {
        container
          .querySelector<HTMLButtonElement>(
            '[data-testid="chat-context-header"] [aria-label="Context Usage"]',
          )!
          .click();
      });
      await flush();
      const compress = Array.from(
        document.body.querySelectorAll('button'),
      ).find((button) => button.textContent === 'Compress context')!;
      mockSessionActions.getContextUsage.mockResolvedValueOnce(reading(30));
      await act(async () => compress.click());
      const panel = document.body.querySelector('[aria-busy][class*="panel"]')!;
      expect(panel.querySelector('[class*="percentage"]')?.textContent).toBe(
        '30.0%',
      );
      mockSessionActions.getContextUsage.mockResolvedValueOnce(reading(90));
      await act(async () => {
        panel
          .querySelector<HTMLButtonElement>('button[aria-label="Refresh"]')!
          .click();
      });
      expect(panel.querySelector('[class*="percentage"]')?.textContent).toBe(
        '90.0%',
      );
      const second = deferred<{ stopReason: 'end_turn' }>();
      mockSessionActions.sendPrompt.mockReturnValueOnce(second.promise);
      await act(async () => compress.click());
      expect(panel.textContent).toContain('Compressing…');
      expect(panel.querySelector('[class*="percentage"]')?.textContent).toBe(
        '90.0%',
      );
      await act(async () => {
        if (outcome === 'failed')
          second.reject(new Error('second compression failed'));
        else {
          mockSessionActions.getContextUsage.mockRejectedValueOnce(
            new TypeError('fetch failed'),
          );
          second.resolve({ stopReason: 'end_turn' });
        }
      });
      expect(panel.isConnected).toBe(true);
      expect(panel.querySelector('[class*="percentage"]')?.textContent).toBe(
        '90.0%',
      );
      expect(panel.querySelector('[role="alert"]')?.textContent).toContain(
        outcome === 'failed'
          ? 'Compression failed. You can try again.'
          : 'Compression completed, but usage could not be refreshed.',
      );
      expect(
        mockSessionActions.sendPrompt.mock.calls.map(([prompt]) => prompt),
      ).toEqual(['/compress', '/compress']);
      expect(mockSessionActions.getContextUsage).toHaveBeenCalledTimes(
        outcome === 'failed' ? 3 : 4,
      );
      const retry = deferred<{ stopReason: 'cancelled' }>();
      mockSessionActions.sendPrompt.mockReturnValueOnce(retry.promise);
      await act(async () => compress.click());
      expect(panel.querySelector('[role="alert"]')).toBeNull();
      expect(panel.querySelector('[role="status"]')?.textContent).toBe(
        'Compressing…',
      );
      await act(async () => retry.resolve({ stopReason: 'cancelled' }));
      expect(panel.querySelector('[role="status"]')?.textContent).toBe(
        'Cancellation requested. Refresh to check current usage.',
      );
      expect(panel.querySelector('[role="alert"]')).toBeNull();
      expect(panel.querySelector('[class*="percentage"]')?.textContent).toBe(
        '90.0%',
      );
      expect(mockSessionActions.getContextUsage).toHaveBeenCalledTimes(
        outcome === 'failed' ? 3 : 4,
      );
    },
  );

  it('preserves the primary prompt retry when another pane compresses', async () => {
    const { container, rerender } = renderApp();
    await flush();
    const images = [{ data: 'Ym1w', media_type: 'image/bmp' }];
    await act(async () => {
      testState.latestChatEditorProps!.onSubmit('retry this prompt', images);
    });
    await flush();
    act(() => {
      testState.blocks = [
        { kind: 'error', source: 'turn_error', id: 'primary-error' },
      ];
      rerender();
    });
    expect(container.querySelector('[data-testid="retry"]')).not.toBeNull();
    mockFollowup.clear.mockClear();
    rerender({ splitSessionIds: ['other'] });
    await flush();
    act(() =>
      testState.latestSplitViewProps!.onBeforeContextCompress!('other'),
    );
    expect(mockFollowup.clear).not.toHaveBeenCalled();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="select-current-session"]',
        )!
        .click();
    });
    await flush();
    const retry = container.querySelector<HTMLButtonElement>(
      '[data-testid="retry"]',
    );
    expect(retry).not.toBeNull();
    await act(async () => retry!.click());
    expect(mockSessionActions.sendPrompt).toHaveBeenLastCalledWith(
      'retry this prompt',
      expect.objectContaining({ retry: true, images }),
    );
  });
  it.each(
    ['session switch', 'same-session recovery'].flatMap((transition) =>
      ['completed', 'failed', 'cancelled'].map((outcome) => [
        transition,
        outcome,
      ]),
    ),
  )(
    'reconciles a reused reader after %s with the context panel closed (outcome=%s)',
    async (transition, outcome) => {
      mockConnection.commands = [
        { name: 'compress', description: '', source: 'builtin-command' },
      ];
      const initial = { ...paneContextFixture, sessionId: 'session-1' };
      const updated = {
        ...initial,
        usage: {
          ...initial.usage,
          totalTokens: 30,
          breakdown: {
            ...initial.usage.breakdown,
            messages: 10,
            freeSpace: 60,
          },
        },
      };
      mockSessionActions.getContextUsage
        .mockResolvedValueOnce(initial)
        .mockResolvedValue(updated);
      mockSessionActions.sendPrompt.mockResolvedValue({
        stopReason: outcome === 'cancelled' ? 'cancelled' : 'end_turn',
      });
      if (outcome === 'failed')
        mockSessionActions.sendPrompt.mockRejectedValueOnce(
          new Error('compression failed'),
        );
      const props: React.ComponentProps<typeof App> = {
        header: { items: ['contextUsage'] },
      };
      const { container, rerender } = renderApp(props);
      await flush();
      await act(async () =>
        container
          .querySelector<HTMLButtonElement>(
            '[data-testid="chat-context-header"] [aria-label="Context Usage"]',
          )!
          .click(),
      );
      await flush();
      await act(async () =>
        Array.from(document.body.querySelectorAll('button'))
          .find((button) => button.textContent === 'Compress context')!
          .click(),
      );
      expect(document.body.textContent).toContain(
        outcome === 'failed'
          ? 'Compression failed.'
          : outcome === 'cancelled'
            ? 'Cancellation requested. Refresh to check current usage.'
            : '30.0%',
      );
      await act(async () =>
        document.body
          .querySelector<HTMLButtonElement>(
            'button[aria-label="Close Context Usage"]',
          )!
          .click(),
      );
      await flush();
      mockSessionActions.getContextUsage.mockClear();
      if (transition === 'session switch') {
        testState.ownerVersion++;
        mockConnection.sessionId = 'other';
        rerender(props);
        await flush();
        expect(mockSessionActions.getContextUsage).not.toHaveBeenCalled();
      }
      if (transition === 'session switch') testState.ownerVersion++;
      else testState.recoveryVersion++;
      mockConnection.sessionId = 'session-1';
      mockConnection.loadingTranscript = true;
      rerender(props);
      await flush();
      expect(mockSessionActions.getContextUsage).not.toHaveBeenCalled();
      mockConnection.loadingTranscript = false;
      rerender(props);
      await flush();
      if (outcome === 'failed')
        expect(mockSessionActions.getContextUsage).not.toHaveBeenCalled();
      else
        expect(
          mockSessionActions.getContextUsage,
        ).toHaveBeenCalledExactlyOnceWith({
          silent: true,
          syncCounters: true,
        });
      expect(
        document.body.querySelector('button[aria-label="Close Context Usage"]'),
      ).toBeNull();
      rerender(props);
      await flush();
      expect(mockSessionActions.getContextUsage).toHaveBeenCalledTimes(
        outcome === 'failed' ? 0 : 1,
      );
      if (outcome === 'cancelled') {
        await act(async () =>
          container
            .querySelector<HTMLButtonElement>(
              '[data-testid="chat-context-header"] [aria-label="Context Usage"]',
            )!
            .click(),
        );
        await flush();
        expect(mockSessionActions.getContextUsage).toHaveBeenLastCalledWith({
          detail: true,
          silent: true,
          syncCounters: true,
        });
        expect(document.body.textContent).not.toContain('Compression failed.');
      }
    },
  );

  it.each(['failed', 'refreshFailed'])(
    'retains the latest compression across owners and reconciles each provider once after %s',
    async (outcome) => {
      mockConnection.commands = [
        { name: 'compress', description: '', source: 'builtin-command' },
      ];
      const initial = { ...paneContextFixture, sessionId: 'session-1' };
      const updated = {
        ...initial,
        usage: {
          ...initial.usage,
          totalTokens: 30,
          breakdown: {
            ...initial.usage.breakdown,
            messages: 10,
            freeSpace: 60,
          },
        },
      };
      mockSessionActions.getContextUsage.mockResolvedValue(initial);
      mockSessionActions.sendPrompt.mockResolvedValue({
        stopReason: 'end_turn',
      });
      const props: React.ComponentProps<typeof App> = {
        header: { items: ['contextUsage'] },
      };
      const { container, rerender } = renderApp(props);
      await flush();
      await act(async () => {
        container
          .querySelector<HTMLButtonElement>(
            '[data-testid="chat-context-header"] [aria-label="Context Usage"]',
          )!
          .click();
      });
      await flush();
      if (outcome === 'failed') {
        mockSessionActions.sendPrompt.mockRejectedValueOnce(
          new Error('compression failed'),
        );
      } else {
        mockSessionActions.getContextUsage.mockRejectedValueOnce(
          new TypeError('fetch failed'),
        );
      }
      await act(async () => {
        Array.from(document.body.querySelectorAll('button'))
          .find((button) => button.textContent === 'Compress context')!
          .click();
      });
      expect(document.body.textContent).toContain(
        outcome === 'failed'
          ? 'Compression failed.'
          : 'Compression completed, but usage could not be refreshed.',
      );
      const splitProps = { ...props, splitSessionIds: ['session-1'] };
      rerender(splitProps);
      await flush();
      const getContextUsage = vi.fn().mockResolvedValue(updated);
      const pane = {
        sessionId: 'session-1',
        captureOwner: () => ({ isCurrent: () => true }),
        canCompress: true,
        compressing: false,
        compress: vi.fn(),
        getContextUsage,
      };
      let unregister!: () => void;
      act(() => {
        unregister =
          testState.latestSplitViewProps!.registerContextUsageControls!(pane);
      });
      await flush();
      if (outcome === 'failed')
        expect(getContextUsage).not.toHaveBeenCalledWith({
          silent: true,
          syncCounters: true,
        });
      else
        expect(getContextUsage).toHaveBeenCalledWith({
          silent: true,
          syncCounters: true,
        });
      await act(async () => {
        document.body
          .querySelector<HTMLButtonElement>('button[aria-label="Refresh"]')!
          .click();
      });
      expect(getContextUsage).toHaveBeenLastCalledWith({
        detail: true,
        silent: true,
        syncCounters: true,
      });
      mockSessionActions.getContextUsage.mockClear();
      mockSessionActions.getContextUsage.mockResolvedValue(updated);
      mockConnection.commands = [];
      rerender(splitProps);
      await flush();
      act(() => {
        testState.latestSplitViewProps!.registerContextUsageControls!({
          ...pane,
          result: { kind: 'completed', usage: updated },
        });
      });
      await flush();
      expect(mockSessionActions.getContextUsage).not.toHaveBeenCalled();
      mockConnection.commands = [
        { name: 'compress', description: '', source: 'builtin-command' },
      ];
      rerender(splitProps);
      await flush();
      expect(
        mockSessionActions.getContextUsage,
      ).toHaveBeenCalledExactlyOnceWith({
        silent: true,
        syncCounters: true,
      });
      expect(document.body.textContent).toContain('30.0%');
      act(() => unregister());
      rerender(splitProps);
      await flush();
      expect(mockSessionActions.getContextUsage).toHaveBeenCalledOnce();
      const replacementRead = vi.fn().mockResolvedValue(updated);
      act(() => {
        testState.latestSplitViewProps!.registerContextUsageControls!({
          ...pane,
          getContextUsage: replacementRead,
        });
      });
      await flush();
      expect(replacementRead).toHaveBeenCalledWith({
        silent: true,
        syncCounters: true,
      });
      expect(document.body.textContent).toContain('30.0%');
      expect(mockSessionActions.getContextUsage).toHaveBeenCalledOnce();
      const foreignUsage = {
        ...updated,
        sessionId: 'other',
        usage: {
          ...updated.usage,
          totalTokens: 45,
          breakdown: {
            ...updated.usage.breakdown,
            messages: 25,
            freeSpace: 45,
          },
        },
      };
      const foreignRead = vi.fn().mockResolvedValue(foreignUsage);
      act(() => {
        testState.latestSplitViewProps!.registerContextUsageControls!({
          ...pane,
          sessionId: 'other',
          getContextUsage: foreignRead,
          result: {
            kind: 'completed',
            usage: foreignUsage,
          },
        });
      });
      await flush();
      expect(document.body.textContent).toContain('30.0%');
      expect(document.body.textContent).not.toContain('45.0%');
      expect(foreignRead).not.toHaveBeenCalled();
      expect(mockSessionActions.getContextUsage).toHaveBeenCalledOnce();
      await act(async () => {
        document.body
          .querySelector<HTMLButtonElement>(
            'button[aria-label="Close Context Usage"]',
          )!
          .click();
        container
          .querySelector<HTMLButtonElement>(
            '[data-testid="select-current-session"]',
          )!
          .click();
      });
      await flush();
      mockSessionActions.getContextUsage.mockRejectedValueOnce(
        new TypeError('fetch failed'),
      );
      await act(async () => {
        container
          .querySelector<HTMLButtonElement>(
            '[data-testid="chat-context-header"] [aria-label="Context Usage"]',
          )!
          .click();
      });
      await flush();
      expect(document.body.textContent).toContain('30.0%');
      expect(document.body.textContent).not.toContain('45.0%');
      expect(foreignRead).not.toHaveBeenCalled();
    },
  );

  it('replaces a header-opened context tab with the pane-bound binding', async () => {
    // Sequential ordering: header open in chat view, enter split (seeded with
    // the current session), then the pane opener for the same session must
    // replace the binding so pane removal closes the tab.
    mockConnection.sessionId = 's1';
    try {
      const { container } = renderApp({
        header: { items: ['contextUsage'] },
      });
      await flush();
      await act(async () => {
        container
          .querySelector<HTMLButtonElement>(
            '[data-testid="chat-context-header"] [aria-label="Context Usage"]',
          )!
          .click();
      });
      await flush();
      await act(async () => {
        container
          .querySelector<HTMLButtonElement>('[data-testid="open-split-view"]')!
          .click();
        await Promise.resolve();
      });
      await flush();
      await act(async () => {
        document.body
          .querySelector<HTMLButtonElement>(
            '[data-testid="split-header-actions"] [aria-label="Context Usage"]',
          )!
          .click();
      });
      await flush();
      const persisted = JSON.parse(
        window.localStorage.getItem('qwen-code-web-shell-right-panel-state') ??
          '{}',
      );
      // One surviving entry, replaced with the pane-bound binding.
      expect(
        persisted['/tmp/project\0s1'].tabs.filter(
          (tab: { kind: string }) => tab.kind === 'context_usage',
        ),
      ).toEqual([
        {
          id: 'context-usage:s1',
          kind: 'context_usage',
          title: 'Context Usage',
          sessionId: 's1',
          closeWithPane: true,
        },
      ]);
      await act(async () => {
        document.body
          .querySelector<HTMLButtonElement>(
            '[data-testid="split-remove-panes"]',
          )!
          .click();
      });
      expect(
        document.body.querySelector('button[aria-label="Close Context Usage"]'),
      ).toBeNull();
    } finally {
      mockConnection.sessionId = 'session-1';
    }
  });

  it('hides the split header Mobile access entry by default and when disabled', async () => {
    const props = { sidebar: false as const, splitSessionIds: ['s1'] };
    const { container, rerender } = renderApp(props);
    await flush();
    expect(container.querySelector('[aria-label="Mobile access"]')).toBeNull();

    rerender({ ...props, header: { showMobileAccess: true } });
    await flush();
    expect(
      container.querySelector('[aria-label="Mobile access"]'),
    ).not.toBeNull();

    rerender({ ...props, header: { showMobileAccess: false } });
    await flush();
    expect(container.querySelector('[aria-label="Mobile access"]')).toBeNull();
  });

  it('does not add a token usage pane action unless it is enabled', async () => {
    const { container } = renderApp({
      sidebar: false,
      header: { showMobileAccess: true },
      splitSessionIds: ['s1'],
    });
    await flush();

    // Built-in header actions still exist (Local Control QR entry), but the
    // token usage action stays behind its chat-header opt-in.
    const actions = container.querySelector(
      '[data-testid="split-header-actions"]',
    );
    expect(actions).not.toBeNull();
    expect(
      actions!.querySelector('[aria-label="Mobile access"]'),
    ).not.toBeNull();
    expect(
      actions!.querySelector('[aria-label="Session usage and time"]'),
    ).toBeNull();
    expect(actions!.querySelector('[aria-label="Context Usage"]')).toBeNull();
  });

  it('deep-links Settings to Daemon from the QR entry and clears the link on any panel close', async () => {
    const { container, rerender } = renderApp({
      sidebar: false,
      header: { showMobileAccess: true },
      splitSessionIds: ['s1'],
    });
    await flush();

    // Click the pane-header QR entry's settings action: leaves split view,
    // opens the Settings panel deep-linked to the Daemon category.
    const qrEntry = container.querySelector<HTMLButtonElement>(
      '[data-testid="split-header-actions"] [aria-label="Mobile access"]',
    );
    expect(qrEntry).not.toBeNull();
    await act(async () => {
      qrEntry!.click();
      await Promise.resolve();
    });
    await flush();
    expect(
      container.querySelector('[data-testid="inline-panel"]'),
    ).not.toBeNull();
    expect(testState.latestSettingsInitialCategory).toBe('Daemon');

    // Close the panel through a non-closePanel path: a gated tool call
    // arriving auto-closes the panel so the approval overlay is visible.
    await act(async () => {
      testState.blocks = [makePendingPermissionBlock()];
      rerender();
      await Promise.resolve();
    });
    expect(container.querySelector('[data-testid="inline-panel"]')).toBeNull();
    await act(async () => {
      testState.blocks = [];
      rerender();
      await Promise.resolve();
    });

    // A later ordinary Settings open must not inherit the stale deep link.
    testState.prompt = '/settings';
    await clickSubmit(container);
    await flush();
    expect(
      container.querySelector('[data-testid="inline-panel"]'),
    ).not.toBeNull();
    expect(testState.latestSettingsInitialCategory).toBeUndefined();
  });

  it('does not reopen controlled split view when the same ids get a new array reference', async () => {
    const { container, rerender } = renderApp({
      sidebar: false,
      splitSessionIds: ['s1', 's2'],
    });
    await flush();
    expect(
      container.querySelector('[data-testid="split-view-page"]'),
    ).not.toBeNull();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="split-back"]')
        ?.click();
      await Promise.resolve();
    });
    expect(
      container.querySelector('[data-testid="split-view-page"]'),
    ).toBeNull();
    expect(
      container
        .querySelector('[data-testid="inline-panel"]')
        ?.getAttribute('aria-label'),
    ).toBe('Session Overview');

    rerender({ sidebar: false, splitSessionIds: ['s1', 's2'] });
    await flush();
    expect(
      container.querySelector('[data-testid="split-view-page"]'),
    ).toBeNull();
    expect(
      container
        .querySelector('[data-testid="inline-panel"]')
        ?.getAttribute('aria-label'),
    ).toBe('Session Overview');
  });

  it('does not reopen a controlled split after exit while classification is pending', async () => {
    const classification = deferred<never>();
    const notStandalone = new DaemonHttpError(
      404,
      { code: 'standalone_session_not_found' },
      'not found',
    );
    mockWorkspace.capabilities = {
      features: ['standalone_sessions_v1'],
      workspaces: [
        {
          id: 'primary',
          cwd: '/tmp/project',
          primary: true,
          trusted: true,
        },
      ],
    } as typeof mockWorkspace.capabilities;
    mockWorkspace.client.getStandaloneSession
      .mockRejectedValueOnce(notStandalone)
      .mockReturnValueOnce(classification.promise);
    const onSplitSessionIdsChange = vi.fn();
    const { container, rerender } = renderApp({
      sidebar: false,
      splitSessionIds: ['current-session'],
      onSplitSessionIdsChange,
    });
    await flush();
    expect(
      container.querySelector('[data-testid="split-view-page"]'),
    ).not.toBeNull();

    rerender({
      sidebar: false,
      splitSessionIds: ['older-session'],
      onSplitSessionIdsChange,
    });
    await vi.waitFor(() => {
      expect(mockWorkspace.client.getStandaloneSession).toHaveBeenCalledWith(
        'older-session',
      );
    });
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="split-back"]')
        ?.click();
      await Promise.resolve();
    });
    await act(async () => {
      classification.reject(notStandalone);
      await Promise.resolve();
    });

    expect(
      container.querySelector('[data-testid="split-view-page"]'),
    ).toBeNull();
    expect(onSplitSessionIdsChange).toHaveBeenCalledWith([]);
  });

  it('keeps controlled split ids while a standalone navigation can still fail', async () => {
    const notStandalone = new DaemonHttpError(
      404,
      { code: 'standalone_session_not_found' },
      'not found',
    );
    mockWorkspace.capabilities = {
      features: ['standalone_sessions_v1'],
      workspaces: [
        {
          id: 'primary',
          cwd: '/tmp/project',
          primary: true,
          trusted: true,
        },
      ],
    } as typeof mockWorkspace.capabilities;
    mockWorkspace.client.getStandaloneSession.mockRejectedValue(notStandalone);
    const load = deferred<void>();
    mockSessionActions.loadSession.mockReturnValueOnce(load.promise);
    const onSplitSessionIdsChange = vi.fn();
    const { container } = renderApp({
      sidebar: true,
      splitSessionIds: ['s1', 's2'],
      onSplitSessionIdsChange,
    });
    await flush();
    onSplitSessionIdsChange.mockClear();

    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="load-standalone-session"]',
        )
        ?.click();
    });
    await flush();

    expect(onSplitSessionIdsChange).not.toHaveBeenCalledWith([]);
    await act(async () => {
      load.reject(notStandalone);
      await Promise.resolve();
    });
    await flush();

    expect(onSplitSessionIdsChange).not.toHaveBeenCalledWith([]);
    expect(
      container.querySelector('[data-testid="split-view-page"]'),
    ).not.toBeNull();
  });

  it('notifies external callers when split session ids change inside WebShell', async () => {
    const onSplitSessionIdsChange = vi.fn();
    const { container, rerender } = renderApp({
      sidebar: false,
      splitSessionIds: ['s1'],
      onSplitSessionIdsChange,
    });
    await flush();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="split-report-panes"]')
        ?.click();
      await Promise.resolve();
    });

    expect(onSplitSessionIdsChange).toHaveBeenCalledWith(['s1', 's2', 's3']);
    expect(
      container.querySelector('[data-testid="split-initial"]')?.textContent,
    ).toBe('s1');

    rerender({
      sidebar: false,
      splitSessionIds: ['s1', 's2', 's3'],
      onSplitSessionIdsChange,
    });
    await flush();
    expect(
      container.querySelector('[data-testid="split-initial"]')?.textContent,
    ).toBe('s1,s2,s3');
  });

  it('notifies external callers when uncontrolled split session ids change', async () => {
    const onSplitSessionIdsChange = vi.fn();
    const shellRef = createRef<WebShellApi>();
    const { container } = renderApp({
      sidebar: false,
      onSplitSessionIdsChange,
      shellRef,
    });
    await flush();

    await act(async () => {
      shellRef.current?.openSplitView();
      await Promise.resolve();
    });
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="split-report-panes"]')
        ?.click();
      await Promise.resolve();
    });

    expect(onSplitSessionIdsChange).toHaveBeenCalledWith(['s1', 's2', 's3']);
  });

  it('opens the split view from the external shell ref like the sidebar button', async () => {
    let shellApi: WebShellApi | null = null;
    const { container } = renderApp({
      sidebar: false,
      shellRef: (api) => {
        shellApi = api;
      },
    });
    await flush();

    expect(container.querySelector('[data-testid="sidebar"]')).toBeNull();

    await act(async () => {
      shellApi?.openSplitView();
      await Promise.resolve();
    });
    expect(
      container.querySelector('[data-testid="split-view-page"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="split-initial"]')?.textContent,
    ).toBe('session-1');
  });

  it('submits allow_once for a native structured edit approval accept', async () => {
    let shellApi: WebShellApi | null = null;
    const { rerender } = renderApp({
      hostOwnsEditDiffPreview: true,
      shellRef: (api) => {
        shellApi = api;
      },
    });
    await flush();

    // Edit approval options arrive in the wire order built by
    // toPermissionOptions: allow_always first. The allow_once preference in
    // respondToPendingPermission is the only thing keeping a single native
    // Accept from submitting "Allow All Edits".
    await act(async () => {
      testState.blocks = [
        makePendingPermissionBlock({
          toolName: 'run_shell_command',
          kind: 'execute',
          content: [
            {
              type: 'diff',
              path: 'file.ts',
              oldText: 'before',
              newText: 'after',
            },
          ],
          options: [
            {
              optionId: 'proceed_always',
              label: 'Allow All Edits',
              raw: { kind: 'allow_always' },
            },
            {
              optionId: 'proceed_once',
              label: 'Allow',
              raw: { kind: 'allow_once' },
            },
            {
              optionId: 'cancel',
              label: 'Reject',
              raw: { kind: 'reject_once' },
            },
          ],
        }),
      ];
      rerender();
      await Promise.resolve();
    });
    await flush();
    expect(
      document.querySelector('[data-testid="approval-overlay"]'),
    ).not.toBeNull();

    let resolved: boolean | undefined;
    await act(async () => {
      resolved = await shellApi?.respondToPendingPermission('req-1', 'allow');
      await Promise.resolve();
    });
    await flush();

    expect(resolved).toBe(true);
    expect(mockSessionActions.submitPermission).toHaveBeenCalledTimes(1);
    expect(mockSessionActions.submitPermission).toHaveBeenCalledWith(
      'req-1',
      'proceed_once',
    );
  });

  // R3-15: the exact-request-id gate was only ever crossed with a matching id.
  // The host votes by id precisely so a stale native diff — one left over from
  // an approval that has already moved on — cannot resolve the current
  // request; nothing pinned the refusal.
  it('refuses a native edit approval vote bound to a different request id', async () => {
    let shellApi: WebShellApi | null = null;
    const { rerender } = renderApp({
      hostOwnsEditDiffPreview: true,
      shellRef: (api) => {
        shellApi = api;
      },
    });
    await flush();

    await act(async () => {
      testState.blocks = [
        makePendingPermissionBlock({
          toolName: 'run_shell_command',
          kind: 'execute',
          content: [
            {
              type: 'diff',
              path: 'file.ts',
              oldText: 'before',
              newText: 'after',
            },
          ],
          options: [
            {
              optionId: 'proceed_once',
              label: 'Allow',
              raw: { kind: 'allow_once' },
            },
            {
              optionId: 'cancel',
              label: 'Reject',
              raw: { kind: 'reject_once' },
            },
          ],
        }),
      ];
      rerender();
      await Promise.resolve();
    });
    await flush();

    let resolved: boolean | undefined;
    await act(async () => {
      resolved = await shellApi?.respondToPendingPermission(
        'req-stale',
        'allow',
      );
      await Promise.resolve();
    });
    await flush();

    expect(resolved).toBe(false);
    expect(mockSessionActions.submitPermission).not.toHaveBeenCalled();

    // The pending approval is untouched and the matching id still votes.
    await act(async () => {
      resolved = await shellApi?.respondToPendingPermission('req-1', 'allow');
      await Promise.resolve();
    });
    await flush();

    expect(resolved).toBe(true);
    expect(mockSessionActions.submitPermission).toHaveBeenCalledWith(
      'req-1',
      'proceed_once',
    );
  });

  it('does not let stale split classification replace a newer direct open', async () => {
    const classification = deferred<never>();
    mockWorkspace.capabilities = {
      features: ['standalone_sessions_v1'],
      workspaces: [
        {
          id: 'primary',
          cwd: '/tmp/project',
          primary: true,
          trusted: true,
        },
      ],
    } as typeof mockWorkspace.capabilities;
    mockWorkspace.client.getStandaloneSession.mockReturnValueOnce(
      classification.promise,
    );
    const { container } = renderApp();
    await flush();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="open-sessions-overview"]',
        )
        ?.click();
      await Promise.resolve();
    });
    await act(async () => {
      testState.latestSessionOverviewProps?.onOpenSplit?.(['older-session']);
      await vi.waitFor(() => {
        expect(mockWorkspace.client.getStandaloneSession).toHaveBeenCalledWith(
          'older-session',
        );
      });
    });
    act(() => {
      testState.latestSessionOverviewProps?.onOpenSession?.(
        'session-2',
        '/tmp/project',
      );
    });
    await flush();

    expect(
      container.querySelector('[data-testid="split-view-page"]'),
    ).toBeNull();

    await act(async () => {
      classification.reject(
        new DaemonHttpError(
          404,
          { code: 'standalone_session_not_found' },
          'not found',
        ),
      );
      await Promise.resolve();
    });

    expect(
      container.querySelector('[data-testid="split-view-page"]'),
    ).toBeNull();
    expect(loadSplitSessions()).toEqual([]);
  });

  it('does not let stale split classification replace workflows', async () => {
    const classification = deferred<never>();
    mockWorkspace.capabilities = {
      features: ['standalone_sessions_v1'],
      workspaces: [
        {
          id: 'primary',
          cwd: '/tmp/project',
          primary: true,
          trusted: true,
          workflowsEnabled: true,
        },
      ],
    } as typeof mockWorkspace.capabilities;
    mockConnection.supportedCommands = { workflowsEnabled: true };
    mockWorkspace.client.getStandaloneSession.mockReturnValueOnce(
      classification.promise,
    );
    const { container } = renderApp();
    await flush();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="open-sessions-overview"]',
        )
        ?.click();
      await Promise.resolve();
    });
    await act(async () => {
      testState.latestSessionOverviewProps?.onOpenSplit?.(['older-session']);
      await vi.waitFor(() => {
        expect(mockWorkspace.client.getStandaloneSession).toHaveBeenCalledWith(
          'older-session',
        );
      });
    });

    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('/workflows');
      await Promise.resolve();
    });
    await flush();
    expect(
      container.querySelector('[data-testid="workflow-runs-page"]'),
    ).not.toBeNull();

    await act(async () => {
      classification.reject(
        new DaemonHttpError(
          404,
          { code: 'standalone_session_not_found' },
          'not found',
        ),
      );
      await Promise.resolve();
    });

    expect(
      container.querySelector('[data-testid="split-view-page"]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-testid="workflow-runs-page"]'),
    ).not.toBeNull();
  });

  it('does not let stale split classification replace a sidebar session load', async () => {
    const classification = deferred<never>();
    mockWorkspace.capabilities = {
      features: ['standalone_sessions_v1'],
      workspaces: [
        {
          id: 'primary',
          cwd: '/tmp/project',
          primary: true,
          trusted: true,
        },
      ],
    } as typeof mockWorkspace.capabilities;
    mockWorkspace.client.getStandaloneSession.mockReturnValueOnce(
      classification.promise,
    );
    const { container } = renderApp();
    await flush();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="open-sessions-overview"]',
        )
        ?.click();
      await Promise.resolve();
    });
    await act(async () => {
      testState.latestSessionOverviewProps?.onOpenSplit?.(['older-session']);
      await vi.waitFor(() => {
        expect(mockWorkspace.client.getStandaloneSession).toHaveBeenCalledWith(
          'older-session',
        );
      });
    });
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="load-session"]')
        ?.click();
      await Promise.resolve();
    });
    await flush();

    await act(async () => {
      classification.reject(
        new DaemonHttpError(
          404,
          { code: 'standalone_session_not_found' },
          'not found',
        ),
      );
      await Promise.resolve();
    });

    expect(mockSessionActions.loadSession).toHaveBeenCalledWith(
      'session-2',
      expect.any(Object),
    );
    expect(
      container.querySelector('[data-testid="split-view-page"]'),
    ).toBeNull();
    expect(loadSplitSessions()).toEqual([]);
  });

  it('requests controlled split ids from the external shell ref', async () => {
    const onSplitSessionIdsChange = vi.fn();
    const shellRef = createRef<WebShellApi>();
    const { container } = renderApp({
      sidebar: false,
      splitSessionIds: [],
      onSplitSessionIdsChange,
      shellRef,
    });
    await flush();

    await act(async () => {
      shellRef.current?.openSplitView();
      await Promise.resolve();
    });

    expect(onSplitSessionIdsChange).toHaveBeenCalledWith(['session-1']);
    expect(
      container.querySelector('[data-testid="split-view-page"]'),
    ).toBeNull();
  });

  it('does not request controlled split ids from a standalone shell context', async () => {
    mockConnection.sessionContext = { kind: 'standalone' };
    mockConnection.workspaceCwd = '';
    const onSplitSessionIdsChange = vi.fn();
    const shellRef = createRef<WebShellApi>();
    renderApp({
      sidebar: false,
      splitSessionIds: [],
      onSplitSessionIdsChange,
      shellRef,
    });
    await flush();

    act(() => {
      shellRef.current?.openSplitView();
    });
    await flush();

    expect(onSplitSessionIdsChange).not.toHaveBeenCalled();
  });

  it('assigns and clears the external shell object ref', async () => {
    const shellRef = createRef<WebShellApi>();
    const { unmount } = renderApp({
      sidebar: false,
      shellRef,
    });
    await flush();

    expect(shellRef.current).not.toBeNull();

    unmount();

    expect(shellRef.current).toBeNull();
  });

  it('creates a side task from the external shell ref', async () => {
    mockConnection.capabilities.features = ['session_side_task'];
    mockWorkspace.client.createSideTaskSession.mockResolvedValueOnce({
      sessionId: 'side-session-1',
      clientId: 'side-client-1',
      displayName: 'Side task',
    });
    const shellRef = createRef<WebShellApi>();
    const { container } = renderApp({ shellRef });
    await flush();

    let created = false;
    act(() => {
      created = shellRef.current?.createSideTask() ?? false;
    });

    expect(created).toBe(true);
    expect(container.querySelector('button[title="Side task"]')).not.toBeNull();
    await flush();
    expect(sessionCatalogController.sessionCreated).toHaveBeenCalledWith(
      '/tmp/project',
      'side-session-1',
    );
  });

  it('forwards model policy through the artifact panel', async () => {
    mockConnection.capabilities.features = ['session_side_task'];
    const shellRef = createRef<WebShellApi>();
    const modelManagement = { allowAdd: false, allowDelete: true };
    renderApp({ shellRef, modelManagement });
    await flush();
    act(() => {
      shellRef.current?.createSideTask();
    });
    await flush();
    expect(testState.latestArtifactPanelProps?.modelManagement).toEqual(
      modelManagement,
    );
  });

  it.each([false, true])(
    'drops a refused side-task initial prompt from its session (away=%s)',
    async (away) => {
      mockConnection.capabilities.features = ['session_side_task'];
      testState.captureArtifactPanelOnly = true;
      const shellRef = createRef<WebShellApi>();
      const { rerender } = renderApp({ shellRef });
      await flush();
      act(() => {
        shellRef.current?.createSideTask('/auth');
      });
      await flush();
      const panel = testState.latestArtifactPanelProps!;
      const tab = panel.tabs.find((item) => item.kind === 'side_task');
      expect(tab).toMatchObject({ initialPrompt: '/auth' });
      const refuse = panel.onSideTaskInitialPromptRefused!;
      expect(refuse).toBeTypeOf('function');
      const switchSession = async (sessionId: string) => {
        mockConnection.loadingTranscript = true;
        mockConnection.sessionId = sessionId;
        testState.ownerVersion += 1;
        rerender({ shellRef, modelManagement: { allowAdd: false } });
        await flush();
        mockConnection.loadingTranscript = false;
        rerender({ shellRef, modelManagement: { allowAdd: false } });
        await flush();
      };
      if (away) await switchSession('session-2');
      act(() => refuse(tab!.id));
      await flush();
      if (!away) {
        expect(
          testState.latestArtifactPanelProps?.tabs.find(
            (item) => item.id === tab!.id,
          ),
        ).toMatchObject({ initialPrompt: undefined });
        await switchSession('session-2');
      }
      await switchSession('session-1');
      rerender({ shellRef, modelManagement: { allowAdd: true } });
      await flush();
      expect(
        testState.latestArtifactPanelProps?.tabs.find(
          (item) => item.id === tab!.id,
        ),
      ).toMatchObject({ initialPrompt: undefined });
      testState.captureArtifactPanelOnly = false;
      rerender({ shellRef, modelManagement: { allowAdd: true } });
      await flush();
      expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
    },
  );

  it('keeps an in-flight side task across a round-trip session switch', async () => {
    mockConnection.capabilities.features = ['session_side_task'];
    window.localStorage.setItem(
      'qwen-code-web-shell-right-panel-state',
      JSON.stringify({
        '/tmp/project\0session-1': {
          open: true,
          activeTabId: 'terminal:stored',
          tabs: [
            {
              id: 'terminal:stored',
              kind: 'terminal',
              title: 'Terminal',
              workspaceCwd: '/tmp/project',
            },
          ],
        },
      }),
    );
    const creation = deferred<{
      sessionId: string;
      clientId: string;
      displayName?: string;
    }>();
    mockWorkspace.client.createSideTaskSession.mockReturnValueOnce(
      creation.promise,
    );
    const shellRef = createRef<WebShellApi>();
    const rightPanel = { items: ['sideTask', 'terminal'] as const };
    const { container, rerender } = renderApp({ shellRef, rightPanel });
    await flush();

    act(() => {
      shellRef.current?.createSideTask();
    });
    await flush();
    expect(mockWorkspace.client.createSideTaskSession).toHaveBeenCalledOnce();

    mockConnection.loadingTranscript = true;
    mockConnection.sessionId = 'session-2';
    testState.ownerVersion += 1;
    rerender();
    await flush();
    mockConnection.loadingTranscript = false;
    rerender();
    await flush();

    await act(async () => {
      creation.resolve({
        sessionId: 'side-session-1',
        clientId: 'side-client-1',
      });
      await creation.promise;
    });
    await flush();

    expect(
      JSON.parse(
        window.localStorage.getItem('qwen-code-web-shell-right-panel-state') ??
          '{}',
      )['/tmp/project\0session-1']?.tabs.map((tab: { id: string }) => tab.id),
    ).toEqual(['terminal:stored', expect.stringMatching(/^side-task:draft:/)]);

    mockConnection.loadingTranscript = true;
    mockConnection.sessionId = 'session-1';
    testState.ownerVersion += 1;
    rerender();
    await flush();
    mockConnection.loadingTranscript = false;
    rerender();
    await flush();

    expect(container.querySelector('button[title="Side task"]')).not.toBeNull();
    expect(mockWorkspace.client.createSideTaskSession).toHaveBeenCalledOnce();

    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Close Side task"]',
        )
        ?.click();
    });
    await flush();
    mockConnection.capabilities.features = [
      'session_side_task',
      'web_terminal',
    ];
    rerender({ shellRef, rightPanel });
    await flush();
    await flush();
    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Toggle right panel"]',
        )
        ?.click();
    });
    await flush();

    expect(container.querySelector('button[title="Side task"]')).toBeNull();
    expect(
      container.querySelector('[data-terminal-id="terminal:stored"]'),
    ).not.toBeNull();
  });

  it('keeps an in-flight side task across a disconnect', async () => {
    mockConnection.capabilities.features = ['session_side_task'];
    const creation = deferred<{
      sessionId: string;
      clientId: string;
      displayName?: string;
    }>();
    mockWorkspace.client.createSideTaskSession.mockReturnValueOnce(
      creation.promise,
    );
    const shellRef = createRef<WebShellApi>();
    const { container, rerender } = renderApp({ shellRef });
    await flush();

    act(() => {
      shellRef.current?.createSideTask();
    });
    await flush();
    mockConnection.status = 'disconnected';
    rerender();
    await flush();

    await act(async () => {
      creation.resolve({
        sessionId: 'side-session-1',
        clientId: 'side-client-1',
      });
      await creation.promise;
    });
    mockConnection.status = 'connected';
    rerender();
    await flush();
    await flush();

    expect(container.querySelector('button[title="Side task"]')).not.toBeNull();
  });

  it('opens the Session Overview from the external shell ref like the sidebar button', async () => {
    let shellApi: WebShellApi | null = null;
    const { container } = renderApp({
      sidebar: false,
      shellRef: (api) => {
        shellApi = api;
      },
    });
    await flush();

    expect(container.querySelector('[data-testid="sidebar"]')).toBeNull();

    await act(async () => {
      shellApi?.openSessionOverview();
      await Promise.resolve();
    });

    const panel = container.querySelector('[data-testid="inline-panel"]');
    expect(panel).not.toBeNull();
    expect(panel?.getAttribute('aria-label')).toBe('Session Overview');
    expect(testState.latestSessionOverviewProps?.manageLiveState).toBe(false);
  });

  it('forces the compact session drawer from the external shell ref', async () => {
    const shellRef = createRef<WebShellApi>();
    const { container } = renderApp({ sidebar: true, shellRef });
    await flush();

    await act(async () => {
      shellRef.current?.openSessionDrawer();
      await Promise.resolve();
    });

    const drawer = container.querySelector(
      '[data-sidebar-shell][role="dialog"]',
    );
    expect(drawer).not.toBeNull();
    expect(drawer?.className).toContain('mobileDrawerForced');
  });

  it('closes the forced compact drawer from the sidebar control', async () => {
    const shellRef = createRef<WebShellApi>();
    const { container } = renderApp({ sidebar: true, shellRef });
    await flush();

    await act(async () => {
      shellRef.current?.openSessionDrawer();
      await Promise.resolve();
    });
    expect(
      container.querySelector('[data-sidebar-shell][role="dialog"]'),
    ).not.toBeNull();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="close-mobile-sidebar"]',
        )
        ?.click();
      await Promise.resolve();
    });

    expect(
      container.querySelector('[data-sidebar-shell][role="dialog"]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-sidebar-shell]')?.className,
    ).not.toContain('mobileDrawerForced');
  });

  it('does not open or lock scrolling when the sidebar is disabled', async () => {
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'auto';

    try {
      const shellRef = createRef<WebShellApi>();
      const { container } = renderApp({ sidebar: false, shellRef });
      await flush();

      await act(async () => {
        shellRef.current?.openSessionDrawer();
        await Promise.resolve();
      });

      expect(container.querySelector('[data-sidebar-shell]')).toBeNull();
      expect(container.querySelector('[role="dialog"]')).toBeNull();
      expect(document.body.style.overflow).toBe('auto');
    } finally {
      document.body.style.overflow = previousOverflow;
    }
  });

  it('closes a forced compact drawer when the sidebar becomes disabled', async () => {
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'auto';
    const shellRef = createRef<WebShellApi>();
    const { container, rerender, unmount } = renderApp({
      sidebar: true,
      shellRef,
    });

    try {
      await flush();
      await act(async () => {
        shellRef.current?.openSessionDrawer();
        await Promise.resolve();
      });

      expect(
        container.querySelector('[data-sidebar-shell][role="dialog"]'),
      ).not.toBeNull();
      expect(document.body.style.overflow).toBe('hidden');

      rerender({ sidebar: false, shellRef });
      await flush();

      expect(container.querySelector('[data-sidebar-shell]')).toBeNull();
      expect(container.querySelector('[role="dialog"]')).toBeNull();
      expect(document.body.style.overflow).toBe('auto');
    } finally {
      unmount();
      document.body.style.overflow = previousOverflow;
    }
  });

  it.each(['api', 'session-menu'])(
    'dismisses a forced compact drawer before opening split view via %s',
    async (entry) => {
      const shellRef = createRef<WebShellApi>();
      const { container } = renderApp({ sidebar: true, shellRef });
      await flush();

      await act(async () => {
        shellRef.current?.openSessionDrawer();
        await Promise.resolve();
      });
      expect(
        container.querySelector('[data-sidebar-shell][role="dialog"]'),
      ).not.toBeNull();

      await act(async () => {
        if (entry === 'api') {
          shellRef.current?.openSplitView();
        } else {
          container
            .querySelector<HTMLButtonElement>('[data-testid="add-split-s1"]')!
            .click();
        }
        await Promise.resolve();
      });
      await flush();

      expect(
        container.querySelector('[data-testid="split-view-page"]'),
      ).not.toBeNull();
      expect(
        container.querySelector('[data-sidebar-shell][role="dialog"]'),
      ).toBeNull();
      expect(
        container.querySelector('[data-sidebar-shell]')?.className,
      ).not.toContain('mobileDrawerForced');
      expect(document.body.style.overflow).not.toBe('hidden');
    },
  );

  it('dismisses a forced compact drawer before opening the Session Overview', async () => {
    const shellRef = createRef<WebShellApi>();
    const { container } = renderApp({ sidebar: true, shellRef });
    await flush();

    await act(async () => {
      shellRef.current?.openSessionDrawer();
      await Promise.resolve();
    });
    expect(
      container.querySelector('[data-sidebar-shell][role="dialog"]'),
    ).not.toBeNull();

    await act(async () => {
      shellRef.current?.openSessionOverview();
      await Promise.resolve();
    });

    const panel = container.querySelector('[data-testid="inline-panel"]');
    expect(panel).not.toBeNull();
    expect(panel?.getAttribute('aria-label')).toBe('Session Overview');
    expect(
      container.querySelector('[data-sidebar-shell][role="dialog"]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-sidebar-shell]')?.className,
    ).not.toContain('mobileDrawerForced');
    expect(document.body.style.overflow).not.toBe('hidden');
  });

  it('returns a forced compact drawer to viewport control when dismissed', async () => {
    const shellRef = createRef<WebShellApi>();
    const { container } = renderApp({ sidebar: true, shellRef });
    await flush();

    await act(async () => {
      shellRef.current?.openSessionDrawer();
      await Promise.resolve();
    });
    expect(
      container.querySelector('[data-sidebar-shell]')?.className,
    ).toContain('mobileDrawerForced');

    await act(async () => {
      container
        .querySelector<HTMLElement>(
          '[data-sidebar-shell] > div[aria-hidden="true"]',
        )
        ?.click();
      await Promise.resolve();
    });

    expect(
      container.querySelector('[data-sidebar-shell]')?.className,
    ).not.toContain('mobileDrawerForced');
    expect(
      container.querySelector('[data-sidebar-shell][role="dialog"]'),
    ).toBeNull();
  });

  it('returns to chat and clears the current page when opening the compact drawer', async () => {
    const shellRef = createRef<WebShellApi>();
    const { container } = renderApp({ sidebar: true, shellRef });
    await flush();

    await act(async () => {
      shellRef.current?.openSessionOverview();
      await Promise.resolve();
    });
    expect(
      container.querySelector('[data-testid="inline-panel"]'),
    ).not.toBeNull();

    await act(async () => {
      shellRef.current?.openSessionDrawer();
      await Promise.resolve();
    });
    expect(container.querySelector('[data-testid="inline-panel"]')).toBeNull();

    await act(async () => {
      shellRef.current?.openSplitView();
      await Promise.resolve();
    });
    expect(
      container.querySelector('[data-testid="split-view-page"]'),
    ).not.toBeNull();

    await act(async () => {
      shellRef.current?.openSessionDrawer();
      await Promise.resolve();
    });
    expect(
      container.querySelector('[data-testid="split-view-page"]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-sidebar-shell][role="dialog"]'),
    ).not.toBeNull();
  });

  it('clears a forced compact drawer after the embedded container becomes wide', async () => {
    const observers = new Map<Element, ResizeObserverCallback>();
    const originalResizeObserver = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class {
      constructor(private readonly callback: ResizeObserverCallback) {}
      observe(element: Element) {
        observers.set(element, this.callback);
      }
      unobserve(element: Element) {
        observers.delete(element);
      }
      disconnect() {}
    } as typeof ResizeObserver;
    try {
      const shellRef = createRef<WebShellApi>();
      const { container } = renderApp({ sidebar: true, shellRef });
      await flush();
      const layout = container.querySelector(
        '[data-sidebar-shell]',
      )!.parentElement!;
      const shellRoot = container.querySelector('[data-web-shell-root]')!;
      const resize = observers.get(layout)!;
      Object.defineProperty(layout, 'clientWidth', {
        configurable: true,
        value: 560,
      });
      await act(async () => {
        resize([], {} as ResizeObserver);
      });
      expect(shellRoot.hasAttribute('data-compact-sidebar')).toBe(true);
      await act(async () => {
        shellRef.current?.openSessionDrawer();
      });
      expect(
        container.querySelector('[data-sidebar-shell]')?.className,
      ).toContain('mobileDrawerForced');

      Object.defineProperty(layout, 'clientWidth', { value: 1000 });
      await act(async () => {
        resize([], {} as ResizeObserver);
      });
      expect(shellRoot.hasAttribute('data-compact-sidebar')).toBe(false);
      expect(
        container.querySelector('[data-sidebar-shell]')?.className,
      ).not.toContain('mobileDrawerForced');
      expect(
        container.querySelector('[data-sidebar-shell][role="dialog"]'),
      ).toBeNull();
    } finally {
      globalThis.ResizeObserver = originalResizeObserver;
    }
  });

  it('keeps a dialog opened over the drawer touch-scrollable', async () => {
    // The drawer installs a document-level touchmove blocker whose allowlist
    // used to cover only [data-sidebar-shell]. Dialogs portal outside that
    // subtree, so on a phone every dialog opened from the drawer lost touch
    // scrolling outright — Add Workspace included, which left its confirm
    // buttons unreachable (#14184). Rotating to landscape closed the drawer
    // and dropped the blocker, which is why scrolling appeared to come back.
    const shellRef = createRef<WebShellApi>();
    const { container } = renderApp({ sidebar: true, shellRef });
    await flush();

    await act(async () => {
      shellRef.current?.openSessionDrawer();
      await Promise.resolve();
    });
    const drawer = container.querySelector('[data-sidebar-shell]');
    expect(drawer).not.toBeNull();
    expect(document.body.style.overflow).toBe('hidden');

    act(() => {
      testState.latestChatEditorProps?.onToggleShortcuts?.();
    });
    await flush();

    const dialog = container.querySelector('[data-web-shell-dialog]');
    expect(dialog).not.toBeNull();

    const swipe = (target: EventTarget | null) => {
      const event = new Event('touchmove', { bubbles: true, cancelable: true });
      target?.dispatchEvent(event);
      return event.defaultPrevented;
    };

    expect(swipe(dialog)).toBe(false);
    // A real phone gesture starts on a descendant of the marker — the panel
    // itself is not what scrolls — so pin the closest() walk, not just the
    // marker element.
    const dialogChild = dialog?.firstElementChild ?? null;
    expect(dialogChild).not.toBeNull();
    expect(swipe(dialogChild)).toBe(false);
    expect(swipe(drawer)).toBe(false);
    // The page behind the drawer must stay locked.
    expect(swipe(document.body)).toBe(true);
  });

  it('allows touch scrolling and preserves the sidebar drawer on Escape while a session action sheet or dropdown menu is open', async () => {
    const shellRef = createRef<WebShellApi>();
    const { container } = renderApp({ sidebar: true, shellRef });
    await flush();

    await act(async () => {
      shellRef.current?.openSessionDrawer();
      await Promise.resolve();
    });
    const drawer = container.querySelector(
      '[data-sidebar-shell][role="dialog"]',
    );
    expect(drawer).not.toBeNull();

    // Simulate a portaled SessionActionSheet and DropdownMenu mounted outside
    // [data-sidebar-shell].
    const sheet = document.createElement('div');
    sheet.setAttribute('data-web-shell-session-action-sheet', '');
    sheet.setAttribute('data-state', 'open');
    const sheetChild = document.createElement('div');
    sheet.appendChild(sheetChild);
    const menu = document.createElement('div');
    menu.setAttribute('data-slot', 'dropdown-menu-content');
    menu.setAttribute('data-state', 'open');
    const menuChild = document.createElement('div');
    menu.appendChild(menuChild);
    document.body.append(sheet, menu);

    try {
      const swipe = (target: EventTarget | null) => {
        const event = new Event('touchmove', {
          bubbles: true,
          cancelable: true,
        });
        target?.dispatchEvent(event);
        return event.defaultPrevented;
      };

      expect(swipe(sheet)).toBe(false);
      expect(swipe(sheetChild)).toBe(false);
      expect(swipe(menu)).toBe(false);
      expect(swipe(menuChild)).toBe(false);

      // Escape fired from the underlying sidebar trigger must not close the
      // mobile sidebar drawer while the session action sheet or dropdown menu
      // is open.
      act(() => {
        drawer!.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
        );
      });
      await flush();
      expect(
        container.querySelector('[data-sidebar-shell][role="dialog"]'),
      ).not.toBeNull();

      sheet.remove();
      act(() => {
        drawer!.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
        );
      });
      await flush();
      expect(
        container.querySelector('[data-sidebar-shell][role="dialog"]'),
      ).not.toBeNull();

      // Once every overlay is gone, Escape closes the sidebar drawer itself.
      menu.remove();
      act(() => {
        drawer!.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
        );
      });
      await flush();
      expect(
        container.querySelector('[data-sidebar-shell][role="dialog"]'),
      ).toBeNull();
    } finally {
      sheet.remove();
      menu.remove();
    }
  });

  it('keeps the real session search scrollable and dismissible over the drawer', async () => {
    const shellRef = createRef<WebShellApi>();
    const { container } = renderApp({ sidebar: true, shellRef });
    await flush();

    await act(async () => {
      shellRef.current?.openSessionDrawer();
      await Promise.resolve();
    });
    expect(container.querySelector('[data-sidebar-shell]')).not.toBeNull();

    // The sidebar is mocked in this harness, so mount the real dialog beside
    // it: the App drawer guards are document-level and apply to any focusable
    // node outside the shell, exactly like the portaled dialog in production.
    const searchContainer = document.createElement('div');
    document.body.appendChild(searchContainer);
    const searchRoot = createRoot(searchContainer);
    mounted.push({ root: searchRoot, container: searchContainer });
    const onClose = vi.fn();
    await act(async () => {
      searchRoot.render(
        <I18nProvider language="en">
          <SessionSearchDialog
            client={undefined}
            workspaces={[{ cwd: '/workspace', displayName: 'Workspace' }]}
            initialSessions={[
              {
                sessionId: 'drawer-search',
                displayName: 'Drawer search',
                workspaceCwd: '/workspace',
              } as DaemonSessionSummary,
            ]}
            primaryWorkspaceCwd="/workspace"
            includeStandalone={false}
            organizationEnabled={false}
            qualified={false}
            catalogKey=""
            restoreFocus={null}
            onClose={onClose}
            onSelect={vi.fn()}
            onQueryChange={vi.fn()}
          />
        </I18nProvider>,
      );
    });

    const dialog = document
      .querySelector<HTMLElement>('[role="listbox"]')
      ?.closest<HTMLElement>('[role="dialog"]');
    expect(dialog).not.toBeNull();
    const row = dialog!.querySelector<HTMLElement>('[role="option"]');
    expect(row).not.toBeNull();

    // jsdom has no layout: give the result list real scroll geometry so
    // Radix's scroll lock sees a scrollable ancestor instead of cancelling
    // every touch gesture targeting it.
    const list =
      dialog!.querySelector<HTMLElement>('[role="listbox"]')!.parentElement!;
    list.style.overflowY = 'auto';
    Object.defineProperty(list, 'scrollHeight', {
      configurable: true,
      value: 600,
    });
    Object.defineProperty(list, 'clientHeight', {
      configurable: true,
      value: 200,
    });
    const touch = (type: string, clientY: number, target: EventTarget) => {
      const event = new Event(type, { bubbles: true, cancelable: true });
      const point = [{ clientX: 10, clientY }];
      for (const property of ['touches', 'changedTouches']) {
        Object.defineProperty(event, property, { value: point });
      }
      target.dispatchEvent(event);
      return event;
    };
    act(() => {
      touch('touchstart', 300, row!);
    });
    let swipeEvent!: Event;
    act(() => {
      swipeEvent = touch('touchmove', 200, row!);
    });
    expect(swipeEvent.defaultPrevented).toBe(false);

    const close = dialog!.querySelector<HTMLButtonElement>(
      'button[aria-label="close"]',
    )!;
    act(() => {
      close.focus();
      close.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Escape',
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    // Escape belongs to the dialog; the drawer behind it stays open.
    expect(onClose).toHaveBeenCalledOnce();
    expect(container.querySelector('[data-sidebar-shell]')).not.toBeNull();
  });

  it('starts a new session from the external shell ref and returns to chat', async () => {
    const shellRef = createRef<WebShellApi>();
    const { container } = renderApp({ sidebar: true, shellRef });
    await flush();

    await act(async () => {
      shellRef.current?.openSplitView();
      await Promise.resolve();
    });
    expect(
      container.querySelector('[data-testid="split-view-page"]'),
    ).not.toBeNull();

    vi.useFakeTimers();
    let created: boolean | undefined;
    await act(async () => {
      created = await shellRef.current?.createNewSession();
      vi.runOnlyPendingTimers();
    });

    expect(created).toBe(true);
    expect(mockSessionActions.clearSession).toHaveBeenCalledTimes(1);
    expect(
      container.querySelector('[data-testid="split-view-page"]'),
    ).toBeNull();
  });

  it('reports a failed external new-session attempt through its boolean result', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    mockSessionActions.clearSession.mockRejectedValueOnce(new Error('boom'));
    const shellRef = createRef<WebShellApi>();
    renderApp({ sidebar: true, shellRef });
    await flush();

    vi.useFakeTimers();
    let created: boolean | undefined;
    await act(async () => {
      created = await shellRef.current?.createNewSession();
      vi.runOnlyPendingTimers();
    });

    expect(created).toBe(false);
    expect(mockSessionActions.clearSession).toHaveBeenCalledTimes(1);
    expect(errorSpy).toHaveBeenCalledWith(
      '[web-shell]',
      'boom',
      expect.any(Error),
    );
  });

  it('returns to the Session Overview when leaving the split view', async () => {
    const { container } = renderApp();
    await flush();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="open-split-view"]')
        ?.click();
      await Promise.resolve();
    });
    expect(
      container.querySelector('[data-testid="split-view-page"]'),
    ).not.toBeNull();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="split-back"]')
        ?.click();
      await Promise.resolve();
    });
    // Split closed; the Session Overview panel is shown instead of the chat.
    expect(
      container.querySelector('[data-testid="split-view-page"]'),
    ).toBeNull();
    const panel = container.querySelector('[data-testid="inline-panel"]');
    expect(panel).not.toBeNull();
    expect(panel?.getAttribute('aria-label')).toBe('Session Overview');
  });

  it('notifies controlled callers when leaving the split view', async () => {
    const onSplitSessionIdsChange = vi.fn();
    const { container } = renderApp({
      sidebar: false,
      splitSessionIds: ['s1', 's2'],
      onSplitSessionIdsChange,
    });
    await flush();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="split-back"]')
        ?.click();
      await Promise.resolve();
    });

    expect(onSplitSessionIdsChange).toHaveBeenCalledWith([]);
    expect(
      container.querySelector('[data-testid="split-view-page"]'),
    ).toBeNull();
    expect(
      container
        .querySelector('[data-testid="inline-panel"]')
        ?.getAttribute('aria-label'),
    ).toBe('Session Overview');
  });

  it('preserves the pane set when leaving the split view and reopening it', async () => {
    const { container } = renderApp();
    await flush();

    // Open the split, then let SplitView report a live pane set (s1,s2,s3) back
    // to the App — the same way real add/remove mirrors up via onPanesChange.
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="open-split-view"]')
        ?.click();
      await Promise.resolve();
    });
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="split-report-panes"]')
        ?.click();
      await Promise.resolve();
    });

    // Leave the split (back to the overview)…
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="split-back"]')
        ?.click();
      await Promise.resolve();
    });
    expect(
      container.querySelector('[data-testid="split-view-page"]'),
    ).toBeNull();

    // …and reopen it from the toolbar. The reported panes must be restored, not
    // reset to empty / the current session (the regression this guards).
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="open-split-view"]')
        ?.click();
      await Promise.resolve();
    });
    expect(
      container.querySelector('[data-testid="split-initial"]')?.textContent,
    ).toBe('s1,s2,s3');
  });

  it('updates an open artifact tab from pane snapshots and keeps it after the pane clears', async () => {
    mockWorkspace.capabilities = {
      workspaceCwd: '/tmp/project',
      workspaces: [
        {
          id: 'primary',
          cwd: '/tmp/project',
          primary: true,
          trusted: true,
        },
      ],
    } as typeof mockWorkspace.capabilities;
    const { container } = renderApp();
    await flush();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="open-split-view"]')
        ?.click();
      await Promise.resolve();
    });
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="split-open-artifact"]')
        ?.click();
      await Promise.resolve();
    });
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="split-report-artifact"]',
        )
        ?.click();
      await Promise.resolve();
    });

    expect(document.body.textContent).toContain('Pane artifact');
    expect(document.body.textContent).toContain('10 B');

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="split-report-updated-artifact"]',
        )
        ?.click();
      await Promise.resolve();
    });

    expect(document.body.textContent).toContain('20 B');

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="split-report-changed-artifact"]',
        )
        ?.click();
      await Promise.resolve();
    });

    expect(document.body.textContent).toContain('changed');

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="split-clear-artifacts"]',
        )
        ?.click();
      await Promise.resolve();
    });

    // The pane snapshot is gone, but the extra pushed on open keeps the
    // still-open tab renderable instead of orphaning it.
    expect(document.body.textContent).toContain('Pane artifact');
    expect(document.body.textContent).toContain('10 B');
    expect(document.body.textContent).not.toContain('Artifact not found.');
  });

  it('routes a split pane scheduled task through its stamped workspace identity', async () => {
    mockWorkspace.capabilities = {
      workspaceCwd: '/tmp/project',
      workspaces: [
        {
          id: 'primary',
          cwd: '/tmp/project',
          primary: true,
          trusted: true,
        },
        {
          id: 'pane-ws',
          cwd: '/tmp/pane',
          primary: false,
          trusted: true,
        },
      ],
    } as typeof mockWorkspace.capabilities;
    mockWorkspaceActions.listScheduledTasks.mockResolvedValue([
      {
        id: 'pane-cron',
        name: 'Pane task',
        cron: '0 9 * * *',
        prompt: 'pane task prompt',
        recurring: true,
        enabled: true,
        createdAt: 1_700_000_000_000,
        lastFiredAt: null,
        nextRunAt: null,
        sessionId: null,
        runs: [],
      },
    ]);
    const { container } = renderApp();
    await flush();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="open-split-view"]')
        ?.click();
      await Promise.resolve();
    });
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="split-open-scheduled-task"]',
        )
        ?.click();
      await Promise.resolve();
    });

    expect(mockWorkspaceActions.listScheduledTasks).toHaveBeenCalledWith(
      'pane-ws',
    );
    expect(document.body.textContent).toContain('Pane task');
    expect(document.body.textContent).not.toContain(
      'This workspace may have been removed',
    );
  });

  it('routes a split pane review download through its stamped workspace identity', async () => {
    mockWorkspace.capabilities = {
      workspaceCwd: '/tmp/project',
      workspaces: [
        {
          id: 'primary',
          cwd: '/tmp/project',
          primary: true,
          trusted: true,
        },
        {
          id: 'pane-ws',
          cwd: '/tmp/pane',
          primary: false,
          trusted: true,
        },
      ],
    } as typeof mockWorkspace.capabilities;
    const paneFileStat = vi.fn().mockResolvedValue({
      sizeBytes: 5,
      modifiedMs: 1,
    });
    const paneReadBytes = vi.fn().mockResolvedValue({
      contentBase64: btoa('notes'),
      offset: 0,
      returnedBytes: 5,
      sizeBytes: 5,
    });
    const paneWorkspaceClient = {
      workspaceGit: vi.fn().mockResolvedValue({ branch: 'main' }),
      workspaceSkills: mockWorkspaceActions.loadSkillsStatus,
      workspaceGitHubPullRequests: vi.fn().mockResolvedValue({
        v: 1,
        workspaceCwd: '/tmp/pane',
        available: true,
        pullRequests: [],
      }),
      fileStat: paneFileStat,
      readWorkspaceFileBytes: paneReadBytes,
    };
    mockWorkspace.client.workspaceByCwd.mockImplementation(
      () => paneWorkspaceClient,
    );
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      value: vi.fn(() => 'blob:pane-review'),
    });
    Object.defineProperty(URL, 'revokeObjectURL', {
      configurable: true,
      value: vi.fn(),
    });
    const { container } = renderApp();
    await flush();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="open-split-view"]')
        ?.click();
      await Promise.resolve();
    });
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="split-open-review"]')
        ?.click();
      await Promise.resolve();
    });

    const download = Array.from(document.body.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Download',
    );
    expect(download).toBeDefined();
    await act(async () => {
      download?.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(mockWorkspace.client.workspaceByCwd).toHaveBeenCalledWith(
      '/tmp/pane',
    );
    expect(paneFileStat).toHaveBeenCalledWith('notes.md');
    expect(paneReadBytes).toHaveBeenCalledWith(
      'notes.md',
      expect.objectContaining({ offset: 0 }),
    );
  });

  it('keeps a main-session artifact tab renderable across a live-list gap and session switch', async () => {
    mockWorkspace.capabilities = {
      workspaceCwd: '/tmp/project',
      workspaces: [
        {
          id: 'primary',
          cwd: '/tmp/project',
          primary: true,
          trusted: true,
        },
      ],
    } as typeof mockWorkspace.capabilities;
    mockConnection.capabilities = {
      ...mockConnection.capabilities,
      features: ['session_artifacts'],
    };
    const mainArtifactRow = {
      id: 'main-artifact',
      kind: 'report',
      storage: 'memory',
      source: 'tool',
      status: 'available',
      title: 'Main artifact',
      updatedAt: '2026-07-10T00:00:00Z',
      sizeBytes: 10,
    };
    mockSessionActions.loadArtifacts.mockResolvedValue({
      artifacts: [mainArtifactRow],
    });
    const { container, rerender } = renderApp();
    await flush();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="open-split-view"]')
        ?.click();
      await Promise.resolve();
    });
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="split-open-main-artifact"]',
        )
        ?.click();
      await Promise.resolve();
    });

    expect(document.body.textContent).toContain('Main artifact');
    expect(document.body.textContent).toContain('10 B');

    // A transient disconnect keeps the last-good live Artifact snapshot and
    // the open-time row remains renderable through the gap.
    mockConnection.status = 'disconnected';
    await act(async () => {
      rerender();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(document.body.textContent).toContain('Main artifact');
    expect(document.body.textContent).not.toContain('Artifact not found.');

    // Reconnecting restores the live list and reconciles the cached copy.
    mockConnection.status = 'connected';
    await act(async () => {
      rerender();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(document.body.textContent).toContain('Main artifact');

    mockSessionActions.loadArtifacts.mockResolvedValue({ artifacts: [] });
    testState.workspaceEventSignals = {
      ...testState.workspaceEventSignals,
      artifactsVersion: 1,
    };
    await act(async () => {
      rerender();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(document.body.textContent).not.toContain('Artifact not found.');

    await act(async () => {
      mockConnection.sessionId = 'session-2';
      testState.ownerVersion += 1;
      rerender();
      await Promise.resolve();
    });
    expect(document.body.textContent).not.toContain('Main artifact');

    await act(async () => {
      mockConnection.sessionId = 'session-1';
      testState.ownerVersion += 1;
      rerender();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(document.body.textContent).toContain('Main artifact');
    expect(document.body.textContent).not.toContain('Artifact not found.');
  });

  it('delivers the main-session Artifact snapshot to the embedding host', async () => {
    mockConnection.capabilities = {
      ...mockConnection.capabilities,
      features: ['session_artifacts'],
    };
    const artifact = {
      id: 'host-artifact',
      kind: 'html',
      storage: 'workspace',
      source: 'tool',
      status: 'available',
      title: 'Host artifact',
      workspacePath: 'host.html',
      clientRetained: false,
      createdAt: '2026-09-02T00:00:00.000Z',
      updatedAt: '2026-09-02T00:00:00.000Z',
    };
    mockSessionActions.loadArtifacts.mockResolvedValue({
      artifacts: [artifact],
    });
    const onSessionArtifactsChange = vi.fn();
    renderApp({ onSessionArtifactsChange });
    await flush();

    expect(onSessionArtifactsChange).toHaveBeenCalledWith({
      reason: 'restore',
      sessionId: 'session-1',
      sequence: 1,
      artifacts: [artifact],
      artifactsByTurn: new Map(),
    });
    mockSessionActions.loadArtifacts.mockResolvedValue({ artifacts: [] });
  });

  it('localizes a registration failure toast for an export reported on the main view', async () => {
    // The main-view registration hook runs in App's own hook body, above the
    // I18nProvider App renders — this pins that its toast is still localized.
    mockConnection.capabilities = {
      ...mockConnection.capabilities,
      features: ['session_artifacts'],
    };
    const toastRequests: string[] = [];
    const listener = (event: Event) => {
      toastRequests.push(
        (event as CustomEvent<{ message: string }>).detail.message,
      );
    };
    window.addEventListener('qwen:toast-request', listener);
    try {
      // mockClear in the file's beforeEach keeps stale once-queues; reset the
      // two mocks this chain depends on so hydration cannot stall on residue.
      mockSessionActions.loadArtifacts.mockReset().mockResolvedValue({
        artifacts: [],
      });
      mockSessionActions.addArtifact
        .mockReset()
        .mockRejectedValue(new Error('daemon exploded'));
      testState.blocks = [
        {
          id: 'export-result',
          kind: 'assistant',
          text: 'Exported',
          meta: {
            source: 'slash_command',
            sessionArtifacts: [
              {
                kind: 'file',
                storage: 'workspace',
                title: 'qwen-code-export-2026-01-01T00-00-00-000Z.md',
                workspacePath: 'qwen-code-export-2026-01-01T00-00-00-000Z.md',
              },
            ],
          },
        },
      ];
      renderApp();
      await vi.waitFor(async () => {
        await flush();
        expect(mockSessionActions.addArtifact).toHaveBeenCalledTimes(1);
      });
      await flush();
      expect(toastRequests).toEqual([
        'Could not add exported artifact: daemon exploded',
      ]);
    } finally {
      window.removeEventListener('qwen:toast-request', listener);
      mockSessionActions.addArtifact.mockReset().mockResolvedValue({});
    }
  });

  it('scopes the main-view registration failure toast to the shell root (F1)', async () => {
    // The registration mount must sit INSIDE the portal-root provider App
    // returns: moved above it, the hook reads the null context default and
    // the dispatch loses its scope. A window listener cannot discriminate
    // (bubbling delivers both shapes), so pin the scope argument itself.
    mockConnection.capabilities = {
      ...mockConnection.capabilities,
      features: ['session_artifacts'],
    };
    mockSessionActions.loadArtifacts.mockReset().mockResolvedValue({
      artifacts: [],
    });
    mockSessionActions.addArtifact
      .mockReset()
      .mockRejectedValue(new Error('daemon exploded'));
    testState.blocks = [
      {
        id: 'export-result',
        kind: 'assistant',
        text: 'Exported',
        meta: {
          source: 'slash_command',
          sessionArtifacts: [
            {
              kind: 'file',
              storage: 'workspace',
              title: 'qwen-code-export-2026-01-01T00-00-00-000Z.md',
              workspacePath: 'qwen-code-export-2026-01-01T00-00-00-000Z.md',
            },
          ],
        },
      },
    ];
    try {
      renderApp();
      await vi.waitFor(async () => {
        await flush();
        expect(mockSessionActions.addArtifact).toHaveBeenCalledTimes(1);
      });
      await flush();
      const registrationToasts = testState.toastRequestScopes.filter(
        (entry) =>
          entry.message === 'Could not add exported artifact: daemon exploded',
      );
      expect(registrationToasts).toHaveLength(1);
      const scope = registrationToasts[0]!.scope;
      // App's provider value is the portal root it creates (marked with
      // data-web-shell-portal-root); above the provider the hook reads the
      // null context default instead.
      expect(scope).toBeInstanceOf(HTMLElement);
      expect(
        (scope as HTMLElement).hasAttribute('data-web-shell-portal-root'),
      ).toBe(true);
    } finally {
      mockSessionActions.addArtifact.mockReset().mockResolvedValue({});
    }
  });

  it('opens a split pane monitor in the right panel', async () => {
    const { container } = renderApp();
    await flush();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="open-split-view"]')
        ?.click();
      await Promise.resolve();
    });
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="split-open-monitor"]')
        ?.click();
      await Promise.resolve();
    });

    expect(
      document.body.querySelector('button[title="watch pane logs"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="split-view-page"]'),
    ).not.toBeNull();
  });

  it.each([true, undefined, false])(
    'respects host open ownership %s without swallowing native fallback',
    async (handled) => {
      const onRightPanelOpen = vi.fn(() => handled);
      const { container } = renderApp({ onRightPanelOpen });
      await flush();
      await act(async () => {
        container
          .querySelector<HTMLButtonElement>('[data-testid="open-split-view"]')
          ?.click();
      });
      act(() => {
        container
          .querySelector<HTMLButtonElement>(
            '[data-testid="split-open-attachment-one"]',
          )
          ?.click();
      });
      expect(onRightPanelOpen).toHaveBeenCalledWith(
        expect.objectContaining({ kind: 'attachment' }),
      );
      expect(
        document.body.querySelectorAll(
          'aside[aria-label="Right panel"] button[role="tab"]',
        ),
      ).toHaveLength(handled === false ? 1 : 0);
    },
  );

  it.each([
    { withHost: true, expected: true },
    { withHost: false, expected: false },
  ])(
    'derives host artifact-preview ownership from onRightPanelOpen (withHost=$withHost)',
    async ({ withHost, expected }) => {
      // Pins App's hostOwnsArtifactPreview = Boolean(onRightPanelOpen): the
      // main-transcript customization carries the flag only when a host
      // supplies the callback. The card's honoring of the flag is pinned by
      // the TurnOutputs DOM tests.
      renderApp(withHost ? { onRightPanelOpen: vi.fn(() => true) } : {});
      await flush();
      expect(testState.capturedHostOwnsArtifactPreview).toBe(expected);
    },
  );

  it('keeps same-name attachment tabs separate across split sessions', async () => {
    const { container } = renderApp();
    await flush();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="open-split-view"]')
        ?.click();
      await Promise.resolve();
    });
    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="split-open-attachment-one"]',
        )
        ?.click();
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="split-open-attachment-two"]',
        )
        ?.click();
    });

    expect(
      document.body.querySelectorAll(
        'aside[aria-label="Right panel"] button[role="tab"]',
      ),
    ).toHaveLength(2);
  });

  it('clears split pane artifact snapshots when switching sessions', async () => {
    mockWorkspace.capabilities = {
      workspaceCwd: '/tmp/project',
      workspaces: [
        {
          id: 'primary',
          cwd: '/tmp/project',
          primary: true,
          trusted: true,
        },
      ],
    } as typeof mockWorkspace.capabilities;
    const { container, rerender } = renderApp();
    await flush();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="open-split-view"]')
        ?.click();
      await Promise.resolve();
    });
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="split-report-artifact"]',
        )
        ?.click();
      await Promise.resolve();
    });
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="split-open-artifact"]')
        ?.click();
      await Promise.resolve();
    });

    expect(document.body.textContent).toContain('Pane artifact');
    expect(document.body.textContent).toContain('10 B');
    expect(document.body.textContent).not.toContain(
      'This workspace may have been removed',
    );

    await act(async () => {
      mockConnection.sessionId = 'session-2';
      rerender();
      await Promise.resolve();
    });

    expect(document.body.textContent).not.toContain('Pane artifact');
  });

  it('enters the split view from a ?split= URL and consumes the param', async () => {
    window.history.pushState({}, '', '/?split=s1,s2');
    try {
      const { container } = renderApp();
      await flush();
      expect(
        container.querySelector('[data-testid="split-view-page"]'),
      ).not.toBeNull();
      // The one-shot param is stripped so a reload/exit doesn't force it back.
      expect(window.location.search).toBe('');
    } finally {
      window.history.pushState({}, '', '/');
    }
  });

  it('notifies a controlled host when a notification closes split view', async () => {
    const onSplitSessionIdsChange = vi.fn();
    const target = new EventTarget();
    const { container } = renderApp(
      { splitSessionIds: ['s1', 's2'], onSplitSessionIdsChange },
      target,
    );
    await flush();
    expect(
      container.querySelector('[data-testid="split-view-page"]'),
    ).not.toBeNull();
    onSplitSessionIdsChange.mockClear();
    await act(async () => {
      target.dispatchEvent(
        new CustomEvent('qwen:open-session', {
          detail: {
            sessionId: 's2',
            sessionContext: { kind: 'workspace', cwd: '/target' },
          },
        }),
      );
      await Promise.resolve();
    });
    expect(onSplitSessionIdsChange).toHaveBeenCalledWith([]);
    expect(
      container.querySelector('[data-testid="split-view-page"]'),
    ).toBeNull();
  });

  it('restores composer focus when revealing the current session from split view', async () => {
    mockConnection.sessionContext = { kind: 'workspace', cwd: '/workspace' };
    mockConnection.workspaceCwd = '/workspace';
    mockConnection.status = 'connected';
    window.history.pushState({}, '', '/?split=s1,s2');
    try {
      const target = new EventTarget();
      const { container } = renderApp({}, target);
      await flush();
      expect(
        container.querySelector('[data-testid="split-view-page"]'),
      ).not.toBeNull();
      editorFocus.mockClear();
      await act(async () => {
        target.dispatchEvent(
          new CustomEvent('qwen:open-session', {
            detail: {
              sessionId: 'session-1',
              sessionContext: { kind: 'workspace', cwd: '/workspace' },
            },
          }),
        );
      });
      expect(
        container.querySelector('[data-testid="split-view-page"]'),
      ).toBeNull();
      expect(mockSessionActions.loadSession).not.toHaveBeenCalled();
      expect(editorFocus).toHaveBeenCalled();
    } finally {
      window.history.pushState({}, '', '/');
    }
  });

  it('opens a notification target in the main chat from split view', async () => {
    window.history.pushState({}, '', '/?split=s1,s2');
    try {
      const { container } = renderApp();
      await flush();
      expect(
        container.querySelector('[data-testid="split-view-page"]'),
      ).not.toBeNull();
      await act(async () => {
        window.dispatchEvent(
          new CustomEvent('qwen:open-session', {
            detail: {
              sessionId: 's2',
              sessionContext: { kind: 'workspace', cwd: '/target' },
            },
          }),
        );
        await Promise.resolve();
      });
      expect(
        container.querySelector('[data-testid="split-view-page"]'),
      ).toBeNull();
      expect(loadSplitSessions()).toEqual([]);
      expect(mockSessionActions.loadSession).toHaveBeenCalledExactlyOnceWith(
        's2',
        {
          workspaceCwd: '/target',
          sessionContext: { kind: 'workspace', cwd: '/target' },
        },
      );
    } finally {
      window.history.pushState({}, '', '/');
    }
  });

  it('does not restore over a consumed split deep link after capabilities refresh', async () => {
    window.history.pushState({}, '', '/?split=s1,s2');
    try {
      const { container, rerender } = renderApp();
      await flush();
      saveSplitSessions(['stale-split']);
      act(() => {
        mockWorkspace.capabilities = {
          ...mockWorkspace.capabilities,
          features: [...(mockWorkspace.capabilities?.features ?? [])],
        } as typeof mockWorkspace.capabilities;
        rerender();
      });
      await flush();

      expect(
        container.querySelector('[data-testid="split-initial"]')?.textContent,
      ).toBe('s1,s2');
    } finally {
      window.history.pushState({}, '', '/');
    }
  });

  it('lets controlled split session ids take precedence over a ?split= URL', async () => {
    window.history.pushState({}, '', '/?split=s1,s2');
    try {
      const { container } = renderApp({
        sidebar: false,
        splitSessionIds: ['s3'],
      });
      await flush();
      expect(
        container.querySelector('[data-testid="split-initial"]')?.textContent,
      ).toBe('s3');
      expect(window.location.search).toBe('');
    } finally {
      window.history.pushState({}, '', '/');
    }
  });

  it('seeds the split from a ?split= URL, deduping and capping the explicit selection', async () => {
    // Duplicates and more than MAX_SPLIT_PANES (6) ids drive the explicit-
    // selection branch of openSplitView (dedupe + cap + replace), distinct from
    // the no-selection restore branch covered above.
    window.history.pushState({}, '', '/?split=s1,s1,s2,s3,s4,s5,s6,s7');
    try {
      const { container } = renderApp();
      await flush();
      expect(
        container.querySelector('[data-testid="split-initial"]')?.textContent,
      ).toBe('s1,s2,s3,s4,s5,s6');
    } finally {
      window.history.pushState({}, '', '/');
    }
  });

  it('keeps the split view open when an approval becomes pending (unlike the scheduled-tasks page)', async () => {
    // Each split pane owns its own session's approval, so an approval on the
    // outer main session must NOT yank the user out of the split.
    const { container, rerender } = renderApp();
    await flush();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="open-split-view"]')
        ?.click();
      await Promise.resolve();
    });
    expect(
      container.querySelector('[data-testid="split-view-page"]'),
    ).not.toBeNull();

    await act(async () => {
      testState.blocks = [makePendingPermissionBlock()];
      rerender();
      await Promise.resolve();
    });
    expect(
      container.querySelector('[data-testid="split-view-page"]'),
    ).not.toBeNull();
    // The outer session's approval overlay must NOT render behind the split —
    // otherwise its global keyboard shortcuts could confirm an unseen approval.
    expect(
      container.querySelector('[data-testid="approval-overlay"]'),
    ).toBeNull();
  });
});
