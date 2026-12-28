/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { DaemonHttpError } from '@qwen-code/sdk/daemon';
import type { DaemonClient } from '@qwen-code/sdk/daemon';
import { createDaemonRestRequest } from '../rest-request.js';
import { isRecord } from './httpErrors.js';

/** Dimensions the daemon can report as the oversized transcript axis. */
export type TranscriptTooLargeDimension =
  | 'snapshot'
  | 'line'
  | 'index'
  | 'replay'
  | 'artifact_library';

/**
 * Structured metadata extracted from a terminal `413 transcript_too_large`
 * response. Every field except the code is optional because older daemons emit
 * only the human-readable `error` string.
 */
export interface TranscriptTooLargeInfo {
  sessionId?: string;
  snapshotSize?: number;
  maxBytes?: number;
  measuredBytes?: number;
  dimension?: TranscriptTooLargeDimension;
  retryable?: boolean;
  /** Raw daemon message, retained for diagnostics and test fixtures. */
  message: string;
}

const DIMENSIONS: readonly TranscriptTooLargeDimension[] = [
  'snapshot',
  'line',
  'index',
  'replay',
  'artifact_library',
];

function asFiniteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value)
    ? value
    : undefined;
}

/**
 * Parse the daemon's `413 transcript_too_large` payload into structured state.
 * Returns `undefined` for any other error so callers can fall back to the
 * generic connection-error surface.
 */
export function parseTranscriptTooLargeError(
  error: unknown,
): TranscriptTooLargeInfo | undefined {
  if (!(error instanceof DaemonHttpError) || error.status !== 413) {
    return undefined;
  }
  const body = isRecord(error.body) ? error.body : undefined;
  if (body?.['code'] !== 'transcript_too_large') return undefined;
  const dimension = DIMENSIONS.includes(
    body['dimension'] as TranscriptTooLargeDimension,
  )
    ? (body['dimension'] as TranscriptTooLargeDimension)
    : undefined;
  return {
    sessionId:
      typeof body['sessionId'] === 'string' ? body['sessionId'] : undefined,
    snapshotSize: asFiniteNumber(body['snapshotSize']),
    maxBytes: asFiniteNumber(body['maxBytes']),
    measuredBytes: asFiniteNumber(body['measuredBytes']),
    dimension,
    retryable: body['retryable'] === true ? true : undefined,
    message:
      typeof body['error'] === 'string' && body['error'].length > 0
        ? body['error']
        : error.message,
  };
}

/**
 * Keep the recovery flag while the session it describes is being (re)loaded.
 * The recovery card owns the only inline error surface for a failed reopen, so
 * clearing the flag when that load starts — or when it fails with a non-413
 * error — unmounts the card and leaves the user with no diagnostic at all.
 * A different session, a successful load, or an explicit clear still drops it.
 */
export function retainTranscriptTooLarge(
  current: TranscriptTooLargeInfo | undefined,
  sessionId: string | undefined,
): TranscriptTooLargeInfo | undefined {
  return sessionId !== undefined && current?.sessionId === sessionId
    ? current
    : undefined;
}

const BYTE_UNITS = ['B', 'KiB', 'MiB', 'GiB', 'TiB'] as const;

/**
 * Render a byte count with binary units, e.g. `1.27 GiB`, `153.1 MiB`,
 * `1.00 GiB`. GiB and above keep two decimals, MiB one, smaller units none.
 */
export function formatTranscriptBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return `0 ${BYTE_UNITS[0]}`;
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < BYTE_UNITS.length - 1) {
    value /= 1024;
    unit += 1;
  }
  const decimals = unit >= 3 ? 2 : unit === 2 ? 1 : 0;
  return `${value.toFixed(decimals)} ${BYTE_UNITS[unit]}`;
}

/** The daemon's `200 OK` compact response body (shared verbatim with PR 1). */
export interface SessionTranscriptCompactSuccess {
  v: 1;
  sessionId: string;
  status: 'compacted' | 'already_compact' | 'dry_run';
  beforeBytes: number;
  afterBytes: number;
  savedBytes: number;
  removedRecords: {
    attributionSnapshots: number;
    redundantReanchors: number;
  };
  rewiredParentUuids: number;
  migratedAttributionSidecar: boolean;
}

/** Typed outcome of a compact request, discriminated for the recovery UI. */
export type SessionTranscriptCompactOutcome =
  | { kind: 'success'; data: SessionTranscriptCompactSuccess }
  | { kind: 'busy' }
  | { kind: 'not_found' }
  | { kind: 'error'; message: string };

