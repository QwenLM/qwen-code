/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ChatRecord } from './chatRecordingService.js';
import {
  admitSessionScan,
  clearSessionScanGateForBinary,
} from './session-scan-gate.js';
import { resetSessionScannerCacheForTesting } from './session-scanner.js';
import {
  resetSessionSearchScannerForTesting,
  resetSessionSearchTextBuildForTesting,
  searchSessionContentInDir,
  setSearchTotalTimeoutForTesting,
  setSessionSearchSpawnForTesting,
  setSessionSearchTextBuildForTesting,
  type SessionSearchSpawn,
} from './session-search-scanner.js';
import { SessionService } from './sessionService.js';

let tmpRoot: string;
let runtimeBaseDir: string;
let cwd: string;
let chatsDir: string;

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'session-search-done-'));
  runtimeBaseDir = path.join(tmpRoot, 'runtime');
  cwd = path.join(runtimeBaseDir, 'workspace');
  fs.mkdirSync(cwd, { recursive: true });
  const service = new SessionService(cwd, { runtimeBaseDir });
  type Privates = { getChatsDirForState: (s: 'active') => string };
  chatsDir = (service as unknown as Privates).getChatsDirForState('active');
  fs.mkdirSync(chatsDir, { recursive: true });
});

afterEach(() => {
  vi.unstubAllEnvs();
  resetSessionScannerCacheForTesting();
  resetSessionSearchScannerForTesting();
  resetSessionSearchTextBuildForTesting();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

function writeFixtureSession(sessionId: string): {
  file: string;
  stat: fs.BigIntStats;
} {
  const record: ChatRecord = {
    parentUuid: null,
    sessionId,
    timestamp: '2026-12-04T00:00:00.000Z',
    type: 'user',
    cwd,
    version: 'test',
    uuid: 'u-done',
    message: { role: 'user', parts: [{ text: 'done-needle' }] },
  };
  const file = path.join(chatsDir, `${sessionId}.jsonl`);
  fs.writeFileSync(file, `${JSON.stringify(record)}\n`, 'utf8');
  fs.utimesSync(
    file,
    new Date('2026-12-04T01:00:00Z'),
    new Date('2026-12-04T01:00:00Z'),
  );
  return { file, stat: fs.statSync(file, { bigint: true }) };
}

it('keeps done hits complete when the helper hangs on exit, and still arms cooldown on repeat hangs', async () => {
  const sessionId = '660e8400-e29b-41d4-a716-446655440001';
  const { stat } = writeFixtureSession(sessionId);
  const fakeBin = path.join(runtimeBaseDir, 'done-forever-helper');
  fs.writeFileSync(fakeBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const resolvedBin = fs.realpathSync(fakeBin);
  clearSessionScanGateForBinary(resolvedBin);
  setSessionSearchTextBuildForTesting(false);
  vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SCAN', '');
  vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SEARCH', '');
  vi.stubEnv('QWEN_SESSION_SEARCH_MIN_FILES', '0');
  const realSetTimeout = globalThis.setTimeout;
  const waitUntil = async <T>(
    check: () => T | undefined,
    label: string,
    timeoutMs = 10_000,
  ): Promise<T> => {
    const deadline = performance.now() + timeoutMs;
    for (;;) {
      const value = check();
      if (value !== undefined) return value;
      if (performance.now() >= deadline) {
        throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
      }
      await new Promise<void>((resolve) => realSetTimeout(resolve, 10));
    }
  };
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  try {
    setSearchTotalTimeoutForTesting(5_000);
    const killed = vi.fn();
    let mode: 'hang' | 'clean' = 'hang';
    let lastStdout!: PassThrough;
    setSessionSearchSpawnForTesting((() => {
      const child = new EventEmitter();
      const stdout = new PassThrough();
      lastStdout = stdout;
      Object.assign(child, {
        stdout,
        stdin: new PassThrough(),
        killed: false,
        exitCode: null,
        signalCode: null,
        kill: (sig?: NodeJS.Signals) => {
          killed();
          Object.assign(child, {
            killed: true,
            signalCode: sig ?? 'SIGTERM',
          });
          stdout.end();
          child.emit('exit', null, sig ?? 'SIGTERM');
          child.emit('close', null, sig ?? 'SIGTERM');
          return true;
        },
      });
      queueMicrotask(() => {
        stdout.write('{"version":1,"type":"header"}\n');
        stdout.write(
          JSON.stringify({
            type: 'match',
            name: `${sessionId}.jsonl`,
            sessionId,
            cwd,
            lineOffset: 0,
            lineLength: Number(stat.size) - 1,
            fileSize: Number(stat.size),
            dev: String(stat.dev),
            ino: String(stat.ino),
          }) + '\n',
        );
        if (mode === 'clean') {
          stdout.write('{"type":"done"}\n');
          stdout.end();
          Object.assign(child, { exitCode: 0 });
          child.emit('close', 0, null);
        }
      });
      return child;
    }) as unknown as SessionSearchSpawn);

    const runHungSearch = async () => {
      let confirm!: () => void;
      const confirmed = new Promise<void>((resolve) => {
        confirm = resolve;
      });
      const promise = searchSessionContentInDir({
        chatsDir,
        query: 'done-needle',
        belongsToProject: async () => true,
        binaryPath: fakeBin,
        searchOptions: { onHit: confirm },
      });
      await confirmed;
      lastStdout.write('{"type":"done"}\n');
      await waitUntil(
        () => (vi.getTimerCount() === 1 ? true : undefined),
        'done to clear total scan budget',
      );
      // Total budget (5s) was cleared on `done`; inactivity watchdog kills at 30s.
      await vi.advanceTimersByTimeAsync(5_000);
      return { promise };
    };

    // First exit hang: result stays complete, single transient does not arm cooldown yet.
    const first = await runHungSearch();
    expect(killed).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(25_000);
    expect(killed).toHaveBeenCalledTimes(1);
    expect(await first.promise).toEqual({
      hits: [{ sessionId, snippet: 'done-needle' }],
      timedOut: false,
    });
    const probeAfterOne = admitSessionScan(
      resolvedBin,
      'search-sessions',
      chatsDir,
    );
    expect(probeAfterOne).toBeDefined();
    probeAfterOne?.release();

    // Second consecutive exit hang: result is still complete, and the gate now
    // arms the cooldown so subsequent searches do not burn another 30s exit stall.
    const second = await runHungSearch();
    expect(killed).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(25_000);
    expect(killed).toHaveBeenCalledTimes(2);
    expect(await second.promise).toEqual({
      hits: [{ sessionId, snippet: 'done-needle' }],
      timedOut: false,
    });
    expect(
      admitSessionScan(resolvedBin, 'search-sessions', chatsDir),
    ).toBeUndefined();

    // Once cooldown expires, a clean detached recovery probe still clears it.
    mode = 'clean';
    await vi.advanceTimersByTimeAsync(61_000);
    const recovered = await searchSessionContentInDir({
      chatsDir,
      query: 'done-needle',
      belongsToProject: async () => true,
      binaryPath: fakeBin,
    });
    expect(recovered.hits).toEqual([{ sessionId, snippet: 'done-needle' }]);
    // The detached probe can still be waiting for real file I/O; poll on the
    // real clock so fake timers are not advanced while waiting.
    const postRecovery = await waitUntil(
      () => admitSessionScan(resolvedBin, 'search-sessions', chatsDir),
      'detached recovery probe to settle',
    );
    expect(postRecovery?.background).toBe(false);
    postRecovery?.release();
  } finally {
    vi.useRealTimers();
  }
});
