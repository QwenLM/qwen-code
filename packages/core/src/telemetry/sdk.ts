/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Light facade of the telemetry SDK split (issue #4748).
 *
 * Hot-path modules (`loggers.ts`, `session-tracing.ts`) statically gate every
 * telemetry call on `isTelemetrySdkInitialized()`, so this module must stay
 * cheap: its only runtime `@opentelemetry/*` dependency is `@opentelemetry/api`.
 * All heavy SDK assembly (NodeSDK, instrumentations, and — one level further
 * down, per configured protocol — the OTLP exporter chains) lives in
 * `sdk-impl.ts` and is loaded via dynamic `import()` only when telemetry is
 * actually enabled.
 */

import { DiagLogLevel, diag } from '@opentelemetry/api';
import type { DiagLogger } from '@opentelemetry/api';
import type { NodeSDK } from '@opentelemetry/sdk-node';
import type { PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics';
import type { SpanProcessor } from '@opentelemetry/sdk-trace-node';
import type { TelemetryRuntimeConfig } from './runtime-config.js';
import { initializeMetrics } from './metrics.js';
import { initializeTurnTimingMetrics } from './turn-timing.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { createSessionRootContext } from './tracer.js';
import { getCurrentSessionId, setSessionContext } from './session-context.js';
import { setShellTracePropagation } from './trace-context.js';
import { endAllTurnTimings } from '../core/turn-timing-tracker.js';
import { endAllInteractionSpans } from './session-tracing.js';
import { emitSessionEnd, emitSessionStart } from './session-events.js';
import {
  isTelemetrySdkInitialized,
  setTelemetrySdkInitialized,
} from './sdk-state.js';
export { isTelemetrySdkInitialized };

function createTelemetryDiagLogger(): DiagLogger {
  const debugLogger = createDebugLogger('OTEL');
  return {
    error: (message, ...args) => debugLogger.error(message, ...args),
    warn: (message, ...args) => debugLogger.warn(message, ...args),
    info: (message, ...args) => debugLogger.info(message, ...args),
    debug: (message, ...args) => debugLogger.debug(message, ...args),
    verbose: (message, ...args) => debugLogger.debug(message, ...args),
  };
}

// For troubleshooting, set the log level to DiagLogLevel.DEBUG.
// OTel SDK diagnostics must not write to console because console output can be
// surfaced in user-visible UI. Keep diagnostics in the debug log instead.
diag.setLogger(createTelemetryDiagLogger(), DiagLogLevel.WARN);

// Ceiling for sdk.shutdown() when called directly (e.g. non-interactive mode).
// In interactive mode, runExitCleanup() imposes its own tighter per-function
// (2s) and overall (5s) timeouts, so this value is effectively unreachable there.
const SHUTDOWN_TIMEOUT_MS = 10_000;

let sdk: NodeSDK | undefined;
let telemetryInitPromise: Promise<void> | undefined;
let telemetryShutdownPromise: Promise<void> | undefined;
let activeMetricReader: PeriodicExportingMetricReader | undefined;
let activeLocalSpanProcessor: SpanProcessor | undefined;

const OTEL_EXPORTER_ENV_VARS = [
  'OTEL_TRACES_EXPORTER',
  'OTEL_LOGS_EXPORTER',
  'OTEL_METRICS_EXPORTER',
] as const;

function startSdkWithExplicitExporters(currentSdk: NodeSDK): void {
  const previousValues = new Map<
    (typeof OTEL_EXPORTER_ENV_VARS)[number],
    string | undefined
  >();
  for (const name of OTEL_EXPORTER_ENV_VARS) {
    previousValues.set(name, process.env[name]);
    delete process.env[name];
  }

  try {
    // qwen-code supplies explicit exporters for every enabled signal. Prevent
    // sdk-node's OTEL_*_EXPORTER auto-configuration from constructing a second
    // exporter (the bundled CLI intentionally omits those packages).
    currentSdk.start();
  } finally {
    for (const name of OTEL_EXPORTER_ENV_VARS) {
      const previousValue = previousValues.get(name);
      if (previousValue === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = previousValue;
      }
    }
  }
}

export function initializeTelemetry(
  config: TelemetryRuntimeConfig,
): Promise<void> {
  const externalEnabled = config.getTelemetryEnabled();
  const localTraceDir = config.getLocalSessionTraceDir?.()?.trim();
  if (isTelemetrySdkInitialized() || (!externalEnabled && !localTraceDir)) {
    return Promise.resolve();
  }
  // Single-flight: concurrent callers share one in-flight init. The promise
  // is cleared in `finally` so a failed dynamic import can be retried, while
  // a successful init keeps returning early via `isTelemetrySdkInitialized()`.
  telemetryInitPromise ??= (async () => {
    const debugLogger = createDebugLogger('OTEL');
    try {
      // The heavy SDK assembly is loaded on demand so disabled-telemetry
      // processes — notably the ACP child on the daemon cold-start path —
      // never pay the module-load cost. `startTelemetrySdk` in turn loads
      // only the configured OTLP protocol chain (issue #7264). Both dynamic
      // imports stay inside the try so a chunk-load failure degrades telemetry
      // rather than rejecting — the daemon runtime awaits this without a catch.
      const { startTelemetrySdk } = await import('./sdk-impl.js');
      if (isTelemetrySdkInitialized()) return;
      const started = await startTelemetrySdk(config);
      if (!started) return;
      sdk = started.sdk;
      startSdkWithExplicitExporters(sdk);
      debugLogger.debug('OpenTelemetry SDK started successfully.');
      setTelemetrySdkInitialized(true);
      activeMetricReader = started.metricReader;
      activeLocalSpanProcessor = started.localSpanProcessor;
      const sessionId = config.getSessionId();
      setSessionContext(createSessionRootContext(sessionId), sessionId);
      if (externalEnabled) {
        // Unconditional catch-up: in every init mode `logStartSession` can run
        // before the SDK settles and get dropped by its initialization gate,
        // while shutdown still emits `session.end`. The session-events guard
        // dedupes the race-won case.
        emitSessionStart(sessionId);
        setShellTracePropagation(
          config.getOutboundCorrelationPropagateTraceContext(),
        );
        initializeMetrics(config);
        initializeTurnTimingMetrics();
      }
    } catch (error) {
      debugLogger.error('Error starting OpenTelemetry SDK:', error);
    }
  })().finally(() => {
    telemetryInitPromise = undefined;
  });
  return telemetryInitPromise;
}

/**
 * Refresh the session context with a new session ID.
 * Must be called whenever the session changes (e.g. /clear, /resume)
 * so that SessionIdSpanProcessor stamps spans with the correct session.id.
 */
export function refreshSessionContext(sessionId: string): void {
  if (!isTelemetrySdkInitialized()) return;
  try {
    setSessionContext(createSessionRootContext(sessionId), sessionId);
  } catch (error) {
    createDebugLogger('OTEL').warn('Failed to refresh session context:', error);
  }
}

export function shutdownTelemetry(): Promise<void> {
  endAllTurnTimings('cancelled');
  if (telemetryShutdownPromise) {
    return telemetryShutdownPromise;
  }
  // A fire-and-forget init (config bootstrap, startup prefetch) may still be
  // in flight. When nothing is initializing and nothing is initialized this is
  // a no-op; otherwise wait for that init inside the shutdown promise so we
  // tear down — and flush — whatever it registers, instead of racing past the
  // synchronous `telemetryInitialized` flag and leaking a started SDK.
  const pendingInit = telemetryInitPromise;
  if (!pendingInit && (!isTelemetrySdkInitialized() || !sdk)) {
    return Promise.resolve();
  }
  telemetryShutdownPromise = (async () => {
    if (pendingInit) {
      await pendingInit.catch(() => {});
    }
    if (!isTelemetrySdkInitialized() || !sdk) {
      // The awaited init did not finish initializing (telemetry disabled, no
      // usable exporter, or `sdk.start()` threw). Clear the promise we just set
      // so a later real shutdown isn't short-circuited by this stale no-op.
      telemetryShutdownPromise = undefined;
      return;
    }
    endAllInteractionSpans('cancelled');
    const currentSessionId = getCurrentSessionId();
    if (currentSessionId) {
      emitSessionEnd(currentSessionId);
    }
    const currentSdk = sdk;
    const debugLogger = createDebugLogger('OTEL');
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    try {
      // Wrap in Promise.resolve for safety — auto-mocked shutdown()
      // may return undefined in test environments.
      const sdkShutdown = Promise.resolve(currentSdk.shutdown());
      // Prevent unhandled rejection if sdk.shutdown() rejects after the
      // timeout wins the race — the process is exiting anyway.
      // Only log when the timeout actually won; otherwise the catch block
      // below handles the rejection with full diag.error logging.
      sdkShutdown.catch((err) => {
        if (timedOut) {
          debugLogger.warn(
            'SDK shutdown rejected after timeout:',
            err instanceof Error ? err.message : err,
          );
        }
        // If not timed out, the rejection will be caught by the
        // try/catch below via the Promise.race await.
      });
      const timeout = new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => {
          timedOut = true;
          resolve('timeout');
        }, SHUTDOWN_TIMEOUT_MS);
        timer.unref?.();
      });
      const result = await Promise.race([sdkShutdown, timeout]);
      clearTimeout(timer);
      if (result === 'timeout') {
        const msg = `Telemetry shutdown timed out after ${SHUTDOWN_TIMEOUT_MS}ms.`;
        diag.warn(msg);
        debugLogger.warn(msg);
      } else {
        debugLogger.debug('OpenTelemetry SDK shut down successfully.');
      }
    } catch (error) {
      clearTimeout(timer);
      diag.error('Error shutting down SDK:', error);
      debugLogger.error('Error shutting down SDK:', error);
    } finally {
      setTelemetrySdkInitialized(false);
      sdk = undefined;
      activeMetricReader = undefined;
      activeLocalSpanProcessor = undefined;
      telemetryShutdownPromise = undefined;
      setSessionContext(undefined);
      setShellTracePropagation(false);
    }
  })();
  return telemetryShutdownPromise;
}

