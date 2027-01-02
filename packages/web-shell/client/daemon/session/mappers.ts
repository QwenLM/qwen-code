/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Dispatch, SetStateAction } from 'react';
import {
  recordChannelSample,
  validChannelKey,
} from '../../utils/model-channel.js';
import {
  getSessionUpdatePayload,
  parseDaemonBackgroundTurn,
} from '@qwen-code/sdk/daemon';
import type {
  DaemonAvailableCommand,
  DaemonClient,
  DaemonEvent,
  DaemonSessionContextStatus,
  DaemonSessionSupportedCommandsStatus,
  DaemonWorkspaceGitStatus,
  DaemonWorkspaceNewSessionPolicyPreview,
  DaemonWorkspaceProvidersStatus,
  DaemonWorkspaceSkillsStatus,
  GoalSnapshotV2,
  ReasoningSelection,
} from '@qwen-code/sdk/daemon';
import { peekKnownSessionDisplayName } from '../../session-catalog/session-catalog-store.js';
import { parseDaemonRetryStatusEvent } from './retry-status.js';
import type {
  DaemonCommandInfo,
  DaemonConnectionState,
  DaemonModelInfo,
  DaemonReasoningControls,
  DaemonTokenUsage,
} from './types.js';

const REASONING_SELECTIONS: readonly ReasoningSelection[] = [
  'none',
  'default',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
];

function parseReasoningSelection(
  value: string | undefined,
): ReasoningSelection | undefined {
  return REASONING_SELECTIONS.find((selection) => selection === value);
}

export function extractStandaloneOptionsError(
  status:
    | Pick<DaemonWorkspaceProvidersStatus, 'errors' | 'providers'>
    | undefined,
): string | undefined {
  if (!status) return undefined;
  const topError = status.errors
    ?.find((cell) => typeof cell.error === 'string' && cell.error.trim())
    ?.error?.trim();
  if (topError) return topError;
  const providerError = status.providers
    .find(
      (provider) =>
        provider.status === 'error' &&
        typeof provider.error === 'string' &&
        provider.error.trim(),
    )
    ?.error?.trim();
  return providerError || undefined;
}

export function mapProviderStatus(
  status:
    | Pick<
        DaemonWorkspaceProvidersStatus,
        'current' | 'approvalMode' | 'providers' | 'newSessionPolicy'
      >
    | undefined,
  preferredCurrentModel?: string,
): {
  models: DaemonModelInfo[];
  currentModel?: string;
  policyModel?: string;
  newSessionPolicy?: DaemonWorkspaceNewSessionPolicyPreview;
  currentMode?: string;
  contextWindow?: number;
} {
  if (!status) return { models: [] };
  const seen = new Set<string>();
  const models: DaemonModelInfo[] = [];
  let currentModel = preferredCurrentModel ?? status.current?.modelId;
  const currentMode = status.approvalMode;
  let contextWindow: number | undefined;

  for (const provider of status.providers) {
    for (const model of provider.models) {
      if (!currentModel && model.isCurrent) currentModel = model.modelId;
      if (
        contextWindow === undefined &&
        (currentModel ? model.modelId === currentModel : model.isCurrent)
      ) {
        contextWindow = model.contextLimit;
      }
      const modelKey = [
        provider.authType,
        model.modelId,
        model.baseUrl ?? '',
        model.envKey ?? '',
      ].join('\0');
      if (seen.has(modelKey)) continue;
      seen.add(modelKey);
      const reasoningPreview = mapReasoningControls(model.configOptions);
      const description =
        typeof model.description === 'string' && model.description.trim()
          ? model.description.trim()
          : undefined;
      models.push({
        id: model.modelId,
        channelKey: validChannelKey(model.channelKey),
        baseModelId: model.baseModelId,
        label: model.name || model.modelId,
        ...(description ? { description } : {}),
        authType: provider.authType,
        ...(model.contextLimit !== undefined
          ? { contextWindow: model.contextLimit }
          : {}),
        ...(model.modalities !== undefined
          ? { modalities: model.modalities }
          : {}),
        ...(model.baseUrl !== undefined ? { baseUrl: model.baseUrl } : {}),
        ...(model.envKey !== undefined ? { envKey: model.envKey } : {}),
        ...(model.preferenceKey !== undefined
          ? { preferenceKey: model.preferenceKey }
          : {}),
        ...(model.registryRouteKey !== undefined
          ? { registryRouteKey: model.registryRouteKey }
          : {}),
        ...(model.endpointHost !== undefined
          ? { endpointHost: model.endpointHost }
          : {}),
        ...(model.isRuntime ? { isRuntime: true } : {}),
        ...(reasoningPreview ? { reasoningPreview } : {}),
      });
    }
  }

  const newSessionPolicy = status.newSessionPolicy;
  const policyModel =
    newSessionPolicy?.modelMode === 'pinned' &&
    newSessionPolicy.modelId &&
    models.some((model) => model.id === newSessionPolicy.modelId)
      ? newSessionPolicy.modelId
      : undefined;

  return {
    models,
    currentModel,
    currentMode,
    contextWindow,
    ...(policyModel !== undefined ? { policyModel } : {}),
    ...(newSessionPolicy !== undefined ? { newSessionPolicy } : {}),
  };
}

export function mapSessionContextModels(
  status: DaemonSessionContextStatus | undefined,
):
  | {
      models: DaemonModelInfo[];
      currentModel?: string;
      contextWindow?: number;
    }
  | undefined {
  const modelState = getRecord(status?.state?.models);
  if (!modelState) return undefined;

  const currentModel =
    getString(modelState, 'currentModelId') ??
    getString(modelState, 'currentModel');
  const availableModels = modelState['availableModels'];
  const models: DaemonModelInfo[] = [];
  let contextWindow: number | undefined;

  if (Array.isArray(availableModels)) {
    for (const rawModel of availableModels) {
      const model = getRecord(rawModel);
      const modelId =
        getString(model, 'modelId') ??
        getString(model, 'id') ??
        getString(model, 'value');
      if (!modelId) continue;
      const meta = getRecord(model?.['_meta']);
      const rawModalities = getRecord(meta?.['modalities']);
      const modalities: DaemonModelInfo['modalities'] = rawModalities
        ? {}
        : undefined;
      if (rawModalities && modalities) {
        for (const key of ['image', 'pdf', 'audio', 'video'] as const) {
          if (typeof rawModalities[key] === 'boolean') {
            modalities[key] = rawModalities[key];
          }
        }
      }
      const modelContextWindow =
        getNumber(meta, 'contextLimit') ??
        getNumber(meta, 'contextWindow') ??
        getNumber(model, 'contextLimit') ??
        getNumber(model, 'contextWindow');
      if (
        contextWindow === undefined &&
        currentModel !== undefined &&
        modelId === currentModel
      ) {
        contextWindow = modelContextWindow;
      }
      const description = getString(model, 'description')?.trim();
      const reasoningPreview = mapReasoningControls(
        meta?.['configOptions'] ?? model?.['configOptions'],
      );
      models.push({
        id: modelId,
        channelKey: validChannelKey(meta?.['channelKey']),
        baseModelId:
          getString(meta, 'baseModelId') ??
          getString(model, 'baseModelId') ??
          stripAcpAuthSuffix(modelId),
        label: getString(model, 'name') ?? getString(model, 'label') ?? modelId,
        ...(description ? { description } : {}),
        ...(getString(meta, 'authType') !== undefined
          ? { authType: getString(meta, 'authType') }
          : {}),
        ...(modelContextWindow !== undefined
          ? { contextWindow: modelContextWindow }
          : {}),
        ...(modalities !== undefined ? { modalities } : {}),
        ...(getString(meta, 'baseUrl') !== undefined
          ? { baseUrl: getString(meta, 'baseUrl') }
          : {}),
        ...(getString(meta, 'envKey') !== undefined
          ? { envKey: getString(meta, 'envKey') }
          : {}),
        ...(typeof meta?.['isRuntime'] === 'boolean'
          ? { isRuntime: meta['isRuntime'] }
          : {}),
        ...(reasoningPreview ? { reasoningPreview } : {}),
      });
    }
  }

  if (!currentModel && models.length === 0 && !Array.isArray(availableModels))
    return undefined;
  return { models, currentModel, contextWindow };
}

