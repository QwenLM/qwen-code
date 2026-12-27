/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import * as acp from '@agentclientprotocol/sdk';
import { z } from 'zod/v4';

type Fields = Record<string, unknown>;

function isRecord(value: unknown): value is Fields {
  if (value === null || typeof value !== 'object') return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function mergeQuota(meta: unknown, quota: Fields): Fields | undefined {
  if (meta !== undefined && !isRecord(meta)) return undefined;
  const previous = meta?.['quota'];
  if (previous !== undefined && !isRecord(previous)) return undefined;
  return { ...meta, quota: { ...previous, ...quota } };
}

export function addQuotaToPromptResponse(
  response: acp.PromptResponse,
  quota: Fields,
): acp.PromptResponse {
  const meta = mergeQuota(response._meta, quota);
  return meta ? { ...response, _meta: meta } : response;
}

// Match the ACP SDK's request-handler error conversion before extending data.
function asRequestError(error: unknown): acp.RequestError {
  if (error instanceof acp.RequestError) return error;
  if (error instanceof z.ZodError) {
    return acp.RequestError.invalidParams(error.format());
  }
  const details =
    typeof error === 'object' &&
    error !== null &&
    'message' in error &&
    typeof error.message === 'string'
      ? error.message
      : undefined;
  try {
    return acp.RequestError.internalError(details ? JSON.parse(details) : {});
  } catch {
    return acp.RequestError.internalError({ details });
  }
}

export function addQuotaToPromptError(error: unknown, quota: Fields): unknown {
  const { code, message, data } = asRequestError(error);
  if (data === undefined || isRecord(data)) {
    const meta = mergeQuota(data?.['_meta'], quota);
    if (meta) {
      return new acp.RequestError(code, message, { ...data, _meta: meta });
    }
  }
  return error;
}
