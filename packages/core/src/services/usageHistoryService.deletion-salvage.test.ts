/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import vm from 'node:vm';
import v8 from 'node:v8';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Storage } from '../config/storage.js';
import { sanitizeCwd } from '../utils/paths.js';
import { sessionTelemetrySidecarPathForTranscript } from './session-telemetry-sidecar.js';
import {
  _resetReplayCacheForTest,
  commitUsageBeforeTranscriptDeletion,
  dedupBySessionId,
  loadUsageHistory,
  loadUsageHistoryWithLive,
  persistUsageBeforeTranscriptDeletion,
  prepareUsageBeforeTranscriptDeletion,
  type UsageSummaryRecord,
} from './usageHistoryService.js';
import {
  checkUsageCoverageSync,
  getUsageCoverageIndexStatsForTesting,
  hasAuthoritativeLegacyCoverage,
  isUsageCoveredSync,
} from './usage-coverage-index.js';
import {
  buildUsageDashboard,
  loadUsageDashboardSources,
} from './usage-dashboard-service.js';

function forceGc(): void {
  try {
    v8.setFlagsFromString('--expose_gc');
    const gc = vm.runInNewContext('gc') as unknown as (() => void) | undefined;
    gc?.();
  } catch {
    // Best-effort GC when the V8 flag is unavailable.
  }
}

function makeUsageRecord(
  overrides: Partial<UsageSummaryRecord>,
): UsageSummaryRecord {
  return {
    version: 1,
    sessionId: 'sess-default',
    project: '/salvage/project',
    startTime: Date.parse('2026-07-01T00:00:00.000Z'),
    timestamp: Date.parse('2026-07-01T00:01:00.000Z'),
    durationMs: 60_000,
    models: {
      'qwen-max': {
        requests: 1,
        inputTokens: 500,
        outputTokens: 500,
        cachedTokens: 0,
        thoughtsTokens: 0,
        totalTokens: 1_000,
      },
    },
    tools: { totalCalls: 0, totalSuccess: 0, totalFail: 0, byName: {} },
    files: { linesAdded: 0, linesRemoved: 0 },
    ...overrides,
  };
}

function writeTranscript(
  filePath: string,
  options: {
    sessionId: string;
    cwd: string;
    startIso?: string;
    endIso?: string;
    tokens?: number;
    extraLines?: string[];
    leadingLines?: string[];
    requestId?: string;
    events?: Array<{ tokens: number; requestId?: string }>;
  },
): void {
  const startIso = options.startIso ?? '2026-07-01T00:00:00.000Z';
  const endIso = options.endIso ?? '2026-07-01T00:00:10.000Z';
  const tokens = options.tokens ?? 1_000;
  const events = options.events ?? [{ tokens, requestId: options.requestId }];
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const lines: string[] = [
    ...(options.leadingLines ?? []),
    JSON.stringify({
      uuid: `u-hdr-${options.sessionId}`,
      parentUuid: null,
      sessionId: options.sessionId,
      cwd: options.cwd,
      timestamp: startIso,
      type: 'user',
      version: '1.0.0',
      message: { role: 'user', parts: [{ text: 'hi' }] },
    }),
    ...(options.extraLines ?? []),
    ...events.map((event, index) =>
      JSON.stringify({
        uuid: `u-tel-${options.sessionId}-${index}`,
        parentUuid: `u-hdr-${options.sessionId}`,
        sessionId: options.sessionId,
        cwd: options.cwd,
        timestamp: endIso,
        type: 'system',
        subtype: 'ui_telemetry',
        systemPayload: {
          uiEvent: {
            'event.name': 'qwen-code.api_response',
            'event.timestamp': endIso,
            model: 'qwen-max',
            duration_ms: 100,
            input_token_count: Math.floor(event.tokens / 2),
            output_token_count: event.tokens - Math.floor(event.tokens / 2),
            cached_content_token_count: 0,
            thoughts_token_count: 0,
            total_token_count: event.tokens,
            ...(event.requestId ? { execution_id: event.requestId } : {}),
          },
        },
      }),
    ),
  ];
  fs.writeFileSync(filePath, lines.join('\n') + '\n');
}

