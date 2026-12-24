/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fsSync from 'node:fs';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import * as crypto from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  fingerprintCatalogDirWithRust,
  forEachPrunedTranscriptLine,
  resetSessionScannerCacheForTesting,
  resolveSessionScanner,
  RustTranscriptLineTooLargeError,
  scanCatalogWithRust,
  verifyTranscriptPrefixWithRust,
} from './session-scanner.js';
import {
  acquireSessionScannerWorkerMode,
  getSessionScannerWorkerStatsForTesting,
  resetSessionScannerWorkersForTesting,
  setSessionScannerWorkerConfigForTesting,
  type SessionScannerWorkerStats,
} from './session-scanner-worker.js';
import { tryOpenWorkerBackedChild } from './session-scanner-worker-ops.js';
import {
  resetSessionTranscriptIndexCacheForTest,
  SessionTranscriptReader,
} from './session-transcript-reader.js';
import {
  setNativeTranscriptSelectModeHookForTest,
  type NativeTranscriptSelectModeEvent,
} from './session-transcript-native-select.js';
import {
  discoverAndSummarizeUsageWithRust,
  resetUsageScannerForTesting,
  summarizeUsageTranscriptsWithRust,
} from './usage-scanner.js';
import {
  resetSessionSearchScannerForTesting,
  searchSessionsWithRust,
} from './session-search-scanner.js';

const binary = resolveSessionScanner();

function getWorkerStats(
  binaryPath: string,
): SessionScannerWorkerStats | undefined {
  const stats = getSessionScannerWorkerStatsForTesting(binaryPath);
  return Array.isArray(stats)
    ? undefined
    : (stats as SessionScannerWorkerStats | undefined);
}

