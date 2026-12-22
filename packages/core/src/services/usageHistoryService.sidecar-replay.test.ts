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

  it('does not cache a sidecar-bearing replay entry when an existing sidecar mutates during async summarization', async () => {
    const sessionId = 'js-async-sidecar-mutates';
    const filePath = plantSession(sessionId);
    writeSidecar(filePath, sessionId);

    const warm = await loadUsageHistoryWithLive({ sinceMs: 0 });
    expect(totalTokensOf(aggregateUsage(warm, 'all'))).toBe(610);

    // Force a transcript-stamp miss so the next pass re-summarizes.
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

    let mutatedSidecar = false;
    const origOpen = fs.promises.open.bind(fs.promises);
    vi.spyOn(fs.promises, 'open').mockImplementation(((
      p: fs.PathLike,
      ...rest: unknown[]
    ) => {
      if (!mutatedSidecar && String(p) === filePath) {
        mutatedSidecar = true;
        fs.appendFileSync(
          sessionTelemetrySidecarPathForTranscript(filePath),
          sidecarLine(sessionId, 300, 'sidecar-r2', 6),
        );
      }
      return (origOpen as (...args: unknown[]) => unknown)(p, ...rest);
    }) as typeof fs.promises.open);

    const mutated = await loadUsageHistoryWithLive({ sinceMs: 0 });
    expect(mutatedSidecar).toBe(true);
    expect(totalTokensOf(aggregateUsage(mutated, 'all'))).toBe(910);

    // Pre/post sidecar stamps disagreed, so the pass must fail closed and not
    // populate the replay cache: the next load re-reads and caches only once stable.
    vi.restoreAllMocks();
    const reReadSpy = vi.spyOn(fs.promises, 'open');
    const afterMutation = await loadUsageHistoryWithLive({ sinceMs: 0 });
    expect(totalTokensOf(aggregateUsage(afterMutation, 'all'))).toBe(910);
    expect(
      reReadSpy.mock.calls.filter(([p]) => String(p) === filePath).length,
    ).toBeGreaterThan(0);

    reReadSpy.mockClear();
    const cachedAgain = await loadUsageHistoryWithLive({ sinceMs: 0 });
    expect(totalTokensOf(aggregateUsage(cachedAgain, 'all'))).toBe(910);
    expect(
      reReadSpy.mock.calls.filter(([p]) => String(p) === filePath),
    ).toHaveLength(0);
  });

  it('revalidates queued cached sidecar stamps after an earlier worker mutates another sidecar', async () => {
    const sessionIds = Array.from(
      { length: 9 },
      (_, i) => `queued-sidecar-${i}`,
    );
    const filePaths = sessionIds.map((id) => {
      const filePath = plantSession(id);
      writeSidecar(filePath, id);
      return filePath;
    });
    const chatsDir = path.dirname(filePaths[0]!);
    const orderedNames = fs
      .readdirSync(chatsDir)
      .filter((name) => name.endsWith('.jsonl'));
    const cachedFilePath = path.join(
      chatsDir,
      orderedNames[orderedNames.length - 1]!,
    );
    const cachedSessionId = path.basename(cachedFilePath, '.jsonl');
    const invalidFiles = new Set(
      filePaths.filter((filePath) => filePath !== cachedFilePath),
    );
    expect(invalidFiles.size).toBe(8);

    const warm = await loadUsageHistoryWithLive({ sinceMs: 0 });
    expect(totalTokensOf(aggregateUsage(warm, 'all'))).toBe(9 * 610);

    // Invalidate all eight workers' transcripts while keeping the ninth
    // transcript cached, so the ninth candidate waits in the worker queue.
    for (const filePath of invalidFiles) {
      fs.appendFileSync(
        filePath,
        JSON.stringify({
          sessionId: path.basename(filePath, '.jsonl'),
          cwd: '/repro/project',
          uuid: 'u4',
          parentUuid: 'u3',
          timestamp: '2026-06-11T00:03:00.000Z',
          type: 'user',
          message: { role: 'user', content: 'follow-up' },
        }) + '\n',
      );
    }

    let mutatedSidecar = false;
    const origOpen = fs.promises.open.bind(fs.promises);
    vi.spyOn(fs.promises, 'open').mockImplementation(((
      p: fs.PathLike,
      ...rest: unknown[]
    ) => {
      if (!mutatedSidecar && invalidFiles.has(String(p))) {
        mutatedSidecar = true;
        fs.appendFileSync(
          sessionTelemetrySidecarPathForTranscript(cachedFilePath),
          sidecarLine(cachedSessionId, 300, 'sidecar-r2', 6),
        );
      }
      return (origOpen as (...args: unknown[]) => unknown)(p, ...rest);
    }) as typeof fs.promises.open);

    const loaded = await loadUsageHistoryWithLive({ sinceMs: 0 });
    expect(mutatedSidecar).toBe(true);
    expect(totalTokensOf(aggregateUsage(loaded, 'all'))).toBe(9 * 610 + 300);
  });

  it('revalidates a cold queued Rust result when a sidecar appears before adoption', async () => {
    const sessionIds = Array.from(
      { length: 9 },
      (_, i) => `cold-rust-sidecar-${i}`,
    );
    const filePaths = sessionIds.map((id) => plantSession(id));
    const chatsDir = path.dirname(filePaths[0]!);
    const orderedNames = fs
      .readdirSync(chatsDir)
      .filter((name) => name.endsWith('.jsonl'));
    const targetFilePath = path.join(
      chatsDir,
      orderedNames[orderedNames.length - 1]!,
    );
    const targetSessionId = path.basename(targetFilePath, '.jsonl');
    expect(orderedNames).toHaveLength(9);

    const sidecarTranscripts = new Set<string>();
    for (const id of sessionIds) {
      const filePath = path.join(chatsDir, `${id}.jsonl`);
      if (filePath === targetFilePath) continue;
      writeSidecar(filePath, id);
      sidecarTranscripts.add(filePath);
    }

    vi.spyOn(
      usageScanner,
      'summarizeUsageTranscriptsWithRust',
    ).mockImplementation(async (candidates) => {
      expect(candidates.some((c) => c.filePath === targetFilePath)).toBe(true);
      return new Map([[targetFilePath, { status: 'empty' as const }]]);
    });

    let injectedSidecar = false;
    const origOpen = fs.promises.open.bind(fs.promises);
    vi.spyOn(fs.promises, 'open').mockImplementation(((
      p: fs.PathLike,
      ...rest: unknown[]
    ) => {
      if (!injectedSidecar && sidecarTranscripts.has(String(p))) {
        injectedSidecar = true;
        writeSidecar(targetFilePath, targetSessionId);
      }
      return (origOpen as (...args: unknown[]) => unknown)(p, ...rest);
    }) as typeof fs.promises.open);

    const loaded = await loadUsageHistoryWithLive({ sinceMs: 0 });
    expect(injectedSidecar).toBe(true);
    expect(totalTokensOf(aggregateUsage(loaded, 'all'))).toBe(9 * 610);
  });

  it('never treats a directory at the sidecar path as a warm replay hit', async () => {
    const sessionId = 'sidecar-directory-replay';
    const filePath = plantSession(sessionId);
    fs.mkdirSync(sessionTelemetrySidecarPathForTranscript(filePath));

    const cold = await loadUsageHistoryWithLive({ sinceMs: 0 });
    expect(totalTokensOf(aggregateUsage(cold, 'all'))).toBe(110);

    const openSpy = vi.spyOn(fs.promises, 'open');
    const warm = await loadUsageHistoryWithLive({ sinceMs: 0 });
    expect(totalTokensOf(aggregateUsage(warm, 'all'))).toBe(110);
    expect(
      openSpy.mock.calls.filter(([p]) => String(p) === filePath),
    ).toHaveLength(1);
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
      // Directory-level sidecar indexing eliminates per-file sync lstat/exists
      // probes for non-sidecar transcripts altogether.
      expect(countProbes(coveredSidecar)).toBe(0);
      expect(countProbes(uncoveredSidecar)).toBe(0);
    } finally {
      lstatSpy.mockRestore();
      existsSpy.mockRestore();
    }
  });

  it('caches frozen sidecar-bearing transcripts in memory and on disk with zero re-reads until mutated or removed', async () => {
    const sessionId = 'frozen-sidecar-cached';
    const filePath = plantSession(sessionId);
    const sidecarPath = sessionTelemetrySidecarPathForTranscript(filePath);
    writeSidecar(filePath, sessionId);
    // Ensure disk cache threshold passes even for a single fixture.
    vi.stubEnv('QWEN_USAGE_DISCOVERY_MIN_DIRS', '9999');
    const qwenHome = process.env['QWEN_HOME']!;
    // Pre-seed empty v2 cache file so single-entry updates flush to disk.
    await writePersistedUsageSummaryCache(qwenHome, new Map(), { force: true });

    const cold = await loadUsageHistoryWithLive({ sinceMs: 0 });
    expect(totalTokensOf(aggregateUsage(cold, 'all'))).toBe(610);

    // Warm in-memory hit: neither transcript nor sidecar should be opened.
    const openSpy = vi.spyOn(fs.promises, 'open');
    const warm = await loadUsageHistoryWithLive({ sinceMs: 0 });
    expect(totalTokensOf(aggregateUsage(warm, 'all'))).toBe(610);
    expect(
      openSpy.mock.calls.filter(
        ([p]) => String(p) === filePath || String(p) === sidecarPath,
      ),
    ).toHaveLength(0);

    // Cold-restart hydration from usage-summary.v2.json: still 0 file opens.
    _resetReplayCacheForTest();
    openSpy.mockClear();
    const hydrated = await loadUsageHistoryWithLive({ sinceMs: 0 });
    expect(totalTokensOf(aggregateUsage(hydrated, 'all'))).toBe(610);
    expect(
      openSpy.mock.calls.filter(
        ([p]) => String(p) === filePath || String(p) === sidecarPath,
      ),
    ).toHaveLength(0);
    openSpy.mockRestore();

    // Appending to the sidecar invalidates the hydrated cache immediately.
    fs.appendFileSync(
      sidecarPath,
      sidecarLine(sessionId, 250, 'sidecar-r2', 6),
    );
    const appended = await loadUsageHistoryWithLive({ sinceMs: 0 });
    expect(totalTokensOf(aggregateUsage(appended, 'all'))).toBe(860);

    // Removing the sidecar invalidates again and returns main-transcript totals.
    fs.rmSync(sidecarPath);
    const removed = await loadUsageHistoryWithLive({ sinceMs: 0 });
    expect(totalTokensOf(aggregateUsage(removed, 'all'))).toBe(110);
  });

  it('defers sidecar-bearing sessions during native Rust discovery so Rust skips scanning them', async () => {
    const sessionId = 'native-deferred-sidecar';
    const filePath = plantSession(sessionId);
    writeSidecar(filePath, sessionId);

    // First load populates rootCache so pre-discovery sees this chatsDir.
    const first = await loadUsageHistoryWithLive({ sinceMs: 0 });
    expect(totalTokensOf(aggregateUsage(first, 'all'))).toBe(610);

    vi.spyOn(usageScanner, 'isNativeUsageDiscoveryEligible').mockReturnValue(
      true,
    );
    let capturedDeferred: ReadonlySet<string> | undefined;
    vi.spyOn(
      usageScanner,
      'discoverAndSummarizeUsageWithRust',
    ).mockImplementation(async (opts) => {
      capturedDeferred = opts.deferredSessions;
      return null;
    });

    const second = await loadUsageHistoryWithLive({ sinceMs: 0 });
    expect(totalTokensOf(aggregateUsage(second, 'all'))).toBe(610);
    expect(capturedDeferred?.has(sessionId)).toBe(true);
  });

  it('skips readdir on quiet chatsDirs when indexing sidecars and invalidates when a sidecar appears', async () => {
    const sessionId = 'quiet-dir-sidecar';
    const filePath = plantSession(sessionId);
    const chatsDir = path.dirname(filePath);
    const oldTime = new Date(Date.now() - 10_000);
    fs.utimesSync(chatsDir, oldTime, oldTime);

    const first = await loadUsageHistoryWithLive({ sinceMs: 0 });
    expect(totalTokensOf(aggregateUsage(first, 'all'))).toBe(110);

    const readdirSpy = vi.spyOn(fs.promises, 'readdir');
    vi.spyOn(usageScanner, 'isNativeUsageDiscoveryEligible').mockReturnValue(
      true,
    );
    vi.spyOn(
      usageScanner,
      'discoverAndSummarizeUsageWithRust',
    ).mockImplementation(async () => {
      const st = fs.statSync(filePath, { bigint: true });
      const secs = Number(st.mtimeNs / 1_000_000_000n);
      const nanos = Number(st.mtimeNs % 1_000_000_000n);
      return {
        dirErrors: [],
        entries: [
          {
            kind: 'unchanged',
            meta: {
              path: filePath,
              isRegularEntry: true,
              size: Number(st.size),
              mtimeMs: secs * 1000 + nanos / 1_000_000,
              mtimeSecs: secs,
              mtimeNanos: nanos,
              dev: String(st.dev),
              ino: String(st.ino),
              ctimeNs: String(st.ctimeNs),
            },
          },
        ],
      };
    });

    const warm = await loadUsageHistoryWithLive({ sinceMs: 0 });
    expect(totalTokensOf(aggregateUsage(warm, 'all'))).toBe(110);
    // Quiet chatsDir reused the directory-level sidecar index without readdir.
    expect(
      readdirSpy.mock.calls.filter(([p]) => String(p) === chatsDir),
    ).toHaveLength(0);

    // Writing a sidecar updates chatsDir mtime and immediately invalidates.
    writeSidecar(filePath, sessionId);
    const updated = await loadUsageHistoryWithLive({ sinceMs: 0 });
    expect(totalTokensOf(aggregateUsage(updated, 'all'))).toBe(610);
  });
});
