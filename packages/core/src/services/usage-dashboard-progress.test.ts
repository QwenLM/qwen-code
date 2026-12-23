/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createHistoryScanProgressTracker,
  createMultiRootScanProgressTracker,
  type UsageDashboardProgress,
} from './usage-dashboard-progress.js';
import type { UsageHistoryScanProgress } from './usageHistoryService.js';
import { loadUsageDashboardSources } from './usage-dashboard-service.js';
import {
  discoverAndSummarizeUsageWithRust,
  resetUsageScannerForTesting,
  setUsageScannerBinaryResolverForTesting,
  setUsageScannerSpawnForTesting,
  type RustUsageDiscoveryProgress,
} from './usage-scanner.js';

function makeTranscriptLines(sessionId: string, cwd: string): string {
  const ts = new Date().toISOString();
  const rows = [
    {
      sessionId,
      cwd,
      uuid: `${sessionId}-u1`,
      parentUuid: null,
      timestamp: ts,
      type: 'user',
      message: { role: 'user', content: 'hi' },
    },
    {
      sessionId,
      cwd,
      uuid: `${sessionId}-u2`,
      parentUuid: `${sessionId}-u1`,
      timestamp: ts,
      type: 'system',
      subtype: 'ui_telemetry',
      systemPayload: {
        uiEvent: {
          'event.name': 'qwen-code.api_response',
          'event.timestamp': ts,
          response_id: `${sessionId}-r1`,
          model: 'qwen3-coder-plus',
          duration_ms: 120,
          input_token_count: 120,
          output_token_count: 30,
          cached_content_token_count: 40,
          thoughts_token_count: 0,
          total_token_count: 150,
          prompt_id: `${sessionId}-p1`,
        },
      },
    },
    {
      sessionId,
      cwd,
      uuid: `${sessionId}-u3`,
      parentUuid: `${sessionId}-u2`,
      timestamp: ts,
      type: 'assistant',
      message: { role: 'assistant', content: 'ok' },
    },
  ];
  return `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`;
}

describe('createHistoryScanProgressTracker', () => {
  it('emits a zeroed discovering progress event when resetting after a native discovery fallback', () => {
    const events: UsageHistoryScanProgress[] = [];
    const tracker = createHistoryScanProgressTracker((p) => events.push(p));
    tracker.onNativeDiscovery({
      phase: 'scanning',
      scannedFiles: 12,
      totalFiles: 40,
      cachedFiles: 80,
      skippedFiles: 5,
    });
    tracker.resetAfterNativeFallback();
    expect(events.at(-1)).toEqual({
      phase: 'discovering',
      scannedFiles: 0,
    });
  });
});

describe('createMultiRootScanProgressTracker', () => {
  it('starts in discovering, transitions to scanning, withholds totalFiles until all roots know totals, and separates cached vs skipped', () => {
    const events: UsageDashboardProgress[] = [];
    const tracker = createMultiRootScanProgressTracker(2, (p) =>
      events.push(p),
    );

    expect(events[0]).toEqual({
      stage: 'discovering',
      scannedFiles: 0,
      completedRoots: 0,
      totalRoots: 2,
    });

    // Root 0 knows its total (10), root 1 is still discovering -> combined totalFiles withheld
    tracker.onRootProgress(0, {
      phase: 'scanning',
      scannedFiles: 3,
      totalFiles: 10,
      cachedFiles: 2,
      skippedFiles: 5,
    });
    expect(events.at(-1)).toEqual({
      stage: 'scanning',
      scannedFiles: 3,
      cachedFiles: 2,
      skippedFiles: 5,
      completedRoots: 0,
      totalRoots: 2,
    });

    // Root 1 now reports its total (5) -> combined totalFiles = 15
    tracker.onRootProgress(1, {
      phase: 'scanning',
      scannedFiles: 1,
      totalFiles: 5,
      cachedFiles: 4,
      skippedFiles: 7,
    });
    expect(events.at(-1)).toEqual({
      stage: 'scanning',
      scannedFiles: 4,
      totalFiles: 15,
      cachedFiles: 6,
      skippedFiles: 12,
      completedRoots: 0,
      totalRoots: 2,
    });

    // Monotonic clamping on regressive update
    tracker.onRootProgress(0, {
      phase: 'scanning',
      scannedFiles: 1,
      totalFiles: 10,
    });
    expect(events.at(-1)?.scannedFiles).toBe(4);

    tracker.onRootProgress(0, {
      phase: 'scanning',
      scannedFiles: 10,
      totalFiles: 10,
    });
    tracker.markRootDone(0);
    tracker.onRootProgress(1, {
      phase: 'scanning',
      scannedFiles: 5,
      totalFiles: 5,
    });
    tracker.markRootDone(1);
    expect(events.at(-1)).toMatchObject({
      stage: 'scanning',
      scannedFiles: 15,
      totalFiles: 15,
      cachedFiles: 6,
      skippedFiles: 12,
      completedRoots: 2,
      totalRoots: 2,
    });
  });
});