export function mapReasoningControls(
  configOptions: unknown,
): DaemonReasoningControls | undefined {
  if (!Array.isArray(configOptions)) return undefined;
  const option = configOptions
    .map(getRecord)
    .find((item) => getString(item, 'id') === 'reasoning_effort');
  const rawOptions = option?.['options'];
  if (!option || !Array.isArray(rawOptions)) return undefined;
  const values = rawOptions.flatMap((item) => {
    const value = parseReasoningSelection(getString(getRecord(item), 'value'));
    return value ? [value] : [];
  });
  const meta = getRecord(option['_meta']);
  const reasoningMeta = getRecord(meta?.['qwenCode/reasoning']);
  const thinkingMandatory = reasoningMeta?.['thinkingMandatory'] === true;
  if (!thinkingMandatory && !values.includes('none')) return undefined;
  const currentValue = parseReasoningSelection(
    getString(option, 'currentValue'),
  );
  if (!currentValue || !values.includes(currentValue)) return undefined;
  if (thinkingMandatory && currentValue === 'none') return undefined;
  const effortValues = values.filter(
    (value) => value !== 'none' && value !== 'default',
  );
  if (reasoningMeta?.['toggleOnly'] === true) {
    if (!values.includes('default')) return undefined;
    return {
      enabled: currentValue !== 'none',
      effort: 'default',
      efforts: [],
      ...(reasoningMeta?.['canEnable'] === false ? { canEnable: false } : {}),
      ...(thinkingMandatory ? { canDisable: false } : {}),
    };
  }
  if (effortValues.length === 0) return undefined;
  const defaultEffort = effortValues.find(
    (value) => value === getString(reasoningMeta, 'defaultEffort'),
  );
  const effort =
    effortValues.find((value) => value === currentValue) ??
    defaultEffort ??
    'default';
  return {
    enabled: currentValue !== 'none',
    effort,
    efforts: effortValues,
    ...(defaultEffort ? { defaultEffort } : {}),
    ...(reasoningMeta?.['canEnable'] === false ? { canEnable: false } : {}),
    ...(reasoningMeta?.['enableValue'] === 'default'
      ? { enableValue: 'default' as const }
      : {}),
    ...(thinkingMandatory ? { canDisable: false } : {}),
  };
}

export function mapWorkflowMode(
  configOptions: unknown,
): Pick<DaemonConnectionState, 'workflowMode' | 'workflowModeStatus'> {
  const unknown = {
    workflowMode: undefined,
    workflowModeStatus: 'unknown' as const,
  };
  if (!Array.isArray(configOptions)) return unknown;
  const matches = configOptions
    .map(getRecord)
    .filter((item) => item?.['id'] === 'workflow_mode');
  if (matches.length === 0) {
    return { workflowMode: undefined, workflowModeStatus: 'unsupported' };
  }
  if (matches.length !== 1) return unknown;
  const option = matches[0];
  const value = option?.['currentValue'];
  const choices = option?.['options'];
  const meta = getRecord(getRecord(option?.['_meta'])?.['qwen.workflowMode']);
  if (
    option?.['type'] !== 'select' ||
    (value !== 'on' && value !== 'off') ||
    !Array.isArray(choices) ||
    !['on', 'off'].every((choice) =>
      choices.some((item) => getRecord(item)?.['value'] === choice),
    ) ||
    typeof meta?.['available'] !== 'boolean' ||
    typeof meta['effective'] !== 'boolean' ||
    meta['effective'] !== (value === 'on' && meta['available']) ||
    (meta['reason'] !== undefined && typeof meta['reason'] !== 'string')
  )
    return unknown;
  return {
    workflowModeStatus: 'ready',
    workflowMode: {
      requested: value === 'on',
      available: meta['available'],
      effective: meta['effective'],
      ...(typeof meta['reason'] === 'string' ? { reason: meta['reason'] } : {}),
    },
  };
}

export function getConfigOptionsUpdate(
  event: DaemonEvent,
): { configOptions: unknown; reasoningPersisted?: true } | undefined {
  if (event.type !== 'session_update') return undefined;
  const update = getSessionUpdatePayload(event.data);
  if (update?.sessionUpdate !== 'config_option_update') return undefined;
  return {
    configOptions: update.configOptions,
    ...(getRecord(update['_meta'])?.['qwenCode/reasoningSelectionPersisted'] ===
    true
      ? { reasoningPersisted: true }
      : {}),
  };
}

export function applyConfigOptions(
  current: DaemonConnectionState,
  configOptions: unknown,
): DaemonConnectionState {
  const mode = mapWorkflowMode(configOptions);
  return {
    ...current,
    ...mode,
    ...(mode.workflowModeStatus === 'unknown'
      ? { workflowMode: current.workflowMode }
      : {}),
    reasoning: mapReasoningControls(configOptions),
    context:
      current.context && Array.isArray(configOptions)
        ? {
            ...current.context,
            state: { ...current.context.state, configOptions },
          }
        : current.context,
  };
}

