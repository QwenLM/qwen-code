/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import { mkdtemp, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Storage } from '../config/storage.js';
import type { SessionMetrics } from '../telemetry/uiTelemetry.js';
import {
  commitUsageBeforeTranscriptDeletion,
  persistSessionUsage,
  persistUsageBeforeTranscriptDeletion,
  prepareUsageBeforeTranscriptDeletion,
  type UsageSummaryRecord,
} from './usageHistoryService.js';
import {
  getUsageCoverageIndexStatsForTesting,
  isTranscriptAlreadyCovered,
  isTranscriptCoveredInUsageHistoryAsync,
  isTranscriptCoveredInUsageHistorySync,
  resetUsageCoverageIndexCacheForTesting,
  setUsageCoverageIndexLimitsForTesting,
} from './usage-coverage-index.js';
import { resetPersistedUsageHistoryIncrementalCacheForTesting } from './usage-record-incremental-cache.js';

function makeRecord(
  overrides: Partial<UsageSummaryRecord> & { sessionId: string },
): UsageSummaryRecord {
  const startTime = overrides.startTime ?? Date.parse('2026-12-23T10:00:00Z');
  const timestamp = overrides.timestamp ?? Date.parse('2026-12-23T10:01:00Z');
  return {
    version: 1,
    timestamp,
    startTime,
    project: '/salvage/project',
    durationMs: timestamp - startTime,
    models: {
      'qwen-max': {
        requests: 1,
        inputTokens: 100,
        outputTokens: 20,
        cachedTokens: 0,
        thoughtsTokens: 0,
        totalTokens: 120,
      },
    },
    tools: { totalCalls: 0, totalSuccess: 0, totalFail: 0, byName: {} },
    files: { linesAdded: 0, linesRemoved: 0 },
    ...overrides,
  };
}

function makeTranscriptFile(
  root: string,
  sessionId: string,
  project = '/salvage/project',
  startIso = '2026-12-23T10:00:00.000Z',
  endIso = '2026-12-23T10:00:30.000Z',
): string {
  const dir = path.join(root, 'projects', 'salvage-proj', 'chats');
  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, `${sessionId}.jsonl`);
  const lines = [
    JSON.stringify({
      uuid: 'u1',
      parentUuid: null,
      sessionId,
      cwd: project,
      timestamp: startIso,
      type: 'user',
      message: { role: 'user', parts: [{ text: 'hi' }] },
    }),
    JSON.stringify({
      uuid: 'u2',
      parentUuid: 'u1',
      sessionId,
      cwd: project,
      timestamp: endIso,
      type: 'system',
      subtype: 'ui_telemetry',
      systemPayload: {
        uiEvent: {
          'event.name': 'qwen-code.api_response',
          'event.timestamp': endIso,
          model: 'qwen-max',
          duration_ms: 10,
          input_token_count: 80,
          output_token_count: 20,
          cached_content_token_count: 0,
          thoughts_token_count: 0,
          total_token_count: 100,
        },
      },
    }),
  ];
  fs.writeFileSync(filePath, `${lines.join('\n')}\n`, 'utf8');
  return filePath;
}

function minimalMetrics(): SessionMetrics {
  return {
    models: {
      'qwen-max': {
        api: { totalRequests: 1, totalErrors: 0, totalLatencyMs: 10 },
        tokens: {
          prompt: 80,
          candidates: 20,
          total: 100,
          cached: 0,
          thoughts: 0,
        },
        bySource: {},
      },
    },
    tools: {
      totalCalls: 0,
      totalSuccess: 0,
      totalFail: 0,
      totalDurationMs: 0,
      totalDecisions: {
        accept: 0,
        reject: 0,
        modify: 0,
        auto_accept: 0,
      },
      byName: {},
    },
    files: { totalLinesAdded: 0, totalLinesRemoved: 0 },
  };
}

