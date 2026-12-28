/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { RestrictedTurnFailureCode } from '@qwen-code/acp-protocol/child/families/turn-control.js';
import {
  REASONING_EFFORT_TIERS,
  type ReasoningEffort,
} from '@qwen-code/qwen-code-core/core/reasoning-effort.js';
import { isInboxHttpModelId } from '@qwen-code/qwen-code-core/utils/inbox-http-model-id.js';
import {
  type InboxAgentModelPool,
  type InboxAgentSettings,
} from '@qwen-code/settings/config/serve-inbox-agent-schema.js';
import { z } from 'zod';
import type {
  DaemonModelHealthResponse,
  DaemonModelRouteHealth,
} from '../model-route-health.js';
import {
  resolveMaintenancePreference,
  type InboxCasePlanInput,
} from './case-plan.js';
import type { InboxModelRoute } from './conversation-model.js';
import {
  INBOX_MODEL_POOL_FAILURE_REASONS,
  resolveInboxModelPoolCandidate,
  type InboxModelPoolFailureReason,
  type InboxModelPoolModelState,
} from './model-pool.js';

export type InboxKnowledgePreferenceList = ReturnType<
  NonNullable<InboxCasePlanInput['readPreferences']>
>;

export const INBOX_MODEL_POOL_PAUSE_REASONS = [
  'config-invalid',
  'task-category-mismatch',
  'no-available-candidate',
] as const;

export type InboxModelPoolPauseReason =
  (typeof INBOX_MODEL_POOL_PAUSE_REASONS)[number];

export interface InboxModelRoutingSkippedAudit {
  modelServiceId: string;
  reasoningEffort?: ReasoningEffort;
  reason: InboxModelPoolFailureReason;
}

export interface InboxModelRoutingAudit {
  outcome: 'selected' | 'paused';
  poolId?: string;
  modelServiceId?: string;
  reasoningEffort?: ReasoningEffort;
  fallbackReason?: InboxModelPoolFailureReason;
  pauseReason?: InboxModelPoolPauseReason;
  skipped?: InboxModelRoutingSkippedAudit[];
}

const MAX_ROUTING_ID_LENGTH = 256;
const MAX_SKIPPED_AUDIT_ENTRIES = 16;

export const inboxModelRoutingSkippedAuditSchema = z.strictObject({
  modelServiceId: z.string().min(1).max(MAX_ROUTING_ID_LENGTH),
  reasoningEffort: z.enum(REASONING_EFFORT_TIERS).optional(),
  reason: z.enum(INBOX_MODEL_POOL_FAILURE_REASONS),
});

export const inboxModelRoutingAuditSchema = z.strictObject({
  outcome: z.enum(['selected', 'paused']),
  poolId: z.string().min(1).max(MAX_ROUTING_ID_LENGTH).optional(),
  modelServiceId: z.string().min(1).max(MAX_ROUTING_ID_LENGTH).optional(),
  reasoningEffort: z.enum(REASONING_EFFORT_TIERS).optional(),
  fallbackReason: z.enum(INBOX_MODEL_POOL_FAILURE_REASONS).optional(),
  pauseReason: z.enum(INBOX_MODEL_POOL_PAUSE_REASONS).optional(),
  skipped: z
    .array(inboxModelRoutingSkippedAuditSchema)
    .max(MAX_SKIPPED_AUDIT_ENTRIES)
    .optional(),
});

function failureFromUnhealthyRoute(
  row: DaemonModelRouteHealth,
): InboxModelPoolFailureReason | undefined {
  if (row.status !== 'unhealthy') return undefined;
  const err = row.local?.lastError ?? row.lastError;
  if (!err) return undefined;
  const reason = err.failureReason?.toLowerCase();
  if (
    err.statusCode === 402 ||
    reason === 'quota_exceeded' ||
    reason === 'payment_required'
  ) {
    return 'quota';
  }
  if (
    err.statusCode === 401 ||
    err.statusCode === 403 ||
    reason === 'authentication_failed' ||
    reason === 'permission_denied' ||
    reason === 'model_not_found'
  ) {
    return 'config-invalid';
  }
  if (err.statusCode === 429 || reason === 'rate_limited') {
    return 'rate-limit';
  }
  return undefined;
}

