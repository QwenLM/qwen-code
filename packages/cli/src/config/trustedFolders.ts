/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import lockfile from 'proper-lockfile';
import type { WorkflowAncestorTrustProvider } from '@qwen-code/qwen-code-core/config/config.js';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { ideContextStore } from '@qwen-code/qwen-code-core/ide/ideContext.js';
import { atomicWriteFileSync } from '@qwen-code/qwen-code-core/utils/atomicFileWrite.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import {
  FatalConfigError,
  getErrorMessage,
} from '@qwen-code/qwen-code-core/utils/errors.js';
import type { Settings } from './settings.js';
import { parseJsoncObject, updateJsoncContent } from '../utils/jsonc-editor.js';
import {
  arePathsEquivalent,
  getPathComparisonVariants,
  isWithinRoot,
} from './path-comparison.js';
import {
  buildTrustPrecedenceRules,
  resolveTrustDecision,
  resolveTrustRule,
} from './trust-precedence.js';
import { isWorkflowAncestorDirectorySafe } from './workflow-ancestor-directory-safety.js';

const debugLogger = createDebugLogger('TRUSTED_FOLDERS');

export const TRUSTED_FOLDERS_FILENAME = 'trustedFolders.json';

export function getTrustedFoldersPath(): string {
  if (process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH']) {
    return process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'];
  }
  // Resolve lazily on every call: see settings.ts:getUserSettingsPath for why
  // a top-level const would be stale after `preResolveHomeEnvOverrides()`.
  return path.join(Storage.getGlobalQwenDir(), TRUSTED_FOLDERS_FILENAME);
}

export enum TrustLevel {
  TRUST_FOLDER = 'TRUST_FOLDER',
  TRUST_PARENT = 'TRUST_PARENT',
  DO_NOT_TRUST = 'DO_NOT_TRUST',
}

export interface TrustRule {
  path: string;
  trustLevel: TrustLevel;
}

export interface TrustedFoldersError {
  message: string;
  path: string;
}

export interface TrustedFoldersFile {
  config: Record<string, TrustLevel>;
  path: string;
}

export interface TrustResult {
  isTrusted: boolean | undefined;
  source: 'ide' | 'file' | undefined;
}

export type TrustedFoldersChangeListener = () => void;

const trustedFoldersChangeListeners = new Set<TrustedFoldersChangeListener>();

export function onTrustedFoldersChanged(
  listener: TrustedFoldersChangeListener,
): () => void {
  trustedFoldersChangeListeners.add(listener);
  return () => trustedFoldersChangeListeners.delete(listener);
}

function notifyTrustedFoldersChanged(): void {
  for (const listener of trustedFoldersChangeListeners) listener();
}

export type WorkspaceTrustState = 'trusted' | 'untrusted' | 'unknown';

export type WorkspaceTrustSource = 'disabled' | 'ide' | 'file' | 'none';

export interface WorkspaceTrustStatus {
  v: 1;
  workspaceCwd: string;
  folderTrustEnabled: boolean;
  effective: {
    state: WorkspaceTrustState;
    source: WorkspaceTrustSource;
  };
  explicitTrustLevel: TrustLevel | null;
  requiresDaemonRestartForChanges: true;
}

export class LoadedTrustedFolders {
  constructor(
    readonly user: TrustedFoldersFile,
    readonly errors: TrustedFoldersError[],
  ) {}

  get rules(): TrustRule[] {
    return Object.entries(this.user.config).map(([path, trustLevel]) => ({
      path,
      trustLevel,
    }));
  }

  /**
   * Returns true or false if the path should be "trusted". This function
   * should only be invoked when the folder trust setting is active.
   *
   * @param location path
   * @returns
   */
  isPathTrusted(location: string): boolean | undefined {
    return resolveTrustDecision(
      buildTrustPrecedenceRules(this.rules),
      getPathComparisonVariants(location),
    );
  }

