/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonModelConfiguration,
  DaemonModelConfigurationScope,
  DaemonSettingDescriptor,
} from '@qwen-code/sdk/daemon';

export type AuxiliaryModelSettingKey =
  | 'fastModel'
  | 'compactionModel'
  | 'visionModel'
  | 'advisorModel'
  | 'videoModel'
  | 'imageModel'
  | 'voiceModel';

export type AffectedModelReferenceKind =
  | AuxiliaryModelSettingKey
  | 'modelFallbacks';

export interface ModelDeleteImpactEntry {
  rowKey: string;
  authType: string;
  modelId: string;
  baseUrl?: string;
  isCurrent?: boolean;
  isRuntime?: boolean;
  configuration?: DaemonModelConfiguration;
}

export interface AffectedModelReference {
  kind: AffectedModelReferenceKind;
  scopes: DaemonModelConfigurationScope[];
}

export interface ModelDeleteImpact {
  scope?: DaemonModelConfigurationScope;
  clearsActiveModel: boolean;
  affectedReferences: AffectedModelReference[];
}

const KNOWN_AUTH_TYPES: ReadonlySet<string> = new Set([
  'openai',
  'openai-responses',
  'qwen-oauth',
  'qwen-subscription',
  'gemini',
  'vertex-ai',
  'anthropic',
]);

const AUXILIARY_SETTING_KEYS: readonly AuxiliaryModelSettingKey[] = [
  'fastModel',
  'compactionModel',
  'visionModel',
  'advisorModel',
  'imageModel',
  'videoModel',
  'voiceModel',
];

interface ParsedStoredModelSelector {
  authType?: string;
  modelId: string;
  endpoint?: string;
}

function parseStoredModelSelector(
  value: string,
): ParsedStoredModelSelector | undefined {
  const separator = value.indexOf('\0');
  const rawSelector = (
    separator < 0 ? value : value.slice(0, separator)
  ).trim();
  const endpoint = separator < 0 ? undefined : value.slice(separator + 1);
  if (!rawSelector || rawSelector === 'inherit' || rawSelector === 'fast') {
    return undefined;
  }
  const colonIndex = rawSelector.indexOf(':');
  if (colonIndex === -1) {
    return { modelId: rawSelector, endpoint };
  }
  const maybeAuthType = rawSelector.slice(0, colonIndex).trim();
  const modelId = rawSelector.slice(colonIndex + 1).trim();
  if (!KNOWN_AUTH_TYPES.has(maybeAuthType)) {
    return { modelId: rawSelector, endpoint };
  }
  if (!modelId) {
    return undefined;
  }
  return { authType: maybeAuthType, modelId, endpoint };
}

function survivorSupportsAuxiliaryKey(
  candidate: ModelDeleteImpactEntry,
  key: AuxiliaryModelSettingKey,
): boolean {
  if (key === 'voiceModel') return true;
  const purpose = candidate.configuration?.purpose ?? 'chat';
  if (key === 'videoModel') return purpose === 'video';
  if (key === 'imageModel') {
    return Boolean(candidate.configuration?.imageModel) || purpose === 'image';
  }
  if (key === 'fastModel') {
    return purpose === 'chat' || purpose === 'fast';
  }
  if (key === 'visionModel') {
    return purpose === 'chat' || purpose === 'vision';
  }
  return purpose === 'chat';
}

