/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  AuthType,
  ProviderConfig,
  ProviderSetupInputs,
} from '@qwen-code/qwen-code-core';
import { inspectSessionScannerHealth } from '@qwen-code/qwen-code-core/services/session-scanner.js';
import type { ServeAuthProviderInstallRequest } from './types.js';

export {
  DEFAULT_OTLP_ENDPOINT,
  DEFAULT_TELEMETRY_TARGET,
} from '@qwen-code/qwen-code-core/telemetry/constants.js';
export { FatalConfigError } from '@qwen-code/qwen-code-core/utils/errors.js';
export { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
export {
  createDaemonBridgeTelemetry,
  emitDaemonLog,
  hashDaemonWorkspace,
} from '@qwen-code/qwen-code-core/telemetry/daemon-tracing.js';
export {
  forceFlushMetrics,
  initializeTelemetry,
  shutdownTelemetry,
} from '@qwen-code/qwen-code-core/telemetry/sdk.js';
export {
  initializeDaemonMetrics,
  recordDaemonCancel,
  recordDaemonChannelLifecycle,
  recordDaemonPipeMessage,
  recordDaemonPromptDuration,
  recordDaemonPromptQueueWait,
  recordDaemonSessionLifecycle,
  registerDaemonGaugeCallbacks,
} from '@qwen-code/qwen-code-core/telemetry/daemon-metrics.js';
export { registerDaemonEventLoopLagGauge } from '@qwen-code/qwen-code-core/telemetry/event-loop-lag-metrics.js';
export { startEventLoopLagMonitor } from '@qwen-code/qwen-code-core/telemetry/event-loop-lag.js';
export { resolveTelemetrySettings } from '@qwen-code/qwen-code-core/telemetry/config.js';
export { readCronTasks } from '@qwen-code/qwen-code-core/services/cronTasksFile.js';
export { getMemoryBaseDir } from '@qwen-code/qwen-code-core/memory/paths.js';

export function loadProviderInstallRuntime() {
  return Promise.all([
    import('@qwen-code/qwen-code-core/providers/all-providers.js'),
    import('@qwen-code/qwen-code-core/providers/provider-config.js'),
    import('@qwen-code/qwen-code-core/providers/install.js'),
  ]).then(([allProviders, providerConfig, install]) => ({
    findProviderById: allProviders.findProviderById,
    getDefaultModelIds: providerConfig.getDefaultModelIds,
    resolveBaseUrl: providerConfig.resolveBaseUrl,
    buildInstallPlan: providerConfig.buildInstallPlan,
    getModelsForProviderProtocol: providerConfig.getModelsForProviderProtocol,
    applyProviderInstallPlan: install.applyProviderInstallPlan,
    buildProviderSetupInputs(
      req: ServeAuthProviderInstallRequest,
      provider: ProviderConfig,
    ): ProviderSetupInputs {
      const protocol = (req.protocol ?? provider.protocol) as AuthType;
      const baseUrl = providerConfig.resolveBaseUrl(provider, req.baseUrl);
      const fromRequest = req.modelIds
        ?.map((id) => id.trim())
        .filter((id) => id.length > 0);
      const modelIds = [
        ...new Set(
          fromRequest && fromRequest.length > 0
            ? fromRequest
            : providerConfig.getDefaultModelIds(provider),
        ),
      ];
      return {
        ...(provider.protocolOptions ? { protocol } : {}),
        ...(req.wireApi ? { wireApi: req.wireApi } : {}),
        baseUrl,
        apiKey: req.apiKey.trim(),
        modelIds,
        ...(req.modelSpecs ? { modelSpecs: req.modelSpecs } : {}),
        ...(req.advancedConfig ? { advancedConfig: req.advancedConfig } : {}),
      };
    },
  }));
}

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
