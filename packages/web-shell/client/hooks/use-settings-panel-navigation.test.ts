/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { buildSettingsModelManagementProps } from '../settings/use-settings-model-management';
import {
  dispatchSettingsSubDialog,
  reloadModelCatalogs,
  resolveSettingsCrossLinkGates,
} from './use-settings-panel-navigation';

function makeDeps(settingsWorkspaceCwd: string | undefined) {
  return {
    presentation: undefined,
    settingsDialogKeyRef: { current: undefined as string | undefined },
    reloadModelConfigurations: vi.fn().mockResolvedValue(undefined),
    reloadProviders: vi.fn().mockResolvedValue(undefined),
    setModelSettingScope: vi.fn(),
    setModelDialogMode: vi.fn(),
    openVoiceModelPicker: vi.fn().mockResolvedValue(undefined),
    setShowFallbacksDialog: vi.fn(),
    setModelSettingWorkspaceCwd: vi.fn(),
    settingsWorkspaceCwd,
  };
}

describe('dispatchSettingsSubDialog catalog refresh', () => {
  it('refreshes the session catalogs for a user-scope advisor pick even with a Settings workspace selected', () => {
    // Advisor is user-only, so it opens at user scope and reads the session
    // catalogs; the scoped ones are not in play and cannot refresh themselves.
    const deps = makeDeps('/work/secondary');
    dispatchSettingsSubDialog('advisorModel', 'user', deps);
    expect(deps.reloadModelConfigurations).toHaveBeenCalledTimes(1);
    expect(deps.reloadProviders).toHaveBeenCalledTimes(1);
    expect(deps.setModelDialogMode).toHaveBeenCalledWith('advisor');
  });

  it('refreshes the session catalogs for an advisor pick with no Settings workspace', () => {
    const deps = makeDeps(undefined);
    dispatchSettingsSubDialog('advisorModel', 'user', deps);
    expect(deps.reloadModelConfigurations).toHaveBeenCalledTimes(1);
    expect(deps.reloadProviders).toHaveBeenCalledTimes(1);
  });

  it('still refreshes the session catalogs for advisorModel regardless of scope', () => {
    const deps = makeDeps('/work/secondary');
    dispatchSettingsSubDialog('advisorModel', 'workspace', deps);
    expect(deps.reloadModelConfigurations).toHaveBeenCalledTimes(1);
    expect(deps.reloadProviders).toHaveBeenCalledTimes(1);
  });

  it('records the Settings workspace for non-voice keys and never for voice', () => {
    const deps = makeDeps('/work/secondary');
    dispatchSettingsSubDialog('fastModel', 'workspace', deps);
    expect(deps.setModelSettingWorkspaceCwd).toHaveBeenCalledWith(
      '/work/secondary',
    );

    const voiceDeps = makeDeps('/work/secondary');
    dispatchSettingsSubDialog('voiceModel', 'workspace', voiceDeps);
    expect(voiceDeps.setModelSettingWorkspaceCwd).not.toHaveBeenCalled();
    expect(voiceDeps.openVoiceModelPicker).toHaveBeenCalledWith(
      'workspace',
      'settings',
    );
  });

  it('opens the compaction model dialog for compactionModel and respects presentation exclusion', () => {
    const deps = makeDeps('/work/secondary');
    dispatchSettingsSubDialog('compactionModel', 'user', deps);
    expect(deps.settingsDialogKeyRef.current).toBe('compactionModel');
    expect(deps.setModelSettingWorkspaceCwd).toHaveBeenCalledWith(
      '/work/secondary',
    );
    expect(deps.setModelSettingScope).toHaveBeenCalledWith('user');
    expect(deps.setModelDialogMode).toHaveBeenCalledWith('compaction');

    const excludedDeps = {
      ...makeDeps('/work/secondary'),
      presentation: { excludeItems: ['setting:compaction-model' as const] },
    };
    dispatchSettingsSubDialog('compactionModel', 'workspace', excludedDeps);
    expect(excludedDeps.setModelDialogMode).not.toHaveBeenCalled();
  });
});

