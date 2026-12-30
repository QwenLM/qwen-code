/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  existsSync,
  mkdirSync,
  utimesSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import {
  copyBundleAssets,
  reviewSourceDigestForBuild,
} from '../copy_bundle_assets.js';
import { copyFiles } from '../copy_files.js';
import {
  nativeStageLockRoot,
  preparePackage,
  swapStagedNativeDir,
} from '../prepare-package.js';
import {
  NPM_BUN_OPTIONAL_DEPENDENCIES,
  NPM_OPENTUI_NATIVE_ASSETS,
  OPENTUI_COMMON_ASSETS,
} from '../opentui-package-assets.js';
import {
  NATIVE_PLATFORM_PACKAGES,
  NATIVE_PLATFORM_SPECS,
  NATIVE_VENDOR_TOOLS,
} from '../release-packages.mjs';
import { arePermissionBitsEnforced } from '../../packages/serve/src/support/test-utils/permission-bits.js';

const realReadFileSync = fs.readFileSync;
const realReaddirSync = fs.readdirSync;
const realStatSync = fs.statSync;
const realRmSync = fs.rmSync;

function reportsMissingArtifact(message, missingArtifact, pathFlavor = path) {
  const normalized = String(message).split(pathFlavor.sep).join('/');
  return (
    normalized.includes('Required package artifact not found') &&
    normalized.includes(missingArtifact)
  );
}

