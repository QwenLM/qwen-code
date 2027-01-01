/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export function sessionNotFoundErrorData(err: unknown) {
  const { code, sessionId } = err as { code?: unknown; sessionId?: unknown };
  return {
    errorKind:
      code === 'session_closing' ? 'session_closing' : 'session_not_found',
    httpStatus: 404,
    ...(typeof sessionId === 'string' ? { sessionId } : {}),
  };
}
