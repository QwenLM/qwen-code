/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readFileSync,
} from 'node:fs';
import path from 'node:path';
import { AuthType } from '@qwen-code/qwen-code-core/core/contentGenerator.js';
import type { ReasoningEffort } from '@qwen-code/qwen-code-core/core/reasoning-effort.js';
import { resolveReasoningCapabilities } from '@qwen-code/qwen-code-core/core/reasoning-overrides.js';
import {
  anthropicSupportedEffortTiers,
  parseClaudeModelVersion,
} from '@qwen-code/qwen-code-core/core/anthropic-reasoning.js';
import { isDeepSeekOfficialBaseUrl } from '@qwen-code/qwen-code-core/core/deepseek-reasoning.js';
import { getModelConfiguration } from '@qwen-code/serve/support/acp-integration/model-configuration.js';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { ModelsConfig } from '@qwen-code/qwen-code-core/models/modelsConfig.js';
import type {
  AvailableModel,
  ResolvedModelConfig,
} from '@qwen-code/qwen-code-core/models/types.js';
import { QwenSubscriptionSession } from '@qwen-code/qwen-code-core/qwen/subscription-session.js';
import { loadSettings } from '@qwen-code/settings/config/settings.js';
import {
  getAuthTypeFromEnv,
  resolveCliGenerationConfig,
} from '@qwen-code/serve/support/utils/modelConfigUtils.js';
import { HOSTED_DEEPSEEK_OFFICIAL_REASONING_EFFORTS } from './hosted-model-selection.js';

export const MANAGED_LOCAL_MODEL_ROUTE_PREFIX = 'qwen-route:m1:';
const MAX_MANAGED_MODEL_ID_LENGTH = 128;
const MAX_MANAGED_MODEL_LABEL_LENGTH = 512;
const MAX_OAUTH_CREDENTIAL_FILE_BYTES = 64 * 1024;

function isIsoControlCode(code: number): boolean {
  return code <= 0x1f || (code >= 0x7f && code <= 0x9f);
}

function hasIsoControl(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    if (isIsoControlCode(value.charCodeAt(i))) return true;
  }
  return false;
}

function stripIsoControl(value: string, replacement: string): string {
  let out = '';
  let inRun = false;
  for (let i = 0; i < value.length; i += 1) {
    if (isIsoControlCode(value.charCodeAt(i))) {
      if (!inRun) {
        out += replacement;
        inRun = true;
      }
    } else {
      out += value[i];
      inRun = false;
    }
  }
  return out;
}

export interface ManagedLocalModel {
  modelId: string;
  label: string;
  reasoningEfforts?: ReasoningEffort[];
}

function deriveManagedLocalModelReasoningEfforts(
  model: AvailableModel,
  resolvedConfig: ResolvedModelConfig | undefined,
): ReasoningEffort[] | undefined {
  const generation = resolvedConfig?.generationConfig;
  if (generation?.reasoning === false) return undefined;
  const resolved = resolveReasoningCapabilities(
    {
      model: model.id,
      authType: model.authType,
      baseUrl: model.baseUrl,
      thinkingMandatory: generation?.thinkingMandatory,
    },
    model.capabilities?.reasoning,
  );
  const configured = getModelConfiguration(model.id, resolved)?.reasoning;
  if (configured) {
    return configured.thinking && !configured.toggleOnly
      ? [...configured.efforts]
      : undefined;
  }
  if (model.authType === AuthType.USE_ANTHROPIC) {
    if (isDeepSeekOfficialBaseUrl(model.baseUrl)) {
      return [...HOSTED_DEEPSEEK_OFFICIAL_REASONING_EFFORTS];
    }
    if (parseClaudeModelVersion(model.id)) {
      return anthropicSupportedEffortTiers(model.id);
    }
  }
  return undefined;
}

export interface ManagedLocalModelIdentity {
  id: string;
  authType: string;
  registryBaseUrl?: string;
  isRuntimeModel?: boolean;
}

export function encodeManagedLocalModelId(
  entry: Pick<ManagedLocalModelIdentity, 'id' | 'authType' | 'registryBaseUrl'>,
): string {
  const fingerprint = createHash('sha256')
    .update(
      JSON.stringify([entry.authType, entry.registryBaseUrl ?? '', entry.id]),
    )
    .digest('hex')
    .slice(0, 16);
  const prefix = `${MANAGED_LOCAL_MODEL_ROUTE_PREFIX}${fingerprint}:`;
  const safeSuffix = stripIsoControl(entry.id, '').trim();
  const suffix = safeSuffix.slice(
    0,
    MAX_MANAGED_MODEL_ID_LENGTH - prefix.length,
  );
  return suffix ? `${prefix}${suffix}` : `${prefix}model`;
}

