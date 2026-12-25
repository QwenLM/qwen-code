/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { getModelPreferenceKey } from '@qwen-code/qwen-code-core/models/model-preferences.js';
import {
  resolveProviderProtocol,
  tryResolveModelProtocol,
} from '@qwen-code/qwen-code-core/models/modelRegistry.js';
import { isVideoModelConfiguration } from '@qwen-code/qwen-code-core/models/video-generation-capability.js';
import type { ProviderModelConfig } from '@qwen-code/qwen-code-core';
import type { ModelWireApi } from '@qwen-code/qwen-code-core/models/types.js';
import { AuthType } from '@qwen-code/qwen-code-core/utils/auth-type.js';
import { resolveModelId } from '@qwen-code/qwen-code-core/utils/modelId.js';
import {
  SettingScope,
  type LoadedSettings,
} from '@qwen-code/settings/config/settings.js';
import {
  findModelConfiguration,
  getModelConfigurationKey,
  modelEntries,
  modelKey,
} from './model-configuration.js';
import { resolveDefaultBaseUrl } from './model-connection-probe.js';
import { isBlockedAuthProviderHost } from './server/auth-provider-helpers.js';
import {
  computeSessionModelPolicyChannel,
  modelRegistryDefaultBaseUrl,
} from './session-model-policy.js';
import type { WorkspaceSettingsWrite } from './workspace-service/types.js';

export type EditableModelPurpose =
  | 'chat'
  | 'fast'
  | 'vision'
  | 'image'
  | 'video'
  | 'voice';

export interface ModelConfigurationPatch {
  modelId?: string;
  name?: string | null;
  baseUrl?: string | null;
  envKey?: string | null;
  wireApi?: ModelWireApi | null;
  purpose?: EditableModelPurpose;
  videoProtocol?: ProviderModelConfig['videoProtocol'];
  contextWindowSize?: number | null;
}

export type ParseModelConfigurationPatchResult =
  | { ok: true; key: string; patch: ModelConfigurationPatch }
  | { ok: false; code: string; error: string };

export type PlanModelConfigurationPatchResult =
  | {
      ok: true;
      scope: 'user' | 'workspace';
      settingScope: SettingScope;
      nextKey: string;
      writes: WorkspaceSettingsWrite[];
    }
  | {
      ok: false;
      status: 400 | 409;
      code: string;
      error: string;
    };

const MAX_MODEL_ID_LENGTH = 256;
const MAX_MODEL_NAME_LENGTH = 256;
const MAX_BASE_URL_LENGTH = 1024;
const MAX_ENV_KEY_LENGTH = 128;
const MAX_CONTEXT_WINDOW_SIZE = 10_000_000;
const ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/**
 * A renamed model id is written back into bare-id consumers (`model.name`,
 * `modelFallbacks`, bare aux selectors), so it must round-trip through
 * `resolveModelId` as a bare id: the reserved `fast`/`inherit` keywords and any
 * `<AuthType>:`-qualified string would be reinterpreted as a different selector.
 * Comma is the `modelFallbacks` delimiter and would split the id on load. Colons
 * and slashes with a non-AuthType prefix (e.g. `gpt-4o:online`,
 * `openrouter/qwen3-coder:free`) stay legal.
 */
function isBareRoundTripModelId(value: string): boolean {
  if (value.includes(',')) return false;
  try {
    const parsed = resolveModelId(value);
    return (
      parsed !== undefined &&
      parsed.authType === undefined &&
      parsed.modelId === value
    );
  } catch {
    return false;
  }
}

const EDITABLE_PURPOSES = new Set<string>([
  'chat',
  'fast',
  'vision',
  'image',
  'video',
  'voice',
]);

function isOpenAiFamily(authType: string | undefined): boolean {
  return (
    authType === AuthType.USE_OPENAI ||
    authType === AuthType.USE_OPENAI_RESPONSES
  );
}

function validateAndNormalizeBaseUrl(
  raw: string,
  allowPrivateBaseUrl: boolean,
): string | null {
  if (raw.length > MAX_BASE_URL_LENGTH) return null;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (parsed.username || parsed.password) return null;
  if (parsed.search || parsed.hash) return null;
  if (!allowPrivateBaseUrl && isBlockedAuthProviderHost(parsed.hostname)) {
    return null;
  }
  return parsed.toString().replace(/\/$/, '');
}

