/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { BRAND_FIXED_ENV_PREFIX } from '../../config/brand.js';
import { runLogger } from '../../utils/runLogger.js';
import {
  ensureConfigReadyForRequest,
  getConfigService,
  getConfigValue,
  subscribeConfigValue,
} from '../index.js';
import { parseBoolean, parseObjectGateValue } from './gateParseUtils.js';

/**
 * QCS namespace: `qodercli-feature-gates`, key: `context_usage_v2`.
 * Accepts `{ "enabled": true/false }` (object or JSON string) and plain
 * booleans (`true`/`false`, `'1'`/`'0'`). Explicit `CONTEXT_USAGE_V2_ENV`
 * overrides QCS; missing or invalid values default to disabled (`false`).
 */
export const CONTEXT_USAGE_V2_GATE = 'context_usage_v2';
export const CONTEXT_USAGE_V2_ENV = `${BRAND_FIXED_ENV_PREFIX}ENABLE_CONTEXT_USAGE_V2`;

function parseGateValue(value: unknown): boolean | undefined {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const bool = parseBoolean(value);
    if (bool !== undefined) return bool;
  }
  const enabled = parseObjectGateValue(value)?.['enabled'];
  return typeof enabled === 'boolean' ? enabled : undefined;
}

export function isContextUsageV2Enabled(): boolean {
  const override = parseBoolean(process.env[CONTEXT_USAGE_V2_ENV]);
  if (override !== undefined) return override;
  return parseGateValue(getConfigValue(CONTEXT_USAGE_V2_GATE)) === true;
}

/**
 * Awaits the installed ConfigService's initial snapshot before reading the
 * remote gate so cold `/context` and `get_context_usage_v2` calls see QCS.
 */
export async function resolveContextUsageV2Enabled(
  signal?: AbortSignal,
): Promise<boolean> {
  const override = parseBoolean(process.env[CONTEXT_USAGE_V2_ENV]);
  if (override !== undefined) return override;
  if (getConfigService() !== undefined) {
    try {
      await ensureConfigReadyForRequest({ signal });
    } catch (error) {
      signal?.throwIfAborted();
      runLogger.warn(
        '[config-service] context_usage_v2 configuration unavailable',
        error,
      );
    }
  }
  return parseGateValue(getConfigValue(CONTEXT_USAGE_V2_GATE)) === true;
}

export function registerContextUsageV2Feature(): void {
  subscribeConfigValue(CONTEXT_USAGE_V2_GATE, (value) => {
    if (value === undefined) return;
    const enabled = parseGateValue(value);
    if (enabled === undefined) {
      runLogger.warn(
        '[config-service] Ignoring invalid context_usage_v2 feature gate value',
      );
      return;
    }
    runLogger.log(
      '[config-service] context_usage_v2 feature gate value received',
      { enabled },
    );
  });
}
