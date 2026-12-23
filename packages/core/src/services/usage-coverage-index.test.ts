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
    const padIds = Array.from({ length: 1_500 }, (_, i) => `exec-${i}-padding`);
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
    expect(initialSize).toBeGreaterThan(1_000_000);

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
    // Only head anchor (128B) + tail anchor (256B) + appended line (~200B).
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

    // Construct a >64KiB line whose multi-byte UTF-8 character straddles the 65,536-byte boundary.
    const prefix = '{"version":1,"pad":"';
    const fillerLen = 65_535 - Buffer.byteLength(prefix);
    const straddlingLine =
      prefix +
      'a'.repeat(fillerLen) +
      '中文边界测试' +
      '","sessionId":"wide-utf8","project":"/proj/中文","runScoped":true,"startTime":10,"timestamp":20}';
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
        sessionId: 'wide-utf8',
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
    expect(openCount).toBe(1);
  });

  it('evicts oldest paths beyond the 16-entry LRU limit without stale reads', async () => {
    const files: string[] = [];
    for (let i = 0; i < 20; i++) {
      const f = path.join(tmpDir, `usage-${i}.jsonl`);
      fs.writeFileSync(
        f,
        makeRecordLine({ sessionId: `lru-${i}`, project: '/proj/a' }) + '\n',
      );
      files.push(f);
      expect(
        await hasAuthoritativeLegacyCoverage(f, `lru-${i}`, '/proj/a'),
      ).toBe(true);
    }

    // Mutate the evicted first file and verify re-read picks up the new record.
    fs.writeFileSync(
      files[0]!,
      makeRecordLine({ sessionId: 'lru-0-new', project: '/proj/a' }) + '\n',
    );
    expect(
      await hasAuthoritativeLegacyCoverage(files[0]!, 'lru-0', '/proj/a'),
    ).toBe(false);
    expect(
      await hasAuthoritativeLegacyCoverage(files[0]!, 'lru-0-new', '/proj/a'),
    ).toBe(true);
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
    // Two racy-window anchor checks read at most 2 * (128 + 256) = 768 bytes,
    // whereas omitting recordUsageCommittedInCoverageCache reads >20 KiB.
    expect(syncBytesRead).toBeLessThanOrEqual(768);
  });
});