export function buildInboxModelPoolModelStates(input: {
  routes: readonly InboxModelRoute[];
  healthSnapshot?: DaemonModelHealthResponse;
  failures?: ReadonlyMap<string, InboxModelPoolFailureReason>;
  incompatibleReasoningEfforts?: ReadonlyMap<
    string,
    ReadonlySet<ReasoningEffort>
  >;
}): ReadonlyMap<string, InboxModelPoolModelState> {
  const healthByRouteKey = new Map<string, DaemonModelRouteHealth>();
  for (const row of input.healthSnapshot?.routes ?? []) {
    healthByRouteKey.set(row.routeKey, row);
  }

  const states = new Map<string, InboxModelPoolModelState>();
  const touch = (serviceId: string): InboxModelPoolModelState => {
    let existing = states.get(serviceId);
    if (!existing) {
      existing = {};
      states.set(serviceId, existing);
    }
    return existing;
  };

  for (const route of input.routes) {
    if (isInboxHttpModelId(route.id)) continue;
    const healthRow = healthByRouteKey.get(route.registryRouteKey);
    if (healthRow !== undefined) {
      const entry = touch(route.id);
      entry.health = healthRow.status;
      const inferredFailure = failureFromUnhealthyRoute(healthRow);
      if (inferredFailure !== undefined) {
        entry.failure = inferredFailure;
      }
    }
  }

  if (input.failures) {
    for (const [serviceId, failure] of input.failures.entries()) {
      touch(serviceId).failure = failure;
    }
  }

  if (input.incompatibleReasoningEfforts) {
    for (const [
      serviceId,
      efforts,
    ] of input.incompatibleReasoningEfforts.entries()) {
      if (efforts.size > 0) {
        touch(serviceId).incompatibleReasoningEfforts = [...efforts];
      }
    }
  }

  return states;
}

export type InboxModelPoolSelectionResult =
  | { mode: 'legacy' }
  | { mode: 'pool'; pool: InboxAgentModelPool }
  | {
      mode: 'pause';
      poolId?: string;
      reason: InboxModelPoolPauseReason;
      detail: string;
    };

export function selectAuthorizedInboxModelPool(input: {
  settings: Pick<InboxAgentSettings, 'modelPools' | 'executionModelServiceId'>;
  taskCategory: InboxAgentModelPool['purpose'];
  workspaceId?: string;
  prSignals?: readonly string[];
  confirmedPreferences?: InboxKnowledgePreferenceList;
  requestedPoolId?: string;
}): InboxModelPoolSelectionResult {
  const pools = input.settings.modelPools;
  if (!pools || pools.length === 0) {
    if (input.requestedPoolId) {
      return {
        mode: 'pause',
        poolId: input.requestedPoolId,
        reason: 'config-invalid',
        detail: `Requested model pool "${input.requestedPoolId}" is not configured`,
      };
    }
    return { mode: 'legacy' };
  }

  if (input.requestedPoolId !== undefined) {
    const requested = pools.find((pool) => pool.id === input.requestedPoolId);
    if (!requested) {
      return {
        mode: 'pause',
        poolId: input.requestedPoolId,
        reason: 'config-invalid',
        detail: `Requested model pool "${input.requestedPoolId}" is not configured`,
      };
    }
    if (requested.purpose !== input.taskCategory) {
      return {
        mode: 'pause',
        poolId: requested.id,
        reason: 'task-category-mismatch',
        detail: `Model pool "${requested.id}" purpose "${requested.purpose}" does not match "${input.taskCategory}"`,
      };
    }
    return { mode: 'pool', pool: requested };
  }

  const matchingPurpose = pools.filter(
    (pool) => pool.purpose === input.taskCategory,
  );
  if (matchingPurpose.length === 0) {
    return { mode: 'legacy' };
  }

  if (input.taskCategory === 'maintenance') {
    const preference =
      input.workspaceId && input.confirmedPreferences?.length
        ? resolveMaintenancePreference(
            input.workspaceId,
            input.prSignals ?? [],
            input.confirmedPreferences,
          )
        : ({ kind: 'none' } as const);

    if (preference.kind === 'conflict') {
      return {
        mode: 'pause',
        reason: 'config-invalid',
        detail: 'Conflicting confirmed maintenance model preferences',
      };
    }

    if (preference.kind === 'matched') {
      const tierPools = matchingPurpose.filter(
        (pool) => pool.costTier === preference.costTier,
      );
      if (tierPools.length === 0) {
        return {
          mode: 'pause',
          reason: 'config-invalid',
          detail: `No authorized ${preference.costTier} maintenance model pool matches confirmed preference`,
        };
      }
      if (tierPools.length > 1) {
        return {
          mode: 'pause',
          reason: 'config-invalid',
          detail: `Multiple authorized ${preference.costTier} maintenance model pools configured`,
        };
      }
      return { mode: 'pool', pool: tierPools[0]! };
    }

    // Default maintenance routing locks the low-cost Flash pool when present
    // and never silently escalates to a high-capability pool.
    const flashPools = matchingPurpose.filter(
      (pool) => pool.costTier === 'flash',
    );
    if (flashPools.length === 1) {
      return { mode: 'pool', pool: flashPools[0]! };
    }
    if (flashPools.length > 1) {
      return {
        mode: 'pause',
        reason: 'config-invalid',
        detail: 'Multiple authorized flash maintenance model pools configured',
      };
    }

    const highPools = matchingPurpose.filter(
      (pool) => pool.costTier === 'high',
    );
    if (highPools.length === 1) {
      return { mode: 'pool', pool: highPools[0]! };
    }
    return {
      mode: 'pause',
      reason: 'config-invalid',
      detail: 'Multiple authorized high maintenance model pools configured',
    };
  }

  if (matchingPurpose.length === 1) {
    return { mode: 'pool', pool: matchingPurpose[0]! };
  }
  return {
    mode: 'pause',
    reason: 'config-invalid',
    detail: `Multiple authorized ${input.taskCategory} model pools configured`,
  };
}