export function isManagedLocalDisambiguatedModelId(
  modelId: string | undefined,
): boolean {
  return Boolean(
    modelId && modelId.startsWith(MANAGED_LOCAL_MODEL_ROUTE_PREFIX),
  );
}

export function matchesHostedConfiguredModel(
  entry: ManagedLocalModelIdentity,
  requestedModelId: string | undefined,
): boolean {
  if (!requestedModelId || entry.isRuntimeModel) return false;
  if (isManagedLocalDisambiguatedModelId(requestedModelId)) {
    return encodeManagedLocalModelId(entry) === requestedModelId;
  }
  return entry.id === requestedModelId;
}

export function hasCachedQwenOAuthCredentials(): boolean {
  const filePath = path.join(Storage.getGlobalQwenDir(), 'oauth_creds.json');
  let fd: number | undefined;
  try {
    fd = openSync(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const stat = fstatSync(fd);
    if (
      !stat.isFile() ||
      stat.size === 0 ||
      stat.size > MAX_OAUTH_CREDENTIAL_FILE_BYTES
    ) {
      return false;
    }
    const parsed: unknown = JSON.parse(readFileSync(fd, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return false;
    }
    const record = parsed as Record<string, unknown>;
    const accessToken =
      typeof record['access_token'] === 'string'
        ? record['access_token'].trim()
        : '';
    const refreshToken =
      typeof record['refresh_token'] === 'string'
        ? record['refresh_token'].trim()
        : '';
    const tokenType =
      typeof record['token_type'] === 'string'
        ? record['token_type'].trim()
        : '';
    const expiryDate = record['expiry_date'];
    if (
      accessToken.length === 0 ||
      refreshToken.length === 0 ||
      tokenType.length === 0
    ) {
      return false;
    }
    // Mirrors SharedTokenManager.validateCredentials: a fresh access token or
    // a valid refresh token string is required before the harness may switch.
    return (
      typeof expiryDate === 'number' &&
      Number.isFinite(expiryDate) &&
      expiryDate > 0
    );
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        /* ignore close failure */
      }
    }
  }
}

function hasCachedQwenSubscriptionCredentials(): boolean {
  try {
    return new QwenSubscriptionSession().isSignedIn();
  } catch {
    return false;
  }
}

function sanitizeLabel(raw: string, fallback: string): string {
  const cleaned = stripIsoControl(raw, ' ').trim();
  const base = cleaned.length > 0 ? cleaned : fallback;
  return base.slice(0, MAX_MANAGED_MODEL_LABEL_LENGTH);
}

function formatEndpointHint(baseUrl: string | undefined): string | undefined {
  if (!baseUrl) return undefined;
  try {
    const parsed = new URL(baseUrl);
    return parsed.host || undefined;
  } catch {
    return undefined;
  }
}

function buildModelLabel(
  model: AvailableModel,
  needsDisambiguation: boolean,
  sameIdAuthCount: number,
  sameIdHostCount: number,
  modelId: string,
): string {
  const baseLabel = sanitizeLabel(model.label || model.id, model.id);
  if (!needsDisambiguation) return baseLabel;
  const parts: string[] = [model.authType];
  if (sameIdAuthCount > 1) {
    const host = formatEndpointHint(model.registryBaseUrl ?? model.baseUrl);
    if (host) {
      parts.push(host);
    }
    if (!host || sameIdHostCount > 1) {
      const fingerprint = modelId.startsWith(MANAGED_LOCAL_MODEL_ROUTE_PREFIX)
        ? modelId.slice(
            MANAGED_LOCAL_MODEL_ROUTE_PREFIX.length,
            MANAGED_LOCAL_MODEL_ROUTE_PREFIX.length + 6,
          )
        : undefined;
      if (fingerprint) parts.push(fingerprint);
    }
  }
  return sanitizeLabel(`${baseLabel} (${parts.join(' · ')})`, baseLabel);
}

