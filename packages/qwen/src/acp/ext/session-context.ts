/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  RequestError,
  type SessionConfigOption,
  type SessionModeState,
} from '@agentclientprotocol/sdk';
import {
  formatReasoningEffortName,
  type AcpModelAdapter,
} from '@qwen-code/cli/acp';
import type { Config, Model } from '@qwen-code/core';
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
      | 'getSessionPersistence'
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
  const enabledModels = models.filter((model) => model.enabled !== false);

  const exactMatch =
    rawCurrentModelId.length > 0
      ? enabledModels.find((model) => model.key === rawCurrentModelId)
      : undefined;
  const suffixMatch =
    !exactMatch && rawCurrentModelId.length > 0
      ? enabledModels.find(
          (model) =>
            stripProviderPrefix(model.key, model.source) === rawCurrentModelId,
        )
      : undefined;
  const currentModelId =
    exactMatch?.key ??
    suffixMatch?.key ??
    (rawCurrentModelId || enabledModels[0]?.key || 'auto');

  const availableModels: SessionModelEntry[] = [];
  const seenKeys = new Set<string>();
  let hasCurrent = false;

  for (const model of enabledModels) {
    if (seenKeys.has(model.key)) continue;
    seenKeys.add(model.key);
    const custom = customById.get(model.source);
    const authType = mapProviderAuthType(model.source, custom);
    const baseModelId = stripProviderPrefix(model.key, model.source);
    const baseUrl = custom?.baseUrl
      ? sanitizeUrlCredentials(custom.baseUrl)
      : undefined;
    const contextLimit = resolveModelContextLimit(config, model);
    const configuredEffort =
      providerManager?.getModelConfig?.(model)?.reasoning?.effort;
    const reasoningOption = buildReasoningOptionForModel(
      model,
      configuredEffort,
    );

    if (model.key === currentModelId) {
      hasCurrent = true;
    }

    const rawDescription = (model as { description?: unknown }).description;
    const description =
      typeof rawDescription === 'string' && rawDescription.length > 0
        ? rawDescription
        : undefined;

    availableModels.push({
      modelId: model.key,
      name: model.displayName || baseModelId,
      ...(description ? { description } : {}),
      _meta: {
        ...(contextLimit !== undefined ? { contextLimit } : {}),
        authType,
        baseModelId,
        ...(model.capabilities?.vision ? { modalities: { image: true } } : {}),
        ...(baseUrl ? { baseUrl } : {}),
        isRuntime: false,
        ...(reasoningOption ? { configOptions: [reasoningOption] } : {}),
      },
    });
  }

  if (!hasCurrent && currentModelId) {
    const fallbackWindow = resolveModelContextLimit(config, undefined);
    availableModels.unshift({
      modelId: currentModelId,
      name: currentModelId,
      _meta: {
        ...(fallbackWindow !== undefined
          ? { contextLimit: fallbackWindow }
          : {}),
        baseModelId: currentModelId,
        isRuntime: true,
      },
    });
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
    model =
      listed.find(
        (entry) => entry.enabled !== false && entry.key === targetModelId,
      ) ??
      listed.find(
        (entry) =>
          entry.enabled !== false &&
          stripProviderPrefix(entry.key, entry.source) === targetModelId,
      );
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

export async function buildSessionConfigOptions(
  config: SessionContextConfig,
  models: SessionModelsData,
  modes: SessionModeState,
): Promise<SessionConfigOption[]> {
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
  const embeddedReasoning = Array.isArray(embeddedOptions)
    ? (embeddedOptions.find(
        (entry): entry is SessionConfigOption =>
          typeof entry === 'object' &&
          entry !== null &&
          (entry as { id?: unknown }).id === 'reasoning_effort',
      ) ?? null)
    : null;
  const reasoningOption =
    embeddedReasoning ??
    (activeEntry && activeEntry._meta?.['isRuntime'] !== true
      ? null
      : await buildSessionReasoningEffortOption(config, models.currentModelId));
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
  const configOptions = await buildSessionConfigOptions(config, models, modes);
  const activeEntry = models.availableModels.find(
    (model) => model.modelId === models.currentModelId,
  );
  const authType = activeEntry?._meta?.['authType'];

  return {
    v: STATUS_SCHEMA_VERSION,
    sessionId,
    workspaceCwd: host.getWorkspaceCwd(sessionId),
    canAcceptBackgroundNotifications: config.getSessionPersistence?.() ?? true,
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
