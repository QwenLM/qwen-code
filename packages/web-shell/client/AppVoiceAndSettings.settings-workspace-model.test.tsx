// @vitest-environment jsdom
import {
  mockConnection,
  mockSessionActions,
  mockWorkspace,
  mockWorkspaceActions,
  testState,
  renderApp,
  flush,
  clickSubmit,
} from './test/app-fixture';
import { describe, expect, it, vi } from 'vitest';
import { act, type ReactElement } from 'react';

describe('App Settings workspace model management', () => {
  it('scopes Settings model management to the selected secondary workspace', async () => {
    mockWorkspace.workspaceCwd = '/work/primary';
    mockConnection.workspaceCwd = '/work/primary';
    mockConnection.sessionContext = {
      kind: 'workspace',
      cwd: '/work/primary',
    };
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
    const primaryProviders = [
      {
        kind: 'model_provider',
        authType: 'openai',
        current: true,
        models: [
          {
            modelId: 'primary-only(openai)',
            baseModelId: 'primary-only',
            name: 'Primary Only',
            isCurrent: true,
            isRuntime: false,
          },
        ],
      },
    ] as unknown as typeof testState.providers;
    const secondaryProviders = [
      {
        kind: 'model_provider',
        authType: 'openai',
        current: true,
        models: [
          {
            modelId: 'secondary-only(openai)',
            baseModelId: 'secondary-only',
            name: 'Secondary Only',
            isCurrent: true,
            isRuntime: false,
          },
        ],
      },
    ] as unknown as typeof testState.providers;
    testState.providers = primaryProviders;
    testState.providersByWorkspace['/work/secondary'] = secondaryProviders;
    const primaryConfigs = [
      {
        key: 'cfg-primary',
        authType: 'openai',
        modelId: 'primary-only',
      },
    ];
    const secondaryConfigs = [
      {
        key: 'cfg-secondary',
        authType: 'openai',
        modelId: 'secondary-only',
      },
    ];
    mockWorkspace.client.modelConfigurations = vi
      .fn()
      .mockResolvedValue({ models: primaryConfigs });
    const secondaryModelConfigs = vi
      .fn()
      .mockResolvedValue({ models: secondaryConfigs });
    const secondaryDeleteModel = vi.fn().mockResolvedValue({ deleted: true });
    const baseByCwd =
      mockWorkspace.client.workspaceByCwd.getMockImplementation();
    mockWorkspace.client.workspaceByCwd.mockImplementation((cwd: string) => ({
      ...(baseByCwd ? baseByCwd(cwd) : {}),
      deleteModel:
        cwd === '/work/secondary'
          ? secondaryDeleteModel
          : mockWorkspaceActions.deleteModel,
      modelConfigurations:
        cwd === '/work/secondary'
          ? secondaryModelConfigs
          : vi.fn().mockResolvedValue({ models: [] }),
    }));

    const { container } = renderApp();
    await flush();
    testState.prompt = '/settings';
    await clickSubmit(container);
    await flush();

    expect(testState.latestModelManagement?.providers).toEqual(
      primaryProviders,
    );
    expect(testState.latestModelManagement?.configurations).toEqual(
      primaryConfigs,
    );
    expect(testState.latestModelManagement?.currentModelId).toBe('qwen');
    expect(
      testState.latestModelManagement?.otherWorkspaceNotice,
    ).toBeUndefined();
    const primaryProps = testState.latestModelManagement!;

    const workspaceSelect =
      testState.latestSettingsWorkspaceControl as ReactElement<{
        value: string;
        onValueChange: (cwd: string) => void;
      }>;
    act(() => workspaceSelect.props.onValueChange('/work/secondary'));
    await flush();
    await flush();

    expect(secondaryModelConfigs).toHaveBeenCalledTimes(1);
    expect(testState.latestModelManagement?.providers).toEqual(
      secondaryProviders,
    );
    expect(testState.latestModelManagement?.configurations).toEqual(
      secondaryConfigs,
    );
    expect(testState.latestModelManagement?.currentModelId).toBeUndefined();
    // Catalog mutations stay enabled and reach this workspace through the
    // workspace-qualified routes; only the session's chat model is suppressed.
    expect(testState.latestModelManagement?.allowAdd).toBe(true);
    expect(testState.latestModelManagement?.allowDelete).toBe(true);
    expect(testState.latestModelManagement?.allowSelect).toBe(false);
    expect(testState.latestModelManagement?.selectionDisabled).toBe(true);
    expect(testState.latestModelManagement?.otherWorkspaceNotice).toBe(true);
    expect(testState.latestModelManagement?.suppressCurrent).toBe(true);
    expect(typeof testState.latestModelManagement?.onUpdateContextWindow).toBe(
      'function',
    );
    const secondaryProps = testState.latestModelManagement!;
    expect(secondaryProps.onSelectModel).not.toBe(primaryProps.onSelectModel);
    expect(secondaryProps.onDeleteModel).not.toBe(primaryProps.onDeleteModel);
    expect(secondaryProps.onAddModel).not.toBe(primaryProps.onAddModel);

    mockSessionActions.setModel.mockClear();
    mockWorkspaceActions.deleteModel.mockClear();
    secondaryDeleteModel.mockClear();
    act(() => {
      secondaryProps.onSelectModel?.('secondary-only(openai)');
    });
    await flush();
    expect(mockSessionActions.setModel).not.toHaveBeenCalled();

    await act(async () => {
      await secondaryProps.onDeleteModel?.({
        authType: 'openai',
        modelId: 'secondary-only',
      });
    });
    await flush();
    expect(mockWorkspaceActions.deleteModel).not.toHaveBeenCalled();
    expect(secondaryDeleteModel).toHaveBeenCalledExactlyOnceWith({
      authType: 'openai',
      modelId: 'secondary-only',
    });

    const nextWorkspaceSelect =
      testState.latestSettingsWorkspaceControl as ReactElement<{
        value: string;
        onValueChange: (cwd: string) => void;
      }>;
    act(() => nextWorkspaceSelect.props.onValueChange('/work/primary'));
    await flush();

    expect(testState.latestModelManagement?.providers).toEqual(
      primaryProviders,
    );
    expect(testState.latestModelManagement?.configurations).toEqual(
      primaryConfigs,
    );
    expect(testState.latestModelManagement?.currentModelId).toBe('qwen');
    expect(
      testState.latestModelManagement?.otherWorkspaceNotice,
    ).toBeUndefined();
  });
});
