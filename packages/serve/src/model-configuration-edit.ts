/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { getModelPreferenceKey } from '@qwen-code/qwen-code-core/models/model-preferences.js';
import { AUTH_ENV_MAPPINGS } from '@qwen-code/qwen-code-core/models/constants.js';
import {
  resolveProviderProtocol,
  tryResolveModelProtocol,
} from '@qwen-code/qwen-code-core/models/modelRegistry.js';
import { isVideoModelConfiguration } from '@qwen-code/qwen-code-core/models/video-generation-capability.js';
import type { ProviderModelConfig } from '@qwen-code/qwen-code-core';
import type { ModelWireApi } from '@qwen-code/qwen-code-core/models/types.js';
import { AuthType } from '@qwen-code/qwen-code-core/utils/auth-type.js';
import {
  isBareModelIdSelector,
  validateBareModelId,
} from '@qwen-code/qwen-code-core/utils/modelId.js';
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
import { listLiveRealtimeRoutes } from './live/provider-credentials.js';
import { resolveVendorDefaultBaseUrl } from './model-connection-probe.js';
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

/**
 * Mirrors the endpoint a modelProviders entry resolves to at runtime: its
 * declared baseUrl, otherwise an ambient CLI/env/settings auth override, and
 * finally the registry default (only openai carries one). Pickers persist this
 * effective endpoint into selectors and preference keys.
 */
function effectiveModelEndpoint(
  authType: string,
  declaredBaseUrl: string | undefined,
  loaded: Pick<LoadedSettings, 'merged'>,
  env: Readonly<Record<string, string | undefined>>,
): string | undefined {
  if (declaredBaseUrl) return declaredBaseUrl;
  const envKeys =
    AUTH_ENV_MAPPINGS[authType as keyof typeof AUTH_ENV_MAPPINGS]?.baseUrl ??
    [];
  for (const key of envKeys) {
    const value = env[key]?.trim();
    if (value) return value;
  }
  const auth = loaded.merged.security?.auth;
  const authBaseUrl = auth?.baseUrl?.trim();
  if (
    authBaseUrl &&
    (!auth?.selectedType ||
      auth.selectedType === authType ||
      (isOpenAiFamily(auth.selectedType) && isOpenAiFamily(authType)))
  ) {
    return authBaseUrl;
  }
  return modelRegistryDefaultBaseUrl(authType as AuthType) || undefined;
}

function routeEndpointCandidates(
  authType: string,
  declaredBaseUrl: string | undefined,
  loaded: Pick<LoadedSettings, 'merged'>,
  env: Readonly<Record<string, string | undefined>>,
): string[] {
  if (declaredBaseUrl) return [declaredBaseUrl];
  const effective = effectiveModelEndpoint(authType, undefined, loaded, env);
  const registryDefault =
    modelRegistryDefaultBaseUrl(authType as AuthType) || '';
  return [...new Set([effective ?? '', registryDefault])];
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
    if (validateBareModelId(value) !== undefined) {
      return {
        ok: false,
        code: 'invalid_model_id',
        error: 'Invalid model ID',
      };
    }
    patch.modelId = value.trim();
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
  return effectiveModelEndpoint(authType, explicitBaseUrl, loaded, env);
}

type SelectorMigrationResult =
  | { ok: true; selector: string }
  | { ok: false; reason: 'ambiguous' | 'private' };

