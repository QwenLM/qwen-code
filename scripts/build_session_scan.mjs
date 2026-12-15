/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  unlinkSync,
} from 'node:fs';
import { spawnSync } from 'node:child_process';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DEFAULT_SESSION_SCAN_CRATE_DIR = path.join(
  root,
  'packages/core/vendor/session-scan',
);

function compareAscii(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function assertRegularFile(absPath, displayPath) {
  const stat = lstatSync(absPath);
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error(
      `Refusing non-regular session-scan source input: ${displayPath}`,
    );
  }
}

export function listSessionScanSourceFiles(
  crateDir = DEFAULT_SESSION_SCAN_CRATE_DIR,
) {
  const files = [];
  for (const manifest of ['Cargo.toml', 'Cargo.lock']) {
    const abs = path.join(crateDir, manifest);
    assertRegularFile(abs, manifest);
    files.push(manifest);
  }

  const srcRoot = path.join(crateDir, 'src');
  const srcRootStat = lstatSync(srcRoot);
  if (srcRootStat.isSymbolicLink() || !srcRootStat.isDirectory()) {
    throw new Error('session-scan src/ must be a regular directory');
  }

  const walk = (absDir, relDir) => {
    const entries = readdirSync(absDir).sort(compareAscii);
    for (const entry of entries) {
      const absPath = path.join(absDir, entry);
      const relPath = `${relDir}/${entry}`;
      const stat = lstatSync(absPath);
      if (stat.isSymbolicLink()) {
        throw new Error(
          `Refusing symlinked session-scan source entry: ${relPath}`,
        );
      }
      if (stat.isDirectory()) {
        walk(absPath, relPath);
      } else if (stat.isFile() && entry.endsWith('.rs')) {
        files.push(relPath);
      }
    }
  };

  walk(srcRoot, 'src');
  files.sort(compareAscii);

  if (!files.includes('src/main.rs')) {
    throw new Error(
      `Missing src/main.rs in session-scan crate directory: ${crateDir}`,
    );
  }
  if (files.filter((f) => f.endsWith('.rs')).length < 2) {
    throw new Error(
      `expected modular Rust sources in session-scan crate directory: ${crateDir}`,
    );
  }
  return files;
}

// The digest identifies the shipped machine code, so it must not move when only
// a test module changes. Every crate file keeps its tests in a single trailing
// `#[cfg(test)] mod tests` at column 0; any other layout is refused rather than
// silently hashed in full, so a layout change reds the build instead of quietly
// widening the digest input again.
export function sessionScanProductionSource(content, relPath) {
  const text = content.toString('utf8');
  // One lexical pass decides what is code. Both the marker search and the brace
  // matching consult it, so a `#[cfg(test)]` written inside a string literal is
  // neither a marker nor a brace — scanning raw line text accepted such a fake
  // module and silently cut real production code out of the digest.
  const code = rustCodeMask(text, relPath);
  const lines = text.split('\n');
  const markers = [];
  let offset = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.includes('#[cfg(test)]') && code[offset]) {
      if (line !== '#[cfg(test)]') {
        throw new Error(
          `${relPath}: #[cfg(test)] must sit alone at column 0 to be excluded from the source digest`,
        );
      }
      markers.push(i);
    }
    offset += line.length + 1;
  }
  if (markers.length === 0) return content;
  if (markers.length > 1) {
    throw new Error(
      `${relPath}: expected a single trailing #[cfg(test)] module, found ${markers.length}`,
    );
  }
  const at = markers[0];
  const cut = lines.slice(0, at + 1).join('\n').length;
  const tail = text.slice(cut + 1);
  const tailCode = code.slice(cut + 1);
  const next = tail.split('\n').find((l) => l.trim() !== '');
  if (!next || !/^(pub(\([^)]*\))? )?mod\s/.test(next)) {
    throw new Error(
      `${relPath}: #[cfg(test)] must be followed by a module declaration`,
    );
  }
  // The brace must belong to the declaration itself: `mod tests;` declares an
  // external module with no body here.
  const declIdx = tail.split('\n').findIndex((l) => l.trim() !== '');
  const declStart =
    tail.split('\n').slice(0, declIdx).join('\n').length + (declIdx ? 1 : 0);
  const declEnd = tail.indexOf('\n', declStart);
  const declLine = tail.slice(declStart, declEnd < 0 ? undefined : declEnd);
  const rel = declLine.indexOf('{');
  if (rel < 0) {
    throw new Error(
      `${relPath}: #[cfg(test)] module must open a brace on its declaration line`,
    );
  }
  const open = declStart + rel;
  let depth = 0;
  let close = -1;
  for (let i = open; i < tail.length; i++) {
    if (!tailCode[i]) continue;
    if (tail[i] === '{') depth++;
    else if (tail[i] === '}') {
      depth--;
      if (depth === 0) {
        close = i;
        break;
      }
    }
  }
  if (close < 0) {
    throw new Error(`${relPath}: #[cfg(test)] module is not closed`);
  }
  // Rust is whitespace-insensitive, so an indented production item after the
  // module is still top level; require the remainder to be blank.
  if (tail.slice(close + 1).trim() !== '') {
    throw new Error(
      `${relPath}: #[cfg(test)] module must be the trailing item; found code after its closing brace`,
    );
  }
  return Buffer.from(lines.slice(0, at).join('\n'), 'utf8');
}

