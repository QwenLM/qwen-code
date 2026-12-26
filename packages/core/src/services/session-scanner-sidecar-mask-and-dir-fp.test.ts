/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Storage } from '../config/storage.js';
import { SessionService } from './sessionService.js';
import {
  CATALOG_SIDECAR_BIT_ARTIFACTS,
  CATALOG_SIDECAR_BIT_GOAL,
  CATALOG_SIDECAR_BIT_LEDGER,
  CATALOG_SIDECAR_BIT_PR,
  CATALOG_SIDECAR_BIT_WORKTREE,
  CATALOG_SIDECAR_MASK_ALL,
  RUST_DIR_FINGERPRINT_DEFAULT_MIN_FILES,
  fingerprintCatalogDirWithRust,
  getRustDirFingerprintMinFiles,
  inspectSessionScannerHealth,
  resetSessionScannerCacheForTesting,
  resolveSessionScanner,
  scanCatalogWithRust,
  setSessionScannerExecFileForTesting,
  type SessionScannerExecFile,
} from './session-scanner.js';

const hasLocalScanner = resolveSessionScanner() !== undefined;
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeSessionJsonl(
  dir: string,
  fileStem: string,
  declaredSessionId = fileStem,
): void {
  const line = JSON.stringify({
    type: 'user',
    cwd: '/work',
    sessionId: declaredSessionId,
    timestamp: '2026-12-12T00:00:00.000Z',
    message: { role: 'user', parts: [{ text: 'hello' }] },
  });
  fs.writeFileSync(path.join(dir, `${fileStem}.jsonl`), `${line}\n`);
}

