/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Config } from '../config/config.js';
import { Storage } from '../config/storage.js';
import {
  sanitizeModelFailureReason,
  type ModelFailureReason,
} from '../telemetry/constants.js';
import type { ApiErrorEvent } from '../telemetry/types.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import * as jsonl from '../utils/jsonl-utils.js';

const debugLogger = createDebugLogger('USAGE_ERROR_LEDGER');
const USAGE_DIR_NAME = 'usage';
const FILE_PREFIX = 'api-errors-';
const FILE_EXTENSION = '.jsonl';
const SCHEMA_VERSION = 1;
const UNKNOWN_VALUE = 'unknown';

export interface ApiErrorLedgerRecord {
  schemaVersion: 1;
  id: string;
  executionId?: string;
  timestamp: string;
  localDate: string;
  localMonth: string;
  sessionId: string;
  model: string;
  authType: string;
  failureReason: ModelFailureReason;
  statusCode?: number;
  errorType?: string;
  durationMs: number;
}

function getLocalDateParts(date: Date): { date: string; month: string } {
  const year = date.getFullYear();
  const monthNumber = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return {
    date: `${year}-${monthNumber}-${day}`,
    month: `${year}-${monthNumber}`,
  };
}

function isValidMonth(value: string): boolean {
  const match = /^(\d{4})-(\d{2})$/.exec(value);
  if (!match) return false;
  const month = Number(match[2]);
  return month >= 1 && month <= 12;
}

function isValidDay(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const candidate = new Date(year, month - 1, day);
  return (
    candidate.getFullYear() === year &&
    candidate.getMonth() === month - 1 &&
    candidate.getDate() === day
  );
}

function usageDir(): string {
  return path.join(Storage.getRuntimeBaseDir(), USAGE_DIR_NAME);
}

export function getApiErrorLedgerFilePath(month: string): string {
  if (!isValidMonth(month)) {
    throw new Error(`Invalid month value "${month}". Expected YYYY-MM.`);
  }
  return path.join(usageDir(), `${FILE_PREFIX}${month}${FILE_EXTENSION}`);
}

function toNonNegativeInteger(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0) {
    return 0;
  }
  return Math.trunc(value);
}

function toValidStatusCode(value: unknown): number | undefined {
  if (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 100 &&
    value <= 599
  ) {
    return value;
  }
  return undefined;
}

export function apiErrorEventToLedgerRecord(
  config: Config,
  event: ApiErrorEvent,
  sessionId?: string,
  now = new Date(),
): ApiErrorLedgerRecord {
  const { date, month } = getLocalDateParts(now);
  const resolvedSessionId =
    sessionId?.trim() || config.getSessionId()?.trim() || UNKNOWN_VALUE;
  const executionId =
    typeof event.execution_id === 'string' && event.execution_id.trim()
      ? event.execution_id.trim()
      : undefined;
  const statusCode = toValidStatusCode(event.status_code);
  const errorType =
    typeof event.error_type === 'string' && event.error_type.trim()
      ? event.error_type.trim()
      : undefined;

  return {
    schemaVersion: SCHEMA_VERSION,
    id: randomUUID(),
    ...(executionId ? { executionId } : {}),
    timestamp: now.toISOString(),
    localDate: date,
    localMonth: month,
    sessionId: resolvedSessionId,
    model: event.model?.trim() || UNKNOWN_VALUE,
    authType: event.auth_type?.trim() || UNKNOWN_VALUE,
    failureReason: sanitizeModelFailureReason(event.failure_reason),
    ...(statusCode !== undefined ? { statusCode } : {}),
    ...(errorType ? { errorType } : {}),
    durationMs: toNonNegativeInteger(event.duration_ms),
  };
}

function logWriteFailure(error: unknown): void {
  debugLogger.warn(
    `Failed to persist API error ledger record: ${
      error instanceof Error ? error.message : String(error)
    }`,
  );
}

export async function recordApiErrorFromEvent(
  config: Config,
  event: ApiErrorEvent,
  sessionId?: string,
  now = new Date(),
): Promise<ApiErrorLedgerRecord> {
  const record = apiErrorEventToLedgerRecord(config, event, sessionId, now);
  await jsonl.writeLine(getApiErrorLedgerFilePath(record.localMonth), record);
  return record;
}

export function recordApiErrorFromEventBestEffort(
  config: Config,
  event: ApiErrorEvent,
  sessionId?: string,
): void {
  try {
    const record = apiErrorEventToLedgerRecord(config, event, sessionId);
    void jsonl
      .writeLine(getApiErrorLedgerFilePath(record.localMonth), record)
      .catch(logWriteFailure);
  } catch (error) {
    logWriteFailure(error);
  }
}

