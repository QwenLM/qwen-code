/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/** One triage finding surfaced by the daemon status rollup. */
export interface DaemonStatusReportIssue {
  code: string;
  severity: 'warning' | 'error';
  message: string;
  /** Status section the issue was derived from (e.g. `workspace.mcp`). */
  section?: string;
}

/**
 * Wire projection of a quarantined ACP channel in `/daemon/status`.
 * `reason` and `executionEngine` are widened to `string` per the SDK convention
 * so clients remain forward-compatible with new daemon enum values.
 */
export interface DaemonStatusQuarantinedChannel {
  workspaceCwd?: string;
  internal?: boolean;
  channelId: string;
  reason: string;
  startedAt: string | null;
  drainDeadlineAt: string | null;
  exitUnverified: boolean;
  executionEngine?: string;
}

export type DaemonStatusChannelSnapshot = {
  live: boolean;
  quarantinedCount?: number;
  quarantined?: DaemonStatusQuarantinedChannel[];
};

export interface DaemonStatusReportSecurity {
  tokenConfigured: boolean;
  requireAuth: boolean;
  loopbackBind: boolean;
  allowOriginConfigured: boolean;
  allowOriginMode: string;
  sessionShellCommandEnabled: boolean;
  oauthEnabled?: boolean;
  canAcknowledgeOAuthAlerts?: boolean;
}
