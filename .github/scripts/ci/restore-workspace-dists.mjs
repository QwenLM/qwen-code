/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Fail-closed restoration of exact-hash upstream workspace `dist/` outputs
// from ci.yml's build cache (`qwen-dist-v1-*` + `qwen-build-v4-*`).
//
// Consumers such as `web-shell-managed-host.yml` can skip rebuilding unchanged
// upstream workspaces while falling back to full local builds on any hash
// mismatch, missing sentinel, or corrupt/absent cache.

import { execFileSync, execSync } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  readFileSync,
  rmSync,
  statSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { hashWorkspaces } from '../../../scripts/ci-build-cache.mjs';

const TREE = 'tree.tgz';
const HASHES = 'hashes.json';
const UNBUILT = new Set(['@qwen-code/mobile-mcp']);

export const MANAGED_HOST_TARGETS = Object.freeze([
  {
    outputKey: 'core_hit',
    name: '@qwen-code/qwen-code-core',
    dir: 'packages/core',
    distDir: 'packages/core/dist',
    sentinels: ['packages/core/dist/index.js', 'packages/core/dist/index.d.ts'],
    fromDirectCache: true,
  },
  {
    outputKey: 'acp_bridge_hit',
    name: '@qwen-code/acp-bridge',
    dir: 'packages/acp-bridge',
    distDir: 'packages/acp-bridge/dist',
    sentinels: [
      'packages/acp-bridge/dist/index.js',
      'packages/acp-bridge/dist/index.d.ts',
    ],
  },
  {
    outputKey: 'sdk_protocol_hit',
    name: '@qwen-code/sdk-protocol',
    dir: 'packages/sdk-protocol',
    distDir: 'packages/sdk-protocol/dist',
    sentinels: [
      'packages/sdk-protocol/dist/sdk-protocol/src/index.js',
      'packages/sdk-protocol/dist/sdk-protocol/src/index.d.ts',
    ],
  },
  {
    outputKey: 'sdk_hit',
    name: '@qwen-code/sdk',
    dir: 'packages/sdk-typescript',
    distDir: 'packages/sdk-typescript/dist',
    sentinels: [
      'packages/sdk-typescript/dist/daemon/index.js',
      'packages/sdk-typescript/dist/index.mjs',
    ],
  },
]);

export const MANAGED_HOST_AUXILIARY = Object.freeze([
  {
    name: '@qwen-code/acp-protocol',
    distDir: 'packages/acp-protocol/dist',
  },
  {
    name: '@qwen-code/channel-base',
    distDir: 'packages/channels/base/dist',
  },
  {
    name: '@qwen-code/network-policy',
    distDir: 'packages/network-policy/dist',
  },
]);

function hasNonEmptyFiles(root, relPaths) {
  return relPaths.every((rel) => {
    const abs = join(root, rel);
    if (!existsSync(abs)) return false;
    try {
      return statSync(abs).size > 0;
    } catch {
      return false;
    }
  });
}

function defaultListWorkspaces(root) {
  const listed = JSON.parse(
    execSync('corepack pnpm ls -r --depth -1 --json', {
      cwd: root,
      encoding: 'utf8',
    }),
  );
  return listed
    .filter((w) => resolve(w.path) !== root && !UNBUILT.has(w.name))
    .map((w) => {
      const manifest = JSON.parse(
        readFileSync(join(w.path, 'package.json'), 'utf8'),
      );
      const deps = Object.keys({
        ...manifest.dependencies,
        ...manifest.devDependencies,
        ...manifest.peerDependencies,
        ...manifest.optionalDependencies,
      });
      const dir = w.path
        .slice(root.length + 1)
        .split('\\')
        .join('/');
      return { name: w.name, dir, deps };
    });
}

function defaultTrackedFiles(root) {
  return execFileSync('git', ['ls-files', '-s', '-z'], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
  })
    .split('\0')
    .filter(Boolean)
    .map((line) => {
      const [meta, path] = line.split('\t');
      return { path, blob: meta.split(' ')[1] };
    });
}

function defaultListTarEntries(archivePath) {
  return execFileSync('tar', ['-tzf', archivePath], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  })
    .split('\n')
    .map((entry) => entry.replace(/\/+$/, ''))
    .filter(Boolean);
}

