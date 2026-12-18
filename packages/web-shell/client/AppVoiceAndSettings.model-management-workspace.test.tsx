// @vitest-environment jsdom
/**
 * Multi-workspace Settings → Model management tests covering:
 * - secondary workspace providers/configurations targeting
 * - scoped context-window PATCH and DELETE routing + reload
 * - Current column disabled semantics for secondary workspaces, write-blocked sessions,
 *   and welcome screen pre-selection
 */
import {
  mockConnection,
  mockSessionActions,
  mockWorkspace,
  mockWorkspaceActions,
  testState,
  providersReload,
  secondaryProvidersReload,
  secondarySettingsReload,
  renderApp,
  flush,
  clickSubmit,
} from './test/app-fixture';
import { describe, expect, it, vi } from 'vitest';
import { act, type ReactElement } from 'react';
import type { ModelManagementProps } from './components/messages/ModelManagementSection';

function configureMultiWorkspace() {
  mockWorkspace.workspaceCwd = '/work/primary';
  mockConnection.workspaceCwd = '/work/primary';
  mockConnection.sessionId = 'sess-primary';
  mockConnection.currentModel = 'primary-only(openai)';
  mockConnection.sessionContext = { kind: 'workspace', cwd: '/work/primary' };
  mockWorkspace.capabilities = {
    workspaceCwd: '/work/primary',
    features: ['workspace_settings', 'workspace_qualified_rest_core'],
    workspaces: [
      { id: 'primary', cwd: '/work/primary', primary: true, trusted: true },
      {
        id: 'secondary',
        cwd: '/work/secondary',
        primary: false,
        trusted: true,
      },
    ],
  } as typeof mockWorkspace.capabilities;
  testState.providers = [
    {
      kind: 'model_provider',
      authType: 'openai',
      current: true,
      models: [
        {
          modelId: 'primary-only(openai)',
          baseModelId: 'primary-only',
          name: 'Primary Only',
          configurationKey: 'cfg-primary',
          isCurrent: true,
        },
      ],
    } as unknown as (typeof testState.providers)[number],
  ];
  testState.providersByWorkspace['/work/secondary'] = [
    {
      kind: 'model_provider',
      authType: 'openai',
      current: true,
      models: [
        {
          modelId: 'secondary-only(openai)',
          baseModelId: 'secondary-only',
          name: 'Secondary Only',
          configurationKey: 'cfg-secondary',
          isCurrent: true,
        },
      ],
    } as unknown as (typeof testState.providers)[number],
  ];
  mockWorkspace.client.modelConfigurations = vi.fn().mockResolvedValue({
    models: [
      {
        key: 'cfg-primary',
        modelId: 'primary-only',
        authType: 'openai',
      },
    ],
  });
  const secondaryModelConfigs = vi.fn().mockResolvedValue({
    models: [
      {
        key: 'cfg-secondary',
        modelId: 'secondary-only',
        authType: 'openai',
      },
    ],
  });
  const secondaryUpdateConfig = vi.fn().mockResolvedValue({
    updated: true,
    key: 'cfg-secondary-next',
    requiresRestart: true,
    runtimeSync: { status: 'applied' },
  });
  const secondaryTestConnection = vi.fn().mockResolvedValue({
    ok: true,
    code: 'ok',
    httpStatus: 200,
    latencyMs: 31,
    message: 'Connection succeeded.',
  });
  const secondaryDeleteModel = vi.fn().mockResolvedValue({
    removed: true,
    clearedActiveModel: false,
    requiresRestart: false,
    runtimeSync: { status: 'applied' },
  });
  const baseByCwd = mockWorkspace.client.workspaceByCwd.getMockImplementation();
  mockWorkspace.client.workspaceByCwd.mockImplementation((cwd: string) => ({
    ...(baseByCwd ? baseByCwd(cwd) : {}),
    modelConfigurations:
      cwd === '/work/secondary'
        ? secondaryModelConfigs
        : vi.fn().mockResolvedValue({ models: [] }),
    updateModelConfiguration:
      cwd === '/work/secondary'
        ? secondaryUpdateConfig
        : vi.fn().mockResolvedValue({ updated: true, requiresRestart: true }),
    updateModelContextWindow:
      cwd === '/work/secondary'
        ? (key: string, contextWindowSize: number | null) =>
            secondaryUpdateConfig(key, { contextWindowSize })
        : vi.fn().mockResolvedValue({ updated: true, requiresRestart: true }),
    testModelConnection:
      cwd === '/work/secondary'
        ? secondaryTestConnection
        : vi.fn().mockResolvedValue({ ok: true, code: 'ok', message: 'ok' }),
    deleteModel:
      cwd === '/work/secondary'
        ? secondaryDeleteModel
        : vi
            .fn()
            .mockResolvedValue({ removed: true, clearedActiveModel: false }),
  }));
  return {
    secondaryModelConfigs,
    secondaryUpdateConfig,
    secondaryTestConnection,
    secondaryDeleteModel,
  };
}

