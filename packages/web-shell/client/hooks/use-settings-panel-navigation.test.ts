/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { dispatchSettingsSubDialog } from './use-settings-panel-navigation';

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
