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
import { resetSessionScannerCacheForTesting } from './session-scanner.js';
import {
  resetSessionSearchScannerForTesting,
  searchSessionContentInDir,
  setSearchTotalTimeoutForTesting,
  setSessionSearchSpawnForTesting,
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
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

it('keeps done hits complete when the helper then hangs on exit', async () => {
  const sessionId = '660e8400-e29b-41d4-a716-446655440001';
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
  const stat = fs.statSync(file, { bigint: true });
  const fakeBin = path.join(runtimeBaseDir, 'done-forever-helper');
  fs.writeFileSync(fakeBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SCAN', '');
  vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SEARCH', '');
  vi.stubEnv('QWEN_SESSION_SEARCH_MIN_FILES', '0');
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    setSearchTotalTimeoutForTesting(5_000);
    const killed = vi.fn();
    let stdout!: PassThrough;
    setSessionSearchSpawnForTesting((() => {
      const child = new EventEmitter();
      stdout = new PassThrough();
      Object.assign(child, {
        stdout,
        stdin: new PassThrough(),
        killed: false,
        exitCode: null,
        signalCode: null,
        kill: () => {
          killed();
          Object.assign(child, { killed: true });
          stdout.end();
          child.emit('close', null, 'SIGTERM');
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
        // done, then no close until the inactivity watchdog kills it
        stdout.write('{"type":"done"}\n');
      });
      return child;
    }) as unknown as SessionSearchSpawn);

    let confirm!: () => void;
    const confirmed = new Promise<void>((resolve) => {
      confirm = resolve;
    });
    const result = searchSessionContentInDir({
      chatsDir,
      query: 'done-needle',
      belongsToProject: async () => true,
      binaryPath: fakeBin,
      searchOptions: { onHit: confirm },
    });
    await confirmed;
    // Let the reader consume the queued done frame after real file I/O.
    await new Promise<void>((resolve) => setImmediate(resolve));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(killed).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(25_000);
    expect(killed).toHaveBeenCalled();
    expect(await result).toEqual({
      hits: [{ sessionId, snippet: 'done-needle' }],
      timedOut: false,
    });
  } finally {
    vi.useRealTimers();
  }
});
