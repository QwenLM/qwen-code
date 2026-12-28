/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import {
  RequestError,
  type SessionConfigOption,
  type SessionModeState,
} from '@agentclientprotocol/sdk';
import {
  formatReasoningEffortName,
  type AcpModelAdapter,
} from '@qwen-code/cli/acp';
import {
  QWEN_SUBSCRIPTION_BASE_URL,
  QWEN_SUBSCRIPTION_PROVIDER_ID,
  type Config,
  type Model,
} from '@qwen-code/core';
import { deriveProviders } from '../../legacy-providers.js';
import { normalizeSessionId } from '../session-id.js';
import { buildSessionModesData } from './session-approval-mode.js';
import {
  sanitizeUrlCredentials,
  STATUS_SCHEMA_VERSION,
} from './workspace-mcp-status.js';
import {
  mapProviderAuthType,
  stripProviderPrefix,
  type CustomProviderInfoLike,
} from './workspace-providers-status.js';

export interface SessionModelEntry {
  modelId: string;
  name: string;
  description?: string;
  _meta?: Record<string, unknown>;
}

export interface SessionModelsData {
  currentModelId: string;
  availableModels: SessionModelEntry[];
}

export type SessionContextConfig = Pick<
  Config,
  'getPermissionMode' | 'isPlanMode' | 'getModel'
> &
  Partial<
    Pick<
      Config,
      | 'getEffectiveContextWindow'
      | 'getModelProviderManager'
      | 'getCustomProviderManager'
      | 'getLoadedSettings'
      | 'getSettings'
      | 'getWorkingDir'
      | 'getTargetDir'
    >
  >;

export interface SessionContextHost {
  isLive(sessionId: string): boolean;
  getConfig(sessionId: string): SessionContextConfig;
  getWorkspaceCwd(sessionId: string): string;
}

