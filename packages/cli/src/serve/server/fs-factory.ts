/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as path from 'node:path';
import { readSshWorkspace } from '@qwen-code/serve/support/serve/ssh-workspace-store.js';
import { createSshWorkspaceFileSystemFactory } from '../fs/ssh-workspace-file-system.js';
import { writeStderrLine } from '@qwen-code/serve/support/utils/stdioHelpers.js';
import type { BridgeEvent } from '@qwen-code/acp-bridge/eventBus';
import {
  canonicalizeWorkspace,
  createWorkspaceFileSystemFactory,
  type NewFileModePolicy,
  type WorkspaceFileSystemFactory,
} from '../fs/index.js';
import type { PathMutexRegistry } from '../fs/path-mutex-registry.js';
import type { WorkspaceGenerationGuard } from '../workspace-registry.js';
import { isWithinRoot } from '@qwen-code/settings/config/path-comparison.js';

const IDE_WORKSPACE_PATH_ENV_VAR = 'QWEN_CODE_IDE_WORKSPACE_PATH';
const NEW_FILE_MODE_ENV_VAR = 'QWEN_SERVE_NEW_FILE_MODE';

/**
 * Parse `QWEN_SERVE_NEW_FILE_MODE` into the workspace filesystem's
 * new-file mode policy.
 *
 * Accepted values (case-insensitive, surrounding whitespace ignored):
 *   - unset / empty / `owner` / `0600` → `'owner'` — new files are
 *     created owner-only `0600` regardless of the daemon umask (the
 *     default, preserving the long-standing fail-closed posture).
 *   - `system` → `'system'` — new files follow the standard POSIX
 *     `0o666 & ~umask` handling, so agent-created files honor the
 *     daemon process's umask (e.g. a systemd unit's `UMask=0002`)
 *     like any other process on the machine.
 *
 * Any other value is rejected with a stderr warning and falls back to
 * `'owner'` — a typo in a security-relevant knob must never silently
 * widen file visibility. Mode preservation for existing files is
 * unaffected by either policy.
 */
export function parseNewFileModePolicy(
  env: NodeJS.ProcessEnv = process.env,
): NewFileModePolicy {
  const raw = env[NEW_FILE_MODE_ENV_VAR];
  if (raw === undefined || raw.trim() === '') return 'owner';
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'system') return 'system';
  if (normalized === 'owner' || normalized === '0600') return 'owner';
  writeStderrLine(
    `qwen serve: ignoring invalid ${NEW_FILE_MODE_ENV_VAR}=${raw} ` +
      `(expected 'system' or 'owner'); new files keep the 0600 default`,
  );
  return 'owner';
}

/**
 * Build a no-op fs-audit emitter that logs a warning every
 * `WARN_EVERY` dropped events. The default factory uses this so a
 * regression that silently strips audit events shows up in operator
 * logs instead of disappearing. `runQwenServe` replaces this with a
 * real per-session emit, so legitimate production traffic never hits
 * the warning.
 */
export function createDefaultFsAuditEmit(): (event: BridgeEvent) => void {
  const WARN_EVERY = 100;
  let droppedCount = 0;
  return (event: BridgeEvent) => {
    droppedCount += 1;
    if (droppedCount === 1 || droppedCount % WARN_EVERY === 0) {
      const data = event.data as
        | { errorKind?: string; pathHash?: string; intent?: string }
        | undefined;
      const ctx: string[] = [];
      if (data?.errorKind) ctx.push(`errorKind=${data.errorKind}`);
      if (data?.intent) ctx.push(`intent=${data.intent}`);
      if (data?.pathHash) ctx.push(`pathHash=${data.pathHash}`);
      const ctxStr = ctx.length > 0 ? ` (${ctx.join(' ')})` : '';
      writeStderrLine(
        `qwen serve: fs audit emit is the default no-op — ${droppedCount} event(s) dropped so far. ` +
          `Latest type=${event.type}${ctxStr}. ` +
          `Inject deps.fsFactory in createServeApp to wire audit into the EventBus.`,
      );
    }
  };
}

/**
 * Shared `WorkspaceFileSystemFactory` construction used by both
 * `runQwenServe` and `createServeApp`'s default bridge wiring.
 * Centralizes the "use the injected factory if provided, otherwise
 * build one with the given trust + audit-emit posture" logic.
 *
 * Trust is intentionally a **required** parameter — the two call
 * sites have different correct defaults:
 *   - `runQwenServe` defaults to `trusted: true`
 *   - `createServeApp` defaults to `trusted: false` (test-safe)
 */