  setValue(
    path: string,
    trustLevel: TrustLevel,
    preserveExistingTrust = false,
  ): void {
    const committedConfig = writeTrustedFolders(
      this.user.path,
      (diskConfig) => {
        const existing = diskConfig[path];
        if (
          preserveExistingTrust &&
          (existing === TrustLevel.TRUST_FOLDER ||
            existing === TrustLevel.TRUST_PARENT)
        ) {
          return diskConfig;
        }
        return { ...diskConfig, [path]: trustLevel };
      },
    );
    this.user.config = committedConfig;
    notifyTrustedFoldersChanged();
  }
}

let loadedTrustedFolders: LoadedTrustedFolders | undefined;

/**
 * FOR TESTING PURPOSES ONLY.
 * Resets the in-memory cache of the trusted folders configuration.
 */
export function resetTrustedFoldersForTesting(): void {
  loadedTrustedFolders = undefined;
}

export function loadTrustedFolders(): LoadedTrustedFolders {
  loadedTrustedFolders ??= readTrustedFoldersFile(false);
  return loadedTrustedFolders;
}

export function loadTrustedFoldersFresh(): LoadedTrustedFolders {
  return readTrustedFoldersFile(true);
}

function readTrustedFoldersFile(validateRules: boolean): LoadedTrustedFolders {
  const errors: TrustedFoldersError[] = [];
  let userConfig: Record<string, TrustLevel> = {};

  const userPath = getTrustedFoldersPath();

  // Load user trusted folders
  try {
    if (fs.existsSync(userPath)) {
      const content = fs.readFileSync(userPath, 'utf-8');
      const parsed = parseJsoncObject(content);
      if (validateRules) assertTrustedFoldersConfig(parsed);
      userConfig = parsed as Record<string, TrustLevel>;
    }
  } catch (error: unknown) {
    errors.push({
      message:
        error instanceof Error &&
        error.message === 'JSONC document root is not a JSON object.'
          ? 'Trusted folders file is not a valid JSON object.'
          : getErrorMessage(error),
      path: userPath,
    });
  }

  return new LoadedTrustedFolders(
    { path: userPath, config: userConfig },
    errors,
  );
}

export function createLocalWorkflowAncestorTrustProvider(
  settings: Settings,
): WorkflowAncestorTrustProvider {
  return async (ancestorDirs, canonicalTargetDir) => {
    if (!isFolderTrustEnabled(settings)) {
      return ancestorDirs.map(isWorkflowAncestorDirectorySafe);
    }
    if (ideContextStore.get()?.workspaceState?.isTrusted === false) {
      return ancestorDirs.map(() => false);
    }
    const folders = loadTrustedFoldersFresh();
    if (folders.errors.length > 0) {
      debugLogger.warn(
        'Workflow ancestor trust denied: invalid trusted folders snapshot:',
        folders.errors
          .map((error) => `${error.path}: ${error.message}`)
          .join('; '),
      );
      return ancestorDirs.map(() => false);
    }
    if (folders.isPathTrusted(canonicalTargetDir) !== true) {
      return ancestorDirs.map(() => false);
    }
    return ancestorDirs.map(
      (directory) => folders.isPathTrusted(directory) === true,
    );
  };
}

export function saveTrustedFolders(
  trustedFoldersFile: TrustedFoldersFile,
): void {
  writeTrustedFolders(trustedFoldersFile.path, () => ({
    ...trustedFoldersFile.config,
  }));
}

function assertTrustedFoldersConfig(
  config: Record<string, unknown>,
): asserts config is Record<string, TrustLevel> {
  for (const [rulePath, trustLevel] of Object.entries(config)) {
    if (!Object.values(TrustLevel).includes(trustLevel as TrustLevel)) {
      throw new FatalConfigError(
        `Invalid trusted folder rule for ${JSON.stringify(rulePath)}.`,
      );
    }
  }
}

