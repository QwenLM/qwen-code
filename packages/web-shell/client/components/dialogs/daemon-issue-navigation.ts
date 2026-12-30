/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DiagnosticsSessionFilter } from './daemon-ops/daemon-ops-model';
import type { DaemonMetricsGroupId } from './daemon-metrics-groups';
import { MANAGED_LOCAL_ISSUE_CODES } from '../managed/managed-local-ops-diagnostics';

export type DaemonOverviewSection = 'runtime' | 'memory' | 'managed-local';
export type DaemonDiagnosticsSection = 'sessions' | 'logs' | 'workspace';

export type DaemonIssueNavigationTarget =
  | {
      tab: 'diagnostics';
      section: DaemonDiagnosticsSection;
      sessionFilter?: DiagnosticsSessionFilter;
    }
  | {
      tab: 'metrics';
      section: 'metrics';
      metricsGroup: DaemonMetricsGroupId;
    }
  | {
      tab: 'overview';
      section: DaemonOverviewSection;
    };

export interface DaemonIssueNavigation {
  target: DaemonIssueNavigationTarget;
  actionKey: string;
}

export const OAUTH_SECURITY_ISSUE_CODES = [
  'oauth_unauthorized_attempt',
  'oauth_probe_spike',
  'oauth_provider_error',
  'oauth_session_evicted',
] as const;

const OAUTH_SECURITY_ISSUE_CODE_SET: ReadonlySet<string> = new Set(
  OAUTH_SECURITY_ISSUE_CODES,
);

export function isOAuthSecurityIssueCode(code: string): boolean {
  return OAUTH_SECURITY_ISSUE_CODE_SET.has(code);
}

const NAVIGATION_BY_ISSUE_CODE: Readonly<
  Record<string, DaemonIssueNavigation>
> = {
  pending_permissions: {
    target: {
      tab: 'diagnostics',
      section: 'sessions',
      sessionFilter: 'pending_permissions',
    },
    actionKey: 'daemon.issue.action.pendingPermissions',
  },
  session_capacity_high: {
    target: {
      tab: 'diagnostics',
      section: 'sessions',
      sessionFilter: 'all',
    },
    actionKey: 'daemon.issue.action.sessions',
  },
  total_session_capacity_high: {
    target: {
      tab: 'diagnostics',
      section: 'sessions',
      sessionFilter: 'all',
    },
    actionKey: 'daemon.issue.action.sessions',
  },
  daemon_log_degraded: {
    target: { tab: 'diagnostics', section: 'logs' },
    actionKey: 'daemon.issue.action.logs',
  },
  ...Object.fromEntries(
    OAUTH_SECURITY_ISSUE_CODES.map((code) => [
      code,
      {
        target: { tab: 'diagnostics', section: 'logs' } as const,
        actionKey: 'daemon.issue.action.logs',
      },
    ]),
  ),
  preflight_error: {
    target: { tab: 'diagnostics', section: 'workspace' },
    actionKey: 'daemon.issue.action.workspace',
  },
  mcp_budget_exhausted: {
    target: { tab: 'diagnostics', section: 'workspace' },
    actionKey: 'daemon.issue.action.workspace',
  },
  mcp_budget_warning: {
    target: { tab: 'diagnostics', section: 'workspace' },
    actionKey: 'daemon.issue.action.workspace',
  },
  workspace_status_unavailable: {
    target: { tab: 'diagnostics', section: 'workspace' },
    actionKey: 'daemon.issue.action.workspace',
  },
  connection_capacity_high: {
    target: {
      tab: 'metrics',
      section: 'metrics',
      metricsGroup: 'connections',
    },
    actionKey: 'daemon.issue.action.metricsConnections',
  },
  rate_limit_hits: {
    target: {
      tab: 'metrics',
      section: 'metrics',
      metricsGroup: 'connections',
    },
    actionKey: 'daemon.issue.action.metricsConnections',
  },
  system_overloaded: {
    target: {
      tab: 'metrics',
      section: 'metrics',
      metricsGroup: 'latency',
    },
    actionKey: 'daemon.issue.action.metricsLatency',
  },
  daemon_memory_pressure: {
    target: { tab: 'overview', section: 'memory' },
    actionKey: 'daemon.issue.action.memory',
  },
  daemon_host_memory_high: {
    target: { tab: 'overview', section: 'memory' },
    actionKey: 'daemon.issue.action.memory',
  },
  daemon_host_memory_critical: {
    target: { tab: 'overview', section: 'memory' },
    actionKey: 'daemon.issue.action.memory',
  },
  acp_channel_down: {
    target: { tab: 'overview', section: 'runtime' },
    actionKey: 'daemon.issue.action.runtime',
  },
  acp_channel_quarantined: {
    target: { tab: 'overview', section: 'runtime' },
    actionKey: 'daemon.issue.action.runtime',
  },
  native_scanner_unavailable: {
    target: { tab: 'overview', section: 'runtime' },
    actionKey: 'daemon.issue.action.runtime',
  },
  daemon_runtime_failed: {
    target: { tab: 'overview', section: 'runtime' },
    actionKey: 'daemon.issue.action.runtime',
  },
  daemon_runtime_starting: {
    target: { tab: 'overview', section: 'runtime' },
    actionKey: 'daemon.issue.action.runtime',
  },
  ...Object.fromEntries(
    MANAGED_LOCAL_ISSUE_CODES.map((code) => [
      code,
      {
        target: { tab: 'overview', section: 'managed-local' } as const,
        actionKey: 'managedLocalOps.issue.inspect',
      },
    ]),
  ),
};

// Channel worker codes keep the existing ChannelRecoveryAction retry button
// instead of duplicating it with a navigation jump.
export function resolveDaemonIssueNavigation(issue: {
  code: string;
}): DaemonIssueNavigation | null {
  if (
    !Object.prototype.hasOwnProperty.call(NAVIGATION_BY_ISSUE_CODE, issue.code)
  ) {
    return null;
  }
  return NAVIGATION_BY_ISSUE_CODE[issue.code] ?? null;
}
