/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  REASONING_EFFORT_TIERS,
  type ReasoningEffort,
} from '@qwen-code/qwen-code-core/utils/reasoning-effort-tiers.js';
import type {
  DaemonInboxAgentSettings as Settings,
  DaemonInboxAgentSettingsView,
} from '@qwen-code/sdk/daemon';

const eventKindIds = new Set([
  'permission_requested',
  'question_asked',
  'turn_errored',
  'sub_session_failed',
  'turn_completed',
  'sub_session_completed',
  'pr_attention',
  'pr_ready_to_merge',
  'pr_merged_cleanup',
  'daemon_issue',
]);
const prSignalIds = new Set([
  'conflict',
  'failingCi',
  'changesRequested',
  'unresolvedThreads',
  'behind',
  'mergeReady',
  'merged',
]);
const playbookIds = new Set([
  'maintain_pr',
  'diagnose_pr_readonly',
  'resolve_pr_conflict',
  'investigate_pr_ci',
  'address_pr_review',
  'post_merge_worktree_cleanup',
  'retry_transient_error',
  'summarize_sub_session',
]);

function relativePath(path: string) {
  return (
    !/\p{Cc}/u.test(path) &&
    !/^(?:[a-z]:|[/\\])/i.test(path) &&
    !path.split(/[/\\]/).includes('..')
  );
}