function writeTrustedFolders(
  filePath: string,
  update: (
    diskConfig: Record<string, TrustLevel>,
  ) => Record<string, TrustLevel>,
): Record<string, TrustLevel> {
  const dirPath = path.dirname(filePath);
  if (!fs.existsSync(dirPath)) {
    fs.mkdirSync(dirPath, { recursive: true });
  }

  const release = lockfile.lockSync(filePath, {
    realpath: false,
    stale: 10_000,
    onCompromised: (err) => {
      debugLogger.warn('trusted folders lock compromised:', err);
    },
  });
  try {
    let originalContent = '{}';
    if (fs.existsSync(filePath)) {
      const stat = fs.lstatSync(filePath);
      if (stat.isSymbolicLink() || !stat.isFile()) {
        throw new FatalConfigError(
          'Trusted folders path must be a regular file.',
        );
      }
      originalContent = fs.readFileSync(filePath, 'utf-8');
    }

    let parsed: Record<string, unknown>;
    try {
      parsed = parseJsoncObject(originalContent);
    } catch (error) {
      if (
        error instanceof Error &&
        error.message === 'JSONC document root is not a JSON object.'
      ) {
        throw new FatalConfigError(
          'Trusted folders file is not a valid JSON object.',
        );
      }
      throw error;
    }
    const diskConfig = Object.fromEntries(Object.entries(parsed));
    assertTrustedFoldersConfig(diskConfig);
    const nextConfig = update({ ...diskConfig });
    assertTrustedFoldersConfig(nextConfig);
    const content = updateJsoncContent(originalContent, nextConfig, true);

    atomicWriteFileSync(
      filePath,
      content,
      // noFollow: refuse to follow any pre-placed symlink at the
      // config path — a redirected write could either leak the
      // trusted-folder list to an attacker target or leave the user's
      // real config silently stale. Matches the credential write
      // sites' security posture (sharedTokenManager, oauth-token-storage,
      // file-token-storage all use noFollow:true).
      { encoding: 'utf-8', mode: 0o600, forceMode: true, noFollow: true },
    );
    return nextConfig;
  } finally {
    try {
      release();
    } catch {
      // The atomic write is authoritative; stale-lock cleanup is retryable.
    }
  }
}

/** Is folder trust feature enabled per the current applied settings */
export function isFolderTrustEnabled(settings: Settings): boolean {
  const folderTrustSetting = settings.security?.folderTrust?.enabled ?? false;
  return folderTrustSetting;
}

export function getExplicitTrustLevel(
  trustConfig: Record<string, TrustLevel>,
  workspaceCwd: string,
): TrustLevel | null {
  const winner = resolveTrustRule(
    buildTrustPrecedenceRules(
      Object.entries(trustConfig).map(([rulePath, trustLevel]) => ({
        path: rulePath,
        trustLevel,
      })),
    ),
    getPathComparisonVariants(workspaceCwd),
  );
  return winner?.payload ?? null;
}

function loadTrustedFoldersWithOverrides(
  trustConfig?: Record<string, TrustLevel>,
): LoadedTrustedFolders {
  const folders = loadTrustedFolders();

  if (folders.errors.length > 0) {
    const errorMessages = folders.errors.map(
      (error) => `Error in ${error.path}: ${error.message}`,
    );
    throw new FatalConfigError(
      `${errorMessages.join('\n')}\nPlease fix the configuration file and try again.`,
    );
  }

  if (trustConfig) {
    // Return a fresh instance instead of mutating the cached singleton. Callers
    // pass an override to *preview* trust status for a tentative config (e.g.
    // useTrustModify's updateTrustLevel, which builds the config "to check the
    // new trust status without writing"). Mutating the cached singleton here
    // would leak that unconfirmed config into every later loadTrustedFolders()
    // read and persist it on the next setValue().
    return new LoadedTrustedFolders(
      { ...folders.user, config: trustConfig },
      folders.errors,
    );
  }

  return folders;
}

function trustStatusToResult(status: WorkspaceTrustStatus): TrustResult {
  if (status.effective.source === 'disabled') {
    return { isTrusted: true, source: undefined };
  }
  return {
    isTrusted:
      status.effective.state === 'trusted'
        ? true
        : status.effective.state === 'untrusted'
          ? false
          : undefined,
    source:
      status.effective.source === 'file' || status.effective.source === 'ide'
        ? status.effective.source
        : undefined,
  };
}

/**
 * Whether the trust file's deciding rule for `location` sits on a folder
 * strictly inside the IDE workspace root `root`. The IDE decides for its
 * whole workspace; a rule set on a folder below it is more specific and
 * wins, as the most specific rule does within the file.
 */
