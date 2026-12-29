/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '../config/config.js';
import type { ChatChannelSnapshot } from './llm-chat-channel.js';
import type {
  ContentGenerator,
  ContentGeneratorConfig,
} from './contentGenerator.js';

export interface BoundContentGeneratorRoute {
  contentGenerator: ContentGenerator;
  contentGeneratorConfig?: ContentGeneratorConfig;
}

export interface RequestOverrides {
  contentGenerator?: ContentGenerator;
  contentGeneratorConfig?: ContentGeneratorConfig;
  retryAuthType?: string;
  retryErrorCodes?: readonly number[];
  allowPersistentRetry?: boolean;
  channelSnapshot?: ChatChannelSnapshot;
}

export interface ExactRouteSpec {
  contentGenerator: ContentGenerator;
  contentGeneratorConfig: ContentGeneratorConfig;
  retryAuthType?: string;
  retryErrorCodes?: readonly number[];
}

/**
 * Snapshot the active `(contentGenerator, contentGeneratorConfig)` pair so an
 * in-flight turn or retry cannot combine its captured model ID with a newly
 * swapped generator if `switchModel` / `refreshAuth` fires mid-turn.
 */
export function snapshotBoundRoute(
  config: Config,
): BoundContentGeneratorRoute | undefined {
  const contentGenerator = config.getContentGenerator?.({
    allowUninitialized: true,
  });
  if (!contentGenerator) {
    return undefined;
  }
  const contentGeneratorConfig = config.getContentGeneratorConfig?.();
  return {
    contentGenerator,
    contentGeneratorConfig: contentGeneratorConfig
      ? { ...contentGeneratorConfig }
      : undefined,
  };
}

export function buildRequestOverrides(
  exactRoute: ExactRouteSpec | undefined,
  boundRoute: BoundContentGeneratorRoute | undefined,
  allowPreparedPersistentRetry: boolean,
  channelSnapshot?: ChatChannelSnapshot,
): RequestOverrides | undefined {
  if (exactRoute) {
    return {
      contentGenerator: exactRoute.contentGenerator,
      contentGeneratorConfig: exactRoute.contentGeneratorConfig,
      retryAuthType: exactRoute.retryAuthType,
      retryErrorCodes: exactRoute.retryErrorCodes,
      allowPersistentRetry: allowPreparedPersistentRetry,
      ...(channelSnapshot ? { channelSnapshot } : {}),
    };
  }
  if (boundRoute) {
    return {
      contentGenerator: boundRoute.contentGenerator,
      contentGeneratorConfig: boundRoute.contentGeneratorConfig,
      retryAuthType: boundRoute.contentGeneratorConfig?.authType,
      retryErrorCodes: boundRoute.contentGeneratorConfig?.retryErrorCodes,
      allowPersistentRetry: true,
      ...(channelSnapshot ? { channelSnapshot } : {}),
    };
  }
  if (channelSnapshot) {
    return { allowPersistentRetry: true, channelSnapshot };
  }
  return undefined;
}
