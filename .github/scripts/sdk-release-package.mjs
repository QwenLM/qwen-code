/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// Kept inline (pinned by parity test against scripts/release-packages.mjs)
// because release-sdk.yml fetches this helper as a single standalone file.
export const REQUIRED_SDK_NATIVE_BINARIES = [
  {
    packageName: '@qwen-code/native-linux-x64',
    tool: 'ripgrep',
    path: 'dist/cli/vendor/ripgrep/x64-linux/rg',
    unix: true,
  },
  {
    packageName: '@qwen-code/native-linux-x64',
    tool: 'session-scan',
    path: 'dist/cli/vendor/session-scan/x64-linux/qwen-session-scan',
    unix: true,
  },
  {
    packageName: '@qwen-code/native-linux-x64',
    tool: 'landlock-run',
    path: 'dist/cli/vendor/landlock-run/x64-linux/qwen-landlock-run',
    unix: true,
  },
  {
    packageName: '@qwen-code/native-linux-arm64',
    tool: 'ripgrep',
    path: 'dist/cli/vendor/ripgrep/arm64-linux/rg',
    unix: true,
  },
  {
    packageName: '@qwen-code/native-linux-arm64',
    tool: 'session-scan',
    path: 'dist/cli/vendor/session-scan/arm64-linux/qwen-session-scan',
    unix: true,
  },
  {
    packageName: '@qwen-code/native-linux-arm64',
    tool: 'landlock-run',
    path: 'dist/cli/vendor/landlock-run/arm64-linux/qwen-landlock-run',
    unix: true,
  },
  {
    packageName: '@qwen-code/native-linux-riscv64',
    tool: 'session-scan',
    path: 'dist/cli/vendor/session-scan/riscv64-linux/qwen-session-scan',
    unix: true,
  },
  {
    packageName: '@qwen-code/native-darwin-arm64',
    tool: 'ripgrep',
    path: 'dist/cli/vendor/ripgrep/arm64-darwin/rg',
    unix: true,
  },
  {
    packageName: '@qwen-code/native-darwin-arm64',
    tool: 'session-scan',
    path: 'dist/cli/vendor/session-scan/arm64-darwin/qwen-session-scan',
    unix: true,
  },
  {
    packageName: '@qwen-code/native-darwin-x64',
    tool: 'ripgrep',
    path: 'dist/cli/vendor/ripgrep/x64-darwin/rg',
    unix: true,
  },
  {
    packageName: '@qwen-code/native-darwin-x64',
    tool: 'session-scan',
    path: 'dist/cli/vendor/session-scan/x64-darwin/qwen-session-scan',
    unix: true,
  },
  {
    packageName: '@qwen-code/native-win32-x64',
    tool: 'ripgrep',
    path: 'dist/cli/vendor/ripgrep/x64-win32/rg.exe',
    unix: false,
  },
  {
    packageName: '@qwen-code/native-win32-x64',
    tool: 'session-scan',
    path: 'dist/cli/vendor/session-scan/x64-win32/qwen-session-scan.exe',
    unix: false,
  },
];

const KNOWN_SPLIT_NATIVE_PACKAGES = new Set(
  REQUIRED_SDK_NATIVE_BINARIES.map((entry) => entry.packageName),
);

const CORE_SPLIT_NATIVE_PACKAGES = new Set(
  REQUIRED_SDK_NATIVE_BINARIES.filter((entry) => entry.tool === 'ripgrep').map(
    (entry) => entry.packageName,
  ),
);

const REQUIRED_BINARIES_SIDECAR = 'required-native-binaries.json';

// Inline mirror of nativeToolShipsAtVersion in scripts/release-packages.mjs
// (pinned by the alignment test): session-scan reaches the Intel Mac and
// Windows targets in 0.30.10, so published CLI packages before that ship
// ripgrep only on those two platforms. Bump this floor alongside the original
// if another stable release ships first.
const SESSION_SCAN_LATE_VENDOR_DIRS = new Set(['x64-darwin', 'x64-win32']);
const SESSION_SCAN_LATE_MIN_CORE = [0, 30, 10];

function nativeToolShipsAtVersion(tool, vendorDir, cliVersion) {
  if (
    tool !== 'session-scan' ||
    !SESSION_SCAN_LATE_VENDOR_DIRS.has(vendorDir)
  ) {
    return true;
  }
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(String(cliVersion ?? '').trim());
  if (!match) return false;
  const core = [Number(match[1]), Number(match[2]), Number(match[3])];
  for (let i = 0; i < SESSION_SCAN_LATE_MIN_CORE.length; i += 1) {
    if (core[i] !== SESSION_SCAN_LATE_MIN_CORE[i]) {
      return core[i] > SESSION_SCAN_LATE_MIN_CORE[i];
    }
  }
  return true;
}

// Paths are pinned to dist/cli/vendor/<tool>/<vendorDir>/<leaf> by the
// alignment test against scripts/release-packages.mjs.
const vendorDirOf = (entry) => entry.path.split('/')[4];

