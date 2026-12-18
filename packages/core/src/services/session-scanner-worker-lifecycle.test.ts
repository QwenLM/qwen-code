/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  acquireSessionScannerWorkerMode,
  getSessionScannerWorkerStatsForTesting,
  hasActiveSessionScannerWorkerOwners,
  isSessionScannerWorkerEnabled,
  resetSessionScannerWorkersForTesting,
  type SessionScannerWorkerStats,
} from './session-scanner-worker.js';
import {
  fingerprintCatalogDirWithRust,
  resolveSessionScanner,
  scanCatalogWithRust,
} from './session-scanner.js';
import { scanSessionPromptTimesBatchWithRust } from './session-prompt-time-scanner.js';
import { acquireSessionScannerWorkerLifecycle } from './session-scanner-worker-lifecycle.js';

const WORKER_ENV_KEYS = [
  'QWEN_SESSION_SCAN_WORKER',
  'QWEN_DISABLE_RUST_SESSION_SCAN_WORKER',
  'QWEN_DISABLE_RUST_SESSION_SCAN',
  'QWEN_SESSION_SCAN_DISABLE',
] as const;

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function createChatsFixture(rootDir: string): {
  chatsDir: string;
  sessionFile: string;
  sessionId: string;
  size: number;
} {
  const chatsDir = path.join(rootDir, 'chats');
  fs.mkdirSync(chatsDir, { recursive: true });
  const sessionId = '11111111-1111-4111-8111-111111111111';
  const sessionFile = path.join(chatsDir, `${sessionId}.jsonl`);
  const body = `${JSON.stringify({
    uuid: 'u1',
    parentUuid: null,
    sessionId,
    cwd: rootDir,
    version: '0.30.5',
    timestamp: '2026-12-17T00:00:00.000Z',
    type: 'user',
    message: { role: 'user', parts: [{ text: 'hello persistent worker' }] },
  })}\n`;
  fs.writeFileSync(sessionFile, body, 'utf8');
  return {
    chatsDir,
    sessionFile,
    sessionId,
    size: Buffer.byteLength(body, 'utf8'),
  };
}

