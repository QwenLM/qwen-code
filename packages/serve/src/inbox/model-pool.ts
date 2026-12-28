/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ModelRouteHealthStatus } from '@qwen-code/qwen-code-core/telemetry/model-route-health.js';
import type { ReasoningEffort } from '@qwen-code/qwen-code-core/core/reasoning-effort.js';
import {
  inboxAgentModelPoolSchema,
  type InboxAgentModelPool,
  type InboxAgentModelPoolMember,
} from '@qwen-code/settings/config/serve-inbox-agent-schema.js';

export const INBOX_MODEL_POOL_FAILURE_REASONS = [
  'quota',
  'rate-limit',
  'service-unavailable',
  'context-incompatible',
  'config-invalid',
] as const;

export type InboxModelPoolFailureReason =
  (typeof INBOX_MODEL_POOL_FAILURE_REASONS)[number];

export type InboxModelPoolModelState = {
  health?: ModelRouteHealthStatus;
  failure?: InboxModelPoolFailureReason;
  incompatibleReasoningEfforts?: readonly ReasoningEffort[];
};

export type InboxModelPoolCompatibility = {
  modelServiceIds?: readonly string[];
  reasoningEfforts?: readonly ReasoningEffort[];
};

export type ResolveInboxModelPoolInput = {
  taskCategory: string;
  authorizedPoolId: string;
  authorizedModelServiceIds: readonly string[];
  allowFallback: boolean;
  compatibility?: InboxModelPoolCompatibility;
  modelStates?: ReadonlyMap<string, InboxModelPoolModelState>;
};

type SkippedInboxModelPoolMember = {
  modelServiceId: string;
  reasoningEffort?: ReasoningEffort;
  reason: InboxModelPoolFailureReason;
};

export type InboxModelPoolResolution =
  | {
      outcome: 'selected';
      poolId: string;
      poolName: string;
      costTier: InboxAgentModelPool['costTier'];
      modelServiceId: string;
      reasoningEffort?: ReasoningEffort;
      candidateIndex: number;
      fallbackReason?: InboxModelPoolFailureReason;
      skipped: readonly SkippedInboxModelPoolMember[];
    }
  | {
      outcome: 'pause';
      poolId?: string;
      reason:
        | 'config-invalid'
        | 'task-category-mismatch'
        | 'no-available-candidate';
      skipped: readonly SkippedInboxModelPoolMember[];
    };

function memberFailure(
  member: InboxAgentModelPoolMember,
  input: ResolveInboxModelPoolInput,
  authorizedModelServiceIds: ReadonlySet<string>,
  compatibleModelServiceIds: ReadonlySet<string> | undefined,
  compatibleReasoningEfforts: ReadonlySet<ReasoningEffort> | undefined,
): InboxModelPoolFailureReason | undefined {
  const state = input.modelStates?.get(member.modelServiceId);
  if (
    !authorizedModelServiceIds.has(member.modelServiceId) ||
    state?.failure === 'config-invalid'
  ) {
    return 'config-invalid';
  }
  if (
    compatibleModelServiceIds &&
    !compatibleModelServiceIds.has(member.modelServiceId)
  ) {
    return 'context-incompatible';
  }
  if (
    compatibleReasoningEfforts &&
    (!member.reasoningEffort ||
      !compatibleReasoningEfforts.has(member.reasoningEffort))
  ) {
    return 'context-incompatible';
  }
  if (state?.failure) return state.failure;
  if (
    member.reasoningEffort &&
    state?.incompatibleReasoningEfforts?.includes(member.reasoningEffort)
  ) {
    return 'context-incompatible';
  }
  if (state?.health === 'unhealthy') return 'service-unavailable';
  return undefined;
}

export function resolveInboxModelPoolCandidate(
  pools: readonly InboxAgentModelPool[],
  input: ResolveInboxModelPoolInput,
): InboxModelPoolResolution {
  const pool = pools.find(
    (candidate) => candidate.id === input.authorizedPoolId,
  );
  if (!pool) {
    return {
      outcome: 'pause',
      reason: 'config-invalid',
      skipped: [],
    };
  }

  const parsedPool = inboxAgentModelPoolSchema.safeParse(pool);
  if (!parsedPool.success) {
    return {
      outcome: 'pause',
      poolId: pool.id,
      reason: 'config-invalid',
      skipped: [],
    };
  }
  if (pool.purpose !== input.taskCategory) {
    return {
      outcome: 'pause',
      poolId: pool.id,
      reason: 'task-category-mismatch',
      skipped: [],
    };
  }

  const authorizedModelServiceIds = new Set(input.authorizedModelServiceIds);
  const compatibleModelServiceIds = input.compatibility?.modelServiceIds
    ? new Set(input.compatibility.modelServiceIds)
    : undefined;
  const compatibleReasoningEfforts = input.compatibility?.reasoningEfforts
    ? new Set(input.compatibility.reasoningEfforts)
    : undefined;
  const skipped: SkippedInboxModelPoolMember[] = [];

  for (const [candidateIndex, member] of pool.members.entries()) {
    if (!member.enabled) continue;
    const reason = memberFailure(
      member,
      input,
      authorizedModelServiceIds,
      compatibleModelServiceIds,
      compatibleReasoningEfforts,
    );
    if (reason) {
      skipped.push({
        modelServiceId: member.modelServiceId,
        ...(member.reasoningEffort
          ? { reasoningEffort: member.reasoningEffort }
          : {}),
        reason,
      });
      if (reason === 'config-invalid' || !input.allowFallback) break;
      continue;
    }
    return {
      outcome: 'selected',
      poolId: pool.id,
      poolName: pool.name,
      costTier: pool.costTier,
      modelServiceId: member.modelServiceId,
      ...(member.reasoningEffort
        ? { reasoningEffort: member.reasoningEffort }
        : {}),
      candidateIndex,
      ...(skipped[0] ? { fallbackReason: skipped[0].reason } : {}),
      skipped,
    };
  }

  return {
    outcome: 'pause',
    poolId: pool.id,
    reason: 'no-available-candidate',
    skipped,
  };
}
