/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile, spawn } from 'node:child_process';
import * as crypto from 'node:crypto';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { scanPrCommandsWithRust } from './pr-command-scanner.js';
import { scanSessionArtifactsBatchWithRust } from './session-artifact-scanner.js';
import {
  SESSION_ARTIFACT_PERSISTENCE_VERSION,
  stableSessionArtifactId,
} from './session-artifact-persistence.js';
import { scanSessionPromptTimesBatchWithRust } from './session-prompt-time-scanner.js';
import {
  isRustSessionScanDisabled,
  resetSessionScannerCacheForTesting,
  resolveSessionScanner,
  scanCatalogWithRust,
  scanProjectIdsWithRust,
  verifyTranscriptPrefixWithRust,
} from './session-scanner.js';
import {
  acquireSessionScannerWorkerMode,
  getSessionScannerWorkerStatsForTesting,
  isSessionScannerWorkerDisabled,
  isSessionScannerWorkerEnabled,
  resetSessionScannerWorkersForTesting,
  runSessionScannerWorker,
  setSessionScannerWorkerConfigForTesting,
  shutdownSessionScannerWorkers,
  type SessionScannerWorkerStats,
} from './session-scanner-worker.js';
import { aggregateTokenUsageMonthWithRust } from './usage-scanner.js';

const execFileAsync = promisify(execFile);

const nativeBinary = resolveSessionScanner();
const describeWithBinary =
  nativeBinary && process.platform !== 'win32' ? describe : describe.skip;

function isPidAlive(pid: number): boolean {
  // Signal 0 also succeeds for a zombie until it is reaped.
  if (process.platform === 'linux') {
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      return (
        stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3) !== 'Z'
      );
    } catch {
      return false;
    }
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 5_000,
  intervalMs = 25,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return predicate();
}

function getWorkerStats(
  binaryPath: string,
): SessionScannerWorkerStats | undefined {
  return getSessionScannerWorkerStatsForTesting(binaryPath) as
    | SessionScannerWorkerStats
    | undefined;
}

function writeExecutableScript(filePath: string, body: string): void {
  fs.writeFileSync(filePath, body, { mode: 0o755 });
}

function createFixtureCorpus(rootDir: string) {
  const chatsDir = path.join(rootDir, 'chats');
  fs.mkdirSync(chatsDir, { recursive: true });

  const sid1 = '11111111-1111-4111-8111-111111111101';
  const sid2 = '11111111-1111-4111-8111-111111111102';
  const file1 = path.join(chatsDir, `${sid1}.jsonl`);
  const file2 = path.join(chatsDir, `${sid2}.jsonl`);

  const lines1 = [
    JSON.stringify({
      uuid: 'u1',
      parentUuid: null,
      sessionId: sid1,
      cwd: rootDir,
      version: '0.29.10',
      timestamp: '2026-12-12T00:00:00.000Z',
      type: 'user',
      message: { role: 'user', parts: [{ text: '/review 42 你好 🚀' }] },
    }),
    JSON.stringify({
      uuid: 'u2',
      parentUuid: 'u1',
      sessionId: sid1,
      cwd: rootDir,
      version: '0.29.10',
      timestamp: '2026-12-12T00:00:05.000Z',
      type: 'system',
      subtype: 'session_artifact_event',
      systemPayload: {
        v: SESSION_ARTIFACT_PERSISTENCE_VERSION,
        sessionId: sid1,
        sequence: 1,
        recordedAt: '2026-12-12T00:00:05.000Z',
        changes: [
          {
            action: 'created',
            artifactId: stableSessionArtifactId(sid1, 'workspace:report.md'),
            artifact: {
              id: stableSessionArtifactId(sid1, 'workspace:report.md'),
              title: 'Report',
              kind: 'file',
              storage: 'workspace',
              workspacePath: 'report.md',
              source: 'tool',
              status: 'available',
              retention: 'restorable',
              clientRetained: false,
              createdAt: '2026-12-12T00:00:05.000Z',
              updatedAt: '2026-12-12T00:00:05.000Z',
            },
          },
        ],
      },
    }),
  ];
  const body1 = `${lines1.join('\n')}\n`;
  fs.writeFileSync(file1, body1, 'utf8');

  const lines2 = [
    JSON.stringify({
      uuid: 'v1',
      parentUuid: null,
      sessionId: sid2,
      cwd: rootDir,
      version: '0.29.10',
      timestamp: '2026-12-12T01:00:00.000Z',
      type: 'user',
      message: { role: 'user', parts: [{ text: 'second session prompt' }] },
    }),
  ];
  const body2 = `${lines2.join('\n')}\n`;
  fs.writeFileSync(file2, body2, 'utf8');

  fs.writeFileSync(
    path.join(chatsDir, `${sid2}.title.json`),
    JSON.stringify({
      version: 1,
      displayName: 'Sidecar Title',
      source: 'manual',
    }),
    'utf8',
  );

  const ledgerFile = path.join(rootDir, 'token-usage-2026-12.jsonl');
  const ledgerRow = JSON.stringify({
    schemaVersion: 1,
    id: 'usage-1',
    timestamp: '2026-12-12T02:00:00.000Z',
    localDate: '2026-12-12',
    localMonth: '2026-12',
    sessionId: sid1,
    model: 'qwen3-coder',
    authType: 'oauth',
    source: 'chat',
    inputTokens: 120,
    outputTokens: 80,
    cachedTokens: 20,
    thoughtsTokens: 0,
    totalTokens: 200,
    apiDurationMs: 450,
  });
  fs.writeFileSync(ledgerFile, `${ledgerRow}\n`, 'utf8');

  const sha1 = crypto.createHash('sha256').update(body1).digest('hex');
  return {
    chatsDir,
    sid1,
    sid2,
    file1,
    file2,
    size1: Buffer.byteLength(body1),
    size2: Buffer.byteLength(body2),
    sha1,
    ledgerFile,
    ledgerSize: Buffer.byteLength(`${ledgerRow}\n`),
  };
}

