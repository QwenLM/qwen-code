/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import {
  canonicalizeWorkspace,
  translateAndCheckAbsoluteWorkspacePath,
} from '@qwen-code/acp-bridge/workspacePaths';
import { isWithinRoot } from '@qwen-code/settings/config/path-comparison.js';
import {
  getGlobalQwenDirLite,
  readEnvironmentVariable,
} from '@qwen-code/settings/config/storage-paths-lite.js';
import { ConversationWorkspace } from './conversations/conversation-workspace.js';
import { validateRestartScratchRoot } from './managed-scratch-workspace.js';
import {
  canonicalizePathIfPresent,
  isReservedConversationWorkspacePath,
  WorkspaceDirectoryUnavailableError,
} from './serve-option-validation.js';
import { readSshWorkspace } from './support/serve/ssh-workspace-store.js';
import {
  workspaceRegistrationId,
  WorkspaceRegistrationStore,
  type WorkspaceRegistrationSnapshot,
} from './workspace-registration-store.js';

/**
 * Validates and canonicalizes a `--workspace` boot argument. Extracted to
 * module scope (from the runQwenServe closure) so the #7139 sandbox path
 * translation ahead of the absolute-path guard is testable — this is the
 * primary reproduction path of that issue.
 */
export function validateAndCanonicalizeWorkspaceInput(
  rawWorkspace: string,
): string {
  // #7139: inside a Linux container sandbox a Windows host forwards
  // `--workspace C:\…` in host shape; translate to the bind-mount
  // location BEFORE the absolute-path guard, which would otherwise
  // reject it (`path.isAbsolute('C:\…')` is false on POSIX).
  const workspace = translateAndCheckAbsoluteWorkspacePath(rawWorkspace);
  if (workspace === null) {
    throw new Error(
      `Invalid --workspace "${rawWorkspace}": must be an absolute path.`,
    );
  }
  try {
    const stats = fs.statSync(workspace);
    if (!stats.isDirectory()) {
      throw new WorkspaceDirectoryUnavailableError(
        `Invalid --workspace "${workspace}": exists but is not a directory.`,
      );
    }
  } catch (err) {
    if (err && typeof err === 'object' && 'code' in err) {
      const code = (err as { code?: unknown }).code;
      if (code === 'ENOENT') {
        throw new WorkspaceDirectoryUnavailableError(
          `Invalid --workspace "${workspace}": directory does not exist.`,
        );
      }
      // EACCES / EPERM: the path exists but the current user can't
      // stat it (typical for SIP-protected paths on macOS, root-owned
      // dirs the daemon's user can't traverse, etc.). The raw Node
      // SystemError has the path AND the syscall but no operator-
      // facing breadcrumb that this came from `--workspace`. Wrap
      // both codes so the boot failure points at the flag the
      // operator actually set.
      if (code === 'EACCES' || code === 'EPERM') {
        throw new Error(
          `Invalid --workspace "${workspace}": permission denied ` +
            `(${String(code)}). The path exists but cannot be stat'd ` +
            `by the current user.`,
        );
      }
    }
    throw err;
  }
  return canonicalizeWorkspace(workspace);
}

interface StartupWorkspace {
  raw: string;
  cwd: string;
  displayName?: string;
  removable: boolean;
  startup: boolean;
  registrationIds: string[];
}

