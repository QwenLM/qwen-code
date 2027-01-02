/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as path from 'node:path';
import {
  isUnverifiableIdentityError,
  openNoFollow,
} from '../utils/no-follow-open.js';
import type { OtelLlmRequestRecord } from './request-telemetry-aggregation.js';

const SAFE_SESSION_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;
export const MAX_SESSION_RECORDS_ON_DISK = 1_000;
const MAX_READ_BYTES = 4 * 1024 * 1024;

export function isSafeSessionTelemetryId(sessionId: string): boolean {
  return (
    sessionId !== '.' &&
    sessionId !== '..' &&
    SAFE_SESSION_ID_PATTERN.test(sessionId)
  );
}

export function resolveSessionTelemetryFilePath(
  dir: string,
  sessionId: string,
): string | undefined {
  if (!dir || !isSafeSessionTelemetryId(sessionId)) {
    return undefined;
  }
  return path.join(dir, `${sessionId}.jsonl`);
}

function isValidStoredRecord(
  value: unknown,
  expectedSessionId: string,
): value is OtelLlmRequestRecord {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Record<string, unknown>;
  if (candidate['v'] !== 1) return false;
  if (
    typeof candidate['executionId'] !== 'string' ||
    !candidate['executionId']
  ) {
    return false;
  }
  if (candidate['sessionId'] !== expectedSessionId) return false;
  if (
    candidate['promptId'] !== undefined &&
    typeof candidate['promptId'] !== 'string'
  )
    return false;
  if (
    candidate['modelKey'] !== undefined &&
    (typeof candidate['modelKey'] !== 'string' ||
      !/^[a-f0-9]{64}$/.test(candidate['modelKey']))
  )
    return false;
  if (typeof candidate['model'] !== 'string' || !candidate['model']) {
    return false;
  }
  if (
    typeof candidate['startedAt'] !== 'number' ||
    !Number.isFinite(candidate['startedAt']) ||
    typeof candidate['at'] !== 'number' ||
    !Number.isFinite(candidate['at']) ||
    typeof candidate['durationMs'] !== 'number' ||
    !Number.isFinite(candidate['durationMs']) ||
    candidate['durationMs'] < 0
  ) {
    return false;
  }
  if (
    candidate['outcome'] !== 'success' &&
    candidate['outcome'] !== 'error' &&
    candidate['outcome'] !== 'cancelled' &&
    candidate['outcome'] !== 'interrupted'
  ) {
    return false;
  }
  if (
    candidate['source'] !== 'main' &&
    candidate['source'] !== 'compression' &&
    candidate['source'] !== 'hook' &&
    candidate['source'] !== 'subagent' &&
    candidate['source'] !== 'other'
  ) {
    return false;
  }
  return true;
}

export interface ReadLocalSessionLlmRecordsResult {
  readonly records: OtelLlmRequestRecord[];
  readonly truncated: boolean;
}

async function readLocalSessionLlmText(
  dir: string,
  sessionId: string,
  maxBytes: number,
): Promise<{ text: string; truncated: boolean } | undefined> {
  const filePath = resolveSessionTelemetryFilePath(dir, sessionId);
  if (!filePath) {
    return undefined;
  }

  let handle: Awaited<ReturnType<typeof openNoFollow>> | undefined;
  try {
    handle = await openNoFollow(filePath, { nonBlocking: true });
    const stats = await handle.stat();
    if (!stats.isFile() || stats.size === 0) {
      return undefined;
    }

    let truncated = false;
    let offset = 0;
    let length = stats.size;
    if (stats.size > maxBytes) {
      offset = stats.size - maxBytes;
      length = maxBytes;
      truncated = true;
    }

    const buffer = Buffer.alloc(length);
    let bytesRead = 0;
    while (bytesRead < length) {
      const chunk = await handle.read(
        buffer,
        bytesRead,
        length - bytesRead,
        offset + bytesRead,
      );
      if (chunk.bytesRead <= 0) break;
      bytesRead += chunk.bytesRead;
    }

    let text = buffer.subarray(0, bytesRead).toString('utf8');
    if (truncated) {
      const firstNewline = text.indexOf('\n');
      text = firstNewline >= 0 ? text.slice(firstNewline + 1) : '';
    }
    return { text, truncated };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (
      code === 'ENOENT' ||
      code === 'ELOOP' ||
      isUnverifiableIdentityError(error)
    ) {
      return undefined;
    }
    throw error;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

export async function readLocalSessionLlmRecords(
  dir: string,
  sessionId: string,
  options: { maxBytes?: number; maxRecords?: number } = {},
): Promise<ReadLocalSessionLlmRecordsResult> {
  const maxRecords = options.maxRecords ?? MAX_SESSION_RECORDS_ON_DISK;
  const loaded = await readLocalSessionLlmText(
    dir,
    sessionId,
    options.maxBytes ?? MAX_READ_BYTES,
  );
  if (!loaded) {
    return { records: [], truncated: false };
  }
  const records: OtelLlmRequestRecord[] = [];
  for (const rawLine of loaded.text.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    try {
      const parsed: unknown = JSON.parse(line);
      if (isValidStoredRecord(parsed, sessionId)) {
        records.push(parsed);
      }
    } catch {
      // Tolerate a partial trailing line written concurrently.
    }
  }
  if (records.length > maxRecords) {
    return { records: records.slice(-maxRecords), truncated: true };
  }
  return { records, truncated: loaded.truncated };
}

// ECMAScript WhiteSpace + LineTerminator set stripped by String.prototype.trim().
function isTrimWhitespace(code: number): boolean {
  return (
    code === 0x09 ||
    code === 0x0a ||
    code === 0x0b ||
    code === 0x0c ||
    code === 0x0d ||
    code === 0x20 ||
    code === 0xa0 ||
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000 ||
    code === 0xfeff
  );
}

export async function countLocalSessionLlmRecordLines(
  dir: string,
  sessionId: string,
  options: { maxBytes?: number; maxRecords?: number } = {},
): Promise<number> {
  const maxRecords = options.maxRecords ?? MAX_SESSION_RECORDS_ON_DISK;
  const loaded = await readLocalSessionLlmText(
    dir,
    sessionId,
    options.maxBytes ?? MAX_READ_BYTES,
  );
  if (!loaded) return 0;
  let count = 0;
  let start = 0;
  while (start < loaded.text.length) {
    const newline = loaded.text.indexOf('\n', start);
    const end = newline === -1 ? loaded.text.length : newline;
    let hasContent = false;
    for (let i = start; i < end; i++) {
      if (!isTrimWhitespace(loaded.text.charCodeAt(i))) {
        hasContent = true;
        break;
      }
    }
    if (hasContent) {
      count += 1;
      if (count >= maxRecords) return maxRecords;
    }
    if (newline === -1) break;
    start = newline + 1;
  }
  return count;
}