function readNumericStatus(error: unknown): number | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const obj = error as Record<string, unknown>;
  for (const key of ['status', 'statusCode']) {
    const val = obj[key];
    if (typeof val === 'number' && Number.isInteger(val)) return val;
  }
  const code = obj['code'];
  if (
    typeof code === 'number' &&
    Number.isInteger(code) &&
    code >= 400 &&
    code <= 599
  ) {
    return code;
  }
  const response = obj['response'];
  if (response && typeof response === 'object') {
    const status = (response as Record<string, unknown>)['status'];
    if (typeof status === 'number' && Number.isInteger(status)) return status;
  }
  if (obj['cause']) return readNumericStatus(obj['cause']);
  return undefined;
}

function readErrorKindOrCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const obj = error as Record<string, unknown>;
  const data = obj['data'];
  if (data && typeof data === 'object') {
    const dataObj = data as Record<string, unknown>;
    if (typeof dataObj['errorKind'] === 'string') return dataObj['errorKind'];
    if (typeof dataObj['code'] === 'string') return dataObj['code'];
  }
  if (typeof obj['errorKind'] === 'string') return obj['errorKind'];
  if (typeof obj['code'] === 'string') return obj['code'];
  if (obj['cause']) return readErrorKindOrCode(obj['cause']);
  return undefined;
}

function readErrorName(error: unknown): string {
  if (error instanceof Error) return error.name;
  if (error && typeof error === 'object') {
    const name = (error as Record<string, unknown>)['name'];
    if (typeof name === 'string') return name;
  }
  return '';
}

function collectErrorText(error: unknown, depth = 0): string {
  if (depth > 3 || error === undefined || error === null) return '';
  if (typeof error === 'string') return error;
  if (error instanceof Error) {
    const causeText = collectErrorText(error.cause, depth + 1);
    return causeText ? `${error.message} ${causeText}` : error.message;
  }
  if (typeof error === 'object') {
    const obj = error as Record<string, unknown>;
    const msg = typeof obj['message'] === 'string' ? obj['message'] : '';
    const causeText = collectErrorText(obj['cause'], depth + 1);
    return causeText ? `${msg} ${causeText}` : msg;
  }
  return '';
}

const NON_RETRYABLE_ERROR_NAMES = new Set([
  'AbortError',
  'WorkspaceGenerationClosedError',
  'DaemonDrainingError',
  'PromptQueueFullError',
  'InvalidClientIdError',
  'SessionNotFoundError',
  'SessionBusyError',
  'SessionClosedError',
]);

const NON_RETRYABLE_CODES = new Set([
  'abort_err',
  'workspace_generation_closed',
  'daemon_draining',
  'prompt_queue_full',
  'prompt_deadline_exceeded',
  'workspace_change_in_progress',
  'session_busy',
  'session_closed',
  'session_not_found',
]);

const QUOTA_RE =
  /insufficient[_ ]quota|quota[_ ]?(exceeded|exhausted|limit)|allocationquota|exceeded your current quota|billing[_ ]?(hard[_ ]?limit|not[_ ]?active)|out of (credits|quota)|credit balance|token[_ ]?plan.*quota|额度/i;
