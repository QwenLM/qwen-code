/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { isDeepStrictEqual } from 'node:util';
import {
  INBOX_AGENT_EVENT_KINDS,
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
  signals: readonly InboxAgentPrSignal[];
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
  if (mode <= modeRank('off')) {
    return {
      mode: modeRank('off'),
      actions: new Set(),
      playbooks: new Set(),
      conflicted: false,
    };
  }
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
  const actions = intersect((policy) => policy.allowedActions);
  const playbooks = policies.every((policy) =>
    policy.allowedActions.includes('dispatch_playbook'),
  )
    ? intersect((policy) => policy.allowedPlaybooks)
    : new Set<string>();
  if (playbooks.size === 0) actions.delete('dispatch_playbook');
  return {
    mode,
    actions,
    playbooks,
    conflicted: instructions.size > 1,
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
  if (!matched.length) return effectiveAccess(settings, [], false);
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
  return effectiveAccess(settings, matched, uncovered);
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

export function replaySummaryImpactsDiffer(
  before: unknown,
  after: unknown,
): boolean {
  const strip = (value: unknown) => {
    const {
      id: _id,
      computedAt: _computedAt,
      ...rest
    } = value as {
      id?: string;
      computedAt?: number;
    };
    return rest;
  };
  return !isDeepStrictEqual(strip(before), strip(after));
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

interface FactContext {
  eventKind: InboxAgentEventKind;
  signals: readonly InboxAgentPrSignal[];
}

function coversFact(
  policy: InboxAgentPolicy,
  workspaceId: string,
  fact: FactContext,
): boolean {
  if (
    !policy.enabled ||
    !policy.workspaceIds.includes(workspaceId) ||
    !policy.eventKinds.includes(fact.eventKind)
  )
    return false;
  if (fact.eventKind !== 'pr_attention') return true;
  if (policy.prSignals === undefined) return true;
  return (
    fact.signals.length > 0 &&
    fact.signals.some((signal) => policy.prSignals!.includes(signal))
  );
}

function effectiveAccessAcrossFacts(
  settings: InboxAgentSettings,
  workspaceId: string,
  policies: readonly InboxAgentPolicy[],
  facts: readonly FactContext[],
): EffectiveAccess {
  const empty = (): EffectiveAccess => ({
    mode: modeRank('off'),
    actions: new Set(),
    playbooks: new Set(),
    conflicted: false,
  });
  if (!settings.workspaceIds.includes(workspaceId)) return empty();
  const matched = new Map<string, InboxAgentPolicy>();
  let capAssist = false;
  for (const fact of facts) {
    const matching = policies.filter((policy) =>
      coversFact(policy, workspaceId, fact),
    );
    if (matching.length === 0) {
      capAssist = true;
      continue;
    }
    for (const policy of matching) matched.set(policy.id, policy);
    if (fact.eventKind !== 'pr_attention') continue;
    if (fact.signals.length === 0) {
      capAssist = true;
      continue;
    }
    const covered = new Set<InboxAgentPrSignal>();
    for (const policy of matching) {
      for (const signal of fact.signals) {
        if (policy.prSignals === undefined || policy.prSignals.includes(signal))
          covered.add(signal);
      }
    }
    if (fact.signals.some((signal) => !covered.has(signal))) capAssist = true;
  }
  if (matched.size === 0) return empty();
  const inScope = [...matched.values()];
  const instructions = new Set(
    [settings.instructions, ...inScope.map((policy) => policy.instructions)]
      .map((value) => value.trim())
      .filter(Boolean),
  );
  const intersect = (pick: (policy: InboxAgentPolicy) => readonly string[]) => {
    const shared = new Set(pick(inScope[0]!));
    for (const policy of inScope.slice(1)) {
      const allowed = new Set(pick(policy));
      for (const item of shared) {
        if (!allowed.has(item)) shared.delete(item);
      }
    }
    return shared;
  };
  const mode = Math.min(
    modeRank(settings.mode),
    ...inScope.map((policy) => modeRank(policy.mode)),
    capAssist ? modeRank('assist') : Number.POSITIVE_INFINITY,
  );
  if (mode <= modeRank('off')) return empty();
  const actions = intersect((policy) => policy.allowedActions);
  const playbookIntersection = inScope.every((policy) =>
    policy.allowedActions.includes('dispatch_playbook'),
  )
    ? intersect((policy) => policy.allowedPlaybooks)
    : new Set<string>();
  const playbooks = new Set(playbookIntersection);
  if (playbooks.size === 0) actions.delete('dispatch_playbook');
  return {
    mode,
    actions,
    playbooks,
    conflicted: instructions.size > 1,
  };
}

export function hasDisableEscalation(
  currentSettings: InboxAgentSettings,
  workspaceId: string,
  policy: InboxAgentPolicy,
): boolean {
  if (!policy.enabled) return false;
  const candidate = currentSettings.policies.map((item) =>
    item.id === policy.id ? { ...item, enabled: false } : item,
  );
  const eventKinds = new Set<InboxAgentEventKind>([
    ...INBOX_AGENT_EVENT_KINDS,
    ...policy.eventKinds,
    ...currentSettings.policies.flatMap((item) => item.eventKinds),
  ]);
  const signalSubsets: InboxAgentPrSignal[][] = [[]];
  for (let mask = 1; mask < 1 << INBOX_AGENT_PR_SIGNALS.length; mask++) {
    signalSubsets.push(
      INBOX_AGENT_PR_SIGNALS.filter((_, index) => mask & (1 << index)),
    );
  }
  const contexts: FactContext[][] = [];
  for (const kind of new Set(policy.eventKinds)) {
    const targetFacts: FactContext[] =
      kind === 'pr_attention'
        ? signalSubsets.map((signals) => ({ eventKind: kind, signals }))
        : [{ eventKind: kind, signals: [] }];
    for (const target of targetFacts) {
      contexts.push([target]);
      for (const other of eventKinds) {
        if (other === kind) continue;
        if (!kind.startsWith('pr_') || !other.startsWith('pr_')) continue;
        if (other === 'pr_attention') {
          for (const signals of signalSubsets)
            contexts.push([target, { eventKind: other, signals }]);
        } else {
          contexts.push([target, { eventKind: other, signals: [] }]);
        }
      }
    }
  }
  return contexts.some((facts) =>
    broadensAccess(
      effectiveAccessAcrossFacts(
        currentSettings,
        workspaceId,
        currentSettings.policies,
        facts,
      ),
      effectiveAccessAcrossFacts(
        currentSettings,
        workspaceId,
        candidate,
        facts,
      ),
    ),
  );
}
