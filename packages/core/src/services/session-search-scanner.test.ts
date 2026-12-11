/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync, spawn, type SpawnOptions } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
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
import { content } from '../test-utils/model-fixtures.js';
import { wrapUserPromptSubmitContext } from '../utils/transcript-records.js';
import type { ChatRecord } from './chatRecordingService.js';
import {
  resetSessionScannerCacheForTesting,
  resolveSessionScanner,
  type SessionScannerExecFile,
} from './session-scanner.js';
import {
  getRustSessionSearchMinBytes,
  getRustSessionSearchMinFiles,
  isRustSessionSearchDisabled,
  resetSessionSearchScannerForTesting,
  resetSessionSearchTextBuildForTesting,
  searchSessionContentInDir,
  searchSessionsWithRust,
  setSessionSearchSpawnForTesting,
  setSessionSearchTextBuildForTesting,
  type SessionSearchSpawn,
} from './session-search-scanner.js';
import {
  SessionService,
  type SessionContentSearchHit,
} from './sessionService.js';

function detectLocalScannerIgnoringDisableEnv(): boolean {
  const prevScan = process.env['QWEN_DISABLE_RUST_SESSION_SCAN'];
  delete process.env['QWEN_DISABLE_RUST_SESSION_SCAN'];
  resetSessionScannerCacheForTesting();
  try {
    return resolveSessionScanner() !== undefined;
  } finally {
    if (prevScan === undefined) {
      delete process.env['QWEN_DISABLE_RUST_SESSION_SCAN'];
    } else {
      process.env['QWEN_DISABLE_RUST_SESSION_SCAN'] = prevScan;
    }
    resetSessionScannerCacheForTesting();
  }
}

const hasLocalScanner = detectLocalScannerIgnoringDisableEnv();

describe('session-search-scanner env controls', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    resetSessionScannerCacheForTesting();
    resetSessionSearchScannerForTesting();
  });

  it('honors QWEN_DISABLE_RUST_SESSION_SEARCH, QWEN_DISABLE_RUST_SESSION_SCAN, and threshold env vars', () => {
    vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SCAN', '');
    vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SEARCH', '1');
    expect(isRustSessionSearchDisabled()).toBe(true);

    vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SEARCH', '');
    vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SCAN', 'true');
    expect(isRustSessionSearchDisabled()).toBe(true);

    vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SCAN', '');
    expect(isRustSessionSearchDisabled()).toBe(false);

    vi.stubEnv('QWEN_SESSION_SEARCH_MIN_FILES', '0');
    expect(getRustSessionSearchMinFiles()).toBe(0);
    vi.stubEnv('QWEN_SESSION_SEARCH_MIN_FILES', 'bad');
    expect(getRustSessionSearchMinFiles()).toBe(16);

    vi.stubEnv('QWEN_SESSION_SEARCH_MIN_BYTES', '2048');
    expect(getRustSessionSearchMinBytes()).toBe(2048);
    vi.stubEnv('QWEN_SESSION_SEARCH_MIN_BYTES', '-1');
    expect(getRustSessionSearchMinBytes()).toBe(1024 * 1024);
  });
});