describe('Rust --projects-dir plan frame and loadUsageDashboardSources progress', () => {
  const tempDirs: string[] = [];
  let originalQwenHome: string | undefined;

  beforeEach(async () => {
    originalQwenHome = process.env['QWEN_HOME'];
    const isolatedHome = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-usage-progress-home-'),
    );
    tempDirs.push(isolatedHome);
    process.env['QWEN_HOME'] = isolatedHome;
  });

  afterEach(async () => {
    if (originalQwenHome === undefined) delete process.env['QWEN_HOME'];
    else process.env['QWEN_HOME'] = originalQwenHome;
    await Promise.all(
      tempDirs
        .splice(0)
        .map((dir) => fs.rm(dir, { recursive: true, force: true })),
    );
  });

  it('reports exact totalFiles from Rust plan frame and separates cachedFiles (unchanged) from skippedFiles (old)', async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-usage-plan-root-'),
    );
    tempDirs.push(root);
    const projectsDir = path.join(root, 'projects');
    const chatsDir = path.join(projectsDir, 'proj-a', 'chats');
    await fs.mkdir(chatsDir, { recursive: true });

    const cachedFile = path.join(chatsDir, 'cached.jsonl');
    const oldFile = path.join(chatsDir, 'old.jsonl');
    const fresh1 = path.join(chatsDir, 'fresh-1.jsonl');
    const fresh2 = path.join(chatsDir, 'fresh-2.jsonl');
    await fs.writeFile(cachedFile, makeTranscriptLines('cached', '/w'), 'utf8');
    await fs.writeFile(oldFile, makeTranscriptLines('old', '/w'), 'utf8');
    await fs.writeFile(fresh1, makeTranscriptLines('fresh-1', '/w'), 'utf8');
    await fs.writeFile(fresh2, makeTranscriptLines('fresh-2', '/w'), 'utf8');

    // Push old.jsonl mtime far into the past so sinceMs classifies it as `old`
    const oldTime = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
    await fs.utimes(oldFile, oldTime, oldTime);

    const st = await fs.stat(cachedFile, { bigint: true });
    const cachedFingerprints = new Map([
      [
        cachedFile,
        {
          size: Number(st.size),
          mtimeMs: Number(st.mtimeNs) / 1e6,
          mtimeSecs: Number(st.mtimeNs / 1_000_000_000n),
          mtimeNanos: Number(st.mtimeNs % 1_000_000_000n),
          dev: st.dev.toString(),
          ino: st.ino.toString(),
        },
      ],
    ]);

    const events: RustUsageDiscoveryProgress[] = [];
    const result = await discoverAndSummarizeUsageWithRust({
      projectsDir,
      sinceMs: Date.now() - 24 * 60 * 60 * 1000,
      cachedFingerprints,
      onProgress: (p) => events.push(p),
    });

    expect(result).not.toBeNull();
    // Plan frame arrives before file scans with exact toScan=2, cached=1, skipped=1
    const planEvent = events.find(
      (e) =>
        e.phase === 'scanning' && e.totalFiles === 2 && e.scannedFiles === 0,
    );
    expect(planEvent).toEqual({
      phase: 'scanning',
      scannedFiles: 0,
      totalFiles: 2,
      cachedFiles: 1,
      skippedFiles: 1,
    });
    expect(events.at(-1)).toEqual({
      phase: 'scanning',
      scannedFiles: 2,
      totalFiles: 2,
      cachedFiles: 1,
      skippedFiles: 1,
    });
  });

  it('emits history -> ledgers -> discovering -> scanning with exact totalFiles across >=32 project dirs (native Rust --projects-dir path) and reports cache hits on warm pass', async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-usage-large-root-'),
    );
    tempDirs.push(root);
    // 34 project directories crosses RUST_USAGE_DISCOVERY_DEFAULT_MIN_DIRS (32)
    for (let i = 0; i < 34; i++) {
      const chatsDir = path.join(root, 'projects', `proj-${i}`, 'chats');
      await fs.mkdir(chatsDir, { recursive: true });
      const id = `sess-${i}`;
      await fs.writeFile(
        path.join(chatsDir, `${id}.jsonl`),
        makeTranscriptLines(id, `/w/${i}`),
        'utf8',
      );
    }

    const coldEvents: UsageDashboardProgress[] = [];
    const cold = await loadUsageDashboardSources([root], {
      onProgress: (p) => coldEvents.push(p),
    });
    expect(cold.records.length).toBe(34);

    const stages = [...new Set(coldEvents.map((e) => e.stage))];
    expect(stages).toEqual(['history', 'ledgers', 'discovering', 'scanning']);

    const scanEvents = coldEvents.filter((e) => e.stage === 'scanning');
    expect(scanEvents.some((e) => e.totalFiles === 34)).toBe(true);
    let prev = -1;
    for (const ev of scanEvents) {
      expect(ev.scannedFiles ?? 0).toBeGreaterThanOrEqual(prev);
      prev = ev.scannedFiles ?? 0;
      if (ev.totalFiles !== undefined) {
        expect(ev.scannedFiles ?? 0).toBeLessThanOrEqual(ev.totalFiles);
      }
    }
    expect(scanEvents.at(-1)).toMatchObject({
      stage: 'scanning',
      scannedFiles: 34,
      totalFiles: 34,
      completedRoots: 2,
      totalRoots: 2,
    });

    // Warm pass hits cache for all 34 files
    const warmEvents: UsageDashboardProgress[] = [];
    await loadUsageDashboardSources([root], {
      onProgress: (p) => warmEvents.push(p),
    });
    const warmFinal = warmEvents.filter((e) => e.stage === 'scanning').at(-1);
    expect(warmFinal).toMatchObject({
      stage: 'scanning',
      scannedFiles: 0,
      totalFiles: 0,
      cachedFiles: 34,
      completedRoots: 2,
      totalRoots: 2,
    });
  });

  it('does not double-count a telemetry-sidecar transcript re-read by JS after native discovery', async () => {
    const previousMinDirs = process.env['QWEN_USAGE_DISCOVERY_MIN_DIRS'];
    process.env['QWEN_USAGE_DISCOVERY_MIN_DIRS'] = '1';
    try {
      const root = await fs.mkdtemp(
        path.join(os.tmpdir(), 'qwen-usage-sidecar-root-'),
      );
      tempDirs.push(root);
      const chatsA = path.join(root, 'projects', 'proj-a', 'chats');
      const chatsB = path.join(root, 'projects', 'proj-b', 'chats');
      await fs.mkdir(chatsA, { recursive: true });
      await fs.mkdir(chatsB, { recursive: true });
      await fs.writeFile(
        path.join(chatsA, 'sess-a.jsonl'),
        makeTranscriptLines('sess-a', '/w/a'),
        'utf8',
      );
      await fs.writeFile(
        path.join(chatsB, 'sess-b.jsonl'),
        makeTranscriptLines('sess-b', '/w/b'),
        'utf8',
      );
      const sidecarRows = makeTranscriptLines('sess-b', '/w/b')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as Record<string, unknown>)
        .filter((row) => row['subtype'] === 'ui_telemetry');
      await fs.writeFile(
        path.join(chatsB, 'sess-b.telemetry.json'),
        `${sidecarRows.map((row) => JSON.stringify(row)).join('\n')}\n`,
        'utf8',
      );

      const events: UsageDashboardProgress[] = [];
      const sources = await loadUsageDashboardSources([root], {
        onProgress: (p) => events.push(p),
      });
      expect(sources.records).toHaveLength(2);

      const scanEvents = events.filter((e) => e.stage === 'scanning');
      expect(scanEvents.length).toBeGreaterThan(0);
      expect(scanEvents.every((e) => (e.totalFiles ?? 0) <= 2)).toBe(true);
      expect(scanEvents.at(-1)).toMatchObject({
        stage: 'scanning',
        scannedFiles: 2,
        totalFiles: 2,
        completedRoots: 2,
        totalRoots: 2,
      });
    } finally {
      if (previousMinDirs === undefined) {
        delete process.env['QWEN_USAGE_DISCOVERY_MIN_DIRS'];
      } else {
        process.env['QWEN_USAGE_DISCOVERY_MIN_DIRS'] = previousMinDirs;
      }
    }
  });
});

