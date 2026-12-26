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
import {
  resetSessionScannerCacheForTesting,
  type SessionScannerExecFile,
} from './session-scanner.js';
import {
  resetSessionSearchScannerForTesting,
  resetSessionSearchTextBuildForTesting,
  searchSessionContentInDir,
  setSessionSearchSpawnForTesting,
  setSessionSearchTextBuildForTesting,
  type SessionSearchSpawn,
} from './session-search-scanner.js';
import { SessionService } from './sessionService.js';

// Sibling of the dual-track parity suite in session-search-scanner.test.ts. It
// pins how many times one content search resolves its native helper, and what
// happens when the helper disappears between that resolution and the spawn.
describe('session-search-scanner helper resolution', () => {
  let tmpRoot: string;
  let runtimeBaseDir: string;
  let cwd: string;
  let service: SessionService;

  const SESSION_1 = '660e8400-e29b-41d4-a716-446655440001';

  beforeAll(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'session-search-dual-'));
  });

  afterAll(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  beforeEach(() => {
    runtimeBaseDir = fs.mkdtempSync(path.join(tmpRoot, 'rt-'));
    cwd = path.join(runtimeBaseDir, 'workspace');
    fs.mkdirSync(cwd, { recursive: true });
    service = new SessionService(cwd, { runtimeBaseDir });
    // Detached background builds have their own test suite; keep the dual-track
    // search-parity suite deterministic with zero unawaited background spawns.
    setSessionSearchTextBuildForTesting(false);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    resetSessionScannerCacheForTesting();
    resetSessionSearchScannerForTesting();
    resetSessionSearchTextBuildForTesting();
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

  it.each([
    { label: 'explicit helper at the file threshold', spawn: true },
    { label: 'env helper at the byte threshold', spawn: true, viaEnv: true },
    { label: 'below both thresholds', belowThresholds: true },
    { label: 'missing helper', missing: true },
    { label: 'search disabled', disable: 'QWEN_DISABLE_RUST_SESSION_SEARCH' },
    { label: 'scanner disabled', disable: 'QWEN_DISABLE_RUST_SESSION_SCAN' },
    { label: 'lone surrogate query', loneSurrogate: true },
  ])(
    'uses at most one helper resolution per search: $label',
    async (testCase) => {
      const needle = 'resolve-once-needle';
      writeRawSession(
        SESSION_1,
        JSON.stringify(
          makeRecord(SESSION_1, {
            uuid: 'u1',
            message: { role: 'user', parts: [{ text: `${needle}\uD800` }] },
          }),
        ) + '\n',
      );
      const actualBin = path.join(runtimeBaseDir, 'resolve-once-helper');
      // Use a non-canonical path without needing symlink privileges on Windows.
      const fakeBin = `${runtimeBaseDir}${path.sep}.${path.sep}${path.basename(actualBin)}`;
      if (!testCase.missing) fs.writeFileSync(actualBin, '', { mode: 0o755 });
      const expectedBinary = testCase.spawn
        ? fs.realpathSync(actualBin)
        : undefined;

      vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SCAN', '');
      vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SEARCH', '');
      if (testCase.disable) vi.stubEnv(testCase.disable, '1');
      vi.stubEnv('QWEN_SESSION_SCAN_BIN', testCase.viaEnv ? fakeBin : '');
      vi.stubEnv(
        'QWEN_SESSION_SEARCH_MIN_FILES',
        testCase.viaEnv || testCase.belowThresholds ? '2' : '1',
      );
      vi.stubEnv(
        'QWEN_SESSION_SEARCH_MIN_BYTES',
        testCase.viaEnv ? '1' : '1048576',
      );

      // Count resolution calls for the candidate path, not transcript I/O.
      const existsCalls: string[] = [];
      const realpathCalls: string[] = [];
      const spawnCalls: string[] = [];
      vi.resetModules();
      vi.doMock('node:fs', async (importOriginal) => {
        const actual = await importOriginal<typeof import('node:fs')>();
        const patched = {
          ...actual,
          existsSync: ((p: fs.PathLike) => {
            existsCalls.push(String(p));
            return actual.existsSync(p);
          }) as typeof actual.existsSync,
          realpathSync: ((p: fs.PathLike) => {
            realpathCalls.push(String(p));
            return actual.realpathSync(p);
          }) as typeof actual.realpathSync,
        };
        return { ...patched, default: patched };
      });

      try {
        const mod = await import('./session-search-scanner.js');
        mod.setSessionSearchSpawnForTesting(((command: string) => {
          spawnCalls.push(command);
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
              Object.assign(child, { killed: true });
              return true;
            },
          });
          setImmediate(() => {
            stdout.write('{"version":1,"type":"header"}\n');
            stdout.write('{"type":"done"}\n');
            stdout.end();
            Object.assign(child, { exitCode: 0 });
            child.emit('close', 0, null);
          });
          return child;
        }) as SessionSearchSpawn);

        const query = testCase.loneSurrogate ? `${needle}\uD800` : needle;
        const result = await mod.searchSessionContentInDir({
          chatsDir: chatsDir(),
          query,
          belongsToProject: async () => true,
          ...(testCase.viaEnv ? {} : { binaryPath: fakeBin }),
        });

        expect(result.hits.map((hit) => hit.sessionId)).toEqual(
          testCase.spawn ? [] : [SESSION_1],
        );
        expect(spawnCalls).toEqual(expectedBinary ? [expectedBinary] : []);
        const skipsResolution = testCase.disable || testCase.loneSurrogate;
        expect(existsCalls.filter((p) => p === fakeBin)).toHaveLength(
          skipsResolution ? 0 : 1,
        );
        expect(realpathCalls.filter((p) => p === fakeBin)).toHaveLength(
          skipsResolution || testCase.missing ? 0 : 1,
        );
      } finally {
        vi.doUnmock('node:fs');
        vi.resetModules();
      }
    },
  );

  it.each(['removed', 'disabled', 'available'] as const)(
    'refreshes the helper after an unavailable cache lookup: %s',
    async (state) => {
      const needle = 'cache-lookup-race-needle';
      writeRawSession(
        SESSION_1,
        JSON.stringify(
          makeRecord(SESSION_1, {
            uuid: 'cache-race',
            message: { role: 'user', parts: [{ text: needle }] },
          }),
        ) + '\n',
      );
      const fakeBin = path.join(runtimeBaseDir, 'cache-race-helper');
      fs.writeFileSync(fakeBin, '', { mode: 0o755 });
      vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SCAN', '');
      vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SEARCH', '');
      vi.stubEnv('QWEN_DISABLE_SESSION_SEARCH_TEXT_CACHE', '');
      vi.stubEnv('QWEN_SESSION_SCAN_BIN', fakeBin);
      vi.stubEnv('QWEN_SESSION_SEARCH_MIN_FILES', '1');
      vi.resetModules();
      vi.doMock('./session-search-text-cache.js', async (importOriginal) => {
        const actual =
          await importOriginal<
            typeof import('./session-search-text-cache.js')
          >();
        return {
          ...actual,
          isSessionSearchTextCacheDisabled: () => false,
          resolveSessionSearchTextCacheDir: async () => {
            await new Promise<void>((resolve) => setImmediate(resolve));
            if (state === 'removed') fs.rmSync(fakeBin);
            if (state === 'disabled')
              process.env['QWEN_DISABLE_RUST_SESSION_SCAN'] = '1';
            return undefined;
          },
        };
      });
      try {
        const mod = await import('./session-search-scanner.js');
        const spawns: string[] = [];
        mod.setSessionSearchSpawnForTesting(((command: string) => {
          spawns.push(command);
          const child = new EventEmitter() as ReturnType<SessionSearchSpawn>;
          const stdout = new PassThrough();
          Object.assign(child, {
            stdout,
            stdin: new PassThrough(),
            killed: false,
            exitCode: null,
            signalCode: null,
            kill: () => true,
          });
          setImmediate(() => {
            stdout.write('{"version":1,"type":"header"}\n{"type":"done"}\n');
            stdout.end();
            child.emit('close', 0, null);
          });
          return child;
        }) as SessionSearchSpawn);
        const result = await mod.searchSessionContentInDir({
          chatsDir: chatsDir(),
          query: needle,
          belongsToProject: async () => true,
          runtimeBaseDir,
        });
        expect(spawns).toEqual(
          state === 'available' ? [fs.realpathSync(fakeBin)] : [],
        );
        expect(result.hits.map((hit) => hit.sessionId)).toEqual(
          state === 'available' ? [] : [SESSION_1],
        );
      } finally {
        vi.doUnmock('./session-search-text-cache.js');
        vi.resetModules();
      }
    },
  );

  it.each([2, 1])(
    'only retries the legacy helper after cached search exits %s',
    async (exitCode) => {
      writeRawSession(
        SESSION_1,
        JSON.stringify(
          makeRecord(SESSION_1, {
            uuid: 'legacy-fallback',
            message: {
              role: 'user',
              parts: [{ text: 'legacy-fallback-needle' }],
            },
          }),
        ) + '\n',
      );
      const fakeBin = path.join(runtimeBaseDir, 'legacy-fallback-helper');
      fs.writeFileSync(fakeBin, '', { mode: 0o755 });
      vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SCAN', '');
      vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SEARCH', '');
      vi.stubEnv('QWEN_SESSION_SEARCH_MIN_FILES', '1');
      vi.resetModules();
      let resolutions = 0;
      vi.doMock('node:fs', async (importOriginal) => {
        const actual = await importOriginal<typeof import('node:fs')>();
        const patched = {
          ...actual,
          realpathSync: ((p: fs.PathLike) => {
            if (String(p) === fakeBin) resolutions++;
            return actual.realpathSync(p);
          }) as typeof fs.realpathSync,
        };
        return { ...patched, default: patched };
      });
      vi.doMock('./session-search-text-cache.js', async (importOriginal) => ({
        ...(await importOriginal<
          typeof import('./session-search-text-cache.js')
        >()),
        isSessionSearchTextCacheDisabled: () => false,
        resolveSessionSearchTextCacheDir: async () => runtimeBaseDir,
      }));
      try {
        const mod = await import('./session-search-scanner.js');
        const calls: string[] = [];
        mod.setSessionSearchSpawnForTesting(((
          command: string,
          args: readonly string[],
        ) => {
          calls.push(args[0]);
          const child = new EventEmitter() as ReturnType<SessionSearchSpawn>;
          const stdout = new PassThrough();
          Object.assign(child, {
            stdout,
            stdin: new PassThrough(),
            killed: false,
            exitCode: null,
            signalCode: null,
            kill: () => true,
          });
          setImmediate(() => {
            if (args[0] === 'search-sessions')
              stdout.write('{"version":1,"type":"header"}\n{"type":"done"}\n');
            stdout.end();
            child.emit(
              'close',
              args[0] === 'search-sessions' ? 0 : exitCode,
              null,
            );
          });
          return child;
        }) as SessionSearchSpawn);
        const result = await mod.searchSessionContentInDir({
          chatsDir: chatsDir(),
          query: 'legacy-fallback-needle',
          belongsToProject: async () => true,
          binaryPath: fakeBin,
          runtimeBaseDir,
        });
        expect(calls).toEqual(
          exitCode === 2
            ? ['search-sessions-text', 'search-sessions']
            : ['search-sessions-text'],
        );
        expect(resolutions).toBe(3);
        expect(result.hits.map((hit) => hit.sessionId)).toEqual(
          exitCode === 2 ? [] : [SESSION_1],
        );
      } finally {
        vi.doUnmock('node:fs');
        vi.doUnmock('./session-search-text-cache.js');
        vi.resetModules();
      }
    },
  );

  it('does not spawn a search helper that a concurrent catalog scan retired after the gate', async () => {
    // 64 transcripts and a signal make the byte-threshold pre-stat pass yield
    // once, which is where a concurrent catalog scan can retire the helper.
    writeRawSession(
      SESSION_1,
      JSON.stringify(
        makeRecord(SESSION_1, {
          uuid: 'u1',
          message: {
            role: 'user',
            parts: [{ text: 'retired-mid-search-needle' }],
          },
        }),
      ) + '\n',
    );
    for (let i = 0; i < 63; i++) {
      const fillerId = `990e8400-e29b-41d4-a716-44655544${String(i).padStart(4, '0')}`;
      writeRawSession(
        fillerId,
        JSON.stringify(
          makeRecord(fillerId, {
            uuid: `p${i}`,
            message: { role: 'user', parts: [{ text: 'unrelated filler' }] },
          }),
        ) + '\n',
      );
    }
    const fakeBin = path.join(runtimeBaseDir, 'retired-mid-search-helper');
    fs.writeFileSync(fakeBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SCAN', '');
    vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SEARCH', '');
    vi.stubEnv('QWEN_SESSION_SEARCH_MIN_FILES', '65');
    vi.stubEnv('QWEN_SESSION_SEARCH_MIN_BYTES', '1');

    const spawnCalls: string[] = [];
    let scanner: typeof import('./session-scanner.js') | undefined;
    vi.resetModules();
    try {
      const mod = await import('./session-search-scanner.js');
      const scannerMod = await import('./session-scanner.js');
      scanner = scannerMod;
      mod.setSessionSearchSpawnForTesting(((command: string) => {
        spawnCalls.push(command);
        throw new Error('unexpected search spawn');
      }) as unknown as SessionSearchSpawn);
      const abort = new AbortController();
      // Runs while the search is parked on its pre-stat yield and reports ENOENT
      // for the same helper, which retires it in this module instance.
      setImmediate(() => {
        scannerMod.setSessionScannerExecFileForTesting(((
          _file: string,
          _args: readonly string[],
          _opts: unknown,
          cb: (error: Error | null, stdout: string) => void,
        ) => {
          cb(Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }), '');
          return undefined as never;
        }) as unknown as SessionScannerExecFile);
        void scannerMod.scanCatalogWithRust(chatsDir(), {
          binaryPath: fakeBin,
        });
      });

      const result = await mod.searchSessionContentInDir({
        chatsDir: chatsDir(),
        query: 'retired-mid-search-needle',
        searchOptions: { signal: abort.signal },
        belongsToProject: async () => true,
        binaryPath: fakeBin,
      });

      expect(result.hits.map((hit) => hit.sessionId)).toEqual([SESSION_1]);
      expect(spawnCalls).toEqual([]);
    } finally {
      // The retired path lives in the scanner instance loaded after
      // vi.resetModules(), which the suite-level reset above does not reach.
      scanner?.resetSessionScannerCacheForTesting();
      vi.resetModules();
    }
  });

  it('does not spawn a search helper whose configured path is removed during the pre-stat yield', async () => {
    writeRawSession(
      SESSION_1,
      JSON.stringify(
        makeRecord(SESSION_1, {
          uuid: 'u1',
          message: {
            role: 'user',
            parts: [{ text: 'alias-removed-mid-search-needle' }],
          },
        }),
      ) + '\n',
    );
    for (let i = 0; i < 63; i++) {
      const fillerId = `9a0e8400-e29b-41d4-a716-44655544${String(i).padStart(4, '0')}`;
      writeRawSession(
        fillerId,
        JSON.stringify(
          makeRecord(fillerId, {
            uuid: `q${i}`,
            message: { role: 'user', parts: [{ text: 'unrelated filler' }] },
          }),
        ) + '\n',
      );
    }
    // Two hard links to one executable: removing the configured path leaves
    // the other directory entry in place (no symlink privilege needed).
    const actualBin = path.join(runtimeBaseDir, 'alias-removed-target');
    const aliasBin = path.join(runtimeBaseDir, 'alias-removed-alias');
    fs.writeFileSync(actualBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    fs.linkSync(actualBin, aliasBin);

    vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SCAN', '');
    vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SEARCH', '');
    vi.stubEnv('QWEN_SESSION_SEARCH_MIN_FILES', '65');
    vi.stubEnv('QWEN_SESSION_SEARCH_MIN_BYTES', '1');

    const spawnCalls: string[] = [];
    setSessionSearchSpawnForTesting(((command: string) => {
      spawnCalls.push(command);
      throw new Error('unexpected search spawn');
    }) as unknown as SessionSearchSpawn);
    const abort = new AbortController();
    // Runs while the search is parked on its pre-stat yield.
    setImmediate(() => {
      fs.rmSync(aliasBin);
    });

    const result = await searchSessionContentInDir({
      chatsDir: chatsDir(),
      query: 'alias-removed-mid-search-needle',
      searchOptions: { signal: abort.signal },
      belongsToProject: async () => true,
      binaryPath: aliasBin,
    });

    expect(result.hits.map((hit) => hit.sessionId)).toEqual([SESSION_1]);
    expect(spawnCalls).toEqual([]);
  });

  it('does not spawn a search helper after the scanner is disabled during the pre-stat yield', async () => {
    writeRawSession(
      SESSION_1,
      JSON.stringify(
        makeRecord(SESSION_1, {
          uuid: 'u1',
          message: {
            role: 'user',
            parts: [{ text: 'scanner-disabled-mid-search-needle' }],
          },
        }),
      ) + '\n',
    );
    for (let i = 0; i < 63; i++) {
      const fillerId = `9b0e8400-e29b-41d4-a716-44655544${String(i).padStart(4, '0')}`;
      writeRawSession(
        fillerId,
        JSON.stringify(
          makeRecord(fillerId, {
            uuid: `r${i}`,
            message: { role: 'user', parts: [{ text: 'unrelated filler' }] },
          }),
        ) + '\n',
      );
    }
    const fakeBin = path.join(runtimeBaseDir, 'disabled-mid-search-helper');
    fs.writeFileSync(fakeBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SCAN', '');
    vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SEARCH', '');
    vi.stubEnv('QWEN_SESSION_SCAN_BIN', fakeBin);
    vi.stubEnv('QWEN_SESSION_SEARCH_MIN_FILES', '65');
    vi.stubEnv('QWEN_SESSION_SEARCH_MIN_BYTES', '1');

    const spawnCalls: string[] = [];
    setSessionSearchSpawnForTesting(((command: string) => {
      spawnCalls.push(command);
      throw new Error('unexpected search spawn');
    }) as unknown as SessionSearchSpawn);
    const abort = new AbortController();
    // Runs while the search is parked on its pre-stat yield.
    setImmediate(() => {
      process.env['QWEN_DISABLE_RUST_SESSION_SCAN'] = '1';
    });

    const result = await searchSessionContentInDir({
      chatsDir: chatsDir(),
      query: 'scanner-disabled-mid-search-needle',
      searchOptions: { signal: abort.signal },
      belongsToProject: async () => true,
    });

    expect(result.hits.map((hit) => hit.sessionId)).toEqual([SESSION_1]);
    expect(spawnCalls).toEqual([]);
  });

  it('spawns the explicitly supplied helper after the pre-stat yield and keeps its result', async () => {
    writeRawSession(
      SESSION_1,
      JSON.stringify(
        makeRecord(SESSION_1, {
          uuid: 'u1',
          message: {
            role: 'user',
            parts: [{ text: 'yielded-spawn-needle' }],
          },
        }),
      ) + '\n',
    );
    for (let i = 0; i < 63; i++) {
      const fillerId = `9c0e8400-e29b-41d4-a716-44655544${String(i).padStart(4, '0')}`;
      writeRawSession(
        fillerId,
        JSON.stringify(
          makeRecord(fillerId, {
            uuid: `s${i}`,
            message: { role: 'user', parts: [{ text: 'unrelated filler' }] },
          }),
        ) + '\n',
      );
    }
    const fakeBin = path.join(runtimeBaseDir, 'yielded-spawn-helper');
    fs.writeFileSync(fakeBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SCAN', '');
    vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SEARCH', '');
    vi.stubEnv('QWEN_SESSION_SEARCH_MIN_FILES', '65');
    vi.stubEnv('QWEN_SESSION_SEARCH_MIN_BYTES', '1');

    const spawnCalls: string[] = [];
    const fakeSpawn = ((command: string) => {
      spawnCalls.push(command);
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
          Object.assign(child, { killed: true });
          return true;
        },
      });
      // A complete helper run that finds nothing. The JavaScript track
      // would find SESSION_1, so an empty result can only come from here.
      setImmediate(() => {
        stdout.write('{"version":1,"type":"header"}\n');
        stdout.write('{"type":"done"}\n');
        stdout.end();
        child.emit('close', 0, null);
      });
      return child;
    }) as unknown as SessionSearchSpawn;
    setSessionSearchSpawnForTesting(fakeSpawn);
    const abort = new AbortController();

    const result = await searchSessionContentInDir({
      chatsDir: chatsDir(),
      query: 'yielded-spawn-needle',
      searchOptions: { signal: abort.signal },
      belongsToProject: async () => true,
      binaryPath: fakeBin,
    });

    expect(spawnCalls).toEqual([fs.realpathSync(fakeBin)]);
    expect(result.hits).toEqual([]);
    setSessionSearchSpawnForTesting(undefined);
  });

  it('does not spawn a helper whose earlier resolution a concurrent scan retired', async () => {
    const fakeBin = path.join(runtimeBaseDir, 'retired-reused-resolution');
    fs.writeFileSync(fakeBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SCAN', '');
    vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SEARCH', '');

    const spawnCalls: string[] = [];
    let scanner: typeof import('./session-scanner.js') | undefined;
    vi.resetModules();
    try {
      const mod = await import('./session-search-scanner.js');
      const scannerMod = await import('./session-scanner.js');
      scanner = scannerMod;
      mod.setSessionSearchSpawnForTesting(((command: string) => {
        spawnCalls.push(command);
        throw new Error('unexpected search spawn');
      }) as unknown as SessionSearchSpawn);
      // The resolution is taken first; a catalog scan then retires the same
      // helper (ENOENT) before the result is passed on.
      const resolved = scannerMod.resolveSessionScanner(fakeBin);
      expect(resolved).toBe(fs.realpathSync(fakeBin));
      scannerMod.setSessionScannerExecFileForTesting(((
        _file: string,
        _args: readonly string[],
        _opts: unknown,
        cb: (error: Error | null, stdout: string) => void,
      ) => {
        cb(Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }), '');
        return undefined as never;
      }) as unknown as SessionScannerExecFile);
      await scannerMod.scanCatalogWithRust(chatsDir(), { binaryPath: fakeBin });

      const hits = await mod.searchSessionsWithRust({
        chatsDir: chatsDir(),
        lowerQuery: 'retired-reused-resolution-needle',
        maxFiles: 100,
        maxResults: 20,
        belongsToProject: async () => true,
        resolvedBinaryPath: resolved,
      });

      expect(hits).toBeUndefined();
      expect(spawnCalls).toEqual([]);
    } finally {
      scanner?.resetSessionScannerCacheForTesting();
      vi.resetModules();
    }
  });
});
