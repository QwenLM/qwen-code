#!/usr/bin/env node

/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Cross-platform Mach-O code-signature inspector and release gate for shipped
 * macOS native helper binaries (#19692).
 *
 * Parses the Mach-O LC_CODE_SIGNATURE SuperBlob in pure Node.js so both macOS
 * signing jobs and Linux release/publish jobs can reject unsigned or ad-hoc
 * signed helpers before anything reaches npm or GitHub Releases.
 */

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  NATIVE_PLATFORM_SPECS,
  NATIVE_VENDOR_TOOLS,
} from './release-packages.mjs';

const MH_MAGIC_64 = 0xfeedfacf;
const FAT_MAGIC = 0xcafebabe;
const FAT_MAGIC_64 = 0xcafebabf;
const LC_CODE_SIGNATURE = 0x1d;
const CSMAGIC_EMBEDDED_SIGNATURE = 0xfade0cc0;
const CSMAGIC_CODEDIRECTORY = 0xfade0c02;
const CSMAGIC_BLOBWRAPPER = 0xfade0b01;
const CSSLOT_CODEDIRECTORY = 0;
const CSSLOT_ALTERNATE_MIN = 0x1000;
const CSSLOT_ALTERNATE_MAX = 0x1005;
const CSSLOT_SIGNATURESLOT = 0x10000;

export const CS_ADHOC = 0x00000002;
export const CS_RUNTIME = 0x00010000;
export const CS_LINKER_SIGNED = 0x00020000;

const TEAM_ID_RE = /^[A-Z0-9]{10}$/;

function readCString(buffer, start, end) {
  if (start < 0 || start >= end) {
    return '';
  }
  const nul = buffer.indexOf(0, start);
  const stop = nul !== -1 && nul < end ? nul : end;
  return buffer.subarray(start, stop).toString('utf8');
}

function hashAlgorithmForCodeDirectory(hashType) {
  if (hashType === 1) return 'sha1';
  if (hashType === 2 || hashType === 3) return 'sha256';
  if (hashType === 4) return 'sha384';
  return 'sha256';
}

