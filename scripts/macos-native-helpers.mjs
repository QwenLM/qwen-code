#!/usr/bin/env node

/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Stages and verifies signed + notarized macOS native helper binaries across
 * release.yml's macOS signing job and Linux build/publish jobs (#19692).
 *
 * ponytail: verifies exact SHA-256 identity against the SHA256SUMS written on
 * macos-15 after real Apple codesign + notarytool verification, instead of
 * hand-rolling a Mach-O binary parser on Linux. Stronger (binds to notarized
 * bytes, cannot be spoofed by a fake CMS blob) and zero binary parsing.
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
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  NATIVE_PLATFORM_SPECS,
  NATIVE_VENDOR_TOOLS,
} from './release-packages.mjs';

export const SUMS_FILENAME = 'SHA256SUMS';
const SHA256_RE = /^[0-9a-f]{64}$/;

// Targets whose session-scan requirement landed after the early releases that
// predate NATIVE_PLATFORM_SPECS (e.g. v0.29.4).
const LATE_SESSION_SCAN_TARGETS = new Set(['darwin-x64', 'win32-x64']);

function requiredToolsMap(specs) {
  return Object.fromEntries(
    specs.map((spec) => [spec.id, [...spec.requiredTools]]),
  );
}

function legacyRequiredToolsMap() {
  return requiredToolsMap(
    NATIVE_PLATFORM_SPECS.map((spec) =>
      LATE_SESSION_SCAN_TARGETS.has(spec.id)
        ? {
            ...spec,
            requiredTools: spec.requiredTools.filter(
              (tool) => tool !== 'session-scan',
            ),
          }
        : spec,
    ),
  );
}

// Runs in a step without signing credentials: reads the selected release
// checkout's own tool declaration and returns a plain JSON-serializable map.
// Early releases that load but predate NATIVE_PLATFORM_SPECS use the pre-S3
// table; a missing or broken matrix falls back to this checkout's strict table.
export async function loadReleaseRequiredTools(releaseRoot) {
  const matrixPath = join(
    resolve(releaseRoot),
    'scripts',
    'release-packages.mjs',
  );
  if (!existsSync(matrixPath)) return requiredToolsMap(NATIVE_PLATFORM_SPECS);
  try {
    const loaded = await import(pathToFileURL(matrixPath).href);
    // Only an absent binding in a module that exports something else means an
    // early release: every real pre-matrix release still exports other symbols.
    // A present but malformed export, like a module exporting nothing at all,
    // is a broken matrix and keeps this checkout's strict table.
    if (
      Object.keys(loaded).length > 0 &&
      !Object.hasOwn(loaded, 'NATIVE_PLATFORM_SPECS')
    ) {
      return legacyRequiredToolsMap();
    }
    if (!Array.isArray(loaded.NATIVE_PLATFORM_SPECS)) {
      return requiredToolsMap(NATIVE_PLATFORM_SPECS);
    }
    // An entry declaring no tools at all is contradictory data, so it keeps the
    // strict table too. Unknown tool names stay in the map on purpose: payload
    // validation names them, which beats a silent strict fallback.
    return requiredToolsMap(
      loaded.NATIVE_PLATFORM_SPECS.filter(
        (spec) =>
          spec &&
          typeof spec.id === 'string' &&
          Array.isArray(spec.requiredTools) &&
          spec.requiredTools.length > 0,
      ),
    );
  } catch {
    return requiredToolsMap(NATIVE_PLATFORM_SPECS);
  }
}

// Validates an extracted map against the workflow-pinned targets and tool
// names, so a release payload cannot add paths or tools this workflow does not
// know how to sign.
export function applyRequiredTools(requiredToolsByTarget) {
  if (
    requiredToolsByTarget === null ||
    typeof requiredToolsByTarget !== 'object' ||
    Array.isArray(requiredToolsByTarget)
  ) {
    throw new Error('required tools payload must be a JSON object');
  }
  const knownTargets = new Set(NATIVE_PLATFORM_SPECS.map((spec) => spec.id));
  const knownTools = new Set(NATIVE_VENDOR_TOOLS.map((tool) => tool.tool));
  for (const [id, tools] of Object.entries(requiredToolsByTarget)) {
    if (!knownTargets.has(id)) {
      throw new Error(`required tools payload names unknown target: ${id}`);
    }
    if (
      !Array.isArray(tools) ||
      tools.some((tool) => typeof tool !== 'string')
    ) {
      throw new Error(`required tools for ${id} must be an array of strings`);
    }
    if (tools.length === 0) {
      throw new Error(`required tools for ${id} must name at least one tool`);
    }
    for (const tool of tools) {
      if (!knownTools.has(tool)) {
        throw new Error(`required tools for ${id} names unknown tool: ${tool}`);
      }
    }
  }
  return NATIVE_PLATFORM_SPECS.map((spec) =>
    Object.hasOwn(requiredToolsByTarget, spec.id)
      ? {
          ...spec,
          requiredTools: [...new Set(requiredToolsByTarget[spec.id])],
        }
      : spec,
  );
}

