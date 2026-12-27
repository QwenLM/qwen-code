/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { existsSync, readFileSync } from 'node:fs';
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
    id: 'linux-riscv64',
    packageName: '@qwen-code/native-linux-riscv64',
    os: 'linux',
    cpu: 'riscv64',
    vendorDir: 'riscv64-linux',
    requiredTools: ['session-scan'],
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
    requiredTools: ['ripgrep', 'session-scan'],
  },
  {
    id: 'win32-x64',
    packageName: '@qwen-code/native-win32-x64',
    os: 'win32',
    cpu: 'x64',
    vendorDir: 'x64-win32',
    requiredTools: ['ripgrep', 'session-scan'],
  },
];

export const NATIVE_PLATFORM_PACKAGES = NATIVE_PLATFORM_SPECS.map(
  (spec) => spec.packageName,
);

export const CORE_NATIVE_PLATFORM_SPECS = NATIVE_PLATFORM_SPECS.filter((spec) =>
  spec.requiredTools.includes('ripgrep'),
);

/**
 * Selects the per-platform native specs that apply to a CLI manifest.
 *
 * - Legacy pre-split manifests (no `@qwen-code/native-*` keys) return `[]`.
 * - Split manifests always require every core ripgrep-bearing platform spec
 *   plus any additive platform spec (e.g. `linux-riscv64`) declared in
 *   `optionalDependencies`.
 */
export function selectNativePlatformSpecsForManifest(
  manifest,
  { strict = true } = {},
) {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new Error('CLI package.json must be a JSON object');
  }
  const optionalDeps = manifest.optionalDependencies;
  if (optionalDeps === undefined) {
    return [];
  }
  if (
    !optionalDeps ||
    typeof optionalDeps !== 'object' ||
    Array.isArray(optionalDeps)
  ) {
    throw new Error('CLI package.json optionalDependencies must be an object');
  }
  const declaredNativeNames = Object.keys(optionalDeps).filter((name) =>
    name.startsWith('@qwen-code/native-'),
  );
  if (declaredNativeNames.length === 0) {
    return [];
  }
  if (strict) {
    const known = new Set(NATIVE_PLATFORM_PACKAGES);
    const unknown = declaredNativeNames.filter((name) => !known.has(name));
    if (unknown.length > 0) {
      throw new Error(
        `Unexpected native optionalDependency in CLI package.json: ${unknown.sort().join(', ')}`,
      );
    }
  }
  return NATIVE_PLATFORM_SPECS.filter(
    (spec) =>
      spec.requiredTools.includes('ripgrep') ||
      Object.hasOwn(optionalDeps, spec.packageName),
  );
}

// session-scan reaches the Intel Mac and Windows targets in 0.30.10. Released
// CLI packages before that ship ripgrep only on those two platforms — 0.30.6,
// 0.30.8, and 0.30.9 were cut from main before this landed, and 0.30.7 never
// shipped — and release-sdk.yml's default npm_latest mode bundles those
// packages verbatim, so consumers that read a published CLI must gate the
// requirement by version. Bump this floor if another stable release ships first.
const SESSION_SCAN_LATE_VENDOR_DIRS = new Set(['x64-darwin', 'x64-win32']);
const SESSION_SCAN_LATE_MIN_CORE = [0, 30, 10];

export function nativeToolShipsAtVersion(tool, vendorDir, cliVersion) {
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
    const manifestPath = process.argv[3];
    const verifyDirFlagIndex = process.argv.indexOf('--verify-dir');
    const verifyDir =
      verifyDirFlagIndex !== -1 ? process.argv[verifyDirFlagIndex + 1] : null;
    if (verifyDirFlagIndex !== -1) {
      if (!manifestPath || manifestPath === '--verify-dir') {
        throw new Error('--verify-dir requires a manifest path');
      }
      if (!verifyDir) {
        throw new Error('--verify-dir requires a directory path');
      }
    }
    if (manifestPath) {
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
      const selected = selectNativePlatformSpecsForManifest(manifest);
      if (selected.length > 0) {
        if (typeof manifest.version !== 'string' || !manifest.version) {
          throw new Error(
            `${manifestPath}: missing version for split native optionalDependencies`,
          );
        }
        const optionalDeps = manifest.optionalDependencies ?? {};
        for (const spec of selected) {
          const pinned = optionalDeps[spec.packageName];
          if (pinned !== manifest.version) {
            throw new Error(
              `${manifestPath}: optionalDependencies[${spec.packageName}] (${String(pinned)}) !== ${manifest.version}`,
            );
          }
        }
        if (verifyDir) {
          if (!existsSync(verifyDir)) {
            throw new Error(
              `${manifestPath} declares @qwen-code/native-* optionalDependencies but ${verifyDir}/ is missing.`,
            );
          }
          for (const spec of selected) {
            const nativeManifestPath = join(verifyDir, spec.id, 'package.json');
            if (!existsSync(nativeManifestPath)) {
              throw new Error(
                `${manifestPath} declares native package ${spec.id} but ${nativeManifestPath} is missing.`,
              );
            }
            const nativeManifest = JSON.parse(
              readFileSync(nativeManifestPath, 'utf8'),
            );
            if (
              !nativeManifest ||
              typeof nativeManifest !== 'object' ||
              Array.isArray(nativeManifest)
            ) {
              throw new Error(`${nativeManifestPath}: expected JSON object`);
            }
            if (nativeManifest.name !== spec.packageName) {
              throw new Error(
                `${nativeManifestPath}: name (${String(nativeManifest.name)}) !== ${spec.packageName}`,
              );
            }
            if (nativeManifest.version !== manifest.version) {
              throw new Error(
                `${nativeManifestPath}: version (${String(nativeManifest.version)}) !== ${manifest.version}`,
              );
            }
          }
        }
      }
      for (const spec of selected) {
        console.log(spec.id);
      }
    } else {
      for (const spec of NATIVE_PLATFORM_SPECS) {
        console.log(spec.id);
      }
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
