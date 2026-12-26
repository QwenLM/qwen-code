/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { existsSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { RequestError } from '@agentclientprotocol/sdk';
import type {
  WorkspaceDirectoriesParams,
  WorkspaceDirectoriesResult,
} from '@qwen-code/acp-protocol/child/families/lifecycle.js';
import {
  deleteCommentJsonProperty,
  getCommentJsonProperty,
  mutateSettingsFile,
} from '@qwen-code/resource';
import {
  loadSettings,
  SettingScope,
} from '@qwen-code/settings/config/settings.js';
import { isLegacyFolderTrusted } from '../../legacy-folder-trust.js';

export interface SessionDirectoryMutationResult {
  readonly failed?: ReadonlyArray<{
    readonly path: string;
    readonly error: string;
  }>;
  readonly warnings?: readonly string[];
}

export interface WorkspaceDirectoriesHost {
  getPrimaryDirectory(): string;
  getActiveSessionIds(): readonly string[];
  addDirectories(
    sessionId: string,
    directories: readonly string[],
  ): Promise<SessionDirectoryMutationResult>;
  removeDirectories(
    sessionId: string,
    directories: readonly string[],
  ): Promise<SessionDirectoryMutationResult>;
  isTrusted?(workspaceDir: string): boolean;
}

function expandHomeDir(entry: string): string {
  if (entry === '~') return os.homedir();
  if (entry.startsWith('~/') || entry.startsWith('~\\')) {
    return path.join(os.homedir(), entry.slice(2));
  }
  return entry;
}

async function resolveDirectoryEntry(
  primaryDirectory: string,
  entry: string,
): Promise<string> {
  const expanded = expandHomeDir(entry);
  const absolute = path.isAbsolute(expanded)
    ? expanded
    : path.resolve(primaryDirectory, expanded);
  const missing: string[] = [];
  let existing = absolute;
  for (;;) {
    try {
      return path.join(await fs.realpath(existing), ...missing);
    } catch {
      const parent = path.dirname(existing);
      if (parent === existing) return absolute;
      missing.unshift(path.basename(existing));
      existing = parent;
    }
  }
}

function clearShadowingAdditionalDirectories(filePath: string): void {
  if (!filePath || !existsSync(filePath)) return;
  try {
    mutateSettingsFile(filePath, (latest) => {
      const keyPath = ['permissions', 'additionalDirectories'];
      if (getCommentJsonProperty(latest, keyPath) === undefined) return false;
      const deleted = deleteCommentJsonProperty(latest, keyPath);
      const permissions = getCommentJsonProperty(latest, ['permissions']);
      if (
        typeof permissions === 'object' &&
        permissions !== null &&
        !Array.isArray(permissions) &&
        Object.keys(permissions).length === 0
      ) {
        deleteCommentJsonProperty(latest, ['permissions']);
      }
      return deleted;
    });
  } catch {
    // Best-effort cleanup so a stale harness key does not shadow 0.28's
    // context.includeDirectories.
  }
}

export async function handleWorkspaceDirectories(
  params: Record<string, unknown>,
  host: WorkspaceDirectoriesHost,
): Promise<WorkspaceDirectoriesResult> {
  const action = params['action'] as WorkspaceDirectoriesParams['action'];
  const rawPath = params['path'];

  if (action !== 'add' && action !== 'remove') {
    throw RequestError.invalidParams(
      undefined,
      "action must be 'add' or 'remove'",
    );
  }
  if (
    typeof rawPath !== 'string' ||
    rawPath.length === 0 ||
    rawPath.includes('\0')
  ) {
    throw RequestError.invalidParams(undefined, 'path is required');
  }
  if (action === 'add' && !path.isAbsolute(rawPath)) {
    throw RequestError.invalidParams(
      undefined,
      'path must be an absolute directory path',
    );
  }

  const primaryDirectory = host.getPrimaryDirectory();
  const trusted = host.isTrusted
    ? host.isTrusted(primaryDirectory)
    : isLegacyFolderTrusted(primaryDirectory);
  if (!trusted) {
    throw new RequestError(-32005, 'Workspace is not trusted.', {
      errorKind: 'untrusted_workspace',
    });
  }

  let workspaceSettings;
  try {
    workspaceSettings = loadSettings(primaryDirectory, {
      skipLoadEnvironment: true,
      workspaceTrusted: true,
      preserveInvalidWorkspaceSettings: true,
    });
  } catch {
    throw new RequestError(-32603, 'Failed to reload workspace settings', {
      errorKind: 'settings_reload_failed',
    });
  }
  if (!workspaceSettings.workspaceSettingsActive) {
    throw new RequestError(
      -32004,
      'A workspace rooted at the home directory cannot manage extra directories',
      { errorKind: 'directory_management_unsupported' },
    );
  }

  let canonicalPath: string;
  if (action === 'add') {
    try {
      const stats = await fs.stat(rawPath);
      if (!stats.isDirectory()) {
        throw new Error('not a directory');
      }
      canonicalPath = await fs.realpath(rawPath);
    } catch {
      throw new RequestError(-32002, `Directory not found: ${rawPath}`, {
        errorKind: 'directory_not_found',
        path: rawPath,
      });
    }
  } else {
    canonicalPath = await resolveDirectoryEntry(primaryDirectory, rawPath);
  }

  const canonicalPrimary = await resolveDirectoryEntry(
    primaryDirectory,
    primaryDirectory,
  );
  if (action === 'remove' && canonicalPath === canonicalPrimary) {
    throw new RequestError(
      -32602,
      'The primary workspace directory cannot be removed',
      { errorKind: 'initial_directory' },
    );
  }
  if (action === 'add' && canonicalPath === canonicalPrimary) {
    throw new RequestError(
      -32602,
      'The primary workspace directory is already part of the workspace',
      { errorKind: 'primary_directory' },
    );
  }

  const workspaceFile = workspaceSettings.workspace;

  const configured = workspaceFile.originalSettings.context?.includeDirectories;
  const existing = Array.isArray(configured)
    ? configured.filter((entry): entry is string => typeof entry === 'string')
    : [];
  const resolvedConfigured = workspaceFile.settings.context?.includeDirectories;
  const mergedResolved = Array.isArray(resolvedConfigured)
    ? resolvedConfigured.filter(
        (entry): entry is string => typeof entry === 'string',
      )
    : [];
  const resolvedForExisting =
    mergedResolved.length >= existing.length
      ? mergedResolved.slice(mergedResolved.length - existing.length)
      : existing;

  const entries = await Promise.all(
    existing.map(async (entry, index) => {
      const resolved = resolvedForExisting[index] ?? entry;
      return {
        entry,
        resolved,
        canonical: await resolveDirectoryEntry(primaryDirectory, resolved),
      };
    }),
  );

  const normalizedRawPath = path.resolve(
    primaryDirectory,
    expandHomeDir(rawPath),
  );
  const nextEntries =
    action === 'add'
      ? entries.some(({ canonical }) => canonical === canonicalPath)
        ? entries
        : [
            ...entries,
            {
              entry: canonicalPath,
              resolved: canonicalPath,
              canonical: canonicalPath,
            },
          ]
      : entries.filter(
          ({ entry, canonical }) =>
            canonical !== canonicalPath &&
            entry !== rawPath &&
            entry !== normalizedRawPath,
        );

  const next = nextEntries.map(({ entry }) => entry);
  const listChanged =
    next.length !== existing.length ||
    next.some((entry, index) => entry !== existing[index]);

  if (listChanged) {
    workspaceSettings.setValue(
      SettingScope.Workspace,
      'context.includeDirectories',
      next,
      undefined,
      { throwOnWriteFailure: true },
    );
    clearShadowingAdditionalDirectories(workspaceFile.path);
  }

  const warnings: string[] = [];
  for (const sessionId of host.getActiveSessionIds()) {
    try {
      const result =
        action === 'add'
          ? await host.addDirectories(sessionId, [canonicalPath])
          : await host.removeDirectories(sessionId, [canonicalPath]);
      for (const failure of result.failed ?? []) {
        warnings.push(failure.error);
      }
      for (const warning of result.warnings ?? []) {
        warnings.push(warning);
      }
    } catch (error) {
      warnings.push(error instanceof Error ? error.message : String(error));
    }
  }

  return {
    primaryDirectory,
    directories: nextEntries.map(({ canonical }) => canonical),
    changed: listChanged,
    warnings,
  };
}

/** Serializes concurrent directory mutations on one ACP server instance. */
export function createWorkspaceDirectoriesHandler(
  host: WorkspaceDirectoriesHost,
): (params: Record<string, unknown>) => Promise<Record<string, unknown>> {
  let queue: Promise<unknown> = Promise.resolve();
  return (params) => {
    const run = queue.then(
      () => handleWorkspaceDirectories(params, host),
      () => handleWorkspaceDirectories(params, host),
    );
    queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run as Promise<unknown> as Promise<Record<string, unknown>>;
  };
}
