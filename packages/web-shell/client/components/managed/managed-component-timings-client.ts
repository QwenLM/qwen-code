/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  MANAGED_COMPONENT_TIMING_GROUP_IDS,
  type ManagedComponentSlowCall,
  type ManagedComponentTimingGroup,
  type ManagedComponentTimingGroupId,
  type ManagedComponentTimingPhase,
  type ManagedComponentTimingsAvailability,
  type ManagedComponentTimingsReader,
  type ManagedComponentTimingsSnapshot,
  type ManagedComponentTurnTrace,
} from './managed-component-timings-types';

export const MANAGED_COMPONENT_TIMINGS_ROUTE =
  '/api/agent/web-shell/v1/session-component-timings/query';

export const MANAGED_COMPONENT_TIMINGS_IDENTITY_MISMATCH =
  'Managed component timings identity mismatch';

const VALID_GROUP_IDS: ReadonlySet<string> = new Set(
  MANAGED_COMPONENT_TIMING_GROUP_IDS,
);

const VALID_AVAILABILITIES: ReadonlySet<string> =
  new Set<ManagedComponentTimingsAvailability>([
    'available',
    'not_recorded',
    'disabled',
  ]);

const FORBIDDEN_RECORD_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;

export interface ManagedComponentTimingsClientOptions {
  baseUrl: string;
  getHeaders?: () => HeadersInit | Promise<HeadersInit>;
  credentials?: RequestCredentials;
  fetch?: typeof fetch;
}

export class ManagedComponentTimingsIdentityError extends Error {
  constructor(message = MANAGED_COMPONENT_TIMINGS_IDENTITY_MISMATCH) {
    super(message);
    this.name = 'ManagedComponentTimingsIdentityError';
  }
}

export class ManagedComponentTimingsHttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly serverMessage: string | undefined,
  ) {
    super(
      serverMessage || `Managed component timings request failed (${status})`,
    );
    this.name = 'ManagedComponentTimingsHttpError';
  }
}

/**
 * Validates an external trace link against a strict absolute http(s) allowlist.
 * Rejects relative paths, protocol-relative URLs, control characters, and any
 * non-http(s) scheme such as `javascript:` or `data:`.
 */