afterEach(() => {
  vi.unstubAllEnvs();
  resetSessionScannerCacheForTesting();
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('session-scanner sidecarMask & dir-fingerprint', () => {
  it('parses QWEN_DIR_FINGERPRINT_MIN_FILES with the measured default', () => {
    vi.stubEnv('QWEN_DIR_FINGERPRINT_MIN_FILES', '');
    expect(getRustDirFingerprintMinFiles()).toBe(
      RUST_DIR_FINGERPRINT_DEFAULT_MIN_FILES,
    );
    // Pinned to the measured crossover: at 64 the offload was 3.6x slower.
    expect(RUST_DIR_FINGERPRINT_DEFAULT_MIN_FILES).toBe(2048);

    vi.stubEnv('QWEN_DIR_FINGERPRINT_MIN_FILES', '0');
    expect(getRustDirFingerprintMinFiles()).toBe(0);

    vi.stubEnv('QWEN_DIR_FINGERPRINT_MIN_FILES', '128');
    expect(getRustDirFingerprintMinFiles()).toBe(128);

    vi.stubEnv('QWEN_DIR_FINGERPRINT_MIN_FILES', '-5');
    expect(getRustDirFingerprintMinFiles()).toBe(
      RUST_DIR_FINGERPRINT_DEFAULT_MIN_FILES,
    );

    vi.stubEnv('QWEN_DIR_FINGERPRINT_MIN_FILES', 'not-a-number');
    expect(getRustDirFingerprintMinFiles()).toBe(
      RUST_DIR_FINGERPRINT_DEFAULT_MIN_FILES,
    );
  });

  it('stays backward compatible when older helper omits or sends invalid sidecarMask', async () => {
    const dir = makeTempDir('qwen-sidecar-mask-compat-');
    const fakeBin = path.join(dir, 'fake-scanner');
    fs.writeFileSync(fakeBin, '#!/bin/sh\n', { mode: 0o755 });

    const execStub: SessionScannerExecFile = ((
      _file: string,
      _args: readonly string[],
      _opts: unknown,
      cb: (err: Error | null, stdout: string, stderr: string) => void,
    ) => {
      cb(
        null,
        JSON.stringify({
          version: 1,
          truncated: false,
          entries: [
            {
              name: '11111111-1111-4111-8111-111111111101.jsonl',
              mtimeMs: 1000,
              status: 'ok',
              sessionId: '11111111-1111-4111-8111-111111111101',
              cwd: '/work',
              startTime: '2026-12-12T00:00:00.000Z',
            },
            {
              name: '11111111-1111-4111-8111-111111111102.jsonl',
              mtimeMs: 900,
              status: 'ok',
              sessionId: '11111111-1111-4111-8111-111111111102',
              cwd: '/work',
              startTime: '2026-12-12T00:00:00.000Z',
              sidecarMask: -1,
            },
            {
              name: '11111111-1111-4111-8111-111111111103.jsonl',
              mtimeMs: 800,
              status: 'ok',
              sessionId: '11111111-1111-4111-8111-111111111103',
              cwd: '/work',
              startTime: '2026-12-12T00:00:00.000Z',
              sidecarMask: 1.5,
            },
            {
              name: '11111111-1111-4111-8111-111111111104.jsonl',
              mtimeMs: 700,
              status: 'ok',
              sessionId: '11111111-1111-4111-8111-111111111104',
              cwd: '/work',
              startTime: '2026-12-12T00:00:00.000Z',
              sidecarMask: '31',
            },
            {
              name: '11111111-1111-4111-8111-111111111105.jsonl',
              mtimeMs: 600,
              status: 'ok',
              sessionId: '11111111-1111-4111-8111-111111111105',
              cwd: '/work',
              startTime: '2026-12-12T00:00:00.000Z',
              sidecarMask: 0,
            },
          ],
        }),
        '',
      );
      return {} as ReturnType<SessionScannerExecFile>;
    }) as unknown as SessionScannerExecFile;

    setSessionScannerExecFileForTesting(execStub);
    const res = await scanCatalogWithRust(dir, { binaryPath: fakeBin });
    expect(res).toBeDefined();
    const okEntries = res!.entries.filter((e) => e.status === 'ok');
    expect(okEntries).toHaveLength(5);
    expect(okEntries[0]!.sidecarMask).toBeUndefined();
    expect(okEntries[1]!.sidecarMask).toBeUndefined();
    expect(okEntries[2]!.sidecarMask).toBeUndefined();
    expect(okEntries[3]!.sidecarMask).toBeUndefined();
    expect(okEntries[4]!.sidecarMask).toBe(0);
  });

  it('returns undefined on unsupported dir-fingerprint payload without retiring helper', async () => {
    const dir = makeTempDir('qwen-dir-fp-unsupported-');
    const fakeBin = path.join(dir, 'fake-scanner');
    fs.writeFileSync(fakeBin, '#!/bin/sh\n', { mode: 0o755 });
    vi.stubEnv('QWEN_SESSION_SCAN_BIN', fakeBin);

    const execStub: SessionScannerExecFile = ((
      _file: string,
      _args: readonly string[],
      _opts: unknown,
      cb: (err: Error | null, stdout: string, stderr: string) => void,
    ) => {
      cb(null, JSON.stringify({ version: 1, kind: 'unsupported' }), '');
      return {} as ReturnType<SessionScannerExecFile>;
    }) as unknown as SessionScannerExecFile;

    setSessionScannerExecFileForTesting(execStub);
    const res = await fingerprintCatalogDirWithRust(dir);
    expect(res).toBeUndefined();
    expect(inspectSessionScannerHealth().available).toBe(true);
  });

  it('rejects every malformed dir-fingerprint payload without retiring the helper', async () => {
    const dir = makeTempDir('qwen-dir-fp-malformed-');
    const fakeBin = path.join(dir, 'fake-scanner');
    fs.writeFileSync(fakeBin, '#!/bin/sh\n', { mode: 0o755 });
    vi.stubEnv('QWEN_SESSION_SCAN_BIN', fakeBin);

    const respondRaw = (stdout: string) => {
      setSessionScannerExecFileForTesting(((
        _file: string,
        _args: readonly string[],
        _opts: unknown,
        cb: (err: Error | null, out: string, stderr: string) => void,
      ) => {
        cb(null, stdout, '');
        return {};
      }) as unknown as SessionScannerExecFile);
    };
    const fp = (extra: Record<string, unknown>) =>
      JSON.stringify({ version: 1, kind: 'fingerprinted', ...extra });
    const identities = { dirDev: 1, dirIno: 2, dirMtimeMs: 3, dirCtimeMs: 4 };
    // Tuple rows must be NDJSON: a legacy single-object payload is rejected at
    // the header/entryCount guard and never reaches the tuple validators, so
    // rows shaped that way would not pin them.
    const nd = (entryCount: number, ...tuples: string[]) =>
      fp({ ...identities, entryCount }) + '\n' + tuples.join('\n') + '\n';
    // One bad header field with every other clause satisfied, so each clause of
    // the header guard is pinned on its own instead of only as a group.
    const ndWith = (
      overrides: Record<string, unknown>,
      entryCount: number,
      ...tuples: string[]
    ) =>
      fp({ ...identities, entryCount, ...overrides }) +
      '\n' +
      tuples.join('\n') +
      '\n';
    const observed: Array<[string, boolean, boolean]> = [];

    for (const [label, stdout] of [
      ['not json', 'not json'],
      ['null payload', 'null'],
      ['version 2', JSON.stringify({ version: 2, kind: 'fingerprinted' })],
      ['unknown kind', JSON.stringify({ version: 1, kind: 'mystery' })],
      ['legacy single-array shape', fp({ ...identities, entries: 'x' })],
      ['missing identities', fp({ entries: [] })],
      ['dirDev not finite', ndWith({ dirDev: null }, 1, '["a",1,2,3,4]')],
      ['dirIno not finite', ndWith({ dirIno: null }, 1, '["a",1,2,3,4]')],
      [
        'dirMtimeMs not finite',
        ndWith({ dirMtimeMs: null }, 1, '["a",1,2,3,4]'),
      ],
      [
        'dirCtimeMs not finite',
        ndWith({ dirCtimeMs: null }, 1, '["a",1,2,3,4]'),
      ],
      [
        'entryCount not finite',
        ndWith({ entryCount: '1' }, 1, '["a",1,2,3,4]'),
      ],
      [
        'entryCount not integer',
        ndWith({ entryCount: 1.5 }, 2, '["a",1,2,3,4]', '["b",1,2,3,4]'),
      ],
      ['arity 4', nd(1, '["a",1,2,3]')],
      ['arity 6', nd(1, '["a",1,2,3,4,5]')],
      ['name not string', nd(1, '[7,1,2,3,4]')],
      ['size as string', nd(1, '["a",1,"2",3,4]')],
      ['ino as string', nd(1, '["a","1",2,3,4]')],
      ['non-finite mtime', nd(1, '["a",1,2,null,4]')],
      ['non-finite ctime', nd(1, '["a",1,2,3,null]')],
      ['entry not array', nd(1, '{}')],
      // `{}` also fails the length guard, so it cannot pin `!Array.isArray` on
      // its own. An array-like with a numeric length of 5 passes that guard and
      // only the array check rejects it.
      [
        'array-like with length 5',
        nd(1, '{"0":"a","1":1,"2":2,"3":3,"4":4,"length":5}'),
      ],
      [
        'oversized without identity',
        JSON.stringify({ version: 1, kind: 'oversized' }),
      ],
    ] as const) {
      respondRaw(stdout);
      const resolved = await fingerprintCatalogDirWithRust(dir, {
        maxFiles: 50,
      });
      // A rejected payload must fall back, never retire the helper.
      observed.push([
        label,
        resolved === undefined,
        inspectSessionScannerHealth().available,
      ]);
    }
    for (const [label, rejected, available] of observed) {
      expect(rejected, `payload row "${label}" must be rejected`).toBe(true);
      expect(
        available,
        `payload row "${label}" must not retire the helper`,
      ).toBe(true);
    }
  });

  it.skipIf(!hasLocalScanner)(
    'emits exact 5-bit sidecarMask across all classes, snapshots, case-folding, and unsafe IDs',
    async () => {
      const dir = makeTempDir('qwen-sidecar-mask-real-');
      const ids = {
        none: '22222222-2222-4222-8222-222222222200',
        pr: '22222222-2222-4222-8222-222222222201',
        wt: '22222222-2222-4222-8222-222222222202',
        wtSnapPlain: '22222222-2222-4222-8222-222222222203',
        wtSnapTs: '22222222-2222-4222-8222-222222222204',
        art: '22222222-2222-4222-8222-222222222205',
        goal: '22222222-2222-4222-8222-222222222206',
        ledger: '22222222-2222-4222-8222-222222222207',
        all: '22222222-2222-4222-8222-222222222208',
        folded: '22222222-2222-4222-8222-22222222220a',
        unsafeStem: '22222222-2222-4222-8222-222222222209',
      };

      for (const [key, sid] of Object.entries(ids)) {
        if (key === 'unsafeStem') {
          writeSessionJsonl(dir, sid, '../unsafe');
        } else {
          writeSessionJsonl(dir, sid);
        }
      }

      // Unrelated sidecars must not set any bit on `none`.
      fs.writeFileSync(path.join(dir, `${ids.none}.title.json`), '{}');
      fs.writeFileSync(path.join(dir, `${ids.none}.recency.json`), '{}');
      fs.writeFileSync(path.join(dir, `${ids.none}.prompt-time.json`), '{}');

      fs.writeFileSync(path.join(dir, `${ids.pr}.pr.json`), '[]');
      fs.writeFileSync(path.join(dir, `${ids.wt}.worktree.json`), '{}');
      fs.writeFileSync(
        path.join(dir, `${ids.wtSnapPlain}.worktree-snapshot.json`),
        '{}',
      );
      fs.writeFileSync(
        path.join(
          dir,
          `${ids.wtSnapTs}.1700000000000.99.worktree-snapshot.tar.gz`,
        ),
        '',
      );
      fs.writeFileSync(path.join(dir, `${ids.art}.artifacts.json`), '{}');
      fs.writeFileSync(path.join(dir, `${ids.goal}.goal.json`), '{}');
      fs.writeFileSync(path.join(dir, `${ids.ledger}.ledger.jsonl`), '{}\n');

      fs.writeFileSync(path.join(dir, `${ids.all}.pr.json`), '[]');
      fs.writeFileSync(path.join(dir, `${ids.all}.worktree.json`), '{}');
      fs.writeFileSync(path.join(dir, `${ids.all}.artifacts.json`), '{}');
      fs.writeFileSync(path.join(dir, `${ids.all}.goal.json`), '{}');
      fs.writeFileSync(path.join(dir, `${ids.all}.ledger.jsonl`), '{}\n');

      // Uppercase sidecar matches lowercase sessionId (case-folded)
      fs.writeFileSync(
        path.join(dir, `${ids.folded.toUpperCase()}.artifacts.json`),
        '{}',
      );

      const res = await scanCatalogWithRust(dir);
      expect(res).toBeDefined();
      const byName = new Map(res!.entries.map((e) => [e.name, e]));

      const maskOf = (stem: string) => {
        const entry = byName.get(`${stem}.jsonl`);
        expect(entry?.status).toBe('ok');
        return entry?.status === 'ok' ? entry.sidecarMask : undefined;
      };

      expect(maskOf(ids.none)).toBe(0);
      expect(maskOf(ids.pr)).toBe(CATALOG_SIDECAR_BIT_PR);
      expect(maskOf(ids.wt)).toBe(CATALOG_SIDECAR_BIT_WORKTREE);
      expect(maskOf(ids.wtSnapPlain)).toBe(CATALOG_SIDECAR_BIT_WORKTREE);
      expect(maskOf(ids.wtSnapTs)).toBe(CATALOG_SIDECAR_BIT_WORKTREE);
      expect(maskOf(ids.art)).toBe(CATALOG_SIDECAR_BIT_ARTIFACTS);
      expect(maskOf(ids.goal)).toBe(CATALOG_SIDECAR_BIT_GOAL);
      expect(maskOf(ids.ledger)).toBe(CATALOG_SIDECAR_BIT_LEDGER);
      expect(maskOf(ids.all)).toBe(CATALOG_SIDECAR_MASK_ALL);
      expect(maskOf(ids.folded)).toBe(CATALOG_SIDECAR_BIT_ARTIFACTS);
      expect(maskOf(ids.unsafeStem)).toBeUndefined();
    },
  );

  it.skipIf(!hasLocalScanner || process.platform === 'win32')(
    'matches Node stat/lstat bit-for-bit in dir-fingerprint and handles missing, oversized, and symlinks',
    async () => {
      const root = makeTempDir('qwen-dir-fp-real-');
      const chats = path.join(root, 'chats');
      fs.mkdirSync(chats);
      writeSessionJsonl(chats, '33333333-3333-4333-8333-333333333301');
      fs.writeFileSync(
        path.join(chats, '33333333-3333-4333-8333-333333333301.title.json'),
        '{"version":1,"displayName":"t","source":"manual"}',
      );
      fs.writeFileSync(
        path.join(chats, '33333333-3333-4333-8333-333333333301.ledger.jsonl'),
        '{}\n',
      );
      fs.writeFileSync(
        path.join(chats, '33333333-3333-4333-8333-333333333301.pr.json'),
        '[]',
      );
      fs.symlinkSync(
        path.join(root, 'does-not-exist'),
        path.join(chats, '33333333-3333-4333-8333-333333333302.jsonl'),
      );

      const res = await fingerprintCatalogDirWithRust(chats, { threads: 2 });
      expect(res?.kind).toBe('fingerprinted');
      if (!res || res.kind !== 'fingerprinted') return;

      const dirStat = fs.statSync(chats);
      expect(res.dirDev).toBe(dirStat.dev);
      expect(res.dirIno).toBe(dirStat.ino);
      expect(Object.is(res.dirMtimeMs, dirStat.mtimeMs)).toBe(true);
      expect(Object.is(res.dirCtimeMs, dirStat.ctimeMs)).toBe(true);

      const expectedNames = [
        '33333333-3333-4333-8333-333333333301.jsonl',
        '33333333-3333-4333-8333-333333333301.title.json',
        '33333333-3333-4333-8333-333333333302.jsonl',
      ].sort();
      expect(res.entries.map((e) => e.name).sort()).toEqual(expectedNames);
      for (const entry of res.entries) {
        const st = fs.lstatSync(path.join(chats, entry.name));
        expect(entry.ino).toBe(st.ino);
        expect(entry.size).toBe(st.size);
        expect(Object.is(entry.mtimeMs, st.mtimeMs)).toBe(true);
        expect(Object.is(entry.ctimeMs, st.ctimeMs)).toBe(true);
      }

      // Symlinked chats directory is followed like fsPromises.stat(dir)
      const chatsLink = path.join(root, 'chats-link');
      fs.symlinkSync(chats, chatsLink);
      const linkedRes = await fingerprintCatalogDirWithRust(chatsLink);
      expect(linkedRes?.kind).toBe('fingerprinted');
      if (linkedRes?.kind === 'fingerprinted') {
        expect(linkedRes.dirDev).toBe(dirStat.dev);
        expect(linkedRes.dirIno).toBe(dirStat.ino);
      }

      // Oversized cap
      const over = await fingerprintCatalogDirWithRust(chats, { maxFiles: 2 });
      expect(over).toEqual({
        kind: 'oversized',
        dirDev: dirStat.dev,
        dirIno: dirStat.ino,
      });

      // Missing dir & regular file as dir
      expect(
        await fingerprintCatalogDirWithRust(path.join(root, 'missing')),
      ).toEqual({ kind: 'missing' });
      const regFile = path.join(root, 'plain.txt');
      fs.writeFileSync(regFile, 'x');
      expect(await fingerprintCatalogDirWithRust(regFile)).toEqual({
        kind: 'missing',
      });
    },
  );

  it.skipIf(!hasLocalScanner)(
    'forwards sidecarMask through SessionService.listSessions only when includeSidecarMask is true',
    async () => {
      const root = makeTempDir('qwen-svc-sidecar-mask-');
      const cwd = path.join(root, 'repo');
      const runtimeBaseDir = path.join(root, 'runtime');
      fs.mkdirSync(cwd, { recursive: true });
      fs.mkdirSync(runtimeBaseDir, { recursive: true });
      vi.stubEnv('QWEN_SESSION_SCAN_MIN_FILES', '0');

      const sidA = '55555555-5555-4555-8555-555555555501';
      const sidB = '55555555-5555-4555-8555-555555555502';
      const { withMask, withoutMask } =
        await Storage.runWithResolvedRuntimeBaseDir(
          runtimeBaseDir,
          async () => {
            const svc = new SessionService(cwd);
            const chats = svc.getChatsDirForArchiveState('active');
            fs.mkdirSync(chats, { recursive: true });
            const writeForCwd = (sid: string) => {
              fs.writeFileSync(
                path.join(chats, `${sid}.jsonl`),
                `${JSON.stringify({
                  type: 'user',
                  cwd,
                  sessionId: sid,
                  timestamp: '2026-12-12T00:00:00.000Z',
                  message: { role: 'user', parts: [{ text: 'hi' }] },
                })}\n`,
              );
            };
            writeForCwd(sidA);
            writeForCwd(sidB);
            fs.writeFileSync(path.join(chats, `${sidA}.pr.json`), '[]');
            fs.writeFileSync(path.join(chats, `${sidA}.ledger.jsonl`), '{}\n');

            const withMaskRes = await svc.listSessions({
              forCatalog: true,
              includeSidecarMask: true,
              size: 10,
            });
            const withoutMaskRes = await svc.listSessions({
              forCatalog: true,
              size: 10,
            });
            return { withMask: withMaskRes, withoutMask: withoutMaskRes };
          },
        );

      const aWith = withMask.items.find((i) => i.sessionId === sidA);
      const bWith = withMask.items.find((i) => i.sessionId === sidB);
      expect(aWith?.sidecarMask).toBe(
        CATALOG_SIDECAR_BIT_PR | CATALOG_SIDECAR_BIT_LEDGER,
      );
      expect(bWith?.sidecarMask).toBe(0);

      for (const item of withoutMask.items) {
        expect('sidecarMask' in item).toBe(false);
      }
    },
  );
});
