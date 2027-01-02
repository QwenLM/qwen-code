/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { RPC } from './json-rpc.js';

export function sessionNotFoundErrorData(err: unknown) {
  const { code, sessionId } = err as { code?: unknown; sessionId?: unknown };
  return {
    errorKind:
      code === 'session_closing' ? 'session_closing' : 'session_not_found',
    httpStatus: 404,
    ...(typeof sessionId === 'string' ? { sessionId } : {}),
  };
}

export function clientIdRequiredRpcError(
  err: unknown,
):
  | { code: number; message: string; data: Record<string, unknown> }
  | undefined {
  if (typeof err !== 'object' || err === null) return undefined;
  const { message, data } = err as { message?: unknown; data?: unknown };
  if (
    typeof message !== 'string' ||
    typeof data !== 'object' ||
    data === null ||
    (data as { errorKind?: unknown }).errorKind !== 'client_id_required'
  ) {
    return undefined;
  }
  return {
    code: RPC.INVALID_PARAMS,
    message,
    data: { errorKind: 'client_id_required', httpStatus: 403 },
  };
}
