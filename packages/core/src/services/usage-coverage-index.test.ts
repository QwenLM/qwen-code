/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  hasAuthoritativeLegacyCoverage,
  isUsageCoveredAsync,
  isUsageCoveredSync,
  recordUsageCommittedInCoverageCache,
  resetUsageCoverageIndexForTesting,
} from './usage-coverage-index.js';

function makeRecordLine(overrides: Record<string, unknown>): string {
  return JSON.stringify({
    version: 1,
    sessionId: 'sess-1',
    project: '/proj/a',
    startTime: 1_000,
    timestamp: 2_000,
    durationMs: 1_000,
    models: {},
    tools: { totalCalls: 0, totalSuccess: 0, totalFail: 0, byName: {} },
    files: { linesAdded: 0, linesRemoved: 0 },
    ...overrides,
  });
}

interface CoverageTargetLike {
  sessionId: string;
  project: string;
  startTime: number;
  timestamp: number;
}

async function expectSameStampCoverageFlip(
  tmpDir: string,
  fileName: string,
  oldContent: string,
  newContent: string,
  oldTarget: CoverageTargetLike,
  newTarget: CoverageTargetLike,
  useAsync: boolean,
): Promise<void> {
  resetUsageCoverageIndexForTesting();
  const file = path.join(tmpDir, fileName);
  fs.writeFileSync(file, oldContent);
  if (useAsync) {
    expect(await isUsageCoveredAsync(file, oldTarget)).toBe(true);
  } else {
    expect(isUsageCoveredSync(file, oldTarget)).toBe(true);
  }
  const oldStat = fs.statSync(file, { bigint: true });
  fs.writeFileSync(file, newContent);
  if (useAsync) {
    const origOpen = fs.promises.open;
    vi.spyOn(fs.promises, 'open').mockImplementation((async (
      p: fs.PathLike,
      flags?: string | number,
      mode?: fs.Mode,
    ) => {
      const handle = await origOpen(p, flags as number, mode);
      if (path.resolve(String(p)) === path.resolve(file)) {
        handle.stat = (async () => oldStat) as unknown as typeof handle.stat;
      }
      return handle;
    }) as typeof fs.promises.open);
    vi.spyOn(fs.promises, 'stat').mockImplementation((() =>
      Promise.resolve(oldStat)) as unknown as typeof fs.promises.stat);
    try {
      expect(await isUsageCoveredAsync(file, oldTarget)).toBe(false);
      expect(await isUsageCoveredAsync(file, newTarget)).toBe(true);
    } finally {
      vi.restoreAllMocks();
    }
  } else {
    vi.spyOn(fs, 'fstatSync').mockReturnValue(oldStat);
    try {
      expect(isUsageCoveredSync(file, oldTarget)).toBe(false);
      expect(isUsageCoveredSync(file, newTarget)).toBe(true);
    } finally {
      vi.restoreAllMocks();
    }
  }
}