export function loadManagedLocalModels(): {
  models: ManagedLocalModel[];
  defaultModelId?: string;
} {
  const { merged } = loadSettings(process.cwd(), {
    skipLoadEnvironment: true,
    skipWorkspaceSettings: true,
    workspaceTrusted: false,
  });
  const modelsConfig = new ModelsConfig({
    modelProvidersConfig: merged.modelProviders,
    providerProtocolConfig: merged.providerProtocol,
  });
  const configured = modelsConfig
    .getAllConfiguredModels()
    .filter((model) => !model.isRuntimeModel);
  const selection = resolveCliGenerationConfig({
    argv: {},
    settings: merged,
    selectedAuthType:
      merged.security?.auth?.selectedType ?? getAuthTypeFromEnv(),
  });
  const oauthAvailable = hasCachedQwenOAuthCredentials();
  const subscriptionAvailable = hasCachedQwenSubscriptionCredentials();

  const rawIdCounts = new Map<string, number>();
  for (const model of configured) {
    rawIdCounts.set(model.id, (rawIdCounts.get(model.id) ?? 0) + 1);
  }

  const eligible = configured.filter((model) => {
    if (!model.id || !model.id.trim() || hasIsoControl(model.id)) {
      return false;
    }
    if (
      model.fastOnly ||
      model.voiceOnly ||
      model.visionOnly ||
      model.imageOnly
    ) {
      return false;
    }
    if (model.authType === AuthType.QWEN_OAUTH) {
      return oauthAvailable;
    }
    if (model.authType === AuthType.QWEN_SUBSCRIPTION) {
      return subscriptionAvailable && model.subscriptionChatModel !== false;
    }
    return true;
  });

  const eligibleIdAuthCounts = new Map<string, number>();
  const eligibleIdAuthHostCounts = new Map<string, number>();
  for (const model of eligible) {
    const authKey = `${model.id}\0${model.authType}`;
    eligibleIdAuthCounts.set(
      authKey,
      (eligibleIdAuthCounts.get(authKey) ?? 0) + 1,
    );
    const host =
      formatEndpointHint(model.registryBaseUrl ?? model.baseUrl) ?? '';
    const hostKey = `${authKey}\0${host}`;
    eligibleIdAuthHostCounts.set(
      hostKey,
      (eligibleIdAuthHostCounts.get(hostKey) ?? 0) + 1,
    );
  }

  const seenModelIds = new Set<string>();
  const resolved: Array<{
    entry: ManagedLocalModel;
    raw: AvailableModel;
  }> = [];

  for (const model of eligible) {
    const collidesGlobally = (rawIdCounts.get(model.id) ?? 0) > 1;
    const exceedsMaxLength = model.id.length > MAX_MANAGED_MODEL_ID_LENGTH;
    const usesReservedPrefix = model.id.startsWith(
      MANAGED_LOCAL_MODEL_ROUTE_PREFIX,
    );
    const modelId =
      collidesGlobally || exceedsMaxLength || usesReservedPrefix
        ? encodeManagedLocalModelId(model)
        : model.id;
    if (seenModelIds.has(modelId)) continue;
    seenModelIds.add(modelId);
    const authKey = `${model.id}\0${model.authType}`;
    const host =
      formatEndpointHint(model.registryBaseUrl ?? model.baseUrl) ?? '';
    const hostKey = `${authKey}\0${host}`;
    const label = buildModelLabel(
      model,
      collidesGlobally,
      eligibleIdAuthCounts.get(authKey) ?? 1,
      eligibleIdAuthHostCounts.get(hostKey) ?? 1,
      modelId,
    );
    const reasoningEfforts = deriveManagedLocalModelReasoningEfforts(
      model,
      modelsConfig.getResolvedModel(
        model.authType,
        model.id,
        model.registryBaseUrl,
      ),
    );
    resolved.push({
      entry: {
        modelId,
        label,
        ...(reasoningEfforts?.length ? { reasoningEfforts } : {}),
      },
      raw: model,
    });
  }

  const sameIdAndAuth = resolved
    .map((item, index) => ({ item, index }))
    .filter(
      ({ item }) =>
        item.raw.id === selection.model &&
        item.raw.authType === selection.authType,
    );
  let selectedIndex = -1;
  if (sameIdAndAuth.length === 1) {
    selectedIndex = sameIdAndAuth[0]!.index;
  } else if (sameIdAndAuth.length > 1 && selection.baseUrl) {
    const byBaseUrl = sameIdAndAuth.filter(
      ({ item }) =>
        item.raw.registryBaseUrl === selection.baseUrl ||
        item.raw.baseUrl === selection.baseUrl,
    );
    if (byBaseUrl.length === 1) {
      selectedIndex = byBaseUrl[0]!.index;
    }
  }

  if (selectedIndex > 0) {
    resolved.unshift(...resolved.splice(selectedIndex, 1));
    selectedIndex = 0;
  }

  return {
    models: resolved.map(({ entry }) => entry),
    defaultModelId:
      selectedIndex >= 0 ? resolved[selectedIndex]!.entry.modelId : undefined,
  };
}