describe('usage salvage incremental coverage index', () => {
  let homeDir: string;
  let usageFile: string;

  beforeEach(async () => {
    homeDir = await mkdtemp(path.join(tmpdir(), 'qwen-usage-cov-'));
    usageFile = path.join(homeDir, 'usage_record.jsonl');
    vi.spyOn(Storage, 'getGlobalQwenDir').mockReturnValue(homeDir);
    resetUsageCoverageIndexCacheForTesting();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    resetUsageCoverageIndexCacheForTesting();
    await rm(homeDir, { recursive: true, force: true });
  });

  it('reuses the warmed coverage index in commit without fs.readFileSync or repeated full rebuilds', async () => {
    // Seed an existing history ledger with 20 unrelated sessions.
    const seed = Array.from({ length: 20 }, (_, i) =>
      JSON.stringify(makeRecord({ sessionId: `seed-${i}`, runScoped: true })),
    );
    await writeFile(usageFile, `${seed.join('\n')}\n`, 'utf8');

    const t1 = makeTranscriptFile(homeDir, 'sess-fast-1');
    const t2 = makeTranscriptFile(homeDir, 'sess-fast-2');

    const readFileSyncSpy = vi.spyOn(fs, 'readFileSync');

    const p1 = await prepareUsageBeforeTranscriptDeletion(t1);
    expect(p1).not.toBeNull();
    expect(getUsageCoverageIndexStatsForTesting().fullRebuilds).toBe(1);

    // Commit immediately hits the warm index with zero full rebuilds and zero fs.readFileSync.
    readFileSyncSpy.mockClear();
    expect(commitUsageBeforeTranscriptDeletion(p1!)).toBe(true);
    expect(readFileSyncSpy).not.toHaveBeenCalled();
    expect(getUsageCoverageIndexStatsForTesting()).toMatchObject({
      fullRebuilds: 1,
      exactHits: 1,
    });

    // Next deletion only reads the single appended tail record incrementally.
    const p2 = await prepareUsageBeforeTranscriptDeletion(t2);
    expect(p2).not.toBeNull();
    expect(getUsageCoverageIndexStatsForTesting()).toMatchObject({
      fullRebuilds: 1,
      incrementalReads: 1,
    });

    readFileSyncSpy.mockClear();
    expect(commitUsageBeforeTranscriptDeletion(p2!)).toBe(true);
    expect(readFileSyncSpy).not.toHaveBeenCalled();
    expect(getUsageCoverageIndexStatsForTesting()).toMatchObject({
      fullRebuilds: 1,
      exactHits: 2,
      incrementalReads: 1,
    });
  });

  it('reads only the appended tail and anchors during incremental checks', async () => {
    const seed = Array.from({ length: 20 }, (_, i) =>
      JSON.stringify(makeRecord({ sessionId: `seed-${i}`, runScoped: true })),
    );
    await writeFile(usageFile, `${seed.join('\n')}\n`, 'utf8');
    const appended = makeRecord({
      sessionId: 'sess-tail-read',
      startTime: Date.parse('2026-12-23T10:00:00Z') + 5_000_000,
      timestamp: Date.parse('2026-12-23T10:01:00Z') + 5_000_000,
      runScoped: true,
    });
    const appended2 = makeRecord({
      sessionId: 'sess-tail-read-2',
      startTime: Date.parse('2026-12-23T10:00:00Z') + 6_000_000,
      timestamp: Date.parse('2026-12-23T10:01:00Z') + 6_000_000,
      runScoped: true,
    });
    const appendedLine = `${JSON.stringify(appended)}\n`;
    const appended2Line = `${JSON.stringify(appended2)}\n`;
    const anchorBytes = 128 + 256;

    expect(isTranscriptCoveredInUsageHistorySync(usageFile, appended)).toBe(
      false,
    );
    const readSyncSpy = vi.spyOn(fs, 'readSync');
    fs.appendFileSync(usageFile, appendedLine, 'utf8');
    readSyncSpy.mockClear();
    expect(isTranscriptCoveredInUsageHistorySync(usageFile, appended)).toBe(
      true,
    );
    const syncBytes = readSyncSpy.mock.calls.reduce((sum, call) => {
      const length = (call as unknown as unknown[])[3];
      return sum + (typeof length === 'number' ? length : 0);
    }, 0);
    expect(syncBytes).toBeGreaterThanOrEqual(Buffer.byteLength(appendedLine));
    expect(syncBytes).toBeLessThanOrEqual(
      Buffer.byteLength(appendedLine) + anchorBytes,
    );
    readSyncSpy.mockRestore();

    resetUsageCoverageIndexCacheForTesting();
    expect(
      await isTranscriptCoveredInUsageHistoryAsync(usageFile, appended),
    ).toBe(true);
    const originalOpen = fs.promises.open;
    let asyncBytes = 0;
    const openSpy = vi
      .spyOn(fs.promises, 'open')
      .mockImplementation(async (openPath, flags, mode) => {
        const handle = await originalOpen(openPath, flags, mode);
        return new Proxy(handle, {
          get(target, prop) {
            if (prop === 'read') {
              return async (
                buffer: Buffer,
                offset: number,
                length: number,
                position: number | null,
              ) => {
                const result = await target.read(
                  buffer,
                  offset,
                  length,
                  position,
                );
                asyncBytes += result.bytesRead;
                return result;
              };
            }
            const value = Reflect.get(target, prop, target);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });
      });
    fs.appendFileSync(usageFile, appended2Line, 'utf8');
    expect(
      await isTranscriptCoveredInUsageHistoryAsync(usageFile, appended2),
    ).toBe(true);
    expect(asyncBytes).toBeGreaterThanOrEqual(Buffer.byteLength(appended2Line));
    expect(asyncBytes).toBeLessThanOrEqual(
      Buffer.byteLength(appended2Line) + anchorBytes,
    );
    openSpy.mockRestore();
  });

  it('catches concurrent authoritative persistSessionUsage between prepare and commit via incremental tail read', async () => {
    await writeFile(
      usageFile,
      `${JSON.stringify(makeRecord({ sessionId: 'other', runScoped: true }))}\n`,
      'utf8',
    );
    const t = makeTranscriptFile(
      homeDir,
      'sess-race',
      '/salvage/project',
      '2026-12-23T10:00:10.000Z',
      '2026-12-23T10:00:40.000Z',
    );

    const prepared = await prepareUsageBeforeTranscriptDeletion(t);
    expect(prepared).not.toBeNull();
    expect(getUsageCoverageIndexStatsForTesting().fullRebuilds).toBe(1);

    // Authoritative run record lands before commit.
    persistSessionUsage({
      sessionId: 'sess-race',
      project: '/salvage/project',
      startTime: new Date('2026-12-23T10:00:00.000Z'),
      endTime: new Date('2026-12-23T10:01:00.000Z'),
      metrics: minimalMetrics(),
    });

    expect(commitUsageBeforeTranscriptDeletion(prepared!)).toBe(false);
    expect(getUsageCoverageIndexStatsForTesting()).toMatchObject({
      fullRebuilds: 1,
      incrementalReads: 1,
    });
    const lines = fs
      .readFileSync(usageFile, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as UsageSummaryRecord);
    expect(lines.filter((r) => r.sessionId === 'sess-race')).toHaveLength(1);
  });

  it('coalesces concurrent cold async checks into a single full rebuild (single-flight)', async () => {
    const seed = Array.from({ length: 200 }, (_, i) =>
      JSON.stringify(
        makeRecord({
          sessionId: `bulk-${i}`,
          runScoped: true,
          requestExecutionIds: Array.from(
            { length: 20 },
            (_, j) => `req-${i}-${j}`,
          ),
        }),
      ),
    );
    await writeFile(usageFile, `${seed.join('\n')}\n`, 'utf8');

    const targets = Array.from({ length: 12 }, (_, i) =>
      makeRecord({
        sessionId: i % 2 === 0 ? `bulk-${i}` : `missing-${i}`,
        runScoped: true,
      }),
    );

    const results = await Promise.all(
      targets.map((target) =>
        isTranscriptCoveredInUsageHistoryAsync(usageFile, target),
      ),
    );

    expect(results).toEqual(targets.map((_, i) => i % 2 === 0));
    const st = getUsageCoverageIndexStatsForTesting();
    expect(st.fullRebuilds).toBe(1);
    expect(st.coalescedWaits).toBeGreaterThanOrEqual(11);
  });

  it('catches up a coalesced waiter when a covering record is appended before the leader closes', async () => {
    const seed = makeRecord({ sessionId: 'coalesce-seed', runScoped: true });
    const appended = makeRecord({
      sessionId: 'coalesce-appended',
      runScoped: true,
    });
    await writeFile(usageFile, `${JSON.stringify(seed)}\n`, 'utf8');

    const originalOpen = fs.promises.open;
    let signalClose!: () => void;
    let releaseClose!: () => void;
    const closeEntered = new Promise<void>((resolve) => {
      signalClose = resolve;
    });
    const holdClose = new Promise<void>((resolve) => {
      releaseClose = resolve;
    });
    const openSpy = vi
      .spyOn(fs.promises, 'open')
      .mockImplementationOnce(async (openPath, flags, mode) => {
        const handle = await originalOpen(openPath, flags, mode);
        return new Proxy(handle, {
          get(target, prop) {
            if (prop === 'close') {
              return async () => {
                signalClose();
                await holdClose;
                return target.close();
              };
            }
            const value = Reflect.get(target, prop, target);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });
      });

    const leader = isTranscriptCoveredInUsageHistoryAsync(usageFile, seed);
    await closeEntered;
    fs.appendFileSync(usageFile, `${JSON.stringify(appended)}\n`, 'utf8');
    const waiter = isTranscriptCoveredInUsageHistoryAsync(usageFile, appended);
    releaseClose();

    await expect(leader).resolves.toBe(true);
    await expect(waiter).resolves.toBe(true);
    expect(getUsageCoverageIndexStatsForTesting()).toMatchObject({
      fullRebuilds: 1,
      coalescedWaits: 1,
      incrementalReads: 1,
    });
    openSpy.mockRestore();
  });

  it('invalidates and rebuilds on truncation, inode replacement, and same-size in-place rewrite', async () => {
    const recA = makeRecord({ sessionId: 'sess-a', runScoped: true });
    const recB = makeRecord({ sessionId: 'sess-b', runScoped: true });
    const lineA = `${JSON.stringify(recA)}\n`;
    const lineB = `${JSON.stringify(recB)}\n`;
    expect(Buffer.byteLength(lineA)).toBe(Buffer.byteLength(lineB));

    await writeFile(usageFile, lineA, 'utf8');
    expect(isTranscriptCoveredInUsageHistorySync(usageFile, recA)).toBe(true);
    expect(getUsageCoverageIndexStatsForTesting().fullRebuilds).toBe(1);

    // 1. Same-size in-place rewrite with preserved mtime (defeats pure stat check; caught by head/tail anchor).
    const beforeStat = fs.statSync(usageFile);
    await writeFile(usageFile, lineB, 'utf8');
    await utimes(usageFile, beforeStat.atime, beforeStat.mtime);
    expect(isTranscriptCoveredInUsageHistorySync(usageFile, recA)).toBe(false);
    expect(isTranscriptCoveredInUsageHistorySync(usageFile, recB)).toBe(true);
    expect(getUsageCoverageIndexStatsForTesting().fullRebuilds).toBe(2);

    // 2. Atomic rename (inode replacement) with different content.
    const tmp = path.join(homeDir, 'usage_record.jsonl.new');
    await writeFile(tmp, lineA, 'utf8');
    fs.renameSync(tmp, usageFile);
    expect(isTranscriptCoveredInUsageHistorySync(usageFile, recA)).toBe(true);
    expect(isTranscriptCoveredInUsageHistorySync(usageFile, recB)).toBe(false);
    expect(getUsageCoverageIndexStatsForTesting().fullRebuilds).toBe(3);

    // 3. Truncation to empty file.
    fs.truncateSync(usageFile, 0);
    expect(isTranscriptCoveredInUsageHistorySync(usageFile, recA)).toBe(false);
    expect(getUsageCoverageIndexStatsForTesting().fullRebuilds).toBe(4);
  });

  it('detects in-place head or tail prefix mutation even when the file also grows (anchor verification)', async () => {
    const shortLine = (sessionId: string) =>
      `${JSON.stringify({
        version: 1,
        sessionId,
        timestamp: 200,
        startTime: 100,
        project: '/p',
        durationMs: 100,
        models: {},
        tools: { totalCalls: 0, totalSuccess: 0, totalFail: 0, byName: {} },
        files: { linesAdded: 0, linesRemoved: 0 },
        runScoped: true,
      })}\n`;

    const recHead = makeRecord({
      sessionId: 'sess-head-1',
      project: '/p',
      startTime: 100,
      timestamp: 200,
      runScoped: true,
    });
    const recHeadAlt = makeRecord({
      sessionId: 'sess-head-2',
      project: '/p',
      startTime: 100,
      timestamp: 200,
      runScoped: true,
    });
    const recTail = makeRecord({
      sessionId: 'sess-tail-1',
      project: '/p',
      startTime: 100,
      timestamp: 200,
      runScoped: true,
    });
    const recTailAlt = makeRecord({
      sessionId: 'sess-tail-2',
      project: '/p',
      startTime: 100,
      timestamp: 200,
      runScoped: true,
    });
    const recAppended = makeRecord({
      sessionId: 'sess-appe-1',
      project: '/p',
      startTime: 100,
      timestamp: 200,
      runScoped: true,
    });

    const lineHead = shortLine('sess-head-1');
    const lineHeadAlt = shortLine('sess-head-2');
    const linePad = shortLine('sess-pad-00') + shortLine('sess-pad-01');
    const lineTail = shortLine('sess-tail-1');
    const lineTailAlt = shortLine('sess-tail-2');
    // Each short line is < 256 bytes so lineTail sits wholly inside the
    // 256-byte tail anchor while lineHead sits inside the 128-byte head anchor.
    expect(Buffer.byteLength(lineTail)).toBeLessThan(256);
    expect(Buffer.byteLength(lineHead)).toBe(Buffer.byteLength(lineHeadAlt));
    expect(Buffer.byteLength(lineTail)).toBe(Buffer.byteLength(lineTailAlt));

    await writeFile(usageFile, lineHead + linePad + lineTail, 'utf8');
    expect(isTranscriptCoveredInUsageHistorySync(usageFile, recHead)).toBe(
      true,
    );
    expect(getUsageCoverageIndexStatsForTesting().fullRebuilds).toBe(1);

    // 1. Mutate head bytes in-place AND append so `size > parsedBytes` routes
    //    through `incremental`; only the head anchor catches the prefix rewrite.
    const fd1 = fs.openSync(usageFile, 'r+');
    try {
      fs.writeSync(fd1, Buffer.from(lineHeadAlt, 'utf8'), 0, undefined, 0);
    } finally {
      fs.closeSync(fd1);
    }
    const lineApp1 = shortLine('sess-appe-1');
    fs.appendFileSync(usageFile, lineApp1, 'utf8');

    expect(isTranscriptCoveredInUsageHistorySync(usageFile, recHead)).toBe(
      false,
    );
    expect(isTranscriptCoveredInUsageHistorySync(usageFile, recHeadAlt)).toBe(
      true,
    );
    expect(isTranscriptCoveredInUsageHistorySync(usageFile, recAppended)).toBe(
      true,
    );
    expect(getUsageCoverageIndexStatsForTesting().fullRebuilds).toBe(2);

    // 2. Now mutate the last line (wholly inside the 256-byte tail anchor, far
    //    past the 128-byte head anchor) AND append another line; only the tail
    //    anchor catches this rewrite.
    const app1Offset =
      Buffer.byteLength(lineHeadAlt) +
      Buffer.byteLength(linePad) +
      Buffer.byteLength(lineTail);
    const fd2 = fs.openSync(usageFile, 'r+');
    try {
      fs.writeSync(
        fd2,
        Buffer.from(lineTailAlt, 'utf8'),
        0,
        undefined,
        app1Offset,
      );
    } finally {
      fs.closeSync(fd2);
    }
    const lineApp2 = shortLine('sess-appe-2');
    fs.appendFileSync(usageFile, lineApp2, 'utf8');

    expect(isTranscriptCoveredInUsageHistorySync(usageFile, recAppended)).toBe(
      false,
    );
    expect(isTranscriptCoveredInUsageHistorySync(usageFile, recTailAlt)).toBe(
      true,
    );
    expect(isTranscriptCoveredInUsageHistorySync(usageFile, recTail)).toBe(
      true,
    );
    expect(getUsageCoverageIndexStatsForTesting().fullRebuilds).toBe(3);
  });

  it('detects in-place head or tail mutation plus growth on the async path', async () => {
    const shortLine = (sessionId: string) =>
      `${JSON.stringify({
        version: 1,
        sessionId,
        timestamp: 200,
        startTime: 100,
        project: '/p',
        durationMs: 100,
        models: {},
        tools: { totalCalls: 0, totalSuccess: 0, totalFail: 0, byName: {} },
        files: { linesAdded: 0, linesRemoved: 0 },
        runScoped: true,
      })}\n`;
    const recHead = makeRecord({
      sessionId: 'sess-head-1',
      project: '/p',
      startTime: 100,
      timestamp: 200,
      runScoped: true,
    });
    const recHeadAlt = makeRecord({
      sessionId: 'sess-head-2',
      project: '/p',
      startTime: 100,
      timestamp: 200,
      runScoped: true,
    });
    const recTail = makeRecord({
      sessionId: 'sess-tail-1',
      project: '/p',
      startTime: 100,
      timestamp: 200,
      runScoped: true,
    });
    const recTailAlt = makeRecord({
      sessionId: 'sess-tail-2',
      project: '/p',
      startTime: 100,
      timestamp: 200,
      runScoped: true,
    });
    const recAppended = makeRecord({
      sessionId: 'sess-appe-1',
      project: '/p',
      startTime: 100,
      timestamp: 200,
      runScoped: true,
    });

    const lineHead = shortLine('sess-head-1');
    const lineHeadAlt = shortLine('sess-head-2');
    const linePad = shortLine('sess-pad-00') + shortLine('sess-pad-01');
    const lineTail = shortLine('sess-tail-1');
    const lineTailAlt = shortLine('sess-tail-2');
    await writeFile(usageFile, lineHead + linePad + lineTail, 'utf8');
    expect(
      await isTranscriptCoveredInUsageHistoryAsync(usageFile, recHead),
    ).toBe(true);
    expect(getUsageCoverageIndexStatsForTesting().fullRebuilds).toBe(1);

    const fd1 = fs.openSync(usageFile, 'r+');
    try {
      fs.writeSync(fd1, Buffer.from(lineHeadAlt, 'utf8'), 0, undefined, 0);
    } finally {
      fs.closeSync(fd1);
    }
    const lineApp1 = shortLine('sess-appe-1');
    fs.appendFileSync(usageFile, lineApp1, 'utf8');

    expect(
      await isTranscriptCoveredInUsageHistoryAsync(usageFile, recHead),
    ).toBe(false);
    expect(
      await isTranscriptCoveredInUsageHistoryAsync(usageFile, recHeadAlt),
    ).toBe(true);
    expect(
      await isTranscriptCoveredInUsageHistoryAsync(usageFile, recAppended),
    ).toBe(true);
    expect(getUsageCoverageIndexStatsForTesting().fullRebuilds).toBe(2);

    const app1Offset =
      Buffer.byteLength(lineHeadAlt) +
      Buffer.byteLength(linePad) +
      Buffer.byteLength(lineTail);
    const fd2 = fs.openSync(usageFile, 'r+');
    try {
      fs.writeSync(
        fd2,
        Buffer.from(lineTailAlt, 'utf8'),
        0,
        undefined,
        app1Offset,
      );
    } finally {
      fs.closeSync(fd2);
    }
    const lineApp2 = shortLine('sess-appe-2');
    fs.appendFileSync(usageFile, lineApp2, 'utf8');

    expect(
      await isTranscriptCoveredInUsageHistoryAsync(usageFile, recAppended),
    ).toBe(false);
    expect(
      await isTranscriptCoveredInUsageHistoryAsync(usageFile, recTailAlt),
    ).toBe(true);
    expect(
      await isTranscriptCoveredInUsageHistoryAsync(usageFile, recTail),
    ).toBe(true);
    expect(getUsageCoverageIndexStatsForTesting().fullRebuilds).toBe(3);
  });

  it('revalidates anchors when the file grows and is rewritten between stat checks', async () => {
    const shortLine = (sessionId: string) =>
      `${JSON.stringify({
        version: 1,
        sessionId,
        timestamp: 200,
        startTime: 100,
        project: '/p',
        durationMs: 100,
        models: {},
        tools: { totalCalls: 0, totalSuccess: 0, totalFail: 0, byName: {} },
        files: { linesAdded: 0, linesRemoved: 0 },
        runScoped: true,
      })}\n`;
    const recHead = makeRecord({
      sessionId: 'sess-head-1',
      project: '/p',
      startTime: 100,
      timestamp: 200,
      runScoped: true,
    });
    const recHeadAlt = makeRecord({
      sessionId: 'sess-head-2',
      project: '/p',
      startTime: 100,
      timestamp: 200,
      runScoped: true,
    });
    const recNew = makeRecord({
      sessionId: 'sess-appe-2',
      project: '/p',
      startTime: 100,
      timestamp: 200,
      runScoped: true,
    });
    const lineHead = shortLine('sess-head-1');
    const lineHeadAlt = shortLine('sess-head-2');
    const linePad = shortLine('sess-pad-00') + shortLine('sess-pad-01');
    const lineTail = shortLine('sess-tail-1');
    const lineAppend = shortLine('sess-appe-1');
    const lineNew = shortLine('sess-appe-2');

    await writeFile(usageFile, lineHead + linePad + lineTail, 'utf8');
    expect(isTranscriptCoveredInUsageHistorySync(usageFile, recHead)).toBe(
      true,
    );
    // Append before the call so the call enters incremental mode; then
    // rewrite the head and append again between the in-call before/after stats.
    fs.appendFileSync(usageFile, lineAppend, 'utf8');
    const originalFstat = fs.fstatSync;
    let calls = 0;
    const fstatSpy = vi
      .spyOn(fs, 'fstatSync')
      .mockImplementation((fd, opts) => {
        calls++;
        // Call #1 is the caller's isFile() probe, #2 is refresh's before stat,
        // and #3 is refresh's after stat: mutate between scan and revalidation.
        if (calls === 3) {
          const fd2 = fs.openSync(usageFile, 'r+');
          try {
            fs.writeSync(
              fd2,
              Buffer.from(lineHeadAlt, 'utf8'),
              0,
              undefined,
              0,
            );
          } finally {
            fs.closeSync(fd2);
          }
          fs.appendFileSync(usageFile, lineNew, 'utf8');
        }
        return originalFstat(fd, opts);
      });

    expect(isTranscriptCoveredInUsageHistorySync(usageFile, recHeadAlt)).toBe(
      true,
    );
    expect(isTranscriptCoveredInUsageHistorySync(usageFile, recHead)).toBe(
      false,
    );
    expect(isTranscriptCoveredInUsageHistorySync(usageFile, recNew)).toBe(true);
    fstatSpy.mockRestore();
    expect(getUsageCoverageIndexStatsForTesting()).toMatchObject({
      fullRebuilds: 2,
      incrementalReads: 0,
    });
  });

  it('accepts growth between stat checks when cached anchors still match', async () => {
    const shortLine = (sessionId: string) =>
      `${JSON.stringify({
        version: 1,
        sessionId,
        timestamp: 200,
        startTime: 100,
        project: '/p',
        durationMs: 100,
        models: {},
        tools: { totalCalls: 0, totalSuccess: 0, totalFail: 0, byName: {} },
        files: { linesAdded: 0, linesRemoved: 0 },
        runScoped: true,
      })}\n`;
    const recHead = makeRecord({
      sessionId: 'sess-head-1',
      project: '/p',
      startTime: 100,
      timestamp: 200,
      runScoped: true,
    });
    const recNew = makeRecord({
      sessionId: 'sess-appe-2',
      project: '/p',
      startTime: 100,
      timestamp: 200,
      runScoped: true,
    });
    const lineHead = shortLine('sess-head-1');
    const linePad = shortLine('sess-pad-00') + shortLine('sess-pad-01');
    const lineTail = shortLine('sess-tail-1');
    const lineAppend = shortLine('sess-appe-1');
    const lineNew = shortLine('sess-appe-2');

    await writeFile(usageFile, lineHead + linePad + lineTail, 'utf8');
    expect(isTranscriptCoveredInUsageHistorySync(usageFile, recHead)).toBe(
      true,
    );
    fs.appendFileSync(usageFile, lineAppend, 'utf8');
    const originalFstat = fs.fstatSync;
    let calls = 0;
    const fstatSpy = vi
      .spyOn(fs, 'fstatSync')
      .mockImplementation((fd, opts) => {
        calls++;
        if (calls === 3) {
          fs.appendFileSync(usageFile, lineNew, 'utf8');
        }
        return originalFstat(fd, opts);
      });

    expect(isTranscriptCoveredInUsageHistorySync(usageFile, recNew)).toBe(true);
    fstatSpy.mockRestore();
    expect(getUsageCoverageIndexStatsForTesting()).toMatchObject({
      fullRebuilds: 1,
      incrementalReads: 2,
    });
  });

  it('tolerates malformed, glued (}{), and newline-less trailing lines across incremental appends', async () => {
    const recGlued1 = makeRecord({
      sessionId: 'sess-glued-1',
      runScoped: true,
    });
    const recGlued2 = makeRecord({
      sessionId: 'sess-glued-2',
      runScoped: true,
    });
    const recTail = makeRecord({ sessionId: 'sess-tail', runScoped: true });
    // Truncated unrecoverable line (real production shape), followed by two
    // records glued on one physical line (`}{`), followed by a newline-less tail.
    const malformedLine =
      '{"version":1,"sessionId":"corrupt","files":{"linesAdded":1,"lin\n';
    const gluedLine = `${JSON.stringify(recGlued1)}${JSON.stringify(recGlued2)}\n`;
    const tailNoNl = JSON.stringify(recTail); // intentionally no trailing '\n'
    await writeFile(usageFile, malformedLine + gluedLine + tailNoNl, 'utf8');

    expect(
      await isTranscriptCoveredInUsageHistoryAsync(usageFile, recGlued1),
    ).toBe(true);
    expect(isTranscriptCoveredInUsageHistorySync(usageFile, recGlued2)).toBe(
      true,
    );
    expect(isTranscriptCoveredInUsageHistorySync(usageFile, recTail)).toBe(
      true,
    );
    expect(getUsageCoverageIndexStatsForTesting().fullRebuilds).toBe(1);

    // Completing the trailing line and appending another record must fold cleanly.
    const recNext = makeRecord({ sessionId: 'sess-next', runScoped: true });
    fs.appendFileSync(usageFile, `\n${JSON.stringify(recNext)}\n`, 'utf8');
    expect(isTranscriptCoveredInUsageHistorySync(usageFile, recTail)).toBe(
      true,
    );
    expect(isTranscriptCoveredInUsageHistorySync(usageFile, recNext)).toBe(
      true,
    );
    expect(getUsageCoverageIndexStatsForTesting().fullRebuilds).toBe(1);
    expect(
      getUsageCoverageIndexStatsForTesting().incrementalReads,
    ).toBeGreaterThanOrEqual(1);
  });

  it('preserves multi-byte UTF-8 project paths split across 256 KiB chunk boundaries', async () => {
    const utf8Project = '/工作区/项目-日本語-🚀/qwen-code';
    const target = makeRecord({
      sessionId: 'sess-utf8-boundary',
      project: utf8Project,
      runScoped: true,
    });
    const targetBuf = Buffer.from(`${JSON.stringify(target)}\n`, 'utf8');
    const emojiBytes = Buffer.from('🚀', 'utf8');
    const emojiOffset = targetBuf.indexOf(emojiBytes);
    expect(emojiOffset).toBeGreaterThan(0);
    const chunkBoundary = 256 * 1024;
    const targetStart = chunkBoundary - emojiOffset - 1;
    const padJson = Buffer.from(
      JSON.stringify(
        makeRecord({
          sessionId: 'pad',
          project: utf8Project,
          runScoped: true,
        }),
      ),
      'utf8',
    );
    expect(padJson.length).toBeLessThan(targetStart);
    const padLine = Buffer.concat([
      padJson,
      Buffer.alloc(targetStart - padJson.length - 1, 0x20),
      Buffer.from('\n', 'utf8'),
    ]);
    expect(padLine.length).toBe(targetStart);
    expect(targetStart + emojiOffset).toBe(chunkBoundary - 1);
    await writeFile(usageFile, Buffer.concat([padLine, targetBuf]));

    expect(isTranscriptCoveredInUsageHistorySync(usageFile, target)).toBe(true);
    resetUsageCoverageIndexCacheForTesting();
    expect(
      await isTranscriptCoveredInUsageHistoryAsync(usageFile, target),
    ).toBe(true);
  });

  it('promotes a cached run-scoped key to legacy when a legacy record is appended incrementally', async () => {
    const base = Date.parse('2026-12-23T10:00:00Z');
    for (const arm of ['sync', 'async'] as const) {
      resetUsageCoverageIndexCacheForTesting();
      const file = path.join(homeDir, `legacy-append-${arm}.jsonl`);
      const seed = makeRecord({
        sessionId: 'sess-legacy-append',
        project: '/p',
        startTime: base,
        timestamp: base + 1000,
        runScoped: true,
      });
      await writeFile(file, `${JSON.stringify(seed)}\n`, 'utf8');
      expect(isTranscriptCoveredInUsageHistorySync(file, seed)).toBe(true);
      expect(getUsageCoverageIndexStatsForTesting().fullRebuilds).toBe(1);

      const legacy = makeRecord({
        sessionId: 'sess-legacy-append',
        project: '/p',
        startTime: base,
        timestamp: base + 1000,
        runScoped: undefined,
        transcriptRebuild: undefined,
      });
      fs.appendFileSync(file, `${JSON.stringify(legacy)}\n`, 'utf8');
      const wider = makeRecord({
        sessionId: 'sess-legacy-append',
        project: '/p',
        startTime: base - 5000,
        timestamp: base + 9000,
        transcriptRebuild: true,
      });
      const covered =
        arm === 'sync'
          ? isTranscriptCoveredInUsageHistorySync(file, wider)
          : await isTranscriptCoveredInUsageHistoryAsync(file, wider);
      expect(covered).toBe(true);
      expect(getUsageCoverageIndexStatsForTesting().fullRebuilds).toBe(1);
      expect(
        getUsageCoverageIndexStatsForTesting().incrementalReads,
      ).toBeGreaterThanOrEqual(1);
    }
  });

  it('covers a session on a single JSONL line larger than the scan chunk and catches later appends', async () => {
    const base = Date.parse('2026-12-23T10:00:00Z');
    const big = makeRecord({
      sessionId: 'sess-big-line',
      project: '/p',
      startTime: base,
      timestamp: base + 1000,
      runScoped: true,
      requestExecutionIds: Array.from(
        { length: 30_000 },
        (_, i) => `exec-${i}-abcdef0123456789`,
      ),
    });
    const bigLine = `${JSON.stringify(big)}\n`;
    expect(Buffer.byteLength(bigLine)).toBeGreaterThan(512 * 1024);
    await writeFile(usageFile, bigLine, 'utf8');

    expect(await isTranscriptCoveredInUsageHistoryAsync(usageFile, big)).toBe(
      true,
    );
    expect(getUsageCoverageIndexStatsForTesting().fullRebuilds).toBe(1);

    const next = makeRecord({
      sessionId: 'sess-after-big',
      project: '/p',
      startTime: base + 2000,
      timestamp: base + 3000,
      runScoped: true,
    });
    fs.appendFileSync(usageFile, `${JSON.stringify(next)}\n`, 'utf8');
    expect(isTranscriptCoveredInUsageHistorySync(usageFile, big)).toBe(true);
    expect(isTranscriptCoveredInUsageHistorySync(usageFile, next)).toBe(true);
    expect(getUsageCoverageIndexStatsForTesting().fullRebuilds).toBe(1);
    expect(
      getUsageCoverageIndexStatsForTesting().incrementalReads,
    ).toBeGreaterThanOrEqual(1);
  });

  it('counts glued newline-less trailing records against the maxKeys budget', async () => {
    setUsageCoverageIndexLimitsForTesting({ maxKeys: 1 });
    const r1 = makeRecord({ sessionId: 'tail-glued-1', runScoped: true });
    const r2 = makeRecord({ sessionId: 'tail-glued-2', runScoped: true });
    await writeFile(
      usageFile,
      `${JSON.stringify(r1)}${JSON.stringify(r2)}`,
      'utf8',
    );
    expect(isTranscriptCoveredInUsageHistorySync(usageFile, r1)).toBe(true);
    expect(isTranscriptCoveredInUsageHistorySync(usageFile, r2)).toBe(true);
    expect(
      getUsageCoverageIndexStatsForTesting().streamingFallbackScans,
    ).toBeGreaterThanOrEqual(2);

    resetUsageCoverageIndexCacheForTesting();
    setUsageCoverageIndexLimitsForTesting({ maxKeys: 1 });
    expect(await isTranscriptCoveredInUsageHistoryAsync(usageFile, r1)).toBe(
      true,
    );
    expect(
      getUsageCoverageIndexStatsForTesting().streamingFallbackScans,
    ).toBeGreaterThanOrEqual(1);
  });

  it('counts committed and newline-less trailing keys against one maxKeys budget', async () => {
    setUsageCoverageIndexLimitsForTesting({ maxKeys: 1 });
    const committed = makeRecord({
      sessionId: 'tail-budget-committed',
      runScoped: true,
    });
    const trailing = makeRecord({
      sessionId: 'tail-budget-trailing',
      runScoped: true,
    });
    await writeFile(
      usageFile,
      `${JSON.stringify(committed)}\n${JSON.stringify(trailing)}`,
      'utf8',
    );
    expect(isTranscriptCoveredInUsageHistorySync(usageFile, trailing)).toBe(
      true,
    );
    expect(getUsageCoverageIndexStatsForTesting()).toMatchObject({
      fullRebuilds: 0,
      streamingFallbackScans: 1,
    });

    resetUsageCoverageIndexCacheForTesting();
    setUsageCoverageIndexLimitsForTesting({ maxKeys: 1 });
    expect(
      await isTranscriptCoveredInUsageHistoryAsync(usageFile, committed),
    ).toBe(true);
    expect(
      getUsageCoverageIndexStatsForTesting().streamingFallbackScans,
    ).toBeGreaterThanOrEqual(1);

    // Incremental path: a warmed two-key ledger plus a new trailing key.
    resetUsageCoverageIndexCacheForTesting();
    setUsageCoverageIndexLimitsForTesting({ maxKeys: 2 });
    const second = makeRecord({
      sessionId: 'tail-budget-second',
      runScoped: true,
    });
    await writeFile(
      usageFile,
      `${JSON.stringify(committed)}\n${JSON.stringify(second)}\n`,
      'utf8',
    );
    expect(isTranscriptCoveredInUsageHistorySync(usageFile, committed)).toBe(
      true,
    );
    const third = makeRecord({
      sessionId: 'tail-budget-third',
      runScoped: true,
    });
    fs.appendFileSync(usageFile, JSON.stringify(third), 'utf8');
    expect(isTranscriptCoveredInUsageHistorySync(usageFile, committed)).toBe(
      true,
    );
    expect(
      getUsageCoverageIndexStatsForTesting().streamingFallbackScans,
    ).toBeGreaterThanOrEqual(1);
  });

  it('does not let a trailing legacy record release committed window budget', async () => {
    const base = Date.parse('2026-12-23T10:00:00Z');
    setUsageCoverageIndexLimitsForTesting({ maxKeys: 10, maxWindows: 1 });
    const committed = makeRecord({
      sessionId: 'tail-legacy-budget',
      project: '/p',
      startTime: base,
      timestamp: base + 1000,
      runScoped: true,
    });
    const trailingLegacy = makeRecord({
      sessionId: 'tail-legacy-budget',
      project: '/p',
    });
    const trailingWindow = makeRecord({
      sessionId: 'tail-legacy-budget-other',
      project: '/p',
      startTime: base,
      timestamp: base + 1000,
      runScoped: true,
    });
    await writeFile(
      usageFile,
      `${JSON.stringify(committed)}\n${JSON.stringify(trailingLegacy)}${JSON.stringify(trailingWindow)}`,
      'utf8',
    );
    expect(isTranscriptCoveredInUsageHistorySync(usageFile, committed)).toBe(
      true,
    );
    expect(getUsageCoverageIndexStatsForTesting()).toMatchObject({
      fullRebuilds: 0,
      streamingFallbackScans: 1,
    });
  });

  it('bounds newline-less trailing windows by the merged per-key cap', async () => {
    setUsageCoverageIndexLimitsForTesting({
      maxKeys: 10_000,
      maxWindows: 20_000,
    });
    const base = Date.parse('2026-12-23T10:00:00Z');
    const records = Array.from({ length: 4097 }, (_, i) =>
      makeRecord({
        sessionId: 'tail-window-cap',
        project: '/p',
        startTime: base + i * 2000,
        timestamp: base + i * 2000 + 500,
        runScoped: true,
      }),
    );
    await writeFile(
      usageFile,
      records.map((r) => JSON.stringify(r)).join(''),
      'utf8',
    );
    expect(
      isTranscriptCoveredInUsageHistorySync(usageFile, records[4096]!),
    ).toBe(true);
    expect(getUsageCoverageIndexStatsForTesting()).toMatchObject({
      fullRebuilds: 0,
      streamingFallbackScans: 1,
    });

    resetUsageCoverageIndexCacheForTesting();
    setUsageCoverageIndexLimitsForTesting({
      maxKeys: 10_000,
      maxWindows: 20_000,
    });
    expect(
      await isTranscriptCoveredInUsageHistoryAsync(usageFile, records[4096]!),
    ).toBe(true);
    expect(
      getUsageCoverageIndexStatsForTesting().streamingFallbackScans,
    ).toBeGreaterThanOrEqual(1);
  });

  it('streams oversized fallback across chunk boundaries and newline-less tails', async () => {
    const other = makeRecord({ sessionId: 'stream-other', runScoped: true });
    const otherLine = `${JSON.stringify(other)}\n`;
    const bigTarget = makeRecord({
      sessionId: 'stream-big',
      project: '/p',
      runScoped: true,
      requestExecutionIds: Array.from(
        { length: 15_000 },
        (_, i) => `exec-${i}-abcdef0123456789`,
      ),
    });
    const bigLine = `${JSON.stringify(bigTarget)}\n`;
    expect(Buffer.byteLength(bigLine)).toBeGreaterThan(300 * 1024);

    setUsageCoverageIndexLimitsForTesting({ maxKeys: 1 });
    await writeFile(usageFile, otherLine + bigLine, 'utf8');
    expect(isTranscriptCoveredInUsageHistorySync(usageFile, bigTarget)).toBe(
      true,
    );
    expect(
      getUsageCoverageIndexStatsForTesting().streamingFallbackScans,
    ).toBeGreaterThanOrEqual(1);
    resetUsageCoverageIndexCacheForTesting();
    setUsageCoverageIndexLimitsForTesting({ maxKeys: 1 });
    expect(
      await isTranscriptCoveredInUsageHistoryAsync(usageFile, bigTarget),
    ).toBe(true);
    expect(
      getUsageCoverageIndexStatsForTesting().streamingFallbackScans,
    ).toBeGreaterThanOrEqual(1);

    resetUsageCoverageIndexCacheForTesting();
    setUsageCoverageIndexLimitsForTesting({ maxKeys: 1 });
    const other2 = makeRecord({
      sessionId: 'stream-other-2',
      runScoped: true,
    });
    const tailTarget = makeRecord({
      sessionId: 'stream-tail',
      project: '/p',
      runScoped: true,
    });
    await writeFile(
      usageFile,
      `${otherLine}${JSON.stringify(other2)}\n${JSON.stringify(tailTarget)}`,
      'utf8',
    );
    expect(isTranscriptCoveredInUsageHistorySync(usageFile, tailTarget)).toBe(
      true,
    );
    resetUsageCoverageIndexCacheForTesting();
    setUsageCoverageIndexLimitsForTesting({ maxKeys: 1 });
    expect(
      await isTranscriptCoveredInUsageHistoryAsync(usageFile, tailTarget),
    ).toBe(true);
  });

  it('bounds retained coverage windows and falls back to streaming when the window budget is exceeded', async () => {
    const base = Date.parse('2026-12-23T10:00:00Z');
    const windowRecord = (
      start: number,
      timestamp: number,
      sessionId = 'sess-window-budget',
    ) =>
      makeRecord({
        sessionId,
        project: '/p',
        startTime: base + start,
        timestamp: base + timestamp,
        runScoped: true,
      });
    const w1 = windowRecord(0, 1000);
    const w2 = windowRecord(2000, 3000);
    const w3 = windowRecord(4000, 5000);

    setUsageCoverageIndexLimitsForTesting({ maxKeys: 10, maxWindows: 2 });
    await writeFile(
      usageFile,
      `${JSON.stringify(w1)}\n${JSON.stringify(w2)}\n`,
      'utf8',
    );
    expect(isTranscriptCoveredInUsageHistorySync(usageFile, w2)).toBe(true);
    expect(getUsageCoverageIndexStatsForTesting().fullRebuilds).toBe(1);

    // Appending a third disjoint window exceeds maxWindows=2 during the
    // incremental merge and falls back to a streaming scan.
    fs.appendFileSync(usageFile, `${JSON.stringify(w3)}\n`, 'utf8');
    expect(isTranscriptCoveredInUsageHistorySync(usageFile, w3)).toBe(true);
    expect(
      getUsageCoverageIndexStatsForTesting().streamingFallbackScans,
    ).toBeGreaterThanOrEqual(1);

    // A cold build with more disjoint windows than the budget also falls back
    // on both the async and sync paths.
    resetUsageCoverageIndexCacheForTesting();
    setUsageCoverageIndexLimitsForTesting({ maxKeys: 10, maxWindows: 2 });
    await writeFile(
      usageFile,
      `${JSON.stringify(w1)}\n${JSON.stringify(w2)}\n${JSON.stringify(w3)}\n`,
      'utf8',
    );
    expect(await isTranscriptCoveredInUsageHistoryAsync(usageFile, w1)).toBe(
      true,
    );
    expect(
      getUsageCoverageIndexStatsForTesting().streamingFallbackScans,
    ).toBeGreaterThanOrEqual(1);
    resetUsageCoverageIndexCacheForTesting();
    setUsageCoverageIndexLimitsForTesting({ maxKeys: 10, maxWindows: 2 });
    expect(isTranscriptCoveredInUsageHistorySync(usageFile, w1)).toBe(true);
    expect(
      getUsageCoverageIndexStatsForTesting().streamingFallbackScans,
    ).toBeGreaterThanOrEqual(1);

    // Lowering the window budget below the already-cached windowCount must
    // route cache hits through the over-budget fallback.
    resetUsageCoverageIndexCacheForTesting();
    setUsageCoverageIndexLimitsForTesting({ maxKeys: 10, maxWindows: 5 });
    expect(isTranscriptCoveredInUsageHistorySync(usageFile, w3)).toBe(true);
    expect(getUsageCoverageIndexStatsForTesting().fullRebuilds).toBe(1);
    setUsageCoverageIndexLimitsForTesting({ maxKeys: 10, maxWindows: 2 });
    expect(isTranscriptCoveredInUsageHistorySync(usageFile, w3)).toBe(true);
    expect(
      getUsageCoverageIndexStatsForTesting().streamingFallbackScans,
    ).toBeGreaterThanOrEqual(1);
    expect(await isTranscriptCoveredInUsageHistoryAsync(usageFile, w2)).toBe(
      true,
    );
    expect(
      getUsageCoverageIndexStatsForTesting().streamingFallbackScans,
    ).toBeGreaterThanOrEqual(2);
  });

  it('stops an over-budget append scan within the first chunk instead of retaining double the window budget', async () => {
    const base = Date.parse('2026-12-23T10:00:00Z');
    const warm = Array.from({ length: 4 }, (_, i) =>
      makeRecord({
        sessionId: 'sess-r2-3',
        project: '/p',
        startTime: base + i * 2000,
        timestamp: base + i * 2000 + 500,
        runScoped: true,
      }),
    );
    setUsageCoverageIndexLimitsForTesting({ maxKeys: 10, maxWindows: 5 });
    await writeFile(
      usageFile,
      `${warm.map((w) => JSON.stringify(w)).join('\n')}\n`,
      'utf8',
    );
    expect(isTranscriptCoveredInUsageHistorySync(usageFile, warm[0]!)).toBe(
      true,
    );
    expect(getUsageCoverageIndexStatsForTesting().fullRebuilds).toBe(1);

    const lines: string[] = [];
    for (let i = 0; i < 60; i++) {
      lines.push(
        JSON.stringify(
          makeRecord({
            sessionId: 'sess-r2-3',
            project: '/p',
            startTime: base + 10_000 + i * 2000,
            timestamp: base + 10_000 + i * 2000 + 500,
            runScoped: true,
            requestExecutionIds: Array.from(
              { length: 220 },
              (_, j) => `exec-${i}-${j}-abcdef0123456789`,
            ),
          }),
        ),
      );
    }
    const appended = `${lines.join('\n')}\n`;
    expect(Buffer.byteLength(appended)).toBeGreaterThan(256 * 1024);
    fs.appendFileSync(usageFile, appended, 'utf8');

    const readSyncSpy = vi.spyOn(fs, 'readSync');
    readSyncSpy.mockClear();
    // The first warm record is covered immediately by the streaming fallback,
    // so both the aborted incremental scan and the fallback must stay within
    // their first 256 KiB chunk (+ 128B head / 256B tail anchors).
    expect(isTranscriptCoveredInUsageHistorySync(usageFile, warm[0]!)).toBe(
      true,
    );
    const bytesRead = readSyncSpy.mock.calls.reduce((sum, call) => {
      const length = (call as unknown as unknown[])[3];
      return sum + (typeof length === 'number' ? length : 0);
    }, 0);
    readSyncSpy.mockRestore();
    expect(
      getUsageCoverageIndexStatsForTesting().streamingFallbackScans,
    ).toBeGreaterThanOrEqual(1);
    expect(bytesRead).toBeLessThanOrEqual(2 * 262_144 + 1024);
  });

  it('aborts the append scan when the merged window count passes the budget', async () => {
    const base = Date.parse('2026-12-23T10:00:00Z');
    const recordFor = (start: number, padding: boolean) =>
      makeRecord({
        sessionId: 'sess-merged-budget',
        project: '/p',
        startTime: base + start,
        timestamp: base + start + 500,
        runScoped: true,
        ...(padding
          ? {
              requestExecutionIds: Array.from(
                { length: 8 },
                (_, j) => `exec-${start}-${j}-abcdef0123`,
              ),
            }
          : {}),
      });

    // Warm index at 1,999 of 2,000 windows; the next two disjoint windows
    // exceed the merged budget. A guard that drops cached.windowCount only
    // aborts once the appended tail itself reaches 2,000 windows.
    const warm = Array.from({ length: 1999 }, (_, i) =>
      recordFor(i * 2000, false),
    );
    setUsageCoverageIndexLimitsForTesting({ maxKeys: 10, maxWindows: 2000 });
    await writeFile(
      usageFile,
      `${warm.map((r) => JSON.stringify(r)).join('\n')}\n`,
      'utf8',
    );
    expect(isTranscriptCoveredInUsageHistorySync(usageFile, warm[0]!)).toBe(
      true,
    );
    expect(getUsageCoverageIndexStatsForTesting().fullRebuilds).toBe(1);

    const appended = `${Array.from({ length: 2000 }, (_, i) =>
      JSON.stringify(recordFor(10_000_000 + i * 2000, true)),
    ).join('\n')}\n`;
    expect(Buffer.byteLength(appended)).toBeGreaterThan(2 * 262_144);
    fs.appendFileSync(usageFile, appended, 'utf8');

    const readSyncSpy = vi.spyOn(fs, 'readSync');
    readSyncSpy.mockClear();
    expect(isTranscriptCoveredInUsageHistorySync(usageFile, warm[0]!)).toBe(
      true,
    );
    const bytesRead = readSyncSpy.mock.calls.reduce((sum, call) => {
      const length = (call as unknown as unknown[])[3];
      return sum + (typeof length === 'number' ? length : 0);
    }, 0);
    readSyncSpy.mockRestore();
    expect(
      getUsageCoverageIndexStatsForTesting().streamingFallbackScans,
    ).toBeGreaterThanOrEqual(1);
    expect(bytesRead).toBeLessThanOrEqual(2 * 262_144 + 1024);
  });

  it('keeps an incrementally covered legacy key warm across thousands of appended windows', async () => {
    const base = Date.parse('2026-12-23T10:00:00Z');
    setUsageCoverageIndexLimitsForTesting({ maxKeys: 5, maxWindows: 100 });
    const legacy = makeRecord({
      sessionId: 'sess-append-covered',
      project: '/p',
    });
    const target = makeRecord({
      sessionId: 'sess-append-target',
      project: '/p',
      startTime: base,
      timestamp: base + 1000,
      runScoped: true,
    });
    await writeFile(
      usageFile,
      `${JSON.stringify(legacy)}\n${JSON.stringify(target)}\n`,
      'utf8',
    );
    expect(isTranscriptCoveredInUsageHistorySync(usageFile, target)).toBe(true);
    expect(getUsageCoverageIndexStatsForTesting().fullRebuilds).toBe(1);

    const appended = Array.from({ length: 5000 }, (_, i) =>
      JSON.stringify(
        makeRecord({
          sessionId: 'sess-append-covered',
          project: '/p',
          startTime: base + 2000 + i * 2000,
          timestamp: base + 2500 + i * 2000,
          runScoped: true,
        }),
      ),
    ).join('\n');
    fs.appendFileSync(usageFile, `${appended}\n`, 'utf8');

    expect(isTranscriptCoveredInUsageHistorySync(usageFile, target)).toBe(true);
    expect(getUsageCoverageIndexStatsForTesting()).toMatchObject({
      fullRebuilds: 1,
      incrementalReads: 1,
      streamingFallbackScans: 0,
    });
  });

  it('keeps a warm index at the window cap when an append adds no retained windows', async () => {
    const base = Date.parse('2026-12-23T10:00:00Z');
    const windowRecord = (start: number, timestamp: number) =>
      makeRecord({
        sessionId: 'sess-window-cap-append',
        project: '/p',
        startTime: base + start,
        timestamp: base + timestamp,
        runScoped: true,
      });
    const windows = [
      windowRecord(0, 1000),
      windowRecord(2000, 3000),
      windowRecord(4000, 5000),
    ];

    // 1. Appending a duplicate window already covered by the cached entry.
    setUsageCoverageIndexLimitsForTesting({ maxKeys: 10, maxWindows: 3 });
    await writeFile(
      usageFile,
      `${windows.map((w) => JSON.stringify(w)).join('\n')}\n`,
      'utf8',
    );
    expect(isTranscriptCoveredInUsageHistorySync(usageFile, windows[0]!)).toBe(
      true,
    );
    expect(getUsageCoverageIndexStatsForTesting().fullRebuilds).toBe(1);

    const duplicate = windowRecord(100, 900);
    fs.appendFileSync(usageFile, `${JSON.stringify(duplicate)}\n`, 'utf8');
    expect(isTranscriptCoveredInUsageHistorySync(usageFile, windows[0]!)).toBe(
      true,
    );
    expect(getUsageCoverageIndexStatsForTesting()).toMatchObject({
      fullRebuilds: 1,
      incrementalReads: 1,
      streamingFallbackScans: 0,
    });
    expect(isTranscriptCoveredInUsageHistorySync(usageFile, windows[0]!)).toBe(
      true,
    );
    expect(getUsageCoverageIndexStatsForTesting().exactHits).toBe(1);

    // 2. Appending a wider window that dominates all indexed windows shrinks
    //    the retained set instead of growing it.
    resetUsageCoverageIndexCacheForTesting();
    setUsageCoverageIndexLimitsForTesting({ maxKeys: 10, maxWindows: 3 });
    await writeFile(
      usageFile,
      `${windows.map((w) => JSON.stringify(w)).join('\n')}\n`,
      'utf8',
    );
    expect(isTranscriptCoveredInUsageHistorySync(usageFile, windows[0]!)).toBe(
      true,
    );
    expect(getUsageCoverageIndexStatsForTesting().fullRebuilds).toBe(1);

    const wider = windowRecord(-1000, 7000);
    fs.appendFileSync(usageFile, `${JSON.stringify(wider)}\n`, 'utf8');
    expect(isTranscriptCoveredInUsageHistorySync(usageFile, wider)).toBe(true);
    expect(getUsageCoverageIndexStatsForTesting()).toMatchObject({
      fullRebuilds: 1,
      incrementalReads: 1,
      streamingFallbackScans: 0,
    });
    expect(isTranscriptCoveredInUsageHistorySync(usageFile, wider)).toBe(true);
    expect(getUsageCoverageIndexStatsForTesting().exactHits).toBe(1);
  });

  it('releases windows on legacy promotion so later keys fit the window budget', async () => {
    const base = Date.parse('2026-12-23T10:00:00Z');
    const windowRecord = (
      sessionId: string,
      start: number,
      timestamp: number,
    ) =>
      makeRecord({
        sessionId,
        project: '/p',
        startTime: base + start,
        timestamp: base + timestamp,
        runScoped: true,
      });
    setUsageCoverageIndexLimitsForTesting({ maxKeys: 5, maxWindows: 2 });
    const r1 = windowRecord('sess-legacy-release', 0, 1000);
    const r2 = windowRecord('sess-legacy-release', 2000, 3000);
    await writeFile(
      usageFile,
      `${JSON.stringify(r1)}\n${JSON.stringify(r2)}\n`,
      'utf8',
    );
    expect(isTranscriptCoveredInUsageHistorySync(usageFile, r2)).toBe(true);
    expect(getUsageCoverageIndexStatsForTesting().fullRebuilds).toBe(1);

    const legacy = makeRecord({
      sessionId: 'sess-legacy-release',
      project: '/p',
      startTime: base,
      timestamp: base + 1000,
      runScoped: undefined,
      transcriptRebuild: undefined,
    });
    fs.appendFileSync(usageFile, `${JSON.stringify(legacy)}\n`, 'utf8');
    expect(isTranscriptCoveredInUsageHistorySync(usageFile, r2)).toBe(true);
    expect(getUsageCoverageIndexStatsForTesting()).toMatchObject({
      fullRebuilds: 1,
      incrementalReads: 1,
      streamingFallbackScans: 0,
    });

    // The legacy promotion frees both cached windows, so a new key's window
    // fits within maxWindows=2 without falling back.
    const other = windowRecord('sess-legacy-release-2', 0, 1000);
    fs.appendFileSync(usageFile, `${JSON.stringify(other)}\n`, 'utf8');
    expect(isTranscriptCoveredInUsageHistorySync(usageFile, other)).toBe(true);
    expect(getUsageCoverageIndexStatsForTesting()).toMatchObject({
      fullRebuilds: 1,
      incrementalReads: 2,
      streamingFallbackScans: 0,
    });
  });

  it('bounds a single key window list and falls back to streaming at MAX_WINDOWS_PER_KEY', async () => {
    setUsageCoverageIndexLimitsForTesting({
      maxKeys: 10,
      maxWindows: 20_000,
    });
    const base = Date.parse('2026-12-23T10:00:00Z');
    const count = 4097;
    const lines: string[] = [];
    let last: UsageSummaryRecord | undefined;
    for (let i = 0; i < count; i++) {
      const record = makeRecord({
        sessionId: 'sess-many-windows',
        project: '/p',
        startTime: base + i * 2000,
        timestamp: base + i * 2000 + 500,
        runScoped: true,
      });
      last = record;
      lines.push(JSON.stringify(record));
    }
    await writeFile(usageFile, `${lines.join('\n')}\n`, 'utf8');

    expect(isTranscriptCoveredInUsageHistorySync(usageFile, last!)).toBe(true);
    expect(getUsageCoverageIndexStatsForTesting()).toMatchObject({
      fullRebuilds: 0,
      streamingFallbackScans: 1,
    });
  });

  it('enforces maxKeys budget on both cold build and cache-hit arms via streaming fallback', async () => {
    const records = [
      makeRecord({ sessionId: 'k1', runScoped: true }),
      makeRecord({ sessionId: 'k2', runScoped: true }),
      makeRecord({ sessionId: 'k3', runScoped: true }),
    ];
    await writeFile(
      usageFile,
      `${records.map((r) => JSON.stringify(r)).join('\n')}\n`,
      'utf8',
    );

    // Warm cache with 3 keys under default budget.
    expect(
      await isTranscriptCoveredInUsageHistoryAsync(usageFile, records[2]!),
    ).toBe(true);
    expect(getUsageCoverageIndexStatsForTesting().fullRebuilds).toBe(1);

    // Lower the budget below the already-cached keyCount: cache-hit arm must NOT bypass the budget.
    setUsageCoverageIndexLimitsForTesting({ maxKeys: 2 });
    expect(isTranscriptCoveredInUsageHistorySync(usageFile, records[2]!)).toBe(
      true,
    );
    expect(
      isTranscriptCoveredInUsageHistorySync(
        usageFile,
        makeRecord({ sessionId: 'absent', runScoped: true }),
      ),
    ).toBe(false);
    expect(
      await isTranscriptCoveredInUsageHistoryAsync(usageFile, records[1]!),
    ).toBe(true);
    expect(getUsageCoverageIndexStatsForTesting().streamingFallbackScans).toBe(
      3,
    );
  });

  it.skipIf(process.platform === 'win32')(
    'follows a symlinked usage_record.jsonl and invalidates when the symlink target changes',
    async () => {
      const target1 = path.join(homeDir, 'real-usage-1.jsonl');
      const target2 = path.join(homeDir, 'real-usage-2.jsonl');
      const rec1 = makeRecord({ sessionId: 'sym-1', runScoped: true });
      const rec2 = makeRecord({ sessionId: 'sym-2', runScoped: true });
      await writeFile(target1, `${JSON.stringify(rec1)}\n`, 'utf8');
      await writeFile(target2, `${JSON.stringify(rec2)}\n`, 'utf8');
      await symlink(target1, usageFile);

      expect(isTranscriptCoveredInUsageHistorySync(usageFile, rec1)).toBe(true);
      expect(isTranscriptCoveredInUsageHistorySync(usageFile, rec2)).toBe(
        false,
      );

      // Retarget symlink to target2 (different inode).
      fs.unlinkSync(usageFile);
      await symlink(target2, usageFile);
      expect(isTranscriptCoveredInUsageHistorySync(usageFile, rec1)).toBe(
        false,
      );
      expect(isTranscriptCoveredInUsageHistorySync(usageFile, rec2)).toBe(true);
    },
  );

  it('matches isTranscriptAlreadyCovered semantics for legacy, disjoint windows, and project isolation', async () => {
    const base = Date.parse('2026-12-23T10:00:00Z');
    const records: UsageSummaryRecord[] = [
      // Legacy cumulative record covers any window for (s-legacy, /p1)
      makeRecord({
        sessionId: 's-legacy',
        project: '/p1',
        startTime: base + 50_000,
        timestamp: base + 60_000,
        runScoped: undefined,
        transcriptRebuild: undefined,
      }),
      // Two disjoint run-scoped windows for (s-win, /p1): [0, 10s] and [20s, 40s]
      makeRecord({
        sessionId: 's-win',
        project: '/p1',
        startTime: base,
        timestamp: base + 10_000,
        runScoped: true,
      }),
      makeRecord({
        sessionId: 's-win',
        project: '/p1',
        startTime: base + 20_000,
        timestamp: base + 40_000,
        runScoped: true,
      }),
      // Narrower window dominated by [20s, 40s], then a wider window [15s, 45s]
      makeRecord({
        sessionId: 's-win',
        project: '/p1',
        startTime: base + 25_000,
        timestamp: base + 30_000,
        runScoped: true,
      }),
      makeRecord({
        sessionId: 's-win',
        project: '/p1',
        startTime: base + 15_000,
        timestamp: base + 45_000,
        transcriptRebuild: true,
      }),
    ];
    await writeFile(
      usageFile,
      `${records.map((r) => JSON.stringify(r)).join('\n')}\n`,
      'utf8',
    );

    const probes = [
      // Legacy covers earlier/wider window for same project, not another project.
      makeRecord({
        sessionId: 's-legacy',
        project: '/p1',
        startTime: base,
        timestamp: base + 999_000,
        transcriptRebuild: true,
      }),
      makeRecord({
        sessionId: 's-legacy',
        project: '/p2',
        startTime: base,
        timestamp: base + 1_000,
        transcriptRebuild: true,
      }),
      // Covered by [0, 10s]
      makeRecord({
        sessionId: 's-win',
        project: '/p1',
        startTime: base + 1_000,
        timestamp: base + 9_000,
        transcriptRebuild: true,
      }),
      // Spans gap [5s, 20s] — NOT covered by any single record!
      makeRecord({
        sessionId: 's-win',
        project: '/p1',
        startTime: base + 5_000,
        timestamp: base + 20_000,
        transcriptRebuild: true,
      }),
      // Covered by widened [15s, 45s]
      makeRecord({
        sessionId: 's-win',
        project: '/p1',
        startTime: base + 15_000,
        timestamp: base + 45_000,
        transcriptRebuild: true,
      }),
    ];

    for (const probe of probes) {
      const expected = records.some((r) =>
        isTranscriptAlreadyCovered(r, probe),
      );
      expect(
        await isTranscriptCoveredInUsageHistoryAsync(usageFile, probe),
      ).toBe(expected);
      expect(isTranscriptCoveredInUsageHistorySync(usageFile, probe)).toBe(
        expected,
      );
    }
  });

  it('resets coverage index cache when resetPersistedUsageHistoryIncrementalCacheForTesting is called', async () => {
    const rec = makeRecord({ sessionId: 'reset-me', runScoped: true });
    await writeFile(usageFile, `${JSON.stringify(rec)}\n`, 'utf8');
    expect(isTranscriptCoveredInUsageHistorySync(usageFile, rec)).toBe(true);
    expect(getUsageCoverageIndexStatsForTesting().fullRebuilds).toBe(1);

    resetPersistedUsageHistoryIncrementalCacheForTesting();
    expect(getUsageCoverageIndexStatsForTesting().fullRebuilds).toBe(0);
    expect(isTranscriptCoveredInUsageHistorySync(usageFile, rec)).toBe(true);
    expect(getUsageCoverageIndexStatsForTesting().fullRebuilds).toBe(1);
  });

  it('invalidates stale trailingRecords when a newline-less tail is truncated back to parsedBytes or 0', async () => {
    const recHead = makeRecord({
      sessionId: 'tail-trunc-head',
      runScoped: true,
    });
    const recTail = makeRecord({
      sessionId: 'tail-trunc-tail',
      runScoped: true,
    });
    const headLine = `${JSON.stringify(recHead)}\n`;
    const tailNoNl = JSON.stringify(recTail);

    await writeFile(usageFile, headLine + tailNoNl, 'utf8');
    expect(isTranscriptCoveredInUsageHistorySync(usageFile, recTail)).toBe(
      true,
    );

    // Truncating off only the newline-less tail leaves size === parsedBytes.
    fs.truncateSync(usageFile, Buffer.byteLength(headLine));
    expect(isTranscriptCoveredInUsageHistorySync(usageFile, recTail)).toBe(
      false,
    );
    expect(isTranscriptCoveredInUsageHistorySync(usageFile, recHead)).toBe(
      true,
    );

    // Same regression for a single newline-less line truncated to 0 bytes.
    resetUsageCoverageIndexCacheForTesting();
    await writeFile(usageFile, tailNoNl, 'utf8');
    expect(
      await isTranscriptCoveredInUsageHistoryAsync(usageFile, recTail),
    ).toBe(true);
    fs.truncateSync(usageFile, 0);
    expect(
      await isTranscriptCoveredInUsageHistoryAsync(usageFile, recTail),
    ).toBe(false);
  });

  it('caches the rebuilt index after same-inode truncation on the async path', async () => {
    const rec1 = makeRecord({ sessionId: 'trunc-async-1', runScoped: true });
    const rec2 = makeRecord({ sessionId: 'trunc-async-2', runScoped: true });
    const line1 = `${JSON.stringify(rec1)}\n`;
    const line2 = `${JSON.stringify(rec2)}\n`;
    await writeFile(usageFile, line1 + line2, 'utf8');

    expect(await isTranscriptCoveredInUsageHistoryAsync(usageFile, rec2)).toBe(
      true,
    );
    expect(getUsageCoverageIndexStatsForTesting().fullRebuilds).toBe(1);

    // Truncate in-place (same inode, smaller size), then query twice async:
    // first call rebuilds once, second call must hit the newly cached smaller entry.
    fs.truncateSync(usageFile, Buffer.byteLength(line1));
    expect(await isTranscriptCoveredInUsageHistoryAsync(usageFile, rec2)).toBe(
      false,
    );
    expect(await isTranscriptCoveredInUsageHistoryAsync(usageFile, rec1)).toBe(
      true,
    );
    expect(getUsageCoverageIndexStatsForTesting()).toMatchObject({
      fullRebuilds: 2,
      exactHits: 1,
    });
  });

  it('caches the rebuilt smaller index after same-inode truncation on the sync path', async () => {
    const rec1 = makeRecord({ sessionId: 'trunc-sync-1', runScoped: true });
    const rec2 = makeRecord({ sessionId: 'trunc-sync-2', runScoped: true });
    const line1 = `${JSON.stringify(rec1)}\n`;
    const line2 = `${JSON.stringify(rec2)}\n`;
    await writeFile(usageFile, line1 + line2, 'utf8');

    expect(isTranscriptCoveredInUsageHistorySync(usageFile, rec2)).toBe(true);
    expect(getUsageCoverageIndexStatsForTesting().fullRebuilds).toBe(1);

    fs.truncateSync(usageFile, Buffer.byteLength(line1));
    expect(isTranscriptCoveredInUsageHistorySync(usageFile, rec2)).toBe(false);
    expect(isTranscriptCoveredInUsageHistorySync(usageFile, rec1)).toBe(true);
    expect(getUsageCoverageIndexStatsForTesting()).toMatchObject({
      fullRebuilds: 2,
      exactHits: 1,
    });
  });

  it('covers a wider probe from a newline-less legacy trailing record', async () => {
    const base = Date.parse('2026-12-23T10:00:00Z');
    const legacy = makeRecord({
      sessionId: 'sess-legacy-tail',
      project: '/p',
      startTime: base,
      timestamp: base + 1000,
      runScoped: undefined,
      transcriptRebuild: undefined,
    });
    await writeFile(usageFile, JSON.stringify(legacy), 'utf8');
    const probe = makeRecord({
      sessionId: 'sess-legacy-tail',
      project: '/p',
      startTime: base + 100,
      timestamp: base + 900,
      transcriptRebuild: true,
    });
    expect(isTranscriptCoveredInUsageHistorySync(usageFile, probe)).toBe(true);
    resetUsageCoverageIndexCacheForTesting();
    expect(await isTranscriptCoveredInUsageHistoryAsync(usageFile, probe)).toBe(
      true,
    );
  });

  it('counts unique keys rather than appended lines against maxKeys during incremental updates', async () => {
    setUsageCoverageIndexLimitsForTesting({ maxKeys: 2 });
    const k1 = makeRecord({ sessionId: 'inc-k1', runScoped: true });
    const k2 = makeRecord({ sessionId: 'inc-k2', runScoped: true });
    await writeFile(
      usageFile,
      `${JSON.stringify(k1)}\n${JSON.stringify(k2)}\n`,
      'utf8',
    );

    expect(await isTranscriptCoveredInUsageHistoryAsync(usageFile, k1)).toBe(
      true,
    );
    expect(getUsageCoverageIndexStatsForTesting().fullRebuilds).toBe(1);

    // Append 5 records for existing key k1: distinct key count stays 2 <= maxKeys.
    const extraForK1 = Array.from({ length: 5 }, (_, i) =>
      JSON.stringify(
        makeRecord({
          sessionId: 'inc-k1',
          startTime: k1.startTime + i * 1000,
          timestamp: k1.timestamp + (i + 1) * 1000,
          runScoped: true,
        }),
      ),
    );
    fs.appendFileSync(usageFile, `${extraForK1.join('\n')}\n`, 'utf8');

    const widened = makeRecord({
      sessionId: 'inc-k1',
      startTime: k1.startTime + 4000,
      timestamp: k1.timestamp + 5000,
      runScoped: true,
    });
    expect(isTranscriptCoveredInUsageHistorySync(usageFile, widened)).toBe(
      true,
    );
    expect(getUsageCoverageIndexStatsForTesting()).toMatchObject({
      fullRebuilds: 1,
      incrementalReads: 1,
      streamingFallbackScans: 0,
    });

    // Appending a 3rd distinct key exceeds maxKeys=2 and falls back to streaming.
    const k3 = makeRecord({ sessionId: 'inc-k3', runScoped: true });
    fs.appendFileSync(usageFile, `${JSON.stringify(k3)}\n`, 'utf8');
    expect(isTranscriptCoveredInUsageHistorySync(usageFile, k3)).toBe(true);
    expect(getUsageCoverageIndexStatsForTesting().streamingFallbackScans).toBe(
      1,
    );
  });

  it('deduplicates salvage for transcripts whose header omits cwd (project undefined)', async () => {
    const dir = path.join(homeDir, 'projects', 'salvage-proj', 'chats');
    fs.mkdirSync(dir, { recursive: true });
    const transcriptPath = path.join(dir, 'sess-no-cwd.jsonl');
    const startIso = '2026-12-23T10:00:00.000Z';
    const endIso = '2026-12-23T10:00:30.000Z';
    const lines = [
      JSON.stringify({
        uuid: 'u1',
        parentUuid: null,
        sessionId: 'sess-no-cwd',
        timestamp: startIso,
        type: 'user',
        message: { role: 'user', parts: [{ text: 'hi' }] },
      }),
      JSON.stringify({
        uuid: 'u2',
        parentUuid: 'u1',
        sessionId: 'sess-no-cwd',
        timestamp: endIso,
        type: 'system',
        subtype: 'ui_telemetry',
        systemPayload: {
          uiEvent: {
            'event.name': 'qwen-code.api_response',
            'event.timestamp': endIso,
            model: 'qwen-max',
            duration_ms: 10,
            input_token_count: 80,
            output_token_count: 20,
            cached_content_token_count: 0,
            thoughts_token_count: 0,
            total_token_count: 100,
          },
        },
      }),
    ];
    fs.writeFileSync(transcriptPath, `${lines.join('\n')}\n`, 'utf8');

    const prepared = await prepareUsageBeforeTranscriptDeletion(transcriptPath);
    expect(prepared).not.toBeNull();
    expect(prepared!.record.project).toBeUndefined();
    expect(
      isTranscriptCoveredInUsageHistorySync(usageFile, prepared!.record),
    ).toBe(false);
    expect(commitUsageBeforeTranscriptDeletion(prepared!)).toBe(true);

    const firstLines = fs
      .readFileSync(usageFile, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as UsageSummaryRecord);
    expect(firstLines).toHaveLength(1);
    expect(firstLines[0]?.project).toBeUndefined();

    // Both sync and async coverage arms must match the persisted
    // missing-project record, while another project stays isolated.
    expect(
      isTranscriptCoveredInUsageHistorySync(usageFile, prepared!.record),
    ).toBe(true);
    expect(
      await isTranscriptCoveredInUsageHistoryAsync(usageFile, prepared!.record),
    ).toBe(true);
    expect(
      isTranscriptCoveredInUsageHistorySync(usageFile, {
        ...prepared!.record,
        project: '/other/project',
      }),
    ).toBe(false);

    await expect(
      persistUsageBeforeTranscriptDeletion(transcriptPath),
    ).resolves.toBe(false);
    expect(fs.readFileSync(usageFile, 'utf8').trim().split('\n')).toHaveLength(
      1,
    );
  });

  it('treats a null cwd project the same as the pre-index coverage check', async () => {
    const existing = makeRecord({
      sessionId: 'sess-null-cwd',
      project: null as unknown as string,
      transcriptRebuild: true,
    });
    await writeFile(usageFile, `${JSON.stringify(existing)}\n`, 'utf8');
    const probe = makeRecord({
      sessionId: 'sess-null-cwd',
      project: null as unknown as string,
      transcriptRebuild: true,
      startTime: existing.startTime + 100,
      timestamp: existing.timestamp - 100,
    });
    expect(isTranscriptAlreadyCovered(existing, probe)).toBe(true);
    expect(isTranscriptCoveredInUsageHistorySync(usageFile, probe)).toBe(true);
    expect(await isTranscriptCoveredInUsageHistoryAsync(usageFile, probe)).toBe(
      true,
    );
  });

  it('treats EPERM/EACCES on a directory as missing, rethrows file permission errors, and rethrows when stat fails', async () => {
    const rec = makeRecord({ sessionId: 'eperm', runScoped: true });
    const fsError = (code: string) => {
      const error = new Error(
        `${code}: operation not permitted, open`,
      ) as NodeJS.ErrnoException;
      error.code = code;
      return error;
    };

    // Windows rejects opening a directory with EPERM/EACCES instead of
    // returning a handle that fails the isFile() check like POSIX.
    for (const code of ['EPERM', 'EACCES']) {
      vi.spyOn(fs, 'openSync').mockImplementationOnce(() => {
        throw fsError(code);
      });
      expect(isTranscriptCoveredInUsageHistorySync(homeDir, rec)).toBe(false);
      vi.spyOn(fs.promises, 'open').mockRejectedValueOnce(fsError(code));
      expect(await isTranscriptCoveredInUsageHistoryAsync(homeDir, rec)).toBe(
        false,
      );
    }

    // Plain permission failures on a regular file stay errors, matching the
    // pre-index read path.
    const usageFileWithData = path.join(homeDir, 'eperm-file.jsonl');
    fs.writeFileSync(usageFileWithData, `${JSON.stringify(rec)}\n`, 'utf8');
    for (const code of ['EPERM', 'EACCES']) {
      vi.spyOn(fs, 'openSync').mockImplementationOnce(() => {
        throw fsError(code);
      });
      expect(() =>
        isTranscriptCoveredInUsageHistorySync(usageFileWithData, rec),
      ).toThrow(new RegExp(code));
      vi.spyOn(fs.promises, 'open').mockRejectedValueOnce(fsError(code));
      await expect(
        isTranscriptCoveredInUsageHistoryAsync(usageFileWithData, rec),
      ).rejects.toThrow(new RegExp(code));
    }

    // If stat itself fails, the permission error must not be swallowed as
    // "not a directory".
    vi.spyOn(fs, 'openSync').mockImplementationOnce(() => {
      throw fsError('EACCES');
    });
    vi.spyOn(fs, 'statSync').mockImplementationOnce(() => {
      throw fsError('EACCES');
    });
    expect(() =>
      isTranscriptCoveredInUsageHistorySync(usageFileWithData, rec),
    ).toThrow(/EACCES/);
    vi.spyOn(fs.promises, 'open').mockRejectedValueOnce(fsError('EACCES'));
    vi.spyOn(fs, 'statSync').mockImplementationOnce(() => {
      throw fsError('EACCES');
    });
    await expect(
      isTranscriptCoveredInUsageHistoryAsync(usageFileWithData, rec),
    ).rejects.toThrow(/EACCES/);
  });

  it('prepare falls back to writing when the async ledger read is unreadable', async () => {
    const transcriptPath = makeTranscriptFile(
      homeDir,
      'sess-unreadable-ledger',
      '/salvage/project',
    );
    await writeFile(
      usageFile,
      `${JSON.stringify(makeRecord({ sessionId: 'other', runScoped: true }))}\n`,
      'utf8',
    );
    const originalOpen = fs.promises.open;
    const eacces = () => {
      const error = new Error(
        'EACCES: permission denied, open',
      ) as NodeJS.ErrnoException;
      error.code = 'EACCES';
      return error;
    };
    const openSpy = vi
      .spyOn(fs.promises, 'open')
      .mockImplementation(async (openPath, flags, mode) => {
        if (path.resolve(String(openPath)) === path.resolve(usageFile)) {
          throw eacces();
        }
        return originalOpen(openPath, flags, mode);
      });

    const prepared = await prepareUsageBeforeTranscriptDeletion(transcriptPath);
    expect(prepared).not.toBeNull();
    openSpy.mockRestore();
    expect(commitUsageBeforeTranscriptDeletion(prepared!)).toBe(true);
    const lines = fs
      .readFileSync(usageFile, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as UsageSummaryRecord);
    expect(
      lines.filter((record) => record.sessionId === 'sess-unreadable-ledger'),
    ).toHaveLength(1);
  });

  it('commit fails closed without appending when the sync ledger read is unreadable', async () => {
    const transcriptPath = makeTranscriptFile(
      homeDir,
      'sess-commit-unreadable',
      '/salvage/project',
    );
    await writeFile(
      usageFile,
      `${JSON.stringify(makeRecord({ sessionId: 'other', runScoped: true }))}\n`,
      'utf8',
    );
    const prepared = await prepareUsageBeforeTranscriptDeletion(transcriptPath);
    expect(prepared).not.toBeNull();

    const eacces = () => {
      const error = new Error(
        'EACCES: permission denied, open',
      ) as NodeJS.ErrnoException;
      error.code = 'EACCES';
      return error;
    };
    const openSpy = vi.spyOn(fs, 'openSync').mockImplementation(() => {
      throw eacces();
    });
    expect(commitUsageBeforeTranscriptDeletion(prepared!)).toBe(false);
    openSpy.mockRestore();

    const lines = fs
      .readFileSync(usageFile, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as UsageSummaryRecord);
    expect(lines).toHaveLength(1);
    expect(lines[0]?.sessionId).toBe('other');
  });

  it('evicts the oldest ledger once the 16-file coverage cache cap is exceeded', async () => {
    const files: string[] = [];
    for (let i = 0; i < 16; i++) {
      const file = path.join(homeDir, `lru-${i}.jsonl`);
      const record = makeRecord({ sessionId: `lru-${i}`, runScoped: true });
      await writeFile(file, `${JSON.stringify(record)}\n`, 'utf8');
      files.push(file);
      expect(isTranscriptCoveredInUsageHistorySync(file, record)).toBe(true);
    }
    expect(getUsageCoverageIndexStatsForTesting().fullRebuilds).toBe(16);

    // A cap smaller than 16 would already have evicted file 0.
    const rec0 = makeRecord({ sessionId: 'lru-0', runScoped: true });
    expect(isTranscriptCoveredInUsageHistorySync(files[0]!, rec0)).toBe(true);
    expect(getUsageCoverageIndexStatsForTesting()).toMatchObject({
      fullRebuilds: 16,
      exactHits: 1,
    });

    // Touching file 0 made file 1 the oldest; adding the 17th file must evict
    // exactly that entry (so file 1 rebuilds while file 16 is an exact hit).
    const file16 = path.join(homeDir, 'lru-16.jsonl');
    const rec16 = makeRecord({ sessionId: 'lru-16', runScoped: true });
    await writeFile(file16, `${JSON.stringify(rec16)}\n`, 'utf8');
    expect(isTranscriptCoveredInUsageHistorySync(file16, rec16)).toBe(true);
    expect(getUsageCoverageIndexStatsForTesting().fullRebuilds).toBe(17);

    const rec1 = makeRecord({ sessionId: 'lru-1', runScoped: true });
    expect(isTranscriptCoveredInUsageHistorySync(files[1]!, rec1)).toBe(true);
    expect(getUsageCoverageIndexStatsForTesting().fullRebuilds).toBe(18);
    expect(isTranscriptCoveredInUsageHistorySync(file16, rec16)).toBe(true);
    expect(getUsageCoverageIndexStatsForTesting()).toMatchObject({
      fullRebuilds: 18,
      exactHits: 2,
    });
  });

  it('returns false safely for missing files or directories', async () => {
    const rec = makeRecord({ sessionId: 'missing', runScoped: true });
    expect(
      await isTranscriptCoveredInUsageHistoryAsync(
        path.join(homeDir, 'does-not-exist.jsonl'),
        rec,
      ),
    ).toBe(false);
    expect(
      isTranscriptCoveredInUsageHistorySync(
        path.join(homeDir, 'does-not-exist.jsonl'),
        rec,
      ),
    ).toBe(false);
    // Passing a directory path must not hang or throw.
    expect(await isTranscriptCoveredInUsageHistoryAsync(homeDir, rec)).toBe(
      false,
    );
    expect(isTranscriptCoveredInUsageHistorySync(homeDir, rec)).toBe(false);
  });
});
