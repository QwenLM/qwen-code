/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ExtensionManager } from '@qwen-code/qwen-code-core/extension/extensionManager.js';

export interface ServeInstallationInfo {
  packageManager: string;
  isGlobal: boolean;
  isStandalone?: boolean;
  standaloneDir?: string;
  updateCommand?: string;
  updateMessage?: string;
}

export type ServeUpdateCheckResult =
  | {
      status: 'update';
      info: {
        update: {
          current: string;
          latest: string;
          releaseTag?: string;
        };
      };
    }
  | { status: 'up-to-date'; currentVersion?: string }
  | { status: 'skipped'; reason: string; currentVersion?: string }
  | { status: 'error'; error: unknown; currentVersion?: string };

export interface ServeManagedRuntimeTarget {
  runtimeVersion: string;
  serverSha256?: string;
}

export interface ServeStagedUpdate {
  activate(
    beforeActivate?: () => Promise<{ rollback?(): void } | undefined>,
  ): Promise<unknown>;
  installedIdentity?: { dev: number; ino: number; birthtimeMs: number };
  rollbackActivation?(): void;
  recoveryStamp?: string;
  npmPin?: string;
  managedRuntimeTarget?: ServeManagedRuntimeTarget;
  cleanup(): void | Promise<void>;
}

export interface ServeManagedNpmVersionLease {
  release(): Promise<void>;
}

export interface ServeManagedNpmPruneOptions {
  keepVersions?: number;
  dryRun?: boolean;
  now?: () => number;
  onWarning?: (message: string) => void;
}

export interface ServeManagedNpmPruneResult {
  removed: number;
  orphanedStagingRemoved: number;
  reclaimedBytes: number;
  errors: number;
  incomplete?: boolean;
  incompleteReason?: string;
}

export interface ServeManagedRecoveryLauncher {
  file: string;
  args: string[];
}

export interface ServeSelfUpdateHost {
  recoverManagedUpdate?(handoff: string): Promise<ServeManagedRecoveryLauncher>;
  checkForUpdatesDetailed(): Promise<ServeUpdateCheckResult>;
  describeUpdateCheckFailure(error: unknown): string | Promise<string>;
  getInstallationInfo(
    projectRoot: string,
    isCheckUpdateDisabled: boolean,
  ): ServeInstallationInfo | Promise<ServeInstallationInfo>;
  formatUpdateInstructions(
    installation: ServeInstallationInfo,
    latestVersion: string,
  ): string[] | Promise<string[]>;
  prepareStandaloneUpdate(
    standaloneDir: string,
    latestVersion: string,
    options?: {
      releaseTag?: string;
      managedRuntime?: 'installed' | 'explicit';
    },
  ): Promise<ServeStagedUpdate>;
  stageManagedNpmUpdate(
    latestVersion: string,
    launcher: string,
    managedRuntime?: 'installed' | 'explicit',
  ): Promise<ServeStagedUpdate>;
  /**
   * Holds the running managed npm version against pruning by another process.
   * Resolves to null when this process does not run a managed version.
   */
  ensureManagedNpmVersionLease(): Promise<ServeManagedNpmVersionLease | null>;
  pruneManagedNpmVersions(
    options: ServeManagedNpmPruneOptions,
  ): Promise<ServeManagedNpmPruneResult>;
}

export interface ServeMemoryImportTarget {
  readonly layout: 'harness';
  readonly userDir: string;
  readonly projectDir: string;
  readonly anchorDir: string;
}

export interface ServeHost {
  /** The host's ACP child can materialize deferred files before using them. */
  readonly supportsLazyWorktree?: boolean;
  /**
   * Resolves non-legacy auto-memory target directories for memory import when
   * the host's ACP child uses the harness memory layout.
   */
  resolveMemoryImportTarget?(
    projectRoot: string,
    env?: NodeJS.ProcessEnv,
  ): Promise<ServeMemoryImportTarget> | ServeMemoryImportTarget;
  getVersion(): Promise<string>;
  getDefaultSandboxImage?(): Promise<string | undefined>;
  /**
   * Loads the host's extension support and resolves to the function that
   * builds an extension manager for a workspace. The two steps stay apart so
   * a caller can tell a load failure from a failure to read extensions.
   */
  loadExtensionManagerFactory?(): Promise<
    (workspaceDir: string) => Promise<ExtensionManager>
  >;
  readonly selfUpdate?: ServeSelfUpdateHost;
  /**
   * For a host that carries Web Shell inside its executable: writes what is
   * missing of it below `cacheDir` and returns its directory.
   */
  unpackWebShell?(cacheDir: string): string;
}

const defaultServeHost: ServeHost = {
  getVersion: async () => process.env['CLI_VERSION'] || 'unknown',
  getDefaultSandboxImage: async () => process.env['CLI_SANDBOX_IMAGE_URI'],
};

let activeServeHost: ServeHost = defaultServeHost;

export function getServeHost(): ServeHost {
  return activeServeHost;
}

export function setServeHost(host: ServeHost): void {
  activeServeHost = host;
}

export function resetServeHost(): void {
  activeServeHost = defaultServeHost;
}
