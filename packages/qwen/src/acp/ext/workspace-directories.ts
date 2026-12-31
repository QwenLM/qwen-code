/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { existsSync, readFileSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { RequestError } from '@agentclientprotocol/sdk';
import type {
  WorkspaceChangeParams,
  WorkspaceChangeResult,
  WorkspaceDirectoriesParams,
  WorkspaceDirectoriesResult,
} from '@qwen-code/acp-protocol/child/families/lifecycle.js';
import type {
  PermissionRulesParams,
  QwenPermissionSettings,
} from '@qwen-code/acp-protocol/child/families/mode-model.js';
import { SERVE_CONTROL_EXT_METHODS } from '@qwen-code/acp-protocol/child/methods.js';
import {
  deleteCommentJsonProperty,
  getCommentJsonProperty,
  mutateSettingsFile,
  resolveEnvVarsInObject,
  setCommentJsonProperty,
} from '@qwen-code/resource';
import {
  getGlobalQwenDirLite,
  SETTINGS_DIRECTORY_NAME,
} from '@qwen-code/settings/config/storage-paths-lite.js';
import { parse as parseEnvFile } from 'dotenv';
import { isLegacyFolderTrusted } from '../../legacy-folder-trust.js';
import { isRecord } from '../../legacy-settings-keys.js';
import { stripJsonc } from '../../legacy-settings-migration.js';
import { asWireRecord } from '../child-protocol.js';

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
    options?: { persist?: boolean },
  ): Promise<SessionDirectoryMutationResult>;
  removeDirectories(
    sessionId: string,
    directories: readonly string[],
    options?: { persist?: boolean },
  ): Promise<SessionDirectoryMutationResult>;
  isTrusted?(workspaceDir: string): boolean;
  applySettingsChange?(
    cwd: string,
    tightening: boolean,
    permissionScope?: 'user' | 'workspace',
  ): Promise<void>;
  env?: Readonly<NodeJS.ProcessEnv>;
}

function expandHomeDir(entry: string): string {
  if (entry === '~') return os.homedir();
  if (entry.startsWith('~/') || entry.startsWith('~\\')) {
    return path.join(os.homedir(), entry.slice(2));
  }
  const match = /^%userprofile%([\\/].*)?$/i.exec(entry);
  if (match) return path.join(os.homedir(), (match[1] ?? '').slice(1));
  return entry;
}

function readEnvFile(configDir: string): Record<string, string> {
  const envPath = path.join(configDir, '.env');
  if (!existsSync(envPath)) return {};
  try {
    return parseEnvFile(readFileSync(envPath, 'utf8'));
  } catch {
    return {};
  }
}

function buildWorkspaceEnv(
  primaryDirectory: string,
  hostEnv?: Readonly<NodeJS.ProcessEnv>,
): Record<string, string> {
  const effectiveEnv: NodeJS.ProcessEnv = hostEnv
    ? { ...process.env, ...hostEnv }
    : process.env;
  const workspaceConfigDir = path.join(
    primaryDirectory,
    SETTINGS_DIRECTORY_NAME,
  );
  const workspaceEnvPath = path.join(workspaceConfigDir, '.env');
  const dotEnv = existsSync(workspaceEnvPath)
    ? readEnvFile(workspaceConfigDir)
    : readEnvFile(getGlobalQwenDirLite(effectiveEnv));
  const customEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(dotEnv)) {
    if (process.env[key] === undefined) {
      customEnv[key] = value;
    }
  }
  if (hostEnv) {
    for (const [key, value] of Object.entries(hostEnv)) {
      if (value !== undefined) customEnv[key] = value;
    }
  }
  return customEnv;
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

