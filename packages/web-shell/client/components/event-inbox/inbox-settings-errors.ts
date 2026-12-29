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

function relativePath(path: string) {
  return (
    !/^(?:[a-z]:|[/\\])/i.test(path) && !path.split(/[/\\]/).includes('..')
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
    if (!members.some((m) => m.enabled === true))
      errors.set(`${pool}:enabled`, 'enableMember');
    const seen = new Set<string>();
    members.forEach(({ modelServiceId, reasoningEffort, enabled }, j) => {
      const key = `${pool}:member:${j}`;
      const pair = JSON.stringify([modelServiceId, reasoningEffort]);
      if (typeof modelServiceId !== 'string' || !modelServiceId.trim()) {
        errors.set(key, 'requiredField');
      } else if (
        typeof enabled !== 'boolean' ||
        /\p{Cc}/u.test(modelServiceId) ||
        (reasoningEffort !== undefined &&
          !REASONING_EFFORT_TIERS.includes(reasoningEffort as ReasoningEffort))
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
    else if (policyIds.has(p.id)) errors.set(`${key}:id`, 'duplicateField');
    policyIds.add(p.id);
    if (!p.name.trim()) errors.set(`${key}:name`, 'requiredField');
    if (!p.workspaceIds.length)
      errors.set(`${key}:workspaceIds`, 'requiredField');
    else if (!p.workspaceIds.every(available))
      errors.set(`${key}:workspaceIds`, 'unavailable');
    const kinds = p.eventKinds.map((id) => id.trim()).filter(Boolean);
    if (!kinds.length) errors.set(`${key}:eventKinds`, 'requiredField');
    if (
      p.prSignals?.some((id) => id.trim()) &&
      !kinds.includes('pr_attention')
    ) {
      errors.set(`${key}:prSignals`, 'invalidField');
    }
  });
  return errors;
}
