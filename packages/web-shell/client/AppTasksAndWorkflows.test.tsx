// @vitest-environment jsdom
import {
  messageListScrollToMessage,
  editorAddTags,
  voiceSetting,
  voiceWorkspaceStatus,
  mockConnection,
  mockPaneSessionActions,
  mockSessionActions,
  paneContextFixture,
  mockWorkspace,
  mockWorkspaceActions,
  mockStore,
  testState,
  editorCommit,
  settingsSetValue,
  qualifiedWorkspaceSettings,
  rootWorkspaceVoice,
  qualifiedWorkspaceVoice,
  qualifiedSetWorkspaceSetting,
  sessionCatalogController,
  mockReleaseWebTerminal,
  mockPeekSessionCatalogDisplayName,
  unlinkedWorkflowTask,
  renderApp,
  flush,
  clickSubmit,
  deferred,
} from './test/app-fixture';
import { describe, expect, it, vi } from 'vitest';
import { act } from 'react';

import {
  type DaemonSessionAgentTaskStatus,
  type DaemonSessionMonitorTaskStatus,
  type DaemonSessionShellTaskStatus,
  type DaemonSessionStatsStatus,
  type DaemonSessionSubSessionTaskStatus,
  type DaemonSessionWorkflowTaskStatus,
  type DaemonSettingDescriptor,
  type DaemonWorkspaceVoiceStatus,
} from '@qwen-code/sdk/daemon';

import type { ChatHeaderRenderInfo } from './customization';

import { App } from './App';
import { getSessionCatalogStore } from './session-catalog/session-catalog-store';
import { DAEMON_COMPOSER_INTEGRATIONS } from './components/composer/daemon-composer-integrations';
import { DaemonTranscriptViewport } from './components/DaemonTranscriptViewport';
import { DAEMON_STATUS_CARD_RENDERERS } from './components/messages/daemon-status-cards';
import {
  openSessionHref,
  remotePanelLinkOpener,
} from './components/messages/session-link';
import { persistDaemonToken } from './config/daemon';
import { DaemonTargetProvider } from './config/daemon-target';
import {
  forgetRemoteConnection,
  rememberRemoteConnection,
} from './config/remote-connections';
import { cleanupReact, mountReact } from './test/reactHarness';

