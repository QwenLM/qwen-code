/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Response } from 'express';

const ACP_METHOD_NOT_FOUND_CODE = -32601;

function findAcpMethodNotFoundObject(
  err: unknown,
): { message?: unknown; data?: unknown } | undefined {
  let current: unknown = err;
  const seen = new Set<unknown>();
  while (current && typeof current === 'object' && !seen.has(current)) {
    seen.add(current);
    const record = current as {
      code?: unknown;
      message?: unknown;
      data?: unknown;
      cause?: unknown;
    };
    if (record.code === ACP_METHOD_NOT_FOUND_CODE) {
      return record;
    }
    if (current instanceof Error && current.constructor !== Error) {
      return undefined;
    }
    current = record.cause;
  }
  return undefined;
}

export function isAcpMethodNotFoundError(err: unknown): boolean {
  return findAcpMethodNotFoundObject(err) !== undefined;
}

export function extractAcpMethodNotFoundMethod(
  err: unknown,
): string | undefined {
  const found = findAcpMethodNotFoundObject(err);
  if (!found) return undefined;
  if (found.data && typeof found.data === 'object') {
    const method = (found.data as { method?: unknown }).method;
    if (typeof method === 'string' && method.length > 0) return method;
  }
  return undefined;
}

export function acpMethodNotFoundPayload(err: unknown): {
  error: string;
  code: 'not_implemented';
  errorKind: 'not_implemented';
  method?: string;
} {
  const method = extractAcpMethodNotFoundMethod(err);
  return {
    error: method
      ? `ACP method "${method}" is not supported by this engine.`
      : 'This operation is not supported by the current ACP engine.',
    code: 'not_implemented',
    errorKind: 'not_implemented',
    ...(method ? { method } : {}),
  };
}

export function sendAcpMethodNotFoundResponse(
  res: Response,
  err: unknown,
): boolean {
  if (!isAcpMethodNotFoundError(err)) return false;
  res.status(501).json(acpMethodNotFoundPayload(err));
  return true;
}

export async function fallbackOnAcpMethodNotFound<T>(
  run: () => Promise<T>,
  fallback: () => T | Promise<T>,
): Promise<T> {
  try {
    return await run();
  } catch (err) {
    if (isAcpMethodNotFoundError(err)) return await fallback();
    throw err;
  }
}

/**
 * Coerce an arbitrary thrown value to a useful string. Plain `String(err)`
 * yields `[object Object]` for JSON-RPC-shaped errors (`{code, message,
 * data}`) which are exactly what the ACP SDK forwards from the agent. Try
 * the `message` field first, fall back to JSON-stringify, then `String`.
 */
export function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (err && typeof err === 'object') {
    const maybe = (err as { message?: unknown }).message;
    if (typeof maybe === 'string' && maybe.length > 0) return maybe;
    try {
      return JSON.stringify(err);
    } catch {
      /* fall through */
    }
  }
  return String(err);
}
