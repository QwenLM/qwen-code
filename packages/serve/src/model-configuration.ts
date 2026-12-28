/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { QwenSubscriptionSession } from '@qwen-code/qwen-code-core/qwen/subscription-session.js';
import { SubscriptionOAuthError } from '@qwen-code/qwen-code-core/qwen/subscription-oauth-client.js';
import { SUBSCRIPTION_SIGN_IN_REQUIRED_MESSAGE } from '@qwen-code/qwen-code-core/qwen/subscription-errors.js';
import { AuthType } from '@qwen-code/qwen-code-core/utils/auth-type.js';
import { DEFAULT_OPENAI_BASE_URL } from '@qwen-code/qwen-code-core/core/openaiContentGenerator/constants.js';
import { modelChannelKey } from '@qwen-code/qwen-code-core/telemetry/model-channel.js';
import {
  ModelRegistry,
  tryResolveModelProtocol,
} from '@qwen-code/qwen-code-core/models/modelRegistry.js';
import { QWEN_SUBSCRIPTION_BASE_URL } from '@qwen-code/qwen-code-core/qwen/oauth-config.js';
import {
  readCachedSubscriptionCatalog,
  SUBSCRIPTION_MODELS_UNAVAILABLE,
} from '@qwen-code/qwen-code-core/qwen/subscription-models.js';
import {
  buildSubscriptionModelProviders,
  getSubscriptionModelConfig,
} from './support/config/subscription-model-persistence.js';
import {
  isVideoModelConfiguration,
  listVideoGenerationModels,
} from '@qwen-code/qwen-code-core/models/video-generation-capability.js';
import { isImageGenerationCapable } from '@qwen-code/qwen-code-core/models/image-generation-capability.js';
import type { ProviderModelConfig } from '@qwen-code/qwen-code-core';
import {
  LoadedSettings,
  SettingScope,
} from '@qwen-code/settings/config/settings.js';
import { getWritableScopes } from '@qwen-code/settings/config/modelProvidersScope.js';
import {
  getModelConfigurationPurpose,
  publicProviderBaseUrl,
} from './support/utils/acpModelUtils.js';

export function modelKey(
  scope: SettingScope,
  provider: string,
  model: ProviderModelConfig,
  authType: string,
) {
  return createHash('sha256')
    .update(
      JSON.stringify([
        scope,
        provider,
        model.id,
        model.baseUrl ?? '',
        authType,
      ]),
    )
    .digest('hex');
}

export function resolveModelWireApi(
  model: ProviderModelConfig,
  authType: string,
): 'chat-completions' | 'responses' | undefined {
  if (
    authType !== AuthType.USE_OPENAI &&
    authType !== AuthType.USE_OPENAI_RESPONSES
  ) {
    return undefined;
  }
  if (model.wireApi === 'responses' || model.wireApi === 'chat-completions') {
    return model.wireApi;
  }
  return authType === AuthType.USE_OPENAI_RESPONSES
    ? 'responses'
    : 'chat-completions';
}

export function modelEntries(loaded: LoadedSettings, onlyScope?: SettingScope) {
  const seenProviders = new Set<string>();
  const scopes =
    onlyScope === undefined
      ? [
          SettingScope.System,
          ...getWritableScopes(loaded),
          SettingScope.SystemDefaults,
        ]
      : [onlyScope];
  // Resolve provider protocols from the effective merged map even when
  // listing a single scope's providers, so scope-local reference checks agree
  // with how the edited entry and its siblings actually route.
  const protocols = loaded.merged.providerProtocol;
  return scopes.flatMap((scope) => {
    const providers = loaded.forScope(scope).settings.modelProviders ?? {};
    return Object.entries(providers).flatMap(([provider, models]) => {
      if (seenProviders.has(provider)) return [];
      seenProviders.add(provider);
      if (!Array.isArray(models)) return [];
      return models.flatMap((model: ProviderModelConfig, index) => {
        if (
          !model ||
          typeof model !== 'object' ||
          typeof model.id !== 'string' ||
          !model.id ||
          (model.baseUrl !== undefined && typeof model.baseUrl !== 'string')
        )
          return [];
        const authType = tryResolveModelProtocol(provider, model, protocols);
        if (!authType || authType === 'qwen-oauth') return [];
        return [
          {
            scope,
            provider,
            authType,
            model,
            index,
            key: modelKey(scope, provider, model, authType),
          },
        ];
      });
    });
  });
}

export function findModelConfiguration(loaded: LoadedSettings, key: string) {
  const matches = modelEntries(loaded).filter((entry) => entry.key === key);
  return matches.length === 1 &&
    getWritableScopes(loaded).includes(matches[0]!.scope)
    ? matches[0]
    : undefined;
}