async function isWorkspaceSettingsActive(
  primaryDirectory: string,
  env: Readonly<NodeJS.ProcessEnv>,
): Promise<boolean> {
  const homeDir = os.homedir();
  if (homeDir) {
    const [canonicalPrimary, canonicalHome] = await Promise.all([
      resolveDirectoryEntry(primaryDirectory, primaryDirectory),
      resolveDirectoryEntry(homeDir, homeDir),
    ]);
    if (canonicalPrimary === canonicalHome) return false;
  }
  const workspaceConfigDir = path.join(
    primaryDirectory,
    SETTINGS_DIRECTORY_NAME,
  );
  const globalConfigDir = getGlobalQwenDirLite(env);
  const [canonicalWsConfig, canonicalGlobalConfig] = await Promise.all([
    resolveDirectoryEntry(primaryDirectory, workspaceConfigDir),
    resolveDirectoryEntry(globalConfigDir, globalConfigDir),
  ]);
  return canonicalWsConfig !== canonicalGlobalConfig;
}

function readStringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === 'string')
    : [];
}

function readWorkspaceDirectorySettings(filePath: string): {
  includeDirectories: string[];
  additionalDirectories: string[];
} {
  if (!existsSync(filePath)) {
    return { includeDirectories: [], additionalDirectories: [] };
  }
  const text = stripJsonc(readFileSync(filePath, 'utf8'));
  if (!text.trim()) {
    return { includeDirectories: [], additionalDirectories: [] };
  }
  const parsed: unknown = JSON.parse(text);
  if (!isRecord(parsed)) {
    throw new Error('Workspace settings file is not a JSON object');
  }
  const context = parsed['context'];
  const permissions = parsed['permissions'];
  return {
    includeDirectories: isRecord(context)
      ? readStringArray(context['includeDirectories'])
      : [],
    additionalDirectories: isRecord(permissions)
      ? readStringArray(permissions['additionalDirectories'])
      : [],
  };
}

function persistWorkspaceIncludeDirectories(
  filePath: string,
  next: readonly string[],
  primaryDirectory: string,
  env: Readonly<NodeJS.ProcessEnv>,
): void {
  mutateSettingsFile(
    filePath,
    (latest) => {
      let changed = false;
      changed =
        setCommentJsonProperty(
          latest,
          ['context', 'includeDirectories'],
          [...next],
        ) || changed;
      const shadowKey = ['permissions', 'additionalDirectories'];
      if (getCommentJsonProperty(latest, shadowKey) !== undefined) {
        changed = deleteCommentJsonProperty(latest, shadowKey) || changed;
        const permissions = getCommentJsonProperty(latest, ['permissions']);
        if (isRecord(permissions) && Object.keys(permissions).length === 0) {
          deleteCommentJsonProperty(latest, ['permissions']);
        }
      }
      return changed;
    },
    {
      writeRoot: path.join(primaryDirectory, SETTINGS_DIRECTORY_NAME),
      protectedPaths: [path.join(getGlobalQwenDirLite(env), 'settings.json')],
    },
  );
}

