/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  setServeHost,
  type ServeHost,
  type ServeSelfUpdateHost,
} from '@qwen-code/serve/host.js';
import { dirname } from 'node:path';
import {
  readManagedRuntimeTarget,
  type ManagedRuntimeTarget,
} from './utils/managed-runtime-target.js';
import { getPackageJson } from './utils/package.js';
import { getCliVersion } from './utils/version.js';

const cliSelfUpdateHost: ServeSelfUpdateHost = {
  async checkForUpdatesDetailed() {
    const { checkForUpdatesDetailed } = await import(
      './ui/utils/updateCheck.js'
    );
    return checkForUpdatesDetailed();
  },
  async describeUpdateCheckFailure(error: unknown) {
    const { describeUpdateCheckFailure } = await import(
      './ui/utils/updateCheck.js'
    );
    return describeUpdateCheckFailure(error);
  },
  async getInstallationInfo(projectRoot, isCheckUpdateDisabled) {
    const { getInstallationInfo } = await import('./utils/installationInfo.js');
    return getInstallationInfo(projectRoot, isCheckUpdateDisabled);
  },
  async formatUpdateInstructions(installation, latestVersion) {
    const { formatUpdateInstructions } = await import(
      './utils/installationInfo.js'
    );
    return formatUpdateInstructions(
      installation as Parameters<typeof formatUpdateInstructions>[0],
      latestVersion,
    );
  },
  async recoverManagedUpdate(stamp) {
    const { recoverManagedUpdate } = await import('./ui/standalone-update.js');
    return recoverManagedUpdate(stamp);
  },
  async prepareStandaloneUpdate(standaloneDir, latestVersion, options) {
    const { prepareStandaloneUpdate } = await import(
      './ui/standalone-update.js'
    );
    return options
      ? prepareStandaloneUpdate(standaloneDir, latestVersion, options)
      : prepareStandaloneUpdate(standaloneDir, latestVersion);
  },
  async stageManagedNpmUpdate(latestVersion, launcher, managedRuntime) {
    const {
      readInstalledManifest,
      stageManagedNpmUpdate,
      activateManagedNpmUpdate,
      cleanupManagedNpmUpdate,
    } = await import('./utils/managed-npm-update.js');
    const staged = await stageManagedNpmUpdate(latestVersion, launcher);
    let managedRuntimeTarget: ManagedRuntimeTarget | undefined;
    if (managedRuntime) {
      try {
        const pkg = await readInstalledManifest(staged.stagingDir);
        if (managedRuntime === 'explicit' && pkg.managedRuntimeAdoption !== 1)
          throw new Error(
            'Target CLI does not support Managed runtime adoption.',
          );
        managedRuntimeTarget = readManagedRuntimeTarget(pkg, latestVersion);
      } catch (error) {
        await cleanupManagedNpmUpdate(staged);
        throw error;
      }
    }
    return {
      ...(managedRuntime && managedRuntimeTarget
        ? {
            npmPin: JSON.stringify({
              bootstrap: launcher,
              updateRoot: dirname(staged.launcherRoot),
              version: latestVersion,
            }),
            managedRuntimeTarget,
          }
        : {}),
      activate: () =>
        activateManagedNpmUpdate(
          staged,
          latestVersion,
          launcher,
          managedRuntime,
          managedRuntimeTarget,
        ),
      cleanup: () => cleanupManagedNpmUpdate(staged),
    };
  },
  async ensureManagedNpmVersionLease() {
    const { ensureProcessManagedNpmVersionLease } = await import(
      './utils/managed-npm-update.js'
    );
    return ensureProcessManagedNpmVersionLease();
  },
  async pruneManagedNpmVersions(options) {
    const { pruneManagedNpmUpdateVersions } = await import(
      './utils/managed-npm-update.js'
    );
    return pruneManagedNpmUpdateVersions(options);
  },
};

export const cliServeHost: ServeHost = {
  supportsLazyWorktree: true,
  supportsContextUsageItem: true,
  supportsContextUsageMessages: true,
  getVersion: getCliVersion,
  getDefaultSandboxImage: async () =>
    process.env['CLI_SANDBOX_IMAGE_URI'] ||
    (await getPackageJson())?.config?.sandboxImageUri,
  loadExtensionManagerFactory: async () =>
    (await import('./commands/extensions/utils.js')).getExtensionManager,
  selfUpdate: cliSelfUpdateHost,
};

export function installCliServeHost(): void {
  setServeHost(cliServeHost);
}
