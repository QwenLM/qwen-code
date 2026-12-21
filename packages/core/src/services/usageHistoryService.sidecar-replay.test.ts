/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SessionService } from './sessionService.js';
import { sessionTelemetrySidecarPathForTranscript } from './session-telemetry-sidecar.js';
import * as usageScanner from './usage-scanner.js';
import {
  writePersistedUsageSummaryCache,
  type PersistedUsageSummaryCacheEntry,
} from './usage-summary-cache.js';
import {
  aggregateUsage,
  loadUsageHistoryWithLive,
  _resetReplayCacheForTest,
  type UsageSummaryRecord,
} from './usageHistoryService.js';

const modelUsage = (
  requests: number,
  inputTokens: number,
  outputTokens: number,
  totalTokens: number,
  thoughtsTokens = 0,
) => ({
  requests,
  inputTokens,
  outputTokens,
  cachedTokens: 0,
  thoughtsTokens,
  totalTokens,
});

const totalTokensOf = (report: ReturnType<typeof aggregateUsage>) =>
  Object.values(report.models).reduce((sum, m) => sum + m.totalTokens, 0);

function writeTranscript(
  project: string,
  sessionId: string,
  opts: {
    cwd: string;
    day: string;
    durationMs: number;
    tokens: number;
    fileStem?: string;
    responseId?: string;
    startMinute?: number;
    includeAssistant?: boolean;
  },
): string {
  const dir = path.join(
    process.env['QWEN_HOME']!,
    'projects',
    project,
    'chats',
  );
  fs.mkdirSync(dir, { recursive: true });
  const fileStem = opts.fileStem ?? sessionId;
  const responseId = opts.responseId ?? 'r1';
  const promptId = opts.responseId ? `p-${responseId}` : 'p1';
  const startMinute = opts.startMinute ?? 0;
  const includeAssistant = opts.includeAssistant ?? true;
  const at = (offset: number) =>
    `${opts.day}T00:${String(startMinute + offset).padStart(2, '0')}:00.000Z`;
  const base = { sessionId, cwd: opts.cwd };
  const records: unknown[] = [
    {
      ...base,
      uuid: 'u1',
      parentUuid: null,
      timestamp: at(0),
      type: 'user',
      message: { role: 'user', content: 'hi' },
    },
    {
      ...base,
      uuid: 'u2',
      parentUuid: 'u1',
      timestamp: at(1),
      type: 'system',
      subtype: 'ui_telemetry',
      systemPayload: {
        uiEvent: {
          'event.name': 'qwen-code.api_response',
          'event.timestamp': at(1),
          response_id: responseId,
          model: 'qwen-max',
          duration_ms: opts.durationMs,
          input_token_count: opts.tokens * 0.6,
          output_token_count: opts.tokens * 0.3,
          cached_content_token_count: 0,
          thoughts_token_count: opts.tokens * 0.1,
          total_token_count: opts.tokens,
          prompt_id: promptId,
        },
      },
    },
  ];
  if (includeAssistant) {
    records.push({
      ...base,
      uuid: 'u3',
      parentUuid: 'u2',
      timestamp: at(2),
      type: 'assistant',
      message: { role: 'assistant', content: 'ok' },
    });
  }
  const filePath = path.join(dir, `${fileStem}.jsonl`);
  fs.writeFileSync(
    filePath,
    records.map((r) => JSON.stringify(r)).join('\n') + '\n',
  );
  return filePath;
}

