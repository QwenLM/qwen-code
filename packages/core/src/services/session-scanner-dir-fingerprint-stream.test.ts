/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  fingerprintCatalogDirWithRust,
  resetSessionScannerCacheForTesting,
  setSessionScannerExecFileForTesting,
  type SessionScannerExecFile,
} from './session-scanner.js';

const scannerLoggerMocks = vi.hoisted(() => ({ debug: vi.fn() }));

vi.mock('../utils/debugLogger.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../utils/debugLogger.js')>();
  return {
    ...actual,
    createDebugLogger: (tag?: string) => {
      const logger = actual.createDebugLogger(tag);
      if (tag !== 'SESSION_SCANNER') return logger;
      return {
        ...logger,
        debug: (...args: unknown[]) => {
          scannerLoggerMocks.debug(...args);
          logger.debug(...args);
        },
      };
    },
  };
});

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function header(entryCount: number): string {
  return JSON.stringify({
    version: 1,
    kind: 'fingerprinted',
    dirDev: 1,
    dirIno: 2,
    dirMtimeMs: 3,
    dirCtimeMs: 4,
    entryCount,
  });
}

function tuple(i: number): string {
  return JSON.stringify([`s-${i}.jsonl`, 10 + i, i, 1000 + i, 1000 + i]);
}

function ndjson(entryCount: number): string {
  const lines = [header(entryCount)];
  for (let i = 0; i < entryCount; i += 1) lines.push(tuple(i));
  return lines.join('\n') + '\n';
}

function respondWith(stdout: string): { calls: () => number } {
  let calls = 0;
  setSessionScannerExecFileForTesting(((
    _file: string,
    _args: readonly string[],
    _opts: unknown,
    cb: (err: Error | null, out: string, stderr: string) => void,
  ) => {
    calls += 1;
    cb(null, stdout, '');
    return {};
  }) as unknown as SessionScannerExecFile);
  return { calls: () => calls };
}

