/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  BRAND_FIXED_ENV_PREFIX,
  DEFAULT_BACKGROUND_WIND_DOWN_POLICY,
  type BackgroundWindDownPolicy,
} from '@qwen-code/core';

const PRINT_BG_WAIT_CEILING_ENV = `${BRAND_FIXED_ENV_PREFIX.replace(/_$/, '')}CLI_PRINT_BG_WAIT_CEILING_MS`;

/**
 * Print uses waitCeilingMs per running agent or main-session background shell execution (default 600s, 0 for unlimited).
 * The default 10s bound applies during retirement. An explicit wait override
 * supplies only waitCeilingMs, so retirement has no separate hard bound.
 */
export function readPrintBackgroundWindDownPolicy(
  env: NodeJS.ProcessEnv = process.env,
): BackgroundWindDownPolicy {
  const raw = env[PRINT_BG_WAIT_CEILING_ENV];
  if (
    raw === undefined ||
    !/^\d+$/.test(raw) ||
    !Number.isSafeInteger(Number(raw))
  ) {
    return DEFAULT_BACKGROUND_WIND_DOWN_POLICY;
  }
  return { waitCeilingMs: Number(raw) };
}
