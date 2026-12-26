/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Storage } from '../config/storage.js';
import { sanitizeCwd } from '../utils/paths.js';
import {
  _resetReplayCacheForTest,
  commitUsageBeforeTranscriptDeletion,
  dedupBySessionId,
  loadUsageHistory,
  loadUsageHistoryWithLive,
  persistSessionUsage,
  prepareUsageBeforeTranscriptDeletion,
  type UsageSummaryRecord,
} from './usageHistoryService.js';
import {
  buildUsageDashboard,
  loadUsageDashboardSources,
} from './usage-dashboard-service.js';
import { sessionTelemetrySidecarPathForTranscript } from './session-telemetry-sidecar.js';
import { rebuildCoversRun } from './usage-history-dedup.js';
import {
  getUsageCoverageIndexStatsForTesting,
  hasAuthoritativeLegacyCoverageInUsageHistoryAsync,
  resetUsageCoverageIndexCacheForTesting,
  setUsageCoverageIndexLimitsForTesting,
} from './usage-coverage-index.js';
import {
  readTranscriptHeaderIdentityForSalvage,
  TRANSCRIPT_HEADER_PREFETCH_BYTES,
} from './usage-salvage-prefetch.js';

function tokensModel(totalTokens: number, requests = 1) {
  return {
    'qwen-max': {
      requests,
      inputTokens: Math.floor(totalTokens / 2),
      outputTokens: totalTokens - Math.floor(totalTokens / 2),
      cachedTokens: 0,
      thoughtsTokens: 0,
      totalTokens,
    },
  };
}

function makeUsageRecord(
  overrides: Partial<UsageSummaryRecord> = {},
): UsageSummaryRecord {
  const startTime = overrides.startTime ?? Date.parse('2026-07-01T00:00:00Z');
  const timestamp = overrides.timestamp ?? Date.parse('2026-07-01T00:00:10Z');
  return {
    version: 1,
    sessionId: 'sess-default',
    project: '/salvage/default',
    startTime,
    timestamp,
    durationMs: Math.max(0, timestamp - startTime),
    models: tokensModel(1_000),
    tools: { totalCalls: 0, totalSuccess: 0, totalFail: 0, byName: {} },
    files: { linesAdded: 0, linesRemoved: 0 },
    ...overrides,
  };
}

function transcriptPathFor(
  home: string,
  project: string,
  sessionId: string,
): string {
  return path.join(
    home,
    'projects',
    sanitizeCwd(project),
    'chats',
    `${sessionId}.jsonl`,
  );
}