export function resolveBridgeFsFactory(input: {
  boundWorkspaces: readonly string[];
  injected?: WorkspaceFileSystemFactory;
  trusted: boolean;
  emit?: (event: BridgeEvent) => void;
  customIgnoreFiles?: string[];
  pathLocks?: PathMutexRegistry;
  generationGuard?: Pick<WorkspaceGenerationGuard, 'assertOpen'>;
  /**
   * New-file mode policy for the default factory. Undefined reads
   * `QWEN_SERVE_NEW_FILE_MODE` (default `'owner'` = `0600`).
   */
  newFileMode?: NewFileModePolicy;
}): WorkspaceFileSystemFactory {
  const cwd = input.boundWorkspaces[0];
  const connection = cwd ? readSshWorkspace(cwd) : undefined;
  if (connection && cwd) {
    if (input.boundWorkspaces.length !== 1 || input.injected) {
      throw new Error('SSH workspaces require their own filesystem boundary.');
    }
    return createSshWorkspaceFileSystemFactory({
      cwd,
      connection,
      trusted: input.trusted,
      customIgnoreFiles: input.customIgnoreFiles,
      generationGuard: input.generationGuard,
      emit: input.emit ?? createDefaultFsAuditEmit(),
    });
  }
  if (input.injected) return input.injected;
  return createWorkspaceFileSystemFactory({
    boundWorkspaces: input.boundWorkspaces,
    trusted: input.trusted,
    emit: input.emit ?? createDefaultFsAuditEmit(),
    pathLocks: input.pathLocks,
    generationGuard: input.generationGuard,
    newFileMode: input.newFileMode ?? parseNewFileModePolicy(),
    ...(input.customIgnoreFiles !== undefined
      ? { customIgnoreFiles: input.customIgnoreFiles }
      : {}),
  });
}

export function resolveBoundWorkspacesFromIdeEnv(
  primaryWorkspace: string,
  ideWorkspacePath = process.env[IDE_WORKSPACE_PATH_ENV_VAR],
  includeWorkspace?: (workspace: string, index: number) => boolean,
): string[] {
  let primary = primaryWorkspace;
  const envCanonicals: string[] = [];
  try {
    primary = canonicalizeWorkspace(primaryWorkspace);
  } catch (err) {
    writeStderrLine(
      `qwen serve: failed to canonicalize IDE workspace paths, using primary only: ${err}`,
    );
    return [primary];
  }
  for (const workspace of parseIdeWorkspacePathEnv(ideWorkspacePath)) {
    try {
      const canonical = canonicalizeWorkspace(workspace);
      if (envCanonicals.includes(canonical)) continue;
      envCanonicals.push(canonical);
    } catch (err) {
      writeStderrLine(
        `qwen serve: skipping IDE workspace root that failed to canonicalize: ${workspace} (${err})`,
      );
    }
  }
  if (
    envCanonicals.length > 0 &&
    !envCanonicals.some(
      (workspace) =>
        isWithinRoot(primary, workspace) || isWithinRoot(workspace, primary),
    )
  ) {
    writeStderrLine(
      'qwen serve: ignoring stale IDE workspace paths that do not overlap ' +
        'the selected workspace',
    );
    return [primary];
  }
  const workspaces = [primary, ...envCanonicals.filter((w) => w !== primary)];
  const filteredWorkspaces =
    includeWorkspace === undefined
      ? workspaces
      : workspaces.filter(includeWorkspace);
  return dropNestedWorkspacesPreservingPrimary(filteredWorkspaces);
}

function parseIdeWorkspacePathEnv(value: string | undefined): string[] {
  if (value === undefined || value.length === 0) return [];
  if (value.trimStart().startsWith('[')) {
    try {
      const parsed = JSON.parse(value) as unknown;
      if (
        Array.isArray(parsed) &&
        parsed.every((item) => typeof item === 'string')
      ) {
        return parsed.filter(
          (workspace) => workspace.length > 0 && path.isAbsolute(workspace),
        );
      }
      throw new Error('IDE workspace path JSON must be a string array');
    } catch {
      // Fall through to the legacy delimiter parser below.
    }
  }
  return value
    .split(path.delimiter)
    .filter((workspace) => workspace.length > 0 && path.isAbsolute(workspace));
}

function dropNestedWorkspacesPreservingPrimary(
  workspaces: readonly string[],
): string[] {
  const primary = workspaces[0];
  if (primary === undefined) return [];
  const withoutPrimaryOverlaps = workspaces.filter(
    (workspace, i) =>
      i === 0 ||
      (workspace !== primary &&
        !isWithinRoot(workspace, primary) &&
        !isWithinRoot(primary, workspace)),
  );
  const filtered = withoutPrimaryOverlaps.filter(
    (workspace, i) =>
      i === 0 ||
      !withoutPrimaryOverlaps.some(
        (other, j) =>
          i !== j &&
          j !== 0 &&
          workspace !== other &&
          isWithinRoot(workspace, other),
      ),
  );
  if (filtered.length < workspaces.length) {
    writeStderrLine(
      'qwen serve: dropping nested IDE workspace roots ' +
        '(parent folders already cover children)',
    );
  }
  return filtered;
}
