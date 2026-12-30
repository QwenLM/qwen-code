// @vitest-environment jsdom
import {
  activeGoalSnapshot,
  sessionWorkflowSetting,
  mockCollectSystemInfo,
  mockConnection,
  mockSessionActions,
  mockWorkspace,
  mockWorkspaceActions,
  mockStore,
  testState,
  rawEnqueuePrompt,
  editorClear,
  editorCommit,
  editorFocus,
  settingsSetValue,
  sessionCatalogController,
  mockUseWorkspaceSessionLiveState,
  mockUseDaemonSessionActivityBridge,
  overloadPauseStub,
  unlinkedWorkflowTask,
  renderApp,
  flush,
  clickSubmit,
  deferred,
  makePendingPermissionBlock,
} from './test/app-fixture';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';

import { hasPendingLocalCommands } from './utils/message-deletion';

import {
  type DaemonSessionContextUsageStatus,
  type DaemonSessionStatsStatus,
} from '@qwen-code/sdk/daemon';

import type { WebShellComposerToolbarRenderInfo } from './customization';

import { createContextUsageMessageData } from './components/messages/ContextUsageMessage';
import { createStatsMessageData } from './components/messages/StatsMessage';
import { serializeStatusMessage } from './components/messages/StatusMessage';

import { TOUCH_COMPOSER_QUERY } from './hooks/useIsTouchComposer';

import { DaemonTranscriptViewport } from './components/DaemonTranscriptViewport';

describe('App restart recovery', () => {
  beforeEach(() => {
    mockConnection.capabilities.features = ['restart_recovery'];
    mockWorkspace.capabilities = {
      workspaces: [
        { id: 'primary', cwd: '/workspace', primary: true, trusted: true },
        { id: 'secondary', cwd: '/work/secondary', trusted: true },
      ],
    };
    mockWorkspace.client.getRestartRecoveries.mockReset().mockResolvedValue({
      workspaces: [
        {
          workspace: '/work/secondary',
          workspaceId: 'secondary',
          cwd: '/work/secondary',
          v: 1,
          items: [
            {
              sessionId: 'recovery-session',
              lastActivityAt: '2026-11-18T00:00:00.000Z',
              interruption: 'daemon_shutdown',
            },
          ],
          truncated: false,
        },
      ],
    });
  });

  it('scans only the locked workspace', async () => {
    const { container } = renderApp({
      lockedWorkspaceCwd: '/work/secondary',
    });
    await act(async () => {
      await vi.waitFor(() => {
        expect(mockWorkspace.client.getRestartRecoveries).toHaveBeenCalled();
      });
    });
    expect(
      mockWorkspace.client.getRestartRecoveries,
    ).toHaveBeenCalledExactlyOnceWith({
      workspaces: ['/work/secondary'],
    });
    await act(async () => {
      await vi.waitFor(() => {
        expect(container.textContent).toContain(
          '1 task interrupted by a restart',
        );
      });
    });
  });
});

describe('App /send', () => {
  const callerCwd = '/tmp/project';
  const targetCwd = '/tmp/backend';

  beforeEach(() => {
    mockConnection.capabilities.features = ['session_sub_session_send'];
    mockWorkspace.capabilities = {
      workspaces: [
        {
          id: 'caller-id',
          cwd: callerCwd,
          displayName: targetCwd,
          primary: true,
          trusted: true,
        },
        { id: 'target-id', cwd: targetCwd, primary: false, trusted: true },
      ],
    } as typeof mockWorkspace.capabilities;
    mockWorkspace.client.sendToSubSession.mockReset();
  });

  it('only clears the submitted draft after the daemon accepts it', async () => {
    const send = deferred<{ sessionId: string }>();
    mockWorkspace.client.sendToSubSession.mockReturnValue(send.promise);
    const { container } = renderApp();
    testState.prompt = '/send hello';
    await clickSubmit(container);
    await clickSubmit(container);
    expect(
      mockWorkspace.client.sendToSubSession,
    ).toHaveBeenCalledExactlyOnceWith(
      'session-1',
      { prompt: 'hello' },
      'client-1',
    );
    expect(editorCommit).not.toHaveBeenCalled();

    await act(async () => send.resolve({ sessionId: 'target' }));
    expect(editorCommit).toHaveBeenCalledOnce();
  });

  it('keeps the draft if the host refuses the outgoing prompt', async () => {
    const onSubmitBefore = vi.fn().mockRejectedValue(new Error('host refusal'));
    const { container } = renderApp({ onSubmitBefore });
    testState.prompt = '/send --workspace target-id hello';
    await clickSubmit(container);
    expect(onSubmitBefore).toHaveBeenCalledWith({
      sessionId: 'session-1',
      prompt: 'hello',
    });
    expect(mockWorkspace.client.sendToSubSession).not.toHaveBeenCalled();
    expect(editorCommit).not.toHaveBeenCalled();
    expect(testState.prompt).toBe('/send --workspace target-id hello');
  });

  it('does not restore a late refusal into another session', async () => {
    const send = deferred<never>();
    mockWorkspace.client.sendToSubSession.mockReturnValue(send.promise);
    const { container, rerender } = renderApp();
    testState.prompt = '/send hello';
    await clickSubmit(container);
    expect(mockWorkspace.client.sendToSubSession).toHaveBeenCalledOnce();

    mockConnection.sessionId = 'session-2';
    testState.prompt = '';
    rerender();
    await act(async () => send.reject(new Error('target refused')));
    expect(testState.prompt).toBe('');
    expect(editorCommit).not.toHaveBeenCalled();
  });

  it('refuses a new /send child while paused without clearing the draft', async () => {
    overloadPauseStub.paused = true;
    const toasts: Array<[string, string]> = [];
    const { container } = renderApp({
      onToast: (tone, msg) => toasts.push([tone, msg]),
    });
    await flush();
    testState.prompt = '/send independent work';

    await clickSubmit(container);

    expect(mockWorkspace.client.sendToSubSession).not.toHaveBeenCalled();
    expect(editorCommit).not.toHaveBeenCalled();
    expect(testState.prompt).toBe('/send independent work');
    expect(toasts).toHaveLength(1);
    expect(toasts[0]?.[0]).toBe('warning');
  });

  it('still allows /send to an explicitly selected target while paused', async () => {
    overloadPauseStub.paused = true;
    mockWorkspace.client.sendToSubSession.mockResolvedValue({
      sessionId: 'target-session',
    });
    const { container } = renderApp();
    await flush();
    testState.prompt = '/send --session-id target-session hello';

    await clickSubmit(container);
    await vi.waitFor(() => {
      expect(
        mockWorkspace.client.sendToSubSession,
      ).toHaveBeenCalledExactlyOnceWith(
        'session-1',
        { prompt: 'hello', targetSessionId: 'target-session' },
        'client-1',
      );
    });
    expect(editorCommit).toHaveBeenCalledOnce();
  });

  it('turns a real /send overload into a reactive warning and pause', async () => {
    const { DaemonHttpError } = await import('@qwen-code/sdk/daemon');
    mockWorkspace.client.sendToSubSession.mockRejectedValue(
      new DaemonHttpError(
        503,
        {
          error: 'System overloaded (cpu_load)',
          code: 'system_overloaded',
          reason: 'cpu_load',
          loadRatio: 2.8,
          eventLoopLagP99Ms: 24,
        },
        'System overloaded (cpu_load)',
      ),
    );
    const toasts: Array<[string, string]> = [];
    const { container } = renderApp({
      onToast: (tone, msg) => toasts.push([tone, msg]),
    });
    await flush();
    testState.prompt = '/send independent work';

    await clickSubmit(container);
    await vi.waitFor(() => {
      expect(toasts).toEqual([['warning', 'System overloaded (cpu_load)']]);
    });
    expect(editorCommit).not.toHaveBeenCalled();
    expect(testState.prompt).toBe('/send independent work');

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Toggle right panel"]',
        )
        ?.click();
      await Promise.resolve();
    });
    expect(testState.latestArtifactPanelProps?.overloadPaused).toBe(true);
  });

  it('offers a stable selector for a colliding workspace name and honors the lock', async () => {
    const { container } = renderApp({ lockedWorkspaceCwd: callerCwd });
    await flush();
    const result =
      testState.latestChatEditorProps?.slashArgumentCompleter?.(
        '/send --workspace ',
      );
    expect(result?.items).toMatchObject([
      { detail: callerCwd, apply: '/send --workspace caller-id ' },
    ]);

    testState.prompt = `/send --workspace ${targetCwd} hello`;
    await clickSubmit(container);
    expect(mockWorkspace.client.sendToSubSession).not.toHaveBeenCalled();
    expect(editorCommit).not.toHaveBeenCalled();
  });
});

describe('App subscription logout command', () => {
  beforeEach(() => {
    mockSessionActions.getContext.mockImplementation(
      async () =>
        mockConnection.context ?? {
          state: {
            _meta: { authType: mockConnection.providers?.current?.authType },
          },
        },
    );
    mockConnection.providers = {
      v: 1,
      workspaceCwd: '/tmp/project',
      initialized: true,
      providers: [],
      current: { authType: 'qwen-subscription', modelId: 'qwen' },
    };
    mockWorkspaceActions.loadProviders.mockResolvedValue(
      mockConnection.providers,
    );
    mockWorkspaceActions.getSubscriptionConfig.mockResolvedValue({
      enabled: true,
      signedIn: true,
      plansUrl:
        'https://chat.qwen.ai/?memberPlan=qwen_code&entry=qwen_code&paywallScene=desktop',
    });
    testState.prompt = '/logout';
  });

  it('waits for a session to connect before checking account command availability', async () => {
    mockConnection.status = 'connecting';
    const { rerender } = renderApp();
    await flush();

    expect(mockSessionActions.getContext).not.toHaveBeenCalled();

    mockConnection.status = 'connected';
    rerender();
    await flush();

    expect(mockSessionActions.getContext).toHaveBeenCalledWith({
      silent: true,
    });
    expect(testState.latestChatEditorProps?.commands).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'logout' }),
        expect.objectContaining({ name: 'upgrade' }),
      ]),
    );
  });

  it.each(['/logout', '/upgrade'])(
    'hides and rejects %s when signed out despite the retained model',
    async (command) => {
      mockWorkspaceActions.getSubscriptionConfig.mockResolvedValue({
        enabled: true,
        signedIn: false,
      });
      testState.prompt = command;
      const host = vi.fn(() => true);
      const { container } = renderApp({
        onSlashCommand: host,
        additionalSlashCommands: [
          { name: 'logout', description: 'host logout' },
          { name: 'upgrade', description: 'host upgrade' },
        ],
      });
      await flush();
      for (const name of ['logout', 'upgrade'])
        expect(testState.latestChatEditorProps?.commands).not.toEqual(
          expect.arrayContaining([expect.objectContaining({ name })]),
        );
      await clickSubmit(container);
      await flush();
      expect(host).not.toHaveBeenCalled();
      expect(mockWorkspaceActions.signOutSubscription).not.toHaveBeenCalled();
      expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
    },
  );

  it('opens upgrades through the desktop opener only for a signed-in subscription connection', async () => {
    const invoke = vi.fn().mockResolvedValue(undefined);
    Object.assign(window, { __TAURI__: { core: { invoke } } });
    testState.prompt = '/upgrade';
    try {
      const { container } = renderApp();
      await flush();
      await clickSubmit(container);
      await flush();
      expect(invoke).toHaveBeenCalledWith('plugin:opener|open_url', {
        url: 'https://chat.qwen.ai/?memberPlan=qwen_code&entry=qwen_code&paywallScene=desktop',
      });
      expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
    } finally {
      delete (window as { __TAURI__?: unknown }).__TAURI__;
    }
  });

  it.each(['/logout', '/upgrade'])(
    'delegates %s to the VS Code host only after checking the active subscription account',
    async (command) => {
      testState.prompt = command;
      const host = vi.fn(() => true);
      const { container } = renderApp({ onSlashCommand: host });
      await flush();
      await clickSubmit(container);
      await flush();
      expect(host).toHaveBeenCalledWith(
        expect.objectContaining({ command: command.slice(1) }),
      );
      expect(mockWorkspaceActions.signOutSubscription).not.toHaveBeenCalled();
      expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
    },
  );

  it('notifies the host when the model connection changes without changing the model ID', async () => {
    const onModelChange = vi.fn();
    mockConnection.currentModel = 'same-model';
    mockConnection.context = {
      v: 1,
      sessionId: 'session-1',
      workspaceCwd: '/tmp/project',
      state: { _meta: { authType: 'qwen-subscription' } },
    };
    const { rerender } = renderApp({ onModelChange });
    await flush();
    expect(onModelChange).toHaveBeenLastCalledWith(
      'same-model',
      'qwen-subscription',
    );
    mockConnection.context = {
      ...mockConnection.context,
      state: { _meta: { authType: 'openai' } },
    };
    rerender({ onModelChange });
    await flush();
    expect(onModelChange).toHaveBeenLastCalledWith('same-model', 'openai');
  });

  it('refreshes both commands when the live provider changes with the same model ID', async () => {
    const context = (authType: string) => ({
      v: 1 as const,
      sessionId: 'session-1',
      workspaceCwd: '/tmp/project',
      state: { _meta: { authType } },
    });
    mockConnection.context = context('qwen-subscription');
    mockConnection.currentModel = 'same-model';
    testState.prompt = '/upgrade';
    const host = vi.fn(() => true);
    const { container, rerender } = renderApp({ onSlashCommand: host });
    await flush();
    expect(testState.latestChatEditorProps?.commands).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: 'upgrade' })]),
    );
    mockConnection.context = context('openai');
    rerender({ onSlashCommand: host });
    await flush();
    for (const name of ['logout', 'upgrade'])
      expect(testState.latestChatEditorProps?.commands).not.toEqual(
        expect.arrayContaining([expect.objectContaining({ name })]),
      );
    await clickSubmit(container);
    await flush();
    expect(host).not.toHaveBeenCalled();
    mockConnection.context = context('qwen-subscription');
    rerender({ onSlashCommand: host });
    await flush();
    expect(testState.latestChatEditorProps?.commands).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: 'upgrade' })]),
    );
  });

  it.each(['/logout', '/upgrade'])(
    'rejects %s when another client signs out while the model check is pending',
    async (command) => {
      testState.prompt = command;
      const host = vi.fn(() => true);
      const { container } = renderApp({ onSlashCommand: host });
      await flush();
      const pending = deferred<{ state: { _meta: { authType: string } } }>();
      mockSessionActions.getContext.mockReturnValueOnce(pending.promise);
      await clickSubmit(container);
      mockWorkspaceActions.getSubscriptionConfig.mockResolvedValue({
        enabled: true,
        signedIn: false,
      });
      pending.resolve({ state: { _meta: { authType: 'qwen-subscription' } } });
      await flush();
      expect(host).not.toHaveBeenCalled();
      expect(mockWorkspaceActions.signOutSubscription).not.toHaveBeenCalled();
      expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
    },
  );

  it('uses the live model context rather than stale metadata when checking upgrades', async () => {
    mockConnection.context = {
      v: 1,
      sessionId: 'session-1',
      workspaceCwd: '/tmp/project',
      state: { _meta: { authType: 'qwen-subscription' } },
    };
    mockSessionActions.getContext.mockResolvedValue({
      state: { _meta: { authType: 'openai' } },
    });
    testState.prompt = '/upgrade';
    const host = vi.fn(() => true);
    const { container } = renderApp({ onSlashCommand: host });
    await flush();
    expect(testState.latestChatEditorProps?.commands).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ name: 'upgrade' })]),
    );
    await clickSubmit(container);
    await flush();
    expect(host).not.toHaveBeenCalled();
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
  });

  it('does not delegate an upgrade if the model changes while checking the account', async () => {
    const host = vi.fn(() => true);
    testState.prompt = '/upgrade';
    const { container, rerender } = renderApp({ onSlashCommand: host });
    await flush();
    const pending = deferred<{ enabled: boolean; signedIn: boolean }>();
    mockWorkspaceActions.getSubscriptionConfig.mockReturnValueOnce(
      pending.promise,
    );
    await clickSubmit(container);
    mockConnection.currentModel = 'another-model';
    rerender({ onSlashCommand: host });
    pending.resolve({ enabled: true, signedIn: true });
    await flush();
    expect(host).not.toHaveBeenCalled();
    expect(mockWorkspaceActions.signOutSubscription).not.toHaveBeenCalled();
  });

  it('uses the live session authentication when the workspace default is another provider', async () => {
    mockConnection.context = {
      v: 1,
      sessionId: 'session-1',
      workspaceCwd: '/tmp/project',
      state: { _meta: { authType: 'qwen-subscription' } },
    };
    mockWorkspaceActions.loadProviders.mockResolvedValue({
      ...mockConnection.providers!,
      current: { authType: 'openai', modelId: 'qwen' },
    });
    const onToast = vi.fn();
    const { container } = renderApp({ onToast });
    await flush();
    await clickSubmit(container);
    await flush();
    expect(mockWorkspaceActions.signOutSubscription).toHaveBeenCalledOnce();
    expect(onToast).not.toHaveBeenCalled();
  });

  it('signs out locally through the account API without dispatching an ACP prompt', async () => {
    const onToast = vi.fn();
    const { container } = renderApp({ onToast });
    await flush();
    expect(testState.latestChatEditorProps?.commands).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: 'logout' })]),
    );
    await clickSubmit(container);
    await flush();
    expect(mockWorkspaceActions.signOutSubscription).toHaveBeenCalledOnce();
    expect(mockSessionActions.getContext).toHaveBeenCalled();
    expect(onToast).not.toHaveBeenCalled();
    expect(mockSessionActions.refreshModels).toHaveBeenCalledOnce();
    expect(mockSessionActions.refreshModels).toHaveBeenCalledWith(undefined, {
      reloadProviders: false,
    });
    expect(container.querySelector('[data-testid="dialog-shell"]')).toBeNull();
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
    expect(rawEnqueuePrompt).not.toHaveBeenCalled();
  });

  it('opens authentication only when requested after logout', async () => {
    const { container } = renderApp();
    await flush();
    await clickSubmit(container);
    await flush();
    expect(container.querySelector('[data-testid="dialog-shell"]')).toBeNull();
    testState.prompt = '/auth';
    await clickSubmit(container);
    await flush();
    expect(
      container.querySelector('[data-testid="dialog-shell"]'),
    ).not.toBeNull();
  });

  it('hides logout after switching connections and safely handles manual invocation', async () => {
    const onToast = vi.fn();
    const { container, rerender } = renderApp({ onToast });
    await flush();
    const nextProviders = {
      ...mockConnection.providers!,
      current: { authType: 'openai', modelId: 'qwen' },
    };
    mockConnection.currentModel = 'other-model';
    mockConnection.context = {
      v: 1,
      sessionId: 'session-1',
      workspaceCwd: '/tmp/project',
      state: { _meta: { authType: 'openai' } },
    };
    mockWorkspaceActions.loadProviders.mockResolvedValue(nextProviders);
    rerender({ onToast });
    await flush();
    expect(testState.latestChatEditorProps?.commands).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ name: 'logout' })]),
    );
    await clickSubmit(container);
    await flush();
    expect(mockWorkspaceActions.signOutSubscription).not.toHaveBeenCalled();
    expect(onToast).toHaveBeenCalledWith(
      'info',
      'This connection does not require /logout. Use /auth to switch model providers.',
    );
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
    mockConnection.currentModel = 'qwen';
    mockConnection.context = {
      v: 1,
      sessionId: 'session-1',
      workspaceCwd: '/tmp/project',
      state: { _meta: { authType: 'qwen-subscription' } },
    };
    mockWorkspaceActions.loadProviders.mockResolvedValue(
      mockConnection.providers,
    );
    rerender({ onToast });
    await flush();
    expect(testState.latestChatEditorProps?.commands).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: 'logout' })]),
    );
  });

  it('preserves the DEV gate for both completion and manual invocation', async () => {
    mockWorkspaceActions.getSubscriptionConfig.mockResolvedValue({
      enabled: false,
    });
    const onToast = vi.fn();
    const { container } = renderApp({ onToast });
    await flush();
    expect(testState.latestChatEditorProps?.commands).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ name: 'logout' })]),
    );
    await clickSubmit(container);
    await flush();
    expect(mockWorkspaceActions.signOutSubscription).not.toHaveBeenCalled();
    expect(onToast).toHaveBeenCalledWith(
      'info',
      'Qwen subscription is not available in this build.',
    );
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
  });

  it('does not revoke credentials while a response is active', async () => {
    testState.streamingState = 'responding';
    const { container } = renderApp();
    await flush();
    await clickSubmit(container);
    await flush();
    expect(mockWorkspaceActions.signOutSubscription).not.toHaveBeenCalled();
    expect(rawEnqueuePrompt).not.toHaveBeenCalled();
  });

  it('ignores repeated submissions while logout is pending', async () => {
    const pending = deferred<void>();
    mockWorkspaceActions.signOutSubscription.mockReturnValue(pending.promise);
    const { container } = renderApp();
    await flush();
    await clickSubmit(container);
    testState.prompt = '/logout';
    await clickSubmit(container);
    expect(mockWorkspaceActions.signOutSubscription).toHaveBeenCalledOnce();
    pending.resolve();
    await flush();
  });

  it('does not revoke credentials if the session changes during preflight', async () => {
    const pending = deferred<{ enabled: boolean }>();
    const onToast = vi.fn();
    const { container } = renderApp({ onToast });
    await flush();
    mockWorkspaceActions.getSubscriptionConfig.mockReturnValueOnce(
      pending.promise,
    );
    await clickSubmit(container);
    testState.ownerVersion += 1;
    pending.resolve({ enabled: true });
    await flush();
    expect(mockWorkspaceActions.signOutSubscription).not.toHaveBeenCalled();
    expect(onToast).not.toHaveBeenCalled();
  });

  it('does not sign out if a response starts during preflight', async () => {
    const pending = deferred<{ enabled: boolean }>();
    const { container, rerender } = renderApp();
    await flush();
    mockWorkspaceActions.getSubscriptionConfig.mockReturnValueOnce(
      pending.promise,
    );
    await clickSubmit(container);
    testState.sessionHasActivePrompt = true;
    rerender({});
    pending.resolve({ enabled: true });
    await flush();
    expect(mockWorkspaceActions.signOutSubscription).not.toHaveBeenCalled();
  });

  it('does not update the new session when an earlier logout completes', async () => {
    const pending = deferred<void>();
    mockWorkspaceActions.signOutSubscription.mockReturnValue(pending.promise);
    const onToast = vi.fn();
    const { container } = renderApp({ onToast });
    await flush();
    await clickSubmit(container);
    expect(mockWorkspaceActions.signOutSubscription).toHaveBeenCalledOnce();
    testState.ownerVersion += 1;
    pending.resolve();
    await flush();
    expect(onToast).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="dialog-shell"]')).toBeNull();
  });

  it.each([
    {
      stage: 'cleanup',
      severity: 'error',
      message: 'Could not sign out of Qwen. Please try again.',
    },
    {
      stage: 'revoke',
      severity: 'warning',
      message:
        'You are signed out locally, but the remote session could not be revoked.',
    },
  ])(
    'handles a $stage failure without misreporting account state',
    async ({ stage, severity, message }) => {
      mockWorkspaceActions.signOutSubscription.mockRejectedValue({
        body: { errorStage: stage },
      });
      const onToast = vi.fn();
      const { container } = renderApp({ onToast });
      await flush();
      await clickSubmit(container);
      await flush();
      expect(onToast).toHaveBeenCalledWith(
        severity,
        expect.stringContaining(message),
      );
      expect(
        container.querySelector('[data-testid="dialog-shell"]'),
      ).toBeNull();
      expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
    },
  );

  it('preserves project commands that shadow logout', async () => {
    mockConnection.commands = [
      { name: 'logout', description: 'Project logout', source: 'project' },
    ];
    const { container } = renderApp();
    await flush();
    await clickSubmit(container);
    await flush();
    expect(mockWorkspaceActions.signOutSubscription).not.toHaveBeenCalled();
    expect(mockSessionActions.sendPrompt).toHaveBeenCalled();
  });
});

