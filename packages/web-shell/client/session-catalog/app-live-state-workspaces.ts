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
  /**
   * The Session Overview is displayed. Its pollable set is then known here
   * without waiting for the panel's report, so coverage is declared on the
   * panel's first commit and no discarded `detail=full` request gets armed.
   */
  overviewOpen?: boolean;
  lockedWorkspaceCwd?: string;
  getLiveStateUserCount: (cwd: string) => number;
  selfRetainedCwds?: ReadonlySet<string>;
  isAbsolutePath: (cwd: string) => boolean;
}

/**
 * Resolve the workspace cwds that the app-level live-state poller should run.
 * Without the sidebar, it covers the active session, mounted split panes, and
 * the session overview's displayed set. With the sidebar enabled, it fills
 * only the overview workspaces not currently covered by another live-state
 * owner (such as a filtered or custom-content sidebar), plus the trusted Live
 * connection workspaces that the sidebar poller excludes, using retain-count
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
  overviewOpen = false,
  lockedWorkspaceCwd,
  getLiveStateUserCount,
  selfRetainedCwds,
  isAbsolutePath,
}: ResolveAppLiveStateWorkspaceCwdsInput): string[] {
  const overviewTargets = new Set(overviewLiveStateWorkspaceCwds);
  if (overviewOpen) {
    // Mirror the panel's own scope: a host-locked shell shows only that
    // workspace, otherwise every primary or trusted workspace.
    for (const entry of workspaces) {
      const inScope = lockedWorkspaceCwd
        ? entry.cwd === lockedWorkspaceCwd
        : entry.primary || entry.trusted;
      if (
        inScope &&
        entry.trusted &&
        entry.kind !== 'live' &&
        isAbsolutePath(entry.cwd)
      ) {
        overviewTargets.add(entry.cwd);
      }
    }
    if (
      workspaces.length === 0 &&
      connectionWorkspaceCwd &&
      isAbsolutePath(connectionWorkspaceCwd) &&
      (!lockedWorkspaceCwd || lockedWorkspaceCwd === connectionWorkspaceCwd)
    ) {
      overviewTargets.add(connectionWorkspaceCwd);
    }
  }
  if (sidebarEnabled) {
    const liveConnectionCwds =
      connectionSessionId && connectionSessionContextKind === 'live'
        ? trustedLiveWorkspaces
            .filter(
              (entry) =>
                entry.kind === 'live' &&
                entry.trusted &&
                isAbsolutePath(entry.cwd),
            )
            .map((entry) => entry.cwd)
        : [];
    if (overviewTargets.size === 0 && liveConnectionCwds.length === 0) {
      return [];
    }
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
    return [...new Set([...candidates, ...liveConnectionCwds])].filter(
      (cwd) =>
        getLiveStateUserCount(cwd) <= (selfRetainedCwds?.has(cwd) ? 1 : 0),
    );
  }

  const targets = new Set<string>([...splitPaneWorkspaces, ...overviewTargets]);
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
