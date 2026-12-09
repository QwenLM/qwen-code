/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { atomicWriteFileSync } from '../utils/atomicFileWrite.js';
import { openSyncNoFollow } from '../utils/no-follow-open.js';

export const SESSION_RECENCY_SUFFIX = '.recency.json';
const MAX_RECENCY_BYTES = 4096;

interface SessionRecency {
  version: 1;
  recencyAt: string;
  turnId?: string;
}

export function sessionRecencyPath(
  chatsDir: string,
  sessionId: string,
): string {
  return path.join(chatsDir, `${sessionId}${SESSION_RECENCY_SUFFIX}`);
}

function isRecencyTimestamp(value: unknown): value is string {
  if (typeof value !== 'string' || value.length !== 24) return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value;
}

function readRecency(filePath: string): SessionRecency | undefined {
  let fd: number | undefined;
  try {
    fd = openSyncNoFollow(filePath, { nonBlocking: true });
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_RECENCY_BYTES) return undefined;
    const value: unknown = JSON.parse(fs.readFileSync(fd, 'utf8'));
    if (typeof value !== 'object' || value === null) return undefined;
    const record = value as Record<string, unknown>;
    if (
      record['version'] !== 1 ||
      !isRecencyTimestamp(record['recencyAt']) ||
      (record['turnId'] !== undefined && typeof record['turnId'] !== 'string')
    )
      return undefined;
    return {
      version: 1,
      recencyAt: record['recencyAt'],
      ...(typeof record['turnId'] === 'string'
        ? { turnId: record['turnId'] }
        : {}),
    };
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

export function readSessionRecency(filePath: string): string | undefined {
  return readRecency(filePath)?.recencyAt;
}

/** A legacy read must never overwrite a concurrent writer's new-turn stamp. */
export function initializeSessionRecency(
  filePath: string,
  timestamp: string,
): string | undefined {
  if (!isRecencyTimestamp(timestamp)) return undefined;
  const existing = readSessionRecency(filePath);
  if (existing !== undefined) return existing;
  const temporary = `${filePath}.${randomUUID()}.tmp`;
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    atomicWriteFileSync(
      temporary,
      JSON.stringify({ version: 1, recencyAt: timestamp }),
      { mode: 0o600, noFollow: true },
    );
    try {
      fs.linkSync(temporary, filePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    return readSessionRecency(filePath);
  } catch {
    return undefined;
  } finally {
    try {
      fs.rmSync(temporary, { force: true });
    } catch {
      /* best effort */
    }
  }
}

export function recordSessionRecency(
  filePath: string,
  turnId: string,
  now = Date.now(),
): string | undefined {
  if (!turnId || turnId.length > 1024 || !Number.isFinite(now))
    return undefined;
  try {
    const current = new Date(now).toISOString();
    if (!isRecencyTimestamp(current)) return undefined;
    const previous = readRecency(filePath);
    if (previous?.turnId === turnId) return previous.recencyAt;
    const previousTime = Date.parse(previous?.recencyAt ?? '');
    const next = new Date(
      Math.max(now, Number.isFinite(previousTime) ? previousTime + 1 : now),
    ).toISOString();
    const recencyAt = isRecencyTimestamp(next) ? next : current;
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    atomicWriteFileSync(
      filePath,
      JSON.stringify({ version: 1, recencyAt, turnId }),
      { mode: 0o600, noFollow: true },
    );
    return recencyAt;
  } catch {
    return undefined;
  }
}
