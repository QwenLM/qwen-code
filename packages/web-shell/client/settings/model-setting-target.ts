/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonCapabilities,
  DaemonClient,
  DaemonSettingDescriptor,
  DaemonSettingUpdateResult,
  DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';
import {
  resolveFastModelForPicker,
  resolveVisionModelForPicker,
} from '../utils/modelEncoding';
import {
  resolveVoiceWorkspaceTarget,
  type VoiceWorkspaceTarget,
} from '../voice/voice-workspace-target';

export interface SecondarySettingsSnapshot {
  workspaceCwd: string;
  settings: DaemonSettingDescriptor[];
}

export function readScopedModelSetting(
  settings: ReadonlyArray<{
    key: string;
    values: { effective: unknown; user?: unknown; workspace?: unknown };
  }>,
  scope: 'workspace' | 'user',
  key: string,
): unknown {
  const setting = settings.find((s) => s.key === key);
  if (!setting) return undefined;
  return scope === 'user' ? setting.values.user : setting.values.workspace;
}

export function resolveModelSettingsSource(
  modelSettingWorkspaceCwd: string | undefined,
  secondarySnapshot: SecondarySettingsSnapshot | undefined,
  fallbackSettings: DaemonSettingDescriptor[],
): DaemonSettingDescriptor[] {
  if (
    modelSettingWorkspaceCwd &&
    secondarySnapshot?.workspaceCwd === modelSettingWorkspaceCwd
  ) {
    return secondarySnapshot.settings;
  }
  return fallbackSettings;
}

export function readCurrentModelSettings(params: {
  scope: 'workspace' | 'user';
  modelSettingWorkspaceCwd: string | undefined;
  secondarySnapshot: SecondarySettingsSnapshot | undefined;
  workspaceSettings: DaemonSettingDescriptor[];
  targetedWorkspaceSettings: DaemonSettingDescriptor[];
  providers: ReadonlyArray<{
    authType: string;
    models: ReadonlyArray<{
      modelId: string;
      baseModelId?: string;
      baseUrl?: string;
    }>;
  }>;
  connectionModels: ReadonlyArray<{
    id: string;
    baseModelId?: string;
    authType?: string;
    baseUrl?: string;
  }>;
}): {
  currentVoiceModel: string | undefined;
  currentVisionModel: string | undefined;
  currentFastModel: string | undefined;
  currentAdvisorModel: unknown;
  currentImageModel: unknown;
  currentModelFallbacks: string[];
} {
  const {
    scope,
    modelSettingWorkspaceCwd,
    secondarySnapshot,
    workspaceSettings,
    targetedWorkspaceSettings,
    providers,
    connectionModels,
  } = params;
  const targetedSource = resolveModelSettingsSource(
    modelSettingWorkspaceCwd,
    secondarySnapshot,
    targetedWorkspaceSettings,
  );
  const baseSource = resolveModelSettingsSource(
    modelSettingWorkspaceCwd,
    secondarySnapshot,
    workspaceSettings,
  );
  const visionSource = resolveModelSettingsSource(
    modelSettingWorkspaceCwd,
    secondarySnapshot,
    scope === 'user' ? workspaceSettings : targetedWorkspaceSettings,
  );

  const voiceRaw = readScopedModelSetting(targetedSource, scope, 'voiceModel');
  const currentVoiceModel =
    typeof voiceRaw === 'string' && voiceRaw.trim()
      ? voiceRaw.trim()
      : undefined;

  const catalogModels = providers.flatMap((provider) =>
    provider.models.map((model) => ({
      id: model.modelId,
      baseModelId: model.baseModelId,
      authType: provider.authType,
      baseUrl: model.baseUrl,
    })),
  );
  const pickerModels = catalogModels.length ? catalogModels : connectionModels;

  const visionRaw = readScopedModelSetting(visionSource, scope, 'visionModel');
  const currentVisionModel =
    typeof visionRaw === 'string' && visionRaw.trim()
      ? resolveVisionModelForPicker(visionRaw.trim(), pickerModels)
      : undefined;

  const fastRaw = readScopedModelSetting(baseSource, scope, 'fastModel');
  const currentFastModel =
    typeof fastRaw === 'string' && fastRaw.trim()
      ? resolveFastModelForPicker(fastRaw.trim(), pickerModels)
      : undefined;

  const currentAdvisorModel = readScopedModelSetting(
    baseSource,
    scope,
    'advisorModel',
  );
  const currentImageModel =
    readScopedModelSetting(targetedSource, scope, 'imageModel') ??
    (scope === 'workspace'
      ? targetedSource.find((setting) => setting.key === 'imageModel')?.values
          .effective
      : undefined);

  const fallbacksRaw = readScopedModelSetting(
    baseSource,
    scope,
    'modelFallbacks',
  );
  const currentModelFallbacks =
    typeof fallbacksRaw === 'string'
      ? fallbacksRaw
          .split(',')
          .map((entry) => entry.trim())
          .filter(Boolean)
      : [];

  return {
    currentVoiceModel,
    currentVisionModel,
    currentFastModel,
    currentAdvisorModel,
    currentImageModel,
    currentModelFallbacks,
  };
}

