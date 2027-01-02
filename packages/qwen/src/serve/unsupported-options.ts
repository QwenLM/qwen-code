/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { FALLBACK_INSTALL } from '../legacy-argv.js';
import { isSingleFile } from './serve-host.js';

const NOT_IN_SINGLE_FILE =
  'is not supported in the single-file executable; it needs Node.js.';

/**
 * Why this worker cannot run, if it cannot. The Managed ones start further
 * JavaScript files, which the single-file executable has no interpreter for.
 */
export function describeUnsupportedRole(name: string): string | undefined {
  return isSingleFile() && name.startsWith('managed-runtime-')
    ? `qwen ${name} ${NOT_IN_SINGLE_FILE}`
    : undefined;
}

/** Why `qwen serve` cannot start with these options, if it cannot. */
export function describeUnsupportedServeOption(options: {
  experimentalLsp?: boolean;
  restoreAskUserQuestion?: boolean;
  openaiLoggingDir?: string | string[];
  experimentalPairedEngines?: boolean;
  channel?: unknown;
  profile?: string;
  standbyOnly?: boolean;
  standbyPoolSize?: number;
  standbyReplenish?: unknown;
}): string | undefined {
  if (options.profile === 'hosted-harness' && isSingleFile()) {
    return `qwen serve: --profile hosted-harness ${NOT_IN_SINGLE_FILE}`;
  }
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
