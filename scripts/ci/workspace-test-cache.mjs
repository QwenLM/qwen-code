/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Per-workspace unit-test result cache for CI.
//
//   hash [--at <commit>] [--all] [workspace...]
//       print JSON test signatures per workspace
//   filter-passed <cache-file> [--at <commit>] [--all] [--json] [workspace...]
//       print workspaces whose current test signature is NOT recorded as passed
//   record-passed <cache-file> [--at <commit>] [--json] <workspace...>
//       record the current test signatures of passing workspaces in <cache-file>
//
// Each workspace signature combines:
//   1. buildInputHash    — from `hashWorkspaces()` in scripts/ci-build-cache.mjs
//                          (global inputs + workspace non-test files + transitive
//                          workspace dependencies)
//   2. ownTestFilesHash  — workspace-owned test/spec/snapshot files (plus any
//                          declared cross-workspace test fixture inputs)
//   3. vitestConfigHash  — shared repo-level Vitest/sequencer/setup files plus
//                          the workspace's own vitest*.config.* files
//   4. runtime context   — platform, Node major version, shard, and coverage
//                          flag globally; process.arch additionally pinned for
//                          ARCH_SENSITIVE_WORKSPACES only so Linux X64 main
//                          runs can warm caches for Linux ARM64 PR runners on
//                          pure JS/TS workspaces.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { hashWorkspaces, isTestFile } from '../ci-build-cache.mjs';
import { isEntryPoint } from '../lib/entry-point.js';
import { getWorkspacePackageJsonPaths } from '../workspaces.js';

export const CACHE_SCHEMA_VERSION = 2;

// Workspace-relative cache directory written by CI (`actions/cache` requires a
// relative path so its version hash matches across runner slots). Excluded from
// file collection and hashing so its presence inside the repo root never
// perturbs workspace digests even when unignored.
export const IGNORED_CACHE_DIRS = ['.qwen-unit-test-cache'];

// Workspaces that compile or load native binaries/addons (node-gyp, C/C++,
// Rust/NAPI-RS/UniFFI) whose unit-test pass results must stay strictly pinned
// to `process.arch`. Pure JS/TS workspaces omit `arch` from their signature so
// Linux X64 `push: main` runs can warm caches for the Linux ARM64
// `ecs-qwen-ephemeral` runners that serve untrusted fork PRs.
export const ARCH_SENSITIVE_WORKSPACES = new Set([
  'packages/audio-capture',
  'packages/core',
  'packages/cua-driver/typescript',
  'packages/harness/cli',
  'packages/harness/core',
  'packages/node-repl',
  'packages/qwen-live',
]);

export function isIgnoredCachePath(relPath) {
  if (typeof relPath !== 'string') return false;
  return IGNORED_CACHE_DIRS.some(
    (dir) => relPath === dir || relPath.startsWith(`${dir}/`),
  );
}

// Shared repo-level test runner configs and helpers that can change unit-test
// behavior across workspaces even though they are outside `GLOBAL_BUILD_SCRIPTS`.
export const SHARED_VITEST_INPUTS = new Set([
  'vitest.config.ts',
  'vitest.config.js',
  'vitest.config.mjs',
  'scripts/vitest-global-setup.js',
  'scripts/vitest-qwen-home-pin.ts',
  'scripts/ci/linux-unit-sequencer.ts',
  'scripts/ci/linux-unit-weights.json',
  'scripts/ci/workspace-test-cache.mjs',
]);

// Known cross-workspace files read directly by tests or vitest aliases outside
// the workspace's declared package.json dependencies.
export const EXTRA_WORKSPACE_TEST_INPUTS = {
  'packages/cli': [
    '.qwen/review-context.json',
    'AGENTS.md',
    'docs/users/configuration/settings.md',
  ],
  'packages/serve': ['packages/audio-capture/src/index.ts'],
  'packages/web-shell': [
    'packages/managed-agent-server/contracts/src/main/resources/openapi/managed-agent-public-api.openapi.json',
    'packages/serve/src/support/i18n/locales/zh.js',
    'packages/serve/src/support/i18n/locales/zh-TW.js',
  ],
};