describe.skipIf(!binary)(
  'session-scanner persistent worker extended ops & bounded thread pool',
  () => {
    let tmpRoot: string;
    let releaseWorkerMode: (() => void) | undefined;

    beforeEach(async () => {
      await resetSessionScannerWorkersForTesting();
      resetSessionScannerCacheForTesting();
      resetUsageScannerForTesting();
      resetSessionSearchScannerForTesting();
      resetSessionTranscriptIndexCacheForTest();
      tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-worker-ops-'));
    });

    afterEach(async () => {
      setNativeTranscriptSelectModeHookForTest(undefined);
      releaseWorkerMode?.();
      releaseWorkerMode = undefined;
      vi.unstubAllEnvs();
      await resetSessionScannerWorkersForTesting();
      resetSessionScannerCacheForTesting();
      resetUsageScannerForTesting();
      resetSessionSearchScannerForTesting();
      resetSessionTranscriptIndexCacheForTest();
      await fs.rm(tmpRoot, { recursive: true, force: true });
    });

    it('routes all 7 new high-frequency ops through a single persistent worker with exact one-shot parity', async () => {
      const sid1 = '44444444-4444-4444-8444-444444444401';
      const sid2 = '44444444-4444-4444-8444-444444444402';
      const workspaceDir = path.join(tmpRoot, 'ws');
      const runtimeDir = path.join(tmpRoot, 'runtime');
      const cacheDir = path.join(tmpRoot, 'text-cache');
      await fs.mkdir(workspaceDir, { recursive: true });
      await fs.mkdir(runtimeDir, { recursive: true });
      await fs.mkdir(cacheDir, { recursive: true });

      const reader = new SessionTranscriptReader(
        workspaceDir,
        undefined,
        runtimeDir,
        { allowPersistedIndexCache: false },
      );
      const file1 = reader.getSessionFilePath(sid1);
      const file2 = reader.getSessionFilePath(sid2);
      const chatsDir = path.dirname(file1);
      const projectsDir = path.dirname(path.dirname(chatsDir));
      await fs.mkdir(chatsDir, { recursive: true });

      const makeTranscript = (sid: string, token: string) =>
        [
          JSON.stringify({
            uuid: 'u1',
            parentUuid: null,
            sessionId: sid,
            cwd: workspaceDir,
            version: '0.30.0',
            timestamp: '2026-12-14T00:00:00.000Z',
            type: 'user',
            message: {
              role: 'user',
              parts: [{ text: `needle-${token} hello world` }],
            },
          }),
          JSON.stringify({
            uuid: 'a1',
            parentUuid: 'u1',
            sessionId: sid,
            cwd: workspaceDir,
            version: '0.30.0',
            timestamp: '2026-12-14T00:00:01.000Z',
            type: 'assistant',
            message: {
              role: 'model',
              parts: [{ text: `response-${token} needle-shared` }],
            },
          }),
          JSON.stringify({
            uuid: 't1',
            parentUuid: 'a1',
            sessionId: sid,
            cwd: workspaceDir,
            version: '0.30.0',
            timestamp: '2026-12-14T00:00:02.000Z',
            type: 'system',
            subtype: 'ui_telemetry',
            systemPayload: {
              uiEvent: {
                'event.name': 'qwen-code.api_response',
                model: 'qwen3',
                input_token_count: 15,
                output_token_count: 10,
                cached_content_token_count: 0,
                thoughts_token_count: 0,
                total_token_count: 25,
                duration_ms: 42,
              },
            },
          }),
        ].join('\n') + '\n';

      await fs.writeFile(file1, makeTranscript(sid1, 'one'), 'utf8');
      await fs.writeFile(file2, makeTranscript(sid2, 'two'), 'utf8');
      const stat1 = await fs.stat(file1);
      const stat2 = await fs.stat(file2);

      vi.stubEnv('QWEN_TRANSCRIPT_SELECT_MIN_BYTES', '0');
      vi.stubEnv('QWEN_USAGE_REPLAY_MIN_FILES', '0');
      vi.stubEnv('QWEN_USAGE_REPLAY_MIN_BYTES', '0');
      vi.stubEnv('QWEN_USAGE_DISCOVERY_MIN_DIRS', '0');

      const runAllOps = async () => {
        const fp = await fingerprintCatalogDirWithRust(chatsDir, {
          threads: 2,
        });

        const prunedLines: Array<{
          line: string;
          offset: number;
          length: number;
        }> = [];
        const pruneMeta = await forEachPrunedTranscriptLine(
          file1,
          {
            startOffset: 0,
            endOffset: stat1.size,
            maxLineBytes: 1024 * 1024,
            threads: 2,
            compactTurnProjection: true,
            emitHash: true,
          },
          (line, offset, length) => {
            prunedLines.push({ line, offset, length });
          },
        );

        const collapsedFrames: Array<Record<string, unknown>> = [];
        const collapseMeta = await forEachPrunedTranscriptLine(
          file1,
          {
            startOffset: 0,
            endOffset: stat1.size,
            maxLineBytes: 1024 * 1024,
            threads: 2,
            compactTurnProjection: true,
            collapseTurnProjection: true,
            expectedSessionId: sid1,
            emitHash: true,
            chunkOnly: true,
            onCollapsedProjection: (frame) => {
              collapsedFrames.push(frame);
            },
          },
          () => {},
        );

        const selectEvents: NativeTranscriptSelectModeEvent[] = [];
        resetSessionTranscriptIndexCacheForTest();
        setNativeTranscriptSelectModeHookForTest((e) => selectEvents.push(e));
        const restore = await reader.readRestoreProjection(sid1, {
          replay: { kind: 'recent', limit: 10, hideInheritedHistory: false },
        });
        // The restore above marks sid1 as recently cold-selected, so page sid2
        // to keep the worker's select-transcript-page routing under test.
        const page = await reader.readPage(sid2, {
          limit: 10,
        });
        setNativeTranscriptSelectModeHookForTest(undefined);

        const usageFiles = await summarizeUsageTranscriptsWithRust([
          { filePath: file1, size: stat1.size },
          { filePath: file2, size: stat2.size },
        ]);
        const usageDiscovery = await discoverAndSummarizeUsageWithRust({
          projectsDir,
          selectedSessions: new Set([sid1, sid2]),
          omitExecutionIds: false,
        });

        const searchRaw = await searchSessionsWithRust({
          chatsDir,
          lowerQuery: 'needle-shared',
          maxFiles: 20,
          maxResults: 10,
          belongsToProject: async () => true,
          threads: 2,
        });
        const searchText = await searchSessionsWithRust({
          chatsDir,
          lowerQuery: 'needle-shared',
          maxFiles: 20,
          maxResults: 10,
          belongsToProject: async () => true,
          threads: 2,
          textCache: { dir: cacheDir, maxRawFiles: 20 },
        });
        const searchEarlyStop = await searchSessionsWithRust({
          chatsDir,
          lowerQuery: 'needle-shared',
          maxFiles: 20,
          maxResults: 1,
          belongsToProject: async () => true,
          threads: 2,
        });

        return {
          fp,
          prunedLines,
          pruneMeta,
          collapsedFrames,
          collapseMeta,
          selectEvents,
          restore,
          page,
          usageFiles,
          usageDiscovery,
          searchRaw,
          searchText,
          searchEarlyStop,
        };
      };

      // Arm 1: One-shot baseline (worker mode off)
      const oneshot = await runAllOps();
      expect(getWorkerStats(binary!)).toBeUndefined();

      // Arm 2: Persistent worker mode on
      releaseWorkerMode = acquireSessionScannerWorkerMode();
      const worker = await runAllOps();

      const stats = getWorkerStats(binary!);
      expect(stats).toBeDefined();
      expect(stats!.alive).toBe(true);
      expect(stats!.spawnCount).toBe(1);
      // 10 ops: dir-fingerprint, prune, collapse, restore, page, usage-files,
      // usage-discover, search-raw, search-text, search-early-stop (cancelled or completed).
      expect(stats!.completedRequests).toBeGreaterThanOrEqual(9);
      for (const cap of [
        'dir-fingerprint',
        'prune-transcript',
        'select-restore',
        'select-transcript-page',
        'summarize-usage',
        'search-sessions',
        'search-sessions-text',
        'walk-contained',
      ]) {
        expect(stats!.capabilities).toContain(cap);
      }

      // Exact parity assertions across every single op
      expect(worker.fp).toEqual(oneshot.fp);
      expect(worker.pruneMeta).toEqual(oneshot.pruneMeta);
      expect(worker.prunedLines).toEqual(oneshot.prunedLines);
      expect(worker.collapseMeta).toEqual(oneshot.collapseMeta);
      expect(worker.collapsedFrames).toEqual(oneshot.collapsedFrames);
      expect(
        worker.selectEvents.some(
          (e) => e.op === 'restore' && e.mode === 'rust',
        ),
      ).toBe(true);
      expect(
        worker.selectEvents.some((e) => e.op === 'page' && e.mode === 'rust'),
      ).toBe(true);
      expect(worker.restore).toEqual(oneshot.restore);
      expect(worker.page).toEqual(oneshot.page);
      expect(worker.usageFiles).not.toBeNull();
      expect(worker.usageFiles?.size).toBe(2);
      expect(worker.usageFiles).toEqual(oneshot.usageFiles);
      expect(worker.usageDiscovery).not.toBeNull();
      expect(worker.usageDiscovery?.entries.length).toBe(2);
      expect(worker.usageDiscovery).toEqual(oneshot.usageDiscovery);
      expect(worker.searchRaw?.hits.length).toBe(2);
      expect(worker.searchRaw).toEqual(oneshot.searchRaw);
      expect(worker.searchText?.hits.length).toBe(2);
      expect(worker.searchText).toEqual(oneshot.searchText);
      expect(worker.searchEarlyStop?.hits.length).toBe(1);
      expect(worker.searchEarlyStop?.timedOut).toBe(false);

      // Verify line_too_large (exitCode 3) maps to RustTranscriptLineTooLargeError
      // and leaves the persistent worker healthy.
      const bigFile = path.join(chatsDir, 'oversized.jsonl');
      const bigBody = `${JSON.stringify({ text: 'z'.repeat(2048) })}\n`;
      await fs.writeFile(bigFile, bigBody, 'utf8');
      await expect(
        forEachPrunedTranscriptLine(
          bigFile,
          {
            startOffset: 0,
            endOffset: Buffer.byteLength(bigBody),
            maxLineBytes: 128,
            threads: 2,
          },
          () => {},
        ),
      ).rejects.toThrow(RustTranscriptLineTooLargeError);

      // Worker must remain healthy on the same PID after exitCode 3 error.
      const afterErrorStats = getWorkerStats(binary!);
      expect(afterErrorStats!.spawnCount).toBe(1);
      expect(afterErrorStats!.pid).toBe(stats!.pid);
      // Cross-platform op: dir-fingerprint is Unix-only in the helper.
      const catalogAfter = await scanCatalogWithRust(chatsDir, {
        maxFiles: 20,
      });
      expect(catalogAfter?.entries.length).toBeGreaterThan(0);

      // Incremental --collapse-turn-projection --initial-state-stdin parity
      const initialFrame = worker.collapsedFrames[0]!;
      const appendLine =
        JSON.stringify({
          uuid: 'u2',
          parentUuid: 't1',
          sessionId: sid1,
          cwd: workspaceDir,
          version: '0.30.0',
          timestamp: '2026-12-14T00:00:10.000Z',
          type: 'user',
          message: { role: 'user', parts: [{ text: 'follow-up turn' }] },
        }) + '\n';
      const extendedFile = path.join(chatsDir, `${sid1}-inc.jsonl`);
      const baseContent = await fs.readFile(file1, 'utf8');
      await fs.writeFile(extendedFile, baseContent + appendLine, 'utf8');
      const extStat = await fs.stat(extendedFile);
      const bloomRaw = initialFrame['bloom'] as Record<string, unknown>;
      const initialStateJson = JSON.stringify({
        version: 1,
        baseLeaf: initialFrame['baseLeaf'],
        anchorLeaf: initialFrame['anchorLeaf'] ?? null,
        anchorDepth: initialFrame['anchorDepth'] ?? 0,
        baseReplayLength: initialFrame['baseReplayLength'] ?? 0,
        replayLength: initialFrame['replayLength'] ?? 0,
        physicalRecordCount: initialFrame['physicalRecordCount'] ?? 3,
        hasRawStartTime:
          Array.isArray(initialFrame['startTimeCandidates']) &&
          (initialFrame['startTimeCandidates'] as unknown[]).length > 0,
        bloom: {
          bits: bloomRaw['bits'],
          hashes: bloomRaw['hashes'],
          count: bloomRaw['count'],
        },
      });

      const runIncCollapse = async () => {
        const frames: Array<Record<string, unknown>> = [];
        const meta = await forEachPrunedTranscriptLine(
          extendedFile,
          {
            startOffset: stat1.size,
            endOffset: extStat.size,
            maxLineBytes: 1024 * 1024,
            threads: 2,
            compactTurnProjection: true,
            collapseTurnProjection: true,
            expectedSessionId: sid1,
            initialStateJson,
            onCollapsedProjection: (frame) => {
              frames.push(frame);
            },
          },
          () => {},
        );
        return { meta, frames };
      };

      const incWorker = await runIncCollapse();
      releaseWorkerMode();
      releaseWorkerMode = undefined;
      await resetSessionScannerWorkersForTesting();
      const incOneshot = await runIncCollapse();
      expect(incWorker.frames.length).toBe(1);
      expect(incWorker).toEqual(incOneshot);
    });

    it('cancels streaming worker ops via AbortSignal and keeps the persistent worker alive', async () => {
      const chatsDir = path.join(tmpRoot, 'abort-chats');
      await fs.mkdir(chatsDir, { recursive: true });
      for (let i = 0; i < 40; i++) {
        const sid = `77777777-7777-4777-8777-${String(i).padStart(12, '0')}`;
        await fs.writeFile(
          path.join(chatsDir, `${sid}.jsonl`),
          `${JSON.stringify({
            uuid: `u-${i}`,
            parentUuid: null,
            sessionId: sid,
            cwd: tmpRoot,
            version: '0.30.0',
            timestamp: '2026-12-14T00:00:00.000Z',
            type: 'user',
            message: { role: 'user', parts: [{ text: `abort-hit-${i}` }] },
          })}\n`,
          'utf8',
        );
      }

      releaseWorkerMode = acquireSessionScannerWorkerMode();
      // Warm up worker with a cross-platform op and record PID.
      const warm = await scanCatalogWithRust(chatsDir, { maxFiles: 40 });
      expect(warm?.entries.length).toBeGreaterThan(0);
      const pidBefore = getWorkerStats(binary!)?.pid;
      expect(pidBefore).toBeTruthy();

      const ac = new AbortController();
      ac.abort(new Error('caller cancelled'));
      await expect(
        searchSessionsWithRust({
          chatsDir,
          lowerQuery: 'abort-hit',
          maxFiles: 40,
          maxResults: 20,
          belongsToProject: async () => true,
          signal: ac.signal,
        }),
      ).rejects.toThrow('caller cancelled');

      // Mid-stream abort right after receiving the first confirmed hit.
      const midAbort = new AbortController();
      await expect(
        searchSessionsWithRust({
          chatsDir,
          lowerQuery: 'abort-hit',
          maxFiles: 40,
          maxResults: 20,
          belongsToProject: async () => true,
          signal: midAbort.signal,
          onHit: () => {
            midAbort.abort(new Error('mid-stream abort'));
          },
        }),
      ).rejects.toThrow('mid-stream abort');

      // Verify PassThrough backpressure (>16 KiB highWaterMark) still emits
      // 'close' promptly when a caller stops reading early and calls kill().
      const largePruneFile = path.join(chatsDir, 'large-backpressure.jsonl');
      const bpLine = `${JSON.stringify({
        uuid: 'bp',
        parentUuid: null,
        sessionId: '88888888-8888-4888-8888-888888888888',
        type: 'user',
        timestamp: '2026-12-14T00:00:00.000Z',
        message: { role: 'user', parts: [{ text: 'b'.repeat(1024) }] },
      })}\n`;
      const bpBody = bpLine.repeat(260); // ~290 KiB >> 16 KiB PassThrough highWaterMark
      await fs.writeFile(largePruneFile, bpBody, 'utf8');
      const bpStat = await fs.stat(largePruneFile);
      const bpChild = await tryOpenWorkerBackedChild({
        binaryPath: binary!,
        op: 'prune-transcript',
        args: [
          largePruneFile,
          '--start-offset',
          '0',
          '--end-offset',
          String(bpStat.size),
          '--max-line-bytes',
          '1048576',
        ],
      });
      expect(bpChild).toBeDefined();
      const closedPromise = new Promise<void>((resolve, reject) => {
        const t = setTimeout(
          () =>
            reject(
              new Error(
                'WorkerBackedChild did not emit close after early kill',
              ),
            ),
          3000,
        );
        bpChild!.once('close', () => {
          clearTimeout(t);
          resolve();
        });
      });
      // Read only one chunk (leaving >200 KiB unread in PassThrough), then kill without destroying stdout.
      await new Promise<void>((resolve) => {
        bpChild!.stdout.once('readable', () => {
          bpChild!.stdout.read(64);
          resolve();
        });
      });
      bpChild!.kill('SIGTERM');
      await closedPromise;

      // Destroying stdout & stderr before a worker error frame arrives must not
      // trigger an unhandled ERR_STREAM_DESTROYED error on stderr.
      const destroyedChild = await tryOpenWorkerBackedChild({
        binaryPath: binary!,
        op: 'prune-transcript',
        args: ['--unknown-invalid-option-for-error-frame'],
        hasStderr: true,
      });
      expect(destroyedChild).toBeDefined();
      const destroyedClosed = new Promise<void>((resolve, reject) => {
        const t = setTimeout(
          () => reject(new Error('destroyed child did not close')),
          3000,
        );
        destroyedChild!.once('close', () => {
          clearTimeout(t);
          resolve();
        });
      });
      destroyedChild!.stdout.destroy();
      destroyedChild!.stderr!.destroy();
      await destroyedClosed;

      // Same worker PID remains alive and serves subsequent calls cleanly.
      // Cross-platform op: dir-fingerprint is Unix-only in the helper.
      const after = await scanCatalogWithRust(chatsDir, { maxFiles: 20 });
      expect(after?.entries.length).toBeGreaterThan(0);
      const statsAfter = getWorkerStats(binary!);
      expect(statsAfter?.spawnCount).toBe(1);
      expect(statsAfter?.pid).toBe(pidBefore);
    });

    it('multiplexes all new ops concurrently on a single persistent worker without deadlock', async () => {
      const sid = '55555555-5555-4555-8555-555555555501';
      const workspaceDir = path.join(tmpRoot, 'ws-conc');
      const runtimeDir = path.join(tmpRoot, 'runtime-conc');
      await fs.mkdir(workspaceDir, { recursive: true });
      await fs.mkdir(runtimeDir, { recursive: true });

      const reader = new SessionTranscriptReader(
        workspaceDir,
        undefined,
        runtimeDir,
        { allowPersistedIndexCache: false },
      );
      const file = reader.getSessionFilePath(sid);
      const chatsDir = path.dirname(file);
      await fs.mkdir(chatsDir, { recursive: true });

      const lines: string[] = [];
      let prev: string | null = null;
      for (let i = 0; i < 60; i++) {
        const uuid = `m-${i}`;
        lines.push(
          JSON.stringify({
            uuid,
            parentUuid: prev,
            sessionId: sid,
            cwd: workspaceDir,
            version: '0.30.0',
            timestamp: `2026-12-14T00:00:${String(i % 60).padStart(2, '0')}.000Z`,
            type: i % 2 === 0 ? 'user' : 'assistant',
            message: {
              role: i % 2 === 0 ? 'user' : 'model',
              parts: [{ text: `concurrent-token-${i} ${'a'.repeat(512)}` }],
            },
          }),
        );
        prev = uuid;
      }
      const body = `${lines.join('\n')}\n`;
      await fs.writeFile(file, body, 'utf8');
      const stat = await fs.stat(file);
      const sha256 = crypto.createHash('sha256').update(body).digest('hex');

      vi.stubEnv('QWEN_TRANSCRIPT_SELECT_MIN_BYTES', '0');
      vi.stubEnv('QWEN_USAGE_REPLAY_MIN_FILES', '0');
      vi.stubEnv('QWEN_USAGE_REPLAY_MIN_BYTES', '0');
      vi.stubEnv('QWEN_USAGE_DISCOVERY_MIN_DIRS', '0');
      releaseWorkerMode = acquireSessionScannerWorkerMode();

      const results = await Promise.all([
        fingerprintCatalogDirWithRust(chatsDir, { threads: 4 }),
        verifyTranscriptPrefixWithRust(file, {
          prefixSize: stat.size,
          expectedSha256: sha256,
          requireTrailingNewline: true,
          threads: 4,
        }),
        forEachPrunedTranscriptLine(
          file,
          {
            startOffset: 0,
            endOffset: stat.size,
            maxLineBytes: 1024 * 1024,
            threads: 4,
            compactTurnProjection: true,
            emitHash: true,
          },
          () => {},
        ),
        reader.readRestoreProjection(sid, {
          replay: { kind: 'recent', limit: 20, hideInheritedHistory: false },
        }),
        reader.readPage(sid, { limit: 15 }),
        summarizeUsageTranscriptsWithRust([
          { filePath: file, size: stat.size },
        ]),
        searchSessionsWithRust({
          chatsDir,
          lowerQuery: 'concurrent-token-42',
          maxFiles: 20,
          maxResults: 5,
          belongsToProject: async () => true,
          threads: 4,
        }),
      ]);

      // Windows deterministically reports `unsupported`, surfaced as undefined.
      if (process.platform === 'win32') {
        expect(results[0]).toBeUndefined();
      } else {
        expect(results[0]?.kind).toBe('fingerprinted');
      }
      expect(results[1]?.matched).toBe(true);
      expect(results[2]?.bytesRead).toBe(stat.size);
      expect(results[3]?.replay?.records.length).toBeGreaterThan(0);
      expect(results[4]?.records.length).toBeGreaterThan(0);
      expect(results[5]?.get(file)).toBeDefined();
      expect(results[6]?.hits.length).toBe(1);

      const stats = getWorkerStats(binary!);
      expect(stats?.spawnCount).toBe(1);
      expect(stats?.completedRequests).toBeGreaterThanOrEqual(7);
    });

    it('falls back seamlessly to one-shot when a legacy worker binary does not advertise new capabilities', async () => {
      if (process.platform === 'win32') return;
      const fakeBin = path.join(tmpRoot, 'legacy-session-scan');
      const oneshotMarker = path.join(tmpRoot, 'oneshot-calls.log');
      const script = [
        `#!${process.execPath}`,
        `const fs = require('node:fs');`,
        `const readline = require('node:readline');`,
        `const args = process.argv.slice(2);`,
        `if (args[0] === 'worker') {`,
        `  process.stdout.write(JSON.stringify({ ready: true, version: 1, sourceSha256: 'legacy', poolThreads: 2, capabilities: ['scan-catalog'] }) + '\\n');`,
        `  const rl = readline.createInterface({ input: process.stdin });`,
        `  rl.on('line', (line) => {`,
        `    const req = JSON.parse(line);`,
        `    if (req.op === 'shutdown') { process.stdout.write(JSON.stringify({ id: req.id, type: 'shutdown_ack' }) + '\\n'); process.exit(0); }`,
        `    if (req.op === 'ping') { process.stdout.write(JSON.stringify({ id: req.id, type: 'pong' }) + '\\n'); return; }`,
        `    process.stdout.write(JSON.stringify({ id: req.id, type: 'error', code: 'unsupported_op', exitCode: 2, message: 'legacy' }) + '\\n');`,
        `  });`,
        `} else {`,
        `  fs.appendFileSync(${JSON.stringify(oneshotMarker)}, args[0] + '\\n');`,
        `  if (args[0] === 'dir-fingerprint') {`,
        `    process.stdout.write('{"version":1,"kind":"missing"}\\n');`,
        `  } else if (args[0] === 'search-sessions') {`,
        `    process.stdout.write('{"version":1,"type":"header"}\\n{"type":"done"}\\n');`,
        `  }`,
        `}`,
      ].join('\n');
      await fs.writeFile(fakeBin, script, { mode: 0o755 });

      releaseWorkerMode = acquireSessionScannerWorkerMode();
      const fp = await fingerprintCatalogDirWithRust(
        path.join(tmpRoot, 'missing-dir'),
        { binaryPath: fakeBin },
      );
      expect(fp).toEqual({ kind: 'missing' });

      const search = await searchSessionsWithRust({
        chatsDir: tmpRoot,
        lowerQuery: 'anything',
        maxFiles: 10,
        maxResults: 5,
        belongsToProject: async () => true,
        binaryPath: fakeBin,
      });
      expect(search).toEqual({ hits: [], timedOut: false });

      const called = (await fs.readFile(oneshotMarker, 'utf8'))
        .trim()
        .split('\n');
      expect(called).toEqual(['dir-fingerprint', 'search-sessions']);
    });

    const hasProcfs =
      process.platform === 'linux' && fsSync.existsSync('/proc/self/task');

    it('derives the Linux procfs thread-reuse witness gate from the platform', () => {
      expect(hasProcfs).toBe(process.platform === 'linux');
    });

    it.skipIf(!hasProcfs)(
      'reuses a bounded persistent OS thread set across repeated parallel verify-prefix and dir-fingerprint batches',
      async () => {
        const chatsDir = path.join(tmpRoot, 'pool-chats');
        await fs.mkdir(chatsDir, { recursive: true });
        for (let i = 0; i < 32; i++) {
          await fs.writeFile(
            path.join(
              chatsDir,
              `66666666-6666-4666-8666-${String(i).padStart(12, '0')}.jsonl`,
            ),
            `{"uuid":"u${i}","type":"user","timestamp":"2026-12-14T00:00:00.000Z"}\n`,
            'utf8',
          );
        }

        // Create a >3 MiB transcript so verify-prefix runs multi-threaded chunk
        // hashing long enough for /proc/<pid>/task sampling to observe any transient threads.
        const largeFile = path.join(chatsDir, 'large-prefix.jsonl');
        const chunkLine = `${JSON.stringify({
          uuid: 'blk',
          type: 'assistant',
          text: 'p'.repeat(2000),
        })}\n`;
        const largeBody = chunkLine.repeat(1600);
        await fs.writeFile(largeFile, largeBody, 'utf8');
        const largeStat = await fs.stat(largeFile);
        const largeSha = crypto
          .createHash('sha256')
          .update(largeBody)
          .digest('hex');

        releaseWorkerMode = acquireSessionScannerWorkerMode();

        // Warm worker and capture PID.
        const firstVp = await verifyTranscriptPrefixWithRust(largeFile, {
          prefixSize: largeStat.size,
          expectedSha256: largeSha,
          requireTrailingNewline: true,
          threads: 4,
        });
        expect(firstVp?.matched).toBe(true);
        const stats0 = getWorkerStats(binary!);
        expect(stats0?.pid).toBeTruthy();
        const workerPid = stats0!.pid!;

        const observedTids = new Set<string>();
        const sampleTids = () => {
          try {
            for (const tid of fsSync.readdirSync(`/proc/${workerPid}/task`)) {
              observedTids.add(tid);
            }
          } catch {
            // Process may exit during teardown.
          }
        };

        sampleTids();
        const initialTidCount = observedTids.size;

        // Continuously sample /proc/<pid>/task WHILE multi-threaded waves are
        // executing so any per-request thread::scope spawning is immediately caught.
        const sampler = setInterval(sampleTids, 1);
        try {
          for (let round = 0; round < 32; round++) {
            const [vp, fp] = await Promise.all([
              verifyTranscriptPrefixWithRust(largeFile, {
                prefixSize: largeStat.size,
                expectedChunkRoot: firstVp!.chunkRoot!,
                requireTrailingNewline: true,
                threads: 4,
              }),
              fingerprintCatalogDirWithRust(chatsDir, { threads: 4 }),
            ]);
            expect(vp?.matched).toBe(true);
            if (process.platform === 'win32') {
              expect(fp).toBeUndefined();
            } else {
              expect(fp?.kind).toBe('fingerprinted');
            }
            sampleTids();
          }
        } finally {
          clearInterval(sampler);
        }

        const finalStats = getWorkerStats(binary!);
        expect(finalStats?.spawnCount).toBe(1);
        expect(finalStats?.pid).toBe(workerPid);
        expect(finalStats?.completedRequests).toBeGreaterThanOrEqual(65);
        // After warm-up, the persistent thread pool must not spawn new OS threads
        // per request: total unique TIDs observed must stay bounded by the fixed pool.
        expect(observedTids.size).toBe(initialTidCount);
        expect(observedTids.size).toBeLessThanOrEqual(24);
      },
    );

    it('atomically reserves the in-flight slot and returns undefined for one-shot fallback under maxInFlight saturation', async () => {
      const chatsDir = path.join(tmpRoot, 'race-chats');
      await fs.mkdir(chatsDir, { recursive: true });
      const sid = '99999999-9999-4999-8999-999999999901';
      await fs.writeFile(
        path.join(chatsDir, `${sid}.jsonl`),
        `${JSON.stringify({
          uuid: 'u-race',
          parentUuid: null,
          sessionId: sid,
          cwd: tmpRoot,
          version: '0.30.0',
          timestamp: '2026-12-14T00:00:00.000Z',
          type: 'user',
          message: { role: 'user', parts: [{ text: 'atomic-slot-needle' }] },
        })}\n`,
        'utf8',
      );

      setSessionScannerWorkerConfigForTesting({ maxInFlight: 1 });
      releaseWorkerMode = acquireSessionScannerWorkerMode();

      // Fire two concurrent tryOpenWorkerBackedChild calls before the worker
      // handshake completes. With atomic slot reservation, the first caller
      // claims the single in-flight slot and succeeds with exit code 0 while
      // the second receives `undefined` (for seamless one-shot spawn fallback)
      // instead of a doomed adapter that later exits with code 1.
      const [first, second] = await Promise.all([
        tryOpenWorkerBackedChild({
          binaryPath: binary!,
          op: 'search-sessions',
          args: [chatsDir, '--query-stdin', '--max-files', '10'],
          stdin: 'atomic-slot-needle',
          hasStderr: false,
        }),
        tryOpenWorkerBackedChild({
          binaryPath: binary!,
          op: 'search-sessions',
          args: [chatsDir, '--query-stdin', '--max-files', '10'],
          stdin: 'atomic-slot-needle',
          hasStderr: false,
        }),
      ]);

      const opened = [first, second].filter((c) => c !== undefined);
      const fellThrough = [first, second].filter((c) => c === undefined);
      expect(opened).toHaveLength(1);
      expect(fellThrough).toHaveLength(1);

      const exitCode = await new Promise<number | null>((resolve) => {
        opened[0]!.once('close', (code: number | null) => resolve(code));
        opened[0]!.stdout.resume();
      });
      expect(exitCode).toBe(0);

      // End-to-end: two concurrent foreground searches under maxInFlight=1 both
      // return the hit (one served by the persistent worker, one seamlessly via one-shot).
      const [s1, s2] = await Promise.all([
        searchSessionsWithRust({
          chatsDir,
          lowerQuery: 'atomic-slot-needle',
          maxFiles: 10,
          maxResults: 5,
          belongsToProject: async () => true,
        }),
        searchSessionsWithRust({
          chatsDir,
          lowerQuery: 'atomic-slot-needle',
          maxFiles: 10,
          maxResults: 5,
          belongsToProject: async () => true,
        }),
      ]);
      expect(s1?.hits.length).toBe(1);
      expect(s2?.hits.length).toBe(1);
    });

    it('streams walk-contained through the persistent worker', async () => {
      const walkRoot = path.join(tmpRoot, 'walk-root');
      await fs.mkdir(path.join(walkRoot, 'src'), { recursive: true });
      await fs.mkdir(path.join(walkRoot, '.git'), { recursive: true });
      await fs.writeFile(path.join(walkRoot, '.gitignore'), 'ignored/\n');
      await fs.mkdir(path.join(walkRoot, 'ignored'), { recursive: true });
      await fs.writeFile(path.join(walkRoot, 'ignored/skip.ts'), 'skip');
      await fs.writeFile(path.join(walkRoot, 'src/keep.ts'), 'keep');
      await fs.writeFile(path.join(walkRoot, 'README.md'), 'readme');
      await fs.writeFile(path.join(walkRoot, '[id].tsx'), 'bracket');

      releaseWorkerMode = acquireSessionScannerWorkerMode();
      const child = await tryOpenWorkerBackedChild({
        binaryPath: binary!,
        op: 'walk-contained',
        args: [
          '--search-dir',
          walkRoot,
          '--containment-root',
          walkRoot,
          '--project-root',
          walkRoot,
          '--respect-git-ignore',
        ],
        hasStderr: true,
      });
      expect(child).toBeDefined();

      let out = '';
      const exitCode = await new Promise<number | null>((resolve) => {
        child!.stdout.on('data', (chunk: Buffer | string) => {
          out += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
        });
        child!.once('close', (code: number | null) => resolve(code));
      });
      expect(exitCode).toBe(0);
      expect(out).toContain('src/keep.ts\t');
      expect(out).toContain('README.md\t');
      expect(out).toContain('["[id].tsx",');
      expect(out).not.toContain('ignored/skip.ts');
      expect(out).toContain('"kind":"done"');

      const stats = getWorkerStats(binary!);
      expect(stats?.alive).toBe(true);
      expect(stats?.spawnCount).toBe(1);
      expect(stats?.capabilities).toContain('walk-contained');
    });

    it('cancels a walk-contained request mid-stream, keeps the worker alive, and serves the next request', async () => {
      const walkRoot = path.join(tmpRoot, 'walk-cancel-root');
      await fs.mkdir(path.join(walkRoot, '.git'), { recursive: true });
      // Enough entries that the first stdout chunk arrives while the walk is
      // still running, so the cancel lands mid-stream rather than after done.
      for (let i = 0; i < 3_000; i++) {
        await fs.writeFile(path.join(walkRoot, `f${i}.ts`), 'x');
      }

      releaseWorkerMode = acquireSessionScannerWorkerMode();
      const args = [
        '--search-dir',
        walkRoot,
        '--containment-root',
        walkRoot,
        '--project-root',
        walkRoot,
      ];
      const child = await tryOpenWorkerBackedChild({
        binaryPath: binary!,
        op: 'walk-contained',
        args,
        hasStderr: true,
      });
      expect(child).toBeDefined();

      let firstChunk = '';
      await new Promise<void>((resolve) => {
        child!.stdout.once('data', (chunk: Buffer | string) => {
          firstChunk =
            typeof chunk === 'string' ? chunk : chunk.toString('utf8');
          resolve();
        });
      });
      expect(firstChunk.length).toBeGreaterThan(0);
      expect(firstChunk).not.toContain('"kind":"done"');

      child!.kill('SIGTERM');
      await new Promise<void>((resolve) => {
        child!.once('close', () => resolve());
      });

      const afterCancel = getWorkerStats(binary!);
      expect(afterCancel?.alive).toBe(true);
      expect(afterCancel?.spawnCount).toBe(1);

      const next = await tryOpenWorkerBackedChild({
        binaryPath: binary!,
        op: 'walk-contained',
        args,
        hasStderr: true,
      });
      expect(next).toBeDefined();
      let out = '';
      const exitCode = await new Promise<number | null>((resolve) => {
        next!.stdout.on('data', (chunk: Buffer | string) => {
          out += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
        });
        next!.once('close', (code: number | null) => resolve(code));
      });
      expect(exitCode).toBe(0);
      expect(out).toContain('"kind":"done"');
      expect(out).toContain('f0.ts\t');

      const afterNext = getWorkerStats(binary!);
      expect(afterNext?.alive).toBe(true);
      expect(afterNext?.spawnCount).toBe(1);
    });
  },
);