export function mergeModelMetadata(
  models: DaemonModelInfo[],
  fallbackModels: readonly DaemonModelInfo[] | undefined,
): DaemonModelInfo[] {
  if (models.length === 0 || !fallbackModels || fallbackModels.length === 0) {
    return models;
  }
  const byId = new Map<string, DaemonModelInfo>();
  for (const candidate of fallbackModels) {
    if (
      !candidate.reasoningPreview &&
      !candidate.description &&
      !candidate.preferenceKey &&
      !candidate.registryRouteKey &&
      !candidate.endpointHost
    ) {
      continue;
    }
    const existing = byId.get(candidate.id);
    if (!existing) {
      byId.set(candidate.id, candidate);
      continue;
    }
    const nextReasoningPreview =
      existing.reasoningPreview ?? candidate.reasoningPreview;
    const nextDescription = existing.description ?? candidate.description;
    const nextPreferenceKey = existing.preferenceKey ?? candidate.preferenceKey;
    const nextRegistryRouteKey =
      existing.registryRouteKey ?? candidate.registryRouteKey;
    const nextEndpointHost = existing.endpointHost ?? candidate.endpointHost;
    if (
      nextReasoningPreview === existing.reasoningPreview &&
      nextDescription === existing.description &&
      nextPreferenceKey === existing.preferenceKey &&
      nextRegistryRouteKey === existing.registryRouteKey &&
      nextEndpointHost === existing.endpointHost
    ) {
      continue;
    }
    byId.set(candidate.id, {
      ...existing,
      ...(nextReasoningPreview
        ? { reasoningPreview: nextReasoningPreview }
        : {}),
      ...(nextDescription ? { description: nextDescription } : {}),
      ...(nextPreferenceKey ? { preferenceKey: nextPreferenceKey } : {}),
      ...(nextRegistryRouteKey
        ? { registryRouteKey: nextRegistryRouteKey }
        : {}),
      ...(nextEndpointHost ? { endpointHost: nextEndpointHost } : {}),
    });
  }
  if (byId.size === 0) return models;
  return models.map((model) => {
    const fallback = byId.get(model.id);
    if (!fallback) return model;
    const description = model.description ?? fallback.description;
    const reasoningPreview =
      model.reasoningPreview ?? fallback.reasoningPreview;
    const preferenceKey = model.preferenceKey ?? fallback.preferenceKey;
    const registryRouteKey =
      model.registryRouteKey ?? fallback.registryRouteKey;
    const endpointHost = model.endpointHost ?? fallback.endpointHost;
    if (
      description === model.description &&
      reasoningPreview === model.reasoningPreview &&
      preferenceKey === model.preferenceKey &&
      registryRouteKey === model.registryRouteKey &&
      endpointHost === model.endpointHost
    ) {
      return model;
    }
    return {
      ...model,
      ...(description ? { description } : {}),
      ...(reasoningPreview ? { reasoningPreview } : {}),
      ...(preferenceKey ? { preferenceKey } : {}),
      ...(registryRouteKey ? { registryRouteKey } : {}),
      ...(endpointHost ? { endpointHost } : {}),
    };
  });
}

export function applyUnavailableSessionContext(
  current: DaemonConnectionState,
  context: DaemonSessionContextStatus,
): DaemonConnectionState {
  return {
    ...current,
    context: current.context ?? context,
    ...(current.workflowModeStatus === 'syncing'
      ? { workflowModeStatus: 'unknown' as const }
      : {}),
  };
}

export function hasSessionContextModelCatalog(
  context: DaemonSessionContextStatus | undefined,
): boolean {
  if (!context || context.unavailable) return false;
  const models = mapSessionContextModels(context);
  const rawModels = getRecord(context.state.models);
  return Boolean(
    models &&
      (models.models.length > 0 ||
        Array.isArray(rawModels?.['availableModels'])),
  );
}

export function applyUnavailableModelRefresh(
  current: DaemonConnectionState,
  providers: NonNullable<DaemonConnectionState['providers']>,
  providerModels: DaemonModelInfo[],
  readOnly: boolean,
  modelCatalogWarning: string | undefined,
): DaemonConnectionState {
  if (!hasSessionContextModelCatalog(current.context)) {
    if (providerModels.length > 0) {
      return {
        ...current,
        providers,
        models: providerModels,
        contextWindow:
          providerModels.find((model) => model.id === current.currentModel)
            ?.contextWindow ?? current.contextWindow,
      };
    }
    if (!readOnly && !modelCatalogWarning && !providers.current?.authType) {
      return { ...current, providers, models: [] };
    }
    return { ...current, providers };
  }
  return {
    ...current,
    providers,
    ...(current.models
      ? { models: mergeModelMetadata(current.models, providerModels) }
      : {}),
  };
}

export function resolveSessionModelRefresh(
  status: DaemonSessionContextStatus,
  sessionId: string,
  currentContext: DaemonSessionContextStatus | undefined,
  providers: NonNullable<DaemonConnectionState['providers']>,
  readOnly: boolean,
  modelCatalogWarning: string | undefined,
) {
  if (status.sessionId !== sessionId) {
    throw new Error('Unable to read the refreshed session model list.');
  }
  const providerModels = mapProviderStatus(providers).models;
  if (status.unavailable) {
    if (!readOnly && hasSessionContextModelCatalog(currentContext)) {
      throw new Error('Unable to read the refreshed session model list.');
    }
    if (
      !readOnly &&
      providerModels.length === 0 &&
      providers.current?.authType &&
      !modelCatalogWarning
    ) {
      throw new Error(
        providers.errors?.[0]?.error ??
          'Unable to read the refreshed model list.',
      );
    }
    return {
      refreshed: undefined,
      providerModels,
      applyUnavailable: (current: DaemonConnectionState) =>
        applyUnavailableModelRefresh(
          current,
          providers,
          providerModels,
          readOnly,
          modelCatalogWarning,
        ),
    };
  }
  const refreshed = mapSessionContextModels(status);
  if (!refreshed && providers.current?.authType) {
    throw new Error('Unable to read the refreshed session model list.');
  }
  return { refreshed, providerModels, applyUnavailable: undefined };
}

export function applySessionConfigContext(
  current: DaemonConnectionState,
  context: DaemonSessionContextStatus,
  modelsAtReadStart: DaemonConnectionState['models'],
): DaemonConnectionState {
  if (context.unavailable) {
    return applyUnavailableSessionContext(current, context);
  }
  const models =
    current.models === modelsAtReadStart
      ? mapSessionContextModels(context)
      : undefined;
  const fallbackModels =
    models && models.models.length > 0
      ? [
          ...(current.providers
            ? mapProviderStatus(current.providers).models
            : []),
          ...(current.models ?? []),
        ]
      : undefined;
  const mergedModels =
    models &&
    (models.models.length > 0 ||
      Array.isArray(getRecord(context.state.models)?.['availableModels']))
      ? mergeModelMetadata(models.models, fallbackModels)
      : undefined;
  const mode = getCurrentMode(context);
  return applyConfigOptions(
    {
      ...current,
      ...(mergedModels ? { models: mergedModels } : {}),
      currentModel: models?.currentModel ?? current.currentModel,
      currentMode: mode ?? current.currentMode,
      planExecutionMode:
        mode !== undefined
          ? getPlanExecutionMode(context)
          : current.planExecutionMode,
      contextWindow: models?.contextWindow ?? current.contextWindow,
      context: {
        ...context,
        recovery: current.context?.recovery ?? context.recovery,
      },
    },
    context.state.configOptions ?? [],
  );
}

export function resolveModelSelectionWindow(
  current: Pick<
    DaemonConnectionState,
    'currentModel' | 'models' | 'contextWindow'
  >,
  modelId: string,
  initialModel: string | undefined,
): { contextWindow: number | undefined; preservedLiveWindow: boolean } {
  const preservedLiveWindow =
    initialModel === modelId &&
    current.currentModel === modelId &&
    current.contextWindow !== undefined;
  const contextWindow = preservedLiveWindow
    ? current.contextWindow
    : (current.models?.find((model) => model.id === modelId)?.contextWindow ??
      current.contextWindow);
  return { contextWindow, preservedLiveWindow };
}