describe('loadUsageHistoryWithLive — telemetry sidecar replay invalidation', () => {
  let tmpHome: string;
  let originalQwenHome: string | undefined;

  beforeEach(() => {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-usage-sidecar-'));
    originalQwenHome = process.env['QWEN_HOME'];
    process.env['QWEN_HOME'] = path.join(tmpHome, '.qwen');
    fs.mkdirSync(process.env['QWEN_HOME'], { recursive: true });
    _resetReplayCacheForTest();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (originalQwenHome === undefined) delete process.env['QWEN_HOME'];
    else process.env['QWEN_HOME'] = originalQwenHome;
    fs.rmSync(tmpHome, { recursive: true, force: true });
  });

  const seedPersisted = (records: UsageSummaryRecord[]) => {
    fs.writeFileSync(
      path.join(process.env['QWEN_HOME']!, 'usage_record.jsonl'),
      records.map((r) => JSON.stringify(r)).join('\n') + '\n',
    );
  };

  const persistedRec = (sessionId: string, totalTokens: number) => ({
    version: 1 as const,
    sessionId,
    timestamp: Date.parse('2026-06-11T00:02:00.000Z'),
    startTime: Date.parse('2026-06-11T00:00:00.000Z'),
    project: '/repro/project',
    durationMs: 60000,
    totalLatencyMs: 1200,
    models: {
      'qwen-max': modelUsage(1, totalTokens, 0, totalTokens),
    },
    tools: { totalCalls: 0, totalSuccess: 0, totalFail: 0, byName: {} },
    files: { linesAdded: 0, linesRemoved: 0 },
  });

  const sidecarLine = (
    sessionId: string,
    tokens: number,
    responseId: string,
    minute: number,
    parentUuid = 'u3',
  ) => {
    const timestamp = `2026-06-11T00:${String(minute).padStart(2, '0')}:00.000Z`;
    return (
      JSON.stringify({
        sessionId,
        cwd: '/repro/project',
        uuid: `sidecar-${responseId}`,
        parentUuid,
        timestamp,
        type: 'system',
        subtype: 'ui_telemetry',
        systemPayload: {
          uiEvent: {
            'event.name': 'qwen-code.api_response',
            'event.timestamp': timestamp,
            response_id: responseId,
            model: 'qwen-max',
            duration_ms: 700,
            input_token_count: (tokens * 6) / 10,
            output_token_count: (tokens * 3) / 10,
            cached_content_token_count: 0,
            thoughts_token_count: tokens / 10,
            total_token_count: tokens,
            prompt_id: 'p2',
          },
        },
      }) + '\n'
    );
  };

  const writeSidecar = (
    filePath: string,
    sessionId: string,
    parentUuid = 'u3',
  ) => {
    fs.writeFileSync(
      sessionTelemetrySidecarPathForTranscript(filePath),
      sidecarLine(sessionId, 500, 'sidecar-r1', 5, parentUuid),
    );
  };

  const plantSession = (sessionId: string) => {
    const filePath = new SessionService('/repro/project', {
      runtimeBaseDir: process.env['QWEN_HOME']!,
    }).getSessionTranscriptPath(sessionId);
    writeTranscript(
      path.basename(path.dirname(path.dirname(filePath))),
      sessionId,
      {
        cwd: '/repro/project',
        day: '2026-06-11',
        durationMs: 1200,
        tokens: 110,
      },
    );
    return filePath;
  };

  const seedCoveredSession = (sessionId: string) => {
    const filePath = plantSession(sessionId);
    seedPersisted([persistedRec(sessionId, 110)]);
    return filePath;
  };

  it('does not keep the covered-session early-exit when a telemetry sidecar appears after the cached load', async () => {
    const sessionId = 'covered-sidecar-appears';
    const filePath = seedCoveredSession(sessionId);

    const first = await loadUsageHistoryWithLive({ sinceMs: 0 });
    expect(totalTokensOf(aggregateUsage(first, 'all'))).toBe(110);

    writeSidecar(filePath, sessionId);

    const second = await loadUsageHistoryWithLive({ sinceMs: 0 });
    expect(totalTokensOf(aggregateUsage(second, 'all'))).toBe(610);

    fs.appendFileSync(
      sessionTelemetrySidecarPathForTranscript(filePath),
      sidecarLine(sessionId, 250, 'sidecar-r2', 6),
    );

    const third = await loadUsageHistoryWithLive({ sinceMs: 0 });
    expect(totalTokensOf(aggregateUsage(third, 'all'))).toBe(860);
  });

  it('does not reuse a sidecar-derived summary after the telemetry sidecar is removed', async () => {
    const sessionId = 'covered-sidecar-removed';
    const filePath = seedCoveredSession(sessionId);
    writeSidecar(filePath, sessionId);

    const withSidecar = await loadUsageHistoryWithLive({ sinceMs: 0 });
    expect(totalTokensOf(aggregateUsage(withSidecar, 'all'))).toBe(610);

    fs.rmSync(sessionTelemetrySidecarPathForTranscript(filePath));

    const afterRemoval = await loadUsageHistoryWithLive({ sinceMs: 0 });
    expect(totalTokensOf(aggregateUsage(afterRemoval, 'all'))).toBe(110);
  });

  it('does not cache a non-covered session replay summary while its telemetry sidecar exists', async () => {
    const sessionId = 'uncovered-sidecar-removed';
    const filePath = plantSession(sessionId);
    writeSidecar(filePath, sessionId);

    const withSidecar = await loadUsageHistoryWithLive({ sinceMs: 0 });
    expect(totalTokensOf(aggregateUsage(withSidecar, 'all'))).toBe(610);

    fs.rmSync(sessionTelemetrySidecarPathForTranscript(filePath));

    const afterRemoval = await loadUsageHistoryWithLive({ sinceMs: 0 });
    expect(totalTokensOf(aggregateUsage(afterRemoval, 'all'))).toBe(110);
  });

  it('does not cache a hydrated replay summary when a telemetry sidecar appears during hydration', async () => {
    const sharedSessionId = 'hydrated-shared';
    const project = '/repro/project';
    const qwenHome = process.env['QWEN_HOME']!;
    const expectedPathA = new SessionService(project, {
      runtimeBaseDir: qwenHome,
    }).getSessionTranscriptPath('hydrated-file-a');
    const projectKeyDir = path.basename(
      path.dirname(path.dirname(expectedPathA)),
    );

    const fileA = writeTranscript(projectKeyDir, sharedSessionId, {
      cwd: project,
      day: '2026-06-11',
      durationMs: 1200,
      tokens: 110,
      fileStem: 'hydrated-file-a',
      responseId: 'r-a',
      startMinute: 0,
      includeAssistant: false,
    });
    writeTranscript(projectKeyDir, sharedSessionId, {
      cwd: project,
      day: '2026-06-11',
      durationMs: 1200,
      tokens: 110,
      fileStem: 'hydrated-file-b',
      responseId: 'r-b',
      startMinute: 2,
      includeAssistant: false,
    });

    const stA = fs.statSync(fileA, { bigint: true });
    const cachedEntry: PersistedUsageSummaryCacheEntry = {
      size: Number(stA.size),
      mtimeMs: Number(stA.mtimeNs) / 1_000_000,
      ctime: String(stA.ctimeNs),
      nativeMtimeSecs: Number(stA.mtimeNs / 1_000_000_000n),
      nativeMtimeNanos: Number(stA.mtimeNs % 1_000_000_000n),
      dev: String(stA.dev),
      ino: String(stA.ino),
      executionIdsOmitted: true,
      projectKey: `${sharedSessionId}\0${project}`,
      lastAccessedAt: Date.now(),
      summarized: {
        sessionId: sharedSessionId,
        projectKey: `${sharedSessionId}\0${project}`,
        record: {
          ...persistedRec(sharedSessionId, 110),
          transcriptRebuild: true,
        },
      },
    };
    expect(
      await writePersistedUsageSummaryCache(
        qwenHome,
        new Map([[fileA, cachedEntry]]),
        { force: true },
      ),
    ).toBe(true);
    _resetReplayCacheForTest();

    // Simulate a live sidecar appearing right as the hydration pass re-reads fileA.
    let injectedSidecar = false;
    const origOpen = fs.promises.open.bind(fs.promises);
    vi.spyOn(fs.promises, 'open').mockImplementation(((
      p: fs.PathLike,
      ...rest: unknown[]
    ) => {
      if (!injectedSidecar && String(p) === fileA) {
        injectedSidecar = true;
        writeSidecar(fileA, sharedSessionId, 'u2');
      }
      return (origOpen as (...args: unknown[]) => unknown)(p, ...rest);
    }) as typeof fs.promises.open);

    const hydrated = await loadUsageHistoryWithLive({
      sinceMs: 0,
      omitUnneededExecutionIds: true,
    });
    expect(injectedSidecar).toBe(true);
    expect(totalTokensOf(aggregateUsage(hydrated, 'all'))).toBe(610);

    vi.restoreAllMocks();
    fs.rmSync(sessionTelemetrySidecarPathForTranscript(fileA));

    const afterRemoval = await loadUsageHistoryWithLive({
      sinceMs: 0,
      omitUnneededExecutionIds: true,
    });
    expect(totalTokensOf(aggregateUsage(afterRemoval, 'all'))).toBe(110);
  });

  it('does not cache a JS-summarized replay entry when a telemetry sidecar appears during async summarization', async () => {
    const sessionId = 'js-async-sidecar';
    const filePath = plantSession(sessionId);

    const warm = await loadUsageHistoryWithLive({ sinceMs: 0 });
    expect(totalTokensOf(aggregateUsage(warm, 'all'))).toBe(110);

    // Append a non-usage user record so the cached entry misses on stamp after
    // isReplayCacheHit has probed the sidecar as absent.
    fs.appendFileSync(
      filePath,
      JSON.stringify({
        sessionId,
        cwd: '/repro/project',
        uuid: 'u4',
        parentUuid: 'u3',
        timestamp: '2026-06-11T00:03:00.000Z',
        type: 'user',
        message: { role: 'user', content: 'follow-up' },
      }) + '\n',
    );

    vi.spyOn(
      usageScanner,
      'summarizeUsageTranscriptsWithRust',
    ).mockResolvedValue(null);

    let injectedSidecar = false;
    const origOpen = fs.promises.open.bind(fs.promises);
    vi.spyOn(fs.promises, 'open').mockImplementation(((
      p: fs.PathLike,
      ...rest: unknown[]
    ) => {
      if (!injectedSidecar && String(p) === filePath) {
        injectedSidecar = true;
        writeSidecar(filePath, sessionId, 'u4');
      }
      return (origOpen as (...args: unknown[]) => unknown)(p, ...rest);
    }) as typeof fs.promises.open);

    const withSidecar = await loadUsageHistoryWithLive({ sinceMs: 0 });
    expect(injectedSidecar).toBe(true);
    expect(totalTokensOf(aggregateUsage(withSidecar, 'all'))).toBe(610);

    vi.restoreAllMocks();
    fs.rmSync(sessionTelemetrySidecarPathForTranscript(filePath));

    const afterRemoval = await loadUsageHistoryWithLive({ sinceMs: 0 });
    expect(totalTokensOf(aggregateUsage(afterRemoval, 'all'))).toBe(110);
  });

  it('re-probes sidecars created during awaited native discovery for covered early-exit and trailing-window checks', async () => {
    const coveredId = 'native-await-covered';
    const trailingId = 'native-await-trailing';
    const coveredFile = seedCoveredSession(coveredId);
    const trailingFile = plantSession(trailingId);
    const oldTime = new Date(Date.now() - 120_000);
    fs.utimesSync(trailingFile, oldTime, oldTime);

    const warm = await loadUsageHistoryWithLive({ sinceMs: 0 });
    expect(totalTokensOf(aggregateUsage(warm, 'all'))).toBe(220);

    vi.spyOn(usageScanner, 'isNativeUsageDiscoveryEligible').mockReturnValue(
      true,
    );
    let injectedSidecars = false;
    vi.spyOn(
      usageScanner,
      'discoverAndSummarizeUsageWithRust',
    ).mockImplementation(async () => {
      injectedSidecars = true;
      writeSidecar(coveredFile, coveredId);
      writeSidecar(trailingFile, trailingId);
      return null;
    });

    const sinceMs = Date.now() - 60_000;
    const loaded = await loadUsageHistoryWithLive({ sinceMs });
    expect(injectedSidecars).toBe(true);
    expect(totalTokensOf(aggregateUsage(loaded, 'all'))).toBe(1220);

    vi.restoreAllMocks();
    fs.rmSync(sessionTelemetrySidecarPathForTranscript(coveredFile));
    fs.rmSync(sessionTelemetrySidecarPathForTranscript(trailingFile));

    const afterRemoval = await loadUsageHistoryWithLive({ sinceMs: 0 });
    expect(totalTokensOf(aggregateUsage(afterRemoval, 'all'))).toBe(220);
  });

  it('re-probes sidecars created during awaited Rust batch summarization for cached and scanned transcripts', async () => {
    const cachedId = 'rust-await-cached';
    const scannedId = 'rust-await-scanned';
    const cachedFile = plantSession(cachedId);

    const warm = await loadUsageHistoryWithLive({ sinceMs: 0 });
    expect(totalTokensOf(aggregateUsage(warm, 'all'))).toBe(110);

    const scannedFile = plantSession(scannedId);
    let injectedSidecars = false;
    vi.spyOn(
      usageScanner,
      'summarizeUsageTranscriptsWithRust',
    ).mockImplementation(async (candidates) => {
      expect(candidates.some((c) => c.filePath === scannedFile)).toBe(true);
      injectedSidecars = true;
      writeSidecar(cachedFile, cachedId);
      writeSidecar(scannedFile, scannedId);
      return new Map([[scannedFile, { status: 'empty' as const }]]);
    });

    const loaded = await loadUsageHistoryWithLive({ sinceMs: 0 });
    expect(injectedSidecars).toBe(true);
    expect(totalTokensOf(aggregateUsage(loaded, 'all'))).toBe(1220);

    vi.restoreAllMocks();
    fs.rmSync(sessionTelemetrySidecarPathForTranscript(cachedFile));
    fs.rmSync(sessionTelemetrySidecarPathForTranscript(scannedFile));

    const afterRemoval = await loadUsageHistoryWithLive({ sinceMs: 0 });
    expect(totalTokensOf(aggregateUsage(afterRemoval, 'all'))).toBe(220);
  });

  it('probes each non-sidecar transcript sidecar path at most once per warm pass', async () => {
    const coveredPath = seedCoveredSession('warm-covered-memoized');
    const uncoveredPath = plantSession('warm-uncovered-memoized');
    const coveredSidecar =
      sessionTelemetrySidecarPathForTranscript(coveredPath);
    const uncoveredSidecar =
      sessionTelemetrySidecarPathForTranscript(uncoveredPath);

    await loadUsageHistoryWithLive({ sinceMs: 0 });

    const lstatSpy = vi.spyOn(fs, 'lstatSync');
    const existsSpy = vi.spyOn(fs, 'existsSync');
    try {
      const warm = await loadUsageHistoryWithLive({ sinceMs: 0 });
      expect(totalTokensOf(aggregateUsage(warm, 'all'))).toBe(220);

      const countProbes = (target: string) =>
        lstatSpy.mock.calls.filter(([p]) => String(p) === target).length +
        existsSpy.mock.calls.filter(([p]) => String(p) === target).length;
      expect(countProbes(coveredSidecar)).toBe(1);
      expect(countProbes(uncoveredSidecar)).toBe(1);
    } finally {
      lstatSpy.mockRestore();
      existsSpy.mockRestore();
    }
  });
});
