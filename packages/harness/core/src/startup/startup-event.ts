/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { availableParallelism, cpus, totalmem } from 'node:os';
import { performance } from 'node:perf_hooks';
import { getHeapStatistics } from 'node:v8';
import {
  BRAND_ENV_PREFIX,
  BRAND_LEGACY_ENV_PREFIX,
  ENV_BUSINESS_SUB_TASK,
  ENV_CLIENT_TYPE,
} from '../config/brand.js';
import { isAgentTeamsEnabled } from '../agents/teams/agent-teams-feature.js';
import { isBashPtyToolsEnabled } from '../tools/bash-pty-feature-gate.js';
import type { Config } from '../config/config.js';
import type { SessionStartupGate, StartupRuntime } from './startupRuntime.js';
import { resolveBusinessIdentity } from '../core/agent-lifecycle-state.js';
import { isInBundledMode, isNodeSEA } from '../utils/bundledMode.js';
import { detectContainer, detectRosetta } from '../utils/hostEnvironment.js';
import { getProcessResourceSnapshot } from '../utils/process-resource-snapshot.js';
import { safeJsonStringify } from '../utils/safeJsonStringify.js';
import { getStartupMilestone } from '../utils/startupTrace.js';
import { getBusinessInfoFromContext } from '../utils/sessionIdContext.js';

const ENV_RUNTIME_PACKAGING = `${BRAND_LEGACY_ENV_PREFIX}RUNTIME_PACKAGING`;

const SCENE = `${BRAND_ENV_PREFIX}SCENE`;

const SESSION_TYPE = `${BRAND_ENV_PREFIX}SESSION_TYPE`;

export type SessionWorkspaceObservation =
  | { workspace_detection_status: 'success'; workspace_is_git: boolean }
  | { workspace_detection_status: 'timeout' | 'error' };

export interface CliStartedReportParams {
  start_mode: string;
  ready_expected: boolean;
  flags_set: string[];
  invoked_command?: string;
  cwd_hash?: string;
  has_resume: boolean;
  has_session_id_override: boolean;
  cold_start_ms: number;
  install_source?: string;
}

let startupLaunchAttributes:
  | Pick<CliStartedReportParams, 'start_mode' | 'ready_expected'>
  | undefined;

export function buildCliStartedAttributes(
  config: Config,
  params: CliStartedReportParams,
): Record<string, unknown> {
  startupLaunchAttributes = {
    start_mode: params.start_mode,
    ready_expected: params.ready_expected,
  };
  return {
    ...params,
    ...getStartupEnvironmentAttributes(),
    crash_reporting_version: 1,
    agent_teams_enabled: isAgentTeamsEnabled(),
    bash_pty_tools_enabled: isBashPtyToolsEnabled(),
    is_docker: detectContainer(),
    is_rosetta: detectRosetta(),
    ...getCliStartedIdentityAttributes(config),
  };
}

export interface StartupSummaryReportParams extends Record<string, unknown> {
  startup_summary_kind: 'core' | 'user_perceived' | 'ready';
  startup_total_ms: number;
  startup_core_ms?: number;
  startup_core_ready_ms?: number;
  startup_hook_ms?: number;
  startup_model_ms?: number;
  startup_turn_ms?: number;
  startup_phase_count?: number;
  startup_incomplete_phase_count?: number;
  startup_phases_json?: string;
  startup_milestone?:
    | 'tui_ready_to_input'
    | 'headless_ready_to_prompt'
    | 'sdk_initialize_response'
    | 'sdk_ready_to_prompt'
    | 'headless_first_response'
    | 'sdk_first_response'
    | 'daemon_handshake_complete'
    | 'acp_initialize_complete'
    | 'session_open_new'
    | 'session_open_resume'
    | 'session_open_fork'
    | 'session_initialize_complete'
    | 'session_first_response';
  startup_process_to_main_ms?: number;
  startup_commands_ready_ms?: number;
  startup_memory_ready_ms?: number;
  startup_session_start_ready_ms?: number;
  startup_model_catalog_ready_ms?: number;
  startup_initialize_duration_ms?: number;
  startup_input_ready_ms?: number;
  startup_session_elapsed_ms?: number;
  start_mode?: string;
  status?: string;
}

export type RuntimePackaging =
  | 'bun_binary'
  | 'node_sea'
  | 'worker_mjs'
  | 'node_bundle'
  | 'dev_source'
  | 'unknown';

