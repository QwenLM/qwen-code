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
import { classifyRestrictedTurnFailure } from '../support/acp-integration/turn-model-failure.js';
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
  'settings-unreadable',
  'preferences-unreadable',
] as const;

export type InboxModelPoolPauseReason =
  (typeof INBOX_MODEL_POOL_PAUSE_REASONS)[number];

export const INBOX_MODEL_POOL_PAUSE_CAUSES = [
  'conflicting-preferences',
  'missing-preferred-tier-pool',
  'multiple-preferred-tier-pools',
  'multiple-flash-pools',
  'multiple-high-pools',
  'multiple-purpose-pools',
] as const;

export type InboxModelPoolPauseCause =
  (typeof INBOX_MODEL_POOL_PAUSE_CAUSES)[number];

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
  pauseCause?: InboxModelPoolPauseCause;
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
  pauseCause: z.enum(INBOX_MODEL_POOL_PAUSE_CAUSES).optional(),
  skipped: z
    .array(inboxModelRoutingSkippedAuditSchema)
    .max(MAX_SKIPPED_AUDIT_ENTRIES)
    .optional(),
});

function failureFromUnhealthyRoute(
  row: DaemonModelRouteHealth,
): InboxModelPoolFailureReason | undefined {
  if (row.status !== 'unhealthy') return undefined;
  const err = row.lastError;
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
    err.statusCode === 404 ||
    reason === 'authentication_failed' ||
    reason === 'permission_denied' ||
    reason === 'not_found'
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
      cause?: InboxModelPoolPauseCause;
      detail: string;
    };

export function selectAuthorizedInboxModelPool(input: {
  settings: Pick<InboxAgentSettings, 'modelPools'>;
  taskCategory: InboxAgentModelPool['purpose'];
  workspaceId?: string;
  prSignals?: readonly string[];
  confirmedPreferences?: InboxKnowledgePreferenceList;
}): InboxModelPoolSelectionResult {
  const pools = input.settings.modelPools;
  if (!pools?.length) return { mode: 'legacy' };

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
        cause: 'conflicting-preferences',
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
          cause: 'missing-preferred-tier-pool',
          detail: `No authorized ${preference.costTier} maintenance model pool matches confirmed preference`,
        };
      }
      if (tierPools.length > 1) {
        return {
          mode: 'pause',
          reason: 'config-invalid',
          cause: 'multiple-preferred-tier-pools',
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
        cause: 'multiple-flash-pools',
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
      cause: 'multiple-high-pools',
      detail: 'Multiple authorized high maintenance model pools configured',
    };
  }

  if (matchingPurpose.length === 1) {
    return { mode: 'pool', pool: matchingPurpose[0]! };
  }
  return {
    mode: 'pause',
    reason: 'config-invalid',
    cause: 'multiple-purpose-pools',
    detail: `Multiple authorized ${input.taskCategory} model pools configured`,
  };
}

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
  return mapRestrictedFailureCodeToPoolReason(
    classifyRestrictedTurnFailure(error),
  );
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
      pauseReason?: InboxModelPoolPauseReason;
      detail?: string;
      cancelled?: true;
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
      cancelled?: true;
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
  return skipped.slice(-MAX_SKIPPED_AUDIT_ENTRIES).map((item) => ({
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
  return list.slice(-MAX_SKIPPED_AUDIT_ENTRIES);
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
  getRoutes: () => readonly InboxModelRoute[];
  getAuthorizedModelServiceIds?: () => readonly string[];
  getHealthSnapshot?: () => DaemonModelHealthResponse | undefined;
  attempt: (
    candidate: InboxModelPoolCandidateAttempt,
  ) => Promise<InboxModelPoolAttemptOutcome<T>>;
}): Promise<ExecuteWithInboxModelPoolResult<T>> {
  const { pool, taskCategory } = input;
  const allowFallback = pool.allowFallback ?? true;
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

    if (outcome.pauseReason !== undefined) {
      const pausedRouting: InboxModelRoutingAudit = {
        outcome: 'paused',
        poolId: pool.id,
        pauseReason: outcome.pauseReason,
        ...(skippedBefore ? { skipped: skippedBefore } : {}),
      };
      return {
        ok: false,
        paused: true,
        routing: pausedRouting,
        detail: outcome.detail ?? formatModelPoolPauseDetail(pausedRouting),
      };
    }

    if (!outcome.sideEffectFree) {
      return {
        ok: false,
        paused: false,
        delivered: true,
        ...(outcome.cancelled ? { cancelled: true as const } : {}),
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
        ...(outcome.cancelled ? { cancelled: true as const } : {}),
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
