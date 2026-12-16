/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { ideContextStore } from '@qwen-code/qwen-code-core/ide/ideContext.js';
import stripJsonComments from 'strip-json-comments';
import { parseJsoncObject } from '../utils/jsonc-editor.js';
import {
  getSystemDefaultsPath,
  getSystemSettingsPath,
  getUserSettingsPath,
} from './settings.js';
import {
  getExplicitTrustLevel,
  getTrustedFoldersPath,
  LoadedTrustedFolders,
  TrustLevel,
  type WorkspaceTrustSource,
  type WorkspaceTrustState,
} from './trustedFolders.js';
import { arePathsEquivalent } from './path-comparison.js';
import { v1ToV2Migration } from './migration/versions/v1-to-v2.js';
import { isWorkflowAncestorDirectorySafe } from './workflow-ancestor-directory-safety.js';

const MAX_TRUSTED_FOLDERS_BYTES = 1024 * 1024;
const MAX_SETTINGS_BYTES = 4 * 1024 * 1024;

export type DaemonTrustPolicyErrorCode =
  | 'trust_policy_invalid'
  | 'trust_policy_unreadable';

export interface DaemonTrustPolicyError {
  readonly code: DaemonTrustPolicyErrorCode;
  readonly path: string;
  readonly message: string;
}

export interface DaemonTrustPolicySnapshot {
  readonly revision: string;
  readonly folderTrustEnabled: boolean;
  readonly ideTrust: boolean | undefined;
  readonly trustedFolders: Readonly<Record<string, TrustLevel>>;
  readonly settingsError?: DaemonTrustPolicyError;
  readonly trustedFoldersError?: DaemonTrustPolicyError;
}

export interface DaemonWorkspaceTrustDecision {
  readonly state: WorkspaceTrustState | 'error';
  readonly targetTrusted: boolean;
  readonly source: WorkspaceTrustSource;
  readonly explicitTrustLevel: TrustLevel | null;
  readonly error?: DaemonTrustPolicyError;
}

interface DaemonWorkflowAncestorTrustQuery {
  readonly workspaceCwd: string;
  readonly canonicalTargetDir: string;
  readonly ancestorDirs: readonly string[];
  readonly ideScopeCwd: string;
}

export function evaluateDaemonWorkflowAncestorTrust(
  snapshot: DaemonTrustPolicySnapshot,
  query: DaemonWorkflowAncestorTrustQuery,
): readonly boolean[] {
  const denied = () => query.ancestorDirs.map(() => false);
  if (snapshot.settingsError) return denied();
  if (!snapshot.folderTrustEnabled) {
    return query.ancestorDirs.map(isWorkflowAncestorDirectorySafe);
  }
  if (
    snapshot.trustedFoldersError ||
    (snapshot.ideTrust === false &&
      (arePathsEquivalent(query.workspaceCwd, query.ideScopeCwd) ||
        arePathsEquivalent(query.canonicalTargetDir, query.ideScopeCwd)))
  ) {
    return denied();
  }
  const folders = new LoadedTrustedFolders(
    { path: getTrustedFoldersPath(), config: { ...snapshot.trustedFolders } },
    [],
  );
  if (folders.isPathTrusted(query.canonicalTargetDir) !== true) {
    return denied();
  }
  return query.ancestorDirs.map(
    (directory) => folders.isPathTrusted(directory) === true,
  );
}

interface ReadJsonResult {
  readonly value?: Record<string, unknown>;
  readonly error?: DaemonTrustPolicyError;
  readonly missing?: boolean;
}

function policyError(
  code: DaemonTrustPolicyErrorCode,
  filePath: string,
  error: unknown,
): DaemonTrustPolicyError {
  return {
    code,
    path: filePath,
    message: error instanceof Error ? error.message : String(error),
  };
}

