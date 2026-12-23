/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile as realExecFile } from 'node:child_process';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  resetSessionScannerCacheForTesting,
  resolveSessionScanner,
  setSessionScannerExecFileForTesting,
  type SessionScannerExecFile,
} from '@qwen-code/qwen-code-core/services/session-scanner.js';
import {
  captureCatalogDirStateAsync,
  fingerprintsMatch,
  isSessionCatalogRelevantFilename,
  verifyCatalogDirFreshAsync,
} from './persisted-session-list-cache-fs.js';

const hasLocalScanner = resolveSessionScanner() !== undefined;
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function populateCatalogDir(dir: string, count: number): void {
  for (let i = 0; i < count; i += 1) {
    const id = `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
    fs.writeFileSync(path.join(dir, `${id}.jsonl`), `{"i":${i}}\n`);
    if (i % 3 === 0) {
      fs.writeFileSync(path.join(dir, `${id}.title.json`), '{}');
    }
    fs.writeFileSync(path.join(dir, `${id}.ledger.jsonl`), '{}\n');
    fs.writeFileSync(path.join(dir, `${id}.pr.json`), '[]');
  }
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  resetSessionScannerCacheForTesting();
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('persisted-session-list-cache-fs Rust dir-fingerprint dual track', () => {
  it.skipIf(!hasLocalScanner || process.platform === 'win32')(
    'agrees with the live exported JS relevance predicate over a generated filename matrix',
    async () => {
      const dir = makeTempDir('qwen-dirfp-predicate-matrix-');
      // Newline/CR/backslash and U+2028 are legal in unix filenames and would
      // break NDJSON framing or a naive JSON string if the emitter mishandled
      // them; the whole matrix must still round-trip through the helper.
      const stems = [
        'plain',
        'with.dots',
        '引号"',
        'sp ace',
        'UPPER',
        'new\nline',
        'back\\slash',
        'u2028\u2028sep',
      ];
      const suffixes = [
        '.jsonl',
        '.title.json',
        '.ledger.jsonl',
        '.pr.json',
        '.goal.json',
        '.artifacts.json',
        '.worktree.json',
        '.recency.json',
        '.prompt-time.json',
        '.txt',
        '.jsonl.bak',
        '',
      ];
      const written: string[] = [];
      for (const stem of stems) {
        for (const suffix of suffixes) {
          const name = `${stem}${suffix}`;
          fs.writeFileSync(path.join(dir, name), '{}');
          written.push(name);
        }
      }
      // A non-UTF-8 name cannot be created portably; the Rust-side unit test
      // covers it, and here it would force `unsupported` for the whole matrix.
      const expected = written.filter(isSessionCatalogRelevantFilename).sort();
      expect(expected.length).toBeGreaterThan(0);

      vi.stubEnv('QWEN_DIR_FINGERPRINT_MIN_FILES', '0');
      // Without this the matrix compares the JS predicate to itself whenever
      // the helper falls back — a stale vendored binary on this architecture
      // would silently turn the case into a JS-vs-JS tautology.
      const lstatSpy = vi.spyOn(fsPromises, 'lstat');
      const state = await captureCatalogDirStateAsync(
        dir,
        isSessionCatalogRelevantFilename,
        50,
      );
      expect(state.kind).toBe('fingerprinted');
      expect(lstatSpy).not.toHaveBeenCalled();
      if (state.kind !== 'fingerprinted') return;
      expect([...state.fingerprint.relevantFiles.keys()].sort()).toEqual(
        expected,
      );
    },
  );

  it.skipIf(!hasLocalScanner || process.platform === 'win32')(
    'produces 100% identical captureCatalogDirStateAsync output for Rust and JS tracks',
    async () => {
      const dir = makeTempDir('qwen-dirfp-parity-');
      populateCatalogDir(dir, 70);
      // Include a dangling symlink to confirm lstat parity.
      fs.symlinkSync(
        path.join(dir, 'nonexistent'),
        path.join(dir, 'dangling-session.jsonl'),
      );

      // Arm JS track via disable env, and prove that arm really ran JS lstat.
      const lstatSpy = vi.spyOn(fsPromises, 'lstat');
      vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SCAN', '1');
      const jsState = await captureCatalogDirStateAsync(
        dir,
        isSessionCatalogRelevantFilename,
        50,
      );
      expect(lstatSpy).toHaveBeenCalled();
      lstatSpy.mockClear();

      // Arm Rust track with threshold well below 70.
      vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SCAN', '');
      vi.stubEnv('QWEN_DIR_FINGERPRINT_MIN_FILES', '64');
      const rustState = await captureCatalogDirStateAsync(
        dir,
        isSessionCatalogRelevantFilename,
        50,
      );

      expect(lstatSpy).not.toHaveBeenCalled();
      expect(jsState.kind).toBe('fingerprinted');
      expect(rustState.kind).toBe('fingerprinted');
      if (
        jsState.kind !== 'fingerprinted' ||
        rustState.kind !== 'fingerprinted'
      ) {
        return;
      }

      expect(
        fingerprintsMatch(jsState.fingerprint, rustState.fingerprint),
      ).toBe(true);
      expect(rustState.fingerprint.dirDev).toBe(jsState.fingerprint.dirDev);
      expect(rustState.fingerprint.dirIno).toBe(jsState.fingerprint.dirIno);
      expect(
        Object.is(
          rustState.fingerprint.dirMtimeMs,
          jsState.fingerprint.dirMtimeMs,
        ),
      ).toBe(true);
      expect(
        Object.is(
          rustState.fingerprint.dirCtimeMs,
          jsState.fingerprint.dirCtimeMs,
        ),
      ).toBe(true);
      expect(rustState.fingerprint.relevantFiles.size).toBe(
        jsState.fingerprint.relevantFiles.size,
      );
    },
  );

  it.skipIf(!hasLocalScanner || process.platform === 'win32')(
    'verifies freshness via Rust without JS lstat/readdir on full-stat checks and detects every mutation kind',
    async () => {
      const root = makeTempDir('qwen-dirfp-verify-');
      const dir = path.join(root, 'chats');
      fs.mkdirSync(dir);
      populateCatalogDir(dir, 70);

      vi.stubEnv('QWEN_DIR_FINGERPRINT_MIN_FILES', '64');
      const captured = await captureCatalogDirStateAsync(
        dir,
        isSessionCatalogRelevantFilename,
        50,
      );
      expect(captured.kind).toBe('fingerprinted');
      if (captured.kind !== 'fingerprinted') return;
      const fp = captured.fingerprint;

      // 1. Unchanged directory -> fresh via Rust, zero JS readdir/lstat calls.
      const lstatSpy = vi.spyOn(fsPromises, 'lstat');
      const readdirSpy = vi.spyOn(fsPromises, 'readdir');
      const fresh = await verifyCatalogDirFreshAsync(
        dir,
        fp,
        isSessionCatalogRelevantFilename,
        true,
        50,
      );
      expect(fresh).toBe('fresh');
      expect(lstatSpy).not.toHaveBeenCalled();
      expect(readdirSpy).not.toHaveBeenCalled();

      // 2. Non-catalog sidecar addition does not change content -> fresh.
      fs.writeFileSync(path.join(dir, 'extra.artifacts.json'), '{}');
      expect(
        await verifyCatalogDirFreshAsync(
          dir,
          fp,
          isSessionCatalogRelevantFilename,
          true,
          50,
        ),
      ).toBe('fresh');

      // 3. In-place modification of a tracked .jsonl -> content_changed.
      const target = path.join(
        dir,
        '00000000-0000-4000-8000-000000000000.jsonl',
      );
      fs.appendFileSync(target, '{"more":true}\n');
      expect(
        await verifyCatalogDirFreshAsync(
          dir,
          fp,
          isSessionCatalogRelevantFilename,
          true,
          50,
        ),
      ).toBe('content_changed');

      // Recapture after modification.
      const captured2 = await captureCatalogDirStateAsync(
        dir,
        isSessionCatalogRelevantFilename,
        50,
      );
      expect(captured2.kind).toBe('fingerprinted');
      if (captured2.kind !== 'fingerprinted') return;

      // 4. Adding a new .jsonl -> content_changed.
      const addedFile = path.join(dir, 'brand-new.jsonl');
      fs.writeFileSync(addedFile, '{}\n');
      expect(
        await verifyCatalogDirFreshAsync(
          dir,
          captured2.fingerprint,
          isSessionCatalogRelevantFilename,
          true,
          50,
        ),
      ).toBe('content_changed');

      // 5. Deleting a tracked .jsonl -> content_changed (also exercises
      // forceFullStat=false when clockTickSettled is false).
      fs.unlinkSync(addedFile);
      const captured3 = await captureCatalogDirStateAsync(
        dir,
        isSessionCatalogRelevantFilename,
        50,
      );
      expect(captured3.kind).toBe('fingerprinted');
      if (captured3.kind !== 'fingerprinted') return;
      const fpUnsettled = {
        ...captured3.fingerprint,
        clockTickSettled: false,
      };
      lstatSpy.mockClear();
      readdirSpy.mockClear();
      expect(
        await verifyCatalogDirFreshAsync(
          dir,
          fpUnsettled,
          isSessionCatalogRelevantFilename,
          false,
          50,
        ),
      ).toBe('fresh');
      expect(lstatSpy).not.toHaveBeenCalled();
      expect(readdirSpy).not.toHaveBeenCalled();

      fs.unlinkSync(target);
      expect(
        await verifyCatalogDirFreshAsync(
          dir,
          captured3.fingerprint,
          isSessionCatalogRelevantFilename,
          true,
          50,
        ),
      ).toBe('content_changed');

      // 6. Replacing directory with a new inode -> dir_replaced.
      const moved = path.join(root, 'chats-old');
      fs.renameSync(dir, moved);
      fs.mkdirSync(dir);
      expect(
        await verifyCatalogDirFreshAsync(
          dir,
          captured2.fingerprint,
          isSessionCatalogRelevantFilename,
          true,
          50,
        ),
      ).toBe('dir_replaced');
    },
  );

  it('maps Rust oversized, stat_failed, and missing responses accurately in verifyCatalogDirFreshAsync', async () => {
    const dir = makeTempDir('qwen-dirfp-verify-kinds-');
    populateCatalogDir(dir, 5);
    vi.stubEnv('QWEN_DIR_FINGERPRINT_MIN_FILES', '0');

    const fakeBin = path.join(dir, 'fake-scanner');
    fs.writeFileSync(fakeBin, '#!/bin/sh\n', { mode: 0o755 });
    vi.stubEnv('QWEN_SESSION_SCAN_BIN', fakeBin);

    const dirStat = fs.statSync(dir);
    const fp = {
      dirDev: dirStat.dev,
      dirIno: dirStat.ino,
      dirMtimeMs: dirStat.mtimeMs,
      dirCtimeMs: dirStat.ctimeMs,
      clockTickSettled: false,
      relevantFiles: new Map(),
    };

    const respondWith = (payload: Record<string, unknown>) => {
      setSessionScannerExecFileForTesting(((
        _file: string,
        _args: readonly string[],
        _opts: unknown,
        cb: (err: Error | null, stdout: string, stderr: string) => void,
      ) => {
        cb(null, JSON.stringify({ version: 1, ...payload }), '');
      }) as unknown as SessionScannerExecFile);
    };

    respondWith({ kind: 'missing' });
    expect(
      await verifyCatalogDirFreshAsync(
        dir,
        fp,
        isSessionCatalogRelevantFilename,
        true,
        50,
      ),
    ).toBe('dir_replaced');

    respondWith({
      kind: 'oversized',
      dirDev: dirStat.dev,
      dirIno: dirStat.ino,
    });
    expect(
      await verifyCatalogDirFreshAsync(
        dir,
        fp,
        isSessionCatalogRelevantFilename,
        true,
        50,
      ),
    ).toBe('content_changed');

    respondWith({
      kind: 'oversized',
      dirDev: dirStat.dev,
      dirIno: dirStat.ino + 1,
    });
    expect(
      await verifyCatalogDirFreshAsync(
        dir,
        fp,
        isSessionCatalogRelevantFilename,
        true,
        50,
      ),
    ).toBe('dir_replaced');

    respondWith({
      kind: 'stat_failed',
      dirDev: dirStat.dev,
      dirIno: dirStat.ino,
    });
    expect(
      await verifyCatalogDirFreshAsync(
        dir,
        fp,
        isSessionCatalogRelevantFilename,
        true,
        50,
      ),
    ).toBe('content_changed');

    // stat_failed rechecks the *live* directory inode rather than trusting the
    // payload, so the directory itself must be swapped: the slot has to be
    // dropped (dir_replaced), not incrementally patched (content_changed).
    // The swap has to land *during* the helper call: an already-different
    // inode is caught by the entry guard, which would leave the recheck
    // unreachable and this case non-discriminating.
    const swapRoot = makeTempDir('qwen-dirfp-swap-');
    setSessionScannerExecFileForTesting(((
      _file: string,
      _args: readonly string[],
      _opts: unknown,
      cb: (err: Error | null, stdout: string, stderr: string) => void,
    ) => {
      fs.renameSync(dir, path.join(swapRoot, 'swapped-away'));
      fs.mkdirSync(dir);
      cb(
        null,
        JSON.stringify({
          version: 1,
          kind: 'stat_failed',
          dirDev: dirStat.dev,
          dirIno: dirStat.ino,
        }),
        '',
      );
    }) as unknown as SessionScannerExecFile);
    expect(fs.statSync(dir).ino).toBe(fp.dirIno);
    expect(
      await verifyCatalogDirFreshAsync(
        dir,
        fp,
        isSessionCatalogRelevantFilename,
        true,
        50,
      ),
    ).toBe('dir_replaced');
  });

  it('maps Rust missing, oversized and stat_failed payloads on the capture side too', async () => {
    const dir = makeTempDir('qwen-dirfp-capture-kinds-');
    populateCatalogDir(dir, 5);
    vi.stubEnv('QWEN_DIR_FINGERPRINT_MIN_FILES', '0');
    const fakeBin = path.join(dir, 'fake-scanner');
    fs.writeFileSync(fakeBin, '#!/bin/sh\n', { mode: 0o755 });
    vi.stubEnv('QWEN_SESSION_SCAN_BIN', fakeBin);
    const dirStat = fs.statSync(dir);
    const respondWith = (payload: Record<string, unknown>) => {
      setSessionScannerExecFileForTesting(((
        _file: string,
        _args: readonly string[],
        _opts: unknown,
        cb: (err: Error | null, stdout: string, stderr: string) => void,
      ) => {
        cb(null, JSON.stringify({ version: 1, ...payload }), '');
      }) as unknown as SessionScannerExecFile);
    };
    const capture = () =>
      captureCatalogDirStateAsync(dir, isSessionCatalogRelevantFilename, 50);

    respondWith({ kind: 'missing' });
    expect(await capture()).toEqual({ kind: 'missing' });

    respondWith({
      kind: 'oversized',
      dirDev: dirStat.dev,
      dirIno: dirStat.ino,
    });
    expect(await capture()).toEqual({
      kind: 'oversized',
      identity: { dirDev: dirStat.dev, dirIno: dirStat.ino },
    });

    respondWith({
      kind: 'stat_failed',
      dirDev: dirStat.dev,
      dirIno: dirStat.ino,
    });
    expect(await capture()).toEqual({
      kind: 'stat_failed',
      identity: { dirDev: dirStat.dev, dirIno: dirStat.ino },
    });
  });

  it.skipIf(!hasLocalScanner || process.platform === 'win32')(
    'captures an unsettled coarse tick and stops respawning the helper once a verify settles it',
    async () => {
      const dir = makeTempDir('qwen-dirfp-settle-');
      populateCatalogDir(dir, 70);
      vi.stubEnv('QWEN_DIR_FINGERPRINT_MIN_FILES', '64');

      // Capture inside the coarse tick: the fingerprint must NOT look settled.
      const captured = await captureCatalogDirStateAsync(
        dir,
        isSessionCatalogRelevantFilename,
        50,
      );
      expect(captured.kind).toBe('fingerprinted');
      if (captured.kind !== 'fingerprinted') return;
      expect(captured.fingerprint.clockTickSettled).toBe(false);
      const fp = captured.fingerprint;

      let calls = 0;
      setSessionScannerExecFileForTesting(((
        file: string,
        args: readonly string[],
        opts: unknown,
        cb: unknown,
      ) => {
        calls += 1;
        return (realExecFile as unknown as (...a: unknown[]) => unknown)(
          file,
          args,
          opts,
          cb,
        );
      }) as unknown as SessionScannerExecFile);

      // Let the coarse tick elapse so the first verify can settle the stamp.
      await new Promise((resolve) => setTimeout(resolve, 80));
      const verify = () =>
        verifyCatalogDirFreshAsync(
          dir,
          fp,
          isSessionCatalogRelevantFilename,
          false,
          50,
        );
      expect(await verify()).toBe('fresh');
      expect(fp.clockTickSettled).toBe(true);
      expect(await verify()).toBe('fresh');
      // Second verify must stay on the settled fast path: exactly one spawn.
      expect(calls).toBe(1);
    },
  );

  it('stays on JS track below threshold and for custom filename predicates', async () => {
    const dir = makeTempDir('qwen-dirfp-gate-');
    // The boundary arm below asserts the helper IS invoked, and resolution
    // happens before the injected execFile is consulted. Without a resolvable
    // binary this case would fail on any host that ships no vendored helper
    // (x64-darwin, x64-win32), so pin one instead of relying on the host.
    const fakeBin = path.join(dir, 'fake-scanner');
    fs.writeFileSync(fakeBin, '#!/bin/sh\n', { mode: 0o755 });
    vi.stubEnv('QWEN_SESSION_SCAN_BIN', fakeBin);
    // 20 sessions -> 68 entries but only 27 relevant. The threshold is pinned
    // between the two counts: the 2048 default sits above both, so leaving it
    // in place would let a gate keyed on all directory entries instead of
    // relevant names pass here too.
    populateCatalogDir(dir, 20);
    fs.writeFileSync(path.join(dir, 'custom.keep'), 'hello');
    vi.stubEnv('QWEN_DIR_FINGERPRINT_MIN_FILES', '32');

    // Must invoke the callback: a bare vi.fn() leaves the exec promise pending
    // and the boundary capture below would hang instead of falling back.
    const execSpy = vi.fn(
      (
        _file: string,
        _args: readonly string[],
        _opts: unknown,
        cb: (err: Error | null, stdout: string, stderr: string) => void,
      ) => {
        cb(new Error('helper unavailable'), '', '');
        return {};
      },
    );
    setSessionScannerExecFileForTesting(
      execSpy as unknown as SessionScannerExecFile,
    );

    // Below threshold (32 relevant-name gate): must not invoke Rust helper.
    const small = await captureCatalogDirStateAsync(
      dir,
      isSessionCatalogRelevantFilename,
      50,
    );
    expect(small.kind).toBe('fingerprinted');
    expect(execSpy).not.toHaveBeenCalled();

    // Exactly at the threshold must offload. Without this a `>` comparison
    // survives every other case: the below-threshold arm stays on JS either
    // way and the parity arm sits well above the boundary.
    const relevant =
      small.kind === 'fingerprinted' ? small.fingerprint.relevantFiles.size : 0;
    expect(relevant).toBeGreaterThan(0);
    vi.stubEnv('QWEN_DIR_FINGERPRINT_MIN_FILES', String(relevant));
    await captureCatalogDirStateAsync(
      dir,
      isSessionCatalogRelevantFilename,
      50,
    );
    expect(execSpy).toHaveBeenCalledTimes(1);
    execSpy.mockClear();

    // Above threshold (0), but custom predicate: must stay on JS track.
    vi.stubEnv('QWEN_DIR_FINGERPRINT_MIN_FILES', '0');
    const customPred = (name: string | null) =>
      name === null || name.endsWith('.keep');
    const customState = await captureCatalogDirStateAsync(dir, customPred, 50);
    expect(execSpy).not.toHaveBeenCalled();
    expect(customState.kind).toBe('fingerprinted');
    if (customState.kind === 'fingerprinted') {
      expect([...customState.fingerprint.relevantFiles.keys()]).toEqual([
        'custom.keep',
      ]);
      expect(
        await verifyCatalogDirFreshAsync(
          dir,
          customState.fingerprint,
          customPred,
          true,
          50,
        ),
      ).toBe('fresh');
      expect(execSpy).not.toHaveBeenCalled();
    }
  });

  it('falls back transparently to JS when Rust dir-fingerprint fails', async () => {
    const dir = makeTempDir('qwen-dirfp-fallback-');
    populateCatalogDir(dir, 10);
    vi.stubEnv('QWEN_DIR_FINGERPRINT_MIN_FILES', '0');

    const fakeBin = path.join(dir, 'fake-scanner');
    fs.writeFileSync(fakeBin, '#!/bin/sh\n', { mode: 0o755 });
    vi.stubEnv('QWEN_SESSION_SCAN_BIN', fakeBin);

    // An execution failure, not `unsupported`: the latter is now negative-cached
    // per directory state, so it would legitimately skip the second spawn. This
    // case must keep exercising the fallback on both capture and verify.
    const execStub = vi.fn(
      (
        _file: string,
        _args: readonly string[],
        _opts: unknown,
        cb: (err: Error | null, stdout: string, stderr: string) => void,
      ) => {
        cb(new Error('helper exited non-zero'), '', 'boom');
      },
    );
    setSessionScannerExecFileForTesting(
      execStub as unknown as SessionScannerExecFile,
    );

    const lstatSpy = vi.spyOn(fsPromises, 'lstat');
    const captured = await captureCatalogDirStateAsync(
      dir,
      isSessionCatalogRelevantFilename,
      50,
    );
    expect(execStub).toHaveBeenCalledTimes(1);
    expect(lstatSpy).toHaveBeenCalled();
    expect(captured.kind).toBe('fingerprinted');
    if (captured.kind !== 'fingerprinted') return;
    expect(captured.fingerprint.relevantFiles.size).toBe(14); // 10 jsonl + 4 title.json

    lstatSpy.mockClear();
    const verified = await verifyCatalogDirFreshAsync(
      dir,
      captured.fingerprint,
      isSessionCatalogRelevantFilename,
      true,
      50,
    );
    expect(execStub).toHaveBeenCalledTimes(2);
    expect(lstatSpy).toHaveBeenCalled();
    expect(verified).toBe('fresh');
  });
});
