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
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import type { ChatRecord } from './chatRecordingService.js';
import { resetSessionScannerCacheForTesting } from './session-scanner.js';
import {
  admitSessionScan,
  clearSessionScanGateForBinary,
} from './session-scan-gate.js';
import {
  resetSessionSearchScannerForTesting,
  searchSessionContentInDir,
  searchSessionsWithRust,
  setSearchTotalTimeoutForTesting,
  setSessionSearchSpawnForTesting,
  type SessionSearchSpawn,
} from './session-search-scanner.js';
import { SessionService } from './sessionService.js';

describe('session-search-scanner deadline & bounded-scan contract', () => {
  let tmpRoot: string;
  let runtimeBaseDir: string;
  let cwd: string;
  let service: SessionService;

  const SESSION_1 = '660e8400-e29b-41d4-a716-446655440001';
  const SESSION_2 = '660e8400-e29b-41d4-a716-446655440002';
  const SESSION_3 = '660e8400-e29b-41d4-a716-446655440003';

  beforeAll(() => {
    tmpRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), 'session-search-deadline-'),
    );
  });

  afterAll(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  beforeEach(() => {
    runtimeBaseDir = fs.mkdtempSync(path.join(tmpRoot, 'rt-'));
    cwd = path.join(runtimeBaseDir, 'workspace');
    fs.mkdirSync(cwd, { recursive: true });
    service = new SessionService(cwd, { runtimeBaseDir });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    resetSessionScannerCacheForTesting();
    resetSessionSearchScannerForTesting();
  });

  function chatsDir(): string {
    type Privates = { getChatsDirForState: (s: 'active') => string };
    const dir = (service as unknown as Privates).getChatsDirForState('active');
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  function writeRawSession(
    sessionId: string,
    rawBody: string,
    mtime?: Date,
  ): string {
    const filePath = path.join(chatsDir(), `${sessionId}.jsonl`);
    fs.writeFileSync(filePath, rawBody, 'utf8');
    if (mtime) fs.utimesSync(filePath, mtime, mtime);
    return filePath;
  }

  function makeRecord(
    sessionId: string,
    overrides: Partial<ChatRecord> & { uuid: string },
  ): ChatRecord {
    return {
      parentUuid: null,
      sessionId,
      timestamp: '2026-12-04T00:00:00.000Z',
      type: 'user',
      cwd,
      version: 'test',
      ...overrides,
    };
  }

  it('resets the inactivity deadline on stream progress and keeps partial hits on a silent 30s stall', async () => {
    const file1 = writeRawSession(
      SESSION_1,
      JSON.stringify(
        makeRecord(SESSION_1, {
          uuid: 'u1',
          message: { role: 'user', parts: [{ text: 'progress-needle one' }] },
        }),
      ) + '\n',
      new Date('2026-12-04T02:00:00Z'),
    );
    const file2 = writeRawSession(
      SESSION_2,
      JSON.stringify(
        makeRecord(SESSION_2, {
          uuid: 'u2',
          message: { role: 'user', parts: [{ text: 'progress-needle two' }] },
        }),
      ) + '\n',
      new Date('2026-12-04T01:00:00Z'),
    );
    const stat1 = fs.statSync(file1, { bigint: true });
    const stat2 = fs.statSync(file2, { bigint: true });
    const fakeBin = path.join(runtimeBaseDir, 'inactivity-helper');
    fs.writeFileSync(fakeBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      // 1. Helper streaming events every 20s (45s total > 30s) must succeed without timeout or JS rescan
      let killCalled = false;
      let stdout1!: PassThrough;
      let child1!: EventEmitter;
      const openSpy = vi.spyOn(fs.promises, 'open');
      const progressSpawn = (() => {
        child1 = new EventEmitter();
        stdout1 = new PassThrough();
        const stdin = new PassThrough();
        Object.assign(child1, {
          stdout: stdout1,
          stdin,
          killed: false,
          exitCode: null,
          signalCode: null,
          kill: () => {
            killCalled = true;
            Object.assign(child1, { killed: true });
            stdout1.end();
            child1.emit('close', null, 'SIGTERM');
            return true;
          },
        });
        return child1;
      }) as unknown as SessionSearchSpawn;

      setSessionSearchSpawnForTesting(progressSpawn);
      vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SCAN', '');
      vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SEARCH', '');
      vi.stubEnv('QWEN_SESSION_SEARCH_MIN_FILES', '0');

      const progressPromise = searchSessionContentInDir({
        chatsDir: chatsDir(),
        query: 'progress-needle',
        belongsToProject: async () => true,
        binaryPath: fakeBin,
      });

      const flushIo = async () => {
        for (let i = 0; i < 4; i++) {
          await new Promise<void>((r) => setImmediate(r));
        }
      };

      stdout1.write('{"version":1,"type":"header"}\n');
      await flushIo();
      await vi.advanceTimersByTimeAsync(20_000);
      stdout1.write(
        JSON.stringify({
          type: 'match',
          name: `${SESSION_1}.jsonl`,
          sessionId: SESSION_1,
          cwd,
          lineOffset: 0,
          lineLength: Number(stat1.size) - 1,
          fileSize: Number(stat1.size),
          dev: String(stat1.dev),
          ino: String(stat1.ino),
        }) + '\n',
      );
      await flushIo();
      await vi.advanceTimersByTimeAsync(20_000);
      stdout1.write(
        JSON.stringify({
          type: 'match',
          name: `${SESSION_2}.jsonl`,
          sessionId: SESSION_2,
          cwd,
          lineOffset: 0,
          lineLength: Number(stat2.size) - 1,
          fileSize: Number(stat2.size),
          dev: String(stat2.dev),
          ino: String(stat2.ino),
        }) + '\n',
      );
      await flushIo();
      await vi.advanceTimersByTimeAsync(5_000);
      stdout1.write('{"type":"done"}\n');
      stdout1.end();
      Object.assign(child1, { exitCode: 0 });
      child1.emit('close', 0, null);

      const progressHits = (await progressPromise).hits;
      const openCalls = openSpy.mock.calls.length;
      openSpy.mockRestore();
      expect(killCalled).toBe(false);
      expect(progressHits.map((h) => h.sessionId)).toEqual([
        SESSION_1,
        SESSION_2,
      ]);
      // 2 opens total = 1 per match confirmation, zero JS rescan.
      expect(openCalls).toBe(2);

      // 2. Helper that emits only header and goes silent for 30s must be killed
      // and report a partial result — NOT rescan a multi-GB directory in JS.
      let silentKillCalled = false;
      let stdout2!: PassThrough;
      const silentSpawn = (() => {
        const child = new EventEmitter() as ReturnType<SessionSearchSpawn>;
        stdout2 = new PassThrough();
        const stdin = new PassThrough();
        Object.assign(child, {
          stdout: stdout2,
          stdin,
          killed: false,
          exitCode: null,
          signalCode: null,
          kill: () => {
            silentKillCalled = true;
            Object.assign(child, { killed: true });
            stdout2.end();
            child.emit('close', null, 'SIGTERM');
            return true;
          },
        });
        return child;
      }) as unknown as SessionSearchSpawn;

      setSessionSearchSpawnForTesting(silentSpawn);
      const silentPromise = searchSessionContentInDir({
        chatsDir: chatsDir(),
        query: 'progress-needle',
        belongsToProject: async () => true,
        binaryPath: fakeBin,
      });
      const silentOpenSpy = vi.spyOn(fs.promises, 'open');
      stdout2.write('{"version":1,"type":"header"}\n');
      await vi.advanceTimersByTimeAsync(30_000);
      const stalled = await silentPromise;
      const silentOpenCount = silentOpenSpy.mock.calls.length;
      silentOpenSpy.mockRestore();
      expect(silentKillCalled).toBe(true);
      expect(stalled.timedOut).toBe(true);
      // Nothing was confirmed before the stall, and the unscanned tail is not
      // recovered by a single-threaded JS walk of the whole directory.
      expect(stalled.hits).toEqual([]);
      expect(silentOpenCount).toBe(0);

      // 3. Helper exits 0 immediately after header->match->done while TS confirmation I/O takes 31s:
      // must NOT trip the helper inactivity timeout and must open the matched file only once (not rescan all 16 files).
      const extraBase = new Date('2026-12-04T00:30:00Z');
      for (let i = 0; i < 14; i++) {
        const padId = `910e8400-e29b-41d4-a716-4466554400${String(i).padStart(2, '0')}`;
        writeRawSession(
          padId,
          JSON.stringify(
            makeRecord(padId, {
              uuid: `slow-pad-${i}`,
              message: { role: 'user', parts: [{ text: 'no hit here' }] },
            }),
          ) + '\n',
          new Date(extraBase.getTime() - i * 1000),
        );
      }

      let slowIoKillCalled = false;
      const fastExitSpawn = (() => {
        const child = new EventEmitter() as ReturnType<SessionSearchSpawn>;
        const stdout = new PassThrough();
        const stdin = new PassThrough();
        Object.assign(child, {
          stdout,
          stdin,
          killed: false,
          exitCode: null,
          signalCode: null,
          kill: () => {
            slowIoKillCalled = true;
            Object.assign(child, { killed: true });
            stdout.end();
            child.emit('close', null, 'SIGTERM');
            return true;
          },
        });
        setImmediate(() => {
          stdout.write('{"version":1,"type":"header"}\n');
          stdout.write(
            JSON.stringify({
              type: 'match',
              name: `${SESSION_1}.jsonl`,
              sessionId: SESSION_1,
              cwd,
              lineOffset: 0,
              lineLength: Number(stat1.size) - 1,
              fileSize: Number(stat1.size),
              dev: String(stat1.dev),
              ino: String(stat1.ino),
            }) + '\n',
          );
          stdout.write('{"type":"done"}\n');
          stdout.end();
          Object.assign(child, { exitCode: 0 });
          child.emit('close', 0, null);
        });
        return child;
      }) as unknown as SessionSearchSpawn;

      const origOpen = fs.promises.open;
      let delayedOnce = false;
      const slowOpenSpy = vi
        .spyOn(fs.promises, 'open')
        .mockImplementation((async (
          p: fs.PathLike,
          flags?: string | number,
          mode?: fs.Mode,
        ) => {
          if (!delayedOnce && String(p) === file1) {
            delayedOnce = true;
            await new Promise<void>((resolve) => setTimeout(resolve, 31_000));
          }
          return origOpen(p, flags, mode);
        }) as typeof fs.promises.open);

      try {
        setSessionSearchSpawnForTesting(fastExitSpawn);
        vi.stubEnv('QWEN_SESSION_SEARCH_MIN_FILES', '');
        vi.stubEnv('QWEN_SESSION_SEARCH_MIN_BYTES', '');
        const slowIoPromise = searchSessionContentInDir({
          chatsDir: chatsDir(),
          query: 'progress-needle one',
          belongsToProject: async () => true,
          binaryPath: fakeBin,
        });
        await flushIo();
        await vi.advanceTimersByTimeAsync(31_000);
        const slowIoHits = (await slowIoPromise).hits;
        const slowOpenCount = slowOpenSpy.mock.calls.length;
        expect(slowIoKillCalled).toBe(false);
        expect(slowIoHits.map((h) => h.sessionId)).toEqual([SESSION_1]);
        // Only 1 open total (for confirming SESSION_1); zero fallback rescan across the 16 sessions.
        expect(slowOpenCount).toBe(1);
      } finally {
        slowOpenSpy.mockRestore();
      }

      // 3b. Helper stays alive (scanning remaining files) while TS confirmation takes 31s,
      // then helper emits done 5s later -> timer must stay paused during TS I/O and succeed with 1 open.
      let aliveSlowKillCalled = false;
      let stdoutAlive!: PassThrough;
      let childAlive!: EventEmitter;
      const aliveSlowSpawn = (() => {
        childAlive = new EventEmitter();
        stdoutAlive = new PassThrough();
        const stdin = new PassThrough();
        Object.assign(childAlive, {
          stdout: stdoutAlive,
          stdin,
          killed: false,
          exitCode: null,
          signalCode: null,
          kill: () => {
            aliveSlowKillCalled = true;
            Object.assign(childAlive, { killed: true });
            stdoutAlive.end();
            childAlive.emit('close', null, 'SIGTERM');
            return true;
          },
        });
        return childAlive;
      }) as unknown as SessionSearchSpawn;

      let delayedAliveOnce = false;
      const aliveOpenSpy = vi
        .spyOn(fs.promises, 'open')
        .mockImplementation((async (
          p: fs.PathLike,
          flags?: string | number,
          mode?: fs.Mode,
        ) => {
          if (!delayedAliveOnce && String(p) === file1) {
            delayedAliveOnce = true;
            await new Promise<void>((resolve) => setTimeout(resolve, 31_000));
          }
          return origOpen(p, flags, mode);
        }) as typeof fs.promises.open);

      try {
        setSessionSearchSpawnForTesting(aliveSlowSpawn);
        const aliveSlowPromise = searchSessionContentInDir({
          chatsDir: chatsDir(),
          query: 'progress-needle one',
          belongsToProject: async () => true,
          binaryPath: fakeBin,
        });
        stdoutAlive.write('{"version":1,"type":"header"}\n');
        stdoutAlive.write(
          JSON.stringify({
            type: 'match',
            name: `${SESSION_1}.jsonl`,
            sessionId: SESSION_1,
            cwd,
            lineOffset: 0,
            lineLength: Number(stat1.size) - 1,
            fileSize: Number(stat1.size),
            dev: String(stat1.dev),
            ino: String(stat1.ino),
          }) + '\n',
        );
        await flushIo();
        await vi.advanceTimersByTimeAsync(31_000);
        await flushIo();
        await vi.advanceTimersByTimeAsync(5_000);
        stdoutAlive.write('{"type":"done"}\n');
        stdoutAlive.end();
        Object.assign(childAlive, { exitCode: 0 });
        childAlive.emit('close', 0, null);

        const aliveSlowHits = (await aliveSlowPromise).hits;
        const aliveOpenCount = aliveOpenSpy.mock.calls.length;
        expect(aliveSlowKillCalled).toBe(false);
        expect(aliveSlowHits.map((h) => h.sessionId)).toEqual([SESSION_1]);
        expect(aliveOpenCount).toBe(1);
      } finally {
        aliveOpenSpy.mockRestore();
      }

      // 4. Helper emits done but hangs without exiting for 30s -> killed, partial result.
      let hangExitKillCalled = false;
      let stdoutHang!: PassThrough;
      const hangExitSpawn = (() => {
        const child = new EventEmitter() as ReturnType<SessionSearchSpawn>;
        stdoutHang = new PassThrough();
        const stdin = new PassThrough();
        Object.assign(child, {
          stdout: stdoutHang,
          stdin,
          killed: false,
          exitCode: null,
          signalCode: null,
          kill: () => {
            hangExitKillCalled = true;
            Object.assign(child, { killed: true });
            return true;
          },
        });
        return child;
      }) as unknown as SessionSearchSpawn;

      setSessionSearchSpawnForTesting(hangExitSpawn);
      const hangExitPromise = searchSessionsWithRust({
        chatsDir: chatsDir(),
        lowerQuery: 'progress-needle one',
        maxFiles: 20,
        maxResults: 5,
        belongsToProject: async () => true,
        binaryPath: fakeBin,
      });
      stdoutHang.write('{"version":1,"type":"header"}\n');
      stdoutHang.write('{"type":"done"}\n');
      stdoutHang.end();
      await flushIo();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(await hangExitPromise).toEqual({ hits: [], timedOut: true });
      expect(hangExitKillCalled).toBe(true);

      // 5. Progress heartbeats alone keep the watchdog alive well past 30s, so a
      // cold-cache scan that never matches is not killed mid-flight.
      let heartbeatKillCalled = false;
      let stdoutHeartbeat!: PassThrough;
      let childHeartbeat!: EventEmitter;
      const heartbeatSpawn = (() => {
        childHeartbeat = new EventEmitter();
        stdoutHeartbeat = new PassThrough();
        Object.assign(childHeartbeat, {
          stdout: stdoutHeartbeat,
          stdin: new PassThrough(),
          killed: false,
          exitCode: null,
          signalCode: null,
          kill: () => {
            heartbeatKillCalled = true;
            Object.assign(childHeartbeat, { killed: true });
            stdoutHeartbeat.end();
            childHeartbeat.emit('close', null, 'SIGTERM');
            return true;
          },
        });
        return childHeartbeat;
      }) as unknown as SessionSearchSpawn;

      setSessionSearchSpawnForTesting(heartbeatSpawn);
      const seenProgress: Array<{ scannedFiles: number; totalFiles: number }> =
        [];
      const heartbeatPromise = searchSessionContentInDir({
        chatsDir: chatsDir(),
        query: 'progress-needle',
        belongsToProject: async () => true,
        binaryPath: fakeBin,
        searchOptions: {
          onProgress: (progress) => seenProgress.push(progress),
        },
      });
      stdoutHeartbeat.write('{"version":1,"type":"header"}\n');
      await flushIo();
      for (let i = 1; i <= 5; i++) {
        await vi.advanceTimersByTimeAsync(20_000);
        stdoutHeartbeat.write(
          `{"type":"progress","scannedFiles":${i * 3},"totalFiles":16}\n`,
        );
        await flushIo();
      }
      expect(heartbeatKillCalled).toBe(false);
      stdoutHeartbeat.write('{"type":"done"}\n');
      stdoutHeartbeat.end();
      Object.assign(childHeartbeat, { exitCode: 0 });
      childHeartbeat.emit('close', 0, null);
      const heartbeatResult = await heartbeatPromise;
      expect(heartbeatResult.timedOut).toBe(false);
      expect(seenProgress).toEqual([
        { scannedFiles: 3, totalFiles: 16 },
        { scannedFiles: 6, totalFiles: 16 },
        { scannedFiles: 9, totalFiles: 16 },
        { scannedFiles: 12, totalFiles: 16 },
        { scannedFiles: 15, totalFiles: 16 },
      ]);

      // 6. A helper that heartbeats forever still hits the separate total budget.
      setSearchTotalTimeoutForTesting(45_000);
      let budgetKillCalled = false;
      let stdoutBudget!: PassThrough;
      let childBudget!: EventEmitter;
      const budgetSpawn = (() => {
        childBudget = new EventEmitter();
        stdoutBudget = new PassThrough();
        Object.assign(childBudget, {
          stdout: stdoutBudget,
          stdin: new PassThrough(),
          killed: false,
          exitCode: null,
          signalCode: null,
          kill: () => {
            budgetKillCalled = true;
            Object.assign(childBudget, { killed: true });
            stdoutBudget.end();
            childBudget.emit('close', null, 'SIGTERM');
            return true;
          },
        });
        return childBudget;
      }) as unknown as SessionSearchSpawn;

      setSessionSearchSpawnForTesting(budgetSpawn);
      const budgetPromise = searchSessionContentInDir({
        chatsDir: chatsDir(),
        query: 'progress-needle',
        belongsToProject: async () => true,
        binaryPath: fakeBin,
      });
      stdoutBudget.write('{"version":1,"type":"header"}\n');
      await flushIo();
      for (let i = 0; i < 3; i++) {
        await vi.advanceTimersByTimeAsync(10_000);
        stdoutBudget.write(
          '{"type":"progress","scannedFiles":1,"totalFiles":16}\n',
        );
        await flushIo();
      }
      await vi.advanceTimersByTimeAsync(15_000);
      const budgetResult = await budgetPromise;
      expect(budgetKillCalled).toBe(true);
      expect(budgetResult).toEqual({ hits: [], timedOut: true });
      setSearchTotalTimeoutForTesting(undefined);

      // 7. A single progress heartbeat must RE-ARM the 30s inactivity watchdog
      // (not leave it permanently disarmed): stalling 30s after a progress
      // event must kill the helper well before the 120s total budget.
      let postProgressKillCalled = false;
      let stdoutPostProgress!: PassThrough;
      let childPostProgress!: EventEmitter;
      const postProgressSpawn = (() => {
        childPostProgress = new EventEmitter();
        stdoutPostProgress = new PassThrough();
        Object.assign(childPostProgress, {
          stdout: stdoutPostProgress,
          stdin: new PassThrough(),
          killed: false,
          exitCode: null,
          signalCode: null,
          kill: () => {
            postProgressKillCalled = true;
            Object.assign(childPostProgress, { killed: true });
            stdoutPostProgress.end();
            childPostProgress.emit('close', null, 'SIGTERM');
            return true;
          },
        });
        return childPostProgress;
      }) as unknown as SessionSearchSpawn;

      setSessionSearchSpawnForTesting(postProgressSpawn);
      const postProgressPromise = searchSessionContentInDir({
        chatsDir: chatsDir(),
        query: 'progress-needle',
        belongsToProject: async () => true,
        binaryPath: fakeBin,
      });
      stdoutPostProgress.write('{"version":1,"type":"header"}\n');
      await flushIo();
      await vi.advanceTimersByTimeAsync(20_000);
      stdoutPostProgress.write(
        '{"type":"progress","scannedFiles":2,"totalFiles":16}\n',
      );
      await flushIo();
      // 29,999 ms after the progress frame the helper is still within its
      // re-armed 30s window; 1 ms later the inactivity timer must fire (50s
      // elapsed, well below the 120s total budget).
      await vi.advanceTimersByTimeAsync(29_999);
      expect(postProgressKillCalled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      const postProgressResult = await postProgressPromise;
      expect(postProgressKillCalled).toBe(true);
      expect(postProgressResult).toEqual({ hits: [], timedOut: true });
    } finally {
      vi.useRealTimers();
      setSearchTotalTimeoutForTesting(undefined);
    }
  });

  it('forwards bounded --threads to the native helper and ignores invalid thread counts', async () => {
    vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SCAN', '');
    vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SEARCH', '');
    vi.stubEnv('QWEN_SESSION_SEARCH_MIN_FILES', '0');
    const fakeBin = path.join(runtimeBaseDir, 'fake-threads-helper');
    fs.writeFileSync(fakeBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    writeRawSession(
      SESSION_1,
      `${JSON.stringify(
        makeRecord(SESSION_1, {
          uuid: 'u1',
          message: { role: 'user', parts: [{ text: 'threads-needle' }] },
        }),
      )}\n`,
    );

    const seenArgs: string[][] = [];
    setSessionSearchSpawnForTesting(((
      _bin: string,
      args: readonly string[],
    ) => {
      seenArgs.push([...args]);
      const child = new EventEmitter();
      const stdout = new PassThrough();
      Object.assign(child, {
        stdout,
        stdin: new PassThrough(),
        killed: false,
        exitCode: null,
        signalCode: null,
        kill: () => true,
      });
      queueMicrotask(() => {
        stdout.write('{"version":1,"type":"header"}\n{"type":"done"}\n');
        stdout.end();
        Object.assign(child, { exitCode: 0 });
        child.emit('close', 0, null);
      });
      return child;
    }) as unknown as SessionSearchSpawn);

    await searchSessionContentInDir({
      chatsDir: chatsDir(),
      query: 'threads-needle',
      belongsToProject: async () => true,
      binaryPath: fakeBin,
      searchOptions: { threads: 6 },
    });
    await searchSessionContentInDir({
      chatsDir: chatsDir(),
      query: 'threads-needle',
      belongsToProject: async () => true,
      binaryPath: fakeBin,
      searchOptions: { threads: 99 },
    });
    await searchSessionContentInDir({
      chatsDir: chatsDir(),
      query: 'threads-needle',
      belongsToProject: async () => true,
      binaryPath: fakeBin,
      searchOptions: { threads: 0 },
    });

    expect(seenArgs[0]).toContain('--threads');
    expect(seenArgs[0]![seenArgs[0]!.indexOf('--threads') + 1]).toBe('6');
    expect(seenArgs[1]![seenArgs[1]!.indexOf('--threads') + 1]).toBe('32');
    expect(seenArgs[2]).not.toContain('--threads');
  });

  it('does not arm the shared cooldown after repeated foreground deadlines, keeping later searches off JS fallback', async () => {
    vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SCAN', '');
    vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SEARCH', '');
    vi.stubEnv('QWEN_SESSION_SEARCH_MIN_FILES', '0');
    const fakeBin = path.join(runtimeBaseDir, 'fake-deadline-repeat');
    fs.writeFileSync(fakeBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    writeRawSession(
      SESSION_1,
      `${JSON.stringify(
        makeRecord(SESSION_1, {
          uuid: 'u1',
          message: { role: 'user', parts: [{ text: 'repeat-deadline' }] },
        }),
      )}\n`,
    );
    writeRawSession(
      SESSION_2,
      `${JSON.stringify(
        makeRecord(SESSION_2, {
          uuid: 'u2',
          message: { role: 'user', parts: [{ text: 'repeat-deadline' }] },
        }),
      )}\n`,
    );

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    setSearchTotalTimeoutForTesting(5_000);
    const openSpy = vi.spyOn(fs.promises, 'open');
    let spawns = 0;
    try {
      setSessionSearchSpawnForTesting((() => {
        spawns++;
        const child = new EventEmitter();
        const stdout = new PassThrough();
        Object.assign(child, {
          stdout,
          stdin: new PassThrough(),
          killed: false,
          exitCode: null,
          signalCode: null,
          kill: () => {
            Object.assign(child, { killed: true });
            stdout.end();
            child.emit('close', null, 'SIGTERM');
            return true;
          },
        });
        queueMicrotask(() => {
          stdout.write('{"version":1,"type":"header"}\n');
        });
        return child;
      }) as unknown as SessionSearchSpawn);

      for (let call = 1; call <= 3; call++) {
        const p = searchSessionContentInDir({
          chatsDir: chatsDir(),
          query: 'repeat-deadline',
          belongsToProject: async () => true,
          binaryPath: fakeBin,
        });
        await vi.advanceTimersByTimeAsync(5_000);
        const res = await p;
        expect(res).toEqual({ hits: [], timedOut: true });
        expect(spawns).toBe(call);
      }
      // Every call stayed on the native helper; zero JS directory rescans.
      expect(openSpy).not.toHaveBeenCalled();
    } finally {
      openSpy.mockRestore();
      vi.useRealTimers();
      setSearchTotalTimeoutForTesting(undefined);
    }
  });

  it('settles a detached recovery probe to transient and re-arms the cooldown on deadline', async () => {
    const fakeBin = path.join(runtimeBaseDir, 'fake-probe-helper');
    fs.writeFileSync(fakeBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    writeRawSession(
      SESSION_1,
      `${JSON.stringify(
        makeRecord(SESSION_1, {
          uuid: 'u-probe',
          message: { role: 'user', parts: [{ text: 'repeat-deadline' }] },
        }),
      )}\n`,
    );
    vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SCAN', '');
    vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SEARCH', '');
    vi.stubEnv('QWEN_SESSION_SEARCH_MIN_FILES', '0');
    clearSessionScanGateForBinary(fakeBin);
    for (let i = 0; i < 2; i++) {
      const seed = admitSessionScan(fakeBin, 'search-sessions', chatsDir());
      seed?.settle('transient', 'seed');
    }
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      // Cooldown lapses, so the next attempt is a detached recovery probe.
      await vi.advanceTimersByTimeAsync(61_000);
      setSearchTotalTimeoutForTesting(5_000);
      let spawns = 0;
      setSessionSearchSpawnForTesting((() => {
        spawns++;
        const child = new EventEmitter();
        const stdout = new PassThrough();
        Object.assign(child, {
          stdout,
          stdin: new PassThrough(),
          killed: false,
          exitCode: null,
          signalCode: null,
          kill: () => {
            Object.assign(child, { killed: true });
            stdout.end();
            child.emit('close', null, 'SIGTERM');
            return true;
          },
        });
        return child;
      }) as unknown as SessionSearchSpawn);
      void searchSessionContentInDir({
        chatsDir: chatsDir(),
        query: 'repeat-deadline',
        belongsToProject: async () => true,
        binaryPath: fakeBin,
      });
      await vi.advanceTimersByTimeAsync(5_000);
      // A background deadline must settle transient, climbing the ladder. A
      // foreground-style release here would erase it and hand the slot back.
      expect(
        admitSessionScan(fakeBin, 'search-sessions', chatsDir()),
      ).toBeUndefined();
      expect(spawns).toBe(1);
    } finally {
      vi.useRealTimers();
      setSearchTotalTimeoutForTesting(undefined);
      clearSessionScanGateForBinary(fakeBin);
    }
  });

  it('reports truncated only when session files exceed maxFiles on both native and JS paths', async () => {
    const baseTime = new Date('2026-12-04T00:00:00.000Z').getTime();
    for (const [idx, sid] of [SESSION_1, SESSION_2, SESSION_3].entries()) {
      writeRawSession(
        sid,
        `${JSON.stringify(
          makeRecord(sid, {
            uuid: `u-${idx}`,
            message: { role: 'user', parts: [{ text: 'cap-needle' }] },
          }),
        )}\n`,
        new Date(baseTime + idx * 1000),
      );
    }

    // JS path (Rust disabled): 3 files with maxFiles=2 -> truncated: true; maxFiles=3 -> omitted.
    vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SEARCH', '1');
    const jsCapped = await searchSessionContentInDir({
      chatsDir: chatsDir(),
      query: 'cap-needle',
      belongsToProject: async () => true,
      searchOptions: { maxFiles: 2 },
    });
    expect(jsCapped.hits).toHaveLength(2);
    expect(jsCapped.truncated).toBe(true);
    const jsUncapped = await searchSessionContentInDir({
      chatsDir: chatsDir(),
      query: 'cap-needle',
      belongsToProject: async () => true,
      searchOptions: { maxFiles: 3 },
    });
    expect(jsUncapped.hits).toHaveLength(3);
    expect(jsUncapped.truncated).toBeUndefined();

    // Native path: same truncation semantics.
    vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SCAN', '');
    vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SEARCH', '');
    vi.stubEnv('QWEN_SESSION_SEARCH_MIN_FILES', '0');
    const fakeBin = path.join(runtimeBaseDir, 'fake-trunc-helper');
    fs.writeFileSync(fakeBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    let rustSpawns = 0;
    setSessionSearchSpawnForTesting((() => {
      rustSpawns++;
      const child = new EventEmitter();
      const stdout = new PassThrough();
      Object.assign(child, {
        stdout,
        stdin: new PassThrough(),
        killed: false,
        exitCode: null,
        signalCode: null,
        kill: () => true,
      });
      queueMicrotask(() => {
        stdout.write('{"version":1,"type":"header"}\n{"type":"done"}\n');
        stdout.end();
        Object.assign(child, { exitCode: 0 });
        child.emit('close', 0, null);
      });
      return child;
    }) as unknown as SessionSearchSpawn);

    const rustCapped = await searchSessionContentInDir({
      chatsDir: chatsDir(),
      query: 'cap-needle',
      belongsToProject: async () => true,
      binaryPath: fakeBin,
      searchOptions: { maxFiles: 2 },
    });
    expect(rustCapped.truncated).toBe(true);
    const rustUncapped = await searchSessionContentInDir({
      chatsDir: chatsDir(),
      query: 'cap-needle',
      belongsToProject: async () => true,
      binaryPath: fakeBin,
      searchOptions: { maxFiles: 3 },
    });
    expect(rustUncapped.truncated).toBeUndefined();
    expect(rustSpawns).toBe(2);
  });

  it('never misses a real cap when matching symlinks inflate the name-only count', async () => {
    const baseTime = new Date('2026-12-04T00:00:00.000Z').getTime();
    const dir = chatsDir();
    for (const [idx, sid] of [SESSION_1, SESSION_2, SESSION_3].entries()) {
      writeRawSession(
        sid,
        `${JSON.stringify(
          makeRecord(sid, {
            uuid: `u-${idx}`,
            message: { role: 'user', parts: [{ text: 'cap-needle' }] },
          }),
        )}\n`,
        new Date(baseTime + idx * 1000),
      );
    }
    // Three matching symlinks: both scanners skip them, so only 3 files are
    // searchable while the cheap name count sees 6.
    for (const [idx, sid] of [SESSION_1, SESSION_2, SESSION_3].entries()) {
      fs.symlinkSync(
        path.join(dir, `${sid}.jsonl`),
        path.join(dir, `770e8400-e29b-41d4-a716-44665544000${idx}.jsonl`),
      );
    }

    vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SEARCH', '1');
    const jsCapped = await searchSessionContentInDir({
      chatsDir: dir,
      query: 'cap-needle',
      belongsToProject: async () => true,
      searchOptions: { maxFiles: 2 },
    });
    // A real cap is reported even though symlinks pad the directory.
    expect(jsCapped.truncated).toBe(true);
    expect(jsCapped.hits).toHaveLength(2);
    const jsUncapped = await searchSessionContentInDir({
      chatsDir: dir,
      query: 'cap-needle',
      belongsToProject: async () => true,
      searchOptions: { maxFiles: 3 },
    });
    // The JS count excludes symlinks, so each session is searched once.
    expect(jsUncapped.truncated).toBeUndefined();
    expect(jsUncapped.hits).toHaveLength(3);

    vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SEARCH', '');
    vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SCAN', '');
    vi.stubEnv('QWEN_SESSION_SEARCH_MIN_FILES', '0');
    const fakeBin = path.join(runtimeBaseDir, 'fake-symlink-helper');
    fs.writeFileSync(fakeBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    setSessionSearchSpawnForTesting((() => {
      const child = new EventEmitter();
      const stdout = new PassThrough();
      Object.assign(child, {
        stdout,
        stdin: new PassThrough(),
        killed: false,
        exitCode: null,
        signalCode: null,
        kill: () => true,
      });
      queueMicrotask(() => {
        stdout.write('{"version":1,"type":"header"}\n{"type":"done"}\n');
        stdout.end();
        Object.assign(child, { exitCode: 0 });
        child.emit('close', 0, null);
      });
      return child;
    }) as unknown as SessionSearchSpawn);

    // Documented divergence: the native flag reads the name-only upper bound,
    // so it stays conservative (reports the cap) where JS reports none.
    const nativeUncapped = await searchSessionContentInDir({
      chatsDir: dir,
      query: 'cap-needle',
      belongsToProject: async () => true,
      binaryPath: fakeBin,
      searchOptions: { maxFiles: 3 },
    });
    expect(nativeUncapped.truncated).toBe(true);
    const nativeCapped = await searchSessionContentInDir({
      chatsDir: dir,
      query: 'cap-needle',
      belongsToProject: async () => true,
      binaryPath: fakeBin,
      searchOptions: { maxFiles: 2 },
    });
    expect(nativeCapped.truncated).toBe(true);
  });
});