export function resolveModelContextWindow(
  context: DaemonSessionContextStatus | undefined,
  modelId: string,
  currentContextWindow: number | undefined,
): number | undefined {
  const contextModels = mapSessionContextModels(context);
  return (
    (contextModels?.currentModel === modelId
      ? contextModels.contextWindow
      : undefined) ??
    contextModels?.models.find((model) => model.id === modelId)
      ?.contextWindow ??
    currentContextWindow
  );
}

export function resolveSessionContextModelUpdate(
  current: Pick<
    DaemonConnectionState,
    'currentModel' | 'models' | 'contextWindow'
  >,
  context: DaemonSessionContextStatus,
  modelsAtReadStart: DaemonConnectionState['models'],
  beforeContextWindow: number | undefined,
): Pick<DaemonConnectionState, 'currentModel' | 'contextWindow'> {
  const contextModels =
    current.models === modelsAtReadStart
      ? mapSessionContextModels(context)
      : undefined;
  const currentModel = contextModels?.currentModel ?? current.currentModel;
  const canApplyContextWindow =
    contextModels !== undefined &&
    current.contextWindow === beforeContextWindow &&
    (currentModel !== current.currentModel ||
      current.contextWindow === undefined);
  const contextWindow = canApplyContextWindow
    ? (contextModels.contextWindow ??
      (currentModel !== undefined
        ? (contextModels.models.find((model) => model.id === currentModel)
            ?.contextWindow ??
          current.models?.find((model) => model.id === currentModel)
            ?.contextWindow)
        : undefined) ??
      current.contextWindow)
    : current.contextWindow;
  return { currentModel, contextWindow };
}

export function mapSessionContextReasoning(
  status: DaemonSessionContextStatus | undefined,
): DaemonReasoningControls | undefined {
  return mapReasoningControls(status?.state?.configOptions);
}

export function mapSupportedCommands(
  status: DaemonSessionSupportedCommandsStatus | undefined,
): {
  commands: DaemonCommandInfo[];
  skills: string[];
} {
  if (!status) return { commands: [], skills: [] };

  const commands = status.availableCommands.map((command) => ({
    name: command.name,
    description: command.description || '',
    ...(command.input?.hint ? { argumentHint: command.input.hint } : {}),
    ...(command.input === null ? { autoSubmit: true } : {}),
    ...mapCommandMeta(command._meta),
    raw: command,
  }));
  return {
    commands: mergeAvailableSkills(commands, status.availableSkills),
    skills: status.availableSkills,
  };
}

// Older daemons report skill membership separately. Only an explicit
// non-skill command overrides a skill with the same name.
export function isExplicitNonSkillCommand(command: DaemonCommandInfo): boolean {
  return (
    command.source === 'builtin-command' ||
    command.raw._meta?.['isSkill'] === false
  );
}

function mergeAvailableSkills(
  commands: DaemonCommandInfo[],
  skills: readonly string[],
): DaemonCommandInfo[] {
  const byName = new Map(commands.map((command) => [command.name, command]));
  const skillCommands: DaemonCommandInfo[] = [];
  for (const name of skills) {
    const command = byName.get(name);
    if (command && isExplicitNonSkillCommand(command)) continue;
    skillCommands.push({
      name,
      description: '',
      displayCategory: 'skill',
      raw: { name, description: '', input: null, _meta: { source: 'skill' } },
    });
  }
  return mergeCommands(commands, skillCommands);
}

/**
 * Maps the session-less `/workspace/skills` status into slash-command entries.
 *
 * Session creation is deferred until the first prompt, so before any session
 * exists the only way to populate skill-backed slash commands (e.g. `/review`)
 * is this workspace-level status, which the daemon answers from `Config`'s
 * SkillManager without a live session. The shape mirrors the skills portion of
 * {@link mapSupportedCommands} so the deferred bootstrap and the post-attach
 * snapshot stay consistent — except workspace status carries real descriptions
 * and argument hints, which we surface here.
 */
export function mapWorkspaceSkills(
  status: DaemonWorkspaceSkillsStatus | undefined,
): {
  commands: DaemonCommandInfo[];
  skills: string[];
} {
  if (!status) return { commands: [], skills: [] };

  const availableSkills = status.skills.filter(
    (skill) => skill.status === 'ok',
  );

  const commands = availableSkills.map((skill) => ({
    name: skill.name,
    description: skill.description || '',
    displayCategory: 'skill' as const,
    ...(skill.argumentHint ? { argumentHint: skill.argumentHint } : {}),
    raw: {
      name: skill.name,
      description: skill.description || '',
      input: skill.argumentHint ? { hint: skill.argumentHint } : null,
      _meta: { source: 'skill' },
    } satisfies DaemonAvailableCommand,
  }));

  return {
    commands,
    skills: availableSkills.map((skill) => skill.name),
  };
}

export function mergeCommands(
  ...groups: DaemonCommandInfo[][]
): DaemonCommandInfo[] {
  const byName = new Map<string, DaemonCommandInfo>();
  for (const group of groups) {
    for (const command of group) {
      const existing = byName.get(command.name);
      if (existing) {
        byName.set(command.name, {
          ...existing,
          ...command,
          description: command.description || existing.description,
          argumentHint: command.argumentHint ?? existing.argumentHint,
          raw: command.raw,
        });
      } else {
        byName.set(command.name, command);
      }
    }
  }
  return [...byName.values()];
}

function clearConnectionRetryStatus(
  setConnection: Dispatch<SetStateAction<DaemonConnectionState>>,
): void {
  setConnection((current) =>
    current.retryStatus === undefined
      ? current
      : { ...current, retryStatus: null },
  );
}