const RUNTIME_PACKAGING_VALUES = new Set<RuntimePackaging>([
  'bun_binary',
  'node_sea',
  'worker_mjs',
  'node_bundle',
  'dev_source',
  'unknown',
]);

export function resolveRuntimePackaging(): RuntimePackaging {
  const explicitValue = process.env[ENV_RUNTIME_PACKAGING];
  if (
    explicitValue &&
    RUNTIME_PACKAGING_VALUES.has(explicitValue as RuntimePackaging)
  ) {
    return explicitValue as RuntimePackaging;
  }
  if (isInBundledMode()) return 'bun_binary';
  if (isNodeSEA()) return 'node_sea';
  if (process.env['NODE_ENV'] === 'production') return 'node_bundle';
  return 'dev_source';
}

let startupEnvironmentAttributes: Record<string, unknown> | undefined;

let startupMainEntryElapsedMs: number | undefined;

let startupCoreReadyElapsedMs: number | undefined;

export function resetStartupTelemetryForTesting(): void {
  startupLaunchAttributes = undefined;
  startupEnvironmentAttributes = undefined;
  startupMainEntryElapsedMs = undefined;
  startupCoreReadyElapsedMs = undefined;
}

export function markStartupMainEntry(): void {
  startupMainEntryElapsedMs ??= performance.now();
}

function getStartupEnvironmentAttributes(): Record<string, unknown> {
  if (startupEnvironmentAttributes) return startupEnvironmentAttributes;
  let cpuCores: number | undefined;
  let totalMemMb: number | undefined;
  try {
    cpuCores = cpus().length || undefined;
    totalMemMb = Math.round(totalmem() / (1024 * 1024));
  } catch {
    // Resource dimensions are best-effort and must not affect startup.
  }

  startupEnvironmentAttributes = {
    runtime_packaging: resolveRuntimePackaging(),
    is_bare: process.argv.includes('--bare'),
    is_docker: detectContainer(),
    cpu_cores: cpuCores,
    total_mem_mb: totalMemMb,
  };
  return startupEnvironmentAttributes;
}

function safeOptionalBytesToRoundedMb(
  bytes: number | undefined,
): number | undefined {
  if (bytes === undefined || !Number.isFinite(bytes) || bytes < 0) {
    return undefined;
  }
  return Math.round((bytes / 1024 / 1024) * 100) / 100;
}

function getStartupResourceAttributes(): Record<string, unknown> {
  const snapshot = getProcessResourceSnapshot();
  const processWithResourceLimits = process as NodeJS.Process & {
    availableMemory?: () => number;
    constrainedMemory?: () => number | undefined;
  };
  let effectiveParallelism: number | undefined;
  let constrainedMemMb: number | undefined;
  let availableMemMb: number | undefined;
  let heapLimitMb: number | undefined;
  try {
    effectiveParallelism = availableParallelism() || undefined;
    constrainedMemMb = safeOptionalBytesToRoundedMb(
      processWithResourceLimits.constrainedMemory?.(),
    );
    availableMemMb = safeOptionalBytesToRoundedMb(
      processWithResourceLimits.availableMemory?.(),
    );
    heapLimitMb = safeOptionalBytesToRoundedMb(
      getHeapStatistics().heap_size_limit,
    );
  } catch {
    // Resource fields are diagnostic-only and must not affect startup.
  }
  return {
    available_parallelism: effectiveParallelism,
    constrained_mem_mb: constrainedMemMb,
    available_mem_mb: availableMemMb,
    heap_limit_mb: heapLimitMb,
    process_rss_mb: snapshot?.rssMb,
    process_heap_used_mb: snapshot?.heapUsedMb,
  };
}

export function getStartupReadinessAttributes(
  config: Config,
  sessionRuntime?: StartupRuntime<SessionStartupGate>,
): Pick<
  StartupSummaryReportParams,
  | 'startup_process_to_main_ms'
  | 'startup_commands_ready_ms'
  | 'startup_memory_ready_ms'
  | 'startup_session_start_ready_ms'
  | 'startup_model_catalog_ready_ms'