function inspectThinMachO64(slice) {
  if (slice.length < 32) {
    throw new Error('Mach-O binary is truncated (< 32 bytes)');
  }
  let littleEndian;
  if (slice.readUInt32LE(0) === MH_MAGIC_64) {
    littleEndian = true;
  } else if (slice.readUInt32BE(0) === MH_MAGIC_64) {
    littleEndian = false;
  } else {
    throw new Error(
      `unsupported Mach-O magic 0x${slice.readUInt32BE(0).toString(16)}`,
    );
  }
  const readU32 = (offset) =>
    littleEndian ? slice.readUInt32LE(offset) : slice.readUInt32BE(offset);

  const ncmds = readU32(16);
  const sizeofcmds = readU32(20);
  const commandsEnd = 32 + sizeofcmds;
  if (commandsEnd > slice.length) {
    throw new Error('Mach-O load commands extend past end of file');
  }

  let dataoff = null;
  let datasize = null;
  let offset = 32;
  for (let i = 0; i < ncmds; i += 1) {
    if (offset + 8 > commandsEnd) {
      throw new Error('Mach-O load command header truncated');
    }
    const cmd = readU32(offset);
    const cmdsize = readU32(offset + 4);
    if (cmdsize < 8 || offset + cmdsize > commandsEnd) {
      throw new Error('Mach-O load command size out of bounds');
    }
    if (cmd === LC_CODE_SIGNATURE) {
      if (cmdsize < 16) {
        throw new Error('LC_CODE_SIGNATURE command is truncated');
      }
      dataoff = readU32(offset + 8);
      datasize = readU32(offset + 12);
      break;
    }
    offset += cmdsize;
  }

  if (dataoff === null || datasize === null || datasize === 0) {
    return {
      signed: false,
      flags: 0,
      isAdhoc: false,
      isLinkerSigned: false,
      hasHardenedRuntime: false,
      hasCmsSignature: false,
      cmsLength: 0,
      identifier: '',
      teamId: '',
      cdhash: '',
    };
  }

  if (dataoff + datasize > slice.length || datasize < 12) {
    throw new Error('LC_CODE_SIGNATURE payload is out of bounds');
  }

  const superMagic = slice.readUInt32BE(dataoff);
  const superLength = slice.readUInt32BE(dataoff + 4);
  const blobCount = slice.readUInt32BE(dataoff + 8);
  if (superMagic !== CSMAGIC_EMBEDDED_SIGNATURE) {
    throw new Error(
      `unexpected code signature SuperBlob magic 0x${superMagic.toString(16)}`,
    );
  }
  if (superLength > datasize || 12 + blobCount * 8 > superLength) {
    throw new Error('code signature SuperBlob index is out of bounds');
  }

  let primaryCodeDir = null;
  let sha256CodeDir = null;
  let cmsLength = 0;

  for (let i = 0; i < blobCount; i += 1) {
    const entryOffset = dataoff + 12 + i * 8;
    const slotType = slice.readUInt32BE(entryOffset);
    const relOffset = slice.readUInt32BE(entryOffset + 4);
    const blobStart = dataoff + relOffset;
    if (relOffset + 8 > superLength || blobStart + 8 > slice.length) {
      throw new Error(
        `code signature slot 0x${slotType.toString(16)} truncated`,
      );
    }
    const blobMagic = slice.readUInt32BE(blobStart);
    const blobLength = slice.readUInt32BE(blobStart + 4);
    if (
      blobLength < 8 ||
      relOffset + blobLength > superLength ||
      blobStart + blobLength > slice.length
    ) {
      throw new Error(
        `code signature slot 0x${slotType.toString(16)} length out of bounds`,
      );
    }

    if (
      (slotType === CSSLOT_CODEDIRECTORY ||
        (slotType >= CSSLOT_ALTERNATE_MIN &&
          slotType < CSSLOT_ALTERNATE_MAX)) &&
      blobMagic === CSMAGIC_CODEDIRECTORY
    ) {
      if (blobLength < 44) {
        throw new Error('CodeDirectory blob is truncated');
      }
      const version = slice.readUInt32BE(blobStart + 8);
      const flags = slice.readUInt32BE(blobStart + 12);
      const identOffset = slice.readUInt32BE(blobStart + 20);
      const hashType = slice.readUInt8(blobStart + 37);
      const teamOffset =
        version >= 0x20200 && blobLength >= 52
          ? slice.readUInt32BE(blobStart + 48)
          : 0;
      const blobEnd = blobStart + blobLength;
      const identifier =
        identOffset > 0
          ? readCString(slice, blobStart + identOffset, blobEnd)
          : '';
      const teamId =
        teamOffset > 0
          ? readCString(slice, blobStart + teamOffset, blobEnd)
          : '';
      const digest = createHash(hashAlgorithmForCodeDirectory(hashType))
        .update(slice.subarray(blobStart, blobEnd))
        .digest();
      const cdhash = digest.subarray(0, 20).toString('hex');
      const parsed = {
        version,
        flags,
        hashType,
        identifier,
        teamId,
        cdhash,
      };
      if (slotType === CSSLOT_CODEDIRECTORY) {
        primaryCodeDir = parsed;
      }
      if (hashType === 2 || hashType === 3) {
        sha256CodeDir = parsed;
      }
    } else if (
      slotType === CSSLOT_SIGNATURESLOT &&
      blobMagic === CSMAGIC_BLOBWRAPPER
    ) {
      cmsLength = blobLength - 8;
    }
  }

  const chosen = sha256CodeDir ?? primaryCodeDir;
  if (!chosen) {
    throw new Error('code signature SuperBlob contains no CodeDirectory');
  }

  return {
    signed: true,
    flags: chosen.flags,
    isAdhoc: (chosen.flags & CS_ADHOC) !== 0,
    isLinkerSigned: (chosen.flags & CS_LINKER_SIGNED) !== 0,
    hasHardenedRuntime: (chosen.flags & CS_RUNTIME) !== 0,
    hasCmsSignature: cmsLength > 0,
    cmsLength,
    identifier: chosen.identifier,
    teamId: chosen.teamId,
    cdhash: chosen.cdhash,
  };
}

/**
 * Inspects a thin 64-bit or universal (FAT) Mach-O binary buffer and returns
 * per-slice signature metadata.
 */