describe('App touch navigation focus', () => {
  beforeEach(() => {
    const matchMedia = window.matchMedia;
    vi.spyOn(window, 'matchMedia').mockImplementation((query) => ({
      ...matchMedia(query),
      matches: query === TOUCH_COMPOSER_QUERY || matchMedia(query).matches,
    }));
  });

  function expectChatFocus(container: HTMLElement) {
    expect(editorFocus).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(
      container.querySelector('[data-testid="chat-pane-container"]'),
    );
  }

  it('does not auto-focus the composer on new-session navigation on touch devices', async () => {
    const { container } = renderApp();
    await flush();
    editorFocus.mockClear();
    act(() =>
      container
        .querySelector<HTMLButtonElement>('[data-testid="new-session"]')!
        .click(),
    );
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    expectChatFocus(container);
  });

  it('still focuses the composer on new-session navigation on fine pointers', async () => {
    vi.spyOn(window, 'matchMedia').mockImplementation(
      (query) =>
        ({
          matches: false,
          media: query,
          onchange: null,
          addListener: vi.fn(),
          removeListener: vi.fn(),
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
          dispatchEvent: vi.fn(),
        }) as unknown as MediaQueryList,
    );
    const { container } = renderApp();
    await flush();
    editorFocus.mockClear();
    act(() =>
      container
        .querySelector<HTMLButtonElement>('[data-testid="new-session"]')!
        .click(),
    );
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(editorFocus).toHaveBeenCalledOnce();
  });

  it('focuses the chat only after an existing session finishes loading', async () => {
    const { container, rerender } = renderApp();
    await flush();
    editorFocus.mockClear();
    act(() =>
      container
        .querySelector<HTMLButtonElement>('[data-testid="load-session"]')!
        .click(),
    );
    mockConnection.sessionId = 'session-2';
    mockConnection.loadingTranscript = true;
    rerender();
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(editorFocus).not.toHaveBeenCalled();
    expect(document.activeElement).not.toBe(
      container.querySelector('[data-testid="chat-pane-container"]'),
    );

    mockConnection.loadingTranscript = false;
    rerender();
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    expectChatFocus(container);
  });

  it.each(['before replay', 'after replay'])(
    'preserves panel focus when Settings opens %s during a session switch',
    async (timing) => {
      const { container, rerender } = renderApp();
      await flush();
      editorFocus.mockClear();
      act(() =>
        container
          .querySelector<HTMLButtonElement>('[data-testid="load-session"]')!
          .click(),
      );
      mockConnection.sessionId = 'session-2';
      mockConnection.loadingTranscript = true;
      rerender();
      await flush();

      if (timing === 'after replay') {
        mockConnection.loadingTranscript = false;
        rerender();
      }
      act(() =>
        container
          .querySelector<HTMLButtonElement>(
            '[data-testid="open-sidebar-settings"]',
          )!
          .click(),
      );
      const back = container.querySelector('[data-testid="panel-back"]');
      expect(back).not.toBeNull();
      expect(document.activeElement).toBe(back);

      if (timing === 'before replay') {
        mockConnection.loadingTranscript = false;
        rerender();
      }
      await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
      expect(document.activeElement).toBe(back);
      expect(editorFocus).not.toHaveBeenCalled();
    },
  );

  it('returns focus to the chat when a panel closes', async () => {
    const { container } = renderApp();
    await flush();
    testState.prompt = '/settings';
    await clickSubmit(container);
    await flush();
    const back = container.querySelector<HTMLButtonElement>(
      '[data-testid="panel-back"]',
    )!;
    expect(document.activeElement).toBe(back);
    editorFocus.mockClear();
    act(() => back.click());
    expect(container.querySelector('[data-testid="inline-panel"]')).toBeNull();
    expectChatFocus(container);
  });

  it('waits for an approval to resolve before returning focus to the chat', async () => {
    const { container, rerender } = renderApp();
    await flush();
    testState.prompt = '/settings';
    await clickSubmit(container);
    await flush();
    editorFocus.mockClear();
    testState.blocks = [makePendingPermissionBlock()];
    rerender();
    await flush();
    expect(container.querySelector('[data-testid="inline-panel"]')).toBeNull();
    expect(editorFocus).not.toHaveBeenCalled();
    expect(document.activeElement).not.toBe(
      container.querySelector('[data-testid="chat-pane-container"]'),
    );

    testState.blocks = [];
    rerender();
    await flush();
    expectChatFocus(container);
  });

  it('returns focus to the chat when leaving the cockpit', async () => {
    testState.settings = [sessionWorkflowSetting()];
    window.history.replaceState(null, '', '/?view=cockpit');
    const { container } = renderApp({ header: { items: [] } });
    await flush();
    const back = container.querySelector<HTMLButtonElement>(
      '[data-testid="cockpit-empty"] button',
    )!;
    expect(back).not.toBeNull();
    editorFocus.mockClear();
    act(() => back.click());
    await flush();
    expect(container.querySelector('[data-testid="cockpit-page"]')).toBeNull();
    expectChatFocus(container);
  });

  it('returns focus to the chat when a split folds on screen shrink', async () => {
    let large = true;
    let onChange: ((event: { matches: boolean }) => void) | undefined;
    vi.spyOn(window, 'matchMedia').mockImplementation(
      (query) =>
        ({
          get matches() {
            return (
              query === TOUCH_COMPOSER_QUERY ||
              (query.includes('min-width') && large)
            );
          },
          media: query,
          addEventListener: (
            _type: string,
            listener: (event: { matches: boolean }) => void,
          ) => {
            if (query.includes('1024')) onChange = listener;
          },
          removeEventListener: vi.fn(),
        }) as MediaQueryList,
    );
    const { container } = renderApp();
    await flush();
    act(() =>
      container
        .querySelector<HTMLButtonElement>('[data-testid="open-split-view"]')!
        .click(),
    );
    expect(
      container.querySelector('[data-testid="split-view-page"]'),
    ).not.toBeNull();
    editorFocus.mockClear();
    act(() => {
      large = false;
      onChange?.({ matches: false });
    });
    expect(
      container.querySelector('[data-testid="split-view-page"]'),
    ).toBeNull();
    expectChatFocus(container);
  });
});

describe('App live transcript boundary', () => {
  it('renders and copies the projected live tail over the structural baseline', async () => {
    const writeText = vi
      .spyOn(navigator.clipboard, 'writeText')
      .mockResolvedValue();
    testState.prompt = '/copy';
    testState.blocks = [{ id: 'assistant', text: 'a' }];
    testState.liveBlocks = [
      { id: 'assistant', text: 'ab' },
      { id: 'tool', kind: 'tool' },
    ];
    testState.messages = [{ id: 'assistant', role: 'assistant', content: 'a' }];
    testState.streamingTailMessages = [
      { id: 'assistant', role: 'assistant', content: 'ab' },
    ];

    renderApp();
    await flush();

    expect(testState.latestMessageListProps?.messages).toMatchObject([
      { id: 'assistant', role: 'assistant', content: 'ab' },
    ]);
    expect(testState.latestMessageListProps?.transcriptBlockCount).toBe(2);
    expect(testState.latestMessageListProps?.sessionViewportComponent).toBe(
      DaemonTranscriptViewport,
    );
    expect(testState.snapshotCallOptions).not.toContainEqual({
      structuralOnly: true,
    });
    expect(testState.snapshotCallOptions).toContainEqual(undefined);

    await clickSubmit(document.body);
    await vi.waitFor(() => expect(writeText).toHaveBeenCalledWith('ab'));
  });
});

describe('App global shortcuts', () => {
  it('keeps Ctrl+O suppressed after the compact toggle retirement', async () => {
    renderApp();

    const event = new KeyboardEvent('keydown', {
      bubbles: true,
      cancelable: true,
      ctrlKey: true,
      key: 'o',
    });
    await act(async () => {
      window.dispatchEvent(event);
      await Promise.resolve();
    });

    // The toggle is gone, but the key must stay inert: without the global
    // preventDefault the browser's Open File dialog fires on Ctrl+O.
    expect(event.defaultPrevented).toBe(true);
    expect(settingsSetValue).not.toHaveBeenCalledWith(
      'workspace',
      'ui.compactMode',
      expect.anything(),
    );
  });

  it.each(['o', 'b'])('leaves Ctrl+%s to xterm', async (key) => {
    const { container } = renderApp();
    const host = document.createElement('div');
    const shadow = host.attachShadow({ mode: 'open' });
    document.body.append(host);
    const terminal = document.createElement('div');
    terminal.dataset['webTerminal'] = '';
    const input = document.createElement('textarea');
    terminal.append(input);
    shadow.append(terminal);
    const event = new KeyboardEvent('keydown', {
      bubbles: true,
      cancelable: true,
      composed: true,
      ctrlKey: true,
      key,
    });
    const sidebar = container.querySelector('[data-testid="sidebar"]');
    const collapsed = sidebar?.getAttribute('data-collapsed');

    await act(async () => {
      input.dispatchEvent(event);
      await Promise.resolve();
    });

    expect(event.defaultPrevented).toBe(false);
    expect(sidebar?.getAttribute('data-collapsed')).toBe(collapsed);
    host.remove();
  });
});

describe('App plan todos', () => {
  it('gates the exit-plan workflow on the experimental setting', async () => {
    const approvedEntries = [
      {
        content: 'Prepare',
        status: 'completed',
        _meta: { qwenTodo: { id: 'prepare' } },
      },
      {
        content: 'Ship',
        status: 'pending',
        _meta: { qwenTodo: { id: 'ship', blockedBy: ['prepare'] } },
      },
    ];
    testState.messages = [
      {
        id: 'approved-plan',
        role: 'tool_group',
        tools: [
          {
            callId: 'todo-approved',
            toolName: 'todo_write',
            status: 'completed',
            rawOutput: {
              entries: approvedEntries,
              plan: { id: 'plan-1' },
            },
          },
        ],
      },
      { id: 'revision', role: 'user', content: 'Revise the wording' },
      {
        id: 'newer-plan',
        role: 'tool_group',
        tools: [
          {
            callId: 'todo-newer',
            toolName: 'todo_write',
            status: 'completed',
            rawOutput: {
              entries: [
                ...approvedEntries.map((entry) => ({
                  ...entry,
                  status: 'completed',
                })),
                {
                  content: 'Deploy',
                  status: 'pending',
                  _meta: { qwenTodo: { id: 'deploy' } },
                },
              ],
              plan: { id: 'plan-1' },
            },
          },
        ],
      },
    ];
    testState.blocks = [
      makePendingPermissionBlock({
        toolName: 'exit_plan_mode',
        kind: 'switch_mode',
        todoPlan: { planId: 'plan-1', sourceCallId: 'todo-approved' },
      }),
    ];

    const { rerender } = renderApp();
    await flush();

    expect(testState.latestToolApprovalPlanTodos).toEqual([]);

    testState.settings = [sessionWorkflowSetting()];
    rerender();
    await flush();

    expect(
      testState.latestToolApprovalPlanTodos.map((todo) => todo.id),
    ).toEqual(['prepare', 'ship']);
  });

  it('refreshes dependencies when only blockedBy changes', async () => {
    testState.settings = [sessionWorkflowSetting()];
    testState.messages = [
      {
        id: 'plan',
        role: 'plan',
        todos: [
          { id: 'prepare', content: 'Prepare', status: 'completed' },
          {
            id: 'ship',
            content: 'Ship',
            status: 'pending',
            blockedBy: ['prepare'],
          },
        ],
      },
    ];
    const { rerender } = renderApp();
    await flush();

    expect(testState.latestTodoPanelTodos[1]?.blockedBy).toEqual(['prepare']);

    testState.messages = [
      {
        id: 'plan',
        role: 'plan',
        todos: [
          { id: 'prepare', content: 'Prepare', status: 'completed' },
          {
            id: 'ship',
            content: 'Ship',
            status: 'pending',
            blockedBy: [],
          },
        ],
      },
    ];
    rerender();
    await flush();

    expect(testState.latestTodoPanelTodos[1]?.blockedBy).toEqual([]);
  });

  it('keeps ordinary Todos on the task details surface', async () => {
    testState.settings = [sessionWorkflowSetting()];
    testState.messages = [
      {
        id: 'completed-workflow',
        role: 'tool_group',
        tools: [
          {
            callId: 'workflow-todos',
            toolName: 'todo_write',
            status: 'completed',
            args: {
              todos: [
                { id: 'old-work', content: 'Old work', status: 'completed' },
              ],
            },
            rawOutput: {
              sessionWorkflow: true,
              plan: { id: 'old-plan' },
            },
          },
        ],
      },
      {
        id: 'plan',
        role: 'plan',
        todos: [{ id: 'work', content: 'Work', status: 'in_progress' }],
      },
      {
        id: 'agents',
        role: 'tool_group',
        tools: [
          {
            callId: 'agent-call',
            toolName: 'Agent',
            status: 'in_progress',
            args: { todo_id: 'work' },
          },
        ],
      },
    ];
    const { container } = renderApp();
    await flush();

    await act(async () => {
      testState.latestTodoPanelOnOpen?.();
      await Promise.resolve();
    });

    expect(container.querySelector('[data-testid="cockpit-page"]')).toBeNull();
    expect(
      container
        .querySelector('[data-testid="dialog-shell"]')
        ?.getAttribute('data-dialog-title'),
    ).toBe('Plan & tasks');
  });

  it('keeps the tasks dialog plain when Session Workflow is off', async () => {
    testState.messages = [
      {
        id: 'plan',
        role: 'plan',
        todos: [{ id: 'work', content: 'Work', status: 'in_progress' }],
      },
      {
        id: 'agents',
        role: 'tool_group',
        tools: [
          {
            callId: 'agent-call',
            toolName: 'Agent',
            status: 'in_progress',
            args: { todo_id: 'work' },
          },
        ],
      },
    ];
    const { container } = renderApp();
    await flush();

    await act(async () => {
      testState.latestTaskChipsOnSelectTask?.(unlinkedWorkflowTask, true);
      await Promise.resolve();
    });

    expect(testState.latestTasksStatusProps?.planTodos).toEqual([]);
    expect(testState.latestTasksStatusProps?.agentTools).toEqual([]);
    expect(
      container
        .querySelector('[data-testid="dialog-shell"]')
        ?.getAttribute('data-dialog-title'),
    ).toBe('Background tasks');
  });

  it('routes the Todo panel entry through Workflow when enabled', async () => {
    testState.messages = [
      {
        id: 'plan',
        role: 'tool_group',
        tools: [
          {
            callId: 'todo-workflow',
            toolName: 'todo_write',
            status: 'completed',
            args: {
              todos: [
                {
                  id: 'prepare',
                  content: 'Prepare',
                  status: 'completed',
                },
                {
                  id: 'work',
                  content: 'Work',
                  status: 'in_progress',
                  blockedBy: ['prepare'],
                },
              ],
            },
            rawOutput: {
              sessionWorkflow: true,
              plan: { id: 'plan-1' },
            },
          },
        ],
      },
    ];
    const { container, rerender } = renderApp();
    await flush();

    expect(testState.latestTodoPanelTodos.map((todo) => todo.id)).toEqual([
      'prepare',
      'work',
    ]);
    expect(testState.latestTodoPanelOnOpen).toBeNull();

    testState.settings = [sessionWorkflowSetting()];
    rerender();
    await flush();

    expect(testState.latestTodoPanelTodos.map((todo) => todo.id)).toEqual([
      'prepare',
      'work',
    ]);
    expect(testState.latestTodoPanelOnOpen).not.toBeNull();

    await act(async () => {
      testState.latestTodoPanelOnOpen?.();
      await Promise.resolve();
    });
    expect(container.querySelector('[data-testid="cockpit-page"]')).toBeNull();
    expect(
      container.querySelector('[data-testid="workflow-inspector"]'),
    ).not.toBeNull();
  });
});