describe('package asset scripts', () => {
  const tempDirs = [];

  afterEach(() => {
    vi.restoreAllMocks();
    for (const tempDir of tempDirs.splice(0)) {
      rmSync(nativeStageLockRoot(tempDir), { force: true, recursive: true });
      rmSync(tempDir, { force: true, recursive: true });
    }
  });

  it('copies the manifest and service worker into the published shell', () => {
    const rootDir = createFixtureRoot();
    stubConsole();
    const files = [
      ['index.html', '<!doctype html>'],
      ['index.html.br', 'br-html'],
      ['index.html.gz', 'gz-html'],
      ['assets/index-abc.js', 'export {};'],
      ['manifest.webmanifest', '{"name":"Qwen Code"}'],
      ['manifest.webmanifest.gz', 'gz-manifest'],
      ['sw.js', 'self.addEventListener("fetch", () => {});'],
      ['sw.js.br', 'br-sw'],
      ['sw.js.gz', 'gz-sw'],
    ];
    for (const [file, content] of files) {
      writeFile(rootDir, `packages/web-shell/dist/${file}`, content);
    }
    copyBundleAssets({ root: rootDir });
    for (const [file] of files) {
      expect(
        readFileSync(path.join(rootDir, 'dist/web-shell', file), 'utf8'),
      ).toBe(
        readFileSync(
          path.join(rootDir, 'packages/web-shell/dist', file),
          'utf8',
        ),
      );
    }
    expect(
      existsSync(path.join(rootDir, 'dist/web-shell/manifest.webmanifest.br')),
    ).toBe(false);
  });

  it('warns and skips a missing service worker from a stale shell build', () => {
    const rootDir = createFixtureRoot();
    stubConsole();
    writeFile(rootDir, 'packages/web-shell/dist/index.html', '<!doctype html>');
    writeFile(
      rootDir,
      'packages/web-shell/dist/assets/index-abc.js',
      'export {};',
    );
    writeFile(
      rootDir,
      'packages/web-shell/dist/manifest.webmanifest',
      '{"name":"Qwen Code"}',
    );
    writeFile(rootDir, 'packages/web-shell/dist/sw.js.br', 'orphan-br');

    expect(() => copyBundleAssets({ root: rootDir })).not.toThrow();

    expect(
      readFileSync(
        path.join(rootDir, 'dist/web-shell/manifest.webmanifest'),
        'utf8',
      ),
    ).toBe('{"name":"Qwen Code"}');
    expect(existsSync(path.join(rootDir, 'dist/web-shell/sw.js'))).toBe(false);
    expect(existsSync(path.join(rootDir, 'dist/web-shell/sw.js.br'))).toBe(
      false,
    );
    expect(
      console.warn.mock.calls
        .map(([message]) => String(message))
        .some(
          (message) =>
            message.includes('PWA asset not found') &&
            message.includes(
              path.join(rootDir, 'packages/web-shell/dist/sw.js'),
            ),
        ),
    ).toBe(true);
  });

  it('emits an executable dist/cli.js — shebang plus the exec bit, once', () => {
    // shellContextEnv blanks a QWEN_CODE_CLI a POSIX shell cannot exec (no
    // shebang, or no exec bit), and `"${QWEN_CODE_CLI:-qwen}"` then silently
    // runs whatever `qwen` the PATH resolves — a different install for every
    // review subcommand of a session launched off the bundle (measured on
    // three live runs). Deleting the block, dropping the chmod, or dropping
    // the already-has-a-shebang guard must not stay green.
    const rootDir = createFixtureRoot();
    writeFile(rootDir, 'dist/cli.js', 'console.log("bundle");\n');
    const cliEntry = path.join(rootDir, 'dist', 'cli.js');
    // A build time in the past, so the rewrite's own clock cannot coincide
    // with it: the digest stamp reads this mtime as "when the bundle was
    // built", and a rewrite that bumps it certifies a bundle as newer than
    // review sources edited before it — the staleness warning then never
    // fires and a review silently measures the old behaviour.
    const builtAt = new Date(Date.now() - 60_000);
    utimesSync(cliEntry, builtAt, builtAt);
    // Read back what the filesystem actually recorded. Comparing against the
    // `Date` handed to `utimesSync` would re-pin libuv's double-seconds →
    // `timespec` truncation (about half of all millisecond values land 1 ns
    // low), which is not the invariant under test — only whether the rewrite
    // moves the time the filesystem holds.
    const builtMs = fs.statSync(cliEntry).mtimeMs;
    stubConsole();

    copyBundleAssets({ root: rootDir });

    const once = readFileSync(cliEntry, 'utf8');
    expect(once.startsWith('#!/usr/bin/env node\n')).toBe(true);
    expect(once).toContain('console.log("bundle");');
    expect(fs.statSync(cliEntry).mtimeMs).toBe(builtMs);
    if (process.platform !== 'win32') {
      // Windows has no POSIX exec bit for chmod to set; the shebang half
      // still holds there.
      expect(fs.statSync(cliEntry).mode & 0o777).toBe(0o755);
    }

    // Re-running the bundle step must not stack a second shebang — and must
    // still set the exec bit on a file that already carries one (an entry
    // arriving with a shebang but mode 0644 is exactly the shape that blanks
    // QWEN_CODE_CLI; demoting the chmod inside the shebang guard must fail).
    if (process.platform !== 'win32') {
      fs.chmodSync(cliEntry, 0o644);
    }
    copyBundleAssets({ root: rootDir });
    expect(readFileSync(cliEntry, 'utf8')).toBe(once);
    if (process.platform !== 'win32') {
      expect(fs.statSync(cliEntry).mode & 0o777).toBe(0o755);
    }
  });

  it('stamps the review source digest into dist', () => {
    // Nothing gated this call site: removing it left the whole scripts suite
    // green while `npm run bundle` silently stopped writing the stamp — and a
    // missing stamp is `unmeasured`, so the staleness warning would never fire
    // again with nothing in CI to notice.
    const rootDir = createFixtureRoot();
    writeFile(
      rootDir,
      'packages/cli/src/commands/review/drive.ts',
      'export const drive = 1;\n',
    );
    writeFile(rootDir, 'packages/cli/src/commands/review.ts', 'registers\n');
    // The stamp attests to a bundle, so there has to be one, and it has to be
    // at least as new as the sources it claims to describe.
    writeFile(rootDir, 'dist/cli.js', 'the bundle\n');
    // Force the boundary itself: the refusal is the strict
    // `newestSource > builtAt`, so EQUAL mtimes must still stamp. Without a
    // forced equality, whether a `>=` mutant fails depends on the runner's
    // clock granularity — the non-determinism this removes.
    const builtAt = new Date();
    for (const rel of [
      'packages/cli/src/commands/review/drive.ts',
      'packages/cli/src/commands/review.ts',
      'dist/cli.js',
    ]) {
      utimesSync(path.join(rootDir, rel), builtAt, builtAt);
    }
    stubConsole();

    copyBundleAssets({ root: rootDir });

    const stamped = readFileSync(
      path.join(rootDir, 'dist', 'review-sources.sha256'),
      'utf8',
    );
    expect(stamped).toBe(reviewSourceDigestForBuild(rootDir).digest);
    expect(stamped).toMatch(/^[0-9a-f]{64}$/);
  });

  it('refuses to stamp a bundle older than the sources it would describe', () => {
    // The copier runs after esbuild, so a source edited in between — or this
    // script run on its own — would certify a `cli.js` built from something
    // else. That is the one direction where a silent check is affirmatively
    // wrong rather than uninformative.
    const rootDir = createFixtureRoot();
    writeFile(rootDir, 'dist/cli.js', 'the bundle\n');
    writeFile(
      rootDir,
      'packages/cli/src/commands/review/drive.ts',
      'export const drive = 1;\n',
    );
    const later = new Date(Date.now() + 3_600_000);
    utimesSync(
      path.join(rootDir, 'packages/cli/src/commands/review/drive.ts'),
      later,
      later,
    );
    stubConsole();

    copyBundleAssets({ root: rootDir });

    expect(
      existsSync(path.join(rootDir, 'dist', 'review-sources.sha256')),
    ).toBe(false);
    // `refuse()` warns because the runtime notice sends its reader back to
    // this build's output; deleting the warn kept this whole suite green.
    expect(console.warn).toHaveBeenCalledWith(
      expect.stringContaining('newer than'),
    );
  });

  it('removes an older stamp when it refuses to write a new one', () => {
    // Leaving a previous attestation beside a newer bundle is a weaker form of
    // the certifying the refusal exists to avoid.
    const rootDir = createFixtureRoot();
    writeFile(rootDir, 'dist/cli.js', 'the bundle\n');
    writeFile(rootDir, 'dist/review-sources.sha256', 'a'.repeat(64));
    writeFile(
      rootDir,
      'packages/cli/src/commands/review/drive.ts',
      'export const drive = 1;\n',
    );
    const later = new Date(Date.now() + 3_600_000);
    utimesSync(
      path.join(rootDir, 'packages/cli/src/commands/review/drive.ts'),
      later,
      later,
    );
    stubConsole();

    copyBundleAssets({ root: rootDir });

    expect(
      existsSync(path.join(rootDir, 'dist', 'review-sources.sha256')),
    ).toBe(false);
  });

  it('keeps refusing by name when the old stamp cannot be removed', () => {
    // `force` swallows only ENOENT; a permission or lock error on the old
    // stamp (an antivirus holding a just-written file, a stamp owned by
    // another user on a shared volume) must not turn the named refusal into
    // an unhandled crash after every asset is already in place. Leaving the
    // unremovable stamp is the lesser outcome: at worst a later "stale"
    // notice whose rebuild advice is still correct.
    const rootDir = createFixtureRoot();
    writeFile(rootDir, 'dist/cli.js', 'the bundle\n');
    writeFile(rootDir, 'dist/review-sources.sha256', 'a'.repeat(64));
    writeFile(
      rootDir,
      'packages/cli/src/commands/review/drive.ts',
      'export const drive = 1;\n',
    );
    const later = new Date(Date.now() + 3_600_000);
    utimesSync(
      path.join(rootDir, 'packages/cli/src/commands/review/drive.ts'),
      later,
      later,
    );
    stubConsole();
    const stampPath = path.join(rootDir, 'dist', 'review-sources.sha256');
    vi.spyOn(fs, 'rmSync').mockImplementation((target, ...rest) => {
      if (String(target) === stampPath) {
        throw Object.assign(new Error('EACCES: permission denied'), {
          code: 'EACCES',
        });
      }
      return realRmSync(target, ...rest);
    });

    expect(() => copyBundleAssets({ root: rootDir })).not.toThrow();
    expect(existsSync(stampPath)).toBe(true);
    expect(console.warn).toHaveBeenCalledWith(
      expect.stringContaining('Could not remove the stale source digest'),
    );
    expect(console.warn).toHaveBeenCalledWith(
      expect.stringContaining('newer than'),
    );
  });

  it('does not stamp a tree with no review sources', () => {
    // The zero-files branch of the digest: with nothing to hash there is no
    // digest to attest. The stamping cases pin the other side of the guard —
    // that a tree WITH sources is stamped — and this pins the side that
    // fires, so a guard that never fired would certify the empty-set digest
    // of a bundle nothing digested was built from.
    const rootDir = createFixtureRoot();
    writeFile(rootDir, 'dist/cli.js', 'the bundle\n');
    // Every refusal removes an existing stamp first; pre-seed one to pin that.
    writeFile(rootDir, 'dist/review-sources.sha256', 'a'.repeat(64));
    stubConsole();

    copyBundleAssets({ root: rootDir });

    expect(reviewSourceDigestForBuild(rootDir).digest).toBeUndefined();
    expect(
      existsSync(path.join(rootDir, 'dist', 'review-sources.sha256')),
    ).toBe(false);
  });

  it('refuses by the newest source, not the last one walked', () => {
    // `newest` must track the largest mtimeMs. The newest file sits in the
    // MIDDLE of the sort order, where both a keep-first and a keep-last
    // comparison miss it; either would see only an older file and certify a
    // bundle the newest source may not describe.
    const rootDir = createFixtureRoot();
    writeFile(rootDir, 'dist/cli.js', 'the bundle\n');
    for (const name of ['a-older.ts', 'm-newest.ts', 'z-older.ts']) {
      writeFile(
        rootDir,
        `packages/cli/src/commands/review/${name}`,
        `export const ${name[0]} = 1;\n`,
      );
    }
    const earlier = new Date(Date.now() - 3_600_000);
    for (const name of ['a-older.ts', 'z-older.ts']) {
      utimesSync(
        path.join(rootDir, 'packages/cli/src/commands/review', name),
        earlier,
        earlier,
      );
    }
    const later = new Date(Date.now() + 3_600_000);
    utimesSync(
      path.join(rootDir, 'packages/cli/src/commands/review/m-newest.ts'),
      later,
      later,
    );
    // The field directly, not only its consequence: keep-first and keep-last
    // mutants stamp by an older file here — the no-stamp assertion below is
    // what catches them. The complementary class tracks the right mtime but
    // attributes it to the wrong path: it still refuses, by the wrong file,
    // and only this field assertion catches it.
    expect(reviewSourceDigestForBuild(rootDir).newest?.file).toBe(
      path.join(rootDir, 'packages/cli/src/commands/review/m-newest.ts'),
    );
    stubConsole();

    copyBundleAssets({ root: rootDir });

    expect(
      existsSync(path.join(rootDir, 'dist', 'review-sources.sha256')),
    ).toBe(false);
  });

  it('does not fail the bundle when the review sources cannot be read', () => {
    // The stamp is the copier's last step, so throwing here would fail a build
    // whose every asset is already in place. A missing stamp is `unmeasured`,
    // which the runtime check already accepts.
    const rootDir = createFixtureRoot();
    writeFile(
      rootDir,
      'packages/cli/src/commands/review/drive.ts',
      'export const drive = 1;\n',
    );
    // The bundle LAST, so the sources are strictly older: the stamp's absence
    // is then attributable only to the error refusal, where a bundle written
    // first lets the mtime gate mask a skip-and-continue mutant.
    writeFile(rootDir, 'dist/cli.js', 'the bundle\n');
    // Every refusal removes an existing stamp first; pre-seed one to pin that.
    writeFile(rootDir, 'dist/review-sources.sha256', 'a'.repeat(64));
    stubConsole();
    // The file vanishes between the walk that listed it and the read that
    // hashes it — a concurrent checkout, mid-build.
    vi.spyOn(fs, 'readFileSync').mockImplementation((target, ...rest) => {
      if (String(target).endsWith('drive.ts')) {
        throw Object.assign(new Error('ENOENT: vanished mid-build'), {
          code: 'ENOENT',
        });
      }
      return realReadFileSync(target, ...rest);
    });

    expect(() => copyBundleAssets({ root: rootDir })).not.toThrow();
    expect(
      existsSync(path.join(rootDir, 'dist', 'review-sources.sha256')),
    ).toBe(false);
  });

  it('does not fail the bundle when a source directory cannot be listed', () => {
    // The directory-level twin of the case above: the walk throws instead of
    // silently hashing the survivors, and the refusal must stay a refusal —
    // never a failed bundle with every asset already in place.
    const rootDir = createFixtureRoot();
    writeFile(
      rootDir,
      'packages/cli/src/commands/review/drive.ts',
      'export const drive = 1;\n',
    );
    writeFile(
      rootDir,
      'packages/cli/src/commands/review/lib/ledger.ts',
      'export const ledger = 1;\n',
    );
    // The bundle LAST, so the stamp's absence is attributable only to the
    // error refusal, not the mtime gate (see the unreadable-file twin).
    writeFile(rootDir, 'dist/cli.js', 'the bundle\n');
    // Every refusal removes an existing stamp first; pre-seed one to pin that.
    writeFile(rootDir, 'dist/review-sources.sha256', 'a'.repeat(64));
    stubConsole();
    const libDir = path.join(rootDir, 'packages/cli/src/commands/review/lib');
    vi.spyOn(fs, 'readdirSync').mockImplementation((target, ...rest) => {
      if (String(target) === libDir) {
        throw Object.assign(new Error('EACCES: permission denied'), {
          code: 'EACCES',
        });
      }
      return realReaddirSync(target, ...rest);
    });

    expect(() => copyBundleAssets({ root: rootDir })).not.toThrow();
    expect(
      existsSync(path.join(rootDir, 'dist', 'review-sources.sha256')),
    ).toBe(false);
  });

  it('does not fail the bundle when a directory vanishes mid-walk', () => {
    // The parent walk listed this as a directory a moment ago; now both the
    // listing and the stat fail. Skipping it would stamp a digest over the
    // survivors, and every review after the tree settles would report stale
    // against a byte-correct bundle — so the walk refuses instead, and the
    // refusal must stay never-fatal.
    const rootDir = createFixtureRoot();
    writeFile(
      rootDir,
      'packages/cli/src/commands/review/drive.ts',
      'export const drive = 1;\n',
    );
    writeFile(
      rootDir,
      'packages/cli/src/commands/review/lib/ledger.ts',
      'export const ledger = 1;\n',
    );
    // The bundle LAST so the mtime gate cannot mask a skip-and-continue
    // mutant digesting the survivors.
    writeFile(rootDir, 'dist/cli.js', 'the bundle\n');
    // Every refusal removes an existing stamp first; pre-seed one to pin that.
    writeFile(rootDir, 'dist/review-sources.sha256', 'a'.repeat(64));
    stubConsole();
    const libDir = path.join(rootDir, 'packages/cli/src/commands/review/lib');
    const vanished = Object.assign(new Error('ENOENT: vanished mid-build'), {
      code: 'ENOENT',
    });
    vi.spyOn(fs, 'readdirSync').mockImplementation((target, ...rest) => {
      if (String(target) === libDir) throw vanished;
      return realReaddirSync(target, ...rest);
    });
    vi.spyOn(fs, 'statSync').mockImplementation((target, ...rest) => {
      if (String(target) === libDir) throw vanished;
      return realStatSync(target, ...rest);
    });

    expect(() => copyBundleAssets({ root: rootDir })).not.toThrow();
    expect(
      existsSync(path.join(rootDir, 'dist', 'review-sources.sha256')),
    ).toBe(false);
  });

  it('does not fail the bundle when a digest root cannot be measured', () => {
    // Root-level twin of the unlistable-directory case, for the failure the
    // `listed` flag cannot cover: both the listing and the stat fail with a
    // non-ENOENT error (an ancestor transiently without search permission).
    // Skipping the root would stamp a digest over the surviving roots — the
    // runtime twin (`sourceFilesUnder`) marks the same case incomplete, so a
    // skip here is a parity gap that would accuse a byte-for-byte correct
    // bundle once the tree becomes readable again. `review.ts` is the
    // survivor OUTSIDE the failing root: without it a skip mutant finds one
    // file fewer and the partial digest is harder to tell from a refusal.
    const rootDir = createFixtureRoot();
    writeFile(
      rootDir,
      'packages/cli/src/commands/review/drive.ts',
      'export const drive = 1;\n',
    );
    writeFile(rootDir, 'packages/cli/src/commands/review.ts', 'registers\n');
    writeFile(rootDir, 'dist/cli.js', 'the bundle\n');
    // Every refusal removes an existing stamp first; pre-seed one to pin that.
    writeFile(rootDir, 'dist/review-sources.sha256', 'a'.repeat(64));
    stubConsole();
    const reviewDir = path.join(rootDir, 'packages/cli/src/commands/review');
    const denied = Object.assign(new Error('EACCES: permission denied'), {
      code: 'EACCES',
    });
    vi.spyOn(fs, 'readdirSync').mockImplementation((target, ...rest) => {
      if (String(target) === reviewDir) throw denied;
      return realReaddirSync(target, ...rest);
    });
    vi.spyOn(fs, 'statSync').mockImplementation((target, ...rest) => {
      if (String(target) === reviewDir) throw denied;
      return realStatSync(target, ...rest);
    });

    expect(() => copyBundleAssets({ root: rootDir })).not.toThrow();
    expect(
      existsSync(path.join(rootDir, 'dist', 'review-sources.sha256')),
    ).toBe(false);
  });

  it('does not stamp when there is no bundle to attest', () => {
    // The stamp attests to a bundle; without `dist/cli.js` there is nothing
    // to attest. An orphan digest beside a later-built bundle would report
    // stale against sources that bundle may describe perfectly, instead of
    // the honest 'could not check'.
    const rootDir = createFixtureRoot();
    writeFile(
      rootDir,
      'packages/cli/src/commands/review/drive.ts',
      'export const drive = 1;\n',
    );
    // Every refusal removes an existing stamp first; pre-seed one to pin that.
    writeFile(rootDir, 'dist/review-sources.sha256', 'a'.repeat(64));
    stubConsole();

    expect(() => copyBundleAssets({ root: rootDir })).not.toThrow();
    expect(
      existsSync(path.join(rootDir, 'dist', 'review-sources.sha256')),
    ).toBe(false);
  });

  it('does not fail the bundle when the stamp cannot be written', () => {
    // The final write sits under the same never-fatal contract as the digest
    // walk: a stray directory occupying the stamp path makes writeFileSync
    // throw EISDIR after every asset is already in place.
    const rootDir = createFixtureRoot();
    writeFile(
      rootDir,
      'packages/cli/src/commands/review/drive.ts',
      'export const drive = 1;\n',
    );
    writeFile(rootDir, 'dist/cli.js', 'the bundle\n');
    mkdirSync(path.join(rootDir, 'dist', 'review-sources.sha256'), {
      recursive: true,
    });
    stubConsole();

    expect(() => copyBundleAssets({ root: rootDir })).not.toThrow();
    expect(
      existsSync(path.join(rootDir, 'dist', 'review-sources.sha256')),
    ).toBe(false);
  });

  // chmod is the only lever this case has: on Windows it is a no-op, and
  // root with its DAC capabilities reads through it, so the branch under
  // test is unreachable there. The case skips rather than running into the
  // other branch — a readable tree, stamped as usual — and failing red
  // against the no-stamp assertion.
  it.skipIf(!arePermissionBitsEnforced())(
    'refuses when a digest root exists but cannot be listed',
    () => {
      // The root-level arm of the unlistable-directory refusal: with the
      // ROOT itself unreadable, skipping it would stamp a partial digest as
      // the truth, and every review after the tree becomes readable would
      // report stale against a bundle the full sources do not describe.
      // `review.ts` is the survivor OUTSIDE the unreadable root: without it
      // a skip-and-continue mutant finds zero files, refuses for the
      // no-sources reason, and passes this test anyway.
      const rootDir = createFixtureRoot();
      writeFile(
        rootDir,
        'packages/cli/src/commands/review/drive.ts',
        'export const drive = 1;\n',
      );
      writeFile(rootDir, 'packages/cli/src/commands/review.ts', 'registers\n');
      writeFile(rootDir, 'dist/cli.js', 'the bundle\n');
      // Every refusal removes an existing stamp first; pre-seed one to pin that.
      writeFile(rootDir, 'dist/review-sources.sha256', 'a'.repeat(64));
      const reviewDir = path.join(rootDir, 'packages/cli/src/commands/review');
      stubConsole();
      fs.chmodSync(reviewDir, 0o000);
      try {
        expect(() => copyBundleAssets({ root: rootDir })).not.toThrow();
        expect(
          existsSync(path.join(rootDir, 'dist', 'review-sources.sha256')),
        ).toBe(false);
      } finally {
        fs.chmodSync(reviewDir, 0o755);
      }
    },
  );

  it('copies extension examples into the bundled runtime dist', () => {
    const rootDir = createFixtureRoot();
    writeFile(
      rootDir,
      'packages/cli/src/commands/extensions/examples/mcp-server/keep.test.js',
      'console.log("example test fixture");\n',
    );
    stubConsole();

    copyBundleAssets({ root: rootDir });

    expect(readdirSync(path.join(rootDir, 'dist', 'examples')).sort()).toEqual([
      'agent',
      'commands',
      'context',
      'mcp-server',
      'skills',
    ]);
    expect(
      existsSync(
        path.join(rootDir, 'dist', 'examples', 'mcp-server', 'package.json'),
      ),
    ).toBe(true);
    expect(
      existsSync(
        path.join(rootDir, 'dist', 'examples', 'mcp-server', 'keep.test.js'),
      ),
    ).toBe(true);
  });

  it('retains Web Shell .br companions when preparing the npm package', () => {
    const rootDir = createFixtureRoot();
    createBundleArtifacts(rootDir);
    for (const file of [
      'dist/web-shell/index.html.br',
      'dist/web-shell/sw.js.br',
      'dist/web-shell/assets/index-abc12345.js.br',
    ]) {
      writeFile(rootDir, file, 'br-companion');
    }
    stubConsole();

    preparePackage({ rootDir, requireNativeAudioCapture: false });

    for (const file of [
      'dist/web-shell/index.html.br',
      'dist/web-shell/sw.js.br',
      'dist/web-shell/assets/index-abc12345.js.br',
    ]) {
      expect(existsSync(path.join(rootDir, file))).toBe(true);
    }
  });

  it('keeps existing runner assets when the selected source tree has no runner', () => {
    const rootDir = createFixtureRoot();
    const cliDir = path.join(rootDir, 'packages', 'cli');
    const asset = 'dist/ephemeral-runner/fleet.mjs';
    const source = path.join(rootDir, 'scripts/ci/ephemeral-runner');
    for (const root of [cliDir, rootDir]) writeFile(root, asset, '// retained');
    stubConsole();
    copyFiles({ root: cliDir });
    copyBundleAssets({ root: rootDir });
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining(source));
    for (const root of [cliDir, rootDir]) {
      expect(readFileSync(path.join(root, asset), 'utf8')).toBe('// retained');
      expect(readdirSync(path.dirname(path.join(root, asset)))).toEqual([
        'fleet.mjs',
      ]);
    }
  });

  it('ships only the unchanged runner modules in both CLI layouts', () => {
    const rootDir = createFixtureRoot();
    const cliDir = path.join(rootDir, 'packages', 'cli');
    const fixtureRunnerDir = path.join(rootDir, 'scripts/ci/ephemeral-runner');
    writeFile(fixtureRunnerDir, 'manager.test.mjs', '// test fixture');
    writeFile(fixtureRunnerDir, 'config.example.json', '{}');
    for (const file of ['fleet.mjs', 'manager.mjs']) {
      writeFile(rootDir, `scripts/ci/ephemeral-runner/${file}`, `// ${file}\n`);
    }
    for (const root of [cliDir, rootDir]) {
      writeFile(root, 'dist/ephemeral-runner/stale.mjs', '// previous build');
    }
    stubConsole();
    copyFiles({ root: cliDir });
    copyBundleAssets({ root: rootDir });
    for (const root of [cliDir, rootDir]) {
      const dir = path.join(root, 'dist', 'ephemeral-runner');
      const files = readdirSync(dir).sort();
      expect(files).toEqual(['fleet.mjs', 'manager.mjs']);
      for (const file of files) {
        const original = readFileSync(path.join(fixtureRunnerDir, file));
        expect(readFileSync(path.join(dir, file))).toEqual(original);
      }
    }
  });

  it('does not publish the OSS-hosted HTML export renderer', () => {
    const rootDir = createFixtureRoot();
    createBundleArtifacts(rootDir);
    writeFile(
      rootDir,
      'packages/web-templates/src/export-html/dist/export-transcript-document.js',
      'window.QwenExportRenderer = true;',
    );
    writeFile(
      rootDir,
      'packages/web-templates/src/export-html/dist/export-transcript-document.css',
      'body{color:red}',
    );
    stubConsole();

    copyBundleAssets({ root: rootDir });
    createOpenTuiArtifacts(rootDir);
    preparePackage({ rootDir, requireNativeAudioCapture: false });

    expect(
      existsSync(path.join(rootDir, 'dist', 'export-transcript-document.js')),
    ).toBe(false);
    expect(
      existsSync(path.join(rootDir, 'dist', 'export-transcript-document.css')),
    ).toBe(false);
    const distPackageJson = JSON.parse(
      readFileSync(path.join(rootDir, 'dist', 'package.json'), 'utf8'),
    );
    expect(distPackageJson.files).not.toContain(
      'export-transcript-document.js',
    );
    expect(distPackageJson.files).not.toContain(
      'export-transcript-document.css',
    );
    expect(distPackageJson.files).toContain('execution-worker.js');
    expect(distPackageJson.files).toContain(
      'managed-workspace-github-identity.mjs',
    );
    expect(distPackageJson.files).toContain('mem0');
    expect(distPackageJson.files).toContain('worker-gateway');
    expect(distPackageJson.files).toContain('ephemeral-runner/fleet.mjs');
    expect(distPackageJson.files).toContain('ephemeral-runner/manager.mjs');
    expect(distPackageJson.files).toContain('generated-ui');
  });

  it.each([
    'execution-worker.js',
    'managed-workspace-github-identity.mjs',
    'mem0/main.js',
    'mem0/write-confirmation.js',
    'worker-gateway/cli.js',
    'ephemeral-runner/fleet.mjs',
    'ephemeral-runner/manager.mjs',
    'generated-ui/main.js',
    'generated-ui/app.html',
    'generated-ui/skills/generated-ui/SKILL.md',
    'generated-ui/THIRD_PARTY_NOTICES.txt',
    'sandboxBwrapRelay.js',
    'sandboxLandlockRelay.js',
    'sandboxFileWorker.js',
  ])('fails packaging when the published %s is missing', (missingArtifact) => {
    const rootDir = createFixtureRoot();
    createBundleArtifacts(rootDir);
    rmSync(path.join(rootDir, 'dist', missingArtifact));
    stubConsole();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    // verifyBundleArtifacts reports with console.error + process.exit(1), not a
    // throw, so the exit has to become one to keep the rest of the suite alive.
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => {
      throw new Error('process.exit(1)');
    });

    expect(() =>
      preparePackage({ rootDir, requireNativeAudioCapture: false }),
    ).toThrow('process.exit(1)');
    expect(exit).toHaveBeenCalledWith(1);
    // verifyBundleArtifacts builds `requiredPath` with path.join, so on Windows
    // the reported message carries `\`. The two multi-segment entries above
    // (`mem0/main.js`, `mem0/write-confirmation.js`) are spelled with `/`, so
    // normalise the separator before matching; otherwise they pass on POSIX and
    // go red in the test_windows lane (which runs test:scripts).
    expect(
      console.error.mock.calls.some(([message]) =>
        reportsMissingArtifact(message, missingArtifact),
      ),
    ).toBe(true);
  });

  it.each([
    'mem0/main.js',
    'mem0/write-confirmation.js',
    'worker-gateway/cli.js',
  ])(
    'recognizes a Windows missing-artifact error for %s',
    (missingArtifact) => {
      const message =
        'Error: Required package artifact not found: ' +
        path.win32.join('D:\\publish\\dist', ...missingArtifact.split('/'));
      expect(reportsMissingArtifact(message, missingArtifact, path.win32)).toBe(
        true,
      );
    },
  );

  it.each(['manifest.webmanifest', 'sw.js'])(
    'rejects a published shell missing %s',
    (file) => {
      const rootDir = createFixtureRoot();
      createBundleArtifacts(rootDir);
      rmSync(path.join(rootDir, 'dist', 'web-shell', file));
      stubConsole();
      vi.spyOn(console, 'error').mockImplementation(() => {});
      // verifyBundleArtifacts reports with console.error + process.exit(1), not a
      // throw, so the exit has to become one to keep the rest of the suite alive.
      const exit = vi.spyOn(process, 'exit').mockImplementation(() => {
        throw new Error('process.exit(1)');
      });

      expect(() =>
        preparePackage({ rootDir, requireNativeAudioCapture: false }),
      ).toThrow('process.exit(1)');
      expect(exit).toHaveBeenCalledWith(1);
      expect(
        console.error.mock.calls
          .map(([message]) => String(message))
          .some(
            (message) =>
              message.includes('Required package artifact not found') &&
              message.includes(file),
          ),
      ).toBe(true);
    },
  );

  it("copies the sandbox profiles beside serve's compiled modules", () => {
    const rootDir = createFixtureRoot();
    const serveDir = path.join(rootDir, 'packages', 'serve');
    const profile = 'sandbox-macos-permissive-open.sb';
    writeFile(rootDir, `packages/serve/src/${profile}`, profile);
    writeFile(rootDir, 'packages/serve/src/support/i18n/locales/en.js', 'en');
    stubConsole();
    copyFiles({ root: serveDir });
    expect(readFileSync(path.join(serveDir, 'dist', profile), 'utf8')).toBe(
      profile,
    );
    expect(existsSync(path.join(serveDir, 'dist', 'src'))).toBe(false);
  });

  it('copies bundled skill references to both CLI and core distributions', () => {
    const rootDir = createFixtureRoot();
    const coreDir = path.join(rootDir, 'packages', 'core');
    const resources = [
      'SKILL.md',
      'references/macos.md',
      'references/windows-linux.md',
    ];
    for (const resource of resources) {
      writeFile(
        rootDir,
        `packages/core/src/skills/bundled/fixture-skill/${resource}`,
        resource,
      );
    }
    stubConsole();
    copyBundleAssets({ root: rootDir });
    copyFiles({ root: coreDir });
    for (const resource of resources) {
      expect(
        readFileSync(
          path.join(rootDir, 'dist/bundled/fixture-skill', resource),
          'utf8',
        ),
      ).toBe(resource);
      expect(
        readFileSync(
          path.join(coreDir, 'dist/src/skills/bundled/fixture-skill', resource),
          'utf8',
        ),
      ).toBe(resource);
    }
  });

  it('copies bundled skill scripts and references into the runtime dist', () => {
    const rootDir = createFixtureRoot();
    writeFile(
      rootDir,
      'packages/core/src/skills/bundled/dataviz/SKILL.md',
      '---\nname: dataviz\ndescription: Chart guidance\n---\nBody\n',
    );
    writeFile(
      rootDir,
      'packages/core/src/skills/bundled/dataviz/scripts/validate_palette.js',
      'console.log("ok");\n',
    );
    writeFile(
      rootDir,
      'packages/core/src/skills/bundled/dataviz/scripts/validate_palette.test.js',
      'import { it } from "vitest";\n',
    );
    writeFile(
      rootDir,
      'packages/core/src/skills/bundled/dataviz/scripts/validate_palette.test.d.ts',
      'export {};\n',
    );
    writeFile(
      rootDir,
      'packages/core/src/skills/bundled/dataviz/scripts/validate_palette.test.js.map',
      '{}\n',
    );
    writeFile(
      rootDir,
      'packages/core/src/skills/bundled/dataviz/scripts/chart.spec.tsx',
      'export {};\n',
    );
    writeFile(
      rootDir,
      'packages/core/src/skills/bundled/dataviz/scripts/font-test-regular.woff2',
      'font\n',
    );
    writeFile(
      rootDir,
      'packages/core/src/skills/bundled/dataviz/references/palette.md',
      '# Palette\n',
    );
    writeFile(
      rootDir,
      'packages/core/src/skills/bundled/dataviz/DESIGN.md',
      '# Design notes\n',
    );
    writeFile(rootDir, 'dist/bundled/dataviz/scripts/stale.test.js', 'stale\n');
    writeFile(
      rootDir,
      'packages/core/src/skills/bundled/dataviz/.DS_Store',
      'finder droppings\n',
    );
    stubConsole();

    copyBundleAssets({ root: rootDir });

    expect(
      existsSync(
        path.join(
          rootDir,
          'dist',
          'bundled',
          'dataviz',
          'scripts',
          'validate_palette.js',
        ),
      ),
    ).toBe(true);
    expect(
      existsSync(
        path.join(
          rootDir,
          'dist',
          'bundled',
          'dataviz',
          'scripts',
          'validate_palette.test.js',
        ),
      ),
    ).toBe(false);
    expect(
      existsSync(
        path.join(
          rootDir,
          'dist',
          'bundled',
          'dataviz',
          'scripts',
          'validate_palette.test.d.ts',
        ),
      ),
    ).toBe(false);
    expect(
      existsSync(
        path.join(
          rootDir,
          'dist',
          'bundled',
          'dataviz',
          'scripts',
          'validate_palette.test.js.map',
        ),
      ),
    ).toBe(false);
    expect(
      existsSync(
        path.join(
          rootDir,
          'dist',
          'bundled',
          'dataviz',
          'scripts',
          'chart.spec.tsx',
        ),
      ),
    ).toBe(false);
    expect(
      existsSync(
        path.join(
          rootDir,
          'dist',
          'bundled',
          'dataviz',
          'scripts',
          'stale.test.js',
        ),
      ),
    ).toBe(false);
    expect(
      existsSync(
        path.join(
          rootDir,
          'dist',
          'bundled',
          'dataviz',
          'scripts',
          'font-test-regular.woff2',
        ),
      ),
    ).toBe(true);
    expect(
      existsSync(
        path.join(
          rootDir,
          'dist',
          'bundled',
          'dataviz',
          'references',
          'palette.md',
        ),
      ),
    ).toBe(true);
    expect(
      existsSync(path.join(rootDir, 'dist', 'bundled', 'dataviz', 'DESIGN.md')),
    ).toBe(false);
    // The copier's `.DS_Store` skip, pinned by the copier's own output: the
    // boundary test in review-source-digest models the skip, so only this
    // execution catches a copier that lost it.
    expect(
      existsSync(path.join(rootDir, 'dist', 'bundled', 'dataviz', '.DS_Store')),
    ).toBe(false);
  });

  it('copies helper binaries without vendor/<helper> build inputs or sources', () => {
    const rootDir = createFixtureRoot();
    writeFile(
      rootDir,
      'packages/core/vendor/session-scan/Cargo.toml',
      '[package]\nname = "qwen-session-scan"\n',
    );
    writeFile(
      rootDir,
      'packages/core/vendor/session-scan/Cargo.lock',
      'version = 4\n',
    );
    writeFile(
      rootDir,
      'packages/core/vendor/session-scan/.gitignore',
      '/target\n',
    );
    writeFile(
      rootDir,
      'packages/core/vendor/session-scan/target/release/qwen-session-scan',
      'scratch-target\n',
    );
    writeFile(
      rootDir,
      'packages/core/vendor/session-scan/src/main.rs',
      'fn main() {}\n',
    );
    writeFile(
      rootDir,
      'packages/core/vendor/session-scan/x64-linux/qwen-session-scan',
      'binary\n',
    );
    writeFile(
      rootDir,
      'packages/core/vendor/session-scan/COPYING',
      'license\n',
    );
    writeFile(
      rootDir,
      'packages/core/vendor/ripgrep/COPYING',
      'ripgrep-license\n',
    );
    writeFile(
      rootDir,
      'packages/core/vendor/landlock-run/src/qwen-landlock-run.c',
      'int main(void) { return 0; }\n',
    );
    writeFile(
      rootDir,
      'packages/core/vendor/landlock-run/x64-linux/qwen-landlock-run',
      'binary\n',
    );
    stubConsole();

    copyBundleAssets({ root: rootDir });

    expect(
      existsSync(
        path.join(
          rootDir,
          'dist',
          'vendor',
          'session-scan',
          'x64-linux',
          'qwen-session-scan',
        ),
      ),
    ).toBe(true);
    expect(
      existsSync(
        path.join(rootDir, 'dist', 'vendor', 'session-scan', 'COPYING'),
      ),
    ).toBe(true);
    expect(
      existsSync(path.join(rootDir, 'dist', 'vendor', 'ripgrep', 'COPYING')),
    ).toBe(true);
    for (const skipped of [
      'src',
      'target',
      'Cargo.toml',
      'Cargo.lock',
      '.gitignore',
    ]) {
      expect(
        existsSync(
          path.join(rootDir, 'dist', 'vendor', 'session-scan', skipped),
        ),
      ).toBe(false);
    }
    expect(
      existsSync(
        path.join(
          rootDir,
          'dist',
          'vendor',
          'landlock-run',
          'x64-linux',
          'qwen-landlock-run',
        ),
      ),
    ).toBe(true);
    expect(
      existsSync(path.join(rootDir, 'dist', 'vendor', 'landlock-run', 'src')),
    ).toBe(false);
  });

  it('rejects npm packaging when a required native platform binary is missing', () => {
    const rootDir = createFixtureRoot();
    createBundleArtifacts(rootDir);
    stubConsole();
    rmSync(
      path.join(
        rootDir,
        'packages',
        'core',
        'vendor',
        'session-scan',
        'arm64-darwin',
        'qwen-session-scan',
      ),
    );
    expect(() =>
      preparePackage({ rootDir, requireNativeAudioCapture: false }),
    ).toThrow(
      /Required native binary not found for @qwen-code\/native-darwin-arm64/,
    );
  });

  it('keeps preparePackage idempotent on the dist/vendor fallback source when packages/core/vendor is absent', () => {
    const rootDir = createFixtureRoot();
    createBundleArtifacts(rootDir);
    rmSync(path.join(rootDir, 'packages', 'core', 'vendor'), {
      recursive: true,
      force: true,
    });
    stubConsole();

    preparePackage({ rootDir, requireNativeAudioCapture: false });
    preparePackage({ rootDir, requireNativeAudioCapture: false });

    expect(existsSync(path.join(rootDir, 'dist', 'vendor', 'ripgrep'))).toBe(
      false,
    );
    expect(
      readdirSync(rootDir).filter(
        (name) =>
          name.startsWith('.dist-native-staging-') ||
          name === '.dist-native-backup',
      ),
    ).toEqual([]);
    for (const spec of NATIVE_PLATFORM_SPECS) {
      for (const { tool, binaryName } of NATIVE_VENDOR_TOOLS) {
        if (!spec.requiredTools.includes(tool)) continue;
        expect(
          existsSync(
            path.join(
              rootDir,
              'dist-native',
              spec.id,
              'vendor',
              tool,
              spec.vendorDir,
              binaryName(spec.os),
            ),
          ),
        ).toBe(true);
      }
    }
  });

  it('preserves completed dist-native on swap failure rollback and serializes concurrent preparePackage calls', async () => {
    const rootDir = createFixtureRoot();
    createBundleArtifacts(rootDir);
    rmSync(path.join(rootDir, 'packages', 'core', 'vendor'), {
      recursive: true,
      force: true,
    });
    stubConsole();

    // Process B completes first on the dist/vendor fallback layout.
    preparePackage({ rootDir, requireNativeAudioCapture: false });
    const nativeOutDir = path.join(rootDir, 'dist-native');

    // Simulate Process A attempting to swap after its staging dir vanished:
    // rollback must restore Process B's completed dist-native so all 5
    // packages survive and a subsequent preparePackage still succeeds.
    const vanishedStaging = path.join(rootDir, '.dist-native-staging-vanished');
    expect(() => swapStagedNativeDir(vanishedStaging, nativeOutDir)).toThrow(
      /ENOENT/,
    );
    for (const spec of NATIVE_PLATFORM_SPECS) {
      expect(
        existsSync(path.join(nativeOutDir, spec.id, 'package.json')),
        spec.id,
      ).toBe(true);
    }
    preparePackage({ rootDir, requireNativeAudioCapture: false });

    // Simulate Process A having staged into its own unique directory while B
    // completed: A's swap replaces dist-native cleanly without deleting it.
    const stagingA = path.join(rootDir, '.dist-native-staging-procA');
    fs.cpSync(nativeOutDir, stagingA, { recursive: true });
    writeFile(
      rootDir,
      '.dist-native-staging-procA/linux-x64/marker.txt',
      'from-A',
    );
    swapStagedNativeDir(stagingA, nativeOutDir);
    expect(
      readFileSync(path.join(nativeOutDir, 'linux-x64', 'marker.txt'), 'utf8'),
    ).toBe('from-A');
    expect(
      readdirSync(rootDir).filter(
        (name) =>
          name.startsWith('.dist-native-staging-') ||
          name === '.dist-native-backup',
      ),
    ).toEqual([]);

    // Run two real child processes calling preparePackage concurrently on the
    // same fallback checkout: both must succeed and leave all 5 packages intact.
    const prepareUrl = new URL('../prepare-package.js', import.meta.url).href;
    const runChild = () =>
      new Promise((resolve, reject) => {
        const child = spawn(
          process.execPath,
          [
            '--input-type=module',
            '-e',
            `import { preparePackage } from ${JSON.stringify(prepareUrl)};
             preparePackage({ rootDir: ${JSON.stringify(rootDir)}, requireNativeAudioCapture: false });`,
          ],
          { stdio: ['ignore', 'pipe', 'pipe'] },
        );
        let stderr = '';
        child.stderr.on('data', (chunk) => {
          stderr += String(chunk);
        });
        child.on('error', reject);
        child.on('close', (code) => resolve({ code, stderr }));
      });
    const results = await Promise.all([runChild(), runChild()]);
    for (const res of results) {
      expect(res.code, res.stderr).toBe(0);
    }
    for (const spec of NATIVE_PLATFORM_SPECS) {
      expect(
        existsSync(path.join(nativeOutDir, spec.id, 'package.json')),
        spec.id,
      ).toBe(true);
    }
    expect(
      readdirSync(rootDir).filter(
        (name) =>
          name.startsWith('.dist-native-staging-') ||
          name === '.dist-native-backup',
      ),
    ).toEqual([]);
  });

  it('recovers from an interrupted swap backup, partial dist/vendor cleanup, and contended stale-lock reclamation', async () => {
    const rootDir = createFixtureRoot();
    createBundleArtifacts(rootDir);
    rmSync(path.join(rootDir, 'packages', 'core', 'vendor'), {
      recursive: true,
      force: true,
    });
    stubConsole();

    // 1. Complete initial fallback preparePackage (strips dist/vendor/{ripgrep,session-scan,landlock-run}).
    preparePackage({ rootDir, requireNativeAudioCapture: false });
    const nativeOutDir = path.join(rootDir, 'dist-native');

    // 2. Simulate crash mid-swap: dist-native moved to .dist-native-backup,
    //    leftover staging dir, and a dead-socket active ticket left behind.
    const deadEndpoint = (slug) =>
      process.platform === 'win32'
        ? `\\\\.\\pipe\\qwen-native-lock-dead-${slug}`
        : `.s-dead-${slug}`;
    const lockRoot = nativeStageLockRoot(rootDir);
    fs.renameSync(nativeOutDir, path.join(rootDir, '.dist-native-backup'));
    mkdirSync(path.join(rootDir, '.dist-native-staging-crashed'), {
      recursive: true,
    });
    mkdirSync(lockRoot, { recursive: true });
    writeFileSync(
      path.join(lockRoot, '000000000000099.lock'),
      JSON.stringify({ endpoint: deadEndpoint('crashed-holder') }) + '\n',
    );

    preparePackage({ rootDir, requireNativeAudioCapture: false });
    expect(existsSync(path.join(lockRoot, '000000000000099.done'))).toBe(true);
    for (const spec of NATIVE_PLATFORM_SPECS) {
      expect(
        existsSync(path.join(nativeOutDir, spec.id, 'package.json')),
        spec.id,
      ).toBe(true);
    }
    expect(
      readdirSync(rootDir).filter(
        (name) =>
          name.startsWith('.dist-native-staging-') ||
          name === '.dist-native-backup',
      ),
    ).toEqual([]);

    // 3. Simulate crash mid-cleanup: dist/vendor/ripgrep/COPYING deleted while
    //    rg files, session-scan, and landlock-run remain. Retry must recover
    //    COPYING from same-version dist-native and finish cleaning dist/vendor.
    for (const spec of NATIVE_PLATFORM_SPECS) {
      if (!spec.requiredTools.includes('ripgrep')) continue;
      const rgLeaf = spec.os === 'win32' ? 'rg.exe' : 'rg';
      writeFile(
        rootDir,
        `dist/vendor/ripgrep/${spec.vendorDir}/${rgLeaf}`,
        `${spec.id}-ripgrep`,
      );
    }
    writeFile(
      rootDir,
      'dist/vendor/session-scan/x64-linux/qwen-session-scan',
      'leftover-ss',
    );
    writeFile(
      rootDir,
      'dist/vendor/landlock-run/x64-linux/qwen-landlock-run',
      'leftover-ll',
    );
    preparePackage({ rootDir, requireNativeAudioCapture: false });
    expect(existsSync(path.join(rootDir, 'dist', 'vendor', 'ripgrep'))).toBe(
      false,
    );
    expect(
      existsSync(path.join(rootDir, 'dist', 'vendor', 'session-scan')),
    ).toBe(false);
    expect(
      existsSync(path.join(rootDir, 'dist', 'vendor', 'landlock-run')),
    ).toBe(false);
    for (const spec of NATIVE_PLATFORM_SPECS) {
      expect(
        existsSync(path.join(nativeOutDir, spec.id, 'package.json')),
        spec.id,
      ).toBe(true);
      if (spec.requiredTools.includes('ripgrep')) {
        expect(
          existsSync(
            path.join(nativeOutDir, spec.id, 'vendor', 'ripgrep', 'COPYING'),
          ),
          `${spec.id} COPYING`,
        ).toBe(true);
      }
    }

    // Missing COPYING across every valid same-version source must fail closed.
    rmSync(
      path.join(nativeOutDir, 'linux-x64', 'vendor', 'ripgrep', 'COPYING'),
    );
    expect(() =>
      preparePackage({ rootDir, requireNativeAudioCapture: false }),
    ).toThrow(
      /Required native asset not found for @qwen-code\/native-linux-x64: vendor\/ripgrep\/COPYING/,
    );
    writeFile(rootDir, 'dist-native/linux-x64/vendor/ripgrep/COPYING', 'MIT\n');

    // 4. Reject reusing an older version's dist-native when root version bumps
    //    and a required binary is missing from the new dist/vendor inputs.
    const rootPkgPath = path.join(rootDir, 'package.json');
    const prevRootPkg = readFileSync(rootPkgPath, 'utf8');
    const bumpedRootPkg = JSON.parse(prevRootPkg);
    bumpedRootPkg.version = '0.17.1';
    writeFileSync(rootPkgPath, JSON.stringify(bumpedRootPkg, null, 2));
    for (const spec of NATIVE_PLATFORM_SPECS) {
      for (const { tool, binaryName, extraFiles } of NATIVE_VENDOR_TOOLS) {
        if (!spec.requiredTools.includes(tool)) continue;
        if (spec.id === 'linux-x64' && tool === 'session-scan') continue;
        writeFile(
          rootDir,
          `dist/vendor/${tool}/${spec.vendorDir}/${binaryName(spec.os)}`,
          `0.17.1-${spec.id}-${tool}`,
        );
        for (const extra of extraFiles) {
          writeFile(rootDir, `dist/vendor/${tool}/${extra}`, 'MIT\n');
        }
      }
    }
    expect(() =>
      preparePackage({ rootDir, requireNativeAudioCapture: false }),
    ).toThrow(
      /Required native binary not found for @qwen-code\/native-linux-x64: vendor\/session-scan\/x64-linux\/qwen-session-scan/,
    );
    writeFileSync(rootPkgPath, prevRootPkg);
    rmSync(path.join(rootDir, 'dist', 'vendor', 'ripgrep'), {
      recursive: true,
      force: true,
    });
    rmSync(path.join(rootDir, 'dist', 'vendor', 'session-scan'), {
      recursive: true,
      force: true,
    });
    rmSync(path.join(rootDir, 'dist', 'vendor', 'landlock-run'), {
      recursive: true,
      force: true,
    });

    // 5. Simulate 4 concurrent processes contending on reclaiming the same
    //    dead active ticket: each marks only the dead generation done without
    //    ever evicting a live contender's higher ticket.
    writeFileSync(
      path.join(lockRoot, '000000000000500.lock'),
      JSON.stringify({ endpoint: deadEndpoint('contended-500') }) + '\n',
    );
    const prepareUrl = new URL('../prepare-package.js', import.meta.url).href;
    const runChild = () =>
      new Promise((resolve, reject) => {
        const child = spawn(
          process.execPath,
          [
            '--input-type=module',
            '-e',
            `import { preparePackage } from ${JSON.stringify(prepareUrl)};
             preparePackage({ rootDir: ${JSON.stringify(rootDir)}, requireNativeAudioCapture: false });`,
          ],
          { stdio: ['ignore', 'pipe', 'pipe'] },
        );
        let stderr = '';
        child.stderr.on('data', (chunk) => {
          stderr += String(chunk);
        });
        child.on('error', reject);
        child.on('close', (code) => resolve({ code, stderr }));
      });
    const contended = await Promise.all([
      runChild(),
      runChild(),
      runChild(),
      runChild(),
    ]);
    for (const res of contended) {
      expect(res.code, res.stderr).toBe(0);
    }
    expect(existsSync(path.join(lockRoot, '000000000000500.done'))).toBe(true);
    for (const spec of NATIVE_PLATFORM_SPECS) {
      expect(
        existsSync(path.join(nativeOutDir, spec.id, 'package.json')),
        spec.id,
      ).toBe(true);
    }
    expect(
      readdirSync(rootDir).filter(
        (name) =>
          name.startsWith('.dist-native-staging-') ||
          name === '.dist-native-backup',
      ),
    ).toEqual([]);

    // 6. Simulate PID reuse: an aged dead-endpoint ticket (even with an active
    //    PID unrelated to it) is reclaimed immediately because liveness comes
    //    from the kernel-owned socket, not PID/proc/ps heuristics.
    const agedTicket = path.join(lockRoot, '000000000000600.lock');
    writeFileSync(
      agedTicket,
      JSON.stringify({
        pid: process.pid,
        endpoint: deadEndpoint('reused-pid'),
      }) + '\n',
    );
    const oneDayAgo = new Date(Date.now() - 86_400_000);
    fs.utimesSync(agedTicket, oneDayAgo, oneDayAgo);
    preparePackage({ rootDir, requireNativeAudioCapture: false });
    expect(existsSync(path.join(lockRoot, '000000000000600.done'))).toBe(true);

    // 7. Processes with different TMPDIR values still share the workspace lock
    //    at <rootDir>/.dist-native-locks (pinned directly, not incidentally).
    expect(nativeStageLockRoot(rootDir)).toBe(
      path.join(path.resolve(rootDir), '.dist-native-locks'),
    );
    const lockCountBefore = readdirSync(lockRoot).filter((name) =>
      name.endsWith('.lock'),
    ).length;
    const tmpA = createFixtureRoot();
    const tmpB = createFixtureRoot();
    const runChildWithTmp = (tmpDir) =>
      new Promise((resolve, reject) => {
        const child = spawn(
          process.execPath,
          [
            '--input-type=module',
            '-e',
            `import { preparePackage } from ${JSON.stringify(prepareUrl)};
             preparePackage({ rootDir: ${JSON.stringify(rootDir)}, requireNativeAudioCapture: false });`,
          ],
          {
            stdio: ['ignore', 'pipe', 'pipe'],
            env: { ...process.env, TMPDIR: tmpDir, TMP: tmpDir, TEMP: tmpDir },
          },
        );
        let stderr = '';
        child.stderr.on('data', (chunk) => {
          stderr += String(chunk);
        });
        child.on('error', reject);
        child.on('close', (code) => resolve({ code, stderr }));
      });
    const crossTmp = await Promise.all([
      runChildWithTmp(tmpA),
      runChildWithTmp(tmpB),
    ]);
    for (const res of crossTmp) {
      expect(res.code, res.stderr).toBe(0);
    }
    const lockCountAfter = readdirSync(lockRoot).filter((name) =>
      name.endsWith('.lock'),
    ).length;
    expect(lockCountAfter).toBe(lockCountBefore + 2);
    expect(readdirSync(tmpA).some((name) => name.includes('native-lock'))).toBe(
      false,
    );
    expect(readdirSync(tmpB).some((name) => name.includes('native-lock'))).toBe(
      false,
    );
    expect(
      readdirSync(rootDir).filter(
        (name) =>
          name.startsWith('.dist-native-staging-') ||
          name === '.dist-native-backup',
      ),
    ).toEqual([]);

    // 8. A live holder paused past 60 s even with PATH='' (no `ps`) and
    //    different TZ values must NOT be evicted because the kernel keeps its
    //    lock socket open until the process actually exits.
    if (process.platform !== 'win32') {
      const aMidSwap = path.join(rootDir, '.a-mid-swap');
      const aRelease = path.join(rootDir, '.a-release');
      const childA = spawn(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `import fs from 'node:fs';
           const origRename = fs.renameSync;
           let paused = false;
           const buf = new Int32Array(new SharedArrayBuffer(4));
           fs.renameSync = function(from, to) {
             const r = origRename.call(this, from, to);
             if (!paused && String(to).endsWith('.dist-native-backup')) {
               paused = true;
               fs.writeFileSync(${JSON.stringify(aMidSwap)}, '1');
               while (!fs.existsSync(${JSON.stringify(aRelease)})) {
                 Atomics.wait(buf, 0, 0, 10);
               }
             }
             return r;
           };
           const { preparePackage } = await import(${JSON.stringify(prepareUrl)});
           preparePackage({ rootDir: ${JSON.stringify(rootDir)}, requireNativeAudioCapture: false });`,
        ],
        {
          stdio: ['ignore', 'pipe', 'pipe'],
          env: { ...process.env, PATH: '', TZ: 'UTC' },
        },
      );
      let aErr = '';
      childA.stderr.on('data', (chunk) => {
        aErr += String(chunk);
      });

      const waitBuf = new Int32Array(new SharedArrayBuffer(4));
      let childB;
      let bErr = '';
      try {
        const deadline = Date.now() + 10_000;
        while (!existsSync(aMidSwap) && Date.now() < deadline) {
          Atomics.wait(waitBuf, 0, 0, 10);
        }
        expect(existsSync(aMidSwap)).toBe(true);

        // Pause A with SIGSTOP and backdate A's active ticket > 60 s.
        process.kill(childA.pid, 'SIGSTOP');
        const listActive = () =>
          readdirSync(lockRoot).filter(
            (name) =>
              name.endsWith('.lock') &&
              !existsSync(
                path.join(lockRoot, name.replace(/\.lock$/, '.done')),
              ),
          );
        const activeTickets = listActive();
        expect(activeTickets).toHaveLength(1);
        const aTicketPath = path.join(lockRoot, activeTickets[0]);
        const aDonePath = path.join(
          lockRoot,
          activeTickets[0].replace(/\.lock$/, '.done'),
        );
        const twoMinAgo = new Date(Date.now() - 120_000);
        fs.utimesSync(aTicketPath, twoMinAgo, twoMinAgo);

        childB = spawn(
          process.execPath,
          [
            '--input-type=module',
            '-e',
            `import { preparePackage } from ${JSON.stringify(prepareUrl)};
             preparePackage({ rootDir: ${JSON.stringify(rootDir)}, requireNativeAudioCapture: false });`,
          ],
          {
            stdio: ['ignore', 'pipe', 'pipe'],
            env: { ...process.env, PATH: '', TZ: 'Asia/Shanghai' },
          },
        );
        childB.stderr.on('data', (chunk) => {
          bErr += String(chunk);
        });

        // Wait until B has actually booted, claimed its own ticket, and begun
        // probing A's >60 s-old ticket before asserting A is not evicted.
        const contendDeadline = Date.now() + 10_000;
        while (
          listActive().length < 2 &&
          !existsSync(aDonePath) &&
          Date.now() < contendDeadline
        ) {
          Atomics.wait(waitBuf, 0, 0, 10);
        }
        expect(existsSync(aDonePath)).toBe(false);
        expect(listActive().length).toBeGreaterThanOrEqual(2);
        Atomics.wait(waitBuf, 0, 0, 150);
        expect(existsSync(aDonePath)).toBe(false);
        expect(
          readdirSync(rootDir).some((name) =>
            name.startsWith('.dist-native-staging-'),
          ),
        ).toBe(true);
      } finally {
        writeFileSync(aRelease, '1');
        try {
          process.kill(childA.pid, 'SIGCONT');
        } catch {
          // Process already exited.
        }
      }

      const [aCode, bCode] = await Promise.all([
        new Promise((resolve) => childA.on('close', resolve)),
        childB
          ? new Promise((resolve) => childB.on('close', resolve))
          : Promise.resolve(0),
      ]);
      expect(aCode, aErr).toBe(0);
      expect(bCode, bErr).toBe(0);
      rmSync(aMidSwap, { force: true });
      rmSync(aRelease, { force: true });

      // 9. Same-process lock ownership + atomic SIGKILL takeover: the lock
      //    socket belongs to the staging process itself (no separate helper
      //    PID can be killed independently to cause split-brain). Killing the
      //    holder mid-swap immediately releases the socket so waiter B takes
      //    over, recovers .dist-native-backup, and cleans up A's retired
      //    ticket-numbered staging directory.
      const f9MidSwap = path.join(rootDir, '.f9-mid-swap');
      const f9Release = path.join(rootDir, '.f9-release');
      const f9ChildA = spawn(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `import fs from 'node:fs';
           const origRename = fs.renameSync;
           let paused = false;
           const buf = new Int32Array(new SharedArrayBuffer(4));
           fs.renameSync = function(from, to) {
             const r = origRename.call(this, from, to);
             if (!paused && String(to).endsWith('.dist-native-backup')) {
               paused = true;
               fs.writeFileSync(${JSON.stringify(f9MidSwap)}, '1');
               while (!fs.existsSync(${JSON.stringify(f9Release)})) {
                 Atomics.wait(buf, 0, 0, 10);
               }
             }
             return r;
           };
           const { preparePackage } = await import(${JSON.stringify(prepareUrl)});
           preparePackage({ rootDir: ${JSON.stringify(rootDir)}, requireNativeAudioCapture: false });`,
        ],
        { stdio: ['ignore', 'pipe', 'pipe'] },
      );
      let aStagingDirName;
      try {
        const f9Deadline = Date.now() + 10_000;
        while (!existsSync(f9MidSwap) && Date.now() < f9Deadline) {
          Atomics.wait(waitBuf, 0, 0, 10);
        }
        expect(existsSync(f9MidSwap)).toBe(true);

        const f9Active = readdirSync(lockRoot).filter(
          (name) =>
            name.endsWith('.lock') &&
            !existsSync(path.join(lockRoot, name.replace(/\.lock$/, '.done'))),
        );
        expect(f9Active).toHaveLength(1);
        const f9Seq = f9Active[0].replace(/\.lock$/, '');
        const f9Payload = JSON.parse(
          readFileSync(path.join(lockRoot, f9Active[0]), 'utf8'),
        );
        expect(f9Payload.endpoint).toMatch(
          new RegExp(`-${f9ChildA.pid}-[a-f0-9]+(?:\\.s)?$`),
        );
        aStagingDirName = readdirSync(rootDir).find((name) =>
          name.startsWith(`.dist-native-staging-${f9Seq}-`),
        );
        expect(aStagingDirName).toBeTruthy();

        process.kill(f9ChildA.pid, 'SIGKILL');
        await new Promise((resolve) => f9ChildA.on('close', resolve));

        const f9B = await runChild();
        expect(f9B.code, f9B.stderr).toBe(0);
      } finally {
        writeFileSync(f9Release, '1');
        try {
          process.kill(f9ChildA.pid, 'SIGKILL');
        } catch {
          // Process already exited.
        }
      }
      expect(existsSync(path.join(rootDir, aStagingDirName))).toBe(false);
      expect(existsSync(path.join(rootDir, '.dist-native-backup'))).toBe(false);
      for (const spec of NATIVE_PLATFORM_SPECS) {
        expect(
          existsSync(path.join(nativeOutDir, spec.id, 'package.json')),
          spec.id,
        ).toBe(true);
      }
      rmSync(f9MidSwap, { force: true });
      rmSync(f9Release, { force: true });

      // 9b. Ticket-scoped staging recovery: only remove numbered staging dirs
      //     proven to belong to an earlier, retired ticket; preserve unretired
      //     or higher-sequence staging directories.
      const retiredSeq = '000000000000001';
      const unretiredSeq = '000000000000002';
      const futureSeq = '000000000999999';
      writeFileSync(path.join(lockRoot, `${retiredSeq}.done`), '');
      rmSync(path.join(lockRoot, `${unretiredSeq}.done`), { force: true });
      rmSync(path.join(lockRoot, `${futureSeq}.done`), { force: true });
      const retiredStaging = path.join(
        rootDir,
        `.dist-native-staging-${retiredSeq}-old`,
      );
      const unretiredStaging = path.join(
        rootDir,
        `.dist-native-staging-${unretiredSeq}-active`,
      );
      const futureStaging = path.join(
        rootDir,
        `.dist-native-staging-${futureSeq}-newer`,
      );
      mkdirSync(retiredStaging, { recursive: true });
      mkdirSync(unretiredStaging, { recursive: true });
      mkdirSync(futureStaging, { recursive: true });
      try {
        preparePackage({ rootDir, requireNativeAudioCapture: false });
        expect(existsSync(retiredStaging)).toBe(false);
        expect(existsSync(unretiredStaging)).toBe(true);
        expect(existsSync(futureStaging)).toBe(true);
      } finally {
        rmSync(retiredStaging, { recursive: true, force: true });
        rmSync(unretiredStaging, { recursive: true, force: true });
        rmSync(futureStaging, { recursive: true, force: true });
      }

      // 9c. Deep workspace path (> 170 UTF-8 bytes, exceeding macOS 104-byte
      //     and Linux 108-byte sun_path limits) binds a workspace-local
      //     relative socket inside .dist-native-locks/ (never touching /tmp),
      //     transfers the handle into the staging process via SCM_RIGHTS IPC,
      //     and unlinks the socket on exit.
      const deepRoot = path.join(
        rootDir,
        'nested-workspace-segment-alpha-0123456789',
        'nested-workspace-segment-beta-0123456789',
        'nested-workspace-segment-gamma-0123456789',
      );
      mkdirSync(path.join(deepRoot, 'dist'), { recursive: true });
      fs.cpSync(
        path.join(rootDir, 'package.json'),
        path.join(deepRoot, 'package.json'),
      );
      fs.cpSync(
        path.join(rootDir, 'README.md'),
        path.join(deepRoot, 'README.md'),
      );
      fs.cpSync(path.join(rootDir, 'LICENSE'), path.join(deepRoot, 'LICENSE'));
      fs.cpSync(
        path.join(rootDir, 'packages'),
        path.join(deepRoot, 'packages'),
        { recursive: true },
      );
      fs.cpSync(path.join(rootDir, 'dist'), path.join(deepRoot, 'dist'), {
        recursive: true,
      });
      fs.cpSync(
        path.join(rootDir, 'dist-native'),
        path.join(deepRoot, 'dist-native'),
        { recursive: true },
      );
      fs.symlinkSync(
        path.join(rootDir, 'node_modules'),
        path.join(deepRoot, 'node_modules'),
        'dir',
      );
      const deepLockRoot = nativeStageLockRoot(deepRoot);
      expect(Buffer.byteLength(deepLockRoot)).toBeGreaterThan(170);
      mkdirSync(deepLockRoot, { recursive: true });
      writeFileSync(
        path.join(deepLockRoot, '000000000000001.lock'),
        JSON.stringify({ endpoint: '.s-dead-deep-path' }) + '\n',
      );
      try {
        preparePackage({ rootDir: deepRoot, requireNativeAudioCapture: false });
        expect(
          existsSync(path.join(deepLockRoot, '000000000000001.done')),
        ).toBe(true);
        const deepTicket2 = JSON.parse(
          readFileSync(path.join(deepLockRoot, '000000000000002.lock'), 'utf8'),
        );
        expect(deepTicket2.endpoint).toMatch(/^\.s-\d+-[a-f0-9]+$/);
        expect(existsSync(path.join(deepLockRoot, deepTicket2.endpoint))).toBe(
          false,
        );

        // 9d. Moving/renaming a > 170-byte deep workspace after mid-swap
        //     SIGKILL must still probe the workspace-local relative socket
        //     (ECONNREFUSED), unlink it, and restore dist-native from backup.
        const moveMidSwap = path.join(deepRoot, '.move-mid-swap');
        const moveRelease = path.join(deepRoot, '.move-release');
        const moveChild = spawn(
          process.execPath,
          [
            '--input-type=module',
            '-e',
            `import fs from 'node:fs';
             const origRename = fs.renameSync;
             let paused = false;
             const buf = new Int32Array(new SharedArrayBuffer(4));
             fs.renameSync = function(from, to) {
               const r = origRename.call(this, from, to);
               if (!paused && String(to).endsWith('.dist-native-backup')) {
                 paused = true;
                 fs.writeFileSync(${JSON.stringify(moveMidSwap)}, '1');
                 while (!fs.existsSync(${JSON.stringify(moveRelease)})) {
                   Atomics.wait(buf, 0, 0, 10);
                 }
               }
               return r;
             };
             const { preparePackage } = await import(${JSON.stringify(prepareUrl)});
             preparePackage({ rootDir: ${JSON.stringify(deepRoot)}, requireNativeAudioCapture: false });`,
          ],
          { stdio: ['ignore', 'pipe', 'pipe'] },
        );
        let deadMoveEndpoint;
        try {
          const moveDeadline = Date.now() + 10_000;
          while (!existsSync(moveMidSwap) && Date.now() < moveDeadline) {
            Atomics.wait(waitBuf, 0, 0, 10);
          }
          expect(existsSync(moveMidSwap)).toBe(true);
          const ticket3 = JSON.parse(
            readFileSync(
              path.join(deepLockRoot, '000000000000003.lock'),
              'utf8',
            ),
          );
          deadMoveEndpoint = ticket3.endpoint;
          expect(deadMoveEndpoint).toMatch(
            new RegExp(`^\\.s-${moveChild.pid}-[a-f0-9]+$`),
          );
          process.kill(moveChild.pid, 'SIGKILL');
          await new Promise((resolve) => moveChild.on('close', resolve));
          expect(existsSync(path.join(deepLockRoot, deadMoveEndpoint))).toBe(
            true,
          );
        } finally {
          try {
            process.kill(moveChild.pid, 'SIGKILL');
          } catch {
            // Already exited.
          }
        }
        const renamedDeepRoot = path.join(
          path.dirname(deepRoot),
          'nested-workspace-segment-gamma-renamed-9876543210',
        );
        fs.renameSync(deepRoot, renamedDeepRoot);
        const renamedLockRoot = nativeStageLockRoot(renamedDeepRoot);
        expect(existsSync(path.join(renamedDeepRoot, 'dist-native'))).toBe(
          false,
        );
        expect(
          existsSync(path.join(renamedDeepRoot, '.dist-native-backup')),
        ).toBe(true);
        preparePackage({
          rootDir: renamedDeepRoot,
          requireNativeAudioCapture: false,
        });
        expect(
          existsSync(path.join(renamedLockRoot, '000000000000003.done')),
        ).toBe(true);
        expect(existsSync(path.join(renamedLockRoot, deadMoveEndpoint))).toBe(
          false,
        );
        expect(
          existsSync(path.join(renamedDeepRoot, '.dist-native-backup')),
        ).toBe(false);
        for (const spec of NATIVE_PLATFORM_SPECS) {
          expect(
            existsSync(
              path.join(
                renamedDeepRoot,
                'dist-native',
                spec.id,
                'package.json',
              ),
            ),
            spec.id,
          ).toBe(true);
        }
      } finally {
        rmSync(
          path.join(rootDir, 'nested-workspace-segment-alpha-0123456789'),
          {
            recursive: true,
            force: true,
          },
        );
      }

      // 10. H4 & H5: probeEndpointDead must stay fail-closed on non-ENOENT /
      //     non-ECONNREFUSED errors (ELOOP symlink loop) and malformed
      //     endpoints (../outside-escape) without evicting or unlinking them.
      const loopSock = path.join(lockRoot, '.s-eloop-probe');
      fs.symlinkSync('.s-eloop-probe', loopSock);
      const outsideTarget = path.join(rootDir, 'outside-escape');
      writeFileSync(outsideTarget, 'keep');

      for (const [seq, endpoint] of [
        ['000000000000800', '.s-eloop-probe'],
        ['000000000000900', '../outside-escape'],
      ]) {
        const lockFile = path.join(lockRoot, `${seq}.lock`);
        const doneFile = path.join(lockRoot, `${seq}.done`);
        writeFileSync(lockFile, JSON.stringify({ endpoint }) + '\n');
        const waiter = spawn(
          process.execPath,
          [
            '--input-type=module',
            '-e',
            `import { preparePackage } from ${JSON.stringify(prepareUrl)};
             preparePackage({ rootDir: ${JSON.stringify(rootDir)}, requireNativeAudioCapture: false });`,
          ],
          { stdio: ['ignore', 'pipe', 'pipe'] },
        );
        let wErr = '';
        waiter.stderr.on('data', (chunk) => {
          wErr += String(chunk);
        });
        Atomics.wait(waitBuf, 0, 0, 250);
        expect(existsSync(doneFile), `must not evict ${endpoint}`).toBe(false);
        expect(existsSync(outsideTarget)).toBe(true);
        writeFileSync(doneFile, '');
        const wCode = await new Promise((resolve) =>
          waiter.on('close', resolve),
        );
        expect(wCode, wErr).toBe(0);
      }
      rmSync(loopSock, { force: true });
      rmSync(outsideTarget, { force: true });

      // 11. H6: inherited NODE_OPTIONS must be stripped from the lock helper.
      const pidLog = path.join(rootDir, '.node-options-pids.log');
      const loaderFile = path.join(rootDir, '.node-options-loader.cjs');
      writeFileSync(
        loaderFile,
        `require('node:fs').appendFileSync(${JSON.stringify(pidLog)}, process.pid + '\\n');\n`,
      );
      const nodeOptChild = await new Promise((resolve, reject) => {
        const child = spawn(
          process.execPath,
          [
            '--input-type=module',
            '-e',
            `import { preparePackage } from ${JSON.stringify(prepareUrl)};
             preparePackage({ rootDir: ${JSON.stringify(rootDir)}, requireNativeAudioCapture: false });`,
          ],
          {
            stdio: ['ignore', 'pipe', 'pipe'],
            env: {
              ...process.env,
              NODE_OPTIONS: `--require=${loaderFile}`,
            },
          },
        );
        let stderr = '';
        child.stderr.on('data', (chunk) => {
          stderr += String(chunk);
        });
        child.on('error', reject);
        child.on('close', (code) => resolve({ pid: child.pid, code, stderr }));
      });
      expect(nodeOptChild.code, nodeOptChild.stderr).toBe(0);
      const recordedPids = readFileSync(pidLog, 'utf8')
        .trim()
        .split('\n')
        .map(Number);
      expect(recordedPids).toEqual([nodeOptChild.pid]);
      rmSync(pidLog, { force: true });
      rmSync(loaderFile, { force: true });
    }
  });

  it('keeps bundled-skill DESIGN.md out of the per-package dist/src copy', () => {
    const rootDir = createFixtureRoot();
    writeFile(
      rootDir,
      'packages/core/src/skills/bundled/review/SKILL.md',
      '---\nname: review\ndescription: Review changes\n---\nBody\n',
    );
    writeFile(
      rootDir,
      'packages/core/src/skills/bundled/review/DESIGN.md',
      '# Design notes\n',
    );
    writeFile(rootDir, 'packages/core/src/notes/DESIGN.md', '# Keep\n');
    stubConsole();

    copyFiles({ root: path.join(rootDir, 'packages', 'core') });

    const distSrc = path.join(rootDir, 'packages', 'core', 'dist', 'src');
    expect(
      existsSync(path.join(distSrc, 'skills', 'bundled', 'review', 'SKILL.md')),
    ).toBe(true);
    expect(
      existsSync(
        path.join(distSrc, 'skills', 'bundled', 'review', 'DESIGN.md'),
      ),
    ).toBe(false);
    expect(existsSync(path.join(distSrc, 'notes', 'DESIGN.md'))).toBe(true);
  });

  it('includes extension examples in the prepared dist package', () => {
    const rootDir = createFixtureRoot();
    createBundleArtifacts(rootDir);
    writeFile(rootDir, 'dist/examples/stale-template/NOTES.txt', 'stale\n');
    writeFile(rootDir, 'dist/locales/stale.js', 'stale\n');
    stubConsole();

    preparePackage({ rootDir, requireNativeAudioCapture: false });

    const distPackageJson = JSON.parse(
      readFileSync(path.join(rootDir, 'dist', 'package.json'), 'utf8'),
    );
    const rootPackageJson = JSON.parse(
      readFileSync(path.join(rootDir, 'package.json'), 'utf8'),
    );

    expect(distPackageJson.files).toContain('examples');
    expect(distPackageJson.private).not.toBe(true);
    expect(distPackageJson.bundledDependencies).toBeUndefined();
    expect(distPackageJson.optionalDependencies).toMatchObject({
      '@qwen-code/audio-capture': rootPackageJson.version,
      ...Object.fromEntries(
        NATIVE_PLATFORM_PACKAGES.map((name) => [name, rootPackageJson.version]),
      ),
      ...NPM_BUN_OPTIONAL_DEPENDENCIES,
    });
    expect(existsSync(path.join(rootDir, 'dist', 'vendor', 'ripgrep'))).toBe(
      false,
    );
    expect(
      existsSync(path.join(rootDir, 'dist', 'vendor', 'session-scan')),
    ).toBe(false);
    expect(
      existsSync(path.join(rootDir, 'dist', 'vendor', 'landlock-run')),
    ).toBe(false);
    expect(
      existsSync(
        path.join(
          rootDir,
          'dist',
          'vendor',
          'tree-sitter',
          'tree-sitter-bash.wasm',
        ),
      ),
    ).toBe(true);
    for (const spec of NATIVE_PLATFORM_SPECS) {
      const nativeManifest = JSON.parse(
        readFileSync(
          path.join(rootDir, 'dist-native', spec.id, 'package.json'),
          'utf8',
        ),
      );
      expect(nativeManifest.name).toBe(spec.packageName);
      expect(nativeManifest.version).toBe(rootPackageJson.version);
      expect(nativeManifest.os).toEqual([spec.os]);
      expect(nativeManifest.cpu).toEqual([spec.cpu]);
    }

    expect(distPackageJson.optionalDependencies.sharp).toBe('0.35.4');
    expect(
      existsSync(
        path.join(
          rootDir,
          'dist',
          'node_modules',
          '@qwen-code',
          'audio-capture',
        ),
      ),
    ).toBe(false);
    expect(
      existsSync(
        path.join(rootDir, 'dist', 'examples', 'mcp-server', 'package.json'),
      ),
    ).toBe(true);
    expect(
      existsSync(path.join(rootDir, 'dist', 'examples', 'stale-template')),
    ).toBe(false);
    expect(existsSync(path.join(rootDir, 'dist', 'locales', 'stale.js'))).toBe(
      false,
    );
    expect(existsSync(path.join(rootDir, 'dist', 'locales', 'en.json'))).toBe(
      true,
    );
  });

  it('falls back to the hoisted sharp when core has no nested copy', () => {
    const rootDir = createFixtureRoot();
    rmSync(path.join(rootDir, 'packages/core/node_modules'), {
      recursive: true,
      force: true,
    });
    writeFile(
      rootDir,
      'packages/core/package.json',
      JSON.stringify(
        {
          name: '@qwen-code/qwen-code-core',
          version: '0.17.0',
          dependencies: {
            sharp: '^0.35.0',
          },
        },
        null,
        2,
      ),
    );
    createBundleArtifacts(rootDir);
    stubConsole();

    preparePackage({ rootDir, requireNativeAudioCapture: false });

    const distPackageJson = JSON.parse(
      readFileSync(path.join(rootDir, 'dist', 'package.json'), 'utf8'),
    );
    expect(distPackageJson.optionalDependencies.sharp).toBe('0.35.3');
  });

  it('derives every published node-pty pin from the core manifest', () => {
    const rootDir = createFixtureRoot();
    const corePath = path.join(rootDir, 'packages/core/package.json');
    const core = JSON.parse(readFileSync(corePath, 'utf8'));
    const pins = Object.fromEntries(
      Object.entries(
        JSON.parse(
          readFileSync(
            new URL('../../packages/core/package.json', import.meta.url),
            'utf8',
          ),
        ).optionalDependencies,
      )
        .filter(([name]) => name.startsWith('@lydell/node-pty'))
        .map(([name]) => [name, '1.2.0-test-pin']),
    );
    // The pin *count* is owned by conpty-host.test.ts as a deliberate human
    // re-check tripwire; here a non-empty guard keeps `toEqual(pins)` honest
    // without duplicating a number that fails before the code under test runs.
    expect(Object.keys(pins).length).toBeGreaterThan(0);
    core.optionalDependencies = pins;
    writeFileSync(corePath, JSON.stringify(core));
    createBundleArtifacts(rootDir);
    stubConsole();

    preparePackage({ rootDir, requireNativeAudioCapture: false });

    const published = JSON.parse(
      readFileSync(path.join(rootDir, 'dist/package.json'), 'utf8'),
    );
    expect(
      Object.fromEntries(
        Object.entries(published.optionalDependencies).filter(([name]) =>
          name.startsWith('@lydell/node-pty'),
        ),
      ),
    ).toEqual(pins);
  });

  it('rejects a locked sharp version outside the core declaration', () => {
    const rootDir = createFixtureRoot();
    writeFile(
      rootDir,
      'packages/core/package.json',
      JSON.stringify({ dependencies: { sharp: '^0.34.0' } }),
    );
    createBundleArtifacts(rootDir);
    stubConsole();

    expect(() =>
      preparePackage({ rootDir, requireNativeAudioCapture: false }),
    ).toThrow(/installed 0\.35\.4, packages\/core declares \^0\.34\.0/);
  });

  it('ships one complete OpenTUI tree per supported native package and preserves dist', () => {
    const rootDir = createFixtureRoot();
    createBundleArtifacts(rootDir);
    stubConsole();
    const windowsAsset =
      'dist/opentui-assets/@opentui/core-win32-x64/opentui.dll';
    writeFile(rootDir, windowsAsset, 'windows-host-library');
    preparePackage({ rootDir, requireNativeAudioCapture: false });
    const published = JSON.parse(
      readFileSync(path.join(rootDir, 'dist/package.json'), 'utf8'),
    );
    expect(
      published.files.some((file) => file.startsWith('opentui-assets')),
    ).toBe(false);
    for (const { id } of NATIVE_PLATFORM_SPECS) {
      const dir = path.join(rootDir, 'dist-native', id);
      const manifest = JSON.parse(
        readFileSync(path.join(dir, 'package.json'), 'utf8'),
      );
      const assets = path.join(dir, 'opentui-assets');
      const renderer = `@opentui/core-${id}`;
      const library = NPM_OPENTUI_NATIVE_ASSETS[renderer];
      expect(manifest.files.includes('opentui-assets')).toBe(Boolean(library));
      expect(existsSync(assets)).toBe(Boolean(library));
      if (!library) continue;
      expect(readdirSync(path.join(assets, '@opentui')).sort()).toEqual([
        'core',
        `core-${id}`,
      ]);
      for (const key of [...OPENTUI_COMMON_ASSETS, `${renderer}/${library}`]) {
        expect(readFileSync(path.join(assets, key), 'utf8')).toBe(key);
      }
    }
    expect(readFileSync(path.join(rootDir, windowsAsset), 'utf8')).toBe(
      'windows-host-library',
    );
    expect(published.scripts).toBeUndefined();
  });

  it.each([
    ...OPENTUI_COMMON_ASSETS,
    ...Object.entries(NPM_OPENTUI_NATIVE_ASSETS).map(
      ([name, library]) => `${name}/${library}`,
    ),
  ])('rejects npm packaging without %s', (key) => {
    const rootDir = createFixtureRoot();
    createBundleArtifacts(rootDir);
    stubConsole();
    rmSync(path.join(rootDir, 'dist/opentui-assets', key));
    expect(() =>
      preparePackage({ rootDir, requireNativeAudioCapture: false }),
    ).toThrow(`Required npm OpenTUI asset not found: ${key}`);
  });

  it('prepares desktop metadata without universal assets or Bun dependencies', () => {
    const rootDir = createFixtureRoot();
    createBundleArtifacts(rootDir);
    stubConsole();
    rmSync(path.join(rootDir, 'dist/opentui-assets'), { recursive: true });
    writeFile(
      rootDir,
      'dist/opentui-assets/@opentui/core-win32-x64/opentui.dll',
      'host-native',
    );
    preparePackage({
      rootDir,
      requireNativeAudioCapture: false,
      npmDistribution: false,
    });
    const published = JSON.parse(
      readFileSync(path.join(rootDir, 'dist/package.json'), 'utf8'),
    );
    expect(
      Object.keys(published.optionalDependencies).some((name) =>
        name.startsWith('@oven/'),
      ),
    ).toBe(false);
    expect(
      Object.keys(published.optionalDependencies).some((name) =>
        name.startsWith('@qwen-code/native-'),
      ),
    ).toBe(false);
    expect(
      existsSync(
        path.join(rootDir, 'dist', 'vendor', 'ripgrep', 'x64-linux', 'rg'),
      ),
    ).toBe(true);
    expect(existsSync(path.join(rootDir, 'dist-native'))).toBe(false);
    expect(
      readFileSync(
        path.join(
          rootDir,
          'dist/opentui-assets/@opentui/core-win32-x64/opentui.dll',
        ),
        'utf8',
      ),
    ).toBe('host-native');
    expect(
      existsSync(
        path.join(rootDir, 'dist/opentui-assets/@opentui/core-linux-x64'),
      ),
    ).toBe(false);
  });

  it.each([
    ['darwin-x64', false],
    ['win32-x64', false],
    ['', true],
    ['', false],
    ['unknown-x64', false],
  ])(
    'keeps VSIX metadata and copied assets scoped to target=%s universal=%s',
    (target, universal) => {
      const rootDir = createFixtureRoot();
      createBundleArtifacts(rootDir);
      const extension = 'packages/vscode-ide-companion';
      writeFile(rootDir, `${extension}/package.json`, '{"type":"module"}');
      for (const script of ['prepackage.js', 'copy-bundled-cli.js']) {
        writeFile(
          rootDir,
          `${extension}/scripts/${script}`,
          readFileSync(
            new URL(`../../${extension}/scripts/${script}`, import.meta.url),
            'utf8',
          ),
        );
      }
      writeFile(
        rootDir,
        'dist/opentui-assets/@opentui/core-win32-x64/opentui.dll',
        'windows-native',
      );
      writeFile(
        rootDir,
        `${extension}/dist/qwen-cli/node_modules/existing-runtime/index.js`,
        'keep-existing-dependency',
      );
      const preload = path.join(rootDir, 'prepackage-fixture.mjs');
      const callsFile = path.join(rootDir, 'calls.jsonl');
      const bundled = path.join(rootDir, extension, 'dist', 'qwen-cli');
      // Execute the real orchestration, metadata builder, and copy script.
      // Only npm build/install processes are replaced; no downloads occur.
      writeFileSync(
        preload,
        `
import childProcess from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { preparePackage } from ${JSON.stringify(new URL('../prepare-package.js', import.meta.url).href)};
const realSpawn = childProcess.spawnSync;
childProcess.spawnSync = (command, args, options) => {
  if (command === 'node') {
    return realSpawn(process.execPath, args, { ...options, shell: false });
  }
  if (args.includes('prepare:package')) {
    preparePackage({
      rootDir: ${JSON.stringify(rootDir)},
      requireNativeAudioCapture: false,
      npmDistribution: !args.includes('--host-runtime'),
    });
  }
  const manifest = args.includes('install')
    ? JSON.parse(fs.readFileSync(${JSON.stringify(path.join(bundled, 'package.json'))}, 'utf8'))
    : undefined;
  fs.appendFileSync(${JSON.stringify(callsFile)}, JSON.stringify({ args, manifest }) + '\\n');
  return { status: 0 };
};
syncBuiltinESMExports();
`,
      );
      const home = path.join(rootDir, 'home');
      mkdirSync(home);
      const result = spawnSync(
        process.execPath,
        [
          '--import',
          pathToFileURL(preload).href,
          path.join(rootDir, extension, 'scripts', 'prepackage.js'),
        ],
        {
          cwd: rootDir,
          encoding: 'utf8',
          timeout: 30_000,
          env: {
            ...process.env,
            HOME: home,
            USERPROFILE: home,
            QWEN_HOME: path.join(home, '.qwen'),
            npm_config_cache: path.join(rootDir, 'npm-cache'),
            npm_config_prefix: path.join(rootDir, 'npm-prefix'),
            NODE_OPTIONS: '',
            UNIVERSAL_BUILD: String(universal),
            VSCODE_TARGET: target,
          },
        },
      );
      expect(result.error).toBeUndefined();
      expect(result.status, result.stderr || result.stdout).toBe(0);
      const calls = readFileSync(callsFile, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      const install = calls.find(({ args }) => args.includes('install'));
      expect(
        Object.keys(install.manifest.optionalDependencies).some((name) =>
          name.startsWith('@oven/'),
        ),
      ).toBe(false);
      expect(install.manifest.optionalDependencies).toMatchObject({
        '@qwen-code/audio-capture': '0.17.0',
        '@teddyzhu/clipboard': '0.0.5',
        sharp: '0.35.4',
      });
      expect(install.args.includes('--omit=optional')).toBe(universal);
      expect(install.args).toContain('--omit=dev');
      const scope = 'opentui-assets/@opentui';
      const sourceEntries = readdirSync(
        path.join(rootDir, 'dist', scope),
      ).sort();
      const expectedEntries =
        target === 'darwin-x64' || target === 'win32-x64'
          ? ['core', `core-${target}`]
          : sourceEntries;
      expect(readdirSync(path.join(bundled, scope)).sort()).toEqual(
        expectedEntries,
      );
      expect(sourceEntries).toHaveLength(6);
      for (const key of OPENTUI_COMMON_ASSETS) {
        expect(
          readFileSync(path.join(bundled, 'opentui-assets', key), 'utf8'),
        ).toBe(key);
      }
      expect(
        readFileSync(
          path.join(bundled, 'node_modules/existing-runtime/index.js'),
          'utf8',
        ),
      ).toBe('keep-existing-dependency');
    },
  );

  it('omits browser MCP install hooks and deps from the prepared dist package', () => {
    const rootDir = createFixtureRoot();
    createBundleArtifacts(rootDir);
    stubConsole();
    const browserMcpPackageName = ['chrome', 'devtools', 'mcp'].join('-');
    const browserAutomationPackageName = ['puppeteer', 'core'].join('-');
    const installScriptFile = ['postinstall', 'js'].join('.');
    const browserMcpPatchFile = `${browserMcpPackageName}+1.4.0.patch`;

    preparePackage({ rootDir, requireNativeAudioCapture: false });

    const distDir = path.join(rootDir, 'dist');
    const distPackageJson = JSON.parse(
      readFileSync(path.join(distDir, 'package.json'), 'utf8'),
    );

    expect(distPackageJson.files).not.toEqual(
      expect.arrayContaining(['patches', installScriptFile]),
    );
    expect(distPackageJson.scripts).toBeUndefined();
    expect(distPackageJson.dependencies).toEqual({});
    expect(distPackageJson.optionalDependencies).not.toHaveProperty(
      browserMcpPackageName,
    );
    expect(distPackageJson.optionalDependencies).not.toHaveProperty(
      browserAutomationPackageName,
    );
    expect(existsSync(path.join(distDir, installScriptFile))).toBe(false);
    expect(existsSync(path.join(distDir, 'patches'))).toBe(false);
    expect(existsSync(path.join(distDir, 'patches', browserMcpPatchFile))).toBe(
      false,
    );
  });

  it.each([
    ['dist/web-shell/assets/icon.svg', '<svg>chrome-devtools-mcp</svg>\n'],
    ['dist/chunks/server.js.map', '{"sources":["Chrome-Devtools-MCP"]}\n'],
  ])(
    'fails packaging when prepared dist contains scanner-sensitive literals in %s',
    (packagePath, contents) => {
      const rootDir = createFixtureRoot();
      createBundleArtifacts(rootDir);
      const browserMcpPackageName = ['chrome', 'devtools', 'mcp'].join('-');
      writeFile(rootDir, packagePath, contents);
      stubConsole();

      const expectedPath = path.relative(
        path.join(rootDir, 'dist'),
        path.join(rootDir, packagePath),
      );

      expect(() =>
        preparePackage({ rootDir, requireNativeAudioCapture: false }),
      ).toThrow(
        `Prepared package contains forbidden string "${browserMcpPackageName}" in ${expectedPath}`,
      );
    },
  );

  it('fails packaging when prepared dist exceeds the unpacked size budget', () => {
    const rootDir = createFixtureRoot();
    createBundleArtifacts(rootDir);
    stubConsole();

    preparePackage({
      rootDir,
      requireNativeAudioCapture: false,
      maxPackageUnpackedBytes: 50_000,
    });

    const oversizedRootDir = createFixtureRoot();
    createBundleArtifacts(oversizedRootDir);
    writeFile(oversizedRootDir, 'dist/chunks/large.js', 'x'.repeat(64 * 1024));

    expect(() =>
      preparePackage({
        rootDir: oversizedRootDir,
        requireNativeAudioCapture: false,
        maxPackageUnpackedBytes: 50_000,
      }),
    ).toThrow(/Prepared package unpacked size \d+ bytes exceeds 50000 bytes/);
  });

  it('enforces a 172 MiB default unpacked size budget', () => {
    const rootDir = createFixtureRoot();
    createBundleArtifacts(rootDir);
    writeFile(rootDir, 'dist/chunks/large.bin', '');
    const largeFile = path.join(rootDir, 'dist', 'chunks', 'large.bin');
    truncateSync(largeFile, 171 * 1024 * 1024);
    stubConsole();

    expect(() =>
      preparePackage({
        rootDir,
        requireNativeAudioCapture: false,
      }),
    ).not.toThrow();

    truncateSync(largeFile, 172 * 1024 * 1024);

    expect(() =>
      preparePackage({
        rootDir,
        requireNativeAudioCapture: false,
      }),
    ).toThrow(
      /Prepared package unpacked size \d+ bytes exceeds 180355072 bytes/,
    );
  });

  it('enforces a 180 MiB default unpacked size budget for host-runtime builds', () => {
    const rootDir = createFixtureRoot();
    createBundleArtifacts(rootDir);
    writeFile(rootDir, 'dist/chunks/large.bin', '');
    const largeFile = path.join(rootDir, 'dist', 'chunks', 'large.bin');
    truncateSync(largeFile, 179 * 1024 * 1024);
    stubConsole();

    expect(() =>
      preparePackage({
        rootDir,
        npmDistribution: false,
        requireNativeAudioCapture: false,
      }),
    ).not.toThrow();

    truncateSync(largeFile, 180 * 1024 * 1024);

    expect(() =>
      preparePackage({
        rootDir,
        npmDistribution: false,
        requireNativeAudioCapture: false,
      }),
    ).toThrow(
      /Prepared package unpacked size \d+ bytes exceeds 188743680 bytes/,
    );
  });

  it('omits bundledDependencies when audio-capture artifacts are missing', () => {
    const rootDir = createFixtureRoot();
    rmSync(path.join(rootDir, 'packages', 'audio-capture', 'prebuilds'), {
      recursive: true,
      force: true,
    });
    createBundleArtifacts(rootDir);
    stubConsole();

    preparePackage({ rootDir, requireNativeAudioCapture: false });

    const distPackageJson = JSON.parse(
      readFileSync(path.join(rootDir, 'dist', 'package.json'), 'utf8'),
    );
    expect(distPackageJson.bundledDependencies).toBeUndefined();
    expect(
      existsSync(
        path.join(
          rootDir,
          'dist',
          'node_modules',
          '@qwen-code',
          'audio-capture',
        ),
      ),
    ).toBe(false);
  });

  it('removes stale bundled audio-capture files when artifacts are missing', () => {
    const rootDir = createFixtureRoot();
    createBundleArtifacts(rootDir);
    writeFile(
      rootDir,
      'dist/node_modules/@qwen-code/audio-capture/prebuilds/darwin-arm64/@qwen-code+audio-capture.node',
      'stale native addon\n',
    );
    stubConsole();

    rmSync(path.join(rootDir, 'packages', 'audio-capture', 'prebuilds'), {
      recursive: true,
      force: true,
    });

    preparePackage({ rootDir, requireNativeAudioCapture: false });

    const distPackageJson = JSON.parse(
      readFileSync(path.join(rootDir, 'dist', 'package.json'), 'utf8'),
    );
    expect(distPackageJson.bundledDependencies).toBeUndefined();
    expect(
      existsSync(
        path.join(
          rootDir,
          'dist',
          'node_modules',
          '@qwen-code',
          'audio-capture',
        ),
      ),
    ).toBe(false);
  });

  it('fails packaging when required audio-capture artifacts are missing', () => {
    const rootDir = createFixtureRoot();
    rmSync(path.join(rootDir, 'packages', 'audio-capture', 'prebuilds'), {
      recursive: true,
      force: true,
    });
    createBundleArtifacts(rootDir);
    stubConsole();

    expect(() =>
      preparePackage({ rootDir, requireNativeAudioCapture: true }),
    ).toThrow(/Required audio capture package artifact not found at/);
  });

  it('fails packaging when required audio-capture runtime output is empty', () => {
    const rootDir = createFixtureRoot();
    rmSync(path.join(rootDir, 'packages', 'audio-capture', 'dist', 'index.js'));
    createBundleArtifacts(rootDir);
    stubConsole();

    expect(() =>
      preparePackage({ rootDir, requireNativeAudioCapture: true }),
    ).toThrow(/Required audio capture package artifact has no runtime JS/);
  });

  it('fails packaging when required audio-capture prebuilds are empty', () => {
    const rootDir = createFixtureRoot();
    rmSync(
      path.join(
        rootDir,
        'packages',
        'audio-capture',
        'prebuilds',
        'darwin-arm64',
        '@qwen-code+audio-capture.node',
      ),
    );
    createBundleArtifacts(rootDir);
    stubConsole();

    expect(() =>
      preparePackage({ rootDir, requireNativeAudioCapture: true }),
    ).toThrow(/Required audio capture package artifact has no native prebuild/);
  });

  it('omits bundledDependencies when audio-capture dependencies are missing and not required', () => {
    const rootDir = createFixtureRoot();
    const audioPackagePath = path.join(
      rootDir,
      'packages',
      'audio-capture',
      'package.json',
    );
    const audioPackageJson = JSON.parse(readFileSync(audioPackagePath, 'utf8'));
    audioPackageJson.dependencies['missing-audio-runtime'] = '1.0.0';
    writeFileSync(audioPackagePath, JSON.stringify(audioPackageJson, null, 2));
    createBundleArtifacts(rootDir);
    stubConsole();

    preparePackage({ rootDir, requireNativeAudioCapture: false });

    const distPackageJson = JSON.parse(
      readFileSync(path.join(rootDir, 'dist', 'package.json'), 'utf8'),
    );
    expect(distPackageJson.bundledDependencies).toBeUndefined();
    expect(
      existsSync(
        path.join(
          rootDir,
          'dist',
          'node_modules',
          '@qwen-code',
          'audio-capture',
        ),
      ),
    ).toBe(false);
  });

  it('fails packaging when required audio-capture dependencies are missing', () => {
    const rootDir = createFixtureRoot();
    const audioPackagePath = path.join(
      rootDir,
      'packages',
      'audio-capture',
      'package.json',
    );
    const audioPackageJson = JSON.parse(readFileSync(audioPackagePath, 'utf8'));
    audioPackageJson.dependencies['missing-audio-runtime'] = '1.0.0';
    writeFileSync(audioPackagePath, JSON.stringify(audioPackageJson, null, 2));
    createBundleArtifacts(rootDir);
    stubConsole();

    expect(() =>
      preparePackage({ rootDir, requireNativeAudioCapture: true }),
    ).toThrow(/Required audio capture dependency not resolvable/);
  });

  it('omits bundledDependencies when audio-capture package JSON is invalid and not required', () => {
    const rootDir = createFixtureRoot();
    writeFile(rootDir, 'packages/audio-capture/package.json', '{ invalid json');
    createBundleArtifacts(rootDir);
    stubConsole();

    preparePackage({ rootDir, requireNativeAudioCapture: false });

    const distPackageJson = JSON.parse(
      readFileSync(path.join(rootDir, 'dist', 'package.json'), 'utf8'),
    );
    expect(distPackageJson.bundledDependencies).toBeUndefined();
    expect(
      existsSync(
        path.join(
          rootDir,
          'dist',
          'node_modules',
          '@qwen-code',
          'audio-capture',
        ),
      ),
    ).toBe(false);
  });

  it('fails packaging when required audio-capture package JSON is invalid', () => {
    const rootDir = createFixtureRoot();
    writeFile(rootDir, 'packages/audio-capture/package.json', '{ invalid json');
    createBundleArtifacts(rootDir);
    stubConsole();

    expect(() =>
      preparePackage({ rootDir, requireNativeAudioCapture: true }),
    ).toThrow(/Required audio capture package\.json is not valid JSON/);
  });

  function createFixtureRoot() {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'qwen-package-assets-'));
    tempDirs.push(rootDir);

    writeFile(rootDir, 'README.md', '# Qwen Code\n');
    writeFile(rootDir, 'LICENSE', 'Apache-2.0\n');
    writeFile(
      rootDir,
      'package.json',
      JSON.stringify(
        {
          name: '@qwen-code/qwen-code',
          version: '0.17.0',
          description: 'Qwen Code',
          private: true,
          repository: {
            type: 'git',
            url: 'https://github.com/QwenLM/qwen-code.git',
          },
          config: {},
          engines: {
            node: '>=22.0.0',
          },
          devDependencies: {
            'patch-package': '^8.0.1',
          },
        },
        null,
        2,
      ),
    );

    writeFile(
      rootDir,
      'node_modules/sharp/package.json',
      JSON.stringify({ name: 'sharp', version: '0.35.3' }),
    );
    writeFile(
      rootDir,
      'packages/core/node_modules/sharp/package.json',
      JSON.stringify({ name: 'sharp', version: '0.35.4' }),
    );

    writeFile(
      rootDir,
      'packages/serve/src/support/i18n/locales/en.json',
      '{"hello":"world"}\n',
    );
    writeFile(
      rootDir,
      'packages/core/package.json',
      JSON.stringify(
        {
          name: '@qwen-code/qwen-code-core',
          version: '0.17.0',
          dependencies: {
            sharp: '^0.35.0',
          },
        },
        null,
        2,
      ),
    );
    writeFile(
      rootDir,
      'packages/audio-capture/package.json',
      JSON.stringify(
        {
          name: '@qwen-code/audio-capture',
          version: '0.17.0',
          type: 'module',
          main: 'dist/index.js',
          dependencies: {
            'node-gyp-build': '^4.8.4',
          },
          scripts: {
            install: 'node install.js',
          },
          devDependencies: {
            typescript: '^5.3.3',
          },
        },
        null,
        2,
      ),
    );
    writeFile(rootDir, 'packages/audio-capture/dist/index.js', '');
    writeFile(
      rootDir,
      'packages/audio-capture/dist/index.test.js',
      'throw new Error("should not copy tests");\n',
    );
    writeFile(
      rootDir,
      'packages/audio-capture/dist/index.spec.js',
      'throw new Error("should not copy specs");\n',
    );
    writeFile(
      rootDir,
      'packages/audio-capture/prebuilds/darwin-arm64/@qwen-code+audio-capture.node',
      'fake native addon\n',
    );
    writeFile(
      rootDir,
      'packages/audio-capture/prebuilds/darwin-arm64/debug.log',
      'should not ship\n',
    );
    writeFile(
      rootDir,
      'packages/audio-capture/node_modules/node-gyp-build/package.json',
      '{"name":"node-gyp-build","version":"4.8.4"}\n',
    );
    writeFile(
      rootDir,
      'packages/audio-capture/node_modules/node-gyp-build/index.js',
      '',
    );

    for (const template of [
      'agent',
      'commands',
      'context',
      'mcp-server',
      'skills',
    ]) {
      writeFile(
        rootDir,
        `packages/cli/src/commands/extensions/examples/${template}/package.json`,
        '{}\n',
      );
    }

    return rootDir;
  }

  function createOpenTuiArtifacts(rootDir) {
    for (const key of [
      ...OPENTUI_COMMON_ASSETS,
      ...Object.entries(NPM_OPENTUI_NATIVE_ASSETS).map(
        ([name, library]) => `${name}/${library}`,
      ),
    ]) {
      writeFile(rootDir, `dist/opentui-assets/${key}`, key);
    }
  }

  function createNativeVendorArtifacts(rootDir) {
    for (const spec of NATIVE_PLATFORM_SPECS) {
      for (const { tool, binaryName, extraFiles } of NATIVE_VENDOR_TOOLS) {
        if (!spec.requiredTools.includes(tool)) continue;
        const leaf = binaryName(spec.os);
        writeFile(
          rootDir,
          `packages/core/vendor/${tool}/${spec.vendorDir}/${leaf}`,
          `${spec.id}-${tool}`,
        );
        writeFile(
          rootDir,
          `dist/vendor/${tool}/${spec.vendorDir}/${leaf}`,
          `${spec.id}-${tool}`,
        );
        for (const extra of extraFiles) {
          writeFile(rootDir, `packages/core/vendor/${tool}/${extra}`, 'MIT\n');
          writeFile(rootDir, `dist/vendor/${tool}/${extra}`, 'MIT\n');
        }
      }
    }
    writeFile(rootDir, 'dist/vendor/tree-sitter/tree-sitter-bash.wasm', 'wasm');
  }

  function createBundleArtifacts(rootDir) {
    createOpenTuiArtifacts(rootDir);
    createNativeVendorArtifacts(rootDir);
    writeFile(rootDir, 'dist/mem0/main.js', '');
    writeFile(rootDir, 'dist/mem0/write-confirmation.js', '');
    writeFile(rootDir, 'dist/worker-gateway/cli.js', '');
    writeFile(rootDir, 'dist/ephemeral-runner/fleet.mjs', '');
    writeFile(rootDir, 'dist/ephemeral-runner/manager.mjs', '');
    for (const file of [
      'main.js',
      'app.html',
      'skills/generated-ui/SKILL.md',
      'THIRD_PARTY_NOTICES.txt',
    ]) {
      writeFile(rootDir, `dist/generated-ui/${file}`, 'generated-ui asset\n');
    }
    writeFile(rootDir, 'dist/cli.js', '');
    writeFile(rootDir, 'dist/execution-worker.js', '');
    writeFile(rootDir, 'dist/managed-workspace-github-identity.mjs', '');
    writeFile(rootDir, 'dist/sandboxBwrapRelay.js', '');
    writeFile(rootDir, 'dist/sandboxLandlockRelay.js', '');
    writeFile(rootDir, 'dist/sandboxFileWorker.js', '');
    mkdirSync(path.join(rootDir, 'dist', 'vendor'), { recursive: true });
    mkdirSync(path.join(rootDir, 'dist', 'bundled', 'qc-helper', 'docs'), {
      recursive: true,
    });
    // Web Shell release gate (prepare-package.js verifyBundleArtifacts): the
    // published package must ship the UI, so the fixture provides it too.
    writeFile(rootDir, 'dist/web-shell/index.html', '<!doctype html>');
    writeFile(rootDir, 'dist/web-shell/manifest.webmanifest', '{}');
    writeFile(
      rootDir,
      'dist/web-shell/sw.js',
      'self.addEventListener("fetch", () => {});',
    );
    mkdirSync(path.join(rootDir, 'dist', 'web-shell', 'assets'), {
      recursive: true,
    });
  }

  function writeFile(rootDir, relativePath, content) {
    const filePath = path.join(rootDir, relativePath);
    mkdirSync(path.dirname(filePath), { recursive: true });
    writeFileSync(filePath, content);
  }

  function stubConsole() {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  }
});
