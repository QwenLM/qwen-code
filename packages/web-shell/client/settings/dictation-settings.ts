/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonClient } from '@qwen-code/sdk/daemon';
import type { SettingsMessageSettingsState } from '../components/messages/SettingsMessage';
import { DICTATION_SETTINGS } from '../settings';
import { resolveSettingsVoiceTarget } from './model-setting-target';
import {
  qualifiedWorkspaceClient,
  supportsVoiceCapture,
  supportsVoiceModelSettings,
  WORKSPACE_SETTINGS_FEATURE,
  type VoiceWorkspaceTarget,
} from '../voice/voice-workspace-target';

export function withDictationSettings(
  state: SettingsMessageSettingsState,
  {
    client,
    enabled,
    settingsWorkspaceCwd,
    qualifiedWorkspaceSettings,
    bumpVoiceRevision,
    unavailable,
    ...context
  }: Omit<Parameters<typeof resolveSettingsVoiceTarget>[0], 'scope'> & {
    client: DaemonClient;
    enabled: boolean;
    settingsWorkspaceCwd?: string;
    qualifiedWorkspaceSettings: SettingsMessageSettingsState['status'];
    bumpVoiceRevision: (
      target: VoiceWorkspaceTarget,
      scope: 'workspace' | 'user',
    ) => void;
    unavailable: string;
  },
): SettingsMessageSettingsState {
  const target = resolveSettingsVoiceTarget({ ...context, scope: 'workspace' });
  const workspace = context.ordinaryWorkspaces?.find(
    (entry) => entry.cwd === target?.cwd,
  );
  const features = context.capabilities?.features ?? [];
  const status:
    | (SettingsMessageSettingsState['status'] & {
        dictationSettings?: SettingsMessageSettingsState['settings'];
      })
    | undefined =
    !context.secondarySettingsWorkspaceCwd &&
    context.mainVoiceTarget?.route === 'workspace-qualified'
      ? qualifiedWorkspaceSettings
      : state.status;
  const supported =
    enabled &&
    (!settingsWorkspaceCwd || settingsWorkspaceCwd === target?.cwd) &&
    !workspace?.ssh &&
    workspace?.trusted !== false &&
    features.includes(WORKSPACE_SETTINGS_FEATURE) &&
    supportsVoiceCapture(target, features) &&
    supportsVoiceModelSettings(target, features);
  const settings = state.settings.filter(
    ({ key }) => !DICTATION_SETTINGS.has(key),
  );
  const modelIndex = settings.findIndex(({ key }) => key === 'voiceModel');
  if (supported && modelIndex !== -1) {
    const rows = status?.dictationSettings ?? status?.settings ?? [];
    settings.splice(
      modelIndex + 1,
      0,
      ...rows.filter(
        ({ key, writableScopes }) =>
          DICTATION_SETTINGS.has(key) &&
          (writableScopes?.includes('workspace') ||
            (target?.route === 'legacy-primary' &&
              writableScopes?.includes('user'))),
      ),
    );
  }
  const { setValue, unsetValue } = state;

  function writeTarget(scope: 'workspace' | 'user', key: string) {
    const field = settings.find((setting) => setting.key === key);
    if (
      !target ||
      !field?.writableScopes?.includes(scope) ||
      (target.route === 'workspace-qualified' && scope !== 'workspace')
    ) {
      throw new Error(unavailable);
    }
    return target;
  }

  return {
    ...state,
    settings,
    async setValue(scope, key, value) {
      if (!DICTATION_SETTINGS.has(key)) return setValue(scope, key, value);
      const owner = writeTarget(scope, key);
      const result =
        owner.route === 'workspace-qualified'
          ? await qualifiedWorkspaceClient(client, owner)!.setWorkspaceSetting(
              'workspace',
              key,
              value,
            )
          : await setValue(scope, key, value);
      bumpVoiceRevision(owner, scope);
      return result;
    },
    unsetValue:
      unsetValue &&
      (async (scope, key) => {
        if (!DICTATION_SETTINGS.has(key)) return unsetValue(scope, key);
        const owner = writeTarget(scope, key);
        const result =
          owner.route === 'workspace-qualified'
            ? await qualifiedWorkspaceClient(
                client,
                owner,
              )!.unsetWorkspaceSetting('workspace', key)
            : await unsetValue(scope, key);
        bumpVoiceRevision(owner, scope);
        return result;
      }),
  };
}