async function readJsonObject(
  filePath: string,
  maxBytes: number,
  requireRegularFile: boolean,
  retryMissing = false,
  allowTrailingComma = false,
): Promise<ReadJsonResult> {
  const delays = [0, 50, 200];
  let result: ReadJsonResult = {};
  for (const delay of delays) {
    if (delay > 0) {
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
    result = await readJsonObjectOnce(
      filePath,
      maxBytes,
      requireRegularFile,
      allowTrailingComma,
    );
    if (!result.error && (!result.missing || !retryMissing)) return result;
  }
  return result;
}

async function readJsonObjectOnce(
  filePath: string,
  maxBytes: number,
  requireRegularFile: boolean,
  allowTrailingComma: boolean,
): Promise<ReadJsonResult> {
  let stat: Awaited<ReturnType<typeof fs.lstat>>;
  try {
    stat = await fs.lstat(filePath);
  } catch (error) {
    if (
      error instanceof Error &&
      'code' in error &&
      (error as NodeJS.ErrnoException).code === 'ENOENT'
    ) {
      return { value: {}, missing: true };
    }
    return {
      error: policyError('trust_policy_unreadable', filePath, error),
    };
  }

  if (!requireRegularFile && stat.isSymbolicLink()) {
    try {
      stat = (await fs.stat(filePath)) as typeof stat;
    } catch (error) {
      return {
        error: policyError('trust_policy_unreadable', filePath, error),
      };
    }
  }
  if ((requireRegularFile && stat.isSymbolicLink()) || !stat.isFile()) {
    return {
      error: policyError(
        'trust_policy_invalid',
        filePath,
        new Error('Trust policy input must be a regular file.'),
      ),
    };
  }
  if (stat.size > maxBytes) {
    return {
      error: policyError(
        'trust_policy_invalid',
        filePath,
        new Error(`Trust policy input exceeds ${maxBytes} bytes.`),
      ),
    };
  }

  try {
    const raw = await fs.readFile(filePath, 'utf8');
    const parsed: unknown = allowTrailingComma
      ? parseJsoncObject(raw)
      : JSON.parse(stripJsonComments(raw));
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      throw new Error('Trust policy input must contain a JSON object.');
    }
    return { value: parsed as Record<string, unknown> };
  } catch (error) {
    if (
      error instanceof Error &&
      'code' in error &&
      (error as NodeJS.ErrnoException).code === 'ENOENT'
    ) {
      return { value: {}, missing: true };
    }
    return { error: policyError('trust_policy_invalid', filePath, error) };
  }
}

function migrateFolderTrustSettings(
  value: Record<string, unknown> | undefined,
  scope: string,
): Record<string, unknown> | undefined {
  if (!value || !v1ToV2Migration.shouldMigrate(value)) return value;
  return v1ToV2Migration.migrate(value, scope).settings as Record<
    string,
    unknown
  >;
}

function folderTrustSetting(
  value: Record<string, unknown> | undefined,
  filePath: string,
): { value?: boolean; error?: DaemonTrustPolicyError } {
  if (!value || !('security' in value)) return {};
  const security = value?.['security'];
  if (
    typeof security !== 'object' ||
    security === null ||
    Array.isArray(security)
  ) {
    return {
      error: policyError(
        'trust_policy_invalid',
        filePath,
        new Error('`security` must be an object.'),
      ),
    };
  }
  if (!('folderTrust' in security)) return {};
  const folderTrust = (security as Record<string, unknown>)['folderTrust'];
  if (
    typeof folderTrust !== 'object' ||
    folderTrust === null ||
    Array.isArray(folderTrust)
  ) {
    return {
      error: policyError(
        'trust_policy_invalid',
        filePath,
        new Error('`security.folderTrust` must be an object.'),
      ),
    };
  }
  const record = folderTrust as Record<string, unknown>;
  if (!('enabled' in record)) {
    // A file the current V1 -> V2 chain migrates carries `featureEnabled` —
    // the map still targets it — and is stamped at the current version, so
    // the version-gated chain never rewrites it. Read the leftover key here
    // too: this snapshot is taken before `loadSettings` repairs the file, and
    // answering "disabled" admits every workspace.
    const legacy = record['featureEnabled'];
    if (typeof legacy === 'boolean') return { value: legacy };
    if (legacy !== undefined) {
      return {
        error: policyError(
          'trust_policy_invalid',
          filePath,
          new Error('`security.folderTrust.featureEnabled` must be a boolean.'),
        ),
      };
    }
    return {};
  }
  const enabled = record['enabled'];
  if (typeof enabled === 'boolean') return { value: enabled };
  return {
    error: policyError(
      'trust_policy_invalid',
      filePath,
      new Error('`security.folderTrust.enabled` must be a boolean.'),
    ),
  };
}

function parseTrustedFolders(
  value: Record<string, unknown> | undefined,
  filePath: string,
): {
  config: Record<string, TrustLevel>;
  error?: DaemonTrustPolicyError;
} {
  const config: Record<string, TrustLevel> = {};
  for (const [rulePath, rawLevel] of Object.entries(value ?? {})) {
    if (!Object.values(TrustLevel).includes(rawLevel as TrustLevel)) {
      return {
        config: {},
        error: policyError(
          'trust_policy_invalid',
          filePath,
          new Error(`Invalid trust level for ${JSON.stringify(rulePath)}.`),
        ),
      };
    }
    config[rulePath] = rawLevel as TrustLevel;
  }
  return { config };
}