function positiveFinite(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? value
    : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function computeChannelEndpointDigest(baseUrl: string): string | undefined {
  const trimmed = baseUrl.trim();
  if (!trimmed) return undefined;
  const sanitized = sanitizeUrlCredentials(trimmed);
  return `sha256:${createHash('sha256').update(sanitized).digest('hex')}`;
}

interface LegacyChannelIdentity {
  envKey?: string;
  baseUrl?: string;
}

function buildLegacyChannelIdentityLookup(
  config: SessionContextConfig,
): Map<string, LegacyChannelIdentity> {
  const result = new Map<string, LegacyChannelIdentity>();
  const loaded = config.getLoadedSettings?.();
  const candidates = [
    loaded?.merged,
    (loaded as { user?: { originalSettings?: unknown } } | undefined)?.user
      ?.originalSettings,
    config.getSettings?.(),
  ];
  const root = candidates.find(
    (candidate): candidate is Record<string, unknown> =>
      isRecord(candidate) && isRecord(candidate['modelProviders']),
  );
  if (!root) return result;
  const modelProviders = root['modelProviders'];
  if (!isRecord(modelProviders)) return result;

  for (const derived of deriveProviders(root)) {
    if (!derived.bucketId) continue;
    const bucket = modelProviders[derived.bucketId];
    if (!Array.isArray(bucket)) continue;
    for (const index of derived.indices) {
      const entry = bucket[index];
      if (!isRecord(entry) || typeof entry['id'] !== 'string') continue;
      const id = entry['id'].trim();
      if (!id) continue;
      const key = `${derived.id}\0${id}`;
      if (result.has(key)) continue;
      const envKey =
        typeof entry['envKey'] === 'string' && entry['envKey'].trim().length > 0
          ? entry['envKey'].trim()
          : undefined;
      const baseUrl =
        typeof entry['baseUrl'] === 'string' &&
        entry['baseUrl'].trim().length > 0
          ? entry['baseUrl'].trim()
          : derived.setting.baseUrl;
      result.set(key, {
        ...(envKey ? { envKey } : {}),
        ...(baseUrl ? { baseUrl } : {}),
      });
    }
  }
  return result;
}

function resolveModelContextLimit(
  config: SessionContextConfig,
  model: Model | undefined,
): number | undefined {
  if (typeof config.getEffectiveContextWindow === 'function') {
    try {
      const effective = positiveFinite(config.getEffectiveContextWindow(model));
      if (effective !== undefined) return effective;
    } catch {
      // Fall through to model limits when effective window lookup fails.
    }
  }
  return positiveFinite(model?.limits?.maxContextTokens);
}

function buildReasoningOptionForModel(
  model: Model,
  currentEffort: string | undefined,
): SessionConfigOption | null {
  const reasoning = model.capabilities?.reasoning;
  if (!reasoning?.supported) return null;
  const efforts = reasoning.supportedEfforts;
  if (!Array.isArray(efforts) || efforts.length === 0) return null;
  const defaultEffort = model.defaultModelConfig?.reasoning?.effort;
  const currentValue =
    (currentEffort && efforts.includes(currentEffort as never)
      ? currentEffort
      : undefined) ??
    (defaultEffort && efforts.includes(defaultEffort as never)
      ? defaultEffort
      : undefined) ??
    (efforts.includes('medium') ? 'medium' : undefined) ??
    efforts.find((effort) => effort !== 'none') ??
    efforts[0];
  return {
    type: 'select',
    id: 'reasoning_effort',
    name: 'Reasoning effort',
    category: 'thought_level',
    currentValue,
    options: efforts.map((effort) => ({
      value: effort,
      name: formatReasoningEffortName(effort),
    })),
    _meta: {
      'qwenCode/reasoning': {
        ...(defaultEffort ? { defaultEffort } : {}),
        ...(efforts.includes('none') ? {} : { thinkingMandatory: true }),
      },
    },
  };
}

function findMatchingModel(
  models: readonly Model[],
  targetModelId: string,
): Model | undefined {
  if (!targetModelId) return undefined;
  return (
    models.find(
      (entry) => entry.enabled !== false && entry.key === targetModelId,
    ) ??
    models.find(
      (entry) =>
        entry.enabled !== false &&
        stripProviderPrefix(entry.key, entry.source) === targetModelId,
    )
  );
}

export async function buildSessionModelsData(
  config: SessionContextConfig,
): Promise<SessionModelsData> {
  const rawCurrentModelId = (config.getModel?.() ?? '').trim();
  const providerManager = config.getModelProviderManager?.();
  const customProviderManager = config.getCustomProviderManager?.();

  const [models, customProviders] = await Promise.all([
    providerManager?.listModels
      ? providerManager.listModels().catch(() => [] as Model[])
      : Promise.resolve([] as Model[]),
    customProviderManager?.list
      ? customProviderManager.list().catch(() => [] as CustomProviderInfoLike[])
      : Promise.resolve([] as CustomProviderInfoLike[]),
  ]);

  const customById = new Map(
    customProviders.map((provider) => [provider.providerId, provider]),
  );
  const legacyChannels = buildLegacyChannelIdentityLookup(config);
  const enabledModels = models.filter((model) => model.enabled !== false);
  const matched = findMatchingModel(enabledModels, rawCurrentModelId);
  const currentModelId =
    matched?.key ?? (rawCurrentModelId || enabledModels[0]?.key || 'auto');

  const toSessionModelEntry = (
    model: Model,
    options: { modelId: string; isRuntime: boolean },
  ): SessionModelEntry => {
    const custom = model.source ? customById.get(model.source) : undefined;
    const authType = model.source
      ? mapProviderAuthType(model.source, custom)
      : undefined;
    const baseModelId = stripProviderPrefix(
      model.key || options.modelId,
      model.source,
    );
    const legacyChannel = model.source
      ? legacyChannels.get(`${model.source}\0${baseModelId}`)
      : undefined;
    const effectiveBaseUrl =
      custom?.baseUrl ||
      legacyChannel?.baseUrl ||
      (model.source === QWEN_SUBSCRIPTION_PROVIDER_ID
        ? QWEN_SUBSCRIPTION_BASE_URL
        : undefined);
    const baseUrl = effectiveBaseUrl
      ? sanitizeUrlCredentials(effectiveBaseUrl)
      : undefined;
    const channelBaseUrlDigest = baseUrl
      ? computeChannelEndpointDigest(baseUrl)
      : model.source === 'qwen-oauth'
        ? computeChannelEndpointDigest('DYNAMIC_QWEN_OAUTH_BASE_URL')
        : undefined;
    const envKey = legacyChannel?.envKey;
    const contextLimit = resolveModelContextLimit(config, model);
    const configuredEffort =
      providerManager?.getModelConfig?.(model)?.reasoning?.effort;
    const reasoningOption = buildReasoningOptionForModel(
      model,
      configuredEffort,
    );
    const rawDescription = (model as { description?: unknown }).description;
    const description =
      typeof rawDescription === 'string' && rawDescription.length > 0
        ? rawDescription
        : undefined;

    return {
      modelId: options.modelId,
      name: model.displayName || baseModelId,
      ...(description ? { description } : {}),
      _meta: {
        ...(contextLimit !== undefined ? { contextLimit } : {}),
        ...(authType ? { authType } : {}),
        baseModelId,
        ...(model.capabilities?.vision ? { modalities: { image: true } } : {}),
        ...(baseUrl ? { baseUrl } : {}),
        ...(channelBaseUrlDigest ? { channelBaseUrlDigest } : {}),
        ...(envKey ? { envKey } : {}),
        isRuntime: options.isRuntime,
        ...(reasoningOption ? { configOptions: [reasoningOption] } : {}),
      },
    };
  };

  const availableModels: SessionModelEntry[] = [];
  const seenKeys = new Set<string>();
  let hasCurrent = false;

  for (const model of enabledModels) {
    if (seenKeys.has(model.key)) continue;
    seenKeys.add(model.key);
    if (model.key === currentModelId) {
      hasCurrent = true;
    }
    availableModels.push(
      toSessionModelEntry(model, { modelId: model.key, isRuntime: false }),
    );
  }

  if (!hasCurrent && currentModelId) {
    const resolvedModel = providerManager?.getModel
      ? await providerManager.getModel(currentModelId).catch(() => undefined)
      : undefined;
    if (resolvedModel) {
      availableModels.unshift(
        toSessionModelEntry(resolvedModel, {
          modelId: currentModelId,
          isRuntime: true,
        }),
      );
    } else {
      // Omit contextLimit when no Model resolves: calling
      // getEffectiveContextWindow(undefined) falls back to DEFAULT_TOKEN_LIMIT.
      availableModels.unshift({
        modelId: currentModelId,
        name: currentModelId,
        _meta: {
          baseModelId: currentModelId,
          isRuntime: true,
        },
      });
    }
  }

  return {
    currentModelId,
    availableModels,
  };
}

export async function buildSessionReasoningEffortOption(
  config: SessionContextConfig,
  modelId?: string,
): Promise<SessionConfigOption | null> {
  const providerManager = config.getModelProviderManager?.();
  if (!providerManager) return null;
  const targetModelId = (modelId ?? config.getModel?.() ?? '').trim();
  if (!targetModelId) return null;
  let model = providerManager.getModel
    ? await providerManager.getModel(targetModelId).catch(() => undefined)
    : undefined;
  if (!model && providerManager.listModels) {
    const listed = await providerManager
      .listModels()
      .catch(() => [] as Model[]);
    model = findMatchingModel(listed, targetModelId);
  }
  if (!model) return null;
  const configuredEffort =
    providerManager.getModelConfig?.(model)?.reasoning?.effort;
  return buildReasoningOptionForModel(model, configuredEffort);
}

export function createQwenAcpModelAdapter(): AcpModelAdapter {
  return {
    buildAvailableModels: (config) => buildSessionModelsData(config),
    buildReasoningEffortOption: (config) =>
      buildSessionReasoningEffortOption(config),
  };
}

export function buildSessionConfigOptions(
  models: SessionModelsData,
  modes: SessionModeState,
): SessionConfigOption[] {
  const options: SessionConfigOption[] = [
    {
      type: 'select',
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      currentValue: modes.currentModeId,
      options: modes.availableModes.map((mode) => ({
        value: mode.id,
        name: mode.name,
        description: mode.description,
      })),
    },
    {
      type: 'select',
      id: 'model',
      name: 'Model',
      category: 'model',
      currentValue: models.currentModelId,
      options: models.availableModels.map((model) => ({
        value: model.modelId,
        name: model.name,
        description: model.description,
      })),
    },
  ];
  const activeEntry = models.availableModels.find(
    (model) => model.modelId === models.currentModelId,
  );
  const embeddedOptions = activeEntry?._meta?.['configOptions'];
  const reasoningOption = Array.isArray(embeddedOptions)
    ? (embeddedOptions.find(
        (entry): entry is SessionConfigOption =>
          typeof entry === 'object' &&
          entry !== null &&
          (entry as { id?: unknown }).id === 'reasoning_effort',
      ) ?? null)
    : null;
  if (reasoningOption) {
    options.push(reasoningOption);
  }
  return options;
}

export function normalizeModeConfigOptions(
  configOptions: readonly SessionConfigOption[] | null | undefined,
  modes: SessionModeState,
): SessionConfigOption[] | undefined {
  if (!Array.isArray(configOptions)) return undefined;
  return configOptions.map((option) =>
    option.type === 'select' && option.id === 'mode'
      ? {
          ...option,
          currentValue: modes.currentModeId,
          options: modes.availableModes.map((mode) => ({
            value: mode.id,
            name: mode.name,
            description: mode.description,
          })),
        }
      : option,
  );
}

export async function handleSessionContext(
  params: Record<string, unknown>,
  host: SessionContextHost,
): Promise<Record<string, unknown>> {
  const rawSessionId = params['sessionId'];
  if (typeof rawSessionId !== 'string' || rawSessionId.length === 0) {
    throw RequestError.invalidParams(undefined, 'Invalid or missing sessionId');
  }
  const sessionId = normalizeSessionId(rawSessionId);
  if (!host.isLive(sessionId)) {
    throw RequestError.invalidParams(
      undefined,
      `Session not found: ${sessionId}`,
    );
  }

  const config = host.getConfig(sessionId);
  const modes = buildSessionModesData(config);
  const models = await buildSessionModelsData(config);
  const configOptions = buildSessionConfigOptions(models, modes);
  const activeEntry = models.availableModels.find(
    (model) => model.modelId === models.currentModelId,
  );
  const authType = activeEntry?._meta?.['authType'];

  return {
    v: STATUS_SCHEMA_VERSION,
    sessionId,
    workspaceCwd: host.getWorkspaceCwd(sessionId),
    // QwenAcpServer does not yet implement qwen/control/session/background_notification;
    // fail closed so cross-workspace launches do not target an unregistered RPC.
    canAcceptBackgroundNotifications: false,
    state: {
      _meta: {
        ...(typeof authType === 'string' && authType ? { authType } : {}),
      },
      models,
      modes,
      configOptions,
    },
  };
}
