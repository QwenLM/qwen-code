/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { inspectSessionScannerHealth } from '@qwen-code/qwen-code-core/services/session-scanner.js';
import type { Application } from 'express';
import { writeStderrLine } from '@qwen-code/serve/support/utils/stdioHelpers.js';
import type { AcpHttpHandle } from '../acp-http/index.js';
import type { AcpSessionBridge } from '../acp-session-bridge.js';
import type {
  DeviceFlowProviderId,
  DeviceFlowRegistry,
} from '../auth/device-flow.js';
import type { DaemonCleanupSnapshot } from '../daemon-cleanup.js';
import type { DaemonLogger } from '../daemon-logger.js';
import {
  buildDaemonStatusResponse,
  type DaemonMetricsBucket,
  type DaemonPerfSnapshot,
  type DaemonSlowRouteSummary,
  type DaemonStartupSnapshot,
  parseDaemonStatusQuery,
  summarizeNativeScannerHealth,
} from '../daemon-status.js';
import type { StreamOccupancySnapshot } from '../sse-occupancy.js';
import type { RateLimiterInstance } from '../rate-limit.js';
import type { ServeOptions } from '../types.js';
import type { ChannelWorkerSnapshot } from '../channel-worker-supervisor.js';
import type { ChannelRestoreFailure } from '../channel-restore-failures.js';
import type { ChannelWorkerGroupSnapshot } from '../channel-worker-group.js';
import type { DaemonWorkspaceService } from '../workspace-service/index.js';
import { getServeProtocolVersions } from '../capabilities.js';
import type { TotalSessionAdmissionSnapshot } from '../total-session-admission.js';
import type { LoadAdmissionSnapshot } from '../load-admission.js';
import type { DiskSpaceSnapshot } from '../disk-space-monitor.js';
import type { HostMemorySnapshot } from '../host-memory-monitor.js';
import type { WorkspaceRegistry } from '../workspace-registry.js';
import { resolveWorkspaceEntryForDiagnostics } from '../workspace-route-runtime.js';
import type { ChildHeapPolicySnapshot } from '@qwen-code/acp-bridge/childHeapPolicy';

interface RegisterDaemonStatusRoutesDeps {
  opts: ServeOptions;
  boundWorkspace: string;
  bridge: AcpSessionBridge;
  workspaceRegistry: WorkspaceRegistry;
  workspace: DaemonWorkspaceService;
  daemonLog?: DaemonLogger;
  startup?: DaemonStartupSnapshot;
  qwenCodeVersion?: string;
  getAcpHandle: () => AcpHttpHandle | undefined;
  getRateLimiter: () => RateLimiterInstance | undefined;
  getRestSseActive: () => number;
  getStreamOccupancy: () => StreamOccupancySnapshot;
  currentServeFeatures: () => ReturnType<
    typeof import('../capabilities.js').getAdvertisedServeFeatures
  >;
  getSupportedDeviceFlowProviders: () => DeviceFlowProviderId[];
  deviceFlowRegistry: DeviceFlowRegistry;
  sessionShellCommandEnabled: boolean;
  oauthEnabled?: boolean;
  getChannelWorkerSnapshot?: () => ChannelWorkerSnapshot;
  getChannelWorkerSnapshots?: () => ChannelWorkerGroupSnapshot[];
  getChannelRestoreFailures?: () => readonly ChannelRestoreFailure[];
  maxChannelControlWorkspaces?: number;
  getPerfSnapshot?: () => DaemonPerfSnapshot;
  getMetricsSeries?: () => DaemonMetricsBucket[];
  getSlowRoutes?: () => DaemonSlowRouteSummary[];
  getTotalSessionAdmissionSnapshot?: () => TotalSessionAdmissionSnapshot;
  getLoadAdmissionSnapshot?: () => LoadAdmissionSnapshot;
  getHostMemorySnapshot?: () => HostMemorySnapshot;
  getDiskSpaceSnapshot?: () => DiskSpaceSnapshot;
  getChildHeapPolicySnapshot?: () => ChildHeapPolicySnapshot | undefined;
  getCommittedAcpChildCount?: () => number;
  childAdmissionEnforced?: boolean;
  getCleanupSnapshot?: () => DaemonCleanupSnapshot | undefined;
}

