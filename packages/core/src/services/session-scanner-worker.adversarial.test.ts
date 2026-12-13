/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { scanSessionArtifactsBatchWithRust } from './session-artifact-scanner.js';
import { scanSessionPromptTimesBatchWithRust } from './session-prompt-time-scanner.js';
import {
  resetSessionScannerCacheForTesting,
  resolveSessionScanner,
  scanCatalogWithRust,
} from './session-scanner.js';
import {
  acquireSessionScannerWorkerMode,
  getSessionScannerWorkerStatsForTesting,
  resetSessionScannerWorkersForTesting,
  runSessionScannerWorker,
  setSessionScannerWorkerConfigForTesting,
  type SessionScannerWorkerStats,
} from './session-scanner-worker.js';

const nativeBinary = resolveSessionScanner();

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

describe.skipIf(process.platform === 'win32')(
  'session-scanner persistent worker adversarial boundaries',
  () => {
    const tempDirs: string[] = [];

    const makeTempDir = (prefix: string): string => {
      const dir = fs.mkdtempSync(path.join(tmpdir(), prefix));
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

    it('marks exit-126 and exit-127 binaries permanently unsupported without crash-retry loops', async () => {
      const dir = makeTempDir('qwen-worker-perm-');
      const release = acquireSessionScannerWorkerMode();
      try {
        for (const exitCode of [126, 127]) {
          const bin = path.join(dir, `fail-${exitCode}.sh`);
          writeExecutableScript(bin, `#!/bin/sh\nexit ${exitCode}\n`);

          const first = await runSessionScannerWorker({
            binaryPath: bin,
            op: 'scan-catalog',
            args: [dir],
          });
          expect(first).toEqual({
            kind: 'fallback',
            reason: 'permanent_spawn_error',
          });
          const stats1 = getWorkerStats(bin);
          expect(stats1?.unsupported).toBe(true);
          expect(stats1?.consecutiveCrashes).toBe(0);
          expect(stats1?.spawnCount).toBe(1);

          const second = await runSessionScannerWorker({
            binaryPath: bin,
            op: 'scan-catalog',
            args: [dir],
          });
          expect(second).toEqual({ kind: 'fallback', reason: 'unsupported' });
          expect(getWorkerStats(bin)?.spawnCount).toBe(1);
        }
      } finally {
        release();
      }
    });

    it('falls back on request_too_large before sending and fails fast on id=0 protocol errors', async () => {
      const dir = makeTempDir('qwen-worker-reqcap-');
      const fakeBin = path.join(dir, 'proto-worker.mjs');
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
  if (req.op === 'shutdown') process.exit(0);
  if (req.args?.[0] === 'emit-id0-error') {
    process.stdout.write(JSON.stringify({
      id: 0,
      type: 'error',
      code: 'invalid_request',
      exitCode: 2,
      message: 'request line exceeds limit',
    }) + '\\n');
    return;
  }
  process.stdout.write(JSON.stringify({ id: req.id, type: 'ok', stdout: 'ok' }) + '\\n');
});
`,
      );

      setSessionScannerWorkerConfigForTesting({ maxRequestBytes: 200 });
      const release = acquireSessionScannerWorkerMode();
      try {
        const ok1 = await runSessionScannerWorker({
          binaryPath: fakeBin,
          op: 'scan-catalog',
          args: ['small'],
        });
        expect(ok1).toEqual({ kind: 'ok', stdout: 'ok' });
        const pid1 = getWorkerStats(fakeBin)?.pid;
        expect(pid1).toBeTruthy();

        // Oversized request is rejected client-side without touching the live worker.
        const oversized = await runSessionScannerWorker({
          binaryPath: fakeBin,
          op: 'scan-catalog',
          args: ['x'.repeat(250)],
        });
        expect(oversized).toEqual({
          kind: 'fallback',
          reason: 'request_too_large',
        });
        expect(getWorkerStats(fakeBin)?.pid).toBe(pid1);
        expect(getWorkerStats(fakeBin)?.consecutiveCrashes).toBe(0);

        // An unexpected id=0 error frame fails the in-flight request immediately instead of hanging 30s.
        const t0 = Date.now();
        const protoErr = await runSessionScannerWorker({
          binaryPath: fakeBin,
          op: 'scan-catalog',
          args: ['emit-id0-error'],
          timeoutMs: 10_000,
        });
        expect(protoErr).toEqual({
          kind: 'fallback',
          reason: 'protocol_error',
        });
        expect(Date.now() - t0).toBeLessThan(2_000);
      } finally {
        release();
      }
    });

    it('rejects a malformed chunk-then-ok sequence as protocol_error instead of silently dropping chunks', async () => {
      const dir = makeTempDir('qwen-worker-chunk-ok-');
      const badBin = path.join(dir, 'chunk-then-ok.mjs');
      writeExecutableScript(
        badBin,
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
  if (req.op === 'shutdown') process.exit(0);
  process.stdout.write(JSON.stringify({ id: req.id, type: 'chunk', data: 'prefix-' }) + '\\n');
  process.stdout.write(JSON.stringify({ id: req.id, type: 'ok', stdout: 'tail-only' }) + '\\n');
});
`,
      );

      const release = acquireSessionScannerWorkerMode();
      try {
        const res = await runSessionScannerWorker({
          binaryPath: badBin,
          op: 'scan-catalog',
          args: [dir],
        });
        expect(res).toEqual({ kind: 'fallback', reason: 'protocol_error' });
        expect(
          getWorkerStats(badBin)?.consecutiveCrashes,
        ).toBeGreaterThanOrEqual(1);
      } finally {
        release();
      }
    });

    it('falls back cleanly on handshake_timeout so slow startup still succeeds via one-shot', async () => {
      const dir = makeTempDir('qwen-worker-hs-');
      const bin = path.join(dir, 'slow-handshake.mjs');
      writeExecutableScript(
        bin,
        `#!${process.execPath}
if (process.argv[2] === 'worker') {
  setInterval(() => {}, 10_000);
} else {
  process.stdout.write(JSON.stringify({ version: 1, truncated: false, entries: [] }) + '\\n');
}
`,
      );

      setSessionScannerWorkerConfigForTesting({ handshakeTimeoutMs: 80 });
      const release = acquireSessionScannerWorkerMode();
      try {
        const res = await scanCatalogWithRust(dir, { binaryPath: bin });
        expect(res).toEqual({ truncated: false, entries: [] });
        expect(getWorkerStats(bin)?.consecutiveCrashes).toBe(1);

        // Pin the classification itself: a handshake stall must be reported as
        // handshake_timeout (which still falls back), never as an execution
        // timeout (which callers settle without a second one-shot attempt).
        const direct = await runSessionScannerWorker({
          binaryPath: bin,
          op: 'scan-catalog',
          args: [dir],
        });
        expect(direct.kind).toBe('fallback');
        expect(direct.kind === 'fallback' ? direct.reason : undefined).toMatch(
          /^(handshake_timeout|backoff)$/,
        );
        expect(direct.kind === 'fallback' ? direct.reason : undefined).not.toBe(
          'timeout',
        );
      } finally {
        release();
      }
    });

    it('reports handshake_timeout on the first stalled handshake', async () => {
      const dir = makeTempDir('qwen-worker-hs-reason-');
      const bin = path.join(dir, 'stalled-handshake.mjs');
      writeExecutableScript(
        bin,
        `#!${process.execPath}
setInterval(() => {}, 10_000);
`,
      );

      setSessionScannerWorkerConfigForTesting({ handshakeTimeoutMs: 80 });
      const release = acquireSessionScannerWorkerMode();
      try {
        const res = await runSessionScannerWorker({
          binaryPath: bin,
          op: 'scan-catalog',
          args: [dir],
        });
        expect(res).toEqual({
          kind: 'fallback',
          reason: 'handshake_timeout',
        });
      } finally {
        release();
      }
    });

    it('replays only unseen keys to one-shot when a streaming worker crashes mid-batch with onResult', async () => {
      const dir = makeTempDir('qwen-worker-stream-replay-');
      const oneShotKeysLog = path.join(dir, 'oneshot-keys.log');
      const bin = path.join(dir, 'partial-crash-pt.mjs');
      writeExecutableScript(
        bin,
        `#!${process.execPath}
import fs from 'node:fs';
import readline from 'node:readline';

const sub = process.argv[2];
if (sub === 'worker') {
  process.stdout.write(JSON.stringify({
    id: 0,
    type: 'ready',
    version: 1,
    sourceSha256: 'test',
    poolThreads: 1,
    capabilities: ['scan-prompt-time'],
  }) + '\\n');
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', (line) => {
    if (!line.trim()) return;
    const req = JSON.parse(line);
    if (req.op === 'shutdown') process.exit(0);
    // Stream header + first file only, then crash before the second file or done.
    const partial =
      JSON.stringify({ version: 1, type: 'header' }) + '\\n' +
      JSON.stringify({
        type: 'result',
        key: 'k1',
        status: 'ok',
        lastUserPromptAt: '2026-12-12T00:00:00.000Z',
        leafUuid: 'leaf-1',
        firstRecordOwner: { kind: 'session', sessionId: '11111111-1111-4111-8111-111111111101' },
        prefixSha256: 'a'.repeat(64),
        estimatedBytes: 12,
      }) + '\\n';
    process.stdout.write(JSON.stringify({ id: req.id, type: 'chunk', data: partial }) + '\\n', () => {
      process.exit(1);
    });
  });
} else if (sub === 'scan-prompt-time') {
  let raw = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (c) => { raw += c; });
  process.stdin.on('end', () => {
    const reqs = raw.trim().split('\\n').filter(Boolean).map((l) => JSON.parse(l));
    fs.writeFileSync(${JSON.stringify(oneShotKeysLog)}, JSON.stringify(reqs.map((r) => r.key)));
    process.stdout.write(JSON.stringify({ version: 1, type: 'header' }) + '\\n');
    for (const r of reqs) {
      process.stdout.write(JSON.stringify({
        type: 'result',
        key: r.key,
        status: 'ok',
        lastUserPromptAt: '2026-12-12T01:00:00.000Z',
        leafUuid: 'leaf-2',
        firstRecordOwner: { kind: 'session', sessionId: r.expectedSessionId },
        prefixSha256: 'b'.repeat(64),
        estimatedBytes: 24,
      }) + '\\n');
    }
    process.stdout.write(JSON.stringify({ type: 'done' }) + '\\n');
  });
}
`,
      );

      const release = acquireSessionScannerWorkerMode();
      try {
        const received: Array<{ key: string; ts: string | undefined }> = [];
        const res = await scanSessionPromptTimesBatchWithRust(
          [
            {
              key: 'k1',
              filePath: path.join(dir, 'a.jsonl'),
              expectedSessionId: '11111111-1111-4111-8111-111111111101',
              expectedSize: 10,
            },
            {
              key: 'k2',
              filePath: path.join(dir, 'b.jsonl'),
              expectedSessionId: '11111111-1111-4111-8111-111111111102',
              expectedSize: 10,
            },
          ],
          {
            binaryPath: bin,
            maxLineBytes: 1024 * 1024,
            maxIndexBytes: 16 * 1024 * 1024,
            onResult: (item) => {
              received.push({
                key: item.key,
                ts: item.status === 'ok' ? item.lastUserPromptAt : undefined,
              });
            },
          },
        );
        expect(res).toBeDefined();
        expect(received).toEqual([
          { key: 'k1', ts: '2026-12-12T00:00:00.000Z' },
          { key: 'k2', ts: '2026-12-12T01:00:00.000Z' },
        ]);
        // One-shot fallback only scanned the unseen key k2 — never re-scanned or double-delivered k1.
        expect(JSON.parse(fs.readFileSync(oneShotKeysLog, 'utf8'))).toEqual([
          'k2',
        ]);
      } finally {
        release();
      }
    });

    it('replays only unseen artifact keys to one-shot when the worker crashes mid-batch', async () => {
      const dir = makeTempDir('qwen-worker-artifact-replay-');
      const oneShotKeysLog = path.join(dir, 'oneshot-artifact-keys.log');
      const bin = path.join(dir, 'partial-crash-artifacts.mjs');
      writeExecutableScript(
        bin,
        `#!${process.execPath}
import fs from 'node:fs';
import readline from 'node:readline';

const sub = process.argv[2];
if (sub === 'worker') {
  process.stdout.write(JSON.stringify({
    id: 0,
    type: 'ready',
    version: 1,
    sourceSha256: 'test',
    poolThreads: 1,
    capabilities: ['scan-artifacts'],
  }) + '\\n');
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', (line) => {
    if (!line.trim()) return;
    const req = JSON.parse(line);
    if (req.op === 'shutdown') process.exit(0);
    // Deliver a1 only, then crash before a2 or the done frame.
    const partial =
      JSON.stringify({ version: 1, type: 'header' }) + '\\n' +
      JSON.stringify({ type: 'result', key: 'a1', status: 'changed' }) + '\\n';
    process.stdout.write(JSON.stringify({ id: req.id, type: 'chunk', data: partial }) + '\\n', () => {
      process.exit(1);
    });
  });
} else if (sub === 'scan-artifacts') {
  let raw = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (c) => { raw += c; });
  process.stdin.on('end', () => {
    const reqs = raw.trim().split('\\n').filter(Boolean).map((l) => JSON.parse(l));
    fs.writeFileSync(${JSON.stringify(oneShotKeysLog)}, JSON.stringify(reqs.map((r) => r.key)));
    process.stdout.write(JSON.stringify({ version: 1, type: 'header' }) + '\\n');
    for (const r of reqs) {
      process.stdout.write(JSON.stringify({ type: 'result', key: r.key, status: 'changed' }) + '\\n');
    }
    process.stdout.write(JSON.stringify({ type: 'done' }) + '\\n');
  });
}
`,
      );

      const release = acquireSessionScannerWorkerMode();
      try {
        const received: string[] = [];
        const res = await scanSessionArtifactsBatchWithRust(
          [
            {
              key: 'a1',
              filePath: path.join(dir, 'a.jsonl'),
              expectedSessionId: '11111111-1111-4111-8111-111111111101',
              expectedSize: 10,
            },
            {
              key: 'a2',
              filePath: path.join(dir, 'b.jsonl'),
              expectedSessionId: '11111111-1111-4111-8111-111111111102',
              expectedSize: 10,
            },
          ],
          {
            binaryPath: bin,
            maxLineBytes: 1024 * 1024,
            maxRetainedBytes: 16 * 1024 * 1024,
            onResult: (item) => {
              received.push(item.key);
            },
          },
        );
        expect(res).toBeDefined();
        expect(received).toEqual(['a1', 'a2']);
        // The one-shot replay must receive only the unseen key a2.
        expect(JSON.parse(fs.readFileSync(oneShotKeysLog, 'utf8'))).toEqual([
          'a2',
        ]);
      } finally {
        release();
      }
    });

    it('classifies a same-tick sibling as backoff while a failed start is still settling', async () => {
      const dir = makeTempDir('qwen-worker-backoff-race-');
      // A NUL in the path makes spawn() throw synchronously, so the crash
      // backoff and the still-settling start promise coexist in one tick.
      // ensureReady() would hand that sibling the in-flight start and report
      // spawn_error; the outer gate is what keeps the reason backoff.
      const badBin = path.join(dir, 'bad\u0000bin');
      const release = acquireSessionScannerWorkerMode();
      try {
        const first = runSessionScannerWorker({
          binaryPath: badBin,
          op: 'scan-catalog',
          args: [dir],
        });
        const second = runSessionScannerWorker({
          binaryPath: badBin,
          op: 'scan-catalog',
          args: [dir],
        });
        expect(await first).toEqual({
          kind: 'fallback',
          reason: 'spawn_error',
        });
        expect(await second).toEqual({ kind: 'fallback', reason: 'backoff' });
        const stats = getWorkerStats(badBin);
        expect(stats?.spawnCount).toBe(1);
        expect(stats?.consecutiveCrashes).toBe(1);
      } finally {
        release();
      }
    });

    it.skipIf(!nativeBinary)(
      'bypasses worker for lone UTF-16 surrogates without killing the healthy worker while allowing valid surrogate pairs',
      async () => {
        const dir = makeTempDir('qwen-worker-surrogate-');
        const emojiDir = path.join(dir, 'chats-🚀');
        fs.mkdirSync(emojiDir, { recursive: true });

        const release = acquireSessionScannerWorkerMode();
        try {
          const first = await runSessionScannerWorker({
            binaryPath: nativeBinary!,
            op: 'scan-catalog',
            args: [emojiDir],
          });
          expect(first.kind).toBe('ok');
          const pid1 = getWorkerStats(nativeBinary!)?.pid;
          expect(pid1).toBeTruthy();

          // Lone high surrogate and lone low surrogate must fall back client-side without killing worker.
          const loneHigh = await runSessionScannerWorker({
            binaryPath: nativeBinary!,
            op: 'scan-catalog',
            args: [`${dir}/\ud800bad`],
          });
          const loneLow = await runSessionScannerWorker({
            binaryPath: nativeBinary!,
            op: 'scan-catalog',
            args: [`${dir}/\udc00bad`],
          });
          expect(loneHigh).toEqual({ kind: 'fallback', reason: 'unsupported' });
          expect(loneLow).toEqual({ kind: 'fallback', reason: 'unsupported' });

          // Healthy worker is untouched (same PID, 0 crashes) and continues serving valid requests.
          const after = await runSessionScannerWorker({
            binaryPath: nativeBinary!,
            op: 'scan-catalog',
            args: [emojiDir],
          });
          expect(after.kind).toBe('ok');
          const stats = getWorkerStats(nativeBinary!);
          expect(stats?.pid).toBe(pid1);
          expect(stats?.consecutiveCrashes).toBe(0);
          expect(stats?.spawnCount).toBe(1);
        } finally {
          release();
        }
      },
    );
  },
);