export function updateConnectionFromDaemonEvent(
  event: DaemonEvent,
  setConnection: Dispatch<SetStateAction<DaemonConnectionState>>,
): void {
  const data = getRecord(event.data);
  if (
    (event.type === 'turn_complete' || event.type === 'turn_error') &&
    data?.['queuedOnly'] === true
  ) {
    return;
  }
  if (event.type === 'session_update') {
    const update = getRecord(getRecord(event.data)?.['update']);
    const sessionUpdateType = getString(update, 'sessionUpdate');
    if (
      sessionUpdateType === 'agent_message_chunk' ||
      sessionUpdateType === 'agent_thought_chunk' ||
      sessionUpdateType === 'tool_call' ||
      sessionUpdateType === 'tool_call_update'
    ) {
      clearConnectionRetryStatus(setConnection);
    }
    const meta = getRecord(update?.['_meta']);
    if (
      update?.['sessionUpdate'] === 'session_info_update' &&
      meta?.['parentToolCallId'] === undefined
    ) {
      recordChannelSample(getRecord(meta?.['modelChannel']));
      const count = getNumber(meta, 'contextSummaryCount');
      if (count !== undefined && Number.isSafeInteger(count) && count >= 0) {
        setConnection((current) => ({
          ...current,
          contextSummaryCount: count,
        }));
      }
    }
    const backgroundTurn = parseDaemonBackgroundTurn(meta?.['backgroundTurn']);
    if (
      backgroundTurn &&
      meta?.['source'] === 'background_notification_turn_started'
    ) {
      setConnection((current) =>
        current.finishedBackgroundTurnId === backgroundTurn.turnId
          ? current
          : {
              ...current,
              backgroundTurn,
              backgroundTurnObservedAt: performance.now(),
            },
      );
    }
    const tokenUsage = getUsageTokenUsage(update);
    if (tokenUsage) {
      setConnection((current) => ({
        ...current,
        tokenUsage,
        tokenCount: getTokenCountFromUsage(tokenUsage),
      }));
    }
    const usageUpdate = getUsageUpdateContext(update);
    if (usageUpdate) {
      setConnection((current) => ({
        ...current,
        ...(usageUpdate.size !== undefined
          ? { contextWindow: usageUpdate.size }
          : {}),
        ...(usageUpdate.used !== undefined
          ? { tokenCount: usageUpdate.used }
          : {}),
      }));
    }
    const goalState = getGoalState(update);
    if (goalState) {
      setConnection((current) => ({
        ...current,
        goalState: selectGoalState(current.goalState, goalState),
      }));
    }
    if (sessionUpdateType === 'available_commands_update') {
      const { commands, skills } = mapAvailableCommandsUpdate(update);
      // An available_commands_update is the daemon's authoritative snapshot of
      // the current slash commands, so assign it directly (matching `skills`)
      // rather than keeping the previous list when it is empty — otherwise a
      // command list that shrank to empty would leave stale entries
      // autocompleting.
      setConnection((current) => ({
        ...current,
        commands,
        skills,
      }));
    }
    return;
  }

  switch (event.type) {
    case 'retry_status': {
      const data = getRecord(event.data);
      const eventSessionId = getString(data, 'sessionId');
      setConnection((current) => {
        if (
          eventSessionId &&
          current.sessionId &&
          eventSessionId !== current.sessionId
        ) {
          return current;
        }
        const parsed = parseDaemonRetryStatusEvent(data);
        if (!parsed) return current;
        if (!parsed.active) {
          return current.retryStatus === null
            ? current
            : { ...current, retryStatus: null };
        }
        return { ...current, retryStatus: parsed.status };
      });
      break;
    }
    case 'prompt_cancelled':
      clearConnectionRetryStatus(setConnection);
      break;
    case 'turn_complete':
    case 'turn_error': {
      const data = getRecord(event.data);
      const promptId = getString(data, 'promptId') ?? event.promptId;
      const usageUpdate =
        event.type === 'turn_complete'
          ? getTurnCompleteUsageUpdate(data)
          : undefined;
      setConnection((current) => {
        const clearBackground = current.backgroundTurn?.turnId === promptId;
        const clearRetry = current.retryStatus !== undefined;
        if (!clearBackground && !usageUpdate && !clearRetry) return current;
        return {
          ...current,
          ...(clearRetry ? { retryStatus: null } : {}),
          ...(clearBackground
            ? {
                backgroundTurn: undefined,
                finishedBackgroundTurnId: promptId,
                backgroundTurnObservedAt: performance.now(),
              }
            : {}),
          ...(usageUpdate?.size !== undefined
            ? { contextWindow: usageUpdate.size }
            : {}),
          ...(usageUpdate?.used !== undefined
            ? { tokenCount: usageUpdate.used }
            : {}),
        };
      });
      break;
    }
    case 'git_branch_changed': {
      const data = getRecord(event.data);
      const workspaceCwd = getString(data, 'workspaceCwd');
      const branch = getString(data, 'branch');
      setConnection((current) =>
        (current.sessionContext !== undefined &&
          current.sessionContext.kind !== 'workspace') ||
        (workspaceCwd && workspaceCwd !== current.workspaceCwd)
          ? current
          : { ...current, gitBranch: branch },
      );
      break;
    }
    case 'git_status_changed': {
      const data = getRecord(event.data);
      const workspaceCwd = getString(data, 'workspaceCwd');
      setConnection((current) =>
        (current.sessionContext !== undefined &&
          current.sessionContext.kind !== 'workspace') ||
        (workspaceCwd && workspaceCwd !== current.workspaceCwd)
          ? current
          : {
              ...current,
              gitStatus: data as unknown as DaemonWorkspaceGitStatus,
            },
      );
      break;
    }
    case 'session_metadata_updated': {
      const data = getRecord(event.data);
      if (Object.prototype.hasOwnProperty.call(data ?? {}, 'displayName')) {
        const displayName = getString(data, 'displayName');
        const titleSource = getString(data, 'titleSource');
        setConnection((current) => ({
          ...current,
          displayName,
          ...(displayName
            ? {
                displayNameHint: undefined,
                displayNameHintSessionId: undefined,
              }
            : {}),
          titleSource:
            displayName && (titleSource === 'manual' || titleSource === 'auto')
              ? titleSource
              : // A metadata event that echoes the unchanged name without an
                // explicit provenance (the bridge's pr-only publish) does not
                // change the title, so it must not strip the provenance the
                // `/clear` carry reads. Only a changed name of unknown
                // provenance resets it.
                displayName && displayName === current.displayName
                ? current.titleSource
                : undefined,
        }));
      }
      break;
    }
    case 'model_switched': {
      const modelId = getRecord(event.data)?.['modelId'];
      if (typeof modelId === 'string') {
        setConnection((current) => ({
          ...current,
          currentModel: modelId || undefined,
          contextWindow: modelId
            ? current.currentModel === modelId &&
              current.contextWindow !== undefined
              ? current.contextWindow
              : (current.models?.find((model) => model.id === modelId)
                  ?.contextWindow ?? current.contextWindow)
            : undefined,
          reasoning:
            current.currentModel === modelId ? current.reasoning : undefined,
        }));
      }
      break;
    }
    case 'session_snapshot': {
      const data = getRecord(event.data);
      const mode = getString(data, 'currentApprovalMode');
      if (mode)
        setConnection((current) => ({
          ...current,
          currentMode: mode,
          planExecutionMode:
            mode === 'plan' ? getString(data, 'planExecutionMode') : undefined,
        }));
      break;
    }
    case 'approval_mode_changed': {
      const data = getRecord(event.data);
      const eventSessionId = getString(data, 'sessionId');
      const mode = getString(data, 'next') ?? getString(data, 'mode');
      if (mode) {
        setConnection((current) => {
          if (
            eventSessionId &&
            current.sessionId &&
            eventSessionId !== current.sessionId
          ) {
            return current;
          }
          return {
            ...current,
            currentMode: mode,
            planExecutionMode:
              mode === 'plan'
                ? getString(data, 'planExecutionMode')
                : undefined,
          };
        });
      }
      break;
    }
    default:
      break;
  }
}

/**
 * Reconcile a `goal()` READ against whatever landed while it was in flight.
 *
 * A read the daemon answered while goal-less carries no `clearedGoal`
 * tombstone, so `selectGoalState` derives the clear target from the goal a
 * concurrent create installed meanwhile — accepting the clear AND tombstoning
 * that goal's identity, after which its own later frames at the same revision
 * are rejected as superseded. Stamp the read with the goal observed when it was
 * ISSUED: a bare-null response may only clear the goal it actually observed.
 *
 * Returns `current` unchanged when the read is stale, so callers can compare
 * identity to skip the state write entirely.
 */