describe('acquireSessionScannerWorkerLifecycle', () => {
  const savedEnv = new Map<string, string | undefined>();
  const tempDirs: string[] = [];

  beforeEach(async () => {
    for (const key of WORKER_ENV_KEYS) {
      savedEnv.set(key, process.env[key]);
      delete process.env[key];
    }
    await resetSessionScannerWorkersForTesting();
  });

  afterEach(async () => {
    await resetSessionScannerWorkersForTesting();
    for (const [key, value] of savedEnv) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    savedEnv.clear();
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('acquires worker mode lazily without spawning and releases idempotently', async () => {
    expect(isSessionScannerWorkerEnabled()).toBe(false);

    const cleanup = acquireSessionScannerWorkerLifecycle();
    expect(isSessionScannerWorkerEnabled()).toBe(true);
    expect(hasActiveSessionScannerWorkerOwners()).toBe(true);
    expect(getSessionScannerWorkerStatsForTesting()).toEqual([]);

    await Promise.all([cleanup(), cleanup()]);
    expect(isSessionScannerWorkerEnabled()).toBe(false);
    expect(hasActiveSessionScannerWorkerOwners()).toBe(false);

    // Repeating cleanup after another owner acquires must stay a no-op and
    // must not decrement or shut down the later owner.
    const otherRelease = acquireSessionScannerWorkerMode();
    try {
      await cleanup();
      expect(isSessionScannerWorkerEnabled()).toBe(true);
      expect(hasActiveSessionScannerWorkerOwners()).toBe(true);
    } finally {
      otherRelease();
    }
    expect(isSessionScannerWorkerEnabled()).toBe(false);
  });

  it('does not shut down workers while an overlapping owner still holds worker mode', async () => {
    const cleanupA = acquireSessionScannerWorkerLifecycle();
    const cleanupB = acquireSessionScannerWorkerLifecycle();

    expect(isSessionScannerWorkerEnabled()).toBe(true);

    await cleanupA();
    expect(isSessionScannerWorkerEnabled()).toBe(true);

    await cleanupB();
    expect(isSessionScannerWorkerEnabled()).toBe(false);
  });

  const nativeBinary = resolveSessionScanner();

  it.skipIf(!nativeBinary)(
    'reuses a single real qwen-session-scan worker across scans and leaves zero residual process after release',
    async () => {
      const dir = fs.mkdtempSync(
        path.join(os.tmpdir(), 'qwen-worker-lifecycle-'),
      );
      tempDirs.push(dir);
      const fixture = createChatsFixture(dir);

      const cleanupA = acquireSessionScannerWorkerLifecycle();
      const cleanupB = acquireSessionScannerWorkerLifecycle();

      // Acquiring worker mode alone must not eagerly spawn a worker process.
      expect(
        getSessionScannerWorkerStatsForTesting(nativeBinary!),
      ).toBeUndefined();

      const catalog = await scanCatalogWithRust(fixture.chatsDir, {
        maxFiles: 20,
      });
      const fingerprint = await fingerprintCatalogDirWithRust(
        fixture.chatsDir,
        {
          maxFiles: 20,
        },
      );
      const promptTimes = await scanSessionPromptTimesBatchWithRust(
        [
          {
            key: 'k1',
            filePath: fixture.sessionFile,
            expectedSessionId: fixture.sessionId,
            expectedSize: fixture.size,
          },
        ],
        { maxLineBytes: 1024 * 1024, maxIndexBytes: 16 * 1024 * 1024 },
      );

      expect(catalog?.entries).toHaveLength(1);
      expect(fingerprint?.kind).toBe('fingerprinted');
      expect(promptTimes?.get('k1')?.status).toBe('ok');

      const statsAfterScans = getSessionScannerWorkerStatsForTesting(
        nativeBinary!,
      ) as SessionScannerWorkerStats | undefined;
      expect(statsAfterScans?.alive).toBe(true);
      expect(statsAfterScans?.spawnCount).toBe(1);
      expect(statsAfterScans?.completedRequests).toBe(3);
      const workerPid = statsAfterScans?.pid;
      expect(workerPid).toBeTruthy();
      expect(isPidAlive(workerPid!)).toBe(true);

      // Releasing one overlapping owner keeps the live worker alive.
      await cleanupA();
      expect(isSessionScannerWorkerEnabled()).toBe(true);
      expect(isPidAlive(workerPid!)).toBe(true);

      // Releasing the final owner disables worker mode and terminates the child.
      await cleanupB();
      expect(isSessionScannerWorkerEnabled()).toBe(false);
      expect(getSessionScannerWorkerStatsForTesting()).toEqual([]);
      expect(isPidAlive(workerPid!)).toBe(false);
    },
  );

  it.skipIf(!nativeBinary)(
    'shuts down the worker on final owner release even when QWEN_SESSION_SCAN_WORKER=1 forces worker mode',
    async () => {
      process.env['QWEN_SESSION_SCAN_WORKER'] = '1';
      const dir = fs.mkdtempSync(
        path.join(os.tmpdir(), 'qwen-worker-lifecycle-forced-'),
      );
      tempDirs.push(dir);
      const fixture = createChatsFixture(dir);

      const cleanup = acquireSessionScannerWorkerLifecycle();
      const fingerprint = await fingerprintCatalogDirWithRust(
        fixture.chatsDir,
        {
          maxFiles: 20,
        },
      );
      expect(fingerprint?.kind).toBe('fingerprinted');

      const statsBefore = getSessionScannerWorkerStatsForTesting(
        nativeBinary!,
      ) as SessionScannerWorkerStats | undefined;
      expect(statsBefore?.alive).toBe(true);
      const workerPid = statsBefore?.pid;
      expect(workerPid).toBeTruthy();
      expect(isPidAlive(workerPid!)).toBe(true);

      await cleanup();
      expect(hasActiveSessionScannerWorkerOwners()).toBe(false);
      expect(getSessionScannerWorkerStatsForTesting()).toEqual([]);
      expect(isPidAlive(workerPid!)).toBe(false);
    },
  );
});
