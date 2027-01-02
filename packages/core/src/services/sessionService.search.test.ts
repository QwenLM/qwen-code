/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Tests for SessionService.searchSessionContent. Lives in its own file (no
 * module-level `vi.mock`) because the search streams real bytes from disk
 * via `fs.createReadStream` — same rationale as
 * sessionService.corruption.test.ts.
 */

import { spawn, type SpawnOptions } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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
import { writeSessionTitleSidecar } from './session-title-sidecar.js';
import { SessionService } from './sessionService.js';
import type { ChatRecord } from './chatRecordingService.js';
import { wrapUserPromptSubmitContext } from '../utils/transcript-records.js';
import { content } from '../test-utils/model-fixtures.js';
import {
  resetSessionScannerCacheForTesting,
  resolveSessionScanner,
} from './session-scanner.js';
import {
  resetSessionSearchScannerForTesting,
  resetSessionSearchTextBuildForTesting,
  setSessionSearchSpawnForTesting,
  setSessionSearchTextBuildForTesting,
  type SessionSearchSpawn,
} from './session-search-scanner.js';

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

let tmpRoot: string;
let runtimeBaseDir: string;
let cwd: string;
let service: SessionService;

const SESSION_A = '550e8400-e29b-41d4-a716-446655440000';
const SESSION_B = '550e8400-e29b-41d4-a716-446655440001';
const SESSION_C = '550e8400-e29b-41d4-a716-446655440002';

beforeAll(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'session-svc-search-'));
});