describe('App session callbacks', () => {
  it('submits the selected isolation when the daemon preflight allows a worktree', async () => {
    Object.assign(mockWorkspace.capabilities, {
      features: ['session_branch_worktree'],
      workspaces: [
        {
          id: 'primary',
          cwd: '/tmp/project',
          primary: true,
          trusted: true,
        },
      ],
    });
    const workspaceGit = vi.fn().mockResolvedValue({
      v: 2,
      workspaceCwd: '/tmp/project',
      branch: 'main',
      worktreeSupported: true,
    });
    mockWorkspace.client.workspaceByCwd.mockImplementation(() => ({
      workspaceGit,
      workspaceSkills: mockWorkspaceActions.loadSkillsStatus,
    }));
    const { container, rerender } = renderApp();
    await flush();
    await flush();

    await act(async () => {
      await testState.latestMessageListProps?.onBranchSession?.('checkpoint-1');
    });

    expect(
      container
        .querySelector('[role="radio"][value="current"]')
        ?.getAttribute('data-state'),
    ).toBe('checked');
    await act(async () => {
      Array.from(container.querySelectorAll('button'))
        .find((button) => button.textContent === 'Branch')
        ?.click();
      await vi.waitFor(() => {
        expect(mockSessionActions.branchSession).toHaveBeenCalledWith({
          atRecordId: 'checkpoint-1',
        });
      });
    });

    mockSessionActions.branchSession.mockClear();
    await act(async () => {
      await testState.latestMessageListProps?.onBranchSession?.('checkpoint-1');
    });
    const worktree = container.querySelector<HTMLButtonElement>(
      '[role="radio"][value="worktree"]',
    );
    expect(worktree).not.toBeNull();
    act(() => worktree?.click());
    await act(async () => {
      Array.from(container.querySelectorAll('button'))
        .find((button) => button.textContent === 'Branch')
        ?.click();
      await vi.waitFor(() => {
        expect(mockSessionActions.branchSession).toHaveBeenCalledWith({
          atRecordId: 'checkpoint-1',
          worktree: {},
        });
      });
    });

    mockSessionActions.branchSession.mockClear();
    await act(async () => {
      await testState.latestMessageListProps?.onBranchSession?.('checkpoint-3');
    });
    expect(container.querySelector('[role="radio"]')).not.toBeNull();
    mockConnection.sessionId = 'session-2';
    rerender();
    expect(container.querySelector('[role="radio"]')).toBeNull();
    expect(mockSessionActions.branchSession).not.toHaveBeenCalled();
    mockConnection.sessionId = 'session-1';
    rerender();
    await flush();

    workspaceGit.mockResolvedValueOnce({
      v: 2,
      workspaceCwd: '/tmp/project',
      branch: 'main',
      worktreeSupported: false,
    });
    await act(async () => {
      await testState.latestMessageListProps?.onBranchSession?.('checkpoint-2');
      await vi.waitFor(() => {
        expect(mockSessionActions.branchSession).toHaveBeenCalledWith({
          atRecordId: 'checkpoint-2',
        });
      });
    });
    expect(container.querySelector('[role="radio"]')).toBeNull();
  });

  it('does not let an older branch request close a newer session dialog', async () => {
    Object.assign(mockWorkspace.capabilities, {
      features: ['session_branch_worktree'],
      workspaces: [
        {
          id: 'primary',
          cwd: '/tmp/project',
          primary: true,
          trusted: true,
        },
      ],
    });
    const workspaceGit = vi.fn().mockResolvedValue({
      v: 2,
      workspaceCwd: '/tmp/project',
      branch: 'main',
      worktreeSupported: true,
    });
    mockWorkspace.client.workspaceByCwd.mockImplementation(() => ({
      workspaceGit,
      workspaceSkills: mockWorkspaceActions.loadSkillsStatus,
    }));
    const branch = deferred<{
      sessionId: string;
      displayName: string;
      switchStarted: boolean;
    }>();
    mockSessionActions.branchSession
      .mockReturnValueOnce(branch.promise)
      .mockResolvedValue({
        sessionId: 'branch-b',
        displayName: 'Branch B',
        switchStarted: false,
      });
    const { container, rerender } = renderApp();
    await flush();
    await flush();

    await act(async () => {
      await testState.latestMessageListProps?.onBranchSession?.('checkpoint-a');
    });
    act(() => {
      container
        .querySelector<HTMLButtonElement>('[role="radio"][value="worktree"]')
        ?.click();
    });
    act(() => {
      Array.from(container.querySelectorAll('button'))
        .find((button) => button.textContent === 'Branch')
        ?.click();
    });

    act(() => {
      mockConnection.sessionId = 'session-2';
      rerender();
    });
    await flush();
    await act(async () => {
      await testState.latestMessageListProps?.onBranchSession?.('checkpoint-b');
    });
    expect(workspaceGit).toHaveBeenCalledWith({
      cwd: undefined,
      sessionId: 'session-2',
    });
    expect(container.querySelector('[role="radio"]')).not.toBeNull();

    await act(async () => {
      branch.resolve({
        sessionId: 'branch-a',
        displayName: 'Branch A',
        switchStarted: false,
      });
      await branch.promise;
    });

    expect(container.querySelector('[role="radio"]')).not.toBeNull();
  });

  it('forwards an Assistant checkpoint and returns the pending branch request', async () => {
    const branch = deferred<{
      sessionId: string;
      displayName: string;
      switchStarted: boolean;
    }>();
    mockSessionActions.branchSession.mockReturnValue(branch.promise);
    renderApp();
    await flush();

    let request: void | Promise<void>;
    let duplicate: void | Promise<void>;
    act(() => {
      request =
        testState.latestMessageListProps?.onBranchSession?.('checkpoint-1');
      duplicate =
        testState.latestMessageListProps?.onBranchSession?.('checkpoint-1');
    });

    expect(mockSessionActions.branchSession).toHaveBeenCalledWith({
      atRecordId: 'checkpoint-1',
    });
    expect(request!).toBeInstanceOf(Promise);
    expect(duplicate).toBe(request);
    expect(mockSessionActions.branchSession).toHaveBeenCalledTimes(1);

    branch.resolve({
      sessionId: 'branch-1',
      displayName: 'Historical branch',
      switchStarted: true,
    });
    await act(async () => {
      await request;
    });
    expect(mockStore.dispatch).toHaveBeenCalledWith([
      expect.objectContaining({
        type: 'status',
        text: expect.stringContaining('Historical branch') as string,
      }),
    ]);
  });

  it.each([{ completion: false }, { completion: true }])(
    'publishes branch success only after switch completion: $completion',
    async ({ completion: result }) => {
      const switchCompletion = deferred<boolean>();
      mockSessionActions.branchSession.mockResolvedValue({
        sessionId: 'branch-1',
        displayName: 'Historical branch',
        switchStarted: true,
        switchCompleted: switchCompletion.promise,
      });
      renderApp();
      await flush();

      const request =
        testState.latestMessageListProps?.onBranchSession?.('checkpoint-1');
      expect(request).toBeInstanceOf(Promise);
      const expectedStatus = [
        expect.objectContaining({
          type: 'status',
          text: expect.stringContaining('Historical branch') as string,
        }),
      ];
      expect(mockStore.dispatch).not.toHaveBeenCalledWith(expectedStatus);

      switchCompletion.resolve(result);
      await act(async () => {
        await request;
      });
      if (result) {
        expect(mockStore.dispatch).toHaveBeenCalledExactlyOnceWith(
          expectedStatus,
        );
      } else {
        expect(mockStore.dispatch).not.toHaveBeenCalledWith(expectedStatus);
        expect(
          sessionCatalogController.invalidateWorkspace,
        ).toHaveBeenCalledWith('/tmp/project');
      }
    },
  );

  it.each([
    { scenario: 'switch is refused', switchStarted: true, completion: false },
    {
      scenario: 'switch is aborted and never starts',
      switchStarted: false,
      completion: false,
    },
    { scenario: 'switch completes', switchStarted: true, completion: true },
  ])(
    'surfaces branch source warnings when the $scenario',
    async ({ switchStarted, completion }) => {
      const switchCompletion = deferred<boolean>();
      mockSessionActions.branchSession.mockResolvedValue({
        sessionId: 'branch-1',
        displayName: 'Historical branch',
        switchStarted,
        ...(switchStarted ? { switchCompleted: switchCompletion.promise } : {}),
        sourceWarnings: ['Session sources could not be copied.'],
      });
      const onToast = vi.fn();
      renderApp({ onToast });
      await flush();

      const request =
        testState.latestMessageListProps?.onBranchSession?.('checkpoint-1');
      switchCompletion.resolve(completion);
      await act(async () => {
        await request;
      });

      expect(onToast).toHaveBeenCalledWith(
        'warning',
        'Session sources could not be copied.',
      );
      const switched = [
        expect.objectContaining({
          type: 'status',
          text: expect.stringContaining('Historical branch') as string,
        }),
      ];
      if (completion) {
        expect(mockStore.dispatch).toHaveBeenCalledWith(switched);
      } else {
        expect(mockStore.dispatch).not.toHaveBeenCalledWith(switched);
      }
    },
  );

  it.each([
    [
      'worktree is unsupported',
      () =>
        Promise.resolve({
          v: 2,
          workspaceCwd: '/tmp/project',
          branch: 'main',
          worktreeSupported: false,
        }),
    ],
    ['worktree preflight fails', () => Promise.reject(new Error('offline'))],
  ])(
    'returns and awaits the fallback branch request when %s',
    async (_scenario, preflight) => {
      Object.assign(mockWorkspace.capabilities, {
        features: ['session_branch_worktree'],
        workspaces: [
          {
            id: 'primary',
            cwd: '/tmp/project',
            primary: true,
            trusted: true,
          },
        ],
      });
      const workspaceGit = vi.fn(preflight);
      mockWorkspace.client.workspaceByCwd.mockImplementation(() => ({
        workspaceGit,
        workspaceSkills: mockWorkspaceActions.loadSkillsStatus,
      }));
      const branch = deferred<{
        sessionId: string;
        displayName: string;
        switchStarted: boolean;
      }>();
      mockSessionActions.branchSession.mockReturnValue(branch.promise);
      renderApp();
      await flush();

      const request = testState.latestMessageListProps?.onBranchSession?.(
        'checkpoint-fallback',
      );
      expect(request).toBeInstanceOf(Promise);
      if (!(request instanceof Promise)) {
        throw new Error('Expected the pending branch request');
      }
      let settled = false;
      void request.then(() => {
        settled = true;
      });
      await act(async () => {
        await vi.waitFor(() => {
          expect(mockSessionActions.branchSession).toHaveBeenCalledWith({
            atRecordId: 'checkpoint-fallback',
          });
        });
        await Promise.resolve();
      });
      expect(settled).toBe(false);

      branch.resolve({
        sessionId: 'branch-fallback',
        displayName: 'Fallback branch',
        switchStarted: false,
      });
      await act(async () => {
        await request;
      });
      expect(settled).toBe(true);
    },
  );

  it('does not report a concurrent branch request as a failure', async () => {
    const branch = deferred<{
      sessionId: string;
      displayName: string;
      switchStarted: boolean;
    }>();
    mockSessionActions.branchSession
      .mockReturnValueOnce(branch.promise)
      .mockRejectedValueOnce(
        new DOMException(
          'A branch request is already in progress',
          'InvalidStateError',
        ),
      );
    const onToast = vi.fn();
    renderApp({ onToast });
    await flush();

    let first: void | Promise<void>;
    let second: void | Promise<void>;
    act(() => {
      first =
        testState.latestMessageListProps?.onBranchSession?.('checkpoint-1');
      second =
        testState.latestMessageListProps?.onBranchSession?.('checkpoint-2');
    });

    await act(async () => {
      await second;
    });
    expect(onToast).not.toHaveBeenCalled();

    branch.resolve({
      sessionId: 'branch-1',
      displayName: 'Historical branch',
      switchStarted: true,
    });
    await act(async () => {
      await first;
    });
  });

  it('does not claim a late branch result switched sessions', async () => {
    mockSessionActions.branchSession.mockResolvedValue({
      sessionId: 'branch-1',
      displayName: 'Historical branch',
      switchStarted: false,
    });
    renderApp();
    await flush();

    await act(async () => {
      await testState.latestMessageListProps?.onBranchSession?.('checkpoint-1');
    });

    expect(mockStore.dispatch).not.toHaveBeenCalledWith([
      expect.objectContaining({ type: 'status' }),
    ]);
    expect(sessionCatalogController.invalidateWorkspace).toHaveBeenCalledWith(
      '/tmp/project',
    );
  });

  it('refreshes the source catalog after a late worktree activation failure', async () => {
    const { DaemonHttpError } = await import('@qwen-code/sdk/daemon');
    let rejectBranch!: (error: unknown) => void;
    mockSessionActions.branchSession.mockReturnValue(
      new Promise((_resolve, reject) => {
        rejectBranch = reject;
      }),
    );
    const onToast = vi.fn();
    const { rerender } = renderApp({ onToast });
    await flush();

    let request: void | Promise<void>;
    act(() => {
      request =
        testState.latestMessageListProps?.onBranchSession?.('checkpoint-1');
    });
    act(() => {
      mockConnection.sessionId = 'session-2';
      mockConnection.workspaceCwd = '/tmp/other-project';
      rerender({ onToast });
    });
    await act(async () => {
      rejectBranch(
        new DaemonHttpError(
          500,
          {
            code: 'branch_worktree_activation_failed',
            sessionId: 'branch-1',
          },
          'Activation failed',
        ),
      );
      await request;
    });

    expect(sessionCatalogController.invalidateWorkspace).toHaveBeenCalledWith(
      '/tmp/project',
    );
    expect(onToast).toHaveBeenCalledWith(
      'error',
      'The branched session was created, but its worktree could not be opened automatically. Reopen it from the session list.',
    );
  });

  it('refreshes the source catalog after a published worktree overload', async () => {
    const { DaemonHttpError } = await import('@qwen-code/sdk/daemon');
    let rejectBranch!: (error: unknown) => void;
    mockSessionActions.branchSession.mockReturnValue(
      new Promise((_resolve, reject) => {
        rejectBranch = reject;
      }),
    );
    const { rerender } = renderApp();
    await flush();

    let request: void | Promise<void>;
    act(() => {
      request =
        testState.latestMessageListProps?.onBranchSession?.('checkpoint-1');
    });
    act(() => {
      mockConnection.sessionId = 'session-2';
      mockConnection.workspaceCwd = '/tmp/other-project';
      rerender();
    });
    await act(async () => {
      rejectBranch(
        new DaemonHttpError(
          503,
          {
            error: 'System overloaded (cpu_load)',
            code: 'system_overloaded',
            sessionId: 'branch-1',
            loadRatio: 2.8,
            eventLoopLagP99Ms: 27,
          },
          'System overloaded (cpu_load)',
        ),
      );
      await request;
    });

    expect(sessionCatalogController.invalidateWorkspace).toHaveBeenCalledWith(
      '/tmp/project',
    );
    expect(
      sessionCatalogController.invalidateWorkspace,
    ).not.toHaveBeenCalledWith('/tmp/other-project');
  });

  it('reloads the transcript when a historical checkpoint becomes stale', async () => {
    const { DaemonHttpError } = await import('@qwen-code/sdk/daemon');
    mockConnection.capabilities.features = ['session_transcript_pagination'];
    mockSessionActions.branchSession.mockRejectedValue(
      new DaemonHttpError(
        409,
        { code: 'branch_point_invalid' },
        'Invalid branch point',
      ),
    );
    const onToast = vi.fn();
    renderApp({ onToast });
    await flush();

    await act(async () => {
      await testState.latestMessageListProps?.onBranchSession?.(
        'stale-checkpoint',
      );
    });

    expect(mockSessionActions.branchSession).toHaveBeenCalledWith({
      atRecordId: 'stale-checkpoint',
    });
    expect(mockSessionActions.reloadSession).toHaveBeenCalledWith(
      expect.any(AbortSignal),
    );
    expect(onToast).toHaveBeenCalledWith(
      'error',
      'This response is no longer on the active history path. The transcript has been refreshed.',
    );
  });

  it('does not reload an unrelated session when the branch source was switched away', async () => {
    const { DaemonHttpError } = await import('@qwen-code/sdk/daemon');
    mockConnection.capabilities.features = ['session_transcript_pagination'];
    let rejectBranch!: (error: unknown) => void;
    mockSessionActions.branchSession.mockReturnValue(
      new Promise((_resolve, reject) => {
        rejectBranch = reject;
      }),
    );
    const onToast = vi.fn();
    const { rerender } = renderApp({ onToast });
    await flush();

    let request: void | Promise<void>;
    act(() => {
      request =
        testState.latestMessageListProps?.onBranchSession?.('stale-checkpoint');
    });
    expect(mockSessionActions.branchSession).toHaveBeenCalledWith({
      atRecordId: 'stale-checkpoint',
    });

    // The user switches to another session before the branch call returns.
    act(() => {
      mockConnection.sessionId = 'session-2';
      rerender({ onToast });
    });
    await flush();

    await act(async () => {
      rejectBranch(
        new DaemonHttpError(
          409,
          { code: 'branch_point_invalid' },
          'Invalid branch point',
        ),
      );
      await request;
    });

    expect(mockSessionActions.reloadSession).not.toHaveBeenCalled();
    expect(onToast).toHaveBeenCalledWith('error', 'Failed to branch session.');
  });

  it('skips the stale-recovery toast when a switch lands during the reload', async () => {
    const { DaemonHttpError } = await import('@qwen-code/sdk/daemon');
    mockConnection.capabilities.features = ['session_transcript_pagination'];
    mockSessionActions.branchSession.mockRejectedValue(
      new DaemonHttpError(
        409,
        { code: 'branch_point_invalid' },
        'Invalid branch point',
      ),
    );
    let rejectReload!: (error: unknown) => void;
    mockSessionActions.reloadSession.mockReturnValue(
      new Promise((_resolve, reject) => {
        rejectReload = reject;
      }),
    );
    const onToast = vi.fn();
    const { rerender } = renderApp({ onToast });
    await flush();

    let request: void | Promise<void>;
    act(() => {
      request =
        testState.latestMessageListProps?.onBranchSession?.('stale-checkpoint');
    });
    await vi.waitFor(() =>
      expect(mockSessionActions.reloadSession).toHaveBeenCalled(),
    );

    // The user switches away while the recovery reload is in flight, and the
    // superseded load then rejects.
    act(() => {
      mockConnection.sessionId = 'session-2';
      rerender({ onToast });
    });
    await flush();

    await act(async () => {
      rejectReload(new DOMException('Session load superseded', 'AbortError'));
      await request;
    });

    expect(onToast).not.toHaveBeenCalledWith(
      'error',
      'This response is no longer on the active history path, and the transcript could not be refreshed. Please retry.',
    );
    expect(onToast).not.toHaveBeenCalledWith(
      'error',
      'This response is no longer on the active history path. The transcript has been refreshed.',
    );
  });

  it('binds the main composer Voice target to its active secondary session', async () => {
    mockConnection.workspaceCwd = '/work/secondary';
    mockWorkspace.capabilities = {
      workspaceCwd: '/work/primary',
      features: ['workspace_qualified_voice'],
      workspaces: [
        {
          id: 'primary',
          cwd: '/work/primary',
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

    renderApp();
    await flush();

    expect(testState.latestChatEditorProps?.voiceTarget).toMatchObject({
      route: 'workspace-qualified',
      cwd: '/work/secondary',
      selector: { kind: 'id', value: 'secondary' },
      sessionId: 'session-1',
      streamPath: 'workspaces/secondary/voice/stream',
    });
    expect(testState.latestChatEditorProps?.voiceStatusRevision).toEqual({
      user: 0,
      workspace: 0,
    });
    expect(testState.latestChatEditorProps?.composerIntegrations).toBe(
      DAEMON_COMPOSER_INTEGRATIONS,
    );
    expect(testState.latestMessageListProps?.sessionViewportComponent).toBe(
      DaemonTranscriptViewport,
    );
    expect(testState.daemonStatusCards).toBe(DAEMON_STATUS_CARD_RENDERERS);
  });

  it('keeps primary Voice model reads and writes on legacy routes', async () => {
    mockConnection.workspaceCwd = '/work/primary';
    mockWorkspace.capabilities = {
      workspaceCwd: '/work/primary',
      features: [],
      workspaces: [
        {
          id: 'primary',
          cwd: '/work/primary',
          primary: true,
          trusted: false,
        },
      ],
    } as typeof mockWorkspace.capabilities;
    const { container } = renderApp();
    await flush();

    act(() => {
      testState.latestChatEditorProps?.onSubmit('/model --voice');
    });
    await flush();

    expect(rootWorkspaceVoice).toHaveBeenCalledOnce();
    expect(qualifiedWorkspaceVoice).not.toHaveBeenCalled();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="model-select"]')
        ?.click();
      await Promise.resolve();
    });

    expect(settingsSetValue).toHaveBeenCalledWith(
      'workspace',
      'voiceModel',
      'qwen3-asr-flash',
    );
    expect(qualifiedSetWorkspaceSetting).not.toHaveBeenCalled();
  });

  it('keeps the legacy pre-session Voice fallback out of git status', async () => {
    mockConnection.sessionId = undefined;
    mockWorkspace.capabilities = {
      workspaceCwd: '/workspace',
      features: ['voice_transcribe'],
    } as typeof mockWorkspace.capabilities;
    const workspaceGit = vi.fn().mockResolvedValue({ branch: 'main' });
    mockWorkspace.client.workspaceByCwd.mockImplementation(() => ({
      workspaceGit,
      workspaceSkills: mockWorkspaceActions.loadSkillsStatus,
    }));

    renderApp();
    await flush();

    expect(testState.latestChatEditorProps?.voiceTarget).toMatchObject({
      route: 'legacy-primary',
      cwd: '/workspace',
      streamPath: 'voice/stream',
    });
    expect(workspaceGit).not.toHaveBeenCalled();
  });

  it('uses qualified voice status and workspace settings for secondary Voice models', async () => {
    mockConnection.workspaceCwd = '/work/secondary';
    mockWorkspace.capabilities = {
      workspaceCwd: '/work/primary',
      features: [
        'workspace_qualified_voice',
        'workspace_qualified_rest_core',
        'workspace_settings',
      ],
      workspaces: [
        {
          id: 'primary',
          cwd: '/work/primary',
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
      testState.latestChatEditorProps?.onSubmit('/model --voice');
      await Promise.resolve();
    });

    expect(qualifiedWorkspaceVoice).toHaveBeenCalledOnce();
    expect(mockWorkspace.client.workspaceById).toHaveBeenCalledWith(
      'secondary',
    );
    expect(rootWorkspaceVoice).not.toHaveBeenCalled();
    expect(mockWorkspaceActions.loadProviders).not.toHaveBeenCalled();
    const select = container.querySelector<HTMLButtonElement>(
      '[data-testid="model-select"]',
    );
    expect(select).not.toBeNull();
    await act(async () => {
      select?.click();
      await Promise.resolve();
    });

    expect(qualifiedSetWorkspaceSetting).toHaveBeenCalledWith(
      'workspace',
      'voiceModel',
      'qwen3-asr-flash',
    );
    expect(settingsSetValue).not.toHaveBeenCalled();
  });

  it('never exposes the primary Voice setting while secondary settings load', async () => {
    mockConnection.workspaceCwd = '/work/secondary';
    mockWorkspace.capabilities = {
      workspaceCwd: '/work/primary',
      features: [
        'workspace_qualified_voice',
        'workspace_qualified_rest_core',
        'workspace_settings',
      ],
      workspaces: [
        {
          id: 'primary',
          cwd: '/work/primary',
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
    testState.settings = [voiceSetting('primary-voice')];
    let resolveSettings: (status: {
      v: 1;
      settings: DaemonSettingDescriptor[];
    }) => void = () => undefined;
    qualifiedWorkspaceSettings.mockReturnValue(
      new Promise((resolve) => {
        resolveSettings = resolve;
      }),
    );
    const { container } = renderApp();
    await flush();
    testState.prompt = '/settings';
    await clickSubmit(container);
    await flush();

    expect(
      testState.latestSettingsState?.settings.find(
        (setting) => setting.key === 'voiceModel',
      ),
    ).toBeUndefined();

    await act(async () => {
      resolveSettings({
        v: 1,
        settings: [voiceSetting('secondary-voice')],
      });
      await Promise.resolve();
    });
    await flush();

    expect(
      testState.latestSettingsState?.settings.find(
        (setting) => setting.key === 'voiceModel',
      )?.values.effective,
    ).toBe('secondary-voice');
  });

  it('drops a Voice status failure after the Voice workspace changes', async () => {
    mockConnection.workspaceCwd = '/work/secondary-a';
    mockWorkspace.capabilities = {
      workspaceCwd: '/work/primary',
      features: [
        'workspace_qualified_voice',
        'workspace_qualified_rest_core',
        'workspace_settings',
      ],
      workspaces: [
        {
          id: 'primary',
          cwd: '/work/primary',
          primary: true,
          trusted: true,
        },
        {
          id: 'secondary-a',
          cwd: '/work/secondary-a',
          primary: false,
          trusted: true,
        },
        {
          id: 'secondary-b',
          cwd: '/work/secondary-b',
          primary: false,
          trusted: true,
        },
      ],
    } as typeof mockWorkspace.capabilities;
    const voiceResult = deferred();
    qualifiedWorkspaceVoice.mockReturnValue(voiceResult.promise);
    const onToast = vi.fn();
    const { container, rerender } = renderApp({ onToast });
    await flush();

    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('/model --voice');
      await Promise.resolve();
    });
    expect(qualifiedWorkspaceVoice).toHaveBeenCalledOnce();

    mockConnection.workspaceCwd = '/work/secondary-b';
    rerender();
    await flush();
    await act(async () => {
      voiceResult.reject(new Error('old workspace failed'));
      await Promise.resolve();
    });

    expect(onToast).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="model-select"]')).toBeNull();
  });

  it('drops a stale Voice status success after an A to B to A workspace change', async () => {
    mockConnection.workspaceCwd = '/work/secondary-a';
    mockWorkspace.capabilities = {
      workspaceCwd: '/work/primary',
      features: [
        'workspace_qualified_voice',
        'workspace_qualified_rest_core',
        'workspace_settings',
      ],
      workspaces: [
        {
          id: 'primary',
          cwd: '/work/primary',
          primary: true,
          trusted: true,
        },
        {
          id: 'secondary-a',
          cwd: '/work/secondary-a',
          primary: false,
          trusted: true,
        },
        {
          id: 'secondary-b',
          cwd: '/work/secondary-b',
          primary: false,
          trusted: true,
        },
      ],
    } as typeof mockWorkspace.capabilities;
    const voiceResult = deferred<DaemonWorkspaceVoiceStatus>();
    qualifiedWorkspaceVoice.mockReturnValue(voiceResult.promise);
    const { container, rerender } = renderApp();
    await flush();

    act(() => {
      testState.latestChatEditorProps?.onSubmit('/model --voice');
    });
    mockConnection.workspaceCwd = '/work/secondary-b';
    rerender();
    await flush();
    mockConnection.workspaceCwd = '/work/secondary-a';
    rerender();
    await flush();

    await act(async () => {
      voiceResult.resolve(voiceWorkspaceStatus('/work/secondary-a'));
      await Promise.resolve();
    });
    await flush();

    expect(container.querySelector('[data-testid="model-select"]')).toBeNull();
  });

  it('drops a Voice status failure after the Web Shell unmounts', async () => {
    mockConnection.workspaceCwd = '/work/secondary';
    mockWorkspace.capabilities = {
      workspaceCwd: '/work/primary',
      features: [
        'workspace_qualified_voice',
        'workspace_qualified_rest_core',
        'workspace_settings',
      ],
      workspaces: [
        {
          id: 'primary',
          cwd: '/work/primary',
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
    const voiceResult = deferred();
    qualifiedWorkspaceVoice.mockReturnValue(voiceResult.promise);
    const onToast = vi.fn();
    const { unmount } = renderApp({ onToast });
    await flush();

    act(() => {
      testState.latestChatEditorProps?.onSubmit('/model --voice');
    });
    unmount();
    await act(async () => {
      voiceResult.reject(new Error('late Voice status failure'));
      await Promise.resolve();
    });

    expect(onToast).not.toHaveBeenCalled();
  });

  it('closes an open Voice picker when its capability gate is lost', async () => {
    mockConnection.workspaceCwd = '/work/secondary';
    mockWorkspace.capabilities = {
      workspaceCwd: '/work/primary',
      features: [
        'workspace_qualified_voice',
        'workspace_qualified_rest_core',
        'workspace_settings',
      ],
      workspaces: [
        {
          id: 'primary',
          cwd: '/work/primary',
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
    const { container, rerender } = renderApp();
    await flush();

    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('/model --voice');
      await Promise.resolve();
    });
    expect(
      container.querySelector('[data-testid="model-select"]'),
    ).not.toBeNull();

    mockWorkspace.capabilities = {
      ...mockWorkspace.capabilities,
      features: ['workspace_qualified_voice', 'workspace_qualified_rest_core'],
    };
    rerender();
    await flush();

    expect(container.querySelector('[data-testid="model-select"]')).toBeNull();
  });

  it('does not open a pending Voice picker after entering split view', async () => {
    mockConnection.workspaceCwd = '/work/secondary';
    mockWorkspace.capabilities = {
      workspaceCwd: '/work/primary',
      features: [
        'workspace_qualified_voice',
        'workspace_qualified_rest_core',
        'workspace_settings',
      ],
      workspaces: [
        {
          id: 'primary',
          cwd: '/work/primary',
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
    const voiceStatus = voiceWorkspaceStatus('/work/secondary');
    const voiceResult = deferred<typeof voiceStatus>();
    qualifiedWorkspaceVoice.mockReturnValue(voiceResult.promise);
    const { container } = renderApp();
    await flush();

    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('/model --voice');
      await Promise.resolve();
    });
    act(() => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="open-split-view"]')
        ?.click();
    });
    await act(async () => {
      voiceResult.resolve(voiceStatus);
      await Promise.resolve();
    });
    await flush();

    expect(container.querySelector('[data-testid="model-select"]')).toBeNull();
  });

  it('does not open a pending command Voice picker after entering Settings', async () => {
    mockConnection.workspaceCwd = '/work/secondary';
    mockWorkspace.capabilities = {
      workspaceCwd: '/work/primary',
      features: [
        'workspace_qualified_voice',
        'workspace_qualified_rest_core',
        'workspace_settings',
      ],
      workspaces: [
        {
          id: 'primary',
          cwd: '/work/primary',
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
    const voiceStatus = voiceWorkspaceStatus('/work/secondary');
    const voiceResult = deferred<typeof voiceStatus>();
    qualifiedWorkspaceVoice.mockReturnValue(voiceResult.promise);
    const { container } = renderApp();
    await flush();

    act(() => {
      testState.latestChatEditorProps?.onSubmit('/model --voice');
      testState.latestChatEditorProps?.onSubmit('/settings');
    });
    expect(qualifiedWorkspaceVoice).toHaveBeenCalledOnce();
    expect(
      container.querySelector('[data-testid="inline-panel"]'),
    ).not.toBeNull();

    await act(async () => {
      voiceResult.resolve(voiceStatus);
      await Promise.resolve();
    });
    await flush();

    expect(container.querySelector('[data-testid="model-select"]')).toBeNull();
    expect(
      container.querySelector('[data-testid="inline-panel"]'),
    ).not.toBeNull();
  });

  it('waits for session loading to finish before requesting status', async () => {
    mockConnection.loadingTranscript = true;
    const { rerender } = renderApp();
    await flush();

    expect(mockWorkspace.client.sessionStatus).not.toHaveBeenCalled();

    mockConnection.loadingTranscript = false;
    rerender();

    await vi.waitFor(() => {
      expect(mockWorkspace.client.sessionStatus).toHaveBeenCalledWith(
        'session-1',
      );
    });
  });

  it('refreshes a new standalone title after its first turn completes', async () => {
    mockConnection.sessionContext = { kind: 'standalone' };
    mockConnection.workspaceCwd = undefined;
    mockConnection.displayName = undefined;
    const { container, rerender } = renderApp();
    await flush();
    act(() => {
      testState.streamingState = 'responding';
      rerender();
    });
    mockWorkspace.client.getStandaloneSession.mockResolvedValue({
      sessionId: 'session-1',
      sourceType: 'standalone',
      context: { kind: 'standalone' },
      isArchived: false,
      displayName: 'First standalone prompt',
    });
    act(() => {
      testState.streamingState = 'idle';
      rerender();
    });
    await flush();
    expect(
      container.querySelector('[data-testid="chat-context-header"]')
        ?.textContent,
    ).toContain('First standalone prompt');
  });

  it('seeds a standalone sidebar title while the transcript is loading', async () => {
    const { container, rerender } = renderApp();
    await flush();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="load-standalone-session"]',
        )!
        .click();
    });
    mockConnection.sessionId = 'standalone-session-2';
    mockConnection.sessionContext = { kind: 'standalone' };
    mockConnection.workspaceCwd = undefined;
    mockConnection.displayName = undefined;
    mockConnection.loadingTranscript = true;
    rerender();
    const header = container.querySelector(
      '[data-testid="chat-context-header"]',
    )?.textContent;
    expect(header).toContain('Standalone sidebar title');
    expect(header).not.toContain('New session');
  });

  it('seeds the catalog title before the session finishes loading', async () => {
    mockPeekSessionCatalogDisplayName.mockImplementation(
      (_client: unknown, sessionId: string) =>
        sessionId === 'session-2' ? 'Second session' : undefined,
    );
    mockConnection.displayName = undefined;
    const { container, rerender } = renderApp();
    const header = () =>
      container.querySelector('[data-testid="chat-context-header"]')
        ?.textContent;
    await flush();
    mockWorkspace.client.sessionStatus.mockClear();

    // Switching sessions while the transcript is still loading: the title has
    // to come from the catalog cache, because the status request is gated on
    // the load finishing.
    mockConnection.sessionId = 'session-2';
    mockConnection.loadingTranscript = true;
    rerender();
    expect(mockPeekSessionCatalogDisplayName).toHaveBeenLastCalledWith(
      expect.anything(),
      'session-2',
      '/tmp/project',
    );

    expect(mockWorkspace.client.sessionStatus).not.toHaveBeenCalled();
    expect(header()).toContain('Second session');
    expect(header()).not.toContain('New session');
  });

  it('keeps a catalog title when a status refresh reports no name', async () => {
    mockPeekSessionCatalogDisplayName.mockReturnValue('Catalog title');
    mockConnection.displayName = undefined;

    const { container } = renderApp();
    await flush();
    await flush();

    // The default status response carries no displayName; a refresh must not
    // blank the title the catalog already resolved.
    expect(mockWorkspace.client.sessionStatus).toHaveBeenCalled();
    expect(
      container.querySelector('[data-testid="chat-context-header"]')
        ?.textContent,
    ).toContain('Catalog title');
  });

  it('uses the session catalog title when the connection has no display name', async () => {
    mockConnection.displayName = undefined;
    mockWorkspace.client.listWorkspaceSessions.mockResolvedValue([
      {
        sessionId: 'session-1',
        workspaceCwd: '/tmp/project',
        displayName: 'Real session title',
      },
    ]);

    const { container } = renderApp();

    await vi.waitFor(() => {
      expect(
        container.querySelector('[data-testid="chat-context-header"]')
          ?.textContent,
      ).toContain('Real session title');
    });
  });

  it('does not query a workspace catalog for a Live session title', async () => {
    mockConnection.sessionContext = { kind: 'live' };
    mockConnection.workspaceCwd = '';
    mockConnection.displayName = undefined;
    mockWorkspace.client.sessionStatus.mockResolvedValue({
      sessionId: 'session-1',
      workspaceCwd: '/internal/conversations',
      displayName: 'Live conversation',
    });

    const { container } = renderApp();

    await vi.waitFor(() => {
      expect(
        container.querySelector('[data-testid="chat-context-header"]')
          ?.textContent,
      ).toContain('Live conversation');
    });
    expect(mockWorkspace.client.listWorkspaceSessions).not.toHaveBeenCalled();
  });

  it('does not expose cached metadata after a same-id workspace switch', async () => {
    mockConnection.displayName = undefined;
    const sourceStatus = deferred<{
      workspaceCwd: string;
      displayName: string;
    }>();
    mockWorkspace.client.sessionStatus.mockReturnValueOnce(
      sourceStatus.promise,
    );
    const sourceList = deferred<never[]>();
    mockWorkspace.client.listWorkspaceSessions.mockReturnValueOnce(
      sourceList.promise,
    );
    const targetStatus = deferred<{ workspaceCwd: string }>();
    mockWorkspace.client.sessionStatus.mockReturnValueOnce(
      targetStatus.promise,
    );
    const { container, rerender } = renderApp();

    await act(async () => {
      sourceStatus.resolve({
        workspaceCwd: '/work/a',
        displayName: 'Session A title',
      });
      sourceList.resolve([]);
      await Promise.all([sourceStatus.promise, sourceList.promise]);
    });

    await vi.waitFor(() => {
      expect(
        container.querySelector('[data-testid="chat-context-header"]')
          ?.textContent,
      ).toContain('Session A title');
    });

    testState.ownerVersion += 1;
    mockConnection.workspaceCwd = '/work/b';
    rerender();
    await flush();
    rerender();

    expect(
      container.querySelector('[data-testid="chat-context-header"]')
        ?.textContent,
    ).not.toContain('Session A title');

    await act(async () => {
      targetStatus.resolve({ workspaceCwd: '/work/b' });
      await targetStatus.promise;
    });
    await flush();
  });

  it('hands workspace context from the welcome composer to the session header', async () => {
    mockConnection.sessionId = undefined;
    testState.messages = [];
    // Session-scoped entries only: the workspace-scoped changeOverview default
    // would otherwise surface the header on the session-less welcome page.
    const { container, rerender } = renderApp({
      rightPanel: { items: ['review', 'sideTask'] },
    });
    await flush();
    expect(testState.latestChatEditorProps?.contextChipPlacement).toBe('below');
    expect(testState.latestChatEditorProps?.mobileControlsRow).toBe(true);
    expect(
      container.querySelector('[data-testid="chat-header-workspace"]'),
    ).toBeNull();

    mockConnection.sessionId = 'session-1';
    rerender();
    await flush();
    expect(testState.latestChatEditorProps?.contextChipPlacement).toBe(
      'header',
    );
    expect(testState.latestChatEditorProps?.mobileControlsRow).toBe(false);
    expect(
      container
        .querySelector('[data-testid="chat-header-workspace"]')
        ?.getAttribute('aria-label'),
    ).toBe('Workspace: project');
  });

  it('keeps the persistent chat header opt-in for existing integrations', () => {
    const { container } = renderApp({ header: undefined });

    expect(
      container.querySelector('[data-testid="chat-context-header"]'),
    ).toBeNull();
  });

  it('shows the Plan entry only when explicitly configured and hides it on removal', () => {
    const { rerender } = renderApp();
    expect(
      testState.latestChatEditorProps?.visibleToolbarActions,
    ).not.toContain('plan');
    rerender({ composerToolbarActions: ['approvalMode', 'plan'] });
    expect(testState.latestChatEditorProps?.visibleToolbarActions).toContain(
      'plan',
    );
    rerender({ composerToolbarActions: ['approvalMode'] });
    expect(
      testState.latestChatEditorProps?.visibleToolbarActions,
    ).not.toContain('plan');
    rerender({
      composerToolbarActions: undefined,
      composerToolbarAdditionalActions: ['plan'],
    });
    expect(testState.latestChatEditorProps?.visibleToolbarActions).toContain(
      'plan',
    );
  });

  it('appends composer actions without replacing context-sensitive defaults', () => {
    mockConnection.sessionId = undefined;
    testState.messages = [];
    renderApp({ composerToolbarAdditionalActions: ['addMenu'] });

    expect(testState.latestChatEditorProps?.visibleToolbarActions).toEqual(
      expect.arrayContaining(['addMenu', 'gitBranch', 'widthMode']),
    );
  });

  it('provides the Workflow menu by default and honors explicit action lists', () => {
    const { rerender } = renderApp();
    expect(testState.latestChatEditorProps?.visibleToolbarActions).toEqual(
      expect.arrayContaining(['addMenu', 'workflowMode']),
    );
    rerender({ composerToolbarActions: ['workflowMode', 'model'] });
    expect(
      testState.latestChatEditorProps?.visibleToolbarActions,
    ).not.toContain('addMenu');
  });

  it('lets a custom renderer replace the complete persistent chat header', () => {
    mockConnection.gitBranch = 'main';
    mockConnection.gitStatus = {
      v: 2,
      workspaceCwd: '/tmp/project',
      branch: 'main',
      unstaged: 1,
    };
    const renderChatHeader = vi.fn(() => (
      <header data-testid="custom-chat-header">Custom session header</header>
    ));
    const { container } = renderApp({
      header: undefined,
      renderChatHeader,
    });

    expect(
      container.querySelector('[data-testid="chat-context-header"]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-testid="custom-chat-header"]')
        ?.textContent,
    ).toContain('Custom session header');
    expect(renderChatHeader).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 'session-1',
        sessionName: 'Session One',
        workspaceCwd: '/tmp/project',
        items: [
          'title',
          'sessionPr',
          'environment',
          'rightPanel',
          'scheduledTasks',
          'artifacts',
        ],
        environmentPanelOpen: false,
        rightPanelOpen: false,
        artifactCount: 0,
        artifactsTabActive: false,
        onOpenArtifacts: expect.any(Function),
        onEnvironmentPanelOpenChange: expect.any(Function),
        onRightPanelOpenChange: expect.any(Function),
      }),
    );
    expect(testState.latestChatEditorProps?.visibleToolbarActions).toContain(
      'gitBranch',
    );
  });

  it('does not issue a status refresh from the header pill while the transcript is catching up', async () => {
    const boundPr = {
      number: 314,
      url: 'https://github.com/example/repo/pull/314',
      state: 'open' as const,
    };
    // Seed the catalog so the pill renders from cache even while the restore
    // effect is gated by catchingUp.
    const store = getSessionCatalogStore(mockWorkspace.client);
    mockWorkspace.client.listWorkspaceSessionsPage = vi.fn().mockResolvedValue({
      sessions: [
        {
          sessionId: 'session-1',
          workspaceCwd: '/tmp/project',
          prs: [boundPr],
        },
      ],
    });
    const unsub = store.subscribe(
      {
        routeKind: 'legacy',
        workspaceCwd: '/tmp/project',
        options: { pageSize: 200 },
      },
      vi.fn(),
      { autoLoad: true },
    );
    mockConnection.catchingUp = true;
    mockWorkspace.client.sessionStatus.mockResolvedValue({
      sessionId: 'session-1',
      workspaceCwd: '/tmp/project',
      displayName: 'Session One',
      prs: [boundPr],
    });
    const { container, unmount } = renderApp({
      sidebar: false,
      header: { items: ['title', 'sessionPr'] },
    });
    await flush();
    const pill = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-session-pr-summary]',
    );
    expect(pill).not.toBeNull();
    mockWorkspace.client.sessionStatus.mockClear();
    await act(async () => {
      pill!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    // Tapping during replay must not supersede the in-flight restore request.
    expect(mockWorkspace.client.sessionStatus).not.toHaveBeenCalled();
    unsub();
    store.dispose();
    unmount();
    mockConnection.catchingUp = false;
  });

  it('honours header.items sessionPr gating for built-in and custom chat headers', async () => {
    const boundPr = {
      number: 314,
      url: 'https://github.com/example/repo/pull/314',
      state: 'open' as const,
    };
    mockWorkspace.client.sessionStatus.mockResolvedValue({
      sessionId: 'session-1',
      workspaceCwd: '/tmp/project',
      displayName: 'Session One',
      prs: [
        {
          number: 999,
          url: 'javascript:alert(1)',
          state: 'open' as const,
        },
        boundPr,
      ],
    });

    // Host header.items omitting `sessionPr` hides the built-in PR entry even
    // when the sidebar is disabled.
    const { container, unmount } = renderApp({
      sidebar: false,
      header: { items: ['title'] },
    });
    await flush();
    expect(
      container.querySelector('[data-web-shell-session-pr-summary]'),
    ).toBeNull();
    unmount();

    // Host header.items including `sessionPr` renders the built-in trigger when
    // the sidebar is disabled.
    const enabled = renderApp({
      sidebar: false,
      header: { items: ['title', 'sessionPr'] },
    });
    await flush();
    expect(
      enabled.container.querySelector('[data-web-shell-session-pr-summary]'),
    ).not.toBeNull();
    enabled.unmount();

    // Custom renderChatHeader receives sessionPrs and onRefreshSessionPrs only
    // when `sessionPr` is enabled in header.items.
    const renderChatHeader = vi.fn(() => <header>Custom</header>);
    const custom = renderApp({
      header: { items: ['title', 'sessionPr'] },
      renderChatHeader,
    });
    await flush();
    const info = renderChatHeader.mock.lastCall?.[0] as
      | ChatHeaderRenderInfo
      | undefined;
    expect(info?.sessionPrs).toEqual([boundPr]);
    expect(typeof info?.onRefreshSessionPrs).toBe('function');
    custom.unmount();

    renderChatHeader.mockClear();
    const customExcluded = renderApp({
      header: { items: ['title'] },
      renderChatHeader,
    });
    await flush();
    const excludedInfo = renderChatHeader.mock.lastCall?.[0] as
      | ChatHeaderRenderInfo
      | undefined;
    expect(excludedInfo?.sessionPrs).toBeUndefined();
    expect(excludedInfo?.onRefreshSessionPrs).toBeUndefined();
    customExcluded.unmount();
  });

  it('exposes token usage to a custom chat header', async () => {
    mockSessionActions.getStats.mockReturnValue(new Promise(() => {}));
    const renderChatHeader = vi.fn(
      ({ onOpenTokenUsage }: ChatHeaderRenderInfo) => (
        <button type="button" onClick={onOpenTokenUsage}>
          Custom token usage
        </button>
      ),
    );
    const { container } = renderApp({
      header: { items: ['tokenUsage'] },
      renderChatHeader,
    });
    await flush();

    expect(renderChatHeader).toHaveBeenCalledWith(
      expect.objectContaining({
        items: ['tokenUsage'],
        onOpenTokenUsage: expect.any(Function),
      }),
    );
    await act(async () => {
      Array.from(container.querySelectorAll('button'))
        .find((button) => button.textContent === 'Custom token usage')!
        .click();
      await Promise.resolve();
    });
    expect(mockSessionActions.getStats).toHaveBeenCalledOnce();
    expect(container.textContent).toContain('Usage & Time');
  });

  it('exposes context usage to a custom chat header only when opted in', async () => {
    const renderChatHeader = vi.fn(
      ({ onOpenContextUsage }: ChatHeaderRenderInfo) => (
        <button type="button" onClick={onOpenContextUsage}>
          Custom context usage
        </button>
      ),
    );
    const { container, rerender } = renderApp({ renderChatHeader });
    await flush();
    expect(
      renderChatHeader.mock.lastCall?.[0].onOpenContextUsage,
    ).toBeUndefined();
    rerender({ header: { items: ['contextUsage'] }, renderChatHeader });
    await flush();
    expect(renderChatHeader.mock.lastCall?.[0].onOpenContextUsage).toEqual(
      expect.any(Function),
    );
    await act(async () => {
      Array.from(container.querySelectorAll('button'))
        .find((button) => button.textContent === 'Custom context usage')!
        .click();
    });
    expect(mockSessionActions.getContextUsage).toHaveBeenCalledWith({
      detail: true,
      silent: true,
    });
    expect(
      container.querySelector('button[title="Context Usage"]'),
    ).not.toBeNull();
    // Opening the panel must not route through the transcript /context path.
    expect(mockStore.appendLocalUserMessage).not.toHaveBeenCalled();
    expect(mockStore.dispatch).not.toHaveBeenCalledWith([
      expect.objectContaining({
        type: 'status',
        data: expect.objectContaining({ type: 'web-shell:context-usage:v1:' }),
      }),
    ]);
  });

  it('opens, deduplicates and persists context usage independently of token usage and deletes both', async () => {
    mockSessionActions.getStats.mockReturnValue(new Promise(() => {}));
    const { container } = renderApp({
      header: { items: ['contextUsage', 'tokenUsage'] },
    });
    await flush();
    for (const label of [
      'Context Usage',
      'Session usage and time',
      'Context Usage',
    ]) {
      await act(async () => {
        container
          .querySelector<HTMLButtonElement>(
            `[data-testid="chat-context-header"] [aria-label="${label}"]`,
          )!
          .click();
      });
      await flush();
    }
    expect(
      container.querySelectorAll('button[title="Context Usage"]'),
    ).toHaveLength(2);
    const tabs = JSON.parse(
      window.localStorage.getItem('qwen-code-web-shell-right-panel-state') ??
        '{}',
    )['/tmp/project\0session-1'].tabs;
    expect(
      tabs.filter((tab: { kind: string }) => tab.kind === 'context_usage'),
    ).toEqual([
      {
        id: 'context-usage:session-1',
        kind: 'context_usage',
        title: 'Context Usage',
        sessionId: 'session-1',
      },
    ]);
    expect(
      tabs.some((tab: { kind: string }) => tab.kind === 'token_usage'),
    ).toBe(true);
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="delete-session"]')!
        .click();
    });
    expect(
      container.querySelector('button[aria-label="Close Context Usage"]'),
    ).toBeNull();
    expect(
      container.querySelector('button[aria-label="Close Usage & Time"]'),
    ).toBeNull();
  });

  it('hides Mobile access by default in built-in and custom chat headers', async () => {
    const { container, rerender } = renderApp();
    await flush();
    expect(container.querySelector('[aria-label="Mobile access"]')).toBeNull();

    const renderChatHeader = vi.fn(() => null);
    rerender({ renderChatHeader });
    await flush();
    expect(renderChatHeader).toHaveBeenLastCalledWith(
      expect.objectContaining({ onOpenLocalControlSettings: undefined }),
    );
  });

  it('exposes the Local Control settings deep link to a custom chat header', async () => {
    const renderChatHeader = vi.fn(
      ({ onOpenLocalControlSettings }: ChatHeaderRenderInfo) => (
        <button type="button" onClick={onOpenLocalControlSettings}>
          Custom mobile access
        </button>
      ),
    );
    const { container } = renderApp({
      renderChatHeader,
      header: { showMobileAccess: true },
    });
    await flush();

    expect(renderChatHeader).toHaveBeenCalledWith(
      expect.objectContaining({
        onOpenLocalControlSettings: expect.any(Function),
      }),
    );
    await act(async () => {
      Array.from(container.querySelectorAll('button'))
        .find((button) => button.textContent === 'Custom mobile access')!
        .click();
      await Promise.resolve();
    });
    await flush();
    expect(
      container.querySelector('[data-testid="inline-panel"]'),
    ).not.toBeNull();
    expect(testState.latestSettingsInitialCategory).toBe('Daemon');
  });

  it('omits the workspace settings deep link from a standalone chat header', async () => {
    mockConnection.sessionContext = { kind: 'standalone' };
    mockConnection.workspaceCwd = '';
    const renderChatHeader = vi.fn(() => null);
    renderApp({ renderChatHeader, header: { showMobileAccess: true } });
    await flush();

    expect(renderChatHeader).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceCwd: undefined,
        onOpenLocalControlSettings: undefined,
      }),
    );
  });

  it('opens Settings deep-linked to Daemon from the main chat header QR entry', async () => {
    const { container } = renderApp({ header: { showMobileAccess: true } });
    await flush();

    const entry = container.querySelector<HTMLButtonElement>(
      '[data-testid="chat-context-header"] [aria-label="Mobile access"]',
    );
    expect(entry).not.toBeNull();
    await act(async () => {
      entry!.click();
      await Promise.resolve();
    });
    await flush();
    expect(
      container.querySelector('[data-testid="inline-panel"]'),
    ).not.toBeNull();
    expect(testState.latestSettingsInitialCategory).toBe('Daemon');
  });

  it('opens the token usage panel from the main chat header action', async () => {
    const statsFixture: DaemonSessionStatsStatus = {
      v: 1,
      sessionId: 'session-1',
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
        totalCalls: 0,
        totalSuccess: 0,
        totalFail: 0,
        totalDurationMs: 0,
        byName: {},
      },
      files: { totalLinesAdded: 0, totalLinesRemoved: 0 },
      sources: [],
    };
    mockSessionActions.getStats.mockResolvedValue(statsFixture);
    const { container } = renderApp({
      header: { items: ['title', 'environment', 'rightPanel', 'tokenUsage'] },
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

    expect(mockSessionActions.getStats).toHaveBeenCalled();
    // Docked right panel on the main chat view renders in the container.
    expect(container.textContent).toContain('Usage & Time');
    expect(container.textContent).toContain('qwen-plus::hybrid');
    expect(
      JSON.parse(
        window.localStorage.getItem('qwen-code-web-shell-right-panel-state') ??
          '{}',
      )['/tmp/project\0session-1']?.tabs,
    ).toContainEqual({
      id: 'token-usage:session-1',
      kind: 'token_usage',
      title: 'Usage & Time',
      sessionId: 'session-1',
    });

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="delete-session"]')!
        .click();
    });
    expect(container.textContent).not.toContain('qwen-plus::hybrid');
  });

  it('wires the composer context ring from the connection and opens the details panel on click', async () => {
    const usageConnection = mockConnection as typeof mockConnection & {
      tokenCount?: number;
      contextWindow?: number;
    };
    usageConnection.tokenCount = 338;
    usageConnection.contextWindow = 1000;

    mockSessionActions.getContextUsage.mockResolvedValue({
      ...paneContextFixture,
      sessionId: 'session-1',
    });
    renderApp();
    await flush();

    expect(testState.latestChatEditorProps?.visibleToolbarActions).toContain(
      'contextUsage',
    );
    expect(testState.latestChatEditorProps?.tokenCount).toBe(338);
    expect(testState.latestChatEditorProps?.contextWindow).toBe(1000);
    // The main composer always has a details panel, so its ring never falls
    // back to posting a snapshot card into the transcript.
    expect(testState.latestChatEditorProps?.onShowContextUsage).toBeUndefined();

    await act(async () => {
      testState.latestChatEditorProps?.onOpenContextUsage?.();
    });
    await flush();

    expect(mockSessionActions.getContextUsage).toHaveBeenCalledWith({
      detail: true,
      silent: true,
    });
    expect(mockStore.appendLocalUserMessage).not.toHaveBeenCalled();
  });

  it('opens the details panel from a transcript context card', async () => {
    mockSessionActions.getContextUsage.mockResolvedValue({
      ...paneContextFixture,
      sessionId: 'session-1',
    });
    renderApp();
    await flush();

    const onShowContextDetail = (
      testState.latestMessageListProps as unknown as {
        onShowContextDetail?: () => void;
      } | null
    )?.onShowContextDetail;
    expect(onShowContextDetail).toBeTypeOf('function');

    await act(async () => onShowContextDetail!());
    await flush();

    expect(mockSessionActions.getContextUsage).toHaveBeenCalledWith({
      detail: true,
      silent: true,
    });
    expect(mockStore.appendLocalUserMessage).not.toHaveBeenCalled();
  });

  it.each(['main', 'split'] as const)(
    'delegates %s composer details to the host context usage callback',
    async (entry) => {
      const onContextUsageOpen = vi.fn();
      renderApp({
        header: { items: [] },
        ...(entry === 'split' ? { splitSessionIds: ['s1'] } : {}),
        onContextUsageOpen,
      });
      await flush();
      await act(async () => {
        if (entry === 'split') {
          testState.latestSplitViewProps!.onOpenContextUsage!(
            's1',
            mockPaneSessionActions,
          );
        } else {
          testState.latestChatEditorProps!.onOpenContextUsage!();
        }
      });
      await flush();
      expect(onContextUsageOpen).toHaveBeenCalledExactlyOnceWith(
        entry === 'split' ? 's1' : 'session-1',
      );
      expect(mockSessionActions.getContextUsage).not.toHaveBeenCalled();
      expect(mockPaneSessionActions.getContextUsage).not.toHaveBeenCalled();
      expect(
        document.body.querySelector('button[title="Context Usage"]'),
      ).toBeNull();
    },
  );

  it('updates and removes the host context usage callback', async () => {
    const onContextUsageOpen = vi.fn();
    const replacement = vi.fn();
    const { rerender } = renderApp({ onContextUsageOpen });
    await flush();
    rerender({ onContextUsageOpen: replacement });
    await flush();
    await act(async () =>
      testState.latestChatEditorProps!.onOpenContextUsage!(),
    );
    expect(replacement).toHaveBeenCalledExactlyOnceWith('session-1');
    expect(onContextUsageOpen).not.toHaveBeenCalled();
    expect(mockSessionActions.getContextUsage).not.toHaveBeenCalled();
    expect(replacement).toHaveBeenCalledTimes(1);
    mockSessionActions.getContextUsage.mockClear();
    rerender({});
    await flush();
    await act(async () =>
      testState.latestChatEditorProps!.onOpenContextUsage!(),
    );
    await flush();
    expect(replacement).toHaveBeenCalledTimes(1);
    expect(mockSessionActions.getContextUsage).toHaveBeenCalledWith({
      detail: true,
      silent: true,
    });
    expect(
      document.body.querySelector('button[title="Context Usage"]'),
    ).not.toBeNull();
  });

  it('opens details and compresses through the composer with the header entry hidden', async () => {
    mockConnection.commands = [
      { name: 'compress', description: '', source: 'builtin-command' },
    ];
    mockSessionActions.getContextUsage.mockResolvedValue({
      ...paneContextFixture,
      sessionId: 'session-1',
    });
    renderApp({ header: { items: [] } });
    await flush();
    expect(mockSessionActions.getContextUsage).not.toHaveBeenCalled();
    await act(async () =>
      testState.latestChatEditorProps!.onOpenContextUsage!(),
    );
    await flush();
    expect(mockSessionActions.getContextUsage).toHaveBeenCalledWith({
      detail: true,
      silent: true,
    });
    expect(mockStore.appendLocalUserMessage).not.toHaveBeenCalled();
    let finish!: (result: { stopReason: string }) => void;
    mockSessionActions.sendPrompt.mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    let compression!: Promise<void>;
    act(() => {
      compression =
        testState.latestChatEditorProps!.contextUsageControls!.compress();
    });
    expect(mockSessionActions.sendPrompt).toHaveBeenCalledExactlyOnceWith(
      '/compress',
      { suppressInputHistory: true },
    );
    expect(testState.latestChatEditorProps!.contextUsageControls).toMatchObject(
      { canCompress: false, compressing: true },
    );
    const panelButton = Array.from(
      document.body.querySelectorAll('button'),
    ).find((button) => button.textContent === 'Compressing…')!;
    expect(panelButton.disabled).toBe(true);
    await act(async () => {
      finish({ stopReason: 'end_turn' });
      await compression;
    });
    expect(
      testState.latestChatEditorProps!.contextUsageControls?.result?.kind,
    ).toBe('completed');
    expect(document.body.textContent).toContain(
      'Compression completed. Context usage refreshed.',
    );
  });

  it('keeps composer controls stable when an unrelated pane registers or leaves', async () => {
    renderApp({ splitSessionIds: ['s1'] });
    await flush();
    const before = testState.latestChatEditorProps!.contextUsageControls;
    expect(before).toBeDefined();
    let unregister!: () => void;
    act(() => {
      unregister = testState.latestSplitViewProps!
        .registerContextUsageControls!({
        sessionId: 's1',
        canCompress: false,
        compressing: false,
        compress: vi.fn().mockResolvedValue(undefined),
        captureOwner: () => ({ isCurrent: () => true }),
        getContextUsage: mockPaneSessionActions.getContextUsage,
      });
    });
    expect(testState.latestChatEditorProps!.contextUsageControls).toBe(before);
    act(() => unregister());
    expect(testState.latestChatEditorProps!.contextUsageControls).toBe(before);
  });

  it('suppresses stale composer context usage on error and restores it on reconnect', async () => {
    const usageConnection = mockConnection as typeof mockConnection & {
      tokenCount?: number;
      contextWindow?: number;
    };
    const previous = {
      tokenCount: usageConnection.tokenCount,
      contextWindow: usageConnection.contextWindow,
    };
    Object.assign(usageConnection, {
      tokenCount: 23_000,
      contextWindow: 131_072,
    });
    try {
      const { rerender } = renderApp();
      await flush();
      expect(testState.latestChatEditorProps?.tokenCount).toBe(23_000);
      expect(testState.latestChatEditorProps?.contextWindow).toBe(131_072);
      expect(testState.latestChatEditorProps?.onOpenContextUsage).toBeTypeOf(
        'function',
      );

      mockConnection.status = 'error';
      rerender();
      await flush();
      expect(mockConnection.sessionId).toBe('session-1');
      expect(testState.latestChatEditorProps?.tokenCount).toBe(0);
      expect(testState.latestChatEditorProps?.contextWindow).toBe(0);
      expect(
        testState.latestChatEditorProps?.onOpenContextUsage,
      ).toBeUndefined();

      mockConnection.status = 'connected';
      rerender();
      await flush();
      expect(testState.latestChatEditorProps?.tokenCount).toBe(23_000);
      expect(testState.latestChatEditorProps?.contextWindow).toBe(131_072);
      expect(testState.latestChatEditorProps?.onOpenContextUsage).toBeTypeOf(
        'function',
      );
    } finally {
      Object.assign(usageConnection, previous);
    }
  });

  it('defaults the composer ring props to 0 before any usage arrives', async () => {
    // The state right after connecting (or for sessions that never emit
    // usage): the `?? 0` fallbacks must keep NaN out of the ring math.
    const usageConnection = mockConnection as typeof mockConnection & {
      tokenCount?: number;
      contextWindow?: number;
    };
    usageConnection.tokenCount = undefined;
    usageConnection.contextWindow = undefined;

    renderApp();
    await flush();

    expect(testState.latestChatEditorProps?.tokenCount).toBe(0);
    expect(testState.latestChatEditorProps?.contextWindow).toBe(0);
  });

  it('feeds the composer task chips the full task snapshot', () => {
    const agent: DaemonSessionAgentTaskStatus = {
      kind: 'agent',
      id: 'agent-running',
      label: 'Research',
      description: 'Research',
      status: 'running',
      startTime: 1,
      runtimeMs: 10,
      isBackgrounded: true,
      subagentType: 'general-purpose',
    };
    const shell: DaemonSessionShellTaskStatus = {
      kind: 'shell',
      id: 'shell-running',
      label: 'npm run build',
      description: 'npm run build',
      status: 'running',
      startTime: 2,
      runtimeMs: 20,
      command: 'npm run build',
      cwd: '/tmp/project',
    };
    testState.backgroundTasks = [agent, shell];

    renderApp({
      header: { items: ['title', 'environment', 'rightPanel'] },
      environmentPanel: {
        items: [
          'environment',
          'sources',
          'subagents',
          'backgroundTasks',
          'artifacts',
        ],
      },
    });

    // The chips pick the unfinished tasks themselves, background agents
    // included, so they need the unfiltered snapshot.
    expect(testState.latestTaskChipsTasks).toEqual([agent, shell]);
    expect(testState.latestTaskChipsIncludeAgents).toBe(true);
  });

  it('hands the task chips the full-width slot that precedes the shared status row', () => {
    const shell: DaemonSessionShellTaskStatus = {
      kind: 'shell',
      id: 'shell-running',
      label: 'npm run build',
      description: 'npm run build',
      status: 'running',
      startTime: 2,
      runtimeMs: 20,
      command: 'npm run build',
      cwd: '/tmp/project',
    };
    testState.backgroundTasks = [shell];
    testState.streamingState = 'responding';

    const { container } = renderApp({
      header: { items: ['title', 'environment', 'rightPanel'] },
      environmentPanel: {
        items: [
          'environment',
          'sources',
          'subagents',
          'backgroundTasks',
          'artifacts',
        ],
      },
    });

    const row = container.querySelector('[data-web-shell-composer-status-row]');
    expect(row).not.toBeNull();
    // The chips are mocked here, so the portal cannot run; pin the wiring it
    // depends on instead. Without `listContainerRef` the component silently
    // renders the expanded list inside its own root and no browser-free test
    // would notice.
    // `?? null` matters: `expect(undefined).not.toBeNull()` passes, so without
    // it a dropped prop would crash on the next line instead of failing here.
    const slot = testState.latestTaskChipsListContainerRef?.current ?? null;
    expect(slot).not.toBeNull();
    expect(slot!.nextElementSibling).toBe(row);
    expect(row!.contains(slot!)).toBe(false);
    expect(
      row!.querySelector('[data-testid="composer-task-chips"]'),
    ).not.toBeNull();
    expect(
      row!.querySelector('[data-testid="streaming-status"]'),
    ).not.toBeNull();
  });

  it('keeps background agents out of the chips in headerless embeds', () => {
    // Headerless embeds (e.g. the VS Code companion, header={{ items: [] }})
    // have no environment panel and keep background agents out of their
    // task surfaces.
    renderApp({ header: { items: [] } });

    expect(testState.latestTaskChipsIncludeAgents).toBe(false);
  });

  it('keeps background agents out of the chips for a custom header without explicit header configuration', () => {
    renderApp({
      header: undefined,
      renderChatHeader: () => <header>Custom session header</header>,
    });

    expect(testState.latestTaskChipsIncludeAgents).toBe(false);
  });

  it('leaves task chips to a host-provided footer', () => {
    const { container } = renderApp({
      renderFooter: () => <footer>Host footer</footer>,
    });

    expect(
      container.querySelector('[data-testid="composer-task-chips"]'),
    ).toBeNull();
    expect(testState.latestTaskChipsTasks).toBeNull();
  });

  it('explains a task as a side question from the chips "?" affordance', async () => {
    const shell: DaemonSessionShellTaskStatus = {
      kind: 'shell',
      id: 'shell-running',
      label: 'npm run build',
      description: 'npm run build',
      status: 'running',
      startTime: 2,
      runtimeMs: 20,
      command: 'npm run build',
      cwd: '/tmp/project',
    };
    const { container } = renderApp();
    await flush();

    await act(async () => {
      testState.latestTaskChipsOnExplainTask?.(shell);
      await Promise.resolve();
    });
    await flush();

    expect(mockSessionActions.btwSessionStream).toHaveBeenCalledWith(
      expect.stringContaining('Command: npm run build'),
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(container.querySelector('[class*="btwPanel"]')).not.toBeNull();
    expect(testState.latestBtwMessageProps?.answer).toBe('side answer');
    // The panel echoes a short localized line, not the composed prompt:
    // the model receives the facts, the user does not.
    expect(testState.latestBtwMessageProps?.question).toBe(
      'Explain what this task is doing: npm run build',
    );
    expect(testState.latestBtwMessageProps?.question).not.toContain(
      'Task facts:',
    );
  });

  it('keeps the panel echo short when the task label is a multi-KB command', async () => {
    const command = 'echo ' + 'x'.repeat(4_000);
    const shell: DaemonSessionShellTaskStatus = {
      kind: 'shell',
      id: 'shell-long',
      label: command,
      description: command,
      status: 'running',
      startTime: 2,
      runtimeMs: 20,
      command,
      cwd: '/tmp/project',
    };
    renderApp();
    await flush();

    await act(async () => {
      testState.latestTaskChipsOnExplainTask?.(shell);
      await Promise.resolve();
    });
    await flush();

    const panelQuestion = testState.latestBtwMessageProps?.question ?? '';
    expect(panelQuestion.length).toBeLessThanOrEqual(200);
    expect(panelQuestion).toContain('…');
    expect(panelQuestion).not.toContain('Task facts:');
    // The model still receives the composed facts, not the display line.
    const streamed = mockSessionActions.btwSessionStream.mock.calls.at(-1)?.[0];
    expect(streamed).toContain('Task facts:');
    expect(streamed.length).toBeGreaterThan(panelQuestion.length);
  });

  it('renders the zh display line in the panel for a zh session', async () => {
    const shell: DaemonSessionShellTaskStatus = {
      kind: 'shell',
      id: 'shell-zh',
      label: 'npm run build',
      description: 'npm run build',
      status: 'running',
      startTime: 2,
      runtimeMs: 20,
      command: 'npm run build',
      cwd: '/tmp/project',
    };
    renderApp({ language: 'zh-CN' });
    await flush();

    await act(async () => {
      testState.latestTaskChipsOnExplainTask?.(shell);
      await Promise.resolve();
    });
    await flush();

    expect(testState.latestBtwMessageProps?.question).toBe(
      '解释这个任务在做什么：npm run build',
    );
  });

  it('mirrors the task explanation into the detail panel props', async () => {
    const shell: DaemonSessionShellTaskStatus = {
      kind: 'shell',
      id: 'shell-running',
      label: 'npm run build',
      description: 'npm run build',
      status: 'running',
      startTime: 2,
      runtimeMs: 20,
      command: 'npm run build',
      cwd: '/tmp/project',
    };
    renderApp();
    await flush();

    // Open the shell detail panel the way clicking its chip does.
    await act(async () => {
      testState.latestTaskChipsOnSelectTask?.(shell);
      await Promise.resolve();
    });
    await flush();
    expect(testState.latestArtifactPanelProps?.explainTask?.id).toBe(
      'shell-running',
    );

    await act(async () => {
      testState.latestTaskChipsOnExplainTask?.(shell);
      await Promise.resolve();
    });
    await flush();

    const explanation = testState.latestArtifactPanelProps?.taskExplanation;
    expect(explanation?.taskId).toBe('shell-running');
    expect(explanation?.question).toBe(
      'Explain what this task is doing: npm run build',
    );
    expect(testState.latestArtifactPanelProps?.onExplainTask).toBeTypeOf(
      'function',
    );
  });

  it('keeps a settled explanation when Enter activates a button', async () => {
    const shell: DaemonSessionShellTaskStatus = {
      kind: 'shell',
      id: 'shell-running',
      label: 'npm run build',
      description: 'npm run build',
      status: 'running',
      startTime: 2,
      runtimeMs: 20,
      command: 'npm run build',
      cwd: '/tmp/project',
    };
    renderApp();
    await flush();
    await act(async () => {
      testState.latestTaskChipsOnExplainTask?.(shell);
      await Promise.resolve();
    });
    await flush();
    expect(testState.latestBtwMessageProps?.answer).toBe('side answer');

    // The window-capture dismiss shortcut must not swallow keyboard
    // activation of buttons while a settled explanation is showing. The
    // composer must be empty: with text, Enter is not a dismissal at all
    // and the pin would be vacuous.
    testState.prompt = '';
    const button = document.querySelector('button');
    expect(button).not.toBeNull();
    const event = new KeyboardEvent('keydown', {
      key: 'Enter',
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      button!.dispatchEvent(event);
    });
    expect(event.defaultPrevented).toBe(false);
    expect(document.querySelector('[class*="btwPanel"]')).not.toBeNull();
  });

  it('resolves the panel explain task for an agent tab opened without toolUseId', async () => {
    const agent: DaemonSessionAgentTaskStatus = {
      kind: 'agent',
      id: 'agent-no-tool',
      label: 'Research',
      description: 'Research',
      status: 'running',
      startTime: 1,
      runtimeMs: 10,
      isBackgrounded: true,
      subagentType: 'general-purpose',
    };
    testState.backgroundTasks = [agent];
    renderApp();
    await flush();

    // The chip open path registers the tab under toolUseId ?? id.
    await act(async () => {
      testState.latestTaskChipsOnSelectTask?.(agent);
      await Promise.resolve();
    });
    await flush();

    expect(testState.latestArtifactPanelProps?.explainTask?.id).toBe(
      'agent-no-tool',
    );
  });

  it.each(['c', 'd'])(
    'cancels a pending explanation with Ctrl+%s while a button holds focus',
    async (key) => {
      const finish = deferred<void>();
      mockSessionActions.btwSessionStream.mockImplementationOnce(
        async function* () {
          await finish.promise;
          yield {
            v: 1,
            type: 'done',
            requestId: 'btw-request',
            answer: 'too late',
          } as const;
        },
      );
      const shell: DaemonSessionShellTaskStatus = {
        kind: 'shell',
        id: 'shell-running',
        label: 'npm run build',
        description: 'npm run build',
        status: 'running',
        startTime: 2,
        runtimeMs: 20,
        command: 'npm run build',
        cwd: '/tmp/project',
      };
      renderApp();
      await flush();
      await act(async () => {
        testState.latestTaskChipsOnExplainTask?.(shell);
        await Promise.resolve();
      });
      await flush();
      expect(testState.latestBtwMessageProps?.isPending).toBe(true);

      // Clicking the "?" leaves focus on the button; the cancel chords
      // never activate a control, so they must reach the dismiss path.
      const button = document.querySelector('button');
      expect(button).not.toBeNull();
      const event = new KeyboardEvent('keydown', {
        key,
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      });
      act(() => {
        button!.dispatchEvent(event);
      });
      expect(event.defaultPrevented).toBe(true);
      expect(document.querySelector('[class*="btwPanel"]')).toBeNull();
      const signal = mockSessionActions.btwSessionStream.mock.calls.at(-1)?.[1]
        ?.signal as AbortSignal | undefined;
      expect(signal?.aborted).toBe(true);

      // A done that lands after the dismissal must not resurrect the panel
      // with a stale answer. Resolve only after the key dispatch and flush:
      // the stream loop re-checks the abort ref per event.
      await act(async () => {
        finish.resolve();
        await Promise.resolve();
      });
      await flush();
      expect(document.querySelector('[class*="btwPanel"]')).toBeNull();
    },
  );

  it.each(['c', 'd'])(
    'cancels a pending explanation with Ctrl+%s while a drawer is open',
    async (key) => {
      const finish = deferred<void>();
      mockSessionActions.btwSessionStream.mockImplementationOnce(
        async function* () {
          await finish.promise;
          yield {
            v: 1,
            type: 'done',
            requestId: 'btw-request',
            answer: 'too late',
          } as const;
        },
      );
      const shell: DaemonSessionShellTaskStatus = {
        kind: 'shell',
        id: 'shell-running',
        label: 'npm run build',
        description: 'npm run build',
        status: 'running',
        startTime: 2,
        runtimeMs: 20,
        command: 'npm run build',
        cwd: '/tmp/project',
      };
      const { container } = renderApp();
      await flush();

      // Below 1001px the detail panel renders inside DrawerContent, so an
      // open modal surface is permanently present while it is shown. The
      // cancel chords must still abort the pending side query — the drawer
      // owns Escape, not Ctrl+C/Ctrl+D.
      const drawer = document.createElement('div');
      drawer.setAttribute('data-slot', 'drawer-content');
      drawer.setAttribute('data-state', 'open');
      const drawerButton = document.createElement('button');
      drawer.append(drawerButton);
      container.append(drawer);

      await act(async () => {
        testState.latestTaskChipsOnExplainTask?.(shell);
        await Promise.resolve();
      });
      await flush();
      expect(testState.latestBtwMessageProps?.isPending).toBe(true);

      const event = new KeyboardEvent('keydown', {
        key,
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      });
      act(() => {
        drawerButton.dispatchEvent(event);
      });
      expect(event.defaultPrevented).toBe(true);
      expect(document.querySelector('[class*="btwPanel"]')).toBeNull();
      const signal = mockSessionActions.btwSessionStream.mock.calls.at(-1)?.[1]
        ?.signal as AbortSignal | undefined;
      expect(signal?.aborted).toBe(true);

      await act(async () => {
        finish.resolve();
        await Promise.resolve();
      });
      await flush();
      expect(document.querySelector('[class*="btwPanel"]')).toBeNull();
    },
  );

  it.each(['Enter', ' '])(
    'dismisses a settled explanation with %s while a drawer is open',
    async (key) => {
      const shell: DaemonSessionShellTaskStatus = {
        kind: 'shell',
        id: 'shell-running',
        label: 'npm run build',
        description: 'npm run build',
        status: 'running',
        startTime: 2,
        runtimeMs: 20,
        command: 'npm run build',
        cwd: '/tmp/project',
      };
      const { container } = renderApp();
      await flush();
      const drawer = document.createElement('div');
      drawer.setAttribute('data-slot', 'drawer-content');
      drawer.setAttribute('data-state', 'open');
      container.append(drawer);
      await act(async () => {
        testState.latestTaskChipsOnExplainTask?.(shell);
        await Promise.resolve();
      });
      await flush();
      expect(testState.latestBtwMessageProps?.isPending).toBe(false);
      testState.prompt = '';

      // The drawer owns Escape only; Enter/Space on a non-activatable
      // surface still dismiss the settled explanation the footer advertises.
      const surface = document.createElement('div');
      container.append(surface);
      const event = new KeyboardEvent('keydown', {
        key,
        bubbles: true,
        cancelable: true,
      });
      act(() => {
        surface.dispatchEvent(event);
      });
      expect(event.defaultPrevented).toBe(true);
      expect(document.querySelector('[class*="btwPanel"]')).toBeNull();
    },
  );

  it('cancels a pending explanation with Ctrl+D in the composer editor under a drawer', async () => {
    const finish = deferred<void>();
    mockSessionActions.btwSessionStream.mockImplementationOnce(
      async function* () {
        await finish.promise;
        yield {
          v: 1,
          type: 'done',
          requestId: 'btw-request',
          answer: 'too late',
        } as const;
      },
    );
    const shell: DaemonSessionShellTaskStatus = {
      kind: 'shell',
      id: 'shell-running',
      label: 'npm run build',
      description: 'npm run build',
      status: 'running',
      startTime: 2,
      runtimeMs: 20,
      command: 'npm run build',
      cwd: '/tmp/project',
    };
    const { container } = renderApp();
    await flush();
    const drawer = document.createElement('div');
    drawer.setAttribute('data-slot', 'drawer-content');
    drawer.setAttribute('data-state', 'open');
    const editor = document.createElement('textarea');
    editor.setAttribute('data-web-shell-composer-editor', '');
    drawer.append(editor);
    container.append(drawer);
    await act(async () => {
      testState.latestTaskChipsOnExplainTask?.(shell);
      await Promise.resolve();
    });
    await flush();
    expect(testState.latestBtwMessageProps?.isPending).toBe(true);

    // Ctrl+D has no copy role, even on a text surface under a drawer.
    const event = new KeyboardEvent('keydown', {
      key: 'd',
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      editor.dispatchEvent(event);
    });
    expect(event.defaultPrevented).toBe(true);
    expect(document.querySelector('[class*="btwPanel"]')).toBeNull();
    const signal = mockSessionActions.btwSessionStream.mock.calls.at(-1)?.[1]
      ?.signal as AbortSignal | undefined;
    expect(signal?.aborted).toBe(true);
    await act(async () => {
      finish.resolve();
      await Promise.resolve();
    });
    await flush();
    expect(document.querySelector('[class*="btwPanel"]')).toBeNull();
  });

  it.each(['c', 'd'])(
    'cancels a pending explanation with Ctrl+%s on a button inside a keyboard scope',
    async (key) => {
      const finish = deferred<void>();
      mockSessionActions.btwSessionStream.mockImplementationOnce(
        async function* () {
          await finish.promise;
          yield {
            v: 1,
            type: 'done',
            requestId: 'btw-request',
            answer: 'too late',
          } as const;
        },
      );
      const shell: DaemonSessionShellTaskStatus = {
        kind: 'shell',
        id: 'shell-running',
        label: 'npm run build',
        description: 'npm run build',
        status: 'running',
        startTime: 2,
        runtimeMs: 20,
        command: 'npm run build',
        cwd: '/tmp/project',
      };
      const { container } = renderApp();
      await flush();
      const scope = document.createElement('div');
      scope.setAttribute('data-keyboard-scope', '');
      const button = document.createElement('button');
      scope.append(button);
      container.append(scope);
      await act(async () => {
        testState.latestTaskChipsOnExplainTask?.(shell);
        await Promise.resolve();
      });
      await flush();
      expect(testState.latestBtwMessageProps?.isPending).toBe(true);

      // A keyboard scope is not a text surface; a button inside it cancels.
      const event = new KeyboardEvent('keydown', {
        key,
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      });
      act(() => {
        button.dispatchEvent(event);
      });
      expect(event.defaultPrevented).toBe(true);
      expect(document.querySelector('[class*="btwPanel"]')).toBeNull();
      const signal = mockSessionActions.btwSessionStream.mock.calls.at(-1)?.[1]
        ?.signal as AbortSignal | undefined;
      expect(signal?.aborted).toBe(true);
      await act(async () => {
        finish.resolve();
        await Promise.resolve();
      });
      await flush();
      expect(document.querySelector('[class*="btwPanel"]')).toBeNull();
    },
  );

  it('preserves Ctrl+C copy on a text surface under a drawer', async () => {
    const finish = deferred<void>();
    mockSessionActions.btwSessionStream.mockImplementationOnce(
      async function* () {
        await finish.promise;
        yield {
          v: 1,
          type: 'done',
          requestId: 'btw-request',
          answer: 'too late',
        } as const;
      },
    );
    const shell: DaemonSessionShellTaskStatus = {
      kind: 'shell',
      id: 'shell-running',
      label: 'npm run build',
      description: 'npm run build',
      status: 'running',
      startTime: 2,
      runtimeMs: 20,
      command: 'npm run build',
      cwd: '/tmp/project',
    };
    const { container } = renderApp();
    await flush();
    const drawer = document.createElement('div');
    drawer.setAttribute('data-slot', 'drawer-content');
    drawer.setAttribute('data-state', 'open');
    const input = document.createElement('input');
    drawer.append(input);
    container.append(drawer);
    await act(async () => {
      testState.latestTaskChipsOnExplainTask?.(shell);
      await Promise.resolve();
    });
    await flush();
    expect(testState.latestBtwMessageProps?.isPending).toBe(true);

    // Ctrl+C on a real text surface keeps its copy role — no dismiss/abort.
    const event = new KeyboardEvent('keydown', {
      key: 'c',
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      input.dispatchEvent(event);
    });
    expect(event.defaultPrevented).toBe(false);
    expect(document.querySelector('[class*="btwPanel"]')).not.toBeNull();
    const signal = mockSessionActions.btwSessionStream.mock.calls.at(-1)?.[1]
      ?.signal as AbortSignal | undefined;
    expect(signal?.aborted).toBe(false);
    await act(async () => {
      finish.resolve();
      await Promise.resolve();
    });
    await flush();
  });

  it.each(['Enter', ' '])(
    'keeps a settled explanation when %s is consumed by a keyboard scope',
    async (key) => {
      const shell: DaemonSessionShellTaskStatus = {
        kind: 'shell',
        id: 'shell-running',
        label: 'npm run build',
        description: 'npm run build',
        status: 'running',
        startTime: 2,
        runtimeMs: 20,
        command: 'npm run build',
        cwd: '/tmp/project',
      };
      const { container } = renderApp();
      await flush();
      await act(async () => {
        testState.latestTaskChipsOnExplainTask?.(shell);
        await Promise.resolve();
      });
      await flush();
      expect(testState.latestBtwMessageProps?.isPending).toBe(false);
      testState.prompt = '';

      // A keyboard-scoped status card consumes Enter/Space itself (open/close
      // detail, server actions); the explanation must yield, not dismiss.
      const scope = document.createElement('div');
      scope.setAttribute('data-keyboard-scope', '');
      container.append(scope);
      const event = new KeyboardEvent('keydown', {
        key,
        bubbles: true,
        cancelable: true,
      });
      act(() => {
        scope.dispatchEvent(event);
      });
      expect(event.defaultPrevented).toBe(false);
      expect(document.querySelector('[class*="btwPanel"]')).not.toBeNull();
    },
  );

  it.each([
    ['textarea', 'textarea'],
    ['CodeMirror editor', 'cm-editor'],
    ['select', 'select'],
    ['contenteditable empty', 'contenteditable-empty'],
    ['contenteditable plaintext-only', 'contenteditable-plaintext'],
  ])('preserves Ctrl+C copy on a %s under a drawer', async (_label, kind) => {
    const finish = deferred<void>();
    mockSessionActions.btwSessionStream.mockImplementationOnce(
      async function* () {
        await finish.promise;
        yield {
          v: 1,
          type: 'done',
          requestId: 'btw-request',
          answer: 'too late',
        } as const;
      },
    );
    const shell: DaemonSessionShellTaskStatus = {
      kind: 'shell',
      id: 'shell-running',
      label: 'npm run build',
      description: 'npm run build',
      status: 'running',
      startTime: 2,
      runtimeMs: 20,
      command: 'npm run build',
      cwd: '/tmp/project',
    };
    const { container } = renderApp();
    await flush();
    const drawer = document.createElement('div');
    drawer.setAttribute('data-slot', 'drawer-content');
    drawer.setAttribute('data-state', 'open');
    let surface: HTMLElement;
    if (kind === 'cm-editor') {
      surface = document.createElement('div');
      surface.className = 'cm-editor';
    } else if (kind === 'contenteditable-empty') {
      surface = document.createElement('div');
      surface.setAttribute('contenteditable', '');
    } else if (kind === 'contenteditable-plaintext') {
      surface = document.createElement('div');
      surface.setAttribute('contenteditable', 'plaintext-only');
    } else {
      surface = document.createElement(kind);
    }
    drawer.append(surface);
    container.append(drawer);
    await act(async () => {
      testState.latestTaskChipsOnExplainTask?.(shell);
      await Promise.resolve();
    });
    await flush();
    expect(testState.latestBtwMessageProps?.isPending).toBe(true);

    const event = new KeyboardEvent('keydown', {
      key: 'c',
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      surface.dispatchEvent(event);
    });
    expect(event.defaultPrevented).toBe(false);
    expect(document.querySelector('[class*="btwPanel"]')).not.toBeNull();
    const signal = mockSessionActions.btwSessionStream.mock.calls.at(-1)?.[1]
      ?.signal as AbortSignal | undefined;
    expect(signal?.aborted).toBe(false);
    await act(async () => {
      finish.resolve();
      await Promise.resolve();
    });
    await flush();
  });

  it('cancels a pending explanation with Ctrl+C on a text surface without a guard', async () => {
    const finish = deferred<void>();
    mockSessionActions.btwSessionStream.mockImplementationOnce(
      async function* () {
        await finish.promise;
        yield {
          v: 1,
          type: 'done',
          requestId: 'btw-request',
          answer: 'too late',
        } as const;
      },
    );
    const shell: DaemonSessionShellTaskStatus = {
      kind: 'shell',
      id: 'shell-running',
      label: 'npm run build',
      description: 'npm run build',
      status: 'running',
      startTime: 2,
      runtimeMs: 20,
      command: 'npm run build',
      cwd: '/tmp/project',
    };
    const { container } = renderApp();
    await flush();
    const input = document.createElement('input');
    container.append(input);
    await act(async () => {
      testState.latestTaskChipsOnExplainTask?.(shell);
      await Promise.resolve();
    });
    await flush();
    expect(testState.latestBtwMessageProps?.isPending).toBe(true);

    // With no guard present the copy carve-out does not apply; Ctrl+C cancels.
    const event = new KeyboardEvent('keydown', {
      key: 'c',
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      input.dispatchEvent(event);
    });
    expect(event.defaultPrevented).toBe(true);
    expect(document.querySelector('[class*="btwPanel"]')).toBeNull();
    const signal = mockSessionActions.btwSessionStream.mock.calls.at(-1)?.[1]
      ?.signal as AbortSignal | undefined;
    expect(signal?.aborted).toBe(true);
    await act(async () => {
      finish.resolve();
      await Promise.resolve();
    });
    await flush();
    expect(document.querySelector('[class*="btwPanel"]')).toBeNull();
  });

  it.each(['Enter', ' '])(
    'keeps a settled explanation when %s is consumed by a DialogShell dialog scope',
    async (key) => {
      const shell: DaemonSessionShellTaskStatus = {
        kind: 'shell',
        id: 'shell-running',
        label: 'npm run build',
        description: 'npm run build',
        status: 'running',
        startTime: 2,
        runtimeMs: 20,
        command: 'npm run build',
        cwd: '/tmp/project',
      };
      const { container } = renderApp();
      await flush();
      await act(async () => {
        testState.latestTaskChipsOnExplainTask?.(shell);
        await Promise.resolve();
      });
      await flush();
      expect(testState.latestBtwMessageProps?.isPending).toBe(false);
      testState.prompt = '';

      // DialogShell marks its dialog content a keyboard scope, so a real
      // dialog keeps Enter/Space (form submit / list actions) — unlike a
      // drawer or a marker-less dialog, which own Escape only.
      const dialog = document.createElement('div');
      dialog.setAttribute('data-slot', 'dialog-content');
      dialog.setAttribute('data-state', 'open');
      dialog.setAttribute('data-keyboard-scope', '');
      container.append(dialog);
      const event = new KeyboardEvent('keydown', {
        key,
        bubbles: true,
        cancelable: true,
      });
      act(() => {
        dialog.dispatchEvent(event);
      });
      expect(event.defaultPrevented).toBe(false);
      expect(document.querySelector('[class*="btwPanel"]')).not.toBeNull();
    },
  );

  it('dismisses a settled explanation with Enter on a dialog body without a keyboard scope', async () => {
    const shell: DaemonSessionShellTaskStatus = {
      kind: 'shell',
      id: 'shell-running',
      label: 'npm run build',
      description: 'npm run build',
      status: 'running',
      startTime: 2,
      runtimeMs: 20,
      command: 'npm run build',
      cwd: '/tmp/project',
    };
    const { container } = renderApp();
    await flush();
    await act(async () => {
      testState.latestTaskChipsOnExplainTask?.(shell);
      await Promise.resolve();
    });
    await flush();
    expect(testState.latestBtwMessageProps?.isPending).toBe(false);
    testState.prompt = '';

    // A modal surface without the scope marker owns Escape only; Enter on
    // its body still dismisses the settled explanation.
    const dialog = document.createElement('div');
    dialog.setAttribute('data-slot', 'dialog-content');
    dialog.setAttribute('data-state', 'open');
    container.append(dialog);
    const event = new KeyboardEvent('keydown', {
      key: 'Enter',
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      dialog.dispatchEvent(event);
    });
    expect(event.defaultPrevented).toBe(true);
    expect(document.querySelector('[class*="btwPanel"]')).toBeNull();
  });

  it('cancels a pending explanation with Ctrl+C on a contenteditable="false" surface under a drawer', async () => {
    const finish = deferred<void>();
    mockSessionActions.btwSessionStream.mockImplementationOnce(
      async function* () {
        await finish.promise;
        yield {
          v: 1,
          type: 'done',
          requestId: 'btw-request',
          answer: 'too late',
        } as const;
      },
    );
    const shell: DaemonSessionShellTaskStatus = {
      kind: 'shell',
      id: 'shell-running',
      label: 'npm run build',
      description: 'npm run build',
      status: 'running',
      startTime: 2,
      runtimeMs: 20,
      command: 'npm run build',
      cwd: '/tmp/project',
    };
    const { container } = renderApp();
    await flush();
    const drawer = document.createElement('div');
    drawer.setAttribute('data-slot', 'drawer-content');
    drawer.setAttribute('data-state', 'open');
    const surface = document.createElement('div');
    surface.setAttribute('contenteditable', 'false');
    drawer.append(surface);
    container.append(drawer);
    await act(async () => {
      testState.latestTaskChipsOnExplainTask?.(shell);
      await Promise.resolve();
    });
    await flush();
    expect(testState.latestBtwMessageProps?.isPending).toBe(true);

    // An explicit contenteditable="false" is not a text surface, so Ctrl+C
    // cancels even under a guard (the :not([contenteditable="false"]) half).
    const event = new KeyboardEvent('keydown', {
      key: 'c',
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      surface.dispatchEvent(event);
    });
    expect(event.defaultPrevented).toBe(true);
    expect(document.querySelector('[class*="btwPanel"]')).toBeNull();
    const signal = mockSessionActions.btwSessionStream.mock.calls.at(-1)?.[1]
      ?.signal as AbortSignal | undefined;
    expect(signal?.aborted).toBe(true);
    await act(async () => {
      finish.resolve();
      await Promise.resolve();
    });
    await flush();
    expect(document.querySelector('[class*="btwPanel"]')).toBeNull();
  });

  it.each(['Enter', ' '])(
    'keeps a settled explanation when %s is consumed by the waiting minigame',
    async (key) => {
      const shell: DaemonSessionShellTaskStatus = {
        kind: 'shell',
        id: 'shell-running',
        label: 'npm run build',
        description: 'npm run build',
        status: 'running',
        startTime: 2,
        runtimeMs: 20,
        command: 'npm run build',
        cwd: '/tmp/project',
      };
      // Render the StreamingStatus trailing slot so the real minigame trigger
      // mounts, and keep the streaming state non-idle so the open flag sticks.
      testState.streamingState = 'responding';
      testState.renderStreamingTrailing = true;
      const { container } = renderApp();
      await flush();
      const trigger = container.querySelector(
        '[data-component="waiting-minigame-trigger"]',
      );
      expect(trigger).not.toBeNull();
      await act(async () => {
        trigger?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        await Promise.resolve();
      });
      await flush();
      await act(async () => {
        testState.latestTaskChipsOnExplainTask?.(shell);
        await Promise.resolve();
      });
      await flush();
      expect(testState.latestBtwMessageProps?.isPending).toBe(false);
      testState.prompt = '';

      // The open minigame owns Enter/Space (pause/restart); the guard yields,
      // so the settled explanation survives. Panel survival is decided by the
      // guard alone, independent of whether the board also prevents default.
      const event = new KeyboardEvent('keydown', {
        key,
        bubbles: true,
        cancelable: true,
      });
      act(() => {
        document.body.dispatchEvent(event);
      });
      await flush();
      expect(document.querySelector('[class*="btwPanel"]')).not.toBeNull();
    },
  );

  it.each(['switch', 'tab', 'option', 'checkbox', 'radio'])(
    'keeps a settled explanation when Enter activates a %s',
    async (role) => {
      const shell: DaemonSessionShellTaskStatus = {
        kind: 'shell',
        id: 'shell-running',
        label: 'npm run build',
        description: 'npm run build',
        status: 'running',
        startTime: 2,
        runtimeMs: 20,
        command: 'npm run build',
        cwd: '/tmp/project',
      };
      const { container } = renderApp();
      await flush();
      await act(async () => {
        testState.latestTaskChipsOnExplainTask?.(shell);
        await Promise.resolve();
      });
      await flush();
      expect(testState.latestBtwMessageProps?.isPending).toBe(false);
      testState.prompt = '';

      const widget = document.createElement('div');
      widget.setAttribute('role', role);
      widget.setAttribute('tabindex', '0');
      container.append(widget);
      const event = new KeyboardEvent('keydown', {
        key: 'Enter',
        bubbles: true,
        cancelable: true,
      });
      act(() => {
        widget.dispatchEvent(event);
      });
      expect(event.defaultPrevented).toBe(false);
      expect(document.querySelector('[class*="btwPanel"]')).not.toBeNull();
    },
  );

  it('keeps a settled explanation when Enter activates a summary', async () => {
    const shell: DaemonSessionShellTaskStatus = {
      kind: 'shell',
      id: 'shell-running',
      label: 'npm run build',
      description: 'npm run build',
      status: 'running',
      startTime: 2,
      runtimeMs: 20,
      command: 'npm run build',
      cwd: '/tmp/project',
    };
    const { container } = renderApp();
    await flush();
    await act(async () => {
      testState.latestTaskChipsOnExplainTask?.(shell);
      await Promise.resolve();
    });
    await flush();
    expect(testState.latestBtwMessageProps?.isPending).toBe(false);
    testState.prompt = '';

    const details = document.createElement('details');
    const summary = document.createElement('summary');
    details.append(summary);
    container.append(details);
    const event = new KeyboardEvent('keydown', {
      key: 'Enter',
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      summary.dispatchEvent(event);
    });
    expect(event.defaultPrevented).toBe(false);
    expect(document.querySelector('[class*="btwPanel"]')).not.toBeNull();
  });

  it('keeps a settled explanation when Enter activates a contenteditable', async () => {
    const shell: DaemonSessionShellTaskStatus = {
      kind: 'shell',
      id: 'shell-running',
      label: 'npm run build',
      description: 'npm run build',
      status: 'running',
      startTime: 2,
      runtimeMs: 20,
      command: 'npm run build',
      cwd: '/tmp/project',
    };
    const { container } = renderApp();
    await flush();
    await act(async () => {
      testState.latestTaskChipsOnExplainTask?.(shell);
      await Promise.resolve();
    });
    await flush();
    expect(testState.latestBtwMessageProps?.isPending).toBe(false);
    testState.prompt = '';

    const editable = document.createElement('div');
    editable.setAttribute('contenteditable', 'true');
    container.append(editable);
    const event = new KeyboardEvent('keydown', {
      key: 'Enter',
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      editable.dispatchEvent(event);
    });
    expect(event.defaultPrevented).toBe(false);
    expect(document.querySelector('[class*="btwPanel"]')).not.toBeNull();
  });

  it('dismisses a settled explanation with Escape from the composer editor', async () => {
    const shell: DaemonSessionShellTaskStatus = {
      kind: 'shell',
      id: 'shell-running',
      label: 'npm run build',
      description: 'npm run build',
      status: 'running',
      startTime: 2,
      runtimeMs: 20,
      command: 'npm run build',
      cwd: '/tmp/project',
    };
    const { container } = renderApp();
    await flush();
    await act(async () => {
      testState.latestTaskChipsOnExplainTask?.(shell);
      await Promise.resolve();
    });
    await flush();
    expect(testState.latestBtwMessageProps?.isPending).toBe(false);
    testState.prompt = '';

    // Escape inside the chip row belongs to the row, not to the dismiss
    // path — the companion operand to the editor marker below.
    const chipRow = document.createElement('div');
    chipRow.setAttribute('data-web-shell-composer-task-chips', '');
    const rowButton = document.createElement('button');
    chipRow.append(rowButton);
    container.append(chipRow);
    const buttonEvent = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      rowButton.dispatchEvent(buttonEvent);
    });
    expect(buttonEvent.defaultPrevented).toBe(false);
    expect(document.querySelector('[class*="btwPanel"]')).not.toBeNull();

    // On mobile the editor is a textarea carrying the composer marker, so
    // it matches both the marker exemption and the textarea selector; the
    // marker must win and Escape must still dismiss the settled answer.
    const editor = document.createElement('textarea');
    editor.setAttribute('data-web-shell-composer-editor', '');
    container.append(editor);
    const editorEvent = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      editor.dispatchEvent(editorEvent);
    });
    expect(editorEvent.defaultPrevented).toBe(true);
    expect(document.querySelector('[class*="btwPanel"]')).toBeNull();
  });

  it('dismisses a settled explanation with Enter in the composer editor', async () => {
    const shell: DaemonSessionShellTaskStatus = {
      kind: 'shell',
      id: 'shell-running',
      label: 'npm run build',
      description: 'npm run build',
      status: 'running',
      startTime: 2,
      runtimeMs: 20,
      command: 'npm run build',
      cwd: '/tmp/project',
    };
    const { container } = renderApp();
    await flush();
    await act(async () => {
      testState.latestTaskChipsOnExplainTask?.(shell);
      await Promise.resolve();
    });
    await flush();
    expect(testState.latestBtwMessageProps?.isPending).toBe(false);
    testState.prompt = '';

    // On mobile the composer is a textarea carrying the editor marker, so
    // it matches the guard's textarea selector; the marker exclusion is
    // what keeps Enter reaching the dismiss path with an empty composer.
    const editor = document.createElement('textarea');
    editor.setAttribute('data-web-shell-composer-editor', '');
    container.append(editor);
    const event = new KeyboardEvent('keydown', {
      key: 'Enter',
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      editor.dispatchEvent(event);
    });
    expect(event.defaultPrevented).toBe(true);
    expect(document.querySelector('[class*="btwPanel"]')).toBeNull();
  });

  it('keeps a settled explanation when Enter activates a menu item', async () => {
    const shell: DaemonSessionShellTaskStatus = {
      kind: 'shell',
      id: 'shell-running',
      label: 'npm run build',
      description: 'npm run build',
      status: 'running',
      startTime: 2,
      runtimeMs: 20,
      command: 'npm run build',
      cwd: '/tmp/project',
    };
    const { container } = renderApp();
    await flush();
    await act(async () => {
      testState.latestTaskChipsOnExplainTask?.(shell);
      await Promise.resolve();
    });
    await flush();
    expect(testState.latestBtwMessageProps?.isPending).toBe(false);
    testState.prompt = '';

    // Radix menu items activate from their own keydown handler downstream
    // of the window capture phase; the exemption must name their role or
    // Enter dismisses the panel and the item never activates.
    const item = document.createElement('div');
    item.setAttribute('role', 'menuitem');
    item.setAttribute('tabindex', '0');
    container.append(item);
    const event = new KeyboardEvent('keydown', {
      key: 'Enter',
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      item.dispatchEvent(event);
    });
    expect(event.defaultPrevented).toBe(false);
    expect(document.querySelector('[class*="btwPanel"]')).not.toBeNull();
  });

  it('keeps a settled explanation when Escape closes a menu', async () => {
    const shell: DaemonSessionShellTaskStatus = {
      kind: 'shell',
      id: 'shell-running',
      label: 'npm run build',
      description: 'npm run build',
      status: 'running',
      startTime: 2,
      runtimeMs: 20,
      command: 'npm run build',
      cwd: '/tmp/project',
    };
    const { container } = renderApp();
    await flush();
    await act(async () => {
      testState.latestTaskChipsOnExplainTask?.(shell);
      await Promise.resolve();
    });
    await flush();
    expect(testState.latestBtwMessageProps?.isPending).toBe(false);
    testState.prompt = '';

    // Escape inside an open menu belongs to the menu (Radix closes it from
    // its own keydown handler); dismissing the explanation instead would
    // leave the menu open and swallow the key the widget advertises.
    const menu = document.createElement('div');
    menu.setAttribute('role', 'menu');
    const item = document.createElement('div');
    item.setAttribute('role', 'menuitem');
    item.setAttribute('tabindex', '0');
    menu.append(item);
    container.append(menu);
    const event = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      item.dispatchEvent(event);
    });
    expect(event.defaultPrevented).toBe(false);
    expect(document.querySelector('[class*="btwPanel"]')).not.toBeNull();
  });

  it('keeps a settled explanation when Space activates a button', async () => {
    const shell: DaemonSessionShellTaskStatus = {
      kind: 'shell',
      id: 'shell-running',
      label: 'npm run build',
      description: 'npm run build',
      status: 'running',
      startTime: 2,
      runtimeMs: 20,
      command: 'npm run build',
      cwd: '/tmp/project',
    };
    const { container } = renderApp();
    await flush();
    await act(async () => {
      testState.latestTaskChipsOnExplainTask?.(shell);
      await Promise.resolve();
    });
    await flush();
    expect(testState.latestBtwMessageProps?.isPending).toBe(false);
    testState.prompt = '';

    const button = document.createElement('button');
    container.append(button);
    const event = new KeyboardEvent('keydown', {
      key: ' ',
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      button.dispatchEvent(event);
    });
    expect(event.defaultPrevented).toBe(false);
    expect(document.querySelector('[class*="btwPanel"]')).not.toBeNull();
  });

  it('keeps a settled explanation when Enter is pressed with composer text', async () => {
    const shell: DaemonSessionShellTaskStatus = {
      kind: 'shell',
      id: 'shell-running',
      label: 'npm run build',
      description: 'npm run build',
      status: 'running',
      startTime: 2,
      runtimeMs: 20,
      command: 'npm run build',
      cwd: '/tmp/project',
    };
    const { container } = renderApp();
    await flush();
    await act(async () => {
      testState.latestTaskChipsOnExplainTask?.(shell);
      await Promise.resolve();
    });
    await flush();
    expect(testState.latestBtwMessageProps?.isPending).toBe(false);
    // With text in the composer, Enter belongs to the prompt, not to the
    // dismiss path — the editorHasText operand must keep the panel up.
    testState.prompt = 'draft prompt text';

    const editor = document.createElement('textarea');
    editor.setAttribute('data-web-shell-composer-editor', '');
    container.append(editor);
    const event = new KeyboardEvent('keydown', {
      key: 'Enter',
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      editor.dispatchEvent(event);
    });
    expect(event.defaultPrevented).toBe(false);
    expect(document.querySelector('[class*="btwPanel"]')).not.toBeNull();
  });

  it('keeps a settled explanation when Escape closes a confirm dialog', async () => {
    const shell: DaemonSessionShellTaskStatus = {
      kind: 'shell',
      id: 'shell-running',
      label: 'npm run build',
      description: 'npm run build',
      status: 'running',
      startTime: 2,
      runtimeMs: 20,
      command: 'npm run build',
      cwd: '/tmp/project',
    };
    const { container } = renderApp();
    await flush();
    await act(async () => {
      testState.latestTaskChipsOnExplainTask?.(shell);
      await Promise.resolve();
    });
    await flush();
    expect(testState.latestBtwMessageProps?.isPending).toBe(false);
    testState.prompt = '';

    // A component-local Radix confirm portals in as an open alert-dialog
    // surface; it owns Escape, so the explanation must survive.
    const dialog = document.createElement('div');
    dialog.setAttribute('role', 'alertdialog');
    dialog.setAttribute('data-slot', 'alert-dialog-content');
    dialog.setAttribute('data-state', 'open');
    const confirmButton = document.createElement('button');
    dialog.append(confirmButton);
    container.append(dialog);
    const event = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      confirmButton.dispatchEvent(event);
    });
    expect(event.defaultPrevented).toBe(false);
    expect(document.querySelector('[class*="btwPanel"]')).not.toBeNull();
  });

  it('keeps a settled explanation and does not arm cancel when Escape is inside a keyboard scope', async () => {
    testState.streamingState = 'responding';
    const shell: DaemonSessionShellTaskStatus = {
      kind: 'shell',
      id: 'shell-running',
      label: 'npm run build',
      description: 'npm run build',
      status: 'running',
      startTime: 2,
      runtimeMs: 20,
      command: 'npm run build',
      cwd: '/tmp/project',
    };
    const { container } = renderApp();
    await flush();
    await act(async () => {
      testState.latestTaskChipsOnExplainTask?.(shell);
      await Promise.resolve();
    });
    await flush();
    expect(testState.latestBtwMessageProps?.isPending).toBe(false);
    testState.prompt = '';

    const scope = document.createElement('div');
    scope.setAttribute('data-keyboard-scope', '');
    const inner = document.createElement('button');
    scope.append(inner);
    container.append(scope);
    const event = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      inner.dispatchEvent(event);
    });
    await flush();
    expect(event.defaultPrevented).toBe(false);
    expect(document.querySelector('[class*="btwPanel"]')).not.toBeNull();
    // The scoped surface's own delayed handler owns Escape; the app-level
    // handler must not arm the two-press turn cancel behind the panel.
    expect(testState.latestChatEditorProps?.cancelArmed).toBe(false);
  });

  it('keeps a settled explanation when Enter opens a grid row', async () => {
    const shell: DaemonSessionShellTaskStatus = {
      kind: 'shell',
      id: 'shell-running',
      label: 'npm run build',
      description: 'npm run build',
      status: 'running',
      startTime: 2,
      runtimeMs: 20,
      command: 'npm run build',
      cwd: '/tmp/project',
    };
    const { container } = renderApp();
    await flush();
    await act(async () => {
      testState.latestTaskChipsOnExplainTask?.(shell);
      await Promise.resolve();
    });
    await flush();
    expect(testState.latestBtwMessageProps?.isPending).toBe(false);
    testState.prompt = '';

    // The trajectory grid opens the active row on Enter/Space.
    const grid = document.createElement('div');
    grid.setAttribute('role', 'grid');
    grid.setAttribute('tabindex', '0');
    container.append(grid);
    const event = new KeyboardEvent('keydown', {
      key: 'Enter',
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      grid.dispatchEvent(event);
    });
    expect(event.defaultPrevented).toBe(false);
    expect(document.querySelector('[class*="btwPanel"]')).not.toBeNull();
  });

  it('dismisses a settled explanation with Escape on a grid without a selection', async () => {
    const shell: DaemonSessionShellTaskStatus = {
      kind: 'shell',
      id: 'shell-running',
      label: 'npm run build',
      description: 'npm run build',
      status: 'running',
      startTime: 2,
      runtimeMs: 20,
      command: 'npm run build',
      cwd: '/tmp/project',
    };
    const { container } = renderApp();
    await flush();
    await act(async () => {
      testState.latestTaskChipsOnExplainTask?.(shell);
      await Promise.resolve();
    });
    await flush();
    expect(testState.latestBtwMessageProps?.isPending).toBe(false);
    testState.prompt = '';

    // The grid claims Escape only with a row selection; with none, Escape
    // belongs to the explanation, not to the grid.
    const grid = document.createElement('div');
    grid.setAttribute('role', 'grid');
    grid.setAttribute('tabindex', '0');
    container.append(grid);
    const event = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      grid.dispatchEvent(event);
    });
    expect(event.defaultPrevented).toBe(true);
    expect(document.querySelector('[class*="btwPanel"]')).toBeNull();
  });

  it('does not arm a turn cancel when Escape dismisses the explanation over a grid', async () => {
    testState.streamingState = 'responding';
    const shell: DaemonSessionShellTaskStatus = {
      kind: 'shell',
      id: 'shell-running',
      label: 'npm run build',
      description: 'npm run build',
      status: 'running',
      startTime: 2,
      runtimeMs: 20,
      command: 'npm run build',
      cwd: '/tmp/project',
    };
    const { container } = renderApp();
    await flush();
    await act(async () => {
      testState.latestTaskChipsOnExplainTask?.(shell);
      await Promise.resolve();
    });
    await flush();
    expect(testState.latestBtwMessageProps?.isPending).toBe(false);
    testState.prompt = '';

    const grid = document.createElement('div');
    grid.setAttribute('role', 'grid');
    grid.setAttribute('tabindex', '0');
    container.append(grid);
    const event = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      grid.dispatchEvent(event);
    });
    await flush();
    // The dismissal consumes the key (preventDefault), so the app-level
    // Escape handler bails and never arms the two-press turn cancel.
    expect(document.querySelector('[class*="btwPanel"]')).toBeNull();
    expect(testState.latestChatEditorProps?.cancelArmed).toBe(false);
  });

  it('dismisses a settled explanation with Space on a non-activatable surface', async () => {
    const shell: DaemonSessionShellTaskStatus = {
      kind: 'shell',
      id: 'shell-running',
      label: 'npm run build',
      description: 'npm run build',
      status: 'running',
      startTime: 2,
      runtimeMs: 20,
      command: 'npm run build',
      cwd: '/tmp/project',
    };
    const { container } = renderApp();
    await flush();
    await act(async () => {
      testState.latestTaskChipsOnExplainTask?.(shell);
      await Promise.resolve();
    });
    await flush();
    expect(testState.latestBtwMessageProps?.isPending).toBe(false);
    testState.prompt = '';

    // The footer advertises Space to dismiss; on a non-activatable surface
    // with an empty composer, Space must reach the dismiss path.
    const surface = document.createElement('div');
    container.append(surface);
    const event = new KeyboardEvent('keydown', {
      key: ' ',
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      surface.dispatchEvent(event);
    });
    expect(event.defaultPrevented).toBe(true);
    expect(document.querySelector('[class*="btwPanel"]')).toBeNull();
  });

  it('dismisses a settled explanation with Escape outside the chip row', async () => {
    const shell: DaemonSessionShellTaskStatus = {
      kind: 'shell',
      id: 'shell-running',
      label: 'npm run build',
      description: 'npm run build',
      status: 'running',
      startTime: 2,
      runtimeMs: 20,
      command: 'npm run build',
      cwd: '/tmp/project',
    };
    const { container } = renderApp();
    await flush();
    await act(async () => {
      testState.latestTaskChipsOnExplainTask?.(shell);
      await Promise.resolve();
    });
    await flush();
    expect(testState.latestBtwMessageProps?.isPending).toBe(false);
    testState.prompt = '';

    // Escape inside the chip row belongs to the row's own handlers (close
    // the list back to its chip), not to the dismiss path.
    const chipRow = document.createElement('div');
    chipRow.setAttribute('data-web-shell-composer-task-chips', '');
    const rowButton = document.createElement('button');
    chipRow.append(rowButton);
    container.append(chipRow);
    const rowEvent = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      rowButton.dispatchEvent(rowEvent);
    });
    expect(rowEvent.defaultPrevented).toBe(false);
    expect(document.querySelector('[class*="btwPanel"]')).not.toBeNull();

    // Escape on any other control — e.g. the panel header "?" that holds
    // focus after a click — dismisses, as the panel's key hint advertises.
    const panelButton = document.createElement('button');
    container.append(panelButton);
    const event = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      panelButton.dispatchEvent(event);
    });
    expect(event.defaultPrevented).toBe(true);
    expect(document.querySelector('[class*="btwPanel"]')).toBeNull();
  });

  it('cancels a pending explanation with Escape on a button outside the chip row', async () => {
    const finish = deferred<void>();
    mockSessionActions.btwSessionStream.mockImplementationOnce(
      async function* () {
        await finish.promise;
        yield {
          v: 1,
          type: 'done',
          requestId: 'btw-request',
          answer: 'too late',
        } as const;
      },
    );
    const shell: DaemonSessionShellTaskStatus = {
      kind: 'shell',
      id: 'shell-running',
      label: 'npm run build',
      description: 'npm run build',
      status: 'running',
      startTime: 2,
      runtimeMs: 20,
      command: 'npm run build',
      cwd: '/tmp/project',
    };
    const { container } = renderApp();
    await flush();
    await act(async () => {
      testState.latestTaskChipsOnExplainTask?.(shell);
      await Promise.resolve();
    });
    await flush();
    expect(testState.latestBtwMessageProps?.isPending).toBe(true);

    const panelButton = document.createElement('button');
    container.append(panelButton);
    const event = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      panelButton.dispatchEvent(event);
    });
    expect(event.defaultPrevented).toBe(true);
    expect(document.querySelector('[class*="btwPanel"]')).toBeNull();

    // A done that lands after the dismissal must not resurrect the panel.
    await act(async () => {
      finish.resolve();
      await Promise.resolve();
    });
    await flush();
    expect(document.querySelector('[class*="btwPanel"]')).toBeNull();
  });

  it('resolves the panel explain task for an agent tab opened with toolUseId', async () => {
    const agent: DaemonSessionAgentTaskStatus = {
      kind: 'agent',
      id: 'agent-with-tool',
      toolUseId: 'agent-call',
      label: 'Research',
      description: 'Research',
      status: 'running',
      startTime: 1,
      runtimeMs: 10,
      isBackgrounded: true,
      subagentType: 'general-purpose',
    };
    testState.backgroundTasks = [agent];
    renderApp();
    await flush();

    // Real background agents carry a toolUseId; the open path registers
    // the tab under it, so the first operand is the production path.
    await act(async () => {
      testState.latestTaskChipsOnSelectTask?.(agent);
      await Promise.resolve();
    });
    await flush();

    expect(testState.latestArtifactPanelProps?.explainTask?.id).toBe(
      'agent-with-tool',
    );
  });

  it('resolves the panel explain task for a monitor tab', async () => {
    const monitor: DaemonSessionMonitorTaskStatus = {
      kind: 'monitor',
      id: 'monitor-1',
      label: 'monitor-label',
      description: 'watch server log',
      status: 'running',
      startTime: 1_000,
      runtimeMs: 5_000,
      command: 'tail -f server.log',
      eventCount: 3,
      lastEventTime: 5_000,
      droppedLines: 0,
    };
    testState.backgroundTasks = [monitor];
    renderApp();
    await flush();

    await act(async () => {
      testState.latestTaskChipsOnSelectTask?.(monitor);
      await Promise.resolve();
    });
    await flush();

    expect(testState.latestArtifactPanelProps?.explainTask?.id).toBe(
      'monitor-1',
    );
  });

  it('offers no panel explain task for a workflow tab', async () => {
    mockConnection.capabilities.features = [
      'session_agents',
      'session_agent_trace',
    ];
    mockWorkspace.client.sessionAgentTrace.mockResolvedValue({
      v: 1,
      sessionId: 'session-1',
      nodes: [],
      rootAgentIds: [],
      warnings: [],
    });
    window.localStorage.setItem(
      'qwen-code-web-shell-right-panel-state',
      JSON.stringify({
        '/tmp/project\0session-1': {
          open: true,
          activeTabId: 'workflow:session-1',
          tabs: [
            {
              id: 'workflow:session-1',
              kind: 'workflow',
              title: 'Workflow',
              sessionId: 'session-1',
            },
          ],
        },
      }),
    );
    renderApp();
    await flush();
    await flush();

    // Workflow tabs name no run; the resolver's tail returns null. The
    // panel must actually be showing the workflow tab, or the null would
    // be satisfied by an absent panel instead of the resolver.
    expect(testState.latestArtifactPanelProps).not.toBeNull();
    expect(testState.latestArtifactPanelProps?.explainTask ?? null).toBeNull();
  });

  it('keeps the /btw prefix and never mirrors a typed side question', async () => {
    const shell: DaemonSessionShellTaskStatus = {
      kind: 'shell',
      id: 'shell-running',
      label: 'npm run build',
      description: 'npm run build',
      status: 'running',
      startTime: 2,
      runtimeMs: 20,
      command: 'npm run build',
      cwd: '/tmp/project',
    };
    const { container } = renderApp();
    await flush();
    // An explainable tab is active, so a derivation that mirrored every
    // btw answer would produce a mirror here — the typed answer must not.
    await act(async () => {
      testState.latestTaskChipsOnSelectTask?.(shell);
      await Promise.resolve();
    });
    await flush();
    expect(testState.latestArtifactPanelProps?.explainTask?.id).toBe(
      'shell-running',
    );

    testState.prompt = '/btw explain the current implementation';
    await clickSubmit(container);
    await flush();

    expect(testState.latestBtwMessageProps?.isPending).toBe(false);
    // A typed /btw echoes the user's own command: the prefix stays, and
    // without a taskId the answer must not mirror into the detail panel.
    expect(testState.latestBtwMessageProps?.hidePrefix).toBe(false);
    expect(
      testState.latestArtifactPanelProps?.taskExplanation ?? null,
    ).toBeNull();
  });

  it('locates a workflow chip in the transcript and opens its row', async () => {
    testState.messages = [
      {
        id: 'workflow-message',
        role: 'tool_group',
        tools: [
          {
            callId: 'workflow-call',
            toolName: 'Workflow',
            status: 'completed',
            args: {},
          },
        ],
      },
    ];
    renderApp();
    await flush();
    messageListScrollToMessage.mockClear();

    await act(async () => {
      testState.latestTaskChipsOnSelectTask?.({
        ...unlinkedWorkflowTask,
        toolUseId: 'workflow-call',
      });
      await Promise.resolve();
    });

    expect(messageListScrollToMessage).toHaveBeenCalledWith(
      'workflow-message',
      'workflow-call',
    );
    expect(testState.latestTasksStatusProps).toBeNull();
  });

  it.each([
    ['the shipped entry', {}],
    ['a headerless embed', { header: { items: [] } }],
  ] as const)(
    'opens shell, monitor and agent chips in the right panel in %s',
    async (_entry, options) => {
      const shell: DaemonSessionShellTaskStatus = {
        kind: 'shell',
        id: 'shell-chip',
        label: 'npm run dev',
        description: 'npm run dev',
        status: 'running',
        startTime: 1,
        runtimeMs: 10,
        command: 'npm run dev',
        cwd: '/tmp/project',
      };
      const monitor: DaemonSessionMonitorTaskStatus = {
        kind: 'monitor',
        id: 'monitor-chip',
        label: 'Watch server log',
        description: 'Watch server log',
        status: 'running',
        startTime: 2,
        runtimeMs: 20,
      };
      const agent: DaemonSessionAgentTaskStatus = {
        kind: 'agent',
        id: 'agent-chip',
        label: 'Research the API',
        description: 'Research the API',
        status: 'running',
        startTime: 3,
        runtimeMs: 30,
        isBackgrounded: true,
        subagentType: 'general-purpose',
      };
      const { container } = renderApp(options);
      await flush();

      for (const task of [shell, monitor, agent]) {
        await act(async () => {
          testState.latestTaskChipsOnSelectTask?.(task);
          await Promise.resolve();
        });
        await flush();
      }

      // One right-panel tab per chip, none of them the tasks dialog.
      expect(container.querySelectorAll('button[title="Close"]')).toHaveLength(
        3,
      );
      expect(container.querySelector('button[title="npm"]')).not.toBeNull();
      expect(container.textContent).toContain('Watch server log');
      expect(container.textContent).toContain('Agent: Research the API');
      expect(testState.latestTasksStatusProps).toBeNull();
    },
  );

  it('opens the tasks dialog for a workflow chip with no transcript row', async () => {
    renderApp();
    await flush();

    await act(async () => {
      testState.latestTaskChipsOnSelectTask?.(unlinkedWorkflowTask, true);
      await Promise.resolve();
    });
    await flush();

    expect(testState.latestTasksStatusProps).not.toBeNull();
  });

  it('collapses a shell or monitor right-panel tab when its chip is clicked again, and switches when another chip is clicked', async () => {
    const shell: DaemonSessionShellTaskStatus = {
      kind: 'shell',
      id: 'shell-toggle',
      label: 'npm run dev',
      description: 'npm run dev',
      status: 'running',
      startTime: 1,
      runtimeMs: 10,
      command: 'npm run dev',
      cwd: '/tmp/project',
    };
    const monitor: DaemonSessionMonitorTaskStatus = {
      kind: 'monitor',
      id: 'monitor-toggle',
      label: 'Watch server log',
      description: 'Watch server log',
      status: 'running',
      startTime: 2,
      runtimeMs: 20,
    };
    const { container } = renderApp();
    await flush();

    expect(testState.latestTaskChipsIsTaskOpen?.(shell)).toBe(false);
    expect(container.querySelector('button[title="Close"]')).toBeNull();

    // First direct activation opens the shell tab.
    await act(async () => {
      testState.latestTaskChipsOnSelectTask?.(shell, true);
      await Promise.resolve();
    });
    await flush();
    expect(container.querySelector('button[title="npm"]')).not.toBeNull();
    expect(testState.latestTaskChipsIsTaskOpen?.(shell)).toBe(true);
    expect(testState.latestTaskChipsIsTaskOpen?.(monitor)).toBe(false);

    // Clicking a different chip switches to its tab without closing the panel.
    await act(async () => {
      testState.latestTaskChipsOnSelectTask?.(monitor, true);
      await Promise.resolve();
    });
    await flush();
    expect(container.querySelectorAll('button[title="Close"]')).toHaveLength(2);
    expect(testState.latestTaskChipsIsTaskOpen?.(shell)).toBe(false);
    expect(testState.latestTaskChipsIsTaskOpen?.(monitor)).toBe(true);

    // Clicking the currently active monitor chip collapses the right panel.
    await act(async () => {
      testState.latestTaskChipsOnSelectTask?.(monitor, true);
      await Promise.resolve();
    });
    await flush();
    expect(container.querySelector('button[title="Close"]')).toBeNull();
    expect(testState.latestTaskChipsIsTaskOpen?.(monitor)).toBe(false);

    // Direct activation reopens the shell and a repeat activation closes it.
    await act(async () => {
      testState.latestTaskChipsOnSelectTask?.(shell, true);
      await Promise.resolve();
    });
    await flush();
    expect(container.querySelector('button[title="npm"]')).not.toBeNull();
    expect(testState.latestTaskChipsIsTaskOpen?.(shell)).toBe(true);

    await act(async () => {
      testState.latestTaskChipsOnSelectTask?.(shell, true);
      await Promise.resolve();
    });
    await flush();
    expect(container.querySelector('button[title="Close"]')).toBeNull();
    expect(testState.latestTaskChipsIsTaskOpen?.(shell)).toBe(false);
  });

  it('closes whichever alias is active when standard and background tabs share one task', async () => {
    const shell: DaemonSessionShellTaskStatus = {
      kind: 'shell',
      id: 'shell-two-alias-tabs',
      command: 'sleep 900',
      label: 'Keep validation shell alive',
      description: 'Keep validation shell alive',
      status: 'running',
      startTime: 1,
      runtimeMs: 10,
    };
    mockWorkspace.client.sessionTasks.mockResolvedValue({
      v: 1,
      sessionId: 'session-1',
      tasks: [shell],
    });
    const transcript =
      deferred<
        Awaited<
          ReturnType<typeof mockWorkspace.client.getSessionTranscriptPage>
        >
      >();
    mockWorkspace.client.getSessionTranscriptPage.mockReturnValueOnce(
      transcript.promise,
    );
    const { container } = renderApp();
    await flush();

    await act(async () => {
      testState.latestTaskChipsOnSelectTask?.(shell, true);
      await Promise.resolve();
    });
    await act(async () => {
      testState.backgroundDetails?.({
        id: 'background-two-alias-tabs',
        turnId: 'background-two-alias-tabs',
        taskId: shell.id,
        kind: 'shell',
        label: shell.label,
        startedAt: 1,
      });
    });
    await flush();
    const backgroundId = `background:session-1:${shell.id}`;
    expect(
      testState.latestArtifactPanelProps?.tabs.map((tab) => tab.id),
    ).toEqual([`shell:${shell.id}`, backgroundId]);
    expect(testState.latestArtifactPanelProps?.activeTabId).toBe(backgroundId);
    expect(testState.latestTaskChipsIsTaskOpen?.(shell)).toBe(true);

    await act(async () => {
      testState.latestTaskChipsOnSelectTask?.(shell, true);
      await Promise.resolve();
    });
    await flush();
    expect(container.querySelector('button[title="Close"]')).toBeNull();
    expect(testState.latestArtifactPanelProps?.tabs).toHaveLength(2);
    await act(async () => {
      transcript.resolve({
        v: 1,
        sessionId: 'session-1',
        events: [],
        hasMore: false,
      });
      await Promise.resolve();
    });
  });

  it('toggles an unlinked workflow tasks dialog closed on repeat chip click and drops stale in-flight responses', async () => {
    mockConnection.supportedCommands = { workflowsEnabled: true };
    const { container } = renderApp();
    await flush();

    type WorkflowTasksSnapshot = Awaited<
      ReturnType<typeof mockSessionActions.getWorkflowTasks>
    >;
    const first = deferred<WorkflowTasksSnapshot>();
    const second = deferred<WorkflowTasksSnapshot>();
    mockSessionActions.getWorkflowTasks
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);

    await act(async () => {
      testState.latestTaskChipsOnSelectTask?.(unlinkedWorkflowTask, true);
    });
    await act(async () => {
      testState.latestTaskChipsOnSelectTask?.(unlinkedWorkflowTask, true);
    });
    expect(mockSessionActions.getWorkflowTasks).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-testid="dialog-shell"]')).toBeNull();

    // A fresh activation after cancelling the first fetch can still open it.
    await act(async () => {
      testState.latestTaskChipsOnSelectTask?.(unlinkedWorkflowTask, true);
    });
    await act(async () => {
      second.resolve({
        v: 1,
        sessionId: 'session-1',
        now: 2,
        tasks: [],
      });
      await Promise.resolve();
    });
    await flush();

    expect(testState.latestTaskChipsIsTaskOpen?.(unlinkedWorkflowTask)).toBe(
      true,
    );
    expect(
      container.querySelector('[data-testid="dialog-shell"]'),
    ).not.toBeNull();

    // Clicking the workflow chip again closes the tasks dialog without refetching.
    await act(async () => {
      testState.latestTaskChipsOnSelectTask?.(unlinkedWorkflowTask, true);
      await Promise.resolve();
    });
    await flush();

    expect(mockSessionActions.getWorkflowTasks).toHaveBeenCalledTimes(2);
    expect(testState.latestTaskChipsIsTaskOpen?.(unlinkedWorkflowTask)).toBe(
      false,
    );
    expect(container.querySelector('[data-testid="dialog-shell"]')).toBeNull();

    // Resolving the earlier in-flight request must not re-open the closed dialog.
    await act(async () => {
      first.resolve({
        v: 1,
        sessionId: 'session-1',
        now: 1,
        tasks: [],
      });
      await Promise.resolve();
    });
    await flush();

    expect(testState.latestTaskChipsIsTaskOpen?.(unlinkedWorkflowTask)).toBe(
      false,
    );
    expect(container.querySelector('[data-testid="dialog-shell"]')).toBeNull();
  });

  it('closes a transcript-background shell tab on its chip instead of duplicating it', async () => {
    mockWorkspace.client.sessionTasks.mockResolvedValue({
      v: 1,
      sessionId: 'session-1',
      tasks: [
        {
          kind: 'shell',
          id: 'cli-bg-shell-success',
          command: 'echo ok',
          label: 'echo ok',
          description: 'echo ok',
          status: 'completed',
          startTime: 1,
          runtimeMs: 10,
        },
      ],
    });
    const { container } = renderApp();
    await flush();

    await act(async () => {
      await testState.backgroundDetails?.({
        id: 'background-shell',
        turnId: 'successful-shell',
        taskId: 'cli-bg-shell-success',
        kind: 'shell',
        name: 'background_task',
        status: 'completed',
        message: 'Command completed.',
        timestamp: '2026-10-25T08:00:00.000Z',
        rawOutput: {
          task: {
            id: 'cli-bg-shell-success',
            kind: 'shell',
            command: 'echo ok',
            label: 'echo ok',
            description: 'echo ok',
          },
        },
      });
    });
    await flush();
    expect(container.querySelector('button[title="echo"]')).not.toBeNull();

    const task = (await mockWorkspace.client.sessionTasks()).tasks[0]!;
    expect(task.kind).toBe('shell');
    expect(testState.latestTaskChipsIsTaskOpen?.(task)).toBe(true);

    await act(async () => {
      testState.latestTaskChipsOnSelectTask?.(task, true);
      await Promise.resolve();
    });
    await flush();
    expect(container.querySelector('button[title="Close"]')).toBeNull();
  });

  it('does not let a pending tasks dialog cover a newer agent detail selection', async () => {
    mockConnection.supportedCommands = { workflowsEnabled: true };
    const { container } = renderApp();
    await flush();
    const pending =
      deferred<
        Awaited<ReturnType<typeof mockSessionActions.getWorkflowTasks>>
      >();
    mockSessionActions.getWorkflowTasks.mockReturnValueOnce(pending.promise);

    await act(async () => {
      testState.latestTaskChipsOnSelectTask?.(unlinkedWorkflowTask, true);
    });
    expect(mockSessionActions.getWorkflowTasks).toHaveBeenCalledTimes(1);

    await act(async () => {
      testState.latestTaskChipsOnSelectTask?.({
        kind: 'agent',
        id: 'agent-new-detail',
        toolUseId: 'agent-call',
        label: 'Research the API',
        description: 'Research the API',
        status: 'running',
        startTime: 3,
        runtimeMs: 30,
        isBackgrounded: true,
        subagentType: 'general-purpose',
      });
      await Promise.resolve();
    });
    await flush();

    await act(async () => {
      pending.resolve({
        v: 1,
        sessionId: 'session-1',
        now: 1,
        tasks: [],
      });
      await Promise.resolve();
    });
    await flush();

    expect(container.querySelector('[data-testid="dialog-shell"]')).toBeNull();
    expect(container.textContent).toContain('Agent: Research the API');
  });

  it('cancels an old tasks request when closing the already-open chip panel', async () => {
    mockConnection.supportedCommands = { workflowsEnabled: true };
    const { container } = renderApp();
    await flush();
    const shell: DaemonSessionShellTaskStatus = {
      kind: 'shell',
      id: 'shell-close-cancel',
      label: 'npm run test',
      description: 'npm run test',
      status: 'running',
      startTime: 1,
      runtimeMs: 10,
      command: 'npm run test',
    };
    const pending =
      deferred<
        Awaited<ReturnType<typeof mockSessionActions.getWorkflowTasks>>
      >();
    mockSessionActions.getWorkflowTasks.mockReturnValueOnce(pending.promise);

    await act(async () => {
      testState.latestTaskChipsOnSelectTask?.(shell, true);
      await Promise.resolve();
    });
    await flush();
    expect(testState.latestTaskChipsIsTaskOpen?.(shell)).toBe(true);

    await act(async () => {
      testState.latestTaskChipsOnSelectTask?.(unlinkedWorkflowTask, true);
    });
    await act(async () => {
      testState.latestTaskChipsOnSelectTask?.(shell, true);
      await Promise.resolve();
    });
    await flush();
    expect(testState.latestTaskChipsIsTaskOpen?.(shell)).toBe(false);

    await act(async () => {
      pending.resolve({
        v: 1,
        sessionId: 'session-1',
        now: 1,
        tasks: [],
      });
      await Promise.resolve();
    });
    await flush();

    expect(container.querySelector('[data-testid="dialog-shell"]')).toBeNull();
    expect(container.querySelector('button[title="Close"]')).toBeNull();
  });

  it('closes a background agent tab on its chip while hydration is still pending', async () => {
    const transcript =
      deferred<
        Awaited<
          ReturnType<typeof mockWorkspace.client.getSessionTranscriptPage>
        >
      >();
    mockWorkspace.client.getSessionTranscriptPage.mockReturnValueOnce(
      transcript.promise,
    );
    const { container } = renderApp();
    await flush();

    await act(async () => {
      await testState.backgroundDetails?.({
        id: 'background-agent',
        turnId: 'background-agent-call',
        taskId: 'agent-call',
        kind: 'agent',
        name: 'background_task',
        status: 'running',
        message: 'Agent is working.',
        timestamp: '2026-10-25T08:00:00.000Z',
        rawOutput: {
          task: {
            id: 'agent-call',
            kind: 'agent',
            label: 'Research the API',
            description: 'Research the API',
          },
        },
      });
    });
    await flush();
    expect(mockWorkspace.client.getSessionTranscriptPage).toHaveBeenCalled();

    expect(
      testState.latestTaskChipsIsTaskOpen?.({
        kind: 'agent',
        id: 'agent-call',
        toolUseId: 'agent-call',
        label: 'Research the API',
        description: 'Research the API',
        status: 'running',
        startTime: 3,
        runtimeMs: 30,
        isBackgrounded: true,
        subagentType: 'general-purpose',
      }),
    ).toBe(true);

    await act(async () => {
      testState.latestTaskChipsOnSelectTask?.(
        {
          kind: 'agent',
          id: 'agent-call',
          toolUseId: 'agent-call',
          label: 'Research the API',
          description: 'Research the API',
          status: 'running',
          startTime: 3,
          runtimeMs: 30,
          isBackgrounded: true,
          subagentType: 'general-purpose',
        },
        true,
      );
      await Promise.resolve();
    });
    await flush();
    expect(container.querySelector('button[title="Close"]')).toBeNull();

    await act(async () => {
      transcript.resolve({
        v: 1,
        sessionId: 'session-1',
        events: [],
        hasMore: false,
      });
      await Promise.resolve();
    });
    await flush();
    expect(container.querySelector('button[title="Close"]')).toBeNull();
  });

  it('does not let a pending tasks dialog cover a newly located workflow row', async () => {
    mockConnection.supportedCommands = { workflowsEnabled: true };
    testState.messages = [
      {
        id: 'workflow-message',
        role: 'tool_group',
        tools: [
          {
            callId: 'workflow-call',
            toolName: 'Workflow',
            status: 'completed',
            args: {},
          },
        ],
      },
    ];
    const { container } = renderApp();
    await flush();
    messageListScrollToMessage.mockClear();
    const pending =
      deferred<
        Awaited<ReturnType<typeof mockSessionActions.getWorkflowTasks>>
      >();
    mockSessionActions.getWorkflowTasks.mockReturnValueOnce(pending.promise);

    await act(async () => {
      testState.latestTaskChipsOnSelectTask?.(unlinkedWorkflowTask, true);
    });
    await act(async () => {
      testState.latestTaskChipsOnSelectTask?.(
        {
          ...unlinkedWorkflowTask,
          toolUseId: 'workflow-call',
        },
        true,
      );
      await Promise.resolve();
    });
    await flush();
    expect(messageListScrollToMessage).toHaveBeenCalledWith(
      'workflow-message',
      'workflow-call',
    );

    await act(async () => {
      pending.resolve({
        v: 1,
        sessionId: 'session-1',
        now: 1,
        tasks: [],
      });
      await Promise.resolve();
    });
    await flush();

    expect(container.querySelector('[data-testid="dialog-shell"]')).toBeNull();
  });

  it.each([false, true])(
    'uses a newly available Workflow transcript instead of cancelling its fallback (available=%s)',
    async (transcriptAvailable) => {
      mockConnection.supportedCommands = { workflowsEnabled: true };
      testState.messages = [];
      const { container, rerender } = renderApp();
      await flush();
      const task: DaemonSessionWorkflowTaskStatus = {
        ...unlinkedWorkflowTask,
        toolUseId: 'workflow-call',
      };
      const pending =
        deferred<
          Awaited<ReturnType<typeof mockSessionActions.getWorkflowTasks>>
        >();
      mockSessionActions.getWorkflowTasks.mockReturnValueOnce(pending.promise);
      messageListScrollToMessage.mockClear();

      await act(async () => {
        testState.latestTaskChipsOnSelectTask?.(task, true);
      });
      expect(mockSessionActions.getWorkflowTasks).toHaveBeenCalledTimes(1);
      if (transcriptAvailable) {
        testState.messages = [
          {
            id: 'workflow-message',
            role: 'tool_group',
            tools: [
              {
                callId: 'workflow-call',
                toolName: 'Workflow',
                status: 'completed',
                args: {},
              },
            ],
          },
        ];
        rerender();
      }

      await act(async () => {
        testState.latestTaskChipsOnSelectTask?.(task, true);
        await Promise.resolve();
      });
      if (transcriptAvailable) {
        expect(messageListScrollToMessage).toHaveBeenCalledWith(
          'workflow-message',
          'workflow-call',
        );
      } else {
        expect(messageListScrollToMessage).not.toHaveBeenCalled();
      }
      expect(mockSessionActions.getWorkflowTasks).toHaveBeenCalledTimes(1);

      await act(async () => {
        pending.resolve({
          v: 1,
          sessionId: 'session-1',
          now: 1,
          tasks: [],
        });
        await Promise.resolve();
      });
      await flush();
      expect(
        container.querySelector('[data-testid="dialog-shell"]'),
      ).toBeNull();
    },
  );

  it('cancels a pending Workflow fallback when its transcript row is unchanged', async () => {
    mockConnection.supportedCommands = { workflowsEnabled: true };
    testState.messages = [
      {
        id: 'workflow-message',
        role: 'tool_group',
        tools: [
          {
            callId: 'workflow-call',
            toolName: 'Workflow',
            status: 'completed',
            args: {},
          },
        ],
      },
    ];
    const { container } = renderApp();
    await flush();
    messageListScrollToMessage.mockClear();
    messageListScrollToMessage.mockReturnValue(false);
    const pending =
      deferred<
        Awaited<ReturnType<typeof mockSessionActions.getWorkflowTasks>>
      >();
    mockSessionActions.getWorkflowTasks.mockReturnValueOnce(pending.promise);
    const task: DaemonSessionWorkflowTaskStatus = {
      ...unlinkedWorkflowTask,
      toolUseId: 'workflow-call',
    };

    for (let index = 0; index < 2; index += 1) {
      await act(async () => {
        testState.latestTaskChipsOnSelectTask?.(task, true);
        await Promise.resolve();
      });
    }
    expect(messageListScrollToMessage).toHaveBeenCalledTimes(1);
    expect(mockSessionActions.getWorkflowTasks).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-testid="dialog-shell"]')).toBeNull();

    await act(async () => {
      pending.resolve({
        v: 1,
        sessionId: 'session-1',
        now: 1,
        tasks: [],
      });
      await Promise.resolve();
    });
    await flush();
    expect(container.querySelector('[data-testid="dialog-shell"]')).toBeNull();
  });

  it('cancels an unopened Workflow dialog when clicking its chip again', async () => {
    mockConnection.supportedCommands = { workflowsEnabled: true };
    const { container } = renderApp();
    await flush();
    const pending =
      deferred<
        Awaited<ReturnType<typeof mockSessionActions.getWorkflowTasks>>
      >();
    mockSessionActions.getWorkflowTasks.mockReturnValueOnce(pending.promise);

    for (let index = 0; index < 2; index += 1) {
      await act(async () => {
        testState.latestTaskChipsOnSelectTask?.(unlinkedWorkflowTask, true);
        await Promise.resolve();
      });
    }
    expect(mockSessionActions.getWorkflowTasks).toHaveBeenCalledTimes(1);

    await act(async () => {
      pending.resolve({
        v: 1,
        sessionId: 'session-1',
        now: 1,
        tasks: [],
      });
      await Promise.resolve();
    });
    await flush();
    expect(mockSessionActions.getWorkflowTasks).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-testid="dialog-shell"]')).toBeNull();
    expect(testState.latestTaskChipsIsTaskOpen?.(unlinkedWorkflowTask)).toBe(
      false,
    );
  });

  it('does not cancel a pending Workflow dialog through a repeated row selection', async () => {
    mockConnection.supportedCommands = { workflowsEnabled: true };
    const { container } = renderApp();
    await flush();
    const pending =
      deferred<
        Awaited<ReturnType<typeof mockSessionActions.getWorkflowTasks>>
      >();
    mockSessionActions.getWorkflowTasks.mockReturnValueOnce(pending.promise);

    for (let index = 0; index < 2; index += 1) {
      await act(async () => {
        testState.latestTaskChipsOnSelectTask?.(unlinkedWorkflowTask, false);
        await Promise.resolve();
      });
    }
    expect(mockSessionActions.getWorkflowTasks).toHaveBeenCalledTimes(1);

    await act(async () => {
      pending.resolve({
        v: 1,
        sessionId: 'session-1',
        now: 1,
        tasks: [],
      });
      await Promise.resolve();
    });
    await flush();
    expect(mockSessionActions.getWorkflowTasks).toHaveBeenCalledTimes(1);
    expect(
      container.querySelector('[data-testid="dialog-shell"]'),
    ).not.toBeNull();
    expect(testState.latestTaskChipsIsTaskOpen?.(unlinkedWorkflowTask)).toBe(
      true,
    );
  });

  it('only toggles direct chip activation and preserves row selection or switching', async () => {
    const shell: DaemonSessionShellTaskStatus = {
      kind: 'shell',
      id: 'shell-row-intent',
      label: 'npm run dev',
      description: 'npm run dev',
      status: 'running',
      startTime: 1,
      runtimeMs: 10,
      command: 'npm run dev',
    };
    const monitor: DaemonSessionMonitorTaskStatus = {
      kind: 'monitor',
      id: 'monitor-row-intent',
      label: 'Watch server log',
      description: 'Watch server log',
      status: 'running',
      startTime: 2,
      runtimeMs: 20,
    };
    const { container } = renderApp();
    await flush();

    await act(async () => {
      testState.latestTaskChipsOnSelectTask?.(shell, false);
      await Promise.resolve();
    });
    await flush();
    expect(container.querySelector('button[title="Close"]')).not.toBeNull();

    await act(async () => {
      testState.latestTaskChipsOnSelectTask?.(shell, false);
      await Promise.resolve();
    });
    await flush();
    expect(container.querySelector('button[title="Close"]')).not.toBeNull();

    await act(async () => {
      testState.latestTaskChipsOnSelectTask?.(monitor, false);
      await Promise.resolve();
    });
    await flush();
    expect(testState.latestTaskChipsIsTaskOpen?.(monitor)).toBe(true);

    await act(async () => {
      testState.latestTaskChipsOnSelectTask?.(monitor, true);
      await Promise.resolve();
    });
    await flush();
    expect(container.querySelector('button[title="Close"]')).toBeNull();
  });

  it.each(['link', 'chip'] as const)(
    'uses the resolved remote binding when reopening a session from a %s',
    async (entryPoint) => {
      const firstOrigin = 'https://devbox.example';
      const nextOrigin = 'https://devbox-tunnel.example';
      const token = 'devbox-token';
      const workspace = {
        id: 'ws-b',
        cwd: '/srv/b',
        workspaceGeneration: 'generation-b',
      };
      const task: DaemonSessionSubSessionTaskStatus = {
        kind: 'session',
        id: 'remote-child',
        sessionId: 'remote-child',
        workspaceCwd: workspace.cwd,
        label: 'Remote child',
        status: 'running',
        startTime: 1,
        runtimeMs: 10,
        byPerson: false,
        daemonLink: 'devbox',
        workspaceId: workspace.id,
        workspaceGeneration: workspace.workspaceGeneration,
      };
      const previousHref = window.location.href;
      const fromLink = entryPoint === 'link';
      let onlineOrigin = firstOrigin;
      const lookup = vi.fn<typeof fetch>(async (input, init) => {
        const url = new URL(String(input), window.location.origin);
        if (
          url.origin === onlineOrigin &&
          url.pathname === '/capabilities' &&
          new Headers(init?.headers).get('Authorization') === `Bearer ${token}`
        ) {
          return Response.json({ features: [], workspaces: [workspace] });
        }
        return new Response(null, { status: 503 });
      });
      const activeTab = () => {
        const panel = testState.latestArtifactPanelProps;
        return panel?.tabs.find((tab) => tab.id === panel.activeTabId);
      };
      try {
        const page = new URL('/', window.location.origin);
        for (const origin of [firstOrigin, nextOrigin]) {
          page.searchParams.append('fanout', origin);
          rememberRemoteConnection(origin);
          persistDaemonToken(token, origin);
        }
        window.history.replaceState(null, '', page);
        vi.stubGlobal('fetch', lookup);
        testState.captureArtifactPanelOnly = true;
        mountReact(
          <DaemonTargetProvider>
            <App sidebar={{ enabled: true }} header={{}} />
          </DaemonTargetProvider>,
        );
        await flush();

        const openFromPanel = remotePanelLinkOpener({
          daemonLink: 'devbox',
          origin: firstOrigin,
          workspaceCwd: fromLink ? workspace.cwd : '/srv/other',
          workspaceGeneration: fromLink
            ? workspace.workspaceGeneration
            : 'generation-other',
        });
        await act(async () => {
          const query = new URLSearchParams({ workspace: workspace.cwd });
          openFromPanel(`qwen-session://${task.sessionId}?${query}`);
        });
        expect(activeTab()).toMatchObject({
          kind: 'session',
          remote: {
            origin: firstOrigin,
            workspaceGeneration: fromLink
              ? workspace.workspaceGeneration
              : undefined,
          },
        });
        const previousTabId = activeTab()?.id;

        await act(async () => {
          if (fromLink) {
            onlineOrigin = nextOrigin;
            openSessionHref(
              'qwen-remote-session://devbox/remote-child?workspace=ws-b&generation=generation-b',
            );
          } else {
            testState.latestTaskChipsOnSelectTask!(task, true);
          }
        });

        expect(activeTab()).toMatchObject({
          kind: 'session',
          sessionId: task.sessionId,
          workspaceCwd: workspace.cwd,
          remote: {
            origin: onlineOrigin,
            workspaceGeneration: workspace.workspaceGeneration,
          },
        });
        expect(activeTab()?.id).not.toBe(previousTabId);
        expect(testState.latestTaskChipsIsTaskOpen?.(task)).toBe(true);

        await act(async () =>
          testState.latestTaskChipsOnSelectTask!(task, true),
        );
        expect(testState.latestTaskChipsIsTaskOpen?.(task)).toBe(false);
      } finally {
        cleanupReact();
        forgetRemoteConnection(firstOrigin);
        forgetRemoteConnection(nextOrigin);
        window.history.replaceState(null, '', previousHref);
      }
    },
  );

  it('reuses an existing background tab after it is hidden instead of multiplying tabs', async () => {
    const shell: DaemonSessionShellTaskStatus = {
      kind: 'shell',
      id: 'cli-bg-shell-success',
      command: 'echo ok',
      label: 'echo ok',
      description: 'echo ok',
      status: 'completed',
      startTime: 1,
      runtimeMs: 10,
    };
    mockWorkspace.client.sessionTasks.mockResolvedValue({
      v: 1,
      sessionId: 'session-1',
      tasks: [shell],
    });
    renderApp();
    await flush();
    await act(async () => {
      await testState.backgroundDetails?.({
        id: 'background-shell-reopen',
        turnId: 'successful-shell',
        taskId: shell.id,
        kind: 'shell',
        name: 'background_task',
        status: 'completed',
        message: 'Command completed.',
        timestamp: '2026-10-25T08:00:00.000Z',
        rawOutput: { task: shell },
      });
    });
    await flush();
    const originalId = testState.latestArtifactPanelProps?.tabs[0]?.id;
    expect(originalId).toBe(`background:session-1:${shell.id}`);

    await act(async () => {
      testState.latestTaskChipsOnSelectTask?.(shell, true);
      await Promise.resolve();
    });
    await flush();

    await act(async () => {
      testState.latestTaskChipsOnSelectTask?.(shell, true);
      await Promise.resolve();
    });
    await flush();
    expect(testState.latestArtifactPanelProps?.tabs).toHaveLength(1);
    expect(testState.latestArtifactPanelProps?.tabs[0]?.id).toBe(originalId);

    const monitor: DaemonSessionMonitorTaskStatus = {
      kind: 'monitor',
      id: 'monitor-background-reopen',
      label: 'Watch another task',
      description: 'Watch another task',
      status: 'running',
      startTime: 2,
      runtimeMs: 20,
    };
    await act(async () => {
      testState.latestTaskChipsOnSelectTask?.(monitor, true);
      await Promise.resolve();
    });
    await flush();
    expect(testState.latestTaskChipsIsTaskOpen?.(shell)).toBe(false);
    expect(testState.latestTaskChipsIsTaskOpen?.(monitor)).toBe(true);

    await act(async () => {
      testState.latestTaskChipsOnSelectTask?.(shell, true);
      await Promise.resolve();
    });
    await flush();
    expect(
      testState.latestArtifactPanelProps?.tabs.map((tab) => tab.id),
    ).toEqual([originalId, 'monitor:monitor-background-reopen']);
    expect(testState.latestTaskChipsIsTaskOpen?.(shell)).toBe(true);
    expect(testState.latestTaskChipsIsTaskOpen?.(monitor)).toBe(false);

    act(() => testState.latestArtifactPanelProps?.onSelectTab(originalId!));
    expect(testState.latestTaskChipsIsTaskOpen?.(shell)).toBe(true);
  });

  it.each([false, true])(
    'retries a failed background tab on reactivation (chip=%s)',
    async (fromChip) => {
      mockWorkspace.client.getSessionTranscriptPage
        .mockRejectedValueOnce(new Error('temporary transcript failure'))
        .mockResolvedValue({
          v: 1,
          sessionId: 'session-1',
          events: [
            {
              v: 1,
              type: 'session_update',
              data: {
                sessionUpdate: 'tool_call',
                toolCallId: 'retry-agent-call',
                title: 'Recovered agent',
                status: 'completed',
                rawInput: {
                  description: 'Recovered agent details',
                  subagent_type: 'Explore',
                },
                rawOutput: { result: 'Recovered agent details' },
                _meta: { toolName: 'Task' },
              },
            },
          ],
          hasMore: false,
        });
      renderApp();
      await flush();
      await flush();
      const task: DaemonSessionAgentTaskStatus = {
        kind: 'agent',
        id: 'retry-agent-task',
        toolUseId: 'retry-agent-call',
        label: 'Retry background agent',
        description: 'Retry background agent',
        status: 'running',
        startTime: 1,
        runtimeMs: 10,
        isBackgrounded: true,
        subagentType: 'Explore',
      };
      await act(async () => {
        testState.backgroundDetails?.({
          turnId: 'retry-agent-turn',
          taskId: task.id,
          kind: 'agent',
          toolUseId: task.toolUseId,
          label: task.label,
          startedAt: 1,
        });
      });
      await vi.waitFor(async () => {
        await flush();
        const tab = testState.latestArtifactPanelProps?.tabs[0];
        expect(tab?.kind).toBe('pending');
        expect(tab?.kind === 'pending' && tab.loadError).toContain(
          'temporary transcript failure',
        );
      });
      const originalId = testState.latestArtifactPanelProps!.tabs[0]!.id;
      expect(testState.latestTaskChipsIsTaskOpen?.(task)).toBe(true);
      expect(
        mockWorkspace.client.getSessionTranscriptPage,
      ).toHaveBeenCalledTimes(1);

      if (fromChip) {
        await act(async () => {
          testState.latestTaskChipsOnSelectTask?.(task, true);
          await Promise.resolve();
        });
        await flush();
        expect(testState.latestTaskChipsIsTaskOpen?.(task)).toBe(false);
        expect(
          mockWorkspace.client.getSessionTranscriptPage,
        ).toHaveBeenCalledTimes(1);
        await act(async () => {
          testState.latestTaskChipsOnSelectTask?.(task, true);
          await Promise.resolve();
        });
      } else {
        act(() => testState.latestArtifactPanelProps?.onSelectTab(originalId));
      }
      await vi.waitFor(async () => {
        await flush();
        expect(
          mockWorkspace.client.getSessionTranscriptPage,
        ).toHaveBeenCalledTimes(2);
        expect(testState.latestArtifactPanelProps?.tabs).toHaveLength(1);
        expect(testState.latestArtifactPanelProps?.tabs[0]?.id).toBe(
          originalId,
        );
        expect(testState.latestArtifactPanelProps?.tabs[0]?.kind).toBe(
          'subagent',
        );
      });
    },
  );

  it('passes agent tasks to a host-provided footer', () => {
    const agent: DaemonSessionAgentTaskStatus = {
      kind: 'agent',
      id: 'agent-host',
      label: 'Refactor',
      description: 'Refactor',
      status: 'running',
      startTime: 3,
      runtimeMs: 30,
      isBackgrounded: true,
      subagentType: 'general-purpose',
    };
    // The host footer gets composer tasks plus BACKGROUND agents (design
    // doc); foreground agents are transcript-only and must stay out.
    const foregroundAgent: DaemonSessionAgentTaskStatus = {
      kind: 'agent',
      id: 'agent-foreground',
      label: 'Refactor foreground',
      description: 'Refactor foreground',
      status: 'running',
      startTime: 5,
      runtimeMs: 50,
      isBackgrounded: false,
      subagentType: 'general-purpose',
    };
    // Terminal (completed) background agents keep reaching host footers
    // (design doc), so the predicate must not narrow to running-only.
    const terminalAgent: DaemonSessionAgentTaskStatus = {
      kind: 'agent',
      id: 'agent-terminal',
      label: 'Refactor terminal',
      description: 'Refactor terminal',
      status: 'completed',
      startTime: 6,
      runtimeMs: 60,
      isBackgrounded: true,
      subagentType: 'general-purpose',
    };
    const monitor: DaemonSessionMonitorTaskStatus = {
      kind: 'monitor',
      id: 'monitor-host',
      label: 'Watch deploy',
      description: 'Watch deploy',
      status: 'running',
      startTime: 4,
      runtimeMs: 40,
    };
    // Retained workflow history stays out of host footers: the composer
    // filter is isComposerTask, not a kind-only check.
    const historicalWorkflow: DaemonSessionWorkflowTaskStatus = {
      kind: 'workflow',
      id: 'workflow-historical',
      label: 'Refactor history',
      description: 'Refactor history',
      status: 'completed',
      startTime: 7,
      runtimeMs: 70,
      isBackgrounded: false,
      currentPhase: null,
      phaseVisits: [],
      dispatches: [],
      agentsDispatched: 0,
      agentsCompleted: 0,
      tokensSpent: 0,
      tokenBudgetTotal: null,
      recentLogs: [],
      pendingApprovalCount: 0,
      isHistorical: true,
    };
    testState.backgroundTasks = [
      agent,
      foregroundAgent,
      terminalAgent,
      monitor,
      historicalWorkflow,
    ];
    let footerTasks: unknown;
    renderApp({
      renderFooter: (props) => {
        footerTasks = props.tasks;
        return null;
      },
    });
    expect(footerTasks).toEqual([
      expect.objectContaining({ kind: 'agent', id: 'agent-host' }),
      expect.objectContaining({ kind: 'agent', id: 'agent-terminal' }),
      expect.objectContaining({ kind: 'monitor', id: 'monitor-host' }),
    ]);
    expect(footerTasks).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'agent-foreground' }),
      ]),
    );
    expect(footerTasks).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'workflow-historical' }),
      ]),
    );
  });

  it('passes terminal background shell task ids to the message list', async () => {
    const running: DaemonSessionShellTaskStatus = {
      kind: 'shell',
      id: 'shell-running',
      label: 'Running shell',
      description: 'Running shell',
      status: 'running',
      startTime: 1_000,
      runtimeMs: 5_000,
      command: 'npm run dev',
      cwd: '/tmp/project',
    };
    testState.backgroundTasks = [
      running,
      {
        ...running,
        id: 'shell-completed',
        status: 'completed',
      },
    ];

    renderApp();
    await flush();

    expect([
      ...(testState.latestMessageListProps?.terminalBackgroundShellTaskIds ??
        []),
    ]).toEqual(['shell-completed']);
  });

  it('controls the built-in chat header actions through header items', () => {
    const { container } = renderApp({
      header: { items: ['environment'] },
    });

    expect(
      container.querySelector(
        'button[aria-label="Toggle environment information"]',
      ),
    ).not.toBeNull();
    expect(
      container.querySelector('button[aria-label="Toggle right panel"]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-testid="chat-context-header"]')
        ?.textContent,
    ).not.toContain('Session One');
  });

  it('hides the complete chat header when header items are empty', () => {
    const { container } = renderApp({ header: { items: [] } });

    expect(
      container.querySelector('[data-testid="chat-context-header"]'),
    ).toBeNull();
  });

  describe('new-task panel regression coverage', () => {
    const storageKey = 'qwen-code-web-shell-right-panel-state';
    const draftKey = 'draft\0/tmp/project';
    const sessionKey = '/tmp/project\0session-1';
    const filesTab = {
      id: 'files:project',
      kind: 'files',
      title: 'Files',
      workspaceCwd: '/tmp/project',
    };
    const terminalTab = {
      id: 'terminal:stored',
      kind: 'terminal',
      title: 'Terminal',
      workspaceCwd: '/tmp/project',
    };
    function setupDraft(twoWorkspaces = false) {
      mockConnection.sessionId = undefined;
      testState.messages = [];
      mockWorkspace.capabilities = {
        workspaceCwd: '/tmp/project',
        workspaces: [
          { id: 'project', cwd: '/tmp/project', primary: true, trusted: true },
          ...(twoWorkspaces
            ? [
                {
                  id: 'other',
                  cwd: '/tmp/other',
                  primary: false,
                  trusted: true,
                },
              ]
            : []),
        ],
      } as typeof mockWorkspace.capabilities;
      mockSessionActions.createSession.mockImplementation(async () => {
        mockConnection.sessionId = 'session-1';
        return { sessionId: 'session-1' };
      });
    }
    function seedDeferredDraft() {
      window.localStorage.setItem(
        storageKey,
        JSON.stringify({
          v: 1,
          [draftKey]: {
            open: true,
            activeTabId: terminalTab.id,
            tabs: [filesTab, terminalTab],
          },
        }),
      );
    }
    async function submitFirstPrompt() {
      await act(async () => {
        testState.latestChatEditorProps?.onSubmit(
          'hello',
          undefined,
          undefined,
          editorCommit,
        );
        await Promise.resolve();
      });
      await flush();
    }

    it.each([false, true])(
      'keeps the workspace icon when the composer does not report it (toolbar hidden=%s)',
      async (hideToolbar) => {
        setupDraft(hideToolbar);
        const { container } = renderApp({
          rightPanel: { items: ['files'] },
          ...(hideToolbar
            ? { composerToolbarActions: ['model'] as const }
            : {}),
        });
        await flush();
        expect(
          container.querySelector('[data-testid="chat-header-workspace"]'),
        ).not.toBeNull();
      },
    );

    it('honors the host hiding the right-panel header item on the new-task page', async () => {
      setupDraft();
      const { container } = renderApp({
        header: { items: ['title'] },
        rightPanel: { items: ['files'] },
      });
      await flush();
      expect(
        container.querySelector('[data-testid="chat-context-header"]'),
      ).toBeNull();
    });

    it('does not offer workspace panels until the new-task workspace resolves as trusted', async () => {
      setupDraft();
      mockWorkspace.capabilities = {
        workspaceCwd: '/tmp/project',
        workspaces: [
          { id: 'project', cwd: '/tmp/project', primary: true, trusted: false },
        ],
        features: [],
      } as typeof mockWorkspace.capabilities;
      const { container, rerender } = renderApp({
        rightPanel: { items: ['files', 'terminal', 'webPreview'] },
      });
      await flush();
      expect(
        container.querySelector('button[aria-label="Toggle right panel"]'),
      ).toBeNull();
      mockWorkspace.capabilities = {
        ...mockWorkspace.capabilities,
        workspaces: mockWorkspace.capabilities.workspaces.map((entry) => ({
          ...entry,
          trusted: true,
        })),
      };
      rerender();
      await flush();
      expect(
        container.querySelector('button[aria-label="Toggle right panel"]'),
      ).not.toBeNull();
    });

    it('preserves deferred draft tab order when the first prompt creates a session', async () => {
      setupDraft();
      seedDeferredDraft();
      renderApp({ rightPanel: { items: ['files', 'terminal'] } });
      await flush();
      await flush();
      await submitFirstPrompt();
      const stored = JSON.parse(
        window.localStorage.getItem(storageKey) ?? '{}',
      );
      expect(
        stored[sessionKey]?.tabs.map((tab: { kind: string }) => tab.kind),
      ).toEqual(['files', 'terminal']);
      expect(stored[draftKey]).toBeUndefined();
    });

    it('hydrates a deferred terminal after the first prompt without switching sessions', async () => {
      setupDraft();
      seedDeferredDraft();
      const { container, rerender } = renderApp({
        rightPanel: { items: ['files', 'terminal'] },
      });
      await flush();
      await flush();
      expect(
        container.querySelector('[data-terminal-id="terminal:stored"]'),
      ).toBeNull();
      await submitFirstPrompt();
      mockConnection.capabilities.features = ['web_terminal'];
      rerender();
      await flush();
      await flush();
      expect(
        container.querySelector('[data-terminal-id="terminal:stored"]'),
      ).not.toBeNull();
    });

    it('keeps draft tabs and workspace owners separate when the pending workspace changes', async () => {
      setupDraft(true);
      mockConnection.capabilities.features = ['web_terminal'];
      testState.captureArtifactPanelOnly = true;
      const { container } = renderApp({
        rightPanel: { items: ['files', 'terminal'] },
      });
      await flush();
      act(() =>
        container
          .querySelector<HTMLButtonElement>(
            'button[aria-label="Toggle right panel"]',
          )
          ?.click(),
      );
      act(() => testState.latestArtifactPanelProps?.onOpenFiles?.());
      await flush();
      act(() =>
        testState.latestChatEditorProps?.onSelectWorkspace?.('/tmp/other'),
      );
      await flush();
      expect(
        container.querySelector('aside[aria-label="Right panel"]'),
      ).toBeNull();
      act(() =>
        container
          .querySelector<HTMLButtonElement>(
            'button[aria-label="Toggle right panel"]',
          )
          ?.click(),
      );
      act(() => testState.latestArtifactPanelProps?.onOpenFiles?.());
      act(() => testState.latestArtifactPanelProps?.onOpenTerminal?.());
      await flush();
      expect(testState.latestArtifactPanelProps?.tabs).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: 'files',
            workspaceCwd: '/tmp/other',
          }),
          expect.objectContaining({
            kind: 'terminal',
            workspaceCwd: '/tmp/other',
          }),
        ]),
      );
      const stored = JSON.parse(
        window.localStorage.getItem(storageKey) ?? '{}',
      );
      expect(stored[draftKey]?.tabs).toContainEqual(
        expect.objectContaining({
          kind: 'files',
          workspaceCwd: '/tmp/project',
        }),
      );
      expect(stored['draft\0/tmp/other']?.tabs).toContainEqual(
        expect.objectContaining({ kind: 'files', workspaceCwd: '/tmp/other' }),
      );
    });

    it('opens a terminal tab when crypto.randomUUID is unavailable (non-secure context)', async () => {
      setupDraft();
      mockConnection.capabilities.features = ['web_terminal'];
      testState.captureArtifactPanelOnly = true;
      const { container } = renderApp({
        rightPanel: { items: ['files', 'terminal'] },
      });
      await flush();
      act(() =>
        container
          .querySelector<HTMLButtonElement>(
            'button[aria-label="Toggle right panel"]',
          )
          ?.click(),
      );
      // Plain-HTTP remote origins are not secure contexts: randomUUID is
      // simply not exposed there, and opening a tab must still work.
      const cryptoObject = globalThis.crypto;
      const descriptor = Object.getOwnPropertyDescriptor(
        cryptoObject,
        'randomUUID',
      );
      Object.defineProperty(cryptoObject, 'randomUUID', {
        value: undefined,
        configurable: true,
      });
      try {
        expect(typeof cryptoObject.randomUUID).toBe('undefined');
        act(() => testState.latestArtifactPanelProps?.onOpenTerminal?.());
        await flush();
      } finally {
        if (descriptor) {
          Object.defineProperty(cryptoObject, 'randomUUID', descriptor);
        } else {
          delete (cryptoObject as { randomUUID?: unknown }).randomUUID;
        }
      }
      expect(testState.latestArtifactPanelProps?.tabs).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: 'terminal',
            id: expect.stringMatching(/^terminal:/),
          }),
        ]),
      );
    });

    it('retains twenty real session panel states while adding a workspace draft', async () => {
      setupDraft();
      const sessions = Object.fromEntries(
        Array.from({ length: 20 }, (_, index) => [
          `/tmp/project\0session-${index}`,
          { open: true, activeTabId: filesTab.id, tabs: [filesTab] },
        ]),
      );
      window.localStorage.setItem(
        storageKey,
        JSON.stringify({ v: 1, ...sessions }),
      );
      const { container } = renderApp({ rightPanel: { items: ['files'] } });
      await flush();
      act(() =>
        container
          .querySelector<HTMLButtonElement>(
            'button[aria-label="Toggle right panel"]',
          )
          ?.click(),
      );
      act(() => testState.latestArtifactPanelProps?.onOpenFiles?.());
      await flush();
      const stored = JSON.parse(
        window.localStorage.getItem(storageKey) ?? '{}',
      );
      for (const key of Object.keys(sessions))
        expect(stored[key]).toBeDefined();
      expect(stored[draftKey]).toBeDefined();
    });

    it('retains session capacity across mixed-store reloads and evicts only the oldest draft', async () => {
      setupDraft(true);
      const sessions = Object.fromEntries(
        Array.from({ length: 20 }, (_, index) => [
          `/tmp/project\0session-${index}`,
          { open: true, activeTabId: filesTab.id, tabs: [filesTab] },
        ]),
      );
      const drafts = Object.fromEntries(
        Array.from({ length: 19 }, (_, index) => [
          `draft\0/tmp/draft-${index}`,
          { open: false, activeTabId: null, tabs: [] },
        ]),
      );
      window.localStorage.setItem(
        storageKey,
        JSON.stringify({
          v: 1,
          ...sessions,
          ...drafts,
          [draftKey]: {
            open: true,
            activeTabId: filesTab.id,
            tabs: [filesTab],
          },
        }),
      );
      const first = renderApp({ rightPanel: { items: ['files'] } });
      await flush();
      first.unmount();
      const { container } = renderApp({ rightPanel: { items: ['files'] } });
      await flush();
      expect(
        container.querySelector('aside[aria-label="Right panel"]'),
      ).not.toBeNull();
      for (const key of Object.keys(sessions))
        expect(
          JSON.parse(window.localStorage.getItem(storageKey) ?? '{}')[key],
        ).toBeDefined();
      act(() =>
        testState.latestChatEditorProps?.onSelectWorkspace?.('/tmp/other'),
      );
      await flush();
      act(() =>
        container
          .querySelector<HTMLButtonElement>(
            'button[aria-label="Toggle right panel"]',
          )
          ?.click(),
      );
      act(() => testState.latestArtifactPanelProps?.onOpenFiles?.());
      await flush();
      const stored = JSON.parse(
        window.localStorage.getItem(storageKey) ?? '{}',
      );
      for (const key of Object.keys(sessions))
        expect(stored[key]).toBeDefined();
      expect(
        Object.keys(stored).filter((key) => key.startsWith('draft\0')),
      ).toHaveLength(20);
      expect(stored['draft\0/tmp/draft-0']).toBeUndefined();
      expect(stored['draft\0/tmp/other']).toBeDefined();
    });

    it('does not consume a workspace draft when selecting an earlier standalone allocation', async () => {
      setupDraft();
      mockConnection.sessionContext = { kind: 'standalone' };
      mockWorkspace.capabilities.features = ['standalone_sessions_v1'];
      const { container, rerender } = renderApp({
        rightPanel: { items: ['files'] },
      });
      await flush();
      await submitFirstPrompt();
      expect(mockConnection.sessionId).toBe('session-1');
      mockConnection.sessionId = undefined;
      mockConnection.sessionContext = undefined;
      rerender();
      await flush();
      act(() =>
        container
          .querySelector<HTMLButtonElement>(
            'button[aria-label="Toggle right panel"]',
          )
          ?.click(),
      );
      act(() => testState.latestArtifactPanelProps?.onOpenFiles?.());
      await flush();
      expect(
        JSON.parse(window.localStorage.getItem(storageKey) ?? '{}')[draftKey],
      ).toBeDefined();
      mockConnection.sessionId = 'session-1';
      mockConnection.sessionContext = { kind: 'standalone' };
      rerender();
      await flush();
      expect(
        container.querySelector('aside[aria-label="Right panel"]'),
      ).toBeNull();
      expect(
        JSON.parse(window.localStorage.getItem(storageKey) ?? '{}')[draftKey],
      ).toBeDefined();
    });

    it('retains the Files panel width when the draft becomes the first session', async () => {
      setupDraft();
      testState.captureArtifactPanelOnly = true;
      vi.spyOn(
        HTMLElement.prototype,
        'getBoundingClientRect',
      ).mockImplementation(function () {
        return this.dataset['testid'] === 'chat-pane-container'
          ? new DOMRect(0, 0, 1200, 800)
          : new DOMRect();
      });
      const { container } = renderApp({ rightPanel: { items: ['files'] } });
      await flush();
      act(() =>
        container
          .querySelector<HTMLButtonElement>(
            'button[aria-label="Toggle right panel"]',
          )
          ?.click(),
      );
      act(() => testState.latestArtifactPanelProps?.onOpenFiles?.());
      await flush();
      const width = testState.latestArtifactPanelProps?.panelWidth;
      expect(width).toBeGreaterThanOrEqual(740);
      await submitFirstPrompt();
      expect(testState.latestArtifactPanelProps?.panelWidth).toBe(width);
    });

    it('retains fullscreen when the draft becomes the first session', async () => {
      setupDraft();
      window.localStorage.setItem(
        storageKey,
        JSON.stringify({
          v: 1,
          [draftKey]: {
            open: true,
            activeTabId: filesTab.id,
            tabs: [filesTab],
          },
        }),
      );
      testState.captureArtifactPanelOnly = true;
      renderApp({ rightPanel: { items: ['files'] } });
      await flush();
      act(() => testState.latestArtifactPanelProps?.onToggleFullscreen?.());
      expect(testState.latestArtifactPanelProps?.fullscreen).toBe(true);
      await submitFirstPrompt();
      expect(testState.latestArtifactPanelProps?.fullscreen).toBe(true);
    });
  });

  it('shows a reduced chat header on the empty new-task page', async () => {
    mockConnection.sessionId = undefined;
    testState.messages = [];
    mockWorkspace.capabilities = {
      workspaceCwd: '/tmp/project',
      workspaces: [
        { id: 'project', cwd: '/tmp/project', primary: true, trusted: true },
        { id: 'other', cwd: '/tmp/other', primary: false, trusted: true },
      ],
    } as typeof mockWorkspace.capabilities;
    const { container } = renderApp({
      header: {
        showMobileAccess: true,
        items: [
          'title',
          'environment',
          'rightPanel',
          'tokenUsage',
          'contextUsage',
        ],
      },
      rightPanel: { items: ['files', 'terminal', 'webPreview'] },
    });
    await flush();

    const header = container.querySelector(
      '[data-testid="chat-context-header"]',
    );
    expect(header).not.toBeNull();
    // The composer below already names the workspace, so the chip is hidden.
    expect(
      header?.querySelector('[data-testid="chat-header-workspace"]'),
    ).toBeNull();
    // Session-scoped entries stay hidden until a session exists.
    expect(header?.textContent).not.toContain('New session');
    expect(
      header?.querySelector(
        'button[aria-label="Toggle environment information"]',
      ),
    ).toBeNull();
    expect(
      header?.querySelector('button[aria-label="Session usage and time"]'),
    ).toBeNull();
    expect(
      header?.querySelector('button[aria-label="Context Usage"]'),
    ).toBeNull();
    // Daemon- and workspace-level entries remain.
    expect(
      header?.querySelector('[aria-label="Mobile access"]'),
    ).not.toBeNull();
    expect(
      header?.querySelector('button[aria-label="Toggle right panel"]'),
    ).not.toBeNull();
  });

  it('hides the new-task header when nothing workspace-scoped is available', async () => {
    mockConnection.sessionId = undefined;
    testState.messages = [];
    // Session-scoped entries only, so nothing workspace-scoped is available on
    // the new-task page (changeOverview is workspace-scoped and in the default).
    const { container } = renderApp({
      rightPanel: { items: ['review', 'sideTask'] },
    });
    await flush();

    expect(
      container.querySelector('[data-testid="chat-context-header"]'),
    ).toBeNull();
  });

  it('offers only workspace-scoped right panel entries on the empty new-task page', async () => {
    mockConnection.sessionId = undefined;
    testState.messages = [];
    mockConnection.capabilities.features = ['web_terminal'];
    const { container } = renderApp({
      rightPanel: {
        items: [
          'files',
          'review',
          'sideTask',
          'terminal',
          'webPreview',
          'trajectory',
        ],
      },
    });
    await flush();

    const toggle = container.querySelector<HTMLButtonElement>(
      '[data-testid="chat-context-header"] button[aria-label="Toggle right panel"]',
    );
    expect(toggle).not.toBeNull();
    act(() => toggle?.click());

    const actions = Array.from(
      container.querySelectorAll<HTMLButtonElement>(
        '[data-testid="right-panel-empty-actions"] button',
      ),
    );
    const labels = actions.map((button) => button.textContent ?? '');
    expect(labels.some((text) => text.includes('Files'))).toBe(true);
    expect(labels.some((text) => text.includes('Web preview'))).toBe(true);
    expect(labels.some((text) => text.includes('Terminal'))).toBe(true);
    // Session-scoped entries stay hidden on the new-task page.
    expect(labels.some((text) => text.includes('Changes'))).toBe(false);
    expect(actions).toHaveLength(3);
  });

  it('keeps the empty new-task page headerless for custom header hosts', async () => {
    mockConnection.sessionId = undefined;
    testState.messages = [];
    const renderChatHeader = vi.fn(() => (
      <header data-testid="custom-chat-header">Custom session header</header>
    ));
    const { container } = renderApp({ renderChatHeader });
    await flush();

    expect(renderChatHeader).not.toHaveBeenCalled();
    expect(
      container.querySelector('[data-testid="chat-context-header"]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-testid="custom-chat-header"]'),
    ).toBeNull();
  });

  it('migrates the new-task panel into the session the first prompt creates', async () => {
    mockConnection.sessionId = undefined;
    testState.messages = [];
    mockWorkspace.capabilities = {
      workspaceCwd: '/tmp/project',
      workspaces: [
        {
          id: 'project-workspace',
          cwd: '/tmp/project',
          primary: true,
          trusted: true,
        },
      ],
    } as typeof mockWorkspace.capabilities;
    mockSessionActions.createSession.mockImplementation(async () => {
      mockConnection.sessionId = 'session-1';
      return { sessionId: 'session-1' };
    });
    const { container } = renderApp({ rightPanel: { items: ['files'] } });
    await flush();

    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="chat-context-header"] button[aria-label="Toggle right panel"]',
        )
        ?.click();
    });
    act(() => {
      Array.from(
        container.querySelectorAll<HTMLButtonElement>(
          '[data-testid="right-panel-empty-actions"] button',
        ),
      )
        .find((button) => button.textContent?.includes('Files'))
        ?.click();
    });
    expect(
      testState.latestArtifactPanelProps?.tabs?.some(
        (tab: { kind: string }) => tab.kind === 'files',
      ),
    ).toBe(true);

    await act(async () => {
      testState.latestChatEditorProps?.onSubmit(
        'hello',
        undefined,
        undefined,
        editorCommit,
      );
      await Promise.resolve();
    });
    await flush();

    expect(
      container.querySelector('aside[aria-label="Right panel"]'),
    ).not.toBeNull();
    // The panel carries into the created session...
    expect(
      testState.latestArtifactPanelProps?.tabs?.some(
        (tab: { kind: string }) => tab.kind === 'files',
      ),
    ).toBe(true);
    // ...and the workspace's draft entry is gone from storage.
    const stored = JSON.parse(
      window.localStorage.getItem('qwen-code-web-shell-right-panel-state') ??
        '{}',
    );
    expect(Object.keys(stored).some((key) => key.startsWith('draft'))).toBe(
      false,
    );
    expect(Object.keys(stored).some((key) => key.endsWith('session-1'))).toBe(
      true,
    );
  });

  it('restores the new-task panel across a reload', async () => {
    mockConnection.sessionId = undefined;
    testState.messages = [];
    mockWorkspace.capabilities = {
      workspaceCwd: '/tmp/project',
      workspaces: [
        {
          id: 'project-workspace',
          cwd: '/tmp/project',
          primary: true,
          trusted: true,
        },
      ],
    } as typeof mockWorkspace.capabilities;
    const first = renderApp({ rightPanel: { items: ['files'] } });
    await flush();

    act(() => {
      first.container
        .querySelector<HTMLButtonElement>(
          '[data-testid="chat-context-header"] button[aria-label="Toggle right panel"]',
        )
        ?.click();
    });
    act(() => {
      Array.from(
        first.container.querySelectorAll<HTMLButtonElement>(
          '[data-testid="right-panel-empty-actions"] button',
        ),
      )
        .find((button) => button.textContent?.includes('Files'))
        ?.click();
    });
    await flush();
    first.unmount();

    const second = renderApp({ rightPanel: { items: ['files'] } });
    await flush();
    await flush();

    expect(
      second.container.querySelector('aside[aria-label="Right panel"]'),
    ).not.toBeNull();
    expect(testState.latestArtifactPanelProps?.tabs).toContainEqual(
      expect.objectContaining({ kind: 'files' }),
    );
  });

  it('keeps the new-task panel across a switch to another session and back', async () => {
    mockConnection.sessionId = undefined;
    testState.messages = [];
    mockWorkspace.capabilities = {
      workspaceCwd: '/tmp/project',
      workspaces: [
        {
          id: 'project-workspace',
          cwd: '/tmp/project',
          primary: true,
          trusted: true,
        },
      ],
    } as typeof mockWorkspace.capabilities;
    const { container, rerender } = renderApp({
      rightPanel: { items: ['files'] },
    });
    await flush();

    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="chat-context-header"] button[aria-label="Toggle right panel"]',
        )
        ?.click();
    });
    act(() => {
      Array.from(
        container.querySelectorAll<HTMLButtonElement>(
          '[data-testid="right-panel-empty-actions"] button',
        ),
      )
        .find((button) => button.textContent?.includes('Files'))
        ?.click();
    });
    await flush();

    // Switching to an existing session is not a materialization: the session
    // shows its own (empty) panel and the draft stays stored.
    mockConnection.sessionId = 'session-1';
    rerender();
    await flush();
    expect(
      container.querySelector('aside[aria-label="Right panel"]'),
    ).toBeNull();

    mockConnection.sessionId = undefined;
    rerender();
    await flush();
    await flush();
    expect(
      container.querySelector('aside[aria-label="Right panel"]'),
    ).not.toBeNull();
    expect(testState.latestArtifactPanelProps?.tabs).toContainEqual(
      expect.objectContaining({ kind: 'files' }),
    );
  });

  it('opens environment information without restoring composer Git information', () => {
    mockConnection.gitBranch = 'main';
    mockConnection.gitStatus = {
      v: 2,
      workspaceCwd: '/tmp/project',
      branch: 'main',
      unstaged: 1,
    };
    const { container } = renderApp();
    const rightPanelButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Toggle right panel"]',
    );

    expect(rightPanelButton).not.toBeNull();
    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Toggle environment information"]',
        )
        ?.click();
    });

    expect(
      container.querySelector(
        '[data-testid="environment-panel"]:not([hidden])',
      ),
    ).not.toBeNull();
    expect(
      testState.latestChatEditorProps?.visibleToolbarActions,
    ).not.toContain('gitBranch');
  });

  it('keeps the right-panel action visible and opens a review-only empty state', () => {
    // Scope to review only: the default list also offers the workspace-scoped
    // changeOverview action, which this review-only assertion does not cover.
    const { container } = renderApp({ rightPanel: { items: ['review'] } });
    const rightPanelButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Toggle right panel"]',
    );

    expect(rightPanelButton).not.toBeNull();
    act(() => rightPanelButton?.click());

    const emptyActions = container.querySelector(
      '[data-testid="right-panel-empty-actions"]',
    );
    const actions = Array.from(
      emptyActions?.querySelectorAll<HTMLButtonElement>('button') ?? [],
    );
    expect(actions).toHaveLength(1);
    expect(actions[0]?.textContent).toContain('Changes');
    expect(actions[0]?.disabled).toBe(true);
    expect(
      container.querySelector('button[aria-label="Add panel"]'),
    ).toBeNull();

    const header = container.querySelector(
      '[data-testid="chat-context-header"]',
    );
    expect(
      header?.querySelector('button[aria-label="Toggle right panel"]'),
    ).toBeNull();
    expect(
      container
        .querySelector('aside[aria-label="Right panel"]')
        ?.querySelector('button[aria-label="Toggle right panel"]'),
    ).not.toBeNull();
    const artifactDock =
      container.querySelector('[role="separator"]')?.parentElement;
    // The dock renders through a display:contents slot, so the .appShell flex
    // parent sits one level above the wrapper itself.
    expect(artifactDock?.parentElement?.parentElement).toBe(
      header?.parentElement?.parentElement?.parentElement,
    );
    expect(header?.parentElement?.contains(artifactDock ?? null)).toBe(false);
  });

  it.each([true, false])(
    'keeps Files ownership distinct across workspace switches (advertised=%s)',
    async (advertised) => {
      const workspaces = [
        { id: 'first', cwd: '/tmp/project', primary: true, trusted: true },
        { id: 'second', cwd: '/tmp/second', primary: false, trusted: true },
      ];
      mockWorkspace.capabilities = {
        workspaceCwd: '/tmp/project',
        ...(advertised ? { workspaces } : {}),
      } as typeof mockWorkspace.capabilities;
      testState.captureArtifactPanelOnly = true;
      const { container, rerender } = renderApp({
        rightPanel: { items: ['files'] },
      });
      act(() =>
        container
          .querySelector<HTMLButtonElement>(
            'button[aria-label="Toggle right panel"]',
          )
          ?.click(),
      );
      act(() => testState.latestArtifactPanelProps?.onOpenFiles?.());
      const firstId = testState.latestArtifactPanelProps?.activeTabId;
      mockConnection.workspaceCwd = '/tmp/second';
      if (!advertised)
        mockWorkspace.capabilities = {
          workspaceCwd: '/tmp/second',
        } as typeof mockWorkspace.capabilities;
      rerender();
      await flush();
      act(() => testState.latestArtifactPanelProps?.onOpenFiles?.());
      expect(testState.latestArtifactPanelProps?.activeTabId).not.toBe(firstId);
      expect(testState.latestArtifactPanelProps?.tabs).toContainEqual(
        expect.objectContaining({
          kind: 'files',
          workspaceCwd: '/tmp/second',
          id: advertised ? 'files:second' : 'files:/tmp/second',
        }),
      );
    },
  );

  it('references a file inline and exits docked fullscreen without closing Files', async () => {
    editorAddTags.mockClear();
    mockWorkspace.capabilities = {
      workspaceCwd: '/tmp/project',
      workspaces: [
        { id: 'owner', cwd: '/tmp/project', primary: true, trusted: true },
      ],
    } as typeof mockWorkspace.capabilities;
    testState.captureArtifactPanelOnly = true;
    const { container } = renderApp({ rightPanel: { items: ['files'] } });
    act(() =>
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Toggle right panel"]',
        )
        ?.click(),
    );
    act(() => testState.latestArtifactPanelProps?.onOpenFiles?.());
    act(() => testState.latestArtifactPanelProps?.onToggleFullscreen?.());
    expect(testState.latestArtifactPanelProps?.fullscreen).toBe(true);
    expect(testState.latestArtifactPanelProps?.onReferenceFile).toBeDefined();
    act(() =>
      testState.latestArtifactPanelProps?.onReferenceFile?.('src/app.ts'),
    );
    expect(testState.latestArtifactPanelProps?.fullscreen).toBe(false);
    expect(testState.latestArtifactPanelProps?.tabs).toContainEqual(
      expect.objectContaining({ kind: 'files' }),
    );
    expect(editorAddTags).toHaveBeenCalledWith(
      [expect.objectContaining({ serialized: '@src/app.ts' })],
      { placement: 'inline', position: 'end' },
    );
    act(() => testState.latestChatEditorProps?.onSubmit('/model'));
    await flush();
    expect(
      container.querySelector('[data-testid="model-select"]'),
    ).not.toBeNull();
    expect(testState.latestArtifactPanelProps?.onReferenceFile).toBeUndefined();
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('[data-testid="model-select"]')
        ?.click(),
    );
    await flush();
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="open-sessions-overview"]',
        )
        ?.click(),
    );
    await act(async () =>
      testState.latestSessionOverviewProps?.onOpenSplit?.([
        'session-1',
        'session-2',
      ]),
    );
    await flush();
    expect(testState.latestSplitViewProps).not.toBeNull();
    expect(testState.latestArtifactPanelProps?.onReferenceFile).toBeUndefined();
  });

  it('opens and selects one files tab from the header folder', () => {
    mockWorkspace.capabilities = {
      workspaceCwd: '/tmp/project',
      workspaces: [
        {
          id: 'project-workspace',
          cwd: '/tmp/project',
          primary: true,
          trusted: true,
        },
      ],
    } as typeof mockWorkspace.capabilities;
    testState.captureArtifactPanelOnly = true;
    const { container } = renderApp({ rightPanel: { items: ['files'] } });
    const folder = container.querySelector<HTMLButtonElement>(
      'button[data-testid="chat-header-workspace"]',
    )!;
    expect(folder).not.toBeNull();
    act(() => folder.click());
    act(() => folder.click());
    expect(testState.latestArtifactPanelProps?.tabs).toEqual([
      expect.objectContaining({
        kind: 'files',
        workspaceCwd: '/tmp/project',
        title: 'Files',
      }),
    ]);
    expect(testState.latestArtifactPanelProps?.activeTabId).toBe(
      testState.latestArtifactPanelProps?.tabs[0]?.id,
    );
    act(() =>
      testState.latestArtifactPanelProps?.onOpenFilePreview(
        'README.md',
        '/tmp/project',
        'project-workspace',
      ),
    );
    expect(testState.latestArtifactPanelProps?.tabs).toEqual([
      expect.objectContaining({ kind: 'files' }),
      expect.objectContaining({
        kind: 'file',
        workspacePath: 'README.md',
        workspaceCwd: '/tmp/project',
        workspaceId: 'project-workspace',
      }),
    ]);
    expect(testState.latestArtifactPanelProps?.tabs[1]).not.toHaveProperty(
      'previewContent',
    );
    expect(testState.latestArtifactPanelProps?.activeTabId).toBe(
      testState.latestArtifactPanelProps?.tabs[1]?.id,
    );
    act(() => folder.click());
    expect(testState.latestArtifactPanelProps?.tabs).toHaveLength(2);
    expect(testState.latestArtifactPanelProps?.activeTabId).toBe(
      testState.latestArtifactPanelProps?.tabs[0]?.id,
    );
    act(() => testState.latestArtifactPanelProps?.onClose());
    testState.latestArtifactPanelProps = null;
    act(() => folder.click());
    expect(testState.latestArtifactPanelProps?.tabs).toHaveLength(2);
    expect(testState.latestArtifactPanelProps?.activeTabId).toBe(
      testState.latestArtifactPanelProps?.tabs[0]?.id,
    );
  });

  it.each(['disabled', 'untrusted', 'unknown'] as const)(
    'does not expose files for an unavailable workspace (%s)',
    async (reason) => {
      mockWorkspace.capabilities = {
        workspaceCwd: '/tmp/project',
        workspaces:
          reason === 'unknown'
            ? []
            : [
                {
                  id: 'owner',
                  cwd: '/tmp/project',
                  primary: true,
                  trusted: reason !== 'untrusted',
                },
              ],
      } as typeof mockWorkspace.capabilities;
      window.localStorage.setItem(
        'qwen-code-web-shell-right-panel-state',
        JSON.stringify({
          v: 1,
          ['/tmp/project\0session-1']: {
            open: true,
            activeTabId: 'files:stored',
            tabs: [
              {
                id: 'files:stored',
                kind: 'files',
                title: 'Files',
                workspaceCwd: '/tmp/project',
                workspaceId: 'owner',
              },
            ],
          },
        }),
      );
      testState.captureArtifactPanelOnly = true;
      const { container } = renderApp({
        rightPanel: { items: reason === 'disabled' ? ['review'] : ['files'] },
      });
      expect(
        container.querySelector('button[data-testid="chat-header-workspace"]'),
      ).toBeNull();
      act(() =>
        container
          .querySelector<HTMLButtonElement>(
            'button[aria-label="Toggle right panel"]',
          )
          ?.click(),
      );
      await flush();
      await flush();
      expect(
        testState.latestArtifactPanelProps?.tabs.some(
          (tab) => tab.kind === 'files',
        ),
      ).toBe(false);
      expect(testState.latestArtifactPanelProps).toBeDefined();
      expect(testState.latestArtifactPanelProps?.onOpenFiles).toBeUndefined();
    },
  );

  it.each(['/tmp/project', '', 42, null])(
    'round trips valid persisted files tabs and rejects malformed cwd (%s)',
    async (workspaceCwd) => {
      mockWorkspace.capabilities = {
        workspaceCwd: '/tmp/project',
        workspaces: [
          { id: 'owner', cwd: '/tmp/project', primary: true, trusted: true },
        ],
      } as typeof mockWorkspace.capabilities;
      testState.captureArtifactPanelOnly = true;
      const tab = {
        id: 'files:stored',
        kind: 'files',
        title: 'Files',
        workspaceCwd,
        workspaceId: 'owner',
      };
      const key = 'qwen-code-web-shell-right-panel-state';
      const sessionKey = '/tmp/project\0session-1';
      window.localStorage.setItem(
        key,
        JSON.stringify({
          v: 1,
          [sessionKey]: { open: true, activeTabId: tab.id, tabs: [tab] },
        }),
      );
      renderApp({ rightPanel: { items: ['files'] } });
      await flush();
      await flush();
      const expected = workspaceCwd === '/tmp/project' ? [tab] : [];
      expect(testState.latestArtifactPanelProps?.tabs).toEqual(expected);
      expect(
        JSON.parse(window.localStorage.getItem(key) ?? '{}')[sessionKey]?.tabs,
      ).toEqual(expected);
    },
  );

  it('shows the manual terminal action when configured and advertised', () => {
    mockConnection.capabilities.features = ['web_terminal'];
    const { container } = renderApp({
      rightPanel: { items: ['terminal'] },
    });
    act(() =>
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Toggle right panel"]',
        )
        ?.click(),
    );

    const actions = Array.from(
      container.querySelectorAll<HTMLButtonElement>(
        '[data-testid="right-panel-empty-actions"] button',
      ),
    );
    expect(
      actions.find((button) => button.textContent?.includes('Terminal')),
    ).toBeDefined();

    act(() =>
      actions
        .find((button) => button.textContent?.includes('Terminal'))
        ?.click(),
    );
    const terminalId = container
      .querySelector('[data-testid="terminal-panel"]')
      ?.getAttribute('data-terminal-id');
    expect(terminalId).toBeTruthy();
    act(() =>
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Close Terminal"]')
        ?.click(),
    );
    expect(mockReleaseWebTerminal).toHaveBeenCalledWith(terminalId);
  });

  it('hides the manual terminal action without the capability', () => {
    const { container } = renderApp({
      rightPanel: { items: ['terminal'] },
    });
    act(() =>
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Toggle right panel"]',
        )
        ?.click(),
    );

    expect(
      Array.from(
        container.querySelectorAll<HTMLButtonElement>(
          '[data-testid="right-panel-empty-actions"] button',
        ),
      ).some((button) => button.textContent?.includes('Terminal')),
    ).toBe(false);
  });

  it('hides the manual terminal action when it is not configured', () => {
    mockConnection.capabilities.features = ['web_terminal'];
    const { container } = renderApp();
    act(() =>
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Toggle right panel"]',
        )
        ?.click(),
    );

    expect(
      Array.from(
        container.querySelectorAll<HTMLButtonElement>(
          '[data-testid="right-panel-empty-actions"] button',
        ),
      ).some((button) => button.textContent?.includes('Terminal')),
    ).toBe(false);
  });

  it('opens the latest reviewable turn from the empty right panel', () => {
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
    testState.messages = [
      {
        id: 'user-1',
        role: 'user',
        content: 'write the first file',
      },
      {
        id: 'tools-1',
        role: 'tool_group',
        tools: [
          {
            callId: 'write-1',
            toolName: 'write_file',
            status: 'completed',
            args: {
              file_path: 'src/first.ts',
              content: 'export const first = true;\n',
            },
          },
        ],
      },
      {
        id: 'user-2',
        role: 'user',
        content: 'write the latest file',
      },
      {
        id: 'tools-2',
        role: 'tool_group',
        tools: [
          {
            callId: 'write-2',
            toolName: 'write_file',
            status: 'completed',
            args: {
              file_path: 'src/latest.ts',
              content: 'export const latest = true;\n',
            },
          },
        ],
      },
    ];
    const { container } = renderApp();

    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Toggle right panel"]',
        )
        ?.click();
    });
    const changes = Array.from(
      container.querySelectorAll<HTMLButtonElement>(
        '[data-testid="right-panel-empty-actions"] button',
      ),
    ).find((button) => button.textContent?.startsWith('Changes'));
    expect(changes?.disabled).toBe(false);

    act(() => changes?.click());

    expect(container.querySelector('button[title="Changes"]')).not.toBeNull();
    expect(container.textContent).toContain('latest.ts');
    expect(container.textContent).not.toContain('first.ts');
    expect(
      JSON.parse(
        window.localStorage.getItem('qwen-code-web-shell-right-panel-state') ??
          '{}',
      )['/tmp/project\0session-1']?.tabs[0],
    ).toMatchObject({
      sourceTurnId: 'user-2',
      sourceSessionId: 'session-1',
      sourceToolCallIds: ['write-2'],
    });
  });

  it('floats environment information in ultrawide mode', () => {
    mockConnection.gitBranch = 'main';
    mockConnection.gitStatus = {
      v: 2,
      workspaceCwd: '/tmp/project',
      branch: 'main',
      unstaged: 1,
    };
    const { container } = renderApp();
    const environmentButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Toggle environment information"]',
    );

    act(() => {
      testState.latestChatEditorProps?.onChatWidthModeChange?.('wide');
      environmentButton?.click();
    });

    const environmentPanel = container.querySelector(
      '[data-testid="environment-panel"]:not([hidden])',
    );
    expect(environmentPanel?.getAttribute('data-floating')).toBe('true');
    expect(
      environmentPanel?.parentElement?.contains(
        container.querySelector('[data-testid="chat-pane-container"]'),
      ),
    ).toBe(true);
  });

  it('closes environment information at the dock breakpoint and reopens it floating', async () => {
    let availableMessageWidth = 1200;
    const resizeCallbacks = new Set<ResizeObserverCallback>();
    const originalResizeObserver = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class {
      constructor(private readonly callback: ResizeObserverCallback) {
        resizeCallbacks.add(callback);
      }
      observe() {}
      unobserve() {}
      disconnect() {
        resizeCallbacks.delete(this.callback);
      }
    } as typeof ResizeObserver;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(
      function () {
        if (this.dataset['testid'] !== 'context-body') return new DOMRect();
        return new DOMRect(0, 0, availableMessageWidth, 600);
      },
    );
    testState.messages = [
      {
        id: 'tools',
        role: 'tool_group',
        tools: [
          {
            callId: 'agent-call',
            toolName: 'agent',
            title: 'Inspect repository',
            status: 'completed',
            args: { subagent_type: 'Explore' },
          },
        ],
      },
    ];
    const { container } = renderApp();
    const environmentButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Toggle environment information"]',
    );

    act(() => environmentButton?.click());
    expect(
      container.querySelector(
        '[data-testid="environment-panel"]:not([hidden])',
      ),
    ).not.toBeNull();

    await act(async () => {
      availableMessageWidth = 932;
      resizeCallbacks.forEach((callback) => callback([], {} as ResizeObserver));
      await Promise.resolve();
    });
    expect(
      container.querySelector(
        '[data-testid="environment-panel"]:not([hidden])',
      ),
    ).toBeNull();

    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Toggle environment information"]',
        )
        ?.click();
    });
    expect(
      container
        .querySelector('[data-testid="environment-panel"]:not([hidden])')
        ?.getAttribute('data-floating'),
    ).toBe('true');
    globalThis.ResizeObserver = originalResizeObserver;
  });

  it('opens environment information floating beside an open right panel', async () => {
    const resizeCallbacks = new Set<ResizeObserverCallback>();
    const originalResizeObserver = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class {
      constructor(private readonly callback: ResizeObserverCallback) {
        resizeCallbacks.add(callback);
      }
      observe() {}
      unobserve() {}
      disconnect() {
        resizeCallbacks.delete(this.callback);
      }
    } as typeof ResizeObserver;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(
      function () {
        if (this.dataset['testid'] !== 'context-body') return new DOMRect();
        return new DOMRect(0, 0, 1_000, 600);
      },
    );
    const { container } = renderApp();

    await act(async () => {
      resizeCallbacks.forEach((callback) => callback([], {} as ResizeObserver));
      await Promise.resolve();
    });
    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Toggle right panel"]',
        )
        ?.click();
    });
    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Toggle environment information"]',
        )
        ?.click();
    });

    const environmentPanel = container.querySelector(
      '[data-testid="environment-panel"]:not([hidden])',
    );
    expect(environmentPanel?.getAttribute('data-floating')).toBe('true');
    globalThis.ResizeObserver = originalResizeObserver;
  });

  it('keeps the environment action visible without dynamic activity', () => {
    const { container } = renderApp();

    expect(
      container.querySelector(
        'button[aria-label="Toggle environment information"]',
      ),
    ).not.toBeNull();
  });

  it('keeps the environment action visible for a clean working tree', () => {
    mockConnection.gitBranch = 'main';
    mockConnection.gitStatus = {
      v: 2,
      workspaceCwd: '/tmp/project',
      branch: 'main',
      staged: 0,
      unstaged: 0,
      untracked: 0,
      conflicted: 0,
    };
    const { container } = renderApp();

    expect(
      container.querySelector(
        'button[aria-label="Toggle environment information"]',
      ),
    ).not.toBeNull();
  });

  it('shows the environment action for a background task in the transcript', () => {
    testState.messages = [
      {
        id: 'tools',
        role: 'tool_group',
        tools: [
          {
            callId: 'background-shell',
            toolName: 'shell',
            status: 'completed',
            args: {
              command: 'npm run dev',
              is_background: true,
            },
          },
        ],
      },
    ];
    const { container } = renderApp();

    expect(
      container.querySelector(
        'button[aria-label="Toggle environment information"]',
      ),
    ).not.toBeNull();
  });

  it('opens an environment monitor in the right panel', () => {
    const monitor: DaemonSessionMonitorTaskStatus = {
      kind: 'monitor',
      id: 'monitor-1',
      label: 'monitor-label',
      description: 'watch server log',
      status: 'running',
      startTime: 1_000,
      runtimeMs: 5_000,
      command: 'tail -f server.log',
      eventCount: 3,
      lastEventTime: 5_000,
      droppedLines: 0,
    };
    testState.backgroundTasks = [monitor];
    const { container } = renderApp();

    act(() => {
      testState.latestChatEditorProps?.onChatWidthModeChange?.('wide');
    });
    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Toggle environment information"]',
        )
        ?.click();
    });
    const monitorButton = Array.from(
      container.querySelectorAll<HTMLButtonElement>(
        '[data-testid="environment-panel"] ul button',
      ),
    ).find((button) => button.textContent?.includes('watch server log'));

    act(() => monitorButton?.click());

    expect(
      container.querySelector(
        '[data-testid="environment-panel"]:not([hidden])',
      ),
    ).not.toBeNull();
    expect(
      container.querySelector('button[title="watch server log"]'),
    ).not.toBeNull();
    expect(testState.latestBackgroundTasksRefreshTrigger).toBe(2);
  });

  it('opens an environment shell task in the right panel', () => {
    const shell: DaemonSessionShellTaskStatus = {
      kind: 'shell',
      id: 'shell-1',
      label: 'Development server',
      description: 'Run the development server',
      status: 'running',
      startTime: 1_000,
      runtimeMs: 5_000,
      command: '/opt/bin/node server.js',
      cwd: '/tmp/project',
      pid: 42,
    };
    testState.backgroundTasks = [shell];
    const { container, rerender } = renderApp();

    act(() => {
      testState.latestChatEditorProps?.onChatWidthModeChange?.('wide');
    });
    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Toggle environment information"]',
        )
        ?.click();
    });
    const shellButton = Array.from(
      container.querySelectorAll<HTMLButtonElement>(
        '[data-testid="environment-panel"] ul button',
      ),
    ).find((button) => button.textContent?.includes('/opt/bin/node server.js'));

    act(() => shellButton?.click());

    expect(
      container.querySelector(
        '[data-testid="environment-panel"]:not([hidden])',
      ),
    ).not.toBeNull();
    expect(
      container.querySelector('button[title="Run the development server"]'),
    ).not.toBeNull();
    testState.backgroundTasks = [{ ...shell, runtimeMs: 8000 }];
    rerender();
    expect(
      container.querySelector('button[title="Run the development server"]'),
    ).not.toBeNull();
    act(() => shellButton?.click());
    expect(
      container.querySelector('button[title="Run the development server"]'),
    ).not.toBeNull();
    expect(container.textContent).toContain('/tmp/project');
    expect(testState.latestBackgroundTasksRefreshTrigger).toBe(3);
  });

  it('restores the environment panel open state per session', () => {
    mockConnection.gitBranch = 'main';
    mockConnection.gitStatus = {
      v: 2,
      workspaceCwd: '/tmp/project',
      branch: 'main',
      unstaged: 1,
    };
    const { container, rerender } = renderApp();
    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Toggle environment information"]',
        )
        ?.click();
    });
    expect(
      container.querySelector(
        '[data-testid="environment-panel"]:not([hidden])',
      ),
    ).not.toBeNull();

    mockConnection.sessionId = 'session-2';
    rerender();

    expect(
      container.querySelector(
        '[data-testid="environment-panel"]:not([hidden])',
      ),
    ).toBeNull();

    mockConnection.sessionId = 'session-1';
    rerender();

    expect(
      container.querySelector(
        '[data-testid="environment-panel"]:not([hidden])',
      ),
    ).not.toBeNull();
  });

  it('keeps environment information open with its subagent panel', async () => {
    let availableContextWidth = 1_200;
    const resizeCallbacks = new Set<ResizeObserverCallback>();
    const originalResizeObserver = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class {
      constructor(private readonly callback: ResizeObserverCallback) {
        resizeCallbacks.add(callback);
      }
      observe() {}
      unobserve() {}
      disconnect() {
        resizeCallbacks.delete(this.callback);
      }
    } as typeof ResizeObserver;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(
      function () {
        if (this.dataset['testid'] !== 'context-body') return new DOMRect();
        return new DOMRect(0, 0, availableContextWidth, 600);
      },
    );
    testState.messages = [
      {
        id: 'tools',
        role: 'tool_group',
        tools: [
          {
            callId: 'agent-call',
            toolName: 'agent',
            title: 'Inspect repository',
            status: 'completed',
            args: { subagent_type: 'Explore' },
            rawOutput: {
              type: 'task_execution',
              status: 'completed',
              subagentName: 'Explore',
            },
          },
        ],
      },
    ];
    const { container } = renderApp();
    await act(async () => {
      resizeCallbacks.forEach((callback) => callback([], {} as ResizeObserver));
      await Promise.resolve();
    });

    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Toggle environment information"]',
        )
        ?.click();
    });
    const environmentButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Toggle environment information"]',
    );
    act(() => environmentButton?.click());
    expect(
      container.querySelector(
        '[data-testid="environment-panel"]:not([hidden])',
      ),
    ).toBeNull();
    act(() => environmentButton?.click());
    expect(
      Array.from(
        container.querySelectorAll<HTMLButtonElement>(
          '[data-testid="environment-panel"]:not([hidden]) button[aria-expanded="true"]',
        ),
      ).some((button) => button.textContent?.includes('Subagents')),
    ).toBe(true);

    const agentButton = Array.from(
      container.querySelectorAll<HTMLButtonElement>(
        '[data-testid="environment-panel"]:not([hidden]) ul button',
      ),
    ).find((button) => button.textContent?.includes('Inspect repository'));
    act(() => agentButton?.click());
    await act(async () => {
      availableContextWidth = 900;
      resizeCallbacks.forEach((callback) => callback([], {} as ResizeObserver));
      await Promise.resolve();
    });

    expect(
      container.querySelector(
        '[data-testid="environment-panel"]:not([hidden])',
      ),
    ).not.toBeNull();
    expect(
      container
        .querySelector('[data-testid="environment-panel"]:not([hidden])')
        ?.getAttribute('data-floating'),
    ).toBe('true');

    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Toggle right panel"]',
        )
        ?.click();
    });

    expect(
      container.querySelector(
        '[data-testid="environment-panel"]:not([hidden])',
      ),
    ).not.toBeNull();

    act(() => {
      testState.latestChatEditorProps?.onChatWidthModeChange?.('wide');
    });
    expect(
      container
        .querySelector('[data-testid="environment-panel"]:not([hidden])')
        ?.getAttribute('data-floating'),
    ).toBe('true');

    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Toggle right panel"]',
        )
        ?.click();
    });
    expect(
      container.querySelector(
        '[data-testid="environment-panel"]:not([hidden])',
      ),
    ).toBeNull();
    const environmentToggle = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Toggle environment information"]',
    );
    expect(environmentToggle).not.toBeNull();

    act(() => environmentToggle?.click());
    expect(
      container.querySelector(
        '[data-testid="environment-panel"]:not([hidden])',
      ),
    ).not.toBeNull();
    globalThis.ResizeObserver = originalResizeObserver;
  });

  it('loads an out-of-band fork after the right panel opens', async () => {
    testState.backgroundTasks = [
      {
        kind: 'agent',
        id: 'fork-agent-1',
        label: 'Review current changes',
        description: 'Review current changes',
        status: 'running',
        startTime: 1,
        runtimeMs: 10,
        isBackgrounded: true,
        toolUseId: 'fork-tool-1',
      },
    ];
    const { container } = renderApp();

    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Toggle environment information"]',
        )
        ?.click();
    });
    const forkButton = Array.from(
      container.querySelectorAll<HTMLButtonElement>(
        '[data-testid="environment-panel"] ul button',
      ),
    ).find((button) => button.textContent?.includes('Review current changes'));

    expect(forkButton?.disabled).toBe(false);
    act(() => forkButton?.click());

    expect(
      container.querySelector('[class*="artifactPanelDockNoOpenAnimation"]'),
    ).toBeNull();
    expect(mockWorkspace.client.resolveSubagentSession).not.toHaveBeenCalled();
    expect(
      container.querySelector(
        '[data-testid="environment-panel"]:not([hidden])',
      ),
    ).not.toBeNull();
    expect(
      container.querySelector('button[title="Agent: Review current changes"]'),
    ).not.toBeNull();

    const dock = container.querySelector<HTMLElement>(
      '[class*="artifactPanelDock"]',
    );
    const panel = dock?.querySelector('aside');
    await act(async () => {
      panel?.dispatchEvent(new Event('animationend', { bubbles: true }));
      await Promise.resolve();
    });
    expect(mockWorkspace.client.resolveSubagentSession).not.toHaveBeenCalled();

    await act(async () => {
      dock?.dispatchEvent(new Event('animationend', { bubbles: true }));
      await Promise.resolve();
    });
    expect(
      mockWorkspace.client.resolveSubagentSession,
    ).toHaveBeenCalledExactlyOnceWith('session-1', 'fork-tool-1');
  });

  it('loads an out-of-band fork after the floating drawer opens under default motion', async () => {
    vi.stubGlobal('CSS', { escape: (value: string) => value });
    const setTimeoutSpy = vi.spyOn(window, 'setTimeout');
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: false,
        media: query,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })),
    });
    testState.backgroundTasks = [
      {
        kind: 'agent',
        id: 'fork-agent-1',
        label: 'Review current changes',
        description: 'Review current changes',
        status: 'running',
        startTime: 1,
        runtimeMs: 10,
        isBackgrounded: true,
      },
    ];
    const { container } = renderApp();

    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Toggle environment information"]',
        )
        ?.click();
    });
    const forkButton = Array.from(
      container.querySelectorAll<HTMLButtonElement>(
        '[data-testid="environment-panel"] ul button',
      ),
    ).find((button) => button.textContent?.includes('Review current changes'));

    act(() => forkButton?.click());

    expect(mockWorkspace.client.resolveSubagentSession).not.toHaveBeenCalled();
    expect(setTimeoutSpy).toHaveBeenCalledWith(expect.any(Function), 700);
    const drawer = document.querySelector<HTMLElement>(
      '[data-slot="drawer-content"]',
    );
    expect(drawer).not.toBeNull();
    const dispatchAnimationEnd = (target: Element, animationName: string) => {
      const event = new Event('animationend', { bubbles: true });
      Object.defineProperty(event, 'animationName', { value: animationName });
      target.dispatchEvent(event);
    };

    await act(async () => {
      const panel = drawer?.querySelector('aside');
      if (panel) dispatchAnimationEnd(panel, 'child-animation');
      await Promise.resolve();
    });
    expect(mockWorkspace.client.resolveSubagentSession).not.toHaveBeenCalled();

    await act(async () => {
      if (drawer) dispatchAnimationEnd(drawer, 'slideFromRight');
      await Promise.resolve();
    });
    expect(
      mockWorkspace.client.resolveSubagentSession,
    ).toHaveBeenCalledExactlyOnceWith('session-1', 'fork-agent-1');
  });

  it('loads an out-of-band fork immediately in the floating drawer when reduced motion is enabled', async () => {
    vi.stubGlobal('CSS', { escape: (value: string) => value });
    const setTimeoutSpy = vi.spyOn(window, 'setTimeout');
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: query.includes('prefers-reduced-motion'),
        media: query,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })),
    });
    testState.backgroundTasks = [
      {
        kind: 'agent',
        id: 'fork-agent-1',
        label: 'Review current changes',
        description: 'Review current changes',
        status: 'running',
        startTime: 1,
        runtimeMs: 10,
        isBackgrounded: true,
      },
    ];
    const { container } = renderApp();

    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Toggle environment information"]',
        )
        ?.click();
    });
    const forkButton = Array.from(
      container.querySelectorAll<HTMLButtonElement>(
        '[data-testid="environment-panel"] ul button',
      ),
    ).find((button) => button.textContent?.includes('Review current changes'));

    await act(async () => {
      forkButton?.click();
      await Promise.resolve();
    });

    const drawer = document.querySelector<HTMLElement>(
      '[data-slot="drawer-content"]',
    );
    expect(drawer).not.toBeNull();
    expect(setTimeoutSpy).not.toHaveBeenCalledWith(expect.any(Function), 700);
    expect(
      mockWorkspace.client.resolveSubagentSession,
    ).toHaveBeenCalledExactlyOnceWith('session-1', 'fork-agent-1');
  });

  it('updates the header when session metadata supplies a generated title', () => {
    mockConnection.displayName = undefined;
    const { container, rerender } = renderApp();
    expect(
      container.querySelector('[data-testid="chat-context-header"]')
        ?.textContent,
    ).toContain('New session');

    mockConnection.displayName = 'Investigate task failures';
    rerender();

    expect(
      container.querySelector('[data-testid="chat-context-header"]')
        ?.textContent,
    ).toContain('Investigate task failures');
  });

  it('stops refreshing the generated title after the catalog resolves it', async () => {
    mockConnection.displayName = undefined;
    const { container, rerender } = renderApp();
    await vi.waitFor(() => {
      expect(mockWorkspace.client.listWorkspaceSessions).toHaveBeenCalled();
    });
    mockWorkspace.client.listWorkspaceSessions.mockClear();
    mockWorkspace.client.listWorkspaceSessions
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        {
          sessionId: 'session-1',
          workspaceCwd: '/tmp/project',
          displayName: 'Generated session title',
        },
      ]);
    vi.useFakeTimers();

    act(() => {
      testState.streamingState = 'responding';
      rerender();
    });
    act(() => {
      testState.streamingState = 'idle';
      rerender();
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(
      container.querySelector('[data-testid="chat-context-header"]')
        ?.textContent,
    ).not.toContain('Generated session title');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });

    expect(
      container.querySelector('[data-testid="chat-context-header"]')
        ?.textContent,
    ).toContain('Generated session title');
    expect(mockWorkspace.client.listWorkspaceSessions).toHaveBeenCalledTimes(2);

    mockWorkspace.client.listWorkspaceSessions.mockClear();
    act(() => {
      testState.streamingState = 'responding';
      rerender();
    });
    act(() => {
      testState.streamingState = 'idle';
      rerender();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });

    expect(mockWorkspace.client.listWorkspaceSessions).not.toHaveBeenCalled();
  });

  it('defers title refresh while the page is hidden', async () => {
    mockConnection.displayName = undefined;
    const { container, rerender } = renderApp();
    await vi.waitFor(() => {
      expect(mockWorkspace.client.listWorkspaceSessions).toHaveBeenCalled();
    });
    mockWorkspace.client.listWorkspaceSessions.mockClear();
    mockWorkspace.client.listWorkspaceSessions.mockResolvedValueOnce([
      {
        sessionId: 'session-1',
        workspaceCwd: '/tmp/project',
        displayName: 'Visible session title',
      },
    ]);
    vi.useFakeTimers();
    Object.defineProperty(document, 'hidden', {
      configurable: true,
      value: true,
    });

    act(() => {
      testState.streamingState = 'responding';
      rerender();
    });
    act(() => {
      testState.streamingState = 'idle';
      rerender();
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(mockWorkspace.client.listWorkspaceSessions).not.toHaveBeenCalled();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(mockWorkspace.client.listWorkspaceSessions).not.toHaveBeenCalled();
    expect(
      container.querySelector('[data-testid="chat-context-header"]')
        ?.textContent,
    ).not.toContain('Visible session title');

    Object.defineProperty(document, 'hidden', {
      configurable: true,
      value: false,
    });
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      await Promise.resolve();
    });

    expect(
      container.querySelector('[data-testid="chat-context-header"]')
        ?.textContent,
    ).toContain('Visible session title');
  });

  it('submits through a disconnected session', async () => {
    mockConnection.status = 'disconnected';
    renderApp();

    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('recover connection');
      await Promise.resolve();
    });

    expect(mockSessionActions.sendPrompt).toHaveBeenCalledWith(
      'recover connection',
      expect.objectContaining({ images: undefined }),
    );
  });

  it('wires App root watch polling through POST /autofix-pr/watches batching and 60s background cadence', async () => {
    vi.useFakeTimers();
    mockWorkspace.capabilities = {
      features: ['autofix_pr_watches', 'autofix_pr_watches_batch'],
      workspaces: [
        { id: 'ws-primary', cwd: '/repo/main', primary: true, trusted: true },
        {
          id: 'ws-linked',
          cwd: '/repo/linked',
          primary: false,
          trusted: true,
        },
      ],
    };
    const sharedList = {
      available: true,
      root: '/repo/main',
      watches: [],
    };
    mockWorkspaceActions.listAutofixPrWatchesBatch.mockResolvedValue(
      new Map([
        ['ws-primary', { ok: true, list: sharedList }],
        ['ws-linked', { ok: true, list: sharedList }],
      ]),
    );

    const { container } = renderApp();
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(
      mockWorkspaceActions.listAutofixPrWatchesBatch,
    ).toHaveBeenCalledTimes(1);
    expect(mockWorkspaceActions.listAutofixPrWatchesBatch).toHaveBeenCalledWith(
      ['ws-primary', 'ws-linked'],
    );
    expect(mockWorkspaceActions.listAutofixPrWatches).not.toHaveBeenCalled();

    // In the default chat view, polling runs on the 60s background cadence,
    // not the 15s active-page cadence.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    expect(
      mockWorkspaceActions.listAutofixPrWatchesBatch,
    ).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(45_000);
    });
    expect(
      mockWorkspaceActions.listAutofixPrWatchesBatch,
    ).toHaveBeenCalledTimes(2);

    // Switching to PR Watches tightens polling to 15s (0 extra at 14_999ms, +1 at 15_000ms).
    const openPrWatchesBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="open-pr-watches"]',
    );
    expect(openPrWatchesBtn).not.toBeNull();
    await act(async () => {
      openPrWatchesBtn!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    const afterPrWatchesOpen =
      mockWorkspaceActions.listAutofixPrWatchesBatch.mock.calls.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(14_999);
    });
    expect(
      mockWorkspaceActions.listAutofixPrWatchesBatch,
    ).toHaveBeenCalledTimes(afterPrWatchesOpen);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(
      mockWorkspaceActions.listAutofixPrWatchesBatch,
    ).toHaveBeenCalledTimes(afterPrWatchesOpen + 1);

    // Switching to Scheduled Tasks also keeps the 15s active cadence.
    const openScheduledTasksBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="open-scheduled-tasks"]',
    );
    expect(openScheduledTasksBtn).not.toBeNull();
    await act(async () => {
      openScheduledTasksBtn!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    const afterScheduledOpen =
      mockWorkspaceActions.listAutofixPrWatchesBatch.mock.calls.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(14_999);
    });
    expect(
      mockWorkspaceActions.listAutofixPrWatchesBatch,
    ).toHaveBeenCalledTimes(afterScheduledOpen);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(
      mockWorkspaceActions.listAutofixPrWatchesBatch,
    ).toHaveBeenCalledTimes(afterScheduledOpen + 1);

    // While hidden, opening PR Watches must not fire a batch request until visible.
    Object.defineProperty(document, 'hidden', {
      configurable: true,
      value: true,
    });
    document.dispatchEvent(new Event('visibilitychange'));
    const callsWhenHidden =
      mockWorkspaceActions.listAutofixPrWatchesBatch.mock.calls.length;
    await act(async () => {
      openPrWatchesBtn!.click();
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(
      mockWorkspaceActions.listAutofixPrWatchesBatch,
    ).toHaveBeenCalledTimes(callsWhenHidden);
    Object.defineProperty(document, 'hidden', {
      configurable: true,
      value: false,
    });
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(
      mockWorkspaceActions.listAutofixPrWatchesBatch,
    ).toHaveBeenCalledTimes(callsWhenHidden + 1);
  });
});