function semanticRevision(input: {
  folderTrustEnabled: boolean;
  ideTrust: boolean | undefined;
  trustedFolders: Readonly<Record<string, TrustLevel>>;
  settingsError?: DaemonTrustPolicyError;
  trustedFoldersError?: DaemonTrustPolicyError;
}): string {
  const sortedRules = Object.entries(input.trustedFolders).sort(([a], [b]) =>
    a.localeCompare(b),
  );
  return createHash('sha256')
    .update(
      JSON.stringify({
        folderTrustEnabled: input.folderTrustEnabled,
        ideTrust: input.ideTrust ?? null,
        trustedFolders: sortedRules,
        settingsError: input.settingsError?.code ?? null,
        trustedFoldersError: input.trustedFoldersError?.code ?? null,
      }),
    )
    .digest('hex');
}

export async function readDaemonTrustPolicySnapshot(): Promise<DaemonTrustPolicySnapshot> {
  const [user, system, systemDefaults] = await Promise.all([
    readJsonObject(getUserSettingsPath(), MAX_SETTINGS_BYTES, false),
    readJsonObject(getSystemSettingsPath(), MAX_SETTINGS_BYTES, false),
    readJsonObject(getSystemDefaultsPath(), MAX_SETTINGS_BYTES, false),
  ]);

  const systemFolderTrust = folderTrustSetting(
    migrateFolderTrustSettings(system.value, 'System'),
    getSystemSettingsPath(),
  );
  const userFolderTrust = folderTrustSetting(
    migrateFolderTrustSettings(user.value, 'User'),
    getUserSettingsPath(),
  );
  const defaultsFolderTrust = folderTrustSetting(
    migrateFolderTrustSettings(systemDefaults.value, 'SystemDefaults'),
    getSystemDefaultsPath(),
  );
  const settingsError =
    system.error ??
    systemFolderTrust.error ??
    user.error ??
    userFolderTrust.error ??
    systemDefaults.error ??
    defaultsFolderTrust.error;
  const folderTrustEnabled =
    systemFolderTrust.value ??
    userFolderTrust.value ??
    defaultsFolderTrust.value ??
    false;
  const trustedFoldersFile = await readJsonObject(
    getTrustedFoldersPath(),
    MAX_TRUSTED_FOLDERS_BYTES,
    true,
    folderTrustEnabled,
    true,
  );
  const parsedTrustedFolders = parseTrustedFolders(
    trustedFoldersFile.value,
    getTrustedFoldersPath(),
  );
  const trustedFoldersError =
    trustedFoldersFile.error ?? parsedTrustedFolders.error;
  const ideTrust = ideContextStore.get()?.workspaceState?.isTrusted;
  const revision = semanticRevision({
    folderTrustEnabled,
    ideTrust,
    trustedFolders: parsedTrustedFolders.config,
    ...(settingsError ? { settingsError } : {}),
    ...(trustedFoldersError ? { trustedFoldersError } : {}),
  });

  return {
    revision,
    folderTrustEnabled,
    ideTrust,
    trustedFolders: Object.freeze({ ...parsedTrustedFolders.config }),
    ...(settingsError ? { settingsError } : {}),
    ...(trustedFoldersError ? { trustedFoldersError } : {}),
  };
}

function explicitTrustLevel(
  snapshot: DaemonTrustPolicySnapshot,
  workspaceCwd: string,
): TrustLevel | null {
  return getExplicitTrustLevel(snapshot.trustedFolders, workspaceCwd);
}

export function evaluateDaemonWorkspaceTrust(
  snapshot: DaemonTrustPolicySnapshot,
  workspaceCwd: string,
  processCwd = process.cwd(),
): DaemonWorkspaceTrustDecision {
  if (snapshot.settingsError) {
    return {
      state: 'error',
      targetTrusted: false,
      source: 'none',
      explicitTrustLevel: null,
      error: snapshot.settingsError,
    };
  }
  if (!snapshot.folderTrustEnabled) {
    return {
      state: 'trusted',
      targetTrusted: true,
      source: 'disabled',
      explicitTrustLevel: null,
    };
  }
  if (
    snapshot.ideTrust !== undefined &&
    arePathsEquivalent(workspaceCwd, processCwd)
  ) {
    return {
      state: snapshot.ideTrust ? 'trusted' : 'untrusted',
      targetTrusted: snapshot.ideTrust,
      source: 'ide',
      explicitTrustLevel: null,
    };
  }
  if (snapshot.trustedFoldersError) {
    return {
      state: 'error',
      targetTrusted: false,
      source: 'none',
      explicitTrustLevel: null,
      error: snapshot.trustedFoldersError,
    };
  }

  const folders = new LoadedTrustedFolders(
    {
      path: getTrustedFoldersPath(),
      config: { ...snapshot.trustedFolders },
    },
    [],
  );
  const trusted = folders.isPathTrusted(workspaceCwd);
  return {
    state:
      trusted === true
        ? 'trusted'
        : trusted === false
          ? 'untrusted'
          : 'unknown',
    targetTrusted: trusted === true,
    source: trusted === undefined ? 'none' : 'file',
    explicitTrustLevel: explicitTrustLevel(snapshot, workspaceCwd),
  };
}
