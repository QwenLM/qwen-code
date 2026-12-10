/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs, {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_SESSION_SCAN_CRATE_DIR,
  computeSessionScanSourceSha256,
  listSessionScanSourceFiles,
} from '../build_session_scan.mjs';

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..',
);
const buildScriptPath = path.join(repoRoot, 'scripts/build_session_scan.mjs');
const workflowPath = path.join(
  repoRoot,
  '.github/workflows/verify-session-scan-helper.yml',
);

const tempDirs = [];

function compareAscii(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function createTempDir(prefix = 'qwen-session-scan-digest-') {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createTempCrate(files) {
  const dir = createTempDir();
  for (const [relPath, content] of Object.entries(files)) {
    const abs = path.join(dir, relPath);
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  }
  return dir;
}

function extractWorkflowDigestEvaluator() {
  const yml = readFileSync(workflowPath, 'utf8');
  const startMarker = 'const crateDir = "packages/core/vendor/session-scan";';
  const endMarker = 'const expectedSha = shaHash.digest("hex");';
  const startIdx = yml.indexOf(startMarker);
  expect(startIdx).toBeGreaterThan(-1);
  expect(yml.indexOf(startMarker, startIdx + startMarker.length)).toBe(-1);
  const endIdx = yml.indexOf(endMarker, startIdx);
  expect(endIdx).toBeGreaterThan(startIdx);
  expect(yml.indexOf(endMarker, endIdx + endMarker.length)).toBe(-1);
  const block = yml
    .slice(startIdx + startMarker.length, endIdx + endMarker.length)
    .trim();
  return new Function(
    'crateDir',
    'fs',
    'path',
    'crypto',
    'assert',
    `${block}\nreturn expectedSha;`,
  );
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('session-scan Cargo source tree digest', () => {
  it('lists the committed modular Cargo sources in deterministic ASCII order', () => {
    const files = listSessionScanSourceFiles(DEFAULT_SESSION_SCAN_CRATE_DIR);
    expect(files).toEqual([...files].sort(compareAscii));
    expect(files).toContain('Cargo.toml');
    expect(files).toContain('Cargo.lock');
    expect(files).toContain('src/main.rs');
    expect(files).toContain('src/platform.rs');
    expect(files).toContain('src/json.rs');
    expect(files).toContain('src/sha256.rs');
    expect(files).toContain('src/catalog.rs');
    expect(files).toContain('src/prune.rs');
    expect(files).toContain('src/verify_prefix.rs');
    expect(files).toContain('src/search.rs');
    expect(files).toContain('src/usage.rs');
    expect(files).toContain('src/ledger.rs');
    expect(files).toContain('src/artifacts.rs');
    expect(files).toContain('src/pr_commands.rs');
    expect(files).toContain('src/export.rs');
    expect(files).toContain('src/prompt_time.rs');
    // 14 modules + Cargo.toml + Cargo.lock. A subset check cannot see a module
    // folded back into main.rs, which is the structure this crate exists to keep.
    expect(files).toHaveLength(16);
    expect(files.some((f) => f.startsWith('target/'))).toBe(false);
    expect(files.some((f) => f.includes('x64-linux'))).toBe(false);

    const sha = computeSessionScanSourceSha256(DEFAULT_SESSION_SCAN_CRATE_DIR);
    expect(sha).toMatch(/^[0-9a-f]{64}$/);
    expect(computeSessionScanSourceSha256(DEFAULT_SESSION_SCAN_CRATE_DIR)).toBe(
      sha,
    );
  });

  it('tracks nested src/ modules and ignores non-.rs files and build artifacts', () => {
    const base = {
      'Cargo.toml':
        '[package]\nname = "qwen-session-scan"\nversion = "0.1.0"\n',
      'Cargo.lock': 'version = 4\n',
      'src/main.rs': 'mod a;\nmod sub;\nfn main() {}\n',
      'src/a.rs': 'pub fn x() {}\n',
      'src/sub/mod.rs': 'pub fn y() {}\n',
    };
    const crateDir = createTempCrate(base);
    const baseline = computeSessionScanSourceSha256(crateDir);
    expect(listSessionScanSourceFiles(crateDir)).toEqual([
      'Cargo.lock',
      'Cargo.toml',
      'src/a.rs',
      'src/main.rs',
      'src/sub/mod.rs',
    ]);

    // Non-source files (including inside src/ and nested src/sub/) and root build
    // artifacts must not enter the file list or change the source digest.
    mkdirSync(path.join(crateDir, 'target/release'), { recursive: true });
    writeFileSync(path.join(crateDir, 'target/release/bin'), 'ignored');
    mkdirSync(path.join(crateDir, 'x64-linux'), { recursive: true });
    writeFileSync(path.join(crateDir, 'x64-linux/qwen-session-scan'), 'bin');
    writeFileSync(path.join(crateDir, '.gitignore'), '/target\n');
    writeFileSync(path.join(crateDir, 'src/notes.txt'), 'ignored\n');
    writeFileSync(path.join(crateDir, 'src/sub/README.md'), 'ignored\n');
    expect(listSessionScanSourceFiles(crateDir)).not.toContain('src/notes.txt');
    expect(listSessionScanSourceFiles(crateDir)).not.toContain(
      'src/sub/README.md',
    );
    expect(computeSessionScanSourceSha256(crateDir)).toBe(baseline);

    // Mutating a nested module must change the digest.
    writeFileSync(
      path.join(crateDir, 'src/sub/mod.rs'),
      'pub fn y() { /* diff */ }\n',
    );
    expect(computeSessionScanSourceSha256(crateDir)).not.toBe(baseline);
    writeFileSync(
      path.join(crateDir, 'src/sub/mod.rs'),
      base['src/sub/mod.rs'],
    );
    expect(computeSessionScanSourceSha256(crateDir)).toBe(baseline);

    // Mutating a top-level module must change the digest.
    writeFileSync(
      path.join(crateDir, 'src/a.rs'),
      'pub fn x() { /* diff */ }\n',
    );
    expect(computeSessionScanSourceSha256(crateDir)).not.toBe(baseline);
    writeFileSync(path.join(crateDir, 'src/a.rs'), base['src/a.rs']);
    expect(computeSessionScanSourceSha256(crateDir)).toBe(baseline);

    // Mutating Cargo.toml or Cargo.lock must change the digest.
    writeFileSync(
      path.join(crateDir, 'Cargo.toml'),
      `${base['Cargo.toml']}\n[profile.release]\nopt-level = 3\n`,
    );
    expect(computeSessionScanSourceSha256(crateDir)).not.toBe(baseline);
    writeFileSync(path.join(crateDir, 'Cargo.toml'), base['Cargo.toml']);
    writeFileSync(path.join(crateDir, 'Cargo.lock'), 'version = 3\n');
    expect(computeSessionScanSourceSha256(crateDir)).not.toBe(baseline);
  });

  it('pins canonical ASCII sort and path+length framing against unframed collisions', () => {
    // Without path+length framing, `path + content` for both crates concatenates
    // to the exact same byte stream (`src/a.rsxsrc/b.rsysrc/main.rsz`).
    const dirA = createTempCrate({
      'Cargo.toml': 'm',
      'Cargo.lock': 'l',
      'src/a.rs': 'xsrc/b.rsy',
      'src/main.rs': 'z',
    });
    const dirB = createTempCrate({
      'Cargo.toml': 'm',
      'Cargo.lock': 'l',
      'src/a.rs': 'x',
      'src/b.rs': 'y',
      'src/main.rs': 'z',
    });
    expect(computeSessionScanSourceSha256(dirA)).not.toBe(
      computeSessionScanSourceSha256(dirB),
    );

    // Insertion order intentionally differs from ASCII order; golden digest pins
    // both the exact sort order and the NUL+byteLength framing format.
    const dirOrder = createTempCrate({
      'Cargo.toml': 'm',
      'Cargo.lock': 'l',
      'src/zz.rs': 'v',
      'src/main.rs': 'z',
    });
    expect(listSessionScanSourceFiles(dirOrder)).toEqual([
      'Cargo.lock',
      'Cargo.toml',
      'src/main.rs',
      'src/zz.rs',
    ]);
    expect(computeSessionScanSourceSha256(dirOrder)).toBe(
      '8dcd5c590f7341f7dfc9bb94fa5732da91c9dc416ab041074649940bb994e0fd',
    );
  });

  it('fails closed on missing src/main.rs, non-regular manifests, and symlinks', () => {
    const noMain = createTempCrate({
      'Cargo.toml': 'm',
      'Cargo.lock': 'l',
      'src/lib.rs': '',
    });
    expect(() => listSessionScanSourceFiles(noMain)).toThrow(
      /Missing src\/main\.rs/,
    );

    const dirManifest = createTempCrate({
      'Cargo.lock': 'l',
      'src/main.rs': 'fn main() {}\n',
    });
    mkdirSync(path.join(dirManifest, 'Cargo.toml'));
    expect(() => listSessionScanSourceFiles(dirManifest)).toThrow(
      /Refusing non-regular session-scan source input: Cargo\.toml/,
    );

    if (process.platform !== 'win32') {
      const symlinkManifest = createTempCrate({
        'Cargo.toml': 'm',
        'Cargo.lock': 'l',
        'src/main.rs': 'fn main() {}\n',
      });
      unlinkSync(path.join(symlinkManifest, 'Cargo.toml'));
      symlinkSync(
        path.join(symlinkManifest, 'src/main.rs'),
        path.join(symlinkManifest, 'Cargo.toml'),
      );
      expect(() => listSessionScanSourceFiles(symlinkManifest)).toThrow(
        /Refusing non-regular session-scan source input: Cargo\.toml/,
      );

      const symlinkLock = createTempCrate({
        'Cargo.toml': 'm',
        'Cargo.lock': 'l',
        'src/main.rs': 'fn main() {}\n',
      });
      unlinkSync(path.join(symlinkLock, 'Cargo.lock'));
      symlinkSync(
        path.join(symlinkLock, 'src/main.rs'),
        path.join(symlinkLock, 'Cargo.lock'),
      );
      expect(() => listSessionScanSourceFiles(symlinkLock)).toThrow(
        /Refusing non-regular session-scan source input: Cargo\.lock/,
      );

      const symlinkSrcDir = createTempCrate({
        'Cargo.toml': 'm',
        'Cargo.lock': 'l',
        'real-src/main.rs': 'fn main() {}\n',
      });
      symlinkSync(
        path.join(symlinkSrcDir, 'real-src'),
        path.join(symlinkSrcDir, 'src'),
      );
      expect(() => listSessionScanSourceFiles(symlinkSrcDir)).toThrow(
        /session-scan src\/ must be a regular directory/,
      );

      const withSymlink = createTempCrate({
        'Cargo.toml': 'm',
        'Cargo.lock': 'l',
        'src/main.rs': 'fn main() {}\n',
      });
      symlinkSync(
        path.join(withSymlink, 'Cargo.toml'),
        path.join(withSymlink, 'src/escape.rs'),
      );
      expect(() => listSessionScanSourceFiles(withSymlink)).toThrow(
        /Refusing symlinked/,
      );
    }
  });

  it('keeps verify-session-scan-helper.yml inline digest and guards in parity with build_session_scan.mjs', () => {
    const evalWorkflowDigest = extractWorkflowDigestEvaluator();
    const runWorkflow = (dir) =>
      evalWorkflowDigest(dir, fs, path, crypto, assert);

    // 1. Committed crate parity
    expect(runWorkflow(DEFAULT_SESSION_SCAN_CRATE_DIR)).toBe(
      computeSessionScanSourceSha256(DEFAULT_SESSION_SCAN_CRATE_DIR),
    );

    // 2. Nested crate with ignored non-.rs files parity
    const nested = createTempCrate({
      'Cargo.toml': 'm',
      'Cargo.lock': 'l',
      'src/main.rs': 'mod sub;\nfn main() {}\n',
      'src/sub/mod.rs': 'pub fn y() {}\n',
      'src/notes.txt': 'ignored\n',
    });
    expect(runWorkflow(nested)).toBe(computeSessionScanSourceSha256(nested));

    // 3. A crate collapsed back to a single src/main.rs must still digest, but the
    // workflow's modularity guard has to reject it (R2-3).
    const single = createTempCrate({
      'Cargo.toml': 'm',
      'Cargo.lock': 'l',
      'src/main.rs': 'fn main() {}\n',
    });
    expect(computeSessionScanSourceSha256(single)).toMatch(/^[0-9a-f]{64}$/);
    expect(() => runWorkflow(single)).toThrow(/expected modular Rust sources/);

    // 4. Fail-closed parity on missing src/main.rs and non-regular manifest
    const noMain = createTempCrate({
      'Cargo.toml': 'm',
      'Cargo.lock': 'l',
      'src/a.rs': 'pub fn a() {}\n',
      'src/b.rs': 'pub fn b() {}\n',
    });
    expect(() => runWorkflow(noMain)).toThrow(/missing src\/main\.rs/);
    expect(() => computeSessionScanSourceSha256(noMain)).toThrow(
      /Missing src\/main\.rs/,
    );

    const dirManifest = createTempCrate({
      'Cargo.lock': 'l',
      'src/main.rs': 'fn main() {}\n',
      'src/a.rs': 'pub fn a() {}\n',
    });
    mkdirSync(path.join(dirManifest, 'Cargo.toml'));
    expect(() => runWorkflow(dirManifest)).toThrow(/non-regular manifest/);
    expect(() => computeSessionScanSourceSha256(dirManifest)).toThrow(
      /non-regular session-scan source input/,
    );

    if (process.platform !== 'win32') {
      const symManifest = createTempCrate({
        'Cargo.toml': 'm',
        'Cargo.lock': 'l',
        'src/main.rs': 'fn main() {}\n',
        'src/a.rs': 'pub fn a() {}\n',
      });
      unlinkSync(path.join(symManifest, 'Cargo.toml'));
      symlinkSync(
        path.join(symManifest, 'src/main.rs'),
        path.join(symManifest, 'Cargo.toml'),
      );
      expect(() => runWorkflow(symManifest)).toThrow(/non-regular manifest/);
      expect(() => computeSessionScanSourceSha256(symManifest)).toThrow(
        /non-regular session-scan source input/,
      );

      const symSrc = createTempCrate({
        'Cargo.toml': 'm',
        'Cargo.lock': 'l',
        'real-src/main.rs': 'fn main() {}\n',
        'real-src/a.rs': 'pub fn a() {}\n',
      });
      symlinkSync(path.join(symSrc, 'real-src'), path.join(symSrc, 'src'));
      expect(() => runWorkflow(symSrc)).toThrow(
        /src\/ must be a regular directory/,
      );
      expect(() => computeSessionScanSourceSha256(symSrc)).toThrow(
        /src\/ must be a regular directory/,
      );

      const symEntry = createTempCrate({
        'Cargo.toml': 'm',
        'Cargo.lock': 'l',
        'src/main.rs': 'fn main() {}\n',
        'src/a.rs': 'pub fn a() {}\n',
      });
      symlinkSync(
        path.join(symEntry, 'Cargo.toml'),
        path.join(symEntry, 'src/escape.rs'),
      );
      expect(() => runWorkflow(symEntry)).toThrow(/symlink not allowed/);
      expect(() => computeSessionScanSourceSha256(symEntry)).toThrow(
        /Refusing symlinked/,
      );
    }
  });

  it('removes the temporary cargo target directory and propagates exit code when cargo build fails', () => {
    const isolatedTmp = createTempDir('qwen-session-scan-isolated-tmp-');
    const stubDir = createTempDir('qwen-session-scan-cargo-stub-');
    const outPath = path.join(stubDir, 'out-bin');
    const sentinel = Buffer.from('committed-helper-sentinel');
    writeFileSync(outPath, sentinel);
    let cargoStub = process.execPath;
    if (process.platform !== 'win32') {
      cargoStub = path.join(stubDir, 'fake-cargo.sh');
      writeFileSync(cargoStub, '#!/bin/sh\nexit 7\n');
      chmodSync(cargoStub, 0o755);
    }

    const res = spawnSync(
      process.execPath,
      [buildScriptPath, 'x64-linux', outPath],
      {
        cwd: repoRoot,
        encoding: 'utf8',
        env: {
          ...process.env,
          CARGO: cargoStub,
          TMPDIR: isolatedTmp,
          TEMP: isolatedTmp,
          TMP: isolatedTmp,
        },
      },
    );

    expect(res.error).toBeUndefined();
    if (process.platform === 'win32') {
      expect(res.status).toBeGreaterThan(0);
      expect(res.stderr).not.toContain('EINVAL');
    } else {
      expect(res.status).toBe(7);
    }
    const leftovers = readdirSync(isolatedTmp).filter((name) =>
      name.startsWith('qwen-session-scan-build-'),
    );
    expect(leftovers).toEqual([]);
    // The committed helper must survive a failed build untouched, and no staged
    // sibling may be left behind next to it.
    expect(fs.existsSync(outPath)).toBe(true);
    expect(readFileSync(outPath).equals(sentinel)).toBe(true);
    expect(
      readdirSync(stubDir).filter((name) => name.startsWith('out-bin.tmp.')),
    ).toEqual([]);
  });

  it.skipIf(process.platform === 'win32')(
    'keeps the committed helper when cargo succeeds but the binary header is rejected',
    () => {
      const isolatedTmp = createTempDir('qwen-session-scan-badheader-tmp-');
      const stubDir = createTempDir('qwen-session-scan-badheader-stub-');
      const outPath = path.join(stubDir, 'out-bin');
      const sentinel = Buffer.from('committed-helper-sentinel');
      writeFileSync(outPath, sentinel);
      const cargoStub = path.join(stubDir, 'fake-cargo.sh');
      // cargo exits 0 but writes a file that is not a valid helper header.
      writeFileSync(
        cargoStub,
        [
          '#!/bin/sh',
          'td=""',
          'while [ $# -gt 0 ]; do',
          '  case "$1" in',
          '    --target-dir) td="$2"; shift 2 ;;',
          '    *) shift ;;',
          '  esac',
          'done',
          'mkdir -p "$td/x86_64-unknown-linux-gnu/release"',
          'printf not-an-elf > "$td/x86_64-unknown-linux-gnu/release/qwen-session-scan"',
          'exit 0',
          '',
        ].join('\n'),
      );
      chmodSync(cargoStub, 0o755);

      const res = spawnSync(
        process.execPath,
        [buildScriptPath, 'x64-linux', outPath],
        {
          cwd: repoRoot,
          encoding: 'utf8',
          env: {
            ...process.env,
            CARGO: cargoStub,
            TMPDIR: isolatedTmp,
            TEMP: isolatedTmp,
            TMP: isolatedTmp,
          },
        },
      );

      expect(res.error).toBeUndefined();
      expect(res.status).not.toBe(0);
      expect(fs.existsSync(outPath)).toBe(true);
      expect(readFileSync(outPath).equals(sentinel)).toBe(true);
      expect(
        readdirSync(stubDir).filter((name) => name.startsWith('out-bin.tmp.')),
      ).toEqual([]);
      expect(
        readdirSync(isolatedTmp).filter((name) =>
          name.startsWith('qwen-session-scan-build-'),
        ),
      ).toEqual([]);
    },
  );

  it.skipIf(process.platform === 'win32')(
    'cleans the staged file and keeps the installed path when rename fails after staging',
    () => {
      const isolatedTmp = createTempDir('qwen-session-scan-rename-tmp-');
      const stubDir = createTempDir('qwen-session-scan-rename-stub-');
      const outPath = path.join(stubDir, 'out-bin');
      // A non-empty directory at the destination makes renameSync fail *after*
      // the staged copy and chmod, which is the only path that exercises the
      // catch/unlink cleanup branch.
      mkdirSync(outPath);
      const sentinel = Buffer.from('committed-helper-sentinel');
      writeFileSync(path.join(outPath, 'keep'), sentinel);
      const cargoStub = path.join(stubDir, 'fake-cargo.sh');
      writeFileSync(
        cargoStub,
        [
          '#!/bin/sh',
          'td=""',
          'while [ $# -gt 0 ]; do',
          '  case "$1" in',
          '    --target-dir) td="$2"; shift 2 ;;',
          '    *) shift ;;',
          '  esac',
          'done',
          'dest="$td/x86_64-unknown-linux-gnu/release"',
          'mkdir -p "$dest"',
          'printf \'\\177ELF\\002\\001\\001\\000\\000\\000\\000\\000\\000\\000\\000\\000\\002\\000\\076\\000\' > "$dest/qwen-session-scan"',
          'dd if=/dev/zero bs=1 count=44 >> "$dest/qwen-session-scan" 2>/dev/null',
          'exit 0',
          '',
        ].join('\n'),
      );
      chmodSync(cargoStub, 0o755);

      const res = spawnSync(
        process.execPath,
        [buildScriptPath, 'x64-linux', outPath],
        {
          cwd: repoRoot,
          encoding: 'utf8',
          env: {
            ...process.env,
            CARGO: cargoStub,
            TMPDIR: isolatedTmp,
            TEMP: isolatedTmp,
            TMP: isolatedTmp,
          },
        },
      );

      expect(res.error).toBeUndefined();
      expect(res.status).not.toBe(0);
      expect(fs.statSync(outPath).isDirectory()).toBe(true);
      expect(readFileSync(path.join(outPath, 'keep')).equals(sentinel)).toBe(
        true,
      );
      expect(
        readdirSync(stubDir).filter((name) => name.startsWith('out-bin.tmp.')),
      ).toEqual([]);
      expect(
        readdirSync(isolatedTmp).filter((name) =>
          name.startsWith('qwen-session-scan-build-'),
        ),
      ).toEqual([]);
    },
  );

  it.skipIf(process.platform === 'win32')(
    'overrides an ambient CARGO_BUILD_TARGET so the artifact is found where cargo wrote it',
    () => {
      const isolatedTmp = createTempDir('qwen-session-scan-target-tmp-');
      const stubDir = createTempDir('qwen-session-scan-target-stub-');
      const outPath = path.join(stubDir, 'out-bin');
      const cargoStub = path.join(stubDir, 'fake-cargo.sh');
      // Mimics cargo's real layout rule: an explicit --target wins, otherwise an
      // ambient build.target/CARGO_BUILD_TARGET still nests the output by triple.
      writeFileSync(
        cargoStub,
        [
          '#!/bin/sh',
          'td=""; triple=""',
          'while [ $# -gt 0 ]; do',
          '  case "$1" in',
          '    --target-dir) td="$2"; shift 2 ;;',
          '    --target) triple="$2"; shift 2 ;;',
          '    *) shift ;;',
          '  esac',
          'done',
          '[ -n "$triple" ] || triple="$CARGO_BUILD_TARGET"',
          'if [ -n "$triple" ]; then dest="$td/$triple/release"; else dest="$td/release"; fi',
          'mkdir -p "$dest"',
          // Minimal ELF64 little-endian x86-64 header so verifyHeader accepts it.
          'printf \'\\177ELF\\002\\001\\001\\000\\000\\000\\000\\000\\000\\000\\000\\000\\002\\000\\076\\000\' > "$dest/qwen-session-scan"',
          'dd if=/dev/zero bs=1 count=44 >> "$dest/qwen-session-scan" 2>/dev/null',
          'exit 0',
          '',
        ].join('\n'),
      );
      chmodSync(cargoStub, 0o755);

      // Both arms diverge from the requested target: unset makes cargo write the
      // flat release/ directory, a foreign triple makes it write another triple's.
      for (const ambient of [undefined, 'aarch64-unknown-linux-gnu']) {
        const env = {
          ...process.env,
          CARGO: cargoStub,
          TMPDIR: isolatedTmp,
          TEMP: isolatedTmp,
          TMP: isolatedTmp,
        };
        delete env['CARGO_BUILD_TARGET'];
        if (ambient) env['CARGO_BUILD_TARGET'] = ambient;

        const res = spawnSync(
          process.execPath,
          [buildScriptPath, 'x64-linux', outPath],
          { cwd: repoRoot, encoding: 'utf8', env },
        );

        expect(res.error).toBeUndefined();
        expect(
          res.status,
          `ambient=${ambient ?? '<unset>'}: ${res.stderr}`,
        ).toBe(0);
        expect(readFileSync(outPath).length).toBe(64);
        // A 0644 install is a permanent EACCES at spawn time that silently
        // falls back to the JS scanner, so the execute bit is load-bearing.
        expect(fs.statSync(outPath).mode & 0o111).toBe(0o111);
        expect(
          readdirSync(stubDir).filter((name) =>
            name.startsWith('out-bin.tmp.'),
          ),
        ).toEqual([]);
        expect(
          readdirSync(isolatedTmp).filter((name) =>
            name.startsWith('qwen-session-scan-build-'),
          ),
        ).toEqual([]);
      }
    },
  );
});
