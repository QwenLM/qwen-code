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
import type {
  ModelDialogMode,
  ModelDialogModel,
} from '../components/dialogs/ModelDialog';
import type { FallbackModelOption } from '../components/dialogs/ModelFallbacksDialog';
import { userLevelEffective } from '../settings-reset-effects';
import {
  extractBareModelId,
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
  fastUserScopeSet: boolean;
  currentCompactionModel: string | undefined;
  compactionUserScopeSet: boolean;
  currentAdvisorModel: unknown;
  currentImageModel: unknown;
  currentVideoModel: unknown;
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

  const voice = targetedSource.find((setting) => setting.key === 'voiceModel');
  const voiceRaw =
    scope === 'user' && voice
      ? userLevelEffective(voice)
      : voice?.values.effective;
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

  const fastRaw = readScopedModelSetting(visionSource, scope, 'fastModel');
  const currentFastModel =
    typeof fastRaw === 'string' && fastRaw.trim()
      ? resolveFastModelForPicker(fastRaw.trim(), pickerModels)
      : undefined;
  const fastUserRaw = readScopedModelSetting(baseSource, 'user', 'fastModel');
  const fastUserScopeSet =
    typeof fastUserRaw === 'string' && fastUserRaw.trim().length > 0;

  const compactionRaw = readScopedModelSetting(
    visionSource,
    scope,
    'compactionModel',
  );
  const currentCompactionModel =
    typeof compactionRaw === 'string' && compactionRaw.trim()
      ? resolveFastModelForPicker(compactionRaw.trim(), pickerModels)
      : undefined;
  const compactionUserRaw = readScopedModelSetting(
    baseSource,
    'user',
    'compactionModel',
  );
  const compactionUserScopeSet =
    typeof compactionUserRaw === 'string' &&
    compactionUserRaw.trim().length > 0;

  const currentAdvisorModel = readScopedModelSetting(
    baseSource,
    scope,
    'advisorModel',
  );
  const currentVideoModel =
    readScopedModelSetting(targetedSource, scope, 'videoModel') ??
    (scope === 'workspace'
      ? targetedSource.find((setting) => setting.key === 'videoModel')?.values
          .effective
      : undefined);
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
    fastUserScopeSet,
    currentCompactionModel,
    compactionUserScopeSet,
    currentAdvisorModel,
    currentImageModel,
    currentVideoModel,
    currentModelFallbacks,
  };
}

export interface CatalogProviderModel {
  modelId: string;
  baseModelId?: string;
  name?: string;
  channelKey?: string;
  baseUrl?: string;
  envKey?: string;
  contextLimit?: number;
  modalities?: ModelDialogModel['modalities'];
  isRuntime?: boolean;
  configurationKey?: string;
}

export interface CatalogProvider {
  authType: string;
  models: readonly CatalogProviderModel[];
}

