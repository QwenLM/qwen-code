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
} from './session-scanner.js';
import {
  getRustSessionSearchMinBytes,
  getRustSessionSearchMinFiles,
  isRustSessionSearchDisabled,
  resetSessionSearchScannerForTesting,
  searchSessionContentInDir,
  searchSessionsWithRust,
  setSessionSearchSpawnForTesting,
  type SessionSearchSpawn,
} from './session-search-scanner.js';
import {
  SessionService,
  type SessionContentSearchHit,
} from './sessionService.js';

const hasLocalScanner = resolveSessionScanner() !== undefined;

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

  async function runParity(
    query: string,
    options?: Parameters<SessionService['searchSessionContent']>[1],
    parityOptions: { expectRust?: boolean; useDefaultThreshold?: boolean } = {},
  ) {
    const { expectRust = true, useDefaultThreshold = false } = parityOptions;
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
    let killedEarly = false;
    let exitCode: number | null = null;
    let closedPromise = Promise.resolve();
    const lstatSpy = vi.spyOn(fs, 'lstatSync');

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
          if (line.includes('"type":"header"')) sawHeader = true;
          if (line.includes('"type":"done"')) sawDone = true;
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
    try {
      rustHits = await service.searchSessionContent(query, options);
      await closedPromise;
    } finally {
      setSessionSearchSpawnForTesting(undefined);
      lstatSpy.mockRestore();
    }

    if (expectRust) {
      expect(spawnCount).toBe(1);
      expect(sawHeader).toBe(true);
      expect(sawDone || killedEarly).toBe(true);
      if (!killedEarly) {
        expect(exitCode).toBe(0);
      }
      expect(lstatSpy).not.toHaveBeenCalled();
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
    'handles duplicate/escaped "type" keys, subtype:null, glued }{ lines, and }GARBAGE{ recovery identically to JS',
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

      // Glued }{ record and }GARBAGE{ tail after a system record must escalate to fallback and match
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

      expect(await runParity('null-subtype-must-skip')).toEqual([]);
      expect((await runParity('duplicate-type-hit'))[0]?.sessionId).toBe(
        SESSION_1,
      );
      expect((await runParity('escaped-type-hit'))[0]?.sessionId).toBe(
        SESSION_1,
      );
      expect((await runParity('glued-record-needle'))[0]?.sessionId).toBe(
        SESSION_2,
      );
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
          // Lone UTF-16 surrogate in transcript escalates to fallback cleanly
          `{"uuid":"a2","parentUuid":"a1","sessionId":"${SESSION_1}","timestamp":"2026-12-04T00:00:03Z","type":"assistant","message":{"role":"model","parts":[{"text":"lone\\uD800surrogate-marker"}]}}`,
        ].join('\n') + '\n',
        new Date('2026-12-04T01:00:00Z'),
      );

      expect(await runParity('hidden hook secret')).toEqual([]);
      expect(await runParity('hidden model-only text')).toEqual([]);
      expect(await runParity('cross boundary')).toHaveLength(1);
      expect(await runParity('--max-files 10')).toHaveLength(1);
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

  it('caches permanent exit-127 failures without poisoning transient failures', async () => {
    const fakeBin = path.join(runtimeBaseDir, 'missing-exec');
    fs.writeFileSync(fakeBin, '#!/bin/sh\nexit 127\n', { mode: 0o755 });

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
        child.emit('close', 127, null);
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
    expect(calls).toBe(1);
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

  it('accepts >53-bit string dev/ino identifiers without rejecting the stream', async () => {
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
    const fakeBin = path.join(runtimeBaseDir, 'bigint-helper');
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
            ino: '18446744073709551615',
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
      lowerQuery: 'bigint-ino-needle',
      maxFiles: 10,
      maxResults: 5,
      belongsToProject: async () => true,
      binaryPath: fakeBin,
    });
    expect(hits).toHaveLength(1);
    expect(hits?.[0]?.sessionId).toBe(SESSION_1);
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
});