export function findModelConfigurationForDeletion(
  loaded: LoadedSettings,
  target: { authType: string; modelId: string; baseUrl?: string },
) {
  const candidates = modelEntries(loaded).filter(
    (entry) =>
      entry.authType === target.authType && entry.model.id === target.modelId,
  );
  const exact = candidates.filter(
    (entry) => (entry.model.baseUrl ?? undefined) === target.baseUrl,
  );
  const matches =
    target.baseUrl !== undefined && exact.length ? exact : candidates;
  if (matches.length === 0) return undefined;
  return matches.length === 1 &&
    getWritableScopes(loaded).includes(matches[0]!.scope)
    ? matches[0]
    : 'ambiguous';
}

export function getModelConfigurationKey(
  loaded: LoadedSettings,
  authType: string,
  modelId: string,
  baseUrl: string | undefined,
) {
  const matches = modelEntries(loaded).filter(
    (entry) =>
      entry.authType === authType &&
      entry.model.id === modelId &&
      (entry.model.baseUrl ?? '') === (baseUrl ?? ''),
  );
  return matches.length === 1 &&
    getWritableScopes(loaded).includes(matches[0]!.scope)
    ? matches[0]!.key
    : undefined;
}

export function isConversationModelConfiguration(model: ProviderModelConfig) {
  return (
    model.subscriptionChatModel !== false &&
    !model.videoOnly &&
    !model.imageOnly &&
    !model.voiceOnly &&
    !model.fastOnly &&
    !model.visionOnly &&
    !model.realtimeOnly
  );
}

export function isImageModelConfiguration(
  model: ProviderModelConfig,
  authType?: string,
) {
  if (authType === AuthType.QWEN_SUBSCRIPTION) {
    return (
      model.subscriptionScenes?.includes('image') === true &&
      isImageGenerationCapable(model) &&
      model.baseUrl === QWEN_SUBSCRIPTION_BASE_URL
    );
  }
  if (
    !isImageGenerationCapable(model) ||
    model.fastOnly ||
    model.voiceOnly ||
    model.videoOnly ||
    model.realtimeOnly ||
    !model.baseUrl ||
    typeof model.envKey !== 'string' ||
    !model.envKey.trim()
  )
    return false;
  try {
    const url = new URL(model.baseUrl);
    return (
      url.protocol === 'https:' &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash
    );
  } catch {
    return false;
  }
}

export function listModelConfigurations(loaded: LoadedSettings) {
  const entries = modelEntries(loaded);
  const routeKey = (entry: (typeof entries)[number]) =>
    JSON.stringify([entry.authType, entry.model.id, entry.model.baseUrl ?? '']);
  const counts = new Map<string, number>();
  for (const entry of entries) {
    const route = routeKey(entry);
    counts.set(route, (counts.get(route) ?? 0) + 1);
  }
  const writableScopes = getWritableScopes(loaded);
  return entries
    .filter((entry) => writableScopes.includes(entry.scope))
    .map((entry) => {
      const { scope, model, authType, key } = entry;
      const uniqueRoute = counts.get(routeKey(entry)) === 1;
      let imageModel: string | undefined;
      let advisorModel: string | undefined;
      if (uniqueRoute && isConversationModelConfiguration(model)) {
        if (!model.baseUrl) advisorModel = `${authType}:${model.id}\0`;
        else {
          try {
            const url = new URL(model.baseUrl);
            if (
              ['https:', 'http:'].includes(url.protocol) &&
              !url.username &&
              !url.password &&
              !url.search &&
              !url.hash
            )
              advisorModel = `${authType}:${model.id}\0${model.baseUrl}`;
          } catch {
            /* Invalid endpoints cannot be selected. */
          }
        }
      }
      if (uniqueRoute && isImageModelConfiguration(model, authType)) {
        imageModel =
          authType === AuthType.QWEN_SUBSCRIPTION
            ? `${authType}:${model.id}`
            : `${authType}:${model.id}\0${model.baseUrl}`;
      }
      const wireApi = resolveModelWireApi(model, authType);
      return {
        key,
        authType,
        modelId: model.id,
        name: model.name,
        baseUrl: model.baseUrl
          ? publicProviderBaseUrl(model.baseUrl)
          : undefined,
        envKey: typeof model.envKey === 'string' ? model.envKey : undefined,
        channelKey: modelChannelKey(
          authType,
          model.id,
          model.baseUrl ||
            (authType === AuthType.USE_OPENAI ? DEFAULT_OPENAI_BASE_URL : ''),
          typeof model.envKey === 'string' ? model.envKey : undefined,
        ),
        ...(wireApi ? { wireApi } : {}),
        scope:
          scope === SettingScope.Workspace
            ? ('workspace' as const)
            : ('user' as const),
        contextWindowSize:
          typeof model.generationConfig?.contextWindowSize === 'number' &&
          Number.isInteger(model.generationConfig.contextWindowSize) &&
          model.generationConfig.contextWindowSize > 0
            ? model.generationConfig.contextWindowSize
            : undefined,
        canEditContextWindow: uniqueRoute,
        purpose: model.videoOnly
          ? ('video' as const)
          : getModelConfigurationPurpose(model),
        ...(imageModel ? { imageModel } : {}),
        ...(model.videoOnly ? { videoProtocol: model.videoProtocol } : {}),
        ...(uniqueRoute && isVideoModelConfiguration(model, authType)
          ? { videoModel: authType + ':' + model.id + '\0' + model.baseUrl }
          : {}),
        ...(advisorModel ? { advisorModel } : {}),
      };
    });
}