function isSafeArchiveEntry(entry) {
  const normalized = entry.replace(/^\.\//, '');
  return (
    normalized.length > 0 &&
    !entry.startsWith('/') &&
    !normalized.split('/').includes('..')
  );
}

function resolveArchivePrefix(archiveEntries, distDir) {
  const clean = distDir.replace(/\/+$/, '');
  for (const candidate of [clean, `./${clean}`]) {
    if (
      archiveEntries.some(
        (entry) => entry === candidate || entry.startsWith(`${candidate}/`),
      )
    ) {
      return candidate;
    }
  }
  return null;
}

function defaultExtractTarEntries(archivePath, root, dirs) {
  execFileSync('tar', ['-xzf', archivePath, '-C', root, '--', ...dirs], {
    stdio: 'inherit',
  });
}

/**
 * Restore exact-hash upstream workspace `dist/` directories.
 * Never throws on cache misses or corrupt archives; returns fail-closed booleans.
 */
export function restoreWorkspaceDists({
  root,
  cacheDir,
  coreCacheHit = false,
  treeRestored = true,
  targets = MANAGED_HOST_TARGETS,
  auxiliary = MANAGED_HOST_AUXILIARY,
  listWorkspaces = defaultListWorkspaces,
  trackedFiles = defaultTrackedFiles,
  listTarEntries = defaultListTarEntries,
  extractTarEntries = defaultExtractTarEntries,
  warn = (message) => console.log(`::warning::${message}`),
}) {
  const resolvedRoot = resolve(root);
  const resolvedCacheDir = resolve(resolvedRoot, cacheDir);
  const results = Object.fromEntries(
    targets.map((target) => [target.outputKey, false]),
  );

  for (const target of targets) {
    if (!target.fromDirectCache) continue;
    if (coreCacheHit && hasNonEmptyFiles(resolvedRoot, target.sentinels)) {
      results[target.outputKey] = true;
    } else if (coreCacheHit) {
      warn(
        `Direct cache hit for ${target.name} was missing expected outputs; rebuilding from source.`,
      );
      rmSync(join(resolvedRoot, target.distDir), {
        recursive: true,
        force: true,
      });
    }
  }

  const treeTargets = targets.filter((target) => !target.fromDirectCache);
  if (!treeRestored || treeTargets.length === 0) {
    return results;
  }

  const hashFile = join(resolvedCacheDir, HASHES);
  const archiveFile = join(resolvedCacheDir, TREE);
  if (!existsSync(hashFile) || !existsSync(archiveFile)) {
    return results;
  }

  let stored;
  try {
    const parsed = JSON.parse(readFileSync(hashFile, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('hashes.json is not a JSON object');
    }
    stored = parsed;
  } catch (error) {
    warn(
      `Ignoring unreadable build cache manifest (${error.message}); rebuilding upstream workspaces.`,
    );
    return results;
  }

  let currentHashes;
  try {
    currentHashes = hashWorkspaces(
      listWorkspaces(resolvedRoot),
      trackedFiles(resolvedRoot),
      false,
    );
  } catch (error) {
    warn(
      `Could not hash workspaces for cache restore (${error.message}); rebuilding upstream workspaces.`,
    );
    return results;
  }

  const matchingTargets = treeTargets.filter(
    (target) =>
      typeof stored[target.name] === 'string' &&
      stored[target.name] === currentHashes[target.name],
  );
  if (matchingTargets.length === 0) {
    return results;
  }

  const matchingAux = auxiliary.filter(
    (entry) =>
      typeof stored[entry.name] === 'string' &&
      stored[entry.name] === currentHashes[entry.name],
  );

  let archiveEntries;
  try {
    archiveEntries = listTarEntries(archiveFile);
  } catch (error) {
    warn(
      `Ignoring unreadable build cache archive (${error.message}); rebuilding upstream workspaces.`,
    );
    return results;
  }

  if (!archiveEntries.every(isSafeArchiveEntry)) {
    warn(
      'Ignoring build cache archive with unsafe entry paths; rebuilding upstream workspaces.',
    );
    return results;
  }

  const extractableTargets = [];
  const tarArgs = [];
  const dirsToClean = [];
  for (const target of matchingTargets) {
    const prefix = resolveArchivePrefix(archiveEntries, target.distDir);
    if (!prefix) continue;
    extractableTargets.push(target);
    tarArgs.push(prefix);
    dirsToClean.push(target.distDir);
  }
  for (const entry of matchingAux) {
    const prefix = resolveArchivePrefix(archiveEntries, entry.distDir);
    if (!prefix) continue;
    tarArgs.push(prefix);
    dirsToClean.push(entry.distDir);
  }

  if (tarArgs.length === 0) {
    return results;
  }

  // Clear any existing stale dist directories before extracting exact matches.
  for (const distDir of dirsToClean) {
    rmSync(join(resolvedRoot, distDir), { recursive: true, force: true });
  }

  try {
    extractTarEntries(archiveFile, resolvedRoot, tarArgs);
  } catch (error) {
    warn(
      `Failed extracting upstream build cache (${error.message}); rebuilding upstream workspaces.`,
    );
    for (const distDir of dirsToClean) {
      rmSync(join(resolvedRoot, distDir), { recursive: true, force: true });
    }
    return results;
  }

  for (const target of extractableTargets) {
    if (hasNonEmptyFiles(resolvedRoot, target.sentinels)) {
      results[target.outputKey] = true;
    } else {
      warn(
        `Extracted cache for ${target.name} missed expected outputs; rebuilding from source.`,
      );
      rmSync(join(resolvedRoot, target.distDir), {
        recursive: true,
        force: true,
      });
    }
  }

  return results;
}

export function writeGitHubOutputs(outputPath, results) {
  if (!outputPath) return;
  const lines = Object.entries(results)
    .map(([key, value]) => `${key}=${value ? 'true' : 'false'}`)
    .join('\n');
  appendFileSync(outputPath, `${lines}\n`);
}

export function main(argv = process.argv.slice(2), env = process.env) {
  const cacheDir = argv[0] ?? '.qwen-build-cache';
  const root = env.CI_BUILD_CACHE_ROOT ?? process.cwd();
  const coreCacheHit = env.CORE_CACHE_HIT === 'true';
  const treeRestored = env.QWEN_CI_TREE_RESTORED !== 'false';
  const results = restoreWorkspaceDists({
    root,
    cacheDir,
    coreCacheHit,
    treeRestored,
  });
  writeGitHubOutputs(env.GITHUB_OUTPUT, results);
  const summary = Object.entries(results)
    .map(
      ([key, value]) => `${key.replace(/_hit$/, '')}=${value ? 'hit' : 'miss'}`,
    )
    .join(' ');
  console.log(`Upstream workspace cache: ${summary}`);
  return results;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main();
}
