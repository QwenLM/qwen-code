// @vitest-environment jsdom
/**
 * Settings workspace routing for the model sub-dialogs. Split out of
 * AppVoiceAndSettings.test.tsx so that file stays under the test-file size ceiling.
 */
import {
  voiceWorkspaceStatus,
  mockConnection,
  mockSessionActions,
  mockWorkspace,
  testState,
  settingsReload,
  secondarySettingsReload,
  settingsSetValue,
  rootWorkspaceVoice,
  qualifiedWorkspaceVoice,
  qualifiedSetWorkspaceSetting,
  renderApp,
  flush,
  clickSubmit,
} from './test/app-fixture';
import { describe, expect, it, vi } from 'vitest';
import { act, type ReactElement } from 'react';
import type { DaemonSettingDescriptor } from '@qwen-code/sdk/daemon';

describe('App Settings workspace routing', () => {
  it('routes model sub-dialogs and liveSetup to the selected secondary workspace in Settings', async () => {
    mockWorkspace.workspaceCwd = '/work/primary';
    mockConnection.workspaceCwd = '/work/primary';
    mockConnection.sessionContext = {
      kind: 'workspace',
      cwd: '/work/primary',
    };
    mockWorkspace.capabilities = {
      workspaceCwd: '/work/primary',
      features: [
        'workspace_settings',
        'workspace_qualified_rest_core',
        'workspace_qualified_voice',
        'live_setup',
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

    const makeModelSetting = (
      key: string,
      workspaceVal: string,
      userVal?: string,
    ): DaemonSettingDescriptor => ({
      key,
      type: 'string',
      label: key,
      category: 'Model',
      requiresRestart: false,
      default: '',
      values: {
        effective: workspaceVal,
        workspace: workspaceVal,
        ...(userVal !== undefined ? { user: userVal } : {}),
      },
    });

    testState.settings = [
      makeModelSetting('fastModel', 'primary-fast'),
      makeModelSetting('visionModel', 'openai:primary-vision'),
      makeModelSetting('voiceModel', 'primary-voice'),
      makeModelSetting('imageModel', 'openai:primary-image'),
      makeModelSetting('modelFallbacks', 'primary-fb'),
      makeModelSetting('advisorModel', '', 'openai:user-advisor'),
    ];
    testState.settingsByWorkspace['/work/secondary'] = [
      makeModelSetting('fastModel', 'secondary-fast'),
      makeModelSetting('visionModel', 'openai:secondary-vision'),
      makeModelSetting('voiceModel', 'secondary-voice'),
      makeModelSetting('imageModel', 'openai:secondary-image'),
      makeModelSetting('videoModel', 'openai:secondary-video'),
      makeModelSetting('modelFallbacks', 'secondary-fb-1,secondary-fb-2'),
      makeModelSetting('advisorModel', '', 'openai:user-advisor'),
    ];

    const secondarySetWorkspaceSetting = vi
      .fn()
      .mockResolvedValue({ requiresRestart: false });
    const secondaryImageModelConfigurations = vi.fn().mockResolvedValue({
      models: [
        {
          modelId: 'qwen-image-2',
          imageModel: 'openai:qwen-image-2',
          authType: 'openai',
          name: 'Qwen Image 2',
        },
      ],
    });
    const secondaryModelConfigurations = vi.fn().mockResolvedValue({
      models: [
        {
          key: 'video',
          authType: 'qwen-subscription',
          purpose: 'video',
          modelId: 'movie',
          videoModel: 'qwen-subscription:movie',
        },
        {
          key: 'cfg-1',
          modelId: 'advisor-pro',
          authType: 'openai',
          advisorModel: 'openai:advisor-pro',
        },
      ],
    });
    const baseWorkspaceByCwd =
      mockWorkspace.client.workspaceByCwd.getMockImplementation();
    mockWorkspace.client.workspaceByCwd.mockImplementation((cwd: string) => ({
      ...(baseWorkspaceByCwd ? baseWorkspaceByCwd(cwd) : {}),
      setWorkspaceSetting:
        cwd === '/work/secondary'
          ? secondarySetWorkspaceSetting
          : vi.fn().mockResolvedValue({ requiresRestart: false }),
      imageModelConfigurations:
        cwd === '/work/secondary'
          ? secondaryImageModelConfigurations
          : vi.fn().mockResolvedValue({ models: [] }),
      modelConfigurations:
        cwd === '/work/secondary'
          ? secondaryModelConfigurations
          : vi.fn().mockResolvedValue({ models: [] }),
    }));

    // User-scope advisor reads the session catalog, so seed it there.
    mockWorkspace.client.modelConfigurations = vi.fn().mockResolvedValue({
      models: [
        {
          key: 'cfg-1',
          modelId: 'advisor-pro',
          authType: 'openai',
          advisorModel: 'openai:advisor-pro',
        },
      ],
    });
    testState.providers = [
      {
        authType: 'openai',
        models: [
          {
            modelId: 'advisor-pro',
            configurationKey: 'cfg-1',
          },
        ],
      } as unknown as (typeof testState.providers)[number],
    ];
    // The scoped picker must offer the secondary catalog, so seed it: the
    // fixture no longer falls back to the session payload for an unseeded cwd.
    testState.providersByWorkspace['/work/secondary'] = [
      {
        authType: 'openai',
        models: [{ modelId: 'secondary-only(openai)' }],
      } as unknown as (typeof testState.providers)[number],
    ];

    const { container } = renderApp();
    await flush();
    testState.prompt = '/settings';
    await clickSubmit(container);
    await flush();

    // Primary settings panel starts with liveSetup wired.
    expect(testState.latestSettingsState?.liveSetup).toBeDefined();

    // Switch Settings workspaceControl to /work/secondary.
    const workspaceSelect =
      testState.latestSettingsWorkspaceControl as ReactElement<{
        value: string;
        onValueChange: (cwd: string) => void;
      }>;
    act(() => workspaceSelect.props.onValueChange('/work/secondary'));
    await flush();

    // Secondary bridge must preserve liveSetup instead of dropping it.
    expect(testState.latestSettingsState?.liveSetup).toBeDefined();

    // 1) fastModel in workspace scope: reads secondary, writes via workspaceByCwd,
    //    reloads secondary, does NOT close Settings or send /model --fast to chat.
    mockSessionActions.sendPrompt.mockClear();
    settingsSetValue.mockClear();
    secondarySettingsReload.mockClear();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="open-fast-model"]')
        ?.click();
      await Promise.resolve();
    });
    const fastPicker = container.querySelector<HTMLButtonElement>(
      '[data-testid="model-select"]',
    );
    expect(fastPicker?.getAttribute('data-current-model-id')).toBe(
      'secondary-fast',
    );
    await act(async () => {
      fastPicker?.click();
      await Promise.resolve();
    });
    await flush();
    expect(secondarySetWorkspaceSetting).toHaveBeenCalledWith(
      'workspace',
      'fastModel',
      'fast-model-x',
    );
    expect(secondarySettingsReload).toHaveBeenCalledTimes(1);
    expect(settingsSetValue).not.toHaveBeenCalled();
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
    expect(
      container.querySelector('[data-testid="settings-message"]'),
    ).not.toBeNull();

    // 2) modelFallbacks in workspace scope: reads secondary, writes secondary, reloads secondary.
    secondarySetWorkspaceSetting.mockClear();
    secondarySettingsReload.mockClear();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="open-modelFallbacks-workspace"]',
        )
        ?.click();
      await Promise.resolve();
    });
    const fallbacksConfirm = container.querySelector<HTMLButtonElement>(
      '[data-testid="fallbacks-confirm"]',
    );
    expect(fallbacksConfirm?.getAttribute('data-current-fallbacks')).toBe(
      JSON.stringify(['secondary-fb-1', 'secondary-fb-2']),
    );
    await act(async () => {
      fallbacksConfirm?.click();
      await Promise.resolve();
    });
    await flush();
    expect(secondarySetWorkspaceSetting).toHaveBeenCalledWith(
      'workspace',
      'modelFallbacks',
      'fast-model-x',
    );
    expect(secondarySettingsReload).toHaveBeenCalledTimes(1);
    expect(settingsSetValue).not.toHaveBeenCalled();

    // 3) visionModel in workspace scope: reads secondary, writes secondary, reloads secondary.
    secondarySetWorkspaceSetting.mockClear();
    secondarySettingsReload.mockClear();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="open-visionModel-workspace"]',
        )
        ?.click();
      await Promise.resolve();
    });
    const visionPicker = container.querySelector<HTMLButtonElement>(
      '[data-testid="model-select"]',
    );
    expect(visionPicker?.getAttribute('data-current-model-id')).toBe(
      'secondary-vision(openai)',
    );
    // The offered catalog must be the secondary one, and the write must carry
    // the ACP id actually offered — not a manufactured id no catalog contains.
    expect(visionPicker?.getAttribute('data-models')).toContain(
      'secondary-only(openai)',
    );
    expect(visionPicker?.getAttribute('data-models')).not.toContain(
      'advisor-pro',
    );
    await act(async () => {
      visionPicker?.click();
      await Promise.resolve();
    });
    await flush();
    expect(secondarySetWorkspaceSetting).toHaveBeenCalledWith(
      'workspace',
      'visionModel',
      'openai:secondary-only',
    );
    expect(secondarySettingsReload).toHaveBeenCalledTimes(1);
    expect(settingsSetValue).not.toHaveBeenCalled();

    // 4) imageModel in workspace scope: loads catalog for /work/secondary, reads secondary,
    //    writes secondary, reloads secondary.
    secondarySetWorkspaceSetting.mockClear();
    secondarySettingsReload.mockClear();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="open-imageModel-workspace"]',
        )
        ?.click();
      await Promise.resolve();
    });
    await flush();
    expect(secondaryImageModelConfigurations).toHaveBeenCalled();
    const imagePicker = container.querySelector<HTMLButtonElement>(
      '[data-testid="model-select"]',
    );
    expect(imagePicker?.getAttribute('data-current-model-id')).toBe(
      'openai:secondary-image',
    );
    expect(JSON.parse(imagePicker!.getAttribute('data-models')!)).toMatchObject(
      [
        { id: '' },
        { id: 'openai:secondary-image', disabled: true },
        { id: 'openai:qwen-image-2' },
      ],
    );
    await act(async () => {
      imagePicker?.click();
      await Promise.resolve();
    });
    await flush();
    expect(secondarySetWorkspaceSetting).toHaveBeenCalledWith(
      'workspace',
      'imageModel',
      'openai:qwen-image-2',
    );
    expect(secondarySettingsReload).toHaveBeenCalledTimes(1);
    expect(settingsSetValue).not.toHaveBeenCalled();

    secondarySetWorkspaceSetting.mockClear();
    secondarySettingsReload.mockClear();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="open-videoModel-workspace"]',
        )
        ?.click();
      await Promise.resolve();
    });
    await flush();
    expect(secondaryModelConfigurations).toHaveBeenCalledWith('video');
    const videoPicker = container.querySelector<HTMLButtonElement>(
      '[data-testid="model-select"]',
    );
    expect(videoPicker?.getAttribute('data-current-model-id')).toBe(
      'openai:secondary-video',
    );
    expect(JSON.parse(videoPicker!.getAttribute('data-models')!)).toMatchObject(
      [
        { id: '' },
        { id: 'openai:secondary-video', disabled: true },
        { id: 'qwen-subscription:movie' },
      ],
    );
    await act(async () => {
      videoPicker?.click();
      await Promise.resolve();
    });
    await flush();
    expect(secondarySetWorkspaceSetting).toHaveBeenCalledWith(
      'workspace',
      'videoModel',
      'qwen-subscription:movie',
    );
    expect(secondarySettingsReload).toHaveBeenCalledTimes(1);
    expect(settingsSetValue).not.toHaveBeenCalled();

    // 5) voiceModel in workspace scope: routes through secondary voice target, reads secondary,
    //    writes secondary via workspaceById, reloads secondary.
    rootWorkspaceVoice.mockClear();
    qualifiedWorkspaceVoice.mockClear();
    qualifiedSetWorkspaceSetting.mockClear();
    secondarySettingsReload.mockClear();
    qualifiedWorkspaceVoice.mockResolvedValue(
      voiceWorkspaceStatus('/work/secondary'),
    );
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="open-voice-model"]')
        ?.click();
      await Promise.resolve();
    });
    await flush();
    expect(mockWorkspace.client.workspaceById).toHaveBeenCalledWith(
      'secondary',
    );
    expect(qualifiedWorkspaceVoice).toHaveBeenCalledWith(undefined, {
      refreshModels: true,
    });
    expect(rootWorkspaceVoice).not.toHaveBeenCalled();
    const voicePicker = container.querySelector<HTMLButtonElement>(
      '[data-testid="model-select"]',
    );
    expect(voicePicker?.getAttribute('data-current-model-id')).toBe(
      'secondary-voice',
    );
    await act(async () => {
      voicePicker?.click();
      await Promise.resolve();
    });
    await flush();
    expect(qualifiedSetWorkspaceSetting).toHaveBeenCalledWith(
      'workspace',
      'voiceModel',
      'qwen3-asr-flash',
    );
    expect(secondarySettingsReload).toHaveBeenCalledTimes(1);
    expect(settingsSetValue).not.toHaveBeenCalled();

    // 6) advisorModel in user scope: writes global user scope and reloads both secondary and primary.
    settingsSetValue.mockClear();
    settingsReload.mockClear();
    secondarySettingsReload.mockClear();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="open-advisorModel-user"]',
        )
        ?.click();
      await Promise.resolve();
    });
    await flush();
    const advisorPicker = container.querySelector<HTMLButtonElement>(
      '[data-testid="model-select"]',
    );
    expect(advisorPicker?.getAttribute('data-current-model-id')).toBe(
      'openai:user-advisor',
    );
    await act(async () => {
      advisorPicker?.click();
      await Promise.resolve();
    });
    await flush();
    expect(settingsSetValue).toHaveBeenCalledWith(
      'user',
      'advisorModel',
      'openai:advisor-pro',
    );
    expect(secondarySettingsReload).toHaveBeenCalledTimes(1);
    expect(settingsReload).toHaveBeenCalledTimes(1);
  });

  it('routes model sub-dialogs to primary when a secondary session switches Settings to primary', async () => {
    mockWorkspace.workspaceCwd = '/work/primary';
    mockConnection.workspaceCwd = '/work/secondary';
    mockConnection.sessionContext = {
      kind: 'workspace',
      cwd: '/work/secondary',
    };
    mockWorkspace.capabilities = {
      workspaceCwd: '/work/primary',
      features: [
        'workspace_settings',
        'workspace_qualified_rest_core',
        'workspace_qualified_voice',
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
    testState.settingsByWorkspace['/work/primary'] = [
      {
        key: 'voiceModel',
        type: 'string',
        label: 'Voice Model',
        category: 'Model',
        requiresRestart: false,
        default: '',
        values: { effective: 'primary-voice', workspace: 'primary-voice' },
      },
    ];
    rootWorkspaceVoice.mockResolvedValue(voiceWorkspaceStatus('/work/primary'));

    const { container } = renderApp();
    await flush();
    testState.prompt = '/settings';
    await clickSubmit(container);
    await flush();

    const workspaceSelect =
      testState.latestSettingsWorkspaceControl as ReactElement<{
        value: string;
        onValueChange: (cwd: string) => void;
      }>;
    act(() => workspaceSelect.props.onValueChange('/work/primary'));
    await flush();

    rootWorkspaceVoice.mockClear();
    qualifiedWorkspaceVoice.mockClear();
    settingsSetValue.mockClear();
    settingsReload.mockClear();
    secondarySettingsReload.mockClear();
    qualifiedSetWorkspaceSetting.mockClear();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="open-voice-model"]')
        ?.click();
      await Promise.resolve();
    });
    await flush();
    expect(rootWorkspaceVoice).toHaveBeenCalledWith(undefined, {
      refreshModels: true,
    });
    expect(qualifiedWorkspaceVoice).not.toHaveBeenCalled();
    const voicePicker = container.querySelector<HTMLButtonElement>(
      '[data-testid="model-select"]',
    );
    expect(voicePicker?.getAttribute('data-current-model-id')).toBe(
      'primary-voice',
    );
    await act(async () => {
      voicePicker?.click();
      await Promise.resolve();
    });
    await flush();
    expect(settingsSetValue).toHaveBeenCalledWith(
      'workspace',
      'voiceModel',
      'qwen3-asr-flash',
    );
    expect(qualifiedSetWorkspaceSetting).not.toHaveBeenCalled();
    expect(secondarySettingsReload).toHaveBeenCalledTimes(1);
    expect(settingsReload).toHaveBeenCalledTimes(1);

    // A workspace-scope fastModel pick for the primary target must refresh the
    // primary settings too: the write went through the qualified client, so the
    // legacy primary cache would otherwise stay stale.
    const primarySetWorkspaceSetting = vi
      .fn()
      .mockResolvedValue({ requiresRestart: false });
    const baseByCwd =
      mockWorkspace.client.workspaceByCwd.getMockImplementation();
    mockWorkspace.client.workspaceByCwd.mockImplementation((cwd: string) => ({
      ...(baseByCwd ? baseByCwd(cwd) : {}),
      setWorkspaceSetting:
        cwd === '/work/primary'
          ? primarySetWorkspaceSetting
          : vi.fn().mockResolvedValue({ requiresRestart: false }),
    }));
    settingsSetValue.mockClear();
    settingsReload.mockClear();
    secondarySettingsReload.mockClear();
    mockSessionActions.sendPrompt.mockClear();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="open-fast-model"]')
        ?.click();
      await Promise.resolve();
    });
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="model-select"]')
        ?.click();
      await Promise.resolve();
    });
    await flush();

    expect(primarySetWorkspaceSetting).toHaveBeenCalledWith(
      'workspace',
      'fastModel',
      'fast-model-x',
    );
    expect(settingsSetValue).not.toHaveBeenCalled();
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
    expect(settingsReload).toHaveBeenCalledTimes(1);
    expect(secondarySettingsReload).toHaveBeenCalledTimes(1);
  });

  it('closes an open model sub-dialog without writing when the Settings workspace changes', async () => {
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
        { id: 'third', cwd: '/work/third', primary: false, trusted: true },
      ],
    } as typeof mockWorkspace.capabilities;

    const { container } = renderApp();
    await flush();
    testState.prompt = '/settings';
    await clickSubmit(container);
    await flush();

    const workspaceSelect = () =>
      testState.latestSettingsWorkspaceControl as ReactElement<{
        value: string;
        onValueChange: (cwd: string) => void;
      }>;
    act(() => workspaceSelect().props.onValueChange('/work/secondary'));
    await flush();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="open-fast-model"]')
        ?.click();
      await Promise.resolve();
    });
    expect(
      container.querySelector('[data-testid="model-select"]'),
    ).not.toBeNull();

    const secondarySetWorkspaceSetting = vi
      .fn()
      .mockResolvedValue({ requiresRestart: false });
    const baseByCwd =
      mockWorkspace.client.workspaceByCwd.getMockImplementation();
    mockWorkspace.client.workspaceByCwd.mockImplementation((cwd: string) => ({
      ...(baseByCwd ? baseByCwd(cwd) : {}),
      setWorkspaceSetting: secondarySetWorkspaceSetting,
    }));
    settingsSetValue.mockClear();

    // Switching the Settings workspace while the picker is open must close it:
    // the pending selection belongs to the workspace it was opened for.
    act(() => workspaceSelect().props.onValueChange('/work/third'));
    await flush();

    expect(container.querySelector('[data-testid="model-select"]')).toBeNull();
    expect(secondarySetWorkspaceSetting).not.toHaveBeenCalled();
    expect(settingsSetValue).not.toHaveBeenCalled();
  });

  it('closes an open Model Fallbacks dialog without writing when the Settings workspace changes', async () => {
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
        { id: 'third', cwd: '/work/third', primary: false, trusted: true },
      ],
    } as typeof mockWorkspace.capabilities;

    const { container } = renderApp();
    await flush();
    testState.prompt = '/settings';
    await clickSubmit(container);
    await flush();

    const workspaceSelect = () =>
      testState.latestSettingsWorkspaceControl as ReactElement<{
        value: string;
        onValueChange: (cwd: string) => void;
      }>;
    act(() => workspaceSelect().props.onValueChange('/work/secondary'));
    await flush();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="open-modelFallbacks-workspace"]',
        )
        ?.click();
      await Promise.resolve();
    });
    expect(
      container.querySelector('[data-testid="fallbacks-confirm"]'),
    ).not.toBeNull();

    const scopedWrite = vi.fn().mockResolvedValue({ requiresRestart: false });
    const baseByCwd =
      mockWorkspace.client.workspaceByCwd.getMockImplementation();
    mockWorkspace.client.workspaceByCwd.mockImplementation((cwd: string) => ({
      ...(baseByCwd ? baseByCwd(cwd) : {}),
      setWorkspaceSetting: scopedWrite,
    }));
    settingsSetValue.mockClear();

    // Without closing the fallbacks dialog, its mount-time selection would be
    // confirmed after the switch with targetWorkspaceCwd undefined and overwrite
    // the primary workspace's modelFallbacks.
    act(() => workspaceSelect().props.onValueChange('/work/third'));
    await flush();

    expect(
      container.querySelector('[data-testid="fallbacks-confirm"]'),
    ).toBeNull();
    expect(scopedWrite).not.toHaveBeenCalled();
    expect(settingsSetValue).not.toHaveBeenCalled();
  });

  it('offers a model only the selected Settings workspace declares', async () => {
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
          advisorModel: 'openai:primary-only',
        },
      ],
    });
    const secondaryModelConfigs = vi.fn().mockResolvedValue({
      models: [
        {
          key: 'cfg-secondary',
          modelId: 'secondary-only',
          authType: 'openai',
          advisorModel: 'openai:secondary-only',
        },
      ],
    });
    const baseByCwd =
      mockWorkspace.client.workspaceByCwd.getMockImplementation();
    mockWorkspace.client.workspaceByCwd.mockImplementation((cwd: string) => ({
      ...(baseByCwd ? baseByCwd(cwd) : {}),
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

    const workspaceSelect =
      testState.latestSettingsWorkspaceControl as ReactElement<{
        value: string;
        onValueChange: (cwd: string) => void;
      }>;
    act(() => workspaceSelect.props.onValueChange('/work/secondary'));
    await flush();

    // Fast Model picker offers the secondary-only model and excludes primary-only.
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="open-fast-model"]')
        ?.click();
      await Promise.resolve();
    });

    expect(testState.latestScopedProvidersHookOptions?.workspaceCwd).toBe(
      '/work/secondary',
    );
    const picker = container.querySelector<HTMLButtonElement>(
      '[data-testid="model-select"]',
    );
    const offered = (
      JSON.parse(picker?.getAttribute('data-models') ?? '[]') as Array<{
        id: string;
      }>
    ).map((model) => model.id);
    expect(offered).toContain('secondary-only(openai)');
    expect(offered).not.toContain('primary-only(openai)');

    // Model Fallbacks picker derives its candidates from the secondary catalog too.
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="open-modelFallbacks-workspace"]',
        )
        ?.click();
      await Promise.resolve();
    });
    const fallbacksDialog = container.querySelector<HTMLButtonElement>(
      '[data-testid="fallbacks-confirm"]',
    );
    const fallbackIds = (
      JSON.parse(
        fallbacksDialog?.getAttribute('data-models') ?? '[]',
      ) as Array<{
        baseId: string;
      }>
    ).map((model) => model.baseId);
    expect(fallbackIds).toContain('secondary-only');
    expect(fallbackIds).not.toContain('primary-only');

    // Model Management reads secondary workspace configurations on switch, while
    // advisorModel is user-only so its picker must NOT query secondary again and
    // must keep offering only the session/primary catalog.
    expect(secondaryModelConfigs).toHaveBeenCalledTimes(1);
    secondaryModelConfigs.mockClear();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="open-advisorModel-user"]',
        )
        ?.click();
      await Promise.resolve();
    });
    await flush();
    expect(secondaryModelConfigs).not.toHaveBeenCalled();
    const advisorPicker = container.querySelector<HTMLButtonElement>(
      '[data-testid="model-select"]',
    );
    const advisorIds = (
      JSON.parse(advisorPicker?.getAttribute('data-models') ?? '[]') as Array<{
        id: string;
      }>
    ).map((model) => model.id);
    expect(advisorIds).toContain('openai:primary-only');
    expect(advisorIds).not.toContain('openai:secondary-only');
  });
});
