/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { persistedTranscriptTurnProjectionCachePath } from './session-transcript-index-cache.js';
import {
  SessionTranscriptReader,
  flushPersistedTranscriptIndexWrites,
  getSessionTranscriptPersistedIndexCachePathForTest,
  resetSessionTranscriptIndexCacheForTest,
  setSessionTranscriptCooperativeReadBudgetForTest,
  setSessionTranscriptIndexBuildCompleteHookForTest,
  setSessionTranscriptPersistedIndexCacheMinBytesForTest,
  setSessionTranscriptPersistedIndexWriteDebounceMsForTest,
  setSessionTranscriptSelectedLineReadHookForTest,
} from './session-transcript-reader.js';

async function writeMultiTurnTranscript(
  workspaceCwd: string,
  runtimeBaseDir: string,
  sessionId: string,
  turnCount: number,
): Promise<string> {
  const reader = new SessionTranscriptReader(
    workspaceCwd,
    undefined,
    runtimeBaseDir,
  );
  const filePath = reader.getSessionFilePath(sessionId);
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const lines: string[] = [];
  let prev: string | null = null;
  for (let i = 0; i < turnCount; i++) {
    const u = `u-${i}`;
    const a = `a-${i}`;
    lines.push(
      JSON.stringify({
        uuid: u,
        parentUuid: prev,
        sessionId,
        timestamp: new Date(Date.UTC(2026, 11, 19, 0, 0, i * 2)).toISOString(),
        type: 'user',
        cwd: workspaceCwd,
        version: '0.30.6',
        message: { role: 'user', parts: [{ text: `user prompt ${i}` }] },
      }),
    );
    lines.push(
      JSON.stringify({
        uuid: a,
        parentUuid: u,
        sessionId,
        timestamp: new Date(
          Date.UTC(2026, 11, 19, 0, 0, i * 2 + 1),
        ).toISOString(),
        type: 'assistant',
        cwd: workspaceCwd,
        version: '0.30.6',
        message: { role: 'model', parts: [{ text: `assistant reply ${i}` }] },
      }),
    );
    prev = a;
  }
  await fs.writeFile(filePath, `${lines.join('\n')}\n`, 'utf8');
  return filePath;
}

// The caller's promise rejects while the shared build task keeps running, so an
// immediate flush/stat races its persistence. Wait for either cache file to
// appear (returning early when it does) before asserting absence.
async function settleDetachedPersistedWrites(
  paths: readonly string[],
  budgetMs = 1200,
): Promise<void> {
  const deadline = Date.now() + budgetMs;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25));
    await flushPersistedTranscriptIndexWrites();
    for (const candidate of paths) {
      try {
        await fs.stat(candidate);
        return;
      } catch {
        // Not persisted yet.
      }
    }
  }
}

