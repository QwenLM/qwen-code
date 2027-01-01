/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/** One registered workspace runtime, as `GET /capabilities` lists it. */
export interface DaemonWorkspaceCapability {
  id: string;
  cwd: string;
  displayName?: string;
  ssh?: { host: string; port?: number; directory: string };
  primary: boolean;
  trusted: boolean;
  /**
   * New whenever the workspace is registered again. Pass it to a restore to
   * refuse a re-registered runtime. Absent from daemons that predate it.
   */
  workspaceGeneration?: string;
  /** Generation-bound Files routes with server-verified session checkout. */
  scopedFiles?: boolean;
  /** This workspace supports cross-workspace session references and their picker. */
  crossWorkspaceSessionReferences?: boolean;
  /** Whether persistent Agent collaboration is enabled for this workspace. */
  agentCollaborationEnabled?: boolean;
  codexDiagnostics?: boolean;
  /** Whether this local client can use the workspace's local Codex routes. */
  localCodex?: boolean;
  /** Whether new sessions in this workspace can use Workflow. */
  workflowsEnabled?: boolean;
  /**
   * False when this active workspace structurally cannot use Generated UI.
   * Absent when the workspace is available, inactive, or the daemon predates
   * this field.
   */
  generatedUiAvailable?: boolean;
  /**
   * False when this active workspace is structurally ineligible for Event
   * Inbox GitHub PR settings and tasks (for example non-existing provenance).
   * Absent when eligible, inactive, or the daemon predates this field.
   */
  inboxPrEligible?: boolean;
  /** Whether this runtime can be removed without restarting the daemon. */
  removable?: boolean;
  /**
   * Membership in the daemon startup set: always the primary (including the
   * implicit cwd primary), plus every `--workspace` secondary. Only on a
   * removable row does it imply an external launch script to update.
   */
  startup?: boolean;
  /** Daemon-owned Live conversation runtime. */
  kind?: 'live';
}

export interface DaemonWorkspaceUpdate {
  displayName: string | null;
}
