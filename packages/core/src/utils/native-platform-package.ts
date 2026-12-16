/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync, realpathSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

export type NativeVendorTool = 'ripgrep' | 'session-scan' | 'landlock-run';

const SUPPORTED_NATIVE_PLATFORMS: Readonly<Record<string, readonly string[]>> =
  {
    darwin: ['arm64', 'x64'],
    linux: ['arm64', 'riscv64', 'x64'],
    win32: ['x64'],
  };

const EXACT_VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

export function nativePlatformPackageName(
  platform: string = process.platform,
  arch: string = process.arch,
): string | undefined {
  const supportedArches = SUPPORTED_NATIVE_PLATFORMS[platform];
  if (!supportedArches || !supportedArches.includes(arch)) {
    return undefined;
  }
  return `@qwen-code/native-${platform}-${arch}`;
}

function collectOwnedNodeModulesRoots(startRoot: string): string[] {
  const owned: string[] = [path.join(startRoot, 'node_modules')];
  const visited = new Set<string>();

  // Walk upward through enclosing `node_modules` directories ONLY while every
  // intervening step is a package installed inside another `node_modules`
  // (e.g. `app/node_modules/<tool>/node_modules/@qwen-code/qwen-code` ->
  // `app/node_modules`). Stop at the first non-`node_modules` ancestor so
  // unrelated outer `node_modules` directories remain rejected.
  let currentPackage = startRoot;
  while (!visited.has(currentPackage)) {
    visited.add(currentPackage);
    const parentDir = path.dirname(currentPackage);
    const grandParentDir = path.dirname(parentDir);
    const parentName = path.basename(parentDir);
    const pkgName = path.basename(currentPackage);

    let enclosingNodeModules: string | null = null;
    if (currentPackage === startRoot) {
      if (
        parentName === '@qwen-code' &&
        path.basename(grandParentDir) === 'node_modules'
      ) {
        enclosingNodeModules = grandParentDir;
      }
    } else if (pkgName !== 'node_modules' && !pkgName.startsWith('.')) {
      if (parentName === 'node_modules') {
        enclosingNodeModules = parentDir;
      } else if (
        parentName.length > 1 &&
        parentName.startsWith('@') &&
        path.basename(grandParentDir) === 'node_modules'
      ) {
        enclosingNodeModules = grandParentDir;
      }
    }

    if (!enclosingNodeModules) {
      break;
    }
    owned.push(enclosingNodeModules);
    const nextParent = path.dirname(enclosingNodeModules);
    if (nextParent === enclosingNodeModules) {
      break;
    }
    currentPackage = nextParent;
  }

  return owned;
}

function isOwnedDependencyRoot(
  bundleDir: string,
  packageName: string,
  dependencyRoot: string,
): boolean {
  const roots = new Set<string>([bundleDir]);
  try {
    roots.add(realpathSync(bundleDir));
  } catch {
    // Keep logical bundleDir only when realpath cannot resolve it.
  }

  for (const root of roots) {
    for (const nodeModulesDir of collectOwnedNodeModulesRoots(root)) {
      const candidate = path.join(nodeModulesDir, packageName);
      try {
        if (realpathSync(candidate) === dependencyRoot) {
          return true;
        }
      } catch {
        // Candidate does not exist in this layout.
      }
    }
  }
  return false;
}

/**
 * Resolves the root directory of the installed `@qwen-code/native-<os>-<arch>`
 * optional dependency owned by the CLI installation at `bundleDir`.
 *
 * Resolution is anchored to `<bundleDir>/package.json`, never `process.cwd()`,
 * and enforces exact version pinning plus installation ownership so an
 * untrusted workspace `node_modules` cannot hijack spawned binaries.
 */
export function resolveNativePlatformPackageRoot(
  bundleDir: string,
  platform: string = process.platform,
  arch: string = process.arch,
): string | null {
  const packageName = nativePlatformPackageName(platform, arch);
  if (!packageName) {
    return null;
  }

  const manifestPath = path.join(bundleDir, 'package.json');
  let expectedVersion: unknown;
  try {
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
      optionalDependencies?: Record<string, unknown>;
    };
    expectedVersion = manifest.optionalDependencies?.[packageName];
  } catch {
    return null;
  }

  if (
    typeof expectedVersion !== 'string' ||
    !EXACT_VERSION_PATTERN.test(expectedVersion)
  ) {
    return null;
  }

  let dependencyManifestRealPath: string;
  let dependencyRoot: string;
  try {
    // Follow symlinks on manifestPath first so pnpm virtual store layouts
    // resolve sibling optionalDependencies inside `.pnpm/<pkg>/node_modules`,
    // falling back to logical manifestPath for symlinked workspace packages.
    const anchorManifestPath = realpathSync(manifestPath);
    let dependencyManifestPath: string;
    try {
      dependencyManifestPath = createRequire(anchorManifestPath).resolve(
        `${packageName}/package.json`,
      );
    } catch {
      if (anchorManifestPath === manifestPath) {
        return null;
      }
      dependencyManifestPath = createRequire(manifestPath).resolve(
        `${packageName}/package.json`,
      );
    }
    dependencyManifestRealPath = realpathSync(dependencyManifestPath);
    dependencyRoot = path.dirname(dependencyManifestRealPath);
    const installed = JSON.parse(
      readFileSync(dependencyManifestRealPath, 'utf8'),
    ) as {
      name?: unknown;
      version?: unknown;
    };
    if (
      installed.name !== packageName ||
      installed.version !== expectedVersion
    ) {
      return null;
    }
  } catch {
    return null;
  }

  if (!isOwnedDependencyRoot(bundleDir, packageName, dependencyRoot)) {
    return null;
  }

  return dependencyRoot;
}

/**
 * Resolves a vendored native executable inside the installation-owned
 * `@qwen-code/native-<os>-<arch>` optional dependency, returning `null` when
 * the platform package or binary is absent or fails containment checks.
 */
export function resolveNativePlatformBinary(
  bundleDir: string,
  tool: NativeVendorTool,
  binaryName: string,
  platform: string = process.platform,
  arch: string = process.arch,
): string | null {
  const packageRoot = resolveNativePlatformPackageRoot(
    bundleDir,
    platform,
    arch,
  );
  if (!packageRoot) {
    return null;
  }

  const candidate = path.join(
    packageRoot,
    'vendor',
    tool,
    `${arch}-${platform}`,
    binaryName,
  );

  try {
    const resolved = realpathSync(candidate);
    const relative = path.relative(packageRoot, resolved);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
      return null;
    }
    if (!statSync(resolved).isFile()) {
      return null;
    }
    return resolved;
  } catch {
    return null;
  }
}
