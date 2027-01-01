/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { BRAND_FIXED_ENV_PREFIX } from '../../config/brand.js';
import { getConfigValue } from '../index.js';
import { parseBoolean, parseObjectGateValue } from './gateParseUtils.js';

export const GLOB_GREP_FEATURE_GATE = 'glob_grep';
export const GLOB_GREP_FEATURE_ENV = `${BRAND_FIXED_ENV_PREFIX}ENABLE_GLOB_GREP`;

/** Read the current snapshot on each schema build, including after a rollout ends. */
export function isGlobGrepEnabled(): boolean {
  const override = parseBoolean(process.env[GLOB_GREP_FEATURE_ENV]);
  if (override !== undefined) return override;

  try {
    const value = getConfigValue(GLOB_GREP_FEATURE_GATE);
    return (
      parseBoolean(value) ??
      parseBoolean(parseObjectGateValue(value)?.['enabled']) ??
      true
    );
  } catch {
    return true;
  }
}