export function writeModelSettingForTarget(params: {
  client: DaemonClient;
  scope: 'workspace' | 'user';
  key: string;
  value: unknown;
  targetWorkspaceCwd: string | undefined;
  fallbackWrite: (
    scope: 'workspace' | 'user',
    key: string,
    value: unknown,
  ) => Promise<DaemonSettingUpdateResult>;
}): Promise<DaemonSettingUpdateResult> {
  const { client, scope, key, value, targetWorkspaceCwd, fallbackWrite } =
    params;
  if (scope === 'workspace' && targetWorkspaceCwd) {
    return client
      .workspaceByCwd(targetWorkspaceCwd)
      .setWorkspaceSetting('workspace', key, value);
  }
  return fallbackWrite(scope, key, value);
}

export async function reloadModelSettingsAfterWrite(params: {
  scope: 'workspace' | 'user';
  targetWorkspaceCwd: string | undefined;
  primaryWorkspaceCwd: string | undefined;
  reloadSecondary: (() => Promise<unknown>) | undefined;
  reloadPrimary: () => Promise<unknown>;
  reloadCurrent?: () => Promise<unknown>;
}): Promise<void> {
  const {
    scope,
    targetWorkspaceCwd,
    primaryWorkspaceCwd,
    reloadSecondary,
    reloadPrimary,
    reloadCurrent,
  } = params;
  const reloads: Array<Promise<unknown>> = [];
  if (targetWorkspaceCwd) {
    if (reloadSecondary) reloads.push(reloadSecondary());
    if (scope === 'user' || targetWorkspaceCwd === primaryWorkspaceCwd) {
      reloads.push(reloadPrimary());
    }
  } else {
    reloads.push((reloadCurrent ?? reloadPrimary)());
  }
  if (reloads.length > 0) {
    await Promise.all(reloads);
  }
}

export async function reloadVoiceSettingsAfterWrite(params: {
  scope: 'workspace' | 'user';
  target: VoiceWorkspaceTarget;
  mainTargetOwnerKey: string | undefined;
  secondaryWorkspaceCwd: string | undefined;
  reloadPrimary: () => Promise<unknown>;
  reloadQualified: () => Promise<unknown>;
  reloadSecondary: (() => Promise<unknown>) | undefined;
}): Promise<void> {
  const {
    scope,
    target,
    mainTargetOwnerKey,
    secondaryWorkspaceCwd,
    reloadPrimary,
    reloadQualified,
    reloadSecondary,
  } = params;
  const reloads: Array<Promise<unknown>> = [];
  if (target.route === 'legacy-primary' || scope === 'user') {
    reloads.push(reloadPrimary().catch(() => undefined));
  }
  if (
    target.route !== 'legacy-primary' &&
    target.ownerKey === mainTargetOwnerKey
  ) {
    reloads.push(reloadQualified().catch(() => undefined));
  }
  if (
    reloadSecondary &&
    (scope === 'user' || target.cwd === secondaryWorkspaceCwd)
  ) {
    reloads.push(reloadSecondary().catch(() => undefined));
  }
  if (reloads.length > 0) {
    await Promise.all(reloads);
  }
}

export function resolveSettingsVoiceTarget(params: {
  scope: 'workspace' | 'user';
  secondarySettingsWorkspaceCwd: string | undefined;
  mainVoiceTarget: VoiceWorkspaceTarget | undefined;
  capabilities: DaemonCapabilities | undefined;
  ordinaryWorkspaces: ReadonlyArray<DaemonWorkspaceCapability> | undefined;
  hasWorkspaceCatalog: boolean;
}): VoiceWorkspaceTarget | undefined {
  const {
    scope,
    secondarySettingsWorkspaceCwd,
    mainVoiceTarget,
    capabilities,
    ordinaryWorkspaces,
    hasWorkspaceCatalog,
  } = params;
  if (scope === 'user' || !secondarySettingsWorkspaceCwd)
    return mainVoiceTarget;
  return resolveVoiceWorkspaceTarget({
    capabilities,
    intendedCwd: secondarySettingsWorkspaceCwd,
    workspaces: hasWorkspaceCatalog ? ordinaryWorkspaces : undefined,
  });
}