describe('session-scanner persistent worker lifecycle & resilience', () => {
  const tempDirs: string[] = [];

  const makeTempDir = (prefix: string): string => {
    // Production keys workers by resolveSessionScanner's realpath, so a
    // symlinked TMPDIR (macOS /var) must be canonicalised before lookup.
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), prefix)));
    tempDirs.push(dir);
    return dir;
  };

  beforeEach(async () => {
    vi.unstubAllEnvs();
    resetSessionScannerCacheForTesting();
    await resetSessionScannerWorkersForTesting();
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await resetSessionScannerWorkersForTesting();
    resetSessionScannerCacheForTesting();
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('respects disable env vars and ref-counted daemon enablement', () => {
    expect(isSessionScannerWorkerEnabled()).toBe(false);

    const release1 = acquireSessionScannerWorkerMode();
    const release2 = acquireSessionScannerWorkerMode();
    expect(isSessionScannerWorkerEnabled()).toBe(true);

    vi.stubEnv('QWEN_SESSION_SCAN_DISABLE', '1');
    expect(isRustSessionScanDisabled()).toBe(true);
    expect(isSessionScannerWorkerDisabled()).toBe(true);
    expect(isSessionScannerWorkerEnabled()).toBe(false);

    vi.stubEnv('QWEN_SESSION_SCAN_DISABLE', '');
    vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SCAN_WORKER', '1');
    expect(isRustSessionScanDisabled()).toBe(false);
    expect(isSessionScannerWorkerEnabled()).toBe(false);

    vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SCAN_WORKER', '');
    expect(isSessionScannerWorkerEnabled()).toBe(true);

    release1();
    release1(); // idempotent
    expect(isSessionScannerWorkerEnabled()).toBe(true);
    release2();
    expect(isSessionScannerWorkerEnabled()).toBe(false);

    vi.stubEnv('QWEN_SESSION_SCAN_WORKER', '1');
    expect(isSessionScannerWorkerEnabled()).toBe(true);
  });

  it.skipIf(process.platform === 'win32')(
    'injects MALLOC_ARENA_MAX into the worker child environment only',
    async () => {
      const dir = makeTempDir('qwen-worker-env-');
      const fakeBin = path.join(dir, 'env-worker.mjs');
      writeExecutableScript(
        fakeBin,
        `#!${process.execPath}
import readline from 'node:readline';
process.stdout.write(JSON.stringify({
  id: 0,
  type: 'ready',
  version: 1,
  sourceSha256: 'test',
  poolThreads: 1,
  capabilities: ['scan-catalog'],
}) + '\\n');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.op === 'shutdown') {
    process.stdout.write(JSON.stringify({ id: req.id, type: 'shutdown_ack' }) + '\\n');
    process.exit(0);
  }
  process.stdout.write(JSON.stringify({
    id: req.id,
    type: 'ok',
    stdout: JSON.stringify({
      arena: process.env.MALLOC_ARENA_MAX ?? null,
      inherited: process.env.QWEN_TEST_INHERITED ?? null,
    }),
  }) + '\\n');
});
`,
      );

      vi.stubEnv('MALLOC_ARENA_MAX', '');
      vi.stubEnv('QWEN_TEST_INHERITED', 'kept');
      const release = acquireSessionScannerWorkerMode();
      try {
        const result = await runSessionScannerWorker({
          binaryPath: fakeBin,
          op: 'scan-catalog',
          args: [dir],
        });
        expect(result.kind).toBe('ok');
        if (result.kind === 'ok') {
          expect(JSON.parse(result.stdout)).toEqual({
            arena: '2',
            inherited: 'kept',
          });
        }
        expect(process.env['MALLOC_ARENA_MAX']).toBe('');
      } finally {
        release();
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'multiplexes out-of-order responses and propagates cancel frames without restarting worker',
    async () => {
      const dir = makeTempDir('qwen-worker-mux-');
      const fakeBin = path.join(dir, 'fake-worker.mjs');
      const cancelLog = path.join(dir, 'cancels.log');

      writeExecutableScript(
        fakeBin,
        `#!${process.execPath}
import fs from 'node:fs';
import readline from 'node:readline';

const timers = new Map();
process.stdout.write(JSON.stringify({
  id: 0,
  type: 'ready',
  version: 1,
  sourceSha256: 'test',
  poolThreads: 2,
  capabilities: ['scan-catalog'],
}) + '\\n');

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.op === 'ping') {
    process.stdout.write(JSON.stringify({ id: req.id, type: 'pong' }) + '\\n');
    return;
  }
  if (req.op === 'shutdown') {
    process.stdout.write(JSON.stringify({ id: req.id, type: 'shutdown_ack' }) + '\\n');
    process.exit(0);
  }
  if (req.op === 'cancel') {
    const t = timers.get(req.id);
    fs.appendFileSync(
      ${JSON.stringify(cancelLog)},
      String(req.id) + ':' + (t ? 'matched' : 'unmatched') + '\\n',
    );
    if (t) {
      clearTimeout(t);
      timers.delete(req.id);
      process.stdout.write(JSON.stringify({ id: req.id, type: 'cancelled' }) + '\\n');
    }
    return;
  }
  const delayMs = Number(req.args?.[0] ?? 0);
  const label = req.args?.[1] ?? 'ok';
  const t = setTimeout(() => {
    timers.delete(req.id);
    process.stdout.write(JSON.stringify({ id: req.id, type: 'ok', stdout: label }) + '\\n');
  }, delayMs);
  timers.set(req.id, t);
});
rl.on('close', () => process.exit(0));
`,
      );

      setSessionScannerWorkerConfigForTesting({ maxInFlight: 2 });
      const release = acquireSessionScannerWorkerMode();
      try {
        const order: string[] = [];
        const slow = runSessionScannerWorker({
          binaryPath: fakeBin,
          op: 'scan-catalog',
          args: ['260', 'slow-result'],
        }).then((r) => {
          order.push('slow');
          return r;
        });
        const fast = runSessionScannerWorker({
          binaryPath: fakeBin,
          op: 'scan-catalog',
          args: ['20', 'fast-result'],
        }).then((r) => {
          order.push('fast');
          return r;
        });

        const [slowRes, fastRes] = await Promise.all([slow, fast]);
        expect(fastRes).toEqual({ kind: 'ok', stdout: 'fast-result' });
        expect(slowRes).toEqual({ kind: 'ok', stdout: 'slow-result' });
        expect(order).toEqual(['fast', 'slow']);

        // Exceeding maxInFlight (2) returns concurrency_limit fallback without killing worker.
        const hold1 = runSessionScannerWorker({
          binaryPath: fakeBin,
          op: 'scan-catalog',
          args: ['220', 'h1'],
        });
        const hold2 = runSessionScannerWorker({
          binaryPath: fakeBin,
          op: 'scan-catalog',
          args: ['220', 'h2'],
        });
        const overflow = await runSessionScannerWorker({
          binaryPath: fakeBin,
          op: 'scan-catalog',
          args: ['0', 'h3'],
        });
        expect(overflow).toEqual({
          kind: 'fallback',
          reason: 'concurrency_limit',
        });
        expect(await Promise.all([hold1, hold2])).toEqual([
          { kind: 'ok', stdout: 'h1' },
          { kind: 'ok', stdout: 'h2' },
        ]);

        const pidBeforeCancel = getWorkerStats(fakeBin)?.pid;
        expect(pidBeforeCancel).toBeTruthy();

        const ac = new AbortController();
        const cancellable = runSessionScannerWorker({
          binaryPath: fakeBin,
          op: 'scan-catalog',
          args: ['5000', 'never'],
          signal: ac.signal,
        });
        setTimeout(() => ac.abort(new Error('user-cancel')), 30);
        const cancelRes = await cancellable;
        expect(cancelRes).toEqual({ kind: 'aborted' });

        // Worker remains alive with same PID and receives a cancel frame whose
        // id the worker recognises as its in-flight task — a wrong id would be
        // logged as 'unmatched' and produce no cancelled frame.
        const sawCancel = await waitForCondition(
          () =>
            fs.existsSync(cancelLog) &&
            fs.readFileSync(cancelLog, 'utf8').trim().length > 0,
        );
        expect(sawCancel).toBe(true);
        const cancelLines = fs
          .readFileSync(cancelLog, 'utf8')
          .trim()
          .split('\n');
        expect(cancelLines).toHaveLength(1);
        expect(cancelLines[0]).toMatch(/^[1-9]\d*:matched$/);
        const after = await runSessionScannerWorker({
          binaryPath: fakeBin,
          op: 'scan-catalog',
          args: ['0', 'still-alive'],
        });
        expect(after).toEqual({ kind: 'ok', stdout: 'still-alive' });
        const stats = getWorkerStats(fakeBin);
        expect(stats?.pid).toBe(pidBeforeCancel);
        expect(stats?.spawnCount).toBe(1);
        expect(stats?.consecutiveCrashes).toBe(0);
      } finally {
        release();
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'backs off exponentially on repeated crashes, falls back to one-shot, and recovers once healthy',
    async () => {
      const dir = makeTempDir('qwen-worker-backoff-');
      const modeFile = path.join(dir, 'mode.txt');
      fs.writeFileSync(modeFile, 'crash', 'utf8');
      const workerJs = path.join(dir, 'flaky-worker.mjs');
      const scriptBin = path.join(dir, 'flaky-bin.sh');

      fs.writeFileSync(
        workerJs,
        `import fs from 'node:fs';
import readline from 'node:readline';

const mode = fs.readFileSync(${JSON.stringify(modeFile)}, 'utf8').trim();
process.stdout.write(JSON.stringify({
  id: 0,
  type: 'ready',
  version: 1,
  sourceSha256: 'test',
  poolThreads: 1,
  capabilities: ['scan-catalog'],
}) + '\\n');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.op === 'shutdown') process.exit(0);
  if (mode === 'crash') {
    process.exit(1);
  }
  process.stdout.write(JSON.stringify({
    id: req.id,
    type: 'ok',
    stdout: JSON.stringify({ version: 1, truncated: false, entries: [] }) + '\\n',
  }) + '\\n');
});
`,
        'utf8',
      );
      writeExecutableScript(
        scriptBin,
        `#!/bin/sh
if [ "$1" = "scan-catalog" ]; then
  printf '{"version":1,"truncated":false,"entries":[]}\\n'
  exit 0
fi
exec ${JSON.stringify(process.execPath)} ${JSON.stringify(workerJs)} "$@"
`,
      );

      setSessionScannerWorkerConfigForTesting({
        baseBackoffMs: 400,
        maxBackoffMs: 1_600,
        idleTimeoutMs: 60_000,
      });
      const release = acquireSessionScannerWorkerMode();
      try {
        // Crash 1: in-flight request drains seamlessly to one-shot and succeeds.
        const r1 = await scanCatalogWithRust(dir, { binaryPath: scriptBin });
        expect(r1).toEqual({ truncated: false, entries: [] });
        const s1 = getWorkerStats(scriptBin);
        expect(s1?.spawnCount).toBe(1);
        expect(s1?.consecutiveCrashes).toBe(1);
        const blockedUntil1 = s1!.restartBlockedUntil;
        expect(blockedUntil1).toBeGreaterThan(Date.now());

        // Immediately during backoff: worker must NOT respawn; request still succeeds via one-shot.
        const directBackoff = await runSessionScannerWorker({
          binaryPath: scriptBin,
          op: 'scan-catalog',
          args: [dir],
        });
        expect(directBackoff).toEqual({ kind: 'fallback', reason: 'backoff' });
        expect(getWorkerStats(scriptBin)?.spawnCount).toBe(1);

        // Wait until first 400ms backoff expires -> second crash doubles backoff to 800ms.
        const wait1 = Math.max(20, blockedUntil1 - Date.now() + 25);
        await new Promise((r) => setTimeout(r, wait1));
        const crash2Res = await runSessionScannerWorker({
          binaryPath: scriptBin,
          op: 'scan-catalog',
          args: [dir],
        });
        expect(crash2Res).toEqual({
          kind: 'fallback',
          reason: 'worker_exited',
        });
        const nowAfterCrash2 = Date.now();
        const s2 = getWorkerStats(scriptBin);
        expect(s2?.spawnCount).toBe(2);
        expect(s2?.consecutiveCrashes).toBe(2);
        const secondWindowRemaining = s2!.restartBlockedUntil - nowAfterCrash2;
        expect(secondWindowRemaining).toBeGreaterThan(550);

        // Inside the doubled (800ms) backoff -> no respawn yet, one-shot fallback still serves caller.
        await new Promise((r) => setTimeout(r, 150));
        const stillBackedOff = await runSessionScannerWorker({
          binaryPath: scriptBin,
          op: 'scan-catalog',
          args: [dir],
        });
        expect(stillBackedOff).toEqual({ kind: 'fallback', reason: 'backoff' });
        expect(getWorkerStats(scriptBin)?.spawnCount).toBe(2);
        expect(
          await scanCatalogWithRust(dir, { binaryPath: scriptBin }),
        ).toEqual({
          truncated: false,
          entries: [],
        });
        expect(getWorkerStats(scriptBin)?.spawnCount).toBe(2);

        // Drive two more crashes so the maxBackoffMs clamp is actually reached:
        // crash 3 doubles to the 1600ms cap and crash 4 would be 3200ms.
        const wait2 = Math.max(20, s2!.restartBlockedUntil - Date.now() + 25);
        await new Promise((r) => setTimeout(r, wait2));
        const crash3Res = await runSessionScannerWorker({
          binaryPath: scriptBin,
          op: 'scan-catalog',
          args: [dir],
        });
        expect(crash3Res).toEqual({
          kind: 'fallback',
          reason: 'worker_exited',
        });
        const nowAfterCrash3 = Date.now();
        const s3 = getWorkerStats(scriptBin);
        expect(s3?.spawnCount).toBe(3);
        expect(s3?.consecutiveCrashes).toBe(3);
        const thirdWindow = s3!.restartBlockedUntil - nowAfterCrash3;
        expect(thirdWindow).toBeGreaterThan(1_350);
        expect(thirdWindow).toBeLessThanOrEqual(1_600);

        const wait3 = Math.max(20, s3!.restartBlockedUntil - Date.now() + 25);
        await new Promise((r) => setTimeout(r, wait3));
        const crash4Res = await runSessionScannerWorker({
          binaryPath: scriptBin,
          op: 'scan-catalog',
          args: [dir],
        });
        expect(crash4Res).toEqual({
          kind: 'fallback',
          reason: 'worker_exited',
        });
        const nowAfterCrash4 = Date.now();
        const s4 = getWorkerStats(scriptBin);
        expect(s4?.spawnCount).toBe(4);
        expect(s4?.consecutiveCrashes).toBe(4);
        const fourthWindow = s4!.restartBlockedUntil - nowAfterCrash4;
        // Deleting the Math.min clamp in recordCrash parks this for ~3200ms.
        expect(fourthWindow).toBeGreaterThan(1_350);
        expect(fourthWindow).toBeLessThanOrEqual(1_600);

        // Switch worker to healthy and wait past the clamped backoff -> recovers
        // and resets the crash streak.
        fs.writeFileSync(modeFile, 'healthy', 'utf8');
        const wait4 = Math.max(20, s4!.restartBlockedUntil - Date.now() + 25);
        await new Promise((r) => setTimeout(r, wait4));
        const r3 = await scanCatalogWithRust(dir, { binaryPath: scriptBin });
        expect(r3).toEqual({ truncated: false, entries: [] });
        const s5 = getWorkerStats(scriptBin);
        expect(s5?.spawnCount).toBe(5);
        expect(s5?.consecutiveCrashes).toBe(0);
        expect(s5?.alive).toBe(true);
      } finally {
        release();
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'detects hung worker via liveness ping after request timeout, kills it, and marks legacy exit-2 binaries unsupported',
    async () => {
      const dir = makeTempDir('qwen-worker-hung-');
      const hungBin = path.join(dir, 'hung-worker.mjs');
      writeExecutableScript(
        hungBin,
        `#!${process.execPath}
process.stdout.write(JSON.stringify({
  id: 0,
  type: 'ready',
  version: 1,
  sourceSha256: 'test',
  poolThreads: 1,
  capabilities: ['scan-catalog'],
}) + '\\n');
// Never respond to any request or ping.
setInterval(() => {}, 10_000);
`,
      );

      const legacyBin = path.join(dir, 'legacy-bin.mjs');
      writeExecutableScript(
        legacyBin,
        `#!${process.execPath}
if (process.argv[2] === 'worker') {
  process.exit(2);
}
process.stdout.write(JSON.stringify({ version: 1, truncated: false, entries: [] }) + '\\n');
`,
      );

      setSessionScannerWorkerConfigForTesting({
        livenessPingTimeoutMs: 80,
        baseBackoffMs: 500,
      });
      const release = acquireSessionScannerWorkerMode();
      try {
        const res = await runSessionScannerWorker({
          binaryPath: hungBin,
          op: 'scan-catalog',
          args: [dir],
          timeoutMs: 80,
        });
        expect(res).toEqual({ kind: 'fallback', reason: 'timeout' });

        // Liveness ping misses -> hung worker killed and crash recorded.
        const killed = await waitForCondition(() => {
          const stats = getWorkerStats(hungBin);
          return Boolean(
            stats && !stats.alive && stats.consecutiveCrashes >= 1,
          );
        }, 3_000);
        expect(killed).toBe(true);

        // Legacy binary exiting 2 on `worker` is marked unsupported and served via one-shot without respawning worker.
        const leg1 = await scanCatalogWithRust(dir, { binaryPath: legacyBin });
        expect(leg1).toEqual({ truncated: false, entries: [] });
        expect(getWorkerStats(legacyBin)?.unsupported).toBe(true);
        expect(getWorkerStats(legacyBin)?.spawnCount).toBe(1);

        const leg2 = await scanCatalogWithRust(dir, { binaryPath: legacyBin });
        expect(leg2).toEqual({ truncated: false, entries: [] });
        expect(getWorkerStats(legacyBin)?.spawnCount).toBe(1);
      } finally {
        release();
      }
    },
  );
});

describeWithBinary(
  'session-scanner persistent worker real-binary integration & parity',
  () => {
    const tempDirs: string[] = [];

    const makeTempDir = (prefix: string): string => {
      const dir = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), prefix)));
      tempDirs.push(dir);
      return dir;
    };

    beforeEach(async () => {
      vi.unstubAllEnvs();
      resetSessionScannerCacheForTesting();
      await resetSessionScannerWorkersForTesting();
    });

    afterEach(async () => {
      vi.unstubAllEnvs();
      await resetSessionScannerWorkersForTesting();
      resetSessionScannerCacheForTesting();
      while (tempDirs.length > 0) {
        fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
      }
    });

    it('matches one-shot output 100% across all 7 worker ops while reusing one worker process', async () => {
      const dir = makeTempDir('qwen-worker-parity-');
      const fx = createFixtureCorpus(dir);
      vi.stubEnv('QWEN_TOKEN_LEDGER_MIN_BYTES', '0');

      const promptTargets = [
        {
          key: 'k1',
          filePath: fx.file1,
          expectedSessionId: fx.sid1,
          expectedSize: fx.size1,
        },
        {
          key: 'k2',
          filePath: fx.file2,
          expectedSessionId: fx.sid2,
          expectedSize: fx.size2,
        },
      ];
      const artifactTargets = [
        {
          key: 'a1',
          filePath: fx.file1,
          expectedSessionId: fx.sid1,
          expectedSize: fx.size1,
        },
        {
          key: 'a2',
          filePath: fx.file2,
          expectedSessionId: fx.sid2,
          expectedSize: fx.size2,
        },
      ];
      const runSevenOps = async () => {
        const [catalog, ids, verify, prCmds, promptTimes, artifacts, ledger] =
          await Promise.all([
            scanCatalogWithRust(fx.chatsDir, { maxFiles: 50 }),
            scanProjectIdsWithRust(fx.chatsDir, { maxFiles: 50 }),
            verifyTranscriptPrefixWithRust(fx.file1, {
              prefixSize: fx.size1,
              expectedSha256: fx.sha1,
              requireTrailingNewline: true,
            }),
            scanPrCommandsWithRust([fx.file1, fx.file2]),
            scanSessionPromptTimesBatchWithRust(promptTargets, {
              maxLineBytes: 1024 * 1024,
              maxIndexBytes: 16 * 1024 * 1024,
            }),
            scanSessionArtifactsBatchWithRust(artifactTargets, {
              maxLineBytes: 1024 * 1024,
              maxRetainedBytes: 16 * 1024 * 1024,
            }),
            aggregateTokenUsageMonthWithRust(
              fx.ledgerFile,
              '2026-12-01',
              fx.ledgerSize,
            ),
          ]);
        return { catalog, ids, verify, prCmds, promptTimes, artifacts, ledger };
      };

      // Arm A: one-shot (worker disabled)
      expect(isSessionScannerWorkerEnabled()).toBe(false);
      const os = await runSevenOps();

      // Pin the one-shot arm to a non-empty, discriminating shape first: an
      // undefined-vs-undefined or empty-vs-empty comparison would let a worker
      // regression that drops a whole frame pass this parity test.
      expect(os.catalog?.entries).toHaveLength(2);
      expect(os.ids).toHaveLength(2);
      expect(os.verify?.matched).toBe(true);
      expect(os.prCmds?.get(fx.file1)).toEqual({
        status: 'ok',
        prompts: ['/review 42 你好 🚀'],
      });
      expect(os.promptTimes?.get('k1')?.status).toBe('ok');
      expect(os.promptTimes?.get('k2')?.status).toBe('ok');
      const osA1 = os.artifacts?.get('a1');
      expect(osA1?.status).toBe('ok');
      expect(
        osA1?.status === 'ok' ? osA1.artifactRecords.length : 0,
      ).toBeGreaterThan(0);
      expect(os.ledger?.validCount).toBeGreaterThan(0);

      // Arm B: persistent worker enabled
      const release = acquireSessionScannerWorkerMode();
      try {
        expect(await runSevenOps()).toEqual(os);

        const stats = getWorkerStats(nativeBinary!);
        expect(stats?.alive).toBe(true);
        expect(stats?.spawnCount).toBe(1);
        expect(stats?.completedRequests).toBe(7);
      } finally {
        release();
      }
    });

    it('reaps idle worker automatically after idleTimeoutMs and lazily respawns on next request', async () => {
      const dir = makeTempDir('qwen-worker-idle-');
      const fx = createFixtureCorpus(dir);

      setSessionScannerWorkerConfigForTesting({ idleTimeoutMs: 120 });
      const release = acquireSessionScannerWorkerMode();
      try {
        const res1 = await scanCatalogWithRust(fx.chatsDir);
        expect(res1?.entries.length).toBe(2);
        const pid1 = getWorkerStats(nativeBinary!)?.pid;
        expect(pid1).toBeTruthy();
        expect(isPidAlive(pid1!)).toBe(true);

        const reaped = await waitForCondition(
          () => !getWorkerStats(nativeBinary!)?.alive && !isPidAlive(pid1!),
          3_000,
        );
        expect(reaped).toBe(true);

        const res2 = await scanCatalogWithRust(fx.chatsDir);
        expect(res2).toEqual(res1);
        const stats2 = getWorkerStats(nativeBinary!);
        expect(stats2?.alive).toBe(true);
        expect(stats2?.spawnCount).toBe(2);
        expect(stats2?.pid).not.toBe(pid1);
      } finally {
        release();
      }
    });

    it('exits worker cleanly on parent SIGKILL (stdin EOF) with zero orphan process', async () => {
      const dir = makeTempDir('qwen-worker-eof-');
      const fx = createFixtureCorpus(dir);
      const childScript = path.join(dir, 'parent.mjs');
      const workerDist = path.resolve(
        path.dirname(new URL(import.meta.url).pathname),
        '../../dist/src/services/session-scanner-worker.js',
      );
      fs.writeFileSync(
        childScript,
        `import {
  acquireSessionScannerWorkerMode,
  getSessionScannerWorkerStatsForTesting,
  runSessionScannerWorker,
} from ${JSON.stringify(workerDist)};
acquireSessionScannerWorkerMode({ idleTimeoutMs: 300_000 });
const res = await runSessionScannerWorker({
  binaryPath: ${JSON.stringify(nativeBinary!)},
  op: 'scan-catalog',
  args: [${JSON.stringify(fx.chatsDir)}],
});
const stats = getSessionScannerWorkerStatsForTesting(${JSON.stringify(nativeBinary!)});
process.stdout.write(JSON.stringify({ kind: res.kind, pid: stats?.pid }) + '\\n');
setInterval(() => {}, 10_000);
`,
        'utf8',
      );

      const parent = spawn(process.execPath, [childScript], {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      try {
        const line = await new Promise<string>((resolve, reject) => {
          let buf = '';
          const timer = setTimeout(
            () => reject(new Error('parent did not report worker pid')),
            5_000,
          );
          parent.stdout.setEncoding('utf8');
          parent.stdout.on('data', (chunk: string) => {
            buf += chunk;
            const nl = buf.indexOf('\n');
            if (nl !== -1) {
              clearTimeout(timer);
              resolve(buf.slice(0, nl));
            }
          });
          parent.once('exit', (code) => {
            clearTimeout(timer);
            reject(new Error(`parent exited early with code ${code}`));
          });
        });

        const { kind, pid: workerPid } = JSON.parse(line) as {
          kind: string;
          pid: number;
        };
        expect(kind).toBe('ok');
        expect(workerPid).toBeGreaterThan(0);
        expect(isPidAlive(workerPid)).toBe(true);

        // Hard-kill parent so its JS exit hooks cannot run; worker must exit on stdin EOF.
        parent.kill('SIGKILL');
        const exited = await waitForCondition(
          () => !isPidAlive(workerPid),
          5_000,
        );
        expect(exited).toBe(true);
      } finally {
        try {
          parent.kill('SIGKILL');
        } catch {
          // Already dead.
        }
      }
    });

    it('does not hang short-lived CLI process exit even with a 5-minute idleTimeoutMs', async () => {
      const dir = makeTempDir('qwen-worker-cli-exit-');
      const fx = createFixtureCorpus(dir);
      const cliScript = path.join(dir, 'cli-short.mjs');
      const workerDist = path.resolve(
        path.dirname(new URL(import.meta.url).pathname),
        '../../dist/src/services/session-scanner-worker.js',
      );
      fs.writeFileSync(
        cliScript,
        `import {
  acquireSessionScannerWorkerMode,
  getSessionScannerWorkerStatsForTesting,
  runSessionScannerWorker,
} from ${JSON.stringify(workerDist)};
acquireSessionScannerWorkerMode({ idleTimeoutMs: 300_000 });
const res = await runSessionScannerWorker({
  binaryPath: ${JSON.stringify(nativeBinary!)},
  op: 'scan-catalog',
  args: [${JSON.stringify(fx.chatsDir)}],
});
const stats = getSessionScannerWorkerStatsForTesting(${JSON.stringify(nativeBinary!)});
process.stdout.write(JSON.stringify({ kind: res.kind, pid: stats?.pid, ok: res.kind === 'ok' && res.stdout.includes('entries') }) + '\\n');
// Intentionally do NOT call shutdownSessionScannerWorkers() or process.exit().
`,
        'utf8',
      );

      const started = Date.now();
      const { stdout } = await execFileAsync(process.execPath, [cliScript], {
        encoding: 'utf8',
        timeout: 10_000,
      });
      const elapsedMs = Date.now() - started;
      const parsed = JSON.parse(stdout.trim()) as {
        kind: string;
        pid: number;
        ok: boolean;
      };
      expect(parsed.kind).toBe('ok');
      expect(parsed.ok).toBe(true);
      expect(parsed.pid).toBeGreaterThan(0);
      expect(elapsedMs).toBeLessThan(8_000);

      // Worker must also have terminated cleanly when the CLI exited.
      const workerGone = await waitForCondition(
        () => !isPidAlive(parsed.pid),
        3_000,
      );
      expect(workerGone).toBe(true);
    });

    it('resolves top-level await shutdownSessionScannerWorkers() cleanly even when worker handles were unrefd', async () => {
      const dir = makeTempDir('qwen-worker-shutdown-tla-');
      const fx = createFixtureCorpus(dir);
      const script = path.join(dir, 'shutdown-tla.mjs');
      const workerDist = path.resolve(
        path.dirname(new URL(import.meta.url).pathname),
        '../../dist/src/services/session-scanner-worker.js',
      );
      fs.writeFileSync(
        script,
        `import {
  acquireSessionScannerWorkerMode,
  runSessionScannerWorker,
  shutdownSessionScannerWorkers,
} from ${JSON.stringify(workerDist)};
acquireSessionScannerWorkerMode({ idleTimeoutMs: 300_000 });
const res = await runSessionScannerWorker({
  binaryPath: ${JSON.stringify(nativeBinary!)},
  op: 'scan-catalog',
  args: [${JSON.stringify(fx.chatsDir)}],
});
await shutdownSessionScannerWorkers();
process.stdout.write(JSON.stringify({ kind: res.kind, drained: true }) + '\\n');
`,
        'utf8',
      );

      const { stdout } = await execFileAsync(process.execPath, [script], {
        encoding: 'utf8',
        timeout: 5_000,
      });
      expect(JSON.parse(stdout.trim())).toEqual({ kind: 'ok', drained: true });
    });

    it('recovers mid-flight via one-shot fallback when the real worker is SIGKILLed', async () => {
      const dir = makeTempDir('qwen-worker-sigkill-');
      const fx = createFixtureCorpus(dir);
      const release = acquireSessionScannerWorkerMode();
      try {
        const baseline = await scanCatalogWithRust(fx.chatsDir);
        expect(baseline?.entries.length).toBe(2);
        const workerPid = getWorkerStats(nativeBinary!)?.pid;
        expect(workerPid).toBeTruthy();

        // Kill the live worker and fire a request immediately; it must succeed via one-shot fallback.
        process.kill(workerPid!, 'SIGKILL');
        const recovered = await scanCatalogWithRust(fx.chatsDir);
        expect(recovered).toEqual(baseline);

        await shutdownSessionScannerWorkers();
        expect(getWorkerStats(nativeBinary!)).toBeUndefined();
      } finally {
        release();
      }
    });
  },
);