describe('App Settings → Model multi-workspace management', () => {
  it('loads secondary workspace providers/configurations, routes PATCH/POST test/DELETE to secondary, reloads on auth close, and blocks session switching', async () => {
    const {
      secondaryModelConfigs,
      secondaryUpdateConfig,
      secondaryTestConnection,
      secondaryDeleteModel,
    } = configureMultiWorkspace();
    const primaryUpdateConfig = vi
      .fn()
      .mockResolvedValue({ updated: true, requiresRestart: true });
    const primaryTestConnection = vi
      .fn()
      .mockResolvedValue({ ok: true, code: 'ok', message: 'ok' });
    mockWorkspace.client.updateModelConfiguration = primaryUpdateConfig;
    mockWorkspace.client.testModelConnection = primaryTestConnection;

    const { container } = renderApp();
    await flush();
    testState.prompt = '/settings';
    await clickSubmit(container);
    await flush();

    // Primary workspace view: displays primary providers and allows switching.
    let modelProps = testState.latestModelManagement as ModelManagementProps;
    expect(modelProps.providers[0]?.models[0]?.modelId).toBe(
      'primary-only(openai)',
    );
    expect(modelProps.currentModelId).toBe('primary-only(openai)');
    expect(modelProps.selectionDisabled).toBe(false);
    expect(Array.isArray(modelProps.workspaceSettings)).toBe(true);

    // Manual refresh on primary workspace reloads only primary providers + modelConfigurations and bumps catalogVersion.
    const primaryVersionBeforeRefresh = modelProps.catalogVersion ?? 0;
    providersReload.mockClear();
    secondaryProvidersReload.mockClear();
    (
      mockWorkspace.client.modelConfigurations as ReturnType<typeof vi.fn>
    ).mockClear();
    secondaryModelConfigs.mockClear();
    await act(async () => {
      await modelProps.onRefreshModels?.();
    });
    await flush();
    expect(providersReload).toHaveBeenCalledTimes(1);
    expect(secondaryProvidersReload).not.toHaveBeenCalled();
    expect(mockWorkspace.client.modelConfigurations).toHaveBeenCalledTimes(1);
    expect(secondaryModelConfigs).not.toHaveBeenCalled();
    expect(
      (testState.latestModelManagement as ModelManagementProps).catalogVersion,
    ).toBeGreaterThan(primaryVersionBeforeRefresh);

    // Switch Settings workspace selector to secondary workspace.
    const workspaceSelect =
      testState.latestSettingsWorkspaceControl as ReactElement<{
        value: string;
        onValueChange: (cwd: string) => void;
      }>;
    act(() => workspaceSelect.props.onValueChange('/work/secondary'));
    await flush();

    modelProps = testState.latestModelManagement as ModelManagementProps;
    expect(modelProps.providers[0]?.models[0]?.modelId).toBe(
      'secondary-only(openai)',
    );
    expect(modelProps.configurations?.map((c) => c.key)).toEqual([
      'cfg-secondary',
    ]);
    // Never leaks Workspace A's active session model into Workspace B.
    expect(modelProps.currentModelId).toBeUndefined();
    expect(modelProps.selectionDisabled).toBe(true);
    expect(modelProps.selectionHint).toContain('active session workspace');

    // Manual refresh on secondary workspace reloads only secondary providers + configurations and bumps catalogVersion.
    const secondaryVersionBeforeRefresh = modelProps.catalogVersion ?? 0;
    providersReload.mockClear();
    secondaryProvidersReload.mockClear();
    (
      mockWorkspace.client.modelConfigurations as ReturnType<typeof vi.fn>
    ).mockClear();
    secondaryModelConfigs.mockClear();
    await act(async () => {
      await modelProps.onRefreshModels?.();
    });
    await flush();
    expect(secondaryProvidersReload).toHaveBeenCalledTimes(1);
    expect(providersReload).not.toHaveBeenCalled();
    expect(secondaryModelConfigs).toHaveBeenCalledTimes(1);
    expect(mockWorkspace.client.modelConfigurations).not.toHaveBeenCalled();
    expect(
      (testState.latestModelManagement as ModelManagementProps).catalogVersion,
    ).toBeGreaterThan(secondaryVersionBeforeRefresh);

    // Selecting a row in Workspace B never switches Workspace A's chat session.
    act(() => modelProps.onSelectModel('secondary-only(openai)'));
    await flush();
    expect(mockSessionActions.setModel).not.toHaveBeenCalled();

    // In-place PATCH targets /work/secondary, not primary, and bumps catalogVersion.
    const versionBeforePatch = modelProps.catalogVersion ?? 0;
    secondaryModelConfigs.mockClear();
    secondarySettingsReload.mockClear();
    await act(async () => {
      await modelProps.onUpdateConfiguration?.('cfg-secondary', {
        name: 'Secondary Renamed',
        contextWindowSize: 65536,
      });
    });
    await flush();
    expect(secondaryUpdateConfig).toHaveBeenCalledExactlyOnceWith(
      'cfg-secondary',
      { name: 'Secondary Renamed', contextWindowSize: 65536 },
    );
    expect(primaryUpdateConfig).not.toHaveBeenCalled();
    expect(secondaryModelConfigs).toHaveBeenCalledTimes(1);
    expect(secondarySettingsReload).not.toHaveBeenCalled();
    expect(
      (testState.latestModelManagement as ModelManagementProps).catalogVersion,
    ).toBeGreaterThan(versionBeforePatch);

    // On-demand connection test targets /work/secondary, never primary.
    await act(async () => {
      await modelProps.onTestConnection?.('cfg-secondary-next');
    });
    expect(secondaryTestConnection).toHaveBeenCalledExactlyOnceWith(
      'cfg-secondary-next',
    );
    expect(primaryTestConnection).not.toHaveBeenCalled();

    // Model DELETE targets /work/secondary, not primary, and reloads secondary catalogs.
    const versionBeforeDelete =
      (testState.latestModelManagement as ModelManagementProps)
        .catalogVersion ?? 0;
    secondaryModelConfigs.mockClear();
    secondarySettingsReload.mockClear();
    act(() => {
      (testState.latestModelManagement as ModelManagementProps).onDeleteModel({
        key: 'cfg-secondary',
        authType: 'openai',
        modelId: 'secondary-only',
      });
    });
    await flush();
    expect(secondaryDeleteModel).toHaveBeenCalledExactlyOnceWith({
      key: 'cfg-secondary',
      authType: 'openai',
      modelId: 'secondary-only',
    });
    expect(mockWorkspaceActions.deleteModel).not.toHaveBeenCalled();
    expect(secondaryModelConfigs).toHaveBeenCalledTimes(1);
    expect(secondarySettingsReload).toHaveBeenCalledTimes(1);
    expect(
      (testState.latestModelManagement as ModelManagementProps).catalogVersion,
    ).toBeGreaterThan(versionBeforeDelete);

    // Opening and closing "+ Add Model" reloads secondary catalogs so user-scope additions appear.
    const versionBeforeAuth =
      (testState.latestModelManagement as ModelManagementProps)
        .catalogVersion ?? 0;
    secondaryModelConfigs.mockClear();
    secondarySettingsReload.mockClear();
    act(() => {
      (testState.latestModelManagement as ModelManagementProps).onAddModel();
    });
    await flush();
    const closeAuth = container.querySelector<HTMLButtonElement>(
      '[data-testid="auth-dialog-close"]',
    );
    expect(closeAuth).not.toBeNull();
    act(() => closeAuth?.click());
    await flush();
    expect(secondaryModelConfigs).toHaveBeenCalledTimes(1);
    expect(secondarySettingsReload).toHaveBeenCalledTimes(1);
    expect(
      (testState.latestModelManagement as ModelManagementProps).catalogVersion,
    ).toBeGreaterThan(versionBeforeAuth);
  });

  it('disables switching with feedback when session writes are blocked and clarifies welcome pre-selection when no session is active', async () => {
    configureMultiWorkspace();
    const { container, rerender, unmount } = renderApp();
    await flush();
    testState.prompt = '/settings';
    await clickSubmit(container);
    await flush();

    mockConnection.loadingTranscript = true;
    rerender();
    await flush();

    const blockedProps =
      testState.latestModelManagement as ModelManagementProps;
    expect(blockedProps.selectionDisabled).toBe(true);
    expect(blockedProps.selectionHint).toContain('loading or syncing');
    act(() => blockedProps.onSelectModel('primary-only(openai)'));
    await flush();
    expect(mockSessionActions.setModel).not.toHaveBeenCalled();
    unmount();

    // Welcome screen: no active sessionId, idle.
    mockConnection.loadingTranscript = false;
    mockConnection.sessionId = undefined;
    const welcome = renderApp();
    await flush();
    testState.prompt = '/settings';
    await clickSubmit(welcome.container);
    await flush();

    const welcomeProps =
      testState.latestModelManagement as ModelManagementProps;
    expect(welcomeProps.selectionDisabled).toBe(false);
    expect(welcomeProps.selectionHint).toContain('settings.json');
  });
});