describe('buildSettingsModelManagementProps', () => {
  const baseArgs = () => ({
    enabled: true,
    policy: { allowAdd: true, allowDelete: true },
    providersState: { providers: [], loading: false, error: undefined },
    modelConfigurations: { models: [], loading: false, error: undefined },
    connection: { sessionId: 'sess-1', currentModel: 'gpt-4o(openai)' },
    t: (key: string) => key,
    currentModel: 'gpt-4o(openai)',
    busy: false,
    onSelectModel: vi.fn(),
    onDeleteModel: vi.fn(),
    allowAddRef: { current: { allowAdd: true } },
    settingsPresentation: undefined,
    settingsDialogKeyRef: { current: undefined as string | undefined },
    setShowAuthDialog: vi.fn(),
  });

  it('omits session currentModelId, disables switching, and blocks onSelectModel for secondary workspaces', () => {
    const args = baseArgs();
    const secondaryRef = { current: '/work/secondary' as string | undefined };
    const props = buildSettingsModelManagementProps({
      ...args,
      isSecondaryWorkspace: true,
      secondaryWorkspaceCwdRef: secondaryRef,
    })!;
    expect(props.currentModelId).toBeUndefined();
    expect(props.selectionDisabled).toBe(true);
    expect(props.selectionHint).toBe('settings.models.switchOtherWorkspace');
    props.onSelectModel('secondary-model(openai)');
    expect(args.onSelectModel).not.toHaveBeenCalled();

    // Even a callback retained before switching to a secondary workspace is blocked via ref.
    const primaryProps = buildSettingsModelManagementProps({
      ...args,
      isSecondaryWorkspace: false,
      secondaryWorkspaceCwdRef: secondaryRef,
    })!;
    primaryProps.onSelectModel('other-model(openai)');
    expect(args.onSelectModel).not.toHaveBeenCalled();
  });

  it('disables switching with switchBlocked hint when sessionWriteBlocked is true', () => {
    const args = baseArgs();
    const props = buildSettingsModelManagementProps({
      ...args,
      sessionWriteBlocked: true,
    })!;
    expect(props.currentModelId).toBe('gpt-4o(openai)');
    expect(props.selectionDisabled).toBe(true);
    expect(props.selectionHint).toBe('settings.models.switchBlocked');
    props.onSelectModel('deepseek-v4(openai)');
    expect(args.onSelectModel).not.toHaveBeenCalled();
  });

  it('shows welcomePreselectHint on welcome screen and leaves active idle sessions enabled', () => {
    const welcomeArgs = baseArgs();
    const welcomeProps = buildSettingsModelManagementProps({
      ...welcomeArgs,
      connection: { sessionId: undefined, currentModel: undefined },
      currentModel: 'welcome-model(openai)',
    })!;
    expect(welcomeProps.currentModelId).toBe('welcome-model(openai)');
    expect(welcomeProps.selectionDisabled).toBe(false);
    expect(welcomeProps.selectionHint).toBe(
      'settings.models.welcomePreselectHint',
    );
    welcomeProps.onSelectModel('other(openai)');
    expect(welcomeArgs.onSelectModel).toHaveBeenCalledWith('other(openai)');

    const activeArgs = baseArgs();
    const activeProps = buildSettingsModelManagementProps(activeArgs)!;
    expect(activeProps.selectionDisabled).toBe(false);
    expect(activeProps.selectionHint).toBeUndefined();
    activeProps.onSelectModel('deepseek-v4(openai)');
    expect(activeArgs.onSelectModel).toHaveBeenCalledWith(
      'deepseek-v4(openai)',
    );
  });

  it('forwards providerWarnings, onUpdateConfiguration, and onTestConnection and derives onUpdateContextWindow', async () => {
    const onUpdateConfiguration = vi.fn().mockResolvedValue({
      updated: true as const,
      key: 'next-key',
      requiresRestart: true,
    });
    const onTestConnection = vi.fn().mockResolvedValue({
      ok: true,
      code: 'ok' as const,
      message: 'Connected',
    });
    const warnings = [
      {
        kind: 'providers',
        status: 'warning' as const,
        error: 'Duplicate route',
      },
    ];
    const props = buildSettingsModelManagementProps({
      ...baseArgs(),
      providersState: {
        providers: [],
        data: { errors: warnings },
        loading: false,
        error: undefined,
      },
      onUpdateConfiguration,
      onTestConnection,
    })!;
    expect(props.providerWarnings).toEqual(warnings);
    expect(props.onUpdateConfiguration).toBe(onUpdateConfiguration);
    expect(props.onTestConnection).toBe(onTestConnection);
    await props.onUpdateContextWindow?.('k1', 65536);
    expect(onUpdateConfiguration).toHaveBeenCalledExactlyOnceWith('k1', {
      contextWindowSize: 65536,
    });
  });

  it('wires onRefreshModels to reload the targeted workspace providers/configurations, bump catalogVersion, and forward refreshing/workspaceSettings', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const reloadProviders = vi
        .fn()
        .mockRejectedValueOnce(new Error('transient'));
      const reloadConfigs = vi.fn().mockResolvedValue(undefined);
      const bumpCatalogVersion = vi.fn();
      const workspaceSettings = [
        {
          key: 'fastModel',
          type: 'string' as const,
          label: 'Fast Model',
          category: 'Model',
          requiresRestart: false,
          default: '',
          values: { effective: 'openai:gpt-4o', user: 'openai:gpt-4o' },
        },
      ];
      const props = buildSettingsModelManagementProps({
        ...baseArgs(),
        providersState: {
          providers: [],
          loading: true,
          error: undefined,
          reload: reloadProviders,
        },
        modelConfigurations: {
          models: [],
          loading: false,
          error: undefined,
          reload: reloadConfigs,
        },
        bumpCatalogVersion,
        workspaceSettings,
      })!;
      expect(props.refreshing).toBe(true);
      expect(props.workspaceSettings).toBe(workspaceSettings);
      await props.onRefreshModels?.();
      expect(reloadProviders).toHaveBeenCalledOnce();
      expect(reloadConfigs).toHaveBeenCalledOnce();
      expect(bumpCatalogVersion).toHaveBeenCalledOnce();
      expect(warn).toHaveBeenCalled();

      const idleProps = buildSettingsModelManagementProps({
        ...baseArgs(),
        providersState: { providers: [], loading: false, error: undefined },
      })!;
      expect(idleProps.refreshing).toBe(false);
      expect(idleProps.onRefreshModels).toBeUndefined();
    } finally {
      warn.mockRestore();
    }
  });
});