describe('App session workflow', () => {
  it('keeps a direct cockpit route and normal approval fail-closed when disabled', async () => {
    testState.blocks = [makePendingPermissionBlock()];
    window.history.replaceState(null, '', '/?view=cockpit');

    const { container } = renderApp();
    await flush();

    expect(container.querySelector('[data-testid="cockpit-page"]')).toBeNull();
    expect(
      container.querySelector('[data-testid="approval-overlay"]'),
    ).not.toBeNull();
    expect(new URLSearchParams(window.location.search).has('view')).toBe(false);

    window.history.pushState(null, '', '/?view=cockpit');
    act(() => window.dispatchEvent(new PopStateEvent('popstate')));
    expect(container.querySelector('[data-testid="cockpit-page"]')).toBeNull();
    expect(
      container.querySelector('[data-testid="approval-overlay"]'),
    ).not.toBeNull();
  });

  it('keeps an arriving approval in Chat without a cockpit history loop', async () => {
    testState.settings = [sessionWorkflowSetting()];
    testState.messages = [
      {
        id: 'plan',
        role: 'tool_group',
        tools: [
          {
            callId: 'todo-workflow',
            toolName: 'todo_write',
            status: 'completed',
            args: {
              todos: [{ id: 'work', content: 'Work', status: 'in_progress' }],
            },
            rawOutput: {
              sessionWorkflow: true,
              plan: { id: 'plan-1' },
            },
          },
        ],
      },
    ];
    const { container, rerender } = renderApp();
    await flush();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="open-workflow"]')
        ?.click();
      await Promise.resolve();
    });
    expect(
      container.querySelector('[data-testid="workflow-inspector"]'),
    ).not.toBeNull();
    expect(new URLSearchParams(window.location.search).has('view')).toBe(false);

    const replaceState = vi.spyOn(window.history, 'replaceState');
    testState.blocks = [makePendingPermissionBlock()];
    rerender();
    await flush();

    expect(container.querySelector('[data-testid="cockpit-page"]')).toBeNull();
    expect(
      container.querySelector('[data-testid="workflow-inspector"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="approval-overlay"]'),
    ).not.toBeNull();
    expect(new URLSearchParams(window.location.search).has('view')).toBe(false);
    expect(replaceState).not.toHaveBeenCalled();

    window.history.pushState(null, '', '/?view=cockpit');
    act(() => window.dispatchEvent(new PopStateEvent('popstate')));
    await flush();
    expect(container.querySelector('[data-testid="cockpit-page"]')).toBeNull();
    expect(new URLSearchParams(window.location.search).has('view')).toBe(false);
    expect(replaceState).toHaveBeenCalledOnce();

    act(() => testState.latestTodoPanelOnOpen?.());
    expect(container.querySelector('[data-testid="cockpit-page"]')).toBeNull();
  });

  it('leaves panel fullscreen before expanding the Workflow graph', async () => {
    testState.settings = [sessionWorkflowSetting()];
    testState.messages = [
      {
        id: 'plan',
        role: 'tool_group',
        tools: [
          {
            callId: 'todo-workflow',
            toolName: 'todo_write',
            status: 'completed',
            args: {
              todos: [{ id: 'work', content: 'Work', status: 'in_progress' }],
            },
            rawOutput: {
              sessionWorkflow: true,
              plan: { id: 'plan-1' },
            },
          },
        ],
      },
    ];
    const { container } = renderApp();
    await flush();

    act(() => testState.latestTodoPanelOnOpen?.());
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Fullscreen"]')
        ?.click();
      await Promise.resolve();
    });
    expect(
      document.querySelector('[class*="artifactPanelFullscreen"]'),
    ).not.toBeNull();

    act(() => {
      Array.from(document.querySelectorAll('button'))
        .find((button) =>
          button.textContent?.includes('Expand dependency graph'),
        )
        ?.click();
    });

    expect(
      container.querySelector('[data-testid="cockpit-page"]'),
    ).not.toBeNull();
    expect(
      document.querySelector('[class*="artifactPanelFullscreen"]'),
    ).toBeNull();
  });

  it('keeps a Chat return path when the host hides the Chat header', async () => {
    testState.settings = [sessionWorkflowSetting()];
    testState.messages = [
      {
        id: 'plan',
        role: 'tool_group',
        tools: [
          {
            callId: 'todo-workflow',
            toolName: 'todo_write',
            status: 'completed',
            args: {
              todos: [{ id: 'work', content: 'Work', status: 'in_progress' }],
            },
            rawOutput: {
              sessionWorkflow: true,
              plan: { id: 'plan-1' },
            },
          },
        ],
      },
    ];
    const { container } = renderApp({ header: { items: [] } });
    await flush();
    editorFocus.mockClear();

    act(() => testState.latestTodoPanelOnOpen?.());
    expect(
      container.querySelector('[data-testid="workflow-inspector"]'),
    ).not.toBeNull();
    act(() => {
      Array.from(container.querySelectorAll('button'))
        .find((button) =>
          button.textContent?.includes('Expand dependency graph'),
        )
        ?.click();
    });
    expect(
      container.querySelector('[data-testid="cockpit-page"]'),
    ).not.toBeNull();
    const backToChat = container.querySelector<HTMLButtonElement>(
      '[data-testid="workflow-back-to-chat"]',
    );
    expect(document.activeElement).toBe(backToChat);

    act(() => {
      backToChat?.click();
    });
    await flush();
    expect(container.querySelector('[data-testid="cockpit-page"]')).toBeNull();
    expect(new URLSearchParams(window.location.search).has('view')).toBe(false);
    expect(editorFocus).toHaveBeenCalled();
  });

  it('does not enter cockpit while settings are loading or after an error', async () => {
    testState.settingsLoading = true;
    window.history.replaceState(null, '', '/?view=cockpit');

    const { container, rerender } = renderApp();
    await flush();
    expect(container.querySelector('[data-testid="cockpit-page"]')).toBeNull();

    testState.settingsLoading = false;
    testState.settingsError = new Error('settings unavailable');
    rerender();
    await flush();

    expect(container.querySelector('[data-testid="cockpit-page"]')).toBeNull();
    expect(new URLSearchParams(window.location.search).has('view')).toBe(false);
  });

  it('keeps an established cockpit through a background settings revalidation', async () => {
    testState.settings = [sessionWorkflowSetting()];
    window.history.replaceState(null, '', '/?view=cockpit');

    const { container, rerender } = renderApp();
    await flush();
    expect(
      container.querySelector('[data-testid="cockpit-page"]'),
    ).not.toBeNull();

    // Any client of this workspace saving any setting bumps settingsVersion,
    // which reloads the resource: loading flips true while the last-known-good
    // status is retained. That must not evict the view or drop the deep link.
    testState.settingsReloading = true;
    rerender();
    await flush();

    expect(
      container.querySelector('[data-testid="cockpit-page"]'),
    ).not.toBeNull();
    expect(new URLSearchParams(window.location.search).get('view')).toBe(
      'cockpit',
    );

    testState.settingsReloading = false;
    rerender();
    await flush();

    expect(
      container.querySelector('[data-testid="cockpit-page"]'),
    ).not.toBeNull();
  });

  it('evicts an established cockpit when revalidation resolves disabled', async () => {
    testState.settings = [sessionWorkflowSetting()];
    window.history.replaceState(null, '', '/?view=cockpit');

    const { container, rerender } = renderApp();
    await flush();
    expect(
      container.querySelector('[data-testid="cockpit-page"]'),
    ).not.toBeNull();

    // The retaining walk above keeps the last-known-good flag through a
    // background reload; this is the reset walk: the reload RESOLVES with
    // the gate disabled (file edit, dotfile sync) while the cockpit is
    // open. The Chat/Workflow toggle hides when disabled, so nothing can
    // lead back in — the eviction must be automatic: unmount the view,
    // strip the deep link, and restore composer focus.
    editorFocus.mockClear();
    testState.settings = [];
    rerender();
    await flush();

    expect(container.querySelector('[data-testid="cockpit-page"]')).toBeNull();
    expect(new URLSearchParams(window.location.search).has('view')).toBe(false);
    expect(editorFocus).toHaveBeenCalled();
  });

  it('strips the cockpit deep link when a controlled host takes over the view', async () => {
    testState.settings = [sessionWorkflowSetting()];
    window.history.replaceState(null, '', '/?view=cockpit');

    const { container, rerender } = renderApp({
      sidebar: false,
      splitSessionIds: [],
    });
    await flush();
    expect(
      container.querySelector('[data-testid="cockpit-page"]'),
    ).not.toBeNull();

    // A controlled host taking over the view is a cockpit departure: the deep
    // link must be stripped the way every interactive departure does.
    rerender({ sidebar: false, splitSessionIds: ['s1'] });
    await flush();
    expect(
      container.querySelector('[data-testid="split-view-page"]'),
    ).not.toBeNull();
    expect(new URLSearchParams(window.location.search).has('view')).toBe(false);

    // When the host clears the split the app lands on chat — and stays
    // there, instead of the stale deep link snapping back to the Workflow view.
    rerender({ sidebar: false, splitSessionIds: [] });
    await flush();
    expect(
      container.querySelector('[data-testid="split-view-page"]'),
    ).toBeNull();
    expect(container.querySelector('[data-testid="cockpit-page"]')).toBeNull();
    expect(new URLSearchParams(window.location.search).has('view')).toBe(false);
  });

  it('strips a stale cockpit deep link when a controlled host takes over from chat', async () => {
    // While settings load the gate is unresolved, so the deep link cannot
    // enter the cockpit and the app stays on chat — the stale link survives.
    // The takeover must strip it anyway: if the single commit that resolves
    // the gate enabled also hands the view to the host, the later-declared
    // reopen effect would read the stale link in that same commit and
    // out-vote the host's split — the cockpit wins and the split never
    // renders.
    testState.settingsLoading = true;
    window.history.replaceState(null, '', '/?view=cockpit');

    const { container, rerender } = renderApp({
      sidebar: false,
      splitSessionIds: [],
    });
    await flush();
    expect(container.querySelector('[data-testid="cockpit-page"]')).toBeNull();
    expect(
      container.querySelector('[data-testid="split-view-page"]'),
    ).toBeNull();
    // Precondition: the stale link survives while the gate is unresolved.
    expect(new URLSearchParams(window.location.search).get('view')).toBe(
      'cockpit',
    );

    // One commit resolves the gate enabled AND hands the view to the host.
    testState.settingsLoading = false;
    testState.settings = [sessionWorkflowSetting()];
    rerender({ sidebar: false, splitSessionIds: ['s1'] });
    await flush();

    expect(
      container.querySelector('[data-testid="split-view-page"]'),
    ).not.toBeNull();
    expect(container.querySelector('[data-testid="cockpit-page"]')).toBeNull();
    expect(new URLSearchParams(window.location.search).has('view')).toBe(false);
  });

  it('keeps the revision-bound plan approval in Chat', async () => {
    const approvedEntries = [
      {
        content: 'Prepare',
        status: 'completed',
        _meta: { qwenTodo: { id: 'prepare' } },
      },
      {
        content: 'Ship',
        status: 'pending',
        _meta: { qwenTodo: { id: 'ship', blockedBy: ['prepare'] } },
      },
    ];
    testState.messages = [
      {
        id: 'approved-plan',
        role: 'tool_group',
        tools: [
          {
            callId: 'todo-approved',
            toolName: 'todo_write',
            status: 'completed',
            rawOutput: {
              sessionWorkflow: true,
              entries: approvedEntries,
              plan: { id: 'plan-1' },
            },
          },
        ],
      },
      { id: 'revision', role: 'user', content: 'Revise the wording' },
      {
        id: 'newer-plan',
        role: 'tool_group',
        tools: [
          {
            callId: 'todo-newer',
            toolName: 'todo_write',
            status: 'completed',
            rawOutput: {
              sessionWorkflow: true,
              entries: [
                ...approvedEntries.map((entry) => ({
                  ...entry,
                  status: 'completed',
                })),
                {
                  content: 'Deploy',
                  status: 'pending',
                  _meta: { qwenTodo: { id: 'deploy' } },
                },
              ],
              plan: { id: 'plan-1' },
            },
          },
        ],
      },
    ];
    testState.blocks = [
      makePendingPermissionBlock({
        toolName: 'exit_plan_mode',
        kind: 'switch_mode',
        todoPlan: { planId: 'plan-1', sourceCallId: 'todo-approved' },
      }),
    ];

    const { container, rerender } = renderApp();
    await flush();

    expect(testState.latestToolApprovalPlanTodos).toEqual([]);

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
    });

    testState.settings = [sessionWorkflowSetting()];
    rerender();
    await flush();

    expect(
      container.querySelector('[data-testid="split-view-page"]'),
    ).not.toBeNull();
    await act(async () => {
      container
        .querySelector('[data-testid="split-approval-notice"] button')
        ?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });

    expect(
      container.querySelector('[data-testid="approval-overlay"]'),
    ).not.toBeNull();
    expect(
      testState.latestToolApprovalPlanTodos.map((todo) => todo.id),
    ).toEqual(['prepare', 'ship']);
    expect(new URLSearchParams(window.location.search).has('view')).toBe(false);

    testState.blocks = [
      makePendingPermissionBlock({
        resolved: true,
        toolName: 'exit_plan_mode',
        kind: 'switch_mode',
        todoPlan: { planId: 'plan-1', sourceCallId: 'todo-approved' },
      }),
    ];
    rerender();
    await flush();
    expect(container.querySelector('[data-testid="cockpit-page"]')).toBeNull();
    expect(
      container.querySelector('[data-testid="open-workflow"]'),
    ).not.toBeNull();
  });

  it('opens the inspector first and expands into a synchronized graph', async () => {
    testState.settings = [sessionWorkflowSetting()];
    testState.messages = [
      {
        id: 'plan',
        role: 'tool_group',
        tools: [
          {
            callId: 'todo-start',
            toolName: 'todo_write',
            status: 'completed',
            args: {
              todos: [
                {
                  id: 'prepare',
                  content: 'Prepare',
                  status: 'completed',
                },
                {
                  id: 'work',
                  content: 'Work',
                  status: 'in_progress',
                  blockedBy: ['prepare'],
                },
              ],
            },
            rawOutput: {
              sessionWorkflow: true,
              plan: { id: 'plan-1' },
            },
          },
        ],
      },
      {
        id: 'agents',
        role: 'tool_group',
        tools: [
          {
            callId: 'agent-call',
            toolName: 'Agent',
            title: 'Worker agent',
            status: 'in_progress',
            args: { todo_id: 'work', description: 'Inspect repository' },
          },
        ],
      },
    ];
    const { container } = renderApp();
    await flush();

    expect(testState.latestTodoPanelOnOpen).not.toBeNull();
    expect(
      container.querySelector('[data-testid="open-workflow"]'),
    ).not.toBeNull();

    await act(async () => {
      testState.latestTodoPanelOnOpen?.();
      await Promise.resolve();
    });

    expect(container.querySelector('[data-testid="cockpit-page"]')).toBeNull();
    expect(
      container.querySelector('[data-testid="workflow-inspector"]')
        ?.textContent,
    ).toContain('Worker agent');
    expect(container.querySelector('[data-plan-node-id="work"]')).toBeNull();
    expect(
      container.querySelector('[data-testid="chat-context-header"]'),
    ).not.toBeNull();
    expect(new URLSearchParams(window.location.search).has('view')).toBe(false);

    await act(async () => {
      Array.from(container.querySelectorAll('button'))
        .find((button) =>
          button.textContent?.includes('Expand dependency graph'),
        )
        ?.click();
      await Promise.resolve();
    });
    expect(
      container.querySelector('[data-testid="cockpit-page"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-plan-node-id="work"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="workflow-canvas-detail"]'),
    ).not.toBeNull();
    expect(new URLSearchParams(window.location.search).get('view')).toBe(
      'cockpit',
    );

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-plan-node-id="prepare"]')
        ?.click();
      await Promise.resolve();
    });
    expect(
      container.querySelector('[data-testid="workflow-canvas-detail"]')
        ?.textContent,
    ).toContain('Prepare');

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="workflow-back-to-chat"]',
        )
        ?.click();
      await Promise.resolve();
    });
    expect(new URLSearchParams(window.location.search).has('view')).toBe(false);
    expect(container.querySelector('[data-testid="cockpit-page"]')).toBeNull();
  });

  it('keeps the floating inspector drawer when expand is gated by a pending approval', async () => {
    // openCockpit() silently aborts while an approval overlay is active;
    // expandWorkflowGraph must not run its drawer-closing side effect
    // without the action, or the interactive workflow surface disappears
    // with no cockpit to show for it.
    const dockQuery = '(min-width: 1001px)';
    const dockChangeListeners = new Set<
      (event: { matches: boolean }) => void
    >();
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: query === dockQuery ? false : query.includes('min-width'),
        media: query,
        addEventListener: vi.fn((type: string, handler: unknown) => {
          if (type === 'change' && query === dockQuery) {
            dockChangeListeners.add(
              handler as (event: { matches: boolean }) => void,
            );
          }
        }),
        removeEventListener: vi.fn((type: string, handler: unknown) => {
          if (type === 'change' && query === dockQuery) {
            dockChangeListeners.delete(
              handler as (event: { matches: boolean }) => void,
            );
          }
        }),
      })),
    });
    testState.settings = [sessionWorkflowSetting()];
    testState.messages = [
      {
        id: 'plan',
        role: 'tool_group',
        tools: [
          {
            callId: 'todo-workflow',
            toolName: 'todo_write',
            status: 'completed',
            args: {
              todos: [{ id: 'work', content: 'Work', status: 'in_progress' }],
            },
            rawOutput: {
              sessionWorkflow: true,
              plan: { id: 'plan-1' },
            },
          },
        ],
      },
    ];
    const { container, rerender } = renderApp();
    await flush();

    // Open the inspector while the panel floats in a drawer.
    await act(async () => {
      testState.latestTodoPanelOnOpen?.();
      await Promise.resolve();
    });
    await flush();
    const floatingDrawer = () =>
      document.querySelector(
        '[data-web-shell-portal-root] aside[aria-label="Right panel"]',
      );
    expect(floatingDrawer()).not.toBeNull();
    expect(
      document.querySelector('[data-testid="workflow-inspector"]'),
    ).not.toBeNull();

    // A permission request becomes pending; the drawer stays interactive.
    await act(async () => {
      testState.blocks = [makePendingPermissionBlock()];
      rerender();
      await Promise.resolve();
    });
    await flush();
    expect(
      document.querySelector('[data-testid="approval-overlay"]'),
    ).not.toBeNull();
    expect(floatingDrawer()).not.toBeNull();

    // The expand action is gated: the cockpit must not open, and the drawer
    // must not close as a side effect of the aborted action.
    await act(async () => {
      Array.from(document.querySelectorAll('button'))
        .find((button) =>
          button.textContent?.includes('Expand dependency graph'),
        )
        ?.click();
      await Promise.resolve();
    });
    await flush();
    expect(container.querySelector('[data-testid="cockpit-page"]')).toBeNull();
    expect(new URLSearchParams(window.location.search).has('view')).toBe(false);
    expect(floatingDrawer()).not.toBeNull();
    expect(
      document.querySelector('[data-testid="workflow-inspector"]'),
    ).not.toBeNull();
  });

  it('keeps Todo progress non-interactive when Session Workflow is off', async () => {
    testState.messages = [
      {
        id: 'plan',
        role: 'plan',
        todos: [{ id: 'work', content: 'Work', status: 'in_progress' }],
      },
      {
        id: 'agents',
        role: 'tool_group',
        tools: [
          {
            callId: 'agent-call',
            toolName: 'Agent',
            status: 'in_progress',
            args: { todo_id: 'work' },
          },
        ],
      },
    ];
    const { container } = renderApp();
    await flush();

    expect(testState.latestTodoPanelTodos.map((todo) => todo.id)).toEqual([
      'work',
    ]);
    expect(testState.latestTodoPanelOnOpen).toBeNull();
    expect(container.querySelector('[data-testid="dialog-shell"]')).toBeNull();
  });

  it('keeps workflow agent tools mounted behind the tasks dialog', async () => {
    testState.settings = [sessionWorkflowSetting()];
    testState.messages = [
      {
        id: 'plan',
        role: 'tool_group',
        tools: [
          {
            callId: 'todo-workflow',
            toolName: 'todo_write',
            status: 'completed',
            args: {
              todos: [{ id: 'work', content: 'Work', status: 'in_progress' }],
            },
            rawOutput: {
              sessionWorkflow: true,
              plan: { id: 'plan-1' },
            },
          },
        ],
      },
      {
        id: 'agents',
        role: 'tool_group',
        tools: [
          {
            callId: 'agent-call',
            toolName: 'Agent',
            status: 'in_progress',
            args: { todo_id: 'work', description: 'Do the work' },
          },
        ],
      },
    ];
    const { container, rerender } = renderApp();
    await flush();

    act(() => testState.latestTodoPanelOnOpen?.());
    await flush();
    expect(
      container.querySelector('[data-testid="workflow-inspector"]'),
    ).not.toBeNull();
    expect(container.textContent).toContain('Do the work');

    // A follow-up user message empties the floating plan while the tagged
    // session-workflow plan (and the inspector projecting it) stays.
    testState.messages = [
      ...testState.messages,
      { id: 'follow-up', role: 'user', content: 'Keep going' },
    ];
    rerender();
    await flush();

    await act(async () => {
      testState.latestTaskChipsOnSelectTask?.(unlinkedWorkflowTask, true);
      await Promise.resolve();
    });
    await flush();

    expect(
      container.querySelector('[data-testid="dialog-shell"]'),
    ).not.toBeNull();
    // The dialog renders the floating plan, which is empty after the user
    // message, so it shows no agent tools.
    expect(testState.latestTasksStatusProps?.agentTools).toEqual([]);
    // The inspector behind the dialog must stay anchored to the workflow
    // plan and keep its linked subagent (R15-5).
    expect(
      container.querySelector('[data-testid="workflow-inspector"]'),
    ).not.toBeNull();
    expect(container.textContent).toContain('Do the work');
  });
});

