/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_SESSION_SCAN_CRATE_DIR,
  computeSessionScanSourceSha256,
  listSessionScanSourceFiles,
} from '../build_session_scan.mjs';

const tempDirs = [];

function createTempCrate(files) {
  const dir = mkdtempSync(path.join(tmpdir(), 'qwen-session-scan-digest-'));
  tempDirs.push(dir);
  for (const [relPath, content] of Object.entries(files)) {
    const abs = path.join(dir, relPath);
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  }
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('session-scan Cargo source tree digest', () => {
  it('lists the committed modular Cargo sources in deterministic ASCII order', () => {
    const files = listSessionScanSourceFiles(DEFAULT_SESSION_SCAN_CRATE_DIR);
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
    expect(files.some((f) => f.startsWith('target/'))).toBe(false);
    expect(files.some((f) => f.includes('x64-linux'))).toBe(false);

    const sha = computeSessionScanSourceSha256(DEFAULT_SESSION_SCAN_CRATE_DIR);
    expect(sha).toMatch(/^[0-9a-f]{64}$/);
    expect(computeSessionScanSourceSha256(DEFAULT_SESSION_SCAN_CRATE_DIR)).toBe(
      sha,
    );
  });

  it('changes digest when any module or Cargo manifest changes and ignores build artifacts', () => {
    const base = {
      'Cargo.toml':
        '[package]\nname = "qwen-session-scan"\nversion = "0.1.0"\n',
      'Cargo.lock': 'version = 4\n',
      'src/main.rs': 'mod a;\nfn main() {}\n',
      'src/a.rs': 'pub fn x() {}\n',
    };
    const crateDir = createTempCrate(base);
    const baseline = computeSessionScanSourceSha256(crateDir);

    // Non-source directories and files must not affect the source digest.
    mkdirSync(path.join(crateDir, 'target/release'), { recursive: true });
    writeFileSync(path.join(crateDir, 'target/release/bin'), 'ignored');
    mkdirSync(path.join(crateDir, 'x64-linux'), { recursive: true });
    writeFileSync(path.join(crateDir, 'x64-linux/qwen-session-scan'), 'bin');
    writeFileSync(path.join(crateDir, '.gitignore'), '/target\n');
    expect(computeSessionScanSourceSha256(crateDir)).toBe(baseline);

    // Mutating a submodule must change the digest.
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

  it('frames paths and lengths unambiguously across module boundaries', () => {
    const dirA = createTempCrate({
      'Cargo.toml': 'm',
      'Cargo.lock': 'l',
      'src/a.rs': 'xy',
      'src/main.rs': 'z',
    });
    const dirB = createTempCrate({
      'Cargo.toml': 'm',
      'Cargo.lock': 'l',
      'src/a.rs': 'x',
      'src/main.rs': 'yz',
    });
    expect(computeSessionScanSourceSha256(dirA)).not.toBe(
      computeSessionScanSourceSha256(dirB),
    );
  });

  it('fails closed on missing src/main.rs or symlinked source entries', () => {
    const noMain = createTempCrate({
      'Cargo.toml': 'm',
      'Cargo.lock': 'l',
      'src/lib.rs': '',
    });
    expect(() => listSessionScanSourceFiles(noMain)).toThrow(
      /Missing src\/main\.rs/,
    );

    const withSymlink = createTempCrate({
      'Cargo.toml': 'm',
      'Cargo.lock': 'l',
      'src/main.rs': 'fn main() {}\n',
    });
    if (process.platform !== 'win32') {
      symlinkSync(
        path.join(withSymlink, 'Cargo.toml'),
        path.join(withSymlink, 'src/escape.rs'),
      );
      expect(() => listSessionScanSourceFiles(withSymlink)).toThrow(
        /Refusing symlinked/,
      );
    }
  });
});
