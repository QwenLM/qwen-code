/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonWorkspaceCapability } from '@qwen-code/sdk/daemon';

export interface WorkspaceMutationEligibility {
  registeredWorkspaces?: readonly DaemonWorkspaceCapability[];
  workspaceCatalogAdvertised: boolean;
  primaryCwd?: string;
  workspaceQualifiedRestCoreEnabled: boolean;
}

export function isPrimaryWorkspace(
  registeredWorkspaces: readonly DaemonWorkspaceCapability[] | undefined,
  workspaceCatalogAdvertised: boolean,
  primaryCwd: string | undefined,
  workspaceCwd: string,
): boolean {
  const workspaceEntry = registeredWorkspaces?.find(
    (entry) => entry.cwd === workspaceCwd,
  );
  if (workspaceEntry && !workspaceEntry.trusted) return false;
  if (workspaceEntry?.primary) return true;
  return (
    !workspaceEntry &&
    !workspaceCatalogAdvertised &&
    workspaceCwd === primaryCwd
  );
}

export function isRegisteredTrustedWorkspace(
  registeredWorkspaces: readonly DaemonWorkspaceCapability[] | undefined,
  workspaceCwd: string | undefined,
): boolean {
  return (
    registeredWorkspaces?.some(
      (entry) => entry.cwd === workspaceCwd && entry.trusted,
    ) === true
  );
}

export function canUseWorkspaceMutation(
  options: WorkspaceMutationEligibility & { workspaceCwd: string },
): boolean {
  return (
    isPrimaryWorkspace(
      options.registeredWorkspaces,
      options.workspaceCatalogAdvertised,
      options.primaryCwd,
      options.workspaceCwd,
    ) ||
    (isRegisteredTrustedWorkspace(
      options.registeredWorkspaces,
      options.workspaceCwd,
    ) &&
      options.workspaceQualifiedRestCoreEnabled)
  );
}

export function canSendOverviewStackRetargetToWorkspace(
  options: WorkspaceMutationEligibility & {
    connectionWorkspaceCwd?: string;
    overviewWorkspaceCwd?: string;
  },
): boolean {
  const cwd = options.connectionWorkspaceCwd;
  if (!cwd) return false;
  if (options.overviewWorkspaceCwd && options.overviewWorkspaceCwd !== cwd) {
    return false;
  }
  if (!canUseWorkspaceMutation({ ...options, workspaceCwd: cwd })) return false;
  const entry = options.registeredWorkspaces?.find(
    (candidate) => candidate.cwd === cwd,
  );
  return entry?.kind !== 'live';
}

export interface OverviewStackRetargetGate {
  sendAvailable: boolean;
  managedMode: boolean;
  sessionWriteBlocked: boolean;
  sidebarSwitchingSession: boolean;
  missingSessionState: boolean;
  connectionStatus: string;
  runtimeStopped: boolean;
  goalBlocked: boolean;
  lockedWorkspaceTrusted: boolean;
}

export function canOfferOverviewStackRetarget(
  gate: OverviewStackRetargetGate,
): boolean {
  return (
    gate.sendAvailable &&
    !gate.managedMode &&
    !gate.sessionWriteBlocked &&
    !gate.sidebarSwitchingSession &&
    !gate.missingSessionState &&
    gate.connectionStatus === 'connected' &&
    !gate.runtimeStopped &&
    !gate.goalBlocked &&
    gate.lockedWorkspaceTrusted
  );
}