export function parseRequiredToolsJson(raw) {
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('required tools payload is not valid JSON');
  }
  return applyRequiredTools(parsed);
}

export function sha256Buffer(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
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

/**
 * Lists relative paths (under packages/core/vendor) of every shipped macOS
 * helper declared in NATIVE_PLATFORM_SPECS + NATIVE_VENDOR_TOOLS.
 */
export function listMacosNativeHelperPaths(
  vendorDir,
  platformSpecs = NATIVE_PLATFORM_SPECS,
) {
  const root = resolve(vendorDir);
  const paths = [];
  const missing = [];
  for (const spec of platformSpecs) {
    if (spec.os !== 'darwin') continue;
    for (const { tool, binaryName } of NATIVE_VENDOR_TOOLS) {
      const rel = `${tool}/${spec.vendorDir}/${binaryName(spec.os)}`;
      if (existsSync(join(root, rel))) {
        paths.push(rel);
      } else if (spec.requiredTools.includes(tool)) {
        missing.push(rel);
      }
    }
  }
  if (missing.length > 0) {
    throw new Error(
      `required macOS native helper binaries missing under ${root}: ${missing.join(', ')}`,
    );
  }
  if (paths.length === 0) {
    throw new Error(`no macOS native helper binaries found under ${root}`);
  }
  return paths.sort();
}

export function writeHelperChecksums(
  signedDir,
  platformSpecs = NATIVE_PLATFORM_SPECS,
) {
  const root = resolve(signedDir);
  const relPaths = listMacosNativeHelperPaths(root, platformSpecs);
  const lines = relPaths.map(
    (rel) => `${sha256Buffer(readFileSync(join(root, rel)))}  ${rel}`,
  );
  writeFileSync(join(root, SUMS_FILENAME), `${lines.join('\n')}\n`);
  return relPaths;
}

export function readHelperChecksums(signedDir) {
  const sumsPath = join(resolve(signedDir), SUMS_FILENAME);
  if (!existsSync(sumsPath)) {
    throw new Error(`signed macOS helper checksums missing: ${sumsPath}`);
  }
  const map = new Map();
  for (const rawLine of readFileSync(sumsPath, 'utf8').split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = /^([0-9a-f]{64})\s{2}(.+)$/.exec(line);
    if (!match) {
      throw new Error(`malformed ${SUMS_FILENAME} line: ${line}`);
    }
    if (map.has(match[2])) {
      throw new Error(`duplicate ${SUMS_FILENAME} entry: ${match[2]}`);
    }
    map.set(match[2], match[1]);
  }
  if (map.size === 0) {
    throw new Error(`${sumsPath} contains no checksums`);
  }
  return map;
}

export function assertHelperChecksum(buffer, relPath, expectedSums, label) {
  const expected = expectedSums.get(relPath);
  if (!expected || !SHA256_RE.test(expected)) {
    throw new Error(
      `${label}: missing expected signed checksum for ${relPath}`,
    );
  }
  const actual = sha256Buffer(buffer);
  if (actual !== expected) {
    throw new Error(
      `${label}: sha256 mismatch for ${relPath} (${actual} !== ${expected}) — unsigned or tampered macOS helper`,
    );
  }
  return actual;
}

export function applySignedMacosHelpers({
  signedDir,
  vendorDir,
  platformSpecs = NATIVE_PLATFORM_SPECS,
}) {
  const resolvedSigned = resolve(signedDir);
  const resolvedVendor = resolve(vendorDir);
  const expectedSums = readHelperChecksums(resolvedSigned);
  const requiredPaths = listMacosNativeHelperPaths(
    resolvedVendor,
    platformSpecs,
  );

  for (const rel of requiredPaths) {
    const src = join(resolvedSigned, rel);
    if (!existsSync(src)) {
      throw new Error(`signed macOS helper binary missing: ${src}`);
    }
    assertHelperChecksum(readFileSync(src), rel, expectedSums, rel);
    const dest = join(resolvedVendor, rel);
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(src, dest);
    if (process.platform !== 'win32') {
      chmodSync(dest, 0o755);
    }
  }
  return requiredPaths;
}

export function verifyStandaloneDarwinArchives({
  standaloneDir,
  signedDir,
  platformSpecs = NATIVE_PLATFORM_SPECS,
}) {
  const resolvedDir = resolve(standaloneDir);
  if (!existsSync(resolvedDir)) {
    throw new Error(`standalone archive directory missing: ${resolvedDir}`);
  }
  const expectedSums = readHelperChecksums(signedDir);
  const darwinSpecs = platformSpecs.filter((spec) => spec.os === 'darwin');
  const archives = readdirSync(resolvedDir)
    .filter((name) => /-darwin-(?:arm64|x64)(?:-[^.]+)?\.tar\.gz$/.test(name))
    .sort();

  const coveredArches = new Set();
  const verified = [];
  const problems = [];

  for (const archiveName of archives) {
    const arch = /-darwin-(arm64|x64)(?:-[^.]+)?\.tar\.gz$/.exec(
      archiveName,
    )[1];
    const spec = darwinSpecs.find((entry) => entry.cpu === arch);
    if (!spec) continue;
    coveredArches.add(arch);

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
      const rel = `${tool}/${spec.vendorDir}/${binaryName(spec.os)}`;
      const suffix = `/lib/vendor/${rel}`;
      const match = entries.find(
        (entry) => entry === `lib/vendor/${rel}` || entry.endsWith(suffix),
      );
      if (!match) {
        if (spec.requiredTools.includes(tool)) {
          problems.push(
            `${archiveName}: missing required helper lib/vendor/${rel}`,
          );
        }
        continue;
      }
      try {
        const buffer = extractTarEntryBuffer(archivePath, match);
        assertHelperChecksum(
          buffer,
          rel,
          expectedSums,
          `${archiveName}:${match}`,
        );
        verified.push(`${archiveName}:${rel}`);
      } catch (error) {
        problems.push(error instanceof Error ? error.message : String(error));
      }
    }
  }

  for (const spec of darwinSpecs) {
    if (!coveredArches.has(spec.cpu)) {
      problems.push(
        `missing standalone archive for darwin-${spec.cpu} under ${resolvedDir}`,
      );
    }
  }
  if (problems.length > 0) {
    throw new Error(
      [
        `macOS standalone archive signing verification failed (${resolvedDir})`,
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

async function main(argv) {
  const [command, ...rest] = argv.slice(2);
  try {
    if (command === 'required-tools') {
      const releaseRoot = parseFlag(rest, '--release-root');
      if (!releaseRoot) {
        throw new Error('required-tools requires --release-root');
      }
      const requiredTools = await loadReleaseRequiredTools(releaseRoot);
      process.stdout.write(`required_tools=${JSON.stringify(requiredTools)}\n`);
      return;
    }
    const requiredToolsJson =
      parseFlag(rest, '--required-tools-json') ||
      process.env.QWEN_RELEASE_REQUIRED_TOOLS ||
      '';
    const releaseRoot =
      parseFlag(rest, '--release-root') || process.env.QWEN_RELEASE_ROOT || '';
    const platformSpecs = requiredToolsJson
      ? parseRequiredToolsJson(requiredToolsJson)
      : releaseRoot
        ? applyRequiredTools(await loadReleaseRequiredTools(releaseRoot))
        : NATIVE_PLATFORM_SPECS;
    if (command === 'list') {
      const vendorDir = parseFlag(rest, '--vendor-dir', 'packages/core/vendor');
      for (const rel of listMacosNativeHelperPaths(vendorDir, platformSpecs)) {
        process.stdout.write(`${rel}\n`);
      }
      return;
    }
    if (command === 'write-sums') {
      const signedDir = parseFlag(rest, '--signed-dir');
      if (!signedDir) throw new Error('write-sums requires --signed-dir');
      const written = writeHelperChecksums(signedDir, platformSpecs);
      process.stdout.write(
        `ok: wrote ${SUMS_FILENAME} for ${written.length} signed macOS helpers\n`,
      );
      return;
    }
    if (command === 'apply') {
      const signedDir = parseFlag(rest, '--signed-dir');
      const vendorDir = parseFlag(rest, '--vendor-dir', 'packages/core/vendor');
      if (!signedDir) throw new Error('apply requires --signed-dir');
      const applied = applySignedMacosHelpers({
        signedDir,
        vendorDir,
        platformSpecs,
      });
      process.stdout.write(
        `ok: applied ${applied.length} verified macOS helpers into ${vendorDir}\n`,
      );
      return;
    }
    if (command === 'verify-standalone') {
      const standaloneDir = parseFlag(rest, '--dir', 'dist/standalone');
      const signedDir = parseFlag(
        rest,
        '--signed-dir',
        process.env.QWEN_MACOS_HELPERS_DIR ?? '',
      );
      if (!signedDir) {
        throw new Error('verify-standalone requires --signed-dir');
      }
      const verified = verifyStandaloneDarwinArchives({
        standaloneDir,
        signedDir,
        platformSpecs,
      });
      process.stdout.write(
        `ok: verified ${verified.length} signed macOS helper binaries across standalone archives\n`,
      );
      return;
    }
    throw new Error(
      'usage: node scripts/macos-native-helpers.mjs <list|write-sums|apply|verify-standalone|required-tools> [options]',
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
