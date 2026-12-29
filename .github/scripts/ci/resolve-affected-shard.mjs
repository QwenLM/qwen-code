#!/usr/bin/env node
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Resolves per-workspace affected test selections produced by
// `scripts/ci/select-affected-tests.mjs` for one Vitest shard in
// `.github/scripts/ci/run-unit-test-lanes.sh`.
//
// Handles the critical sharding edge case where M < SHARD_TOTAL: deterministically
// partitions selected workspace-relative test files round-robin across shards so
// every selected file executes on exactly one shard and shards assigned 0 files
// skip cleanly without triggering Vitest's "No test files found" exit.
//
// Fails closed to full workspace `test:ci` on any malformed JSON, missing
// workspace entry, `mode !== 'selected'`, or invalid/escaping test path.

import { readFileSync, realpathSync } from 'node:fs';
import { join, posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getWorkspacePackageJsonPaths } from '../../../scripts/workspaces.js';

const SHARD_SPEC_RE = /^([1-9]\d*)\/([1-9]\d*)$/;

/**
 * Extracts `--shard=K/N` (or `--shard K/N`) from Vitest CLI arguments.
 * Returns `{ index, total, spec }` or `null` when unsharded or invalid.
 */
export function parseShardSpec(suiteArgs) {
  let raw = null;
  for (let i = 0; i < suiteArgs.length; i += 1) {
    const arg = suiteArgs[i];
    if (arg.startsWith('--shard=')) {
      raw = arg.slice('--shard='.length);
    } else if (arg === '--shard' && i + 1 < suiteArgs.length) {
      raw = suiteArgs[++i];
    }
  }
  if (!raw) return null;
  const match = SHARD_SPEC_RE.exec(raw);
  if (!match) return null;
  const index = Number(match[1]);
  const total = Number(match[2]);
  if (index < 1 || index > total) return null;
  return { index, total, spec: `${index}/${total}` };
}

function loadWorkspaceNameToDir(root) {
  const map = new Map();
  try {
    const rootPkg = JSON.parse(
      readFileSync(join(root, 'package.json'), 'utf8'),
    );
    const manifests = getWorkspacePackageJsonPaths(
      root,
      rootPkg.workspaces ?? [],
    );
    for (const manifestPath of manifests) {
      const dir = manifestPath.slice(0, -'/package.json'.length);
      const pkg = JSON.parse(readFileSync(join(root, manifestPath), 'utf8'));
      if (pkg.name) map.set(pkg.name, dir);
    }
  } catch {
    // Callers still match directory tokens directly; name lookup simply stays empty.
  }
  return map;
}

