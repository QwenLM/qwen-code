/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { existsSync, realpathSync } from 'node:fs';
import path from 'node:path';

import type { Config } from '@qwen-code/qwen-code-core';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';

import type { LoadedSettings } from '../config/settings.js';
import { loadSettings, reloadEnvironment } from '../config/settings.js';
import { loadSettingsCached } from '../config/settings-cache.js';

const debugLogger = createDebugLogger('WORKSPACE_SETTINGS');

/** The session's live working directory. */
export function workspaceCwd(config: Config): string {
  return config.getTargetDir();
}

/**
 * The stable workspace root a session was admitted under. Unlike
 * `workspaceCwd` (the live `getTargetDir()`) and `Config.getProjectRoot()`
 * (also live `targetDir`), this reads the admission-bound `storage`, which
 * `relocateWorkingDirectory` leaves untouched when `session/cd` moves a
 * session into a subdirectory (`skipArtifactMigration: true`). Keying the
 * twelve `qwen/settings/*` / `qwen/permissions/*` handlers and the
 * workspace-scoped permission fan-out on this root — rather than the live
 * cwd — is what keeps a post-`cd` request from reading/writing a stray
 * `<subdir>/.qwen/settings.json`.
 */
export function sessionWorkspaceRoot(config: Config): string {
  return config.storage.getProjectRoot();
}

/**
 * Canonical spelling for workspace-coordinate comparisons. A session's
 * admission root and a request's settings cwd can name the same directory
 * through a symlink (`/tmp` vs `/private/tmp` on macOS) or a different case
 * on a case-insensitive volume; a plain string compare then turns a
 * workspace grant's *revocation* into a no-op on the live session while the
 * caller is told it saved (fail-open). `realpathSync.native()` resolves
 * both through the filesystem — including the on-disk casing on macOS and
 * Windows — and deliberately does NOT fold case itself: on a case-sensitive
 * volume `proj` and `PROJ` are genuinely different workspaces, and folding
 * would silently authorise one under a rule written for the other.
 */
export function canonicalWorkspacePath(workspacePath: string): string {
  const resolved = path.resolve(workspacePath);
  try {
    return realpathSync.native(resolved);
  } catch {
    // The leaf does not exist (yet). Falling back to the lexical spelling
    // would stop following symlinks at the first missing component, so a
    // missing leaf below an in-workspace symlink that points OUTSIDE the root
    // would compare as inside it and publish that foreign directory's `.env`.
    // Resolve the deepest existing ancestor instead and re-append the rest.
    let current = resolved;
    const tail: string[] = [];
    for (;;) {
      try {
        const real = realpathSync.native(current);
        return tail.length === 0 ? real : path.join(real, ...tail.reverse());
      } catch {
        const parent = path.dirname(current);
        if (parent === current) return resolved;
        tail.push(path.basename(current));
        current = parent;
      }
    }
  }
}

/**
 * True when a `path.relative(root, target)` result stays inside `root`.
 *
 * `..` alone or a `../` prefix escapes; a child whose NAME merely starts with
 * `..` (e.g. `..config`) does not, so a bare `startsWith('..')` reads a legal
 * child as an escape. An absolute result is the Windows other-drive case,
 * where `path.relative` cannot express a `../` walk at all.
 *
 * Shared by the env boundary and the `session/cd` containment gates so the
 * three cannot drift apart again.
 */
export function isContainedRelative(rel: string): boolean {
  return (
    rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)
  );
}

/**
 * Strict identity: `dir` IS the daemon's bootstrap workspace root.
 *
 * Distinct from {@link isDaemonOwnWorkspace}, which is subtree-aware because a
 * subdirectory's `.env` belongs to the same workspace. Publishing the
 * process-global settings cache is a different decision: a request scoped to
 * `<root>/packages/api` reads `<root>/packages/api/.qwen/settings.json`, so
 * adopting it would repoint every daemon-global reader at a subdirectory file.
 * Cache adoption therefore requires exact identity, not membership.
 */
export function isSameWorkspaceRoot(daemonRoot: string, dir: string): boolean {
  return canonicalWorkspacePath(dir) === canonicalWorkspacePath(daemonRoot);
}