// Workspaces whose build inputs affect another workspace's unit tests even
// though package.json cannot declare that edge without introducing a cycle
// (for example, `packages/serve` tests execute `dist/cli.js` and AST-walk
// `packages/cli/src`, while `packages/cli` already depends on `packages/serve`).
// Hashed into `ownTestFilesHash` after `hashWorkspaces()` finishes so the build
// graph remains acyclic.
export const EXTRA_WORKSPACE_TEST_DEPS = {
  'packages/serve': ['packages/cli'],
};

function defaultRoot() {
  return resolve(
    process.env.WORKSPACE_TEST_CACHE_ROOT ?? join(import.meta.dirname, '../..'),
  );
}

export function parseNodeMajor(nodeVersion) {
  if (
    typeof nodeVersion === 'number' &&
    Number.isInteger(nodeVersion) &&
    nodeVersion > 0
  ) {
    return nodeVersion;
  }
  if (typeof nodeVersion !== 'string') return null;
  const match = /^v?(\d+)(?:\.|$)/.exec(nodeVersion.trim());
  if (!match) return null;
  const major = Number(match[1]);
  return Number.isInteger(major) && major > 0 ? major : null;
}

export function resolveNodeMajor(context) {
  if (!context || typeof context !== 'object') return null;
  const hasMajor = context.nodeMajor !== undefined;
  const hasVersion = context.nodeVersion !== undefined;
  if (!hasMajor && !hasVersion) return null;
  const fromMajor = hasMajor ? parseNodeMajor(context.nodeMajor) : null;
  const fromVersion = hasVersion ? parseNodeMajor(context.nodeVersion) : null;
  if (hasMajor && hasVersion) {
    if (
      fromMajor === null ||
      fromVersion === null ||
      fromMajor !== fromVersion
    ) {
      return null;
    }
    return fromMajor;
  }
  return hasMajor ? fromMajor : fromVersion;
}

export function defaultRuntimeContext(env = process.env, runtime = process) {
  return {
    platform: runtime.platform,
    arch: runtime.arch,
    nodeVersion: runtime.version,
    nodeMajor: parseNodeMajor(runtime.version),
    shard: env.UNIT_TEST_SHARD ?? '',
    coverage: env.QWEN_CI_COVERAGE === '1',
  };
}

export function isSameRuntimeContext(a, b) {
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  if (
    typeof a.platform !== 'string' ||
    !a.platform ||
    typeof b.platform !== 'string' ||
    !b.platform
  ) {
    return false;
  }
  if (
    typeof a.arch !== 'string' ||
    !a.arch ||
    typeof b.arch !== 'string' ||
    !b.arch
  ) {
    return false;
  }
  const majorA = resolveNodeMajor(a);
  const majorB = resolveNodeMajor(b);
  if (majorA === null || majorB === null || majorA !== majorB) return false;
  const shardA = a.shard ?? '';
  const shardB = b.shard ?? '';
  if (typeof shardA !== 'string' || typeof shardB !== 'string') return false;
  return (
    a.platform === b.platform &&
    shardA === shardB &&
    Boolean(a.coverage) === Boolean(b.coverage)
  );
}

export function isWorkspaceVitestConfig(workspaceDir, filePath) {
  if (!filePath.startsWith(`${workspaceDir}/`)) return false;
  const rel = filePath.slice(workspaceDir.length + 1);
  return /^vitest(?:\.[^/]+)?\.config\.[cm]?[jt]s$/.test(rel);
}

function comparePath(a, b) {
  return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
}

/**
 * Compute per-workspace test signatures from a workspace graph and tracked file
 * blob list.
 *
 * @param {{name: string, dir: string, deps: string[], hasTestCi?: boolean}[]} workspaces
 * @param {{path: string, blob: string}[]} files
 * @param {{
 *   context?: {
 *     platform: string,
 *     arch: string,
 *     nodeVersion?: string,
 *     nodeMajor?: number,
 *     shard?: string,
 *     coverage: boolean,
 *   },
 *   extraInputs?: Record<string, string[]>,
 *   extraTestDeps?: Record<string, string[]>,
 *   archSensitiveWorkspaces?: Set<string>,
 * }} [options]
 */