export function selectGoalStateFromRead(
  current: GoalSnapshotV2 | undefined,
  incoming: GoalSnapshotV2,
  observedGoalId: string | undefined,
): GoalSnapshotV2 {
  if (
    incoming.goal === null &&
    !incoming.clearedGoal &&
    current?.goal &&
    current.goal.goalId !== observedGoalId
  ) {
    return current;
  }
  return selectGoalState(current, incoming);
}

export function selectGoalState(
  current: GoalSnapshotV2 | undefined,
  incoming: GoalSnapshotV2,
): GoalSnapshotV2 {
  const supersededByCurrent = current
    ? supersededGoals.get(current)
    : undefined;
  let displacedGoal: GoalOrderIdentity | undefined;
  if (incoming.goal === null) {
    const clearedGoal =
      incoming.clearedGoal ??
      current?.goal ??
      (current ? clearedGoalOrder.get(current) : undefined);
    if (clearedGoal) {
      if (
        current?.goal &&
        (current.goal.goalId !== clearedGoal.goalId ||
          current.goal.revision > clearedGoal.revision ||
          (current.goal.revision === clearedGoal.revision &&
            current.goal.updatedAt > clearedGoal.updatedAt))
      ) {
        return current;
      }
      displacedGoal = {
        goalId: clearedGoal.goalId,
        revision: clearedGoal.revision,
        updatedAt: clearedGoal.updatedAt,
      };
      clearedGoalOrder.set(incoming, displacedGoal);
    }
  }
  if (current?.goal === null && incoming.goal) {
    const clearedGoal = clearedGoalOrder.get(current);
    if (
      clearedGoal?.goalId === incoming.goal.goalId &&
      isSupersededGoalFrame(clearedGoal, incoming.goal)
    ) {
      return current;
    }
  }
  if (current && incoming.goal) {
    // A goal this session already cleared or replaced must not come back over
    // its successor. `goal-runtime` attaches `clearedGoal` only to a clear, so
    // for a replacement this ledger is the sole ordering identity a
    // different-goalId frame can be judged against.
    const superseded = supersededByCurrent?.get(incoming.goal.goalId);
    if (superseded && isSupersededGoalFrame(superseded, incoming.goal)) {
      return current;
    }
  }
  if (
    current?.goal &&
    incoming.goal &&
    current.goal.goalId === incoming.goal.goalId &&
    (incoming.goal.revision < current.goal.revision ||
      (incoming.goal.revision === current.goal.revision &&
        incoming.goal.updatedAt < current.goal.updatedAt))
  ) {
    return current;
  }
  if (
    current?.goal &&
    incoming.goal &&
    current.goal.goalId !== incoming.goal.goalId
  ) {
    displacedGoal = {
      goalId: current.goal.goalId,
      revision: current.goal.revision,
      updatedAt: current.goal.updatedAt,
    };
  }
  rememberSupersededGoals(incoming, supersededByCurrent, displacedGoal);
  // Null and different-goal snapshots have no shared revision domain, so keep
  // their existing transport arrival-order semantics.
  return incoming;
}

interface GoalOrderIdentity {
  goalId: string;
  revision: number;
  updatedAt: number;
}

/** True when `goal` is at or behind an identity the session already superseded. */
function isSupersededGoalFrame(
  superseded: GoalOrderIdentity,
  goal: { revision: number; updatedAt: number },
): boolean {
  return (
    goal.revision < superseded.revision ||
    (goal.revision === superseded.revision &&
      goal.updatedAt <= superseded.updatedAt)
  );
}

/**
 * Carry the superseded-goal ledger forward onto the accepted snapshot, adding
 * the goal this snapshot displaces. The ledger is bounded: a session replaces
 * goals a handful of times, and only the most recent identities can still have
 * frames in flight.
 */
function rememberSupersededGoals(
  snapshot: GoalSnapshotV2,
  inherited: ReadonlyMap<string, GoalOrderIdentity> | undefined,
  displaced: GoalOrderIdentity | undefined,
): void {
  if (!inherited && !displaced) return;
  const next = new Map(inherited ?? []);
  // An accepted goal is live again (a newer revision cleared the guard above),
  // so its stale identity no longer applies.
  if (snapshot.goal) next.delete(snapshot.goal.goalId);
  if (displaced) {
    next.delete(displaced.goalId);
    next.set(displaced.goalId, displaced);
  }
  while (next.size > MAX_SUPERSEDED_GOALS) {
    const oldest = next.keys().next();
    if (oldest.done) break;
    next.delete(oldest.value);
  }
  if (next.size === 0) return;
  supersededGoals.set(snapshot, next);
}

const MAX_SUPERSEDED_GOALS = 8;

const clearedGoalOrder = new WeakMap<GoalSnapshotV2, GoalOrderIdentity>();

/**
 * Identities of goals a snapshot has superseded (cleared or replaced),
 * inherited forward so a late frame from any of them cannot resurrect over the
 * goal that displaced it.
 */
const supersededGoals = new WeakMap<
  GoalSnapshotV2,
  ReadonlyMap<string, GoalOrderIdentity>
>();

function getGoalState(
  update: Record<string, unknown> | undefined,
): GoalSnapshotV2 | undefined {
  const raw = getRecord(getRecord(update?.['_meta'])?.['goalState']);
  if (getNumber(raw, 'v') !== 2) return undefined;
  const activity = getString(raw, 'activity');
  if (
    activity !== 'idle' &&
    activity !== 'running' &&
    activity !== 'verifying'
  ) {
    return undefined;
  }
  if (raw?.['goal'] === null) {
    const clearedGoal = getRecord(raw['clearedGoal']);
    const clearedGoalId = getString(clearedGoal, 'goalId');
    const clearedRevision = getNumber(clearedGoal, 'revision');
    const clearedUpdatedAt = getNumber(clearedGoal, 'updatedAt');
    if (
      raw['clearedGoal'] !== undefined &&
      (!clearedGoalId ||
        clearedRevision === undefined ||
        clearedRevision <= 0 ||
        clearedUpdatedAt === undefined)
    ) {
      return undefined;
    }
    return {
      v: 2,
      goal: null,
      activity,
      ...(clearedGoalId &&
      clearedRevision !== undefined &&
      clearedUpdatedAt !== undefined
        ? {
            clearedGoal: {
              goalId: clearedGoalId,
              revision: clearedRevision,
              updatedAt: clearedUpdatedAt,
            },
          }
        : {}),
    };
  }
  const source = getRecord(raw?.['goal']);
  const goalId = getString(source, 'goalId');
  const revision = getNumber(source, 'revision');
  const objective = getString(source, 'objective');
  const status = getString(source, 'status');
  const evidenceCursor = getRecord(source?.['evidenceCursor']);
  const recordId = evidenceCursor?.['recordId'];
  const turnCount = getNumber(source, 'turnCount');
  const activeTimeMs = getNumber(source, 'activeTimeMs');
  const tokensUsed = getNumber(source, 'tokensUsed');
  const tokenBudget = getNumber(source, 'tokenBudget');
  const turnBudget = getNumber(source, 'turnBudget');
  const activeTimeBudgetMs = getNumber(source, 'activeTimeBudgetMs');
  const createdAt = getNumber(source, 'createdAt');
  const updatedAt = getNumber(source, 'updatedAt');
  if (
    !goalId ||
    revision === undefined ||
    !objective ||
    (status !== 'active' &&
      status !== 'paused' &&
      status !== 'blocked' &&
      status !== 'usage_limited' &&
      status !== 'complete') ||
    (recordId !== null && typeof recordId !== 'string') ||
    turnCount === undefined ||
    activeTimeMs === undefined ||
    createdAt === undefined ||
    updatedAt === undefined
  ) {
    return undefined;
  }
  const lastReason = getString(source, 'lastReason');
  const limitKindRaw = getString(source, 'limitKind');
  const limitKind =
    limitKindRaw === 'evidence_catalog' ||
    limitKindRaw === 'checkpoint_request' ||
    limitKindRaw === 'token_budget' ||
    limitKindRaw === 'turn_budget' ||
    limitKindRaw === 'time_budget'
      ? limitKindRaw
      : undefined;
  return {
    v: 2,
    activity,
    goal: {
      goalId,
      revision,
      objective,
      status,
      evidenceCursor: { recordId },
      turnCount,
      activeTimeMs,
      ...(tokensUsed !== undefined ? { tokensUsed } : {}),
      ...(tokenBudget !== undefined ? { tokenBudget } : {}),
      ...(turnBudget !== undefined ? { turnBudget } : {}),
      ...(activeTimeBudgetMs !== undefined ? { activeTimeBudgetMs } : {}),
      createdAt,
      updatedAt,
      ...(lastReason ? { lastReason } : {}),
      ...(limitKind ? { limitKind } : {}),
    },
  };
}

