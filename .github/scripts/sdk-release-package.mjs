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
  { tool: 'ripgrep', path: 'dist/cli/vendor/ripgrep/x64-linux/rg', unix: true },
  {
    tool: 'session-scan',
    path: 'dist/cli/vendor/session-scan/x64-linux/qwen-session-scan',
    unix: true,
  },
  {
    tool: 'landlock-run',
    path: 'dist/cli/vendor/landlock-run/x64-linux/qwen-landlock-run',
    unix: true,
  },
  {
    tool: 'ripgrep',
    path: 'dist/cli/vendor/ripgrep/arm64-linux/rg',
    unix: true,
  },
  {
    tool: 'session-scan',
    path: 'dist/cli/vendor/session-scan/arm64-linux/qwen-session-scan',
    unix: true,
  },
  {
    tool: 'landlock-run',
    path: 'dist/cli/vendor/landlock-run/arm64-linux/qwen-landlock-run',
    unix: true,
  },
  {
    tool: 'ripgrep',
    path: 'dist/cli/vendor/ripgrep/arm64-darwin/rg',
    unix: true,
  },
  {
    tool: 'session-scan',
    path: 'dist/cli/vendor/session-scan/arm64-darwin/qwen-session-scan',
    unix: true,
  },
  {
    tool: 'ripgrep',
    path: 'dist/cli/vendor/ripgrep/x64-darwin/rg',
    unix: true,
  },
  {
    tool: 'ripgrep',
    path: 'dist/cli/vendor/ripgrep/x64-win32/rg.exe',
    unix: false,
  },
];

const OPTIONAL_HELPER_TOOLS = ['session-scan', 'landlock-run'];
const REQUIRED_TOOLS_SIDECAR = 'required-native-tools.json';

function hasSplitNativeOptionalDeps(manifestPath) {
  if (!existsSync(manifestPath)) return false;
  try {
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    return Object.keys(manifest?.optionalDependencies ?? {}).some((name) =>
      name.startsWith('@qwen-code/native-'),
    );
  } catch {
    return false;
  }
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

  if (atLeast(0, 29, 0)) {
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

export function detectRequiredSdkNativeTools(
  sdkDirectory,
  cliVersion,
  cliPackagePath = process.env.CLI_PACKAGE_PATH,
) {
  if (cliPackagePath && existsSync(cliPackagePath)) {
    if (hasSplitNativeOptionalDeps(join(cliPackagePath, 'package.json'))) {
      return ['ripgrep', ...OPTIONAL_HELPER_TOOLS];
    }
    const vendorDir = join(cliPackagePath, 'vendor');
    return [
      'ripgrep',
      ...OPTIONAL_HELPER_TOOLS.filter((tool) =>
        existsSync(join(vendorDir, tool)),
      ),
    ];
  }

  const coreVendorDir = resolve(sdkDirectory, '..', 'core', 'vendor');
  if (existsSync(coreVendorDir)) {
    if (
      hasSplitNativeOptionalDeps(
        resolve(sdkDirectory, '..', '..', 'dist', 'package.json'),
      )
    ) {
      return ['ripgrep', ...OPTIONAL_HELPER_TOOLS];
    }
    return [
      'ripgrep',
      ...OPTIONAL_HELPER_TOOLS.filter((tool) =>
        existsSync(join(coreVendorDir, tool)),
      ),
    ];
  }

  return inferRequiredToolsFromVersion(cliVersion);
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

function readSidecarRequiredTools(tarball) {
  const sidecarPath = join(dirname(tarball), REQUIRED_TOOLS_SIDECAR);
  if (!existsSync(sidecarPath)) return null;
  const parsed = JSON.parse(readFileSync(sidecarPath, 'utf8'));
  return Array.isArray(parsed) ? parsed : null;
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
  const requiredTools = new Set(
    options.requiredTools ??
      readSidecarRequiredTools(tarball) ??
      inferRequiredToolsFromVersion(cliVersion),
  );
  requiredTools.add('ripgrep');
  // Any helper tool partially present in the tarball must ship its complete
  // platform set rather than silently dropping architectures.
  for (const tool of OPTIONAL_HELPER_TOOLS) {
    const prefix = `package/dist/cli/vendor/${tool}/`;
    for (const file of files) {
      if (file.startsWith(prefix)) {
        requiredTools.add(tool);
        break;
      }
    }
  }
  const requiredBinaries = REQUIRED_SDK_NATIVE_BINARIES.filter((entry) =>
    requiredTools.has(entry.tool),
  );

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
  const requiredTools = detectRequiredSdkNativeTools(sdkDirectory, cliVersion);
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
  validateSdkTarball(tarball, version, cliVersion, { requiredTools });
  renameSync(tarball, join(destination, 'sdk.tgz'));
  writeFileSync(
    join(destination, REQUIRED_TOOLS_SIDECAR),
    JSON.stringify(requiredTools) + '\n',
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