export function computeWorkspaceTestSignatures(
  workspaces,
  files,
  options = {},
) {
  const context = options.context ?? defaultRuntimeContext();
  const nodeMajor = resolveNodeMajor(context);
  if (nodeMajor === null) {
    throw new Error(
      `Invalid Node runtime version in cache context: ${JSON.stringify(context.nodeVersion ?? context.nodeMajor)}`,
    );
  }
  const shardScope = context.shard ?? '';
  if (typeof shardScope !== 'string') {
    throw new Error(
      `Invalid shard in cache context: ${JSON.stringify(context.shard)}`,
    );
  }
  const extraInputs = options.extraInputs ?? EXTRA_WORKSPACE_TEST_INPUTS;
  const extraTestDeps = options.extraTestDeps ?? EXTRA_WORKSPACE_TEST_DEPS;
  const archSensitiveWorkspaces =
    options.archSensitiveWorkspaces ?? ARCH_SENSITIVE_WORKSPACES;
  const sortedFiles = files
    .filter((entry) => !isIgnoredCachePath(entry.path))
    .sort(comparePath);
  const filesByPath = new Map(sortedFiles.map((entry) => [entry.path, entry]));
  const workspacesByDir = new Map(workspaces.map((w) => [w.dir, w]));

  const buildInputHashes = hashWorkspaces(workspaces, sortedFiles, false);

  const byDir = [...workspaces].sort((a, b) => b.dir.length - a.dir.length);
  const ownTestHashes = new Map(
    workspaces.map((w) => [w.dir, createHash('sha256')]),
  );
  const ownVitestHashes = new Map(
    workspaces.map((w) => [w.dir, createHash('sha256')]),
  );
  const sharedVitestHash = createHash('sha256');

  for (const { path, blob } of sortedFiles) {
    if (SHARED_VITEST_INPUTS.has(path)) {
      sharedVitestHash.update(`${path}\0${blob}\n`);
    }
    const owner = byDir.find((w) => path.startsWith(`${w.dir}/`));
    if (!owner) continue;
    if (isTestFile(path)) {
      ownTestHashes.get(owner.dir).update(`${path}\0${blob}\n`);
    }
    if (isWorkspaceVitestConfig(owner.dir, path)) {
      ownVitestHashes.get(owner.dir).update(`${path}\0${blob}\n`);
    }
  }

  const sharedVitestDigest = sharedVitestHash.digest('hex');
  const signatures = {};

  for (const ws of [...workspaces].sort((a, b) =>
    a.dir < b.dir ? -1 : a.dir > b.dir ? 1 : 0,
  )) {
    const extraPaths = extraInputs[ws.dir];
    if (Array.isArray(extraPaths) && extraPaths.length > 0) {
      const ownTest = ownTestHashes.get(ws.dir);
      for (const extraPath of [...extraPaths].sort()) {
        const entry = filesByPath.get(extraPath);
        if (entry) {
          ownTest.update(`extra\0${entry.path}\0${entry.blob}\n`);
        }
      }
    }

    const extraDepDirs = extraTestDeps[ws.dir];
    if (Array.isArray(extraDepDirs) && extraDepDirs.length > 0) {
      const ownTest = ownTestHashes.get(ws.dir);
      for (const depDir of [...extraDepDirs].sort()) {
        const depWs = workspacesByDir.get(depDir);
        const depBuildHash = depWs ? buildInputHashes[depWs.name] : undefined;
        if (depBuildHash) {
          ownTest.update(`extra-dep\0${depDir}\0${depBuildHash}\n`);
        }
      }
    }

    const buildInputHash = buildInputHashes[ws.name];
    const ownTestFilesHash = ownTestHashes.get(ws.dir).digest('hex');
    const vitestConfigHash = createHash('sha256')
      .update(`shared\0${sharedVitestDigest}\n`)
      .update(`own\0${ownVitestHashes.get(ws.dir).digest('hex')}\n`)
      .digest('hex');

    const archSensitive = archSensitiveWorkspaces.has(ws.dir);
    if (archSensitive && (typeof context.arch !== 'string' || !context.arch)) {
      throw new Error(
        `Missing arch in cache context for arch-sensitive workspace: ${ws.dir}`,
      );
    }
    const archScope = archSensitive ? context.arch : 'any';
    const signature = createHash('sha256')
      .update(`v${CACHE_SCHEMA_VERSION}\0`)
      .update(
        `${context.platform}\0${archScope}\0node${nodeMajor}\0${shardScope}\0${context.coverage ? '1' : '0'}\0`,
      )
      .update(`build\0${buildInputHash}\n`)
      .update(`tests\0${ownTestFilesHash}\n`)
      .update(`vitest\0${vitestConfigHash}\n`)
      .digest('hex');

    signatures[ws.dir] = {
      name: ws.name,
      dir: ws.dir,
      hasTestCi: Boolean(ws.hasTestCi),
      archSensitive,
      signature,
      buildInputHash,
      ownTestFilesHash,
      vitestConfigHash,
    };
  }

  return signatures;
}