// 1 where the byte is Rust code, 0 inside a comment, string, raw string or char
// literal. Anything it cannot delimit confidently throws rather than guessing.
function rustCodeMask(text, relPath) {
  const mask = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) {
    const two = text.slice(i, i + 2);
    if (two === '//') {
      const nl = text.indexOf('\n', i);
      i = nl < 0 ? text.length : nl - 1;
      continue;
    }
    if (two === '/*') {
      let d = 1;
      i += 2;
      while (i < text.length && d > 0) {
        if (text.slice(i, i + 2) === '/*') {
          d++;
          i += 2;
        } else if (text.slice(i, i + 2) === '*/') {
          d--;
          i += 2;
        } else i++;
      }
      if (d !== 0) throw new Error(`${relPath}: unterminated block comment`);
      i--;
      continue;
    }
    const raw = /^(b?r)(#*)"/.exec(text.slice(i, i + 64));
    if (raw && (i === 0 || !/[A-Za-z0-9_]/.test(text[i - 1]))) {
      const fence = `"${raw[2]}`;
      const end = text.indexOf(fence, i + raw[0].length);
      if (end < 0) throw new Error(`${relPath}: unterminated raw string`);
      i = end + fence.length - 1;
      continue;
    }
    if (text[i] === '"') {
      i++;
      while (i < text.length && text[i] !== '"') {
        if (text[i] === '\\') i++;
        i++;
      }
      if (i >= text.length) throw new Error(`${relPath}: unterminated string`);
      continue;
    }
    if (text[i] === "'") {
      const lit = /^'(\\.|[^\\'])'/.exec(text.slice(i, i + 12));
      if (lit) {
        i += lit[0].length - 1;
        continue;
      }
    }
    mask[i] = 1;
  }
  return mask;
}

export function computeSessionScanSourceSha256(
  crateDir = DEFAULT_SESSION_SCAN_CRATE_DIR,
) {
  const files = listSessionScanSourceFiles(crateDir);
  const hash = createHash('sha256');
  for (const relPath of files) {
    const raw = readFileSync(path.join(crateDir, relPath));
    const content = relPath.endsWith('.rs')
      ? sessionScanProductionSource(raw, relPath)
      : raw;
    hash.update(relPath, 'utf8');
    hash.update('\0');
    hash.update(String(content.byteLength), 'utf8');
    hash.update('\0');
    hash.update(content);
    hash.update('\0');
  }
  return hash.digest('hex');
}

function hasElf64PtInterp(binary) {
  if (binary.length < 64) return false;
  const phoff = Number(binary.readBigUInt64LE(32));
  const phentsize = binary.readUInt16LE(54);
  const phnum = binary.readUInt16LE(56);
  for (let i = 0; i < phnum; i += 1) {
    const offset = phoff + i * phentsize;
    if (offset + 4 <= binary.length && binary.readUInt32LE(offset) === 3) {
      return true;
    }
  }
  return false;
}

const TARGETS = {
  'x64-linux': {
    rustTarget: 'x86_64-unknown-linux-gnu',
    binaryName: 'qwen-session-scan',
    verifyHeader: (header) =>
      header.length >= 20 &&
      header.subarray(0, 4).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46])) &&
      header[4] === 2 &&
      header[5] === 1 &&
      header.readUInt16LE(18) === 62,
  },
  'arm64-linux': {
    rustTarget: 'aarch64-unknown-linux-gnu',
    binaryName: 'qwen-session-scan',
    verifyHeader: (header) =>
      header.length >= 20 &&
      header.subarray(0, 4).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46])) &&
      header[4] === 2 &&
      header[5] === 1 &&
      header.readUInt16LE(18) === 183,
  },
  'riscv64-linux': {
    rustTarget: 'riscv64gc-unknown-linux-musl',
    extraRustcArgs: [
      '-C',
      'target-feature=+crt-static',
      '-C',
      'linker=rust-lld',
      '-C',
      'linker-flavor=ld.lld',
    ],
    binaryName: 'qwen-session-scan',
    verifyHeader: (binary) =>
      binary.length >= 64 &&
      binary.subarray(0, 4).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46])) &&
      binary[4] === 2 &&
      binary[5] === 1 &&
      binary.readUInt16LE(18) === 243 &&
      !hasElf64PtInterp(binary),
  },
  'x64-darwin': {
    rustTarget: 'x86_64-apple-darwin',
    binaryName: 'qwen-session-scan',
    verifyHeader: (header) =>
      header.length >= 8 &&
      header.subarray(0, 4).equals(Buffer.from([0xcf, 0xfa, 0xed, 0xfe])) &&
      header.readUInt32LE(4) === 0x01000007,
  },
  'arm64-darwin': {
    rustTarget: 'aarch64-apple-darwin',
    binaryName: 'qwen-session-scan',
    verifyHeader: (header) =>
      header.length >= 8 &&
      header.subarray(0, 4).equals(Buffer.from([0xcf, 0xfa, 0xed, 0xfe])) &&
      header.readUInt32LE(4) === 0x0100000c,
  },
  'x64-win32': {
    rustTarget: 'x86_64-pc-windows-msvc',
    binaryName: 'qwen-session-scan.exe',
    verifyHeader: (header) =>
      header.length >= 2 &&
      header[0] === 0x4d && // 'M'
      header[1] === 0x5a, // 'Z'
  },
};