function parseLedgerRecord(raw: unknown): ApiErrorLedgerRecord | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const candidate = raw as Record<string, unknown>;
  if (candidate['schemaVersion'] !== SCHEMA_VERSION) return undefined;
  if (typeof candidate['id'] !== 'string' || !candidate['id']) return undefined;
  if (
    typeof candidate['localDate'] !== 'string' ||
    !isValidDay(candidate['localDate'])
  ) {
    return undefined;
  }
  if (
    typeof candidate['localMonth'] !== 'string' ||
    !isValidMonth(candidate['localMonth'])
  ) {
    return undefined;
  }
  if (typeof candidate['timestamp'] !== 'string') return undefined;
  const sessionId =
    typeof candidate['sessionId'] === 'string' && candidate['sessionId'].trim()
      ? candidate['sessionId'].trim()
      : UNKNOWN_VALUE;
  const model =
    typeof candidate['model'] === 'string' && candidate['model'].trim()
      ? candidate['model'].trim()
      : UNKNOWN_VALUE;
  const authType =
    typeof candidate['authType'] === 'string' && candidate['authType'].trim()
      ? candidate['authType'].trim()
      : UNKNOWN_VALUE;
  const executionId =
    typeof candidate['executionId'] === 'string' &&
    candidate['executionId'].trim()
      ? candidate['executionId'].trim()
      : undefined;
  const statusCode = toValidStatusCode(candidate['statusCode']);
  const errorType =
    typeof candidate['errorType'] === 'string' && candidate['errorType'].trim()
      ? candidate['errorType'].trim()
      : undefined;
  const durationMs =
    typeof candidate['durationMs'] === 'number'
      ? toNonNegativeInteger(candidate['durationMs'])
      : 0;

  return {
    schemaVersion: SCHEMA_VERSION,
    id: candidate['id'],
    ...(executionId ? { executionId } : {}),
    timestamp: candidate['timestamp'],
    localDate: candidate['localDate'],
    localMonth: candidate['localMonth'],
    sessionId,
    model,
    authType,
    failureReason: sanitizeModelFailureReason(candidate['failureReason']),
    ...(statusCode !== undefined ? { statusCode } : {}),
    ...(errorType ? { errorType } : {}),
    durationMs,
  };
}

function enumerateMonths(sinceMonth: string, endMonth: string): string[] {
  if (
    !isValidMonth(sinceMonth) ||
    !isValidMonth(endMonth) ||
    sinceMonth > endMonth
  ) {
    return [];
  }
  const [startYear, startMo] = sinceMonth.split('-').map(Number);
  const [endYear, endMo] = endMonth.split('-').map(Number);
  const months: string[] = [];
  let year = startYear!;
  let month = startMo!;
  while (year < endYear! || (year === endYear! && month <= endMo!)) {
    months.push(`${year}-${String(month).padStart(2, '0')}`);
    month += 1;
    if (month > 12) {
      month = 1;
      year += 1;
    }
  }
  return months;
}

function dedupKey(record: ApiErrorLedgerRecord): string {
  return record.executionId
    ? `exec:${record.sessionId}\0${record.executionId}`
    : `id:${record.id}`;
}

export async function loadApiErrorLedgerSince(
  sinceLocalDate: string,
  now = new Date(),
): Promise<ApiErrorLedgerRecord[]> {
  if (!isValidDay(sinceLocalDate)) {
    return [];
  }
  const { date: today, month: endMonth } = getLocalDateParts(now);
  if (sinceLocalDate > today) {
    return [];
  }
  const months = enumerateMonths(sinceLocalDate.slice(0, 7), endMonth);
  const seen = new Set<string>();
  const records: ApiErrorLedgerRecord[] = [];
  for (const month of months) {
    let rawLines: unknown[];
    try {
      rawLines = await jsonl.read<unknown>(getApiErrorLedgerFilePath(month), {
        throwOnNonEnoentError: true,
      });
    } catch (error) {
      debugLogger.warn(
        `Failed to read API error ledger for ${month}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      continue;
    }
    for (const raw of rawLines) {
      const parsed = parseLedgerRecord(raw);
      if (!parsed) continue;
      if (parsed.localDate < sinceLocalDate || parsed.localDate > today) {
        continue;
      }
      const key = dedupKey(parsed);
      if (seen.has(key)) continue;
      seen.add(key);
      records.push(parsed);
    }
  }
  return records;
}

export async function loadApiErrorLedgerAcrossRoots(
  roots: readonly string[],
  sinceLocalDate: string,
  now = new Date(),
): Promise<ApiErrorLedgerRecord[]> {
  if (roots.length === 0) return [];
  const perRoot = await Promise.all(
    roots.map((root) =>
      Storage.runWithResolvedRuntimeBaseDir(root, () =>
        loadApiErrorLedgerSince(sinceLocalDate, now),
      ),
    ),
  );
  const seen = new Set<string>();
  const merged: ApiErrorLedgerRecord[] = [];
  for (const list of perRoot) {
    for (const record of list) {
      const key = dedupKey(record);
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(record);
    }
  }
  return merged;
}
