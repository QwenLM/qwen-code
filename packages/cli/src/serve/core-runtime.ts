/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export {
  DEFAULT_OTLP_ENDPOINT,
  DEFAULT_TELEMETRY_TARGET,
  FatalConfigError,
  Storage,
  applyProviderInstallPlan,
  buildInstallPlan,
  getModelsForProviderProtocol,
  createDaemonBridgeTelemetry,
  emitDaemonLog,
  findProviderById,
  forceFlushMetrics,
  getDefaultModelIds,
  hashDaemonWorkspace,
  initializeDaemonMetrics,
  initializeTelemetry,
  readCronTasks,
  recordDaemonCancel,
  recordDaemonChannelLifecycle,
  recordDaemonPipeMessage,
  recordDaemonPromptDuration,
  recordDaemonPromptQueueWait,
  recordDaemonSessionLifecycle,
  registerDaemonEventLoopLagGauge,
  registerDaemonGaugeCallbacks,
  resolveBaseUrl,
  resolveTelemetrySettings,
  shutdownTelemetry,
  startEventLoopLagMonitor,
} from '@qwen-code/qwen-code-core';
import { inspectSessionScannerHealth } from '@qwen-code/qwen-code-core/services/session-scanner.js';

export { getMemoryBaseDir } from '@qwen-code/qwen-code-core/memory/paths.js';

export function warnIfNativeSessionScannerUnavailable(daemonLog: {
  warn(message: string, fields?: Record<string, unknown>): void;
}): void {
  const health = inspectSessionScannerHealth();
  if (
    !health.available &&
    !health.disabled &&
    (health.sessionScanShipped || health.expectedPath !== undefined)
  ) {
    daemonLog.warn(
      'native session-scan helper unavailable; falling back to JS scanners',
      {
        ...(health.expectedPackage
          ? { expectedPackage: health.expectedPackage }
          : {}),
        ...(health.expectedPath ? { expectedPath: health.expectedPath } : {}),
      },
    );
  }
}