function collectSplitManifestBinaries(manifestPath, { strict = true } = {}) {
  if (!existsSync(manifestPath)) return null;
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new Error(`${manifestPath} must be a JSON object`);
  }
  const optionalDeps = manifest.optionalDependencies;
  if (optionalDeps === undefined) {
    return null;
  }
  if (
    !optionalDeps ||
    typeof optionalDeps !== 'object' ||
    Array.isArray(optionalDeps)
  ) {
    throw new Error(`${manifestPath} optionalDependencies must be an object`);
  }
  const declared = new Set(
    Object.keys(optionalDeps).filter((name) =>
      name.startsWith('@qwen-code/native-'),
    ),
  );
  if (declared.size === 0) return null;
  if (strict) {
    const unknown = [...declared].filter(
      (name) => !KNOWN_SPLIT_NATIVE_PACKAGES.has(name),
    );
    if (unknown.length > 0) {
      throw new Error(
        `Unexpected native optionalDependency in ${manifestPath}: ${unknown.sort().join(', ')}`,
      );
    }
  }
  return REQUIRED_SDK_NATIVE_BINARIES.filter(
    (entry) =>
      (CORE_SPLIT_NATIVE_PACKAGES.has(entry.packageName) ||
        declared.has(entry.packageName)) &&
      nativeToolShipsAtVersion(
        entry.tool,
        vendorDirOf(entry),
        manifest.version,
      ),
  ).map(({ path, unix }) => ({ path, unix }));
}

export function inferRequiredToolsFromVersion(cliVersion) {
  const tools = ['ripgrep'];
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-(.+))?$/.exec(
    String(cliVersion ?? '').trim(),
  );
  if (!match) {
    return tools;
  }
  const [, majorStr, minorStr, patchStr, prerelease = ''] = match;
  const major = Number(majorStr);
  const minor = Number(minorStr);
  const patch = Number(patchStr);
  const atLeast = (a, b, c) =>
    major > a || (major === a && (minor > b || (minor === b && patch >= c)));

  // landlock-run (x64-linux + arm64-linux) first shipped in v0.24.7.
  if (atLeast(0, 24, 7)) {
    tools.push('landlock-run');
  }
  if (atLeast(0, 29, 5)) {
    tools.push('session-scan');
  } else if (major === 0 && minor === 29 && patch === 4) {
    // session-scan landed in 0.29.4 on 2026-12-03; earlier 0.29.4 nightlies
    // predated it, while stable 0.29.4 and 20261203+ prereleases include it.
    const nightlyDate = /^nightly\.(\d{8})\b/.exec(prerelease)?.[1];
    if (!nightlyDate || nightlyDate >= '20261203') {
      tools.push('session-scan');
    }
  }
  return tools;
}

function inferRequiredBinariesFromVersion(cliVersion) {
  const tools = new Set(inferRequiredToolsFromVersion(cliVersion));
  return REQUIRED_SDK_NATIVE_BINARIES.filter(
    (entry) =>
      CORE_SPLIT_NATIVE_PACKAGES.has(entry.packageName) &&
      tools.has(entry.tool) &&
      nativeToolShipsAtVersion(entry.tool, vendorDirOf(entry), cliVersion),
  ).map(({ path, unix }) => ({ path, unix }));
}

