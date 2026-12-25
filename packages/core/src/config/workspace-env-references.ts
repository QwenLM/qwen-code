/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { isInternalSecretEnvVar } from '../utils/sanitize-child-env.js';

// Match resolveEnvVarsInString even for names that are not shell identifiers.
const ENV_REFERENCE = /\$(?:(\w+)|\{([^}]+)\})/g;

export function containsEnvReference(
  value: unknown,
  bracedPlaceholders?: ReadonlySet<string>,
): boolean {
  if (typeof value === 'string') {
    if (!value.includes('$')) return false;
    for (const [, bare, braced] of value.matchAll(ENV_REFERENCE)) {
      if (braced !== undefined && bracedPlaceholders?.has(braced)) continue;
      const name = (bare ?? braced).toUpperCase();
      if (
        name !== 'SESSION_ID' &&
        name !== 'QWEN_CODE_SESSION_ID' &&
        !isInternalSecretEnvVar(name)
      ) {
        return true;
      }
    }
  } else if (value && typeof value === 'object') {
    return Object.values(value).some((child: unknown) =>
      containsEnvReference(child, bracedPlaceholders),
    );
  }
  return false;
}