function hasTrustRuleBelowRoot(
  trustConfig: Record<string, TrustLevel> | undefined,
  location: string,
  root: string | undefined,
): boolean {
  // The root itself (or the cwd the IDE answered for) is the IDE's to decide;
  // only a nested location reads the trust file.
  if (root === undefined || arePathsEquivalent(location, root)) return false;
  const folders = loadTrustedFoldersWithOverrides(trustConfig);
  const rule = resolveTrustRule(
    buildTrustPrecedenceRules(folders.rules),
    getPathComparisonVariants(location),
  );
  if (!rule) return false;
  const rootVariants = getPathComparisonVariants(root);
  return [...rule.variants].some((ruleVariant) =>
    [...rootVariants].some(
      (rootVariant) =>
        ruleVariant !== rootVariant && isWithinRoot(ruleVariant, rootVariant),
    ),
  );
}

/**
 * The trust file's decision for `location` when its deciding rule sits
 * strictly inside the IDE workspace root `root`, which then wins over the
 * IDE's answer; `undefined` leaves the decision to the IDE.
 */
export function getTrustFileDecisionBelowIdeRoot(
  settings: Settings,
  location: string,
  root: string | undefined,
  trustConfig?: Record<string, TrustLevel>,
): boolean | undefined {
  if (
    !isFolderTrustEnabled(settings) ||
    !hasTrustRuleBelowRoot(trustConfig, location, root)
  ) {
    return undefined;
  }
  return loadTrustedFoldersWithOverrides(trustConfig).isPathTrusted(location);
}

export function getWorkspaceTrustStatus(
  settings: Settings,
  workspaceCwd: string,
  trustConfig?: Record<string, TrustLevel>,
): WorkspaceTrustStatus {
  if (!isFolderTrustEnabled(settings)) {
    return {
      v: 1,
      workspaceCwd,
      folderTrustEnabled: false,
      effective: { state: 'trusted', source: 'disabled' },
      explicitTrustLevel: null,
      requiresDaemonRestartForChanges: true,
    };
  }

  const ideTrust = ideContextStore.getWorkspaceTrustScope(workspaceCwd);
  if (
    ideTrust !== undefined &&
    !hasTrustRuleBelowRoot(trustConfig, workspaceCwd, ideTrust.root)
  ) {
    return {
      v: 1,
      workspaceCwd,
      folderTrustEnabled: true,
      effective: {
        state: ideTrust.isTrusted ? 'trusted' : 'untrusted',
        source: 'ide',
      },
      explicitTrustLevel: null,
      requiresDaemonRestartForChanges: true,
    };
  }

  const folders = loadTrustedFoldersWithOverrides(trustConfig);
  const isTrusted = folders.isPathTrusted(workspaceCwd);
  const state: WorkspaceTrustState =
    isTrusted === true
      ? 'trusted'
      : isTrusted === false
        ? 'untrusted'
        : 'unknown';
  return {
    v: 1,
    workspaceCwd,
    folderTrustEnabled: true,
    effective: {
      state,
      source: isTrusted === undefined ? 'none' : 'file',
    },
    explicitTrustLevel: getExplicitTrustLevel(
      folders.user.config,
      workspaceCwd,
    ),
    requiresDaemonRestartForChanges: true,
  };
}

export function isWorkspaceTrusted(
  settings: Settings,
  trustConfig?: Record<string, TrustLevel>,
  workspacePath?: string,
): TrustResult {
  if (!isFolderTrustEnabled(settings)) {
    return { isTrusted: true, source: undefined };
  }

  if (workspacePath === undefined) {
    const ideTrust = ideContextStore.get()?.workspaceState?.isTrusted;
    if (ideTrust !== undefined) {
      const fileTrust = getTrustFileDecisionBelowIdeRoot(
        settings,
        process.cwd(),
        ideContextStore.getWorkspaceTrustScope(process.cwd())?.root,
        trustConfig,
      );
      return fileTrust === undefined
        ? { isTrusted: ideTrust, source: 'ide' }
        : { isTrusted: fileTrust, source: 'file' };
    }
  }

  return trustStatusToResult(
    getWorkspaceTrustStatus(
      settings,
      workspacePath ?? process.cwd(),
      trustConfig,
    ),
  );
}