async function applyDirectoryChangeToLiveSessions(
  host: WorkspaceDirectoriesHost,
  action: 'add' | 'remove',
  directories: readonly string[],
  options?: { persist?: boolean },
): Promise<string[]> {
  if (directories.length === 0) return [];
  const warnings: string[] = [];
  for (const sessionId of host.getActiveSessionIds()) {
    try {
      const result =
        action === 'add'
          ? await host.addDirectories(sessionId, directories, options)
          : await host.removeDirectories(sessionId, directories, options);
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
  return warnings;
}

export async function handleWorkspaceDirectories(
  params: WorkspaceDirectoriesParams,
  host: WorkspaceDirectoriesHost,
): Promise<WorkspaceDirectoriesResult> {
  const raw = asWireRecord(params);
  const action = raw['action'];
  const rawPath = raw['path'];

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

  const effectiveEnv: NodeJS.ProcessEnv = host.env
    ? { ...process.env, ...host.env }
    : process.env;

  if (!(await isWorkspaceSettingsActive(primaryDirectory, effectiveEnv))) {
    throw new RequestError(
      -32004,
      'A workspace rooted at the home directory cannot manage extra directories',
      { errorKind: 'directory_management_unsupported' },
    );
  }

  const workspaceSettingsPath = path.join(
    primaryDirectory,
    SETTINGS_DIRECTORY_NAME,
    'settings.json',
  );
  let configured: {
    includeDirectories: string[];
    additionalDirectories: string[];
  };
  try {
    configured = readWorkspaceDirectorySettings(workspaceSettingsPath);
  } catch {
    throw new RequestError(-32603, 'Failed to reload workspace settings', {
      errorKind: 'settings_reload_failed',
    });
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

  const customEnv = buildWorkspaceEnv(primaryDirectory, host.env);
  const resolveConfiguredEntry = async (entry: string) => {
    const resolved = resolveEnvVarsInObject(entry, { customEnv });
    return {
      entry,
      canonical: await resolveDirectoryEntry(primaryDirectory, resolved),
    };
  };
  const includeEntries = await Promise.all(
    configured.includeDirectories.map(resolveConfiguredEntry),
  );
  const additionalEntries = await Promise.all(
    configured.additionalDirectories.map(resolveConfiguredEntry),
  );
  const entries = [...includeEntries];
  const seenCanonical = new Set(entries.map(({ canonical }) => canonical));
  for (const shadowEntry of additionalEntries) {
    if (!seenCanonical.has(shadowEntry.canonical)) {
      seenCanonical.add(shadowEntry.canonical);
      entries.push(shadowEntry);
    }
  }

  const normalizedRawPath = path.resolve(
    primaryDirectory,
    expandHomeDir(rawPath),
  );
  const nextEntries =
    action === 'add'
      ? seenCanonical.has(canonicalPath)
        ? entries
        : [
            ...entries,
            {
              entry: canonicalPath,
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
  const listChanged = nextEntries.length !== entries.length;

  if (listChanged) {
    persistWorkspaceIncludeDirectories(
      workspaceSettingsPath,
      next,
      primaryDirectory,
      effectiveEnv,
    );
  }

  // When permissions.additionalDirectories was present, legacy adaptation
  // ignored context.includeDirectories for existing live sessions. Deleting
  // the shadow key unshadows those surviving entries, so announce them too.
  const additionalCanonical = new Set(
    additionalEntries.map(({ canonical }) => canonical),
  );
  const nextCanonical = new Set(nextEntries.map(({ canonical }) => canonical));
  const unshadowedCanonical: string[] = [];
  if (listChanged && additionalEntries.length > 0) {
    const seenUnshadowed = new Set<string>();
    for (const { canonical } of includeEntries) {
      if (
        !additionalCanonical.has(canonical) &&
        nextCanonical.has(canonical) &&
        canonical !== canonicalPath &&
        !seenUnshadowed.has(canonical)
      ) {
        seenUnshadowed.add(canonical);
        unshadowedCanonical.push(canonical);
      }
    }
  }

  const warnings =
    action === 'add'
      ? await applyDirectoryChangeToLiveSessions(
          host,
          'add',
          [...unshadowedCanonical, canonicalPath],
          { persist: true },
        )
      : [
          ...(await applyDirectoryChangeToLiveSessions(
            host,
            'remove',
            [canonicalPath],
            { persist: true },
          )),
          ...(await applyDirectoryChangeToLiveSessions(
            host,
            'add',
            unshadowedCanonical,
            { persist: false },
          )),
        ];

  return {
    primaryDirectory,
    directories: nextEntries.map(({ canonical }) => canonical),
    changed: listChanged,
    warnings,
  };
}

const UNPORTED_WORKSPACE_CHANGE_KINDS = new Set([
  'sessionWorkflow',
  'modelProviders',
  'skills',
  'mcpManage',
]);

/**
 * Applies a directory change already persisted by the primary shard to this
 * shard's live sessions without rewriting workspace settings.
 */
export async function handleWorkspaceDirectoryChange(
  params: WorkspaceChangeParams,
  host: WorkspaceDirectoriesHost,
): Promise<WorkspaceChangeResult> {
  const raw = asWireRecord(params);
  const kind = raw['kind'];
  if (typeof kind === 'string' && UNPORTED_WORKSPACE_CHANGE_KINDS.has(kind)) {
    throw RequestError.methodNotFound(
      SERVE_CONTROL_EXT_METHODS.workspaceChange,
    );
  }
  if (kind !== 'directories' && kind !== 'settings' && kind !== 'permissions') {
    throw RequestError.invalidParams(
      undefined,
      'Unsupported workspace change kind',
    );
  }
  const revision = raw['revision'];
  const tightening = raw['tightening'];
  const cwd = raw['cwd'];
  if (
    raw['v'] !== 1 ||
    typeof revision !== 'number' ||
    !Number.isSafeInteger(revision) ||
    revision < 0 ||
    typeof tightening !== 'boolean' ||
    typeof cwd !== 'string' ||
    cwd.length === 0
  ) {
    throw RequestError.invalidParams(
      undefined,
      'Invalid workspace change envelope',
    );
  }
  if (kind === 'settings' || kind === 'permissions') {
    if (!host.applySettingsChange)
      throw RequestError.methodNotFound(
        SERVE_CONTROL_EXT_METHODS.workspaceChange,
      );
    const scope =
      kind === 'permissions' ? (raw['scope'] ?? 'workspace') : undefined;
    if (scope !== undefined && scope !== 'workspace' && scope !== 'user') {
      throw RequestError.invalidParams(undefined, 'Invalid permission scope');
    }
    await host.applySettingsChange(cwd, tightening, scope);
    return { v: 1, revision, acknowledged: true };
  }
  const action = raw['action'];
  const rawPath = raw['path'];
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

  const primaryDirectory = host.getPrimaryDirectory();
  const customEnv = buildWorkspaceEnv(primaryDirectory, host.env);
  const expanded = resolveEnvVarsInObject(rawPath, { customEnv });
  const canonicalPath = await resolveDirectoryEntry(primaryDirectory, expanded);

  const warnings = await applyDirectoryChangeToLiveSessions(
    host,
    action,
    [canonicalPath],
    { persist: false },
  );

  return {
    v: 1,
    revision,
    acknowledged: true,
    warnings,
  };
}

/** Serializes concurrent directory mutations on one ACP server instance. */
export function createWorkspaceDirectoriesHandler(
  host: WorkspaceDirectoriesHost,
): (params: WorkspaceDirectoriesParams) => Promise<WorkspaceDirectoriesResult> {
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
    return run;
  };
}

/** Serializes workspace directory + sibling change calls on one ACP server. */
export function createWorkspaceDirectoryHandlers(
  host: WorkspaceDirectoriesHost & {
    setPermissionRules(
      params: PermissionRulesParams,
    ): Promise<QwenPermissionSettings>;
  },
): {
  setPermissionRules(
    params: PermissionRulesParams,
  ): Promise<QwenPermissionSettings>;
  workspaceDirectories: (
    params: WorkspaceDirectoriesParams,
  ) => Promise<WorkspaceDirectoriesResult>;
  workspaceChange: (
    params: WorkspaceChangeParams,
  ) => Promise<WorkspaceChangeResult>;
} {
  let queue: Promise<unknown> = Promise.resolve();
  const enqueue = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = queue.then(fn, fn);
    queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };
  return {
    setPermissionRules: (params) =>
      enqueue(() => host.setPermissionRules(params)),
    workspaceDirectories: (params) =>
      enqueue(() => handleWorkspaceDirectories(params, host)),
    workspaceChange: (params) =>
      enqueue(() => handleWorkspaceDirectoryChange(params, host)),
  };
}