export function buildModelDialogCatalogs(params: {
  scopedCatalogActive: boolean;
  scopedCatalogReady: boolean;
  pickerProviders: readonly CatalogProvider[];
  connectionModels: readonly ModelDialogModel[];
  currentFastModel: string | undefined;
  currentCompactionModel: string | undefined;
  currentVisionModel: string | undefined;
  compactionCanUseMain: boolean;
  useMainLabel: string;
  disabledLabel: string;
  roleModelsReady: boolean;
  providers: readonly CatalogProvider[];
  providersReady: boolean;
  modelConfigurations: ReadonlyArray<{
    key: string;
    advisorModel?: string;
  }>;
  isVisibleModel: (model: { id: string }) => boolean;
}): {
  scopedWorkspaceCatalog: ModelDialogModel[];
  fastPickerModels: ModelDialogModel[];
  compactionPickerModels: ModelDialogModel[];
  visionPickerModels: ModelDialogModel[];
  advisorModels: ModelDialogModel[];
} {
  const {
    scopedCatalogActive,
    scopedCatalogReady,
    pickerProviders,
    connectionModels,
    currentFastModel,
    currentCompactionModel,
    currentVisionModel,
    compactionCanUseMain,
    useMainLabel,
    disabledLabel,
    roleModelsReady,
    providers,
    providersReady,
    modelConfigurations,
    isVisibleModel,
  } = params;
  const mapProviderCatalog = (
    source: readonly CatalogProvider[],
  ): ModelDialogModel[] =>
    source.flatMap((provider) =>
      provider.models
        .filter(
          (model) => !model.isRuntime && isVisibleModel({ id: model.modelId }),
        )
        .map((model) => ({
          id: model.modelId,
          baseModelId: model.baseModelId,
          label: model.name,
          ...(model.channelKey !== undefined
            ? { channelKey: model.channelKey }
            : {}),
          authType: provider.authType,
          baseUrl: model.baseUrl,
          envKey: model.envKey,
          contextWindow: model.contextLimit,
          modalities: model.modalities,
        })),
    );
  const scopedWorkspaceCatalog: ModelDialogModel[] = scopedCatalogReady
    ? mapProviderCatalog(pickerProviders)
    : [];
  const withStoredValue = (current: string | undefined): ModelDialogModel[] => {
    if (!scopedCatalogReady) return [];
    if (
      typeof current !== 'string' ||
      !current ||
      scopedWorkspaceCatalog.some((model) => model.id === current)
    ) {
      return scopedWorkspaceCatalog;
    }
    return [
      ...scopedWorkspaceCatalog,
      {
        id: current,
        baseModelId: extractBareModelId(current),
        label: current.split('\0')[0],
        disabled: true,
      },
    ];
  };
  const fastPickerModels = withStoredValue(currentFastModel);
  const visionPickerModels = withStoredValue(currentVisionModel);
  const sessionCompactionModels = connectionModels.filter(
    (model) => !model.isRuntime && isVisibleModel(model),
  );
  const compactionBaseModels = scopedCatalogActive
    ? scopedWorkspaceCatalog
    : sessionCompactionModels.length > 0
      ? sessionCompactionModels
      : providersReady
        ? mapProviderCatalog(providers)
        : [];
  const compactionCatalogReady = scopedCatalogActive
    ? scopedCatalogReady
    : sessionCompactionModels.length > 0 || providersReady;
  const compactionPickerModels = buildCompactionPickerModels({
    baseModels: compactionBaseModels,
    currentCompactionModel,
    canUseMain: compactionCanUseMain,
    useMainLabel,
    catalogReady: compactionCatalogReady,
  });
  const advisorModels: ModelDialogModel[] =
    roleModelsReady && providersReady
      ? [
          { id: '', label: disabledLabel },
          ...providers.flatMap((provider) =>
            provider.models.flatMap((model) => {
              if (model.isRuntime || !isVisibleModel({ id: model.modelId })) {
                return [];
              }
              const configuration = modelConfigurations.find(
                (entry) => entry.key === model.configurationKey,
              );
              const id =
                configuration?.advisorModel ??
                (provider.authType === 'qwen-oauth'
                  ? `${provider.authType}:${model.baseModelId}`
                  : undefined);
              return id
                ? [
                    {
                      id,
                      baseModelId: model.baseModelId,
                      label: model.name,
                      ...(model.channelKey !== undefined
                        ? { channelKey: model.channelKey }
                        : {}),
                      authType: provider.authType,
                      baseUrl: model.baseUrl,
                      envKey: model.envKey,
                      contextWindow: model.contextLimit,
                      modalities: model.modalities,
                    },
                  ]
                : [];
            }),
          ),
        ]
      : [];
  return {
    scopedWorkspaceCatalog,
    fastPickerModels,
    compactionPickerModels,
    visionPickerModels,
    advisorModels,
  };
}

export interface InstalledModel {
  authType: string;
  baseUrl: string;
  modelIds: string[];
}

export function matchInstalledModel(
  installed: InstalledModel,
  models: readonly ModelDialogModel[],
): string | undefined {
  if (installed.modelIds.length !== 1) return undefined;
  const [id] = installed.modelIds;
  const baseUrl = installed.baseUrl.replace(/\/$/, '');
  const matches = models.filter(
    (model) =>
      !model.disabled &&
      !model.isRuntime &&
      model.id &&
      model.authType === installed.authType &&
      model.baseUrl?.replace(/\/$/, '') === baseUrl &&
      (model.baseModelId !== undefined
        ? model.baseModelId === id
        : model.id === id ||
          model.id.split('\0')[0] === `${installed.authType}:${id}` ||
          extractBareModelId(model.id) === id),
  );
  return matches.length === 1 ? matches[0]?.id : undefined;
}

export function settingsKeyToModelDialogMode(
  key: string,
): ModelDialogMode | null {
  switch (key) {
    case 'fastModel':
      return 'fast';
    case 'compactionModel':
      return 'compaction';
    case 'visionModel':
      return 'vision';
    case 'advisorModel':
      return 'advisor';
    case 'videoModel':
      return 'video';
    case 'imageModel':
      return 'image';
    case 'voiceModel':
      return 'voice';
    default:
      return null;
  }
}