describe('session-search-scanner dual-track parity & fail-closed behavior', () => {
  let tmpRoot: string;
  let runtimeBaseDir: string;
  let cwd: string;
  let service: SessionService;

  const SESSION_1 = '660e8400-e29b-41d4-a716-446655440001';
  const SESSION_2 = '660e8400-e29b-41d4-a716-446655440002';
  const SESSION_3 = '660e8400-e29b-41d4-a716-446655440003';
  const SESSION_4 = '660e8400-e29b-41d4-a716-446655440004';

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

  // `search-sessions` stdout is metadata-only (match events carry offsets and
  // lengths, fallback events a name), so the default maxBuffer is the right
  // fail-fast ceiling even for oversized-line fixtures.
  function runSearchCli(query: string, threads: number): string {
    return execFileSync(
      resolveSessionScanner()!,
      [
        'search-sessions',
        chatsDir(),
        '--query-stdin',
        '--max-files',
        '20',
        '--threads',
        String(threads),
      ],
      { input: query, encoding: 'utf8' },
    );
  }

  async function runParity(
    query: string,
    options?: Parameters<SessionService['searchSessionContent']>[1],
    parityOptions: {
      expectRust?: boolean;
      useDefaultThreshold?: boolean;
      expectHelperFallback?: boolean;
    } = {},
  ) {
    const {
      expectRust = true,
      useDefaultThreshold = false,
      expectHelperFallback = false,
    } = parityOptions;
    vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SCAN', '');
    vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SEARCH', '');
    if (useDefaultThreshold) {
      vi.stubEnv('QWEN_SESSION_SEARCH_MIN_FILES', '');
      vi.stubEnv('QWEN_SESSION_SEARCH_MIN_BYTES', '');
    } else {
      vi.stubEnv('QWEN_SESSION_SEARCH_MIN_FILES', '0');
    }

    let spawnCount = 0;
    let sawHeader = false;
    let sawDone = false;
    let sawInvalidLine = false;
    let fallbackEvents = 0;
    let killedEarly = false;
    let exitCode: number | null = null;
    let closedPromise = Promise.resolve();
    const lstatSpy = vi.spyOn(fs, 'lstatSync');
    const openSpy = vi.spyOn(fs.promises, 'open');

    setSessionSearchSpawnForTesting(((
      command: string,
      args: readonly string[],
      spawnOpts: SpawnOptions,
    ) => {
      spawnCount += 1;
      const child = spawn(command, args, spawnOpts);
      const origKill = child.kill.bind(child);
      child.kill = ((...killArgs: Parameters<typeof child.kill>) => {
        killedEarly = true;
        return origKill(...killArgs);
      }) as typeof child.kill;
      let buf = '';
      child.stdout?.on('data', (chunk: Buffer) => {
        buf += chunk.toString('utf8');
        let nl = buf.indexOf('\n');
        while (nl !== -1) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (line) {
            try {
              const ev = JSON.parse(line) as { type?: unknown };
              if (ev.type === 'header') sawHeader = true;
              else if (ev.type === 'done') sawDone = true;
              else if (ev.type === 'fallback') fallbackEvents += 1;
              else if (ev.type !== 'match') sawInvalidLine = true;
            } catch {
              sawInvalidLine = true;
            }
          }
          nl = buf.indexOf('\n');
        }
      });
      closedPromise = new Promise<void>((resolve) => {
        child.once('close', (code) => {
          exitCode = code;
          resolve();
        });
        child.once('error', () => resolve());
      });
      return child;
    }) as unknown as SessionSearchSpawn);

    let rustHits: SessionContentSearchHit[];
    let lstatCalls = 0;
    let openCalls = 0;
    try {
      rustHits = await service.searchSessionContent(query, options);
      await closedPromise;
    } finally {
      // Capture spy counts BEFORE mockRestore(), which clears mock.calls in @vitest/spy.
      lstatCalls = lstatSpy.mock.calls.length;
      openCalls = openSpy.mock.calls.length;
      setSessionSearchSpawnForTesting(undefined);
      lstatSpy.mockRestore();
      openSpy.mockRestore();
    }

    if (expectRust) {
      expect(spawnCount).toBe(1);
      expect(sawHeader).toBe(true);
      expect(sawInvalidLine).toBe(false);
      const requestedCap = options?.maxResults ?? 20;
      const validEarlyStop = killedEarly && rustHits.length >= requestedCap;
      expect(sawDone || validEarlyStop).toBe(true);
      if (!validEarlyStop) {
        expect(exitCode).toBe(0);
      }
      expect(lstatCalls).toBe(0);
      if (!expectHelperFallback) {
        expect(fallbackEvents).toBe(0);
        // Each confirmed Rust match must open the file exactly once (no silent JS rescue).
        expect(openCalls).toBe(rustHits.length);
      }
      if (expectHelperFallback) {
        // Pin that the escalation actually happened: a prefilter change that
        // silently stops (or starts) triggering here must not pass unnoticed.
        expect(fallbackEvents).toBeGreaterThan(0);
      }
    } else {
      expect(spawnCount).toBe(0);
    }

    vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SEARCH', '1');
    const jsHits = await service.searchSessionContent(query, options);

    expect(rustHits).toEqual(jsHits);
    return rustHits;
  }

  it.skipIf(!hasLocalScanner)(
    'matches JS exactly across Unicode whitespace, NEL (U+0085), sigma, U+0130, Deseret, CJK, and emoji',
    async () => {
      // U+0085 (NEL) is NOT ECMA-262 whitespace, whereas U+FEFF and U+3000 ARE.
      writeRawSession(
        SESSION_1,
        [
          JSON.stringify(
            makeRecord(SESSION_1, {
              uuid: 'u1',
              type: 'user',
              message: {
                role: 'user',
                parts: [
                  {
                    text: 'alpha\u0085beta gamma\uFEFF\u3000delta 过载诊断 🚀',
                  },
                ],
              },
            }),
          ),
        ].join('\n') + '\n',
        new Date('2026-12-04T01:00:00Z'),
      );

      writeRawSession(
        SESSION_2,
        [
          JSON.stringify(
            makeRecord(SESSION_2, {
              uuid: 'u2',
              type: 'assistant',
              message: {
                role: 'model',
                parts: [{ text: `${'İ'.repeat(20)} ΟΔΥΣΣΕΥΣ 𐐀𐐯𐑊𐐮𐐻𐐯𐐼` }],
              },
            }),
          ),
        ].join('\n') + '\n',
        new Date('2026-12-04T02:00:00Z'),
      );

      // NEL does not collapse to a space, so "alpha beta" must NOT match.
      expect(await runParity('alpha beta')).toEqual([]);
      expect(await runParity('alpha\u0085beta')).toHaveLength(1);
      // U+FEFF and U+3000 DO collapse to a single space.
      expect(await runParity('gamma delta')).toHaveLength(1);
      expect(await runParity('过载诊断 🚀')).toHaveLength(1);
      expect(await runParity('οδυσσευς')).toHaveLength(1);
      expect(await runParity('𐐨𐐯𐑊𐐮𐐻𐐯𐐼')).toHaveLength(1);
    },
  );

  it.skipIf(!hasLocalScanner)(
    'handles duplicate/escaped "type" keys and subtype:null directly in Rust identically to JS',
    async () => {
      const header = JSON.stringify(
        makeRecord(SESSION_1, {
          uuid: 'h1',
          type: 'system',
          subtype: 'session_source',
        }),
      );
      // Duplicate top-level "type" overriding earlier "system", plus escaped "t\u0079pe"
      const dupType = `{"uuid":"u1","parentUuid":"h1","sessionId":"${SESSION_1}","timestamp":"2026-12-04T00:00:01Z","type":"system","padding":"${'x'.repeat(200)}","type":"assistant","message":{"role":"model","parts":[{"text":"duplicate-type-hit"}]}}`;
      const escType = `{"uuid":"u2","parentUuid":"u1","sessionId":"${SESSION_1}","timestamp":"2026-12-04T00:00:02Z","type":"system","t\\u0079pe":"assistant","message":{"role":"model","parts":[{"text":"escaped-type-hit"}]}}`;
      // subtype: null IS `!== undefined` in JS and must be skipped
      const nullSubtype = `{"uuid":"u3","parentUuid":"u2","sessionId":"${SESSION_1}","timestamp":"2026-12-04T00:00:03Z","type":"user","subtype":null,"message":{"role":"user","parts":[{"text":"null-subtype-must-skip"}]}}`;
      writeRawSession(
        SESSION_1,
        [header, nullSubtype, dupType, escType].join('\n') + '\n',
        new Date('2026-12-04T01:00:00Z'),
      );

      expect(await runParity('null-subtype-must-skip')).toEqual([]);
      expect((await runParity('duplicate-type-hit'))[0]?.sessionId).toBe(
        SESSION_1,
      );
      expect((await runParity('escaped-type-hit'))[0]?.sessionId).toBe(
        SESSION_1,
      );
    },
  );

  it.skipIf(!hasLocalScanner)(
    'escalates glued }{ and }GARBAGE{ lines to file-level fallback identically to JS',
    async () => {
      const sys = JSON.stringify(
        makeRecord(SESSION_2, {
          uuid: 's1',
          type: 'system',
          subtype: 'ui_telemetry',
        }),
      );
      const userGlued = JSON.stringify(
        makeRecord(SESSION_2, {
          uuid: 's2',
          type: 'user',
          message: { role: 'user', parts: [{ text: 'glued-record-needle' }] },
        }),
      );
      writeRawSession(
        SESSION_2,
        `${sys}\n${sys}GARBAGE${userGlued}\n`,
        new Date('2026-12-04T02:00:00Z'),
      );

      expect(
        (
          await runParity('glued-record-needle', undefined, {
            expectHelperFallback: true,
          })
        )[0]?.sessionId,
      ).toBe(SESSION_2);
    },
  );

  it.skipIf(!hasLocalScanner)(
    'does not let foreign-project sessions starve maxResults and preserves mtime DESC order',
    async () => {
      const otherCwd = path.join(runtimeBaseDir, 'other-project');
      // Newest two sessions belong to another project, older two belong to current project
      writeRawSession(
        SESSION_4,
        JSON.stringify(
          makeRecord(SESSION_4, {
            uuid: 'f4',
            cwd: otherCwd,
            message: { role: 'user', parts: [{ text: 'shared needle' }] },
          }),
        ) + '\n',
        new Date('2026-12-04T04:00:00Z'),
      );
      writeRawSession(
        SESSION_3,
        JSON.stringify(
          makeRecord(SESSION_3, {
            uuid: 'f3',
            cwd: otherCwd,
            message: { role: 'user', parts: [{ text: 'shared needle' }] },
          }),
        ) + '\n',
        new Date('2026-12-04T03:00:00Z'),
      );
      writeRawSession(
        SESSION_2,
        JSON.stringify(
          makeRecord(SESSION_2, {
            uuid: 'f2',
            message: { role: 'user', parts: [{ text: 'shared needle two' }] },
          }),
        ) + '\n',
        new Date('2026-12-04T02:00:00Z'),
      );
      writeRawSession(
        SESSION_1,
        JSON.stringify(
          makeRecord(SESSION_1, {
            uuid: 'f1',
            message: { role: 'user', parts: [{ text: 'shared needle one' }] },
          }),
        ) + '\n',
        new Date('2026-12-04T01:00:00Z'),
      );

      const hits = await runParity('shared needle', { maxResults: 2 });
      expect(hits.map((h) => h.sessionId)).toEqual([SESSION_2, SESSION_1]);
    },
  );

  it.skipIf(!hasLocalScanner)(
    'handles multi-part joining, displayText overrides, hook-context stripping, lone surrogates, and flag-like queries',
    async () => {
      writeRawSession(
        SESSION_1,
        [
          JSON.stringify(
            makeRecord(SESSION_1, {
              uuid: 'u1',
              type: 'user',
              message: content(
                'user',
                { text: 'cross' },
                { text: 'boundary' },
                {
                  text: wrapUserPromptSubmitContext('hidden hook secret'),
                },
              ),
            }),
          ),
          JSON.stringify(
            makeRecord(SESSION_1, {
              uuid: 'u2',
              type: 'user',
              systemPayload: { displayText: '', hookContext: 'h' },
              message: {
                role: 'user',
                parts: [{ text: 'hidden model-only text' }],
              },
            } as Partial<ChatRecord> & { uuid: string }),
          ),
          // Flag-like text (--max-files) must pass safely via stdin
          JSON.stringify(
            makeRecord(SESSION_1, {
              uuid: 'a1',
              type: 'assistant',
              message: {
                role: 'model',
                parts: [{ text: 'pass --max-files 10 via stdin' }],
              },
            }),
          ),
        ].join('\n') + '\n',
        new Date('2026-12-04T02:00:00Z'),
      );

      expect(await runParity('hidden hook secret')).toEqual([]);
      expect(await runParity('hidden model-only text')).toEqual([]);
      expect(await runParity('cross boundary')).toHaveLength(1);
      expect(await runParity('--max-files 10')).toHaveLength(1);

      // Lone UTF-16 surrogate in assistant text matches natively via segment
      // splitting with zero fallbacks (the query itself is surrogate-free).
      writeRawSession(
        SESSION_2,
        [
          JSON.stringify(
            makeRecord(SESSION_2, {
              uuid: 's1',
              type: 'user',
              message: { role: 'user', parts: [{ text: 'header' }] },
            }),
          ),
          `{"uuid":"a2","parentUuid":"s1","sessionId":"${SESSION_2}","timestamp":"2026-12-04T00:00:03Z","type":"assistant","message":{"role":"model","parts":[{"text":"lone\\uD800surrogate-marker"}]}}`,
        ].join('\n') + '\n',
        new Date('2026-12-04T01:00:00Z'),
      );

      expect(await runParity('surrogate-marker')).toHaveLength(1);
      // Lone surrogate in query bypasses Rust safely without UTF-8 corruption
      expect(
        await runParity('\uD800', undefined, { expectRust: false }),
      ).toHaveLength(1);
    },
  );

  it.skipIf(!hasLocalScanner || process.platform === 'win32')(
    'refuses symlinked transcripts and FIFO pipes without disclosing or hanging',
    async () => {
      const outsideFile = path.join(runtimeBaseDir, 'secret-outside.jsonl');
      fs.writeFileSync(
        outsideFile,
        JSON.stringify(
          makeRecord(SESSION_1, {
            uuid: 'o1',
            message: { role: 'user', parts: [{ text: 'outside-secret' }] },
          }),
        ) + '\n',
      );
      fs.symlinkSync(outsideFile, path.join(chatsDir(), `${SESSION_1}.jsonl`));
      execFileSync('mkfifo', [path.join(chatsDir(), `${SESSION_2}.jsonl`)]);
      writeRawSession(
        SESSION_3,
        JSON.stringify(
          makeRecord(SESSION_3, {
            uuid: 'ok1',
            message: { role: 'user', parts: [{ text: 'safe-regular-hit' }] },
          }),
        ) + '\n',
      );

      expect(await runParity('outside-secret')).toEqual([]);
      const hits = await runParity('safe-regular-hit');
      expect(hits.map((h) => h.sessionId)).toEqual([SESSION_3]);
    },
  );

  it('falls back cleanly to JS when the Rust helper crashes or truncates stdout mid-stream', async () => {
    writeRawSession(
      SESSION_1,
      JSON.stringify(
        makeRecord(SESSION_1, {
          uuid: 'u1',
          message: { role: 'user', parts: [{ text: 'crash-recovery-needle' }] },
        }),
      ) + '\n',
    );

    const fakeBin = path.join(runtimeBaseDir, 'fake-helper');
    fs.writeFileSync(fakeBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    let spawnCalls = 0;
    const fakeSpawn = (() => {
      spawnCalls += 1;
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
      // Emit valid header, then die without {"type":"done"}
      setImmediate(() => {
        stdout.write('{"version":1,"type":"header"}\n');
        stdout.end();
        child.emit('close', 1, null);
      });
      return child;
    }) as unknown as SessionSearchSpawn;

    setSessionSearchSpawnForTesting(fakeSpawn);
    vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SCAN', '');
    vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SEARCH', '');
    vi.stubEnv('QWEN_SESSION_SEARCH_MIN_FILES', '0');

    const hits = await searchSessionContentInDir({
      chatsDir: chatsDir(),
      query: 'crash-recovery-needle',
      belongsToProject: async () => true,
      binaryPath: fakeBin,
    });

    expect(spawnCalls).toBe(1);
    expect(hits).toHaveLength(1);
    expect(hits[0]?.sessionId).toBe(SESSION_1);
  });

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
        const hits = await mod.searchSessionContentInDir({
          chatsDir: chatsDir(),
          query,
          belongsToProject: async () => true,
          ...(testCase.viaEnv ? {} : { binaryPath: fakeBin }),
        });

        expect(hits.map((hit) => hit.sessionId)).toEqual(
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
        const hits = await mod.searchSessionContentInDir({
          chatsDir: chatsDir(),
          query: needle,
          belongsToProject: async () => true,
          runtimeBaseDir,
        });
        expect(spawns).toEqual(
          state === 'available' ? [fs.realpathSync(fakeBin)] : [],
        );
        expect(hits.map((hit) => hit.sessionId)).toEqual(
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
        const hits = await mod.searchSessionContentInDir({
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
        expect(hits.map((hit) => hit.sessionId)).toEqual(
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

      const hits = await mod.searchSessionContentInDir({
        chatsDir: chatsDir(),
        query: 'retired-mid-search-needle',
        searchOptions: { signal: abort.signal },
        belongsToProject: async () => true,
        binaryPath: fakeBin,
      });

      expect(hits.map((hit) => hit.sessionId)).toEqual([SESSION_1]);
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

    const hits = await searchSessionContentInDir({
      chatsDir: chatsDir(),
      query: 'alias-removed-mid-search-needle',
      searchOptions: { signal: abort.signal },
      belongsToProject: async () => true,
      binaryPath: aliasBin,
    });

    expect(hits.map((hit) => hit.sessionId)).toEqual([SESSION_1]);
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

    const hits = await searchSessionContentInDir({
      chatsDir: chatsDir(),
      query: 'scanner-disabled-mid-search-needle',
      searchOptions: { signal: abort.signal },
      belongsToProject: async () => true,
    });

    expect(hits.map((hit) => hit.sessionId)).toEqual([SESSION_1]);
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

    const hits = await searchSessionContentInDir({
      chatsDir: chatsDir(),
      query: 'yielded-spawn-needle',
      searchOptions: { signal: abort.signal },
      belongsToProject: async () => true,
      binaryPath: fakeBin,
    });

    expect(spawnCalls).toEqual([fs.realpathSync(fakeBin)]);
    expect(hits).toEqual([]);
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

  it('retires permanent exit codes (2 and 127) while keeping transient exit code 1 retryable', async () => {
    const runTwice = async (exitCode: number, binName: string) => {
      const fakeBin = path.join(runtimeBaseDir, binName);
      fs.writeFileSync(fakeBin, `#!/bin/sh\nexit ${exitCode}\n`, {
        mode: 0o755,
      });

      let calls = 0;
      const fakeSpawn = (() => {
        calls += 1;
        const child = new EventEmitter() as ReturnType<SessionSearchSpawn>;
        const stdout = new PassThrough();
        const stdin = new PassThrough();
        Object.assign(child, {
          stdout,
          stdin,
          killed: false,
          exitCode: null,
          signalCode: null,
          kill: () => true,
        });
        setImmediate(() => {
          stdout.end();
          child.emit('close', exitCode, null);
        });
        return child;
      }) as unknown as SessionSearchSpawn;

      setSessionSearchSpawnForTesting(fakeSpawn);
      expect(
        await searchSessionsWithRust({
          chatsDir: chatsDir(),
          lowerQuery: 'x',
          maxFiles: 10,
          maxResults: 5,
          belongsToProject: async () => true,
          binaryPath: fakeBin,
        }),
      ).toBeUndefined();
      expect(
        await searchSessionsWithRust({
          chatsDir: chatsDir(),
          lowerQuery: 'x',
          maxFiles: 10,
          maxResults: 5,
          belongsToProject: async () => true,
          binaryPath: fakeBin,
        }),
      ).toBeUndefined();
      return calls;
    };

    expect(await runTwice(127, 'missing-exec')).toBe(1);
    expect(await runTwice(2, 'incompatible-helper')).toBe(1);
    expect(await runTwice(1, 'transient-io-error')).toBe(2);
  });

  it('recovers via single-file fallback when a Rust match offset is stale or torn', async () => {
    const filePath = writeRawSession(
      SESSION_1,
      [
        JSON.stringify(
          makeRecord(SESSION_1, {
            uuid: 'u1',
            message: { role: 'user', parts: [{ text: 'first line' }] },
          }),
        ),
        JSON.stringify(
          makeRecord(SESSION_1, {
            uuid: 'u2',
            message: { role: 'user', parts: [{ text: 'stale-offset-needle' }] },
          }),
        ),
      ].join('\n') + '\n',
    );
    const stat = fs.statSync(filePath);
    const fakeBin = path.join(runtimeBaseDir, 'stale-helper');
    fs.writeFileSync(fakeBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    const fakeSpawn = (() => {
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
        // Point inside line 1 mid-byte (fails prev-sentinel boundary check)
        stdout.write(
          JSON.stringify({
            type: 'match',
            name: `${SESSION_1}.jsonl`,
            sessionId: SESSION_1,
            cwd,
            lineOffset: 5,
            lineLength: 10,
            fileSize: stat.size,
            dev: stat.dev,
            ino: stat.ino,
          }) + '\n',
        );
        stdout.write('{"type":"done"}\n');
        stdout.end();
        child.emit('close', 0, null);
      });
      return child;
    }) as unknown as SessionSearchSpawn;

    setSessionSearchSpawnForTesting(fakeSpawn);
    const hits = await searchSessionsWithRust({
      chatsDir: chatsDir(),
      lowerQuery: 'stale-offset-needle',
      maxFiles: 10,
      maxResults: 5,
      belongsToProject: async () => true,
      binaryPath: fakeBin,
    });
    expect(hits).toHaveLength(1);
    expect(hits?.[0]?.sessionId).toBe(SESSION_1);
    expect(hits?.[0]?.snippet).toContain('stale-offset-needle');
  });

  it('kills the Rust helper early as soon as maxResults confirmed hits are collected', async () => {
    const file1 = writeRawSession(
      SESSION_1,
      JSON.stringify(
        makeRecord(SESSION_1, {
          uuid: 'u1',
          message: { role: 'user', parts: [{ text: 'early-stop-needle' }] },
        }),
      ) + '\n',
    );
    const stat1 = fs.statSync(file1);
    const lineLen = stat1.size - 1;
    const fakeBin = path.join(runtimeBaseDir, 'early-helper');
    fs.writeFileSync(fakeBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    let killCalled = false;
    const fakeSpawn = (() => {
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
          killCalled = true;
          Object.assign(child, { killed: true });
          stdout.end();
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
            lineLength: lineLen,
            fileSize: stat1.size,
            dev: stat1.dev,
            ino: stat1.ino,
          }) + '\n',
        );
        // Deliberately leave stdout open without {"type":"done"} to prove early-stop returns immediately
      });
      return child;
    }) as unknown as SessionSearchSpawn;

    setSessionSearchSpawnForTesting(fakeSpawn);
    const hits = await searchSessionsWithRust({
      chatsDir: chatsDir(),
      lowerQuery: 'early-stop-needle',
      maxFiles: 10,
      maxResults: 1,
      belongsToProject: async () => true,
      binaryPath: fakeBin,
    });
    expect(killCalled).toBe(true);
    expect(hits).toHaveLength(1);
    expect(hits?.[0]?.sessionId).toBe(SESSION_1);
  });

  it.skipIf(!hasLocalScanner)(
    'matches CRLF, standalone CR, and no-trailing-newline transcripts identically to JS',
    async () => {
      const r1 = JSON.stringify(
        makeRecord(SESSION_1, {
          uuid: 'u1',
          type: 'system',
          subtype: 'session_source',
        }),
      );
      const r2 = JSON.stringify(
        makeRecord(SESSION_1, {
          uuid: 'u2',
          type: 'assistant',
          message: { role: 'model', parts: [{ text: 'crlf-needle' }] },
        }),
      );
      const r3 = JSON.stringify(
        makeRecord(SESSION_1, {
          uuid: 'u3',
          type: 'assistant',
          message: { role: 'model', parts: [{ text: 'cr-only-needle' }] },
        }),
      );
      writeRawSession(
        SESSION_1,
        `${r1}\r\n${r2}\r${r3}`,
        new Date('2026-12-04T01:00:00Z'),
      );

      expect((await runParity('crlf-needle'))[0]?.sessionId).toBe(SESSION_1);
      expect((await runParity('cr-only-needle'))[0]?.sessionId).toBe(SESSION_1);
    },
  );

  it.skipIf(!hasLocalScanner || process.platform === 'win32')(
    'does not let a newer symlink consume a maxFiles slot on either track',
    async () => {
      const outside = path.join(runtimeBaseDir, 'outside-newer.jsonl');
      fs.writeFileSync(
        outside,
        JSON.stringify(
          makeRecord(SESSION_1, {
            uuid: 'o1',
            message: { role: 'user', parts: [{ text: 'slot-needle' }] },
          }),
        ) + '\n',
      );
      const oldTime = new Date('2026-12-04T01:00:00Z');
      writeRawSession(
        SESSION_2,
        JSON.stringify(
          makeRecord(SESSION_2, {
            uuid: 'u2',
            message: { role: 'user', parts: [{ text: 'slot-needle' }] },
          }),
        ) + '\n',
        oldTime,
      );
      fs.symlinkSync(outside, path.join(chatsDir(), `${SESSION_1}.jsonl`));

      const hits = await runParity('slot-needle', { maxFiles: 1 });
      expect(hits.map((h) => h.sessionId)).toEqual([SESSION_2]);
    },
  );

  it.skipIf(!hasLocalScanner)(
    'handles fractional, zero, NaN, and Infinity maxFiles bounds identically to JS',
    async () => {
      writeRawSession(
        SESSION_1,
        JSON.stringify(
          makeRecord(SESSION_1, {
            uuid: 'u1',
            message: { role: 'user', parts: [{ text: 'bounds-needle' }] },
          }),
        ) + '\n',
        new Date('2026-12-04T01:00:00Z'),
      );
      writeRawSession(
        SESSION_2,
        JSON.stringify(
          makeRecord(SESSION_2, {
            uuid: 'u2',
            message: { role: 'user', parts: [{ text: 'bounds-needle' }] },
          }),
        ) + '\n',
        new Date('2026-12-04T02:00:00Z'),
      );
      writeRawSession(
        SESSION_3,
        JSON.stringify(
          makeRecord(SESSION_3, {
            uuid: 'u3',
            message: { role: 'user', parts: [{ text: 'bounds-needle' }] },
          }),
        ) + '\n',
        new Date('2026-12-04T03:00:00Z'),
      );

      expect((await runParity('bounds-needle', { maxFiles: 1.9 })).length).toBe(
        1,
      );
      expect((await runParity('bounds-needle', { maxFiles: 0 })).length).toBe(
        1,
      );
      expect(
        (
          await runParity('bounds-needle', {
            maxFiles: Number.NEGATIVE_INFINITY,
          })
        ).length,
      ).toBe(1);
      expect(
        await runParity(
          'bounds-needle',
          { maxFiles: Number.NaN },
          { expectRust: false },
        ),
      ).toEqual([]);
      expect(
        (
          await runParity('bounds-needle', {
            maxFiles: Number.POSITIVE_INFINITY,
          })
        ).length,
      ).toBe(3);
      expect(
        (await runParity('bounds-needle', { maxFiles: 1e30 })).length,
      ).toBe(3);
    },
  );

  it.skipIf(!hasLocalScanner)(
    'breaks equal-mtime ties deterministically by filename across Rust and JS at the default threshold',
    async () => {
      const sameMtime = new Date('2026-12-04T05:00:00Z');
      // Create 16 sessions in non-sorted insertion order to trigger the default Rust threshold (16)
      const ids = [
        '990e8400-e29b-41d4-a716-446655440010',
        '3fdba35f-e29b-41d4-a716-446655440001',
        '19581e27-e29b-41d4-a716-446655440002',
        'aa0e8400-e29b-41d4-a716-446655440003',
        '010e8400-e29b-41d4-a716-446655440004',
        'ff0e8400-e29b-41d4-a716-446655440005',
        '550e8400-e29b-41d4-a716-446655440006',
        '00000001-e29b-41d4-a716-446655440007',
        '770e8400-e29b-41d4-a716-446655440008',
        '220e8400-e29b-41d4-a716-446655440009',
        '880e8400-e29b-41d4-a716-446655440011',
        '440e8400-e29b-41d4-a716-446655440012',
        'cc0e8400-e29b-41d4-a716-446655440013',
        '110e8400-e29b-41d4-a716-446655440014',
        'dd0e8400-e29b-41d4-a716-446655440015',
        '00000000-e29b-41d4-a716-446655440016',
      ];
      for (const id of ids) {
        writeRawSession(
          id,
          JSON.stringify(
            makeRecord(id, {
              uuid: `u-${id.slice(0, 8)}`,
              message: {
                role: 'user',
                parts: [{ text: `tie-needle ${id}` }],
              },
            }),
          ) + '\n',
          sameMtime,
        );
      }

      const expectedSorted = [...ids].sort((a, b) =>
        a < b ? -1 : a > b ? 1 : 0,
      );

      const single = await runParity(
        'tie-needle',
        { maxFiles: 1, maxResults: 1 },
        { useDefaultThreshold: true },
      );
      expect(single.map((h) => h.sessionId)).toEqual([expectedSorted[0]]);

      const topFour = await runParity(
        'tie-needle',
        { maxFiles: 4, maxResults: 4 },
        { useDefaultThreshold: true },
      );
      expect(topFour.map((h) => h.sessionId)).toEqual(
        expectedSorted.slice(0, 4),
      );
    },
  );

  it('skips unverifiable-identity (EUNVERIFIABLE) files fail-closed without a second plain open', async () => {
    const filePath = writeRawSession(
      SESSION_1,
      JSON.stringify(
        makeRecord(SESSION_1, {
          uuid: 'u1',
          message: { role: 'user', parts: [{ text: 'unverifiable-needle' }] },
        }),
      ) + '\n',
    );
    const stat1 = fs.statSync(filePath, { bigint: true });

    // Simulate a volume without O_NOFOLLOW that reports inode 0 so real openNoFollow rejects with EUNVERIFIABLE.
    const openSpy = vi.fn();
    vi.resetModules();
    vi.doMock('node:fs', async (importOriginal) => {
      const actual = await importOriginal<typeof import('node:fs')>();
      const constants = { ...actual.constants, O_NOFOLLOW: undefined };
      const promises = {
        ...actual.promises,
        open: (async (
          p: fs.PathLike,
          flags?: string | number,
          mode?: fs.Mode,
        ) => {
          openSpy(p, flags);
          return actual.promises.open(p, flags, mode);
        }) as typeof actual.promises.open,
        lstat: (async (p: fs.PathLike, opts?: fs.StatOptions) => {
          const real = await actual.promises.lstat(p, opts as { bigint: true });
          if (String(p) === filePath) {
            return Object.assign(
              Object.create(Object.getPrototypeOf(real)),
              real,
              {
                isSymbolicLink: () => false,
                ino: 0n,
                dev: 1n,
              },
            );
          }
          return real;
        }) as typeof actual.promises.lstat,
      };
      const patched = { ...actual, constants, promises };
      return { ...patched, default: patched };
    });

    try {
      const mod = await import('./session-search-scanner.js');

      // 1. Direct JS single-file reader must skip fail-closed without a second plain open.
      const jsHit = await mod.searchSessionFileForQuery(
        filePath,
        'unverifiable-needle',
        async () => true,
      );
      expect(jsHit).toBeUndefined();
      expect(openSpy).toHaveBeenCalledTimes(1);

      // 2. Rust confirmation path must also skip fail-closed without retrying via plain open or single-file fallback.
      openSpy.mockClear();
      const fakeBin = path.join(runtimeBaseDir, 'unverifiable-helper');
      fs.writeFileSync(fakeBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      const fakeSpawn = (() => {
        const child = new EventEmitter() as ReturnType<SessionSearchSpawn>;
        const stdout = new PassThrough();
        const stdin = new PassThrough();
        Object.assign(child, {
          stdout,
          stdin,
          killed: false,
          exitCode: null,
          signalCode: null,
          kill: () => true,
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
          child.emit('close', 0, null);
        });
        return child;
      }) as unknown as SessionSearchSpawn;
      mod.setSessionSearchSpawnForTesting(fakeSpawn);

      const rustHits = await mod.searchSessionsWithRust({
        chatsDir: chatsDir(),
        lowerQuery: 'unverifiable-needle',
        maxFiles: 10,
        maxResults: 5,
        belongsToProject: async () => true,
        binaryPath: fakeBin,
      });
      expect(rustHits).toEqual([]);
      expect(openSpy).toHaveBeenCalledTimes(1);
      mod.resetSessionSearchScannerForTesting();
    } finally {
      vi.doUnmock('node:fs');
      vi.resetModules();
    }
  });

  it('confirms >53-bit string dev/ino identifiers directly with one open and no JS rescue', async () => {
    const file1 = writeRawSession(
      SESSION_1,
      JSON.stringify(
        makeRecord(SESSION_1, {
          uuid: 'u1',
          message: { role: 'user', parts: [{ text: 'bigint-ino-needle' }] },
        }),
      ) + '\n',
    );
    const stat1 = fs.statSync(file1, { bigint: true });
    const highIno = 18446744073709551615n;
    const fakeBin = path.join(runtimeBaseDir, 'bigint-helper');
    fs.writeFileSync(fakeBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    const openSpy = vi.fn();
    vi.resetModules();
    vi.doMock('node:fs', async (importOriginal) => {
      const actual = await importOriginal<typeof import('node:fs')>();
      const promises = {
        ...actual.promises,
        open: (async (
          p: fs.PathLike,
          flags?: string | number,
          mode?: fs.Mode,
        ) => {
          openSpy(p);
          const handle = await actual.promises.open(p, flags, mode);
          if (String(p) === file1) {
            const origStat = handle.stat.bind(handle);
            handle.stat = (async (opts?: fs.StatOptions) => {
              const real = await origStat(opts as { bigint: true });
              if ((opts as { bigint?: boolean } | undefined)?.bigint) {
                return Object.assign(
                  Object.create(Object.getPrototypeOf(real)),
                  real,
                  { ino: highIno },
                );
              }
              return real;
            }) as typeof handle.stat;
          }
          return handle;
        }) as typeof actual.promises.open,
      };
      const patched = { ...actual, promises };
      return { ...patched, default: patched };
    });

    try {
      const mod = await import('./session-search-scanner.js');
      const fakeSpawn = (() => {
        const child = new EventEmitter() as ReturnType<SessionSearchSpawn>;
        const stdout = new PassThrough();
        const stdin = new PassThrough();
        Object.assign(child, {
          stdout,
          stdin,
          killed: false,
          exitCode: null,
          signalCode: null,
          kill: () => true,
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
              ino: String(highIno),
            }) + '\n',
          );
          stdout.write('{"type":"done"}\n');
          stdout.end();
          child.emit('close', 0, null);
        });
        return child;
      }) as unknown as SessionSearchSpawn;

      mod.setSessionSearchSpawnForTesting(fakeSpawn);
      const hits = await mod.searchSessionsWithRust({
        chatsDir: chatsDir(),
        lowerQuery: 'bigint-ino-needle',
        maxFiles: 10,
        maxResults: 5,
        belongsToProject: async () => true,
        binaryPath: fakeBin,
      });
      expect(hits).toHaveLength(1);
      expect(hits?.[0]?.sessionId).toBe(SESSION_1);
      // Exactly 1 open proves the >53-bit BigInt identity matched directly without JS rescue.
      expect(openSpy).toHaveBeenCalledTimes(1);
      mod.resetSessionSearchScannerForTesting();
    } finally {
      vi.doUnmock('node:fs');
      vi.resetModules();
    }
  });

  it.skipIf(!hasLocalScanner)(
    'matches JS across 256 KiB chunk-boundary CRLF, UTF-8 BOM, single-newline empty hook context, nested duplicate keys, and distinct matched sessionId',
    async () => {
      // 1. \r\n split across the 256 KiB Rust read buffer boundary (byte 262143 = \r, 262144 = \n)
      const hdr = JSON.stringify({
        ...makeRecord(SESSION_1, {
          uuid: 'h1',
          type: 'system',
          subtype: 'session_source',
        }),
        pad: '',
      });
      const padLen = 262_143 - Buffer.byteLength(hdr, 'utf8');
      const paddedHdr = hdr.replace(
        '"pad":""',
        `"pad":"${'p'.repeat(padLen)}"`,
      );
      const boundaryHit = JSON.stringify(
        makeRecord(SESSION_1, {
          uuid: 'u2',
          message: {
            role: 'user',
            parts: [{ text: 'chunk-boundary-crlf-hit' }],
          },
        }),
      );
      writeRawSession(
        SESSION_1,
        `${paddedHdr}\r\n${boundaryHit}\n`,
        new Date('2026-12-04T01:00:00Z'),
      );

      // 2. UTF-8 BOM + single-newline empty hook context + nested array before duplicate "type" + distinct matched sessionId
      const bomSys = `\uFEFF${JSON.stringify(
        makeRecord(SESSION_2, {
          uuid: 'h2',
          type: 'system',
          subtype: 'session_source',
        }),
      )}`;
      const emptyHook = JSON.stringify(
        makeRecord(SESSION_2, {
          uuid: 'u3',
          message: {
            role: 'user',
            parts: [
              { text: 'visible-before-empty-hook' },
              {
                text: '<qwen:user-prompt-submit-context>\n</qwen:user-prompt-submit-context>',
              },
            ],
          },
        }),
      );
      const dupNested = `{"parentUuid":null,"sessionId":"${SESSION_2}","cwd":${JSON.stringify(cwd)},"timestamp":"2026-12-04T00:00:00Z","type":"user","systemPayload":{"displayText":"stale-dt","hookContext":"h"},"systemPayload":null,"message":{"role":"user","parts":[{"text":"stale-part"}],"parts":[{"text":"wrong-str","text":123},{"text":"wrong2","text":"winning-dup-text"}]}}`;
      const nestedArrDupType = `{"uuid":"u4","parentUuid":"h2","sessionId":"different-matched-sid","cwd":${JSON.stringify(cwd)},"timestamp":"2026-12-04T00:00:01Z","type":"system","arr":[{"a":1,"b":"type"},[2,3]],"type":"assistant","message":{"role":"model","parts":[{"text":"nested-arr-dup-type-hit"}]}}`;
      writeRawSession(
        SESSION_2,
        [bomSys, emptyHook, dupNested, nestedArrDupType].join('\n') + '\n',
        new Date('2026-12-04T02:00:00Z'),
      );

      expect((await runParity('chunk-boundary-crlf-hit'))[0]?.sessionId).toBe(
        SESSION_1,
      );
      expect(await runParity('user-prompt-submit-context')).toEqual([]);
      expect(await runParity('stale-dt')).toEqual([]);
      expect(await runParity('wrong-str')).toEqual([]);
      expect((await runParity('winning-dup-text'))[0]?.sessionId).toBe(
        SESSION_2,
      );
      expect((await runParity('nested-arr-dup-type-hit'))[0]?.sessionId).toBe(
        'different-matched-sid',
      );
    },
  );

  it.skipIf(process.platform === 'win32')(
    'falls back cleanly to JS when the helper binary is non-executable (async EACCES)',
    async () => {
      writeRawSession(
        SESSION_1,
        JSON.stringify(
          makeRecord(SESSION_1, {
            uuid: 'u1',
            message: { role: 'user', parts: [{ text: 'eacces-fallback-hit' }] },
          }),
        ) + '\n',
      );
      const nonExec = path.join(runtimeBaseDir, 'non-exec-helper');
      fs.writeFileSync(nonExec, '#!/bin/sh\nexit 0\n', { mode: 0o644 });

      vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SCAN', '');
      vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SEARCH', '');
      vi.stubEnv('QWEN_SESSION_SEARCH_MIN_FILES', '0');

      const hits = await searchSessionContentInDir({
        chatsDir: chatsDir(),
        query: 'eacces-fallback-hit',
        belongsToProject: async () => true,
        binaryPath: nonExec,
      });
      expect(hits).toHaveLength(1);
      expect(hits[0]?.sessionId).toBe(SESSION_1);
    },
  );

  it.skipIf(!hasLocalScanner)(
    'continues scanning past malformed non-array message.parts ({}, string, number, null) and non-object message identically on Rust and JS',
    async () => {
      // Seed 16 sessions so the default Rust threshold (16) is exercised, matching the macOS repro shape.
      const baseTime = new Date('2026-12-04T06:00:00Z');
      for (let i = 0; i < 14; i++) {
        const padId = `880e8400-e29b-41d4-a716-4466554400${String(i).padStart(2, '0')}`;
        writeRawSession(
          padId,
          JSON.stringify(
            makeRecord(padId, {
              uuid: `p-${i}`,
              message: { role: 'user', parts: [{ text: 'filler session' }] },
            }),
          ) + '\n',
          new Date(baseTime.getTime() - (i + 10) * 1000),
        );
      }

      // Session with object message.parts: {} (plus string/number/null parts & non-object message) before the real match
      writeRawSession(
        SESSION_1,
        [
          JSON.stringify(
            makeRecord(SESSION_1, {
              uuid: 'u1',
              message: { role: 'user', parts: [{ text: 'opening prompt' }] },
            }),
          ),
          JSON.stringify({
            ...makeRecord(SESSION_1, { uuid: 'a-obj', type: 'assistant' }),
            message: { role: 'model', parts: {} },
          }),
          JSON.stringify({
            ...makeRecord(SESSION_1, { uuid: 'u-obj', type: 'user' }),
            message: { role: 'user', parts: {} },
          }),
          JSON.stringify({
            ...makeRecord(SESSION_1, { uuid: 'a-str', type: 'assistant' }),
            message: { role: 'model', parts: 'not-an-array' },
          }),
          JSON.stringify({
            ...makeRecord(SESSION_1, { uuid: 'a-num', type: 'assistant' }),
            message: { role: 'model', parts: 42 },
          }),
          JSON.stringify({
            ...makeRecord(SESSION_1, { uuid: 'a-msg', type: 'assistant' }),
            message: 'not-an-object',
          }),
          JSON.stringify(
            makeRecord(SESSION_1, {
              uuid: 'u-hit',
              message: {
                role: 'user',
                parts: [{ text: 'after-malformed-parts-needle' }],
              },
            }),
          ),
        ].join('\n') + '\n',
        new Date(baseTime.getTime() + 2000),
      );

      // Control session with empty array message.parts: [] before the real match
      writeRawSession(
        SESSION_2,
        [
          JSON.stringify(
            makeRecord(SESSION_2, {
              uuid: 'u1',
              message: { role: 'user', parts: [{ text: 'opening prompt' }] },
            }),
          ),
          JSON.stringify(
            makeRecord(SESSION_2, {
              uuid: 'a-empty',
              type: 'assistant',
              message: { role: 'model', parts: [] },
            }),
          ),
          JSON.stringify(
            makeRecord(SESSION_2, {
              uuid: 'u-hit',
              message: {
                role: 'user',
                parts: [{ text: 'after-empty-parts-needle' }],
              },
            }),
          ),
        ].join('\n') + '\n',
        new Date(baseTime.getTime() + 1000),
      );

      const objHits = await runParity(
        'after-malformed-parts-needle',
        undefined,
        {
          useDefaultThreshold: true,
        },
      );
      expect(objHits.map((h) => h.sessionId)).toEqual([SESSION_1]);

      const emptyHits = await runParity('after-empty-parts-needle', undefined, {
        useDefaultThreshold: true,
      });
      expect(emptyHits.map((h) => h.sessionId)).toEqual([SESSION_2]);
    },
  );

  it('treats malformed stream lines between header and done as protocolInvalid (returns undefined and falls back to JS)', async () => {
    writeRawSession(
      SESSION_1,
      JSON.stringify(
        makeRecord(SESSION_1, {
          uuid: 'u1',
          message: { role: 'user', parts: [{ text: 'junk-stream-needle' }] },
        }),
      ) + '\n',
    );
    const fakeBin = path.join(runtimeBaseDir, 'junk-stream-helper');
    fs.writeFileSync(fakeBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    let killCalled = false;
    const makeJunkSpawn = (closeOnOwn: boolean) =>
      (() => {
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
            killCalled = true;
            Object.assign(child, { killed: true });
            stdout.end();
            child.emit('close', null, 'SIGTERM');
            return true;
          },
        });
        setImmediate(() => {
          stdout.write('{"version":1,"type":"header"}\n');
          stdout.write('not-valid-json-junk\n');
          if (closeOnOwn) {
            stdout.write('{"type":"done"}\n');
            stdout.end();
            child.emit('close', 0, null);
          }
        });
        return child;
      }) as unknown as SessionSearchSpawn;

    // 1. Direct helper call must return undefined (fail closed), NOT []
    setSessionSearchSpawnForTesting(makeJunkSpawn(true));
    expect(
      await searchSessionsWithRust({
        chatsDir: chatsDir(),
        lowerQuery: 'junk-stream-needle',
        maxFiles: 10,
        maxResults: 5,
        belongsToProject: async () => true,
        binaryPath: fakeBin,
      }),
    ).toBeUndefined();

    // 2. Helper that stalls after junk until killed must be killed and rescued by JS
    killCalled = false;
    setSessionSearchSpawnForTesting(makeJunkSpawn(false));
    vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SCAN', '');
    vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SEARCH', '');
    vi.stubEnv('QWEN_SESSION_SEARCH_MIN_FILES', '0');

    const hits = await searchSessionContentInDir({
      chatsDir: chatsDir(),
      query: 'junk-stream-needle',
      belongsToProject: async () => true,
      binaryPath: fakeBin,
    });
    expect(killCalled).toBe(true);
    expect(hits.map((h) => h.sessionId)).toEqual([SESSION_1]);
  });

  it.skipIf(process.platform === 'win32')(
    'filters symlinks out of sub-threshold pre-stat JS collection without stealing a maxFiles slot',
    async () => {
      const outside = path.join(runtimeBaseDir, 'sub-threshold-outside.jsonl');
      fs.writeFileSync(
        outside,
        JSON.stringify(
          makeRecord(SESSION_1, {
            uuid: 'o1',
            message: { role: 'user', parts: [{ text: 'sub-thresh-needle' }] },
          }),
        ) + '\n',
      );
      const oldTime = new Date('2026-12-04T01:00:00Z');
      writeRawSession(
        SESSION_2,
        JSON.stringify(
          makeRecord(SESSION_2, {
            uuid: 'u2',
            message: { role: 'user', parts: [{ text: 'sub-thresh-needle' }] },
          }),
        ) + '\n',
        oldTime,
      );
      fs.symlinkSync(outside, path.join(chatsDir(), `${SESSION_1}.jsonl`));

      // Default thresholds (16 files / 1 MiB) keep this 2-file tiny dir in the pre-stat JS branch.
      vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SCAN', '');
      vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SEARCH', '');
      vi.stubEnv('QWEN_SESSION_SEARCH_MIN_FILES', '');
      vi.stubEnv('QWEN_SESSION_SEARCH_MIN_BYTES', '');

      const spawnSpy = vi.fn();
      setSessionSearchSpawnForTesting(
        spawnSpy as unknown as SessionSearchSpawn,
      );

      const hits = await service.searchSessionContent('sub-thresh-needle', {
        maxFiles: 1,
      });
      expect(spawnSpy).not.toHaveBeenCalled();
      expect(hits.map((h) => h.sessionId)).toEqual([SESSION_2]);
    },
  );

  it('pins the JS equal-mtime filename tie-break independently of host readdirSync order', async () => {
    const sameMtime = new Date('2026-12-04T05:00:00Z');
    const ids = Array.from(
      { length: 16 },
      (_, i) =>
        `000000${String(i + 1).padStart(2, '0')}-e29b-41d4-a716-446655440000`,
    );
    for (const id of ids) {
      writeRawSession(
        id,
        JSON.stringify(
          makeRecord(id, {
            uuid: `u-${id.slice(0, 8)}`,
            message: { role: 'user', parts: [{ text: 'reversed-dir-needle' }] },
          }),
        ) + '\n',
        sameMtime,
      );
    }

    const dir = chatsDir();
    const origReaddirSync = fs.readdirSync;
    const readdirSpy = vi.spyOn(fs, 'readdirSync').mockImplementation(((
      p: fs.PathLike,
      opts?: unknown,
    ) => {
      const res = origReaddirSync(
        p,
        opts as Parameters<typeof fs.readdirSync>[1],
      );
      if (String(p) === dir && Array.isArray(res)) {
        return [...res].sort().reverse() as unknown as ReturnType<
          typeof fs.readdirSync
        >;
      }
      return res;
    }) as typeof fs.readdirSync);

    try {
      vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SEARCH', '1');
      const hits = await service.searchSessionContent('reversed-dir-needle', {
        maxFiles: 1,
        maxResults: 1,
      });
      expect(hits.map((h) => h.sessionId)).toEqual([ids[0]]);
    } finally {
      readdirSpy.mockRestore();
    }
  });

  it('kills the Rust helper immediately and rejects with signal.reason when aborted mid-stream', async () => {
    const fakeBin = path.join(runtimeBaseDir, 'abort-mid-stream-helper');
    fs.writeFileSync(fakeBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    let killCalled = false;
    let emitHeader: (() => void) | undefined;
    const fakeSpawn = (() => {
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
          killCalled = true;
          Object.assign(child, { killed: true });
          stdout.end();
          child.emit('close', null, 'SIGTERM');
          return true;
        },
      });
      emitHeader = () => {
        stdout.write('{"version":1,"type":"header"}\n');
      };
      return child;
    }) as unknown as SessionSearchSpawn;

    setSessionSearchSpawnForTesting(fakeSpawn);
    const controller = new AbortController();
    const abortReason = new Error('user cancelled mid-search');

    const promise = searchSessionsWithRust({
      chatsDir: chatsDir(),
      lowerQuery: 'anything',
      maxFiles: 10,
      maxResults: 5,
      belongsToProject: async () => true,
      signal: controller.signal,
      binaryPath: fakeBin,
    });

    emitHeader?.();
    await new Promise((r) => setImmediate(r));
    controller.abort(abortReason);

    await expect(promise).rejects.toBe(abortReason);
    expect(killCalled).toBe(true);
  });

  it('resets the inactivity deadline on stream progress and kills/falls back on a silent 30s stall', async () => {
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

      const progressHits = await progressPromise;
      const openCalls = openSpy.mock.calls.length;
      openSpy.mockRestore();
      expect(killCalled).toBe(false);
      expect(progressHits.map((h) => h.sessionId)).toEqual([
        SESSION_1,
        SESSION_2,
      ]);
      // 2 opens total = 1 per match confirmation, zero JS rescan.
      expect(openCalls).toBe(2);

      // 2. Helper that emits only header and goes silent for 30s must be killed and fall back to JS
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
      stdout2.write('{"version":1,"type":"header"}\n');
      await vi.advanceTimersByTimeAsync(30_000);
      const fallbackHits = await silentPromise;
      expect(silentKillCalled).toBe(true);
      expect(fallbackHits.map((h) => h.sessionId)).toEqual([
        SESSION_1,
        SESSION_2,
      ]);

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
        const slowIoHits = await slowIoPromise;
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

        const aliveSlowHits = await aliveSlowPromise;
        const aliveOpenCount = aliveOpenSpy.mock.calls.length;
        expect(aliveSlowKillCalled).toBe(false);
        expect(aliveSlowHits.map((h) => h.sessionId)).toEqual([SESSION_1]);
        expect(aliveOpenCount).toBe(1);
      } finally {
        aliveOpenSpy.mockRestore();
      }

      // 4. Helper emits done but hangs without exiting for 30s -> must be killed and fall back to JS.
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
      expect(await hangExitPromise).toBeUndefined();
      expect(hangExitKillCalled).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it.skipIf(!hasLocalScanner)(
    'parallelizes >8 MiB transcripts identically across thread counts without falling back on truncated lines or lone surrogates',
    async () => {
      const headerLine = JSON.stringify(
        makeRecord(SESSION_1, {
          uuid: 'h0',
          type: 'system',
          subtype: 'session_source',
        }),
      );
      const attrPayload = 'p'.repeat(32 * 1024);
      const attrLine = JSON.stringify({
        ...makeRecord(SESSION_1, {
          uuid: 'attr',
          type: 'system',
          subtype: 'attribution_snapshot',
        }),
        systemPayload: {
          snapshot: { type: 'attribution-snapshot', body: attrPayload },
        },
      });
      const toolResultLine = JSON.stringify(
        makeRecord(SESSION_1, {
          uuid: 'tr',
          type: 'tool_result',
          message: {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  name: 'read',
                  response: { output: attrPayload },
                },
              },
            ],
          },
        }),
      );

      // Build a >9 MiB transcript spanning the 2 MiB probe + multiple 4 MiB parallel tail chunks.
      // Place:
      //  - a crash-truncated unterminated line in chunk 0 (must be skipped with 0 fallback),
      //  - a lone-surrogate assistant line (must match cleanly without fallback or bridging),
      //  - two matching lines in different tail chunks so earliest-match ordering is verified.
      const chunks: string[] = [];
      let bytes = 0;
      const pushLine = (line: string): { start: number; end: number } => {
        const start = bytes;
        chunks.push(line);
        bytes += Buffer.byteLength(line) + 2; // joined with \r\n
        return { start, end: bytes - 2 };
      };
      pushLine(headerLine);
      // Pad right up to the 2 MiB probe boundary with non-searchable attribution_snapshot & tool_result lines.
      let idx = 0;
      while (bytes < 2 * 1024 * 1024 - 40 * 1024) {
        pushLine(idx % 2 === 0 ? attrLine : toolResultLine);
        idx++;
      }
      // Line straddling the 2 MiB probe boundary ending with CRLF.
      const padTo2M = Math.max(64, 2 * 1024 * 1024 - bytes + 1024);
      const boundaryLine = JSON.stringify(
        makeRecord(SESSION_1, {
          uuid: 'b2m',
          type: 'assistant',
          message: {
            role: 'model',
            parts: [{ text: `${'z'.repeat(padTo2M)} boundary-2m-needle` }],
          },
        }),
      );
      const boundarySpan = pushLine(boundaryLine);
      expect(boundarySpan.start).toBeLessThan(2 * 1024 * 1024);
      expect(boundarySpan.end).toBeGreaterThan(2 * 1024 * 1024);

      // Crash-truncated unterminated line (matches 'truncated-token' in raw bytes, zero balanced objects).
      pushLine(
        `{"uuid":"trunc","sessionId":"${SESSION_1}","type":"assistant","text":"unterminated truncated-token`,
      );
      // Lone UTF-16 surrogate in assistant text (must not trigger whole-file fallback).
      pushLine(
        `{"uuid":"ls1","parentUuid":null,"sessionId":"${SESSION_1}","timestamp":"2026-12-04T00:01:00Z","cwd":${JSON.stringify(cwd)},"version":"test","type":"assistant","message":{"role":"model","parts":[{"text":"loneBefore\\uD800loneAfter"}]}}`,
      );

      // Pad inside tail chunk 0 ([2 MiB, 6 MiB)) and emit the EARLIER tail match.
      while (bytes < 4.5 * 1024 * 1024) {
        pushLine(attrLine);
      }
      const earlySpan = pushLine(
        JSON.stringify(
          makeRecord(SESSION_1, {
            uuid: 'early-tail',
            type: 'assistant',
            message: {
              role: 'model',
              parts: [{ text: 'first multi-chunk-needle in chunk 0' }],
            },
          }),
        ),
      );
      expect(earlySpan.start).toBeGreaterThanOrEqual(2 * 1024 * 1024);
      expect(earlySpan.start).toBeLessThan(6 * 1024 * 1024);

      // Pad past 6 MiB (into tail chunk 1, >= 9 MiB total) and emit a LATER match for the same query.
      while (bytes < 9.2 * 1024 * 1024) {
        pushLine(toolResultLine);
      }
      const lateSpan = pushLine(
        JSON.stringify(
          makeRecord(SESSION_1, {
            uuid: 'late-tail',
            type: 'assistant',
            message: {
              role: 'model',
              parts: [{ text: 'second multi-chunk-needle in chunk 1' }],
            },
          }),
        ),
      );
      expect(lateSpan.start).toBeGreaterThanOrEqual(6 * 1024 * 1024);
      expect(bytes).toBeGreaterThan(9 * 1024 * 1024);

      writeRawSession(SESSION_1, chunks.join('\r\n') + '\r\n');

      // 1. Earliest match across parallel tail chunks matches JS with 0 fallbacks.
      const multiHits = await runParity('multi-chunk-needle');
      expect(multiHits).toHaveLength(1);
      expect(multiHits[0].snippet).toContain('first multi-chunk-needle');

      // 2. Boundary-straddling line at 2 MiB probe edge matches JS with 0 fallbacks.
      const boundaryHits = await runParity('boundary-2m-needle');
      expect(boundaryHits).toHaveLength(1);
      expect(boundaryHits[0].snippet).toContain('boundary-2m-needle');

      // 3. Truncated unterminated line does NOT trigger fallback even when query appears in it.
      expect(await runParity('truncated-token')).toEqual([]);

      // 4. Lone surrogate line matches segments cleanly without fallback and never bridges across \uD800.
      const loneHits = await runParity('loneAfter');
      expect(loneHits).toHaveLength(1);
      expect(await runParity('loneBeforeloneAfter')).toEqual([]);

      // 5. Direct CLI parity: --threads 1 and --threads 4 must be byte-for-byte identical.
      for (const q of [
        'multi-chunk-needle',
        'boundary-2m-needle',
        'loneAfter',
        'no-such-token-99999',
      ]) {
        expect(runSearchCli(q, 4)).toBe(runSearchCli(q, 1));
      }
    },
  );

  it.skipIf(!hasLocalScanner)(
    'prefilter never misses \\uXXXX escapes, U+0130 (İ), U+212A (K), 256 KiB read-boundary splits, or glued records',
    async () => {
      const filler = JSON.stringify({
        ...makeRecord(SESSION_1, {
          uuid: 'fill',
          type: 'system',
          subtype: 'attribution_snapshot',
        }),
        systemPayload: { snapshot: { body: 'q'.repeat(64 * 1024) } },
      });
      // Pad > 512 KiB so lines span multiple 256 KiB read buffers.
      const headLines = [
        JSON.stringify(
          makeRecord(SESSION_1, {
            uuid: 'u0',
            type: 'user',
            message: { role: 'user', parts: [{ text: 'head' }] },
          }),
        ),
        filler,
        filler,
        filler,
        filler,
        // \uXXXX-escaped ASCII needle
        `{"uuid":"esc","parentUuid":null,"sessionId":"${SESSION_1}","timestamp":"2026-12-04T00:01:00Z","cwd":${JSON.stringify(cwd)},"version":"test","type":"assistant","message":{"role":"model","parts":[{"text":"escaped \\u0062\\u0072\\u0069\\u0064\\u0067\\u0065 token"}]}}`,
        // U+0130 (İ) -> lowercases to i\u0307; query 'mxi\u0307' extracts needle 'mxi'
        // which does not appear in JSON keys, so only the has_i ([0xC4, 0xB0]) guard passes this line.
        JSON.stringify(
          makeRecord(SESSION_1, {
            uuid: 'doti',
            type: 'assistant',
            message: {
              role: 'model',
              parts: [{ text: 'mx\u0130' }],
            },
          }),
        ),
        // U+212A (K Kelvin sign) -> lowercases to 'k' (exercises has_k prefilter)
        JSON.stringify(
          makeRecord(SESSION_1, {
            uuid: 'kelv',
            type: 'assistant',
            message: { role: 'model', parts: [{ text: 'temp \u212Aelvin' }] },
          }),
        ),
      ];
      // Add a line whose needle straddles the 256 KiB read buffer boundary.
      const prefixBytes = Buffer.byteLength(headLines.join('\n') + '\n');
      const nextBoundary = Math.ceil(prefixBytes / (256 * 1024)) * (256 * 1024);
      const linePrefix = `{"uuid":"split","parentUuid":null,"sessionId":"${SESSION_1}","timestamp":"2026-12-04T00:02:00Z","cwd":${JSON.stringify(cwd)},"version":"test","type":"assistant","message":{"role":"model","parts":[{"text":"`;
      const padLen = Math.max(
        16,
        nextBoundary - prefixBytes - Buffer.byteLength(linePrefix) - 5,
      );
      const splitNeedle = 'split256k-needle';
      const splitLine = `${linePrefix}${'m'.repeat(padLen)}${splitNeedle}"}]}}`;
      const needleStart = prefixBytes + Buffer.byteLength(linePrefix) + padLen;
      expect(needleStart).toBeLessThan(nextBoundary);
      expect(needleStart + splitNeedle.length).toBeGreaterThan(nextBoundary);
      headLines.push(splitLine);

      writeRawSession(SESSION_1, headLines.join('\n') + '\n');

      expect(await runParity('bridge')).toHaveLength(1);
      expect(await runParity('mxi\u0307')).toHaveLength(1);
      expect(await runParity('kelvin')).toHaveLength(1);
      expect(await runParity('split256k-needle')).toHaveLength(1);

      // Session 2: non-searchable system prefix glued to a searchable user object on the same line.
      const sysHead = JSON.stringify({
        ...makeRecord(SESSION_2, {
          uuid: 's0',
          type: 'system',
          subtype: 'attribution_snapshot',
        }),
        systemPayload: { snapshot: { body: 'w'.repeat(4096) } },
      });
      const gluedUser = JSON.stringify(
        makeRecord(SESSION_2, {
          uuid: 'g1',
          type: 'user',
          message: {
            role: 'user',
            parts: [{ text: 'glued-after-system-hit' }],
          },
        }),
      );
      writeRawSession(
        SESSION_2,
        [
          JSON.stringify(
            makeRecord(SESSION_2, {
              uuid: 'h2',
              type: 'user',
              message: { role: 'user', parts: [{ text: 'init' }] },
            }),
          ),
          `${sysHead}${gluedUser}`,
        ].join('\n') + '\n',
      );

      expect(
        await runParity('glued-after-system-hit', undefined, {
          expectHelperFallback: true,
        }),
      ).toHaveLength(1);
    },
  );

  it.skipIf(!hasLocalScanner)(
    'preserves exact chunk-order precedence, leading blank probes, exact 2 MiB CRLF splits, and lone-surrogate displayText/hook boundaries',
    async () => {
      const attr32k = JSON.stringify({
        ...makeRecord(SESSION_1, {
          uuid: 'a',
          type: 'system',
          subtype: 'attribution_snapshot',
        }),
        systemPayload: { b: 'p'.repeat(32 * 1024) },
      });

      // 1. >8 MiB file whose first 2.5 MiB are blank lines, ending with an unterminated EOF hit.
      const blankParts: string[] = [];
      for (let i = 0; i < 2560; i++) {
        blankParts.push(`${' '.repeat(1023)}\n`);
      }
      blankParts.push(
        `${JSON.stringify(
          makeRecord(SESSION_1, {
            uuid: 'first',
            type: 'user',
            message: { role: 'user', parts: [{ text: 'first-after-blank' }] },
          }),
        )}\n`,
      );
      let blankSz = 2560 * 1024;
      while (blankSz < 9 * 1024 * 1024) {
        blankParts.push(`${attr32k}\n`);
        blankSz += attr32k.length + 1;
      }
      blankParts.push(
        JSON.stringify(
          makeRecord(SESSION_1, {
            uuid: 'eof-hit',
            type: 'assistant',
            message: {
              role: 'model',
              parts: [{ text: 'eof-after-blank-probe-hit' }],
            },
          }),
        ),
      );
      writeRawSession(SESSION_1, blankParts.join(''));
      expect(await runParity('eof-after-blank-probe-hit')).toHaveLength(1);

      // 2. >8 MiB file with \r\n straddling exact byte 2 MiB (2097151=\r, 2097152=\n),
      //    plus tail chunk 0 clean match beating tail chunk 1 glued fallback (0 fallback).
      const head2 = `${JSON.stringify(
        makeRecord(SESSION_2, {
          uuid: 'h2',
          type: 'user',
          message: { role: 'user', parts: [{ text: 'init' }] },
        }),
      )}\n`;
      const p2: string[] = [head2];
      let sz2 = Buffer.byteLength(head2);
      const attr32k2 = attr32k.replaceAll(SESSION_1, SESSION_2);
      while (sz2 < 2 * 1024 * 1024 - 40 * 1024) {
        p2.push(`${attr32k2}\n`);
        sz2 += Buffer.byteLength(attr32k2) + 1;
      }
      const pfx = `{"uuid":"ex2m","sessionId":"${SESSION_2}","cwd":${JSON.stringify(cwd)},"type":"system","pad":"`;
      const sfx = '"}';
      const need =
        2 * 1024 * 1024 -
        1 -
        sz2 -
        Buffer.byteLength(pfx) -
        Buffer.byteLength(sfx);
      expect(need).toBeGreaterThan(0);
      const exactLine = `${pfx}${'k'.repeat(need)}${sfx}\r\n`;
      p2.push(exactLine);
      sz2 += Buffer.byteLength(exactLine);
      expect(sz2).toBe(2 * 1024 * 1024 + 1);
      const afterSplit = `${JSON.stringify(
        makeRecord(SESSION_2, {
          uuid: 'after-split',
          type: 'assistant',
          message: {
            role: 'model',
            parts: [{ text: 'exact-2m-split-crlf-hit' }],
          },
        }),
      )}\n`;
      p2.push(afterSplit);
      sz2 += Buffer.byteLength(afterSplit);
      while (sz2 < 3.5 * 1024 * 1024) {
        p2.push(`${attr32k2}\n`);
        sz2 += Buffer.byteLength(attr32k2) + 1;
      }
      p2.push(
        `${JSON.stringify(
          makeRecord(SESSION_2, {
            uuid: 'c0-win',
            type: 'assistant',
            message: {
              role: 'model',
              parts: [{ text: 'precedence-token chunk0-clean' }],
            },
          }),
        )}\n`,
      );
      while (sz2 < 9 * 1024 * 1024) {
        p2.push(`${attr32k2}\n`);
        sz2 += Buffer.byteLength(attr32k2) + 1;
      }
      const gluedC1 =
        JSON.stringify(makeRecord(SESSION_2, { uuid: 'g0', type: 'system' })) +
        JSON.stringify(
          makeRecord(SESSION_2, {
            uuid: 'g1',
            type: 'assistant',
            message: {
              role: 'model',
              parts: [{ text: 'precedence-token chunk1-glued' }],
            },
          }),
        );
      p2.push(`${gluedC1}\n`);
      writeRawSession(SESSION_2, p2.join(''));

      expect(await runParity('exact-2m-split-crlf-hit')).toHaveLength(1);
      const precHits = await runParity('precedence-token');
      expect(precHits).toHaveLength(1);
      expect(precHits[0].snippet).toContain('chunk0-clean');

      // 3. Lone surrogate followed by valid surrogate pair & lone surrogate in displayText (0 fallback),
      //    plus lone surrogate in hook context escalating fail-closed without leaking hook text.
      writeRawSession(
        SESSION_3,
        [
          JSON.stringify(
            makeRecord(SESSION_3, {
              uuid: 'h3',
              type: 'user',
              message: { role: 'user', parts: [{ text: 'init' }] },
            }),
          ),
          `{"uuid":"sp","parentUuid":null,"sessionId":"${SESSION_3}","timestamp":"2026-12-04T00:01:00Z","cwd":${JSON.stringify(cwd)},"version":"test","type":"assistant","message":{"role":"model","parts":[{"text":"hi\\uD800\\uD83D\\uDE80rocket-pair"}]}}`,
          `{"uuid":"dt","parentUuid":null,"sessionId":"${SESSION_3}","timestamp":"2026-12-04T00:02:00Z","cwd":${JSON.stringify(cwd)},"version":"test","type":"user","systemPayload":{"hookContext":"hc","displayText":"dispA\\uD800dispB-hit"},"message":{"role":"user","parts":[{"text":"hidden-by-displaytext"}]}}`,
        ].join('\n') + '\n',
      );
      expect(await runParity('🚀rocket-pair')).toHaveLength(1);
      expect(await runParity('dispB-hit')).toHaveLength(1);
      expect(await runParity('hidden-by-displaytext')).toEqual([]);
    },
  );

  it.skipIf(!hasLocalScanner)(
    'pins the >64 MiB single-line discard/resync contract: a non-matching giant line is dropped in O(1) without losing the next record, and a matching giant line still escalates',
    async () => {
      // 65 MiB of filler exceeds MAX_SEARCH_LINE_BYTES (64 MiB), exercising
      // enter_discarding_long_line + overlap-tail resync in scan_search_range.
      const giantFiller = 'x'.repeat(65 * 1024 * 1024);
      const header = JSON.stringify(
        makeRecord(SESSION_1, {
          uuid: 'h',
          type: 'user',
          message: { role: 'user', parts: [{ text: 'init' }] },
        }),
      );

      // Single source of the giant-record shape, shared by every case below so
      // a future shape edit cannot silently diverge A/B from C-F.
      const giantPrefix = (uuid: string) =>
        `{"uuid":"${uuid}","parentUuid":null,"sessionId":"${SESSION_1}","timestamp":"2026-12-04T00:01:00Z","cwd":${JSON.stringify(cwd)},"version":"test","type":"assistant","message":{"role":"model","parts":[{"text":"`;
      const giantLine = (uuid: string, text: string) =>
        `${giantPrefix(uuid)}${text}"}]}}`;

      // Case A: a non-matching giant line followed by a matching record. The
      // default parity options pin fallbackEvents == 0 and openCalls == hits,
      // so a resync off-by-one that drops the record right after the discarded
      // giant line (the false-negative class this PR guards) fails here.
      writeRawSession(
        SESSION_1,
        [
          header,
          giantLine('giant', giantFiller),
          JSON.stringify(
            makeRecord(SESSION_1, {
              uuid: 'after',
              type: 'assistant',
              message: {
                role: 'model',
                parts: [{ text: 'resync-after-giant-hit' }],
              },
            }),
          ),
        ].join('\n') + '\n',
      );
      const afterGiant = await runParity('resync-after-giant-hit');
      expect(afterGiant).toHaveLength(1);
      expect(afterGiant[0].snippet).toContain('resync-after-giant-hit');

      // Case B: the needle sits AFTER the filler, so `current_line_may_match`
      // is still false at the 64 MiB cap crossing and the scanner enters
      // `enter_discarding_long_line`. The fallback therefore comes from the
      // discard-state resync arm (`prefilter.may_match(seg)` over the final
      // segment), not from the cap-exceeded `need_eval` branches — those
      // require the needle inside the first 64 MiB, which Case C pins.
      writeRawSession(
        SESSION_1,
        [header, giantLine('giantm', `${giantFiller}oversized-match-hit`)].join(
          '\n',
        ) + '\n',
      );
      const oversized = await runParity('oversized-match-hit', undefined, {
        expectHelperFallback: true,
      });
      expect(oversized).toHaveLength(1);
      expect(oversized[0].snippet).toContain('oversized-match-hit');

      // Cases C-F drive the helper directly. Both dispatch paths read this
      // shape on the same 256 KiB grid: at `--threads 1` the file is a
      // whole-file sequential scan, and at the helper's default
      // (`default_threads()` = available_parallelism clamped to 2..=16) a
      // >= 8 MiB file goes to the 2 MiB LargeProbe, whose only range gate is
      // `line_start >= range_end` — the giant line never terminates inside the
      // probe range, so the probe streams it to the cap and escalates itself.
      // Tail chunks are queued only when the probe returns NoMatch, so these
      // fixtures never reach the chunk fan-out at any thread count. That is
      // why the `--threads 4` comparisons are byte-identical: they pin
      // Seq-reader vs Pread-probe agreement, not chunk alignment.
      const fallbackCount = (out: string) =>
        out
          .split('\n')
          .filter(Boolean)
          .filter(
            (l) => (JSON.parse(l) as { type?: string }).type === 'fallback',
          ).length;
      // Read the two constants from the helper source instead of mirroring
      // them, so a change to SEARCH_READ_BUF_SIZE moves the grid and the
      // on-disk straddle check below goes red rather than silently un-testing
      // the boundary. Anchor to this module, not to the resolved binary:
      // `QWEN_SESSION_SCAN_BIN` may point outside the vendor tree.
      const helperSource = fs.readFileSync(
        path.resolve(
          path.dirname(fileURLToPath(import.meta.url)),
          '../../vendor/session-scan/src/search.rs',
        ),
        'utf8',
      );
      // Accept any factorisation of the literal (`256 * 1024`,
      // `2 * 1024 * 1024`, …) so re-spelling a constant cannot mask the arm
      // checks below.
      const rustProduct = (name: string): number => {
        const m = new RegExp(`const ${name}: usize = ([0-9\\s*]+);`).exec(
          helperSource,
        );
        expect(m).not.toBeNull();
        return m![1]
          .split('*')
          .reduce((acc, factor) => acc * Number(factor.trim()), 1);
      };
      const readBuf = rustProduct('SEARCH_READ_BUF_SIZE');
      const cap = rustProduct('MAX_SEARCH_LINE_BYTES');
      const grid = (Math.floor(cap / readBuf) + 1) * readBuf;

      // Case C: needle at the START of the giant line, so
      // `current_line_may_match` is already true when the line crosses
      // MAX_SEARCH_LINE_BYTES and the mid-buffer cap-exceeded branch escalates
      // directly, never entering the discard state.
      writeRawSession(
        SESSION_1,
        [header, giantLine('giante', `early-match-hit${giantFiller}`)].join(
          '\n',
        ) + '\n',
      );
      const earlyOut = runSearchCli('early-match-hit', 1);
      expect(fallbackCount(earlyOut)).toBe(1);
      expect(runSearchCli('early-match-hit', 4)).toBe(earlyOut);

      // Straddle fixture: place the needle so its LAST byte is the first byte
      // of the next read buffer. `overlap_bytes()` is `bytes.len().max(3) - 1`,
      // so an `(n-1)/1` split makes the retained window exactly sufficient —
      // a one-byte retention shortfall loses the hit. A centred split would
      // leave slack and let that off-by-one survive. `tailBytes` selects which
      // discard arm decides and is asserted against `readBuf`, so a change to
      // the helper's buffer size cannot silently swap the arm.
      const straddleFixture = (
        uuid: string,
        needle: string,
        tailBytes: number,
        arm: 'mid-buffer' | 'terminated',
      ) => {
        const needleBytes = Buffer.byteLength(needle);
        const textStart =
          Buffer.byteLength(`${header}\n`) +
          Buffer.byteLength(giantPrefix(uuid));
        const before = grid - (needleBytes - 1) - textStart;
        expect(before).toBeGreaterThan(cap);
        // Slicing the retained filler avoids a fresh ~64 MiB allocation per
        // fixture; guard the length because slice would silently truncate.
        expect(before).toBeLessThanOrEqual(giantFiller.length);
        if (arm === 'mid-buffer') {
          expect(tailBytes).toBeGreaterThan(readBuf);
        } else {
          expect(tailBytes + 64).toBeLessThan(readBuf);
        }
        const file = writeRawSession(
          SESSION_1,
          [
            header,
            giantLine(
              uuid,
              `${giantFiller.slice(0, before)}${needle}${'x'.repeat(tailBytes)}`,
            ),
          ].join('\n') + '\n',
        );
        // Witness the straddle against the bytes actually on disk rather than
        // the arithmetic that produced them: read exactly the needle-sized
        // window ending one byte past the boundary and require it to be the
        // needle. A drifted prefix moves the needle and this goes red.
        const fd = fs.openSync(file, 'r');
        try {
          const window = Buffer.alloc(needleBytes);
          const got = fs.readSync(
            fd,
            window,
            0,
            needleBytes,
            grid - (needleBytes - 1),
          );
          expect(got).toBe(needleBytes);
          expect(window.toString('utf8')).toBe(needle);
        } finally {
          fs.closeSync(fd);
        }
      };

      // Case D: straddle inside the already-discarded line, decided by the
      // mid-buffer discard arm's `boundary_may_match(&overlap_tail, seg)`.
      // Neither half contains the whole needle, so that check is the only
      // escalator left: dropping it (or shortening the retained window by one
      // byte) loses the hit AND drops the fallback count from one to zero —
      // `fallbackCount` below is what pins this arm.
      const needleD = 'boundary-discard-hit';
      straddleFixture('giantb', needleD, 1024 * 1024, 'mid-buffer');
      const straddleOut = runSearchCli(needleD, 1);
      expect(fallbackCount(straddleOut)).toBe(1);
      expect(runSearchCli(needleD, 4)).toBe(straddleOut);

      // Case E: the same straddle with a tail shorter than one read buffer, so
      // the terminator lands in the straddling buffer and the decision belongs
      // to the terminated-segment discard arm's own `boundary_may_match` site
      // — a second check that Case D deliberately does not reach.
      const needleE = 'terminated-discard-hit';
      straddleFixture('giantc', needleE, 4096, 'terminated');
      const termStraddleOut = runSearchCli(needleE, 1);
      expect(fallbackCount(termStraddleOut)).toBe(1);
      expect(runSearchCli(needleE, 4)).toBe(termStraddleOut);

      // Case F: a line just over the cap whose needle sits near its end and
      // whose terminator lands in the cap-crossing buffer, so the
      // terminated-segment cap-exceeded guard decides rather than its
      // mid-buffer twin (Case C). Without that guard the whole oversized line
      // is handed to process_search_line and the per-line memory bound is
      // unenforced for this shape.
      const needleF = 'cap-terminated-hit';
      const capGrid = Math.floor(cap / readBuf) * readBuf;
      const terminatorAt = capGrid + 100 * 1024;
      const lineStartF = Buffer.byteLength(`${header}\n`);
      const textLenF =
        terminatorAt -
        lineStartF -
        Buffer.byteLength(giantPrefix('giantd')) -
        Buffer.byteLength('"}]}}');
      const tailF = 64;
      const beforeF = textLenF - Buffer.byteLength(needleF) - tailF;
      expect(beforeF).toBeGreaterThan(cap);
      expect(beforeF).toBeLessThanOrEqual(giantFiller.length);
      expect(terminatorAt).toBeLessThan(capGrid + readBuf);
      writeRawSession(
        SESSION_1,
        [
          header,
          giantLine(
            'giantd',
            `${giantFiller.slice(0, beforeF)}${needleF}${'x'.repeat(tailF)}`,
          ),
        ].join('\n') + '\n',
      );
      const capTermOut = runSearchCli(needleF, 1);
      expect(fallbackCount(capTermOut)).toBe(1);
      expect(runSearchCli(needleF, 4)).toBe(capTermOut);
    },
    300_000,
  );
});
