/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { inspectSessionScannerHealth } from '@qwen-code/qwen-code-core/services/session-scanner.js';
import type { Application } from 'express';
import { writeStderrLine } from '../../utils/stdioHelpers.js';
import type { AcpHttpHandle } from '../acp-http/index.js';
import type { AcpSessionBridge } from '../acp-session-bridge.js';
import type {
  DeviceFlowProviderId,
  DeviceFlowRegistry,
} from '../auth/device-flow.js';
import type { DaemonDiskPressureSnapshot } from '../daemon-disk-pressure.js';
import type { DaemonHousekeepingSnapshot } from '../daemon-housekeeping.js';
import type { DaemonLogger } from '../daemon-logger.js';
import {
  buildDaemonStatusResponse,
  type DaemonMetricsBucket,
  type DaemonPerfSnapshot,
  type DaemonSlowRouteSummary,
  type DaemonStartupSnapshot,
  parseDaemonStatusDetail,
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
import type { WorkspaceRegistry } from '../workspace-registry.js';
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
  getChannelWorkerSnapshot?: () => ChannelWorkerSnapshot;
  getChannelWorkerSnapshots?: () => ChannelWorkerGroupSnapshot[];
  getChannelRestoreFailures?: () => readonly ChannelRestoreFailure[];
  maxChannelControlWorkspaces?: number;
  getPerfSnapshot?: () => DaemonPerfSnapshot;
  getMetricsSeries?: () => DaemonMetricsBucket[];
  getSlowRoutes?: () => DaemonSlowRouteSummary[];
  getTotalSessionAdmissionSnapshot?: () => TotalSessionAdmissionSnapshot;
  getLoadAdmissionSnapshot?: () => LoadAdmissionSnapshot;
  getDiskSpaceSnapshot?: () => DiskSpaceSnapshot;
  getChildHeapPolicySnapshot?: () => ChildHeapPolicySnapshot | undefined;
  getCommittedAcpChildCount?: () => number;
  childAdmissionEnforced?: boolean;
  getDiskPressureSnapshot?: () => DaemonDiskPressureSnapshot | undefined;
  getHousekeepingSnapshot?: () => DaemonHousekeepingSnapshot | undefined;
}

export function registerDaemonStatusRoutes(
  app: Application,
  deps: RegisterDaemonStatusRoutesDeps,
): void {
  app.get('/daemon/status', async (req, res) => {
    const detail = parseDaemonStatusDetail(req.query['detail']);
    if (!detail.ok || !detail.detail) {
      res.status(400).json({
        error: 'detail must be one of: summary, full',
        code: 'invalid_detail',
      });
      return;
    }
    try {
      res.status(200).json(
        await buildDaemonStatusResponse(detail.detail, {
          opts: deps.opts,
          boundWorkspace: deps.boundWorkspace,
          bridge: deps.bridge,
          workspaceRegistry: deps.workspaceRegistry,
          workspace: deps.workspace,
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
          getChannelWorkerSnapshot: deps.getChannelWorkerSnapshot,
          getChannelWorkerSnapshots: deps.getChannelWorkerSnapshots,
          getChannelRestoreFailures: deps.getChannelRestoreFailures,
          maxChannelControlWorkspaces: deps.maxChannelControlWorkspaces,
          getPerfSnapshot: deps.getPerfSnapshot,
          getMetricsSeries: deps.getMetricsSeries,
          getSlowRoutes: deps.getSlowRoutes,
          getTotalSessionAdmissionSnapshot:
            deps.getTotalSessionAdmissionSnapshot,
          getLoadAdmissionSnapshot: deps.getLoadAdmissionSnapshot,
          getDiskSpaceSnapshot: deps.getDiskSpaceSnapshot,
          getChildHeapPolicySnapshot: deps.getChildHeapPolicySnapshot,
          getCommittedAcpChildCount: deps.getCommittedAcpChildCount,
          childAdmissionEnforced: deps.childAdmissionEnforced,
          getNativeScannerHealth: () =>
            summarizeNativeScannerHealth(inspectSessionScannerHealth())!
              .nativeScanner,
          getDiskPressureSnapshot: deps.getDiskPressureSnapshot,
          getHousekeepingSnapshot: deps.getHousekeepingSnapshot,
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
