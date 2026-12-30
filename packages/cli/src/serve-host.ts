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
  async prepareStandaloneUpdate(standaloneDir, latestVersion, options) {
    const { prepareStandaloneUpdate } = await import(
      './ui/standalone-update.js'
    );
    return options
      ? prepareStandaloneUpdate(standaloneDir, latestVersion, options)
      : prepareStandaloneUpdate(standaloneDir, latestVersion);
  },
  async stageManagedNpmUpdate(latestVersion, launcher) {
    const {
      stageManagedNpmUpdate,
      activateManagedNpmUpdate,
      cleanupManagedNpmUpdate,
    } = await import('./utils/managed-npm-update.js');
    const staged = await stageManagedNpmUpdate(latestVersion, launcher);
    return {
      activate: () => activateManagedNpmUpdate(staged, latestVersion, launcher),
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
