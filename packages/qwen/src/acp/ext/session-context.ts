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
  STATUS_SCHEMA_VERSION,
  type SessionContextResult,
} from '@qwen-code/acp-protocol/child/families/context-status.js';
import { META_KEYS } from '@qwen-code/acp-protocol/child/meta-keys.js';
import {
  formatReasoningEffortName,
  type AcpModelAdapter,
} from '@qwen-code/cli/acp';
import {
  parseCustomProviderSettings,
  QWEN_SUBSCRIPTION_BASE_URL,
  QWEN_SUBSCRIPTION_PROVIDER_ID,
  type Config,
  type Model,
} from '@qwen-code/core';
import stripJsonComments from 'strip-json-comments';
import { deriveProviders } from '../../legacy-providers.js';
import { normalizeProtocol } from '../../legacy-settings-keys.js';
import type { RecordedModel } from '../../legacy-transcript/types.js';
import { asWireRecord } from '../child-protocol.js';
import { normalizeSessionId } from '../session-id.js';
import { buildSessionModesData } from './session-approval-mode.js';
import type { SessionRecoveryStatus } from './session-continue.js';
import {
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
      | 'getSettingsService'
      | 'storage'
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
  canAcceptBackgroundNotifications?(sessionId: string): boolean;
  getRecoveryStatus?(sessionId: string): SessionRecoveryStatus;
}

