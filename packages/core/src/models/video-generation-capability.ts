/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { parseVisionModelSetting } from '../config/config-constants.js';
import { normalizeImageGenerationBaseUrl } from '../services/image-generation-service.js';
import { QWEN_SUBSCRIPTION_BASE_URL } from '../qwen/oauth-config.js';
import { readCachedSubscriptionCatalog } from '../qwen/subscription-models.js';
import {
  SUBSCRIPTION_VIDEO_BASE_URL,
  VIDEO_CREATE_PATH,
} from '../qwen/subscription-request.js';
import { QwenSubscriptionSession } from '../qwen/subscription-session.js';
import { AuthType } from '../utils/auth-type.js';
import { resolveModelId } from '../utils/modelId.js';
import { tryResolveModelProtocol } from './modelRegistry.js';
import type {
  ModelConfig,
  ModelProvidersConfig,
  ProviderProtocolConfig,
} from './types.js';

export type VideoGenerationConfig = {
  model: string;
  baseUrl: string;
} & (
  | {
      apiKeyEnv: string;
      subscriptionIdentity?: never;
      inputModalities?: never;
      videoProtocol: NonNullable<ModelConfig['videoProtocol']>;
    }
  | {
      apiKeyEnv?: never;
      subscriptionIdentity: string;
      inputModalities?: readonly string[];
      videoProtocol: 'dashscope-video';
    }
);

function subscriptionVideos() {
  // A persisted selector or input modality alone cannot grant access.
  const catalog = readCachedSubscriptionCatalog();
  if (
    !catalog?.scenes?.video?.length ||
    new QwenSubscriptionSession().getIdentity() !== catalog.revision
  )
    return [];
  return catalog.scenes.video.map((model) => ({
    authType: AuthType.QWEN_SUBSCRIPTION,
    id: model.id,
    label: model.display_name || model.id,
    baseUrl: QWEN_SUBSCRIPTION_BASE_URL,
    videoProtocol: 'dashscope-video' as const,
    subscriptionScenes: ['video' as const],
    inputModalities: model.input_modalities,
    subscriptionIdentity: catalog.revision,
  }));
}

export function isVideoModelConfiguration(
  model: ModelConfig,
  authType: string,
): model is ModelConfig &
  Required<Pick<ModelConfig, 'envKey' | 'baseUrl' | 'videoProtocol'>> {
  return (
    model.videoOnly === true &&
    typeof model.id === 'string' &&
    model.id.length > 0 &&
    !/\p{Cc}/u.test(model.id) &&
    !model.fastOnly &&
    !model.imageOnly &&
    !model.realtimeOnly &&
    !model.visionOnly &&
    !model.voiceOnly &&
    authType !== AuthType.QWEN_SUBSCRIPTION &&
    authType !== AuthType.QWEN_OAUTH &&
    (model.videoProtocol === 'dashscope-video' ||
      model.videoProtocol === 'openai-videos') &&
    typeof model.envKey === 'string' &&
    /^[A-Za-z_][A-Za-z0-9_]*$/.test(model.envKey) &&
    typeof model.baseUrl === 'string' &&
    /^https:\/\//i.test(model.baseUrl) &&
    !/[\p{Cc}\s"<>\x60|\\?#@]/u.test(model.baseUrl) &&
    Boolean(normalizeImageGenerationBaseUrl(model.baseUrl))
  );
}

function videoRoutes(
  providers: ModelProvidersConfig | undefined,
  providerProtocol?: ProviderProtocolConfig,
  selectedAuth?: string,
) {
  const subscription =
    !selectedAuth || selectedAuth === AuthType.QWEN_SUBSCRIPTION
      ? subscriptionVideos()
      : [];
  if (selectedAuth === AuthType.QWEN_SUBSCRIPTION) return subscription;
  const custom = [];
  for (const [provider, models] of Object.entries(providers ?? {})) {
    if (!Array.isArray(models)) continue;
    for (const entry of models) {
      if (!entry?.videoOnly) continue;
      const authType = tryResolveModelProtocol(
        provider,
        entry,
        providerProtocol,
      );
      if (
        !authType ||
        (selectedAuth && authType !== selectedAuth) ||
        !isVideoModelConfiguration(entry, authType)
      )
        continue;
      custom.push({
        authType,
        id: entry.id,
        label: entry.name || entry.id,
        baseUrl: entry.baseUrl,
        description: entry.description,
        envKey: entry.envKey,
        videoProtocol: entry.videoProtocol,
      });
    }
  }
  return [...subscription, ...custom];
}

export function listVideoGenerationModels(
  providers?: ModelProvidersConfig,
  providerProtocol?: ProviderProtocolConfig,
) {
  const routes = videoRoutes(providers, providerProtocol);
  const unique = new Map<string, (typeof routes)[number] | undefined>();
  for (const route of routes) {
    const key = JSON.stringify([route.authType, route.id, route.baseUrl]);
    unique.set(key, unique.has(key) ? undefined : route);
  }
  return [...unique.values()].filter((route) => route !== undefined);
}

export function findVideoGenerationModel(
  providers: ModelProvidersConfig | undefined,
  setting: string | undefined,
  providerProtocol?: ProviderProtocolConfig,
) {
  if (typeof setting !== 'string' || setting.endsWith('\0')) return undefined;
  const parsed = parseVisionModelSetting(setting);
  if (!parsed) return undefined;
  let selector;
  try {
    selector = resolveModelId(parsed.selector);
  } catch {
    return undefined;
  }
  if (!selector) return undefined;
  const routes = videoRoutes(
    providers,
    providerProtocol,
    selector.authType,
  ).filter(
    (entry) =>
      entry.id === selector.modelId &&
      (parsed.baseUrl === undefined || parsed.baseUrl === entry.baseUrl),
  );
  if (routes.length !== 1) return undefined;
  return routes[0];
}

export function resolveVideoGenerationModel(
  providers: ModelProvidersConfig | undefined,
  setting: string | undefined,
  providerProtocol?: ProviderProtocolConfig,
): VideoGenerationConfig | undefined {
  const route = findVideoGenerationModel(providers, setting, providerProtocol);
  if (!route) return undefined;
  if ('subscriptionIdentity' in route)
    return {
      model: route.id,
      baseUrl: SUBSCRIPTION_VIDEO_BASE_URL,
      videoProtocol: route.videoProtocol,
      subscriptionIdentity: route.subscriptionIdentity,
      inputModalities: route.inputModalities,
    };
  let baseUrl = normalizeImageGenerationBaseUrl(route.baseUrl)!;
  if (
    route.videoProtocol === 'dashscope-video' &&
    baseUrl.endsWith('/' + VIDEO_CREATE_PATH)
  ) {
    baseUrl = baseUrl.slice(0, -(VIDEO_CREATE_PATH.length + 1));
  }
  return {
    model: route.id,
    baseUrl,
    apiKeyEnv: route.envKey,
    videoProtocol: route.videoProtocol,
  };
}