export function parseModelConfigurationPatch(
  body: Record<string, unknown>,
  options?: { allowPrivateBaseUrl?: boolean },
): ParseModelConfigurationPatchResult {
  const key = body['key'];
  if (typeof key !== 'string' || !/^[a-f0-9]{64}$/.test(key)) {
    return {
      ok: false,
      code: 'invalid_key',
      error: 'Invalid model key',
    };
  }

  const patch: ModelConfigurationPatch = {};
  let fieldCount = 0;

  if (body['modelId'] !== undefined) {
    fieldCount += 1;
    const value = body['modelId'];
    if (typeof value !== 'string') {
      return {
        ok: false,
        code: 'invalid_model_id',
        error: 'Invalid model ID',
      };
    }
    const trimmed = value.trim();
    if (
      trimmed.length === 0 ||
      trimmed.length > MAX_MODEL_ID_LENGTH ||
      hasControlChar(trimmed) ||
      !isBareRoundTripModelId(trimmed)
    ) {
      return {
        ok: false,
        code: 'invalid_model_id',
        error: 'Invalid model ID',
      };
    }
    patch.modelId = trimmed;
  }

  if (body['name'] !== undefined) {
    fieldCount += 1;
    const value = body['name'];
    if (value === null) {
      patch.name = null;
    } else if (typeof value === 'string') {
      const trimmed = value.trim();
      if (trimmed.length === 0) {
        patch.name = null;
      } else if (
        trimmed.length > MAX_MODEL_NAME_LENGTH ||
        hasControlChar(trimmed)
      ) {
        return {
          ok: false,
          code: 'invalid_name',
          error: 'Invalid model display name',
        };
      } else {
        patch.name = trimmed;
      }
    } else {
      return {
        ok: false,
        code: 'invalid_name',
        error: 'Invalid model display name',
      };
    }
  }

  if (body['baseUrl'] !== undefined) {
    fieldCount += 1;
    const value = body['baseUrl'];
    if (value === null) {
      patch.baseUrl = null;
    } else if (typeof value === 'string') {
      const trimmed = value.trim();
      if (trimmed.length === 0) {
        patch.baseUrl = null;
      } else {
        const normalized = validateAndNormalizeBaseUrl(
          trimmed,
          options?.allowPrivateBaseUrl === true,
        );
        if (!normalized) {
          return {
            ok: false,
            code: 'invalid_base_url',
            error:
              '`baseUrl` must be an http(s) URL without credentials, query, fragment, or blocked private-network host',
          };
        }
        patch.baseUrl = normalized;
      }
    } else {
      return {
        ok: false,
        code: 'invalid_base_url',
        error:
          '`baseUrl` must be an http(s) URL without credentials, query, fragment, or blocked private-network host',
      };
    }
  }

  if (body['envKey'] !== undefined) {
    fieldCount += 1;
    const value = body['envKey'];
    if (value === null) {
      patch.envKey = null;
    } else if (typeof value === 'string') {
      const trimmed = value.trim();
      if (trimmed.length === 0) {
        patch.envKey = null;
      } else if (trimmed.length > MAX_ENV_KEY_LENGTH) {
        return {
          ok: false,
          code: 'invalid_env_key',
          error: `Environment variable names cannot exceed ${MAX_ENV_KEY_LENGTH} characters.`,
        };
      } else if (!ENV_KEY_PATTERN.test(trimmed)) {
        return {
          ok: false,
          code: 'invalid_env_key',
          error:
            '`envKey` must be a valid environment variable name (letters, digits, underscores, starting with a letter or underscore)',
        };
      } else {
        patch.envKey = trimmed;
      }
    } else {
      return {
        ok: false,
        code: 'invalid_env_key',
        error:
          '`envKey` must be a valid environment variable name (letters, digits, underscores, starting with a letter or underscore)',
      };
    }
  }

  if (body['wireApi'] !== undefined) {
    fieldCount += 1;
    const value = body['wireApi'];
    if (
      value === null ||
      value === 'chat-completions' ||
      value === 'responses'
    ) {
      patch.wireApi = value;
    } else {
      return {
        ok: false,
        code: 'invalid_wire_api',
        error: '`wireApi` must be chat-completions, responses, or null',
      };
    }
  }

  if (body['videoProtocol'] !== undefined) {
    const protocol = body['videoProtocol'];
    if (protocol !== 'dashscope-video' && protocol !== 'openai-videos')
      return {
        ok: false,
        code: 'invalid_video_protocol',
        error: 'Invalid video protocol',
      };
    fieldCount++;
    patch.videoProtocol = protocol;
  }
  if (body['purpose'] !== undefined) {
    fieldCount += 1;
    const value = body['purpose'];
    if (typeof value === 'string' && EDITABLE_PURPOSES.has(value)) {
      patch.purpose = value as EditableModelPurpose;
    } else {
      return {
        ok: false,
        code: 'invalid_model_purpose',
        error: '`purpose` must be chat, fast, vision, image, video, or voice',
      };
    }
  }

  if (body['contextWindowSize'] !== undefined) {
    fieldCount += 1;
    const value = body['contextWindowSize'];
    if (value === null) {
      patch.contextWindowSize = null;
    } else if (
      typeof value === 'number' &&
      Number.isInteger(value) &&
      value >= 1 &&
      value <= MAX_CONTEXT_WINDOW_SIZE
    ) {
      patch.contextWindowSize = value;
    } else {
      return {
        ok: false,
        code: 'invalid_context_window',
        error: 'Invalid model key or context window size',
      };
    }
  }

  if (fieldCount === 0) {
    return {
      ok: false,
      code: 'empty_patch',
      error: 'At least one editable field is required',
    };
  }

  return { ok: true, key, patch };
}