function positiveFinite(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? value
    : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const DEFAULT_OPENAI_BASE_URL = 'https://api.openai.com/v1';

const KNOWN_AUTH_TYPES = new Set([
  'openai',
  'openai-responses',
  'anthropic',
  'gemini',
  'vertex-ai',
  'qwen-oauth',
  QWEN_SUBSCRIPTION_PROVIDER_ID,
]);

// Mirrors AUTH_ENV_MAPPINGS[*].baseUrl without importing legacy @qwen-code/qwen-code-core.
const AUTH_BASE_URL_ENV_KEYS: Readonly<Record<string, readonly string[]>> = {
  openai: ['OPENAI_BASE_URL'],
  'openai-responses': ['OPENAI_BASE_URL'],
  anthropic: ['ANTHROPIC_BASE_URL'],
  gemini: [],
  'vertex-ai': [],
  'qwen-oauth': [],
  [QWEN_SUBSCRIPTION_PROVIDER_ID]: [],
};

function findAuthorityEnd(baseUrl: string, authorityStart: number): number {
  const slash = baseUrl.indexOf('/', authorityStart);
  const query = baseUrl.indexOf('?', authorityStart);
  const hash = baseUrl.indexOf('#', authorityStart);
  let end = baseUrl.length;
  if (slash !== -1) end = Math.min(end, slash);
  if (query !== -1) end = Math.min(end, query);
  if (hash !== -1) end = Math.min(end, hash);
  return end;
}

function findUnescapedUserInfoFallbackAt(
  baseUrl: string,
  authorityStart: number,
  authorityEnd: number,
): number {
  const at = baseUrl.lastIndexOf('@');
  if (at < authorityStart || authorityEnd >= at) return -1;
  const colon = baseUrl.indexOf(':', authorityStart);
  if (colon === -1 || colon > authorityEnd) return -1;
  const portCandidate = baseUrl.slice(colon + 1, authorityEnd);
  return /^\d+$/.test(portCandidate) ? -1 : at;
}

// Mirrors sanitizeProviderBaseUrl from @qwen-code/serve/support/utils/acpModelUtils.ts
// without pulling legacy @qwen-code/qwen-code-core into the ACP child bundle.
export function sanitizeProviderBaseUrl(baseUrl: string): string {
  const scheme = baseUrl.match(/^[A-Za-z][A-Za-z\d+.-]*:\/\//);
  if (!scheme) return baseUrl;

  const authorityStart = scheme[0].length;
  const stripAt = (at: number) =>
    `${baseUrl.slice(0, authorityStart)}${baseUrl.slice(at + 1)}`;
  const authorityEnd = findAuthorityEnd(baseUrl, authorityStart);
  const authorityAt = baseUrl
    .slice(authorityStart, authorityEnd)
    .lastIndexOf('@');
  const authorityAtIndex =
    authorityAt === -1 ? -1 : authorityStart + authorityAt;

  try {
    const parsed = new URL(baseUrl);
    if (parsed.username || parsed.password) {
      return authorityAtIndex >= authorityStart
        ? stripAt(authorityAtIndex)
        : baseUrl;
    }
    return baseUrl;
  } catch {
    if (authorityAtIndex >= authorityStart) {
      return stripAt(authorityAtIndex);
    }
    const fallbackAt = findUnescapedUserInfoFallbackAt(
      baseUrl,
      authorityStart,
      authorityEnd,
    );
    return fallbackAt === -1 ? baseUrl : stripAt(fallbackAt);
  }
}

function isPublicBaseUrlPath(pathname: string): boolean {
  let decoded = pathname;
  for (let pass = 0; pass < 16; pass += 1) {
    if (/:\/\//.test(decoded) || decoded.includes('\\')) return false;
    let next: string;
    try {
      next = decodeURIComponent(decoded);
    } catch {
      return false;
    }
    if (next === decoded) {
      return !/(?:^|\/)[^/]*:[^/]*@/.test(decoded);
    }
    decoded = next;
  }
  return false;
}

// Mirrors publicProviderBaseUrl from @qwen-code/serve/support/utils/acpModelUtils.ts:
// clears userinfo, query, and hash so secret query params never leak into status payloads.
function publicProviderBaseUrl(
  baseUrl: string | undefined,
): string | undefined {
  if (!baseUrl) return undefined;
  const trimmed = baseUrl.trim();
  if (!/^https?:\/\//i.test(trimmed) || trimmed.includes('\\')) {
    return undefined;
  }
  try {
    const url = new URL(trimmed);
    if (!isPublicBaseUrlPath(url.pathname)) return undefined;
    url.username = '';
    url.password = '';
    url.search = '';
    url.hash = '';
    return url.href;
  } catch {
    return undefined;
  }
}

function computeChannelEndpointDigest(
  baseUrl: string | undefined,
): string | undefined {
  if (baseUrl === undefined) return undefined;
  const trimmed = baseUrl.trim();
  if (!trimmed) return undefined;
  const sanitized = sanitizeProviderBaseUrl(trimmed);
  return `sha256:${createHash('sha256').update(sanitized).digest('hex')}`;
}

function computeModelChannelKey(
  authType: string,
  modelId: string,
  endpoint?: string,
  envKey?: string,
): string {
  return createHash('sha256')
    .update(JSON.stringify([authType, modelId, endpoint, envKey]))
    .digest('hex');
}

function modelRegistryDefaultBaseUrl(authType: string): string {
  if (authType === 'qwen-oauth') return 'DYNAMIC_QWEN_OAUTH_BASE_URL';
  if (authType === 'openai') return DEFAULT_OPENAI_BASE_URL;
  return '';
}

function sameOrCompatibleAuthType(
  selected: string | undefined,
  authType: string,
): boolean {
  if (!selected) return true;
  if (selected === authType) return true;
  return (
    (selected === 'openai' || selected === 'openai-responses') &&
    (authType === 'openai' || authType === 'openai-responses')
  );
}

export function resolveEffectiveChannelBaseUrl(
  authType: string,
  registryBaseUrl: string | undefined,
  catalogBaseUrl: string,
  settingsRoot: Record<string, unknown> | undefined,
): string {
  if (registryBaseUrl !== undefined && registryBaseUrl.trim() !== '') {
    return registryBaseUrl;
  }
  const envKeys = AUTH_BASE_URL_ENV_KEYS[authType] ?? [];
  for (const key of envKeys) {
    const value = process.env[key];
    if (typeof value === 'string' && value.trim() !== '') {
      return value;
    }
  }
  const security = isRecord(settingsRoot?.['security'])
    ? settingsRoot['security']
    : undefined;
  const auth = isRecord(security?.['auth']) ? security['auth'] : undefined;
  const authBaseUrl =
    typeof auth?.['baseUrl'] === 'string' ? auth['baseUrl'].trim() : '';
  const selectedType =
    typeof auth?.['selectedType'] === 'string'
      ? auth['selectedType'].trim()
      : undefined;
  if (
    authBaseUrl !== '' &&
    authType !== 'qwen-oauth' &&
    authType !== QWEN_SUBSCRIPTION_PROVIDER_ID &&
    sameOrCompatibleAuthType(selectedType, authType)
  ) {
    return authBaseUrl;
  }
  return catalogBaseUrl;
}

export interface LegacyChannelIdentity {
  protocol: string;
  envKey?: string;
  declaredBaseUrl?: string;
}

export function readSettingsRoot(
  config: SessionContextConfig,
): Record<string, unknown> | undefined {
  const loaded = config.getLoadedSettings?.();
  const candidates = [
    loaded?.merged,
    (loaded as { user?: { originalSettings?: unknown } } | undefined)?.user
      ?.originalSettings,
    config.getSettings?.(),
  ];
  return (
    candidates.find(
      (candidate): candidate is Record<string, unknown> =>
        isRecord(candidate) && isRecord(candidate['modelProviders']),
    ) ??
    candidates.find((candidate): candidate is Record<string, unknown> =>
      isRecord(candidate),
    )
  );
}

export function buildLegacyChannelIdentityLookup(
  settingsRoot: Record<string, unknown> | undefined,
): Map<string, LegacyChannelIdentity> {
  const result = new Map<string, LegacyChannelIdentity>();
  if (!settingsRoot) return result;
  const modelProviders = settingsRoot['modelProviders'];
  if (!isRecord(modelProviders)) return result;

  for (const derived of deriveProviders(settingsRoot)) {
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
      const declaredBaseUrl =
        typeof entry['baseUrl'] === 'string' &&
        entry['baseUrl'].trim().length > 0
          ? entry['baseUrl'].trim()
          : undefined;
      result.set(key, {
        protocol: derived.setting.protocol ?? 'openai',
        ...(envKey ? { envKey } : {}),
        ...(declaredBaseUrl ? { declaredBaseUrl } : {}),
      });
    }
  }
  return result;
}

export function resolveModelAuthType(
  source: string | undefined,
  custom: CustomProviderInfoLike | undefined,
  legacyChannel: LegacyChannelIdentity | undefined,
  settingsRoot: Record<string, unknown> | undefined,
): string | undefined {
  if (legacyChannel?.protocol) return legacyChannel.protocol;
  const customProtocol = normalizeProtocol(custom?.protocol);
  if (customProtocol) return customProtocol;
  if (!source) return undefined;
  if (KNOWN_AUTH_TYPES.has(source)) return source;
  const providerProtocol = isRecord(settingsRoot?.['providerProtocol'])
    ? normalizeProtocol(settingsRoot['providerProtocol'][source])
    : undefined;
  if (providerProtocol) return providerProtocol;
  const providers = isRecord(settingsRoot?.['providers'])
    ? settingsRoot['providers']
    : undefined;
  const configuredProvider =
    providers && isRecord(providers[source]) ? providers[source] : undefined;
  const configuredProtocol = normalizeProtocol(
    configuredProvider?.['protocol'],
  );
  if (configuredProtocol) return configuredProtocol;
  // Non-account shipped presets (e.g. qwencloud-token-plan) use OpenAI-compatible protocol.
  return 'openai';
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

function resolveConfiguredReasoningEffort(
  config: SessionContextConfig,
  model: Model,
): string | undefined {
  const reasoning = config
    .getModelProviderManager?.()
    ?.getModelConfig?.(model)?.reasoning;
  if (!reasoning) return undefined;
  if (typeof reasoning.effort === 'string' && reasoning.effort.length > 0) {
    return reasoning.effort;
  }
  if (reasoning.thinking?.type === 'disabled') {
    return 'none';
  }
  return undefined;
}

export async function resolveModelForConfig(
  config: SessionContextConfig,
  modelId?: string,
): Promise<Model | undefined> {
  const providerManager = config.getModelProviderManager?.();
  if (!providerManager) return undefined;
  const targetModelId = (modelId ?? config.getModel?.() ?? '').trim();
  if (!targetModelId) return undefined;
  let model = providerManager.getModel
    ? await providerManager.getModel(targetModelId).catch(() => undefined)
    : undefined;
  if (!model && providerManager.listModels) {
    const listed = await providerManager
      .listModels()
      .catch(() => [] as Model[]);
    model = findMatchingModel(listed, targetModelId);
  }
  return model;
}

export function resolveReasoningPersistScope(
  config: SessionContextConfig,
  model: Model,
): 'user' | 'workspace' {
  if (!model.source) return 'user';
  const loaded = config.getLoadedSettings?.() as
    | {
        project?: { settings?: unknown; originalSettings?: unknown };
        local?: { settings?: unknown; originalSettings?: unknown };
      }
    | undefined;
  const hasProviderInLayer = (layer: unknown): boolean => {
    if (!isRecord(layer)) return false;
    const providers = layer['providers'];
    if (isRecord(providers) && Object.hasOwn(providers, model.source)) {
      return true;
    }
    return false;
  };
  if (
    hasProviderInLayer(loaded?.project?.settings) ||
    hasProviderInLayer(loaded?.project?.originalSettings) ||
    hasProviderInLayer(loaded?.local?.settings) ||
    hasProviderInLayer(loaded?.local?.originalSettings)
  ) {
    return 'workspace';
  }
  return 'user';
}

export function hasSavedReasoningPreference(
  config: SessionContextConfig,
  model: Model,
): boolean {
  const providerConfig = config
    .getModelProviderManager?.()
    ?.getModelConfig?.(model);
  if (
    providerConfig?.reasoning?.effort !== undefined ||
    providerConfig?.reasoning?.thinking !== undefined
  ) {
    return true;
  }
  const settingsRoot = readSettingsRoot(config);
  const modelSettings = isRecord(settingsRoot?.['model'])
    ? settingsRoot['model']
    : undefined;
  if (!modelSettings) return false;
  if (modelSettings['reasoningEffort'] !== undefined) return true;
  const genConfig = isRecord(modelSettings['generationConfig'])
    ? modelSettings['generationConfig']
    : undefined;
  if (genConfig && Object.hasOwn(genConfig, 'reasoning')) return true;
  const preferences = isRecord(modelSettings['preferences'])
    ? modelSettings['preferences']
    : undefined;
  if (preferences) {
    const entry = preferences[model.key];
    if (isRecord(entry) && entry['reasoning'] !== undefined) {
      return true;
    }
  }
  return false;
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
      [META_KEYS.reasoning]: {
        ...(defaultEffort ? { defaultEffort } : {}),
        ...(efforts.includes('none') ? {} : { thinkingMandatory: true }),
      },
    },
  };
}

export function findMatchingModel(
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
  const settingsRoot = readSettingsRoot(config);
  const legacyChannels = buildLegacyChannelIdentityLookup(settingsRoot);
  const enabledModels = models.filter((model) => model.enabled !== false);
  const matched = findMatchingModel(enabledModels, rawCurrentModelId);
  const currentModelId =
    matched?.key ?? (rawCurrentModelId || enabledModels[0]?.key || 'auto');

  const toSessionModelEntry = (
    model: Model,
    options: { modelId: string; isRuntime: boolean },
  ): SessionModelEntry => {
    const custom = model.source ? customById.get(model.source) : undefined;
    const baseModelId = stripProviderPrefix(
      model.key || options.modelId,
      model.source,
    );
    const legacyChannel = model.source
      ? legacyChannels.get(`${model.source}\0${baseModelId}`)
      : undefined;
    const authType = resolveModelAuthType(
      model.source,
      custom,
      legacyChannel,
      settingsRoot,
    );
    const isSubscription = authType === QWEN_SUBSCRIPTION_PROVIDER_ID;
    const envKey = isSubscription ? undefined : legacyChannel?.envKey;
    const registryBaseUrl = isSubscription
      ? QWEN_SUBSCRIPTION_BASE_URL
      : legacyChannel
        ? legacyChannel.declaredBaseUrl
        : custom?.baseUrl?.trim() || undefined;
    const catalogBaseUrl =
      registryBaseUrl ||
      (authType ? modelRegistryDefaultBaseUrl(authType) : '');
    const effectiveBaseUrl = authType
      ? resolveEffectiveChannelBaseUrl(
          authType,
          registryBaseUrl,
          catalogBaseUrl,
          settingsRoot,
        )
      : (registryBaseUrl ?? '');
    const baseUrl = publicProviderBaseUrl(effectiveBaseUrl);
    const channelBaseUrlDigest = computeChannelEndpointDigest(effectiveBaseUrl);
    const channelKey = authType
      ? computeModelChannelKey(authType, baseModelId, catalogBaseUrl, envKey)
      : undefined;
    const contextLimit = resolveModelContextLimit(config, model);
    const configuredEffort = resolveConfiguredReasoningEffort(config, model);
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
        ...(channelKey ? { channelKey } : {}),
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

/**
 * The model of a live session's catalog that a 0.x session was set to.
 * Undefined unless exactly one fits what 0.x recorded: with a guess, the
 * conversation could be sent to another service.
 */
export async function findRecordedModel(
  models: readonly SessionModelEntry[],
  recorded: RecordedModel,
  config: SessionContextConfig,
): Promise<string | undefined> {
  const baseUrl =
    recorded.baseUrl?.trim() ||
    (recorded.authType === QWEN_SUBSCRIPTION_PROVIDER_ID
      ? QWEN_SUBSCRIPTION_BASE_URL
      : '');
  const endpoint = computeChannelEndpointDigest(baseUrl);
  if (endpoint === undefined) return undefined;

  const modelId = recorded.modelId.replace(/^(?:\$runtime\|[^|]*\|)+/, '');
  const sanitized = sanitizeProviderBaseUrl(baseUrl);
  const url = URL.canParse(sanitized) ? new URL(sanitized) : undefined;
  if (url) url.pathname = url.pathname.replace(/\/+$/, '');
  const customEndpoint = url?.href.replace(/\/$/, '');
  const userProviders = await config.getCustomProviderManager?.().list?.();
  const providersById = new Map<string, CustomProviderInfoLike>(
    (userProviders ?? []).map((provider) => [provider.providerId, provider]),
  );
  const storage = config.storage;
  const settingsService = config.getSettingsService?.();
  if (storage && settingsService && !storage.isWorkspaceHomeDir()) {
    // The inference manager parses project and local provider settings
    // without expanding environment keys. Merged settings may differ.
    try {
      const { project, local } = settingsService.getProjectSettingsSources(
        storage.getWorkspaceSettingsPath(),
        storage.getWorkspaceLocalSettingsPath(),
      );
      const { providers } = parseCustomProviderSettings({
        ...readProviderSettings(project.read()),
        ...readProviderSettings(local.read()),
      });
      for (const { providerId, adapter, baseUrl } of providers) {
        const protocol =
          adapter === 'alibaba'
            ? 'openai'
            : adapter.replace(/-compatible$/, '');
        providersById.set(providerId, { providerId, protocol, baseUrl });
      }
    } catch {
      // Inference keeps user providers when either project file fails to load.
    }
  }
  const matches = models.filter(({ modelId: key, _meta: meta = {} }) => {
    if (meta['baseModelId'] !== modelId) return false;
    const separator = key.indexOf('/');
    const providerId = key.slice(0, separator);
    const provider =
      separator > 0 && providerId !== QWEN_SUBSCRIPTION_PROVIDER_ID
        ? providersById.get(providerId)
        : undefined;
    return (
      sameOrCompatibleAuthType(
        recorded.authType,
        provider?.protocol ?? String(meta['authType']),
      ) &&
      (provider
        ? provider.baseUrl === customEndpoint
        : meta['channelBaseUrlDigest'] === endpoint)
    );
  });
  return matches.length === 1 ? matches[0]!.modelId : undefined;
}

function readProviderSettings(
  text: string | undefined,
): Record<string, unknown> {
  if (!text) return {};
  const settings: unknown = JSON.parse(
    stripJsonComments(text.replace(/^\uFEFF/, '')),
  );
  return isRecord(settings) && isRecord(settings['providers'])
    ? settings['providers']
    : {};
}

export async function buildSessionReasoningEffortOption(
  config: SessionContextConfig,
  modelId?: string,
): Promise<SessionConfigOption | null> {
  const model = await resolveModelForConfig(config, modelId);
  if (!model) return null;
  const configuredEffort = resolveConfiguredReasoningEffort(config, model);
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
      options: models.availableModels.map((model) => {
        const channelKey = model._meta?.['channelKey'];
        return {
          value: model.modelId,
          name: model.name,
          description: model.description,
          ...(typeof channelKey === 'string' ? { _meta: { channelKey } } : {}),
        };
      }),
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
  params: { sessionId: string },
  host: SessionContextHost,
): Promise<SessionContextResult> {
  const raw = asWireRecord(params);
  const rawSessionId = raw['sessionId'];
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
    canAcceptBackgroundNotifications:
      host.canAcceptBackgroundNotifications?.(sessionId) ?? false,
    recovery: host.getRecoveryStatus?.(sessionId) ?? {
      kind: 'clean',
      canContinue: false,
    },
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