export function buildCompactionPickerModels(params: {
  baseModels: readonly ModelDialogModel[];
  currentCompactionModel: string | undefined;
  canUseMain: boolean;
  useMainLabel: string;
  catalogReady: boolean;
}): ModelDialogModel[] {
  const {
    baseModels,
    currentCompactionModel,
    canUseMain,
    useMainLabel,
    catalogReady,
  } = params;
  if (!catalogReady) return [];
  const rows: ModelDialogModel[] = canUseMain
    ? [{ id: '', label: useMainLabel }, ...baseModels]
    : [...baseModels];
  if (
    typeof currentCompactionModel === 'string' &&
    currentCompactionModel &&
    !rows.some((model) => model.id === currentCompactionModel)
  ) {
    rows.push({
      id: currentCompactionModel,
      baseModelId: extractBareModelId(currentCompactionModel),
      label: currentCompactionModel.split('\0')[0],
      disabled: true,
    });
  }
  return rows;
}

export type AuxSlashModelAction =
  | {
      kind: 'open-picker';
      mode: 'fast' | 'compaction';
      settingKey: 'fastModel' | 'compactionModel';
      scope: 'workspace' | 'user';
    }
  | {
      kind: 'set';
      mode: 'fast' | 'compaction';
      settingKey: 'fastModel' | 'compactionModel';
      scope: 'workspace' | 'user';
      modelId: string;
    }
  | {
      kind: 'unset';
      mode: 'fast' | 'compaction';
      settingKey: 'fastModel' | 'compactionModel';
      scope: 'workspace' | 'user';
    }
  | {
      kind: 'invalid-option';
      option: string;
    };

export function matchAuxSlashModelCommand(
  modelArg: string,
): AuxSlashModelAction | null {
  const tokens = modelArg.trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return null;

  const modeToken = tokens.find(
    (token) => token === '--fast' || token === '--compaction',
  );
  if (!modeToken) return null;
  const mode: 'fast' | 'compaction' =
    modeToken === '--fast' ? 'fast' : 'compaction';

  const settingKey = mode === 'fast' ? 'fastModel' : 'compactionModel';
  let sawProject = false;
  let sawGlobal = false;
  let sawMode = false;
  const positional: string[] = [];

  for (const token of tokens) {
    if (token === '--fast' || token === '--compaction') {
      const tokenMode = token === '--fast' ? 'fast' : 'compaction';
      if (sawMode || tokenMode !== mode) {
        return { kind: 'invalid-option', option: token };
      }
      sawMode = true;
      continue;
    }
    if (token === '--project') {
      sawProject = true;
      continue;
    }
    if (token === '--global') {
      sawGlobal = true;
      continue;
    }
    if (token.startsWith('--')) {
      return { kind: 'invalid-option', option: token };
    }
    positional.push(token);
  }

  if (sawProject && sawGlobal) {
    return { kind: 'invalid-option', option: '--project/--global' };
  }
  if (positional.length > 1) {
    return { kind: 'invalid-option', option: positional[1]! };
  }

  const scope: 'workspace' | 'user' = sawGlobal ? 'user' : 'workspace';
  const modelSpec = positional[0];
  if (!modelSpec) {
    return { kind: 'open-picker', mode, settingKey, scope };
  }
  if (modelSpec === 'clear') {
    return { kind: 'unset', mode, settingKey, scope };
  }
  return { kind: 'set', mode, settingKey, scope, modelId: modelSpec };
}

