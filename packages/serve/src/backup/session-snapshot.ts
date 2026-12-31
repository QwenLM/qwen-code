/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Hash } from 'node:crypto';
import {
  RECORD_TYPES,
  type TranscriptRecordType,
} from '@qwen-code/qwen-code-core/transcriptRecords';
import { isManagedFirstRecord } from '@qwen-code/qwen-code-core/utils/sessionStorageUtils.js';

const sessionPath =
  /^projects\/[A-Za-z0-9-]{1,255}\/chats\/(?:archive\/)?([0-9a-fA-F-]{32,36})\.jsonl$/;

export function isReservedBackupSegment(part: string): boolean {
  return /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(\.|$)/i.test(part);
}

export function isSessionBackupPath(path: string): boolean {
  if (!sessionPath.test(path)) return false;
  const project = path.split('/')[1];
  return project !== undefined && !isReservedBackupSegment(project);
}

// Only an error at EOF can be an interrupted append. V8 reports either an
// explicit end-of-input error or the UTF-16 offset where parsing stopped.
function incompleteJson(error: unknown, text: string) {
  return (
    error instanceof SyntaxError &&
    (error.message === 'Unexpected end of JSON input' ||
      Number(/ at position (\d+)\b/.exec(error.message)?.[1]) === text.length)
  );
}

// Classify and validate the original range before the engine sees any bytes.
// Return the prefix length to publish, or undefined to omit (Managed or empty).
export async function scanSession(
  path: string,
  chunks: AsyncIterable<Buffer>,
  digest: Hash,
): Promise<number | undefined> {
  const sessionId = sessionPath.exec(path)?.[1];
  if (!sessionId) throw new Error('Invalid session path');
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  const parts: Buffer[] = [];
  let length = 0;
  let size = 0;
  let records = 0;

  function classify(tail: boolean) {
    const line = parts.length === 1 ? parts[0] : Buffer.concat(parts, length);
    let text: string;
    try {
      // An interrupted append may end inside the last UTF-8 character.
      text = decoder.decode(line, { stream: tail });
    } catch {
      throw new Error('Invalid session record');
    }
    if (!/\S/.test(text)) {
      // A streaming decoder holds back a trailing partial code point.
      return tail && Buffer.byteLength(text) !== length
        ? 'incomplete'
        : 'blank';
    }
    let record: Record<string, unknown> | null;
    try {
      record = JSON.parse(text);
      if (tail) decoder.decode();
    } catch (error) {
      if (tail && incompleteJson(error, text)) return 'incomplete';
      throw new Error('Invalid session record');
    }
    if (isManagedFirstRecord(record)) return 'managed';
    if (
      !record ||
      record['sessionId'] !== sessionId ||
      typeof record['uuid'] !== 'string' ||
      !record['uuid'] ||
      (record['parentUuid'] !== null &&
        typeof record['parentUuid'] !== 'string') ||
      typeof record['timestamp'] !== 'string' ||
      !Number.isFinite(Date.parse(record['timestamp'])) ||
      typeof record['cwd'] !== 'string' ||
      (record['version'] !== undefined &&
        typeof record['version'] !== 'string') ||
      typeof record['type'] !== 'string' ||
      !RECORD_TYPES.has(record['type'] as TranscriptRecordType)
    ) {
      throw new Error('Invalid session record');
    }
    return 'ordinary';
  }

  for await (const chunk of chunks) {
    digest.update(chunk);
    for (let start = 0; start < chunk.length; ) {
      const newline = chunk.indexOf(10, start);
      const part = chunk.subarray(start, newline < 0 ? chunk.length : newline);
      length += part.length;
      if (length > 8 * 1024 * 1024) throw new Error('Oversized session record');
      parts.push(part);
      if (newline < 0) break;
      const kind = classify(false);
      if (kind === 'managed') return undefined;
      if (kind === 'ordinary') records++;
      size += length + 1;
      parts.length = 0;
      length = 0;
      start = newline + 1;
    }
  }
  if (length) {
    const kind = classify(true);
    if (kind === 'managed') return undefined;
    if (kind !== 'incomplete') {
      if (kind === 'ordinary') records++;
      size += length;
    }
  }
  if (!records) return undefined;
  return size;
}