export function sanitizeSafeTraceUrl(
  raw: string | null | undefined,
): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || CONTROL_CHARS_RE.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    if (parsed.username || parsed.password) {
      return null;
    }
    return parsed.href;
  } catch {
    return null;
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function sanitizeNonNegativeMs(value: unknown): number {
  return typeof value === 'number' &&
    Number.isFinite(value) &&
    value >= 0 &&
    value <= Number.MAX_SAFE_INTEGER
    ? value
    : 0;
}

function sanitizeCount(value: unknown): number {
  return typeof value === 'number' &&
    Number.isFinite(value) &&
    value >= 0 &&
    value <= Number.MAX_SAFE_INTEGER
    ? Math.floor(value)
    : 0;
}

function sanitizeTimestamp(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : null;
}

function sanitizeOptionalString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function sanitizeGroupId(value: unknown): ManagedComponentTimingGroupId | null {
  return typeof value === 'string' && VALID_GROUP_IDS.has(value)
    ? (value as ManagedComponentTimingGroupId)
    : null;
}

function sanitizePhases(raw: unknown): ManagedComponentTimingPhase[] {
  if (!Array.isArray(raw)) return [];
  const phases: ManagedComponentTimingPhase[] = [];
  for (const item of raw) {
    if (!isPlainRecord(item)) continue;
    const key = sanitizeOptionalString(item['key']);
    if (!key) continue;
    phases.push({
      key,
      count: sanitizeCount(item['count']),
      totalMs: sanitizeNonNegativeMs(item['totalMs']),
      maxMs: sanitizeNonNegativeMs(item['maxMs']),
    });
  }
  return phases;
}

function sanitizeGroups(raw: unknown[]): ManagedComponentTimingGroup[] {
  const seen = new Set<ManagedComponentTimingGroupId>();
  const groups: ManagedComponentTimingGroup[] = [];
  for (const item of raw) {
    if (!isPlainRecord(item)) continue;
    const id = sanitizeGroupId(item['id']);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    groups.push({
      id,
      count: sanitizeCount(item['count']),
      errorCount: sanitizeCount(item['errorCount']),
      totalMs: sanitizeNonNegativeMs(item['totalMs']),
      maxMs: sanitizeNonNegativeMs(item['maxMs']),
      phases: sanitizePhases(item['phases']),
    });
  }
  return groups;
}

function sanitizePhasesMs(raw: unknown): Record<string, number> {
  const result: Record<string, number> = Object.create(null) as Record<
    string,
    number
  >;
  if (!isPlainRecord(raw)) return result;
  for (const [key, value] of Object.entries(raw)) {
    const trimmedKey = key.trim();
    if (!trimmedKey || FORBIDDEN_RECORD_KEYS.has(trimmedKey)) continue;
    if (
      typeof value === 'number' &&
      Number.isFinite(value) &&
      value >= 0 &&
      value <= Number.MAX_SAFE_INTEGER
    ) {
      result[trimmedKey] = value;
    }
  }
  return result;
}

function sanitizeSlowCalls(raw: unknown[]): ManagedComponentSlowCall[] {
  const calls: ManagedComponentSlowCall[] = [];
  for (const item of raw) {
    if (!isPlainRecord(item)) continue;
    const spanName = sanitizeOptionalString(item['spanName']);
    const groupId = sanitizeGroupId(item['groupId']);
    if (!spanName || !groupId) continue;
    calls.push({
      spanName,
      groupId,
      route: sanitizeOptionalString(item['route']),
      startedAt: sanitizeTimestamp(item['startedAt']) ?? 0,
      durationMs: sanitizeNonNegativeMs(item['durationMs']),
      outcome: sanitizeOptionalString(item['outcome']) ?? 'unknown',
      traceId: sanitizeOptionalString(item['traceId']),
      turnId: sanitizeOptionalString(item['turnId']),
      phasesMs: sanitizePhasesMs(item['phasesMs']),
    });
  }
  return calls;
}

function sanitizeRecentTurns(raw: unknown[]): ManagedComponentTurnTrace[] {
  const turns: ManagedComponentTurnTrace[] = [];
  for (const item of raw) {
    if (!isPlainRecord(item)) continue;
    const turnId = sanitizeOptionalString(item['turnId']);
    if (!turnId) continue;
    turns.push({
      turnId,
      status: sanitizeOptionalString(item['status']) ?? 'unknown',
      createdAt: sanitizeTimestamp(item['createdAt']) ?? 0,
      completedAt: sanitizeTimestamp(item['completedAt']),
      traceId: sanitizeOptionalString(item['traceId']),
      traceUrl: sanitizeSafeTraceUrl(
        typeof item['traceUrl'] === 'string' ? item['traceUrl'] : null,
      ),
    });
  }
  return turns;
}

/**
 * Validates the S2/S3 component timings response against schemaVersion === 1
 * and expectedSessionId, sanitizing numeric and URL fields. Throws
 * {@link ManagedComponentTimingsIdentityError} on contract or identity mismatch
 * so callers fail closed without exposing foreign-session data.
 */
export function validateManagedComponentTimingsSnapshot(
  payload: unknown,
  expectedSessionId: string,
): ManagedComponentTimingsSnapshot {
  if (!isPlainRecord(payload)) {
    throw new ManagedComponentTimingsIdentityError();
  }
  if (payload['schemaVersion'] !== 1) {
    throw new ManagedComponentTimingsIdentityError();
  }
  if (
    typeof payload['sessionId'] !== 'string' ||
    payload['sessionId'] !== expectedSessionId
  ) {
    throw new ManagedComponentTimingsIdentityError();
  }
  const availability = payload['availability'];
  if (
    typeof availability !== 'string' ||
    !VALID_AVAILABILITIES.has(availability)
  ) {
    throw new ManagedComponentTimingsIdentityError();
  }
  if (payload['scope'] !== 'process_memory') {
    throw new ManagedComponentTimingsIdentityError();
  }
  if (typeof payload['truncated'] !== 'boolean') {
    throw new ManagedComponentTimingsIdentityError();
  }
  const groups = payload['groups'];
  const slowCalls = payload['slowCalls'];
  const recentTurns = payload['recentTurns'];
  if (
    !Array.isArray(groups) ||
    !Array.isArray(slowCalls) ||
    !Array.isArray(recentTurns)
  ) {
    throw new ManagedComponentTimingsIdentityError();
  }

  return {
    schemaVersion: 1,
    sessionId: expectedSessionId,
    availability: availability as ManagedComponentTimingsAvailability,
    scope: 'process_memory',
    capturedSince: sanitizeTimestamp(payload['capturedSince']),
    updatedAt: sanitizeTimestamp(payload['updatedAt']),
    truncated: payload['truncated'],
    groups: sanitizeGroups(groups),
    slowCalls: sanitizeSlowCalls(slowCalls),
    recentTurns: sanitizeRecentTurns(recentTurns),
  };
}

function normalizeBaseUrl(baseUrl: string): string {
  const parsed = new URL(
    baseUrl,
    typeof window === 'undefined' ? 'http://localhost' : window.location.origin,
  );
  parsed.search = '';
  parsed.hash = '';
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
}

async function toHttpError(
  response: Response,
): Promise<ManagedComponentTimingsHttpError> {
  let code = `http_${response.status}`;
  let message: string | undefined;
  try {
    const payload: unknown = await response.json();
    if (isPlainRecord(payload) && isPlainRecord(payload['error'])) {
      const error = payload['error'];
      if (typeof error['code'] === 'string') code = error['code'];
      if (typeof error['message'] === 'string') message = error['message'];
    }
  } catch {
    // Preserve stable HTTP status fallback for non-JSON error responses.
  }
  return new ManagedComponentTimingsHttpError(response.status, code, message);
}

export async function queryManagedComponentTimings(
  clientOptions: ManagedComponentTimingsClientOptions,
  sessionId: string,
  options?: { signal?: AbortSignal },
): Promise<ManagedComponentTimingsSnapshot> {
  const fetchImpl = clientOptions.fetch ?? globalThis.fetch.bind(globalThis);
  const supplied = await clientOptions.getHeaders?.();
  const headers = new Headers(supplied);
  if (!headers.has('content-type')) {
    headers.set('content-type', 'application/json');
  }
  headers.set('accept', 'application/json');

  const url = `${normalizeBaseUrl(clientOptions.baseUrl)}${MANAGED_COMPONENT_TIMINGS_ROUTE}`;
  const response = await fetchImpl(url, {
    method: 'POST',
    headers,
    credentials: clientOptions.credentials ?? 'include',
    body: JSON.stringify({ sessionId }),
    signal: options?.signal,
  });

  if (!response.ok) {
    throw await toHttpError(response);
  }

  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new ManagedComponentTimingsIdentityError();
  }
  return validateManagedComponentTimingsSnapshot(payload, sessionId);
}

export function createManagedComponentTimingsReader(
  clientOptions: ManagedComponentTimingsClientOptions,
): ManagedComponentTimingsReader {
  return (sessionId, options) =>
    queryManagedComponentTimings(clientOptions, sessionId, {
      signal: options?.signal,
    });
}