export function inspectMachOCodeSignature(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 8) {
    throw new Error('input is not a valid Mach-O binary buffer');
  }
  const magicBE = buffer.readUInt32BE(0);
  if (magicBE === FAT_MAGIC || magicBE === FAT_MAGIC_64) {
    const isFat64 = magicBE === FAT_MAGIC_64;
    const archCount = buffer.readUInt32BE(4);
    const entrySize = isFat64 ? 32 : 20;
    if (archCount === 0 || 8 + archCount * entrySize > buffer.length) {
      throw new Error('universal Mach-O header is truncated');
    }
    const slices = [];
    for (let i = 0; i < archCount; i += 1) {
      const entryOffset = 8 + i * entrySize;
      const sliceOffset = isFat64
        ? Number(buffer.readBigUInt64BE(entryOffset + 8))
        : buffer.readUInt32BE(entryOffset + 8);
      const sliceSize = isFat64
        ? Number(buffer.readBigUInt64BE(entryOffset + 16))
        : buffer.readUInt32BE(entryOffset + 12);
      if (sliceOffset + sliceSize > buffer.length) {
        throw new Error(`universal Mach-O slice ${i} is out of bounds`);
      }
      slices.push(
        inspectThinMachO64(
          buffer.subarray(sliceOffset, sliceOffset + sliceSize),
        ),
      );
    }
    return slices;
  }
  return [inspectThinMachO64(buffer)];
}

/**
 * Asserts that every Mach-O slice carries a formal (non-ad-hoc, non-linker-
 * signed) Hardened Runtime code signature with an embedded CMS signature blob
 * and a valid Apple TeamIdentifier.
 */
export function assertSignedMacosMachOBuffer(
  buffer,
  { label = '<binary>', expectedTeamId = '' } = {},
) {
  const slices = inspectMachOCodeSignature(buffer);
  const failures = [];
  for (const [index, info] of slices.entries()) {
    const sliceLabel = slices.length > 1 ? `${label}[slice ${index}]` : label;
    if (!info.signed) {
      failures.push(`${sliceLabel}: missing LC_CODE_SIGNATURE (unsigned)`);
      continue;
    }
    if (info.isAdhoc) {
      failures.push(`${sliceLabel}: ad-hoc signed (CS_ADHOC flag set)`);
    }
    if (info.isLinkerSigned) {
      failures.push(
        `${sliceLabel}: linker-signed only (CS_LINKER_SIGNED flag set)`,
      );
    }
    if (!info.hasHardenedRuntime) {
      failures.push(
        `${sliceLabel}: missing Hardened Runtime flag (CS_RUNTIME not set)`,
      );
    }
    if (!info.hasCmsSignature) {
      failures.push(
        `${sliceLabel}: missing CMS cryptographic signature blob (empty CSSLOT_SIGNATURESLOT)`,
      );
    }
    if (!info.teamId) {
      failures.push(`${sliceLabel}: TeamIdentifier is not set`);
    } else if (!TEAM_ID_RE.test(info.teamId)) {
      failures.push(
        `${sliceLabel}: unexpected TeamIdentifier format "${info.teamId}"`,
      );
    }
    if (expectedTeamId && info.teamId !== expectedTeamId) {
      failures.push(
        `${sliceLabel}: TeamIdentifier "${info.teamId}" !== expected "${expectedTeamId}"`,
      );
    }
  }
  if (failures.length > 0) {
    throw new Error(failures.join('\n'));
  }
  return slices[0];
}

/**
 * Returns the relative paths (under packages/core/vendor) of every shipped
 * macOS native helper binary declared by NATIVE_PLATFORM_SPECS. Both the
 * signing workflow and the downstream tarball/standalone gates read the same
 * NATIVE_PLATFORM_SPECS + NATIVE_VENDOR_TOOLS tables so the signed set and
 * verified set stay identical when new helpers are added.
 */