function collectLegacySourceBinaries(sourceVendorDir) {
  const required = [];
  for (const entry of REQUIRED_SDK_NATIVE_BINARIES) {
    if (entry.tool === 'ripgrep') {
      required.push({ path: entry.path, unix: entry.unix });
      continue;
    }
    const vendorRel = entry.path.replace(/^dist\/cli\/vendor\//, '');
    if (existsSync(join(sourceVendorDir, vendorRel))) {
      required.push({ path: entry.path, unix: entry.unix });
    }
  }
  return required;
}

export function detectRequiredSdkNativeBinaries(
  sdkDirectory,
  cliVersion,
  cliPackagePath = process.env.CLI_PACKAGE_PATH,
) {
  if (cliPackagePath && existsSync(cliPackagePath)) {
    // External npm CLI packages in npm_latest mode may be newer than a
    // checked-out release branch and include additive future platforms already
    // verified and merged by release-sdk.yml.
    const splitBinaries = collectSplitManifestBinaries(
      join(cliPackagePath, 'package.json'),
      { strict: false },
    );
    if (splitBinaries) {
      return splitBinaries;
    }
    return collectLegacySourceBinaries(join(cliPackagePath, 'vendor'));
  }

  const coreVendorDir = resolve(sdkDirectory, '..', 'core', 'vendor');
  if (existsSync(coreVendorDir)) {
    const sourceBinaries = collectLegacySourceBinaries(coreVendorDir);
    const splitBinaries = collectSplitManifestBinaries(
      resolve(sdkDirectory, '..', '..', 'dist', 'package.json'),
    );
    if (splitBinaries) {
      const requiredPaths = new Set([
        ...sourceBinaries.map((entry) => entry.path),
        ...splitBinaries.map((entry) => entry.path),
      ]);
      return REQUIRED_SDK_NATIVE_BINARIES.filter((entry) =>
        requiredPaths.has(entry.path),
      ).map(({ path, unix }) => ({ path, unix }));
    }
    return sourceBinaries;
  }

  return inferRequiredBinariesFromVersion(cliVersion);
}

function listTarEntryPermissions(tarball) {
  const entries = new Map();
  const output = execFileSync('tar', ['-tvzf', tarball], { encoding: 'utf8' });
  for (const line of output.split('\n')) {
    if (line[0] !== '-') continue;
    const name = line.trim().split(/\s+/).pop();
    if (name !== undefined) {
      entries.set(name, line.slice(0, 10));
    }
  }
  return entries;
}

function readSidecarRequiredBinaries(tarball) {
  const sidecarPath = join(dirname(tarball), REQUIRED_BINARIES_SIDECAR);
  if (!existsSync(sidecarPath)) return null;
  const parsed = JSON.parse(readFileSync(sidecarPath, 'utf8'));
  if (
    !Array.isArray(parsed) ||
    !parsed.every(
      (entry) =>
        entry &&
        typeof entry.path === 'string' &&
        typeof entry.unix === 'boolean',
    )
  ) {
    throw new Error(`Invalid ${REQUIRED_BINARIES_SIDECAR} manifest`);
  }
  return parsed;
}

export function validateSdkTarball(tarball, version, cliVersion, options = {}) {
  const read = (file) =>
    execFileSync('tar', ['-xOf', tarball, `package/${file}`], {
      encoding: 'utf8',
    });
  const manifest = JSON.parse(read('package.json'));
  if (manifest.name !== '@qwen-code/sdk' || manifest.version !== version) {
    throw new Error('SDK tarball name/version does not match the release');
  }
  const files = new Set(
    execFileSync('tar', ['-tzf', tarball], { encoding: 'utf8' })
      .trim()
      .split('\n'),
  );
  const byPath = new Map();
  // Ripgrep is always required on every CLI version.
  for (const entry of REQUIRED_SDK_NATIVE_BINARIES) {
    if (entry.tool === 'ripgrep') {
      byPath.set(entry.path, { path: entry.path, unix: entry.unix });
    }
  }
  const expectedList =
    options.requiredBinaries ??
    readSidecarRequiredBinaries(tarball) ??
    inferRequiredBinariesFromVersion(cliVersion);
  for (const entry of expectedList) {
    byPath.set(entry.path, { path: entry.path, unix: entry.unix });
  }
  // Any known native binary shipped inside the tarball must also keep its
  // POSIX exec bit, even if not inferred from cliVersion alone.
  for (const entry of REQUIRED_SDK_NATIVE_BINARIES) {
    if (files.has(`package/${entry.path}`)) {
      byPath.set(entry.path, { path: entry.path, unix: entry.unix });
    }
  }
  const requiredBinaries = [...byPath.values()];

  const targets = (value) =>
    typeof value === 'string'
      ? [value]
      : Object.values(value ?? {}).flatMap(targets);
  for (const file of [
    'dist/cli/cli.js',
    'dist/BUNDLED_CLI_VERSION',
    ...requiredBinaries.map((entry) => entry.path),
    ...targets(manifest.exports),
    ...targets(manifest.bin),
  ]) {
    if (!files.has(`package/${file.replace(/^\.\//, '')}`))
      throw new Error(`SDK tarball is missing ${file}`);
  }
  if (process.platform !== 'win32') {
    const perms = listTarEntryPermissions(tarball);
    for (const entry of requiredBinaries) {
      if (!entry.unix) continue;
      const mode = perms.get(`package/${entry.path}`);
      if (!mode || !/^-[r-][w-]x[r-][w-]x[r-][w-]x/.test(mode)) {
        throw new Error(
          `SDK tarball native binary lacks exec bits (${mode ?? 'missing'}): ${entry.path}`,
        );
      }
    }
  }
  if (read('dist/BUNDLED_CLI_VERSION').trim() !== cliVersion)
    throw new Error('Bundled CLI version does not match');
  return manifest;
}

export function packSdk(sdkDirectory, destination, version, cliVersion) {
  mkdirSync(destination, { recursive: true });
  const requiredBinaries = detectRequiredSdkNativeBinaries(
    sdkDirectory,
    cliVersion,
  );
  const output = execFileSync(
    'npm',
    [
      'pack',
      '--ignore-scripts',
      '--json',
      '--pack-destination',
      resolve(destination),
    ],
    { cwd: sdkDirectory, encoding: 'utf8' },
  );
  const [{ filename }] = JSON.parse(output);
  const tarball = join(destination, filename);
  validateSdkTarball(tarball, version, cliVersion, { requiredBinaries });
  renameSync(tarball, join(destination, 'sdk.tgz'));
  writeFileSync(
    join(destination, REQUIRED_BINARIES_SIDECAR),
    JSON.stringify(requiredBinaries, null, 2) + '\n',
  );
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  const [command, directory, version, cliVersion] = process.argv.slice(2);
  if (command === 'pack')
    packSdk('packages/sdk-typescript', directory, version, cliVersion);
  else if (command === 'validate')
    validateSdkTarball(join(directory, 'sdk.tgz'), version, cliVersion);
  else throw new Error('Expected pack or validate');
}