> {
  const configRuntime = config.getStartupRuntime();
  return {
    startup_process_to_main_ms:
      startupMainEntryElapsedMs === undefined
        ? undefined
        : Math.round(startupMainEntryElapsedMs),
    startup_commands_ready_ms: roundedElapsed(
      configRuntime.getSettledElapsedMs('commands'),
    ),
    startup_memory_ready_ms: roundedElapsed(
      configRuntime.getSettledElapsedMs('memory'),
    ),
    startup_session_start_ready_ms: roundedElapsed(
      sessionRuntime?.getSettledElapsedMs('session-start'),
    ),
    startup_model_catalog_ready_ms: getStartupMilestone('model_catalog_ready'),
  };
}

export function getStartupReadinessPhaseAttributes(
  config: Config,
  sessionRuntime?: StartupRuntime<SessionStartupGate>,
): Pick<StartupSummaryReportParams, 'startup_phases_json'> {
  const configRuntime = config.getStartupRuntime();
  const configSnapshot = configRuntime.snapshot();
  const sessionSnapshot = sessionRuntime?.snapshot();
  const phases = [
    readinessPhase(
      'readiness_commands',
      configRuntime.getStartedElapsedMs('commands'),
      configRuntime.getSettledElapsedMs('commands'),
      configSnapshot.commands.status,
    ),
    readinessPhase(
      'readiness_memory',
      configRuntime.getStartedElapsedMs('memory'),
      configRuntime.getSettledElapsedMs('memory'),
      configSnapshot.memory.status,
    ),
    readinessPhase(
      'readiness_session_start',
      sessionRuntime?.getStartedElapsedMs('session-start'),
      sessionRuntime?.getSettledElapsedMs('session-start'),
      sessionSnapshot?.['session-start'].status,
    ),
  ].filter((phase) => phase !== undefined);

  return {
    startup_phases_json:
      phases.length > 0 ? safeJsonStringify(phases) : undefined,
  };
}

function readinessPhase(
  name: string,
  startedAt: number | undefined,
  settledAt: number | undefined,
  status: string | undefined,
):
  | {
      name: string;
      start_offset_ms: number;
      end_offset_ms: number;
      duration_ms: number;
      status: 'ready' | 'degraded' | 'failed';
    }
  | undefined {
  if (
    startedAt === undefined ||
    settledAt === undefined ||
    (status !== 'ready' && status !== 'degraded' && status !== 'failed')
  ) {
    return undefined;
  }
  const startOffsetMs = roundedElapsed(startedAt) ?? 0;
  const endOffsetMs = Math.max(startOffsetMs, roundedElapsed(settledAt) ?? 0);
  return {
    name,
    start_offset_ms: startOffsetMs,
    end_offset_ms: endOffsetMs,
    duration_ms: endOffsetMs - startOffsetMs,
    status,
  };
}

function roundedElapsed(value: number | undefined): number | undefined {
  return value === undefined ? undefined : Math.max(0, Math.round(value));
}

export function buildStartupSummaryAttributes(
  params: StartupSummaryReportParams,
): Record<string, unknown> {
  if (params.startup_summary_kind === 'core') {
    startupCoreReadyElapsedMs ??= performance.now();
  }
  return {
    ...getStartupEnvironmentAttributes(),
    ...getStartupResourceAttributes(),
    ...startupLaunchAttributes,
    startup_core_ready_ms: roundedElapsed(startupCoreReadyElapsedMs),
    ...params,
  };
}

function getCliStartedIdentityAttributes(
  config: Config,
): Record<string, string> {
  const businessInfo = getBusinessInfoFromContext();
  const detectedBusiness = businessInfo ? undefined : resolveBusinessIdentity();

  return compactCliStartedIdentityAttributes({
    client_type: process.env[ENV_CLIENT_TYPE] ?? config.getClientType(),
    business_product: businessInfo?.product ?? detectedBusiness?.product,
    business_type: businessInfo?.type ?? detectedBusiness?.type,
    business_sub_task: businessInfo
      ? businessInfo.sub_task
      : process.env[ENV_BUSINESS_SUB_TASK],
    scene: process.env[SCENE],
    session_type: process.env[SESSION_TYPE],
  });
}

function compactCliStartedIdentityAttributes(
  attributes: Record<string, string | undefined>,
): Record<string, string> {
  const compacted: Record<string, string> = {};
  for (const [key, value] of Object.entries(attributes)) {
    if (value !== undefined && value !== '') {
      compacted[key] = value;
    }
  }
  return compacted;
}

export function buildCliFirstRunAttributes(params: {
  install_source: string;
}): Record<string, unknown> {
  return {
    ...params,
    is_docker: detectContainer(),
    is_rosetta: detectRosetta(),
  };
}
