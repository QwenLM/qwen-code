/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  ManagedTurnTimelineAvailability,
  ManagedTurnTimelineSnapshot,
  ManagedTurnTimelineSpan,
  ManagedTurnTimelineTurnSummary,
} from './managed-usage-timeline-types';

export const MANAGED_TURN_TIMELINE_QUERY_PATH =
  '/api/agent/web-shell/v1/session-turn-timeline/query';

export const MANAGED_TURN_TIMELINE_IDENTITY_MISMATCH =
  'Managed turn timeline identity mismatch';

const VALID_AVAILABILITIES = new Set<ManagedTurnTimelineAvailability>([
  'available',
  'partial',
  'not_recorded',
]);

export interface ManagedTurnTimelineClientOptions {
  readonly baseUrl: string;
  readonly getHeaders?: () =>
    | Record<string, string>
    | Promise<Record<string, string>>;
  readonly credentials?: RequestCredentials;
  readonly fetch?: typeof fetch;
}

export class ManagedTurnTimelineIdentityError extends Error {
  constructor(message: string = MANAGED_TURN_TIMELINE_IDENTITY_MISMATCH) {
    super(message);
    this.name = 'ManagedTurnTimelineIdentityError';
  }
}

export class ManagedTurnTimelineHttpError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly serverMessage?: string;

  constructor(status: number, code?: string, serverMessage?: string) {
    super(
      serverMessage
        ? `Managed turn timeline request failed (${status}): ${serverMessage}`
        : `Managed turn timeline request failed (${status})`,
    );
    this.name = 'ManagedTurnTimelineHttpError';
    this.status = status;
    this.code = code;
    this.serverMessage = serverMessage;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function validateManagedTurnTimelineSnapshot(
  raw: unknown,
  expectedSessionId: string,
): ManagedTurnTimelineSnapshot {
  if (!expectedSessionId || expectedSessionId.trim().length === 0) {
    throw new ManagedTurnTimelineIdentityError();
  }
  if (!isRecord(raw)) {
    throw new ManagedTurnTimelineIdentityError();
  }
  if (raw['schemaVersion'] !== 1) {
    throw new ManagedTurnTimelineIdentityError();
  }
  if (raw['sessionId'] !== expectedSessionId) {
    throw new ManagedTurnTimelineIdentityError();
  }
  const availability = raw['availability'];
  if (
    typeof availability !== 'string' ||
    !VALID_AVAILABILITIES.has(availability as ManagedTurnTimelineAvailability)
  ) {
    throw new ManagedTurnTimelineIdentityError();
  }
  const coverageReasons = raw['coverageReasons'];
  const truncated = raw['truncated'];
  const spans = raw['spans'];
  const turns = raw['turns'];
  if (
    !Array.isArray(coverageReasons) ||
    !coverageReasons.every((item) => typeof item === 'string') ||
    typeof truncated !== 'boolean' ||
    !Array.isArray(spans) ||
    !Array.isArray(turns)
  ) {
    throw new ManagedTurnTimelineIdentityError();
  }

  return {
    schemaVersion: 1,
    sessionId: expectedSessionId,
    availability: availability as ManagedTurnTimelineAvailability,
    coverageReasons: coverageReasons as readonly string[],
    truncated,
    spans: spans as readonly ManagedTurnTimelineSpan[],
    turns: turns as readonly ManagedTurnTimelineTurnSummary[],
  };
}

async function toHttpError(
  response: Response,
): Promise<ManagedTurnTimelineHttpError> {
  let code: string | undefined;
  let serverMessage: string | undefined;
  try {
    const body: unknown = await response.json();
    if (isRecord(body)) {
      const nested = isRecord(body['error']) ? body['error'] : body;
      if (typeof nested['code'] === 'string') {
        code = nested['code'];
      }
      if (typeof nested['message'] === 'string') {
        serverMessage = nested['message'];
      }
    }
  } catch {
    // Non-JSON error bodies still surface their HTTP status.
  }
  return new ManagedTurnTimelineHttpError(response.status, code, serverMessage);
}

export async function queryManagedTurnTimeline(
  options: ManagedTurnTimelineClientOptions,
  sessionId: string,
  signal?: AbortSignal,
): Promise<ManagedTurnTimelineSnapshot> {
  if (!sessionId || sessionId.trim().length === 0) {
    throw new ManagedTurnTimelineIdentityError();
  }
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const suppliedHeaders = await options.getHeaders?.();
  const headers = new Headers(suppliedHeaders);
  if (!headers.has('content-type')) {
    headers.set('content-type', 'application/json');
  }
  headers.set('accept', 'application/json');

  const baseUrl = options.baseUrl.replace(/\/+$/, '');
  const response = await fetchImpl(
    `${baseUrl}${MANAGED_TURN_TIMELINE_QUERY_PATH}`,
    {
      method: 'POST',
      headers,
      credentials: options.credentials ?? 'include',
      body: JSON.stringify({ sessionId }),
      signal,
    },
  );
  if (!response.ok) {
    throw await toHttpError(response);
  }
  const parsed: unknown = await response.json();
  return validateManagedTurnTimelineSnapshot(parsed, sessionId);
}

export interface ManagedTurnTimelineReader {
  getTurnTimeline: (
    sessionId: string,
    signal?: AbortSignal,
  ) => Promise<ManagedTurnTimelineSnapshot>;
}

export function createManagedTurnTimelineReader(
  options: ManagedTurnTimelineClientOptions,
): ManagedTurnTimelineReader {
  return {
    getTurnTimeline: (sessionId: string, signal?: AbortSignal) =>
      queryManagedTurnTimeline(options, sessionId, signal),
  };
}
