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
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatRecord } from './chatRecordingService.js';
import { clearSessionScanGateForBinary } from './session-scan-gate.js';
import { resetSessionScannerCacheForTesting } from './session-scanner.js';
import {
  resetSessionSearchScannerForTesting,
  resetSessionSearchTextBuildForTesting,
  searchSessionContentInDir,
  setSessionSearchSpawnForTesting,
  setSessionSearchTextBuildForTesting,
  type SessionSearchSpawn,
} from './session-search-scanner.js';
import { SessionService } from './sessionService.js';

const SESSION_A = '550e8400-e29b-41d4-a716-446655440001';
const SESSION_B = '550e8400-e29b-41d4-a716-446655440002';
const SESSION_C = '550e8400-e29b-41d4-a716-446655440003';
const MISATTRIBUTED_ID = '550e8400-e29b-41d4-a716-446655440004';

describe('SessionService includeSession filtering', () => {
  let tmpRoot: string;
  let runtimeBaseDir: string;
  let cwd: string;
  let chatsDir: string;
  let service: SessionService;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'session-include-filter-'));
    runtimeBaseDir = path.join(tmpRoot, 'runtime');
    cwd = path.join(runtimeBaseDir, 'workspace');
    fs.mkdirSync(cwd, { recursive: true });
    service = new SessionService(cwd, { runtimeBaseDir });
    type Privates = { getChatsDirForState: (s: 'active') => string };
    chatsDir = (service as unknown as Privates).getChatsDirForState('active');
    fs.mkdirSync(chatsDir, { recursive: true });
    setSessionSearchTextBuildForTesting(false);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    resetSessionScannerCacheForTesting();
    resetSessionSearchScannerForTesting();
    resetSessionSearchTextBuildForTesting();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  function writeFixture(
    fileStem: string,
    sessionId: string,
    text: string,
    mtimeMs: number,
  ): fs.BigIntStats {
    const record: ChatRecord = {
      parentUuid: null,
      sessionId,
      timestamp: new Date(mtimeMs).toISOString(),
      type: 'user',
      cwd,
      version: 'test',
      uuid: `u-${fileStem}`,
      message: { role: 'user', parts: [{ text }] },
    };
    const file = path.join(chatsDir, `${fileStem}.jsonl`);
    fs.writeFileSync(file, `${JSON.stringify(record)}\n`, 'utf8');
    const time = new Date(mtimeMs);
    fs.utimesSync(file, time, time);
    return fs.statSync(file, { bigint: true });
  }

  it('bypasses Rust catalog, enforces matching filename, and preserves page slots when includeSession filters rows', async () => {
    vi.stubEnv('QWEN_SESSION_SCAN_MIN_FILES', '1');
    resetSessionScannerCacheForTesting();

    writeFixture(SESSION_A, SESSION_A, 'excluded newest', 1_700_000_030_000);
    writeFixture(
      SESSION_B,
      MISATTRIBUTED_ID,
      'misattributed file',
      1_700_000_020_000,
    );
    writeFixture(SESSION_C, SESSION_C, 'allowed oldest', 1_700_000_010_000);

    type WithRustCatalog = {
      listSessionsWithRustCatalog: () => Promise<unknown>;
    };
    const rustSpy = vi.spyOn(
      service as unknown as WithRustCatalog,
      'listSessionsWithRustCatalog',
    );

    const page = await service.listSessions({
      forCatalog: true,
      size: 1,
      includeSession: async (id) => id !== SESSION_A,
    });

    expect(rustSpy).not.toHaveBeenCalled();
    expect(page.items.map((item) => item.sessionId)).toEqual([SESSION_C]);
  });

  it('excludes rejected sessions before maxResults on both JS and native search paths', async () => {
    const statA = writeFixture(
      SESSION_A,
      SESSION_A,
      'shared-needle alpha',
      1_700_000_030_000,
    );
    writeFixture(
      SESSION_C,
      SESSION_C,
      'shared-needle gamma',
      1_700_000_020_000,
    );
    writeFixture(SESSION_B, SESSION_B, 'shared-needle beta', 1_700_000_010_000);

    vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SEARCH', '1');
    const jsResult = await service.searchSessionContent('shared-needle', {
      maxResults: 1,
      includeSession: async (id) => id === SESSION_B,
    });
    expect(jsResult.hits.map((hit) => hit.sessionId)).toEqual([SESSION_B]);

    const fakeBin = path.join(runtimeBaseDir, 'fake-search-helper');
    fs.writeFileSync(fakeBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    clearSessionScanGateForBinary(fs.realpathSync(fakeBin));
    vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SCAN', '');
    vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SEARCH', '');
    vi.stubEnv('QWEN_SESSION_SEARCH_MIN_FILES', '0');
    resetSessionScannerCacheForTesting();
    resetSessionSearchScannerForTesting();

    setSessionSearchSpawnForTesting((() => {
      const child = new EventEmitter();
      const stdout = new PassThrough();
      Object.assign(child, {
        stdout,
        stdin: new PassThrough(),
        killed: false,
        exitCode: null,
        signalCode: null,
        kill: () => {
          Object.assign(child, { killed: true, signalCode: 'SIGTERM' });
          stdout.end();
          child.emit('exit', null, 'SIGTERM');
          child.emit('close', null, 'SIGTERM');
          return true;
        },
      });
      queueMicrotask(() => {
        const lines = [
          { version: 1, type: 'header' },
          {
            type: 'match',
            name: `${SESSION_A}.jsonl`,
            sessionId: SESSION_A,
            cwd,
            lineOffset: 0,
            lineLength: Number(statA.size) - 1,
            fileSize: Number(statA.size),
            dev: String(statA.dev),
            ino: String(statA.ino),
          },
          { type: 'fallback', name: `${SESSION_C}.jsonl` },
          { type: 'fallback', name: `${SESSION_B}.jsonl` },
          { type: 'done' },
        ];
        for (const line of lines) stdout.write(JSON.stringify(line) + '\n');
        stdout.end();
        Object.assign(child, { exitCode: 0 });
        child.emit('close', 0, null);
      });
      return child;
    }) as unknown as SessionSearchSpawn);

    const nativeResult = await searchSessionContentInDir({
      chatsDir,
      query: 'shared-needle',
      belongsToProject: async () => true,
      binaryPath: fakeBin,
      searchOptions: {
        maxResults: 1,
        includeSession: async (id, fileName) =>
          id === SESSION_B && fileName === `${SESSION_B}.jsonl`,
      },
    });
    expect(nativeResult.hits.map((hit) => hit.sessionId)).toEqual([SESSION_B]);
  });
});