export function discoverWorkspaces(root) {
  const rootManifest = JSON.parse(
    readFileSync(join(root, 'package.json'), 'utf8'),
  );
  const manifestPaths = getWorkspacePackageJsonPaths(
    root,
    rootManifest.workspaces ?? [],
  );
  return manifestPaths.map((manifestPath) => {
    const dir = manifestPath.slice(0, -'/package.json'.length);
    const manifest = JSON.parse(readFileSync(join(root, manifestPath), 'utf8'));
    const deps = Object.keys({
      ...manifest.dependencies,
      ...manifest.devDependencies,
      ...manifest.peerDependencies,
      ...manifest.optionalDependencies,
    });
    return {
      name: manifest.name,
      dir,
      deps,
      hasTestCi: Boolean(manifest.scripts?.['test:ci']),
    };
  });
}

function gitBlobHash(filePath) {
  const content = readFileSync(filePath);
  return createHash('sha1')
    .update(`blob ${content.length}\0`)
    .update(content)
    .digest('hex');
}

function gitWorktreeEntryBlob(filePath) {
  const stat = lstatSync(filePath);
  if (stat.isFile()) return gitBlobHash(filePath);
  if (stat.isSymbolicLink()) {
    const target = readlinkSync(filePath);
    return createHash('sha1')
      .update(`blob ${Buffer.byteLength(target)}\0${target}`)
      .digest('hex');
  }
  return null;
}

export function collectRepoFiles(root, commit) {
  if (commit) {
    return execFileSync('git', ['ls-tree', '-r', '-z', '--full-tree', commit], {
      cwd: root,
      encoding: 'utf8',
      maxBuffer: 256 * 1024 * 1024,
    })
      .split('\0')
      .filter(Boolean)
      .map((line) => {
        const [meta, path] = line.split('\t');
        return { path, blob: meta.split(' ')[2] };
      })
      .filter((entry) => !isIgnoredCachePath(entry.path))
      .sort(comparePath);
  }

  const byPath = new Map();
  const staged = execFileSync('git', ['ls-files', '-s', '-z'], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
  })
    .split('\0')
    .filter(Boolean);
  for (const line of staged) {
    const [meta, path] = line.split('\t');
    byPath.set(path, meta.split(' ')[1]);
  }

  // Reflect unstaged worktree edits and deletions so dirty trees never get
  // stale cache hits; on a clean CI checkout both git queries return empty.
  const modified = execFileSync('git', ['diff', '--name-only', '-z'], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  })
    .split('\0')
    .filter(Boolean);
  for (const relPath of modified) {
    const fullPath = join(root, relPath);
    if (!existsSync(fullPath)) {
      byPath.delete(relPath);
      continue;
    }
    const blob = gitWorktreeEntryBlob(fullPath);
    if (blob) {
      byPath.set(relPath, blob);
    }
  }

  const untracked = execFileSync(
    'git',
    ['ls-files', '--others', '--exclude-standard', '-z'],
    {
      cwd: root,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    },
  )
    .split('\0')
    .filter(Boolean);
  for (const relPath of untracked) {
    const fullPath = join(root, relPath);
    if (!existsSync(fullPath)) continue;
    const blob = gitWorktreeEntryBlob(fullPath);
    if (blob) {
      byPath.set(relPath, blob);
    }
  }

  return [...byPath.entries()]
    .filter(([path]) => !isIgnoredCachePath(path))
    .map(([path, blob]) => ({ path, blob }))
    .sort(comparePath);
}

