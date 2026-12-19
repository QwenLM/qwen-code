/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  flushPersistedTranscriptWrites,
  getPendingPersistedTranscriptWriteCountForTest,
  resetPersistedTranscriptWriteSchedulerForTest,
  schedulePersistedTranscriptWrite,
  setPersistedTranscriptWriteDebounceMsForTest,
  type PersistedWriteTask,
} from './session-transcript-persist-scheduler.js';

const RUNTIME_DIR = '/runtime';

function makeTask(
  lastUpdated: string,
  run: () => Promise<unknown>,
): PersistedWriteTask {
  return {
    snapshotSize: 100,
    lastUpdated,
    fileIdentityKey: '7:8',
    run,
  };
}

function scheduleIndex(task: PersistedWriteTask, filePath: string): void {
  schedulePersistedTranscriptWrite({
    runtimeBaseDir: RUNTIME_DIR,
    filePath,
    kind: 'index',
    task,
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  resetPersistedTranscriptWriteSchedulerForTest();
});

afterEach(() => {
  resetPersistedTranscriptWriteSchedulerForTest();
  vi.useRealTimers();
});

describe('persisted transcript write scheduler debounce timer', () => {
  it('coalesces continuous appends and forces a drain at the 4x debounce maxWait ceiling', async () => {
    setPersistedTranscriptWriteDebounceMsForTest(5000);
    let writes = 0;
    let persistedLabel = '';
    const taskFor = (t: number): PersistedWriteTask =>
      makeTask(new Date(t).toISOString(), async () => {
        writes += 1;
        persistedLabel = `t-${t}`;
      });

    // Continuous activity every 1s: a pure debounce would defer forever.
    for (let t = 0; t <= 19_000; t += 1000) {
      scheduleIndex(taskFor(t), '/chats/a.jsonl');
      await vi.advanceTimersByTimeAsync(t === 19_000 ? 999 : 1000);
    }
    expect(writes).toBe(0);
    expect(getPendingPersistedTranscriptWriteCountForTest()).toBe(1);

    // Crossing the 20s ceiling forces a drain despite uninterrupted appends.
    await vi.advanceTimersByTimeAsync(1);
    expect(writes).toBe(1);
    expect(persistedLabel).toBe('t-19000');
    expect(getPendingPersistedTranscriptWriteCountForTest()).toBe(0);

    // Keep appending well past 4x debounce; the next ceiling drains again.
    for (let t = 20_000; t <= 45_000; t += 1000) {
      scheduleIndex(taskFor(t), '/chats/a.jsonl');
      await vi.advanceTimersByTimeAsync(1000);
    }
    expect(writes).toBe(2);
    expect(persistedLabel).toBe('t-39000');
    expect(getPendingPersistedTranscriptWriteCountForTest()).toBe(1);

    await flushPersistedTranscriptWrites();
    expect(writes).toBe(3);
    expect(persistedLabel).toBe('t-45000');
    expect(getPendingPersistedTranscriptWriteCountForTest()).toBe(0);
  });

  it('scales the maxWait ceiling with the configured debounce (4x)', async () => {
    setPersistedTranscriptWriteDebounceMsForTest(100);
    let writes = 0;
    const task = makeTask('2026-12-18T00:00:00.000Z', async () => {
      writes += 1;
    });
    for (let t = 0; t <= 375; t += 25) {
      scheduleIndex(task, '/chats/b.jsonl');
      await vi.advanceTimersByTimeAsync(t === 375 ? 24 : 25);
    }
    expect(writes).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(writes).toBe(1);
  });

  it('keeps the newer snapshot when an older one arrives late for the same file identity', async () => {
    setPersistedTranscriptWriteDebounceMsForTest(5000);
    const dir = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'persist-scheduler-stale-'),
    );
    try {
      const newerFirstPath = path.join(dir, 'newer-first.jsonl');
      const olderFirstPath = path.join(dir, 'older-first.jsonl');
      const writeSnapshot =
        (filePath: string, label: string): (() => Promise<void>) =>
        async () => {
          await fsp.writeFile(filePath, label, 'utf8');
        };

      // Newer scheduled first, older arrives late (out-of-order index builds).
      scheduleIndex(
        makeTask(
          '2026-12-18T00:00:02.000Z',
          writeSnapshot(newerFirstPath, 'newer'),
        ),
        newerFirstPath,
      );
      scheduleIndex(
        makeTask(
          '2026-12-18T00:00:01.000Z',
          writeSnapshot(newerFirstPath, 'older'),
        ),
        newerFirstPath,
      );
      // Control: older first, newer arrives late -> newer still wins.
      scheduleIndex(
        makeTask(
          '2026-12-18T00:00:01.000Z',
          writeSnapshot(olderFirstPath, 'older'),
        ),
        olderFirstPath,
      );
      scheduleIndex(
        makeTask(
          '2026-12-18T00:00:02.000Z',
          writeSnapshot(olderFirstPath, 'newer'),
        ),
        olderFirstPath,
      );

      await flushPersistedTranscriptWrites();
      expect(await fsp.readFile(newerFirstPath, 'utf8')).toBe('newer');
      expect(await fsp.readFile(olderFirstPath, 'utf8')).toBe('newer');
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });
});
