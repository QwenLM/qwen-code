/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonStatusProvider } from '@qwen-code/acp-bridge/bridgeOptions';
import type { WorkspaceProvidersStatusProvider } from './workspace-providers-status.js';
import type { WorkspaceSkillsStatusProvider } from './workspace-skills-status.js';

export function createLazyDaemonStatusProvider(
  factory: () => DaemonStatusProvider,
): DaemonStatusProvider {
  let instance: DaemonStatusProvider | undefined;
  const get = (): DaemonStatusProvider => (instance ??= factory());
  return {
    getEnvStatus(boundWorkspace, acpChannelLive) {
      return get().getEnvStatus(boundWorkspace, acpChannelLive);
    },
    getDaemonPreflightCells(boundWorkspace) {
      return get().getDaemonPreflightCells(boundWorkspace);
    },
  };
}

export function createLazyWorkspaceProvidersStatusProvider(
  factory: () => WorkspaceProvidersStatusProvider,
): WorkspaceProvidersStatusProvider {
  let instance: WorkspaceProvidersStatusProvider | undefined;
  return (workspaceCwd, acpChannelLive) => {
    instance ??= factory();
    return instance(workspaceCwd, acpChannelLive);
  };
}

export function createLazyWorkspaceSkillsStatusProvider(
  factory: () => WorkspaceSkillsStatusProvider,
): WorkspaceSkillsStatusProvider {
  let instance: WorkspaceSkillsStatusProvider | undefined;
  const provider = ((workspaceCwd: string) => {
    instance ??= factory();
    return instance(workspaceCwd);
  }) as WorkspaceSkillsStatusProvider;
  provider.invalidate = (workspaceCwd: string) => {
    instance?.invalidate?.(workspaceCwd);
  };
  provider.dispose = async () => {
    if (!instance) return;
    await instance.dispose?.();
  };
  return provider;
}