const RATE_LIMIT_RE =
  /\bhttp\s*429\b|\bstatus(?:\s+code)?\s*[:=]?\s*429\b|\b429\s+too\s+many\s+requests\b|rate[_ -]?limit|too many requests|throttl(ed|ing)|requests per minute|\brpm\b|\btpm\b|concurrency limit/i;
const CONFIG_INVALID_RE =
  /model_not_found|\bunknown model\b|\bno such model\b|unknown or stale model route|invalid[_ ]api[_ ]key|authentication[_ ]?(failed|error)|unauthorized|not authorized|authType cannot be determined|\bnot registered\b|\bnot configured\b|restricted by policy/i;
const CONTEXT_INCOMPATIBLE_RE =
  /reasoning effort cannot be applied|reasoning is not supported|reasoning selection was not applied|unknown reasoning effort|unsupported reasoning effort|context[_ ]length[_ ]exceeded|maximum context length/i;
const SERVICE_UNAVAILABLE_RE =
  /\bhttp\s*(500|502|503|504|529)\b|\bstatus(?:\s+code)?\s*[:=]?\s*(500|502|503|504|529)\b|service[_ ]?unavailable|overloaded|temporarily unavailable|bad gateway|gateway timeout|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN/i;

export function mapRestrictedFailureCodeToPoolReason(
  code: RestrictedTurnFailureCode | undefined,
): InboxModelPoolFailureReason | undefined {
  switch (code) {
    case 'config_invalid':
      return 'config-invalid';
    case 'quota':
      return 'quota';
    case 'rate_limit':
      return 'rate-limit';
    case 'service_unavailable':
      return 'service-unavailable';
    case 'context_incompatible':
      return 'context-incompatible';
    default:
      return undefined;
  }
}

export function classifyInboxModelPoolFailure(
  error: unknown,
): InboxModelPoolFailureReason | undefined {
  const name = readErrorName(error);
  const code = readErrorKindOrCode(error)?.toLowerCase();
  if (
    NON_RETRYABLE_ERROR_NAMES.has(name) ||
    (code !== undefined && NON_RETRYABLE_CODES.has(code))
  ) {
    return undefined;
  }

  const status = readNumericStatus(error);
  const text = collectErrorText(error);

  if (code === 'model_context_incompatible' || code === 'context_incompatible')
    return 'context-incompatible';
  if (
    code === 'model_config_invalid' ||
    code === 'config_invalid' ||
    code === 'auth_type_enforced'
  ) {
    return 'config-invalid';
  }
  if (code === 'quota') return 'quota';
  if (code === 'rate_limit') return 'rate-limit';
  if (code === 'service_unavailable') return 'service-unavailable';

  // Quota takes precedence over generic 429 rate-limit signals so HTTP 429
  // quota exhaustion (e.g. insufficient_quota / Throttling.AllocationQuota)
  // is accurately attributed as `quota`.
  if (
    status === 402 ||
    code === 'insufficient_quota' ||
    code === 'quota_exceeded' ||
    code === 'billing_hard_limit_reached' ||
    code === 'throttling.allocationquota' ||
    QUOTA_RE.test(text)
  ) {
    return 'quota';
  }

  if (
    status === 401 ||
    status === 403 ||
    code === 'model_not_found' ||
    code === 'invalid_api_key' ||
    code === 'authentication_error' ||
    code === 'permission_error' ||
    CONFIG_INVALID_RE.test(text)
  ) {
    return 'config-invalid';
  }

  if (CONTEXT_INCOMPATIBLE_RE.test(text)) {
    return 'context-incompatible';
  }

  if (
    status === 429 ||
    code === 'rate_limit_exceeded' ||
    code === 'too_many_requests' ||
    RATE_LIMIT_RE.test(text)
  ) {
    return 'rate-limit';
  }

  if (
    status === 500 ||
    status === 502 ||
    status === 503 ||
    status === 504 ||
    status === 529 ||
    code === 'overloaded' ||
    code === 'econnrefused' ||
    code === 'econnreset' ||
    code === 'etimedout' ||
    code === 'enotfound' ||
    code === 'eai_again' ||
    SERVICE_UNAVAILABLE_RE.test(text)
  ) {
    return 'service-unavailable';
  }

  return undefined;
}

