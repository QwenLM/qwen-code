/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';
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
  sessionScanProductionSource,
  listSessionScanSourceFiles,
} from '../build_session_scan.mjs';
import {
  NATIVE_PLATFORM_SPECS,
  NATIVE_VENDOR_TOOLS,
} from '../release-packages.mjs';

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..',
);
const buildScriptPath = path.join(repoRoot, 'scripts/build_session_scan.mjs');
const parityScriptPath = path.join(
  repoRoot,
  '.github/scripts/verify-session-scan-helper-parity.cjs',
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

// One cargo stub for every case that needs a successful build. `payload` picks
// what lands in the artifact; the layout rule mirrors cargo's: an explicit
// --target wins, and with `ambientTarget` an ambient CARGO_BUILD_TARGET still
// nests the output by triple. Sharing it means a change to the script's cargo
// invocation shape reds the ambient-target case instead of silently making the
// failure-path cases pass without reaching their branch.
function writeCargoStub(dir, { payload = 'elf', ambientTarget = false } = {}) {
  const stub = path.join(dir, 'fake-cargo.sh');
  const write =
    payload === 'elf'
      ? [
          // Minimal ELF64 little-endian x86-64 header so verifyHeader accepts it.
          'printf \'\\177ELF\\002\\001\\001\\000\\000\\000\\000\\000\\000\\000\\000\\000\\002\\000\\076\\000\' > "$dest/qwen-session-scan"',
          'dd if=/dev/zero bs=1 count=44 >> "$dest/qwen-session-scan" 2>/dev/null',
        ]
      : ['printf not-an-elf > "$dest/qwen-session-scan"'];
  writeFileSync(
    stub,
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
      ...(ambientTarget
        ? ['[ -n "$triple" ] || triple="$CARGO_BUILD_TARGET"']
        : []),
      'if [ -n "$triple" ]; then dest="$td/$triple/release"; else dest="$td/release"; fi',
      'mkdir -p "$dest"',
      ...write,
      'exit 0',
      '',
    ].join('\n'),
  );
  chmodSync(stub, 0o755);
  return stub;
}

