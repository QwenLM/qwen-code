/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  INBOX_AGENT_MODES,
  INBOX_AGENT_PR_SIGNALS,
  type InboxAgentEventKind,
  type InboxAgentMode,
  type InboxAgentPolicy,
  type InboxAgentPrSignal,
  type InboxAgentSettings,
} from '@qwen-code/settings/config/serve-inbox-agent-schema.js';

interface PolicyScope {
  eventKind: InboxAgentEventKind;
  prSignal?: InboxAgentPrSignal;
}

interface EffectiveAccess {
  mode: number;
  actions: Set<string>;
  playbooks: Set<string>;
  conflicted: boolean;
}

const modeRank = (mode: InboxAgentMode) => INBOX_AGENT_MODES.indexOf(mode);

function matchesScope(
  policy: InboxAgentPolicy,
  workspaceId: string,
  scope: PolicyScope,
): boolean {
  if (
    !policy.enabled ||
    !policy.workspaceIds.includes(workspaceId) ||
    !policy.eventKinds.includes(scope.eventKind)
  )
    return false;
  if (scope.eventKind !== 'pr_attention') return true;
  if (scope.prSignal === undefined) return policy.prSignals === undefined;
  return (
    policy.prSignals === undefined || policy.prSignals.includes(scope.prSignal)
  );
}

function effectiveAccess(
  settings: InboxAgentSettings,
  policies: readonly InboxAgentPolicy[],
  scope: PolicyScope,
): EffectiveAccess {
  if (policies.length === 0) {
    return {
      mode: modeRank('off'),
      actions: new Set(),
      playbooks: new Set(),
      conflicted: false,
    };
  }
  const instructions = new Set(
    [settings.instructions, ...policies.map((policy) => policy.instructions)]
      .map((value) => value.trim())
      .filter(Boolean),
  );
  const cap =
    scope.eventKind === 'pr_attention' && scope.prSignal === undefined
      ? modeRank('assist')
      : Number.POSITIVE_INFINITY;
  const mode = Math.min(
    modeRank(settings.mode),
    cap,
    ...policies.map((policy) => modeRank(policy.mode)),
  );
  const intersect = (pick: (policy: InboxAgentPolicy) => readonly string[]) => {
    const shared = new Set(pick(policies[0]!));
    for (const policy of policies.slice(1)) {
      const allowed = new Set(pick(policy));
      for (const item of shared) {
        if (!allowed.has(item)) shared.delete(item);
      }
    }
    return shared;
  };
  return {
    mode,
    actions: intersect((policy) => policy.allowedActions),
    playbooks: policies.every((policy) =>
      policy.allowedActions.includes('dispatch_playbook'),
    )
      ? intersect((policy) => policy.allowedPlaybooks)
      : new Set(),
    conflicted: instructions.size > 1,
  };
}

function broadensAccess(
  before: EffectiveAccess,
  after: EffectiveAccess,
): boolean {
  return (
    after.mode > before.mode ||
    [...after.actions].some((action) => !before.actions.has(action)) ||
    [...after.playbooks].some((playbook) => !before.playbooks.has(playbook)) ||
    (before.conflicted &&
      !after.conflicted &&
      after.mode > modeRank('off') &&
      after.actions.size > 0)
  );
}

export function hasEffectiveAccessEscalation(
  kind: 'tighten_policy' | 'update_policy',
  currentSettings: InboxAgentSettings,
  workspaceId: string,
  targetPolicy: InboxAgentPolicy,
  draftPolicy: InboxAgentPolicy,
): boolean {
  if (!targetPolicy.enabled) return false;
  const scopes: PolicyScope[] = [];
  for (const eventKind of new Set(targetPolicy.eventKinds)) {
    if (eventKind !== 'pr_attention') {
      scopes.push({ eventKind });
    } else if (targetPolicy.prSignals === undefined) {
      scopes.push({ eventKind });
      for (const prSignal of INBOX_AGENT_PR_SIGNALS)
        scopes.push({ eventKind, prSignal });
    } else {
      for (const prSignal of new Set(targetPolicy.prSignals))
        scopes.push({ eventKind, prSignal });
    }
  }
  return scopes.some((scope) => {
    if (!matchesScope(targetPolicy, workspaceId, scope)) return false;
    const others = currentSettings.policies.filter(
      (policy) =>
        policy.id !== targetPolicy.id &&
        matchesScope(policy, workspaceId, scope),
    );
    const before = effectiveAccess(
      currentSettings,
      [targetPolicy, ...others],
      scope,
    );
    if (!matchesScope(draftPolicy, workspaceId, scope)) {
      return broadensAccess(
        before,
        effectiveAccess(currentSettings, others, scope),
      );
    }
    const after = effectiveAccess(
      currentSettings,
      [draftPolicy, ...others],
      scope,
    );
    return kind === 'tighten_policy'
      ? broadensAccess(before, after)
      : before.conflicted &&
          !after.conflicted &&
          after.mode > modeRank('off') &&
          after.actions.size > 0;
  });
}