function getSubscriptionGenerationModels(
  loaded: LoadedSettings,
  scene: 'image' | 'video',
) {
  const models = new ModelRegistry(
    loaded.merged.modelProviders,
    loaded.merged.providerProtocol,
  ).getModelsForAuthType(AuthType.QWEN_SUBSCRIPTION);
  if (scene === 'video') {
    const videos = new Set(listVideoGenerationModels().map(({ id }) => id));
    return models.filter(
      (model) =>
        videos.has(model.id) &&
        model.subscriptionScenes?.includes('video') &&
        model.baseUrl === QWEN_SUBSCRIPTION_BASE_URL,
    );
  }
  const scenes = readCachedSubscriptionCatalog()?.scenes;
  const images = new Set(scenes?.image?.map(({ id }) => id));
  return models.filter(
    (model) =>
      (!scenes || images.has(model.id)) &&
      isImageModelConfiguration(
        getSubscriptionModelConfig(model)!,
        model.authType,
      ),
  );
}

export function listImageModelConfigurations(
  loaded: LoadedSettings,
  includeSubscription = true,
) {
  const configured = listModelConfigurations(loaded).filter(
    (model) =>
      model.imageModel && model.authType !== AuthType.QWEN_SUBSCRIPTION,
  );
  if (!includeSubscription || !new QwenSubscriptionSession().isSignedIn())
    return configured;
  const subscription = getSubscriptionGenerationModels(loaded, 'image').map(
    (model) => ({
      key: `${model.authType}:${model.id}`,
      authType: model.authType,
      modelId: model.id,
      name: model.label,
      baseUrl: model.baseUrl,
      channelKey: modelChannelKey(
        model.authType,
        model.id,
        model.baseUrl,
        undefined,
      ),
      contextWindowSize: model.contextWindowSize,
      canEditContextWindow: false,
      purpose: 'image' as const,
      imageModel: `${model.authType}:${model.id}`,
    }),
  );
  return [...subscription, ...configured];
}

export function listVideoModelConfigurations(
  loaded: LoadedSettings,
  includeSubscription = true,
) {
  const configured = listModelConfigurations(loaded).filter(
    (model) =>
      model.videoModel && model.authType !== AuthType.QWEN_SUBSCRIPTION,
  );
  if (!includeSubscription) return configured;
  const subscription = listVideoGenerationModels().map((model) => ({
    key: `${model.authType}:${model.id}`,
    authType: model.authType,
    modelId: model.id,
    name: model.label,
    baseUrl: model.baseUrl,
    canEditContextWindow: false,
    channelKey: modelChannelKey(
      model.authType,
      model.id,
      model.baseUrl,
      undefined,
    ),
    purpose: 'video' as const,
    videoProtocol: model.videoProtocol,
    videoModel: `${model.authType}:${model.id}`,
  }));
  return [...subscription, ...configured];
}

export function buildGenerationModelSettingsWrites(
  loaded: LoadedSettings,
  scope: SettingScope,
  value: unknown,
  key: 'imageModel' | 'videoModel' = 'imageModel',
) {
  const writes = [{ scope, key, value }];
  if (
    typeof value !== 'string' ||
    !value.startsWith(`${AuthType.QWEN_SUBSCRIPTION}:`)
  )
    return writes;
  // User settings are process-global; the primary workspace may be unrelated
  // to the workspace whose picker initiated this write.
  if (scope === SettingScope.User)
    loaded = new LoadedSettings(
      loaded.system,
      loaded.systemDefaults,
      loaded.user,
      loaded.workspace,
      false,
      new Set(),
    );
  if (!new QwenSubscriptionSession().isSignedIn())
    throw new SubscriptionOAuthError(
      'session_changed',
      401,
      SUBSCRIPTION_SIGN_IN_REQUIRED_MESSAGE,
    );
  const model = getSubscriptionGenerationModels(
    loaded,
    key === 'videoModel' ? 'video' : 'image',
  ).find((model) => `${model.authType}:${model.id}` === value);
  if (!model) throw new Error(SUBSCRIPTION_MODELS_UNAVAILABLE);
  return [
    {
      scope,
      key: `modelProviders.${AuthType.QWEN_SUBSCRIPTION}`,
      value: buildSubscriptionModelProviders(
        loaded,
        getSubscriptionModelConfig(model)!,
        scope,
      ),
    },
    ...writes,
  ];
}