describe('App composer ready callback', () => {
  it('notifies once per editor handle when the callback identity changes', async () => {
    const onComposerReady = vi.fn();
    const { rerender } = renderApp({ onComposerReady });
    await flush();
    expect(onComposerReady).toHaveBeenCalledTimes(1);
    expect(onComposerReady.mock.calls[0]?.[0]).toMatchObject({
      ensureSession: expect.any(Function),
    });
    rerender({ onComposerReady: (api) => onComposerReady(api) });
    await flush();
    expect(onComposerReady).toHaveBeenCalledTimes(1);
  });

  it('notifies a callback supplied after the editor is already mounted', async () => {
    const { rerender } = renderApp();
    await flush();
    const onComposerReady = vi.fn();
    rerender({ onComposerReady });
    await flush();
    expect(onComposerReady).toHaveBeenCalledTimes(1);
    expect(onComposerReady.mock.calls[0]?.[0]).toMatchObject({
      ensureSession: expect.any(Function),
    });
  });
});

describe('App composer footer renderer', () => {
  it('passes composer state and keeps the header, composer, and footers ordered', async () => {
    const composerFooterProps: WebShellComposerToolbarRenderInfo[] = [];
    const ComposerFooter = (props: WebShellComposerToolbarRenderInfo) => {
      composerFooterProps.push(props);
      return <div data-testid="composer-footer">composer footer</div>;
    };
    const { container } = renderApp({
      renderComposerHeader: () => (
        <div data-testid="composer-header">composer header</div>
      ),
      renderComposerFooter: ComposerFooter,
      renderFooter: () => <div data-testid="shell-footer">shell footer</div>,
    });
    await flush();

    expect(composerFooterProps.at(-1)).toEqual({
      disabled: false,
      isRunning: false,
      currentMode: 'default',
      currentModel: 'qwen',
      sessionName: 'Session One',
    });

    const composer = container.querySelector('[data-web-shell-composer]');
    const composerHeader = container.querySelector(
      '[data-testid="composer-header"]',
    );
    const composerFooter = container.querySelector(
      '[data-testid="composer-footer"]',
    );
    const shellFooter = container.querySelector('[data-testid="shell-footer"]');

    expect(composer).not.toBeNull();
    expect(composerHeader?.parentElement?.nextElementSibling).toBe(composer);
    expect(composer?.nextElementSibling).toBe(composerFooter);
    expect(composerFooter?.parentElement).toBe(composer?.parentElement);
    expect(composer?.parentElement?.nextElementSibling).toBe(shellFooter);
  });

  it('updates composer footer state and renders it in the empty welcome state', async () => {
    const composerFooterProps: WebShellComposerToolbarRenderInfo[] = [];
    const ComposerFooter = (props: WebShellComposerToolbarRenderInfo) => {
      composerFooterProps.push(props);
      return <div data-testid="composer-footer" />;
    };
    const { container, rerender } = renderApp({
      renderComposerFooter: ComposerFooter,
    });
    await flush();

    testState.streamingState = 'responding';
    mockConnection.currentMode = 'plan';
    mockConnection.currentModel = 'qwen-next';
    mockConnection.displayName = 'Session Two';
    rerender({ renderComposerFooter: ComposerFooter });
    await flush();

    expect(composerFooterProps.at(-1)).toEqual({
      disabled: false,
      isRunning: true,
      currentMode: 'plan',
      currentModel: 'qwen-next',
      sessionName: 'Session Two',
    });

    mockConnection.catchingUp = true;
    rerender({ renderComposerFooter: ComposerFooter });
    await flush();

    // Catch-up no longer disables the composer (only a pending approval or
    // prompt preparation does).
    expect(composerFooterProps.at(-1)).toEqual({
      disabled: false,
      isRunning: true,
      currentMode: 'plan',
      currentModel: 'qwen-next',
      sessionName: 'Session Two',
    });

    mockConnection.catchingUp = false;
    testState.streamingState = 'idle';
    mockConnection.sessionId = undefined;
    mockConnection.displayName = undefined;
    rerender({ renderComposerFooter: ComposerFooter });
    await flush();

    expect(
      container.querySelector('[data-testid="composer-footer"]'),
    ).not.toBeNull();
    expect(composerFooterProps.at(-1)).toEqual({
      disabled: false,
      isRunning: false,
      currentMode: 'plan',
      currentModel: 'qwen-next',
      sessionName: undefined,
    });
  });

  it('does not add composer footer DOM when omitted or when the renderer returns null', async () => {
    const { container, rerender } = renderApp();
    await flush();

    const composer = container.querySelector('[data-web-shell-composer]');
    const composerChildren = Array.from(
      composer?.parentElement?.children ?? [],
    );
    expect(composer?.nextElementSibling).toBeNull();

    rerender({ renderComposerFooter: () => null });
    await flush();

    const nullComposer = container.querySelector('[data-web-shell-composer]');
    const nullComposerChildren = Array.from(
      nullComposer?.parentElement?.children ?? [],
    );
    expect(nullComposer?.nextElementSibling).toBeNull();
    expect(nullComposerChildren).toHaveLength(composerChildren.length);
    expect(
      nullComposerChildren.map((child) =>
        child.getAttribute('data-web-shell-composer'),
      ),
    ).toEqual(
      composerChildren.map((child) =>
        child.getAttribute('data-web-shell-composer'),
      ),
    );
  });
});

describe('App conversation indicator keep-alive (#9487)', () => {
  it('bridges a Live session through its resolved workspace owner', async () => {
    mockConnection.capabilities.features = ['workspace_session_live_state'];
    mockConnection.sessionContext = { kind: 'live' };
    mockConnection.workspaceCwd = undefined;
    mockWorkspace.capabilities = {
      workspaces: [
        {
          id: 'primary',
          cwd: '/tmp/project',
          primary: true,
          trusted: true,
        },
        {
          id: 'live',
          cwd: '/tmp/live',
          primary: false,
          trusted: true,
          kind: 'live',
        },
      ],
    };

    renderApp({ sidebar: false });
    await flush();

    expect(mockUseDaemonSessionActivityBridge).toHaveBeenCalledWith(
      mockWorkspace.client,
      '/tmp/live',
      'session-1',
    );
    expect(mockUseWorkspaceSessionLiveState).toHaveBeenLastCalledWith(
      mockWorkspace.client,
      {
        enabled: true,
        batchEnabled: false,
        pollIntervalMs: undefined,
        workspaceCwds: ['/tmp/live'],
        groupWorkspaceCwds: [],
      },
    );
  });

  it('polls only the connected workspace when the sidebar is disabled (#16355)', async () => {
    mockConnection.capabilities.features = ['workspace_session_live_state'];
    mockWorkspace.capabilities = {
      sessionLiveStatePollIntervalMs: 10_000,
      workspaces: [
        {
          id: 'primary',
          cwd: '/tmp/project',
          primary: true,
          trusted: true,
        },
        {
          id: 'live',
          cwd: '/tmp/live',
          primary: false,
          trusted: true,
          kind: 'live',
        },
      ],
    };

    mockConnection.sessionId = undefined;
    const { rerender } = renderApp({ sidebar: false });
    await flush();

    expect(mockUseWorkspaceSessionLiveState).toHaveBeenLastCalledWith(
      mockWorkspace.client,
      {
        enabled: false,
        batchEnabled: false,
        pollIntervalMs: 10_000,
        workspaceCwds: [],
        groupWorkspaceCwds: [],
      },
    );
    // A cleared session keeps connection.workspaceCwd set; the activity
    // bridge must not run against it, or it would arm an idle full-catalog
    // fetch on the welcome view.
    expect(mockUseDaemonSessionActivityBridge).toHaveBeenLastCalledWith(
      mockWorkspace.client,
      undefined,
      undefined,
    );

    mockConnection.sessionId = 'session-1';
    rerender({ sidebar: false });
    await flush();

    expect(mockUseWorkspaceSessionLiveState).toHaveBeenLastCalledWith(
      mockWorkspace.client,
      {
        enabled: true,
        batchEnabled: false,
        pollIntervalMs: 10_000,
        workspaceCwds: ['/tmp/project'],
        groupWorkspaceCwds: [],
      },
    );
    expect(mockUseDaemonSessionActivityBridge).toHaveBeenLastCalledWith(
      mockWorkspace.client,
      '/tmp/project',
      'session-1',
    );

    mockWorkspace.capabilities = {
      workspaces: [
        {
          id: 'primary',
          cwd: '/tmp/project',
          primary: true,
          trusted: false,
        },
      ],
    };
    rerender({ sidebar: false });
    await flush();

    expect(mockUseWorkspaceSessionLiveState).toHaveBeenLastCalledWith(
      mockWorkspace.client,
      {
        enabled: false,
        batchEnabled: false,
        pollIntervalMs: undefined,
        workspaceCwds: [],
        groupWorkspaceCwds: [],
      },
    );
  });

  it('polls every trusted live workspace of a Live session when the sidebar is disabled (#16355)', async () => {
    mockConnection.capabilities.features = ['workspace_session_live_state'];
    mockConnection.sessionContext = { kind: 'live' };
    mockConnection.workspaceCwd = undefined;
    mockWorkspace.capabilities = {
      workspaces: [
        {
          id: 'primary',
          cwd: '/tmp/project',
          primary: true,
          trusted: true,
        },
        {
          id: 'live-a',
          cwd: '/tmp/live-a',
          primary: false,
          trusted: true,
          kind: 'live',
        },
        {
          id: 'live-b',
          cwd: '/tmp/live-b',
          primary: false,
          trusted: true,
          kind: 'live',
        },
        {
          id: 'live-untrusted',
          cwd: '/tmp/live-untrusted',
          primary: false,
          trusted: false,
          kind: 'live',
        },
      ],
    };

    renderApp({ sidebar: false });
    await flush();

    expect(mockUseWorkspaceSessionLiveState).toHaveBeenLastCalledWith(
      mockWorkspace.client,
      {
        enabled: true,
        batchEnabled: false,
        pollIntervalMs: undefined,
        workspaceCwds: ['/tmp/live-a', '/tmp/live-b'],
        groupWorkspaceCwds: [],
      },
    );
    // Multi-live coverage is poller-only: the #9487 keep-alive bridge keeps
    // its single-owner semantics (no unique owner → no bridge target).
    expect(mockUseDaemonSessionActivityBridge).toHaveBeenLastCalledWith(
      mockWorkspace.client,
      undefined,
      'session-1',
    );
  });

  it('does not poll when a Live session has no trusted live workspace', async () => {
    mockConnection.capabilities.features = ['workspace_session_live_state'];
    mockConnection.sessionContext = { kind: 'live' };
    mockConnection.workspaceCwd = undefined;
    mockWorkspace.capabilities = {
      workspaces: [
        {
          id: 'primary',
          cwd: '/tmp/project',
          primary: true,
          trusted: true,
        },
      ],
    };

    renderApp({ sidebar: false });
    await flush();

    expect(mockUseWorkspaceSessionLiveState).toHaveBeenLastCalledWith(
      mockWorkspace.client,
      expect.objectContaining({ enabled: false, workspaceCwds: [] }),
    );
  });

  it('does not poll a connected workspace whose cwd is relative', async () => {
    mockConnection.capabilities.features = ['workspace_session_live_state'];
    mockConnection.workspaceCwd = 'relative';
    mockWorkspace.capabilities = {
      workspaces: [
        { id: 'relative', cwd: 'relative', primary: true, trusted: true },
      ],
    };

    renderApp({ sidebar: false });
    await flush();

    expect(mockUseWorkspaceSessionLiveState).toHaveBeenLastCalledWith(
      mockWorkspace.client,
      expect.objectContaining({ enabled: false, workspaceCwds: [] }),
    );
  });

  it('polls only the connected owner and trusted split pane workspaces without the sidebar', async () => {
    mockConnection.capabilities.features = ['workspace_session_live_state'];
    mockWorkspace.capabilities = {
      workspaces: [
        { id: 'primary', cwd: '/tmp/project', primary: true, trusted: true },
        { id: 'pane', cwd: '/tmp/pane', primary: false, trusted: true },
        { id: 'idle', cwd: '/tmp/idle', primary: false, trusted: true },
        {
          id: 'untrusted',
          cwd: '/tmp/untrusted',
          primary: false,
          trusted: false,
        },
        { id: 'relative', cwd: 'relative', primary: false, trusted: true },
      ],
    };
    renderApp({ sidebar: false, splitSessionIds: ['s1', 's2'] });
    await flush();

    act(() => {
      testState.latestSplitViewProps!.onPaneWorkspacesChange!([
        '/tmp/project',
        '/tmp/pane',
        '/tmp/untrusted',
        'relative',
      ]);
    });

    expect(mockUseWorkspaceSessionLiveState).toHaveBeenLastCalledWith(
      mockWorkspace.client,
      {
        enabled: true,
        batchEnabled: false,
        pollIntervalMs: undefined,
        workspaceCwds: ['/tmp/project', '/tmp/pane'],
        groupWorkspaceCwds: [],
      },
    );

    act(() => {
      testState.latestSplitViewProps!.onPaneWorkspacesChange!([]);
    });
    expect(mockUseWorkspaceSessionLiveState).toHaveBeenLastCalledWith(
      mockWorkspace.client,
      expect.objectContaining({ workspaceCwds: ['/tmp/project'] }),
    );
  });

  it('adds the session overview displayed set to the sidebarless poll targets (#16355)', async () => {
    mockConnection.capabilities.features = ['workspace_session_live_state'];
    mockWorkspace.capabilities = {
      workspaces: [
        { id: 'primary', cwd: '/tmp/project', primary: true, trusted: true },
        { id: 'other', cwd: '/tmp/other', primary: false, trusted: true },
        { id: 'idle', cwd: '/tmp/idle', primary: false, trusted: true },
      ],
    };
    const { getSessionCatalogStore } = await import(
      './session-catalog/session-catalog-store'
    );
    const store = getSessionCatalogStore(mockWorkspace.client);
    store.dispose();
    // The sidebar owns live state for every displayed workspace.
    const sidebarReleases = [
      store.retainWorkspaceLiveState('/tmp/project'),
      store.retainWorkspaceLiveState('/tmp/other'),
      store.retainWorkspaceLiveState('/tmp/idle'),
    ];
    try {
      const { container, rerender } = renderApp();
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
      // Every displayed workspace is already covered: no duplicate channel.
      expect(mockUseWorkspaceSessionLiveState).toHaveBeenLastCalledWith(
        mockWorkspace.client,
        expect.objectContaining({ enabled: false, workspaceCwds: [] }),
      );

      // The sidebar unmounts, so its retainers go away and the app-level poller
      // takes over the overview's displayed set.
      for (const release of sidebarReleases) release();
      await flush();
      rerender({ sidebar: false });
      await flush();
      act(() => {
        testState.latestSessionOverviewProps?.onLiveStateWorkspaceCwdsChange?.([
          '/tmp/other',
        ]);
      });

      expect(mockUseWorkspaceSessionLiveState).toHaveBeenLastCalledWith(
        mockWorkspace.client,
        {
          enabled: true,
          batchEnabled: false,
          pollIntervalMs: undefined,
          workspaceCwds: ['/tmp/project', '/tmp/other', '/tmp/idle'],
          groupWorkspaceCwds: [],
        },
      );
    } finally {
      for (const release of sidebarReleases) release();
      store.dispose();
    }
  });

  it('declares gap coverage on the overview panel first commit without waiting for its report', async () => {
    const { getSessionCatalogStore } = await import(
      './session-catalog/session-catalog-store'
    );
    const store = getSessionCatalogStore(mockWorkspace.client);
    store.dispose();
    mockConnection.capabilities.features = ['workspace_session_live_state'];
    mockWorkspace.capabilities = {
      workspaces: [
        { id: 'primary', cwd: '/tmp/project', primary: true, trusted: true },
        { id: 'other', cwd: '/tmp/other', primary: false, trusted: true },
        {
          id: 'live',
          cwd: '/tmp/live',
          primary: false,
          trusted: true,
          kind: 'live',
        },
      ],
    };
    // Sidebar covers only /tmp/project; /tmp/other is the overview's gap.
    const releasePrimary = store.retainWorkspaceLiveState('/tmp/project');
    try {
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

      // No manual onLiveStateWorkspaceCwdsChange: these are the props the panel
      // receives on its first commit, which is what decides whether its passive
      // effect arms a discarded `detail=full` request.
      expect(
        testState.latestSessionOverviewProps?.hostLiveStateWorkspaceCwds,
      ).toEqual(['/tmp/other']);
      expect(mockUseWorkspaceSessionLiveState).toHaveBeenLastCalledWith(
        mockWorkspace.client,
        expect.objectContaining({
          enabled: true,
          workspaceCwds: ['/tmp/other'],
        }),
      );
    } finally {
      releasePrimary();
      store.dispose();
    }
  });

  it('fills uncovered overview workspaces while the sidebar is enabled and releases on sidebar handoff', async () => {
    const { getSessionCatalogStore } = await import(
      './session-catalog/session-catalog-store'
    );
    const store = getSessionCatalogStore(mockWorkspace.client);
    store.dispose();
    mockConnection.capabilities.features = ['workspace_session_live_state'];
    mockWorkspace.capabilities = {
      workspaces: [
        { id: 'primary', cwd: '/tmp/project', primary: true, trusted: true },
        { id: 'other', cwd: '/tmp/other', primary: false, trusted: true },
        {
          id: 'live',
          cwd: '/tmp/live',
          primary: false,
          trusted: true,
          kind: 'live',
        },
      ],
    };

    // Sidebar is filtered to /tmp/project, so only /tmp/project is retained.
    const releasePrimary = store.retainWorkspaceLiveState('/tmp/project');
    let releaseOther: (() => void) | undefined;
    try {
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

      act(() => {
        testState.latestSessionOverviewProps?.onLiveStateWorkspaceCwdsChange?.([
          '/tmp/project',
          '/tmp/other',
        ]);
      });

      // App fills only /tmp/other and forwards it as hostLiveStateWorkspaceCwds.
      expect(mockUseWorkspaceSessionLiveState).toHaveBeenLastCalledWith(
        mockWorkspace.client,
        {
          enabled: true,
          batchEnabled: false,
          pollIntervalMs: undefined,
          workspaceCwds: ['/tmp/other'],
          groupWorkspaceCwds: [],
        },
      );
      expect(
        testState.latestSessionOverviewProps?.hostLiveStateWorkspaceCwds,
      ).toEqual(['/tmp/other']);

      // Simulate App's own live-state poller retaining /tmp/other (1 user total):
      // App must remain stable without oscillating.
      const releaseAppOther = store.retainWorkspaceLiveState('/tmp/other');
      await flush();
      expect(mockUseWorkspaceSessionLiveState).toHaveBeenLastCalledWith(
        mockWorkspace.client,
        expect.objectContaining({
          enabled: true,
          workspaceCwds: ['/tmp/other'],
        }),
      );

      // Once the sidebar switches back to "all" and retains /tmp/other (2 users),
      // App releases /tmp/other with zero duplicate steady-state polling.
      act(() => {
        releaseOther = store.retainWorkspaceLiveState('/tmp/other');
      });
      await flush();
      expect(mockUseWorkspaceSessionLiveState).toHaveBeenLastCalledWith(
        mockWorkspace.client,
        expect.objectContaining({
          enabled: false,
          workspaceCwds: [],
        }),
      );
      expect(
        testState.latestSessionOverviewProps?.hostLiveStateWorkspaceCwds,
      ).toBeUndefined();

      releaseAppOther();
    } finally {
      releaseOther?.();
      releasePrimary();
      store.dispose();
    }
  });

  it('forwards batchEnabled when workspace_session_live_state_batch capability and client method exist', async () => {
    mockConnection.capabilities.features = [
      'workspace_session_live_state',
      'workspace_session_live_state_batch',
    ];
    (
      mockWorkspace.client as unknown as {
        getSessionsLiveState?: ReturnType<typeof vi.fn>;
      }
    ).getSessionsLiveState = vi.fn();
    mockWorkspace.capabilities = {
      workspaces: [
        { id: 'primary', cwd: '/tmp/project', primary: true, trusted: true },
        { id: 'pane', cwd: '/tmp/pane', primary: false, trusted: true },
      ],
    };

    try {
      renderApp({ sidebar: false, splitSessionIds: ['s1', 's2'] });
      await flush();

      act(() => {
        testState.latestSplitViewProps!.onPaneWorkspacesChange!([
          '/tmp/project',
          '/tmp/pane',
        ]);
      });

      expect(mockUseWorkspaceSessionLiveState).toHaveBeenLastCalledWith(
        mockWorkspace.client,
        {
          enabled: true,
          batchEnabled: true,
          pollIntervalMs: undefined,
          workspaceCwds: ['/tmp/project', '/tmp/pane'],
          groupWorkspaceCwds: [],
        },
      );
    } finally {
      delete (
        mockWorkspace.client as unknown as {
          getSessionsLiveState?: ReturnType<typeof vi.fn>;
        }
      ).getSessionsLiveState;
    }
  });

  it('keeps batchEnabled false when capability is advertised but client lacks getSessionsLiveState', async () => {
    mockConnection.capabilities.features = [
      'workspace_session_live_state',
      'workspace_session_live_state_batch',
    ];
    delete (
      mockWorkspace.client as unknown as {
        getSessionsLiveState?: ReturnType<typeof vi.fn>;
      }
    ).getSessionsLiveState;
    mockWorkspace.capabilities = {
      workspaces: [
        { id: 'primary', cwd: '/tmp/project', primary: true, trusted: true },
        { id: 'pane', cwd: '/tmp/pane', primary: false, trusted: true },
      ],
    };

    renderApp({ sidebar: false, splitSessionIds: ['s1', 's2'] });
    await flush();

    act(() => {
      testState.latestSplitViewProps!.onPaneWorkspacesChange!([
        '/tmp/project',
        '/tmp/pane',
      ]);
    });

    expect(mockUseWorkspaceSessionLiveState).toHaveBeenLastCalledWith(
      mockWorkspace.client,
      {
        enabled: true,
        batchEnabled: false,
        pollIntervalMs: undefined,
        workspaceCwds: ['/tmp/project', '/tmp/pane'],
        groupWorkspaceCwds: [],
      },
    );
  });

  it('ignores deprecated loadingPhrases prop and legacy enableLoadingPhrases setting', async () => {
    testState.sessionHasActivePrompt = true;
    testState.settings = [
      {
        key: 'ui.accessibility.enableLoadingPhrases',
        type: 'boolean',
        label: 'Enable Loading Phrases (deprecated)',
        category: 'UI',
        requiresRestart: false,
        default: false,
        values: { effective: true },
      },
    ];
    const loadingPhrases = vi.fn(() => ['Custom loading phrase']);
    const { container } = renderApp({ loadingPhrases });
    await flush();
    expect(
      container.querySelector('[data-testid="streaming-status"]'),
    ).not.toBeNull();
    expect(loadingPhrases).not.toHaveBeenCalled();
  });

  it('keeps the indicator mounted and composer running through a silent gap', async () => {
    const composerFooterProps: WebShellComposerToolbarRenderInfo[] = [];
    const ComposerFooter = (props: WebShellComposerToolbarRenderInfo) => {
      composerFooterProps.push(props);
      return <div data-testid="composer-footer" />;
    };
    const { container, rerender } = renderApp({
      renderComposerFooter: ComposerFooter,
    });
    await flush();

    expect(
      container.querySelector('[data-testid="streaming-status"]'),
    ).toBeNull();
    expect(composerFooterProps.at(-1)?.isRunning).toBe(false);

    // Silent mid-turn gap: streamingState is idle while the daemon still
    // reports the in-flight prompt.
    testState.sessionHasActivePrompt = true;
    rerender({ renderComposerFooter: ComposerFooter });
    await flush();

    const status = container.querySelector('[data-testid="streaming-status"]');
    expect(status).not.toBeNull();
    expect(status?.getAttribute('data-has-active-prompt')).toBe('true');
    expect(composerFooterProps.at(-1)?.isRunning).toBe(true);

    testState.sessionHasActivePrompt = false;
    rerender({ renderComposerFooter: ComposerFooter });
    await flush();

    expect(
      container.querySelector('[data-testid="streaming-status"]'),
    ).toBeNull();
    expect(composerFooterProps.at(-1)?.isRunning).toBe(false);
  });

  it('lets Escape cancel during a silent gap the daemon still owns', async () => {
    const { rerender } = renderApp();
    await flush();
    mockSessionActions.cancel.mockClear();

    const pressEscape = () => {
      act(() => {
        window.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: 'Escape',
            bubbles: true,
            cancelable: true,
          }),
        );
      });
    };

    // Fully idle, no daemon prompt: Escape has nothing to cancel.
    pressEscape();
    pressEscape();
    expect(mockSessionActions.cancel).not.toHaveBeenCalled();

    testState.sessionHasActivePrompt = true;
    rerender();
    await flush();

    // The status line carries the same cancel affordance as the composer.
    const status = () =>
      document.querySelector('[data-testid="streaming-status"]');
    expect(status()?.getAttribute('data-has-cancel')).toBe('true');
    expect(status()?.getAttribute('data-cancel-armed')).toBe('false');

    pressEscape(); // arm the two-press cancel
    expect(status()?.getAttribute('data-cancel-armed')).toBe('true');
    pressEscape(); // confirm it
    expect(mockSessionActions.cancel).toHaveBeenCalled();
  });

  it('cancels the turn when the status-line stop is clicked', async () => {
    testState.streamingState = 'responding';
    renderApp();
    await flush();

    const button = document.querySelector(
      '[data-testid="streaming-cancel-click"]',
    );
    expect(button).not.toBeNull();
    expect(button!.hasAttribute('disabled')).toBe(false);
    editorFocus.mockClear();
    await act(async () => {
      button!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(mockSessionActions.cancel).toHaveBeenCalled();
    // The status line unmounts on settle; focus returns to the editor.
    expect(editorFocus).toHaveBeenCalled();
  });
});

