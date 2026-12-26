/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  OAUTH_SECURITY_ISSUE_CODES,
  isOAuthSecurityIssueCode,
  resolveDaemonIssueNavigation,
} from './daemon-issue-navigation';

describe('daemon-issue-navigation', () => {
  it('routes pending permissions to the diagnostics session filter', () => {
    expect(
      resolveDaemonIssueNavigation({ code: 'pending_permissions' }),
    ).toEqual({
      target: {
        tab: 'diagnostics',
        section: 'sessions',
        sessionFilter: 'pending_permissions',
      },
      actionKey: 'daemon.issue.action.pendingPermissions',
    });
  });

  it('routes session capacity issues to the sessions card with the all filter', () => {
    for (const code of [
      'session_capacity_high',
      'total_session_capacity_high',
    ]) {
      expect(resolveDaemonIssueNavigation({ code })).toEqual({
        target: {
          tab: 'diagnostics',
          section: 'sessions',
          sessionFilter: 'all',
        },
        actionKey: 'daemon.issue.action.sessions',
      });
    }
  });

  it('pins the exact OAuth security issue codes and routes each to the logs card', () => {
    expect([...OAUTH_SECURITY_ISSUE_CODES]).toEqual([
      'oauth_unauthorized_attempt',
      'oauth_probe_spike',
      'oauth_provider_error',
      'oauth_session_evicted',
    ]);
    for (const code of [
      'daemon_log_degraded',
      'oauth_unauthorized_attempt',
      'oauth_probe_spike',
      'oauth_provider_error',
      'oauth_session_evicted',
    ]) {
      expect(resolveDaemonIssueNavigation({ code })).toEqual({
        target: { tab: 'diagnostics', section: 'logs' },
        actionKey: 'daemon.issue.action.logs',
      });
    }
    for (const code of [
      'oauth_unauthorized_attempt',
      'oauth_probe_spike',
      'oauth_provider_error',
      'oauth_session_evicted',
    ]) {
      expect(isOAuthSecurityIssueCode(code)).toBe(true);
    }
    expect(isOAuthSecurityIssueCode('daemon_log_degraded')).toBe(false);
    expect(isOAuthSecurityIssueCode('rate_limit_hits')).toBe(false);
  });

  it('routes workspace diagnostics issues to the workspace card', () => {
    for (const code of [
      'preflight_error',
      'mcp_budget_exhausted',
      'mcp_budget_warning',
      'workspace_status_unavailable',
    ]) {
      expect(resolveDaemonIssueNavigation({ code })).toEqual({
        target: { tab: 'diagnostics', section: 'workspace' },
        actionKey: 'daemon.issue.action.workspace',
      });
    }
  });

  it('routes connection and rate limit issues to the connections metrics group', () => {
    for (const code of ['connection_capacity_high', 'rate_limit_hits']) {
      expect(resolveDaemonIssueNavigation({ code })).toEqual({
        target: {
          tab: 'metrics',
          section: 'metrics',
          metricsGroup: 'connections',
        },
        actionKey: 'daemon.issue.action.metricsConnections',
      });
    }
  });

  it('routes overload to the latency metrics group', () => {
    expect(resolveDaemonIssueNavigation({ code: 'system_overloaded' })).toEqual(
      {
        target: {
          tab: 'metrics',
          section: 'metrics',
          metricsGroup: 'latency',
        },
        actionKey: 'daemon.issue.action.metricsLatency',
      },
    );
  });

  it('routes memory pressure issues to the overview memory card', () => {
    for (const code of [
      'daemon_memory_pressure',
      'daemon_host_memory_high',
      'daemon_host_memory_critical',
    ]) {
      expect(resolveDaemonIssueNavigation({ code })).toEqual({
        target: { tab: 'overview', section: 'memory' },
        actionKey: 'daemon.issue.action.memory',
      });
    }
  });

  it('routes runtime health issues to the overview runtime card', () => {
    for (const code of [
      'acp_channel_down',
      'acp_channel_quarantined',
      'native_scanner_unavailable',
      'daemon_runtime_failed',
      'daemon_runtime_starting',
    ]) {
      expect(resolveDaemonIssueNavigation({ code })).toEqual({
        target: { tab: 'overview', section: 'runtime' },
        actionKey: 'daemon.issue.action.runtime',
      });
    }
  });

  it('routes managed local ops issues to the overview managed-local card', () => {
    for (const code of [
      'managed_local_java_unhealthy',
      'managed_local_java_degraded',
      'managed_local_harness_unavailable',
      'managed_local_harness_degraded',
      'managed_local_harness_draining',
      'managed_local_storage_unavailable',
      'managed_local_workers_unavailable',
      'managed_local_stale_workers',
      'managed_local_takeover_settling',
      'managed_local_ops_fetch_failed',
    ]) {
      expect(resolveDaemonIssueNavigation({ code })).toEqual({
        target: { tab: 'overview', section: 'managed-local' },
        actionKey: 'managedLocalOps.issue.inspect',
      });
    }
  });

  it('leaves channel recovery codes to the existing retry action and ignores unknown codes', () => {
    for (const code of [
      'channel_worker_exited',
      'channel_worker_partial_connect',
      'channel_restore_failed',
      'daemon_disk_low',
      'daemon_disk_critical',
      'unknown_future_code',
      'toString',
      'constructor',
      '__proto__',
    ]) {
      expect(resolveDaemonIssueNavigation({ code })).toBeNull();
    }
  });
});
