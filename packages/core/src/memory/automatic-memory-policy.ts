/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export const SESSION_AUTOMATIC_MEMORY_POLICIES = ['default', 'off'] as const;
export type SessionAutomaticMemoryPolicy =
  (typeof SESSION_AUTOMATIC_MEMORY_POLICIES)[number];

export type EffectiveAutomaticMemoryPolicy = 'on' | 'off';

export const SESSION_AUTOMATIC_MEMORY_META_KEY = 'automaticMemory';
export const SESSION_AUTOMATIC_MEMORY_OPT_OUT_META_KEY =
  'qwen.automaticMemoryOptOut';

export interface SessionAutomaticMemoryRecordPayload {
  policy: 'off';
}

export function isValidSessionAutomaticMemoryPolicy(
  value: unknown,
): value is SessionAutomaticMemoryPolicy {
  return value === 'default' || value === 'off';
}

export function isValidEffectiveAutomaticMemoryPolicy(
  value: unknown,
): value is EffectiveAutomaticMemoryPolicy {
  return value === 'on' || value === 'off';
}

export function isValidSessionAutomaticMemoryPayload(
  value: unknown,
): value is SessionAutomaticMemoryRecordPayload {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    (value as Record<string, unknown>)['policy'] === 'off'
  );
}

export function readSessionAutomaticMemoryPolicy(
  value: unknown,
): 'off' | undefined {
  return isValidSessionAutomaticMemoryPayload(value) ? value.policy : undefined;
}

export function buildAutomaticMemoryRecord<T extends Record<string, unknown>>(
  base: T,
  policy: 'off' = 'off',
): T & {
  type: 'system';
  subtype: 'session_automatic_memory';
  systemPayload: SessionAutomaticMemoryRecordPayload;
} {
  return {
    ...base,
    type: 'system',
    subtype: 'session_automatic_memory',
    systemPayload: { policy },
  };
}

export function buildAutomaticMemoryMeta(
  automaticMemory: EffectiveAutomaticMemoryPolicy | undefined,
  optOut: boolean,
): Record<string, unknown> {
  return {
    ...(automaticMemory !== undefined
      ? { [SESSION_AUTOMATIC_MEMORY_META_KEY]: automaticMemory }
      : {}),
    ...(optOut ? { [SESSION_AUTOMATIC_MEMORY_OPT_OUT_META_KEY]: true } : {}),
  };
}

export function extractAutomaticMemoryMeta(
  meta: Record<string, unknown> | null | undefined,
): {
  automaticMemory?: EffectiveAutomaticMemoryPolicy;
  automaticMemoryOptOut?: true;
} {
  const raw = meta?.[SESSION_AUTOMATIC_MEMORY_META_KEY];
  return {
    ...(isValidEffectiveAutomaticMemoryPolicy(raw)
      ? { automaticMemory: raw }
      : {}),
    ...(meta?.[SESSION_AUTOMATIC_MEMORY_OPT_OUT_META_KEY] === true
      ? { automaticMemoryOptOut: true as const }
      : {}),
  };
}

export function stripInternalAutomaticMemoryMeta<
  T extends { _meta?: Record<string, unknown> | null },
>(state: T): T {
  const meta = state._meta;
  if (
    !meta ||
    typeof meta !== 'object' ||
    !(SESSION_AUTOMATIC_MEMORY_OPT_OUT_META_KEY in meta)
  ) {
    return state;
  }
  const { [SESSION_AUTOMATIC_MEMORY_OPT_OUT_META_KEY]: _optOut, ...rest } =
    meta;
  const { _meta: _ignored, ...base } = state;
  return (Object.keys(rest).length > 0 ? { ...base, _meta: rest } : base) as T;
}

export function withAutomaticMemoryReceipt(
  automaticMemory: EffectiveAutomaticMemoryPolicy | undefined,
  state: Record<string, unknown> = {},
): Record<string, unknown> {
  const { automaticMemory: _stateAutomaticMemory, ...response } = state;
  const rawMeta = response['_meta'];
  const meta =
    rawMeta && typeof rawMeta === 'object' && !Array.isArray(rawMeta)
      ? (rawMeta as Record<string, unknown>)
      : undefined;
  const {
    [SESSION_AUTOMATIC_MEMORY_META_KEY]: _stateAutomaticMemoryMeta,
    [SESSION_AUTOMATIC_MEMORY_OPT_OUT_META_KEY]: _internalOptOutMeta,
    ...publicMeta
  } = meta ?? {};
  const hasPublicMeta =
    Object.keys(publicMeta).length > 0 || automaticMemory !== undefined;
  return {
    ...response,
    ...(automaticMemory !== undefined ? { automaticMemory } : {}),
    ...(hasPublicMeta
      ? {
          _meta: {
            ...publicMeta,
            ...(automaticMemory !== undefined
              ? { [SESSION_AUTOMATIC_MEMORY_META_KEY]: automaticMemory }
              : {}),
          },
        }
      : {}),
  };
}

export type ParsedAutomaticMemoryRequest =
  | { ok: true; value: SessionAutomaticMemoryPolicy | undefined }
  | {
      ok: false;
      message: string;
      data: {
        errorKind: 'invalid_automatic_memory';
        allowed?: readonly SessionAutomaticMemoryPolicy[];
      };
    };

export function parseAcpAutomaticMemoryRequest(
  params: Record<string, unknown>,
  meta: Record<string, unknown> | null | undefined,
): ParsedAutomaticMemoryRequest {
  const rawMeta = meta?.[SESSION_AUTOMATIC_MEMORY_META_KEY];
  const rawTop = params[SESSION_AUTOMATIC_MEMORY_META_KEY];
  let value: SessionAutomaticMemoryPolicy | undefined;
  if (rawMeta !== undefined) {
    if (!isValidSessionAutomaticMemoryPolicy(rawMeta)) {
      return {
        ok: false,
        message: '`automaticMemory` must be "default" or "off" when provided',
        data: {
          errorKind: 'invalid_automatic_memory',
          allowed: SESSION_AUTOMATIC_MEMORY_POLICIES,
        },
      };
    }
    value = rawMeta;
  }
  if (rawTop !== undefined) {
    if (!isValidSessionAutomaticMemoryPolicy(rawTop)) {
      return {
        ok: false,
        message: '`automaticMemory` must be "default" or "off" when provided',
        data: {
          errorKind: 'invalid_automatic_memory',
          allowed: SESSION_AUTOMATIC_MEMORY_POLICIES,
        },
      };
    }
    if (value !== undefined && value !== rawTop) {
      return {
        ok: false,
        message: 'Conflicting `automaticMemory` values in request and `_meta`',
        data: { errorKind: 'invalid_automatic_memory' },
      };
    }
    value = rawTop;
  }
  return { ok: true, value };
}