function isPlainVitestTestCi(root, wsDir) {
  try {
    const pkg = JSON.parse(
      readFileSync(join(root, wsDir, 'package.json'), 'utf8'),
    );
    const script = pkg?.scripts?.['test:ci'];
    if (typeof script !== 'string') return false;
    const trimmed = script.trim();
    return /^vitest\b/.test(trimmed) && !/(?:&&|\|\||[;|`\r\n])/.test(trimmed);
  } catch {
    return false;
  }
}

function toSafeWorkspaceRelPath(rawPath, wsDir) {
  if (typeof rawPath !== 'string' || !rawPath) return null;
  if (/[\0\r\n\t]/.test(rawPath)) return null;
  const normalized = posix.normalize(rawPath.replaceAll('\\', '/'));
  if (
    normalized.startsWith('/') ||
    normalized === '..' ||
    normalized.startsWith('../')
  ) {
    return null;
  }
  const prefix = `${wsDir}/`;
  if (!normalized.startsWith(prefix)) return null;
  const rel = normalized.slice(prefix.length);
  if (
    !rel ||
    rel.startsWith('/') ||
    rel === '.' ||
    rel === '..' ||
    rel.startsWith('../') ||
    rel.includes('/../')
  ) {
    return null;
  }
  return rel;
}

/**
 * Classifies each requested workspace token into:
 * - `selected`: `{ token, dir, files, totalSelected, stripShard }`
 * - `skippedEmpty`: `{ token, dir }` (0 affected tests across all shards)
 * - `skippedShard`: `{ token, dir, totalSelected, shardSpec }` (0 files for this shard)
 * - `full`: `{ token, reason }` (fail-closed fallback to full `test:ci`)
 */
export function resolveAffectedWorkspacesForShard({
  data,
  workspaceTokens,
  suiteArgs = [],
  root = process.cwd(),
}) {
  if (
    !data ||
    typeof data !== 'object' ||
    Array.isArray(data) ||
    !data.workspaces ||
    typeof data.workspaces !== 'object' ||
    Array.isArray(data.workspaces)
  ) {
    throw new Error('Malformed affected-tests JSON: missing workspaces object');
  }

  const shard = parseShardSpec(suiteArgs);
  const needsNameLookup = workspaceTokens.some(
    (token) => !Object.hasOwn(data.workspaces, token),
  );
  const nameToDir = needsNameLookup ? loadWorkspaceNameToDir(root) : new Map();

  const selected = [];
  const skippedEmpty = [];
  const skippedShard = [];
  const full = [];

  for (const token of workspaceTokens) {
    const normalizedToken = token
      .replaceAll('\\', '/')
      .replace(/^\.\//, '')
      .replace(/\/+$/, '');
    const wsDir = Object.hasOwn(data.workspaces, normalizedToken)
      ? normalizedToken
      : nameToDir.get(token);

    if (!wsDir || !Object.hasOwn(data.workspaces, wsDir)) {
      full.push({ token, reason: 'not present in selector output' });
      continue;
    }

    const entry = data.workspaces[wsDir];
    if (
      !entry ||
      typeof entry !== 'object' ||
      entry.mode !== 'selected' ||
      !Array.isArray(entry.files)
    ) {
      full.push({
        token,
        reason: entry?.mode
          ? `mode=${entry.mode}`
          : 'invalid workspace selection entry',
      });
      continue;
    }

    const relFiles = [];
    let invalidPath = false;
    for (const rawFile of entry.files) {
      const rel = toSafeWorkspaceRelPath(rawFile, wsDir);
      if (!rel) {
        invalidPath = true;
        break;
      }
      relFiles.push(rel);
    }
    if (invalidPath) {
      full.push({ token, reason: 'invalid file path in selection' });
      continue;
    }

    const uniqueSorted = [...new Set(relFiles)].sort();
    if (uniqueSorted.length === 0) {
      // Do not skip a workspace whose `test:ci` runs a non-Vitest preamble
      // (e.g. `npm run typecheck:public-surface && vitest run` in sdk-typescript
      // or `npm run build && vitest run` in integrations/*).
      if (!isPlainVitestTestCi(root, wsDir)) {
        full.push({
          token,
          reason: 'test:ci has non-vitest preamble; refusing empty skip',
        });
        continue;
      }
      skippedEmpty.push({ token, dir: wsDir });
      continue;
    }

    if (!shard) {
      selected.push({
        token,
        dir: wsDir,
        files: uniqueSorted,
        totalSelected: uniqueSorted.length,
        stripShard: false,
      });
      continue;
    }

    const shardFiles = uniqueSorted.filter(
      (_, idx) => idx % shard.total === shard.index - 1,
    );
    if (shardFiles.length === 0) {
      skippedShard.push({
        token,
        dir: wsDir,
        totalSelected: uniqueSorted.length,
        shardSpec: shard.spec,
      });
      continue;
    }

    selected.push({
      token,
      dir: wsDir,
      files: shardFiles,
      totalSelected: uniqueSorted.length,
      stripShard: true,
    });
  }

  return { selected, skippedEmpty, skippedShard, full };
}

function runCli(argv) {
  const filePath = argv[0];
  const sepIdx = argv.indexOf('--');
  const headArgs = sepIdx === -1 ? argv.slice(1) : argv.slice(1, sepIdx);
  const suiteArgs = sepIdx === -1 ? [] : argv.slice(sepIdx + 1);

  let workspaceTokens = [];
  let root = process.cwd();
  for (let i = 0; i < headArgs.length; i += 1) {
    if (headArgs[i] === '--workspaces' && i + 1 < headArgs.length) {
      workspaceTokens = headArgs[++i]
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    } else if (headArgs[i] === '--root' && i + 1 < headArgs.length) {
      root = resolve(headArgs[++i]);
    } else {
      throw new Error(`Unknown argument: ${headArgs[i]}`);
    }
  }

  if (!filePath || workspaceTokens.length === 0) {
    throw new Error(
      'usage: resolve-affected-shard.mjs <affected-tests.json> --workspaces <a,b> [-- <suite-args...>]',
    );
  }

  const data = JSON.parse(readFileSync(filePath, 'utf8'));
  const plan = resolveAffectedWorkspacesForShard({
    data,
    workspaceTokens,
    suiteArgs,
    root,
  });

  const lines = [];
  for (const item of plan.skippedEmpty) {
    lines.push(`SKIP_EMPTY\t${item.token}`);
  }
  for (const item of plan.skippedShard) {
    lines.push(
      `SKIP_SHARD\t${item.token}\t${item.totalSelected}\t${item.shardSpec}`,
    );
  }
  for (const item of plan.full) {
    lines.push(`FULL\t${item.token}`);
  }
  for (const item of plan.selected) {
    lines.push(
      [
        'SELECTED',
        item.token,
        item.stripShard ? '1' : '0',
        String(item.totalSelected),
        ...item.files,
      ].join('\t'),
    );
  }
  if (lines.length > 0) {
    process.stdout.write(`${lines.join('\n')}\n`);
  }
}

function isEntryPoint() {
  if (!process.argv[1]) return false;
  try {
    return (
      realpathSync(fileURLToPath(import.meta.url)) ===
      realpathSync(process.argv[1])
    );
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  try {
    runCli(process.argv.slice(2));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`resolve-affected-shard: ${message}\n`);
    process.exitCode = 1;
  }
}
