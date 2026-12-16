/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export interface DaemonWorkspaceRemovalActivity {
  sessions: number;
  activePrompts: number;
  pendingSessionStarts: number;
  acpConnections: number;
  memoryTasks: number;
  channelWorkers: number;
  voiceSessions?: number;
  workspaceRuntime?: number;
}

export interface DaemonWorkspaceRemovalResult {
  removed: true;
  workspaceId: string;
  workspaceCwd: string;
  /** Present when the removed workspace was passed via `--workspace` at startup. */
  startup?: boolean;
  /** Present when the daemon could not rewrite its discovery record after the removal committed. */
  discoveryRecordWarning?: boolean;
  forced: boolean;
  persistedRegistrationRemoved: boolean;
  activity: DaemonWorkspaceRemovalActivity;
}