function applyPatchToModel(
  source: ProviderModelConfig,
  patch: ModelConfigurationPatch,
): ProviderModelConfig {
  const updated: ProviderModelConfig = { ...source };

  if (patch.modelId !== undefined) {
    updated.id = patch.modelId;
  }

  if (patch.name !== undefined) {
    if (patch.name === null) delete updated.name;
    else updated.name = patch.name;
  }

  if (patch.baseUrl !== undefined) {
    if (patch.baseUrl === null) delete updated.baseUrl;
    else updated.baseUrl = patch.baseUrl;
  }

  if (patch.envKey !== undefined) {
    if (patch.envKey === null) delete updated.envKey;
    else updated.envKey = patch.envKey;
  }

  if (patch.wireApi !== undefined) {
    if (patch.wireApi === null) delete updated.wireApi;
    else updated.wireApi = patch.wireApi;
  }

  if (patch.purpose !== undefined) {
    const wasImageOnly = updated.imageOnly === true;
    const hadSupportsImageGeneration = updated.supportsImageGeneration === true;
    delete updated.fastOnly;
    delete updated.visionOnly;
    delete updated.imageOnly;
    delete updated.videoOnly;
    if (patch.purpose !== 'video') delete updated.videoProtocol;
    delete updated.voiceOnly;
    delete updated.realtimeOnly;

    if (patch.purpose === 'image') {
      updated.imageOnly = true;
      updated.supportsImageGeneration = true;
    } else {
      if (wasImageOnly && !hadSupportsImageGeneration) {
        delete updated.supportsImageGeneration;
      }
      if (patch.purpose === 'video') {
        updated.videoOnly = true;
      } else if (patch.purpose === 'fast') {
        updated.fastOnly = true;
      } else if (patch.purpose === 'vision') {
        updated.visionOnly = true;
      } else if (patch.purpose === 'voice') {
        updated.voiceOnly = true;
      }
    }
  }

  if (patch.videoProtocol !== undefined)
    updated.videoProtocol = patch.videoProtocol;
  if (patch.contextWindowSize !== undefined) {
    const generationConfig = { ...updated.generationConfig };
    if (patch.contextWindowSize === null) {
      delete generationConfig.contextWindowSize;
    } else {
      generationConfig.contextWindowSize = patch.contextWindowSize;
    }
    if (Object.keys(generationConfig).length === 0) {
      delete updated.generationConfig;
    } else {
      updated.generationConfig = generationConfig;
    }
  }

  return updated;
}

function resolvePreferenceEndpoint(
  authType: string,
  explicitBaseUrl: string | undefined,
  loaded: LoadedSettings,
  env: Readonly<Record<string, string | undefined>>,
): string | undefined {
  if (explicitBaseUrl) return explicitBaseUrl;
  return resolveDefaultBaseUrl(authType, loaded, env);
}

