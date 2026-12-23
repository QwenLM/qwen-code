/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { QwenSubscriptionSession } from '../qwen/subscription-session.js';
import { QWEN_SUBSCRIPTION_BASE_URL } from '../qwen/oauth-config.js';
import { normalizeImageGenerationBaseUrl } from '../services/image-generation-service.js';
import { isImageGenerationCapable } from '../models/image-generation-capability.js';
import { parseVisionModelSetting } from './config-constants.js';
import { resolveModelId } from '../utils/modelId.js';
import { AuthType } from '../core/contentGenerator.js';
import type { Config, ImageGenerationConfig } from './config.js';
export function resolveImageGenerationModel(
  config: Config,
  setting: string | undefined,
): ImageGenerationConfig | undefined {
  const parsedSetting = parseVisionModelSetting(setting);
  if (!parsedSetting) return undefined;

  let selector;
  try {
    selector = resolveModelId(parsedSetting.selector);
  } catch {
    return undefined;
  }
  if (!selector) return undefined;

  if (
    selector.authType === AuthType.QWEN_SUBSCRIPTION &&
    (!parsedSetting.baseUrl ||
      parsedSetting.baseUrl === QWEN_SUBSCRIPTION_BASE_URL) &&
    !new QwenSubscriptionSession().isSignedIn()
  ) {
    return {
      model: selector.modelId,
      baseUrl: new URL('/api/v1', QWEN_SUBSCRIPTION_BASE_URL).href,
      authType: AuthType.QWEN_SUBSCRIPTION,
    };
  }

  const routeMatches = config
    .getAllConfiguredModels()
    .filter(
      (model) =>
        isImageGenerationCapable(model) &&
        !model.fastOnly &&
        !model.voiceOnly &&
        model.id === selector.modelId &&
        (!selector.authType || model.authType === selector.authType) &&
        (!parsedSetting.baseUrl || model.baseUrl === parsedSetting.baseUrl),
    );
  if (routeMatches.length !== 1) return undefined;

  const match = routeMatches[0]!;
  if (match.authType === AuthType.QWEN_SUBSCRIPTION) {
    if (!match.subscriptionScenes?.includes('image')) return undefined;
    return {
      model: match.id,
      baseUrl: new URL('/api/v1', QWEN_SUBSCRIPTION_BASE_URL).href,
      authType: AuthType.QWEN_SUBSCRIPTION,
    };
  }
  const apiKeyEnv = match.envKey?.trim();
  const configuredBaseUrl = match.registryBaseUrl?.trim();
  if (!apiKeyEnv || !configuredBaseUrl) return undefined;

  const baseUrl = normalizeImageGenerationBaseUrl(
    parsedSetting.baseUrl ?? configuredBaseUrl,
  );
  if (!baseUrl) return undefined;

  return {
    model: match.id,
    baseUrl,
    apiKeyEnv,
  };
}