export function listMacosNativeHelperPaths(vendorDir) {
  const resolvedVendor = resolve(vendorDir);
  const darwinSpecs = NATIVE_PLATFORM_SPECS.filter(
    (spec) => spec.os === 'darwin',
  );
  const paths = [];
  const missing = [];
  for (const spec of darwinSpecs) {
    for (const { tool, binaryName } of NATIVE_VENDOR_TOOLS) {
      const leaf = binaryName(spec.os);
      const rel = `${tool}/${spec.vendorDir}/${leaf}`;
      const abs = join(resolvedVendor, rel);
      const required = spec.requiredTools.includes(tool);
      if (existsSync(abs)) {
        paths.push(rel);
      } else if (required) {
        missing.push(rel);
      }
    }
  }
  if (missing.length > 0) {
    throw new Error(
      `required macOS native helper binaries are missing under ${resolvedVendor}: ${missing.join(', ')}`,
    );
  }
  if (paths.length === 0) {
    throw new Error(
      `no macOS native helper binaries found under ${resolvedVendor}`,
    );
  }
  return paths.sort();
}

export function sha256Buffer(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

export function writeSignedManifest({
  signedDir,
  submissionId,
  notarizationStatus = 'Accepted',
  expectedTeamId = '',
}) {
  const resolvedDir = resolve(signedDir);
  if (notarizationStatus !== 'Accepted') {
    throw new Error(
      `cannot write signed manifest with notarizationStatus=${notarizationStatus}`,
    );
  }
  if (!submissionId) {
    throw new Error('notarization submissionId is required');
  }
  const relPaths = listMacosNativeHelperPaths(resolvedDir);
  const files = [];
  let teamId = expectedTeamId;
  for (const rel of relPaths) {
    const abs = join(resolvedDir, rel);
    const buffer = readFileSync(abs);
    const info = assertSignedMacosMachOBuffer(buffer, {
      label: rel,
      expectedTeamId: teamId,
    });
    if (!teamId) {
      teamId = info.teamId;
    }
    files.push({
      path: rel,
      sha256: sha256Buffer(buffer),
      cdhash: info.cdhash,
      teamId: info.teamId,
    });
  }
  const manifest = {
    schemaVersion: 1,
    notarizationStatus,
    submissionId,
    teamId,
    files,
  };
  writeFileSync(
    join(resolvedDir, 'manifest.json'),
    `${JSON.stringify(manifest, null, 2)}\n`,
  );
  return manifest;
}

export function applySignedMacosHelpers({
  signedDir,
  vendorDir,
  expectedTeamId = '',
}) {
  const resolvedSigned = resolve(signedDir);
  const resolvedVendor = resolve(vendorDir);
  const manifestPath = join(resolvedSigned, 'manifest.json');
  if (!existsSync(manifestPath)) {
    throw new Error(
      `signed macOS native helpers manifest is missing: ${manifestPath}`,
    );
  }
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  if (manifest?.schemaVersion !== 1) {
    throw new Error(
      `unsupported macOS native helpers manifest schemaVersion: ${String(manifest?.schemaVersion)}`,
    );
  }
  if (manifest.notarizationStatus !== 'Accepted') {
    throw new Error(
      `macOS native helpers are not notarized (status=${String(manifest.notarizationStatus)})`,
    );
  }
  if (
    typeof manifest.submissionId !== 'string' ||
    manifest.submissionId.trim() === ''
  ) {
    throw new Error('macOS native helpers manifest is missing submissionId');
  }
  if (
    typeof manifest.teamId !== 'string' ||
    !TEAM_ID_RE.test(manifest.teamId)
  ) {
    throw new Error(
      `macOS native helpers manifest has invalid teamId: ${String(manifest.teamId)}`,
    );
  }
  if (expectedTeamId && manifest.teamId !== expectedTeamId) {
    throw new Error(
      `macOS native helpers manifest teamId "${manifest.teamId}" !== expected "${expectedTeamId}"`,
    );
  }
  if (!Array.isArray(manifest.files) || manifest.files.length === 0) {
    throw new Error('macOS native helpers manifest lists no files');
  }

  const requiredPaths = listMacosNativeHelperPaths(resolvedVendor);
  const manifestByPath = new Map();
  for (const entry of manifest.files) {
    if (!entry || typeof entry.path !== 'string') {
      throw new Error('invalid file entry in macOS native helpers manifest');
    }
    manifestByPath.set(entry.path, entry);
  }
  for (const rel of requiredPaths) {
    if (!manifestByPath.has(rel)) {
      throw new Error(
        `signed macOS native helpers manifest is missing required binary: ${rel}`,
      );
    }
  }

  const applied = [];
  for (const rel of requiredPaths) {
    const entry = manifestByPath.get(rel);
    const src = join(resolvedSigned, rel);
    if (!existsSync(src)) {
      throw new Error(`signed macOS native helper binary missing: ${src}`);
    }
    const buffer = readFileSync(src);
    const actualSha = sha256Buffer(buffer);
    if (actualSha !== entry.sha256) {
      throw new Error(
        `${rel}: sha256 mismatch (${actualSha} !== ${entry.sha256})`,
      );
    }
    const info = assertSignedMacosMachOBuffer(buffer, {
      label: rel,
      expectedTeamId: expectedTeamId || manifest.teamId,
    });
    if (entry.cdhash && info.cdhash !== entry.cdhash) {
      throw new Error(
        `${rel}: cdhash mismatch (${info.cdhash} !== ${entry.cdhash})`,
      );
    }
    const dest = join(resolvedVendor, rel);
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(src, dest);
    if (process.platform !== 'win32') {
      chmodSync(dest, 0o755);
    }
    applied.push({ path: rel, teamId: info.teamId, cdhash: info.cdhash });
  }
  return {
    submissionId: manifest.submissionId,
    teamId: manifest.teamId,
    applied,
  };
}

export function extractTarEntryBuffer(tarball, entryName) {
  const result = spawnSync('tar', ['-xOzf', tarball, entryName], {
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.status !== 0) {
    throw new Error(
      `tar -xOzf ${tarball} ${entryName} failed: ${String(result.stderr ?? '').trim()}`,
    );
  }
  return result.stdout;
}

export function verifyStandaloneDarwinArchives({
  standaloneDir,
  expectedTeamId = '',
}) {
  const resolvedDir = resolve(standaloneDir);
  if (!existsSync(resolvedDir)) {
    throw new Error(`standalone archive directory missing: ${resolvedDir}`);
  }
  const darwinArchives = readdirSync(resolvedDir)
    .filter((name) => /-darwin-(?:arm64|x64)\.tar\.gz$/.test(name))
    .sort();
  if (darwinArchives.length === 0) {
    throw new Error(
      `no macOS standalone archives found under ${resolvedDir}; refusing to pass vacuously`,
    );
  }

  const verified = [];
  const problems = [];
  for (const archiveName of darwinArchives) {
    const archMatch = /-darwin-(arm64|x64)\.tar\.gz$/.exec(archiveName);
    const arch = archMatch[1];
    const spec = NATIVE_PLATFORM_SPECS.find(
      (entry) => entry.os === 'darwin' && entry.cpu === arch,
    );
    if (!spec) {
      problems.push(
        `${archiveName}: no native platform spec for darwin-${arch}`,
      );
      continue;
    }
    const archivePath = join(resolvedDir, archiveName);
    const listing = spawnSync('tar', ['-tzf', archivePath], {
      encoding: 'utf8',
    });
    if (listing.status !== 0) {
      problems.push(
        `${archiveName}: tar -tzf failed: ${String(listing.stderr ?? '').trim()}`,
      );
      continue;
    }
    const entries = listing.stdout
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);
    for (const { tool, binaryName } of NATIVE_VENDOR_TOOLS) {
      const leaf = binaryName(spec.os);
      const suffix = `/lib/vendor/${tool}/${spec.vendorDir}/${leaf}`;
      const match = entries.find(
        (entry) =>
          entry === `lib/vendor/${tool}/${spec.vendorDir}/${leaf}` ||
          entry.endsWith(suffix),
      );
      if (!match) {
        if (spec.requiredTools.includes(tool)) {
          problems.push(
            `${archiveName}: missing required helper lib/vendor/${tool}/${spec.vendorDir}/${leaf}`,
          );
        }
        continue;
      }
      try {
        const buffer = extractTarEntryBuffer(archivePath, match);
        const info = assertSignedMacosMachOBuffer(buffer, {
          label: `${archiveName}:${match}`,
          expectedTeamId,
        });
        verified.push({
          archive: archiveName,
          entry: match,
          teamId: info.teamId,
          cdhash: info.cdhash,
        });
      } catch (error) {
        problems.push(error instanceof Error ? error.message : String(error));
      }
    }
  }

  if (problems.length > 0) {
    throw new Error(
      [
        `macOS standalone archive signature verification failed (${resolvedDir})`,
        ...problems.map((problem) => `  ${problem}`),
      ].join('\n'),
    );
  }
  if (verified.length === 0) {
    throw new Error(
      `no macOS helper binaries verified in ${resolvedDir}; refusing to pass vacuously`,
    );
  }
  return verified;
}

function parseFlag(args, flag, defaultValue = '') {
  const index = args.indexOf(flag);
  if (index === -1) return defaultValue;
  const value = args[index + 1];
  if (value === undefined || value.startsWith('--')) {
    throw new Error(`${flag} requires a value`);
  }
  return value;
}

function main(argv) {
  const [command, ...rest] = argv.slice(2);
  try {
    if (command === 'list') {
      const vendorDir = parseFlag(rest, '--vendor-dir', 'packages/core/vendor');
      for (const rel of listMacosNativeHelperPaths(vendorDir)) {
        process.stdout.write(`${rel}\n`);
      }
      return;
    }
    if (command === 'verify-file') {
      const filePath = rest[0];
      if (!filePath || filePath.startsWith('--')) {
        throw new Error('verify-file requires a binary path');
      }
      const expectedTeamId = parseFlag(
        rest,
        '--team-id',
        process.env.APPLE_TEAM_ID ?? '',
      );
      const info = assertSignedMacosMachOBuffer(readFileSync(filePath), {
        label: filePath,
        expectedTeamId,
      });
      process.stdout.write(
        `ok: ${filePath} (TeamIdentifier=${info.teamId}, CDHash=${info.cdhash})\n`,
      );
      return;
    }
    if (command === 'write-manifest') {
      const signedDir = parseFlag(rest, '--signed-dir');
      const submissionId = parseFlag(rest, '--submission-id');
      const notarizationStatus = parseFlag(rest, '--status', 'Accepted');
      const expectedTeamId = parseFlag(
        rest,
        '--team-id',
        process.env.APPLE_TEAM_ID ?? '',
      );
      if (!signedDir) {
        throw new Error('write-manifest requires --signed-dir');
      }
      const manifest = writeSignedManifest({
        signedDir,
        submissionId,
        notarizationStatus,
        expectedTeamId,
      });
      process.stdout.write(
        `ok: wrote manifest for ${manifest.files.length} signed macOS helpers (TeamIdentifier=${manifest.teamId}, submissionId=${manifest.submissionId})\n`,
      );
      return;
    }
    if (command === 'apply') {
      const signedDir = parseFlag(rest, '--signed-dir');
      const vendorDir = parseFlag(rest, '--vendor-dir', 'packages/core/vendor');
      const expectedTeamId = parseFlag(
        rest,
        '--team-id',
        process.env.APPLE_TEAM_ID ?? '',
      );
      if (!signedDir) {
        throw new Error('apply requires --signed-dir');
      }
      const result = applySignedMacosHelpers({
        signedDir,
        vendorDir,
        expectedTeamId,
      });
      process.stdout.write(
        `ok: applied ${result.applied.length} notarized macOS helpers (TeamIdentifier=${result.teamId}, submissionId=${result.submissionId})\n`,
      );
      return;
    }
    if (command === 'verify-standalone') {
      const standaloneDir = parseFlag(rest, '--dir', 'dist/standalone');
      const expectedTeamId = parseFlag(
        rest,
        '--team-id',
        process.env.APPLE_TEAM_ID ?? '',
      );
      const verified = verifyStandaloneDarwinArchives({
        standaloneDir,
        expectedTeamId,
      });
      process.stdout.write(
        `ok: verified ${verified.length} signed macOS helper binaries across standalone archives (${standaloneDir})\n`,
      );
      return;
    }
    throw new Error(
      'usage: node scripts/macos-codesign-check.mjs <list|verify-file|write-manifest|apply|verify-standalone> [options]',
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stdout.write(`::error::${message.split('\n')[0]}\n`);
    process.stderr.write(`${message}\n`);
    process.exitCode = 1;
  }
}

if (
  process.argv[1] !== undefined &&
  realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main(process.argv);
}
