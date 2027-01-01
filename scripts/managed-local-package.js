/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SEMVER_VERSION =
  /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?$/u;

export function isValidRuntimeVersion(value) {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > 128 ||
    !SEMVER_VERSION.test(value)
  ) {
    return false;
  }
  const dashIndex = value.indexOf('-');
  const core = dashIndex === -1 ? value : value.slice(0, dashIndex);
  for (const part of core.split('.')) {
    if (Number(part) > Number.MAX_SAFE_INTEGER) return false;
  }
  return true;
}

export function makeDirectoriesOwnerWritableSync(root) {
  let info;
  try {
    info = fs.lstatSync(root);
  } catch {
    return;
  }
  if (!info.isDirectory() || info.isSymbolicLink()) return;
  if ((info.mode & 0o700) !== 0o700) {
    try {
      fs.chmodSync(root, info.mode | 0o700);
    } catch {
      // Leave directories we cannot chmod untouched.
    }
  }
  for (const entry of fs.readdirSync(root)) {
    makeDirectoriesOwnerWritableSync(path.join(root, entry));
  }
}

const DEFAULT_PROTOCOL_VERSION = 1;
const BUNDLED_RUNTIME_MANIFEST_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../packages/serve/src/managed-runtime-manifest.json',
);

function readBundledRuntimeDefaults() {
  if (!fs.existsSync(BUNDLED_RUNTIME_MANIFEST_PATH)) {
    return {
      protocolVersion: DEFAULT_PROTOCOL_VERSION,
      runtimeVersion: undefined,
    };
  }
  const parsed = JSON.parse(
    fs.readFileSync(BUNDLED_RUNTIME_MANIFEST_PATH, 'utf8'),
  );
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    typeof parsed.protocolVersion !== 'number' ||
    !Number.isInteger(parsed.protocolVersion) ||
    parsed.protocolVersion < 1
  ) {
    throw new Error(
      `Invalid protocolVersion in ${BUNDLED_RUNTIME_MANIFEST_PATH}.`,
    );
  }
  const rawRuntimeVersion = parsed.runtimeVersion;
  if (
    rawRuntimeVersion !== null &&
    rawRuntimeVersion !== undefined &&
    !isValidRuntimeVersion(rawRuntimeVersion)
  ) {
    throw new Error(
      `Invalid runtimeVersion in ${BUNDLED_RUNTIME_MANIFEST_PATH}.`,
    );
  }
  return {
    protocolVersion: parsed.protocolVersion,
    runtimeVersion: rawRuntimeVersion ?? undefined,
  };
}

const TARGETS = new Map([
  ['darwin-arm64', ['Darwin', 'aarch64']],
  ['darwin-x64', ['Darwin', 'x86_64']],
  ['linux-arm64', ['Linux', 'aarch64']],
  ['linux-x64', ['Linux', 'x86_64']],
]);

export function copyManagedLocalRuntime({
  destination,
  serverJar,
  jreHome,
  version,
  runtimeVersion,
  protocolVersion,
  target,
  runtime,
}) {
  const defaults = readBundledRuntimeDefaults();
  const effectiveRuntimeVersion =
    runtimeVersion ?? defaults.runtimeVersion ?? version;
  if (!isValidRuntimeVersion(effectiveRuntimeVersion)) {
    throw new Error(
      `Invalid Managed runtime version: ${String(effectiveRuntimeVersion)}.`,
    );
  }
  const effectiveProtocolVersion = protocolVersion ?? defaults.protocolVersion;
  const expected = TARGETS.get(target);
  if (!expected || runtime !== 'node') {
    throw new Error(
      'Managed local packages require native Linux/macOS and the Node runtime.',
    );
  }
  if (
    !Number.isInteger(effectiveProtocolVersion) ||
    effectiveProtocolVersion < 1
  ) {
    throw new Error(
      'Managed local packages require a positive integer protocolVersion.',
    );
  }
  let javaVersion;
  if (jreHome) {
    const release = fs.readFileSync(path.join(jreHome, 'release'), 'utf8');
    const field = (name) =>
      release.match(new RegExp(`^${name}="([^"]+)"$`, 'm'))?.[1];
    javaVersion = field('JAVA_VERSION');
    const architecture = field('OS_ARCH');
    if (
      !/^21(?:[.\-+]|$)/u.test(javaVersion ?? '') ||
      field('OS_NAME') !== expected[0] ||
      (architecture !== expected[1] &&
        !(expected[1] === 'x86_64' && architecture === 'amd64'))
    ) {
      throw new Error(`Managed JRE must be Java 21 for ${target}.`);
    }
    for (const required of ['bin/java', 'lib/modules', 'legal']) {
      if (!fs.existsSync(path.join(jreHome, required))) {
        throw new Error(
          `Managed JRE is missing ${required}; include the complete runtime and licenses.`,
        );
      }
    }
  }
  const jarBytes = fs.readFileSync(serverJar);
  if (jarBytes.subarray(0, 4).toString('hex') !== '504b0304') {
    throw new Error(
      'Managed server input must be the packaged Spring Boot JAR.',
    );
  }
  fs.mkdirSync(destination, { recursive: true });
  fs.copyFileSync(serverJar, path.join(destination, 'server.jar'));
  if (jreHome) {
    const jreDestination = path.join(destination, 'jre');
    fs.cpSync(jreHome, jreDestination, {
      recursive: true,
      dereference: true,
      // Node's native recursive copy can preserve links despite dereference.
      // A filter selects the JavaScript traversal that follows them.
      filter: () => true,
    });
    makeDirectoriesOwnerWritableSync(jreDestination);
  }
  const manifest = {
    schemaVersion: 1,
    cliVersion: version,
    runtimeVersion: effectiveRuntimeVersion,
    protocolVersion: effectiveProtocolVersion,
    target,
    javaMajor: 21,
    javaSource: jreHome ? 'bundled' : 'system',
    javaVersion,
    serverSha256: crypto.createHash('sha256').update(jarBytes).digest('hex'),
  };
  fs.writeFileSync(
    path.join(destination, 'manifest.json'),
    `${JSON.stringify(manifest, null, 2)}\n`,
  );
  return manifest;
}