describe('Rust discovery plan-frame resilience', () => {
  afterEach(() => {
    setUsageScannerSpawnForTesting(undefined);
    setUsageScannerBinaryResolverForTesting(undefined);
    resetUsageScannerForTesting();
  });

  it.each([
    ['missing toScan', '{"type":"plan","discovered":1}\n'],
    ['toScan over discovered', '{"type":"plan","discovered":1,"toScan":5}\n'],
  ])(
    'ignores a malformed plan frame (%s) and keeps native discovery results instead of failing the protocol',
    async (_label, planFrame) => {
      const root = await fs.mkdtemp(
        path.join(os.tmpdir(), 'qwen-plan-malformed-'),
      );
      try {
        const projectsDir = path.join(root, 'projects');
        const chatsDir = path.join(projectsDir, 'proj-a', 'chats');
        await fs.mkdir(chatsDir, { recursive: true });
        const filePath = path.join(chatsDir, 's1.jsonl');
        await fs.writeFile(filePath, makeTranscriptLines('s1', '/w'), 'utf8');
        const st = await fs.stat(filePath);

        setUsageScannerBinaryResolverForTesting(
          () => '/fake/qwen-session-scan',
        );
        const fakeSpawn = vi.fn(() => {
          const emitter = new EventEmitter() as ChildProcess &
            EventEmitter & {
              stdin: PassThrough;
              stdout: PassThrough;
              stderr: PassThrough;
              kill: ReturnType<typeof vi.fn>;
            };
          emitter.stdin = new PassThrough();
          emitter.stdout = new PassThrough();
          emitter.stderr = new PassThrough();
          emitter.kill = vi.fn();
          queueMicrotask(() => {
            emitter.stdout.write(
              '{"version":1,"type":"header","op":"summarize-usage"}\n',
            );
            emitter.stdout.write(planFrame);
            emitter.stdout.write(
              `${JSON.stringify({
                type: 'disc',
                idx: 0,
                st: 'unchanged',
                path: filePath,
                reg: true,
                size: st.size,
                mtimeMs: st.mtimeMs,
                ms: 0,
                mn: 0,
              })}\n`,
            );
            emitter.stdout.write('{"type":"done","discovered":1}\n');
            emitter.stdout.end();
            setImmediate(() => emitter.emit('close', 0, null));
          });
          return emitter;
        });
        setUsageScannerSpawnForTesting(
          fakeSpawn as unknown as typeof import('node:child_process').spawn,
        );

        const events: RustUsageDiscoveryProgress[] = [];
        const result = await discoverAndSummarizeUsageWithRust({
          projectsDir,
          onProgress: (p) => events.push(p),
        });

        expect(result).not.toBeNull();
        expect(result?.entries).toHaveLength(1);
        expect(result?.entries[0]?.kind).toBe('unchanged');
        expect(events.length).toBeGreaterThan(0);
        expect(events.every((e) => e.totalFiles === undefined)).toBe(true);
      } finally {
        await fs.rm(root, { recursive: true, force: true });
      }
    },
  );
});