describe('usageHistoryService deletion salvage (incremental coverage index)', () => {
  let tmpHome: string;
  let usagePath: string;

  beforeEach(() => {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-salvage-s1-'));
    usagePath = path.join(tmpHome, 'usage_record.jsonl');
    vi.spyOn(Storage, 'getGlobalQwenDir').mockReturnValue(tmpHome);
    _resetReplayCacheForTest();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    _resetReplayCacheForTest();
    fs.rmSync(tmpHome, { recursive: true, force: true });
  });

  it('skips summarizeTranscriptFile completely when an authoritative legacy record exists', async () => {
    const project = '/salvage/big-project';
    const transcriptPath = path.join(
      tmpHome,
      'projects',
      sanitizeCwd(project),
      'chats',
      'sess-legacy-fast.jsonl',
    );
    // Pad the transcript with >256 KiB of payload rows after the header.
    const bigPayload = JSON.stringify({
      uuid: 'u-big',
      parentUuid: 'u-hdr-sess-legacy-fast',
      sessionId: 'sess-legacy-fast',
      cwd: project,
      timestamp: '2026-07-01T00:00:05.000Z',
      type: 'tool',
      data: 'x'.repeat(128 * 1024),
    });
    writeTranscript(transcriptPath, {
      sessionId: 'sess-legacy-fast',
      cwd: project,
      extraLines: [bigPayload, bigPayload],
    });
    fs.writeFileSync(
      usagePath,
      JSON.stringify(
        makeUsageRecord({
          sessionId: 'sess-legacy-fast',
          project,
          // No runScoped and no transcriptRebuild => authoritative legacy record.
        }),
      ) + '\n',
    );

    const readlineSpy = vi.spyOn(readline, 'createInterface');
    const prepared = await prepareUsageBeforeTranscriptDeletion(transcriptPath);
    expect(prepared).toBeNull();
    expect(readlineSpy).not.toHaveBeenCalled();
  });

  it('ignores forkedFrom inherited lines so a parent legacy record never suppresses child salvage', async () => {
    const project = '/salvage/fork-project';
    const transcriptPath = path.join(
      tmpHome,
      'projects',
      sanitizeCwd(project),
      'chats',
      'sess-child.jsonl',
    );
    const inheritedLine = JSON.stringify({
      uuid: 'u-parent-1',
      parentUuid: null,
      sessionId: 'sess-parent-legacy',
      cwd: project,
      timestamp: '2026-07-01T00:00:00.000Z',
      type: 'user',
      forkedFrom: { sessionId: 'sess-parent-legacy', uuid: 'u-parent-1' },
      message: { role: 'user', parts: [{ text: 'inherited' }] },
    });
    writeTranscript(transcriptPath, {
      sessionId: 'sess-child',
      cwd: project,
      leadingLines: [inheritedLine],
      tokens: 777,
    });
    // Parent has an authoritative legacy record, child does not.
    fs.writeFileSync(
      usagePath,
      JSON.stringify(
        makeUsageRecord({
          sessionId: 'sess-parent-legacy',
          project,
        }),
      ) + '\n',
    );

    const prepared = await prepareUsageBeforeTranscriptDeletion(transcriptPath);
    expect(prepared).not.toBeNull();
    expect(prepared!.record.sessionId).toBe('sess-child');
    expect(prepared!.record.models['qwen-max']?.totalTokens).toBe(777);
    expect(commitUsageBeforeTranscriptDeletion(prepared!)).toBe(true);
  });

  it('resolves worktree transcript cwd to its canonical ancestor project for legacy fast-skip', async () => {
    const repo = path.join(tmpHome, 'workspace-repo');
    const worktree = path.join(repo, '.qwen', 'worktrees', 'wt-alpha');
    const transcriptPath = path.join(
      tmpHome,
      'projects',
      sanitizeCwd(repo),
      'chats',
      'sess-wt-legacy.jsonl',
    );
    writeTranscript(transcriptPath, {
      sessionId: 'sess-wt-legacy',
      cwd: worktree,
    });
    fs.writeFileSync(
      usagePath,
      JSON.stringify(
        makeUsageRecord({
          sessionId: 'sess-wt-legacy',
          project: repo,
        }),
      ) + '\n',
    );

    const readlineSpy = vi.spyOn(readline, 'createInterface');
    const prepared = await prepareUsageBeforeTranscriptDeletion(transcriptPath);
    expect(prepared).toBeNull();
    expect(readlineSpy).not.toHaveBeenCalled();
  });

  it('falls back to summarizeTranscriptFile when header line exceeds 64KiB or transcript is empty with sidecar', async () => {
    const project = '/salvage/fallback-project';
    const wideHeaderPath = path.join(
      tmpHome,
      'projects',
      sanitizeCwd(project),
      'chats',
      'sess-wide-hdr.jsonl',
    );
    fs.mkdirSync(path.dirname(wideHeaderPath), { recursive: true });
    const wideFirstLine = JSON.stringify({
      uuid: 'u-wide',
      parentUuid: null,
      sessionId: 'sess-wide-hdr',
      cwd: project,
      timestamp: '2026-07-01T00:00:00.000Z',
      type: 'user',
      padding: 'p'.repeat(70 * 1024),
    });
    const telemetryLine = JSON.stringify({
      uuid: 'u-wide-tel',
      parentUuid: 'u-wide',
      sessionId: 'sess-wide-hdr',
      cwd: project,
      timestamp: '2026-07-01T00:00:05.000Z',
      type: 'system',
      subtype: 'ui_telemetry',
      systemPayload: {
        uiEvent: {
          'event.name': 'qwen-code.api_response',
          'event.timestamp': '2026-07-01T00:00:05.000Z',
          model: 'qwen-max',
          duration_ms: 50,
          input_token_count: 100,
          output_token_count: 50,
          cached_content_token_count: 0,
          thoughts_token_count: 0,
          total_token_count: 150,
        },
      },
    });
    fs.writeFileSync(wideHeaderPath, `${wideFirstLine}\n${telemetryLine}\n`);

    const widePrepared =
      await prepareUsageBeforeTranscriptDeletion(wideHeaderPath);
    expect(widePrepared?.record.sessionId).toBe('sess-wide-hdr');
    expect(widePrepared?.record.models['qwen-max']?.totalTokens).toBe(150);

    // Zero-byte main transcript with telemetry in sidecar must still salvage.
    const emptyWithSidecar = path.join(
      tmpHome,
      'projects',
      sanitizeCwd(project),
      'chats',
      'sess-sidecar-only.jsonl',
    );
    fs.writeFileSync(emptyWithSidecar, '');
    const sidecarPath =
      sessionTelemetrySidecarPathForTranscript(emptyWithSidecar);
    writeTranscript(sidecarPath, {
      sessionId: 'sess-sidecar-only',
      cwd: project,
      tokens: 321,
    });
    const sidecarPrepared =
      await prepareUsageBeforeTranscriptDeletion(emptyWithSidecar);
    expect(sidecarPrepared?.record.sessionId).toBe('sess-sidecar-only');
    expect(sidecarPrepared?.record.models['qwen-max']?.totalTokens).toBe(321);
  });

  it('enforces exact runScoped and transcriptRebuild window coverage (partial vs full vs split)', async () => {
    const project = '/salvage/windows';
    const startIso = '2026-07-01T00:00:00.000Z';
    const endIso = '2026-07-01T00:10:00.000Z';
    const startMs = Date.parse(startIso);
    const endMs = Date.parse(endIso);

    const partialPath = path.join(
      tmpHome,
      'projects',
      sanitizeCwd(project),
      'chats',
      'sess-partial.jsonl',
    );
    const splitPath = path.join(
      tmpHome,
      'projects',
      sanitizeCwd(project),
      'chats',
      'sess-split.jsonl',
    );
    const fullPath = path.join(
      tmpHome,
      'projects',
      sanitizeCwd(project),
      'chats',
      'sess-full.jsonl',
    );

    writeTranscript(partialPath, {
      sessionId: 'sess-partial',
      cwd: project,
      startIso,
      endIso,
    });
    writeTranscript(splitPath, {
      sessionId: 'sess-split',
      cwd: project,
      startIso,
      endIso,
    });
    writeTranscript(fullPath, {
      sessionId: 'sess-full',
      cwd: project,
      startIso,
      endIso,
    });

    fs.writeFileSync(
      usagePath,
      [
        // Partial coverage: starts after transcript start.
        JSON.stringify(
          makeUsageRecord({
            sessionId: 'sess-partial',
            project,
            runScoped: true,
            startTime: startMs + 1_000,
            timestamp: endMs,
          }),
        ),
        // Two overlapping windows that together span [startMs, endMs] but
        // neither single record covers the full transcript.
        JSON.stringify(
          makeUsageRecord({
            sessionId: 'sess-split',
            project,
            runScoped: true,
            startTime: startMs,
            timestamp: startMs + 360_000,
          }),
        ),
        JSON.stringify(
          makeUsageRecord({
            sessionId: 'sess-split',
            project,
            transcriptRebuild: true,
            startTime: startMs + 240_000,
            timestamp: endMs,
          }),
        ),
        // Full single-record coverage.
        JSON.stringify(
          makeUsageRecord({
            sessionId: 'sess-full',
            project,
            transcriptRebuild: true,
            startTime: startMs - 1_000,
            timestamp: endMs + 1_000,
          }),
        ),
      ].join('\n') + '\n',
    );

    expect(
      await prepareUsageBeforeTranscriptDeletion(partialPath),
    ).not.toBeNull();
    expect(
      await prepareUsageBeforeTranscriptDeletion(splitPath),
    ).not.toBeNull();
    expect(await prepareUsageBeforeTranscriptDeletion(fullPath)).toBeNull();
  });

  it('dedupes concurrent external writes in commitUsageBeforeTranscriptDeletion incrementally without readFileSync', async () => {
    const project = '/salvage/concurrent';
    const seedIds = Array.from({ length: 1_000 }, (_, i) => `req-seed-${i}`);
    const seedLines = Array.from({ length: 40 }, (_, i) =>
      JSON.stringify(
        makeUsageRecord({
          sessionId: `other-${i}`,
          project,
          runScoped: true,
          requestExecutionIds: seedIds,
        }),
      ),
    );
    fs.writeFileSync(usagePath, seedLines.join('\n') + '\n');
    const ledgerSize = fs.statSync(usagePath).size;
    expect(ledgerSize).toBeGreaterThan(500_000);

    const dupPath = path.join(
      tmpHome,
      'projects',
      sanitizeCwd(project),
      'chats',
      'sess-race-dup.jsonl',
    );
    const keepPath = path.join(
      tmpHome,
      'projects',
      sanitizeCwd(project),
      'chats',
      'sess-race-keep.jsonl',
    );
    writeTranscript(dupPath, {
      sessionId: 'sess-race-dup',
      cwd: project,
      startIso: '2026-07-01T00:00:00.000Z',
      endIso: '2026-07-01T00:00:10.000Z',
    });
    writeTranscript(keepPath, {
      sessionId: 'sess-race-keep',
      cwd: project,
      startIso: '2026-07-01T00:00:00.000Z',
      endIso: '2026-07-01T00:00:10.000Z',
    });

    const preparedDup = await prepareUsageBeforeTranscriptDeletion(dupPath);
    const preparedKeep = await prepareUsageBeforeTranscriptDeletion(keepPath);
    expect(preparedDup).not.toBeNull();
    expect(preparedKeep).not.toBeNull();

    // External writer persists authoritative coverage for sess-race-dup and an
    // unrelated session between prepare and commit.
    fs.appendFileSync(
      usagePath,
      [
        JSON.stringify(
          makeUsageRecord({
            sessionId: 'sess-race-dup',
            project,
            runScoped: true,
            startTime: Date.parse('2026-07-01T00:00:00.000Z'),
            timestamp: Date.parse('2026-07-01T00:01:00.000Z'),
          }),
        ),
        JSON.stringify(
          makeUsageRecord({
            sessionId: 'sess-unrelated',
            project,
            runScoped: true,
          }),
        ),
      ].join('\n') + '\n',
    );

    const readFileSyncSpy = vi.spyOn(fs, 'readFileSync');
    let syncBytesRead = 0;
    const origReadSync = fs.readSync;
    vi.spyOn(fs, 'readSync').mockImplementation((...args) => {
      const n = origReadSync.apply(fs, args);
      syncBytesRead += n;
      return n;
    });

    expect(commitUsageBeforeTranscriptDeletion(preparedDup!)).toBe(false);
    expect(commitUsageBeforeTranscriptDeletion(preparedKeep!)).toBe(true);
    expect(readFileSyncSpy).not.toHaveBeenCalled();
    // Both commits combined read only small anchors + appended delta, never the full >500KiB ledger.
    expect(syncBytesRead).toBeLessThan(16 * 1024);

    // Repeating salvage for sess-race-keep now sees the committed record.
    expect(await persistUsageBeforeTranscriptDeletion(keepPath)).toBe(false);
  });

  it('handles 100 concurrent prepares + 100 commits against a multi-MiB UUID-heavy ledger without full re-reads', async () => {
    const project = '/salvage/scale';
    // Build a ~12 MiB ledger dominated by requestExecutionIds / successfulRequestExecutionIds
    // mirroring the real 76 MiB daemon production shape.
    const uuidBatch = Array.from(
      { length: 400 },
      (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
    );
    const heavyLines = Array.from({ length: 400 }, (_, i) =>
      JSON.stringify(
        makeUsageRecord({
          sessionId: `historical-${i}`,
          project,
          ...(i < 50 ? {} : { runScoped: true }),
          requestExecutionIds: uuidBatch,
          successfulRequestExecutionIds: uuidBatch,
        }),
      ),
    );
    fs.writeFileSync(usagePath, heavyLines.join('\n') + '\n');
    const ledgerBytes = fs.statSync(usagePath).size;
    expect(ledgerBytes).toBeGreaterThan(10 * 1024 * 1024);

    // Prepare 100 transcripts: 50 already covered by legacy records, 50 new.
    const transcriptPaths: string[] = [];
    for (let i = 0; i < 100; i++) {
      const sid = i < 50 ? `historical-${i}` : `batch-new-${i}`;
      const p = path.join(
        tmpHome,
        'projects',
        sanitizeCwd(project),
        'chats',
        `${sid}.jsonl`,
      );
      writeTranscript(p, { sessionId: sid, cwd: project, tokens: 100 + i });
      transcriptPaths.push(p);
    }

    const readFileSyncSpy = vi.spyOn(fs, 'readFileSync');
    // Skip per-line physical fsync in this 100-commit scale test so CI does not
    // spend ~7s waiting on disk flushes while keeping all real file I/O intact.
    const origAppendFileSync = fs.appendFileSync;
    vi.spyOn(fs, 'appendFileSync').mockImplementation(((
      file: fs.PathOrFileDescriptor,
      data: string | Uint8Array,
      options?: fs.WriteFileOptions,
    ) => {
      if (options && typeof options === 'object' && 'flush' in options) {
        const rest = { ...options };
        delete (rest as { flush?: boolean }).flush;
        return origAppendFileSync(file, data, rest);
      }
      return origAppendFileSync(file, data, options);
    }) as typeof fs.appendFileSync);

    const origOpen = fs.promises.open;
    let ledgerAsyncOpenCount = 0;
    let ledgerAsyncBytesRead = 0;
    vi.spyOn(fs.promises, 'open').mockImplementation((async (
      p: fs.PathLike,
      flags?: string | number,
      mode?: fs.Mode,
    ) => {
      const handle = await origOpen(p, flags as number, mode);
      if (path.resolve(String(p)) === path.resolve(usagePath)) {
        ledgerAsyncOpenCount++;
        const origHandleRead = handle.read.bind(handle);
        handle.read = (async (...args: Parameters<typeof handle.read>) => {
          const res = await origHandleRead(...args);
          ledgerAsyncBytesRead += res.bytesRead;
          return res;
        }) as typeof handle.read;
      }
      return handle;
    }) as typeof fs.promises.open);

    let syncBytesRead = 0;
    const origReadSync = fs.readSync;
    vi.spyOn(fs, 'readSync').mockImplementation((...args) => {
      const n = origReadSync.apply(fs, args);
      syncBytesRead += n;
      return n;
    });

    // Phase 1: 100 concurrent prepares — single-flight scans the ledger once
    // on the cold wave, and legacy-covered sessions skip summarizeTranscriptFile.
    forceGc();
    const heapBefore = process.memoryUsage().heapUsed;
    const preparedList = await Promise.all(
      transcriptPaths.map((p) => prepareUsageBeforeTranscriptDeletion(p)),
    );
    expect(preparedList.slice(0, 50).every((p) => p === null)).toBe(true);
    const toCommit = preparedList.slice(50);
    expect(toCommit.every((p) => p !== null)).toBe(true);
    // Cold wave coalesced to 1 open; second check for non-legacy sessions hits cache.
    expect(ledgerAsyncOpenCount).toBeLessThanOrEqual(52);

    // Phase 2: 50 sequential commits + 50 additional prepare+commit pairs (100 commits total).
    for (const prepared of toCommit) {
      expect(commitUsageBeforeTranscriptDeletion(prepared!)).toBe(true);
    }
    for (let i = 100; i < 150; i++) {
      const sid = `batch-seq-${i}`;
      const p = path.join(
        tmpHome,
        'projects',
        sanitizeCwd(project),
        'chats',
        `${sid}.jsonl`,
      );
      writeTranscript(p, { sessionId: sid, cwd: project, tokens: 200 + i });
      const prepared = await prepareUsageBeforeTranscriptDeletion(p);
      expect(prepared).not.toBeNull();
      expect(commitUsageBeforeTranscriptDeletion(prepared!)).toBe(true);
    }
    forceGc();
    const heapAfter = process.memoryUsage().heapUsed;

    expect(readFileSyncSpy).not.toHaveBeenCalled();
    // 100 concurrent prepares + 50 sequential prepares must full-scan the >10 MiB
    // ledger at most once asynchronously (plus tiny anchor/delta checks).
    expect(ledgerAsyncBytesRead).toBeLessThan(ledgerBytes + 1024 * 1024);
    // 100 commits against a >10 MiB ledger must read only incremental tails &
    // anchors (well under 1 MiB total, vs >1,000 MiB before).
    expect(syncBytesRead).toBeLessThan(1024 * 1024);
    // Coverage index must not retain full records across 100 batch operations.
    const coverageStats = getUsageCoverageIndexStatsForTesting();
    expect(coverageStats.cachedPaths).toBeGreaterThan(0);
    expect(coverageStats.cachedPaths).toBeLessThanOrEqual(16);
    expect(coverageStats.sessionKeys).toBeGreaterThan(0);
    expect(coverageStats.estimatedRetainedBytes).toBeLessThan(2 * 1024 * 1024);
    expect(heapAfter - heapBefore).toBeLessThan(12 * 1024 * 1024);

    // Every one of the 100 newly salvaged sessions was written exactly once.
    readFileSyncSpy.mockRestore();
    const allLines = fs
      .readFileSync(usagePath, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as UsageSummaryRecord);
    expect(allLines).toHaveLength(400 + 100);
    const newIds = new Set(allLines.slice(400).map((r) => r.sessionId));
    expect(newIds.size).toBe(100);
  });

  it('clears the coverage index when _resetReplayCacheForTest is called', () => {
    const project = '/salvage/reset';
    const padIds = Array.from({ length: 1_500 }, (_, i) => `reset-id-${i}`);
    const seed = Array.from({ length: 10 }, (_, i) =>
      JSON.stringify(
        makeUsageRecord({
          sessionId: `sess-reset-${i}`,
          project,
          requestExecutionIds: padIds,
        }),
      ),
    );
    fs.writeFileSync(usagePath, seed.join('\n') + '\n');
    const oldTime = new Date(Date.now() - 10_000);
    fs.utimesSync(usagePath, oldTime, oldTime);
    const fileSize = fs.statSync(usagePath).size;
    expect(fileSize).toBeGreaterThan(100_000);

    const target = {
      sessionId: 'sess-reset-0',
      project,
      startTime: 0,
      timestamp: 1,
    };
    // Prime cache.
    expect(isUsageCoveredSync(usagePath, target)).toBe(true);

    let syncBytesRead = 0;
    const origReadSync = fs.readSync;
    vi.spyOn(fs, 'readSync').mockImplementation((...args) => {
      const n = origReadSync.apply(fs, args);
      syncBytesRead += n;
      return n;
    });

    // Cached hit past racy mtime window performs 0 readSync bytes.
    expect(isUsageCoveredSync(usagePath, target)).toBe(true);
    expect(syncBytesRead).toBe(0);

    // After _resetReplayCacheForTest(), the next query must rebuild from disk.
    _resetReplayCacheForTest();
    expect(isUsageCoveredSync(usagePath, target)).toBe(true);
    expect(syncBytesRead).toBe(fileSize);
  });

  it('salvages after a same-inode middle rewrite + append (stale prefix source rejected)', async () => {
    const project = '/salvage/rewrite';
    const sessionId = 'sess-rewrite';
    const transcriptPath = path.join(
      tmpHome,
      'projects',
      sanitizeCwd(project),
      'chats',
      `${sessionId}.jsonl`,
    );
    writeTranscript(transcriptPath, {
      sessionId,
      cwd: project,
      tokens: 777,
    });

    const headLine =
      JSON.stringify(
        makeUsageRecord({
          sessionId: 'head-sess',
          project,
          startTime: 10,
          timestamp: 20,
        }),
      ) + '\n';
    const aLine =
      JSON.stringify(
        makeUsageRecord({
          sessionId,
          project,
          // Legacy authoritative record for the transcript session.
        }),
      ) + '\n';
    const bLine =
      JSON.stringify(
        makeUsageRecord({
          sessionId: 'sess-rewritX',
          project,
        }),
      ) + '\n';
    expect(Buffer.byteLength(aLine)).toBe(Buffer.byteLength(bLine));
    const tailLine =
      JSON.stringify(
        makeUsageRecord({
          sessionId: 'tail-sess',
          project,
          requestExecutionIds: Array.from(
            { length: 20 },
            (_, i) => `tail-pad-${i}`,
          ),
        }),
      ) + '\n';
    expect(Buffer.byteLength(tailLine)).toBeGreaterThan(256);
    const extraLine =
      JSON.stringify(
        makeUsageRecord({
          sessionId: 'extra-sess',
          project,
          runScoped: true,
        }),
      ) + '\n';

    fs.writeFileSync(usagePath, headLine + aLine + tailLine);
    // Warm the coverage cache with the old ledger contents.
    expect(
      await hasAuthoritativeLegacyCoverage(usagePath, 'head-sess', project),
    ).toBe(true);

    // Rewrite the middle record with an equal-length different session and append.
    fs.writeFileSync(usagePath, headLine + bLine + tailLine + extraLine);
    const future = new Date(Date.now() + 10_000);
    fs.utimesSync(usagePath, future, future);

    const prepared = await prepareUsageBeforeTranscriptDeletion(transcriptPath);
    expect(prepared).not.toBeNull();
    expect(prepared!.record.sessionId).toBe(sessionId);
    expect(prepared!.record.models['qwen-max']?.totalTokens).toBe(777);
    expect(commitUsageBeforeTranscriptDeletion(prepared!)).toBe(true);
  });

  it('salvages a middle-line legacy rewrite under an unchanged file stamp', async () => {
    const project = '/salvage/middle-rewrite';
    const oldSessionId = 'sess-old-mid';
    const newSessionId = 'sess-new-mid';
    const oldTranscript = path.join(
      tmpHome,
      'projects',
      sanitizeCwd(project),
      'chats',
      `${oldSessionId}.jsonl`,
    );
    const newTranscript = path.join(
      tmpHome,
      'projects',
      sanitizeCwd(project),
      'chats',
      `${newSessionId}.jsonl`,
    );
    writeTranscript(oldTranscript, {
      sessionId: oldSessionId,
      cwd: project,
      tokens: 444,
    });
    writeTranscript(newTranscript, {
      sessionId: newSessionId,
      cwd: project,
      tokens: 555,
    });
    const headLine =
      JSON.stringify(makeUsageRecord({ sessionId: 'head-sess', project })) +
      '\n';
    const oldMiddle =
      JSON.stringify(makeUsageRecord({ sessionId: oldSessionId, project })) +
      '\n';
    const newMiddle =
      JSON.stringify(makeUsageRecord({ sessionId: newSessionId, project })) +
      '\n';
    const tailLine =
      JSON.stringify(makeUsageRecord({ sessionId: 'tail-sess', project })) +
      '\n';
    expect(Buffer.byteLength(oldMiddle)).toBe(Buffer.byteLength(newMiddle));
    fs.writeFileSync(usagePath, headLine + oldMiddle + tailLine);
    expect(
      await hasAuthoritativeLegacyCoverage(usagePath, 'head-sess', project),
    ).toBe(true);

    const oldStat = fs.statSync(usagePath, { bigint: true });
    fs.writeFileSync(usagePath, headLine + newMiddle + tailLine);
    const origOpen = fs.promises.open;
    vi.spyOn(fs.promises, 'open').mockImplementation((async (
      p: fs.PathLike,
      flags?: string | number,
      mode?: fs.Mode,
    ) => {
      const handle = await origOpen(p, flags as number, mode);
      if (path.resolve(String(p)) === path.resolve(usagePath)) {
        handle.stat = (async () => oldStat) as unknown as typeof handle.stat;
      }
      return handle;
    }) as typeof fs.promises.open);
    vi.spyOn(fs.promises, 'stat').mockImplementation((() =>
      Promise.resolve(oldStat)) as unknown as typeof fs.promises.stat);

    const oldPrepared =
      await prepareUsageBeforeTranscriptDeletion(oldTranscript);
    expect(oldPrepared).not.toBeNull();
    expect(oldPrepared!.record.models['qwen-max']?.totalTokens).toBe(444);
    const newPrepared =
      await prepareUsageBeforeTranscriptDeletion(newTranscript);
    expect(newPrepared).toBeNull();
  });

  it('salvages when a same-session window source is rewritten to shorter bounds', async () => {
    const project = '/salvage/window-rewrite';
    const sessionId = 'sess-window-rewrite';
    const transcriptPath = path.join(
      tmpHome,
      'projects',
      sanitizeCwd(project),
      'chats',
      `${sessionId}.jsonl`,
    );
    const startIso = '2026-07-01T00:00:00.000Z';
    const endIso = '2026-07-01T00:10:00.000Z';
    const startMs = Date.parse(startIso);
    const endMs = Date.parse(endIso);
    writeTranscript(transcriptPath, {
      sessionId,
      cwd: project,
      startIso,
      endIso,
      tokens: 888,
    });

    const headLine =
      JSON.stringify(makeUsageRecord({ sessionId: 'head-sess', project })) +
      '\n';
    const oldWindow =
      JSON.stringify(
        makeUsageRecord({
          sessionId,
          project,
          runScoped: true,
          startTime: startMs,
          timestamp: endMs,
        }),
      ) + '\n';
    const newWindow =
      JSON.stringify(
        makeUsageRecord({
          sessionId,
          project,
          runScoped: true,
          startTime: startMs,
          timestamp: startMs + 60_000,
        }),
      ) + '\n';
    expect(Buffer.byteLength(oldWindow)).toBe(Buffer.byteLength(newWindow));
    const tailLine =
      JSON.stringify(
        makeUsageRecord({
          sessionId: 'tail-sess',
          project,
          requestExecutionIds: Array.from(
            { length: 20 },
            (_, i) => `tail-pad-${i}`,
          ),
        }),
      ) + '\n';
    expect(Buffer.byteLength(tailLine)).toBeGreaterThan(256);
    const extraLine =
      JSON.stringify(
        makeUsageRecord({ sessionId: 'extra-sess', project, runScoped: true }),
      ) + '\n';

    fs.writeFileSync(usagePath, headLine + oldWindow + tailLine);
    expect(
      await hasAuthoritativeLegacyCoverage(usagePath, 'head-sess', project),
    ).toBe(true);

    fs.writeFileSync(usagePath, headLine + newWindow + tailLine + extraLine);
    const future = new Date(Date.now() + 10_000);
    fs.utimesSync(usagePath, future, future);

    const prepared = await prepareUsageBeforeTranscriptDeletion(transcriptPath);
    expect(prepared).not.toBeNull();
    expect(prepared!.record.sessionId).toBe(sessionId);
    expect(prepared!.record.models['qwen-max']?.totalTokens).toBe(888);
    expect(commitUsageBeforeTranscriptDeletion(prepared!)).toBe(true);
  });

  it('salvages after the ledger path is replaced while a scan is in flight', async () => {
    const project = '/salvage/replaced';
    const sessionId = 'sess-replaced';
    const transcriptPath = path.join(
      tmpHome,
      'projects',
      sanitizeCwd(project),
      'chats',
      `${sessionId}.jsonl`,
    );
    writeTranscript(transcriptPath, {
      sessionId,
      cwd: project,
      tokens: 100,
    });

    const padIds = Array.from({ length: 120 }, (_, i) => `replace-pad-${i}`);
    const padLines = (prefix: string) =>
      Array.from({ length: 70 }, (_, i) =>
        JSON.stringify(
          makeUsageRecord({
            sessionId: `${prefix}-${i}`,
            project,
            runScoped: true,
            requestExecutionIds: padIds,
          }),
        ),
      );
    fs.writeFileSync(
      usagePath,
      [
        JSON.stringify(makeUsageRecord({ sessionId, project })),
        ...padLines('old'),
      ].join('\n') + '\n',
    );
    expect(fs.statSync(usagePath).size).toBeGreaterThan(64 * 1024);
    const replacement = path.join(tmpHome, 'replacement-ledger.jsonl');
    fs.writeFileSync(
      replacement,
      [
        JSON.stringify(
          makeUsageRecord({ sessionId: 'sess-new-ledger', project }),
        ),
        ...padLines('new'),
      ].join('\n') + '\n',
    );

    let pendingFirstRead = true;
    let transcriptOpened = false;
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
      const resolved = path.resolve(String(p));
      if (resolved === path.resolve(transcriptPath)) {
        transcriptOpened = true;
      }
      if (resolved === path.resolve(usagePath) && !renamed) {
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
              fs.renameSync(replacement, usagePath);
            }
          }
          return res;
        }) as unknown as typeof handle.read;
      }
      return handle;
    }) as typeof fs.promises.open);

    const first = hasAuthoritativeLegacyCoverage(
      usagePath,
      'unrelated-sess',
      project,
    );
    while (pendingFirstRead) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    const preparedPromise =
      prepareUsageBeforeTranscriptDeletion(transcriptPath);
    while (!transcriptOpened) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
    releaseRename();
    await expect(first).resolves.toBe(false);
    const prepared = await preparedPromise;
    expect(prepared).not.toBeNull();
    expect(prepared!.record.models['qwen-max']?.totalTokens).toBe(100);
    expect(commitUsageBeforeTranscriptDeletion(prepared!)).toBe(true);
  });

  it('catches up an append during an async cold ledger scan and avoids a sync full read in commit', async () => {
    const project = '/salvage/grow';
    const sessionId = 'sess-grow';
    const transcriptPath = path.join(
      tmpHome,
      'projects',
      sanitizeCwd(project),
      'chats',
      `${sessionId}.jsonl`,
    );
    const wideHeader = JSON.stringify({
      uuid: 'u-wide-grow',
      parentUuid: null,
      sessionId,
      cwd: project,
      timestamp: '2026-07-01T00:00:00.000Z',
      type: 'user',
      padding: 'p'.repeat(70 * 1024),
    });
    const telemetryLine = JSON.stringify({
      uuid: 'u-wide-grow-tel',
      parentUuid: 'u-wide-grow',
      sessionId,
      cwd: project,
      timestamp: '2026-07-01T00:00:05.000Z',
      type: 'system',
      subtype: 'ui_telemetry',
      systemPayload: {
        uiEvent: {
          'event.name': 'qwen-code.api_response',
          'event.timestamp': '2026-07-01T00:00:05.000Z',
          model: 'qwen-max',
          duration_ms: 100,
          input_token_count: 200,
          output_token_count: 100,
          cached_content_token_count: 0,
          thoughts_token_count: 0,
          total_token_count: 300,
        },
      },
    });
    fs.mkdirSync(path.dirname(transcriptPath), { recursive: true });
    fs.writeFileSync(transcriptPath, `${wideHeader}\n${telemetryLine}\n`);

    const padIds = Array.from({ length: 1_500 }, (_, i) => `grow-pad-${i}`);
    const ledgerLines = Array.from({ length: 30 }, (_, i) =>
      JSON.stringify(
        makeUsageRecord({
          sessionId: `grow-seed-${i}`,
          project,
          runScoped: true,
          requestExecutionIds: padIds,
        }),
      ),
    );
    fs.writeFileSync(usagePath, ledgerLines.join('\n') + '\n');
    const ledgerBytes = fs.statSync(usagePath).size;
    expect(ledgerBytes).toBeGreaterThan(500 * 1024);
    const appendedLine =
      JSON.stringify(
        makeUsageRecord({
          sessionId: 'grow-appended',
          project,
          runScoped: true,
        }),
      ) + '\n';

    let appended = false;
    const origOpen = fs.promises.open;
    vi.spyOn(fs.promises, 'open').mockImplementation((async (
      p: fs.PathLike,
      flags?: string | number,
      mode?: fs.Mode,
    ) => {
      const handle = await origOpen(p, flags as number, mode);
      if (path.resolve(String(p)) === path.resolve(usagePath)) {
        const origRead = handle.read.bind(handle) as (
          ...args: unknown[]
        ) => Promise<{ bytesRead: number; buffer: Buffer }>;
        let wrapped = false;
        handle.read = (async (...args: unknown[]) => {
          const res = await origRead(...args);
          if (!wrapped) {
            wrapped = true;
            if (!appended) {
              appended = true;
              fs.appendFileSync(usagePath, appendedLine);
            }
          }
          return res;
        }) as unknown as typeof handle.read;
      }
      return handle;
    }) as typeof fs.promises.open);

    const prepared = await prepareUsageBeforeTranscriptDeletion(transcriptPath);
    expect(prepared).not.toBeNull();
    expect(prepared!.record.models['qwen-max']?.totalTokens).toBe(300);
    expect(appended).toBe(true);

    const readFileSyncSpy = vi.spyOn(fs, 'readFileSync');
    let syncBytesRead = 0;
    const origReadSync = fs.readSync;
    vi.spyOn(fs, 'readSync').mockImplementation((...args) => {
      const n = origReadSync.apply(fs, args);
      syncBytesRead += n;
      return n;
    });

    expect(commitUsageBeforeTranscriptDeletion(prepared!)).toBe(true);
    expect(readFileSyncSpy).not.toHaveBeenCalled();
    expect(syncBytesRead).toBeLessThan(64 * 1024);
  });

  it('skips salvage when a covering legacy record is appended during an async cold scan', async () => {
    const project = '/salvage/grow-cover';
    const sessionId = 'sess-grow-cover';
    const transcriptPath = path.join(
      tmpHome,
      'projects',
      sanitizeCwd(project),
      'chats',
      `${sessionId}.jsonl`,
    );
    writeTranscript(transcriptPath, {
      sessionId,
      cwd: project,
      tokens: 333,
    });
    const padIds = Array.from(
      { length: 1_500 },
      (_, i) => `grow-cover-pad-${i}`,
    );
    const ledgerLines = Array.from({ length: 30 }, (_, i) =>
      JSON.stringify(
        makeUsageRecord({
          sessionId: `grow-cover-seed-${i}`,
          project,
          runScoped: true,
          requestExecutionIds: padIds,
        }),
      ),
    );
    fs.writeFileSync(usagePath, ledgerLines.join('\n') + '\n');
    expect(fs.statSync(usagePath).size).toBeGreaterThan(500 * 1024);
    const coveringLine =
      JSON.stringify(makeUsageRecord({ sessionId, project })) + '\n';

    let appended = false;
    const origOpen = fs.promises.open;
    vi.spyOn(fs.promises, 'open').mockImplementation((async (
      p: fs.PathLike,
      flags?: string | number,
      mode?: fs.Mode,
    ) => {
      const handle = await origOpen(p, flags as number, mode);
      if (path.resolve(String(p)) === path.resolve(usagePath)) {
        const origRead = handle.read.bind(handle) as (
          ...args: unknown[]
        ) => Promise<{ bytesRead: number; buffer: Buffer }>;
        let wrapped = false;
        handle.read = (async (...args: unknown[]) => {
          const res = await origRead(...args);
          if (!wrapped) {
            wrapped = true;
            if (!appended) {
              appended = true;
              fs.appendFileSync(usagePath, coveringLine);
            }
          }
          return res;
        }) as unknown as typeof handle.read;
      }
      return handle;
    }) as typeof fs.promises.open);

    const prepared = await prepareUsageBeforeTranscriptDeletion(transcriptPath);
    expect(appended).toBe(true);
    expect(prepared).toBeNull();
  });

  it('caches a symlinked ledger so commit does not perform a whole-file sync parse', async () => {
    if (process.platform === 'win32') return;
    const project = '/salvage/symlink';
    const sessionId = 'sess-symlink-save';
    const transcriptPath = path.join(
      tmpHome,
      'projects',
      sanitizeCwd(project),
      'chats',
      `${sessionId}.jsonl`,
    );
    writeTranscript(transcriptPath, {
      sessionId,
      cwd: project,
      tokens: 300,
    });
    const realLedger = path.join(tmpHome, 'real-usage-ledger.jsonl');
    const padIds = Array.from({ length: 1_500 }, (_, i) => `sym-save-pad-${i}`);
    const lines = Array.from({ length: 30 }, (_, i) =>
      JSON.stringify(
        makeUsageRecord({
          sessionId: `sym-seed-${i}`,
          project,
          runScoped: true,
          requestExecutionIds: padIds,
        }),
      ),
    );
    fs.writeFileSync(realLedger, lines.join('\n') + '\n');
    const ledgerBytes = fs.statSync(realLedger).size;
    expect(ledgerBytes).toBeGreaterThan(500 * 1024);
    fs.symlinkSync(realLedger, usagePath);

    const prepared = await prepareUsageBeforeTranscriptDeletion(transcriptPath);
    expect(prepared).not.toBeNull();

    const readFileSyncSpy = vi.spyOn(fs, 'readFileSync');
    let syncBytesRead = 0;
    const origReadSync = fs.readSync;
    vi.spyOn(fs, 'readSync').mockImplementation((...args) => {
      const n = origReadSync.apply(fs, args);
      syncBytesRead += n;
      return n;
    });

    expect(commitUsageBeforeTranscriptDeletion(prepared!)).toBe(true);
    expect(readFileSyncSpy).not.toHaveBeenCalled();
    expect(syncBytesRead).toBeLessThan(64 * 1024);
  });

  it('bounds synchronous catch-up when an external append is huge', async () => {
    const project = '/salvage/huge-append';
    const sessionId = 'sess-huge-append';
    const transcriptPath = path.join(
      tmpHome,
      'projects',
      sanitizeCwd(project),
      'chats',
      `${sessionId}.jsonl`,
    );
    writeTranscript(transcriptPath, {
      sessionId,
      cwd: project,
      tokens: 250,
    });
    const padIds = Array.from({ length: 1_500 }, (_, i) => `huge-pad-${i}`);
    const seedLines = Array.from({ length: 5 }, (_, i) =>
      JSON.stringify(
        makeUsageRecord({
          sessionId: `huge-seed-${i}`,
          project,
          runScoped: true,
          requestExecutionIds: padIds,
        }),
      ),
    );
    fs.writeFileSync(usagePath, seedLines.join('\n') + '\n');
    const prepared = await prepareUsageBeforeTranscriptDeletion(transcriptPath);
    expect(prepared).not.toBeNull();

    // External writer appends >1 MiB before commit.
    const hugeLines = Array.from({ length: 50 }, (_, i) =>
      JSON.stringify(
        makeUsageRecord({
          sessionId: `huge-external-${i}`,
          project,
          runScoped: true,
          requestExecutionIds: padIds,
        }),
      ),
    );
    const hugeAppend = hugeLines.join('\n') + '\n';
    expect(Buffer.byteLength(hugeAppend)).toBeGreaterThan(1024 * 1024);
    fs.appendFileSync(usagePath, hugeAppend);

    let syncBytesRead = 0;
    const origReadSync = fs.readSync;
    vi.spyOn(fs, 'readSync').mockImplementation((...args) => {
      const n = origReadSync.apply(fs, args);
      syncBytesRead += n;
      return n;
    });
    expect(commitUsageBeforeTranscriptDeletion(prepared!)).toBe(true);
    expect(syncBytesRead).toBeLessThan(64 * 1024);
  });

  it('bounds sync commit when an append storm discards the async cold cache', async () => {
    const project = '/salvage/storm';
    const sessionId = 'sess-storm';
    const transcriptPath = path.join(
      tmpHome,
      'projects',
      sanitizeCwd(project),
      'chats',
      `${sessionId}.jsonl`,
    );
    writeTranscript(transcriptPath, {
      sessionId,
      cwd: project,
      tokens: 222,
    });
    const padIds = Array.from({ length: 1_500 }, (_, i) => `storm-pad-${i}`);
    const ledgerLines = Array.from({ length: 60 }, (_, i) =>
      JSON.stringify(
        makeUsageRecord({
          sessionId: `storm-seed-${i}`,
          project,
          runScoped: true,
          requestExecutionIds: padIds,
        }),
      ),
    );
    fs.writeFileSync(usagePath, ledgerLines.join('\n') + '\n');
    expect(fs.statSync(usagePath).size).toBeGreaterThan(1024 * 1024);
    const stormLine =
      JSON.stringify(
        makeUsageRecord({
          sessionId: 'storm-external',
          project,
          runScoped: true,
        }),
      ) + '\n';

    const origOpen = fs.promises.open;
    let appends = 0;
    vi.spyOn(fs.promises, 'open').mockImplementation((async (
      p: fs.PathLike,
      flags?: string | number,
      mode?: fs.Mode,
    ) => {
      const handle = await origOpen(p, flags as number, mode);
      if (path.resolve(String(p)) === path.resolve(usagePath)) {
        const origRead = handle.read.bind(handle) as (
          ...args: unknown[]
        ) => Promise<{ bytesRead: number; buffer: Buffer }>;
        handle.read = (async (...args: unknown[]) => {
          const res = await origRead(...args);
          if (appends < 120) {
            appends++;
            fs.appendFileSync(usagePath, stormLine);
          }
          return res;
        }) as unknown as typeof handle.read;
      }
      return handle;
    }) as typeof fs.promises.open);

    const prepared = await prepareUsageBeforeTranscriptDeletion(transcriptPath);
    expect(prepared).not.toBeNull();
    expect(appends).toBeGreaterThan(6);

    let syncBytesRead = 0;
    const origReadSync = fs.readSync;
    vi.spyOn(fs, 'readSync').mockImplementation((...args) => {
      const n = origReadSync.apply(fs, args);
      syncBytesRead += n;
      return n;
    });
    expect(commitUsageBeforeTranscriptDeletion(prepared!)).toBe(true);
    expect(syncBytesRead).toBeLessThan(64 * 1024);
  });

  it('preserves existing usage when a rewrite introduces a session queried first', async () => {
    const project = '/salvage/neg-first';
    const existingSessionId = 'sess-neg-A';
    const oldSessionId = 'sess-neg-B';
    const transcriptPath = path.join(
      tmpHome,
      'projects',
      sanitizeCwd(project),
      'chats',
      `${existingSessionId}.jsonl`,
    );
    writeTranscript(transcriptPath, {
      sessionId: existingSessionId,
      cwd: project,
      tokens: 777,
    });
    const models5000 = {
      'qwen-max': {
        requests: 1,
        inputTokens: 2_500,
        outputTokens: 2_500,
        cachedTokens: 0,
        thoughtsTokens: 0,
        totalTokens: 5_000,
      },
    };
    const aLine =
      JSON.stringify(
        makeUsageRecord({
          sessionId: existingSessionId,
          project,
          models: models5000,
        }),
      ) + '\n';
    const bLine =
      JSON.stringify(
        makeUsageRecord({
          sessionId: oldSessionId,
          project,
          models: models5000,
        }),
      ) + '\n';
    expect(Buffer.byteLength(aLine)).toBe(Buffer.byteLength(bLine));
    const headLine =
      JSON.stringify(makeUsageRecord({ sessionId: 'head-sess', project })) +
      '\n';
    const tailLine =
      JSON.stringify(makeUsageRecord({ sessionId: 'tail-sess', project })) +
      '\n';
    const extraLine =
      JSON.stringify(
        makeUsageRecord({ sessionId: 'extra-sess', project, runScoped: true }),
      ) + '\n';

    fs.writeFileSync(usagePath, headLine + bLine + tailLine);
    expect(
      await hasAuthoritativeLegacyCoverage(usagePath, 'head-sess', project),
    ).toBe(true);
    fs.writeFileSync(usagePath, headLine + aLine + tailLine + extraLine);

    const prepared = await prepareUsageBeforeTranscriptDeletion(transcriptPath);
    expect(prepared).toBeNull();
    fs.rmSync(transcriptPath, { force: true });

    const history = await loadUsageHistory();
    const record = history.find(
      (entry) =>
        entry.sessionId === existingSessionId && entry.project === project,
    );
    expect(record?.models['qwen-max']?.totalTokens).toBe(5_000);
    const live = await loadUsageHistoryWithLive({
      qwenHomeDir: tmpHome,
      sinceMs: 0,
    });
    const liveRecord = live.find(
      (entry) =>
        entry.sessionId === existingSessionId && entry.project === project,
    );
    expect(liveRecord?.models['qwen-max']?.totalTokens).toBe(5_000);
  });

  it('preserves existing usage when a >1MiB append lands between prepare and commit', async () => {
    const project = '/salvage/append-shadow';
    const sessionId = 'sess-shadow-A';
    const transcriptPath = path.join(
      tmpHome,
      'projects',
      sanitizeCwd(project),
      'chats',
      `${sessionId}.jsonl`,
    );
    writeTranscript(transcriptPath, {
      sessionId,
      cwd: project,
      tokens: 777,
    });
    const prepared = await prepareUsageBeforeTranscriptDeletion(transcriptPath);
    expect(prepared).not.toBeNull();
    const rebuilt = prepared!.record;
    const existingCover = makeUsageRecord({
      sessionId,
      project,
      startTime: rebuilt.startTime,
      timestamp: rebuilt.timestamp,
      transcriptRebuild: true,
      models: {
        'qwen-max': {
          requests: 1,
          inputTokens: 2_500,
          outputTokens: 2_500,
          cachedTokens: 0,
          thoughtsTokens: 0,
          totalTokens: 5_000,
        },
      },
    });
    const fillerLines = Array.from({ length: 40 }, (_, i) =>
      JSON.stringify({
        ...makeUsageRecord({
          sessionId: `filler-${i}`,
          project,
          runScoped: true,
        }),
        payload: 'x'.repeat(30_000),
      }),
    );
    const hugeAppend =
      fillerLines.join('\n') + '\n' + JSON.stringify(existingCover) + '\n';
    expect(Buffer.byteLength(hugeAppend)).toBeGreaterThan(1024 * 1024);
    fs.appendFileSync(usagePath, hugeAppend);
    fs.rmSync(transcriptPath, { force: true });

    let syncBytesRead = 0;
    const origReadSync = fs.readSync;
    vi.spyOn(fs, 'readSync').mockImplementation((...args) => {
      const n = origReadSync.apply(fs, args);
      syncBytesRead += n;
      return n;
    });
    expect(commitUsageBeforeTranscriptDeletion(prepared!)).toBe(true);
    expect(syncBytesRead).toBeLessThan(64 * 1024);
    const history = await loadUsageHistory();
    const record = history.find(
      (entry) => entry.sessionId === sessionId && entry.project === project,
    );
    expect(record?.models['qwen-max']?.totalTokens).toBe(5_000);
    const live = await loadUsageHistoryWithLive({
      qwenHomeDir: tmpHome,
      sinceMs: 0,
    });
    const liveRecord = live.find(
      (entry) => entry.sessionId === sessionId && entry.project === project,
    );
    expect(liveRecord?.models['qwen-max']?.totalTokens).toBe(5_000);
  });

  it('bounds sync source verification for an oversized matched line and preserves existing usage', async () => {
    const project = '/salvage/huge-source';
    const sessionId = 'sess-huge-src';
    const transcriptPath = path.join(
      tmpHome,
      'projects',
      sanitizeCwd(project),
      'chats',
      `${sessionId}.jsonl`,
    );
    writeTranscript(transcriptPath, {
      sessionId,
      cwd: project,
      tokens: 777,
    });
    const prepared = await prepareUsageBeforeTranscriptDeletion(transcriptPath);
    expect(prepared).not.toBeNull();
    const rebuilt = prepared!.record;
    const ids = Array.from(
      { length: 56_000 },
      (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
    );
    const hugeRecord = makeUsageRecord({
      sessionId,
      project,
      startTime: rebuilt.startTime,
      timestamp: rebuilt.timestamp,
      transcriptRebuild: true,
      models: {
        'qwen-max': {
          requests: 1,
          inputTokens: 2_500,
          outputTokens: 2_500,
          cachedTokens: 0,
          thoughtsTokens: 0,
          totalTokens: 5_000,
        },
      },
      requestExecutionIds: ids,
    });
    const hugeLine = JSON.stringify(hugeRecord) + '\n';
    expect(Buffer.byteLength(hugeLine)).toBeGreaterThan(2 * 1024 * 1024);
    fs.writeFileSync(usagePath, hugeLine);

    const otherPath = path.join(
      tmpHome,
      'projects',
      sanitizeCwd(project),
      'chats',
      'sess-huge-other.jsonl',
    );
    writeTranscript(otherPath, {
      sessionId: 'sess-huge-other',
      cwd: project,
      tokens: 111,
    });
    expect(
      await prepareUsageBeforeTranscriptDeletion(otherPath),
    ).not.toBeNull();
    fs.rmSync(transcriptPath, { force: true });

    let syncBytesRead = 0;
    const origReadSync = fs.readSync;
    vi.spyOn(fs, 'readSync').mockImplementation((...args) => {
      const n = origReadSync.apply(fs, args);
      syncBytesRead += n;
      return n;
    });
    expect(commitUsageBeforeTranscriptDeletion(prepared!)).toBe(true);
    expect(syncBytesRead).toBeLessThan(64 * 1024);
    const history = await loadUsageHistory();
    const record = history.find(
      (entry) => entry.sessionId === sessionId && entry.project === project,
    );
    expect(record?.models['qwen-max']?.totalTokens).toBe(5_000);
    const live = await loadUsageHistoryWithLive({
      qwenHomeDir: tmpHome,
      sinceMs: 0,
    });
    const liveRecord = live.find(
      (entry) => entry.sessionId === sessionId && entry.project === project,
    );
    expect(liveRecord?.models['qwen-max']?.totalTokens).toBe(5_000);
  });

  it('retains an unverified salvage record when no existing record covers it', () => {
    const record: UsageSummaryRecord = {
      ...makeUsageRecord({
        sessionId: 'unverified-only',
        project: '/salvage/unverified',
      }),
      salvageUnverified: true,
    };
    const deduped = dedupBySessionId([record]);
    expect(deduped).toHaveLength(1);
    expect(deduped[0]?.sessionId).toBe('unverified-only');
  });

  it('preserves disjoint request-ID usage while deduping overlapping requests', () => {
    const project = '/salvage/disjoint';
    const unverified = {
      ...makeUsageRecord({
        sessionId: 'sess-disjoint',
        project,
        runScoped: false,
        transcriptRebuild: true,
        requestExecutionIds: ['request-X'],
        models: {
          'qwen-max': {
            requests: 1,
            inputTokens: 500,
            outputTokens: 277,
            cachedTokens: 0,
            thoughtsTokens: 0,
            totalTokens: 777,
          },
        },
      }),
      salvageUnverified: true,
    };
    const disjointRun = makeUsageRecord({
      sessionId: 'sess-disjoint',
      project,
      runScoped: true,
      requestExecutionIds: ['request-Y'],
      models: {
        'qwen-max': {
          requests: 1,
          inputTokens: 2_500,
          outputTokens: 2_500,
          cachedTokens: 0,
          thoughtsTokens: 0,
          totalTokens: 5_000,
        },
      },
    });
    const sumTokens = (records: UsageSummaryRecord[]) =>
      records.reduce(
        (sum, entry) => sum + (entry.models['qwen-max']?.totalTokens ?? 0),
        0,
      );
    const disjoint = dedupBySessionId([unverified, disjointRun]);
    expect(disjoint).toHaveLength(2);
    expect(sumTokens(disjoint)).toBe(5_777);
    const overlapping = dedupBySessionId([
      unverified,
      { ...disjointRun, requestExecutionIds: ['request-X'] },
    ]);
    expect(sumTokens(overlapping)).toBe(5_000);

    const supersetRebuild = {
      ...makeUsageRecord({
        sessionId: 'sess-disjoint',
        project,
        transcriptRebuild: true,
        requestExecutionIds: ['request-X', 'request-Y'],
        models: {
          'qwen-max': {
            requests: 2,
            inputTokens: 3_000,
            outputTokens: 2_777,
            cachedTokens: 0,
            thoughtsTokens: 0,
            totalTokens: 5_777,
          },
        },
      }),
      salvageUnverified: true,
    };
    const subsetRun = dedupBySessionId([
      supersetRebuild,
      { ...disjointRun, requestExecutionIds: ['request-X'] },
    ]);
    expect(subsetRun).toHaveLength(1);
    expect(sumTokens(subsetRun)).toBe(5_777);

    const rebuildX = makeUsageRecord({
      sessionId: 'sess-disjoint',
      project,
      transcriptRebuild: true,
      requestExecutionIds: ['request-X'],
      models: {
        'qwen-max': {
          requests: 1,
          inputTokens: 2_500,
          outputTokens: 2_500,
          cachedTokens: 0,
          thoughtsTokens: 0,
          totalTokens: 5_000,
        },
      },
    });
    const rebuildYUnverified = {
      ...makeUsageRecord({
        sessionId: 'sess-disjoint',
        project,
        transcriptRebuild: true,
        requestExecutionIds: ['request-Y'],
        models: {
          'qwen-max': {
            requests: 1,
            inputTokens: 500,
            outputTokens: 277,
            cachedTokens: 0,
            thoughtsTokens: 0,
            totalTokens: 777,
          },
        },
      }),
      salvageUnverified: true,
    };
    const sameTimestampRebuilds = dedupBySessionId([
      rebuildX,
      rebuildYUnverified,
    ]);
    expect(sameTimestampRebuilds).toHaveLength(1);
    expect(sumTokens(sameTimestampRebuilds)).toBe(5_000);
  });

  it('preserves a multi-request transcript rebuild against a subset run', async () => {
    const project = '/salvage/subset-run';
    const firstSessionId = 'sess-first-delete';
    const sessionId = 'sess-subset-rebuild';
    const firstTranscript = path.join(
      tmpHome,
      'projects',
      sanitizeCwd(project),
      'chats',
      `${firstSessionId}.jsonl`,
    );
    writeTranscript(firstTranscript, {
      sessionId: firstSessionId,
      cwd: project,
      tokens: 111,
    });
    const firstPrepared =
      await prepareUsageBeforeTranscriptDeletion(firstTranscript);
    expect(firstPrepared).not.toBeNull();
    fs.rmSync(firstTranscript, { force: true });
    expect(commitUsageBeforeTranscriptDeletion(firstPrepared!)).toBe(true);

    const transcriptPath = path.join(
      tmpHome,
      'projects',
      sanitizeCwd(project),
      'chats',
      `${sessionId}.jsonl`,
    );
    writeTranscript(transcriptPath, {
      sessionId,
      cwd: project,
      events: [
        { tokens: 5_000, requestId: 'request-X' },
        { tokens: 777, requestId: 'request-Y' },
      ],
    });
    const prepared = await prepareUsageBeforeTranscriptDeletion(transcriptPath);
    expect(prepared).not.toBeNull();
    fs.rmSync(transcriptPath, { force: true });
    expect(commitUsageBeforeTranscriptDeletion(prepared!)).toBe(true);
    fs.appendFileSync(
      usagePath,
      JSON.stringify(
        makeUsageRecord({
          sessionId,
          project,
          runScoped: true,
          startTime: prepared!.record.startTime,
          timestamp: prepared!.record.timestamp,
          requestExecutionIds: ['request-X'],
          models: {
            'qwen-max': {
              requests: 1,
              inputTokens: 2_500,
              outputTokens: 2_500,
              cachedTokens: 0,
              thoughtsTokens: 0,
              totalTokens: 5_000,
            },
          },
        }),
      ) + '\n',
    );
    const history = await loadUsageHistory();
    const forSession = history.filter(
      (entry) => entry.sessionId === sessionId && entry.project === project,
    );
    expect(
      forSession.reduce(
        (sum, entry) => sum + (entry.models['qwen-max']?.totalTokens ?? 0),
        0,
      ),
    ).toBe(5_777);
    const live = await loadUsageHistoryWithLive({
      qwenHomeDir: tmpHome,
      sinceMs: 0,
    });
    expect(
      live
        .filter(
          (entry) => entry.sessionId === sessionId && entry.project === project,
        )
        .reduce(
          (sum, entry) => sum + (entry.models['qwen-max']?.totalTokens ?? 0),
          0,
        ),
    ).toBe(5_777);
  });

  it('prefers an existing rebuild snapshot when a disjoint >1MiB append arrives before commit', async () => {
    const project = '/salvage/disjoint-rebuild';
    const sessionId = 'sess-disjoint-rebuild';
    const transcriptPath = path.join(
      tmpHome,
      'projects',
      sanitizeCwd(project),
      'chats',
      `${sessionId}.jsonl`,
    );
    writeTranscript(transcriptPath, {
      sessionId,
      cwd: project,
      tokens: 777,
      requestId: 'request-Y',
    });
    const prepared = await prepareUsageBeforeTranscriptDeletion(transcriptPath);
    expect(prepared).not.toBeNull();
    const rebuilt = prepared!.record;
    const existingX = makeUsageRecord({
      sessionId,
      project,
      startTime: rebuilt.startTime,
      timestamp: rebuilt.timestamp,
      transcriptRebuild: true,
      requestExecutionIds: ['request-X'],
      models: {
        'qwen-max': {
          requests: 1,
          inputTokens: 2_500,
          outputTokens: 2_500,
          cachedTokens: 0,
          thoughtsTokens: 0,
          totalTokens: 5_000,
        },
      },
    });
    const zeroFiller = Array.from({ length: 40 }, (_, i) =>
      JSON.stringify({
        ...makeUsageRecord({
          sessionId: `zero-filler-${i}`,
          project,
          runScoped: true,
          models: {},
        }),
        payload: 'x'.repeat(30_000),
      }),
    );
    const hugeAppend =
      JSON.stringify(existingX) + '\n' + zeroFiller.join('\n') + '\n';
    expect(Buffer.byteLength(hugeAppend)).toBeGreaterThan(1024 * 1024);
    fs.appendFileSync(usagePath, hugeAppend);
    fs.rmSync(transcriptPath, { force: true });
    expect(commitUsageBeforeTranscriptDeletion(prepared!)).toBe(true);
    const history = await loadUsageHistory();
    expect(
      history
        .filter(
          (entry) => entry.sessionId === sessionId && entry.project === project,
        )
        .reduce(
          (sum, entry) => sum + (entry.models['qwen-max']?.totalTokens ?? 0),
          0,
        ),
    ).toBe(5_000);
    const liveHistory = await loadUsageHistoryWithLive({
      qwenHomeDir: tmpHome,
      sinceMs: 0,
    });
    expect(
      liveHistory
        .filter(
          (entry) => entry.sessionId === sessionId && entry.project === project,
        )
        .reduce(
          (sum, entry) => sum + (entry.models['qwen-max']?.totalTokens ?? 0),
          0,
        ),
    ).toBe(5_000);
  });

  it('dedupes covered unverified salvage before dashboard conflict classification', async () => {
    const project = '/salvage/dashboard-dedup';
    const sessionId = 'sess-dashboard-dedup';
    const transcriptPath = path.join(
      tmpHome,
      'projects',
      sanitizeCwd(project),
      'chats',
      `${sessionId}.jsonl`,
    );
    writeTranscript(transcriptPath, {
      sessionId,
      cwd: project,
      tokens: 777,
      requestId: 'request-same',
    });
    const prepared = await prepareUsageBeforeTranscriptDeletion(transcriptPath);
    expect(prepared).not.toBeNull();
    const rebuilt = prepared!.record;
    const existing = makeUsageRecord({
      sessionId,
      project,
      startTime: rebuilt.startTime,
      timestamp: rebuilt.timestamp,
      transcriptRebuild: true,
      requestExecutionIds: ['request-same'],
      models: {
        'qwen-max': {
          requests: 1,
          inputTokens: 400,
          outputTokens: 277,
          cachedTokens: 100,
          thoughtsTokens: 0,
          totalTokens: 777,
        },
      },
    });
    const zeroFiller = Array.from({ length: 40 }, (_, i) =>
      JSON.stringify({
        ...makeUsageRecord({
          sessionId: `dashboard-filler-${i}`,
          project,
          runScoped: true,
          models: {},
        }),
        payload: 'x'.repeat(30_000),
      }),
    );
    const hugeAppend =
      JSON.stringify(existing) + '\n' + zeroFiller.join('\n') + '\n';
    expect(Buffer.byteLength(hugeAppend)).toBeGreaterThan(1024 * 1024);
    fs.appendFileSync(usagePath, hugeAppend);
    fs.rmSync(transcriptPath, { force: true });
    expect(commitUsageBeforeTranscriptDeletion(prepared!)).toBe(true);
    const sources = await loadUsageDashboardSources([tmpHome]);
    const dashboard = buildUsageDashboard(
      sources.records,
      { range: 'all' },
      sources.ledgerDaily,
      sources.runtimeScopes,
    );
    expect(dashboard.summary).toMatchObject({
      requests: 1,
      totalTokens: 777,
    });
  });

  it('preserves disjoint request-ID salvage when a later run covers the same window', async () => {
    const project = '/salvage/disjoint-e2e';
    const sessionId = 'sess-disjoint-e2e';
    const transcriptPath = path.join(
      tmpHome,
      'projects',
      sanitizeCwd(project),
      'chats',
      `${sessionId}.jsonl`,
    );
    writeTranscript(transcriptPath, {
      sessionId,
      cwd: project,
      tokens: 777,
      requestId: 'request-X',
    });
    fs.writeFileSync(
      usagePath,
      JSON.stringify(
        makeUsageRecord({
          sessionId: 'seed-session',
          project,
          runScoped: true,
        }),
      ) + '\n',
    );
    const prepared = await prepareUsageBeforeTranscriptDeletion(transcriptPath);
    expect(prepared).not.toBeNull();
    expect(prepared!.record.requestExecutionIds).toEqual(['request-X']);
    fs.appendFileSync(
      usagePath,
      JSON.stringify({
        ...makeUsageRecord({
          sessionId: 'other-session-write',
          project,
          runScoped: true,
        }),
        payload: 'x'.repeat(300),
      }) + '\n',
    );
    fs.rmSync(transcriptPath, { force: true });
    expect(commitUsageBeforeTranscriptDeletion(prepared!)).toBe(true);
    fs.appendFileSync(
      usagePath,
      JSON.stringify(
        makeUsageRecord({
          sessionId,
          project,
          runScoped: true,
          startTime: prepared!.record.startTime,
          timestamp: prepared!.record.timestamp,
          requestExecutionIds: ['request-Y'],
          models: {
            'qwen-max': {
              requests: 1,
              inputTokens: 2_500,
              outputTokens: 2_500,
              cachedTokens: 0,
              thoughtsTokens: 0,
              totalTokens: 5_000,
            },
          },
        }),
      ) + '\n',
    );
    const history = await loadUsageHistory();
    const forSession = history.filter(
      (entry) => entry.sessionId === sessionId && entry.project === project,
    );
    expect(forSession).toHaveLength(2);
    const total = forSession.reduce(
      (sum, entry) => sum + (entry.models['qwen-max']?.totalTokens ?? 0),
      0,
    );
    expect(total).toBe(5_777);
  });

  it('preserves legacy cumulative usage when unverified salvage covers a later window', async () => {
    const project = '/salvage/legacy-earlier';
    const sessionId = 'sess-legacy-earlier';
    const transcriptPath = path.join(
      tmpHome,
      'projects',
      sanitizeCwd(project),
      'chats',
      `${sessionId}.jsonl`,
    );
    writeTranscript(transcriptPath, {
      sessionId,
      cwd: project,
      tokens: 777,
    });
    const prepared = await prepareUsageBeforeTranscriptDeletion(transcriptPath);
    expect(prepared).not.toBeNull();
    const rebuilt = prepared!.record;
    const legacyCover = makeUsageRecord({
      sessionId,
      project,
      startTime: rebuilt.startTime,
      timestamp: rebuilt.timestamp - 1_000,
      models: {
        'qwen-max': {
          requests: 1,
          inputTokens: 2_500,
          outputTokens: 2_500,
          cachedTokens: 0,
          thoughtsTokens: 0,
          totalTokens: 5_000,
        },
      },
    });
    const fillerLines = Array.from({ length: 40 }, (_, i) =>
      JSON.stringify({
        ...makeUsageRecord({
          sessionId: `legacy-filler-${i}`,
          project,
          runScoped: true,
        }),
        payload: 'x'.repeat(30_000),
      }),
    );
    fs.appendFileSync(
      usagePath,
      fillerLines.join('\n') + '\n' + JSON.stringify(legacyCover) + '\n',
    );
    fs.rmSync(transcriptPath, { force: true });
    expect(commitUsageBeforeTranscriptDeletion(prepared!)).toBe(true);
    const history = await loadUsageHistory();
    const record = history.find(
      (entry) => entry.sessionId === sessionId && entry.project === project,
    );
    expect(record?.models['qwen-max']?.totalTokens).toBe(5_000);
    const live = await loadUsageHistoryWithLive({
      qwenHomeDir: tmpHome,
      sinceMs: 0,
    });
    const liveRecord = live.find(
      (entry) => entry.sessionId === sessionId && entry.project === project,
    );
    expect(liveRecord?.models['qwen-max']?.totalTokens).toBe(5_000);
  });

  it('salvages when a cold scan prefix is rewritten and appended before a query', async () => {
    const project = '/salvage/cold-rewrite';
    const sessionId = 'sess-cold-A';
    const oldSessionId = 'sess-cold-B';
    const transcriptPath = path.join(
      tmpHome,
      'projects',
      sanitizeCwd(project),
      'chats',
      `${sessionId}.jsonl`,
    );
    writeTranscript(transcriptPath, {
      sessionId,
      cwd: project,
      tokens: 777,
    });
    const headLine =
      JSON.stringify(
        makeUsageRecord({
          sessionId: 'head-cold',
          project,
          runScoped: true,
        }),
      ) + '\n';
    const aLine =
      JSON.stringify(
        makeUsageRecord({
          sessionId,
          project,
          models: {
            'qwen-max': {
              requests: 1,
              inputTokens: 2_500,
              outputTokens: 2_500,
              cachedTokens: 0,
              thoughtsTokens: 0,
              totalTokens: 5_000,
            },
          },
        }),
      ) + '\n';
    const bLine =
      JSON.stringify(
        makeUsageRecord({
          sessionId: oldSessionId,
          project,
          models: {
            'qwen-max': {
              requests: 1,
              inputTokens: 2_500,
              outputTokens: 2_500,
              cachedTokens: 0,
              thoughtsTokens: 0,
              totalTokens: 5_000,
            },
          },
        }),
      ) + '\n';
    expect(Buffer.byteLength(aLine)).toBe(Buffer.byteLength(bLine));
    const tailLine =
      JSON.stringify(makeUsageRecord({ sessionId: 'tail-cold', project })) +
      '\n';
    const padIds = Array.from({ length: 1_500 }, (_, i) => `cold-pad-${i}`);
    const fillerLines = Array.from({ length: 4 }, (_, i) =>
      JSON.stringify(
        makeUsageRecord({
          sessionId: `cold-filler-${i}`,
          project,
          runScoped: true,
          requestExecutionIds: padIds,
        }),
      ),
    );
    const oldContent =
      headLine + bLine + tailLine + fillerLines.join('\n') + '\n';
    expect(Buffer.byteLength(oldContent)).toBeGreaterThan(64 * 1024);
    const extraLine =
      JSON.stringify({
        ...makeUsageRecord({
          sessionId: 'cold-extra',
          project,
          runScoped: true,
        }),
        payload: 'z'.repeat(200),
      }) + '\n';
    const newContent =
      headLine + aLine + tailLine + fillerLines.join('\n') + '\n' + extraLine;
    fs.writeFileSync(usagePath, oldContent);

    let rewrote = false;
    const origOpen = fs.promises.open;
    vi.spyOn(fs.promises, 'open').mockImplementation((async (
      p: fs.PathLike,
      flags?: string | number,
      mode?: fs.Mode,
    ) => {
      const handle = await origOpen(p, flags as number, mode);
      if (path.resolve(String(p)) === path.resolve(usagePath)) {
        const origRead = handle.read.bind(handle) as (
          ...args: unknown[]
        ) => Promise<{ bytesRead: number; buffer: Buffer }>;
        let wrapped = false;
        handle.read = (async (...args: unknown[]) => {
          const res = await origRead(...args);
          if (!wrapped) {
            wrapped = true;
            if (!rewrote) {
              rewrote = true;
              fs.writeFileSync(usagePath, newContent);
            }
          }
          return res;
        }) as unknown as typeof handle.read;
      }
      return handle;
    }) as typeof fs.promises.open);

    const prepared = await prepareUsageBeforeTranscriptDeletion(transcriptPath);
    expect(rewrote).toBe(true);
    expect(prepared).toBeNull();
    fs.rmSync(transcriptPath, { force: true });
    const history = await loadUsageHistory();
    const record = history.find(
      (entry) => entry.sessionId === sessionId && entry.project === project,
    );
    expect(record?.models['qwen-max']?.totalTokens).toBe(5_000);
  });

  it('preserves usage when a same-stamp middle rewrite adds a session queried first', async () => {
    const project = '/salvage/same-stamp-new-first';
    const sessionId = 'sess-stamp-A';
    const oldSessionId = 'sess-stamp-B';
    const transcriptPath = path.join(
      tmpHome,
      'projects',
      sanitizeCwd(project),
      'chats',
      `${sessionId}.jsonl`,
    );
    writeTranscript(transcriptPath, {
      sessionId,
      cwd: project,
      tokens: 777,
    });
    const models5000 = {
      'qwen-max': {
        requests: 1,
        inputTokens: 2_500,
        outputTokens: 2_500,
        cachedTokens: 0,
        thoughtsTokens: 0,
        totalTokens: 5_000,
      },
    };
    const headLine =
      JSON.stringify(
        makeUsageRecord({
          sessionId: 'head-stamp',
          project,
        }),
      ) + '\n';
    const aLine =
      JSON.stringify(
        makeUsageRecord({
          sessionId,
          project,
          models: models5000,
        }),
      ) + '\n';
    const bLine =
      JSON.stringify(
        makeUsageRecord({
          sessionId: oldSessionId,
          project,
          models: models5000,
        }),
      ) + '\n';
    expect(Buffer.byteLength(aLine)).toBe(Buffer.byteLength(bLine));
    const tailLine =
      JSON.stringify(makeUsageRecord({ sessionId: 'tail-stamp', project })) +
      '\n';
    fs.writeFileSync(usagePath, headLine + bLine + tailLine);
    expect(
      await hasAuthoritativeLegacyCoverage(usagePath, 'head-stamp', project),
    ).toBe(true);
    const oldStat = fs.statSync(usagePath, { bigint: true });
    fs.writeFileSync(usagePath, headLine + aLine + tailLine);
    const later = new Date(Date.now() + 10_000);
    fs.utimesSync(usagePath, later, later);

    const origOpen = fs.promises.open;
    const openSpy = vi.spyOn(fs.promises, 'open').mockImplementation((async (
      p: fs.PathLike,
      flags?: string | number,
      mode?: fs.Mode,
    ) => {
      const handle = await origOpen(p, flags as number, mode);
      if (path.resolve(String(p)) === path.resolve(usagePath)) {
        handle.stat = (async () => oldStat) as unknown as typeof handle.stat;
      }
      return handle;
    }) as typeof fs.promises.open);
    const statPromiseSpy = vi
      .spyOn(fs.promises, 'stat')
      .mockImplementation((() =>
        Promise.resolve(oldStat)) as unknown as typeof fs.promises.stat);
    const fstatSpy = vi.spyOn(fs, 'fstatSync').mockReturnValue(oldStat);
    const statSpy = vi.spyOn(fs, 'statSync').mockReturnValue(oldStat);

    const prepared = await prepareUsageBeforeTranscriptDeletion(transcriptPath);
    expect(prepared).not.toBeNull();
    expect(checkUsageCoverageSync(usagePath, prepared!.record)).toBe(
      'unverified',
    );
    openSpy.mockRestore();
    statPromiseSpy.mockRestore();
    fstatSpy.mockRestore();
    statSpy.mockRestore();
    fs.rmSync(transcriptPath, { force: true });
    expect(commitUsageBeforeTranscriptDeletion(prepared!)).toBe(false);
    const history = await loadUsageHistory();
    const record = history.find(
      (entry) => entry.sessionId === sessionId && entry.project === project,
    );
    expect(record?.models['qwen-max']?.totalTokens).toBe(5_000);
  });

  it('commitUsageBeforeTranscriptDeletion advances the coverage cache for the next sync check', () => {
    const project = '/salvage/commit-cache';
    fs.writeFileSync(
      usagePath,
      JSON.stringify(
        makeUsageRecord({
          sessionId: 'commit-seed',
          project,
          runScoped: true,
        }),
      ) + '\n',
    );
    // Prime the cache with a sync non-hit lookup.
    expect(
      isUsageCoveredSync(usagePath, {
        sessionId: 'prime-miss',
        project,
        startTime: 1,
        timestamp: 2,
      }),
    ).toBe(false);

    const bigIds = Array.from({ length: 1_200 }, (_, i) => `commit-pad-${i}`);
    const bigRecord = makeUsageRecord({
      sessionId: 'big-commit',
      project,
      runScoped: true,
      startTime: 5_000,
      timestamp: 6_000,
      requestExecutionIds: bigIds,
    });
    expect(
      commitUsageBeforeTranscriptDeletion({
        usagePath,
        record: bigRecord,
      }),
    ).toBe(true);

    let syncBytesRead = 0;
    const origReadSync = fs.readSync;
    vi.spyOn(fs, 'readSync').mockImplementation((...args) => {
      const n = origReadSync.apply(fs, args);
      syncBytesRead += n;
      return n;
    });
    expect(
      isUsageCoveredSync(usagePath, {
        sessionId: 'still-miss',
        project,
        startTime: 1,
        timestamp: 2,
      }),
    ).toBe(false);
    // Without the post-commit cache advance this query would re-parse the
    // >20 KiB appended record; with it only the 384B recent-mtime anchors read.
    expect(syncBytesRead).toBeLessThanOrEqual(1_024);
  });
});
