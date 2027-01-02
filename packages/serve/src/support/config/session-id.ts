/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  CALLER_SUPPLIED_SESSION_ID_REGEX,
  normalizeSessionIdForLookup,
} from '@qwen-code/qwen-code-core/utils/session-id.js';

export { normalizeSessionIdForLookup };

const INTERNAL_SESSION_ID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}(-agent-[a-zA-Z0-9_.-]+)?$/i;

export type CallerSuppliedSessionIdParseResult =
  | { kind: 'absent' }
  | { kind: 'invalid' }
  | { kind: 'valid'; sessionId: string };

export function isValidSessionId(value: string): boolean {
  return INTERNAL_SESSION_ID_REGEX.test(value);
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
