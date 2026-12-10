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

import { resetSessionScannerCacheForTesting } from './session-scanner.js';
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
    vi.useRealTimers();
    vi.unstubAllEnvs();
    resetSessionSearchScannerForTesting();
    resetSessionScannerCacheForTesting();
  });

  it('aborts a probe stuck in confirmation I/O and frees the single-flight slot', async () => {
    const dir = fs.mkdtempSync(
      path.join(tmpdir(), 'qwen-search-probe-deadline-'),
    );
    const bin = path.join(dir, 'qwen-session-scan');
    fs.writeFileSync(bin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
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
      let mode: 'sigterm' | 'hang' = 'sigterm';
      setSessionSearchSpawnForTesting((() => {
        spawns += 1;
        const proc = new EventEmitter() as EventEmitter & {
          stdin: PassThrough;
          stdout: PassThrough;
          stderr: PassThrough;
          kill: () => boolean;
        };
        proc.stdin = new PassThrough();
        proc.stdout = new PassThrough();
        proc.stderr = new PassThrough();
        proc.kill = () => {
          proc.stdout.end();
          proc.stderr.end();
          proc.emit('close', null, 'SIGTERM');
          return true;
        };
        queueMicrotask(() => {
          if (mode === 'sigterm') {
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

      // Before the deadline the probe is still stuck and still owns the slot.
      await vi.advanceTimersByTimeAsync(500);
      expect(confirmationAborted).toBe(false);
      expect(await search()).toBeUndefined();
      expect(spawns).toBe(3);

      // At the deadline the attempt is aborted and re-arms cooldown at rung 2
      // (120s). Drain real libuv handle.close() before advancing through rung 2.
      await vi.advanceTimersByTimeAsync(500);
      expect(confirmationAborted).toBe(true);
      await new Promise<void>((resolve) => fs.stat(dir, () => resolve()));
      await new Promise<void>((resolve) => setImmediate(resolve));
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