function renamePromptHookModels(
  hooks: unknown,
  rename: (value: string) => SelectorMigrationResult,
): { value: unknown; changed: boolean; error?: 'ambiguous' | 'private' } {
  if (!hooks || typeof hooks !== 'object' || Array.isArray(hooks)) {
    return { value: hooks, changed: false };
  }
  let changed = false;
  let error: 'ambiguous' | 'private' | undefined;
  const nextEvents: Record<string, unknown> = {};
  for (const [eventName, groups] of Object.entries(
    hooks as Record<string, unknown>,
  )) {
    if (!Array.isArray(groups)) {
      nextEvents[eventName] = groups;
      continue;
    }
    let eventChanged = false;
    const nextGroups = groups.map((group) => {
      if (!group || typeof group !== 'object' || Array.isArray(group)) {
        return group;
      }
      const record = group as Record<string, unknown>;
      const list = record['hooks'];
      if (!Array.isArray(list)) return group;
      let listChanged = false;
      const nextList = list.map((hook) => {
        if (!hook || typeof hook !== 'object' || Array.isArray(hook)) {
          return hook;
        }
        const entry = hook as Record<string, unknown>;
        if (entry['type'] !== 'prompt' || typeof entry['model'] !== 'string') {
          return hook;
        }
        const mapped = rename(entry['model']);
        if (!mapped.ok) {
          error ??= mapped.reason;
          return hook;
        }
        if (mapped.selector === entry['model']) return hook;
        listChanged = true;
        return { ...entry, model: mapped.selector };
      });
      if (!listChanged) return group;
      eventChanged = true;
      return { ...record, hooks: nextList };
    });
    if (eventChanged) {
      changed = true;
      nextEvents[eventName] = nextGroups;
    } else {
      nextEvents[eventName] = groups;
    }
  }
  return changed
    ? { value: nextEvents, changed: true, ...(error ? { error } : {}) }
    : { value: hooks, changed: false, ...(error ? { error } : {}) };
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
  const currentPurpose = match.model.videoOnly
    ? 'video'
    : match.model.imageOnly
      ? 'image'
      : match.model.voiceOnly
        ? 'voice'
        : match.model.realtimeOnly
          ? 'realtime'
          : match.model.fastOnly
            ? 'fast'
            : match.model.visionOnly
              ? 'vision'
              : 'chat';
  const purposeChanged =
    patch.purpose !== undefined && patch.purpose !== currentPurpose;

  const isSibling = (entry: NonNullable<typeof match>) =>
    entry.scope !== scope ||
    entry.provider !== provider ||
    entry.index !== index;
  const remainingEntries = modelEntries(loaded).filter(isSibling);
  // A workspace can shadow a User provider. That provider still participates
  // in routing when the user opens a different workspace.
  const remainingUser = modelEntries(loaded, SettingScope.User).filter(
    isSibling,
  );
  const remainingForScope = (targetScope: SettingScope) =>
    targetScope === SettingScope.User ? remainingUser : remainingEntries;

  // User references must still resolve both with and without workspace overrides.
  const destinations = remainingEntries.filter(
    (entry) => entry.model.id === newModelId,
  );
  const userDestinations = destinations.concat(
    remainingUser.filter((entry) => entry.model.id === newModelId),
  );
  const destinationsForScope = (targetScope: SettingScope) =>
    targetScope === SettingScope.User ? userDestinations : destinations;
  const nextRegistryBaseUrl =
    newBaseUrl || modelRegistryDefaultBaseUrl(nextAuthType) || '';
  const hasDuplicate = destinationsForScope(scope).some(
    (entry) =>
      entry.authType === nextAuthType &&
      (entry.model.baseUrl ||
        modelRegistryDefaultBaseUrl(entry.authType) ||
        '') === nextRegistryBaseUrl,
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
  const ambiguousRoute = {
    ok: false,
    status: 409,
    code: 'ambiguous_model_route',
    error:
      'The selected model would no longer have a unique route. Choose a different model ID or set an explicit base URL.',
  } as const;
  const privateEndpoint = {
    ok: false,
    status: 409,
    code: 'workspace_endpoint_required',
    error:
      'This edit would require copying a user endpoint into workspace settings. Choose a unique model ID or update the workspace selection first.',
  } as const;
  const isSelectableSessionModel =
    !updatedResolved.imageOnly &&
    !updatedResolved.videoOnly &&
    !updatedResolved.voiceOnly &&
    !updatedResolved.visionOnly &&
    !updatedResolved.fastOnly &&
    !updatedResolved.realtimeOnly;

  if (channelChanged) {
    const oldPreferenceEndpoint = resolvePreferenceEndpoint(
      oldAuthType,
      oldBaseUrl,
      loaded,
      env,
    );
    const oldResolvedKey = getModelPreferenceKey(
      oldAuthType,
      oldModelId,
      oldPreferenceEndpoint,
    );
    // Older edits resolved undeclared endpoints through the connection-probe
    // vendor defaults; keep finding keys stored under that scheme, including
    // keys written before an ambient env/auth baseUrl override existed.
    const legacyOldEndpoint =
      oldBaseUrl || resolveVendorDefaultBaseUrl(oldAuthType);
    const legacyOldKey = getModelPreferenceKey(
      oldAuthType,
      oldModelId,
      legacyOldEndpoint,
    );
    const oldExplicitKey = getModelPreferenceKey(
      oldAuthType,
      oldModelId,
      oldBaseUrl || undefined,
    );
    const preferenceCandidates = [
      { key: oldResolvedKey, endpoint: oldPreferenceEndpoint },
      { key: legacyOldKey, endpoint: legacyOldEndpoint },
      { key: oldExplicitKey, endpoint: oldBaseUrl || undefined },
    ].filter(
      (candidate, index, list) =>
        list.findIndex((entry) => entry.key === candidate.key) === index,
    );
    const newResolvedKey = getModelPreferenceKey(
      nextAuthType,
      newModelId,
      resolvePreferenceEndpoint(nextAuthType, newBaseUrl, loaded, env),
    );
    const oldEffectiveBaseUrl =
      oldBaseUrl || modelRegistryDefaultBaseUrl(oldAuthType);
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
      if (routeChanged && canMutateScopeReferences) {
        const sharedWorkspace =
          scope === SettingScope.User && prefScope === SettingScope.Workspace;
        const targets = destinationsForScope(prefScope);
        const siblingHasNewId = targets.some(
          (e) => e.authType === nextAuthType,
        );
        const migrateSelector = (
          value: string,
          options: { advisor?: boolean; honorsPin?: boolean } = {},
        ): SelectorMigrationResult => {
          const { advisor = false, honorsPin = true } = options;
          const [selector, pin] = value.trim().split('\0');
          const bare =
            selector === oldModelId && isBareModelIdSelector(oldModelId);
          if (!bare && selector !== oldQualifiedSelector)
            return { ok: true, selector: value };
          // Daemon pickers encode an undeclared URL as an empty suffix.
          // CLI pickers can instead persist the registry's default URL.
          if (
            pin !== undefined &&
            pin !== (oldBaseUrl ?? '') &&
            pin !== oldEffectiveBaseUrl &&
            pin !== rawModel.baseUrl
          )
            return { ok: true, selector: value };
          if (
            scopeRemaining.some(
              (e) =>
                e.model.id === oldModelId &&
                (bare || e.authType === oldAuthType) &&
                (pin === undefined ||
                  (e.model.baseUrl ?? '') === pin ||
                  (!advisor &&
                    (e.model.baseUrl ||
                      modelRegistryDefaultBaseUrl(e.authType)) === pin)),
            )
          )
            return { ok: true, selector: value };
          if (pin === undefined && !modelIdChanged && !authTypeChanged)
            return { ok: true, selector: value };
          // Consumers that strip the endpoint pin resolve by protocol and id,
          // so a same-protocol sibling already holding the new id would
          // silently capture the migrated reference.
          if (!honorsPin && siblingHasNewId)
            return { ok: false, reason: 'ambiguous' };
          if (pin === undefined && !siblingHasNewId) {
            return {
              ok: true,
              selector:
                bare && targets.length === 0
                  ? newModelId
                  : newQualifiedSelector,
            };
          }
          if (sharedWorkspace && pin === undefined && newBaseUrl)
            return { ok: false, reason: 'private' };
          const suffix =
            !baseUrlChanged && pin && oldBaseUrl
              ? pin
              : sharedWorkspace && pin === ''
                ? ''
                : updatedRaw.baseUrl ||
                  (advisor || pin === ''
                    ? ''
                    : modelRegistryDefaultBaseUrl(nextAuthType));
          if (sharedWorkspace && pin === '' && newBaseUrl && siblingHasNewId)
            return { ok: false, reason: 'private' };
          if (sharedWorkspace && newBaseUrl && suffix !== pin)
            return { ok: false, reason: 'private' };
          return { ok: true, selector: `${newQualifiedSelector}\0${suffix}` };
        };

        const raw = prefFile.originalSettings;
        if (!purposeChanged || modelIdChanged) {
          for (const auxKey of [
            'videoModel',
            'imageModel',
            'voiceModel',
            'advisorModel',
            'visionModel',
            'fastModel',
            'compactionModel',
          ] as const) {
            const value = raw[auxKey];
            if (typeof value !== 'string') continue;
            const next = migrateSelector(value, {
              advisor: auxKey === 'advisorModel',
            });
            if (!next.ok)
              return next.reason === 'ambiguous'
                ? ambiguousRoute
                : privateEndpoint;
            if (next.selector !== value)
              writes.push({
                scope: prefScope,
                key: auxKey,
                value: next.selector,
              });
          }

          const rawRecord = raw as Record<string, unknown>;
          const tools = rawRecord['tools'] as
            | Record<string, unknown>
            | undefined;
          const webSearch = tools?.['webSearch'] as
            | Record<string, unknown>
            | undefined;
          if (typeof webSearch?.['model'] === 'string') {
            const next = migrateSelector(webSearch['model'], {
              honorsPin: false,
            });
            if (!next.ok)
              return next.reason === 'ambiguous'
                ? ambiguousRoute
                : privateEndpoint;
            if (next.selector !== webSearch['model'])
              writes.push({
                scope: prefScope,
                key: 'tools.webSearch.model',
                value: next.selector,
              });
          }
          const agents = rawRecord['agents'] as
            | Record<string, unknown>
            | undefined;
          const builtin = agents?.['builtin'] as
            | Record<string, unknown>
            | undefined;
          if (typeof builtin?.['exploreModel'] === 'string') {
            const next = migrateSelector(builtin['exploreModel'], {
              honorsPin: false,
            });
            if (!next.ok)
              return next.reason === 'ambiguous'
                ? ambiguousRoute
                : privateEndpoint;
            if (next.selector !== builtin['exploreModel'])
              writes.push({
                scope: prefScope,
                key: 'agents.builtin.exploreModel',
                value: next.selector,
              });
          }
          const grades = agents?.['modelGrades'];
          if (grades && typeof grades === 'object' && !Array.isArray(grades)) {
            let nextGrades: Record<string, unknown> | undefined;
            for (const [grade, gradeSelector] of Object.entries(
              grades as Record<string, unknown>,
            )) {
              if (typeof gradeSelector !== 'string') continue;
              const next = migrateSelector(gradeSelector, {
                honorsPin: false,
              });
              if (!next.ok)
                return next.reason === 'ambiguous'
                  ? ambiguousRoute
                  : privateEndpoint;
              if (next.selector !== gradeSelector) {
                nextGrades ??= { ...(grades as Record<string, unknown>) };
                nextGrades[grade] = next.selector;
              }
            }
            if (nextGrades) {
              writes.push({
                scope: prefScope,
                key: 'agents.modelGrades',
                value: nextGrades,
              });
            }
          }
          const omni = rawRecord['omni'] as Record<string, unknown> | undefined;
          const omniMemory = omni?.['memory'] as
            | Record<string, unknown>
            | undefined;
          const omniRecall = omniMemory?.['recall'] as
            | Record<string, unknown>
            | undefined;
          const omniSideQuery = omniRecall?.['sideQuery'] as
            | Record<string, unknown>
            | undefined;
          if (typeof omniSideQuery?.['model'] === 'string') {
            const next = migrateSelector(omniSideQuery['model']);
            if (!next.ok)
              return next.reason === 'ambiguous'
                ? ambiguousRoute
                : privateEndpoint;
            if (next.selector !== omniSideQuery['model'])
              writes.push({
                scope: prefScope,
                key: 'omni.memory.recall.sideQuery.model',
                value: next.selector,
              });
          }
          const hooksRewrite = renamePromptHookModels(
            rawRecord['hooks'],
            (value) => migrateSelector(value),
          );
          if (hooksRewrite.error)
            return hooksRewrite.error === 'ambiguous'
              ? ambiguousRoute
              : privateEndpoint;
          if (hooksRewrite.changed) {
            writes.push({
              scope: prefScope,
              key: 'hooks',
              value: hooksRewrite.value,
            });
          }
        }

        if (
          isSelectableSessionModel &&
          typeof raw.modelFallbacks === 'string'
        ) {
          const items = raw.modelFallbacks
            .split(',')
            .map((item) => item.trim())
            .filter(Boolean);
          const next = new Set<string>();
          let changed = false;
          for (const item of items) {
            const mapped = migrateSelector(item);
            if (!mapped.ok)
              return mapped.reason === 'ambiguous'
                ? ambiguousRoute
                : privateEndpoint;
            if (mapped.selector !== item) {
              if (mapped.selector.includes(',')) return ambiguousRoute;
              changed = true;
            }
            next.add(mapped.selector);
          }
          if (changed)
            writes.push({
              scope: prefScope,
              key: 'modelFallbacks',
              value: [...next].join(', '),
            });
        }

        const batch = prefFile.settings.batch;
        if (
          oldAuthType === AuthType.USE_OPENAI &&
          batch?.model === oldModelId &&
          (!batch.authType || batch.authType === oldAuthType) &&
          (!batch.baseUrl || batch.baseUrl === oldBaseUrl) &&
          !scopeRemaining.some(
            (e) =>
              e.authType === oldAuthType &&
              e.model.id === oldModelId &&
              (!batch.baseUrl || e.model.baseUrl === batch.baseUrl),
          )
        ) {
          if (
            nextAuthType !== AuthType.USE_OPENAI ||
            (oldBaseUrl && !newBaseUrl)
          ) {
            return {
              ok: false,
              status: 409,
              code: 'batch_route_required',
              error:
                'Select another Batch model before removing its chat-completions endpoint.',
            };
          }
          if (modelIdChanged)
            writes.push({
              scope: prefScope,
              key: 'batch.model',
              value: newModelId,
            });
          if (batch.baseUrl ? baseUrlChanged : siblingHasNewId) {
            if (!newBaseUrl) return ambiguousRoute;
            if (sharedWorkspace) return privateEndpoint;
            writes.push({
              scope: prefScope,
              key: 'batch.baseUrl',
              value: updatedRaw.baseUrl,
            });
          }
        }

        if (
          modelIdChanged &&
          prefScope === SettingScope.User &&
          match.model.realtimeOnly
        ) {
          const voice = prefFile.settings.experimental?.liveVoice?.model;
          const others = listLiveRealtimeRoutes(prefFile.settings).filter(
            (route) =>
              route.provider !== provider ||
              route.id !== oldModelId ||
              route.baseUrl !== oldBaseUrl,
          );
          // Live Voice looks up a literal ID before interpreting a provider prefix.
          if (
            (voice === oldModelId || voice === `${provider}:${oldModelId}`) &&
            !others.some((route) => route.id === voice)
          ) {
            const qualified =
              voice !== oldModelId ||
              others.some((route) => route.id === newModelId);
            const next = qualified ? `${provider}:${newModelId}` : newModelId;
            if (
              others.some(
                (route) =>
                  route.id === next ||
                  (route.provider === provider && route.id === newModelId),
              )
            )
              return ambiguousRoute;
            writes.push({
              scope: prefScope,
              key: 'experimental.liveVoice.model',
              value: next,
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
      const ownedBySibling = (endpoint: string | undefined) =>
        scopeRemaining.some(
          (entry) =>
            entry.scope === prefScope &&
            entry.authType === oldAuthType &&
            entry.model.id === oldModelId &&
            (effectiveModelEndpoint(
              entry.authType,
              entry.model.baseUrl || undefined,
              loaded,
              env,
            ) ?? '') === (endpoint ?? ''),
        );
      const sourceKeys = preferenceCandidates
        .filter(
          (candidate) =>
            candidate.key !== newResolvedKey &&
            Object.hasOwn(rawPrefs, candidate.key) &&
            !ownedBySibling(candidate.endpoint),
        )
        .map((candidate) => candidate.key);
      if (sourceKeys.length > 0 && !Object.hasOwn(rawPrefs, newResolvedKey)) {
        const nextPrefs = { ...rawPrefs };
        nextPrefs[newResolvedKey] = rawPrefs[sourceKeys[0]];
        for (const key of sourceKeys) delete nextPrefs[key];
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
    // declared baseUrl. Pickers persist either the ambient override or the
    // registry default depending on when the selection was written.
    const oldSelectionEndpoints = routeEndpointCandidates(
      oldAuthType,
      oldBaseUrl,
      loaded,
      env,
    );
    let userNameChanged = false;
    let userBaseUrl = loaded.user.settings.model?.baseUrl;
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
      if (effectiveName !== oldModelId) continue;

      const scopeRemaining = remainingForScope(selectionScope);
      const selectionEndpoint = effectiveBaseUrl ?? '';
      const exactUrlMatch = oldSelectionEndpoints.includes(selectionEndpoint);
      const unpinnedIdMatch =
        !effectiveBaseUrl &&
        !scopeRemaining.some(
          (entry) =>
            entry.model.id === oldModelId &&
            (entry.authType === oldAuthType ||
              (isOpenAiFamily(entry.authType) && isOpenAiFamily(oldAuthType))),
        );
      const siblingOwnsSelection =
        exactUrlMatch &&
        scopeRemaining.some(
          (entry) =>
            entry.model.id === oldModelId &&
            routeEndpointCandidates(
              entry.authType,
              entry.model.baseUrl,
              loaded,
              env,
            ).includes(selectionEndpoint) &&
            (entry.authType === oldAuthType ||
              // The selection prefers its selected authType: a same-route
              // OpenAI-family sibling with that auth still owns it, so renaming
              // the non-preferred sibling must not rewrite the selection.
              (selectedAuth !== undefined &&
                entry.authType === selectedAuth &&
                isOpenAiFamily(entry.authType) &&
                isOpenAiFamily(oldAuthType))),
        );
      if (
        !authMatches ||
        (!exactUrlMatch && !unpinnedIdMatch) ||
        siblingOwnsSelection
      ) {
        // The workspace selects another route while borrowing the old User ID.
        if (userNameChanged && workspacePinsEndpointInheritsName) {
          writes.push({
            scope: selectionScope,
            key: 'model.name',
            value: oldModelId,
          });
        }
        continue;
      }

      const selectionSiblings = destinationsForScope(selectionScope).filter(
        (entry) =>
          entry.authType === nextAuthType ||
          (isOpenAiFamily(entry.authType) && isOpenAiFamily(nextAuthType)),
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
        if (selectionScope === SettingScope.User) userNameChanged = true;
      }
      const needsPin =
        selectionSiblings.length > 0 && (writesName || writesBaseUrl);
      // Startup can only disambiguate declared URLs. At the same URL the
      // selected protocol takes precedence over a per-model wire override.
      if (
        needsPin &&
        (!newBaseUrl ||
          selectionSiblings.some(
            (entry) =>
              entry.model.baseUrl === newBaseUrl &&
              selectedAuth !== nextAuthType,
          ))
      )
        return ambiguousRoute;
      const inheritsUserUrl =
        selectionScope === SettingScope.Workspace &&
        scope === SettingScope.User &&
        !declaresBaseUrl;
      if (needsPin && inheritsUserUrl && userBaseUrl !== newBaseUrl)
        return privateEndpoint;
      if (
        writesBaseUrl ||
        (needsPin && !inheritsUserUrl && effectiveBaseUrl !== newBaseUrl)
      ) {
        writes.push({
          scope: selectionScope,
          key: 'model.baseUrl',
          value: updatedRaw.baseUrl ?? '',
        });
        if (selectionScope === SettingScope.User) userBaseUrl = newBaseUrl;
      }
    }
  }

  // Per-model key maps also reference the old id and would linger on a rename.
  if (modelIdChanged) {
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
      const agents = raw['agents'] as Record<string, unknown> | undefined;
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
