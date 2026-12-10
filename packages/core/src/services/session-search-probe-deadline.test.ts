/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';

import { afterEach, describe, expect, it, vi } from 'vitest';

const debugLoggerHooks = vi.hoisted(() => ({
  onDebug: undefined as ((msg: string) => void) | undefined,
}));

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
          debugLoggerHooks.onDebug?.(String(args[0] ?? ''));
          logger.debug(...args);
        },
      };
    },
  };
});

import {
  recordSessionScannerOutcome,
  resetSessionScannerCacheForTesting,
  resolveSessionScanner,
} from './session-scanner.js';
import {
  resetSessionSearchScannerForTesting,
  searchSessionsWithRust,
  setSearchProbeDeadlineForTesting,
  setSessionSearchSpawnForTesting,
  type SessionSearchSpawn,
} from './session-search-scanner.js';

const SESSION_ID = '55555555-5555-4555-8555-555555555509';

describe('detached search recovery probe deadline', () => {
  afterEach(() => {
    debugLoggerHooks.onDebug = undefined;
    vi.useRealTimers();
    vi.unstubAllEnvs();
    resetSessionSearchScannerForTesting();
    resetSessionScannerCacheForTesting();
  });

  it('aborts a probe stuck in confirmation I/O, kills the helper, resets SIGKILL streak, and re-arms rung 2', async () => {
    const dir = fs.mkdtempSync(
      path.join(tmpdir(), 'qwen-search-probe-deadline-'),
    );
    const bin = path.join(dir, 'qwen-session-scan');
    fs.writeFileSync(bin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const realBin = fs.realpathSync(bin);
    // A real transcript, so the fallback hand-off reaches the TypeScript
    // confirmation step instead of short-circuiting on a missing file.
    fs.writeFileSync(
      path.join(dir, `${SESSION_ID}.jsonl`),
      JSON.stringify({
        uuid: 'u1',
        parentUuid: null,
        sessionId: SESSION_ID,
        timestamp: '2026-12-09T09:00:00.000Z',
        type: 'user',
        cwd: dir,
        message: { role: 'user', parts: [{ text: 'needle' }] },
      }) + '\n',
    );

    vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SCAN', '');
    vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SEARCH', '');
    vi.stubEnv('QWEN_SESSION_SCAN_BIN', bin);
    vi.useFakeTimers({
      toFake: [
        'Date',
        'setTimeout',
        'clearTimeout',
        'setInterval',
        'clearInterval',
      ],
    });
    vi.setSystemTime(new Date('2026-12-09T09:30:00.000Z'));

    try {
      resetSessionScannerCacheForTesting();
      resetSessionSearchScannerForTesting();
      setSearchProbeDeadlineForTesting(1_000);

      let spawns = 0;
      let killCalls = 0;
      let mode: 'sigterm' | 'hang' = 'sigterm';
      setSessionSearchSpawnForTesting((() => {
        spawns += 1;
        const proc = new EventEmitter() as EventEmitter & {
          stdin: PassThrough;
          stdout: PassThrough;
          stderr: PassThrough;
          killed: boolean;
          exitCode: number | null;
          signalCode: NodeJS.Signals | null;
          kill: () => boolean;
        };
        proc.stdin = new PassThrough();
        proc.stdout = new PassThrough();
        proc.stderr = new PassThrough();
        proc.killed = false;
        proc.exitCode = null;
        proc.signalCode = null;
        proc.kill = () => {
          killCalls += 1;
          proc.killed = true;
          proc.signalCode = 'SIGTERM';
          proc.stdout.end();
          proc.stderr.end();
          proc.emit('close', null, 'SIGTERM');
          return true;
        };
        queueMicrotask(() => {
          if (mode === 'sigterm') {
            proc.signalCode = 'SIGTERM';
            proc.stdout.end();
            proc.stderr.end();
            proc.emit('close', null, 'SIGTERM');
            return;
          }
          // Hand one file back to the TypeScript side. Confirming it hangs
          // until aborted, and the inactivity watchdog is disarmed during that
          // confirmation, so only a total deadline can end this attempt.
          proc.stdout.write(
            `${JSON.stringify({ type: 'header', version: 1 })}\n` +
              `${JSON.stringify({ type: 'fallback', name: `${SESSION_ID}.jsonl` })}\n`,
          );
        });
        return proc;
      }) as unknown as SessionSearchSpawn);

      // A confirmation that never settles on its own, but honours abort and
      // signals when confirmation I/O is actually reached.
      let resolveEntered: (() => void) | undefined;
      const enteredConfirmation = new Promise<void>((resolve) => {
        resolveEntered = resolve;
      });
      let confirmationCalls = 0;
      let confirmationAborted = false;
      const hangingMembership = (
        _sessionId: string,
        _cwd: string,
        signal?: AbortSignal,
      ) => {
        confirmationCalls += 1;
        resolveEntered?.();
        return new Promise<boolean>((_resolve, reject) => {
          signal?.addEventListener(
            'abort',
            () => {
              confirmationAborted = true;
              reject(signal.reason);
            },
            { once: true },
          );
        });
      };

      let resolveDeadlineArmed: ((msg: string) => void) | undefined;
      const deadlineArmed = new Promise<string>((resolve) => {
        resolveDeadlineArmed = resolve;
      });
      debugLoggerHooks.onDebug = (msg) => {
        if (msg.includes('(probe-deadline)')) {
          resolveDeadlineArmed?.(msg);
        }
      };

      const search = () =>
        searchSessionsWithRust({
          chatsDir: dir,
          lowerQuery: 'needle',
          maxFiles: 10,
          maxResults: 10,
          belongsToProject:
            mode === 'hang' ? hangingMembership : async () => true,
        });

      // Two transient failures arm the cooldown.
      expect(await search()).toBeUndefined();
      expect(await search()).toBeUndefined();
      expect(spawns).toBe(2);

      // Cooldown expires; the recovery probe starts and reaches confirmation
      // I/O with the inactivity watchdog disarmed.
      vi.advanceTimersByTime(60_000);
      mode = 'hang';
      expect(await search()).toBeUndefined();
      expect(spawns).toBe(3);
      await enteredConfirmation;
      expect(confirmationCalls).toBe(1);

      // Pre-seed one empty-stdout SIGKILL strike while the probe is running;
      // the internal probe-deadline timeout must reset this streak.
      expect(recordSessionScannerOutcome(realBin, 'sigkill-empty')).toBe(false);

      // Before the deadline the probe is still stuck and still owns the slot.
      await vi.advanceTimersByTimeAsync(500);
      expect(confirmationAborted).toBe(false);
      expect(killCalls).toBe(0);
      expect(await search()).toBeUndefined();
      expect(spawns).toBe(3);

      // At the deadline the attempt is aborted, kills the helper child, resets
      // the SIGKILL streak, and deterministically settles rung 2 (120s).
      await vi.advanceTimersByTimeAsync(500);
      const armedLog = await deadlineArmed;
      expect(armedLog).toContain('120000ms');
      expect(confirmationAborted).toBe(true);
      expect(killCalls).toBe(1);
      // One more empty-stdout SIGKILL must NOT retire (streak was reset).
      expect(recordSessionScannerOutcome(realBin, 'sigkill-empty')).toBe(false);
      expect(resolveSessionScanner(bin)).toBeDefined();

      expect(await search()).toBeUndefined();
      expect(spawns).toBe(3);

      await vi.advanceTimersByTimeAsync(119_999);
      expect(await search()).toBeUndefined();
      expect(spawns).toBe(3);

      // Once rung 2 expires the slot is free again and a fresh probe can start.
      // Switch back to fast sigterm and drain so no FileHandle stays open across rmSync.
      mode = 'sigterm';
      await vi.advanceTimersByTimeAsync(1);
      expect(await search()).toBeUndefined();
      expect(spawns).toBe(4);
      await new Promise<void>((resolve) => setImmediate(resolve));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