const FORCE_FLUSH_TIMEOUT_MS = 2_000;

export async function forceFlushTraces(
  timeoutMs = FORCE_FLUSH_TIMEOUT_MS,
): Promise<void> {
  if (!isTelemetrySdkInitialized() || !activeLocalSpanProcessor) return;
  const flush = activeLocalSpanProcessor.forceFlush();
  flush.catch(() => {});
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      timedOut = true;
      resolve();
    }, timeoutMs);
    timer.unref?.();
  });
  try {
    await Promise.race([flush, timeout]);
    if (timedOut) {
      createDebugLogger('OTEL').warn(
        `Timed out flushing local traces after ${timeoutMs}ms`,
      );
    }
  } catch (error) {
    createDebugLogger('OTEL').warn('Failed to flush local traces:', error);
  } finally {
    clearTimeout(timer);
  }
}

export async function forceFlushMetrics(): Promise<void> {
  if (!isTelemetrySdkInitialized() || !activeMetricReader) return;
  const flush = activeMetricReader.forceFlush();
  flush.catch(() => {});
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<void>((_, reject) => {
    timer = setTimeout(
      () =>
        reject(
          new Error(
            `forceFlushMetrics timed out after ${FORCE_FLUSH_TIMEOUT_MS}ms`,
          ),
        ),
      FORCE_FLUSH_TIMEOUT_MS,
    );
    timer.unref?.();
  });
  try {
    await Promise.race([flush, timeout]);
  } finally {
    clearTimeout(timer);
  }
}
