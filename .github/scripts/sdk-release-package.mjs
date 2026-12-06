/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import { mkdirSync, renameSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';

// Kept inline (pinned by parity test against scripts/release-packages.mjs)
// because release-sdk.yml fetches this helper as a single standalone file.
export const REQUIRED_SDK_NATIVE_BINARIES = [
  { path: 'dist/cli/vendor/ripgrep/x64-linux/rg', unix: true },
  {
    path: 'dist/cli/vendor/session-scan/x64-linux/qwen-session-scan',
    unix: true,
  },
  {
    path: 'dist/cli/vendor/landlock-run/x64-linux/qwen-landlock-run',
    unix: true,
  },
  { path: 'dist/cli/vendor/ripgrep/arm64-linux/rg', unix: true },
  {
    path: 'dist/cli/vendor/session-scan/arm64-linux/qwen-session-scan',
    unix: true,
  },
  {
    path: 'dist/cli/vendor/landlock-run/arm64-linux/qwen-landlock-run',
    unix: true,
  },
  { path: 'dist/cli/vendor/ripgrep/arm64-darwin/rg', unix: true },
  {
    path: 'dist/cli/vendor/session-scan/arm64-darwin/qwen-session-scan',
    unix: true,
  },
  { path: 'dist/cli/vendor/ripgrep/x64-darwin/rg', unix: true },
  { path: 'dist/cli/vendor/ripgrep/x64-win32/rg.exe', unix: false },
];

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

export function validateSdkTarball(tarball, version, cliVersion) {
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
  const targets = (value) =>
    typeof value === 'string'
      ? [value]
      : Object.values(value ?? {}).flatMap(targets);
  for (const file of [
    'dist/cli/cli.js',
    'dist/BUNDLED_CLI_VERSION',
    ...REQUIRED_SDK_NATIVE_BINARIES.map((entry) => entry.path),
    ...targets(manifest.exports),
    ...targets(manifest.bin),
  ]) {
    if (!files.has(`package/${file.replace(/^\.\//, '')}`))
      throw new Error(`SDK tarball is missing ${file}`);
  }
  if (process.platform !== 'win32') {
    const perms = listTarEntryPermissions(tarball);
    for (const entry of REQUIRED_SDK_NATIVE_BINARIES) {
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
  validateSdkTarball(tarball, version, cliVersion);
  renameSync(tarball, join(destination, 'sdk.tgz'));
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
