/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { RequestError } from '@agentclientprotocol/sdk';

const SESSION_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** The daemon looks sessions up by the lower-case spelling of a UUID. */
export function normalizeSessionId(value: string): string {
  return SESSION_ID.test(value) ? value.toLowerCase() : value;
}

/** The id the caller asked for, or undefined when it left the choice to us. */
export function parseRequestedSessionId(
  value: unknown,
  metaKey: string,
): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string' || !SESSION_ID.test(value)) {
    throw new RequestError(
      -32602,
      `\`_meta["${metaKey}"]\` must be an RFC UUID v1-v5`,
      { errorKind: 'invalid_session_id', httpStatus: 400 },
    );
  }
  return value.toLowerCase();
}

export function sessionIdConflict(
  sessionId: string,
  reason: string,
): RequestError {
  return new RequestError(-32602, `Session ${sessionId} ${reason}.`, {
    errorKind: 'session_id_conflict',
    sessionId,
  });
}
