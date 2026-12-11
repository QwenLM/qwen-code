/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

const INTERNAL_SESSION_ID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}(-agent-[a-zA-Z0-9_.-]+)?$/i;

// Caller IDs stay a strict subset of internal IDs so every accepted value is
// also reachable through CLI resume validation and cannot claim Arena suffixes.
const CALLER_SUPPLIED_SESSION_ID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export type CallerSuppliedSessionIdParseResult =
  | { kind: 'absent' }
  | { kind: 'invalid' }
  | { kind: 'valid'; sessionId: string };

export function isValidSessionId(value: string): boolean {
  return INTERNAL_SESSION_ID_REGEX.test(value);
}

// Fixed non-UUID session-id contexts whose debug logs land in the same sweep
// directory. Each is one fixed-name file appended across every run with no
// rotation, so it would grow unbounded in exactly the directory the debug-log
// sweep keeps bounded. Sweep them by name; the mtime cutoff already protects a
// file still being appended to. This set is the single place these stems are
// spelled — producers are:
//   - 'transcript-replay'          acpAgent.ts replay fallback
//   - 'workspace-mcp-discovery'    acpAgent.ts sessionIdContext.run(...)
//   - 'daemon-transcript-replay'   history-replay-page.ts new Config({sessionId})
//   - 'mcp-reconnect'              commands/mcp/reconnect.ts new Config({sessionId})
// Any new fixed non-UUID session context must be added here or its log leaks.
export const PSEUDO_DEBUG_SESSION_STEMS: ReadonlySet<string> = new Set([
  'transcript-replay',
  'workspace-mcp-discovery',
  'daemon-transcript-replay',
  'mcp-reconnect',
]);

// The debug-log sweep predicate shared by the interactive housekeeping
// scheduler and the daemon housekeeping controller, so both reclaim the same
// set of session debug logs.
export function isDebugLogSessionStem(value: string): boolean {
  return isValidSessionId(value) || PSEUDO_DEBUG_SESSION_STEMS.has(value);
}

/**
 * Canonicalize caller-visible UUIDs without changing internal or legacy IDs.
 * Internal Arena agent IDs and legacy IDs preserve their existing spelling.
 */
export function normalizeSessionIdForLookup(value: string): string {
  return CALLER_SUPPLIED_SESSION_ID_REGEX.test(value)
    ? value.toLowerCase()
    : value;
}

export function parseCallerSuppliedSessionId(
  value: unknown,
): CallerSuppliedSessionIdParseResult {
  if (value === undefined || value === null) return { kind: 'absent' };
  if (
    typeof value !== 'string' ||
    !CALLER_SUPPLIED_SESSION_ID_REGEX.test(value)
  ) {
    return { kind: 'invalid' };
  }
  return { kind: 'valid', sessionId: normalizeSessionIdForLookup(value) };
}
