/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonWorkspaceCapability } from '@qwen-code/sdk/daemon';

export interface ResolveAppLiveStateWorkspaceCwdsInput {
  sidebarEnabled: boolean;
  workspaces: readonly DaemonWorkspaceCapability[];
  trustedLiveWorkspaces: readonly DaemonWorkspaceCapability[];
  splitPaneWorkspaces: readonly string[];
  overviewLiveStateWorkspaceCwds: readonly string[];
  connectionSessionId?: string;
  connectionSessionContextKind?: string;
  connectionWorkspaceCwd?: string;
  getLiveStateUserCount: (cwd: string) => number;
  selfRetainedCwds?: ReadonlySet<string>;
  isAbsolutePath: (cwd: string) => boolean;
}

/**
 * Resolve the workspace cwds that the app-level live-state poller should run.
 * Without the sidebar, it covers the active session, mounted split panes, and
 * the session overview's displayed set. With the sidebar enabled, it fills
 * only the overview workspaces not currently covered by another live-state
 * owner (such as a filtered or custom-content sidebar), using retain-count
 * subtraction so ownership handoffs stay duplicate-free and oscillation-free.
 */
export function resolveAppLiveStateWorkspaceCwds({
  sidebarEnabled,
  workspaces,
  trustedLiveWorkspaces,
  splitPaneWorkspaces,
  overviewLiveStateWorkspaceCwds,
  connectionSessionId,
  connectionSessionContextKind,
  connectionWorkspaceCwd,
  getLiveStateUserCount,
  selfRetainedCwds,
  isAbsolutePath,
}: ResolveAppLiveStateWorkspaceCwdsInput): string[] {
  if (sidebarEnabled) {
    if (overviewLiveStateWorkspaceCwds.length === 0) return [];
    const overviewTargets = new Set(overviewLiveStateWorkspaceCwds);
    const candidates =
      workspaces.length > 0
        ? workspaces
            .filter(
              (entry) =>
                overviewTargets.has(entry.cwd) &&
                entry.trusted &&
                entry.kind !== 'live' &&
                isAbsolutePath(entry.cwd),
            )
            .map((entry) => entry.cwd)
        : connectionWorkspaceCwd &&
            isAbsolutePath(connectionWorkspaceCwd) &&
            overviewTargets.has(connectionWorkspaceCwd)
          ? [connectionWorkspaceCwd]
          : [];
    return candidates.filter(
      (cwd) =>
        getLiveStateUserCount(cwd) <= (selfRetainedCwds?.has(cwd) ? 1 : 0),
    );
  }

  const targets = new Set<string>([
    ...splitPaneWorkspaces,
    ...overviewLiveStateWorkspaceCwds,
  ]);
  if (connectionSessionId) {
    if (connectionSessionContextKind === 'live') {
      for (const entry of trustedLiveWorkspaces) targets.add(entry.cwd);
    } else if (connectionWorkspaceCwd) {
      targets.add(connectionWorkspaceCwd);
    }
  }
  if (workspaces.length === 0) {
    return connectionWorkspaceCwd &&
      isAbsolutePath(connectionWorkspaceCwd) &&
      targets.has(connectionWorkspaceCwd)
      ? [connectionWorkspaceCwd]
      : [];
  }
  return workspaces
    .filter(
      (entry) =>
        targets.has(entry.cwd) && entry.trusted && isAbsolutePath(entry.cwd),
    )
    .map((entry) => entry.cwd);
}
