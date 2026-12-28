/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonStatusProvider } from '@qwen-code/acp-bridge/bridgeOptions';
import type { WorkspaceProvidersStatusProvider } from './workspace-providers-status.js';
import type { createWorkspaceSkillsStatusProvider } from './workspace-skills-status.js';

type RealWorkspaceSkillsStatusProvider = ReturnType<
  typeof createWorkspaceSkillsStatusProvider
>;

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

export function createDeferredWorkspaceSkillsStatusProvider(
  factory: () => RealWorkspaceSkillsStatusProvider,
): RealWorkspaceSkillsStatusProvider {
  let instance: RealWorkspaceSkillsStatusProvider | undefined;
  let closed = false;
  let disposed = false;
  const get = (): RealWorkspaceSkillsStatusProvider => {
    if (!instance) {
      instance = factory();
      if (closed) {
        disposed = true;
        void instance.dispose?.().catch(() => {});
      }
    }
    return instance;
  };
  const provider = ((workspaceCwd: string) =>
    get()(workspaceCwd)) as RealWorkspaceSkillsStatusProvider;
  provider.snapshot = async (workspaceCwd: string) =>
    get().snapshot(workspaceCwd);
  provider.invalidate = (workspaceCwd: string) => {
    instance?.invalidate?.(workspaceCwd);
  };
  provider.dispose = async () => {
    closed = true;
    if (!instance || disposed) return;
    disposed = true;
    await instance.dispose?.();
  };
  return provider;
}