export function getSessionDisplayName(
  state: Record<string, unknown> | undefined,
  session?: { displayName?: string },
): string | undefined {
  const stateName = getString(state, 'displayName');
  if (stateName?.trim()) return stateName;
  const sessionName =
    typeof session?.displayName === 'string' ? session.displayName : undefined;
  return sessionName?.trim() ? sessionName : undefined;
}

export function getActiveSessionDisplayName(activeSession: {
  state?: Record<string, unknown>;
  session?: { displayName?: string };
}): string | undefined {
  return getSessionDisplayName(activeSession.state, activeSession.session);
}

export function resolveSwitchDisplayNameHint(
  client: DaemonClient | undefined,
  sessionId: string,
  targetWorkspaceCwd: string | undefined,
  explicitHint?: string,
  restoredDisplayName?: string,
): Pick<DaemonConnectionState, 'displayNameHint' | 'displayNameHintSessionId'> {
  const displayNameHint = explicitHint?.trim()
    ? explicitHint
    : restoredDisplayName?.trim()
      ? restoredDisplayName
      : client
        ? peekKnownSessionDisplayName(client, sessionId, targetWorkspaceCwd)
        : undefined;
  return {
    displayNameHint,
    displayNameHintSessionId:
      displayNameHint !== undefined ? sessionId : undefined,
  };
}

export function getConnectedDisplayNameFields(
  current: DaemonConnectionState,
  activeSession: {
    sessionId: string;
    state?: Record<string, unknown>;
    session?: { displayName?: string };
  },
): Pick<
  DaemonConnectionState,
  'displayName' | 'displayNameHint' | 'displayNameHintSessionId'
> {
  const displayName =
    getSessionDisplayName(activeSession.state, activeSession.session) ??
    (current.sessionId === activeSession.sessionId
      ? current.displayName
      : undefined);
  if (
    displayName ||
    current.displayNameHintSessionId !== activeSession.sessionId ||
    !current.displayNameHint
  ) {
    return {
      displayName,
      displayNameHint: undefined,
      displayNameHintSessionId: undefined,
    };
  }
  return {
    displayName,
    displayNameHint: current.displayNameHint,
    displayNameHintSessionId: current.displayNameHintSessionId,
  };
}

export function getCurrentMode(
  status: DaemonSessionContextStatus | undefined,
): string | undefined {
  const modes = getRecord(status?.state?.modes);
  return getString(modes, 'currentModeId') ?? getString(modes, 'currentMode');
}

export function getPlanExecutionMode(
  status: DaemonSessionContextStatus | undefined,
): string | undefined {
  if (getCurrentMode(status) !== 'plan') return undefined;
  const modes = getRecord(status?.state?.modes);
  return getString(getRecord(modes?.['_meta']), 'planExecutionMode');
}

export function getCurrentModel(
  status: DaemonSessionContextStatus | undefined,
): string | undefined {
  const models = getRecord(status?.state?.models);
  return (
    getString(models, 'currentModelId') ?? getString(models, 'currentModel')
  );
}

/**
 * Latest usage token count carried in a replay snapshot, or undefined if
 * no replayed event has one. Token usage is not part of the attach-time
 * status fetches — it only arrives on streaming `session_update` events —
 * so on session load the last usage-bearing replay event is the freshest
 * count available.
 */
export function getReplayTokenCount(
  events: readonly DaemonEvent[],
): number | undefined {
  return getTokenCountFromUsage(getReplayTokenUsage(events));
}

export function getTokenCountFromUsage(
  usage: DaemonTokenUsage | undefined,
): number | undefined {
  const preferred = usage?.inputTokens ?? usage?.totalTokens;
  if (preferred !== undefined && preferred > 0) return preferred;
  if (!usage) return undefined;
  const total = Object.values(usage).reduce(
    (sum, value) => sum + (typeof value === 'number' ? value : 0),
    0,
  );
  return total > 0 ? total : undefined;
}

export function getReplayUsageSummary(events: readonly DaemonEvent[]): {
  tokenUsage?: DaemonTokenUsage;
  tokenCount?: number;
  contextWindow?: number;
} {
  const tokenUsage = getReplayTokenUsage(events);
  const contextUsage = getReplayContextUsage(events);
  return {
    tokenUsage,
    contextWindow: contextUsage?.contextWindow,
    tokenCount: contextUsage?.tokenCount ?? getTokenCountFromUsage(tokenUsage),
  };
}

export function reconcileContextUsageSnapshot(
  current: DaemonConnectionState,
  snapshot: {
    sessionId: string;
    usage: { totalTokens: number; contextWindowSize: number };
  },
  syncCounters: boolean | undefined,
  syncContextWindow: boolean | undefined,
): DaemonConnectionState {
  const shouldBackfillWindow =
    syncContextWindow === true &&
    !(current.contextWindow && current.contextWindow > 0);
  if (
    !(syncCounters || shouldBackfillWindow) ||
    snapshot.sessionId !== current.sessionId ||
    snapshot.usage.contextWindowSize <= 0 ||
    !(snapshot.usage.totalTokens > 0 || shouldBackfillWindow)
  ) {
    return current;
  }
  return {
    ...current,
    ...(snapshot.usage.totalTokens > 0
      ? { tokenCount: snapshot.usage.totalTokens }
      : {}),
    ...(shouldBackfillWindow
      ? { contextWindow: snapshot.usage.contextWindowSize }
      : {}),
  };
}

