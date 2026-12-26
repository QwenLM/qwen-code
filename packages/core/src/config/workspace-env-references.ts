/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { isInternalSecretEnvVar } from '../utils/sanitize-child-env.js';
import {
  envReferencePattern,
  HOOK_ORIGINAL_VALUES,
} from '../utils/envVarResolver.js';
import { isCommandHookArgs } from '../utils/exec-hook-config.js';

type Scope =
  | 'value'
  | 'settings'
  | 'hooks'
  | 'resolvedHooks'
  | 'execOriginals'
  | 'execText';

// Only the top-level hooks block uses exec escaping. In merged settings,
// scan the resolver's original spelling instead of interpreting a literal
// dollar in the expanded copy as a new variable.
export function* envReferences(
  value: unknown,
  scope: Scope = 'value',
  seen = new WeakSet<object>(),
): Generator<{ name: string; braced: boolean }> {
  if (typeof value === 'string') {
    if (!value.includes('$')) return;
    for (const [, bare, braced] of value.matchAll(
      envReferencePattern(scope === 'execText'),
    )) {
      if (bare || braced) {
        yield { name: bare ?? braced, braced: braced !== undefined };
      }
    }
    return;
  }
  if (!value || typeof value !== 'object' || seen.has(value)) return;
  seen.add(value);
  const record = value as Record<string, unknown>;
  const exec =
    scope === 'execOriginals' ||
    ((scope === 'hooks' || scope === 'resolvedHooks') &&
      record['type'] === 'command' &&
      isCommandHookArgs(record['args']));
  for (const [key, child] of Object.entries(record)) {
    if (scope === 'settings') {
      yield* envReferences(child, key === 'hooks' ? 'hooks' : 'value', seen);
    } else if (exec && (key === 'command' || key === 'args')) {
      const raw =
        scope === 'resolvedHooks' ? record[key + 'ForDisplay'] : undefined;
      yield* envReferences(raw ?? child, 'execText', seen);
    } else if (
      exec &&
      scope === 'resolvedHooks' &&
      key === HOOK_ORIGINAL_VALUES
    ) {
      yield* envReferences(child, 'execOriginals', seen);
    } else if (
      exec &&
      scope === 'resolvedHooks' &&
      (key === 'commandForDisplay' || key === 'argsForDisplay')
    ) {
      // Already examined with the command or arguments above.
      continue;
    } else {
      yield* envReferences(
        child,
        scope === 'execOriginals' ? 'value' : scope,
        seen,
      );
    }
  }
  seen.delete(value);
}

export function containsEnvReference(
  value: unknown,
  bracedPlaceholders?: ReadonlySet<string>,
  scope: Scope = 'value',
): boolean {
  for (const { name, braced } of envReferences(value, scope)) {
    if (braced && bracedPlaceholders?.has(name)) continue;
    const upper = name.toUpperCase();
    if (
      upper !== 'SESSION_ID' &&
      upper !== 'QWEN_CODE_SESSION_ID' &&
      !isInternalSecretEnvVar(upper)
    ) {
      return true;
    }
  }
  return false;
}
