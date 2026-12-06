/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, unlinkSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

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

const targetKey = process.argv[2] ?? `${process.arch}-${process.platform}`;
const spec = TARGETS[targetKey];
if (!spec) {
  console.error(
    `usage: node scripts/build_session_scan.mjs <${Object.keys(TARGETS).join('|')}> [output_path]`,
  );
  process.exit(2);
}

const sourceRel = 'packages/core/vendor/session-scan/src/qwen-session-scan.rs';
const source = path.join(root, sourceRel);
const output = process.argv[3]
  ? path.resolve(process.argv[3])
  : path.join(
      root,
      `packages/core/vendor/session-scan/${targetKey}/${spec.binaryName}`,
    );
mkdirSync(path.dirname(output), { recursive: true });

const sourceSha256 = createHash('sha256')
  .update(readFileSync(source))
  .digest('hex');

const hostKey = `${process.arch}-${process.platform}`;
const rustc = process.env['RUSTC'] || 'rustc';
const args = [
  '--edition=2021',
  '-O',
  '-C',
  'debuginfo=0',
  '-C',
  'strip=symbols',
  '--remap-path-prefix',
  `${homedir()}=/home`,
  '--remap-path-prefix',
  `${root}=/src`,
  '-D',
  'warnings',
  ...(targetKey !== hostKey ? ['--target', spec.rustTarget] : []),
  '-o',
  output,
  sourceRel,
];

const result = spawnSync(rustc, args, {
  cwd: root,
  stdio: 'inherit',
  env: {
    ...process.env,
    QWEN_SESSION_SCAN_SOURCE_SHA256: sourceSha256,
  },
});
if (result.error) throw result.error;
if (result.status !== 0) process.exit(result.status ?? 1);

const header = readFileSync(output).subarray(0, 20);
if (!spec.verifyHeader(header)) {
  unlinkSync(output);
  throw new Error(
    `rustc did not produce a valid binary header for ${targetKey}.`,
  );
}
if (!targetKey.endsWith('-win32')) {
  chmodSync(output, 0o755);
}
console.log(
  `Built ${path.relative(root, output)} (source sha256: ${sourceSha256.slice(0, 12)})`,
);
