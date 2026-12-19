/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { AuthType } from '../../utils/auth-type.js';
import type { ContentGeneratorConfig } from '../contentGenerator.js';

const FIVE_MINUTES_MS = 5 * 60_000;
const ONE_HOUR_MS = 60 * 60_000;

/**
 * The cache lifetime a request asks for, where the setting maps to it
 * directly: Anthropic `cache_control`, whose trailing-message anchor covers
 * the conversation (`ttl: '1h'`, or the 5-minute default). Other providers
 * return undefined: their lifetime depends on the model or is not requested.
 */
export function requestedCacheLifetimeMs(
  config: Pick<
    ContentGeneratorConfig,
    | 'authType'
    | 'enableCacheControl'
    | 'cacheRetention'
    | 'cacheRetentionByBlock'
  >,
): number | undefined {
  if (
    config.authType !== AuthType.USE_ANTHROPIC ||
    config.enableCacheControl === false
  )
    return undefined;
  const retention =
    config.cacheRetentionByBlock?.['user.last'] ?? config.cacheRetention;
  return retention === '1h' ? ONE_HOUR_MS : FIVE_MINUTES_MS;
}
