#!/usr/bin/env node

/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SHA_RE = /^[0-9a-f]{40}$/u;
const SHA256_RE = /^[0-9a-f]{64}$/u;
const TARGET_RE = /^[a-z0-9][a-z0-9-]*$/u;
const VERSION_RE =
  /^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u;
const RUNTIME_TARGETS = new Set([
  'darwin-arm64',
  'darwin-x64',
  'linux-arm64',
  'linux-x64',
  'win32-x64',
]);

function fail(message) {
  throw new Error(message);
}

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  const buffer = Buffer.allocUnsafe(64 * 1024);
  const fd = fs.openSync(filePath, 'r');
  try {
    let bytesRead = 0;
    while ((bytesRead = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) {
      hash.update(buffer.subarray(0, bytesRead));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

function validateSafeFilename(name, context) {
  if (
    !name ||
    name === '.' ||
    name === '..' ||
    name.startsWith('-') ||
    name.includes('/') ||
    name.includes('\\') ||
    name.includes('\0') ||
    name.includes('\r') ||
    name.includes('\n')
  ) {
    fail(`Unsafe filename in ${context}: ${JSON.stringify(name)}`);
  }
}

function validateReleaseMetadata({ sha, version, tag, requireSha = true }) {
  if (requireSha || sha !== undefined) {
    if (typeof sha !== 'string' || !SHA_RE.test(sha)) {
      fail(`Expected 40-hex commit SHA, got ${JSON.stringify(sha)}`);
    }
  }
  if (typeof version !== 'string' || !VERSION_RE.test(version)) {
    fail(`Expected SemVer version, got ${JSON.stringify(version)}`);
  }
  if (tag !== undefined) {
    const expectedTag = `desktop-v${version}`;
    if (tag !== expectedTag) {
      fail(`Expected tag ${expectedTag}, got ${JSON.stringify(tag)}`);
    }
  }
}

function assertRegularDirectory(dirPath, label) {
  let stat;
  try {
    stat = fs.lstatSync(dirPath);
  } catch {
    fail(`${label} directory does not exist: ${dirPath}`);
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    fail(`${label} path must be a real directory (not a symlink): ${dirPath}`);
  }
}

function assertRegularFile(filePath, label) {
  let stat;
  try {
    stat = fs.lstatSync(filePath);
  } catch {
    fail(`Missing ${label}: ${filePath}`);
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    fail(`${label} must be a regular file (not a symlink): ${filePath}`);
  }
  return stat;
}

export function createManifest({ dir, outDir, target, sha, version, tag }) {
  if (typeof target !== 'string' || !TARGET_RE.test(target)) {
    fail(`Invalid target identifier: ${JSON.stringify(target)}`);
  }
  validateReleaseMetadata({ sha, version, tag, requireSha: true });
  assertRegularDirectory(dir, 'Assets');

  const entries = fs.readdirSync(dir).sort();
  if (entries.length === 0) {
    fail(`Refusing to create empty manifest for ${target}: ${dir}`);
  }

  const files = [];
  for (const name of entries) {
    validateSafeFilename(name, `assets directory (${target})`);
    const fullPath = path.join(dir, name);
    const stat = assertRegularFile(fullPath, `asset ${name}`);
    files.push({
      name,
      sha256: sha256File(fullPath),
      size: stat.size,
    });
  }

  fs.mkdirSync(outDir, { recursive: true });
  assertRegularDirectory(outDir, 'Manifest output');

  const checksumLines = files.map((file) => `${file.sha256}  ${file.name}`);
  const checksumPath = path.join(outDir, `SHA256SUMS-${target}.txt`);
  const metadataPath = path.join(outDir, `metadata-${target}.json`);

  fs.writeFileSync(checksumPath, `${checksumLines.join('\n')}\n`, 'utf8');
  fs.writeFileSync(
    metadataPath,
    `${JSON.stringify(
      {
        schemaVersion: 1,
        sha,
        version,
        tag,
        target,
        files,
      },
      null,
      2,
    )}\n`,
    'utf8',
  );

  return { checksumPath, metadataPath, files };
}

function parseChecksumFile(filePath) {
  const raw = fs.readFileSync(filePath, 'utf8');
  const lines = raw.split(/\r?\n/u);
  if (lines.at(-1) === '') {
    lines.pop();
  }
  if (lines.length === 0) {
    fail(`Empty checksum manifest: ${filePath}`);
  }
  const parsed = [];
  const seen = new Set();
  for (const line of lines) {
    const match = /^([0-9a-f]{64}) {2}([^\r\n]+)$/u.exec(line);
    if (!match) {
      fail(`Malformed SHA256SUMS line in ${filePath}: ${JSON.stringify(line)}`);
    }
    const [, sha256, name] = match;
    validateSafeFilename(name, filePath);
    if (seen.has(name)) {
      fail(`Duplicate entry ${name} in ${filePath}`);
    }
    seen.add(name);
    parsed.push({ name, sha256 });
  }
  return parsed;
}

export function verifyManifests({
  assetsDir,
  manifestsDir,
  expectedTargets,
  sha,
  version,
  tag,
}) {
  validateReleaseMetadata({
    sha,
    version,
    tag,
    requireSha: sha !== undefined,
  });
  assertRegularDirectory(assetsDir, 'Assets');
  assertRegularDirectory(manifestsDir, 'Manifests');

  if (!Array.isArray(expectedTargets) || expectedTargets.length === 0) {
    fail('Expected at least one target in --expected-targets');
  }
  const uniqueTargets = new Set();
  for (const target of expectedTargets) {
    if (!TARGET_RE.test(target)) {
      fail(`Invalid expected target: ${JSON.stringify(target)}`);
    }
    if (uniqueTargets.has(target)) {
      fail(`Duplicate expected target: ${target}`);
    }
    uniqueTargets.add(target);
  }

  const allowedManifestFiles = new Set();
  for (const target of uniqueTargets) {
    allowedManifestFiles.add(`SHA256SUMS-${target}.txt`);
    allowedManifestFiles.add(`metadata-${target}.json`);
  }

  const manifestEntries = fs.readdirSync(manifestsDir).sort();
  for (const entry of manifestEntries) {
    validateSafeFilename(entry, 'manifests directory');
    assertRegularFile(path.join(manifestsDir, entry), `manifest ${entry}`);
    if (!allowedManifestFiles.has(entry)) {
      fail(`Unexpected file in manifests directory: ${entry}`);
    }
  }
  for (const expectedFile of allowedManifestFiles) {
    if (!manifestEntries.includes(expectedFile)) {
      fail(`Missing expected manifest file: ${expectedFile}`);
    }
  }

  let resolvedSha = sha;
  const expectedAssets = new Map();

  for (const target of [...uniqueTargets].sort()) {
    const metadataPath = path.join(manifestsDir, `metadata-${target}.json`);
    const checksumPath = path.join(manifestsDir, `SHA256SUMS-${target}.txt`);
    let metadata;
    try {
      metadata = JSON.parse(fs.readFileSync(metadataPath, 'utf8'));
    } catch (error) {
      fail(
        `Invalid JSON in ${metadataPath}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (
      !metadata ||
      typeof metadata !== 'object' ||
      metadata.schemaVersion !== 1
    ) {
      fail(`Unsupported metadata schema in ${metadataPath}`);
    }
    if (metadata.target !== target) {
      fail(
        `Metadata target mismatch in ${metadataPath}: expected ${target}, got ${metadata.target}`,
      );
    }
    if (metadata.version !== version) {
      fail(
        `Metadata version mismatch in ${metadataPath}: expected ${version}, got ${metadata.version}`,
      );
    }
    if (metadata.tag !== tag) {
      fail(
        `Metadata tag mismatch in ${metadataPath}: expected ${tag}, got ${metadata.tag}`,
      );
    }
    if (typeof metadata.sha !== 'string' || !SHA_RE.test(metadata.sha)) {
      fail(`Invalid metadata sha in ${metadataPath}`);
    }
    if (resolvedSha === undefined) {
      resolvedSha = metadata.sha;
    } else if (metadata.sha !== resolvedSha) {
      fail(
        `Metadata commit SHA mismatch in ${metadataPath}: expected ${resolvedSha}, got ${metadata.sha}`,
      );
    }
    if (!Array.isArray(metadata.files) || metadata.files.length === 0) {
      fail(`Metadata files list is empty in ${metadataPath}`);
    }

    const checksumEntries = parseChecksumFile(checksumPath);
    if (checksumEntries.length !== metadata.files.length) {
      fail(`File count mismatch between ${checksumPath} and ${metadataPath}`);
    }

    const checksumByName = new Map(
      checksumEntries.map((entry) => [entry.name, entry.sha256]),
    );
    const targetSeen = new Set();
    for (const file of metadata.files) {
      if (
        !file ||
        typeof file !== 'object' ||
        typeof file.name !== 'string' ||
        typeof file.sha256 !== 'string' ||
        !SHA256_RE.test(file.sha256) ||
        typeof file.size !== 'number' ||
        !Number.isInteger(file.size) ||
        file.size < 0
      ) {
        fail(`Invalid file entry in ${metadataPath}`);
      }
      validateSafeFilename(file.name, metadataPath);
      if (targetSeen.has(file.name)) {
        fail(`Duplicate file entry ${file.name} in ${metadataPath}`);
      }
      targetSeen.add(file.name);
      if (checksumByName.get(file.name) !== file.sha256) {
        fail(
          `Digest mismatch between ${checksumPath} and ${metadataPath} for ${file.name}`,
        );
      }
      const existing = expectedAssets.get(file.name);
      if (existing) {
        if (existing.sha256 !== file.sha256 || existing.size !== file.size) {
          fail(
            `Conflicting asset digest across targets for ${file.name} (${existing.target} vs ${target})`,
          );
        }
      } else {
        expectedAssets.set(file.name, {
          target,
          sha256: file.sha256,
          size: file.size,
        });
      }
    }
  }

  const actualEntries = fs.readdirSync(assetsDir).sort();
  for (const name of actualEntries) {
    validateSafeFilename(name, 'assets directory');
    const fullPath = path.join(assetsDir, name);
    const stat = assertRegularFile(fullPath, `asset ${name}`);
    const expected = expectedAssets.get(name);
    if (!expected) {
      fail(`Unexpected unverified file in assets directory: ${name}`);
    }
    if (stat.size !== expected.size) {
      fail(
        `Asset size mismatch for ${name}: expected ${expected.size}, got ${stat.size}`,
      );
    }
    const actualSha256 = sha256File(fullPath);
    if (actualSha256 !== expected.sha256) {
      fail(
        `Asset SHA-256 mismatch for ${name}: expected ${expected.sha256}, got ${actualSha256}`,
      );
    }
  }

  for (const name of expectedAssets.keys()) {
    if (!actualEntries.includes(name)) {
      fail(`Missing verified asset file: ${name}`);
    }
  }

  return {
    fileCount: expectedAssets.size,
    targetCount: uniqueTargets.size,
    sha: resolvedSha,
  };
}

function walkRuntimeFiles(rootDir, currentDir = rootDir, files = []) {
  for (const entry of fs.readdirSync(currentDir).sort()) {
    if (entry === '.' || entry === '..') {
      fail(`Unexpected directory entry in runtime: ${entry}`);
    }
    const fullPath = path.join(currentDir, entry);
    const stat = fs.lstatSync(fullPath);
    if (stat.isSymbolicLink()) {
      fail(`Symlinks are not allowed inside desktop runtime: ${fullPath}`);
    }
    if (stat.isDirectory()) {
      walkRuntimeFiles(rootDir, fullPath, files);
    } else if (stat.isFile()) {
      const relative = path
        .relative(rootDir, fullPath)
        .split(path.sep)
        .join('/');
      files.push({ fullPath, relative });
    } else {
      fail(`Unsupported file type inside desktop runtime: ${fullPath}`);
    }
  }
  return files;
}

export function verifyRuntime({ runtimeDir, sha, version, target }) {
  validateReleaseMetadata({ sha, version, requireSha: true });
  if (!RUNTIME_TARGETS.has(target)) {
    fail(`Unsupported desktop runtime target: ${JSON.stringify(target)}`);
  }
  assertRegularDirectory(runtimeDir, 'Runtime');

  const manifestPath = path.join(runtimeDir, 'manifest.json');
  const checksumsPath = path.join(runtimeDir, 'checksums.json');
  assertRegularFile(manifestPath, 'runtime manifest.json');
  assertRegularFile(checksumsPath, 'runtime checksums.json');

  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  if (manifest.qwenCodeCommit !== sha) {
    fail(
      `Runtime commit mismatch: expected ${sha}, got ${manifest.qwenCodeCommit}`,
    );
  }
  if (manifest.desktopVersion !== version) {
    fail(
      `Runtime desktopVersion mismatch: expected ${version}, got ${manifest.desktopVersion}`,
    );
  }
  if (manifest.target !== target) {
    fail(`Runtime target mismatch: expected ${target}, got ${manifest.target}`);
  }

  const checksums = JSON.parse(fs.readFileSync(checksumsPath, 'utf8'));
  if (
    !checksums ||
    typeof checksums !== 'object' ||
    Array.isArray(checksums) ||
    Object.keys(checksums).length === 0
  ) {
    fail('Runtime checksums.json must be a non-empty JSON object');
  }

  for (const [relative, digest] of Object.entries(checksums)) {
    if (
      !relative ||
      relative.startsWith('/') ||
      relative.includes('\\') ||
      relative
        .split('/')
        .some((part) => part === '' || part === '.' || part === '..')
    ) {
      fail(
        `Unsafe relative path in checksums.json: ${JSON.stringify(relative)}`,
      );
    }
    if (typeof digest !== 'string' || !SHA256_RE.test(digest)) {
      fail(`Invalid SHA-256 digest in checksums.json for ${relative}`);
    }
  }

  const diskFiles = walkRuntimeFiles(runtimeDir);
  const seen = new Set();
  for (const { fullPath, relative } of diskFiles) {
    if (relative === 'checksums.json') continue;
    if (!Object.prototype.hasOwnProperty.call(checksums, relative)) {
      fail(`Unexpected unchecksummed file in desktop runtime: ${relative}`);
    }
    seen.add(relative);
    const actualSha256 = sha256File(fullPath);
    if (actualSha256 !== checksums[relative]) {
      fail(
        `Runtime file digest mismatch for ${relative}: expected ${checksums[relative]}, got ${actualSha256}`,
      );
    }
  }

  for (const expectedRelative of Object.keys(checksums)) {
    if (!seen.has(expectedRelative)) {
      fail(
        `Missing runtime file listed in checksums.json: ${expectedRelative}`,
      );
    }
  }

  return { fileCount: seen.size };
}

function parseOptions(args) {
  const options = {};
  for (let i = 0; i < args.length; i += 2) {
    const flag = args[i];
    const value = args[i + 1];
    if (!flag?.startsWith('--') || value === undefined) {
      fail(`Invalid arguments near ${JSON.stringify(flag)}`);
    }
    options[flag.slice(2)] = value;
  }
  return options;
}

function main(argv) {
  const [command, ...rest] = argv;
  const options = parseOptions(rest);
  if (command === 'create') {
    const result = createManifest({
      dir: options.dir,
      outDir: options['out-dir'],
      target: options.target,
      sha: options.sha,
      version: options.version,
      tag: options.tag,
    });
    console.log(
      `Created manifest for ${options.target}: ${result.files.length} file(s)`,
    );
    return;
  }
  if (command === 'verify') {
    const expectedTargets = String(options['expected-targets'] ?? '')
      .split(',')
      .map((entry) => entry.trim())
      .filter(Boolean);
    const result = verifyManifests({
      assetsDir: options['assets-dir'],
      manifestsDir: options['manifests-dir'],
      expectedTargets,
      sha: options.sha || undefined,
      version: options.version,
      tag: options.tag,
    });
    console.log(
      `Verified ${result.fileCount} file(s) across ${result.targetCount} target(s) for ${options.tag} (${result.sha})`,
    );
    return;
  }
  if (command === 'verify-runtime') {
    const result = verifyRuntime({
      runtimeDir: options['runtime-dir'],
      sha: options.sha,
      version: options.version,
      target: options.target,
    });
    console.log(
      `Verified desktop runtime (${options.target}, ${result.fileCount} file(s)) for ${options.version} (${options.sha})`,
    );
    return;
  }
  fail(
    `Unknown command ${JSON.stringify(command)}; expected create, verify, or verify-runtime`,
  );
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(
      `::error::${error instanceof Error ? error.message : String(error)}`,
    );
    process.exitCode = 1;
  }
}