export function unsetModelSettingForTarget(params: {
  client: DaemonClient;
  scope: 'workspace' | 'user';
  key: string;
  targetWorkspaceCwd: string | undefined;
  fallbackUnset: (
    scope: 'workspace' | 'user',
    key: string,
  ) => Promise<DaemonSettingUpdateResult>;
}): Promise<DaemonSettingUpdateResult> {
  const { client, scope, key, targetWorkspaceCwd, fallbackUnset } = params;
  if (scope === 'workspace' && targetWorkspaceCwd) {
    return client
      .workspaceByCwd(targetWorkspaceCwd)
      .unsetWorkspaceSetting('workspace', key);
  }
  return fallbackUnset(scope, key);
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

export function runAuxModelSettingWrite(params: {
  mode: 'fast' | 'compaction';
  write: Promise<DaemonSettingUpdateResult>;
  isOwnerCurrent: () => boolean;
  onRequiresRestart: () => void;
  reload: () => Promise<unknown>;
  onError: (error: unknown) => void;
}): void {
  const { mode, write, isOwnerCurrent, onRequiresRestart, reload, onError } =
    params;
  const label = mode === 'fast' ? 'fast model' : 'compaction model';
  void write
    .then((result) => {
      if (isOwnerCurrent() && result?.requiresRestart) {
        onRequiresRestart();
      }
      void reload().catch((error: unknown) => {
        console.warn(
          `[web-shell] failed to reload settings after ${label} save`,
          error,
        );
      });
    })
    .catch((error: unknown) => {
      if (isOwnerCurrent()) {
        onError(error);
      }
    });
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

export interface FallbackModelCandidate {
  id: string;
  baseModelId?: string;
  label?: string;
  authType?: string;
  baseUrl?: string;
}

function extractFallbackHost(baseUrl: string | undefined): string | undefined {
  if (!baseUrl) return undefined;
  try {
    return new URL(baseUrl).host || undefined;
  } catch {
    return undefined;
  }
}

function formatFallbackRouteTag(
  candidate: FallbackModelCandidate,
): string | undefined {
  const authType =
    candidate.authType ?? candidate.id.match(/\(([^()]+)\)$/)?.[1];
  const host =
    authType !== 'qwen-oauth' && authType !== 'qwen-subscription'
      ? extractFallbackHost(candidate.baseUrl)
      : undefined;
  if (authType && host) return `${authType} · ${host}`;
  return authType ?? host;
}

function formatFallbackProviderHint(
  routes: readonly string[],
): string | undefined {
  if (routes.length === 0) return undefined;
  if (routes.length === 1) return routes[0];
  if (routes.length === 2) return `${routes[0]}, ${routes[1]}`;
  return `${routes[0]}, ${routes[1]} +${routes.length - 2}`;
}

export function buildFallbackModelOptions(
  source: readonly FallbackModelCandidate[],
  formatLabel: (raw: string) => string,
): FallbackModelOption[] {
  const order: string[] = [];
  const entries = new Map<
    string,
    { label: string; routes: string[]; seenRoutes: Set<string> }
  >();
  for (const candidate of source) {
    const baseId = candidate.baseModelId ?? extractBareModelId(candidate.id);
    let entry = entries.get(baseId);
    if (!entry) {
      entry = {
        label: formatLabel(
          candidate.label || candidate.baseModelId || candidate.id,
        ),
        routes: [],
        seenRoutes: new Set<string>(),
      };
      entries.set(baseId, entry);
      order.push(baseId);
    }
    const tag = formatFallbackRouteTag(candidate);
    if (tag && !entry.seenRoutes.has(tag)) {
      entry.seenRoutes.add(tag);
      entry.routes.push(tag);
    }
  }
  return order.map((baseId) => {
    const entry = entries.get(baseId)!;
    const providerHint = formatFallbackProviderHint(entry.routes);
    return providerHint
      ? { baseId, label: entry.label, providerHint }
      : { baseId, label: entry.label };
  });
}

export interface ModelValueLookup {
  providers?: readonly CatalogProvider[];
  configurations?: ReadonlyArray<{
    authType: string;
    modelId: string;
    name?: string;
    baseUrl?: string;
    imageModel?: string;
    videoModel?: string;
    advisorModel?: string;
  }>;
}

const KNOWN_AUTH_TYPES = new Set([
  'openai',
  'openai-responses',
  'qwen-oauth',
  'qwen-subscription',
  'gemini',
  'vertex-ai',
  'anthropic',
]);

function normalizeEndpointUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    parsed.username = '';
    parsed.password = '';
    parsed.search = '';
    parsed.hash = '';
    return parsed.toString().replace(/\/+$/, '');
  } catch {
    return trimmed.replace(/\/+$/, '');
  }
}

function formatEndpointHost(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    return parsed.host || '';
  } catch {
    return '';
  }
}

function parseSelectorPrefix(
  selector: string,
  knownAuthTypes: ReadonlySet<string>,
): { authType?: string; bareId: string } {
  if (selector.startsWith('qwen-route:')) {
    return { bareId: selector };
  }
  const acpMatch = selector.match(/^(.+)\(([^()]+)\)$/);
  if (acpMatch && knownAuthTypes.has(acpMatch[2])) {
    return { authType: acpMatch[2], bareId: acpMatch[1] };
  }
  const colonIdx = selector.indexOf(':');
  if (colonIdx > 0) {
    const prefix = selector.slice(0, colonIdx);
    const rest = selector.slice(colonIdx + 1);
    if (rest && knownAuthTypes.has(prefix)) {
      return { authType: prefix, bareId: rest };
    }
  }
  return { bareId: selector };
}