function canonicalEndpoint(raw: string | undefined): string {
  if (!raw) return '';
  const trimmed = raw.trim().split(/[?#]/)[0].replace(/\/+$/, '');
  try {
    const parsed = new URL(trimmed);
    parsed.username = '';
    parsed.password = '';
    return `${parsed.protocol}//${parsed.host}${parsed.pathname}`.replace(
      /\/+$/,
      '',
    );
  } catch {
    return trimmed;
  }
}

function matchesAuxiliarySettingValue(
  value: unknown,
  key: AuxiliaryModelSettingKey,
  entry: ModelDeleteImpactEntry,
  remaining: readonly ModelDeleteImpactEntry[],
): boolean {
  if (typeof value !== 'string' || !value) return false;
  const removedModelId = entry.modelId;
  const removedBaseUrl = canonicalEndpoint(entry.baseUrl);
  if (
    key === 'voiceModel' &&
    value.trim() === removedModelId &&
    remaining.length === 0
  ) {
    return true;
  }
  const selector = parseStoredModelSelector(value);
  if (!selector) return false;
  if (
    key === 'voiceModel' &&
    !selector.authType &&
    selector.endpoint === undefined
  ) {
    return false;
  }
  if (selector.modelId !== removedModelId) return false;
  if (selector.authType && selector.authType !== entry.authType) return false;
  const selectorEndpoint = canonicalEndpoint(selector.endpoint);
  if (selector.endpoint !== undefined && selectorEndpoint !== removedBaseUrl) {
    return false;
  }
  return !remaining.some(
    (candidate) =>
      (!selector.authType || candidate.authType === selector.authType) &&
      (selector.endpoint === undefined ||
        selectorEndpoint === canonicalEndpoint(candidate.baseUrl)) &&
      survivorSupportsAuxiliaryKey(candidate, key),
  );
}

/**
 * Previews which settings file, active selection, auxiliary model pointers, and
 * fallback list entries will be affected when `entry` is deleted, matching the
 * daemon's `DELETE /workspace/models` scrubbing rules.
 */
export function computeModelDeleteImpact(
  entry: ModelDeleteImpactEntry,
  allEntries: readonly ModelDeleteImpactEntry[],
  settings: readonly DaemonSettingDescriptor[] = [],
): ModelDeleteImpact {
  const remaining: ModelDeleteImpactEntry[] = [];
  const seenRoutes = new Set<string>();
  for (const candidate of allEntries) {
    if (candidate.rowKey === entry.rowKey) continue;
    if (
      entry.configuration?.key &&
      candidate.configuration?.key === entry.configuration.key
    ) {
      continue;
    }
    if (candidate.isRuntime) continue;
    if (
      !candidate.authType ||
      candidate.authType === 'qwen-oauth' ||
      (candidate.authType === 'qwen-subscription' && !candidate.configuration)
    ) {
      continue;
    }
    if (candidate.modelId !== entry.modelId) continue;
    const routeKey = JSON.stringify([
      candidate.authType,
      candidate.baseUrl ?? '',
    ]);
    if (seenRoutes.has(routeKey)) continue;
    seenRoutes.add(routeKey);
    remaining.push(candidate);
  }

  const stillConfigured = remaining.length > 0;
  const hasSameRouteChatSurvivor = remaining.some(
    (candidate) =>
      candidate.authType === entry.authType &&
      (candidate.baseUrl ?? '') === (entry.baseUrl ?? '') &&
      (candidate.configuration?.purpose ?? 'chat') === 'chat',
  );
  const clearsActiveModel = Boolean(
    entry.isCurrent && !hasSameRouteChatSurvivor,
  );

  const settingsByKey = new Map<string, DaemonSettingDescriptor>();
  for (const setting of settings) {
    settingsByKey.set(setting.key, setting);
  }

  const affectedReferences: AffectedModelReference[] = [];
  for (const key of AUXILIARY_SETTING_KEYS) {
    const setting = settingsByKey.get(key);
    if (!setting) continue;
    const { workspace, user } = setting.values;
    const affectedScopes: DaemonModelConfigurationScope[] = [];
    if (matchesAuxiliarySettingValue(workspace, key, entry, remaining)) {
      affectedScopes.push('workspace');
    }
    if (matchesAuxiliarySettingValue(user, key, entry, remaining)) {
      affectedScopes.push('user');
    }
    if (affectedScopes.length > 0) {
      affectedReferences.push({ kind: key, scopes: affectedScopes });
    }
  }

  const fallbacksSetting = settingsByKey.get('modelFallbacks');
  if (!stillConfigured && fallbacksSetting) {
    const { workspace, user } = fallbacksSetting.values;
    const owning =
      workspace !== undefined
        ? { value: workspace, scope: 'workspace' as const }
        : user !== undefined
          ? { value: user, scope: 'user' as const }
          : undefined;
    if (owning && typeof owning.value === 'string' && owning.value.length > 0) {
      const ids = owning.value
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean);
      if (ids.includes(entry.modelId)) {
        affectedReferences.push({
          kind: 'modelFallbacks',
          scopes: [owning.scope],
        });
      }
    }
  }

  return {
    scope: entry.configuration?.scope,
    clearsActiveModel,
    affectedReferences,
  };
}