function fakeBin(dir: string): void {
  const bin = path.join(dir, 'fake-scanner');
  fs.writeFileSync(bin, '#!/bin/sh\n', { mode: 0o755 });
  vi.stubEnv('QWEN_SESSION_SCAN_BIN', bin);
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  resetSessionScannerCacheForTesting();
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('dir-fingerprint NDJSON streaming and unsupported negative cache', () => {
  it('yields macrotasks between entry batches so timers and immediates still run', async () => {
    const dir = makeTempDir('qwen-fp-stream-');
    fakeBin(dir);
    // 5000 entries at a 2000-entry batch means at least two yields.
    respondWith(ndjson(5000));

    let immediateFired = false;
    let timerFired = false;
    // Cross the 1ms timer floor so the timeout is genuinely armed.
    const busyUntil = Date.now() + 3;
    while (Date.now() < busyUntil) {
      /* busy wait */
    }
    setImmediate(() => {
      immediateFired = true;
    });
    setTimeout(() => {
      timerFired = true;
    }, 1);

    const res = await fingerprintCatalogDirWithRust(dir);
    expect(res?.kind).toBe('fingerprinted');
    expect(res?.kind === 'fingerprinted' && res.entries.length).toBe(5000);
    expect(immediateFired).toBe(true);
    expect(timerFired).toBe(true);
  });

  it('fails closed on the pre-streaming single-array shape and on count/extra-line drift', async () => {
    const dir = makeTempDir('qwen-fp-shape-');
    fakeBin(dir);

    const legacy = JSON.stringify({
      version: 1,
      kind: 'fingerprinted',
      dirDev: 1,
      dirIno: 2,
      dirMtimeMs: 3,
      dirCtimeMs: 4,
      entries: [[`a.jsonl`, 1, 2, 3, 4]],
    });
    const observed: Array<[string, boolean]> = [];
    for (const [label, payload] of [
      ['legacy array shape', legacy + '\n'],
      ['count too high', ndjson(3).replace('"entryCount":3', '"entryCount":4')],
      ['trailing junk', ndjson(1) + 'not-json\n'],
      ['truncated tuple', header(1) + '\n["a.jsonl",1,2,3]\n'],
      ['bad tuple json', header(1) + '\n{oops}\n'],
      ['negative count', header(-1) + '\n'],
    ] as const) {
      respondWith(payload);
      const res = await fingerprintCatalogDirWithRust(dir);
      observed.push([label, res === undefined]);
    }
    expect(observed).toEqual(observed.map(([label]) => [label, true]));
  });

  it('remembers unsupported per directory state and retries once the directory changes', async () => {
    const dir = makeTempDir('qwen-fp-negative-');
    fakeBin(dir);
    const stub = respondWith(
      JSON.stringify({ version: 1, kind: 'unsupported' }) + '\n',
    );

    expect(await fingerprintCatalogDirWithRust(dir)).toBeUndefined();
    expect(stub.calls()).toBe(1);
    // Same directory state: no respawn, no re-enumeration.
    expect(await fingerprintCatalogDirWithRust(dir)).toBeUndefined();
    expect(stub.calls()).toBe(1);

    // A create changes the directory clocks, so the next call must retry.
    // Those clocks are coarse (~1ms on this kernel) and only advance when the
    // directory is modified, so a create in the same tick as the cached stat
    // leaves the stamp unchanged forever. Create until the stamp moves.
    const mtimeBefore = fs.statSync(dir).mtimeMs;
    const deadline = Date.now() + 2000;
    let attempt = 0;
    while (fs.statSync(dir).mtimeMs === mtimeBefore && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      fs.writeFileSync(path.join(dir, `new-${attempt}.jsonl`), '{}\n');
      attempt += 1;
    }
    expect(fs.statSync(dir).mtimeMs).not.toBe(mtimeBefore);
    expect(await fingerprintCatalogDirWithRust(dir)).toBeUndefined();
    expect(stub.calls()).toBe(2);
  });

  it('does not negative-cache other kinds', async () => {
    const dir = makeTempDir('qwen-fp-noncache-');
    fakeBin(dir);
    // An unknown kind reaches the same fall-through as `unsupported`, so it
    // pins that only `unsupported` is remembered. `stat_failed` returns earlier
    // and cannot discriminate this.
    const unknown = respondWith(
      JSON.stringify({ version: 1, kind: 'mystery' }) + '\n',
    );
    for (let i = 0; i < 3; i += 1) {
      expect(await fingerprintCatalogDirWithRust(dir)).toBeUndefined();
    }
    expect(unknown.calls()).toBe(3);

    const statFailed = respondWith(
      JSON.stringify({
        version: 1,
        kind: 'stat_failed',
        dirDev: 1,
        dirIno: 2,
      }) + '\n',
    );
    for (let i = 0; i < 3; i += 1) {
      expect(await fingerprintCatalogDirWithRust(dir)).toEqual({
        kind: 'stat_failed',
        dirDev: 1,
        dirIno: 2,
      });
    }
    expect(statFailed.calls()).toBe(3);
  });

  it('evicts only the oldest unsupported directory once the cache is full', async () => {
    const root = makeTempDir('qwen-fp-cap-');
    fakeBin(root);
    const stub = respondWith(
      JSON.stringify({ version: 1, kind: 'unsupported' }) + '\n',
    );
    const dirs = Array.from({ length: 257 }, (_, i) => {
      const dir = path.join(root, `d-${i}`);
      fs.mkdirSync(dir);
      return dir;
    });
    for (const dir of dirs) {
      expect(await fingerprintCatalogDirWithRust(dir)).toBeUndefined();
    }
    expect(stub.calls()).toBe(257);

    // 257 distinct states through a 256-entry cache evict exactly one: the
    // oldest. The second-oldest and the newest must still be remembered, which
    // is what pins the cap itself rather than just "some eviction happens".
    await fingerprintCatalogDirWithRust(dirs[1]);
    expect(stub.calls()).toBe(257);
    await fingerprintCatalogDirWithRust(dirs[256]);
    expect(stub.calls()).toBe(257);
    await fingerprintCatalogDirWithRust(dirs[0]);
    expect(stub.calls()).toBe(258);
  });

  it('honours an abort signal between entry batches and leaves the helper usable', async () => {
    const dir = makeTempDir('qwen-fp-abort-');
    fakeBin(dir);
    respondWith(ndjson(5000));
    const controller = new AbortController();
    const reason = new Error('aborted mid-parse');
    // Queued before the call, so it lands after the first batch's yield is
    // scheduled but before that yield resumes: the parse is already underway.
    setImmediate(() => controller.abort(reason));
    await expect(
      fingerprintCatalogDirWithRust(dir, { signal: controller.signal }),
    ).rejects.toBe(reason);

    // The helper answered before the abort, so the admission slot is already
    // settled: cancelling mid-parse must not block the next capture.
    const after = await fingerprintCatalogDirWithRust(dir);
    expect(after?.kind).toBe('fingerprinted');
    expect(after?.kind === 'fingerprinted' && after.entries.length).toBe(5000);
  });

  it('names the gate that rejected a payload instead of failing silently', async () => {
    const dir = makeTempDir('qwen-fp-gates-');
    fakeBin(dir);
    const legacy = JSON.stringify({
      version: 1,
      kind: 'fingerprinted',
      dirDev: 1,
      dirIno: 2,
      dirMtimeMs: 3,
      dirCtimeMs: 4,
      entries: [['a.jsonl', 1, 2, 3, 4]],
    });
    // A silent fallback is indistinguishable in the field from a missing
    // helper or a below-threshold skip, so each rejection must name its gate.
    const expectGate = (gate: string) => {
      const logged = scannerLoggerMocks.debug.mock.calls.map((call) =>
        String(call[0]),
      );
      expect(
        logged.some((line) => line.includes(`gate=${gate}`)),
        `expected a debug line naming gate=${gate}, got ${JSON.stringify(logged)}`,
      ).toBe(true);
    };
    for (const [gate, payload] of [
      ['header-json', 'not json\n'],
      ['header-shape', 'null\n'],
      ['version', JSON.stringify({ version: 2, kind: 'fingerprinted' }) + '\n'],
      [
        'state-identity',
        JSON.stringify({ version: 1, kind: 'oversized' }) + '\n',
      ],
      ['kind:mystery', JSON.stringify({ version: 1, kind: 'mystery' }) + '\n'],
      ['header-fields', legacy + '\n'],
      ['tuple-json', header(1) + '\n{oops}\n'],
      ['tuple-arity', header(1) + '\n["a.jsonl",1,2,3,4,5]\n'],
      ['tuple-types', header(1) + '\n["a.jsonl",1,"2",3,4]\n'],
      ['trailing-output', ndjson(1) + 'junk\n'],
    ] as const) {
      scannerLoggerMocks.debug.mockClear();
      respondWith(payload);
      expect(await fingerprintCatalogDirWithRust(dir)).toBeUndefined();
      expectGate(gate);
    }

    // The remaining three gates are not payload-shaped: an execution failure,
    // no resolvable helper at all, and a remembered `unsupported` directory.
    scannerLoggerMocks.debug.mockClear();
    setSessionScannerExecFileForTesting(((
      _file: string,
      _args: readonly string[],
      _opts: unknown,
      cb: (err: Error | null, out: string, stderr: string) => void,
    ) => {
      cb(new Error('helper exited non-zero'), '', '');
      return {};
    }) as unknown as SessionScannerExecFile);
    expect(await fingerprintCatalogDirWithRust(dir)).toBeUndefined();
    expectGate('exec-failed');

    scannerLoggerMocks.debug.mockClear();
    vi.stubEnv('QWEN_SESSION_SCAN_BIN', path.join(dir, 'absent-scanner'));
    resetSessionScannerCacheForTesting();
    expect(await fingerprintCatalogDirWithRust(dir)).toBeUndefined();
    expectGate('no-helper');

    fakeBin(dir);
    resetSessionScannerCacheForTesting();
    respondWith(JSON.stringify({ version: 1, kind: 'unsupported' }) + '\n');
    expect(await fingerprintCatalogDirWithRust(dir)).toBeUndefined();
    scannerLoggerMocks.debug.mockClear();
    expect(await fingerprintCatalogDirWithRust(dir)).toBeUndefined();
    expectGate('cached-unsupported');
  });
});