afterAll(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

beforeEach(() => {
  runtimeBaseDir = fs.mkdtempSync(path.join(tmpRoot, 'runtime-'));
  cwd = path.join(runtimeBaseDir, 'workspace');
  fs.mkdirSync(cwd, { recursive: true });
  service = new SessionService(cwd, { runtimeBaseDir });
});

function sessionFilePath(sessionId: string): string {
  type Privates = {
    getSessionFilePath: (id: string, state: 'active' | 'archived') => string;
  };
  const filePath = (service as unknown as Privates).getSessionFilePath(
    sessionId,
    'active',
  );
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  return filePath;
}

function recordFor(
  sessionId: string,
  overrides: Partial<ChatRecord> & { uuid: string },
): ChatRecord {
  return {
    parentUuid: null,
    sessionId,
    timestamp: '2026-08-17T00:00:00.000Z',
    type: 'user',
    cwd,
    version: 'test',
    ...overrides,
  };
}

function writeSession(
  sessionId: string,
  records: ChatRecord[],
  mtime?: Date,
): void {
  const filePath = sessionFilePath(sessionId);
  fs.writeFileSync(
    filePath,
    records.map((record) => JSON.stringify(record)).join('\n') + '\n',
    'utf8',
  );
  if (mtime) fs.utimesSync(filePath, mtime, mtime);
}

function userText(sessionId: string, uuid: string, text: string): ChatRecord {
  return recordFor(sessionId, {
    uuid,
    type: 'user',
    message: { role: 'user', parts: [{ text }] },
  });
}

function assistantText(
  sessionId: string,
  uuid: string,
  text: string,
): ChatRecord {
  return recordFor(sessionId, {
    uuid,
    type: 'assistant',
    message: { role: 'model', parts: [{ text }] },
  });
}

function writeUser(
  sessionId: string,
  uuid: string,
  text: string,
  mtime?: Date,
): void {
  writeSession(sessionId, [userText(sessionId, uuid, text)], mtime);
}

const search = async (
  query: string,
  options?: Parameters<SessionService['searchSessionContent']>[1],
) => (await service.searchSessionContent(query, options)).hits;

const idsOf = (hits: Array<{ sessionId: string }>) =>
  hits.map((hit) => hit.sessionId);

/** Asserts `query` yields exactly one hit whose snippet contains `expected`. */
async function soleHit(query: string, expected: string) {
  const hits = await search(query);
  expect(hits).toHaveLength(1);
  expect(hits[0].snippet).toContain(expected);
  return hits[0];
}

// Lone lead surrogate, or lone trail surrogate.
const LONE_SURROGATE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

interface SearchTrackMode {
  name: string;
  env: Record<string, string>;
  expectRustOnSmallFixture: boolean;
  expectRustOnLargeDir: boolean;
}

const SEARCH_MODES: SearchTrackMode[] = [
  {
    name: 'default thresholds',
    env: {
      QWEN_DISABLE_RUST_SESSION_SCAN: '',
      QWEN_DISABLE_RUST_SESSION_SEARCH: '',
      QWEN_SESSION_SEARCH_MIN_FILES: '',
      QWEN_SESSION_SEARCH_MIN_BYTES: '',
    },
    expectRustOnSmallFixture: false,
    expectRustOnLargeDir: hasLocalScanner,
  },
  {
    name: 'forced JS',
    env: {
      QWEN_DISABLE_RUST_SESSION_SCAN: '',
      QWEN_DISABLE_RUST_SESSION_SEARCH: '1',
      QWEN_SESSION_SEARCH_MIN_FILES: '',
      QWEN_SESSION_SEARCH_MIN_BYTES: '',
    },
    expectRustOnSmallFixture: false,
    expectRustOnLargeDir: false,
  },
  ...(hasLocalScanner
    ? [
        {
          name: 'forced Rust',
          env: {
            QWEN_DISABLE_RUST_SESSION_SCAN: '',
            QWEN_DISABLE_RUST_SESSION_SEARCH: '',
            QWEN_SESSION_SEARCH_MIN_FILES: '0',
            QWEN_SESSION_SEARCH_MIN_BYTES: '',
          },
          expectRustOnSmallFixture: true,
          expectRustOnLargeDir: true,
        },
      ]
    : []),
];

describe.each(SEARCH_MODES)(
  'SessionService.searchSessionContent ($name)',
  (mode) => {
    beforeEach(() => {
      for (const [key, value] of Object.entries(mode.env)) {
        vi.stubEnv(key, value);
      }
      resetSessionScannerCacheForTesting();
      resetSessionSearchScannerForTesting();
      // Detached background builds have their own test suite; disable them here
      // so parity tests never launch unawaited background helpers.
      setSessionSearchTextBuildForTesting(false);
    });

    afterEach(() => {
      vi.unstubAllEnvs();
      resetSessionScannerCacheForTesting();
      resetSessionSearchScannerForTesting();
      resetSessionSearchTextBuildForTesting();
    });

    it('returns no hits for an empty query or a missing chats dir', async () => {
      await expect(search('')).resolves.toEqual([]);
      await expect(search('  ')).resolves.toEqual([]);
      await expect(search('anything')).resolves.toEqual([]);
    });

    it('matches user message text case-insensitively', async () => {
      writeSession(SESSION_A, [
        userText(SESSION_A, 'a1', 'How do I configure OAuth providers?'),
        assistantText(SESSION_A, 'a2', 'You can configure them in settings.'),
      ]);
      writeUser(SESSION_B, 'b1', 'unrelated topic');

      let spawnCount = 0;
      setSessionSearchSpawnForTesting(((
        command: string,
        args: readonly string[],
        spawnOpts: SpawnOptions,
      ) => {
        spawnCount += 1;
        return spawn(command, args, spawnOpts);
      }) as unknown as SessionSearchSpawn);

      const hit = await soleHit('OAUTH', 'OAuth');
      expect(hit.sessionId).toBe(SESSION_A);
      expect(spawnCount).toBe(mode.expectRustOnSmallFixture ? 1 : 0);
    });

    it('matches assistant message text', async () => {
      writeSession(SESSION_A, [
        userText(SESSION_A, 'a1', 'hi'),
        assistantText(SESSION_A, 'a2', 'The debounce delay is 300ms.'),
      ]);

      const hit = await soleHit('debounce delay', 'debounce delay');
      expect(hit.sessionId).toBe(SESSION_A);
    });

    it('prefers the user prompt displayText payload when present', async () => {
      writeSession(SESSION_A, [
        recordFor(SESSION_A, {
          uuid: 'a1',
          type: 'user',
          systemPayload: {
            displayText: 'explain the qdrant indexing pipeline',
            hookContext: '',
          },
          message: { role: 'user', parts: [{ text: 'raw expanded prompt' }] },
        } as Partial<ChatRecord> & { uuid: string }),
      ]);

      await soleHit('qdrant', 'qdrant indexing pipeline');
    });

    it('skips subtype records and non-message records', async () => {
      writeSession(SESSION_A, [
        userText(SESSION_A, 'a1', 'hello'),
        recordFor(SESSION_A, {
          uuid: 'a2',
          type: 'user',
          subtype: 'slash_command',
          message: {
            role: 'user',
            parts: [{ text: 'needle in slash command' }],
          },
        }),
        recordFor(SESSION_A, {
          uuid: 'a3',
          type: 'system',
          message: { role: 'user', parts: [{ text: 'needle in system' }] },
        }),
      ]);

      await expect(search('needle')).resolves.toEqual([]);
    });

    it('does not match sessions belonging to a different project', async () => {
      writeSession(SESSION_A, [
        recordFor(SESSION_A, {
          uuid: 'a1',
          type: 'user',
          cwd: path.join(runtimeBaseDir, 'other-project'),
          message: { role: 'user', parts: [{ text: 'needle' }] },
        }),
      ]);

      let spawnCount = 0;
      setSessionSearchSpawnForTesting(((
        command: string,
        args: readonly string[],
        spawnOpts: SpawnOptions,
      ) => {
        spawnCount += 1;
        return spawn(command, args, spawnOpts);
      }) as unknown as SessionSearchSpawn);

      await expect(search('needle')).resolves.toEqual([]);
      expect(spawnCount).toBe(mode.expectRustOnSmallFixture ? 1 : 0);
    });

    function setFormerTitle(id: string) {
      const file = sessionFilePath(id).replace(/\.jsonl$/, '.title.json');
      writeSessionTitleSidecar(file, 'former needle', 'manual');
      writeSessionTitleSidecar(file, 'current', 'manual');
    }

    it('ranks and caps streamed title and body matches together', async () => {
      writeUser(SESSION_A, 'a', 'needle', new Date('2026-08-03'));
      writeUser(SESSION_B, 'b', 'other', new Date('2026-08-02'));
      setFormerTitle(SESSION_B);
      for (const options of [{}, { maxResults: 1 }, { maxFiles: 1 }]) {
        const streamed: string[] = [];
        const { hits, truncated } = await service.searchSessionContent(
          'needle',
          {
            ...options,
            onHit: (hit) => streamed.push(hit.sessionId),
          },
        );
        const expected =
          options.maxResults || options.maxFiles
            ? [SESSION_A]
            : [SESSION_A, SESSION_B];
        expect(idsOf(hits)).toEqual(expected);
        expect(streamed).toEqual(expected);
        expect(!!truncated).toBe(expected.length === 1);
      }
    });

    it('opens only eligible title files asynchronously', async () => {
      writeUser(SESSION_A, 'a', 'other', new Date('2026-08-03'));
      writeUser(SESSION_B, 'b', 'other', new Date('2026-08-02'));
      setFormerTitle(SESSION_A);
      setFormerTitle(SESSION_B);
      const syncOpen = vi.spyOn(fs, 'openSync');
      const asyncOpen = vi.spyOn(fs.promises, 'open');
      try {
        expect(idsOf(await search('former', { maxFiles: 1 }))).toEqual([
          SESSION_A,
        ]);
        expect(
          syncOpen.mock.calls.some(([p]) => String(p).endsWith('.title.json')),
        ).toBe(false);
        expect(
          asyncOpen.mock.calls
            .map(([p]) => path.basename(String(p)))
            .filter((p) => p.endsWith('.title.json')),
        ).toEqual([SESSION_A + '.title.json']);
      } finally {
        syncOpen.mockRestore();
        asyncOpen.mockRestore();
      }
    });

    it('only stats sidecar owners in the native title pre-pass', async () => {
      for (let i = 0; i < 50; i++) {
        const id = `550e8400-e29b-41d4-a716-${String(200000000000 + i).slice(-12)}`;
        writeUser(id, 'u', 'other', new Date('2026-08-01T00:00:00Z'));
      }
      writeUser(SESSION_A, 'a', 'other', new Date('2026-08-03T00:00:00Z'));
      setFormerTitle(SESSION_A);
      const lstatSpy = vi.spyOn(fs, 'lstatSync');
      try {
        expect(idsOf(await search('former'))).toEqual([SESSION_A]);
        const jsonlStats = lstatSpy.mock.calls.filter(([p]) =>
          String(p).endsWith('.jsonl'),
        ).length;
        if (mode.expectRustOnLargeDir) {
          expect(jsonlStats).toBe(1);
        }
      } finally {
        lstatSpy.mockRestore();
      }
    });

    it('reconstructs legacy sidecar history for former-title search without a stored history array', async () => {
      writeSession(SESSION_A, [
        userText(SESSION_A, 'a1', 'body only prompt'),
        recordFor(SESSION_A, {
          uuid: 't1',
          type: 'system',
          subtype: 'custom_title',
          systemPayload: {
            customTitle: 'legacy unique former',
            titleSource: 'auto',
          },
        } as Partial<ChatRecord> & { uuid: string }),
        recordFor(SESSION_A, {
          uuid: 't2',
          type: 'system',
          subtype: 'custom_title',
          systemPayload: {
            customTitle: 'Legacy current title',
            titleSource: 'manual',
          },
        } as Partial<ChatRecord> & { uuid: string }),
      ]);
      const sidecarFile = sessionFilePath(SESSION_A).replace(
        /\.jsonl$/,
        '.title.json',
      );
      fs.writeFileSync(
        sidecarFile,
        JSON.stringify({
          version: 1,
          displayName: 'Legacy current title',
          source: 'manual',
          updatedAt: '2027-01-01T05:00:00.000Z',
        }),
      );

      const hits = await search('legacy unique former');
      expect(hits).toEqual([
        {
          sessionId: SESSION_A,
          snippet: 'legacy unique former',
          matchField: 'title_history',
        },
      ]);
    });

    it('confirms a title hit on a long first record and deduplicates the body', async () => {
      writeUser(SESSION_A, 'a', 'needle ' + 'x'.repeat(20000));
      setFormerTitle(SESSION_A);
      expect(await search('needle')).toEqual([
        {
          sessionId: SESSION_A,
          snippet: 'former needle',
          matchField: 'title_history',
        },
      ]);
      expect(await search('former')).toHaveLength(1);
      expect(
        await search('former', { includeSession: async () => false }),
      ).toEqual([]);
    });

    it('excludes foreign sessions and mismatched transcript identities from title hits', async () => {
      writeSession(SESSION_A, [
        {
          ...userText(SESSION_A, 'a', 'other'),
          cwd: path.join(cwd, 'foreign'),
        },
      ]);
      writeSession(SESSION_B, [userText(SESSION_C, 'b', 'other')]);
      setFormerTitle(SESSION_A);
      setFormerTitle(SESSION_B);
      expect(await search('former')).toEqual([]);
    });

    it.skipIf(process.platform === 'win32')(
      'skips unreadable or symlinked transcripts without losing other hits',
      async () => {
        writeUser(SESSION_A, 'a', 'needle');
        writeUser(SESSION_B, 'b', 'other');
        fs.symlinkSync(sessionFilePath(SESSION_A), sessionFilePath(SESSION_C));
        setFormerTitle(SESSION_B);
        setFormerTitle(SESSION_C);
        fs.chmodSync(sessionFilePath(SESSION_B), 0);
        try {
          if (process.getuid?.() !== 0)
            expect(idsOf(await search('needle'))).toEqual([SESSION_A]);
          expect(
            await search('former', {
              includeSession: async (id) => id !== SESSION_B,
            }),
          ).toEqual([]);
        } finally {
          fs.chmodSync(sessionFilePath(SESSION_B), 0o600);
        }
      },
    );

    it('orders hits by recency and honors maxResults', async () => {
      writeUser(SESSION_A, 'a1', 'needle', new Date('2026-08-01T00:00:00Z'));
      writeUser(SESSION_B, 'b1', 'needle', new Date('2026-08-03T00:00:00Z'));
      writeUser(SESSION_C, 'c1', 'needle', new Date('2026-08-02T00:00:00Z'));

      const hits = await search('needle');
      expect(idsOf(hits)).toEqual([SESSION_B, SESSION_C, SESSION_A]);

      const limited = await search('needle', { maxResults: 2 });
      expect(idsOf(limited)).toEqual([SESSION_B, SESSION_C]);
    });

    it('honors maxFiles by scanning only the most recent sessions', async () => {
      writeUser(SESSION_A, 'a1', 'needle', new Date('2026-08-01T00:00:00Z'));
      writeUser(SESSION_B, 'b1', 'needle', new Date('2026-08-03T00:00:00Z'));

      const hits = await search('needle', { maxFiles: 1 });
      expect(idsOf(hits)).toEqual([SESSION_B]);
    });

    it('ellipsizes the snippet around the match in long messages', async () => {
      const text = `${'lorem '.repeat(40)}needle${' ipsum'.repeat(40)}`;
      writeUser(SESSION_A, 'a1', text);

      const { snippet } = await soleHit('needle', 'needle');
      expect(snippet.startsWith('...')).toBe(true);
      expect(snippet.endsWith('...')).toBe(true);
      expect(snippet.length).toBeLessThan(text.length);
    });

    it('collapses whitespace in snippets to a single line', async () => {
      writeUser(SESSION_A, 'a1', 'line one\n\nneedle   line\ttwo');

      const hits = await search('needle');
      expect(hits[0].snippet).toBe('line one needle line two');
    });

    it('normalizes whitespace runs in the query for both matching and the snippet', async () => {
      const longMessage = `${'lorem '.repeat(1000)}alpha beta${' ipsum'.repeat(1000)}`;
      writeUser(SESSION_A, 'a1', longMessage);

      // A double-space query still matches the single-space text, and the
      // snippet stays a bounded excerpt instead of the whole message.
      const hit = await soleHit('alpha  beta', 'alpha beta');
      expect(hit.snippet.length).toBeLessThan(200);

      // The other direction: a single-space query matches newline-separated text.
      writeUser(SESSION_B, 'b1', 'qdrant\npipeline');
      const cross = await search('qdrant pipeline');
      expect(idsOf(cross)).toContain(SESSION_B);
    });

    it('keeps the snippet window correct when lowercasing changes string length', async () => {
      // U+0130 folds to two UTF-16 code units, shifting a naive index.
      writeUser(SESSION_A, 'a1', `${'İ'.repeat(50)} needle`);
      await soleHit('needle', 'needle');
    });

    it('matches supplementary-plane case pairs in both directions', async () => {
      // Deseret uppercase folds to supplementary-plane lowercase code points;
      // a per-UTF-16-unit fold would leave it unchanged and miss the match.
      writeUser(SESSION_A, 'a1', '𐐀𐐯𐑊𐐮𐐻𐐯𐐼');

      await expect(search('𐐀𐐯𐑊𐐮𐐻𐐯𐐼'.toLowerCase())).resolves.toHaveLength(1);

      writeUser(SESSION_B, 'b1', '𐐀𐐯𐑊𐐮𐐻𐐯𐐼'.toLowerCase());
      await expect(search('𐐀𐐯𐑊𐐮𐐻𐐯𐐼')).resolves.toHaveLength(2);
    });

    it('matches Greek text ending in sigma for every sigma query form', async () => {
      // Whole-string lowercasing maps word-final Σ to ς while a per-code-point
      // fold yields σ — without unification, Greek text ending in sigma never
      // matches, not even a byte-identical query.
      writeUser(SESSION_A, 'a1', 'ΟΔΥΣΣΕΥΣ');
      // Text-side ς (how Greek is normally written) exercises the fold loop's
      // own normalizeSigma: the uppercase fixture folds to σ without it.
      writeUser(SESSION_B, 'b1', 'οδυσσευς');

      for (const query of ['οδυσσευς', 'οδυσσευσ', 'ΟΔΥΣΣΕΥΣ']) {
        expect(idsOf(await search(query))).toEqual(
          expect.arrayContaining([SESSION_A, SESSION_B]),
        );
      }
    });

    it('never splits a surrogate pair at a snippet boundary', async () => {
      writeUser(SESSION_A, 'a1', `${'🚀'.repeat(25)} needle`);
      const hit = await soleHit('needle', 'needle');
      expect(hit.snippet).not.toMatch(LONE_SURROGATE);
    });

    it('never ends the snippet window on a lone lead surrogate', async () => {
      // The match sits at the message start so the window end lands inside
      // the astral run, exercising the end-side clamp.
      writeUser(SESSION_A, 'a1', `needle ${'🚀'.repeat(40)}`);
      const hit = await soleHit('needle', 'needle');
      expect(hit.snippet).not.toMatch(LONE_SURROGATE);
    });

    it('does not match text stripped by the user-prompt display projection', async () => {
      // Legacy payload-less record: the trailing hook-submit-context part is
      // not user-visible, so text inside it must not match.
      writeSession(SESSION_A, [
        recordFor(SESSION_A, {
          uuid: 'a1',
          type: 'user',
          message: content(
            'user',
            { text: 'visible prompt' },
            {
              text: wrapUserPromptSubmitContext(
                'secret needle in hook context',
              ),
            },
          ),
        }),
      ]);
      await expect(search('secret needle')).resolves.toEqual([]);
      await expect(search('visible prompt')).resolves.toHaveLength(1);

      // An authoritative empty displayText must not fall back to model-facing parts.
      writeSession(SESSION_B, [
        recordFor(SESSION_B, {
          uuid: 'b1',
          type: 'user',
          systemPayload: { displayText: '', hookContext: 'ctx' },
          message: { role: 'user', parts: [{ text: 'model-facing needle' }] },
        } as Partial<ChatRecord> & { uuid: string }),
      ]);
      await expect(search('model-facing needle')).resolves.toEqual([]);
    });

    it('aborts mid-scan when the signal fires during a large file', async () => {
      const filler = { text: `filler ${'x'.repeat(8192)}` };
      // Rust arm: the match sits near the start so the helper emits its first
      // match event while ~36 MiB of filler still remain to be scanned;
      // aborting on that event deterministically lands mid-scan (a fixed
      // wall-clock timer races the now-much-faster native scan).
      // JS arm: the match stays at the end because JS returns on the first
      // match per file, so an early match would finish before the 20 ms timer.
      const records: ChatRecord[] = [userText(SESSION_A, 'a1', 'first prompt')];
      if (mode.expectRustOnLargeDir) {
        records.push(
          assistantText(SESSION_A, 'early', 'needle near the start'),
        );
      }
      for (let i = 0; i < 4500; i++) {
        records.push(
          recordFor(SESSION_A, {
            uuid: `f${i}`,
            type: 'assistant',
            message: { role: 'model', parts: [filler] },
          }),
        );
      }
      if (!mode.expectRustOnLargeDir) {
        records.push(assistantText(SESSION_A, 'last', 'needle at the end'));
      }
      writeSession(SESSION_A, records);

      const controller = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      let helperChild: ReturnType<typeof spawn> | undefined;
      let abortedOnMatchEvent = false;
      if (mode.expectRustOnLargeDir) {
        setSessionSearchSpawnForTesting(((
          command: string,
          args: readonly string[],
          spawnOpts: SpawnOptions,
        ) => {
          const child = spawn(command, args, spawnOpts);
          helperChild = child;
          let buf = '';
          child.stdout?.on('data', (chunk: Buffer) => {
            buf += chunk.toString('utf8');
            let nl = buf.indexOf('\n');
            while (nl !== -1) {
              const line = buf.slice(0, nl).trim();
              buf = buf.slice(nl + 1);
              if (line && !abortedOnMatchEvent) {
                try {
                  const ev = JSON.parse(line) as { type?: unknown };
                  if (ev.type === 'match') {
                    abortedOnMatchEvent = true;
                    controller.abort();
                  }
                } catch {
                  // Non-JSON stdout noise cannot trigger the abort.
                }
              }
              nl = buf.indexOf('\n');
            }
          });
          return child;
        }) as unknown as SessionSearchSpawn);
      } else {
        timer = setTimeout(() => controller.abort(), 20);
      }
      try {
        await expect(
          search('needle', { signal: controller.signal }),
        ).rejects.toThrow();
        if (mode.expectRustOnLargeDir) {
          expect(abortedOnMatchEvent).toBe(true);
          // The helper must be terminated mid-scan, not run to completion.
          expect(helperChild?.killed).toBe(true);
        }
      } finally {
        if (timer) clearTimeout(timer);
      }
    });

    it('yields and honors aborts while stat-ing a large chats dir', async () => {
      for (let i = 0; i < 130; i++) {
        const sessionId = `550e8400-e29b-41d4-a716-${String(100000000000 + i).slice(-12)}`;
        writeUser(sessionId, 'u1', 'needle');
      }
      const lstatSpy = vi.spyOn(fs, 'lstatSync');
      let lstatCalls = 0;
      try {
        const controller = new AbortController();
        setImmediate(() => controller.abort());
        await expect(
          search('needle', { signal: controller.signal }),
        ).rejects.toThrow();
        lstatCalls = lstatSpy.mock.calls.length;
      } finally {
        lstatSpy.mockRestore();
      }
      if (mode.expectRustOnLargeDir) {
        expect(lstatCalls).toBe(0);
      } else {
        expect(lstatCalls).toBeGreaterThan(0);
        expect(lstatCalls).toBeLessThan(130);
      }
    });

    it('stops scanning when the signal aborts', async () => {
      writeUser(SESSION_A, 'a1', 'needle');
      const controller = new AbortController();
      controller.abort();

      await expect(
        search('needle', { signal: controller.signal }),
      ).rejects.toThrow();
    });
  },
);