function resolveDisplayNameFromLookup(
  raw: string,
  selector: string,
  rawBaseUrl: string,
  parsed: { authType?: string; bareId: string },
  lookup: ModelValueLookup | undefined,
): string | undefined {
  if (!lookup) return undefined;
  const targetUrl = rawBaseUrl ? normalizeEndpointUrl(rawBaseUrl) : '';
  const names = new Set<string>();
  const bareIds = new Set<string>();

  for (const provider of lookup.providers ?? []) {
    for (const model of provider.models) {
      const bareId = model.baseModelId ?? extractBareModelId(model.modelId);
      const qualified = `${provider.authType}:${bareId}`;
      const idMatches =
        selector === qualified ||
        selector === model.modelId ||
        (!parsed.authType && selector === bareId);
      if (!idMatches) continue;
      if (
        targetUrl &&
        (!model.baseUrl || normalizeEndpointUrl(model.baseUrl) !== targetUrl)
      ) {
        continue;
      }
      const explicitName = model.name?.trim();
      if (explicitName) names.add(explicitName);
      if (bareId) bareIds.add(bareId);
    }
  }

  for (const config of lookup.configurations ?? []) {
    const qualified = `${config.authType}:${config.modelId}`;
    const exactRoleMatch =
      config.imageModel === raw ||
      config.videoModel === raw ||
      config.advisorModel === raw;
    const idMatches =
      exactRoleMatch ||
      selector === qualified ||
      (!parsed.authType && selector === config.modelId);
    if (!idMatches) continue;
    if (
      !exactRoleMatch &&
      targetUrl &&
      (!config.baseUrl || normalizeEndpointUrl(config.baseUrl) !== targetUrl)
    ) {
      continue;
    }
    const explicitName = config.name?.trim();
    if (explicitName) names.add(explicitName);
    if (config.modelId) bareIds.add(config.modelId);
  }

  if (names.size === 1) return [...names][0];
  if (names.size === 0 && bareIds.size === 1) return [...bareIds][0];
  return undefined;
}

export function formatAuxModelValue(
  raw: string,
  lookup?: ModelValueLookup,
): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const nullIdx = trimmed.indexOf('\0');
  const selector = (nullIdx >= 0 ? trimmed.slice(0, nullIdx) : trimmed).trim();
  const rawBaseUrl = nullIdx >= 0 ? trimmed.slice(nullIdx + 1).trim() : '';
  const knownAuthTypes = new Set(KNOWN_AUTH_TYPES);
  for (const provider of lookup?.providers ?? []) {
    knownAuthTypes.add(provider.authType);
  }
  for (const config of lookup?.configurations ?? []) {
    knownAuthTypes.add(config.authType);
  }
  const parsed = parseSelectorPrefix(selector, knownAuthTypes);
  const displayName =
    resolveDisplayNameFromLookup(
      trimmed,
      selector,
      rawBaseUrl,
      parsed,
      lookup,
    ) ?? parsed.bareId;
  const host = rawBaseUrl ? formatEndpointHost(rawBaseUrl) : '';
  return host ? `${displayName} · ${host}` : displayName;
}

export function formatModelFallbacksValue(
  raw: unknown,
  lookup?: ModelValueLookup,
): string {
  const entries = (
    Array.isArray(raw)
      ? raw.map((item) => String(item).trim())
      : String(raw)
          .split(',')
          .map((item) => item.trim())
  ).filter(Boolean);
  if (entries.length === 0) return '';
  return entries.map((entry) => formatAuxModelValue(entry, lookup)).join(', ');
}

export function formatSubDialogTooltip(
  key: string,
  value: unknown,
): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (key === 'modelFallbacks') {
    const entries = (
      Array.isArray(value)
        ? value.map((item) => String(item).trim())
        : String(value)
            .split(',')
            .map((item) => item.trim())
    ).filter(Boolean);
    return entries.length > 0
      ? entries.map((entry) => entry.replaceAll('\0', ' · ')).join(', ')
      : undefined;
  }
  const text = String(value).trim().replaceAll('\0', ' · ');
  return text || undefined;
}