/**
 * True when `dir` belongs to the daemon's own workspace, so publishing its
 * `.env` into the shared `process.env` is intended rather than a cross-workspace
 * leak. This is membership, not isolation: one workspace's sessions share that
 * process, so a subdirectory's keys DO overwrite the shared ones (the
 * subdirectory control in the tests pins that). What the predicate excludes is
 * a *different* checkout publishing into this workspace's process.
 *
 * Equality alone is wrong in both directions. A monorepo subdirectory — whether
 * a session was admitted there or `session/cd` moved into it — is the *same*
 * workspace and must keep loading its `.env`. A git worktree nested under the
 * workspace is a *different* checkout and must not publish. So: `dir` is own
 * when it is the root or sits below it with no nested checkout in between.
 *
 * The nested-checkout test is `.git` at that level rather than a hardcoded
 * `.qwen/worktrees` prefix, because the worktree root is configurable and a
 * worktree created anywhere else must still be isolated.
 *
 * Callers pass the directory they are about to LOAD / publish, not the
 * session's admission root: deciding on one coordinate and acting on another
 * is what let a one-step worktree session (admitted at the workspace root,
 * targeting the worktree) publish the worktree's `.env`.
 */
export function isDaemonOwnWorkspace(daemonRoot: string, dir: string): boolean {
  const root = canonicalWorkspacePath(daemonRoot);
  const target = canonicalWorkspacePath(dir);
  if (target === root) return true;
  const rel = path.relative(root, target);
  if (!rel || !isContainedRelative(rel)) {
    return false;
  }
  let cursor = root;
  for (const segment of rel.split(path.sep)) {
    cursor = path.join(cursor, segment);
    // A linked worktree has a `.git` file, a nested clone a `.git` directory;
    // either starts a separate workspace.
    if (existsSync(path.join(cursor, '.git'))) return false;
  }
  return true;
}

/**
 * Settings for a session-scoped load. Only the daemon's own workspace may
 * publish its `.env` into the shared process, so a foreign read skips
 * `loadEnvironment` entirely — and says so, because a suppressed load is
 * otherwise indistinguishable from a directory that simply has no `.env`.
 */
export function loadSessionSettings(
  daemonRoot: string,
  loadDir: string,
): LoadedSettings {
  if (isDaemonOwnWorkspace(daemonRoot, loadDir)) {
    return loadSettingsCached(loadDir);
  }
  logSkippedEnv('load', daemonRoot, loadDir);
  return loadSettingsCached(loadDir, { skipLoadEnvironment: true });
}

/**
 * Load settings for a single `qwen/settings/*` / `qwen/permissions/*` request.
 * `skipLoadEnvironment` is set because a per-request read — and, for
 * session-scoped calls, a foreign-workspace read — must not inject that
 * workspace's `.env` into the daemon's process-wide `process.env`; env
 * application stays with the daemon-global reload handlers that call
 * `reloadWorkspaceEnvironment` deliberately. `consumeCorruptionEnvVars` is
 * stated explicitly because passing an options object replaces
 * `loadSettings`'s `= true` default.
 */
export function loadRequestSettings(settingsCwd: string): LoadedSettings {
  return loadSettings(settingsCwd, {
    consumeCorruptionEnvVars: true,
    skipLoadEnvironment: true,
  });
}

/** Uncached counterpart of {@link loadSessionSettings} for read-modify-write. */
export function loadFreshSettingsForWorkspace(
  daemonRoot: string,
  loadDir: string,
): LoadedSettings {
  if (isDaemonOwnWorkspace(daemonRoot, loadDir)) {
    return loadSettings(loadDir);
  }
  logSkippedEnv('load', daemonRoot, loadDir);
  return loadRequestSettings(loadDir);
}

/**
 * Apply a workspace's settings `env` to the shared process only when that
 * workspace is the daemon's own. A foreign worktree reports no change, so
 * callers see the same shape they would from a no-op reload.
 */
export function reloadWorkspaceEnvironment(
  daemonRoot: string,
  targetDir: string,
  merged: Parameters<typeof reloadEnvironment>[0],
): { updatedKeys: string[]; removedKeys: string[] } {
  if (!isDaemonOwnWorkspace(daemonRoot, targetDir)) {
    logSkippedEnv('reload', daemonRoot, targetDir);
    return { updatedKeys: [], removedKeys: [] };
  }
  return reloadEnvironment(merged, targetDir);
}

/**
 * A suppressed env application is byte-identical to one that found nothing to
 * change, leaving the operator no trace of why their edit did nothing.
 */
function logSkippedEnv(
  action: 'load' | 'reload',
  daemonRoot: string,
  dir: string,
): void {
  debugLogger.debug(
    `env ${action} skipped for foreign workspace ${dir} (daemon workspace ${daemonRoot})`,
  );
}

/** `workspaceCwd` for status cells, where a throwing getter must not fail the row. */
export function safeWorkspaceCwd(config: Config): string {
  try {
    return workspaceCwd(config);
  } catch {
    return '';
  }
}