describe('reloadModelCatalogs', () => {
  it('reloads only primary catalogs when includeSecondary is false and reloads secondary + absorbs transient rejections when true', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const makeReloader = () => vi.fn().mockResolvedValue(undefined);
      const primary = {
        includeSettings: false,
        includeSecondary: false,
        reloadModelConfigurations: makeReloader(),
        reloadProviders: makeReloader(),
        reloadWorkspaceSettings: makeReloader(),
        reloadSecondaryModelConfigurations: makeReloader(),
        reloadSecondaryProviders: makeReloader(),
        reloadSecondarySettings: makeReloader(),
        bumpCatalogVersion: vi.fn(),
      };
      await reloadModelCatalogs(primary);
      expect(primary.reloadModelConfigurations).toHaveBeenCalledOnce();
      expect(primary.reloadProviders).toHaveBeenCalledOnce();
      expect(primary.reloadWorkspaceSettings).not.toHaveBeenCalled();
      expect(primary.reloadSecondaryModelConfigurations).not.toHaveBeenCalled();
      expect(primary.reloadSecondaryProviders).not.toHaveBeenCalled();
      expect(primary.reloadSecondarySettings).not.toHaveBeenCalled();
      expect(primary.bumpCatalogVersion).toHaveBeenCalledOnce();

      const secondary = {
        includeSettings: true,
        includeSecondary: true,
        reloadModelConfigurations: makeReloader(),
        reloadProviders: vi.fn().mockRejectedValue(new Error('transient')),
        reloadWorkspaceSettings: makeReloader(),
        reloadSecondaryModelConfigurations: makeReloader(),
        reloadSecondaryProviders: makeReloader(),
        reloadSecondarySettings: makeReloader(),
        bumpCatalogVersion: vi.fn(),
      };
      await reloadModelCatalogs(secondary);
      expect(secondary.reloadWorkspaceSettings).toHaveBeenCalledOnce();
      expect(
        secondary.reloadSecondaryModelConfigurations,
      ).toHaveBeenCalledOnce();
      expect(secondary.reloadSecondaryProviders).toHaveBeenCalledOnce();
      expect(secondary.reloadSecondarySettings).toHaveBeenCalledOnce();
      expect(secondary.bumpCatalogVersion).toHaveBeenCalledOnce();
      expect(warn).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });
});

describe('resolveSettingsCrossLinkGates', () => {
  const base = {
    settingsAvailable: true,
    managedMode: false,
    hostFooter: undefined as false | { items?: readonly string[] } | undefined,
    settingsPresentation: undefined,
    allowAddModel: true,
  };

  it('derives model-management gates from settings availability, footer visibility, policy and presentation', () => {
    expect(resolveSettingsCrossLinkGates(base)).toMatchObject({
      canAddModelInSettings: true,
      canOpenModelManagement: true,
    });
    expect(
      resolveSettingsCrossLinkGates({ ...base, settingsAvailable: false }),
    ).toMatchObject({
      canAddModelInSettings: true,
      canOpenModelManagement: false,
    });
    expect(
      resolveSettingsCrossLinkGates({ ...base, managedMode: true }),
    ).toMatchObject({
      canAddModelInSettings: true,
      canOpenModelManagement: false,
    });
    expect(
      resolveSettingsCrossLinkGates({ ...base, hostFooter: false }),
    ).toMatchObject({
      canAddModelInSettings: true,
      canOpenModelManagement: false,
    });
    expect(
      resolveSettingsCrossLinkGates({ ...base, hostFooter: { items: [] } }),
    ).toMatchObject({
      canAddModelInSettings: true,
      canOpenModelManagement: false,
    });
    expect(
      resolveSettingsCrossLinkGates({ ...base, allowAddModel: false }),
    ).toMatchObject({
      canAddModelInSettings: false,
      canOpenModelManagement: false,
    });
    expect(
      resolveSettingsCrossLinkGates({
        ...base,
        settingsPresentation: { excludeItems: ['builtin:model-management'] },
      }),
    ).toMatchObject({
      canAddModelInSettings: false,
      canOpenModelManagement: false,
    });
  });
});