export interface InboxModelPoolCandidateAttempt {
  poolId: string;
  modelServiceId: string;
  reasoningEffort?: ReasoningEffort;
  attemptIndex: number;
  routing: InboxModelRoutingAudit;
}

export type InboxModelPoolAttemptOutcome<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      /**
       * Must be true ONLY when the failed attempt produced zero user-visible
       * output and zero tool calls (safe to fall back without duplicate
       * dispatch).
       */
      sideEffectFree: boolean;
      error?: unknown;
      failureReason?: InboxModelPoolFailureReason;
      detail?: string;
    };

export type ExecuteWithInboxModelPoolResult<T> =
  | {
      ok: true;
      value: T;
      routing: InboxModelRoutingAudit;
    }
  | {
      ok: false;
      paused: true;
      routing: InboxModelRoutingAudit;
      detail: string;
    }
  | {
      ok: false;
      paused: false;
      delivered: boolean;
      routing: InboxModelRoutingAudit;
      detail: string;
      error?: unknown;
    };

function toSkippedAudit(
  skipped: ReadonlyArray<{
    modelServiceId: string;
    reasoningEffort?: ReasoningEffort;
    reason: InboxModelPoolFailureReason;
  }>,
): InboxModelRoutingSkippedAudit[] | undefined {
  if (skipped.length === 0) return undefined;
  return skipped.slice(0, MAX_SKIPPED_AUDIT_ENTRIES).map((item) => ({
    modelServiceId: item.modelServiceId,
    ...(item.reasoningEffort !== undefined
      ? { reasoningEffort: item.reasoningEffort }
      : {}),
    reason: item.reason,
  }));
}

function appendSkipped(
  base: readonly InboxModelRoutingSkippedAudit[] | undefined,
  extra: InboxModelRoutingSkippedAudit,
): InboxModelRoutingSkippedAudit[] {
  const list = [...(base ?? [])];
  if (
    !list.some(
      (item) =>
        item.modelServiceId === extra.modelServiceId &&
        item.reasoningEffort === extra.reasoningEffort &&
        item.reason === extra.reason,
    )
  ) {
    list.push(extra);
  }
  return list.slice(0, MAX_SKIPPED_AUDIT_ENTRIES);
}

export function formatModelPoolPauseDetail(
  routing: InboxModelRoutingAudit,
): string {
  const poolLabel = routing.poolId ? ` "${routing.poolId}"` : '';
  const reason = routing.pauseReason ?? 'no-available-candidate';
  const lastSkip = routing.skipped?.at(-1);
  return lastSkip
    ? `Model pool${poolLabel} paused (${reason}; last failure: ${lastSkip.reason})`
    : `Model pool${poolLabel} paused (${reason})`;
}