export interface RequestSessionTranscriptCompactOptions {
  baseUrl: string;
  token?: string;
  sessionId: string;
  /** Known workspace cwd selects the workspace-qualified route. */
  workspaceCwd?: string;
  dryRun?: boolean;
  client?: DaemonClient;
  signal?: AbortSignal;
}

function isCompactSuccessBody(
  data: unknown,
): data is SessionTranscriptCompactSuccess {
  if (!isRecord(data)) return false;
  if (data['v'] !== 1 || typeof data['sessionId'] !== 'string') return false;
  if (
    data['status'] !== 'compacted' &&
    data['status'] !== 'already_compact' &&
    data['status'] !== 'dry_run'
  ) {
    return false;
  }
  if (
    asFiniteNumber(data['beforeBytes']) === undefined ||
    asFiniteNumber(data['afterBytes']) === undefined ||
    asFiniteNumber(data['savedBytes']) === undefined ||
    asFiniteNumber(data['rewiredParentUuids']) === undefined ||
    typeof data['migratedAttributionSidecar'] !== 'boolean'
  ) {
    return false;
  }
  const removed = data['removedRecords'];
  return (
    isRecord(removed) &&
    asFiniteNumber(removed['attributionSnapshots']) !== undefined &&
    asFiniteNumber(removed['redundantReanchors']) !== undefined
  );
}

function errorMessageFromBody(body: unknown, status: number): string {
  if (isRecord(body)) {
    if (typeof body['error'] === 'string' && body['error']) {
      return body['error'];
    }
    if (typeof body['message'] === 'string' && body['message']) {
      return body['message'];
    }
  }
  return `Compact request failed (${status})`;
}

async function readErrorBody(response: Response): Promise<string> {
  const body = await response.json().catch(() => undefined);
  return errorMessageFromBody(body, response.status);
}

/**
 * POST the session transcript compact route. Reuses the daemon REST bridge for
 * auth/availability/base-path guards. The workspace-qualified route is used when
 * a workspace cwd is known (the existing workspace-qualified construction); the
 * primary route is the fallback.
 */
export async function requestSessionTranscriptCompact(
  opts: RequestSessionTranscriptCompactOptions,
): Promise<SessionTranscriptCompactOutcome> {
  const sessionId = encodeURIComponent(opts.sessionId);
  const path = opts.workspaceCwd
    ? `/workspaces/${encodeURIComponent(opts.workspaceCwd)}/session/${sessionId}/compact`
    : `/session/${sessionId}/compact`;
  const rest = createDaemonRestRequest(opts.baseUrl, opts.token, opts.client);
  let response: Response;
  try {
    response = await rest(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(opts.dryRun ? { dryRun: true } : {}),
      signal: opts.signal,
    });
  } catch (error) {
    return {
      kind: 'error',
      message: error instanceof Error ? error.message : String(error),
    };
  }
  if (response.status === 409) {
    const body = await response.json().catch(() => undefined);
    if (isRecord(body) && body['code'] === 'session_busy') {
      return { kind: 'busy' };
    }
    return { kind: 'error', message: errorMessageFromBody(body, 409) };
  }
  if (response.status === 404) {
    const body = await response.json().catch(() => undefined);
    if (isRecord(body) && body['code'] === 'session_not_found') {
      return { kind: 'not_found' };
    }
    return { kind: 'error', message: errorMessageFromBody(body, 404) };
  }
  if (!response.ok) {
    return { kind: 'error', message: await readErrorBody(response) };
  }
  try {
    const data: unknown = await response.json();
    if (!isCompactSuccessBody(data)) {
      return { kind: 'error', message: 'Unexpected compact response' };
    }
    return { kind: 'success', data };
  } catch (error) {
    return {
      kind: 'error',
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

export interface CompactAndReloadOptions
  extends RequestSessionTranscriptCompactOptions {
  /** Reopen the session after a successful `compacted` result. */
  reload: () => Promise<void> | void;
  /** Invoked with the result just before reopening, for progress feedback. */
  onCompacted?: (data: SessionTranscriptCompactSuccess) => void;
}

/**
 * Compact then reopen. Only a `compacted` result triggers the reload callback;
 * `already_compact`, `dry_run`, busy, not-found, and error outcomes are returned
 * untouched so the UI can render its distinct copy.
 */
export async function compactAndReloadSession(
  opts: CompactAndReloadOptions,
): Promise<SessionTranscriptCompactOutcome> {
  const outcome = await requestSessionTranscriptCompact(opts);
  if (outcome.kind === 'success' && outcome.data.status === 'compacted') {
    opts.onCompacted?.(outcome.data);
    await opts.reload();
  }
  return outcome;
}
