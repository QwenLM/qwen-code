/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  INBOX_AGENT_MODES,
  INBOX_AGENT_PR_SIGNALS,
  type InboxAgentAction,
  type InboxAgentEventKind,
  type InboxAgentMode,
  type InboxAgentPlaybook,
  type InboxAgentPolicy,
  type InboxAgentPrSignal,
  type InboxAgentSettings,
} from '@qwen-code/settings/config/serve-inbox-agent-schema.js';

interface PolicyScope {
  eventKind: InboxAgentEventKind;
  signals: readonly InboxAgentPrSignal[];
}

interface EffectiveAccess {
  mode: number;
  actions: Set<string>;
  playbooks: Set<string>;
  conflicted: boolean;
  uncovered: boolean;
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
  if (!scope.signals.length) return policy.prSignals === undefined;
  return (
    policy.prSignals === undefined ||
    scope.signals.some((signal) => policy.prSignals?.includes(signal))
  );
}

function effectiveAccess(
  settings: InboxAgentSettings,
  policies: readonly InboxAgentPolicy[],
  capAssist: boolean,
): EffectiveAccess {
  if (policies.length === 0) {
    return {
      mode: modeRank('off'),
      actions: new Set(),
      playbooks: new Set(),
      conflicted: false,
      uncovered: false,
    };
  }
  const instructions = new Set(
    [settings.instructions, ...policies.map((policy) => policy.instructions)]
      .map((value) => value.trim())
      .filter(Boolean),
  );
  const mode = Math.min(
    modeRank(settings.mode),
    capAssist ? modeRank('assist') : Number.POSITIVE_INFINITY,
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
    uncovered: false,
  };
}

function scopeAccess(
  settings: InboxAgentSettings,
  policies: readonly InboxAgentPolicy[],
  workspaceId: string,
  scope: PolicyScope,
): EffectiveAccess {
  const matched = policies.filter((policy) =>
    matchesScope(policy, workspaceId, scope),
  );
  const uncovered =
    scope.eventKind === 'pr_attention' &&
    (!scope.signals.length ||
      scope.signals.some(
        (signal) =>
          !matched.some(
            (policy) =>
              policy.prSignals === undefined ||
              policy.prSignals.includes(signal),
          ),
      ));
  if (!matched.length)
    return { ...effectiveAccess(settings, [], false), uncovered };
  return { ...effectiveAccess(settings, matched, uncovered), uncovered };
}

function resolvesConflict(
  before: EffectiveAccess,
  after: EffectiveAccess,
): boolean {
  return (
    before.conflicted &&
    !after.conflicted &&
    after.mode > modeRank('off') &&
    after.actions.size > 0
  );
}

function broadensAccess(
  before: EffectiveAccess,
  after: EffectiveAccess,
): boolean {
  return (
    after.mode > before.mode ||
    [...after.actions].some((action) => !before.actions.has(action)) ||
    [...after.playbooks].some((playbook) => !before.playbooks.has(playbook)) ||
    resolvesConflict(before, after)
  );
}

function targetScopes(policy: InboxAgentPolicy): PolicyScope[] {
  const scopes: PolicyScope[] = [];
  for (const eventKind of new Set(policy.eventKinds)) {
    if (eventKind !== 'pr_attention') {
      scopes.push({ eventKind, signals: [] });
      continue;
    }
    for (let mask = 0; mask < 1 << INBOX_AGENT_PR_SIGNALS.length; mask++) {
      scopes.push({
        eventKind,
        signals: INBOX_AGENT_PR_SIGNALS.filter((_, i) => mask & (1 << i)),
      });
    }
  }
  return scopes;
}

export function policyScopeCovers(
  settings: InboxAgentSettings,
  workspaceId: string,
  scope: {
    eventKind: InboxAgentEventKind;
    prSignals: readonly InboxAgentPrSignal[];
  },
  mode: InboxAgentMode,
  actions: readonly string[],
  playbooks: readonly string[],
): boolean {
  const access = scopeAccess(settings, settings.policies, workspaceId, {
    eventKind: scope.eventKind,
    signals: scope.eventKind === 'pr_attention' ? scope.prSignals : [],
  });
  return (
    !access.conflicted &&
    access.mode >= modeRank(mode) &&
    actions.every((action) => access.actions.has(action)) &&
    playbooks.every((playbook) => access.playbooks.has(playbook))
  );
}