export function resolveWorkspaceTargets(
  workspaces,
  rawArgs,
  { includeAll = false } = {},
) {
  if (!rawArgs.length) {
    return workspaces
      .filter((w) => includeAll || w.hasTestCi)
      .sort((a, b) => (a.dir < b.dir ? -1 : a.dir > b.dir ? 1 : 0))
      .map((w) => ({ token: w.dir, dir: w.dir, name: w.name }));
  }

  const byDir = new Map(workspaces.map((w) => [w.dir, w]));
  const byName = new Map(workspaces.map((w) => [w.name, w]));
  const seen = new Set();
  const targets = [];

  for (const raw of rawArgs) {
    const normalizedDir = raw
      .replaceAll('\\', '/')
      .replace(/^\.\//, '')
      .replace(/\/+$/, '');
    const ws = byDir.get(normalizedDir) ?? byName.get(raw);
    if (!ws) {
      throw new Error(`Unknown workspace: ${raw}`);
    }
    if (seen.has(ws.dir)) continue;
    seen.add(ws.dir);
    targets.push({ token: raw, dir: ws.dir, name: ws.name });
  }
  return targets;
}

export function readTestCache(cacheFile, expectedContext) {
  if (!existsSync(cacheFile)) {
    return { valid: false, reason: 'missing', passed: {} };
  }
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(cacheFile, 'utf8'));
  } catch {
    return { valid: false, reason: 'corrupt', passed: {} };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { valid: false, reason: 'corrupt', passed: {} };
  }
  if (parsed.schemaVersion !== CACHE_SCHEMA_VERSION) {
    return { valid: false, reason: 'schema-mismatch', passed: {} };
  }
  if (!isSameRuntimeContext(parsed.context, expectedContext)) {
    return { valid: false, reason: 'context-mismatch', passed: {} };
  }
  if (
    !parsed.passed ||
    typeof parsed.passed !== 'object' ||
    Array.isArray(parsed.passed)
  ) {
    return { valid: false, reason: 'invalid-passed-map', passed: {} };
  }
  return { valid: true, reason: null, passed: parsed.passed };
}

export function filterPassedWorkspaces(targets, signaturesByDir, cacheState) {
  const pending = [];
  const skipped = [];

  for (const target of targets) {
    const current = signaturesByDir[target.dir];
    const recorded = cacheState.valid ? cacheState.passed[target.dir] : null;
    if (
      current &&
      recorded &&
      typeof recorded.signature === 'string' &&
      recorded.signature.length === 64 &&
      recorded.signature === current.signature
    ) {
      skipped.push(target);
    } else {
      pending.push(target);
    }
  }

  return {
    pending,
    skipped,
    cacheValid: cacheState.valid,
    cacheReason: cacheState.reason,
  };
}

export function recordPassedWorkspaces(
  cacheFile,
  targets,
  signaturesByDir,
  context,
  now = new Date(),
) {
  const existing = readTestCache(cacheFile, context);
  const passed = existing.valid ? { ...existing.passed } : {};
  const recordedAt = now.toISOString();

  for (const target of targets) {
    const sig = signaturesByDir[target.dir];
    if (!sig) {
      throw new Error(`Missing test signature for workspace: ${target.dir}`);
    }
    passed[target.dir] = {
      name: sig.name,
      dir: sig.dir,
      signature: sig.signature,
      buildInputHash: sig.buildInputHash,
      ownTestFilesHash: sig.ownTestFilesHash,
      vitestConfigHash: sig.vitestConfigHash,
      recordedAt,
    };
  }

  const payload = {
    schemaVersion: CACHE_SCHEMA_VERSION,
    context,
    updatedAt: recordedAt,
    passed,
  };

  mkdirSync(dirname(cacheFile), { recursive: true });
  const tmpFile = `${cacheFile}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmpFile, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  renameSync(tmpFile, cacheFile);
  return payload;
}

function parseCliArgs(argv) {
  const positional = [];
  let root = defaultRoot();
  let commit;
  let includeAll = false;
  let json = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--at') {
      commit = argv[++i];
      if (!commit) throw new Error('--at requires a commit ref');
    } else if (arg === '--root') {
      const value = argv[++i];
      if (!value) throw new Error('--root requires a directory path');
      root = resolve(value);
    } else if (arg === '--all') {
      includeAll = true;
    } else if (arg === '--json') {
      json = true;
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown flag: ${arg}`);
    } else {
      positional.push(arg);
    }
  }

  return { positional, root, commit, includeAll, json };
}

