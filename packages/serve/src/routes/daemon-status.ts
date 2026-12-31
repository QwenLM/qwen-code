/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { inspectSessionScannerHealth } from '@qwen-code/qwen-code-core/services/session-scanner.js';
import type { Application } from 'express';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { createPrimaryRuntimeCredentialGate } from '../auth.js';
import { listenerIdentityOf } from '../local-control/listener-identity.js';
import { startInbox } from '../inbox/collector.js';
import type { ServeAppLifecycleController } from '../serve-app-lifecycle.js';
import { writeStderrLine } from '../support/utils/stdioHelpers.js';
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
  type DaemonStatusIssue,
  type DaemonTurnTimingSummary,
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
import type { HostResourceLimitsSnapshot } from '../host-resource-limits.js';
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
  getOAuthSecurityIssues?: () => readonly DaemonStatusIssue[];
  getChannelWorkerSnapshot?: () => ChannelWorkerSnapshot;
  getChannelWorkerSnapshots?: () => ChannelWorkerGroupSnapshot[];
  getChannelRestoreFailures?: () => readonly ChannelRestoreFailure[];
  maxChannelControlWorkspaces?: number;
  getPerfSnapshot?: () => DaemonPerfSnapshot;
  getMetricsSeries?: () => DaemonMetricsBucket[];
  getSlowRoutes?: () => DaemonSlowRouteSummary[];
  getTurnTiming?: () => DaemonTurnTimingSummary;
  getTotalSessionAdmissionSnapshot?: () => TotalSessionAdmissionSnapshot;
  getLoadAdmissionSnapshot?: () => LoadAdmissionSnapshot;
  getHostMemorySnapshot?: () => HostMemorySnapshot;
  getDiskSpaceSnapshot?: () => DiskSpaceSnapshot;
  getHostResourceLimitsSnapshot?: () => HostResourceLimitsSnapshot | undefined;
  getChildHeapPolicySnapshot?: () => ChildHeapPolicySnapshot | undefined;
  getCommittedAcpChildCount?: () => number;
  childAdmissionEnforced?: boolean;
  getCleanupSnapshot?: () => DaemonCleanupSnapshot | undefined;
}

export function registerDaemonStatusRoutes(
  app: Application,
  deps: RegisterDaemonStatusRoutesDeps & {
    serveAppLifecycle?: ServeAppLifecycleController;
    startInbox?: boolean;
  },
): void {
  const statusOptions = (healthOnly: boolean) => ({
    ...deps,
    acpHandle: deps.getAcpHandle(),
    rateLimiter: deps.getRateLimiter(),
    features: healthOnly ? [] : deps.currentServeFeatures(),
    protocolVersions: getServeProtocolVersions(),
    supportedDeviceFlowProviders: healthOnly
      ? []
      : deps.getSupportedDeviceFlowProviders(),
    getNativeScannerHealth: () =>
      summarizeNativeScannerHealth(inspectSessionScannerHealth())!
        .nativeScanner,
  });
  if (deps.serveAppLifecycle && deps.startInbox) {
    const inbox = startInbox(
      deps.workspaceRegistry,
      Storage.getRuntimeBaseDir(),
      deps.opts.port,
      async () =>
        (
          await buildDaemonStatusResponse('health', {
            ...statusOptions(true),
            includeMetrics: false,
          })
        ).issues,
      () => deps.daemonLog?.warn('Failed to persist daemon inbox'),
    );
    deps.serveAppLifecycle.addAppDrain(inbox.stop);
    app.locals['daemonInbox'] = inbox;
    const allowed = createPrimaryRuntimeCredentialGate(deps.opts.token);
    app.get(
      ['/daemon/inbox', '/daemon/inbox/events/:eventNumber'],
      (req, res) => {
        if (!allowed(req)) {
          res.status(403).json({
            code: 'inbox_connection_unsupported',
            error: 'Primary runtime credential required',
          });
          return;
        }
        res.setHeader('Cache-Control', 'no-store');
        const raw = req.params['eventNumber'];
        if (raw === undefined) {
          res.json({ events: inbox.current() });
          return;
        }
        const number = Number(raw);
        if (!/^[1-9]\d*$/.test(raw) || !Number.isSafeInteger(number)) {
          res.status(400).json({
            code: 'invalid_event_number',
            error: 'Invalid event number',
          });
          return;
        }
        const event = inbox.lookup(number);
        if (!event) {
          res
            .status(404)
            .json({ code: 'inbox_event_not_found', error: 'Event not found' });
          return;
        }
        res.json({ event });
      },
    );
  }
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
      const status = await buildDaemonStatusResponse(parsedQuery.detail, {
        ...statusOptions(parsedQuery.detail === 'health'),
        ...(workspaceTarget ? { workspaceTarget } : {}),
        includeMetrics: parsedQuery.includeMetrics,
        metricsSince: parsedQuery.metricsSince,
      });
      if (status.detail !== 'health' && status.security.oauthEnabled) {
        status.security.canAcknowledgeOAuthAlerts =
          listenerIdentityOf(req).kind === 'primary';
      }
      res.status(200).json(status);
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