const ACTIONABLE_SIGNALS = new Set([
  'conflict',
  'failingCi',
  'changesRequested',
  'unresolvedThreads',
]);
function playbookAppliesToScope(playbook: string, scope: PolicyScope): boolean {
  if (scope.eventKind !== 'pr_attention') return false;
  switch (playbook) {
    case 'investigate_pr_ci':
      return scope.signals.includes('failingCi');
    case 'address_pr_review':
      return (
        scope.signals.includes('changesRequested') ||
        scope.signals.includes('unresolvedThreads')
      );
    case 'resolve_pr_conflict':
      return scope.signals.includes('conflict');
    case 'maintain_pr':
      return scope.signals.some((signal) => ACTIONABLE_SIGNALS.has(signal));
    default:
      return false;
  }
}
function accessHasUsableAction(
  access: EffectiveAccess,
  scope: PolicyScope,
  settings: InboxAgentSettings,
): boolean {
  const session = settings.session;
  for (const action of access.actions) {
    switch (action) {
      case 'defer':
      case 'escalate_human':
        return true;
      case 'dismiss_event':
        if (
          scope.eventKind === 'turn_completed' ||
          scope.eventKind === 'sub_session_completed'
        )
          return true;
        break;
      case 'archive_session':
        if (
          session?.archive === 'on_completion' &&
          (scope.eventKind === 'pr_merged_cleanup' ||
            scope.eventKind === 'turn_completed' ||
            scope.eventKind === 'sub_session_completed')
        )
          return true;
        break;
      case 'create_session':
        if (
          scope.eventKind === 'pr_attention' &&
          session?.allowCreate === true &&
          session.useWorktree === false &&
          (session.strategy ?? 'prefer_existing') !== 'existing_only' &&
          scope.signals.some((signal) => ACTIONABLE_SIGNALS.has(signal))
        )
          return true;
        break;
      case 'dispatch_playbook':
        if (
          scope.eventKind === 'pr_attention' &&
          [...access.playbooks].some((playbook) =>
            playbookAppliesToScope(playbook, scope),
          )
        )
          return true;
        break;
      default:
        return true;
    }
  }
  return false;
}

export function candidatePolicyActionsAreEffective(
  kind: 'create_policy' | 'update_policy' | 'tighten_policy',
  settings: InboxAgentSettings,
  workspaceId: string,
  candidate: InboxAgentPolicy,
  targetPolicy?: InboxAgentPolicy,
  required?: {
    actions: readonly InboxAgentAction[];
    playbooks: readonly InboxAgentPlaybook[];
  },
): boolean {
  if (
    kind !== 'create_policy' &&
    (!targetPolicy ||
      !settings.policies.some((policy) => policy.id === targetPolicy.id))
  ) {
    return false;
  }
  const requiredActions =
    required?.actions ??
    (kind === 'create_policy' || !targetPolicy
      ? candidate.allowedActions
      : candidate.allowedActions.filter(
          (action) => !targetPolicy.allowedActions.includes(action),
        ));
  const requiredPlaybooks =
    required?.playbooks ??
    (candidate.allowedActions.includes('dispatch_playbook')
      ? kind === 'create_policy' || !targetPolicy
        ? candidate.allowedPlaybooks
        : candidate.allowedPlaybooks.filter(
            (playbook) => !targetPolicy.allowedPlaybooks.includes(playbook),
          )
      : []);
  const candidatePolicies =
    kind === 'create_policy' || !targetPolicy
      ? [...settings.policies, candidate]
      : settings.policies.map((policy) =>
          policy.id === targetPolicy.id ? candidate : policy,
        );
  const relevantScopes = targetScopes(candidate).filter((scope) =>
    scope.eventKind !== 'pr_attention'
      ? true
      : candidate.prSignals === undefined
        ? true
        : scope.signals.some((signal) => candidate.prSignals!.includes(signal)),
  );
  return relevantScopes.every((scope) => {
    const access = scopeAccess(settings, candidatePolicies, workspaceId, scope);
    if (kind === 'tighten_policy') {
      const before = scopeAccess(
        settings,
        settings.policies,
        workspaceId,
        scope,
      );
      const usable = (item: EffectiveAccess) =>
        accessHasUsableAction(item, scope, settings);
      return !usable(before) || usable(access);
    }
    const requiredModeRank = access.uncovered
      ? Math.min(modeRank(candidate.mode), modeRank('assist'))
      : modeRank(candidate.mode);
    return (
      !access.conflicted &&
      access.mode >= requiredModeRank &&
      requiredActions.every((action) => access.actions.has(action)) &&
      requiredPlaybooks.every((playbook) => access.playbooks.has(playbook)) &&
      (!candidate.enabled ||
        (candidate.allowedActions.length > 0 &&
          candidate.allowedActions.some((action) =>
            access.actions.has(action),
          )))
    );
  });
}

export function hasEffectiveAccessEscalation(
  kind: 'tighten_policy' | 'update_policy',
  currentSettings: InboxAgentSettings,
  workspaceId: string,
  targetPolicy: InboxAgentPolicy,
  draftPolicy: InboxAgentPolicy,
): boolean {
  if (!targetPolicy.enabled) return false;
  const others = currentSettings.policies.filter(
    (policy) => policy.id !== targetPolicy.id,
  );
  return targetScopes(targetPolicy).some((scope) => {
    if (!matchesScope(targetPolicy, workspaceId, scope)) return false;
    const before = scopeAccess(
      currentSettings,
      [targetPolicy, ...others],
      workspaceId,
      scope,
    );
    const draftMatches = matchesScope(draftPolicy, workspaceId, scope);
    const after = scopeAccess(
      currentSettings,
      draftMatches ? [draftPolicy, ...others] : others,
      workspaceId,
      scope,
    );
    return kind === 'tighten_policy' || !draftMatches
      ? broadensAccess(before, after)
      : resolvesConflict(before, after);
  });
}
