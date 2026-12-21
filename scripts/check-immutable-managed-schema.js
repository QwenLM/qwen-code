/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Editing or removing an already-shipped migration — or inserting a new
// migration whose version does not sort after the highest shipped version —
// under packages/managed-agent-server/persistence/src/main/resources/db/managed-schema
// breaks Flyway validation (outOfOrder stays off) for every existing
// `qwen serve --managed` local H2 catalog and MySQL deployment
// (v0.30.6 -> v0.30.8 -> v0.30.9).
// The Java unit test only verifies that ManagedSchema.FROZEN_V1_SHA256 matches
// the current tree's V1__managed_schema.sql, so re-pinning the constant in the
// same PR still passes. This fast PR-time check compares every versioned SQL
// migration in the base ref against the PR worktree and fails closed if any
// existing migration was edited, removed, or renamed, or if any newly added
// migration does not sort strictly after the highest shipped base version.
// Adding a new incremental V<next>__*.sql migration above the base max passes.

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  compareMigrationVersions,
  migrationFiles,
  migrationVersion,
} from './flyway-migration-utils.js';
import { escapeWorkflowCommand } from './release-script-utils.js';

export const BASELINE_FILENAME = 'V1__managed_schema.sql';
export const BREAKING_RESET_LABEL = 'breaking-managed-schema-reset';

const boundWorkflowPath = (text) =>
  escapeWorkflowCommand(
    String(text).replace(
      /[^A-Za-z0-9._/-]/g,
      (char) =>
        `%${char.codePointAt(0).toString(16).toUpperCase().padStart(2, '0')}`,
    ),
  );

const toPosixRel = (rootDir, filePath) =>
  path.relative(rootDir, filePath).split(path.sep).join('/');

const shortSha256 = (buffer) =>
  createHash('sha256').update(buffer).digest('hex').slice(0, 12);

const collectMigrationMap = (dir) => {
  const entries = new Map();
  for (const file of migrationFiles(dir, '.sql')) {
    entries.set(toPosixRel(dir, file), file);
  }
  return entries;
};

/**
 * Compares versioned SQL migrations between a base directory and a head
 * directory. Existing migrations in `baseDir` must remain present with
 * identical bytes in `headDir`; new incremental migrations in `headDir` are
 * allowed.
 */
export function checkImmutableManagedSchema(baseDir, headDir) {
  if (!existsSync(baseDir)) {
    return {
      status: 'invalid',
      errors: [
        `${boundWorkflowPath(baseDir)}: base managed-schema directory is missing; nothing to compare against`,
      ],
    };
  }
  if (!existsSync(headDir)) {
    return {
      status: 'invalid',
      errors: [
        `${boundWorkflowPath(headDir)}: head managed-schema directory is missing; if it moved, point this check at the new location`,
      ],
    };
  }

  const baseFiles = collectMigrationMap(baseDir);
  if (!baseFiles.has(BASELINE_FILENAME)) {
    return {
      status: 'invalid',
      errors: [
        `${boundWorkflowPath(baseDir)}: base managed-schema directory does not contain ${BASELINE_FILENAME}; refusing vacuous pass`,
      ],
    };
  }

  const headFiles = collectMigrationMap(headDir);
  if (!headFiles.has(BASELINE_FILENAME)) {
    return {
      status: 'invalid',
      errors: [
        `${boundWorkflowPath(headDir)}: head managed-schema directory does not contain ${BASELINE_FILENAME}; if it moved, point this check at the new location`,
      ],
    };
  }
  const modified = [];
  const removed = [];
  const outOfOrder = [];

  let latestBase = null;
  for (const relPath of [...baseFiles.keys()].sort()) {
    const version = migrationVersion(path.posix.basename(relPath));
    if (
      !latestBase ||
      compareMigrationVersions(version, latestBase.version) > 0
    ) {
      latestBase = { path: relPath, version };
    }

    const baseFile = baseFiles.get(relPath);
    const headFile = headFiles.get(relPath);
    if (!headFile) {
      removed.push(relPath);
      continue;
    }
    const baseBytes = readFileSync(baseFile);
    const headBytes = readFileSync(headFile);
    if (!baseBytes.equals(headBytes)) {
      modified.push({
        path: relPath,
        baseSha256: shortSha256(baseBytes),
        headSha256: shortSha256(headBytes),
      });
    }
  }

  for (const relPath of [...headFiles.keys()].sort()) {
    if (baseFiles.has(relPath)) continue;
    const version = migrationVersion(path.posix.basename(relPath));
    if (
      latestBase &&
      compareMigrationVersions(version, latestBase.version) <= 0
    ) {
      outOfOrder.push({
        path: relPath,
        version,
        latestBasePath: latestBase.path,
        latestBaseVersion: latestBase.version,
      });
    }
  }

  return {
    status:
      modified.length > 0 || removed.length > 0 || outOfOrder.length > 0
        ? 'changed'
        : 'ok',
    checkedCount: baseFiles.size,
    latestBaseVersion: latestBase?.version ?? null,
    modified,
    removed,
    outOfOrder,
  };
}