function writeTranscript(
  filePath: string,
  opts: {
    sessionId: string;
    cwd: string;
    startIso?: string;
    tokens?: number;
    leadingLines?: string[];
    extraLines?: string[];
    events?: Array<{ tokens: number; requestId?: string; timestamp: string }>;
  },
): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const startIso = opts.startIso ?? '2026-07-01T00:00:00.000Z';
  const events = opts.events ?? [
    {
      tokens: opts.tokens ?? 500,
      timestamp: '2026-07-01T00:00:10.000Z',
    },
  ];
  const lines = [
    ...(opts.leadingLines ?? []),
    JSON.stringify({
      uuid: `u-hdr-${opts.sessionId}`,
      parentUuid: null,
      sessionId: opts.sessionId,
      cwd: opts.cwd,
      timestamp: startIso,
      type: 'user',
      version: '1.0.0',
      message: { role: 'user', parts: [{ text: 'hi' }] },
    }),
    ...events.map((event, index) =>
      JSON.stringify({
        uuid:
          index === 0
            ? `u-tel-${opts.sessionId}`
            : `u-tel-${opts.sessionId}-${index}`,
        parentUuid: `u-hdr-${opts.sessionId}`,
        sessionId: opts.sessionId,
        cwd: opts.cwd,
        timestamp: event.timestamp,
        type: 'system',
        subtype: 'ui_telemetry',
        systemPayload: {
          uiEvent: {
            'event.name': 'qwen-code.api_response',
            'event.timestamp': event.timestamp,
            model: 'qwen-max',
            duration_ms: 50,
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
    ...(opts.extraLines ?? []),
  ];
  fs.writeFileSync(filePath, `${lines.join('\n')}\n`, 'utf8');
}

function largeTranscriptLine(
  sessionId: string,
  cwd: string,
  timestamp = '2026-07-01T00:00:10.000Z',
  paddingBytes = 70 * 1024,
): string {
  return JSON.stringify({
    uuid: `u-big-${sessionId}`,
    parentUuid: `u-hdr-${sessionId}`,
    sessionId,
    cwd,
    timestamp,
    type: 'tool',
    data: 'x'.repeat(paddingBytes),
  });
}

function holdLedgerStamp(
  ledgerPath: string,
  initialStat: fs.BigIntStats,
): void {
  const origOpen = fs.promises.open;
  vi.spyOn(fs.promises, 'open').mockImplementation((async (
    targetPath: fs.PathLike,
    flags?: string | number,
    mode?: fs.Mode,
  ) => {
    const handle = await origOpen(targetPath, flags as number, mode);
    if (path.resolve(String(targetPath)) === path.resolve(ledgerPath)) {
      const origStat = handle.stat.bind(handle);
      handle.stat = (async (opts?: fs.StatOptions) => {
        const st = await origStat(opts);
        return Object.assign(Object.create(Object.getPrototypeOf(st)), st, {
          mtimeNs: initialStat.mtimeNs,
          ctimeNs: initialStat.ctimeNs,
        });
      }) as typeof handle.stat;
    }
    return handle;
  }) as typeof fs.promises.open);
}

function minimalMetrics(totalTokens: number) {
  return {
    models: {
      'qwen-max': {
        api: { totalRequests: 1, totalErrors: 0, totalLatencyMs: 10 },
        tokens: {
          prompt: Math.floor(totalTokens / 2),
          candidates: totalTokens - Math.floor(totalTokens / 2),
          total: totalTokens,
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
      totalDecisions: { accept: 0, reject: 0, modify: 0, auto_accept: 0 },
      byName: {},
    },
    files: { totalLinesAdded: 0, totalLinesRemoved: 0 },
  };
}

describe('usage salvage legacy prefetch and equal-timestamp dedup', () => {
  let tmpHome: string;
  let usagePath: string;

  beforeEach(() => {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-salvage-prefetch-'));
    usagePath = path.join(tmpHome, 'usage_record.jsonl');
    vi.spyOn(Storage, 'getGlobalQwenDir').mockReturnValue(tmpHome);
    _resetReplayCacheForTest();
    resetUsageCoverageIndexCacheForTesting();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    _resetReplayCacheForTest();
    resetUsageCoverageIndexCacheForTesting();
    fs.rmSync(tmpHome, { recursive: true, force: true });
  });

  it('skips summarizeTranscriptFile completely when an authoritative legacy record exists', async () => {
    const project = '/salvage/big-project';
    const bigPayload = JSON.stringify({
      uuid: 'u-big',
      parentUuid: 'u-hdr-sess-legacy-fast',
      sessionId: 'sess-legacy-fast',
      cwd: project,
      timestamp: '2026-07-01T00:00:05.000Z',
      type: 'tool',
      data: 'x'.repeat(128 * 1024),
    });
    const transcriptPath = transcriptPathFor(
      tmpHome,
      project,
      'sess-legacy-fast',
    );
    writeTranscript(transcriptPath, {
      sessionId: 'sess-legacy-fast',
      cwd: project,
      extraLines: [bigPayload, bigPayload],
    });
    fs.writeFileSync(
      usagePath,
      `${JSON.stringify(
        makeUsageRecord({ sessionId: 'sess-legacy-fast', project }),
      )}\n`,
      'utf8',
    );

    const readlineSpy = vi.spyOn(readline, 'createInterface');
    expect(
      await prepareUsageBeforeTranscriptDeletion(transcriptPath),
    ).toBeNull();
    expect(readlineSpy).not.toHaveBeenCalled();
  });

  it('ignores forkedFrom inherited lines so a parent legacy record never suppresses child salvage', async () => {
    const project = '/salvage/fork-project';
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
    const transcriptPath = transcriptPathFor(tmpHome, project, 'sess-child');
    writeTranscript(transcriptPath, {
      sessionId: 'sess-child',
      cwd: project,
      leadingLines: [inheritedLine],
      tokens: 777,
      extraLines: [largeTranscriptLine('sess-child', project)],
    });
    fs.writeFileSync(
      usagePath,
      `${JSON.stringify(
        makeUsageRecord({ sessionId: 'sess-parent-legacy', project }),
      )}\n`,
      'utf8',
    );

    const origCreateInterface = readline.createInterface;
    const readlineSpy = vi
      .spyOn(readline, 'createInterface')
      .mockImplementation(((
        ...args: Parameters<typeof readline.createInterface>
      ) => {
        expect(getUsageCoverageIndexStatsForTesting().fullRebuilds).toBe(1);
        return origCreateInterface.apply(readline, args);
      }) as typeof readline.createInterface);

    const prepared = await prepareUsageBeforeTranscriptDeletion(transcriptPath);
    expect(prepared).not.toBeNull();
    expect(readlineSpy).toHaveBeenCalled();
    expect(prepared!.record.sessionId).toBe('sess-child');
    expect(prepared!.record.models['qwen-max']?.totalTokens).toBe(777);
    expect(commitUsageBeforeTranscriptDeletion(prepared!)).toBe(true);
  });

  it('does not read a small transcript while probing for a prefetch header', async () => {
    const project = '/salvage/small-probe';
    const sessionId = 'sess-small-probe';
    const transcriptPath = transcriptPathFor(tmpHome, project, sessionId);
    writeTranscript(transcriptPath, {
      sessionId,
      cwd: project,
      tokens: 321,
      extraLines: [
        largeTranscriptLine(
          sessionId,
          project,
          '2026-07-01T00:00:10.000Z',
          20 * 1024,
        ),
      ],
    });
    expect(fs.statSync(transcriptPath).size).toBeLessThan(
      TRANSCRIPT_HEADER_PREFETCH_BYTES,
    );

    let probeReads = 0;
    const origOpen = fs.promises.open;
    vi.spyOn(fs.promises, 'open').mockImplementation((async (
      targetPath: fs.PathLike,
      flags?: string | number,
      mode?: fs.Mode,
    ) => {
      const handle = await origOpen(targetPath, flags as number, mode);
      if (path.resolve(String(targetPath)) === path.resolve(transcriptPath)) {
        const origRead = handle.read.bind(handle);
        handle.read = (async (...args: unknown[]) => {
          probeReads++;
          return (origRead as (...a: unknown[]) => Promise<unknown>)(...args);
        }) as unknown as typeof handle.read;
      }
      return handle;
    }) as typeof fs.promises.open);

    const header = await readTranscriptHeaderIdentityForSalvage(
      transcriptPath,
      (line) => [line],
    );
    expect(header).toEqual({ kind: 'fallback' });
    expect(probeReads).toBe(0);

    const prepared = await prepareUsageBeforeTranscriptDeletion(transcriptPath);
    expect(prepared?.record.models['qwen-max']?.totalTokens).toBe(321);
  });

  it('resolves worktree transcript cwd to its canonical ancestor project for legacy fast-skip', async () => {
    const repo = path.join(tmpHome, 'workspace-repo');
    const worktree = path.join(repo, '.qwen', 'worktrees', 'wt-alpha');
    const transcriptPath = transcriptPathFor(tmpHome, repo, 'sess-wt-legacy');
    writeTranscript(transcriptPath, {
      sessionId: 'sess-wt-legacy',
      cwd: worktree,
      extraLines: [largeTranscriptLine('sess-wt-legacy', worktree)],
    });
    fs.writeFileSync(
      usagePath,
      `${JSON.stringify(
        makeUsageRecord({ sessionId: 'sess-wt-legacy', project: repo }),
      )}\n`,
      'utf8',
    );

    const readlineSpy = vi.spyOn(readline, 'createInterface');
    expect(
      await prepareUsageBeforeTranscriptDeletion(transcriptPath),
    ).toBeNull();
    expect(readlineSpy).not.toHaveBeenCalled();
  });

  it('keeps the 64 KiB boundary eligible for legacy fast-skip', async () => {
    const project = '/salvage/boundary';
    const sessionId = 'sess-boundary';
    const transcriptPath = transcriptPathFor(tmpHome, project, sessionId);
    writeTranscript(transcriptPath, {
      sessionId,
      cwd: project,
      tokens: 777,
    });
    const baseSize = fs.statSync(transcriptPath).size;
    const padBytes =
      TRANSCRIPT_HEADER_PREFETCH_BYTES -
      baseSize -
      1 -
      Buffer.byteLength(
        largeTranscriptLine(sessionId, project, '2026-07-01T00:00:10.000Z', 0),
      );
    fs.rmSync(transcriptPath);
    writeTranscript(transcriptPath, {
      sessionId,
      cwd: project,
      tokens: 777,
      extraLines: [
        largeTranscriptLine(
          sessionId,
          project,
          '2026-07-01T00:00:10.000Z',
          padBytes,
        ),
      ],
    });
    expect(fs.statSync(transcriptPath).size).toBe(
      TRANSCRIPT_HEADER_PREFETCH_BYTES,
    );
    fs.writeFileSync(
      usagePath,
      `${JSON.stringify(makeUsageRecord({ sessionId, project }))}\n`,
      'utf8',
    );

    const readlineSpy = vi.spyOn(readline, 'createInterface');
    expect(
      await prepareUsageBeforeTranscriptDeletion(transcriptPath),
    ).toBeNull();
    expect(readlineSpy).not.toHaveBeenCalled();
  });

  it('falls back to summarizeTranscriptFile on wide header (>64KiB), empty transcript with sidecar, or oversized legacy streaming', async () => {
    const project = '/salvage/fallback-project';
    const wideHeaderPath = transcriptPathFor(tmpHome, project, 'sess-wide-hdr');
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

    const emptyWithSidecar = transcriptPathFor(
      tmpHome,
      project,
      'sess-sidecar-only',
    );
    fs.writeFileSync(emptyWithSidecar, '');
    writeTranscript(
      sessionTelemetrySidecarPathForTranscript(emptyWithSidecar),
      {
        sessionId: 'sess-sidecar-only',
        cwd: project,
        tokens: 321,
      },
    );
    const sidecarPrepared =
      await prepareUsageBeforeTranscriptDeletion(emptyWithSidecar);
    expect(sidecarPrepared?.record.sessionId).toBe('sess-sidecar-only');
    expect(sidecarPrepared?.record.models['qwen-max']?.totalTokens).toBe(321);

    // Oversized legacy streaming check still finds legacy coverage without caching.
    setUsageCoverageIndexLimitsForTesting({ maxKeys: 1 });
    fs.writeFileSync(
      usagePath,
      [
        JSON.stringify(
          makeUsageRecord({ sessionId: 'other-1', project, runScoped: true }),
        ),
        JSON.stringify(
          makeUsageRecord({ sessionId: 'legacy-stream', project }),
        ),
      ].join('\n') + '\n',
      'utf8',
    );
    const streamed = await hasAuthoritativeLegacyCoverageInUsageHistoryAsync(
      usagePath,
      'legacy-stream',
      project,
    );
    expect(streamed).toMatchObject({ covered: false, indeterminate: true });
    expect(getUsageCoverageIndexStatsForTesting().streamingFallbackScans).toBe(
      0,
    );
  });

  it('revalidates when the ledger changes between legacy prefetch and post-summarize check', async () => {
    const project = '/salvage/concurrent-append';
    const sessionId = 'sess-mid-append';
    const transcriptPath = transcriptPathFor(tmpHome, project, sessionId);
    writeTranscript(transcriptPath, {
      sessionId,
      cwd: project,
      tokens: 400,
      extraLines: [largeTranscriptLine(sessionId, project)],
    });
    fs.writeFileSync(
      usagePath,
      `${JSON.stringify(makeUsageRecord({ sessionId: 'other', project, runScoped: true }))}\n`,
      'utf8',
    );

    // Intercept readline.createInterface (called by summarizeTranscriptFile) to
    // append a covering legacy record while summarize runs.
    const origCreateInterface = readline.createInterface;
    vi.spyOn(readline, 'createInterface').mockImplementation(((
      ...args: Parameters<typeof readline.createInterface>
    ) => {
      fs.appendFileSync(
        usagePath,
        `${JSON.stringify(makeUsageRecord({ sessionId, project }))}\n`,
        'utf8',
      );
      return origCreateInterface.apply(readline, args);
    }) as typeof readline.createInterface);

    expect(
      await prepareUsageBeforeTranscriptDeletion(transcriptPath),
    ).toBeNull();
  });

  it('detects a same-stamp in-place rewrite between legacy prefetch and post-summarize check', async () => {
    const project = '/salvage/same-stamp-rewrite';
    const sessionId = 'sess-same-stamp';
    const transcriptPath = transcriptPathFor(tmpHome, project, sessionId);
    writeTranscript(transcriptPath, {
      sessionId,
      cwd: project,
      tokens: 400,
      extraLines: [largeTranscriptLine(sessionId, project)],
    });
    const seedLine = `${JSON.stringify(makeUsageRecord({ sessionId: 'sess-other-xxxx', project }))}\n`;
    const coverLine = `${JSON.stringify(makeUsageRecord({ sessionId, project }))}\n`;
    expect(Buffer.byteLength(seedLine)).toBe(Buffer.byteLength(coverLine));
    fs.writeFileSync(usagePath, seedLine, 'utf8');
    const initialStat = fs.statSync(usagePath, { bigint: true });

    // Mask ctimeNs/mtimeNs changes on the ledger handle so only anchor bytes distinguish the in-place rewrite.
    holdLedgerStamp(usagePath, initialStat);

    const origCreateInterface = readline.createInterface;
    vi.spyOn(readline, 'createInterface').mockImplementation(((
      ...args: Parameters<typeof readline.createInterface>
    ) => {
      fs.writeFileSync(usagePath, coverLine, 'utf8');
      return origCreateInterface.apply(readline, args);
    }) as typeof readline.createInterface);

    expect(
      await prepareUsageBeforeTranscriptDeletion(transcriptPath),
    ).toBeNull();
  });

  it('hits the verifiedStamp fast path without a second exact check', async () => {
    const project = '/salvage/stamp-fast-path';
    const sessionId = 'sess-stamp-fast';
    const transcriptPath = transcriptPathFor(tmpHome, project, sessionId);
    writeTranscript(transcriptPath, {
      sessionId,
      cwd: project,
      tokens: 777,
      extraLines: [largeTranscriptLine(sessionId, project)],
    });
    const covering = `${JSON.stringify(
      makeUsageRecord({
        sessionId,
        project,
        transcriptRebuild: true,
        startTime: Date.parse('2026-07-01T00:00:00.000Z'),
        timestamp: Date.parse('2026-07-01T00:00:10.000Z'),
        models: tokensModel(777),
      }),
    )}\n`;
    fs.writeFileSync(usagePath, covering, 'utf8');

    expect(
      await prepareUsageBeforeTranscriptDeletion(transcriptPath),
    ).toBeNull();
    expect(getUsageCoverageIndexStatsForTesting()).toMatchObject({
      fullRebuilds: 1,
      exactHits: 0,
      incrementalReads: 0,
      streamingFallbackScans: 0,
    });
  });

  it('rejects a covering non-legacy record rewritten in place before the fast-path check', async () => {
    const project = '/salvage/stamp-fast-rewrite';
    const sessionId = 'sess-stamp-rewrite';
    const transcriptPath = transcriptPathFor(tmpHome, project, sessionId);
    writeTranscript(transcriptPath, {
      sessionId,
      cwd: project,
      tokens: 777,
      extraLines: [largeTranscriptLine(sessionId, project)],
    });
    const startTime = Date.parse('2026-07-01T00:00:00.000Z');
    const endTime = Date.parse('2026-07-01T00:00:10.000Z');
    const base = makeUsageRecord({
      sessionId,
      project,
      transcriptRebuild: true,
      startTime,
      timestamp: endTime,
      models: tokensModel(777),
    });
    const covering = `${JSON.stringify(base)}\n`;
    const nonCovering = `${JSON.stringify({
      ...base,
      startTime: startTime + 1_001,
      durationMs: 10_000,
    })}\n`;
    expect(Buffer.byteLength(covering)).toBe(Buffer.byteLength(nonCovering));
    fs.writeFileSync(usagePath, covering, 'utf8');
    const initialStat = fs.statSync(usagePath, { bigint: true });
    holdLedgerStamp(usagePath, initialStat);

    const origCreateInterface = readline.createInterface;
    vi.spyOn(readline, 'createInterface').mockImplementation(((
      ...args: Parameters<typeof readline.createInterface>
    ) => {
      fs.writeFileSync(usagePath, nonCovering, 'utf8');
      return origCreateInterface.apply(readline, args);
    }) as typeof readline.createInterface);

    const prepared = await prepareUsageBeforeTranscriptDeletion(transcriptPath);
    expect(prepared).not.toBeNull();
    expect(prepared!.record.sessionId).toBe(sessionId);
  });

  it('fast-skips salvage when a newline-less trailing legacy record covers the session', async () => {
    const project = '/salvage/trailing-legacy';
    const sessionId = 'sess-trailing-legacy';
    const transcriptPath = transcriptPathFor(tmpHome, project, sessionId);
    writeTranscript(transcriptPath, {
      sessionId,
      cwd: project,
      extraLines: [largeTranscriptLine(sessionId, project)],
    });
    const committed = JSON.stringify(
      makeUsageRecord({ sessionId: 'sess-other-committed', project }),
    );
    const trailing = JSON.stringify(makeUsageRecord({ sessionId, project }));
    fs.writeFileSync(usagePath, `${committed}\n${trailing}`, 'utf8');

    const readlineSpy = vi.spyOn(readline, 'createInterface');
    expect(
      await prepareUsageBeforeTranscriptDeletion(transcriptPath),
    ).toBeNull();
    expect(readlineSpy).not.toHaveBeenCalled();
  });

  it('does not answer from a stale trailing record after a same-stamp in-place tail rewrite', async () => {
    const project = '/salvage/trailing-rewrite';
    const sessionId = 'sess-trailing-rw';
    const transcriptPath = transcriptPathFor(tmpHome, project, sessionId);
    writeTranscript(transcriptPath, {
      sessionId,
      cwd: project,
      startIso: '2026-07-01T00:00:01.000Z',
      tokens: 777,
      extraLines: [
        largeTranscriptLine(sessionId, project, '2026-07-01T00:00:10.000Z'),
      ],
    });
    const startTime = Date.parse('2026-07-01T00:00:01.000Z');
    const endTime = Date.parse('2026-07-01T00:00:10.000Z');
    const committedLine = `${JSON.stringify(makeUsageRecord({ sessionId: 'sess-other-committed', project }))}\n`;
    const coveringTail = JSON.stringify(
      makeUsageRecord({
        sessionId,
        project,
        transcriptRebuild: true,
        startTime,
        timestamp: endTime,
        models: tokensModel(777),
      }),
    );
    const nonCoveringTail = JSON.stringify(
      makeUsageRecord({
        sessionId,
        project,
        transcriptRebuild: true,
        startTime: startTime + 1_001,
        timestamp: endTime,
        models: tokensModel(777),
      }),
    );
    expect(Buffer.byteLength(coveringTail)).toBe(
      Buffer.byteLength(nonCoveringTail),
    );
    fs.writeFileSync(usagePath, `${committedLine}${coveringTail}`, 'utf8');
    const initialStat = fs.statSync(usagePath, { bigint: true });
    holdLedgerStamp(usagePath, initialStat);

    const origCreateInterface = readline.createInterface;
    vi.spyOn(readline, 'createInterface').mockImplementation(((
      ...args: Parameters<typeof readline.createInterface>
    ) => {
      fs.writeFileSync(usagePath, `${committedLine}${nonCoveringTail}`, 'utf8');
      return origCreateInterface.apply(readline, args);
    }) as typeof readline.createInterface);

    const prepared = await prepareUsageBeforeTranscriptDeletion(transcriptPath);
    expect(prepared).not.toBeNull();
    expect(prepared!.record.sessionId).toBe(sessionId);
    expect(prepared!.record.models['qwen-max']?.totalTokens).toBe(777);
  });

  it('skips ledger index builds for a small transcript with no usage events', async () => {
    const project = '/salvage/header-only';
    const sessionId = 'sess-header-only';
    const transcriptPath = transcriptPathFor(tmpHome, project, sessionId);
    writeTranscript(transcriptPath, {
      sessionId,
      cwd: project,
      events: [],
    });
    fs.writeFileSync(
      usagePath,
      `${JSON.stringify(makeUsageRecord({ sessionId: 'sess-unrelated', project }))}\n`,
      'utf8',
    );
    const openSpy = vi.spyOn(fs.promises, 'open');

    expect(
      await prepareUsageBeforeTranscriptDeletion(transcriptPath),
    ).toBeNull();
    expect(getUsageCoverageIndexStatsForTesting().fullRebuilds).toBe(0);
    expect(
      openSpy.mock.calls.some(
        ([target]) => path.resolve(String(target)) === path.resolve(usagePath),
      ),
    ).toBe(false);
  });

  it('prefers an earlier strict-superset or overflowed-ID complete rebuild when end times tie', async () => {
    const end = Date.parse('2026-07-01T00:00:10.000Z');
    const common = {
      sessionId: 'sess-equal-end',
      project: '/salvage/equal-end',
      timestamp: end,
      transcriptRebuild: true,
    };
    const oldWithId = makeUsageRecord({
      ...common,
      startTime: end - 5_000,
      requestExecutionIds: ['request-Y'],
      models: tokensModel(777),
    });
    const fullWithIds = makeUsageRecord({
      ...common,
      startTime: end - 10_000,
      requestExecutionIds: ['request-X', 'request-Y'],
      models: tokensModel(5_777, 2),
    });
    expect(dedupBySessionId([oldWithId, fullWithIds])).toEqual([fullWithIds]);
    expect(dedupBySessionId([fullWithIds, oldWithId])).toEqual([fullWithIds]);

    fs.writeFileSync(
      usagePath,
      `${JSON.stringify(oldWithId)}\n${JSON.stringify(fullWithIds)}\n`,
      'utf8',
    );
    const loaded = await loadUsageHistory();
    expect(
      loaded.find((r) => r.sessionId === common.sessionId)?.models['qwen-max']
        ?.totalTokens,
    ).toBe(5_777);

    // 10,001 requests overflow the execution-ID tracker on the complete rebuild
    // while the shorter earlier summary retains its ID.
    const overflowCommon = {
      sessionId: 'sess-id-overflow',
      project: '/salvage/id-overflow',
      timestamp: end,
      transcriptRebuild: true,
    };
    const shortOld = makeUsageRecord({
      ...overflowCommon,
      startTime: end - 1_000,
      requestExecutionIds: ['request-last'],
      models: tokensModel(777),
    });
    const overflowFull = makeUsageRecord({
      ...overflowCommon,
      startTime: end - 10_000,
      models: tokensModel(1_000_777, 10_001),
    });
    expect(dedupBySessionId([shortOld, overflowFull])).toEqual([overflowFull]);
    expect(dedupBySessionId([overflowFull, shortOld])).toEqual([overflowFull]);

    // An incomplete strict-ID superset must not displace a fuller equal-timestamp record.
    const completeSubset = makeUsageRecord({
      ...common,
      sessionId: 'sess-r214',
      startTime: end - 5_000,
      requestExecutionIds: ['request-Y'],
      models: tokensModel(5_000),
      tools: {
        totalCalls: 1,
        totalSuccess: 1,
        totalFail: 0,
        byName: { edit: { count: 1, success: 1, fail: 0 } },
      },
      files: { linesAdded: 9, linesRemoved: 4 },
    });
    const incompleteSuperset = makeUsageRecord({
      ...common,
      sessionId: 'sess-r214',
      startTime: end - 10_000,
      requestExecutionIds: ['request-X', 'request-Y'],
      models: tokensModel(1_000),
    });
    expect(dedupBySessionId([incompleteSuperset, completeSubset])).toEqual([
      completeSubset,
    ]);
    expect(dedupBySessionId([completeSubset, incompleteSuperset])).toEqual([
      completeSubset,
    ]);
    fs.writeFileSync(
      usagePath,
      `${JSON.stringify(incompleteSuperset)}\n${JSON.stringify(completeSubset)}\n`,
      'utf8',
    );
    const loaded214 = await loadUsageHistory();
    const kept214 = loaded214.find((r) => r.sessionId === 'sess-r214');
    expect(kept214?.models['qwen-max']?.totalTokens).toBe(5_000);
    expect(kept214?.tools.totalCalls).toBe(1);
    expect(kept214?.files).toEqual({ linesAdded: 9, linesRemoved: 4 });

    // Even with earlier start, an incomplete superset must not beat the fuller
    // record (D4 [FULL500, OLD777] keeps OLD777).
    const full500 = makeUsageRecord({
      ...common,
      sessionId: 'sess-d4',
      startTime: end - 10_000,
      requestExecutionIds: ['request-X', 'request-Y'],
      models: tokensModel(500),
    });
    const old777 = makeUsageRecord({
      ...common,
      sessionId: 'sess-d4',
      startTime: end - 5_000,
      requestExecutionIds: ['request-Y'],
      models: tokensModel(777),
    });
    expect(dedupBySessionId([full500, old777])).toEqual([old777]);
    expect(dedupBySessionId([old777, full500])).toEqual([old777]);
  });

  it('decides telemetry coverage by per-tool names and file line counters', () => {
    const salvage = makeUsageRecord({
      tools: {
        totalCalls: 1,
        totalSuccess: 1,
        totalFail: 0,
        byName: { edit: { count: 1, success: 1, fail: 0 } },
      },
      files: { linesAdded: 9, linesRemoved: 4 },
    });
    const fewerTotalCalls = makeUsageRecord({
      tools: { totalCalls: 0, totalSuccess: 0, totalFail: 0, byName: {} },
      files: { linesAdded: 9, linesRemoved: 4 },
    });
    const missingByName = makeUsageRecord({
      tools: {
        totalCalls: 3,
        totalSuccess: 3,
        totalFail: 0,
        byName: { read: { count: 3, success: 3, fail: 0 } },
      },
      files: { linesAdded: 9, linesRemoved: 4 },
    });
    const missingFiles = makeUsageRecord({
      tools: {
        totalCalls: 4,
        totalSuccess: 4,
        totalFail: 0,
        byName: {
          edit: { count: 2, success: 2, fail: 0 },
          read: { count: 2, success: 2, fail: 0 },
        },
      },
      files: { linesAdded: 0, linesRemoved: 0 },
    });
    const covering = makeUsageRecord({
      tools: {
        totalCalls: 4,
        totalSuccess: 4,
        totalFail: 0,
        byName: {
          edit: { count: 2, success: 2, fail: 0 },
          read: { count: 2, success: 2, fail: 0 },
        },
      },
      files: { linesAdded: 9, linesRemoved: 4 },
    });
    expect(rebuildCoversRun(fewerTotalCalls, salvage)).toBe(false);
    expect(rebuildCoversRun(missingByName, salvage)).toBe(false);
    expect(rebuildCoversRun(missingFiles, salvage)).toBe(false);
    expect(rebuildCoversRun(covering, salvage)).toBe(true);
  });

  it('prefers valid IDs for equal end times and counts even when start times differ', async () => {
    const project = '/salvage/same-count';
    const sessionId = 'sess-same-count';
    const end = Date.now() - 60_000;
    const base = makeUsageRecord({
      sessionId,
      project,
      startTime: end - 5_000,
      timestamp: end,
      transcriptRebuild: true,
      models: tokensModel(777),
    });
    const withIds: UsageSummaryRecord = {
      ...base,
      requestExecutionIds: ['request-Y'],
      successfulRequestExecutionIds: ['request-Y'],
    };
    const noIds: UsageSummaryRecord = { ...base };
    const earlierNoIds = {
      ...base,
      startTime: base.startTime - 1,
      durationMs: base.durationMs + 1,
    };
    const mismatchedIds: UsageSummaryRecord = {
      ...base,
      requestExecutionIds: ['request-Y'],
      successfulRequestExecutionIds: ['request-other'],
    };
    const legacyRequestIdsOnly: UsageSummaryRecord = {
      ...base,
      requestExecutionIds: ['request-Y'],
    };

    const timestamp = new Date(end).toISOString();
    const local = new Date(end);
    const localDate = `${local.getFullYear()}-${String(local.getMonth() + 1).padStart(2, '0')}-${String(local.getDate()).padStart(2, '0')}`;
    const usageDir = path.join(tmpHome, 'usage');
    fs.mkdirSync(usageDir, { recursive: true });
    fs.writeFileSync(
      path.join(usageDir, `token-usage-${localDate.slice(0, 7)}.jsonl`),
      `${JSON.stringify({
        schemaVersion: 1,
        id: 'row-y',
        executionId: 'request-Y',
        timestamp,
        localDate,
        localMonth: localDate.slice(0, 7),
        sessionId,
        model: 'qwen-max',
        authType: 'openai',
        source: 'main',
        inputTokens: 388,
        outputTokens: 389,
        cachedTokens: 0,
        thoughtsTokens: 0,
        totalTokens: 777,
        apiDurationMs: 10,
      })}\n`,
      'utf8',
    );

    expect(dedupBySessionId([mismatchedIds, noIds])).toEqual([noIds]);
    expect(dedupBySessionId([noIds, mismatchedIds])).toEqual([noIds]);
    // Without successful response IDs the legacy shape has no execution
    // identity, so an earlier/equal ID-less copy wins the tie.
    expect(dedupBySessionId([noIds, legacyRequestIdsOnly])).toEqual([noIds]);
    expect(dedupBySessionId([legacyRequestIdsOnly, noIds])).toEqual([noIds]);
    expect(dedupBySessionId([earlierNoIds, legacyRequestIdsOnly])).toEqual([
      earlierNoIds,
    ]);
    expect(dedupBySessionId([legacyRequestIdsOnly, earlierNoIds])).toEqual([
      earlierNoIds,
    ]);
    for (const pair of [
      [noIds, withIds],
      [withIds, noIds],
      [earlierNoIds, withIds],
      [withIds, earlierNoIds],
    ]) {
      expect(dedupBySessionId(pair)).toEqual([withIds]);
      fs.writeFileSync(
        usagePath,
        `${pair.map((r) => JSON.stringify(r)).join('\n')}\n`,
        'utf8',
      );
      _resetReplayCacheForTest();
      const loaded = await loadUsageHistory();
      expect(loaded).toHaveLength(1);
      expect(loaded[0]?.requestExecutionIds).toEqual(['request-Y']);
      expect(loaded[0]?.successfulRequestExecutionIds).toEqual(['request-Y']);
      const sources = await loadUsageDashboardSources([tmpHome]);
      expect(
        sources.ledgerDaily.get(localDate)?.get('qwen-max')?.totalTokens,
      ).toBe(777);
      const dashboard = buildUsageDashboard(
        sources.records,
        { range: 'all' },
        sources.ledgerDaily,
        sources.runtimeScopes,
      );
      expect(dashboard.summary.totalTokens).toBe(777);
    }
  });

  it('keeps an independent response when the fuller tied rebuild lacks a run edit', () => {
    const run = makeUsageRecord({
      runScoped: true,
      startTime: 0,
      timestamp: 4_000,
      models: tokensModel(5_000),
      requestExecutionIds: ['X'],
      tools: {
        totalCalls: 1,
        totalSuccess: 1,
        totalFail: 0,
        byName: { edit: { count: 1, success: 1, fail: 0 } },
      },
      files: { linesAdded: 9, linesRemoved: 4 },
    });
    const short = makeUsageRecord({
      transcriptRebuild: true,
      startTime: 5_000,
      timestamp: 10_000,
      models: tokensModel(777),
      requestExecutionIds: ['Y'],
    });
    const full = makeUsageRecord({
      transcriptRebuild: true,
      startTime: 0,
      timestamp: 10_000,
      models: tokensModel(5_777, 2),
      requestExecutionIds: ['X', 'Y'],
    });

    expect(dedupBySessionId([short, full, run])).toEqual([short, run]);
    expect(dedupBySessionId([run, full, short])).toEqual([short, run]);
    // Earlier-ending snapshots are intentionally outside the equal-end
    // fallback: only tied snapshots may replace an incompatible preferred
    // rebuild, so this pre-existing under-count is preserved.
    const older = { ...short, timestamp: 9_999, durationMs: 4_999 };
    expect(dedupBySessionId([older, full, run])).toEqual([run]);
  });

  it('re-selects the best matching equal-timestamp rebuild after a preferred conflict', () => {
    const sessionId = 'sess-three-ties';
    const project = '/salvage/three-ties';
    const end = 10_000;
    const run = makeUsageRecord({
      sessionId,
      project,
      runScoped: true,
      startTime: 0,
      timestamp: 4_000,
      models: tokensModel(5_000),
      requestExecutionIds: ['X'],
      tools: {
        totalCalls: 1,
        totalSuccess: 1,
        totalFail: 0,
        byName: { edit: { count: 1, success: 1, fail: 0 } },
      },
      files: { linesAdded: 9, linesRemoved: 4 },
    });
    const preferred = makeUsageRecord({
      sessionId,
      project,
      transcriptRebuild: true,
      startTime: 0,
      timestamp: end,
      models: tokensModel(5_777, 2),
      requestExecutionIds: ['X', 'Y'],
    });
    const bestMatch = makeUsageRecord({
      sessionId,
      project,
      transcriptRebuild: true,
      startTime: 5_000,
      timestamp: end,
      models: tokensModel(777),
      requestExecutionIds: ['Y'],
      successfulRequestExecutionIds: ['Y'],
    });
    const weakerMatch = makeUsageRecord({
      sessionId,
      project,
      transcriptRebuild: true,
      startTime: 5_000,
      timestamp: end,
      models: tokensModel(777),
    });

    expect(dedupBySessionId([bestMatch, preferred, weakerMatch, run])).toEqual([
      bestMatch,
      run,
    ]);
    expect(dedupBySessionId([weakerMatch, preferred, bestMatch, run])).toEqual([
      bestMatch,
      run,
    ]);
  });

  it('keeps an earlier matched tied rebuild when a stronger candidate fails to match', () => {
    const sessionId = 'sess-tie-retain';
    const project = '/salvage/tie-retain';
    const end = 10_000;
    const tools = {
      totalCalls: 1,
      totalSuccess: 1,
      totalFail: 0,
      byName: { edit: { count: 1, success: 1, fail: 0 } },
    };
    const files = { linesAdded: 9, linesRemoved: 4 };
    const run = makeUsageRecord({
      sessionId,
      project,
      runScoped: true,
      startTime: 0,
      timestamp: 4_000,
      models: tokensModel(5_000),
      requestExecutionIds: ['X', 'Z'],
      tools: {
        totalCalls: 2,
        totalSuccess: 2,
        totalFail: 0,
        byName: {
          ...tools.byName,
          bash: { count: 1, success: 1, fail: 0 },
        },
      },
      files: { linesAdded: 99, linesRemoved: 4 },
    });
    const preferred = makeUsageRecord({
      sessionId,
      project,
      transcriptRebuild: true,
      startTime: 0,
      timestamp: end,
      models: tokensModel(5_777, 3),
      requestExecutionIds: ['X', 'Y', 'Z'],
      tools,
      files,
    });
    const matched = makeUsageRecord({
      sessionId,
      project,
      transcriptRebuild: true,
      startTime: 5_000,
      timestamp: end,
      models: tokensModel(777),
      requestExecutionIds: ['Y'],
      tools,
      files,
    });
    const strongerButUnmatched = makeUsageRecord({
      sessionId,
      project,
      transcriptRebuild: true,
      startTime: 5_000,
      timestamp: end,
      models: tokensModel(777),
      requestExecutionIds: ['X', 'Z'],
      successfulRequestExecutionIds: ['X', 'Z'],
      tools,
      files,
    });

    expect(
      dedupBySessionId([matched, strongerButUnmatched, preferred, run]),
    ).toEqual([matched, run]);
  });

  it('does not stream an oversized ledger twice when legacy prefetch misses', async () => {
    setUsageCoverageIndexLimitsForTesting({ maxWindows: 4 });
    const project = '/salvage/oversized-miss';
    const base = Date.parse('2026-07-01T00:00:00.000Z');
    const filler = Array.from({ length: 5 }, (_, i) =>
      JSON.stringify(
        makeUsageRecord({
          sessionId: 'sess-oversized-filler',
          project,
          startTime: base + i * 10_000,
          timestamp: base + i * 10_000 + 5_000,
          runScoped: true,
        }),
      ),
    );
    fs.writeFileSync(usagePath, `${filler.join('\n')}\n`, 'utf8');
    const transcriptPath = transcriptPathFor(
      tmpHome,
      project,
      'sess-oversized-miss',
    );
    writeTranscript(transcriptPath, {
      sessionId: 'sess-oversized-miss',
      cwd: project,
      tokens: 777,
      extraLines: [largeTranscriptLine('sess-oversized-miss', project)],
    });
    const originalOpen = fs.promises.open;
    let ledgerBytes = 0;
    vi.spyOn(fs.promises, 'open').mockImplementation(
      async (openPath, flags, mode) => {
        const handle = await originalOpen(openPath, flags, mode);
        if (path.resolve(String(openPath)) !== path.resolve(usagePath)) {
          return handle;
        }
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
                ledgerBytes += result.bytesRead;
                return result;
              };
            }
            const value = Reflect.get(target, prop, target);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });
      },
    );
    const ledgerSize = fs.statSync(usagePath).size;
    const prepared = await prepareUsageBeforeTranscriptDeletion(transcriptPath);
    expect(prepared).not.toBeNull();
    expect(getUsageCoverageIndexStatsForTesting().streamingFallbackScans).toBe(
      1,
    );
    expect(ledgerBytes).toBeLessThanOrEqual(2 * ledgerSize + 1024);
  });

  it('keeps the fuller equal-timestamp rebuild when an independent later run exists', async () => {
    const project = '/salvage/with-run-tie';
    const sessionId = 'sess-with-run-tie';
    const transcriptPath = transcriptPathFor(tmpHome, project, sessionId);

    writeTranscript(transcriptPath, {
      sessionId,
      cwd: project,
      startIso: '2026-07-01T00:00:05.000Z',
      events: [
        {
          tokens: 777,
          requestId: 'request-Y',
          timestamp: '2026-07-01T00:00:10.000Z',
        },
      ],
    });
    const shortPrepared =
      await prepareUsageBeforeTranscriptDeletion(transcriptPath);
    expect(shortPrepared).not.toBeNull();
    expect(commitUsageBeforeTranscriptDeletion(shortPrepared!)).toBe(true);

    writeTranscript(transcriptPath, {
      sessionId,
      cwd: project,
      startIso: '2026-07-01T00:00:00.000Z',
      events: [
        {
          tokens: 5_000,
          requestId: 'request-X',
          timestamp: '2026-07-01T00:00:03.000Z',
        },
        {
          tokens: 777,
          requestId: 'request-Y',
          timestamp: '2026-07-01T00:00:10.000Z',
        },
      ],
    });
    const fullPrepared =
      await prepareUsageBeforeTranscriptDeletion(transcriptPath);
    expect(fullPrepared).not.toBeNull();
    expect(commitUsageBeforeTranscriptDeletion(fullPrepared!)).toBe(true);

    persistSessionUsage({
      sessionId,
      project,
      startTime: new Date('2026-07-01T00:00:12.000Z'),
      endTime: new Date('2026-07-01T00:00:15.000Z'),
      metrics: minimalMetrics(111),
    });

    _resetReplayCacheForTest();
    const sumTokens = (records: UsageSummaryRecord[]) =>
      records
        .filter((r) => r.sessionId === sessionId && r.project === project)
        .reduce((sum, r) => sum + (r.models['qwen-max']?.totalTokens ?? 0), 0);
    expect(sumTokens(await loadUsageHistory())).toBe(5_888);
    expect(
      sumTokens(
        await loadUsageHistoryWithLive({ qwenHomeDir: tmpHome, sinceMs: 0 }),
      ),
    ).toBe(5_888);
    const sources = await loadUsageDashboardSources([tmpHome]);
    const dashboard = buildUsageDashboard(
      sources.records,
      { range: 'all' },
      sources.ledgerDaily,
      sources.runtimeScopes,
    );
    expect(dashboard.summary.totalTokens).toBe(5_888);
  });
});