// Startup and restart preflight must agree on which registrations survive
// redirection, history binding and overlap checks. Only startup reports skips.
export function restoreWorkspaceRegistrations(
  workspaceInputs: StartupWorkspace[],
  stored: Pick<
    WorkspaceRegistrationSnapshot,
    'workspaces' | 'displayNames' | 'historyBindings'
  >,
  isReservedConversationWorkspace: (path: string) => boolean,
  skippedRegistrations?: Map<string, string>,
  report?: (message: string) => void,
): void {
  for (const storedWorkspace of stored.workspaces) {
    const registrationId = workspaceRegistrationId(storedWorkspace);
    const displayName = stored.displayNames?.[registrationId];
    if (isReservedConversationWorkspace(storedWorkspace)) {
      report?.(
        `qwen serve: skipping persisted workspace registration ${JSON.stringify(
          storedWorkspace,
        )}: path is reserved for Conversations`,
      );
      continue;
    }
    let cwd: string;
    try {
      cwd = validateAndCanonicalizeWorkspaceInput(storedWorkspace);
      if (stored.historyBindings?.[registrationId] && cwd !== storedWorkspace) {
        throw new Error('Persisted workspace path was redirected');
      }
      readSshWorkspace(cwd);
    } catch (err) {
      if (stored.historyBindings?.[registrationId]) {
        skippedRegistrations?.set(registrationId, storedWorkspace);
      }
      report?.(
        `qwen serve: skipping persisted workspace registration ${JSON.stringify(
          storedWorkspace,
        )}: ${err instanceof Error ? err.message : String(err)}`,
      );
      continue;
    }
    if (isReservedConversationWorkspace(cwd)) {
      report?.(
        `qwen serve: skipping persisted workspace registration ${JSON.stringify(
          storedWorkspace,
        )}: path is reserved for Conversations`,
      );
      continue;
    }
    const existingInput = workspaceInputs.find(
      (workspace) => workspace.cwd === cwd,
    );
    if (existingInput) {
      existingInput.registrationIds.push(registrationId);
      existingInput.displayName ??= displayName;
      continue;
    }
    const nested = workspaceInputs.some(
      (workspace) =>
        isWithinRoot(cwd, workspace.cwd) || isWithinRoot(workspace.cwd, cwd),
    );
    if (nested) {
      report?.(
        `qwen serve: skipping persisted workspace registration ${JSON.stringify(
          storedWorkspace,
        )}: path nests with an explicit or earlier restored workspace`,
      );
      continue;
    }
    workspaceInputs.push({
      raw: storedWorkspace,
      cwd,
      displayName,
      removable: true,
      startup: false,
      registrationIds: [registrationId],
    });
  }
}

/** Check the replacement's paths without creating directories or changing argv. */
export async function validateRestartPaths({
  startup,
  recorded = [],
  env,
  conversationsDir,
  scratchRoot,
}: {
  startup: readonly string[];
  recorded?: readonly string[];
  env: NodeJS.ProcessEnv;
  conversationsDir?: string;
  scratchRoot?: string;
}): Promise<void> {
  const { rootPath } = new ConversationWorkspace({
    rootPath:
      conversationsDir ??
      readEnvironmentVariable(env, 'QWEN_CONVERSATIONS_DIR'),
  });
  const isReserved = (candidate: string) =>
    isReservedConversationWorkspacePath(candidate, rootPath);
  // Startup rejects an explicit workspace here, but skips a reserved registration.
  const reserved = startup.find(isReserved);
  if (reserved !== undefined) {
    throw new Error(
      `Workspace ${JSON.stringify(reserved)} is reserved for Conversations.`,
    );
  }
  if (scratchRoot === undefined) return;

  const inputs: StartupWorkspace[] = startup.map((raw, index) => ({
    raw,
    cwd: canonicalizePathIfPresent(raw),
    removable: index > 0,
    startup: true,
    registrationIds: [],
  }));
  const primary = inputs[0]?.cwd;
  if (
    primary &&
    readEnvironmentVariable(env, 'QWEN_SERVE_NO_PERSISTENT_REGISTRATION') !==
      '1'
  ) {
    // Prefer the current store, including any history bindings and changes
    // since boot. A discovery record can also be the only available snapshot.
    const store = new WorkspaceRegistrationStore(
      primary,
      getGlobalQwenDirLite(env),
    );
    try {
      const stored = fs.lstatSync(store.filePath, { throwIfNoEntry: false })
        ? await store.read()
        : { workspaces: recorded.filter((cwd) => !startup.includes(cwd)) };
      restoreWorkspaceRegistrations(inputs, stored, isReserved);
    } catch {
      // As on startup, unreadable registration files leave only explicit paths.
    }
  }
  validateRestartScratchRoot(
    scratchRoot,
    inputs.map(({ cwd }) => cwd),
    (candidate) => (isReserved(candidate) ? rootPath : undefined),
  );
}