export function main(argv, io = { stdout: process.stdout }) {
  const { positional, root, commit, includeAll, json } = parseCliArgs(argv);
  const [mode, ...rest] = positional;
  const context = defaultRuntimeContext();

  if (mode === 'hash') {
    const workspaces = discoverWorkspaces(root);
    const targets = resolveWorkspaceTargets(workspaces, rest, { includeAll });
    const files = collectRepoFiles(root, commit);
    const signatures = computeWorkspaceTestSignatures(workspaces, files, {
      context,
    });
    const selected = Object.fromEntries(
      targets.map((t) => [t.dir, signatures[t.dir]]),
    );
    io.stdout.write(
      `${JSON.stringify(
        {
          schemaVersion: CACHE_SCHEMA_VERSION,
          context,
          workspaces: selected,
        },
        null,
        2,
      )}\n`,
    );
    return;
  }

  if (mode === 'filter-passed') {
    const [cacheFileArg, ...workspaceArgs] = rest;
    if (!cacheFileArg) {
      throw new Error(
        'usage: workspace-test-cache.mjs filter-passed <cache-file> [--at <commit>] [--all] [--json] [workspace...]',
      );
    }
    const cacheFile = resolve(cacheFileArg);
    const workspaces = discoverWorkspaces(root);
    const targets = resolveWorkspaceTargets(workspaces, workspaceArgs, {
      includeAll,
    });
    const files = collectRepoFiles(root, commit);
    const signatures = computeWorkspaceTestSignatures(workspaces, files, {
      context,
    });
    const cacheState = readTestCache(cacheFile, context);
    const result = filterPassedWorkspaces(targets, signatures, cacheState);
    if (json) {
      io.stdout.write(
        `${JSON.stringify(
          {
            cacheValid: result.cacheValid,
            cacheReason: result.cacheReason,
            pending: result.pending.map((t) => t.token),
            skipped: result.skipped.map((t) => t.token),
          },
          null,
          2,
        )}\n`,
      );
    } else if (result.pending.length > 0) {
      io.stdout.write(`${result.pending.map((t) => t.token).join('\n')}\n`);
    }
    return;
  }

  if (mode === 'record-passed') {
    const [cacheFileArg, ...workspaceArgs] = rest;
    if (!cacheFileArg || workspaceArgs.length === 0) {
      throw new Error(
        'usage: workspace-test-cache.mjs record-passed <cache-file> [--at <commit>] [--json] <workspace...>',
      );
    }
    const cacheFile = resolve(cacheFileArg);
    const workspaces = discoverWorkspaces(root);
    const targets = resolveWorkspaceTargets(workspaces, workspaceArgs, {
      includeAll: true,
    });
    const files = collectRepoFiles(root, commit);
    const signatures = computeWorkspaceTestSignatures(workspaces, files, {
      context,
    });
    const payload = recordPassedWorkspaces(
      cacheFile,
      targets,
      signatures,
      context,
    );
    if (json) {
      io.stdout.write(
        `${JSON.stringify(
          {
            cacheFile,
            recorded: targets.map((t) => t.dir),
            totalPassed: Object.keys(payload.passed).length,
          },
          null,
          2,
        )}\n`,
      );
    } else {
      io.stdout.write(
        `Recorded ${targets.length} passed workspace(s) (${Object.keys(payload.passed).length} total cached) in ${cacheFile}\n`,
      );
    }
    return;
  }

  throw new Error(
    'usage: workspace-test-cache.mjs hash | filter-passed <cache-file> [workspace...] | record-passed <cache-file> <workspace...>',
  );
}

if (isEntryPoint(import.meta.url, process.argv[1])) {
  main(process.argv.slice(2));
}
