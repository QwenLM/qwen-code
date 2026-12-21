/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  ResolvedTelemetrySettings,
  TelemetrySettings,
} from '../config/config.js';
import { FatalConfigError } from '../utils/errors.js';
import {
  DEFAULT_SENSITIVE_SPAN_ATTRIBUTE_MAX_LENGTH,
  SENSITIVE_SPAN_ATTRIBUTE_MAX_LENGTH_LIMIT,
  TelemetryTarget,
  isValidSensitiveSpanAttributeMaxLength,
} from './constants.js';
import type { ResourceAttributeWarnings } from './resource-attributes.js';
import {
  coerceStringResourceAttributes,
  parseOtelResourceAttributes,
  stripReservedResourceAttributes,
} from './resource-attributes.js';

/**
 * Parse a boolean environment flag. Accepts 'true'/'1' as true.
 */
export function parseBooleanEnvFlag(
  value: string | undefined,
): boolean | undefined {
  if (value === undefined) return undefined;
  return value === 'true' || value === '1';
}

/**
 * Resolve the usage-statistics opt-in with the same precedence as the main
 * session config: `QWEN_USAGE_STATISTICS_ENABLED` env, then
 * `settings.privacy.usageStatisticsEnabled`, then default true.
 *
 * Standalone entrypoints (extension CLI commands, the serve daemon's
 * extension controller) do not build a session Config; they must route
 * through this so the opt-out reaches `QwenLogger.getInstance` (#12770).
 */
export function resolveUsageStatisticsEnabled(
  settingsValue: boolean | undefined,
  env: Record<string, string | undefined> = process.env,
): boolean {
  return (
    parseBooleanEnvFlag(env['QWEN_USAGE_STATISTICS_ENABLED']) ??
    settingsValue ??
    true
  );
}

/**
 * Resolve the proxy for extension lifecycle telemetry uploads with the
 * settings-then-env precedence of the main session chain
 * (`settings.proxy`, then `HTTPS_PROXY` / `https_proxy` / `HTTP_PROXY` /
 * `http_proxy`), minus the leading CLI-flag term: `--proxy` is deprecated
 * in favor of `settings.proxy` and never reaches the extension command
 * handlers (`qwen extensions ...` exits before `loadCliConfig`).
 *
 * Returns the RAW first match; normalization (and the SOCKS rejection a
 * session would fail on at startup) happens in
 * `ExtensionManager.getTelemetryConfig`, which drops an unsupported value
 * instead of aborting the extension mutation.
 *
 * `env` is injectable so a long-lived host (the `qwen serve` daemon) can pass
 * the resolved environment of the runtime that owns the workspace being
 * resolved, rather than an ambient `process.env` that per-workspace settings
 * loads may have polluted. A host that cannot attribute an env to the
 * workspace in hand must pass `{}` rather than fall back to the ambient one —
 * the daemon's extensions controller does exactly that for every workspace
 * other than the one it is bound to.
 */
export function resolveExtensionTelemetryProxy(
  settingsProxy: string | undefined,
  env: Record<string, string | undefined> = process.env,
): string | undefined {
  return (
    settingsProxy ||
    env['HTTPS_PROXY'] ||
    env['https_proxy'] ||
    env['HTTP_PROXY'] ||
    env['http_proxy']
  );
}

/**
 * Normalize a telemetry target value into TelemetryTarget or undefined.
 */
export function parseTelemetryTargetValue(
  value: string | TelemetryTarget | undefined,
): TelemetryTarget | undefined {
  if (value === undefined) return undefined;
  if (value === TelemetryTarget.LOCAL || value === 'local') {
    return TelemetryTarget.LOCAL;
  }
  if (value === TelemetryTarget.GCP || value === 'gcp') {
    return TelemetryTarget.GCP;
  }
  return undefined;
}

/**
 * @throws FatalConfigError when the env var is set but invalid; telemetry
 * config fails closed instead of silently falling back.
 */
function parseSensitiveSpanAttributeMaxLengthEnvValue(
  envName: string,
  value: string | undefined,
): number | undefined {
  if (value === undefined) return undefined;

  const trimmed = value.trim();
  const parsed = Number(trimmed);
  if (
    !/^\d+$/.test(trimmed) ||
    !isValidSensitiveSpanAttributeMaxLength(parsed)
  ) {
    throw new FatalConfigError(
      `Invalid ${envName}: must be a positive integer no greater than ${SENSITIVE_SPAN_ATTRIBUTE_MAX_LENGTH_LIMIT}, got '${value}'`,
    );
  }

  return parsed;
}