describe('App queued prompt send-now', () => {
  it('offers send-now on queued rows only when the daemon advertises it', async () => {
    const features = mockConnection.capabilities.features;
    testState.queuedPrompts = [{ id: 1, text: 'follow up' }];
    try {
      const { rerender } = renderApp({ language: 'en' });
      await flush();
      expect(testState.latestQueuedPromptDisplayProps).toMatchObject({
        canSendMidTurnNow: false,
        onSendNow: testState.queuedPromptSendNow,
      });

      mockConnection.capabilities.features = ['session_mid_turn_send_now'];
      rerender({ language: 'en' });
      await flush();
      expect(testState.latestQueuedPromptDisplayProps).toMatchObject({
        canSendMidTurnNow: true,
        onSendNow: testState.queuedPromptSendNow,
      });
    } finally {
      mockConnection.capabilities.features = features;
    }
  });
});

describe('App shell command queueing', () => {
  beforeEach(() => {
    mockWorkspace.capabilities = {
      ...mockWorkspace.capabilities,
      features: [
        ...(mockWorkspace.capabilities?.features ?? []),
        'session_shell_command',
      ],
    } as typeof mockWorkspace.capabilities;
  });
  it('skips prompt preparation for locally handled slash and shell commands', async () => {
    const prepareSubmit = vi.fn(async () => undefined);
    const onThemeChange = vi.fn();
    renderApp({ prepareSubmit, onThemeChange });
    await flush();

    act(() => {
      testState.latestChatEditorProps?.onSubmit('/help');
      testState.latestChatEditorProps?.onSubmit('/theme dark');
    });
    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('!echo hello');
      await vi.waitFor(() => {
        expect(mockSessionActions.sendShellCommand).toHaveBeenCalledWith(
          'echo hello',
        );
      });
    });

    expect(onThemeChange).toHaveBeenCalledWith('dark');
    expect(prepareSubmit).not.toHaveBeenCalled();
  });

  it('lazily creates a session for ! shell commands in a new task', async () => {
    mockConnection.sessionId = undefined;
    mockSessionActions.createSession.mockImplementation(async () => {
      mockConnection.sessionId = 'session-1';
      return { sessionId: 'session-1' };
    });
    const onSessionChange = vi.fn();
    renderApp({ onSessionChange });
    await flush();

    let accepted: boolean | void;
    await act(async () => {
      accepted = testState.latestChatEditorProps?.onSubmit(
        '!echo hi',
        undefined,
        undefined,
        editorCommit,
      );
      await vi.waitFor(() => {
        expect(mockSessionActions.sendShellCommand).toHaveBeenCalledWith(
          'echo hi',
        );
      });
    });
    expect(accepted).toBe(false);
    expect(editorCommit).toHaveBeenCalled();
    expect(editorClear).not.toHaveBeenCalled();
    expect(mockSessionActions.createSession).toHaveBeenCalled();
    expect(onSessionChange).toHaveBeenCalledWith({
      type: 'submit',
      sessionId: 'session-1',
      prompt: '!echo hi',
      queued: false,
    });
  });

  it('runs the ! command in a new task even when the session-id render commits before attach resolves', async () => {
    mockConnection.sessionId = undefined;
    mockSessionActions.createSession.mockImplementation(async () => {
      // Mirrors the real createSession(): setConnection({ sessionId }) fires
      // synchronously before the promise resolves.
      mockConnection.sessionId = 'session-1';
      return { sessionId: 'session-1' };
    });
    // attachSession() is a further round-trip after the sessionId is already
    // live, so React commits + flushes effects in that window.
    let releaseAttach!: () => void;
    const attachGate = new Promise<void>((r) => {
      releaseAttach = r;
    });
    mockSessionActions.attachSession.mockReturnValue(attachGate);

    const { rerender } = renderApp({});
    await flush();

    await act(async () => {
      testState.latestChatEditorProps?.onSubmit(
        '!echo hi',
        undefined,
        undefined,
        editorCommit,
      );
      await Promise.resolve();
    });

    // Commit the render carrying the new sessionId so the session-switch
    // effect fires — this is what the real useConnection context triggers.
    act(() => {
      rerender({});
    });
    await act(async () => {
      for (let i = 0; i < 5; i++) {
        await new Promise<void>((r) => setTimeout(r, 0));
      }
    });

    // Resolve attachSession — the command must still execute.
    await act(async () => {
      releaseAttach();
      await Promise.resolve();
    });
    await act(async () => {
      for (let i = 0; i < 15; i++) {
        await new Promise<void>((r) => setTimeout(r, 0));
      }
    });

    expect(mockSessionActions.sendShellCommand).toHaveBeenCalledWith('echo hi');
    expect(editorCommit).toHaveBeenCalled();
  });

  it('returns true and clears editor for ! commands with an existing session', async () => {
    renderApp({});
    await flush();
    let accepted: boolean | void;
    await act(async () => {
      accepted = testState.latestChatEditorProps?.onSubmit('!ls');
      await vi.waitFor(() => {
        expect(mockSessionActions.sendShellCommand).toHaveBeenCalledWith('ls');
      });
    });
    expect(accepted).toBe(true);
    expect(mockSessionActions.createSession).not.toHaveBeenCalled();
    expect(sessionCatalogController.invalidateWorkspace).toHaveBeenCalledWith(
      '/tmp/project',
    );
  });

  it('runs an idle shell command immediately while a Goal is active', async () => {
    mockConnection.goalState = activeGoalSnapshot('keep working');
    renderApp({});
    await flush();

    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('!pwd');
      await vi.waitFor(() => {
        expect(mockSessionActions.sendShellCommand).toHaveBeenCalledWith('pwd');
      });
    });

    expect(rawEnqueuePrompt).not.toHaveBeenCalled();
  });

  it('blocks duplicate ! submission while session creation is in flight', async () => {
    mockConnection.sessionId = undefined;
    let resolveCreate!: () => void;
    const createDone = new Promise<void>((r) => {
      resolveCreate = r;
    });
    mockSessionActions.createSession.mockImplementation(() => {
      return createDone.then(() => {
        mockConnection.sessionId = 'session-1';
        return { sessionId: 'session-1' };
      });
    });
    renderApp({});
    await flush();

    let first: boolean | void;
    let second: boolean | void;
    await act(async () => {
      first = testState.latestChatEditorProps?.onSubmit('!git push');
      second = testState.latestChatEditorProps?.onSubmit('!git push');
      await Promise.resolve();
    });

    expect(first).toBe(false);
    expect(second).toBe(false);

    await act(async () => {
      resolveCreate();
      await vi.waitFor(() => {
        expect(mockSessionActions.sendShellCommand).toHaveBeenCalledTimes(1);
      });
    });

    expect(mockSessionActions.sendShellCommand).toHaveBeenCalledWith(
      'git push',
    );
  });

  it('releases isPreparing after session creation, not after command completion', async () => {
    mockConnection.sessionId = undefined;
    let resolveCreate!: () => void;
    const createDone = new Promise<void>((r) => {
      resolveCreate = r;
    });
    mockSessionActions.createSession.mockImplementation(() => {
      return createDone.then(() => {
        mockConnection.sessionId = 'session-1';
        return { sessionId: 'session-1' };
      });
    });
    let resolveCmd!: () => void;
    const cmdDone = new Promise<void>((r) => {
      resolveCmd = r;
    });
    mockSessionActions.sendShellCommand.mockReturnValue(cmdDone);
    renderApp({});
    await flush();

    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('!npm run build');
      await Promise.resolve();
    });

    expect(testState.latestChatEditorProps?.isPreparing).toBe(true);

    // Resolve session creation — isPreparing must drop even though the
    // command is still running.
    await act(async () => {
      resolveCreate();
      await Promise.resolve();
    });

    expect(testState.latestChatEditorProps?.isPreparing).toBe(false);
    expect(mockSessionActions.sendShellCommand).toHaveBeenCalledWith(
      'npm run build',
    );

    // Clean up the pending command promise.
    await act(async () => {
      resolveCmd();
      await Promise.resolve();
    });
  });

  it('reports an error and skips the command when session creation fails', async () => {
    mockConnection.sessionId = undefined;
    mockSessionActions.createSession.mockRejectedValueOnce(
      new Error('no session'),
    );
    const onToast = vi.fn();
    renderApp({ onToast });
    await flush();

    let accepted: boolean | void;
    await act(async () => {
      accepted = testState.latestChatEditorProps?.onSubmit('!echo hi');
      await vi.waitFor(() => {
        expect(onToast).toHaveBeenCalledWith('error', expect.any(String));
      });
    });

    expect(accepted).toBe(false);
    expect(editorClear).not.toHaveBeenCalled();
    expect(mockSessionActions.sendShellCommand).not.toHaveBeenCalled();
  });

  it('queues a ! command during a turn and drains it when the turn ends', async () => {
    const onToast = vi.fn();
    const { rerender } = renderApp({ onToast });
    await flush();

    act(() => {
      testState.streamingState = 'responding';
      rerender({ onToast });
    });

    let accepted: boolean | void;
    await act(async () => {
      accepted = testState.latestChatEditorProps?.onSubmit('!echo queued');
      await Promise.resolve();
    });

    expect(accepted).toBe(true);
    expect(mockSessionActions.sendShellCommand).not.toHaveBeenCalled();
    expect(onToast).toHaveBeenCalledWith('info', expect.any(String));

    act(() => {
      testState.streamingState = 'idle';
      rerender({ onToast });
    });
    await act(async () => {
      await vi.waitFor(() => {
        expect(mockSessionActions.sendShellCommand).toHaveBeenCalledWith(
          'echo queued',
        );
      });
    });
  });

  it('drops queued ! commands when the session changes', async () => {
    const onToast = vi.fn();
    const { rerender } = renderApp({ onToast });
    await flush();

    act(() => {
      testState.streamingState = 'responding';
      rerender({ onToast });
    });

    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('!rm -rf build/');
      await Promise.resolve();
    });
    expect(mockSessionActions.sendShellCommand).not.toHaveBeenCalled();

    // Switch to a different, idle session in a single commit: the queue must be
    // wiped before the drain effect runs, so the command never reaches the new
    // session's daemon.
    act(() => {
      mockConnection.sessionId = 'session-2';
      testState.streamingState = 'idle';
      rerender({ onToast });
    });
    await flush();

    expect(mockSessionActions.sendShellCommand).not.toHaveBeenCalled();
    expect(onToast).toHaveBeenCalledWith('warning', expect.any(String));
  });

  it('aborts remaining commands if the session changes mid-drain', async () => {
    const onToast = vi.fn();
    const { rerender } = renderApp({ onToast });
    await flush();

    let resolveFirst!: () => void;
    const firstDone = new Promise<void>((r) => {
      resolveFirst = r;
    });
    mockSessionActions.sendShellCommand
      .mockReturnValueOnce(firstDone)
      .mockResolvedValueOnce(undefined);

    act(() => {
      testState.streamingState = 'responding';
      rerender({ onToast });
    });

    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('!first');
      testState.latestChatEditorProps?.onSubmit('!second');
      await Promise.resolve();
    });

    // Go idle — drain starts and blocks on the pending first command.
    act(() => {
      testState.streamingState = 'idle';
      rerender({ onToast });
    });
    await flush();

    expect(mockSessionActions.sendShellCommand).toHaveBeenCalledTimes(1);

    // Switch session while the first command is still running.
    act(() => {
      mockConnection.sessionId = 'session-2';
      rerender({ onToast });
    });

    // Resolve the first command — the second must NOT be dispatched.
    await act(async () => {
      resolveFirst();
      await Promise.resolve();
    });

    expect(mockSessionActions.sendShellCommand).toHaveBeenCalledTimes(1);
    expect(mockSessionActions.sendShellCommand).toHaveBeenCalledWith('first');
    expect(onToast).toHaveBeenCalledWith('warning', expect.any(String));
  });

  it('drops the whole queue when the drain bails, preserving FIFO integrity', async () => {
    const onToast = vi.fn();
    const { rerender } = renderApp({ onToast });
    await flush();

    let resolveA!: () => void;
    const aDone = new Promise<void>((r) => {
      resolveA = r;
    });
    mockSessionActions.sendShellCommand
      .mockReturnValueOnce(aDone)
      .mockResolvedValue(undefined);

    act(() => {
      testState.streamingState = 'responding';
      rerender({ onToast });
    });
    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('!a');
      testState.latestChatEditorProps?.onSubmit('!b');
      await Promise.resolve();
    });

    act(() => {
      testState.streamingState = 'idle';
      rerender({ onToast });
    });
    await flush();
    expect(mockSessionActions.sendShellCommand).toHaveBeenCalledTimes(1);

    // User queues `c` while `a` is still running.
    act(() => {
      testState.streamingState = 'responding';
      rerender({ onToast });
    });
    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('!c');
      await Promise.resolve();
    });
    act(() => {
      testState.streamingState = 'idle';
      rerender({ onToast });
    });
    await flush();

    mockConnection.status = 'disconnected';
    await act(async () => {
      resolveA();
      await Promise.resolve();
    });
    await flush();

    // Both `b` and `c` are dropped, and the user is told about both.
    expect(onToast).toHaveBeenCalledWith(
      'warning',
      '2 queued shell commands will not run.',
    );

    // Reconnecting must not resurrect `c` behind the already-dropped `b`.
    mockConnection.status = 'connected';
    act(() => {
      testState.streamingState = 'responding';
      rerender({ onToast });
    });
    act(() => {
      testState.streamingState = 'idle';
      rerender({ onToast });
    });
    await flush();
    await flush();

    expect(mockSessionActions.sendShellCommand).toHaveBeenCalledTimes(1);
    expect(mockSessionActions.sendShellCommand).toHaveBeenCalledWith('a');
  });

  it('preserves commands queued after cancel while a drain command is still running', async () => {
    const onToast = vi.fn();
    const { rerender } = renderApp({ onToast });
    await flush();

    let resolveA!: () => void;
    const aDone = new Promise<void>((r) => {
      resolveA = r;
    });
    mockSessionActions.sendShellCommand
      .mockReturnValueOnce(aDone)
      .mockResolvedValue(undefined);

    act(() => {
      testState.streamingState = 'responding';
      rerender({ onToast });
    });
    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('!a');
      testState.latestChatEditorProps?.onSubmit('!b');
      await Promise.resolve();
    });

    // Go idle — drain starts, dispatches `a` (pending).
    act(() => {
      testState.streamingState = 'idle';
      rerender({ onToast });
    });
    await flush();
    expect(mockSessionActions.sendShellCommand).toHaveBeenCalledTimes(1);

    // User presses Stop while `a` is still running.
    await act(async () => {
      testState.latestChatEditorProps?.onCancel?.();
      await Promise.resolve();
    });

    // Queue `x` while `a` is still in flight.
    act(() => {
      testState.streamingState = 'responding';
      rerender({ onToast });
    });
    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('!x');
      await Promise.resolve();
    });

    // Resolve `a` — the stale drain bails but must NOT wipe `x`.
    await act(async () => {
      resolveA();
      await Promise.resolve();
    });

    act(() => {
      testState.streamingState = 'idle';
      rerender({ onToast });
    });
    await act(async () => {
      await vi.waitFor(() => {
        expect(mockSessionActions.sendShellCommand).toHaveBeenCalledTimes(2);
      });
    });

    expect(mockSessionActions.sendShellCommand).toHaveBeenNthCalledWith(1, 'a');
    expect(mockSessionActions.sendShellCommand).toHaveBeenNthCalledWith(2, 'x');
  });

  it('preserves commands queued after a session switch while a drain command is still running', async () => {
    const onToast = vi.fn();
    const { rerender } = renderApp({ onToast });
    await flush();

    let resolveA!: () => void;
    const aDone = new Promise<void>((r) => {
      resolveA = r;
    });
    mockSessionActions.sendShellCommand
      .mockReturnValueOnce(aDone)
      .mockResolvedValue(undefined);

    act(() => {
      testState.streamingState = 'responding';
      rerender({ onToast });
    });
    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('!a');
      testState.latestChatEditorProps?.onSubmit('!b');
      await Promise.resolve();
    });

    // Go idle — drain starts, dispatches `a` (pending).
    act(() => {
      testState.streamingState = 'idle';
      rerender({ onToast });
    });
    await flush();
    expect(mockSessionActions.sendShellCommand).toHaveBeenCalledTimes(1);

    // Switch session while `a` is still running.
    act(() => {
      mockConnection.sessionId = 'session-2';
      rerender({ onToast });
    });

    // Queue `x` against the new session while `a` is still in flight.
    act(() => {
      testState.streamingState = 'responding';
      rerender({ onToast });
    });
    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('!x');
      await Promise.resolve();
    });

    // Resolve `a` — the stale drain bails but must NOT wipe `x`.
    await act(async () => {
      resolveA();
      await Promise.resolve();
    });

    act(() => {
      testState.streamingState = 'idle';
      rerender({ onToast });
    });
    await act(async () => {
      await vi.waitFor(() => {
        expect(mockSessionActions.sendShellCommand).toHaveBeenCalledTimes(2);
      });
    });

    expect(mockSessionActions.sendShellCommand).toHaveBeenNthCalledWith(1, 'a');
    expect(mockSessionActions.sendShellCommand).toHaveBeenNthCalledWith(2, 'x');
  });

  it('drains multiple queued commands in FIFO order', async () => {
    const onToast = vi.fn();
    const { rerender } = renderApp({ onToast });
    await flush();

    act(() => {
      testState.streamingState = 'responding';
      rerender({ onToast });
    });

    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('!aaa');
      testState.latestChatEditorProps?.onSubmit('!bbb');
      testState.latestChatEditorProps?.onSubmit('!ccc');
      await Promise.resolve();
    });

    act(() => {
      testState.streamingState = 'idle';
      rerender({ onToast });
    });
    await act(async () => {
      await vi.waitFor(() => {
        expect(mockSessionActions.sendShellCommand).toHaveBeenCalledTimes(3);
      });
    });

    expect(mockSessionActions.sendShellCommand).toHaveBeenNthCalledWith(
      1,
      'aaa',
    );
    expect(mockSessionActions.sendShellCommand).toHaveBeenNthCalledWith(
      2,
      'bbb',
    );
    expect(mockSessionActions.sendShellCommand).toHaveBeenNthCalledWith(
      3,
      'ccc',
    );
  });

  it('keeps draining when streamingState changes between commands', async () => {
    const onToast = vi.fn();
    const { rerender } = renderApp({ onToast });
    await flush();

    let resolveFirst!: () => void;
    const firstDone = new Promise<void>((r) => {
      resolveFirst = r;
    });
    mockSessionActions.sendShellCommand
      .mockReturnValueOnce(firstDone)
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(undefined);

    act(() => {
      testState.streamingState = 'responding';
      rerender({ onToast });
    });

    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('!first');
      testState.latestChatEditorProps?.onSubmit('!second');
      testState.latestChatEditorProps?.onSubmit('!third');
      await Promise.resolve();
    });

    // Go idle — drain starts and blocks on the pending first command.
    act(() => {
      testState.streamingState = 'idle';
      rerender({ onToast });
    });
    await flush();
    expect(mockSessionActions.sendShellCommand).toHaveBeenCalledTimes(1);

    // A running command drives streamingState non-idle and back to idle (as
    // sendShellCommand does via promptStatus). That must not cancel the drain.
    act(() => {
      testState.streamingState = 'responding';
      rerender({ onToast });
    });
    act(() => {
      testState.streamingState = 'idle';
      rerender({ onToast });
    });

    // Resolve the first command — the rest must still drain in FIFO order.
    await act(async () => {
      resolveFirst();
      await vi.waitFor(() => {
        expect(mockSessionActions.sendShellCommand).toHaveBeenCalledTimes(3);
      });
    });

    expect(mockSessionActions.sendShellCommand).toHaveBeenNthCalledWith(
      1,
      'first',
    );
    expect(mockSessionActions.sendShellCommand).toHaveBeenNthCalledWith(
      2,
      'second',
    );
    expect(mockSessionActions.sendShellCommand).toHaveBeenNthCalledWith(
      3,
      'third',
    );
  });

  it('does not drop queued commands when a new command is queued mid-drain', async () => {
    const onToast = vi.fn();
    const { rerender } = renderApp({ onToast });
    await flush();

    let resolveFirst!: () => void;
    const firstDone = new Promise<void>((r) => {
      resolveFirst = r;
    });
    mockSessionActions.sendShellCommand
      .mockReturnValueOnce(firstDone)
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(undefined);

    act(() => {
      testState.streamingState = 'responding';
      rerender({ onToast });
    });

    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('!aaa');
      testState.latestChatEditorProps?.onSubmit('!bbb');
      testState.latestChatEditorProps?.onSubmit('!ccc');
      await Promise.resolve();
    });

    // Go idle — drain starts and blocks on the pending first command.
    act(() => {
      testState.streamingState = 'idle';
      rerender({ onToast });
    });
    await flush();
    expect(mockSessionActions.sendShellCommand).toHaveBeenCalledTimes(1);

    // The running command drives streamingState non-idle; while it runs the
    // user queues another command, then streamingState returns to idle. That
    // idle transition must not start a competing drain that bumps the
    // generation and drops the still-pending batch.
    act(() => {
      testState.streamingState = 'responding';
      rerender({ onToast });
    });
    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('!ddd');
      await Promise.resolve();
    });
    act(() => {
      testState.streamingState = 'idle';
      rerender({ onToast });
    });
    await flush();

    // Resolve the first command — the rest of the batch must still drain in
    // FIFO order, followed by the command queued mid-drain.
    await act(async () => {
      resolveFirst();
      await vi.waitFor(() => {
        expect(mockSessionActions.sendShellCommand).toHaveBeenCalledTimes(4);
      });
    });

    expect(mockSessionActions.sendShellCommand).toHaveBeenNthCalledWith(
      1,
      'aaa',
    );
    expect(mockSessionActions.sendShellCommand).toHaveBeenNthCalledWith(
      2,
      'bbb',
    );
    expect(mockSessionActions.sendShellCommand).toHaveBeenNthCalledWith(
      3,
      'ccc',
    );
    expect(mockSessionActions.sendShellCommand).toHaveBeenNthCalledWith(
      4,
      'ddd',
    );
  });

  it('continues draining after a command fails', async () => {
    const onToast = vi.fn();
    const { rerender } = renderApp({ onToast });
    await flush();

    mockSessionActions.sendShellCommand
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValueOnce(undefined);

    act(() => {
      testState.streamingState = 'responding';
      rerender({ onToast });
    });

    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('!fail');
      testState.latestChatEditorProps?.onSubmit('!ok');
      await Promise.resolve();
    });

    act(() => {
      testState.streamingState = 'idle';
      rerender({ onToast });
    });
    await act(async () => {
      await vi.waitFor(() => {
        expect(mockSessionActions.sendShellCommand).toHaveBeenCalledTimes(2);
      });
    });

    expect(mockSessionActions.sendShellCommand).toHaveBeenNthCalledWith(
      1,
      'fail',
    );
    expect(mockSessionActions.sendShellCommand).toHaveBeenNthCalledWith(
      2,
      'ok',
    );
    expect(onToast).toHaveBeenCalledWith('error', expect.any(String));
  });

  it('drops queued ! commands when the user cancels', async () => {
    const onToast = vi.fn();
    const { rerender } = renderApp({ onToast });
    await flush();

    act(() => {
      testState.streamingState = 'responding';
      rerender({ onToast });
    });

    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('!rm -rf build/');
      await Promise.resolve();
    });
    expect(mockSessionActions.sendShellCommand).not.toHaveBeenCalled();

    // User presses Stop — the queue must be cleared before the turn goes idle.
    await act(async () => {
      testState.latestChatEditorProps?.onCancel?.();
      await Promise.resolve();
    });

    expect(onToast).toHaveBeenCalledWith('warning', expect.any(String));
    expect(mockSessionActions.cancel).toHaveBeenCalled();

    act(() => {
      testState.streamingState = 'idle';
      rerender({ onToast });
    });
    await flush();

    expect(mockSessionActions.sendShellCommand).not.toHaveBeenCalled();
  });

  it('stops draining remaining commands when the user cancels mid-drain', async () => {
    const onToast = vi.fn();
    const { rerender } = renderApp({ onToast });
    await flush();

    let resolveFirst!: () => void;
    const firstDone = new Promise<void>((r) => {
      resolveFirst = r;
    });
    mockSessionActions.sendShellCommand
      .mockReturnValueOnce(firstDone)
      .mockResolvedValueOnce(undefined);

    act(() => {
      testState.streamingState = 'responding';
      rerender({ onToast });
    });

    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('!first');
      testState.latestChatEditorProps?.onSubmit('!second');
      await Promise.resolve();
    });

    // Go idle — drain starts and blocks on the pending first command.
    act(() => {
      testState.streamingState = 'idle';
      rerender({ onToast });
    });
    await flush();

    expect(mockSessionActions.sendShellCommand).toHaveBeenCalledTimes(1);

    // User presses Stop while the first command is still running.
    await act(async () => {
      testState.latestChatEditorProps?.onCancel?.();
      await Promise.resolve();
    });

    expect(mockSessionActions.cancel).toHaveBeenCalled();

    // Resolve the first command — the second must NOT be dispatched.
    await act(async () => {
      resolveFirst();
      await Promise.resolve();
    });

    expect(mockSessionActions.sendShellCommand).toHaveBeenCalledTimes(1);
    expect(mockSessionActions.sendShellCommand).toHaveBeenCalledWith('first');
  });

  it('does not drop queued commands when the UI language changes', async () => {
    const onToast = vi.fn();
    const { rerender } = renderApp({ onToast });
    await flush();

    act(() => {
      testState.streamingState = 'responding';
      rerender({ onToast });
    });

    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('!deploy prod');
      await Promise.resolve();
    });
    expect(mockSessionActions.sendShellCommand).not.toHaveBeenCalled();

    // Change language mid-turn — the queue must survive.
    act(() => {
      rerender({ onToast, language: 'zh-CN' });
    });
    await flush();

    expect(mockSessionActions.sendShellCommand).not.toHaveBeenCalled();
    const warningCalls = onToast.mock.calls.filter(
      (c: unknown[]) => c[0] === 'warning',
    );
    expect(warningCalls).toHaveLength(0);

    // Turn ends — the queued command must still drain.
    act(() => {
      testState.streamingState = 'idle';
      rerender({ onToast, language: 'zh-CN' });
    });
    await act(async () => {
      await vi.waitFor(() => {
        expect(mockSessionActions.sendShellCommand).toHaveBeenCalledWith(
          'deploy prod',
        );
      });
    });
  });

  it('does not drain when the connection is not connected', async () => {
    const onToast = vi.fn();
    const { rerender } = renderApp({ onToast });
    await flush();

    act(() => {
      testState.streamingState = 'responding';
      rerender({ onToast });
    });

    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('!echo hi');
      await Promise.resolve();
    });

    // Go idle but disconnect in the same commit.
    act(() => {
      mockConnection.status = 'disconnected';
      testState.streamingState = 'idle';
      rerender({ onToast });
    });
    await flush();

    expect(mockSessionActions.sendShellCommand).not.toHaveBeenCalled();
    expect(onToast).toHaveBeenCalledWith('warning', expect.any(String));
  });

  it('does not resume a cancelled drain when a later drain starts', async () => {
    const onToast = vi.fn();
    const { rerender } = renderApp({ onToast });
    await flush();

    let resolveFirst!: () => void;
    const firstDone = new Promise<void>((r) => {
      resolveFirst = r;
    });
    mockSessionActions.sendShellCommand
      .mockReturnValueOnce(firstDone)
      .mockResolvedValueOnce(undefined);

    // Turn 1: queue two commands.
    act(() => {
      testState.streamingState = 'responding';
      rerender({ onToast });
    });
    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('!A');
      testState.latestChatEditorProps?.onSubmit('!B');
      await Promise.resolve();
    });

    // Go idle — drain starts, dispatches A (pending).
    act(() => {
      testState.streamingState = 'idle';
      rerender({ onToast });
    });
    await flush();
    expect(mockSessionActions.sendShellCommand).toHaveBeenCalledTimes(1);

    // Cancel mid-drain — generation bumps, queue cleared.
    await act(async () => {
      testState.latestChatEditorProps?.onCancel?.();
      await Promise.resolve();
    });

    // Turn 2: queue a new command.
    act(() => {
      testState.streamingState = 'responding';
      rerender({ onToast });
    });
    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('!C');
      await Promise.resolve();
    });

    // Go idle — new drain starts, dispatches C.
    act(() => {
      testState.streamingState = 'idle';
      rerender({ onToast });
    });
    await flush();
    expect(mockSessionActions.sendShellCommand).toHaveBeenCalledTimes(2);
    expect(mockSessionActions.sendShellCommand).toHaveBeenNthCalledWith(2, 'C');

    // Resolve A — the old drain must NOT dispatch B.
    await act(async () => {
      resolveFirst();
      await Promise.resolve();
    });

    expect(mockSessionActions.sendShellCommand).toHaveBeenCalledTimes(2);
  });

  it('skips sendShellCommand when the user cancels during session creation', async () => {
    mockConnection.sessionId = undefined;
    let resolveCreate!: () => void;
    const createDone = new Promise<void>((r) => {
      resolveCreate = r;
    });
    mockSessionActions.createSession.mockImplementation(() => {
      return createDone.then(() => {
        mockConnection.sessionId = 'session-1';
        return { sessionId: 'session-1' };
      });
    });
    renderApp({});
    await flush();

    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('!deploy prod');
      await Promise.resolve();
    });

    expect(mockSessionActions.sendShellCommand).not.toHaveBeenCalled();

    // User presses Stop while session creation is still in flight.
    await act(async () => {
      testState.latestChatEditorProps?.onCancel?.();
      await Promise.resolve();
    });

    // Resolve session creation — the command must NOT execute.
    await act(async () => {
      resolveCreate();
      await Promise.resolve();
    });

    expect(mockSessionActions.sendShellCommand).not.toHaveBeenCalled();
  });

  it('allows new shell commands after cancel during session creation', async () => {
    mockConnection.sessionId = undefined;
    let resolveCreate!: () => void;
    const createDone = new Promise<void>((r) => {
      resolveCreate = r;
    });
    mockSessionActions.createSession.mockImplementation(() => {
      return createDone.then(() => {
        mockConnection.sessionId = 'session-1';
        return { sessionId: 'session-1' };
      });
    });
    renderApp({});
    await flush();

    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('!deploy prod');
      await Promise.resolve();
    });

    // Cancel while session creation is in flight.
    await act(async () => {
      testState.latestChatEditorProps?.onCancel?.();
      await Promise.resolve();
    });

    // Resolve session creation — the cancelled command must not execute.
    await act(async () => {
      resolveCreate();
      await Promise.resolve();
    });
    expect(mockSessionActions.sendShellCommand).not.toHaveBeenCalled();

    // A new ! command must not be silently dropped.
    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('!git status');
      await Promise.resolve();
    });

    expect(mockSessionActions.sendShellCommand).toHaveBeenCalledWith(
      'git status',
    );
  });

  it('runs a retry submitted while session creation is still in flight after cancel', async () => {
    mockConnection.sessionId = undefined;
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    mockSessionActions.createSession.mockImplementation(() =>
      gate.then(() => {
        mockConnection.sessionId = 'session-1';
        return { sessionId: 'session-1' };
      }),
    );
    renderApp({});
    await flush();

    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('!a');
      await Promise.resolve();
    });
    await act(async () => {
      testState.latestChatEditorProps?.onCancel?.();
      await Promise.resolve();
    });
    // Retry while creation is STILL in flight — the only state in which
    // shellSubmitInFlightRef stays true unless handleCancel resets it.
    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('!c');
      await Promise.resolve();
    });
    await act(async () => {
      release();
      await Promise.resolve();
    });
    await flush();

    expect(mockSessionActions.sendShellCommand).toHaveBeenCalledWith('c');
  });

  it('skips sendShellCommand when the session changes during session creation', async () => {
    mockConnection.sessionId = undefined;
    let resolveCreate!: () => void;
    const createDone = new Promise<void>((r) => {
      resolveCreate = r;
    });
    mockSessionActions.createSession.mockImplementation(() => {
      return createDone.then(() => {
        mockConnection.sessionId = 'session-1';
        return { sessionId: 'session-1' };
      });
    });
    const { rerender } = renderApp({});
    await flush();

    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('!rm -rf build/');
      await Promise.resolve();
    });

    expect(mockSessionActions.sendShellCommand).not.toHaveBeenCalled();

    // User switches workspace while session creation is still in flight.
    act(() => {
      mockConnection.sessionId = 'session-2';
      rerender({});
    });
    await flush();

    // Resolve session creation — the command must NOT execute against
    // the new session.
    await act(async () => {
      resolveCreate();
      await Promise.resolve();
    });

    expect(mockSessionActions.sendShellCommand).not.toHaveBeenCalled();
  });

  it('reports an error when sendShellCommand rejects with an existing session', async () => {
    mockSessionActions.sendShellCommand.mockRejectedValueOnce(
      new Error('daemon rejected'),
    );
    const consoleError = vi
      .spyOn(console, 'error')
      .mockImplementation(() => {});
    const onToast = vi.fn();
    renderApp({ onToast });
    await flush();

    let accepted: boolean | void;
    await act(async () => {
      accepted = testState.latestChatEditorProps?.onSubmit('!ls');
      await vi.waitFor(() => {
        expect(onToast).toHaveBeenCalledWith('error', expect.any(String));
      });
    });

    expect(accepted).toBe(true);
    expect(consoleError).toHaveBeenCalledWith(
      '[web-shell]',
      'daemon rejected',
      expect.anything(),
    );

    consoleError.mockRestore();
  });

  it('returns false for bare ! or whitespace-only ! commands', async () => {
    renderApp({});
    await flush();

    let accepted: boolean | void;
    await act(async () => {
      accepted = testState.latestChatEditorProps?.onSubmit('!');
      await Promise.resolve();
    });
    expect(accepted).toBe(false);

    await act(async () => {
      accepted = testState.latestChatEditorProps?.onSubmit('!   ');
      await Promise.resolve();
    });
    expect(accepted).toBe(false);

    expect(mockSessionActions.sendShellCommand).not.toHaveBeenCalled();
    expect(mockSessionActions.createSession).not.toHaveBeenCalled();
  });
});