export async function executeWithInboxModelPool<T>(input: {
  pool: InboxAgentModelPool;
  taskCategory: InboxAgentModelPool['purpose'];
  /**
   * Caller-controlled same-pool fallback policy (mirrors
   * `resolveInboxModelPoolCandidate`'s `allowFallback`). Defaults to `true`
   * for authorized maintenance pools; when `false`, pauses immediately on
   * first failure without trying subsequent members.
   */
  allowFallback?: boolean;
  getRoutes: () => readonly InboxModelRoute[];
  getAuthorizedModelServiceIds?: () => readonly string[];
  getHealthSnapshot?: () => DaemonModelHealthResponse | undefined;
  attempt: (
    candidate: InboxModelPoolCandidateAttempt,
  ) => Promise<InboxModelPoolAttemptOutcome<T>>;
}): Promise<ExecuteWithInboxModelPoolResult<T>> {
  const { pool, taskCategory } = input;
  const allowFallback = input.allowFallback ?? true;
  const lockedPools: readonly InboxAgentModelPool[] = [pool];
  const failures = new Map<string, InboxModelPoolFailureReason>();
  const incompatibleEfforts = new Map<string, Set<ReasoningEffort>>();
  const maxIterations = Math.max(1, pool.members.length + 1);

  for (let attemptIndex = 0; attemptIndex < maxIterations; attemptIndex++) {
    const routes = input.getRoutes();
    const authorizedModelServiceIds = (
      input.getAuthorizedModelServiceIds
        ? input.getAuthorizedModelServiceIds()
        : routes.map((route) => route.id)
    ).filter((id) => !isInboxHttpModelId(id));
    const modelStates = buildInboxModelPoolModelStates({
      routes,
      healthSnapshot: input.getHealthSnapshot?.(),
      failures,
      incompatibleReasoningEfforts: incompatibleEfforts,
    });

    const resolution = resolveInboxModelPoolCandidate(lockedPools, {
      taskCategory,
      authorizedPoolId: pool.id,
      authorizedModelServiceIds,
      allowFallback,
      modelStates,
    });

    if (resolution.outcome === 'pause') {
      const skipped = toSkippedAudit(resolution.skipped);
      const hasConfigInvalid = resolution.skipped.some(
        (item) => item.reason === 'config-invalid',
      );
      const pauseReason: InboxModelPoolPauseReason = hasConfigInvalid
        ? 'config-invalid'
        : resolution.reason;
      const routing: InboxModelRoutingAudit = {
        outcome: 'paused',
        ...(resolution.poolId ? { poolId: resolution.poolId } : {}),
        pauseReason,
        ...(skipped ? { skipped } : {}),
      };
      return {
        ok: false,
        paused: true,
        routing,
        detail: formatModelPoolPauseDetail(routing),
      };
    }

    const skippedBefore = toSkippedAudit(resolution.skipped);
    const routing: InboxModelRoutingAudit = {
      outcome: 'selected',
      poolId: resolution.poolId,
      modelServiceId: resolution.modelServiceId,
      ...(resolution.reasoningEffort !== undefined
        ? { reasoningEffort: resolution.reasoningEffort }
        : {}),
      ...(resolution.fallbackReason !== undefined
        ? { fallbackReason: resolution.fallbackReason }
        : {}),
      ...(skippedBefore ? { skipped: skippedBefore } : {}),
    };

    const outcome = await input.attempt({
      poolId: resolution.poolId,
      modelServiceId: resolution.modelServiceId,
      ...(resolution.reasoningEffort !== undefined
        ? { reasoningEffort: resolution.reasoningEffort }
        : {}),
      attemptIndex,
      routing,
    });

    if (outcome.ok) {
      return { ok: true, value: outcome.value, routing };
    }

    if (!outcome.sideEffectFree) {
      return {
        ok: false,
        paused: false,
        delivered: true,
        routing,
        detail:
          outcome.detail ??
          'Dispatch failed after delivery; refusing duplicate retry',
        error: outcome.error,
      };
    }

    const reason =
      outcome.failureReason ?? classifyInboxModelPoolFailure(outcome.error);
    if (!reason) {
      return {
        ok: false,
        paused: false,
        delivered: false,
        routing,
        detail: outcome.detail ?? 'Dispatch failed with non-retriable error',
        error: outcome.error,
      };
    }

    const skippedWithCurrent = appendSkipped(skippedBefore, {
      modelServiceId: resolution.modelServiceId,
      ...(resolution.reasoningEffort !== undefined
        ? { reasoningEffort: resolution.reasoningEffort }
        : {}),
      reason,
    });

    if (reason === 'config-invalid') {
      const pausedRouting: InboxModelRoutingAudit = {
        outcome: 'paused',
        poolId: pool.id,
        pauseReason: 'config-invalid',
        skipped: skippedWithCurrent,
      };
      return {
        ok: false,
        paused: true,
        routing: pausedRouting,
        detail: formatModelPoolPauseDetail(pausedRouting),
      };
    }

    if (!allowFallback) {
      const pausedRouting: InboxModelRoutingAudit = {
        outcome: 'paused',
        poolId: pool.id,
        pauseReason: 'no-available-candidate',
        skipped: skippedWithCurrent,
      };
      return {
        ok: false,
        paused: true,
        routing: pausedRouting,
        detail: formatModelPoolPauseDetail(pausedRouting),
      };
    }

    if (
      reason === 'context-incompatible' &&
      resolution.reasoningEffort !== undefined
    ) {
      let set = incompatibleEfforts.get(resolution.modelServiceId);
      if (!set) {
        set = new Set();
        incompatibleEfforts.set(resolution.modelServiceId, set);
      }
      set.add(resolution.reasoningEffort);
    } else {
      failures.set(resolution.modelServiceId, reason);
    }
  }

  const exhaustedRouting: InboxModelRoutingAudit = {
    outcome: 'paused',
    poolId: pool.id,
    pauseReason: 'no-available-candidate',
  };
  return {
    ok: false,
    paused: true,
    routing: exhaustedRouting,
    detail: formatModelPoolPauseDetail(exhaustedRouting),
  };
}