export function inboxSettingsErrors(
  draft: Settings,
  view: DaemonInboxAgentSettingsView,
  sessionModels: string[],
): Map<string, string> {
  const errors = new Map<string, string>();
  const { workspaceIds, session, limits, learning } = draft;
  const off = draft.mode === 'off';
  for (const key of ['modelServiceId', 'executionModelServiceId'] as const) {
    const id = draft[key];
    const ids = key === 'modelServiceId' ? view.modelServiceIds : sessionModels;
    if (!id) {
      if (!off && key === 'modelServiceId') errors.set(key, 'requiredField');
    } else if (
      !ids.includes(id) &&
      !(off && id === view.unavailableModels?.[key])
    ) {
      errors.set(key, 'unavailable');
    }
  }

  const routingCounts = new Map<string, number>();
  for (const { purpose, costTier } of draft.modelPools ?? []) {
    const key =
      purpose === 'development'
        ? 'development'
        : purpose === 'maintenance' &&
            (costTier === 'flash' || costTier === 'high')
          ? `maintenance:${costTier}`
          : undefined;
    if (key) routingCounts.set(key, (routingCounts.get(key) ?? 0) + 1);
  }
  const poolIds = new Set<string>();
  draft.modelPools?.forEach(({ id, name, purpose, costTier, members }, i) => {
    const pool = `pool:${i}`;
    for (const [key, value] of Object.entries({
      poolId: id,
      poolName: name,
      purpose,
    })) {
      if (!value.trim()) errors.set(`${pool}:${key}`, 'requiredField');
      else if (/\p{Cc}/u.test(value))
        errors.set(`${pool}:${key}`, 'invalidField');
      else if (key === 'poolId' && poolIds.has(id))
        errors.set(`${pool}:${key}`, 'duplicateField');
    }
    poolIds.add(id);
    if (costTier !== 'flash' && costTier !== 'high')
      errors.set(`${pool}:costTier`, 'invalidField');
    const routingKey =
      purpose === 'development'
        ? 'development'
        : purpose === 'maintenance' &&
            (costTier === 'flash' || costTier === 'high')
          ? `maintenance:${costTier}`
          : undefined;
    if (routingKey && (routingCounts.get(routingKey) ?? 0) > 1)
      errors.set(`${pool}:routing`, 'routingConflict');
    if (!members.some((m) => m.enabled === true))
      errors.set(`${pool}:enabled`, 'enableMember');
    const seen = new Set<string>();
    members.forEach(({ modelServiceId, reasoningEffort, enabled }, j) => {
      const key = `${pool}:member:${j}`;
      const pair = JSON.stringify([modelServiceId, reasoningEffort]);
      if (
        reasoningEffort !== undefined &&
        !REASONING_EFFORT_TIERS.includes(reasoningEffort as ReasoningEffort)
      ) {
        errors.set(`${key}:effort`, 'invalidField');
      }
      if (typeof modelServiceId !== 'string' || !modelServiceId.trim()) {
        errors.set(key, 'requiredField');
      } else if (
        typeof enabled !== 'boolean' ||
        /\p{Cc}/u.test(modelServiceId)
      ) {
        errors.set(key, 'invalidField');
      } else if (seen.has(pair)) {
        errors.set(key, 'duplicateMember');
      } else if (!off && !sessionModels.includes(modelServiceId)) {
        errors.set(key, 'unavailable');
      }
      seen.add(pair);
    });
  });

  if (workspaceIds.some((id) => !view.workspaceIds.includes(id))) {
    errors.set('workspaceIds', 'unavailable');
  }
  function integer(
    key: string,
    value: number,
    min: number,
    max = Number.MAX_SAFE_INTEGER,
  ) {
    if (!Number.isSafeInteger(value) || value < min || value > max) {
      errors.set(key, 'invalidField');
    }
  }
  integer('archiveDelayMinutes', session.archiveDelayMinutes, 0);
  for (const [key, value] of Object.entries(limits)) integer(key, value, 1);
  if (learning) {
    integer('maxEpisodes', learning.maxEpisodes, 1, 10000);
    integer('retentionDays', learning.retentionDays, 1, 365);
    integer('minPatternSupport', learning.minPatternSupport, 3);
    const rate = learning.minAgreementRate;
    if (!Number.isFinite(rate) || rate < 0.5 || rate > 1) {
      errors.set('minAgreementRate', 'invalidField');
    }
  }

  const available = (id: string) => workspaceIds.includes(id);
  draft.knowledge.forEach((entry, i) => {
    const key = `knowledge:${i}`;
    if (!available(entry.workspaceId)) {
      errors.set(`${key}:workspaceId`, 'unavailable');
    } else if ('text' in entry) {
      if (!entry.text.trim()) errors.set(`${key}:text`, 'requiredField');
    } else if (!entry.path.trim()) {
      errors.set(`${key}:path`, 'requiredField');
    } else if (!relativePath(entry.path)) {
      errors.set(`${key}:path`, 'invalidField');
    }
  });

  const policyIds = new Set<string>();
  draft.policies.forEach((p, i) => {
    const key = `policy:${i}`;
    if (!p.id.trim()) errors.set(`${key}:id`, 'requiredField');
    else if (/\p{Cc}/u.test(p.id)) errors.set(`${key}:id`, 'invalidField');
    else if (policyIds.has(p.id)) errors.set(`${key}:id`, 'duplicateField');
    policyIds.add(p.id);
    if (!p.name.trim()) errors.set(`${key}:name`, 'requiredField');
    else if (/\p{Cc}/u.test(p.name)) errors.set(`${key}:name`, 'invalidField');
    if (!p.workspaceIds.length)
      errors.set(`${key}:workspaceIds`, 'requiredField');
    else if (!p.workspaceIds.every(available))
      errors.set(`${key}:workspaceIds`, 'unavailable');
    const ids = (values: string[]) =>
      values.map((id) => id.trim()).filter(Boolean);
    const kinds = ids(p.eventKinds);
    if (!kinds.length) errors.set(`${key}:eventKinds`, 'requiredField');
    else if (!kinds.every((id) => eventKindIds.has(id))) {
      errors.set(`${key}:eventKinds`, 'invalidField');
    }
    const signals = ids(p.prSignals ?? []);
    if (signals.some((id) => !prSignalIds.has(id))) {
      errors.set(`${key}:prSignals`, 'invalidField');
    } else if (signals.length && !kinds.includes('pr_attention')) {
      errors.set(`${key}:prSignals`, 'invalidField');
    }
    if (!ids(p.allowedPlaybooks).every((id) => playbookIds.has(id))) {
      errors.set(`${key}:allowedPlaybooks`, 'invalidField');
    }
  });
  return errors;
}