describe('usage-coverage-index', () => {
  let tmpDir: string;

  beforeEach(() => {
    resetUsageCoverageIndexForTesting();
    tmpDir = mkdtempSync(path.join(os.tmpdir(), 'qwen-usage-cov-'));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetUsageCoverageIndexForTesting();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('distinguishes authoritative legacy records, project isolation, and non-merging windows', async () => {
    const file = path.join(tmpDir, 'usage_record.jsonl');
    fs.writeFileSync(
      file,
      [
        makeRecordLine({ sessionId: 'legacy-1', project: '/proj/a' }),
        // Two overlapping runScoped windows that do NOT individually contain [120, 280].
        makeRecordLine({
          sessionId: 'win-1',
          project: '/proj/a',
          runScoped: true,
          startTime: 100,
          timestamp: 200,
        }),
        makeRecordLine({
          sessionId: 'win-1',
          project: '/proj/a',
          runScoped: true,
          startTime: 150,
          timestamp: 300,
        }),
        // Subsumed narrower window and later dominating window.
        makeRecordLine({
          sessionId: 'win-2',
          project: '/proj/a',
          transcriptRebuild: true,
          startTime: 500,
          timestamp: 600,
        }),
        makeRecordLine({
          sessionId: 'win-2',
          project: '/proj/a',
          runScoped: true,
          startTime: 400,
          timestamp: 800,
        }),
        makeRecordLine({
          sessionId: 'win-2',
          project: '/proj/a',
          runScoped: true,
          startTime: 450,
          timestamp: 700,
        }),
      ].join('\n') + '\n',
    );

    expect(
      await hasAuthoritativeLegacyCoverage(file, 'legacy-1', '/proj/a'),
    ).toBe(true);
    expect(
      await hasAuthoritativeLegacyCoverage(file, 'legacy-1', '/proj/b'),
    ).toBe(false);
    expect(await hasAuthoritativeLegacyCoverage(file, 'win-1', '/proj/a')).toBe(
      false,
    );

    // Legacy covers arbitrary windows for the same project only.
    expect(
      await isUsageCoveredAsync(file, {
        sessionId: 'legacy-1',
        project: '/proj/a',
        startTime: 0,
        timestamp: 9_999_999,
      }),
    ).toBe(true);
    expect(
      isUsageCoveredSync(file, {
        sessionId: 'legacy-1',
        project: '/proj/b',
        startTime: 1_000,
        timestamp: 2_000,
      }),
    ).toBe(false);

    // Overlapping windows [100, 200] + [150, 300] must NOT merge into [100, 300].
    expect(
      isUsageCoveredSync(file, {
        sessionId: 'win-1',
        project: '/proj/a',
        startTime: 120,
        timestamp: 280,
      }),
    ).toBe(false);
    expect(
      isUsageCoveredSync(file, {
        sessionId: 'win-1',
        project: '/proj/a',
        startTime: 100,
        timestamp: 200,
      }),
    ).toBe(true);
    expect(
      isUsageCoveredSync(file, {
        sessionId: 'win-1',
        project: '/proj/a',
        startTime: 160,
        timestamp: 290,
      }),
    ).toBe(true);

    // Dominating window [400, 800] covers [410, 790], not [399, 800].
    expect(
      isUsageCoveredSync(file, {
        sessionId: 'win-2',
        project: '/proj/a',
        startTime: 410,
        timestamp: 790,
      }),
    ).toBe(true);
    expect(
      isUsageCoveredSync(file, {
        sessionId: 'win-2',
        project: '/proj/a',
        startTime: 399,
        timestamp: 800,
      }),
    ).toBe(false);
  });

  it('incrementally reads only appended tail bytes without full-file reads', async () => {
    const file = path.join(tmpDir, 'usage_record.jsonl');
    const padIds = Array.from({ length: 1_000 }, (_, i) => `exec-${i}-padding`);
    const lines = Array.from({ length: 40 }, (_, i) =>
      makeRecordLine({
        sessionId: `seed-${i}`,
        runScoped: true,
        startTime: 1_000,
        timestamp: 2_000,
        requestExecutionIds: padIds,
      }),
    );
    fs.writeFileSync(file, lines.join('\n') + '\n');
    const initialSize = fs.statSync(file).size;
    expect(initialSize).toBeGreaterThan(500_000);
    expect(initialSize).toBeLessThan(1024 * 1024);

    // Cold async load builds the index.
    expect(
      await isUsageCoveredAsync(file, {
        sessionId: 'seed-0',
        project: '/proj/a',
        startTime: 1_000,
        timestamp: 2_000,
      }),
    ).toBe(true);

    // Append one small line and verify sync check reads only the tail + anchors.
    const appendedLine =
      makeRecordLine({
        sessionId: 'appended-1',
        runScoped: true,
        startTime: 5_000,
        timestamp: 6_000,
      }) + '\n';
    fs.appendFileSync(file, appendedLine);

    const readFileSyncSpy = vi.spyOn(fs, 'readFileSync');
    let syncBytesRead = 0;
    const origReadSync = fs.readSync;
    vi.spyOn(fs, 'readSync').mockImplementation((...args) => {
      const n = origReadSync.apply(fs, args);
      syncBytesRead += n;
      return n;
    });

    expect(
      isUsageCoveredSync(file, {
        sessionId: 'appended-1',
        project: '/proj/a',
        startTime: 5_000,
        timestamp: 6_000,
      }),
    ).toBe(true);
    expect(readFileSyncSpy).not.toHaveBeenCalled();
    // Only head/tail/last-line anchors (384B) + appended line (~200B).
    expect(syncBytesRead).toBeLessThan(4_096);

    // Age mtime past racy window so a subsequent unchanged sync check does 0 reads.
    const oldTime = new Date(Date.now() - 10_000);
    fs.utimesSync(file, oldTime, oldTime);
    // Prime updated mtime once, then verify next hit performs zero readSync calls.
    expect(
      isUsageCoveredSync(file, {
        sessionId: 'appended-1',
        project: '/proj/a',
        startTime: 5_000,
        timestamp: 6_000,
      }),
    ).toBe(true);
    syncBytesRead = 0;
    expect(
      isUsageCoveredSync(file, {
        sessionId: 'seed-39',
        project: '/proj/a',
        startTime: 1_000,
        timestamp: 2_000,
      }),
    ).toBe(true);
    expect(syncBytesRead).toBe(0);
  });

  it('rebuilds index on truncation, inode replacement, and same-size in-place rewrite', async () => {
    const file = path.join(tmpDir, 'usage_record.jsonl');
    const lineA =
      makeRecordLine({ sessionId: 'sess-AAAA', project: '/proj/a' }) + '\n';
    const lineB =
      makeRecordLine({ sessionId: 'sess-BBBB', project: '/proj/a' }) + '\n';
    expect(Buffer.byteLength(lineA)).toBe(Buffer.byteLength(lineB));

    fs.writeFileSync(file, lineA + lineB);
    expect(
      await hasAuthoritativeLegacyCoverage(file, 'sess-AAAA', '/proj/a'),
    ).toBe(true);
    expect(
      await hasAuthoritativeLegacyCoverage(file, 'sess-BBBB', '/proj/a'),
    ).toBe(true);

    // 1. Truncate down to only lineA.
    fs.writeFileSync(file, lineA);
    expect(
      await hasAuthoritativeLegacyCoverage(file, 'sess-AAAA', '/proj/a'),
    ).toBe(true);
    expect(
      await hasAuthoritativeLegacyCoverage(file, 'sess-BBBB', '/proj/a'),
    ).toBe(false);

    // Verify truncation still populates cache cleanly for subsequent appends.
    fs.appendFileSync(file, lineB);
    expect(
      isUsageCoveredSync(file, {
        sessionId: 'sess-BBBB',
        project: '/proj/a',
        startTime: 1_000,
        timestamp: 2_000,
      }),
    ).toBe(true);

    // 2. Replace via rename (new inode).
    const replacement = path.join(tmpDir, 'replacement.jsonl');
    const lineC =
      makeRecordLine({ sessionId: 'sess-CCCC', project: '/proj/a' }) + '\n';
    fs.writeFileSync(replacement, lineC);
    fs.renameSync(replacement, file);
    expect(
      await hasAuthoritativeLegacyCoverage(file, 'sess-AAAA', '/proj/a'),
    ).toBe(false);
    expect(
      await hasAuthoritativeLegacyCoverage(file, 'sess-CCCC', '/proj/a'),
    ).toBe(true);

    // 3. Immediate same-size in-place rewrite preserving exact byte length (and
    // potentially same coarse kernel mtime tick).
    const lineD =
      makeRecordLine({ sessionId: 'sess-DDDD', project: '/proj/a' }) + '\n';
    expect(Buffer.byteLength(lineD)).toBe(Buffer.byteLength(lineC));
    const stBefore = fs.statSync(file);
    fs.writeFileSync(file, lineD);
    fs.utimesSync(file, stBefore.atime, stBefore.mtime);
    expect(
      isUsageCoveredSync(file, {
        sessionId: 'sess-CCCC',
        project: '/proj/a',
        startTime: 1_000,
        timestamp: 2_000,
      }),
    ).toBe(false);
    expect(
      isUsageCoveredSync(file, {
        sessionId: 'sess-DDDD',
        project: '/proj/a',
        startTime: 1_000,
        timestamp: 2_000,
      }),
    ).toBe(true);

    // 4. Single-line file WITHOUT trailing newline rewritten in place with
    // identical length and identical mtime inside the racy window.
    const noNlA = makeRecordLine({
      sessionId: 'sess-NONL-A',
      project: '/proj/a',
    });
    const noNlB = makeRecordLine({
      sessionId: 'sess-NONL-B',
      project: '/proj/a',
    });
    expect(Buffer.byteLength(noNlA)).toBe(Buffer.byteLength(noNlB));
    fs.writeFileSync(file, noNlA);
    expect(
      isUsageCoveredSync(file, {
        sessionId: 'sess-NONL-A',
        project: '/proj/a',
        startTime: 1_000,
        timestamp: 2_000,
      }),
    ).toBe(true);
    const stNoNl = fs.statSync(file);
    fs.writeFileSync(file, noNlB);
    fs.utimesSync(file, stNoNl.atime, stNoNl.mtime);
    expect(
      isUsageCoveredSync(file, {
        sessionId: 'sess-NONL-A',
        project: '/proj/a',
        startTime: 1_000,
        timestamp: 2_000,
      }),
    ).toBe(false);
    expect(
      isUsageCoveredSync(file, {
        sessionId: 'sess-NONL-B',
        project: '/proj/a',
        startTime: 1_000,
        timestamp: 2_000,
      }),
    ).toBe(true);
  });

  it('handles missing trailing newline, glued }{ records, corrupt lines, and >64KiB UTF-8 lines', async () => {
    const file = path.join(tmpDir, 'usage_record.jsonl');

    // Place a multi-byte sessionId character so its first byte is at offset
    // 65,535 and the remaining bytes cross the 65,536-byte chunk boundary.
    const precedingLines =
      ['{corrupt-json', 'null', '42', '[1,2,3]'].join('\n') + '\n';
    const wideHead = '{"version":1,"pad":"';
    const wideSessionKey = '","sessionId":"';
    const wideSessionId = '中文边界测试';
    const wideTail =
      '","project":"/proj/中文","runScoped":true,"startTime":10,"timestamp":20}';
    const fillerLen =
      65_535 -
      Buffer.byteLength(precedingLines) -
      Buffer.byteLength(wideHead) -
      Buffer.byteLength(wideSessionKey);
    expect(fillerLen).toBeGreaterThan(0);
    const straddlingLine =
      wideHead +
      'a'.repeat(fillerLen) +
      wideSessionKey +
      wideSessionId +
      wideTail;
    const multibyteStart =
      Buffer.byteLength(precedingLines) +
      Buffer.byteLength(wideHead) +
      fillerLen +
      Buffer.byteLength(wideSessionKey);
    expect(multibyteStart).toBe(65_535);
    expect(Buffer.byteLength(straddlingLine)).toBeGreaterThan(65_536);

    const gluedLine =
      makeRecordLine({
        sessionId: 'glued-1',
        runScoped: true,
        startTime: 100,
        timestamp: 200,
      }) +
      makeRecordLine({
        sessionId: 'glued-2',
        project: '/proj/a',
      });

    const trailingNoNl = makeRecordLine({
      sessionId: 'trailing-1',
      runScoped: true,
      startTime: 300,
      timestamp: 400,
    });

    fs.writeFileSync(
      file,
      [
        '{corrupt-json',
        'null',
        '42',
        '[1,2,3]',
        straddlingLine,
        gluedLine,
        trailingNoNl,
      ].join('\n'), // deliberately NO trailing '\n'
    );

    expect(
      await isUsageCoveredAsync(file, {
        sessionId: wideSessionId,
        project: '/proj/中文',
        startTime: 10,
        timestamp: 20,
      }),
    ).toBe(true);
    expect(
      isUsageCoveredSync(file, {
        sessionId: 'glued-1',
        project: '/proj/a',
        startTime: 100,
        timestamp: 200,
      }),
    ).toBe(true);
    expect(
      await hasAuthoritativeLegacyCoverage(file, 'glued-2', '/proj/a'),
    ).toBe(true);
    expect(
      isUsageCoveredSync(file, {
        sessionId: 'trailing-1',
        project: '/proj/a',
        startTime: 300,
        timestamp: 400,
      }),
    ).toBe(true);

    // Complete the trailing line with a newline and append one more glued record.
    fs.appendFileSync(
      file,
      '\n' +
        makeRecordLine({
          sessionId: 'after-trailing',
          project: '/proj/a',
        }) +
        '\n',
    );
    expect(
      await hasAuthoritativeLegacyCoverage(file, 'after-trailing', '/proj/a'),
    ).toBe(true);
    expect(
      isUsageCoveredSync(file, {
        sessionId: 'trailing-1',
        project: '/proj/a',
        startTime: 300,
        timestamp: 400,
      }),
    ).toBe(true);
  });

  it('coalesces 100 concurrent cold async queries via single-flight', async () => {
    const file = path.join(tmpDir, 'usage_record.jsonl');
    const lines = Array.from({ length: 200 }, (_, i) =>
      makeRecordLine({
        sessionId: `sf-${i}`,
        project: '/proj/a',
      }),
    );
    fs.writeFileSync(file, lines.join('\n') + '\n');

    const origOpen = fs.promises.open;
    let openCount = 0;
    vi.spyOn(fs.promises, 'open').mockImplementation(((
      p: fs.PathLike,
      flags?: string | number,
      mode?: fs.Mode,
    ) => {
      if (path.resolve(String(p)) === path.resolve(file)) {
        openCount++;
      }
      return origOpen(p, flags as number, mode);
    }) as typeof fs.promises.open);

    const results = await Promise.all(
      Array.from({ length: 100 }, (_, i) =>
        hasAuthoritativeLegacyCoverage(file, `sf-${i}`, '/proj/a'),
      ),
    );
    expect(results.every(Boolean)).toBe(true);
    // One scan open plus one post-close snapshot verification open, shared by all 100 callers.
    expect(openCount).toBeLessThanOrEqual(2);
  });

  it('evicts oldest paths beyond the 16-entry LRU limit without stale reads', async () => {
    const padIds = Array.from({ length: 200 }, (_, i) => `lru-pad-${i}`);
    const files: Array<{ file: string; size: number }> = [];
    for (let i = 0; i < 20; i++) {
      const file = path.join(tmpDir, `usage-${i}.jsonl`);
      const content =
        makeRecordLine({
          sessionId: `lru-big-${i}`,
          project: '/proj/a',
          runScoped: true,
          requestExecutionIds: padIds,
        }) +
        '\n' +
        makeRecordLine({
          sessionId: `lru-${i}`,
          project: '/proj/a',
        }) +
        '\n';
      fs.writeFileSync(file, content);
      files.push({ file, size: Buffer.byteLength(content) });
      expect(
        await hasAuthoritativeLegacyCoverage(file, `lru-${i}`, '/proj/a'),
      ).toBe(true);
    }
    expect(files[0]!.size).toBeGreaterThan(1_500);

    let syncBytesRead = 0;
    const origReadSync = fs.readSync;
    vi.spyOn(fs, 'readSync').mockImplementation((...args) => {
      const n = origReadSync.apply(fs, args);
      syncBytesRead += n;
      return n;
    });

    // File 0 was evicted by the 16-entry LRU cap, so a warm query must re-read
    // the whole file instead of hitting cached anchors.
    expect(
      isUsageCoveredSync(files[0]!.file, {
        sessionId: 'lru-0',
        project: '/proj/a',
        startTime: 1,
        timestamp: 2,
      }),
    ).toBe(true);
    expect(syncBytesRead).toBeGreaterThanOrEqual(files[0]!.size);

    // File 19 is still cached: only anchors plus the matched source line read.
    syncBytesRead = 0;
    expect(
      isUsageCoveredSync(files[19]!.file, {
        sessionId: 'lru-19',
        project: '/proj/a',
        startTime: 1,
        timestamp: 2,
      }),
    ).toBe(true);
    expect(syncBytesRead).toBeLessThanOrEqual(1_024);
    expect(syncBytesRead).toBeLessThan(files[19]!.size);

    // Mutate the evicted first file and verify re-read picks up the new record.
    fs.writeFileSync(
      files[0]!.file,
      makeRecordLine({ sessionId: 'lru-0-new', project: '/proj/a' }) + '\n',
    );
    expect(
      await hasAuthoritativeLegacyCoverage(files[0]!.file, 'lru-0', '/proj/a'),
    ).toBe(false);
    expect(
      await hasAuthoritativeLegacyCoverage(
        files[0]!.file,
        'lru-0-new',
        '/proj/a',
      ),
    ).toBe(true);
  });

  it('rejects stale coverage after a same-inode middle rewrite + append in sync and async queries', async () => {
    const file = path.join(tmpDir, 'usage_record.jsonl');
    const headLine =
      makeRecordLine({
        sessionId: 'head-sess',
        project: '/proj/a',
        startTime: 10,
        timestamp: 20,
      }) + '\n';
    const aLine =
      makeRecordLine({
        sessionId: 'sess-AAAA',
        project: '/proj/a',
        startTime: 1_000,
        timestamp: 2_000,
      }) + '\n';
    const bLine =
      makeRecordLine({
        sessionId: 'sess-BBBB',
        project: '/proj/a',
        startTime: 1_000,
        timestamp: 2_000,
      }) + '\n';
    expect(Buffer.byteLength(aLine)).toBe(Buffer.byteLength(bLine));
    const tailLine =
      makeRecordLine({
        sessionId: 'tail-sess',
        project: '/proj/a',
        startTime: 30,
        timestamp: 40,
        requestExecutionIds: Array.from(
          { length: 20 },
          (_, i) => `tail-pad-${i}`,
        ),
      }) + '\n';
    expect(Buffer.byteLength(headLine)).toBeGreaterThan(128);
    expect(Buffer.byteLength(tailLine)).toBeGreaterThan(256);
    const extraLine =
      makeRecordLine({
        sessionId: 'extra-sess',
        project: '/proj/a',
        startTime: 50,
        timestamp: 60,
      }) + '\n';

    const oldContent = headLine + aLine + tailLine;
    const newContent = headLine + bLine + tailLine + extraLine;

    // Sync path: prime cache, rewrite middle equal-length line and append.
    fs.writeFileSync(file, oldContent);
    expect(
      isUsageCoveredSync(file, {
        sessionId: 'sess-AAAA',
        project: '/proj/a',
        startTime: 1_000,
        timestamp: 2_000,
      }),
    ).toBe(true);
    fs.writeFileSync(file, newContent);
    const future = new Date(Date.now() + 10_000);
    fs.utimesSync(file, future, future);

    expect(
      isUsageCoveredSync(file, {
        sessionId: 'sess-AAAA',
        project: '/proj/a',
        startTime: 1_000,
        timestamp: 2_000,
      }),
    ).toBe(false);
    expect(
      isUsageCoveredSync(file, {
        sessionId: 'sess-BBBB',
        project: '/proj/a',
        startTime: 1_000,
        timestamp: 2_000,
      }),
    ).toBe(true);
    expect(
      isUsageCoveredSync(file, {
        sessionId: 'extra-sess',
        project: '/proj/a',
        startTime: 50,
        timestamp: 60,
      }),
    ).toBe(true);

    // Async path: same stale-cache scenario through the async loader.
    resetUsageCoverageIndexForTesting();
    fs.writeFileSync(file, oldContent);
    expect(
      await hasAuthoritativeLegacyCoverage(file, 'sess-AAAA', '/proj/a'),
    ).toBe(true);
    fs.writeFileSync(file, newContent);
    fs.utimesSync(file, future, future);
    expect(
      await hasAuthoritativeLegacyCoverage(file, 'sess-AAAA', '/proj/a'),
    ).toBe(false);
    expect(
      await hasAuthoritativeLegacyCoverage(file, 'sess-BBBB', '/proj/a'),
    ).toBe(true);
    expect(
      await hasAuthoritativeLegacyCoverage(file, 'extra-sess', '/proj/a'),
    ).toBe(true);
  });

  it('rejects same-stamp rewrites outside the 384-byte anchors', async () => {
    const uuidSessionId = '00000000-0000-4000-8000-000000000001';
    const uuidIds = Array.from(
      { length: 40 },
      (_, i) => `00000000-0000-4000-8000-${String(i + 100).padStart(12, '0')}`,
    );
    const productionShape = (project: string) =>
      JSON.stringify({
        version: 1,
        sessionId: uuidSessionId,
        timestamp: 1782864600000,
        startTime: 1782864000000,
        project,
        durationMs: 600_000,
        totalLatencyMs: 0,
        models: {
          'qwen-max': {
            requests: 1,
            inputTokens: 500,
            outputTokens: 500,
            cachedTokens: 0,
            thoughtsTokens: 0,
            totalTokens: 1_000,
            totalLatencyMs: 100,
          },
        },
        tools: { totalCalls: 0, totalSuccess: 0, totalFail: 0, byName: {} },
        files: { linesAdded: 0, linesRemoved: 0 },
        runScoped: true,
        requestExecutionIds: uuidIds,
      });
    const oldProjectLine = productionShape('/proj/alpha-to-beta');
    const newProjectLine = productionShape('/proj/alphi-to-beta');
    expect(Buffer.byteLength(oldProjectLine)).toBe(
      Buffer.byteLength(newProjectLine),
    );
    expect(oldProjectLine.indexOf('/proj/alpha')).toBeGreaterThanOrEqual(127);
    expect(Buffer.byteLength(oldProjectLine)).toBeGreaterThan(1_900);
    for (const useAsync of [false, true]) {
      await expectSameStampCoverageFlip(
        tmpDir,
        `project-middle-${useAsync ? 'async' : 'sync'}.jsonl`,
        oldProjectLine + '\n',
        newProjectLine + '\n',
        {
          sessionId: uuidSessionId,
          project: '/proj/alpha-to-beta',
          startTime: 1782864000000,
          timestamp: 1782864600000,
        },
        {
          sessionId: uuidSessionId,
          project: '/proj/alphi-to-beta',
          startTime: 1782864000000,
          timestamp: 1782864600000,
        },
        useAsync,
      );
    }

    const tailPad = 'z'.repeat(1_200);
    const trailingLine = (sessionId: string) =>
      JSON.stringify({
        version: 1,
        pad: 'p'.repeat(100),
        sessionId,
        project: '/proj/a',
        runScoped: true,
        startTime: 100,
        timestamp: 200,
        tailPad,
      });
    const oldTrailing = trailingLine('old-tail-mid');
    const newTrailing = trailingLine('new-tail-mid');
    expect(Buffer.byteLength(oldTrailing)).toBe(Buffer.byteLength(newTrailing));
    expect(oldTrailing.indexOf('old-tail-mid')).toBeGreaterThan(128);
    expect(Buffer.byteLength(oldTrailing)).toBeGreaterThan(1_400);
    await expectSameStampCoverageFlip(
      tmpDir,
      'trailing-mid-session.jsonl',
      oldTrailing,
      newTrailing,
      {
        sessionId: 'old-tail-mid',
        project: '/proj/a',
        startTime: 100,
        timestamp: 200,
      },
      {
        sessionId: 'new-tail-mid',
        project: '/proj/a',
        startTime: 100,
        timestamp: 200,
      },
      false,
    );

    const longSessionId = 's'.repeat(120);
    const windowRecord = (timestamp: number) =>
      JSON.stringify({
        version: 1,
        sessionId: longSessionId,
        timestamp,
        startTime: 1_000,
        project: '/proj/a',
        runScoped: true,
        requestExecutionIds: uuidIds,
      });
    const oldWindow = windowRecord(2_000);
    const newWindow = windowRecord(1_200);
    expect(Buffer.byteLength(oldWindow)).toBe(Buffer.byteLength(newWindow));
    expect(oldWindow.indexOf(':2000')).toBeGreaterThan(128);
    expect(Buffer.byteLength(oldWindow)).toBeGreaterThan(1_400);
    await expectSameStampCoverageFlip(
      tmpDir,
      'window-middle.jsonl',
      oldWindow + '\n',
      newWindow + '\n',
      {
        sessionId: longSessionId,
        project: '/proj/a',
        startTime: 1_000,
        timestamp: 2_000,
      },
      {
        sessionId: longSessionId,
        project: '/proj/a',
        startTime: 1_000,
        timestamp: 1_200,
      },
      false,
    );

    const headLine =
      makeRecordLine({
        sessionId: 'head-sess',
        project: '/proj/a',
        runScoped: true,
      }) + '\n';
    const oldMiddle =
      makeRecordLine({
        sessionId: 'old-mid',
        project: '/proj/a',
        runScoped: true,
        startTime: 100,
        timestamp: 200,
      }) + '\n';
    const newMiddle =
      makeRecordLine({
        sessionId: 'new-mid',
        project: '/proj/a',
        runScoped: true,
        startTime: 100,
        timestamp: 200,
      }) + '\n';
    expect(Buffer.byteLength(oldMiddle)).toBe(Buffer.byteLength(newMiddle));
    expect(Buffer.byteLength(headLine)).toBeGreaterThan(128);
    const tailLine =
      makeRecordLine({ sessionId: 'tail-sess', project: '/proj/a' }) + '\n';
    for (const useAsync of [false, true]) {
      await expectSameStampCoverageFlip(
        tmpDir,
        `middle-line-${useAsync ? 'async' : 'sync'}.jsonl`,
        headLine + oldMiddle + tailLine,
        headLine + newMiddle + tailLine,
        {
          sessionId: 'old-mid',
          project: '/proj/a',
          startTime: 100,
          timestamp: 200,
        },
        {
          sessionId: 'new-mid',
          project: '/proj/a',
          startTime: 100,
          timestamp: 200,
        },
        useAsync,
      );
    }
  });

  it('revalidates a racy snapshot after the mtime guard window passes', async () => {
    const file = path.join(tmpDir, 'racy-window-expired.jsonl');
    const headLine =
      makeRecordLine({
        sessionId: 'head-sess',
        project: '/proj/a',
        runScoped: true,
      }) + '\n';
    const oldLine =
      makeRecordLine({
        sessionId: 'old-exp',
        project: '/proj/a',
        runScoped: true,
        startTime: 100,
        timestamp: 200,
      }) + '\n';
    const newLine =
      makeRecordLine({
        sessionId: 'new-exp',
        project: '/proj/a',
        runScoped: true,
        startTime: 100,
        timestamp: 200,
      }) + '\n';
    expect(Buffer.byteLength(oldLine)).toBe(Buffer.byteLength(newLine));
    const tailLine =
      makeRecordLine({ sessionId: 'tail-sess', project: '/proj/a' }) + '\n';
    expect(Buffer.byteLength(headLine)).toBeGreaterThan(128);
    fs.writeFileSync(file, headLine + oldLine + tailLine);
    const oldTarget = {
      sessionId: 'old-exp',
      project: '/proj/a',
      startTime: 100,
      timestamp: 200,
    };
    const newTarget = {
      sessionId: 'new-exp',
      project: '/proj/a',
      startTime: 100,
      timestamp: 200,
    };
    expect(isUsageCoveredSync(file, oldTarget)).toBe(true);
    const oldStat = fs.statSync(file, { bigint: true });
    fs.writeFileSync(file, headLine + newLine + tailLine);
    vi.spyOn(fs, 'fstatSync').mockReturnValue(oldStat);
    try {
      await new Promise((resolve) => setTimeout(resolve, 2_200));
      expect(isUsageCoveredSync(file, oldTarget)).toBe(false);
      expect(isUsageCoveredSync(file, newTarget)).toBe(true);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('revalidates a shared scan result after an in-place rewrite during close', async () => {
    const file = path.join(tmpDir, 'inflight-rewrite.jsonl');
    const headLine =
      makeRecordLine({
        sessionId: 'head-sess',
        project: '/proj/a',
        runScoped: true,
      }) + '\n';
    const aLine =
      makeRecordLine({ sessionId: 'sess-inflight-A', project: '/proj/a' }) +
      '\n';
    const bLine =
      makeRecordLine({ sessionId: 'sess-inflight-B', project: '/proj/a' }) +
      '\n';
    expect(Buffer.byteLength(aLine)).toBe(Buffer.byteLength(bLine));
    const tailLine =
      makeRecordLine({ sessionId: 'tail-sess', project: '/proj/a' }) + '\n';
    fs.writeFileSync(file, headLine + aLine + tailLine);

    let closeReached = false;
    let releaseClose!: () => void;
    const closeGate = new Promise<void>((resolve) => {
      releaseClose = resolve;
    });
    let delayed = false;
    let ledgerOpens = 0;
    const origOpen = fs.promises.open;
    vi.spyOn(fs.promises, 'open').mockImplementation((async (
      p: fs.PathLike,
      flags?: string | number,
      mode?: fs.Mode,
    ) => {
      const handle = await origOpen(p, flags as number, mode);
      if (path.resolve(String(p)) === path.resolve(file)) {
        ledgerOpens++;
        if (ledgerOpens === 2 && !delayed) {
          delayed = true;
          const origClose = handle.close.bind(handle);
          handle.close = async () => {
            closeReached = true;
            await closeGate;
            return origClose();
          };
        }
      }
      return handle;
    }) as typeof fs.promises.open);

    const first = hasAuthoritativeLegacyCoverage(file, 'other', '/proj/a');
    while (!closeReached) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    fs.writeFileSync(file, headLine + bLine + tailLine);
    const staleA = isUsageCoveredAsync(file, {
      sessionId: 'sess-inflight-A',
      project: '/proj/a',
      startTime: 1_000,
      timestamp: 2_000,
    });
    releaseClose();
    await first;
    await expect(staleA).resolves.toBe(false);
    expect(
      await isUsageCoveredAsync(file, {
        sessionId: 'sess-inflight-B',
        project: '/proj/a',
        startTime: 1_000,
        timestamp: 2_000,
      }),
    ).toBe(true);
  });

  it('rejects same-stamp rewrite of a trailing record without a newline', async () => {
    const exercise = async (useAsync: boolean, fileName: string) => {
      resetUsageCoverageIndexForTesting();
      const file = path.join(tmpDir, fileName);
      const headLine =
        makeRecordLine({
          sessionId: 'head-sess',
          project: '/proj/a',
          startTime: 10,
          timestamp: 20,
        }) + '\n';
      const oldLine = makeRecordLine({
        sessionId: 'old-B',
        project: '/proj/a',
        runScoped: true,
        startTime: 100,
        timestamp: 200,
      });
      const newLine = makeRecordLine({
        sessionId: 'new-C',
        project: '/proj/a',
        runScoped: true,
        startTime: 100,
        timestamp: 200,
      });
      expect(Buffer.byteLength(oldLine)).toBe(Buffer.byteLength(newLine));
      fs.writeFileSync(file, headLine + oldLine);
      const oldTarget = {
        sessionId: 'old-B',
        project: '/proj/a',
        startTime: 100,
        timestamp: 200,
      };
      const newTarget = {
        sessionId: 'new-C',
        project: '/proj/a',
        startTime: 100,
        timestamp: 200,
      };
      if (useAsync) {
        expect(await isUsageCoveredAsync(file, oldTarget)).toBe(true);
      } else {
        expect(isUsageCoveredSync(file, oldTarget)).toBe(true);
      }
      const oldStat = fs.statSync(file, { bigint: true });
      fs.writeFileSync(file, headLine + newLine);
      if (useAsync) {
        const origOpen = fs.promises.open;
        vi.spyOn(fs.promises, 'open').mockImplementation((async (
          p: fs.PathLike,
          flags?: string | number,
          mode?: fs.Mode,
        ) => {
          const handle = await origOpen(p, flags as number, mode);
          if (path.resolve(String(p)) === path.resolve(file)) {
            handle.stat = (async () =>
              oldStat) as unknown as typeof handle.stat;
          }
          return handle;
        }) as typeof fs.promises.open);
        vi.spyOn(fs.promises, 'stat').mockImplementation((() =>
          Promise.resolve(oldStat)) as unknown as typeof fs.promises.stat);
        try {
          expect(await isUsageCoveredAsync(file, oldTarget)).toBe(false);
          expect(await isUsageCoveredAsync(file, newTarget)).toBe(true);
        } finally {
          vi.restoreAllMocks();
        }
      } else {
        vi.spyOn(fs, 'fstatSync').mockReturnValue(oldStat);
        try {
          expect(isUsageCoveredSync(file, oldTarget)).toBe(false);
          expect(isUsageCoveredSync(file, newTarget)).toBe(true);
        } finally {
          vi.restoreAllMocks();
        }
      }
    };
    await exercise(false, 'trailing-sync.jsonl');
    await exercise(true, 'trailing-async.jsonl');
  });

  it('rejects same-stamp rewrite of a long trailing record whose changed sessionId is near EOF', () => {
    const file = path.join(tmpDir, 'long-tail-no-newline.jsonl');
    const headLine =
      makeRecordLine({
        sessionId: 'head-sess',
        project: '/proj/a',
        startTime: 10,
        timestamp: 20,
      }) + '\n';
    const pad = 'p'.repeat(200);
    const longOld = JSON.stringify({
      version: 1,
      pad,
      sessionId: 'old-tail-X',
      project: '/proj/a',
      runScoped: true,
      startTime: 100,
      timestamp: 200,
    });
    const longNew = JSON.stringify({
      version: 1,
      pad,
      sessionId: 'new-tail-X',
      project: '/proj/a',
      runScoped: true,
      startTime: 100,
      timestamp: 200,
    });
    expect(Buffer.byteLength(longOld)).toBe(Buffer.byteLength(longNew));
    const sessionOffset = longOld.indexOf('old-tail-X');
    expect(sessionOffset).toBeGreaterThan(128);
    expect(longOld.length - (sessionOffset + 'old-tail-X'.length)).toBeLessThan(
      128,
    );
    fs.writeFileSync(file, headLine + longOld);
    const oldTarget = {
      sessionId: 'old-tail-X',
      project: '/proj/a',
      startTime: 100,
      timestamp: 200,
    };
    const newTarget = {
      sessionId: 'new-tail-X',
      project: '/proj/a',
      startTime: 100,
      timestamp: 200,
    };
    expect(isUsageCoveredSync(file, oldTarget)).toBe(true);
    const oldStat = fs.statSync(file, { bigint: true });
    fs.writeFileSync(file, headLine + longNew);
    vi.spyOn(fs, 'fstatSync').mockReturnValue(oldStat);
    try {
      expect(isUsageCoveredSync(file, oldTarget)).toBe(false);
      expect(isUsageCoveredSync(file, newTarget)).toBe(true);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('rejects same-stamp rewrite of the final long newline-terminated record', () => {
    const file = path.join(tmpDir, 'long-tail-newline.jsonl');
    const headLine =
      makeRecordLine({
        sessionId: 'head-sess',
        project: '/proj/a',
        startTime: 10,
        timestamp: 20,
      }) + '\n';
    const padIds = Array.from({ length: 60 }, (_, i) => `long-pad-${i}`);
    const longOld = makeRecordLine({
      sessionId: 'old-long-B',
      project: '/proj/a',
      runScoped: true,
      startTime: 100,
      timestamp: 200,
      requestExecutionIds: padIds,
    });
    const longNew = makeRecordLine({
      sessionId: 'new-long-C',
      project: '/proj/a',
      runScoped: true,
      startTime: 100,
      timestamp: 200,
      requestExecutionIds: padIds,
    });
    expect(Buffer.byteLength(longOld)).toBe(Buffer.byteLength(longNew));
    expect(Buffer.byteLength(longOld)).toBeGreaterThan(376);
    fs.writeFileSync(file, headLine + longOld + '\n');
    const oldTarget = {
      sessionId: 'old-long-B',
      project: '/proj/a',
      startTime: 100,
      timestamp: 200,
    };
    const newTarget = {
      sessionId: 'new-long-C',
      project: '/proj/a',
      startTime: 100,
      timestamp: 200,
    };
    expect(isUsageCoveredSync(file, oldTarget)).toBe(true);
    const oldStat = fs.statSync(file, { bigint: true });
    fs.writeFileSync(file, headLine + longNew + '\n');
    vi.spyOn(fs, 'fstatSync').mockReturnValue(oldStat);
    try {
      expect(isUsageCoveredSync(file, oldTarget)).toBe(false);
      expect(isUsageCoveredSync(file, newTarget)).toBe(true);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('rejects a stale window when the rewritten source keeps sessionId/project but shortens bounds', async () => {
    const file = path.join(tmpDir, 'usage_record.jsonl');
    const headLine =
      makeRecordLine({
        sessionId: 'head-sess',
        project: '/proj/a',
        startTime: 10,
        timestamp: 20,
      }) + '\n';
    const tailLine =
      makeRecordLine({
        sessionId: 'tail-sess',
        project: '/proj/a',
        startTime: 30,
        timestamp: 40,
        requestExecutionIds: Array.from(
          { length: 20 },
          (_, i) => `tail-pad-${i}`,
        ),
      }) + '\n';
    const oldWindow =
      makeRecordLine({
        sessionId: 'sess-window',
        project: '/proj/a',
        runScoped: true,
        startTime: 1_000,
        timestamp: 2_000,
      }) + '\n';
    const newWindow =
      makeRecordLine({
        sessionId: 'sess-window',
        project: '/proj/a',
        runScoped: true,
        startTime: 1_000,
        timestamp: 1_200,
      }) + '\n';
    expect(Buffer.byteLength(oldWindow)).toBe(Buffer.byteLength(newWindow));
    const extraLine =
      makeRecordLine({
        sessionId: 'extra-sess',
        project: '/proj/a',
        runScoped: true,
        startTime: 50,
        timestamp: 60,
      }) + '\n';
    const target = {
      sessionId: 'sess-window',
      project: '/proj/a',
      startTime: 1_000,
      timestamp: 2_000,
    };
    const oldContent = headLine + oldWindow + tailLine;
    const newContent = headLine + newWindow + tailLine + extraLine;
    const future = new Date(Date.now() + 10_000);

    fs.writeFileSync(file, oldContent);
    expect(isUsageCoveredSync(file, target)).toBe(true);
    fs.writeFileSync(file, newContent);
    fs.utimesSync(file, future, future);
    expect(isUsageCoveredSync(file, target)).toBe(false);
    expect(
      isUsageCoveredSync(file, {
        sessionId: 'sess-window',
        project: '/proj/a',
        startTime: 1_000,
        timestamp: 1_200,
      }),
    ).toBe(true);

    resetUsageCoverageIndexForTesting();
    fs.writeFileSync(file, oldContent);
    expect(await isUsageCoveredAsync(file, target)).toBe(true);
    fs.writeFileSync(file, newContent);
    fs.utimesSync(file, future, future);
    expect(await isUsageCoveredAsync(file, target)).toBe(false);
  });

  it('does not reuse an in-flight scan after the ledger path is replaced', async () => {
    const file = path.join(tmpDir, 'usage_record.jsonl');
    const replacement = path.join(tmpDir, 'replacement.jsonl');
    const padIds = Array.from({ length: 120 }, (_, i) => `repl-pad-${i}`);
    const padLines = (prefix: string) =>
      Array.from({ length: 70 }, (_, i) =>
        makeRecordLine({
          sessionId: `${prefix}-${i}`,
          project: '/proj/a',
          runScoped: true,
          startTime: 100,
          timestamp: 200,
          requestExecutionIds: padIds,
        }),
      );
    fs.writeFileSync(
      file,
      [
        makeRecordLine({ sessionId: 'sess-A', project: '/proj/a' }),
        ...padLines('old'),
      ].join('\n') + '\n',
    );
    expect(fs.statSync(file).size).toBeGreaterThan(64 * 1024);
    fs.writeFileSync(
      replacement,
      [
        makeRecordLine({ sessionId: 'sess-new', project: '/proj/a' }),
        ...padLines('new'),
      ].join('\n') + '\n',
    );

    let pendingFirstRead = true;
    let renamed = false;
    let releaseRename!: () => void;
    const renameGate = new Promise<void>((resolve) => {
      releaseRename = resolve;
    });
    const origOpen = fs.promises.open;
    vi.spyOn(fs.promises, 'open').mockImplementation((async (
      p: fs.PathLike,
      flags?: string | number,
      mode?: fs.Mode,
    ) => {
      const handle = await origOpen(p, flags as number, mode);
      if (path.resolve(String(p)) === path.resolve(file) && !renamed) {
        const origRead = handle.read.bind(handle) as (
          ...args: unknown[]
        ) => Promise<{ bytesRead: number; buffer: Buffer }>;
        let wrapped = false;
        handle.read = (async (...args: unknown[]) => {
          const res = await origRead(...args);
          if (!wrapped) {
            wrapped = true;
            pendingFirstRead = false;
            await renameGate;
            if (!renamed) {
              renamed = true;
              fs.renameSync(replacement, file);
            }
          }
          return res;
        }) as unknown as typeof handle.read;
      }
      return handle;
    }) as typeof fs.promises.open);

    const first = hasAuthoritativeLegacyCoverage(
      file,
      'missing-sess',
      '/proj/a',
    );
    while (pendingFirstRead) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    const joined = hasAuthoritativeLegacyCoverage(file, 'sess-A', '/proj/a');
    releaseRename();
    await expect(first).resolves.toBe(false);
    await expect(joined).resolves.toBe(false);
    expect(
      await hasAuthoritativeLegacyCoverage(file, 'sess-new', '/proj/a'),
    ).toBe(true);
  });

  it('rejects a completed scan when the ledger path is replaced before path identity verification', async () => {
    const file = path.join(tmpDir, 'usage_record.jsonl');
    const replacement = path.join(tmpDir, 'replacement.jsonl');
    fs.writeFileSync(
      file,
      makeRecordLine({ sessionId: 'sess-A', project: '/proj/a' }) + '\n',
    );
    fs.writeFileSync(
      replacement,
      makeRecordLine({ sessionId: 'sess-new', project: '/proj/a' }) + '\n',
    );

    let statCalls = 0;
    let renamed = false;
    const origStat = fs.promises.stat;
    vi.spyOn(fs.promises, 'stat').mockImplementation((async (
      p: fs.PathLike,
      options?: fs.StatOptions,
    ) => {
      if (path.resolve(String(p)) === path.resolve(file) && ++statCalls === 2) {
        renamed = true;
        fs.renameSync(replacement, file);
      }
      return origStat(p, options);
    }) as typeof fs.promises.stat);

    expect(
      await hasAuthoritativeLegacyCoverage(file, 'sess-A', '/proj/a'),
    ).toBe(false);
    expect(renamed).toBe(true);
    expect(
      await hasAuthoritativeLegacyCoverage(file, 'sess-new', '/proj/a'),
    ).toBe(true);
  });

  it('does not merge partially overlapping windows or drop a later dominated window', async () => {
    const file = path.join(tmpDir, 'usage_record.jsonl');
    fs.writeFileSync(
      file,
      [
        // Out-of-order dominated window inserted after its dominator.
        makeRecordLine({
          sessionId: 'dominated',
          project: '/proj/a',
          runScoped: true,
          startTime: 1_000,
          timestamp: 31_000,
        }),
        makeRecordLine({
          sessionId: 'dominated',
          project: '/proj/a',
          runScoped: true,
          startTime: 5_000,
          timestamp: 15_000,
        }),
        // Two windows that overlap but neither contains the other.
        makeRecordLine({
          sessionId: 'overlap',
          project: '/proj/a',
          runScoped: true,
          startTime: 10_000,
          timestamp: 20_000,
        }),
        makeRecordLine({
          sessionId: 'overlap',
          project: '/proj/a',
          runScoped: true,
          startTime: 15_000,
          timestamp: 25_000,
        }),
      ].join('\n') + '\n',
    );

    expect(
      isUsageCoveredSync(file, {
        sessionId: 'dominated',
        project: '/proj/a',
        startTime: 10_000,
        timestamp: 20_000,
      }),
    ).toBe(true);
    expect(
      isUsageCoveredSync(file, {
        sessionId: 'overlap',
        project: '/proj/a',
        startTime: 12_000,
        timestamp: 23_000,
      }),
    ).toBe(false);
  });

  it('keeps trailing legacy records project-isolated and ignores non-numeric window times', async () => {
    const file = path.join(tmpDir, 'usage_record.jsonl');
    fs.writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        sessionId: 'malformed-window',
        project: '/proj/a',
        startTime: null,
        timestamp: 999_999_999,
        durationMs: 1,
        models: {},
        tools: { totalCalls: 0, totalSuccess: 0, totalFail: 0, byName: {} },
        files: { linesAdded: 0, linesRemoved: 0 },
        runScoped: true,
      }) +
        '\n' +
        // Last line with NO trailing newline => parsed into trailing bucket.
        makeRecordLine({ sessionId: 'sess-trail', project: '/proj/beta' }),
    );
    expect(
      await hasAuthoritativeLegacyCoverage(file, 'sess-trail', '/proj/alpha'),
    ).toBe(false);
    expect(
      await hasAuthoritativeLegacyCoverage(file, 'sess-trail', '/proj/beta'),
    ).toBe(true);
    expect(
      isUsageCoveredSync(file, {
        sessionId: 'sess-trail',
        project: '/proj/alpha',
        startTime: 1,
        timestamp: 2,
      }),
    ).toBe(false);
    expect(
      await isUsageCoveredAsync(file, {
        sessionId: 'malformed-window',
        project: '/proj/a',
        startTime: 100,
        timestamp: 200,
      }),
    ).toBe(false);
  });

  it('caches symlinked ledgers and invalidates when the symlink is re-pointed', async () => {
    if (process.platform === 'win32') return;
    const targetA = path.join(tmpDir, 'ledger-a.jsonl');
    const targetB = path.join(tmpDir, 'ledger-b.jsonl');
    const link = path.join(tmpDir, 'usage_record.jsonl');
    const padIds = Array.from({ length: 200 }, (_, i) => `sym-pad-${i}`);
    const bigLine =
      makeRecordLine({
        sessionId: 'sym-big',
        project: '/proj/a',
        runScoped: true,
        requestExecutionIds: padIds,
      }) + '\n';
    const contentA =
      bigLine +
      makeRecordLine({
        sessionId: 'sym-A',
        project: '/proj/a',
      }) +
      '\n';
    const contentB =
      bigLine +
      makeRecordLine({
        sessionId: 'sym-B',
        project: '/proj/a',
      }) +
      '\n';
    fs.writeFileSync(targetA, contentA);
    fs.writeFileSync(targetB, contentB);
    fs.symlinkSync(targetA, link);
    expect(Buffer.byteLength(contentA)).toBeGreaterThan(1_500);

    expect(await hasAuthoritativeLegacyCoverage(link, 'sym-A', '/proj/a')).toBe(
      true,
    );

    const readFileSyncSpy = vi.spyOn(fs, 'readFileSync');
    let syncBytesRead = 0;
    const origReadSync = fs.readSync;
    vi.spyOn(fs, 'readSync').mockImplementation((...args) => {
      const n = origReadSync.apply(fs, args);
      syncBytesRead += n;
      return n;
    });
    expect(
      isUsageCoveredSync(link, {
        sessionId: 'sym-A',
        project: '/proj/a',
        startTime: 1,
        timestamp: 2,
      }),
    ).toBe(true);
    expect(readFileSyncSpy).not.toHaveBeenCalled();
    expect(syncBytesRead).toBeLessThanOrEqual(1_024);
    expect(syncBytesRead).toBeLessThan(Buffer.byteLength(contentA));

    // Re-point the symlink atomically to a different inode.
    const pendingLink = path.join(tmpDir, 'usage_record.next');
    fs.symlinkSync(targetB, pendingLink);
    fs.renameSync(pendingLink, link);
    syncBytesRead = 0;
    expect(
      isUsageCoveredSync(link, {
        sessionId: 'sym-A',
        project: '/proj/a',
        startTime: 1,
        timestamp: 2,
      }),
    ).toBe(false);
    expect(
      isUsageCoveredSync(link, {
        sessionId: 'sym-B',
        project: '/proj/a',
        startTime: 1,
        timestamp: 2,
      }),
    ).toBe(true);
    expect(readFileSyncSpy).not.toHaveBeenCalled();
  });

  it('fails open on missing, non-regular, and unreadable files, and follows symlinked ledgers without readFileSync', async () => {
    const missing = path.join(tmpDir, 'does-not-exist.jsonl');
    expect(await hasAuthoritativeLegacyCoverage(missing, 's1', '/proj/a')).toBe(
      false,
    );
    expect(
      isUsageCoveredSync(missing, {
        sessionId: 's1',
        project: '/proj/a',
        startTime: 1,
        timestamp: 2,
      }),
    ).toBe(false);

    // Directory (non-regular file) must fail open without throwing.
    const dirAsFile = path.join(tmpDir, 'dir-as-usage');
    fs.mkdirSync(dirAsFile);
    expect(
      await hasAuthoritativeLegacyCoverage(dirAsFile, 's1', '/proj/a'),
    ).toBe(false);
    expect(
      isUsageCoveredSync(dirAsFile, {
        sessionId: 's1',
        project: '/proj/a',
        startTime: 1,
        timestamp: 2,
      }),
    ).toBe(false);

    if (process.platform !== 'win32') {
      const target = path.join(tmpDir, 'real-usage.jsonl');
      const link = path.join(tmpDir, 'link-usage.jsonl');
      fs.writeFileSync(
        target,
        makeRecordLine({ sessionId: 'sym-1', project: '/proj/a' }) + '\n',
      );
      fs.symlinkSync(target, link);

      const readFileSyncSpy = vi.spyOn(fs, 'readFileSync');
      expect(
        await hasAuthoritativeLegacyCoverage(link, 'sym-1', '/proj/a'),
      ).toBe(true);
      expect(
        isUsageCoveredSync(link, {
          sessionId: 'sym-1',
          project: '/proj/a',
          startTime: 1,
          timestamp: 2,
        }),
      ).toBe(true);
      expect(readFileSyncSpy).not.toHaveBeenCalled();

      if (process.getuid?.() !== 0) {
        const unreadable = path.join(tmpDir, 'unreadable.jsonl');
        fs.writeFileSync(
          unreadable,
          makeRecordLine({ sessionId: 'no-perm', project: '/proj/a' }) + '\n',
        );
        fs.chmodSync(unreadable, 0o000);
        try {
          expect(
            await hasAuthoritativeLegacyCoverage(
              unreadable,
              'no-perm',
              '/proj/a',
            ),
          ).toBe(false);
          expect(
            isUsageCoveredSync(unreadable, {
              sessionId: 'no-perm',
              project: '/proj/a',
              startTime: 1,
              timestamp: 2,
            }),
          ).toBe(false);
        } finally {
          fs.chmodSync(unreadable, 0o600);
        }
      }
    }
  });

  it('recordUsageCommittedInCoverageCache folds both local and racing external appends', () => {
    const file = path.join(tmpDir, 'usage_record.jsonl');
    fs.writeFileSync(
      file,
      makeRecordLine({
        sessionId: 'base-1',
        runScoped: true,
        startTime: 100,
        timestamp: 200,
      }) + '\n',
    );
    expect(
      isUsageCoveredSync(file, {
        sessionId: 'base-1',
        project: '/proj/a',
        startTime: 100,
        timestamp: 200,
      }),
    ).toBe(true);

    // Simulate a >20 KiB racing external append plus our own commit append.
    const bigIds = Array.from({ length: 1_200 }, (_, i) => `race-id-${i}`);
    fs.appendFileSync(
      file,
      [
        makeRecordLine({
          sessionId: 'external-race',
          runScoped: true,
          startTime: 300,
          timestamp: 400,
        }),
        makeRecordLine({
          sessionId: 'local-commit',
          transcriptRebuild: true,
          startTime: 500,
          timestamp: 600,
        }),
        makeRecordLine({
          sessionId: 'big-filler',
          runScoped: true,
          startTime: 700,
          timestamp: 800,
          requestExecutionIds: bigIds,
        }),
      ].join('\n') + '\n',
    );
    recordUsageCommittedInCoverageCache(file);

    // Because recordUsageCommittedInCoverageCache already folded the >20 KiB
    // tail and updated snapshotStamp, subsequent checks must hit the cache and
    // read at most the 384B anchors (never re-reading the >20 KiB payload).
    let syncBytesRead = 0;
    const origReadSync = fs.readSync;
    vi.spyOn(fs, 'readSync').mockImplementation((...args) => {
      const n = origReadSync.apply(fs, args);
      syncBytesRead += n;
      return n;
    });

    expect(
      isUsageCoveredSync(file, {
        sessionId: 'external-race',
        project: '/proj/a',
        startTime: 300,
        timestamp: 400,
      }),
    ).toBe(true);
    expect(
      isUsageCoveredSync(file, {
        sessionId: 'local-commit',
        project: '/proj/a',
        startTime: 500,
        timestamp: 600,
      }),
    ).toBe(true);
    // Two racy-window hits read anchors plus each matched small source line,
    // whereas omitting recordUsageCommittedInCoverageCache parses >20 KiB.
    expect(syncBytesRead).toBeLessThanOrEqual(2_048);
  });
});
