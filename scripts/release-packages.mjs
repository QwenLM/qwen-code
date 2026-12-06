/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getWorkspacePackageJsonPaths } from './workspaces.js';

export const INDEPENDENT_PACKAGES = [
  '@qwen-code/sdk',
  '@qwen-code/mobile-mcp',
  '@qwen-code/browser-use',
  '@qwen-code/cua-sdk',
  '@qwen-code/node-repl-mcp',
  '@qwen-code/qwen-live',
];

// Generated per-platform npm optionalDependencies packages staged into
// dist-native/<id>/ by scripts/prepare-package.js and published with npm (not
// pnpm) so POSIX 0755 executable bits stay intact (#12668).
export const NATIVE_PLATFORM_SPECS = [
  {
    id: 'linux-x64',
    packageName: '@qwen-code/native-linux-x64',
    os: 'linux',
    cpu: 'x64',
    vendorDir: 'x64-linux',
    requiredTools: ['ripgrep', 'session-scan', 'landlock-run'],
  },
  {
    id: 'linux-arm64',
    packageName: '@qwen-code/native-linux-arm64',
    os: 'linux',
    cpu: 'arm64',
    vendorDir: 'arm64-linux',
    requiredTools: ['ripgrep', 'session-scan', 'landlock-run'],
  },
  {
    id: 'darwin-arm64',
    packageName: '@qwen-code/native-darwin-arm64',
    os: 'darwin',
    cpu: 'arm64',
    vendorDir: 'arm64-darwin',
    requiredTools: ['ripgrep', 'session-scan'],
  },
  {
    id: 'darwin-x64',
    packageName: '@qwen-code/native-darwin-x64',
    os: 'darwin',
    cpu: 'x64',
    vendorDir: 'x64-darwin',
    requiredTools: ['ripgrep'],
  },
  {
    id: 'win32-x64',
    packageName: '@qwen-code/native-win32-x64',
    os: 'win32',
    cpu: 'x64',
    vendorDir: 'x64-win32',
    requiredTools: ['ripgrep'],
  },
];

export const NATIVE_PLATFORM_PACKAGES = NATIVE_PLATFORM_SPECS.map(
  (spec) => spec.packageName,
);

export const NATIVE_VENDOR_TOOLS = [
  {
    tool: 'ripgrep',
    binaryName: (os) => (os === 'win32' ? 'rg.exe' : 'rg'),
    extraFiles: ['COPYING'],
  },
  {
    tool: 'session-scan',
    binaryName: (os) =>
      os === 'win32' ? 'qwen-session-scan.exe' : 'qwen-session-scan',
    extraFiles: [],
  },
  {
    tool: 'landlock-run',
    binaryName: () => 'qwen-landlock-run',
    extraFiles: [],
  },
];

// Resolve beside this script, not cwd: the push guard uses workflow-pinned
// manifests even when the release source comes from a different ref.
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const { workspaces } = JSON.parse(
  readFileSync(join(root, 'package.json'), 'utf8'),
);

export const RELEASE_WORKSPACES = getWorkspacePackageJsonPaths(root, workspaces)
  .map((path) => JSON.parse(readFileSync(join(root, path), 'utf8')))
  .filter((pkg) => !pkg.private && !INDEPENDENT_PACKAGES.includes(pkg.name))
  .map((pkg) => pkg.name);

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv[2] === '--native-ids') {
    for (const spec of NATIVE_PLATFORM_SPECS) {
      console.log(spec.id);
    }
  } else {
    for (const name of RELEASE_WORKSPACES) {
      if (
        name === '@qwen-code/audio-capture' &&
        process.env.PUBLISH_AUDIO_CAPTURE !== 'true'
      )
        continue;
      if (
        name === '@qwen-code/external-context-mem0' &&
        process.env.PUBLISH_EXTERNAL_CONTEXT_MEM0 !== 'true'
      )
        continue;
      console.log(name);
    }
  }
}