describe('SessionTranscriptReader signal propagation on record reads and index admission', () => {
  let tmpDir: string;
  let workspaceCwd: string;
  let runtimeBaseDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-reader-abort-'));
    workspaceCwd = path.join(tmpDir, 'workspace');
    runtimeBaseDir = path.join(tmpDir, 'runtime');
    await fs.mkdir(workspaceCwd, { recursive: true });
    await fs.mkdir(runtimeBaseDir, { recursive: true });
    resetSessionTranscriptIndexCacheForTest();
    setSessionTranscriptPersistedIndexWriteDebounceMsForTest(0);
    vi.stubEnv('QWEN_DISABLE_RUST_TRANSCRIPT_INDEX', '1');
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    resetSessionTranscriptIndexCacheForTest();
    await flushPersistedTranscriptIndexWrites();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('aborts mid-forEachAggregatedRecord during warm-index readPage and readTurnIndexPage', async () => {
    const sessionId = '11111111-1111-4111-8111-111111111111';
    await writeMultiTurnTranscript(workspaceCwd, runtimeBaseDir, sessionId, 20);
    const reader = new SessionTranscriptReader(
      workspaceCwd,
      undefined,
      runtimeBaseDir,
    );

    // Warm the full in-memory index first via a normal forward readPage.
    const warm = await reader.readPage(sessionId, { limit: 2 });
    expect(warm.records).toHaveLength(2);

    // 1. Abort readPage mid-record-read (after 2 yields).
    const pageAc = new AbortController();
    let pageYields = 0;
    setSessionTranscriptCooperativeReadBudgetForTest(1, 0, () => {
      pageYields += 1;
      if (pageYields === 2) {
        pageAc.abort(new DOMException('page client gone', 'AbortError'));
      }
    });
    await expect(
      reader.readPage(sessionId, {
        limit: 40,
        signal: pageAc.signal,
      }),
    ).rejects.toThrow('page client gone');
    expect(pageYields).toBe(2);

    // 2. Abort readTurnIndexPage (warm full-index path -> forEachAggregatedRecord) mid-preview-read.
    // Pin exact selected-line read count (2, not 3) to verify signal propagation stops before reading another record.
    const turnAc = new AbortController();
    let turnYields = 0;
    let turnLineReads = 0;
    setSessionTranscriptSelectedLineReadHookForTest(() => {
      turnLineReads += 1;
    });
    setSessionTranscriptCooperativeReadBudgetForTest(1, 0, () => {
      turnYields += 1;
      if (turnYields === 2) {
        turnAc.abort(new DOMException('turn client gone', 'AbortError'));
      }
    });
    await expect(
      reader.readTurnIndexPage(sessionId, {
        limit: 20,
        signal: turnAc.signal,
      }),
    ).rejects.toThrow('turn client gone');
    expect(turnYields).toBe(2);
    expect(turnLineReads).toBe(2);
  });

  it('aborts after index build completion without admitting to memory or persisting disk caches', async () => {
    const sessionId = '33333333-3333-4333-8333-333333333333';
    const filePath = await writeMultiTurnTranscript(
      workspaceCwd,
      runtimeBaseDir,
      sessionId,
      10,
    );
    setSessionTranscriptPersistedIndexCacheMinBytesForTest(0);
    const reader = new SessionTranscriptReader(
      workspaceCwd,
      undefined,
      runtimeBaseDir,
    );
    const ac = new AbortController();
    setSessionTranscriptIndexBuildCompleteHookForTest(() => {
      ac.abort(new DOMException('after-build abort', 'AbortError'));
    });

    await expect(
      reader.readPage(sessionId, {
        limit: 6,
        direction: 'backward',
        signal: ac.signal,
      }),
    ).rejects.toThrow('after-build abort');

    const idxCachePath = getSessionTranscriptPersistedIndexCachePathForTest(
      runtimeBaseDir,
      filePath,
    );
    const projCachePath = persistedTranscriptTurnProjectionCachePath(
      runtimeBaseDir,
      filePath,
    );
    await settleDetachedPersistedWrites([idxCachePath, projCachePath]);
    await expect(fs.stat(idxCachePath)).rejects.toThrow();
    await expect(fs.stat(projCachePath)).rejects.toThrow();
  });

  it('aborts cold index build without persisting disk index or turn projection caches', async () => {
    const sessionId = '22222222-2222-4222-8222-222222222222';
    const filePath = await writeMultiTurnTranscript(
      workspaceCwd,
      runtimeBaseDir,
      sessionId,
      25,
    );
    setSessionTranscriptPersistedIndexCacheMinBytesForTest(0);

    const reader = new SessionTranscriptReader(
      workspaceCwd,
      undefined,
      runtimeBaseDir,
    );
    const ac = new AbortController();
    let yields = 0;
    setSessionTranscriptCooperativeReadBudgetForTest(1, 0, () => {
      yields += 1;
      if (yields === 3) {
        ac.abort(new DOMException('cold build cancelled', 'AbortError'));
      }
    });

    await expect(
      reader.readPage(sessionId, {
        limit: 10,
        direction: 'backward',
        signal: ac.signal,
      }),
    ).rejects.toThrow('cold build cancelled');
    await flushPersistedTranscriptIndexWrites();

    const idxCachePath = getSessionTranscriptPersistedIndexCachePathForTest(
      runtimeBaseDir,
      filePath,
    );
    const projCachePath = persistedTranscriptTurnProjectionCachePath(
      runtimeBaseDir,
      filePath,
    );
    await expect(fs.stat(idxCachePath)).rejects.toThrow();
    await expect(fs.stat(projCachePath)).rejects.toThrow();

    // Subsequent normal read succeeds cleanly and builds & persists the cache.
    setSessionTranscriptCooperativeReadBudgetForTest(
      1024 * 1024,
      1000,
      undefined,
    );
    const ok = await reader.readPage(sessionId, {
      limit: 6,
      direction: 'backward',
    });
    expect(ok.records).toHaveLength(6);
    await flushPersistedTranscriptIndexWrites();
    expect((await fs.stat(idxCachePath)).isFile()).toBe(true);
    expect((await fs.stat(projCachePath)).isFile()).toBe(true);
  });
});