describe('App read-only local commands mid-turn', () => {
  it.each([
    ['/stats', 'overview'],
    ['/stats model', 'model'],
    ['/stats tools', 'tools'],
  ] as const)(
    'runs %s immediately while streaming and skips the echo',
    async (command, view) => {
      const statsFixture: DaemonSessionStatsStatus = {
        v: 1,
        sessionId: 'session-1',
        workspaceCwd: '/tmp/project',
        sessionStartTimeMs: 1000,
        durationMs: 42000,
        promptCount: 2,
        models: {},
        tools: {
          totalCalls: 1,
          totalSuccess: 1,
          totalFail: 0,
          totalDurationMs: 120,
          byName: {},
        },
        files: { totalLinesAdded: 3, totalLinesRemoved: 1 },
        sources: [],
      };
      mockSessionActions.getStats.mockResolvedValue(statsFixture);
      const { rerender } = renderApp({});
      await flush();

      act(() => {
        testState.streamingState = 'responding';
        rerender({});
      });

      let accepted: boolean | void;
      await act(async () => {
        accepted = testState.latestChatEditorProps?.onSubmit(command);
        await vi.waitFor(() => {
          expect(mockSessionActions.getStats).toHaveBeenCalled();
        });
      });

      expect(accepted).toBe(true);
      expect(mockStore.appendLocalUserMessage).not.toHaveBeenCalled();
      expect(mockStore.dispatch).toHaveBeenCalledWith([
        expect.objectContaining({
          type: 'status',
          clearActiveText: false,
          text: 'Session Stats',
          data: createStatsMessageData(statsFixture, view),
        }),
      ]);
    },
  );

  it('echoes /stats when idle', async () => {
    renderApp({});
    await flush();

    let accepted: boolean | void;
    await act(async () => {
      accepted = testState.latestChatEditorProps?.onSubmit('/stats');
      await vi.waitFor(() => {
        expect(mockSessionActions.getStats).toHaveBeenCalled();
      });
    });

    expect(accepted).toBe(true);
    expect(mockStore.appendLocalUserMessage).toHaveBeenCalledWith(
      '/stats',
      undefined,
      expect.objectContaining({
        source: 'local_command',
        localCommandId: expect.stringMatching(/^local-command:/),
      }),
    );
  });

  it('runs /pr <number> immediately while streaming without queueing or splitting the active turn', async () => {
    mockConnection.commands = [
      {
        name: 'pr',
        description: 'Show or bind PRs',
        source: 'builtin-command',
      },
    ];
    const resolvePr = vi.fn().mockResolvedValue({
      v: 1,
      workspaceCwd: '/tmp/project',
      status: 'pr',
      number: 16865,
      url: 'https://github.com/o/r/pull/16865',
      state: 'merged',
    });
    const updateSessionMetadata = vi.fn().mockResolvedValue({
      sessionId: 'session-1',
      prs: [
        {
          number: 16865,
          url: 'https://github.com/o/r/pull/16865',
          state: 'merged',
        },
      ],
    });
    mockWorkspace.capabilities = {
      ...mockWorkspace.capabilities,
      features: [
        ...(mockWorkspace.capabilities?.features ?? []),
        'workspace_qualified_rest_core',
        'workspace_github_pr_resolve',
      ],
    };
    mockWorkspace.client.workspaceByCwd.mockImplementation(() => ({
      getSessionToolCalls: mockWorkspace.client.getSessionToolCalls,
      getSessionTurnIndexPage: mockWorkspace.client.getSessionTurnIndexPage,
      workspaceGit: vi.fn().mockResolvedValue({ branch: 'main' }),
      workspaceSkills: mockWorkspaceActions.loadSkillsStatus,
      workspaceGitHubPullRequests: vi.fn().mockResolvedValue({
        v: 1,
        workspaceCwd: '/tmp/project',
        available: true,
        pullRequests: [],
      }),
      workspaceGitHubResolvePullRequest: resolvePr,
      updateSessionMetadata,
    }));
    mockWorkspace.client.sessionStatus.mockResolvedValue({
      sessionId: 'session-1',
      workspaceCwd: '/tmp/project',
      prs: [],
    });

    const { rerender } = renderApp({});
    await flush();

    act(() => {
      testState.streamingState = 'responding';
      rerender({});
    });

    let accepted: boolean | void;
    await act(async () => {
      accepted = testState.latestChatEditorProps?.onSubmit('/pr 16865');
      await vi.waitFor(() => {
        expect(updateSessionMetadata).toHaveBeenCalled();
      });
      await flush();
    });

    expect(accepted).toBe(true);
    expect(resolvePr).toHaveBeenCalledWith('16865', undefined, undefined);
    expect(updateSessionMetadata).toHaveBeenCalledWith(
      'session-1',
      {
        pr: {
          number: 16865,
          url: 'https://github.com/o/r/pull/16865',
          state: 'merged',
        },
      },
      'client-1',
    );
    expect(rawEnqueuePrompt).not.toHaveBeenCalled();
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
    expect(mockStore.appendLocalUserMessage).not.toHaveBeenCalled();
    expect(mockStore.dispatch).toHaveBeenCalledWith([
      expect.objectContaining({
        type: 'status',
        promptId: expect.stringMatching(/^local-command:echo:/),
        clearActiveText: false,
        text: 'Bound PR #16865 to this session: https://github.com/o/r/pull/16865',
      }),
    ]);
    expect(sessionCatalogController.refreshWorkspace).toHaveBeenCalledWith(
      '/tmp/project',
    );
    expect(hasPendingLocalCommands(mockStore)).toBe(false);
  });

  it('echoes the local user message when /pr runs while idle', async () => {
    mockConnection.commands = [
      {
        name: 'pr',
        description: 'Show or bind PRs',
        source: 'builtin-command',
      },
    ];
    mockWorkspace.client.sessionStatus.mockResolvedValue({
      sessionId: 'session-1',
      workspaceCwd: '/tmp/project',
      prs: [],
    });
    renderApp({});
    await flush();

    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('/pr');
      await vi.waitFor(() => {
        expect(mockStore.dispatch).toHaveBeenCalledWith([
          expect.objectContaining({
            type: 'status',
            promptId: expect.stringMatching(/^local-command:echo:/),
            clearActiveText: false,
            text: 'No PRs bound to this session.\nUsage: /pr [number | url | ~number | unbind <number | url> | depends <delivery-url> (<upstream-url> [--if-empty] | clear)]',
          }),
        ]);
      });
    });

    expect(mockStore.appendLocalUserMessage).toHaveBeenCalledWith(
      '/pr',
      undefined,
      expect.objectContaining({
        source: 'local_command',
        localCommandId: expect.stringMatching(/^local-command:echo:/),
      }),
    );
  });

  it('binds to the original captured sessionId and suppresses UI dispatch if the user switches sessions mid-resolve', async () => {
    mockConnection.commands = [
      {
        name: 'pr',
        description: 'Show or bind PRs',
        source: 'builtin-command',
      },
    ];
    let resolvePending!: (value: unknown) => void;
    const resolvePr = vi.fn(
      () =>
        new Promise((resolve) => {
          resolvePending = resolve;
        }),
    );
    const updateSessionMetadata = vi.fn().mockResolvedValue({
      sessionId: 'session-1',
      prs: [
        {
          number: 16865,
          url: 'https://github.com/o/r/pull/16865',
          state: 'merged',
        },
      ],
    });
    mockWorkspace.capabilities = {
      ...mockWorkspace.capabilities,
      features: [
        ...(mockWorkspace.capabilities?.features ?? []),
        'workspace_qualified_rest_core',
        'workspace_github_pr_resolve',
      ],
    };
    mockWorkspace.client.workspaceByCwd.mockImplementation(() => ({
      getSessionToolCalls: mockWorkspace.client.getSessionToolCalls,
      getSessionTurnIndexPage: mockWorkspace.client.getSessionTurnIndexPage,
      workspaceGit: vi.fn().mockResolvedValue({ branch: 'main' }),
      workspaceSkills: mockWorkspaceActions.loadSkillsStatus,
      workspaceGitHubPullRequests: vi.fn().mockResolvedValue({
        v: 1,
        workspaceCwd: '/tmp/project',
        available: true,
        pullRequests: [],
      }),
      workspaceGitHubResolvePullRequest: resolvePr,
      updateSessionMetadata,
    }));
    mockWorkspace.client.sessionStatus.mockResolvedValue({
      workspaceCwd: '/tmp/project',
      prs: [],
    });

    const { rerender } = renderApp({});
    await flush();

    act(() => {
      testState.streamingState = 'responding';
      rerender({});
    });

    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('/pr 16865');
      await vi.waitFor(() => {
        expect(resolvePr).toHaveBeenCalled();
      });
    });

    // Simulate switching to session-2 before gh resolves.
    mockConnection.sessionId = 'session-2';
    testState.ownerVersion += 1;
    mockStore.dispatch.mockClear();

    await act(async () => {
      resolvePending({
        v: 1,
        workspaceCwd: '/tmp/project',
        status: 'pr',
        number: 16865,
        url: 'https://github.com/o/r/pull/16865',
        state: 'merged',
      });
      await vi.waitFor(() => {
        expect(updateSessionMetadata).toHaveBeenCalled();
      });
      await flush();
    });

    // Must write ONLY to the captured session-1, never session-2, and must not
    // dispatch status into session-2's transcript.
    expect(updateSessionMetadata).toHaveBeenCalledWith(
      'session-1',
      {
        pr: {
          number: 16865,
          url: 'https://github.com/o/r/pull/16865',
          state: 'merged',
        },
      },
      'client-1',
    );
    expect(mockSessionActions.bindSessionPr).not.toHaveBeenCalled();
    expect(mockStore.dispatch).not.toHaveBeenCalled();
  });

  it('lists bound PRs on bare /pr while streaming without queueing', async () => {
    mockConnection.commands = [
      {
        name: 'pr',
        description: 'Show or bind PRs',
        source: 'builtin-command',
      },
    ];
    mockWorkspace.client.sessionStatus.mockResolvedValue({
      workspaceCwd: '/tmp/project',
      prs: [
        {
          number: 42,
          url: 'https://github.com/o/r/pull/42',
          state: 'open',
        },
      ],
    });
    const { rerender } = renderApp({});
    await flush();

    act(() => {
      testState.streamingState = 'responding';
      rerender({});
    });

    let accepted: boolean | void;
    await act(async () => {
      accepted = testState.latestChatEditorProps?.onSubmit('/pr');
      await vi.waitFor(() => {
        expect(mockStore.dispatch).toHaveBeenCalledWith([
          expect.objectContaining({
            type: 'status',
            promptId: expect.stringMatching(/^local-command:echo:/),
            clearActiveText: false,
            text: 'Bound PRs: #42 (open)\nUsage: /pr [number | url | ~number | unbind <number | url> | depends <delivery-url> (<upstream-url> [--if-empty] | clear)]',
          }),
        ]);
      });
    });

    expect(accepted).toBe(true);
    expect(rawEnqueuePrompt).not.toHaveBeenCalled();
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
    expect(mockStore.appendLocalUserMessage).not.toHaveBeenCalled();
  });

  it('skips the local user echo for /pr during a silent active-prompt gap', async () => {
    mockConnection.commands = [
      {
        name: 'pr',
        description: 'Show or bind PRs',
        source: 'builtin-command',
      },
    ];
    mockWorkspace.client.sessionStatus.mockResolvedValue({
      workspaceCwd: '/tmp/project',
      prs: [],
    });
    const { rerender } = renderApp({});
    await flush();

    act(() => {
      testState.streamingState = 'idle';
      testState.sessionHasActivePrompt = true;
      rerender({});
    });

    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('/pr');
      await vi.waitFor(() => {
        expect(mockStore.dispatch).toHaveBeenCalledWith([
          expect.objectContaining({
            type: 'status',
            promptId: expect.stringMatching(/^local-command:echo:/),
            clearActiveText: false,
            text: 'No PRs bound to this session.\nUsage: /pr [number | url | ~number | unbind <number | url> | depends <delivery-url> (<upstream-url> [--if-empty] | clear)]',
          }),
        ]);
      });
    });

    expect(rawEnqueuePrompt).not.toHaveBeenCalled();
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
    expect(mockStore.appendLocalUserMessage).not.toHaveBeenCalled();
  });

  it('does not intercept /pr when shadowed by a custom command or disabled via slashCommands.disabled', async () => {
    for (const commands of [
      [
        {
          name: 'pr',
          description: 'Custom PR workflow',
          source: 'skill-dir-command' as const,
        },
      ],
      [
        {
          name: 'help',
          description: 'Help',
          source: 'builtin-command' as const,
        },
      ],
    ]) {
      mockSessionActions.sendPrompt.mockClear();
      mockConnection.commands = commands;
      renderApp({});
      await flush();

      await act(async () => {
        testState.latestChatEditorProps?.onSubmit('/pr 42');
        await flush();
      });

      expect(mockSessionActions.bindSessionPr).not.toHaveBeenCalled();
      expect(mockSessionActions.sendPrompt).toHaveBeenCalledWith(
        '/pr 42',
        expect.anything(),
      );
    }
  });

  it('does not intercept /pr when hidden by hiddenSlashCommands', async () => {
    mockConnection.commands = [
      {
        name: 'pr',
        description: 'Show or bind PRs',
        source: 'builtin-command',
      },
    ];
    const updateSessionMetadata = vi.fn();
    mockWorkspace.client.workspaceByCwd.mockImplementation(() => ({
      getSessionToolCalls: mockWorkspace.client.getSessionToolCalls,
      getSessionTurnIndexPage: mockWorkspace.client.getSessionTurnIndexPage,
      workspaceGit: vi.fn().mockResolvedValue({ branch: 'main' }),
      workspaceSkills: mockWorkspaceActions.loadSkillsStatus,
      workspaceGitHubPullRequests: vi.fn().mockResolvedValue({
        v: 1,
        workspaceCwd: '/tmp/project',
        available: true,
        pullRequests: [],
      }),
      workspaceGitHubResolvePullRequest: vi.fn(),
      updateSessionMetadata,
    }));

    renderApp({ hiddenSlashCommands: ['pr'] });
    await flush();

    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('/pr 42');
      await flush();
    });

    expect(updateSessionMetadata).not.toHaveBeenCalled();
    expect(mockSessionActions.sendPrompt).toHaveBeenCalledWith(
      '/pr 42',
      expect.anything(),
    );
  });

  it('falls through to prompt creation for /pr on a session-less New chat draft instead of blocking with noSession toast', async () => {
    const onToast = vi.fn();
    mockConnection.sessionId = undefined;
    mockConnection.commands = [
      {
        name: 'pr',
        description: 'Show or bind PRs',
        source: 'builtin-command',
      },
    ];
    mockSessionActions.createSession.mockImplementation(async () => {
      mockConnection.sessionId = 'session-created';
      return { sessionId: 'session-created' };
    });

    renderApp({ onToast });
    await flush();

    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('/pr 42');
      await vi.waitFor(() => {
        expect(mockSessionActions.sendPrompt).toHaveBeenCalledWith(
          '/pr 42',
          expect.anything(),
        );
      });
    });

    expect(mockSessionActions.createSession).toHaveBeenCalledTimes(1);
    expect(onToast).not.toHaveBeenCalled();
  });

  it('refuses /pr with images, files, or inputAnnotations with an error toast and preserves the draft', async () => {
    const onToast = vi.fn();
    mockConnection.commands = [
      {
        name: 'pr',
        description: 'Show or bind PRs',
        source: 'builtin-command',
      },
    ];
    const updateSessionMetadata = vi.fn();
    mockWorkspace.client.workspaceByCwd.mockImplementation(() => ({
      getSessionToolCalls: mockWorkspace.client.getSessionToolCalls,
      getSessionTurnIndexPage: mockWorkspace.client.getSessionTurnIndexPage,
      workspaceGit: vi.fn().mockResolvedValue({ branch: 'main' }),
      workspaceSkills: mockWorkspaceActions.loadSkillsStatus,
      workspaceGitHubPullRequests: vi.fn().mockResolvedValue({
        v: 1,
        workspaceCwd: '/tmp/project',
        available: true,
        pullRequests: [],
      }),
      workspaceGitHubResolvePullRequest: vi.fn(),
      updateSessionMetadata,
    }));

    renderApp({ onToast });
    await flush();

    const cases: Array<
      [
        string,
        Parameters<
          NonNullable<typeof testState.latestChatEditorProps>['onSubmit']
        >,
      ]
    > = [
      ['image', ['/pr 16865', [{ data: 'abc', media_type: 'image/png' }]]],
      [
        'depends image',
        [
          '/pr depends https://github.com/o/r/pull/2 https://github.com/a/b/pull/3',
          [{ data: 'abc', media_type: 'image/png' }],
        ],
      ],
      [
        'file',
        [
          '/pr 16865',
          undefined,
          [{ name: 'note.txt', media_type: 'text/plain', text: 'abc' }],
        ],
      ],
      [
        'inputAnnotation',
        [
          '/pr 16865',
          undefined,
          undefined,
          undefined,
          {
            inputAnnotations: [
              {
                start: 0,
                end: 6,
                text: '@a.ts',
                type: 'file',
                data: { path: 'a.ts' },
              },
            ],
          },
        ],
      ],
    ];

    for (const [_label, args] of cases) {
      onToast.mockClear();
      let accepted: boolean | void;
      await act(async () => {
        accepted = testState.latestChatEditorProps?.onSubmit(...args);
        await flush();
      });
      expect(accepted).toBe(false);
      expect(onToast).toHaveBeenCalledWith(
        'error',
        'Remove attachments before /pr.',
      );
      expect(updateSessionMetadata).not.toHaveBeenCalled();
      expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
    }
  });

  it('lets host onSlashCommand override built-in /pr before direct execution', async () => {
    mockConnection.commands = [
      {
        name: 'pr',
        description: 'Show or bind PRs',
        source: 'builtin-command',
      },
    ];
    const onSlashCommand = vi.fn(() => true);
    const updateSessionMetadata = vi.fn();
    mockWorkspace.client.workspaceByCwd.mockImplementation(() => ({
      getSessionToolCalls: mockWorkspace.client.getSessionToolCalls,
      getSessionTurnIndexPage: mockWorkspace.client.getSessionTurnIndexPage,
      workspaceGit: vi.fn().mockResolvedValue({ branch: 'main' }),
      workspaceSkills: mockWorkspaceActions.loadSkillsStatus,
      workspaceGitHubPullRequests: vi.fn().mockResolvedValue({
        v: 1,
        workspaceCwd: '/tmp/project',
        available: true,
        pullRequests: [],
      }),
      workspaceGitHubResolvePullRequest: vi.fn(),
      updateSessionMetadata,
    }));

    renderApp({ onSlashCommand });
    await flush();

    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('/pr 42');
      await flush();
    });

    expect(onSlashCommand).toHaveBeenCalledWith({
      command: 'pr',
      args: '42',
      input: '/pr 42',
    });
    expect(updateSessionMetadata).not.toHaveBeenCalled();
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
  });

  it('forwards /pr to the daemon prompt path in standalone and Live sessions without blocking or mutating workspace metadata', async () => {
    mockConnection.commands = [
      {
        name: 'pr',
        description: 'Show or bind PRs',
        source: 'builtin-command',
      },
    ];
    const updateSessionMetadata = vi.fn();
    mockWorkspace.client.workspaceByCwd.mockImplementation(() => ({
      getSessionToolCalls: mockWorkspace.client.getSessionToolCalls,
      getSessionTurnIndexPage: mockWorkspace.client.getSessionTurnIndexPage,
      workspaceGit: vi.fn().mockResolvedValue({ branch: 'main' }),
      workspaceSkills: mockWorkspaceActions.loadSkillsStatus,
      workspaceGitHubPullRequests: vi.fn().mockResolvedValue({
        v: 1,
        workspaceCwd: '/tmp/project',
        available: true,
        pullRequests: [],
      }),
      workspaceGitHubResolvePullRequest: vi.fn(),
      updateSessionMetadata,
    }));

    for (const kind of ['standalone', 'live'] as const) {
      mockSessionActions.sendPrompt.mockClear();
      updateSessionMetadata.mockClear();
      mockConnection.sessionContext = { kind };
      mockConnection.workspaceCwd =
        kind === 'standalone' ? '/tmp/project' : '/tmp/live-session';

      renderApp({});
      await flush();

      await act(async () => {
        testState.latestChatEditorProps?.onSubmit(
          '/pr https://github.com/o/r/pull/42',
        );
        await flush();
      });

      expect(updateSessionMetadata).not.toHaveBeenCalled();
      expect(mockSessionActions.sendPrompt).toHaveBeenCalledWith(
        '/pr https://github.com/o/r/pull/42',
        expect.anything(),
      );
    }
  });

  it('forwards /pr depends from the App call site through the daemon prompt path', async () => {
    mockConnection.commands = [
      {
        name: 'pr',
        description: 'Show or bind PRs',
        source: 'builtin-command',
      },
    ];
    renderApp({});
    await flush();
    await act(async () => {
      testState.latestChatEditorProps?.onSubmit(
        '/pr depends https://github.com/o/r/pull/2 https://github.com/a/b/pull/3',
      );
      await flush();
    });
    expect(mockSessionActions.sendPrompt).toHaveBeenCalledWith(
      '/pr depends https://github.com/o/r/pull/2 https://github.com/a/b/pull/3',
      expect.anything(),
    );
  });

  it('forwards the session managed worktree path and sessionId from App state to workspaceGitHubResolvePullRequest', async () => {
    const worktreePath = '/tmp/project/.qwen/worktrees/feat-pr';
    mockConnection.commands = [
      {
        name: 'pr',
        description: 'Show or bind PRs',
        source: 'builtin-command',
      },
    ];
    mockWorkspace.capabilities = {
      features: [
        'workspace_github_pr_resolve',
        'workspace_qualified_rest_core',
        'session_worktree_handoff_v1',
      ],
      workspaces: [
        { id: 'primary', cwd: '/tmp/project', primary: true, trusted: true },
      ],
    };
    const resolvePr = vi.fn().mockResolvedValue({
      v: 1,
      workspaceCwd: '/tmp/project',
      status: 'pr',
      number: 16865,
      url: 'https://github.com/o/r/pull/16865',
      state: 'open',
    });
    const updateSessionMetadata = vi.fn().mockResolvedValue({
      sessionId: 'session-1',
      prs: [
        {
          number: 16865,
          url: 'https://github.com/o/r/pull/16865',
          state: 'open',
        },
      ],
    });
    mockWorkspace.client.workspaceByCwd.mockImplementation(() => ({
      getSessionToolCalls: mockWorkspace.client.getSessionToolCalls,
      getSessionTurnIndexPage: mockWorkspace.client.getSessionTurnIndexPage,
      workspaceGit: vi.fn().mockResolvedValue({ branch: 'feat-pr' }),
      workspaceSkills: mockWorkspaceActions.loadSkillsStatus,
      workspaceGitHubPullRequests: vi.fn().mockResolvedValue({
        v: 1,
        workspaceCwd: '/tmp/project',
        available: true,
        pullRequests: [],
      }),
      workspaceGitHubResolvePullRequest: resolvePr,
      updateSessionMetadata,
    }));
    // Initial mount populates App's sessionWorktree; the in-command status
    // response omits `worktree` so this pins App's `worktreePath:
    // sessionWorktree?.path` forwarding rather than executeDirectPrCommand's
    // status fallback.
    mockWorkspace.client.sessionStatus
      .mockResolvedValueOnce({
        sessionId: 'session-1',
        workspaceCwd: '/tmp/project',
        worktree: { slug: 'feat-pr', path: worktreePath, branch: 'feat-pr' },
        prs: [],
      })
      .mockResolvedValue({
        sessionId: 'session-1',
        workspaceCwd: '/tmp/project',
        prs: [],
      });

    renderApp({});
    await flush();
    await vi.waitFor(() => {
      expect(testState.latestChatEditorProps?.gitCwd).toBe(worktreePath);
    });

    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('/pr 16865');
      await vi.waitFor(() => {
        expect(updateSessionMetadata).toHaveBeenCalled();
      });
      await flush();
    });

    expect(resolvePr).toHaveBeenCalledWith('16865', worktreePath, 'session-1');
  });

  it('runs /about immediately while streaming and skips the echo', async () => {
    const { rerender } = renderApp({});
    await flush();

    act(() => {
      testState.streamingState = 'responding';
      rerender({});
    });

    let accepted: boolean | void;
    await act(async () => {
      accepted = testState.latestChatEditorProps?.onSubmit('/about');
      await vi.waitFor(() => {
        expect(mockWorkspaceActions.loadPreflight).toHaveBeenCalled();
      });
    });

    expect(accepted).toBe(true);
    expect(mockStore.appendLocalUserMessage).not.toHaveBeenCalled();
    expect(mockStore.dispatch).toHaveBeenCalledWith([
      expect.objectContaining({
        type: 'status',
        clearActiveText: false,
        text: serializeStatusMessage({
          cliVersion: '1.2.3',
          runtime: '',
          platform: '',
          auth: '',
          baseUrl: '',
          model: 'qwen',
          fastModel: 'qwen',
          sessionId: 'session-1',
          sandbox: '',
          proxy: '',
          memoryUsage: '',
        }),
      }),
    ]);
  });

  it.each(['en', 'zh-CN'] as const)(
    'shows Qwen Subscription for status and about in %s',
    async (language) => {
      mockWorkspaceActions.loadProviders.mockResolvedValue({
        current: { authType: 'qwen-subscription' },
      });
      renderApp({ language });
      await flush();

      for (const command of ['/status', '/about']) {
        mockWorkspaceActions.loadPreflight.mockResolvedValue(
          command === '/about'
            ? {
                cells: [
                  { kind: 'auth', detail: { source: 'qwen-subscription' } },
                ],
              }
            : null,
        );
        mockStore.dispatch.mockClear();
        await act(async () => {
          testState.latestChatEditorProps?.onSubmit(command);
          await vi.waitFor(() => {
            expect(mockStore.dispatch).toHaveBeenCalledWith([
              expect.objectContaining({
                type: 'status',
                text: expect.stringContaining('"auth":"Qwen Subscription"'),
              }),
            ]);
          });
        });
      }
    },
  );

  it.each(['/about', '/status'])(
    'does not append a late %s result after switching sessions',
    async (command) => {
      const { rerender } = renderApp({});
      await flush();
      const preflight = deferred<null>();
      mockWorkspaceActions.loadPreflight.mockReturnValueOnce(preflight.promise);
      await act(async () => {
        testState.latestChatEditorProps?.onSubmit(command);
        await Promise.resolve();
      });
      const previousSession = mockConnection.sessionId;
      try {
        act(() => {
          mockConnection.sessionId = 'session-switched';
          testState.ownerVersion += 1;
          rerender({});
        });
        mockStore.dispatch.mockClear();
        await act(async () => {
          preflight.resolve(null);
          await preflight.promise;
        });
        await flush();
        expect(mockStore.dispatch).not.toHaveBeenCalledWith([
          expect.objectContaining({
            clearActiveText: false,
            promptId: expect.stringMatching(/^local-command:/),
          }),
        ]);
      } finally {
        mockConnection.sessionId = previousSession;
      }
    },
  );

  it('finishes an explicitly requested bug report after the session owner changes', async () => {
    const onBugReport = vi.fn();
    renderApp({ onBugReport });
    await flush();
    const preflight = deferred<null>();
    mockWorkspaceActions.loadPreflight.mockReturnValueOnce(preflight.promise);
    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('/bug report title');
      await Promise.resolve();
    });
    expect(mockWorkspaceActions.loadPreflight).toHaveBeenCalled();
    expect(onBugReport).not.toHaveBeenCalled();
    testState.ownerVersion += 1;
    mockStore.dispatch.mockClear();
    await act(async () => {
      preflight.resolve(null);
      await preflight.promise;
    });
    await flush();
    expect(onBugReport).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'report title' }),
    );
    expect(mockStore.dispatch).not.toHaveBeenCalledWith([
      expect.objectContaining({
        type: 'status',
        promptId: expect.stringMatching(/^local-command:/),
      }),
    ]);
  });

  it('echoes /about when idle', async () => {
    renderApp({});
    await flush();

    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('/about');
      await vi.waitFor(() => {
        expect(mockWorkspaceActions.loadPreflight).toHaveBeenCalled();
      });
    });

    expect(mockStore.appendLocalUserMessage).toHaveBeenCalledWith(
      '/about',
      undefined,
      expect.objectContaining({
        source: 'local_command',
        localCommandId: expect.stringMatching(/^local-command:/),
      }),
    );
  });

  it('runs /status immediately while streaming and skips the echo', async () => {
    const { rerender } = renderApp({});
    await flush();

    act(() => {
      testState.streamingState = 'responding';
      rerender({});
    });

    let accepted: boolean | void;
    await act(async () => {
      accepted = testState.latestChatEditorProps?.onSubmit('/status');
      await vi.waitFor(() => {
        expect(mockWorkspaceActions.loadPreflight).toHaveBeenCalled();
      });
    });

    expect(accepted).toBe(true);
    expect(mockStore.appendLocalUserMessage).not.toHaveBeenCalled();
    expect(mockStore.dispatch).toHaveBeenCalledWith([
      expect.objectContaining({
        type: 'status',
        clearActiveText: false,
        text: serializeStatusMessage({
          cliVersion: '1.2.3',
          runtime: '',
          platform: '',
          auth: '',
          baseUrl: '',
          model: 'qwen',
          fastModel: 'qwen',
          sessionId: 'session-1',
          sandbox: '',
          proxy: '',
          memoryUsage: '',
        }),
      }),
    ]);
  });

  it('echoes /status when idle', async () => {
    renderApp({});
    await flush();

    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('/status');
      await vi.waitFor(() => {
        expect(mockWorkspaceActions.loadPreflight).toHaveBeenCalled();
      });
    });

    expect(mockStore.appendLocalUserMessage).toHaveBeenCalledWith(
      '/status',
      undefined,
      expect.objectContaining({
        source: 'local_command',
        localCommandId: expect.stringMatching(/^local-command:/),
      }),
    );
  });

  it.each(['/context', '/context detail', '/context -d'])(
    'runs %s immediately while streaming and skips the echo',
    async (command) => {
      const contextFixture: DaemonSessionContextUsageStatus = {
        v: 1,
        sessionId: 'session-1',
        workspaceCwd: '/tmp/project',
        usage: {
          modelName: 'qwen',
          totalTokens: 1234,
          contextWindowSize: 131072,
          breakdown: {
            systemPrompt: 500,
            builtinTools: 200,
            mcpTools: 0,
            memoryFiles: 50,
            skills: 0,
            messages: 584,
            freeSpace: 129738,
            autocompactBuffer: 0,
          },
          builtinTools: [{ name: 'read_file', tokens: 120 }],
          mcpTools: [],
          memoryFiles: [{ path: 'QWEN.md', tokens: 50 }],
          skills: [],
        },
        formattedText: 'Context usage: 1.2k / 131k tokens',
      };
      mockSessionActions.getContextUsage.mockResolvedValue(contextFixture);
      const { rerender } = renderApp({});
      await flush();

      act(() => {
        testState.streamingState = 'responding';
        rerender({});
      });

      let accepted: boolean | void;
      await act(async () => {
        accepted = testState.latestChatEditorProps?.onSubmit(command);
        await vi.waitFor(() => {
          expect(mockSessionActions.getContextUsage).toHaveBeenCalled();
        });
      });
      expect(mockSessionActions.getContextUsage).toHaveBeenCalledWith({
        detail: command !== '/context',
      });
      expect(accepted).toBe(true);
      expect(mockStore.appendLocalUserMessage).not.toHaveBeenCalled();
      expect(mockStore.dispatch).toHaveBeenCalledWith([
        expect.objectContaining({
          type: 'status',
          clearActiveText: false,
          text: 'Context Usage',
          data: createContextUsageMessageData(contextFixture),
        }),
      ]);
    },
  );

  it('echoes /context when idle', async () => {
    renderApp({});
    await flush();

    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('/context');
      await vi.waitFor(() => {
        expect(mockSessionActions.getContextUsage).toHaveBeenCalled();
      });
    });

    expect(mockStore.appendLocalUserMessage).toHaveBeenCalledWith(
      '/context',
      undefined,
      expect.objectContaining({
        source: 'local_command',
        localCommandId: expect.stringMatching(/^local-command:/),
      }),
    );
  });

  it('reports /stats load failures instead of swallowing them', async () => {
    renderApp({});
    await flush();

    mockSessionActions.getStats.mockRejectedValueOnce(
      new Error('stats unavailable'),
    );
    const consoleError = vi
      .spyOn(console, 'error')
      .mockImplementation(() => {});

    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('/stats');
      await vi.waitFor(() => {
        expect(consoleError).toHaveBeenCalledWith(
          '[web-shell]',
          expect.stringContaining('stats unavailable'),
          expect.anything(),
        );
      });
    });

    consoleError.mockRestore();
  });

  it('reports /about load failures instead of swallowing them', async () => {
    renderApp({});
    await flush();

    mockCollectSystemInfo.mockImplementationOnce(() => {
      throw new Error('status unavailable');
    });
    const consoleError = vi
      .spyOn(console, 'error')
      .mockImplementation(() => {});

    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('/about');
      await vi.waitFor(() => {
        expect(consoleError).toHaveBeenCalledWith(
          '[web-shell]',
          expect.stringContaining('status unavailable'),
          expect.anything(),
        );
      });
    });

    consoleError.mockRestore();
  });
});
