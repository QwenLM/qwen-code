/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { realpathSync } from 'node:fs';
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
    // The path does not exist (yet); compare the resolved spelling.
    return resolved;
  }
}

/**
 * True when `dir` is the daemon's own bootstrap workspace. A foreign worktree
 * must never publish its `.env` into the shared `process.env`, nor its settings
 * into the process-wide cache. Session-scoped callers pass the session's
 * admission-bound root as `dir`, not its live target dir: `session/cd` moves
 * the latter into a subdirectory, which is still the same workspace.
 */
export function isDaemonOwnWorkspace(daemonRoot: string, dir: string): boolean {
  return canonicalWorkspacePath(dir) === canonicalWorkspacePath(daemonRoot);
}

/**
 * Settings for a session-scoped load. Only the daemon's own workspace may
 * publish its `.env` into the shared process, so a foreign worktree read skips
 * `loadEnvironment` entirely. `identityDir` decides ownership; `loadDir` is
 * where settings are actually read from (they differ after `session/cd`).
 */
export function loadSessionSettings(
  daemonRoot: string,
  loadDir: string,
  identityDir: string = loadDir,
): LoadedSettings {
  return isDaemonOwnWorkspace(daemonRoot, identityDir)
    ? loadSettingsCached(loadDir)
    : loadSettingsCached(loadDir, { skipLoadEnvironment: true });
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
  identityDir: string = loadDir,
): LoadedSettings {
  return isDaemonOwnWorkspace(daemonRoot, identityDir)
    ? loadSettings(loadDir)
    : loadRequestSettings(loadDir);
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
  identityDir: string = targetDir,
): { updatedKeys: string[]; removedKeys: string[] } {
  if (!isDaemonOwnWorkspace(daemonRoot, identityDir)) {
    // Otherwise a suppressed reload is byte-identical to one that found no
    // changes, leaving the operator no trace of why their edit did nothing.
    debugLogger.debug(
      `env reload skipped for foreign workspace ${targetDir} (daemon workspace ${daemonRoot})`,
    );
    return { updatedKeys: [], removedKeys: [] };
  }
  return reloadEnvironment(merged, targetDir);
}

/** `workspaceCwd` for status cells, where a throwing getter must not fail the row. */
export function safeWorkspaceCwd(config: Config): string {
  try {
    return workspaceCwd(config);
  } catch {
    return '';
  }
}