export function planModelConfigurationPatch(
  loaded: LoadedSettings,
  key: string,
  patch: ModelConfigurationPatch,
  options?: {
    env?: Readonly<Record<string, string | undefined>>;
  },
): PlanModelConfigurationPatchResult {
  const match = findModelConfiguration(loaded, key);
  if (!match) {
    return {
      ok: false,
      status: 409,
      code: 'stale_or_ambiguous',
      error:
        'Model configuration changed or is ambiguous. Reload and try again.',
    };
  }
  if (
    getModelConfigurationKey(
      loaded,
      match.authType,
      match.model.id,
      match.model.baseUrl,
    ) !== key
  ) {
    return {
      ok: false,
      status: 409,
      code: 'stale_or_ambiguous',
      error:
        'Model configuration changed or is ambiguous. Reload and try again.',
    };
  }

  if (
    patch.modelId !== undefined &&
    match.authType === AuthType.QWEN_SUBSCRIPTION
  ) {
    return {
      ok: false,
      status: 400,
      code: 'invalid_model_id',
      error: '`modelId` cannot be changed for Qwen subscription models',
    };
  }

  const providerProtocol = resolveProviderProtocol(
    match.provider,
    loaded.merged.providerProtocol,
  );
  if (
    patch.wireApi !== undefined &&
    providerProtocol !== AuthType.USE_OPENAI &&
    providerProtocol !== AuthType.USE_OPENAI_RESPONSES
  ) {
    return {
      ok: false,
      status: 400,
      code: 'invalid_wire_api',
      error: '`wireApi` is only supported for OpenAI-compatible models',
    };
  }

  const { scope, provider, index } = match;
  const scopeFile = loaded.forScope(scope);
  const rawProviders = scopeFile.originalSettings.modelProviders ?? {};
  const rawList = rawProviders[provider];
  const rawModel = Array.isArray(rawList) ? rawList[index] : undefined;
  if (!rawModel) {
    return {
      ok: false,
      status: 409,
      code: 'stale_or_ambiguous',
      error:
        'Model configuration changed or is ambiguous. Reload and try again.',
    };
  }

  const updatedRaw = applyPatchToModel(rawModel, patch);
  const updatedResolved = applyPatchToModel(match.model, patch);

  const nextAuthType = tryResolveModelProtocol(
    provider,
    updatedResolved,
    loaded.merged.providerProtocol,
  );
  if (!nextAuthType || nextAuthType === AuthType.QWEN_OAUTH) {
    return {
      ok: false,
      status: 400,
      code: 'invalid_wire_api',
      error: 'Unable to resolve protocol for updated model configuration',
    };
  }

  if (
    updatedResolved.videoOnly
      ? !isVideoModelConfiguration(updatedResolved, nextAuthType)
      : patch.videoProtocol !== undefined
  )
    return {
      ok: false,
      status: 400,
      code: 'invalid_video_model',
      error:
        'Video generation requires a video protocol, HTTPS base URL and credential environment variable.',
    };

  if (
    updatedResolved.voiceOnly === true &&
    nextAuthType === AuthType.USE_OPENAI_RESPONSES
  ) {
    return {
      ok: false,
      status: 400,
      code: 'invalid_voice_model',
      error:
        'Voice transcription models require OpenAI Chat Completions wireApi',
    };
  }

  const oldAuthType = match.authType;
  const oldModelId = match.model.id;
  const newModelId = updatedResolved.id;
  const oldBaseUrl = match.model.baseUrl;
  const newBaseUrl = updatedResolved.baseUrl;
  const oldEnvKey = match.model.envKey;
  const newEnvKey = updatedResolved.envKey;

  const remainingEntries = modelEntries(loaded).filter(
    (entry) =>
      !(
        entry.scope === scope &&
        entry.provider === provider &&
        entry.index === index
      ),
  );

  const hasDuplicate = remainingEntries.some(
    (entry) =>
      entry.authType === nextAuthType &&
      entry.model.id === newModelId &&
      (entry.model.baseUrl ?? '') === (newBaseUrl ?? ''),
  );
  if (hasDuplicate) {
    return {
      ok: false,
      status: 409,
      code: 'duplicate_model_route',
      error:
        'Another model configuration already exists for this model ID, protocol, and base URL.',
    };
  }

  const nextKey = modelKey(scope, provider, updatedResolved, nextAuthType);
  const nextProviders = {
    ...rawProviders,
    [provider]: rawList!.map((entry, i) => (i === index ? updatedRaw : entry)),
  };

  const writes: WorkspaceSettingsWrite[] = [
    {
      scope,
      key: 'modelProviders',
      value: nextProviders,
    },
  ];

  const env = options?.env ?? {};
  const modelIdChanged = oldModelId !== newModelId;
  const baseUrlChanged = (oldBaseUrl ?? '') !== (newBaseUrl ?? '');
  const authTypeChanged = oldAuthType !== nextAuthType;
  const envKeyChanged = (oldEnvKey ?? '') !== (newEnvKey ?? '');
  const routeChanged = modelIdChanged || baseUrlChanged || authTypeChanged;
  const channelChanged = routeChanged || envKeyChanged;
  const workspaceProviders = loaded.isTrusted
    ? loaded.workspace.settings.modelProviders
    : undefined;
  const remainingForScope = (targetScope: SettingScope) =>
    remainingEntries.filter((entry) => {
      if (targetScope === SettingScope.User) {
        return entry.scope === SettingScope.User;
      }
      if (
        workspaceProviders &&
        Object.prototype.hasOwnProperty.call(workspaceProviders, entry.provider)
      ) {
        return entry.scope === SettingScope.Workspace;
      }
      return entry.scope === SettingScope.User;
    });
  const isSelectableSessionModel =
    !updatedResolved.imageOnly &&
    !updatedResolved.videoOnly &&
    !updatedResolved.voiceOnly &&
    !updatedResolved.visionOnly &&
    !updatedResolved.fastOnly &&
    !updatedResolved.realtimeOnly;

  if (channelChanged) {
    const oldResolvedKey = getModelPreferenceKey(
      oldAuthType,
      oldModelId,
      resolvePreferenceEndpoint(oldAuthType, oldBaseUrl, loaded, env),
    );
    const oldExplicitKey = getModelPreferenceKey(
      oldAuthType,
      oldModelId,
      oldBaseUrl || undefined,
    );
    const newResolvedKey = getModelPreferenceKey(
      nextAuthType,
      newModelId,
      resolvePreferenceEndpoint(nextAuthType, newBaseUrl, loaded, env),
    );
    // Pickers persist the *effective* endpoint (declared baseUrl, else the
    // registry default) into `model.baseUrl` and aux `\0` pins, and the registry
    // resolves such a pin via `plain.baseUrl === suffix`. Match and rewrite pins
    // against that effective endpoint, not just the declared baseUrl.
    const oldEffectiveBaseUrl =
      oldBaseUrl || modelRegistryDefaultBaseUrl(oldAuthType);
    const newEffectiveBaseUrl =
      newBaseUrl || modelRegistryDefaultBaseUrl(nextAuthType);
    const oldQualifiedSelector = `${oldAuthType}:${oldModelId}`;
    const newQualifiedSelector = `${nextAuthType}:${newModelId}`;
    const newPinnedSelector = `${nextAuthType}:${newModelId}\0${newEffectiveBaseUrl}`;
    const scopes = [SettingScope.User, SettingScope.Workspace];
    for (const prefScope of scopes) {
      const prefFile = loaded.forScope(prefScope);
      if (prefScope === SettingScope.Workspace && !loaded.isTrusted) continue;
      const canMutateScopeReferences = !(
        scope === SettingScope.Workspace && prefScope === SettingScope.User
      );
      const scopeRemaining = remainingForScope(prefScope);
      if (
        routeChanged &&
        canMutateScopeReferences &&
        (patch.purpose === undefined || modelIdChanged)
      ) {
        const hasOtherOldRoute = scopeRemaining.some(
          (e) =>
            e.authType === oldAuthType &&
            e.model.id === oldModelId &&
            (e.model.baseUrl || modelRegistryDefaultBaseUrl(e.authType)) ===
              oldEffectiveBaseUrl,
        );
        const hasOtherOldAuthAndId = scopeRemaining.some(
          (e) => e.authType === oldAuthType && e.model.id === oldModelId,
        );
        const hasOtherOldId = scopeRemaining.some(
          (e) => e.model.id === oldModelId,
        );
        // Renaming onto an id a sibling already uses at another endpoint would
        // make a bare/qualified selector resolve to that sibling; pin the
        // endpoint so the reference stays on the edited entry.
        const siblingHasNewId = scopeRemaining.some(
          (e) =>
            e.model.id === newModelId &&
            (e.authType === nextAuthType ||
              (isOpenAiFamily(e.authType) && isOpenAiFamily(nextAuthType))),
        );
        for (const auxKey of [
          'videoModel',
          'imageModel',
          'voiceModel',
          'advisorModel',
          'visionModel',
          'fastModel',
          'compactionModel',
        ] as const) {
          const rawAux = prefFile.originalSettings[auxKey];
          if (typeof rawAux !== 'string') continue;
          const nulIdx = rawAux.indexOf('\0');
          if (nulIdx >= 0) {
            if (
              rawAux.slice(0, nulIdx) === oldQualifiedSelector &&
              rawAux.slice(nulIdx + 1) === oldEffectiveBaseUrl &&
              !hasOtherOldRoute
            ) {
              writes.push({
                scope: prefScope,
                key: auxKey,
                value: newPinnedSelector,
              });
            }
            continue;
          }
          const trimmedAux = rawAux.trim();
          if (
            (modelIdChanged || authTypeChanged) &&
            trimmedAux === oldQualifiedSelector
          ) {
            if (!hasOtherOldAuthAndId) {
              writes.push({
                scope: prefScope,
                key: auxKey,
                value: siblingHasNewId
                  ? newPinnedSelector
                  : newQualifiedSelector,
              });
            }
            continue;
          }
          if (modelIdChanged && trimmedAux === oldModelId && !hasOtherOldId) {
            let parsed: ReturnType<typeof resolveModelId>;
            try {
              parsed = resolveModelId(trimmedAux);
            } catch {
              parsed = undefined;
            }
            if (
              parsed &&
              parsed.authType === undefined &&
              parsed.modelId === oldModelId
            ) {
              writes.push({
                scope: prefScope,
                key: auxKey,
                value: siblingHasNewId ? newPinnedSelector : newModelId,
              });
            }
          }
        }
      }
      if (
        modelIdChanged &&
        canMutateScopeReferences &&
        isSelectableSessionModel
      ) {
        const rawFallbacks = (
          prefFile.originalSettings as Record<string, unknown>
        )['modelFallbacks'];
        if (
          typeof rawFallbacks === 'string' &&
          rawFallbacks.trim().length > 0 &&
          !scopeRemaining.some((e) => e.model.id === oldModelId)
        ) {
          const items = rawFallbacks
            .split(',')
            .map((item) => item.trim())
            .filter(Boolean);
          let changed = false;
          const seen = new Set<string>();
          const nextItems: string[] = [];
          for (const item of items) {
            // Fallback items may be bare, `authType:id`, or endpoint-pinned
            // `authType:id\0baseUrl`; rewrite the id in each form the runtime
            // resolves, preserving the prefix and updating a matched endpoint.
            const nulIdx = item.indexOf('\0');
            const selectorPart = nulIdx >= 0 ? item.slice(0, nulIdx) : item;
            const suffix = nulIdx >= 0 ? item.slice(nulIdx + 1) : undefined;
            let parsed: ReturnType<typeof resolveModelId>;
            try {
              parsed = resolveModelId(selectorPart);
            } catch {
              parsed = undefined;
            }
            let mapped = item;
            if (parsed && parsed.modelId === oldModelId) {
              const prefix = parsed.authType ? `${parsed.authType}:` : '';
              const newSelector = `${prefix}${newModelId}`;
              mapped =
                suffix === undefined
                  ? newSelector
                  : `${newSelector}\0${
                      suffix === oldEffectiveBaseUrl
                        ? newEffectiveBaseUrl
                        : suffix
                    }`;
            }
            if (mapped !== item) changed = true;
            if (!seen.has(mapped)) {
              seen.add(mapped);
              nextItems.push(mapped);
            }
          }
          if (changed) {
            writes.push({
              scope: prefScope,
              key: 'modelFallbacks',
              value: nextItems.join(', '),
            });
          }
        }
      }
      if (canMutateScopeReferences && isSelectableSessionModel) {
        const rawServe = prefFile.originalSettings.serve;
        if (
          rawServe &&
          (rawServe.newSessionModel || rawServe.subSessionModel)
        ) {
          const scopeSnapshot = { merged: loaded.merged };
          const oldChannel = computeSessionModelPolicyChannel(
            {
              authType: oldAuthType,
              id: oldModelId,
              baseUrl: oldBaseUrl,
              envKey: oldEnvKey,
            },
            scopeSnapshot,
            env,
          );
          const newChannel = computeSessionModelPolicyChannel(
            {
              authType: nextAuthType,
              id: newModelId,
              baseUrl: newBaseUrl,
              envKey: newEnvKey,
            },
            scopeSnapshot,
            env,
          );
          if (
            oldChannel !== newChannel &&
            !scopeRemaining.some(
              (e) =>
                computeSessionModelPolicyChannel(
                  {
                    authType: e.authType,
                    id: e.model.id,
                    baseUrl: e.model.baseUrl,
                    envKey: e.model.envKey,
                  },
                  scopeSnapshot,
                  env,
                ) === oldChannel,
            )
          ) {
            for (const field of [
              'newSessionModel',
              'subSessionModel',
            ] as const) {
              const rawPolicy = rawServe[field];
              if (
                typeof rawPolicy === 'string' &&
                rawPolicy.trim() === oldChannel
              ) {
                writes.push({
                  scope: prefScope,
                  key: `serve.${field}`,
                  value: newChannel,
                });
              }
            }
          }
        }
      }
      if (!routeChanged) continue;
      const rawPrefs = prefFile.originalSettings.model?.preferences;
      if (!rawPrefs || typeof rawPrefs !== 'object') continue;
      const sourceKey = Object.hasOwn(rawPrefs, oldResolvedKey)
        ? oldResolvedKey
        : oldExplicitKey !== oldResolvedKey &&
            Object.hasOwn(rawPrefs, oldExplicitKey)
          ? oldExplicitKey
          : undefined;
      if (
        sourceKey &&
        sourceKey !== newResolvedKey &&
        !Object.hasOwn(rawPrefs, newResolvedKey)
      ) {
        // Judge against this scope's OWN provider entries: modelEntries()
        // deduplicates providers across scopes, so a workspace shadow would
        // hide a User entry that still serves the old route in User scope and
        // wrongly delete the User preference key.
        const scopeRawProviders =
          prefFile.originalSettings.modelProviders ?? {};
        let stillHasOldRoute = false;
        for (const [prov, list] of Object.entries(scopeRawProviders)) {
          if (!Array.isArray(list)) continue;
          for (let i = 0; i < list.length; i += 1) {
            if (prefScope === scope && prov === provider && i === index) {
              continue;
            }
            const m = list[i] as ProviderModelConfig;
            const at = tryResolveModelProtocol(
              prov,
              m,
              loaded.merged.providerProtocol,
            );
            if (
              at === oldAuthType &&
              m.id === oldModelId &&
              (m.baseUrl ?? '') === (oldBaseUrl ?? '')
            ) {
              stillHasOldRoute = true;
              break;
            }
          }
          if (stillHasOldRoute) break;
        }
        if (stillHasOldRoute) continue;
        const nextPrefs = { ...rawPrefs };
        nextPrefs[newResolvedKey] = rawPrefs[sourceKey];
        delete nextPrefs[sourceKey];
        writes.push({
          scope: prefScope,
          key: 'model.preferences',
          value: nextPrefs,
        });
      }
    }
  }

  if (modelIdChanged || baseUrlChanged) {
    // The picker persists the effective endpoint into `model.baseUrl`, so match
    // the selection against the old route's effective endpoint, not only its
    // declared baseUrl.
    const oldSelEffectiveBaseUrl =
      oldBaseUrl || modelRegistryDefaultBaseUrl(oldAuthType);
    const newSelEffectiveBaseUrl =
      newBaseUrl || modelRegistryDefaultBaseUrl(nextAuthType);
    for (const selectionScope of [SettingScope.User, SettingScope.Workspace]) {
      if (selectionScope === SettingScope.Workspace && !loaded.isTrusted) {
        continue;
      }
      if (
        scope === SettingScope.Workspace &&
        selectionScope === SettingScope.User
      ) {
        continue;
      }
      const selectionFile = loaded.forScope(selectionScope);
      const scopeOriginalModel = selectionFile.originalSettings.model;
      const scopeResolvedModel = selectionFile.settings.model;
      const userResolvedModel = loaded.forScope(SettingScope.User).settings
        .model;
      // User selection is judged against User auth so a workspace auth
      // override cannot veto keeping User settings consistent; Workspace
      // selection uses the effective merged auth.
      const selectedAuth =
        selectionScope === SettingScope.Workspace
          ? loaded.merged.security?.auth?.selectedType
          : selectionFile.settings.security?.auth?.selectedType;
      const authMatches =
        selectedAuth === undefined ||
        selectedAuth === oldAuthType ||
        (isOpenAiFamily(selectedAuth) && isOpenAiFamily(oldAuthType));
      // A scope may pin only the endpoint and inherit the model name from the
      // user scope. That pin still wins the merge, so leaving it behind would
      // point the scope at an endpoint the edited route no longer serves.
      const effectiveName =
        selectionScope === SettingScope.Workspace
          ? (scopeResolvedModel?.name ?? userResolvedModel?.name)
          : scopeResolvedModel?.name;
      const effectiveBaseUrl =
        selectionScope === SettingScope.Workspace
          ? (scopeResolvedModel?.baseUrl ?? userResolvedModel?.baseUrl)
          : scopeResolvedModel?.baseUrl;
      const declaresName = scopeOriginalModel?.name !== undefined;
      const declaresBaseUrl = scopeOriginalModel?.baseUrl !== undefined;
      const declaresSelection = declaresName || declaresBaseUrl;
      const workspaceInheritedFromUnchangedUser =
        scope === SettingScope.Workspace &&
        selectionScope === SettingScope.Workspace &&
        !declaresName &&
        Boolean(effectiveName);
      // A workspace that pins only the endpoint inherits the user's model name;
      // a user-scope rename must still update that inherited name locally while
      // preserving the workspace's own endpoint pin.
      const workspacePinsEndpointInheritsName =
        selectionScope === SettingScope.Workspace &&
        declaresBaseUrl &&
        !declaresName;
      if (!authMatches || effectiveName !== oldModelId) continue;

      const scopeRemaining = remainingForScope(selectionScope);
      const exactUrlMatch = (effectiveBaseUrl ?? '') === oldSelEffectiveBaseUrl;
      const unpinnedIdMatch =
        !effectiveBaseUrl &&
        !scopeRemaining.some(
          (entry) =>
            entry.model.id === oldModelId &&
            (entry.authType === oldAuthType ||
              (isOpenAiFamily(entry.authType) && isOpenAiFamily(oldAuthType))),
        );
      if (!exactUrlMatch && !unpinnedIdMatch) continue;
      if (
        exactUrlMatch &&
        scopeRemaining.some(
          (entry) =>
            entry.model.id === oldModelId &&
            (entry.model.baseUrl ||
              modelRegistryDefaultBaseUrl(entry.authType)) ===
              oldSelEffectiveBaseUrl &&
            (entry.authType === oldAuthType ||
              // The selection prefers its selected authType: a same-route
              // OpenAI-family sibling with that auth still owns it, so renaming
              // the non-preferred sibling must not rewrite the selection.
              (selectedAuth !== undefined &&
                entry.authType === selectedAuth &&
                isOpenAiFamily(entry.authType) &&
                isOpenAiFamily(oldAuthType))),
        )
      ) {
        continue;
      }

      const siblingHasNewId = scopeRemaining.some(
        (entry) =>
          entry.model.id === newModelId &&
          (entry.authType === nextAuthType ||
            (isOpenAiFamily(entry.authType) && isOpenAiFamily(nextAuthType))),
      );
      const writesName =
        modelIdChanged &&
        (declaresName ||
          workspaceInheritedFromUnchangedUser ||
          workspacePinsEndpointInheritsName);
      // A workspace that only declares model.name inherits the user's baseUrl,
      // which the merge already updates; copying the user's endpoint into the
      // shareable workspace file would leak it and pin a redundant value. Only
      // rewrite a workspace endpoint pin the workspace actually declares (or
      // pin locally when the edited model is workspace-owned).
      const writesBaseUrl =
        baseUrlChanged &&
        exactUrlMatch &&
        (selectionScope === SettingScope.User
          ? declaresSelection
          : scope === SettingScope.Workspace
            ? declaresSelection || workspaceInheritedFromUnchangedUser
            : declaresBaseUrl);
      if (writesName) {
        writes.push({
          scope: selectionScope,
          key: 'model.name',
          value: newModelId,
        });
        // Renaming onto an id a sibling already uses at another endpoint would
        // let the bare selection resolve to that sibling; pin the endpoint so
        // the active selection stays on the edited entry.
        if (siblingHasNewId && !writesBaseUrl) {
          writes.push({
            scope: selectionScope,
            key: 'model.baseUrl',
            value: newSelEffectiveBaseUrl,
          });
        }
      }
      if (writesBaseUrl) {
        writes.push({
          scope: selectionScope,
          key: 'model.baseUrl',
          value: newBaseUrl ?? '',
        });
      }
    }
  }

  // Other persisted settings also reference a model by id and would dangle on a
  // rename: batch / web-search / explore / live-voice selectors and the
  // per-model concurrency and pricing maps. Migrate them in each eligible scope
  // unless a sibling there still serves the old id.
  if (modelIdChanged) {
    const renameSelector = (value: unknown): string | undefined => {
      if (typeof value !== 'string') return undefined;
      let parsed: ReturnType<typeof resolveModelId>;
      try {
        parsed = resolveModelId(value);
      } catch {
        parsed = undefined;
      }
      if (!parsed || parsed.modelId !== oldModelId) return undefined;
      const prefix = parsed.authType ? `${parsed.authType}:` : '';
      return `${prefix}${newModelId}`;
    };
    const renameRecordKey = (
      record: unknown,
    ): Record<string, unknown> | undefined => {
      if (!record || typeof record !== 'object') return undefined;
      const rec = record as Record<string, unknown>;
      if (!Object.hasOwn(rec, oldModelId) || Object.hasOwn(rec, newModelId)) {
        return undefined;
      }
      const next = { ...rec };
      next[newModelId] = next[oldModelId];
      delete next[oldModelId];
      return next;
    };
    for (const refScope of [SettingScope.User, SettingScope.Workspace]) {
      if (refScope === SettingScope.Workspace && !loaded.isTrusted) continue;
      if (scope === SettingScope.Workspace && refScope === SettingScope.User) {
        continue;
      }
      if (remainingForScope(refScope).some((e) => e.model.id === oldModelId)) {
        continue;
      }
      const raw = loaded.forScope(refScope).originalSettings as Record<
        string,
        unknown
      >;
      const batch = raw['batch'] as Record<string, unknown> | undefined;
      if (batch && batch['model'] === oldModelId) {
        writes.push({ scope: refScope, key: 'batch.model', value: newModelId });
      }
      const tools = raw['tools'] as Record<string, unknown> | undefined;
      const webSearch = tools?.['webSearch'] as
        | Record<string, unknown>
        | undefined;
      const webSearchModel = renameSelector(webSearch?.['model']);
      if (webSearchModel !== undefined) {
        writes.push({
          scope: refScope,
          key: 'tools.webSearch.model',
          value: webSearchModel,
        });
      }
      const agents = raw['agents'] as Record<string, unknown> | undefined;
      const builtin = agents?.['builtin'] as
        | Record<string, unknown>
        | undefined;
      const exploreModel = renameSelector(builtin?.['exploreModel']);
      if (exploreModel !== undefined) {
        writes.push({
          scope: refScope,
          key: 'agents.builtin.exploreModel',
          value: exploreModel,
        });
      }
      const maxParallel = renameRecordKey(agents?.['maxParallelAgentsByModel']);
      if (maxParallel) {
        writes.push({
          scope: refScope,
          key: 'agents.maxParallelAgentsByModel',
          value: maxParallel,
        });
      }
      const pricing = renameRecordKey(raw['modelPricing']);
      if (pricing) {
        writes.push({ scope: refScope, key: 'modelPricing', value: pricing });
      }
      const experimental = raw['experimental'] as
        | Record<string, unknown>
        | undefined;
      const liveVoice = experimental?.['liveVoice'] as
        | Record<string, unknown>
        | undefined;
      const liveVoiceModel = renameSelector(liveVoice?.['model']);
      if (liveVoiceModel !== undefined) {
        writes.push({
          scope: refScope,
          key: 'experimental.liveVoice.model',
          value: liveVoiceModel,
        });
      }
    }
  }

  return {
    ok: true,
    scope: scope === SettingScope.Workspace ? 'workspace' : 'user',
    settingScope: scope,
    nextKey,
    writes,
  };
}
