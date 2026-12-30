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

export interface ServeStagedUpdate {
  activate(): Promise<unknown>;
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

export interface ServeSelfUpdateHost {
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
    options?: { releaseTag?: string },
  ): Promise<ServeStagedUpdate>;
  stageManagedNpmUpdate(
    latestVersion: string,
    launcher: string,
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

export interface ServeHost {
  /** The host's ACP child can materialize deferred files before using them. */
  readonly supportsLazyWorktree?: boolean;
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
