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
import {
  resetPrCommandScannerForTesting,
  scanPrCommandsWithRust,
  setPrCommandScannerBinaryResolverForTesting,
} from './pr-command-scanner.js';
import { scanSessionPromptTimesBatchWithRust } from './session-prompt-time-scanner.js';
import {
  resetSessionScannerCacheForTesting,
  resolveSessionScanner,
  scanCatalogWithRust,
} from './session-scanner.js';
import {
  acquireSessionScannerWorkerMode,
  getSessionScannerWorkerStatsForTesting,
  isSessionScannerWorkerEnabled,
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

/**
 * Fake helper that streams `header` + one result frame in worker mode and then
 * exits 1, while its one-shot mode logs the keys it was asked to scan and
 * answers every one of them. `oneShotTemplate` uses __KEY__ / __SID__ slots.
 */
function writePartialCrashStreamingBin(
  bin: string,
  op: 'scan-prompt-time' | 'scan-artifacts',
  keysLog: string,
  firstResultLine: string,
  oneShotTemplate: string,
): void {
  writeExecutableScript(
    bin,
    `#!${process.execPath}
import fs from 'node:fs';
import readline from 'node:readline';
const sub = process.argv[2];
if (sub === 'worker') {
  process.stdout.write(JSON.stringify({
    id: 0, type: 'ready', version: 1, sourceSha256: 'test', poolThreads: 1,
    capabilities: [${JSON.stringify(op)}],
  }) + '\\n');
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', (line) => {
    if (!line.trim()) return;
    const req = JSON.parse(line);
    if (req.op === 'shutdown') process.exit(0);
    const partial =
      JSON.stringify({ version: 1, type: 'header' }) + '\\n' +
      ${JSON.stringify(firstResultLine)} + '\\n';
    process.stdout.write(JSON.stringify({ id: req.id, type: 'chunk', data: partial }) + '\\n', () => {
      process.exit(1);
    });
  });
} else if (sub === ${JSON.stringify(op)}) {
  let raw = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (c) => { raw += c; });
  process.stdin.on('end', () => {
    const reqs = raw.trim().split('\\n').filter(Boolean).map((l) => JSON.parse(l));
    fs.writeFileSync(${JSON.stringify(keysLog)}, JSON.stringify(reqs.map((r) => r.key)));
    process.stdout.write(JSON.stringify({ version: 1, type: 'header' }) + '\\n');
    for (const r of reqs) {
      process.stdout.write(${JSON.stringify(oneShotTemplate)}.split('__KEY__').join(r.key).split('__SID__').join(r.expectedSessionId) + '\\n');
    }
    process.stdout.write(JSON.stringify({ type: 'done' }) + '\\n');
  });
}
`,
  );
}

const PROMPT_TIME_FIRST_RESULT = JSON.stringify({
  type: 'result',
  key: 'k1',
  status: 'ok',
  lastUserPromptAt: '2026-12-12T00:00:00.000Z',
  leafUuid: 'leaf-1',
  firstRecordOwner: {
    kind: 'session',
    sessionId: '11111111-1111-4111-8111-111111111101',
  },
  prefixSha256: 'a'.repeat(64),
  estimatedBytes: 12,
});

const PROMPT_TIME_ONESHOT_TEMPLATE = JSON.stringify({
  type: 'result',
  key: '__KEY__',
  status: 'ok',
  lastUserPromptAt: '2026-12-12T01:00:00.000Z',
  leafUuid: 'leaf-2',
  firstRecordOwner: { kind: 'session', sessionId: '__SID__' },
  prefixSha256: 'b'.repeat(64),
  estimatedBytes: 24,
});

describe.skipIf(process.platform === 'win32')(
  'session-scanner persistent worker adversarial boundaries',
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

        // The crash above already armed backoff, so this sibling must be
        // classified backoff — and never as an execution timeout (which callers
        // settle without a second one-shot attempt). The exact
        // handshake_timeout reason is pinned by the sibling test below.
        const direct = await runSessionScannerWorker({
          binaryPath: bin,
          op: 'scan-catalog',
          args: [dir],
        });
        expect(direct).toEqual({ kind: 'fallback', reason: 'backoff' });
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

    it('replays the whole prompt-time batch to one-shot when the worker crashes mid-batch without onResult', async () => {
      const dir = makeTempDir('qwen-worker-pt-replay-map-');
      const keysLog = path.join(dir, 'oneshot-pt-keys.log');
      const bin = path.join(dir, 'partial-crash-pt-map.mjs');
      writePartialCrashStreamingBin(
        bin,
        'scan-prompt-time',
        keysLog,
        PROMPT_TIME_FIRST_RESULT,
        PROMPT_TIME_ONESHOT_TEMPLATE,
      );
      const release = acquireSessionScannerWorkerMode();
      try {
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
          },
        );
        expect(res).toBeDefined();
        expect([...res!.keys()].sort()).toEqual(['k1', 'k2']);
        // Without onResult the partial worker result is discarded and the whole
        // batch is replayed. Dropping the seenResultKeys clear makes the
        // one-shot handler treat k1 as a duplicate frame and abort the scan.
        expect(JSON.parse(fs.readFileSync(keysLog, 'utf8'))).toEqual([
          'k1',
          'k2',
        ]);
        const k1 = res!.get('k1');
        expect(k1?.status).toBe('ok');
        expect(k1?.status === 'ok' ? k1.lastUserPromptAt : undefined).toBe(
          '2026-12-12T01:00:00.000Z',
        );
      } finally {
        release();
      }
    });

    it('replays the whole artifact batch to one-shot when the worker crashes mid-batch without onResult', async () => {
      const dir = makeTempDir('qwen-worker-art-replay-map-');
      const keysLog = path.join(dir, 'oneshot-art-keys.log');
      const bin = path.join(dir, 'partial-crash-art-map.mjs');
      writePartialCrashStreamingBin(
        bin,
        'scan-artifacts',
        keysLog,
        JSON.stringify({ type: 'result', key: 'a1', status: 'changed' }),
        JSON.stringify({ type: 'result', key: '__KEY__', status: 'changed' }),
      );
      const release = acquireSessionScannerWorkerMode();
      try {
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
          },
        );
        expect(res).toBeDefined();
        expect([...res!.keys()].sort()).toEqual(['a1', 'a2']);
        expect(JSON.parse(fs.readFileSync(keysLog, 'utf8'))).toEqual([
          'a1',
          'a2',
        ]);
      } finally {
        release();
      }
    });

    it('rejects a worker stream the tail flush invalidates after the request already resolved', async () => {
      // The worker resolves kind:'ok', then stream.finish() flushes a trailing
      // unterminated frame that violates the envelope. The abort lands after
      // the request settled, so `!stream.invalid` is the only thing that stops
      // the arm handing back a truncated map as a complete scan. The one-shot
      // arm serves a distinguishable prompt so the assertion can tell which
      // arm produced the result.
      const dir = makeTempDir('qwen-worker-prcmd-tail-');
      const bin = path.join(dir, 'prcmd-tail.mjs');
      const files = [path.join(dir, 's0.jsonl')];
      writeExecutableScript(
        bin,
        `#!${process.execPath}
import readline from 'node:readline';
const sub = process.argv[2];
if (sub === 'worker') {
  process.stdout.write(JSON.stringify({
    id: 0, type: 'ready', version: 1, sourceSha256: 'test', poolThreads: 1,
    capabilities: ['scan-pr-commands'],
  }) + '\\n');
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', (line) => {
    if (!line.trim()) return;
    const req = JSON.parse(line);
    if (req.op === 'shutdown') process.exit(0);
    const body = JSON.stringify({ version: 1, type: 'header' }) + '\\n' +
      JSON.stringify({ type: 'file', idx: 0, status: 'ok', prompts: ['/worker'] }) + '\\n' +
      JSON.stringify({ type: 'done' }) + '\\n' +
      JSON.stringify({ type: 'file', idx: 0, status: 'skip' });
    process.stdout.write(JSON.stringify({ id: req.id, type: 'chunk', data: body }) + '\\n');
    process.stdout.write(JSON.stringify({ id: req.id, type: 'done' }) + '\\n');
  });
} else {
  let raw = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (c) => { raw += c; });
  process.stdin.on('end', () => {
    process.stdout.write(JSON.stringify({ version: 1, type: 'header' }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'file', idx: 0, status: 'ok', prompts: ['/one-shot'] }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'done' }) + '\\n');
  });
}
`,
      );
      setPrCommandScannerBinaryResolverForTesting(() => bin);
      const release = acquireSessionScannerWorkerMode();
      try {
        const res = await scanPrCommandsWithRust(files);
        // Pin that the worker actually served the request. A skipped worker
        // arm also falls back to one-shot and yields the same prompts, so the
        // result alone would stay green without ever reaching stream.invalid.
        expect(getWorkerStats(bin)?.completedRequests).toBe(1);
        expect(res?.get(files[0]!)).toEqual({
          status: 'ok',
          prompts: ['/one-shot'],
        });
      } finally {
        release();
        resetPrCommandScannerForTesting();
      }
    });

    it('maps skip/fallback/ok pr-command statuses identically in worker and one-shot mode and retires on exit 2', async () => {
      const dir = makeTempDir('qwen-worker-prcmd-status-');
      const bin = path.join(dir, 'prcmd-status.mjs');
      const files = [
        path.join(dir, 's0.jsonl'),
        path.join(dir, 's1.jsonl'),
        path.join(dir, 's2.jsonl'),
      ];
      // idx 0 skip, idx 1 fallback, idx 2 ok — the statuses the real helper
      // emits, deliberately delivered out of idx order so a handler that keys
      // by arrival position instead of `idx` mis-attributes the prompts.
      const frameFor = (idx: number): string => {
        if (idx === 0)
          return JSON.stringify({ type: 'file', idx, status: 'skip' });
        if (idx === 1)
          return JSON.stringify({ type: 'file', idx, status: 'fallback' });
        return JSON.stringify({
          type: 'file',
          idx,
          status: 'ok',
          prompts: ['/review 7'],
        });
      };
      const wireOrder = [2, 0, 1];
      writeExecutableScript(
        bin,
        `#!${process.execPath}
import readline from 'node:readline';
const frames = ${JSON.stringify(wireOrder.map(frameFor))};
const inOrder = ${JSON.stringify([0, 1, 2].map(frameFor))};
const sub = process.argv[2];
if (sub === 'worker') {
  process.stdout.write(JSON.stringify({
    id: 0, type: 'ready', version: 1, sourceSha256: 'test', poolThreads: 1,
    capabilities: ['scan-pr-commands'],
  }) + '\\n');
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', (line) => {
    if (!line.trim()) return;
    const req = JSON.parse(line);
    if (req.op === 'shutdown') process.exit(0);
    const body = JSON.stringify({ version: 1, type: 'header' }) + '\\n' +
      frames.join('\\n') + '\\n' + JSON.stringify({ type: 'done' }) + '\\n';
    process.stdout.write(JSON.stringify({ id: req.id, type: 'chunk', data: body }) + '\\n');
    process.stdout.write(JSON.stringify({ id: req.id, type: 'done' }) + '\\n');
  });
} else {
  let raw = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (c) => { raw += c; });
  process.stdin.on('end', () => {
    const n = raw.trim().split('\\n').filter(Boolean).length;
    process.stdout.write(JSON.stringify({ version: 1, type: 'header' }) + '\\n');
    for (let i = 0; i < n; i++) process.stdout.write(inOrder[i] + '\\n');
    process.stdout.write(JSON.stringify({ type: 'done' }) + '\\n');
  });
}
`,
      );
      setPrCommandScannerBinaryResolverForTesting(() => bin);
      const expected = new Map([
        [files[0]!, { status: 'skip' }],
        [files[1]!, { status: 'fallback' }],
        [files[2]!, { status: 'ok', prompts: ['/review 7'] }],
      ]);
      // One-shot arm first, with worker mode not held.
      expect(isSessionScannerWorkerEnabled()).toBe(false);
      const oneShot = await scanPrCommandsWithRust(files);
      expect(oneShot).toEqual(expected);

      const release = acquireSessionScannerWorkerMode();
      try {
        const worker = await scanPrCommandsWithRust(files);
        expect(worker).toEqual(expected);
        expect(getWorkerStats(bin)?.spawnCount).toBe(1);
        expect(getWorkerStats(bin)?.completedRequests).toBe(1);
      } finally {
        release();
        resetPrCommandScannerForTesting();
      }

      // Exit 2 is the legacy-helper signal: the worker arm falls back and the
      // one-shot arm retires the binary, so a second call must not respawn.
      const legacyDir = makeTempDir('qwen-worker-prcmd-exit2-');
      const legacyBin = path.join(legacyDir, 'legacy.sh');
      writeExecutableScript(legacyBin, '#!/bin/sh\nexit 2\n');
      setPrCommandScannerBinaryResolverForTesting(() => legacyBin);
      const release2 = acquireSessionScannerWorkerMode();
      try {
        expect(await scanPrCommandsWithRust(files)).toBeNull();
        const spawnsAfterFirst = getWorkerStats(legacyBin)?.spawnCount ?? 0;
        expect(await scanPrCommandsWithRust(files)).toBeNull();
        expect(getWorkerStats(legacyBin)?.spawnCount ?? 0).toBe(
          spawnsAfterFirst,
        );
      } finally {
        release2();
        resetPrCommandScannerForTesting();
      }
    });

    it('clears the crash streak and the backoff window on the first healthy completion', async () => {
      const dir = makeTempDir('qwen-worker-healthy-reset-');
      const counterFile = path.join(dir, 'requests.txt');
      fs.writeFileSync(counterFile, '0', 'utf8');
      const bin = path.join(dir, 'crash-then-serve.mjs');
      writeExecutableScript(
        bin,
        `#!${process.execPath}
import fs from 'node:fs';
import readline from 'node:readline';
process.stdout.write(JSON.stringify({
  id: 0, type: 'ready', version: 1, sourceSha256: 'test', poolThreads: 1,
  capabilities: ['scan-catalog'],
}) + '\\n');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.op === 'shutdown') process.exit(0);
  const n = Number(fs.readFileSync(${JSON.stringify(counterFile)}, 'utf8').trim());
  fs.writeFileSync(${JSON.stringify(counterFile)}, String(n + 1));
  if (n === 0) process.exit(1);
  process.stdout.write(JSON.stringify({
    id: req.id, type: 'ok',
    stdout: JSON.stringify({ version: 1, truncated: false, entries: [] }) + '\\n',
  }) + '\\n');
});
`,
      );
      setSessionScannerWorkerConfigForTesting({
        baseBackoffMs: 400,
        maxBackoffMs: 1_600,
        idleTimeoutMs: 60_000,
      });
      const release = acquireSessionScannerWorkerMode();
      try {
        const first = await runSessionScannerWorker({
          binaryPath: bin,
          op: 'scan-catalog',
          args: [dir],
        });
        expect(first).toEqual({ kind: 'fallback', reason: 'worker_exited' });
        const afterCrash = getWorkerStats(bin);
        expect(afterCrash?.consecutiveCrashes).toBe(1);
        expect(afterCrash!.restartBlockedUntil).toBeGreaterThan(Date.now());

        await new Promise((r) =>
          setTimeout(
            r,
            Math.max(20, afterCrash!.restartBlockedUntil - Date.now() + 25),
          ),
        );
        const served = await runSessionScannerWorker({
          binaryPath: bin,
          op: 'scan-catalog',
          args: [dir],
        });
        expect(served.kind).toBe('ok');
        // markHealthyCompletion must zero both, so the next crash starts from
        // the base window again instead of continuing the old streak.
        const afterServe = getWorkerStats(bin);
        expect(afterServe?.consecutiveCrashes).toBe(0);
        expect(afterServe?.restartBlockedUntil).toBe(0);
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