function isExecutedDirectly() {
  if (!process.argv[1]) return false;
  try {
    return (
      realpathSync(process.argv[1]) ===
      realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  }
}

function main() {
  // Single source of truth for the digest: the helper-verification workflow
  // asks for it here instead of re-deriving it with its own copy of the recipe.
  if (process.argv[2] === '--print-source-sha256') {
    process.stdout.write(
      `${computeSessionScanSourceSha256(DEFAULT_SESSION_SCAN_CRATE_DIR)}\n`,
    );
    return;
  }
  const targetKey = process.argv[2] ?? `${process.arch}-${process.platform}`;
  const spec = TARGETS[targetKey];
  if (!spec) {
    console.error(
      `usage: node scripts/build_session_scan.mjs <${Object.keys(TARGETS).join('|')}> [output_path]`,
    );
    process.exit(2);
  }

  const crateDir = DEFAULT_SESSION_SCAN_CRATE_DIR;
  const manifestPath = path.join(crateDir, 'Cargo.toml');
  const output = process.argv[3]
    ? path.resolve(process.argv[3])
    : path.join(crateDir, targetKey, spec.binaryName);
  mkdirSync(path.dirname(output), { recursive: true });

  const sourceSha256 = computeSessionScanSourceSha256(crateDir);
  const cargo = process.env['CARGO'] || 'cargo';
  const tmpTargetDir = mkdtempSync(
    path.join(tmpdir(), 'qwen-session-scan-build-'),
  );

  try {
    const encodedRustflags = [
      '-D',
      'warnings',
      '--remap-path-prefix',
      `${homedir()}=/home`,
      '--remap-path-prefix',
      `${root}=/src`,
      ...(spec.extraRustcArgs ?? []),
    ].join('\x1f');

    const args = [
      'build',
      '--manifest-path',
      manifestPath,
      '--release',
      '--frozen',
      '--target-dir',
      tmpTargetDir,
      // Always explicit: an ambient build.target / CARGO_BUILD_TARGET would
      // otherwise redirect cargo's output into a triple-nested directory.
      '--target',
      spec.rustTarget,
    ];

    const childEnv = { ...process.env };
    delete childEnv['RUSTFLAGS'];
    childEnv['CARGO_ENCODED_RUSTFLAGS'] = encodedRustflags;
    childEnv['QWEN_SESSION_SCAN_SOURCE_SHA256'] = sourceSha256;

    const result = spawnSync(cargo, args, {
      cwd: root,
      stdio: 'inherit',
      env: childEnv,
    });
    if (result.error) throw result.error;
    if (result.status !== 0) {
      process.exitCode = result.status ?? 1;
      return;
    }

    const builtBinaryPath = path.join(
      tmpTargetDir,
      spec.rustTarget,
      'release',
      spec.binaryName,
    );

    const binary = readFileSync(builtBinaryPath);
    if (!spec.verifyHeader(binary)) {
      throw new Error(
        `cargo did not produce a valid binary header for ${targetKey}.`,
      );
    }

    const stagedOutput = `${output}.tmp.${process.pid}`;
    try {
      copyFileSync(builtBinaryPath, stagedOutput);
      if (!targetKey.endsWith('-win32')) {
        chmodSync(stagedOutput, 0o755);
      }
      renameSync(stagedOutput, output);
    } catch (error) {
      try {
        unlinkSync(stagedOutput);
      } catch {
        // Ignore cleanup failure for an unstaged temp file.
      }
      throw error;
    }

    console.log(
      `Built ${path.relative(root, output)} (source sha256: ${sourceSha256.slice(0, 12)})`,
    );
  } finally {
    rmSync(tmpTargetDir, { recursive: true, force: true });
  }
}

if (isExecutedDirectly()) {
  main();
}