function expectParityScriptDelegatesDigest() {
  const src = readFileSync(parityScriptPath, 'utf8');
  // The parity script must ask the build script for the digest, never re-derive
  // it: two copies of the recipe are how the test-module exclusion would drift.
  expect(src).toContain("'--print-source-sha256'");
  expect(src).toContain('scripts/build_session_scan.mjs');
  expect(src).not.toContain('shaHash');
  expect(src).not.toContain('walkSrc');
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
    expect(files).toContain('src/dir_fingerprint.rs');
    expect(files).toContain('src/prune.rs');
    expect(files).toContain('src/verify_prefix.rs');
    expect(files).toContain('src/search.rs');
    expect(files).toContain('src/search_text.rs');
    expect(files).toContain('src/usage.rs');
    expect(files).toContain('src/ledger.rs');
    expect(files).toContain('src/artifacts.rs');
    expect(files).toContain('src/pr_commands.rs');
    expect(files).toContain('src/posted_comments.rs');
    expect(files).toContain('src/export.rs');
    expect(files).toContain('src/prompt_time.rs');
    expect(files).toContain('src/worker.rs');
    expect(files).toContain('src/turn_projection.rs');
    expect(files).toContain('src/dir_fingerprint.rs');
    expect(files).toContain('src/thread_pool.rs');
    expect(files).toContain('src/transcript_select.rs');
    expect(files).toContain('src/walk_contained.rs');
    // 22 modules + Cargo.toml + Cargo.lock. A subset check cannot see a module
    // folded back into main.rs, which is the structure this crate exists to keep.
    expect(files).toHaveLength(24);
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

  it('makes the parity script delegate the digest and keeps every fail-closed guard in the build script', () => {
    expectParityScriptDelegatesDigest();

    const single = createTempCrate({
      'Cargo.toml': 'm',
      'Cargo.lock': 'l',
      'src/main.rs': 'fn main() {}\n',
    });
    expect(() => computeSessionScanSourceSha256(single)).toThrow(
      /expected modular Rust sources/,
    );

    const noMain = createTempCrate({
      'Cargo.toml': 'm',
      'Cargo.lock': 'l',
      'src/a.rs': 'pub fn a() {}\n',
      'src/b.rs': 'pub fn b() {}\n',
    });
    expect(() => computeSessionScanSourceSha256(noMain)).toThrow(
      /Missing src\/main\.rs/,
    );

    const dirManifest = createTempCrate({
      'Cargo.lock': 'l',
      'src/main.rs': 'fn main() {}\n',
      'src/a.rs': 'pub fn a() {}\n',
    });
    mkdirSync(path.join(dirManifest, 'Cargo.toml'));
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
      expect(() => computeSessionScanSourceSha256(symEntry)).toThrow(
        /Refusing symlinked/,
      );
    }
  });

  it('excludes trailing test modules from the digest but tracks production edits', () => {
    const prod = 'pub fn real() {}\n';
    const base = {
      'Cargo.toml': 'm',
      'Cargo.lock': 'l',
      'src/main.rs': 'mod a;\nfn main() {}\n',
      'src/a.rs': prod,
    };
    const withTests = (tests) => ({
      ...base,
      'src/a.rs': `${prod}\n#[cfg(test)]\nmod tests {\n${tests}}\n`,
    });
    const dir = createTempCrate(
      withTests('    #[test]\n    fn t() { assert!(true); }\n'),
    );
    const baseline = computeSessionScanSourceSha256(dir);

    // Adding, editing or removing assertions must not move the digest.
    writeFileSync(
      path.join(dir, 'src/a.rs'),
      withTests(
        '    #[test]\n    fn t() { assert!(true); }\n    #[test]\n    fn u() { assert_eq!(1, 1); }\n',
      )['src/a.rs'],
    );
    expect(computeSessionScanSourceSha256(dir)).toBe(baseline);
    writeFileSync(path.join(dir, 'src/a.rs'), base['src/a.rs']);
    expect(computeSessionScanSourceSha256(dir)).toBe(baseline);

    // A production edit must move it.
    writeFileSync(path.join(dir, 'src/a.rs'), 'pub fn real() { let _ = 1; }\n');
    expect(computeSessionScanSourceSha256(dir)).not.toBe(baseline);

    // Removing the exclusion must red the first assertion: with the stripper
    // bypassed, the two test shapes digest differently.
    const shapeA = createTempCrate(
      withTests('    #[test]\n    fn t() { assert!(true); }\n'),
    );
    const shapeB = createTempCrate(
      withTests(
        '    #[test]\n    fn t() { assert!(true); }\n    #[test]\n    fn u() {}\n',
      ),
    );
    const unstripped = (d) => {
      const raw = readFileSync(path.join(d, 'src/a.rs'));
      expect(sessionScanProductionSource(raw, 'src/a.rs').equals(raw)).toBe(
        false,
      );
      return raw;
    };
    expect(unstripped(shapeA).equals(unstripped(shapeB))).toBe(false);
    expect(computeSessionScanSourceSha256(shapeA)).toBe(
      computeSessionScanSourceSha256(shapeB),
    );
  });

  it('refuses cfg(test) layouts it cannot safely exclude', () => {
    const mk = (body) => {
      const d = createTempCrate({
        'Cargo.toml': 'm',
        'Cargo.lock': 'l',
        'src/main.rs': 'mod a;\nfn main() {}\n',
        'src/a.rs': body,
      });
      return () => computeSessionScanSourceSha256(d);
    };
    expect(mk('pub fn f() {}\n    #[cfg(test)]\n    mod tests {}\n')).toThrow(
      /must sit alone at column 0/,
    );
    expect(
      mk('pub fn f() {}\n#[cfg(test)]\nmod t1 {}\n#[cfg(test)]\nmod t2 {}\n'),
    ).toThrow(/single trailing #\[cfg\(test\)\] module/);
    expect(mk('pub fn f() {}\n#[cfg(test)]\nfn helper() {}\n')).toThrow(
      /must be followed by a module declaration/,
    );
    // Production code after the test module would be silently dropped by a
    // truncate-at-marker recipe, so the layout must be refused instead.
    expect(
      mk(
        'pub fn f() {}\n#[cfg(test)]\nmod tests {\n    fn t() {}\n}\n\npub fn g() {}\n',
      ),
    ).toThrow(/must be the trailing item/);
    expect(
      mk(
        'pub fn f() {}\n#[cfg(test)]\nmod tests {\n    fn t() {}\n}\n#[cfg(other)]\nmod u {}\n',
      ),
    ).toThrow(/must be the trailing item/);
    // Rust is whitespace-insensitive: an indented production item after an
    // indented module close is still top level, so counting column-0 lines
    // cannot decide whether the module is last.
    expect(
      mk(
        'pub fn f() {}\n#[cfg(test)]\nmod tests {\n #[test]\n fn t() {}\n }\n fn backdoor() {\n     let _ = 1;\n}\n',
      ),
    ).toThrow(/must be the trailing item/);
    // `mod tests;` declares an external module with no body here; a later
    // item's brace must not be taken for the module's own.
    expect(
      mk('pub fn f() {}\n#[cfg(test)]\nmod tests;\npub fn backdoor() { }\n'),
    ).toThrow(/must open a brace on its declaration line/);
    // A column-0 fake marker written inside a raw string is not a marker. With
    // the string still open the file is malformed; either way the production
    // code after it must not be cut out of the digest.
    expect(
      mk(
        'pub fn real() {}\nconst DOC: &str = r#"\n#[cfg(test)]\nmod fake {\npub fn after() {}\n}\n',
      ),
    ).toThrow(/unterminated raw string/);
  });

  it('ignores a fake cfg(test) marker inside a closed raw string', () => {
    const doc = 'const DOC: &str = r#"\n#[cfg(test)]\nmod fake {\n}\n"#;\n';
    const real = '#[cfg(test)]\nmod tests {\n    fn t() {}\n}\n';
    const mk = (after) => {
      const d = createTempCrate({
        'Cargo.toml': 'm',
        'Cargo.lock': 'l',
        'src/main.rs': 'mod a;\nfn main() {}\n',
        'src/a.rs': 'pub fn real() {}\n' + doc + after + real,
      });
      return computeSessionScanSourceSha256(d);
    };
    const plain = mk('pub fn after() {}\n');
    // The production item between the fake marker and the real module survives
    // in the digest, so editing it must move the digest.
    expect(mk('pub fn after() { let _ = 1; }\n')).not.toBe(plain);
    // Editing only the real test module must not.
    const withExtraTest = createTempCrate({
      'Cargo.toml': 'm',
      'Cargo.lock': 'l',
      'src/main.rs': 'mod a;\nfn main() {}\n',
      'src/a.rs':
        'pub fn real() {}\n' +
        doc +
        'pub fn after() {}\n' +
        '#[cfg(test)]\nmod tests {\n    fn t() {}\n    fn u() {}\n}\n',
    });
    expect(computeSessionScanSourceSha256(withExtraTest)).toBe(plain);
  });

  it('does not let fixture braces or comments close the test module early', () => {
    const mk = (body) => {
      const d = createTempCrate({
        'Cargo.toml': 'm',
        'Cargo.lock': 'l',
        'src/main.rs': 'mod a;\nfn main() {}\n',
        'src/a.rs': `pub fn f() {}\n#[cfg(test)]\nmod tests {\n${body}\n}\n`,
      });
      return computeSessionScanSourceSha256(d);
    };
    const plain = mk('    fn t() {}');
    for (const body of [
      '    fn t() { let _ = br#"{{{ "#; }',
      // A quote inside a raw string: without the raw-string skip the plain
      // string handler pairs it wrongly and the module never closes.
      '    fn t() { let _ = r#"a " b { "#; }',
      '    fn t() { let _ = r#"x " "#; }',
      '    fn t() { let _ = r#"" }"#; }',
      '    fn t() { let _ = r#"}}}}"#; }',
      '    fn t() { let _ = "}}}"; }',
      '    // }}}}\n    fn t() {}',
      '    /* }}}} */\n    fn t() {}',
      "    fn t() { let _ = '{'; }",
    ]) {
      expect(mk(body), body).toBe(plain);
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
      // cargo exits 0 but writes a file that is not a valid helper header.
      const cargoStub = writeCargoStub(stubDir, { payload: 'bad-header' });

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
      const cargoStub = writeCargoStub(stubDir);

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
      // Pin the failure mode by error code, not by the word "rename": the temp
      // directory prefix itself contains "rename", so a word match would also
      // accept an earlier ENOENT and let a stale stub pass vacuously.
      expect(res.stderr).toMatch(/EISDIR|ENOTDIR/);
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
      // Mimics cargo's real layout rule, including the ambient-target arm.
      const cargoStub = writeCargoStub(stubDir, { ambientTarget: true });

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

describe('committed session-scan helpers', () => {
  // The helper workflow only runs when vendor paths change, so a stale binary
  // would otherwise reach the unit lane unnoticed and silently fall back.
  it('embed the current source digest in every shipped target', () => {
    const expected = computeSessionScanSourceSha256(
      DEFAULT_SESSION_SCAN_CRATE_DIR,
    );
    const leafFor = NATIVE_VENDOR_TOOLS.find(
      (entry) => entry.tool === 'session-scan',
    ).binaryName;
    // Derived from the release matrix so a new target can never slip past this
    // guard the way x64-darwin/x64-win32 did when the list was hardcoded.
    const shipped = NATIVE_PLATFORM_SPECS.filter((spec) =>
      spec.requiredTools.includes('session-scan'),
    );
    expect(shipped.length).toBeGreaterThan(0);
    for (const spec of shipped) {
      const blob = readFileSync(
        path.join(
          DEFAULT_SESSION_SCAN_CRATE_DIR,
          spec.vendorDir,
          leafFor(spec.os),
        ),
      );
      expect(
        blob.includes(Buffer.from(expected, 'utf8')),
        `${spec.vendorDir}: committed helper does not embed ${expected}`,
      ).toBe(true);
    }
  });
});
