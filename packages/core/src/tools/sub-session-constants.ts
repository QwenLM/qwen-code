/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Shared `create_sub_session` boundary rules. Core, the ACP bridge and the
 * daemon each enforce them independently — the child is a separate process,
 * so every hop is its own trust boundary.
 */

/**
 * Ceiling on delegated prompts; core and ACP independently enforce this
 * shared value at their boundaries.
 */
export const MAX_SUB_SESSION_PROMPT_CHARS = 100_000;

/** Ceiling on a delegated workspace path or ID. */
export const MAX_SUB_SESSION_WORKSPACE_CHARS = 4096;

/** Ceiling on the read-only dependency list a stacked sub-session declares. */
export const MAX_SUB_SESSION_DEPENDENCIES = 16;

/**
 * A `baseRef` is handed to `git rev-parse`, so it must be a single ref name
 * or commit SHA — never an option, a revision range, or a reflog selector.
 * `--end-of-options` at the call site stops flag parsing; this rejects the
 * syntax that would still resolve to something other than one commit.
 */
export function isValidSubSessionBaseRef(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_SUB_SESSION_WORKSPACE_CHARS &&
    !value.startsWith('-') &&
    !value.startsWith('/') &&
    !value.endsWith('.') &&
    !value.endsWith('.lock') &&
    !value.includes('..') &&
    !value.includes('@{') &&
    !value.includes('\\') &&
    // eslint-disable-next-line no-control-regex -- rejecting control characters and whitespace
    !/[\s\x00-\x1f\x7f]/.test(value)
  );
}

/**
 * Merge the declared dependencies with the resolved `baseSessionId`, dedupe,
 * and drop the session's own id so a stack never records a self-edge. Returns
 * undefined for an empty result so callers can omit the field entirely.
 * Callers reject a result longer than {@link MAX_SUB_SESSION_DEPENDENCIES}
 * rather than truncating it — a silently dropped dependency is a wrong stack.
 */
export function mergeSubSessionDependencies(
  ids: readonly string[] | undefined,
  baseSessionId?: string,
  selfSessionId?: string,
): string[] | undefined {
  const merged = [...(ids ?? []), ...(baseSessionId ? [baseSessionId] : [])];
  const unique = [...new Set(merged)].filter((id) => id !== selfSessionId);
  return unique.length > 0 ? unique : undefined;
}