function parseArgs(argv) {
  let allowBreakingReset = false;
  const positional = [];
  for (const arg of argv) {
    if (arg === '--allow-breaking-reset') {
      allowBreakingReset = true;
    } else if (arg.startsWith('-')) {
      return { error: `unknown option: ${arg}` };
    } else {
      positional.push(arg);
    }
  }
  if (positional.length !== 2) {
    return { error: 'expected <base-dir> <head-dir>' };
  }
  return {
    allowBreakingReset,
    baseDir: positional[0],
    headDir: positional[1],
  };
}

function runCli(argv) {
  const parsed = parseArgs(argv);
  if (parsed.error) {
    console.error(
      `usage: node scripts/check-immutable-managed-schema.js [--allow-breaking-reset] <base-dir> <head-dir> (${parsed.error})`,
    );
    return 2;
  }

  const result = checkImmutableManagedSchema(parsed.baseDir, parsed.headDir);
  if (result.status === 'invalid') {
    for (const message of result.errors) {
      console.error(`::error::${message}`);
    }
    return 2;
  }

  if (result.status === 'ok') {
    console.log(
      `${boundWorkflowPath(parsed.headDir)}: ${result.checkedCount} shipped managed-schema migrations unchanged`,
    );
    return 0;
  }

  const remediation =
    'add a new incremental V<next>__<description>.sql migration with a version ' +
    'strictly greater than the highest shipped migration instead of ' +
    'modifying shipped migrations (or have a maintainer apply the ' +
    `'${BREAKING_RESET_LABEL}' PR label for an intentional breaking schema reset)`;

  if (parsed.allowBreakingReset) {
    for (const item of result.modified) {
      console.log(
        `::warning::${boundWorkflowPath(item.path)}: modified in place ` +
          `(${item.baseSha256} -> ${item.headSha256}); allowed via '${BREAKING_RESET_LABEL}' override`,
      );
    }
    for (const relPath of result.removed) {
      console.log(
        `::warning::${boundWorkflowPath(relPath)}: removed or renamed; ` +
          `allowed via '${BREAKING_RESET_LABEL}' override`,
      );
    }
    for (const item of result.outOfOrder) {
      console.log(
        `::warning::${boundWorkflowPath(item.path)}: added migration version ${item.version} ` +
          `does not sort after latest shipped version ${item.latestBaseVersion} ` +
          `(${boundWorkflowPath(item.latestBasePath)}); allowed via '${BREAKING_RESET_LABEL}' override`,
      );
    }
    return 0;
  }

  for (const item of result.modified) {
    console.error(
      `::error::${boundWorkflowPath(item.path)}: shipped managed-schema migration ` +
        `was modified in place (${item.baseSha256} -> ${item.headSha256}), which breaks ` +
        `Flyway checksum validation for existing local H2 and MySQL catalogs; ${remediation}`,
    );
  }
  for (const relPath of result.removed) {
    console.error(
      `::error::${boundWorkflowPath(relPath)}: shipped managed-schema migration ` +
        `was removed or renamed, which breaks Flyway history validation for existing ` +
        `local H2 and MySQL catalogs; ${remediation}`,
    );
  }
  for (const item of result.outOfOrder) {
    console.error(
      `::error::${boundWorkflowPath(item.path)}: newly added managed-schema migration ` +
        `version ${item.version} does not sort after latest shipped version ` +
        `${item.latestBaseVersion} (${boundWorkflowPath(item.latestBasePath)}), ` +
        `which Flyway and the upgrade tool reject because out-of-order migrations are disabled; ${remediation}`,
    );
  }
  return 1;
}

const isDirectExecution = () => {
  if (!process.argv[1]) return false;
  try {
    return (
      realpathSync(process.argv[1]) ===
      realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return false;
  }
};

if (isDirectExecution()) {
  process.exitCode = runCli(process.argv.slice(2));
}
