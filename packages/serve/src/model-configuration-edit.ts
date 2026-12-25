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
import { computeSessionModelPolicyChannel } from './session-model-policy.js';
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
      hasControlChar(trimmed)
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
    const oldPinnedSelector = `${oldAuthType}:${oldModelId}\0${oldBaseUrl ?? ''}`;
    const newPinnedSelector = `${nextAuthType}:${newModelId}\0${newBaseUrl ?? ''}`;
    const oldQualifiedSelector = `${oldAuthType}:${oldModelId}`;
    const newQualifiedSelector = `${nextAuthType}:${newModelId}`;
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
        patch.purpose === undefined
      ) {
        // An exact-route duplicate would make the configuration key ambiguous
        // and is rejected at entry, so this guard is defensive; it is kept for
        // symmetry with the qualified/bare sibling guards below, which are
        // reachable when a sibling shares the id at a different endpoint.
        const hasOtherOldRoute = scopeRemaining.some(
          (e) =>
            e.authType === oldAuthType &&
            e.model.id === oldModelId &&
            (e.model.baseUrl ?? '') === (oldBaseUrl ?? ''),
        );
        const hasOtherOldAuthAndId = scopeRemaining.some(
          (e) => e.authType === oldAuthType && e.model.id === oldModelId,
        );
        const hasOtherOldId = scopeRemaining.some(
          (e) => e.model.id === oldModelId,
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
          if (rawAux === oldPinnedSelector) {
            if (!hasOtherOldRoute) {
              writes.push({
                scope: prefScope,
                key: auxKey,
                value: newPinnedSelector,
              });
            }
            continue;
          }
          if (rawAux.includes('\0')) continue;
          const trimmedAux = rawAux.trim();
          if (
            (modelIdChanged || authTypeChanged) &&
            trimmedAux === oldQualifiedSelector
          ) {
            if (!hasOtherOldAuthAndId) {
              writes.push({
                scope: prefScope,
                key: auxKey,
                value: newQualifiedSelector,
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
                value: newModelId,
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
            const mapped = item === oldModelId ? newModelId : item;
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
        const stillHasOldRoute = remainingEntries.some(
          (entry) =>
            entry.scope === prefScope &&
            entry.authType === oldAuthType &&
            entry.model.id === oldModelId &&
            (entry.model.baseUrl ?? '') === (oldBaseUrl ?? ''),
        );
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
      if (!authMatches || effectiveName !== oldModelId) continue;

      const scopeRemaining = remainingForScope(selectionScope);
      const exactUrlMatch = (effectiveBaseUrl ?? '') === (oldBaseUrl ?? '');
      const unpinnedIdMatch =
        !effectiveBaseUrl &&
        Boolean(oldBaseUrl) &&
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
            entry.authType === oldAuthType &&
            entry.model.id === oldModelId &&
            (entry.model.baseUrl ?? '') === (oldBaseUrl ?? ''),
        )
      ) {
        continue;
      }

      if (
        modelIdChanged &&
        (declaresName || workspaceInheritedFromUnchangedUser)
      ) {
        writes.push({
          scope: selectionScope,
          key: 'model.name',
          value: newModelId,
        });
      }
      if (
        baseUrlChanged &&
        exactUrlMatch &&
        (declaresSelection || workspaceInheritedFromUnchangedUser)
      ) {
        writes.push({
          scope: selectionScope,
          key: 'model.baseUrl',
          value: newBaseUrl ?? '',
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