function parseSensitiveSpanAttributeMaxLengthSetting(
  settingName: string,
  value: unknown,
): number | undefined {
  if (value === undefined) return undefined;
  if (
    typeof value !== 'number' ||
    !isValidSensitiveSpanAttributeMaxLength(value)
  ) {
    throw new FatalConfigError(
      `Invalid ${settingName}: must be a positive integer no greater than ${SENSITIVE_SPAN_ATTRIBUTE_MAX_LENGTH_LIMIT}, got ${String(
        value,
      )}`,
    );
  }
  return value;
}

function parseTelemetryUserId(
  source: string,
  value: unknown,
): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') {
    throw new FatalConfigError(
      `Invalid ${source}: must be a string, got ${typeof value}`,
    );
  }
  return value.trim() || undefined;
}

export interface TelemetryArgOverrides {
  telemetry?: boolean;
  telemetryTarget?: string | TelemetryTarget;
  telemetryOtlpEndpoint?: string;
  telemetryOtlpProtocol?: string;
  telemetryLogPrompts?: boolean;
  telemetryOutfile?: string;
}

/**
 * Build TelemetrySettings by resolving from argv (highest), env, then settings.
 */
export async function resolveTelemetrySettings(options: {
  argv?: TelemetryArgOverrides;
  env?: Record<string, string | undefined>;
  settings?: TelemetrySettings;
}): Promise<ResolvedTelemetrySettings> {
  const argv = options.argv ?? {};
  const env = options.env ?? {};
  const settings = options.settings ?? {};

  const enabled =
    argv.telemetry ??
    parseBooleanEnvFlag(env['QWEN_TELEMETRY_ENABLED']) ??
    settings.enabled;

  const rawTarget =
    (argv.telemetryTarget as string | TelemetryTarget | undefined) ??
    env['QWEN_TELEMETRY_TARGET'] ??
    (settings.target as string | TelemetryTarget | undefined);
  const target = parseTelemetryTargetValue(rawTarget);
  if (rawTarget !== undefined && target === undefined) {
    throw new FatalConfigError(
      `Invalid telemetry target: ${String(
        rawTarget,
      )}. Valid values are: local, gcp`,
    );
  }

  const otlpEndpoint =
    argv.telemetryOtlpEndpoint ??
    env['QWEN_TELEMETRY_OTLP_ENDPOINT'] ??
    env['OTEL_EXPORTER_OTLP_ENDPOINT'] ??
    settings.otlpEndpoint;

  const parseOtlpProtocol = (
    value: string | undefined,
  ): 'grpc' | 'http' | undefined => {
    const normalized =
      typeof value === 'string' ? value.trim().toLowerCase() : undefined;
    if (normalized === 'grpc') {
      return 'grpc';
    }
    if (
      normalized === 'http' ||
      normalized === 'http/json' ||
      normalized === 'http/protobuf'
    ) {
      return 'http';
    }
    return undefined;
  };
  const explicitRawProtocol =
    (argv.telemetryOtlpProtocol as string | undefined) ??
    env['QWEN_TELEMETRY_OTLP_PROTOCOL'] ??
    settings.otlpProtocol;
  const explicitProtocol = parseOtlpProtocol(explicitRawProtocol);
  if (explicitRawProtocol !== undefined && explicitProtocol === undefined) {
    throw new FatalConfigError(
      `Invalid telemetry OTLP protocol: ${String(
        explicitRawProtocol,
      )}. Valid values are: grpc, http`,
    );
  }
  const otlpProtocol: 'grpc' | 'http' | undefined =
    explicitProtocol ?? parseOtlpProtocol(env['OTEL_EXPORTER_OTLP_PROTOCOL']);

  const logPrompts =
    argv.telemetryLogPrompts ??
    parseBooleanEnvFlag(env['QWEN_TELEMETRY_LOG_PROMPTS']) ??
    settings.logPrompts;

  const userId =
    parseTelemetryUserId(
      'QWEN_TELEMETRY_USER_ID',
      env['QWEN_TELEMETRY_USER_ID'],
    ) ?? parseTelemetryUserId('telemetry.userId', settings.userId);

  const includeSensitiveSpanAttributes =
    parseBooleanEnvFlag(
      env['QWEN_TELEMETRY_INCLUDE_SENSITIVE_SPAN_ATTRIBUTES'],
    ) ??
    settings.includeSensitiveSpanAttributes ??
    false;

  const sensitiveSpanAttributeMaxLength =
    parseSensitiveSpanAttributeMaxLengthEnvValue(
      'QWEN_TELEMETRY_SENSITIVE_SPAN_ATTRIBUTE_MAX_LENGTH',
      env['QWEN_TELEMETRY_SENSITIVE_SPAN_ATTRIBUTE_MAX_LENGTH'],
    ) ??
    parseSensitiveSpanAttributeMaxLengthSetting(
      'telemetry.sensitiveSpanAttributeMaxLength',
      settings.sensitiveSpanAttributeMaxLength,
    ) ??
    DEFAULT_SENSITIVE_SPAN_ATTRIBUTE_MAX_LENGTH;

  const outfile =
    argv.telemetryOutfile ?? env['QWEN_TELEMETRY_OUTFILE'] ?? settings.outfile;

  // Per-signal endpoint overrides (HTTP only).
  // Priority: QWEN_ env var > standard OTEL_ env var > settings.json
  const otlpTracesEndpoint =
    env['QWEN_TELEMETRY_OTLP_TRACES_ENDPOINT'] ??
    env['OTEL_EXPORTER_OTLP_TRACES_ENDPOINT'] ??
    settings.otlpTracesEndpoint;

  const otlpLogsEndpoint =
    env['QWEN_TELEMETRY_OTLP_LOGS_ENDPOINT'] ??
    env['OTEL_EXPORTER_OTLP_LOGS_ENDPOINT'] ??
    settings.otlpLogsEndpoint;

  const otlpMetricsEndpoint =
    env['QWEN_TELEMETRY_OTLP_METRICS_ENDPOINT'] ??
    env['OTEL_EXPORTER_OTLP_METRICS_ENDPOINT'] ??
    settings.otlpMetricsEndpoint;

  // Resource attributes: merge OTEL_RESOURCE_ATTRIBUTES (lowest), then
  // settings.resourceAttributes (settings wins on key conflict). RESERVED
  // keys (`service.version`, `session.id`) are stripped from both sources
  // with a `diag.warn`. OTEL_SERVICE_NAME is a standard escape hatch that
  // overrides service.name from any other source. All drops/coercions are
  // accumulated into `resourceAttributeWarnings` so the SDK can emit a
  // one-time user-visible summary at telemetry init.
  const resourceAttributeWarnings: ResourceAttributeWarnings = [];
  const envResourceAttrs = stripReservedResourceAttributes(
    parseOtelResourceAttributes(
      env['OTEL_RESOURCE_ATTRIBUTES'],
      resourceAttributeWarnings,
    ),
    'OTEL_RESOURCE_ATTRIBUTES',
    resourceAttributeWarnings,
  );
  const settingsResourceAttrs = stripReservedResourceAttributes(
    coerceStringResourceAttributes(
      settings.resourceAttributes,
      resourceAttributeWarnings,
    ),
    'settings.telemetry.resourceAttributes',
    resourceAttributeWarnings,
  );
  const mergedResourceAttrs: Record<string, string> = {
    ...envResourceAttrs,
    ...settingsResourceAttrs,
  };
  // Trim OTEL_SERVICE_NAME so a whitespace-only value (`' '`, `'\t'`) is
  // treated as unset rather than producing a blank service name on Resource.
  const otelServiceName = env['OTEL_SERVICE_NAME']?.trim();
  if (otelServiceName) {
    mergedResourceAttrs['service.name'] = otelServiceName;
  }
  const resourceAttributes = Object.keys(mergedResourceAttrs).length
    ? mergedResourceAttrs
    : undefined;

  const metricsIncludeSessionId =
    parseBooleanEnvFlag(env['QWEN_TELEMETRY_METRICS_INCLUDE_SESSION_ID']) ??
    settings.metrics?.includeSessionId ??
    false;

  return {
    enabled,
    target,
    otlpEndpoint,
    otlpProtocol,
    otlpTracesEndpoint,
    otlpLogsEndpoint,
    otlpMetricsEndpoint,
    logPrompts,
    userId,
    includeSensitiveSpanAttributes,
    sensitiveSpanAttributeMaxLength,
    outfile,
    resourceAttributes,
    metrics: { includeSessionId: metricsIncludeSessionId },
    resourceAttributeWarnings: resourceAttributeWarnings.length
      ? resourceAttributeWarnings
      : undefined,
  };
}