export function getReplayContextUsage(
  events: readonly DaemonEvent[],
): { tokenCount?: number; contextWindow?: number } | undefined {
  let tokenCount: number | undefined;
  let contextWindow: number | undefined;
  for (let i = events.length - 1; i >= 0; i--) {
    try {
      const event = events[i];
      const usageUpdate =
        event.type === 'session_update'
          ? getUsageUpdateContext(getSessionUpdatePayload(event.data))
          : event.type === 'turn_complete'
            ? getTurnCompleteUsageUpdate(getRecord(event.data))
            : undefined;
      if (!usageUpdate) continue;
      tokenCount ??= usageUpdate.used;
      contextWindow ??= usageUpdate.size;
      if (tokenCount !== undefined && contextWindow !== undefined) break;
    } catch {
      // Skip malformed historical events so session reload stays resilient.
    }
  }
  if (tokenCount === undefined && contextWindow === undefined) return undefined;
  return {
    ...(tokenCount !== undefined ? { tokenCount } : {}),
    ...(contextWindow !== undefined ? { contextWindow } : {}),
  };
}

function getTurnCompleteUsageUpdate(
  data: Record<string, unknown> | undefined,
): { used?: number; size?: number } | undefined {
  const meta = getRecord(data?.['_meta']);
  if (meta?.['parentToolCallId'] !== undefined) return undefined;
  const usageUpdate = getRecord(meta?.['usageUpdate']);
  if (!usageUpdate) return undefined;
  const size = getNumber(usageUpdate, 'size');
  const used = getNumber(usageUpdate, 'used');
  const validSize = size !== undefined && size > 0 ? size : undefined;
  const validUsed = used !== undefined && used >= 0 ? used : undefined;
  if (validSize === undefined && validUsed === undefined) return undefined;
  return {
    ...(validUsed !== undefined ? { used: validUsed } : {}),
    ...(validSize !== undefined ? { size: validSize } : {}),
  };
}

function getUsageUpdateContext(
  update: Record<string, unknown> | undefined,
): { used?: number; size?: number } | undefined {
  if (getString(update, 'sessionUpdate') !== 'usage_update') return undefined;
  const meta = getRecord(update?.['_meta']);
  if (meta?.['parentToolCallId'] !== undefined) return undefined;
  const size = getNumber(update, 'size');
  const used = getNumber(update, 'used');
  const validSize = size !== undefined && size > 0 ? size : undefined;
  const validUsed = used !== undefined && used >= 0 ? used : undefined;
  if (validSize === undefined && validUsed === undefined) return undefined;
  return {
    ...(validUsed !== undefined ? { used: validUsed } : {}),
    ...(validSize !== undefined ? { size: validSize } : {}),
  };
}

export function getReplayTokenUsage(
  events: readonly DaemonEvent[],
): DaemonTokenUsage | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    try {
      const event = events[i];
      if (event.type !== 'session_update') continue;
      const update = getSessionUpdatePayload(event.data);
      const tokenUsage = getUsageTokenUsage(update);
      if (tokenUsage) return tokenUsage;
    } catch {
      // Malformed replay events are skipped, mirroring the replay
      // injection loop — a usage scan must not fail the whole attach.
    }
  }
  return undefined;
}

// Sub-agent usage events carry `parentToolCallId` in `_meta`; skip them
// so the status bar only reflects the main conversation's context usage.
function getUsageTokenUsage(
  update: Record<string, unknown> | undefined,
): DaemonTokenUsage | undefined {
  const meta = getRecord(update?.['_meta']);
  if (meta?.['parentToolCallId'] !== undefined) return undefined;
  const usage = getRecord(meta?.['usage']);
  const tokenUsage: DaemonTokenUsage = {
    ...mapTokenUsageNumber(usage, 'inputTokens'),
    ...mapTokenUsageNumber(usage, 'outputTokens'),
    ...mapTokenUsageNumber(usage, 'totalTokens'),
    ...mapTokenUsageNumber(usage, 'thoughtTokens'),
    ...mapTokenUsageNumber(usage, 'cachedReadTokens'),
  };
  return getTokenCountFromUsage(tokenUsage) !== undefined
    ? tokenUsage
    : undefined;
}

function mapTokenUsageNumber(
  usage: Record<string, unknown> | undefined,
  key: keyof DaemonTokenUsage,
): Partial<DaemonTokenUsage> {
  const value = getNumber(usage, key);
  return value !== undefined && value >= 0 ? { [key]: value } : {};
}

function mapAvailableCommandsUpdate(
  update: Record<string, unknown> | undefined,
): {
  commands: DaemonCommandInfo[];
  skills: string[];
} {
  if (!update) return { commands: [], skills: [] };

  const commandRecords = Array.isArray(update['availableCommands'])
    ? update['availableCommands']
    : [];
  const commands = commandRecords.flatMap((raw): DaemonCommandInfo[] => {
    const command = getRecord(raw);
    const name = getString(command, 'name');
    if (!name) return [];
    const input = getRecord(command?.['input']);
    const daemonCommand: DaemonAvailableCommand = {
      name,
      description: getString(command, 'description') ?? '',
      input: input ? { hint: getString(input, 'hint') ?? '' } : null,
      _meta: getRecord(command?.['_meta']) ?? null,
    };
    return [
      {
        name,
        description: daemonCommand.description ?? '',
        ...(daemonCommand.input?.hint
          ? { argumentHint: daemonCommand.input.hint }
          : {}),
        ...(daemonCommand.input === null ? { autoSubmit: true } : {}),
        ...mapCommandMeta(daemonCommand._meta),
        raw: daemonCommand,
      },
    ];
  });
  const nestedSkills = getRecord(update['_meta'])?.['availableSkills'];
  const rawSkills = Array.isArray(update['availableSkills'])
    ? update['availableSkills']
    : Array.isArray(nestedSkills)
      ? nestedSkills
      : [];
  const skills = rawSkills.filter(
    (skill): skill is string => typeof skill === 'string',
  );
  return {
    commands: mergeAvailableSkills(commands, skills),
    skills,
  };
}

function mapCommandMeta(
  meta: Record<string, unknown> | null | undefined,
): Pick<DaemonCommandInfo, 'source' | 'displayCategory' | 'altNames'> {
  const record = meta ?? undefined;
  const source = getString(record, 'source');
  const altNames = Array.isArray(record?.['altNames'])
    ? record['altNames'].filter(
        (name): name is string => typeof name === 'string',
      )
    : [];
  return {
    ...(source ? { source } : {}),
    ...(record?.['isSkill'] === true ? { displayCategory: 'skill' } : {}),
    ...(altNames.length > 0 ? { altNames } : {}),
  };
}

function getRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined;
  }
  return value as Record<string, unknown>;
}

function getString(
  record: Record<string, unknown> | undefined,
  key: string,
): string | undefined {
  const value = record?.[key];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function getNumber(
  record: Record<string, unknown> | undefined,
  key: string,
): number | undefined {
  const value = record?.[key];
  return typeof value === 'number' && Number.isFinite(value)
    ? value
    : undefined;
}

function stripAcpAuthSuffix(modelId: string): string {
  const closeIdx = modelId.lastIndexOf(')');
  const openIdx = modelId.lastIndexOf('(');
  if (openIdx >= 0 && closeIdx === modelId.length - 1 && openIdx < closeIdx) {
    return modelId.slice(0, openIdx);
  }
  return modelId;
}