export function registerDaemonStatusRoutes(
  app: Application,
  deps: RegisterDaemonStatusRoutesDeps,
): void {
  app.get('/daemon/status', async (req, res) => {
    const parsedQuery = parseDaemonStatusQuery(req.query);
    if (!parsedQuery.ok) {
      res.status(400).json({
        error: parsedQuery.error,
        code: parsedQuery.code,
      });
      return;
    }
    let workspaceTarget;
    if (parsedQuery.workspace !== undefined) {
      const resolved = resolveWorkspaceEntryForDiagnostics(
        deps.workspaceRegistry,
        parsedQuery.workspace,
      );
      if (!resolved.ok) {
        if (resolved.reason === 'untrusted') {
          res.status(403).json({
            error: 'Workspace is not trusted.',
            code: 'untrusted_workspace',
            ...(resolved.entry
              ? {
                  workspaceCwd: resolved.entry.workspaceCwd,
                  workspaceId: resolved.entry.workspaceId,
                }
              : {}),
          });
        } else if (resolved.reason === 'not_active') {
          res.status(409).json({
            error: 'Workspace runtime is not active.',
            code: 'workspace_not_active',
            ...(resolved.entry
              ? {
                  state: resolved.entry.state,
                  workspaceCwd: resolved.entry.workspaceCwd,
                  workspaceId: resolved.entry.workspaceId,
                }
              : {}),
          });
        } else {
          res.status(404).json({
            error: 'Workspace not found.',
            code: 'workspace_not_found',
          });
        }
        return;
      }
      workspaceTarget = resolved.runtime;
    }
    try {
      res.status(200).json(
        await buildDaemonStatusResponse(parsedQuery.detail, {
          opts: deps.opts,
          boundWorkspace: deps.boundWorkspace,
          bridge: deps.bridge,
          workspaceRegistry: deps.workspaceRegistry,
          workspace: deps.workspace,
          ...(workspaceTarget ? { workspaceTarget } : {}),
          daemonLog: deps.daemonLog,
          startup: deps.startup,
          qwenCodeVersion: deps.qwenCodeVersion,
          acpHandle: deps.getAcpHandle(),
          rateLimiter: deps.getRateLimiter(),
          getRestSseActive: deps.getRestSseActive,
          getStreamOccupancy: deps.getStreamOccupancy,
          features: deps.currentServeFeatures(),
          protocolVersions: getServeProtocolVersions(),
          supportedDeviceFlowProviders: deps.getSupportedDeviceFlowProviders(),
          deviceFlowRegistry: deps.deviceFlowRegistry,
          sessionShellCommandEnabled: deps.sessionShellCommandEnabled,
          oauthEnabled: deps.oauthEnabled,
          getChannelWorkerSnapshot: deps.getChannelWorkerSnapshot,
          getChannelWorkerSnapshots: deps.getChannelWorkerSnapshots,
          getChannelRestoreFailures: deps.getChannelRestoreFailures,
          maxChannelControlWorkspaces: deps.maxChannelControlWorkspaces,
          getPerfSnapshot: deps.getPerfSnapshot,
          getMetricsSeries: deps.getMetricsSeries,
          getSlowRoutes: deps.getSlowRoutes,
          includeMetrics: parsedQuery.includeMetrics,
          metricsSince: parsedQuery.metricsSince,
          getTotalSessionAdmissionSnapshot:
            deps.getTotalSessionAdmissionSnapshot,
          getLoadAdmissionSnapshot: deps.getLoadAdmissionSnapshot,
          getHostMemorySnapshot: deps.getHostMemorySnapshot,
          getDiskSpaceSnapshot: deps.getDiskSpaceSnapshot,
          getChildHeapPolicySnapshot: deps.getChildHeapPolicySnapshot,
          getCommittedAcpChildCount: deps.getCommittedAcpChildCount,
          childAdmissionEnforced: deps.childAdmissionEnforced,
          getNativeScannerHealth: () =>
            summarizeNativeScannerHealth(inspectSessionScannerHealth())!
              .nativeScanner,
          getCleanupSnapshot: deps.getCleanupSnapshot,
        }),
      );
    } catch (err) {
      writeStderrLine(
        `qwen serve: /daemon/status failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      res.status(500).json({
        error: 'Failed to build daemon status',
        code: 'daemon_status_failed',
      });
    }
  });
}
