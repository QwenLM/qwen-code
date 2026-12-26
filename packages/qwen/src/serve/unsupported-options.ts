/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { FALLBACK_INSTALL } from '../legacy-argv.js';

/** Why `qwen serve` cannot start with these options, if it cannot. */
export function describeUnsupportedServeOption(options: {
  experimentalLsp?: boolean;
  restoreAskUserQuestion?: boolean;
  openaiLoggingDir?: string | string[];
  experimentalPairedEngines?: boolean;
  channel?: unknown;
  standbyOnly?: boolean;
  standbyPoolSize?: number;
  standbyReplenish?: unknown;
}): string | undefined {
  const flag = options.experimentalLsp
    ? '--experimental-lsp'
    : options.restoreAskUserQuestion
      ? '--restore-ask-user-question'
      : options.openaiLoggingDir?.length
        ? '--openai-logging-dir'
        : options.experimentalPairedEngines
          ? '--experimental-paired-engines'
          : options.channel !== undefined
            ? '--channel'
            : options.standbyOnly
              ? '--standby-only'
              : options.standbyPoolSize !== undefined
                ? '--standby-pool-size'
                : options.standbyReplenish !== undefined
                  ? '--standby-replenish'
                  : undefined;
  return flag
    ? `qwen serve: ${flag} is not supported in this version yet. To keep using it, install the 0.x release: ${FALLBACK_INSTALL}`
    : undefined;
}
