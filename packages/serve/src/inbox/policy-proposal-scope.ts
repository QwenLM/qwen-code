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
import type { InboxEpisode } from './episode-store.js';
import {
  INBOX_REPLAY_READONLY_PLAYBOOK_ID,
  isReadonlyDiagnosisEpisode,
  isReplayActionableEpisode,
} from './policy-replay.js';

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
  if (playbook === 'retry_transient_error')
    return (
      scope.eventKind === 'turn_errored' ||
      scope.eventKind === 'sub_session_failed'
    );
  if (playbook === 'summarize_sub_session')
    return scope.eventKind === 'sub_session_completed';
  if (scope.eventKind !== 'pr_attention') return false;
  switch (playbook) {
    case 'investigate_pr_ci':
      return scope.signals.length === 1 && scope.signals[0] === 'failingCi';
    case 'address_pr_review':
      return (
        scope.signals.length === 1 &&
        (scope.signals[0] === 'changesRequested' ||
          scope.signals[0] === 'unresolvedThreads')
      );
    case 'resolve_pr_conflict':
      return scope.signals.length === 1 && scope.signals[0] === 'conflict';
    case 'maintain_pr':
    case INBOX_REPLAY_READONLY_PLAYBOOK_ID:
      return (
        scope.signals.length > 0 &&
        scope.signals.every((signal) => ACTIONABLE_SIGNALS.has(signal))
      );
    default:
      return false;
  }
}
function actionablePrSignal(scope: PolicyScope): boolean {
  return (
    scope.eventKind === 'pr_attention' &&
    !scope.signals.includes('behind') &&
    scope.signals.some((signal) => ACTIONABLE_SIGNALS.has(signal))
  );
}

function scopeActionApplicable(
  action: string,
  access: EffectiveAccess,
  scope: PolicyScope,
  settings: InboxAgentSettings,
): boolean {
  const session = settings.session;
  switch (action) {
    case 'defer':
    case 'escalate_human':
      return true;
    case 'dismiss_event':
      return (
        scope.eventKind === 'turn_completed' ||
        scope.eventKind === 'sub_session_completed'
      );
    case 'archive_session':
      return (
        session?.archive === 'on_completion' &&
        (scope.eventKind === 'pr_merged_cleanup' ||
          scope.eventKind === 'turn_completed' ||
          scope.eventKind === 'sub_session_completed')
      );
    case 'create_session':
      return (
        actionablePrSignal(scope) &&
        settings.executionModelServiceId === undefined &&
        session?.allowCreate === true &&
        session.useWorktree === false &&
        (session.strategy ?? 'prefer_existing') !== 'existing_only'
      );
    case 'dispatch_playbook':
      return (
        (scope.eventKind !== 'pr_attention' || actionablePrSignal(scope)) &&
        [...access.playbooks].some((playbook) =>
          playbookAppliesToScope(playbook, scope),
        )
      );
    default:
      return false;
  }
}

function scopeActionStaticallyApplicable(
  action: string,
  access: EffectiveAccess,
  scope: PolicyScope,
  settings?: InboxAgentSettings,
): boolean {
  switch (action) {
    case 'defer':
    case 'escalate_human':
      return true;
    case 'dismiss_event':
      return (
        scope.eventKind === 'turn_completed' ||
        scope.eventKind === 'sub_session_completed'
      );
    case 'archive_session':
      return (
        scope.eventKind === 'pr_merged_cleanup' ||
        scope.eventKind === 'turn_completed' ||
        scope.eventKind === 'sub_session_completed'
      );
    case 'create_session':
      return (
        actionablePrSignal(scope) &&
        (!settings ||
          (settings.executionModelServiceId === undefined &&
            (settings.session.strategy ?? 'prefer_existing') !==
              'existing_only'))
      );
    case 'dispatch_playbook':
      return (
        (scope.eventKind !== 'pr_attention' || actionablePrSignal(scope)) &&
        [...access.playbooks].some((playbook) =>
          playbookAppliesToScope(playbook, scope),
        )
      );
    default:
      return false;
  }
}

function accessHasUsableAction(
  access: EffectiveAccess,
  scope: PolicyScope,
  settings: InboxAgentSettings,
): boolean {
  if (access.conflicted || access.mode <= modeRank('off')) return false;
  return [...access.actions].some((action) =>
    scopeActionApplicable(action, access, scope, settings),
  );
}

function episodeScope(episode: InboxEpisode): PolicyScope {
  return {
    eventKind: episode.eventKind,
    signals: episode.eventKind === 'pr_attention' ? episode.prSignals : [],
  };
}

function episodePlaybookApplicable(
  playbook: string,
  episode: InboxEpisode,
  scope: PolicyScope,
): boolean {
  if (playbook === INBOX_REPLAY_READONLY_PLAYBOOK_ID)
    return isReadonlyDiagnosisEpisode(episode);
  return (
    episode.proposedAction !== 'resume_session' &&
    (episode.eventKind !== 'pr_attention' ||
      episode.sessionOwnership === 'agent_private' ||
      (episode.sessionOwnership === 'developer' &&
        episode.proposedAction === 'dispatch_playbook')) &&
    playbookAppliesToScope(playbook, scope)
  );
}

function episodeActionApplicable(
  action: string,
  access: EffectiveAccess,
  episode: InboxEpisode,
  settings: InboxAgentSettings,
): boolean {
  const session = settings.session;
  const scope = episodeScope(episode);
  const actionablePr = actionablePrSignal(scope);
  switch (action) {
    case 'defer':
    case 'escalate_human':
      return true;
    case 'dismiss_event':
      return (
        episode.eventKind === 'turn_completed' ||
        episode.eventKind === 'sub_session_completed'
      );
    case 'complete_case':
      return episode.outcome === 'completed';
    case 'archive_session':
      return (
        session?.archive === 'on_completion' &&
        episode.sessionOwnership === 'agent_private' &&
        (episode.eventKind === 'pr_merged_cleanup' ||
          episode.eventKind === 'turn_completed' ||
          episode.eventKind === 'sub_session_completed') &&
        (episode.eventKind === 'pr_merged_cleanup' ||
          episode.outcome === 'completed')
      );
    case 'resume_session':
      return (
        episode.proposedAction === 'resume_session' &&
        (episode.sessionOwnership === 'developer' ||
          episode.sessionOwnership === 'agent_private') &&
        (episode.selectedTargetKind === undefined ||
          episode.selectedTargetKind === 'existing_developer' ||
          episode.selectedTargetKind === 'agent_private') &&
        (episode.eventKind !== 'pr_attention' || actionablePr)
      );
    case 'create_session':
      return (
        actionablePr &&
        settings.executionModelServiceId === undefined &&
        session?.allowCreate === true &&
        session.useWorktree === false &&
        (session.strategy ?? 'prefer_existing') !== 'existing_only' &&
        (episode.sessionOwnership === 'none' ||
          ((session.strategy ?? 'prefer_existing') === 'new_per_case' &&
            episode.sessionOwnership === 'developer'))
      );
    case 'dispatch_playbook':
      return [...access.playbooks].some((playbook) =>
        episodePlaybookApplicable(playbook, episode, scope),
      );
    default:
      return false;
  }
}

function preferredEpisodeAction(
  episode: InboxEpisode,
): InboxAgentAction | undefined {
  if (episode.humanAction === 'accept') return episode.proposedAction;
  if (episode.humanAction === 'manual_archive') return 'archive_session';
  if (episode.humanAction === 'defer') return 'defer';
  if (
    episode.humanAction === 'redirect' &&
    episode.selectedTargetKind === 'new_session'
  )
    return 'create_session';
  return undefined;
}

function episodeHasUsableAction(
  policies: readonly InboxAgentPolicy[],
  settings: InboxAgentSettings,
  workspaceId: string,
  episode: InboxEpisode,
): boolean {
  if (
    episode.workspaceId !== workspaceId ||
    !isReplayActionableEpisode(episode)
  )
    return false;
  const scope = episodeScope(episode);
  const access = scopeAccess(settings, policies, workspaceId, scope);
  if (access.conflicted || access.mode <= modeRank('off')) return false;
  return [...access.actions].some((action) =>
    episodeActionApplicable(action, access, episode, settings),
  );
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
  episodes?: readonly InboxEpisode[],
  evidenceEpisodeIds?: readonly string[],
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
  let anyApplicable = false;
  const staticSettings = episodes !== undefined ? settings : undefined;
  const staticallyApplicableActions = new Set<InboxAgentAction>();
  const staticallyApplicablePlaybooks = new Set<InboxAgentPlaybook>();
  const scopesOk = relevantScopes.every((scope) => {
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
    const before = scopeAccess(settings, settings.policies, workspaceId, scope);
    if (
      accessHasUsableAction(before, scope, settings) &&
      !accessHasUsableAction(access, scope, settings)
    )
      return false;
    const requiredModeRank = access.uncovered
      ? Math.min(modeRank(candidate.mode), modeRank('assist'))
      : modeRank(candidate.mode);
    if (
      access.conflicted ||
      access.mode < requiredModeRank ||
      !requiredActions.every((action) => access.actions.has(action)) ||
      !requiredPlaybooks.every((playbook) => access.playbooks.has(playbook))
    )
      return false;
    if (!candidate.enabled) return true;
    if (
      candidate.allowedActions.length === 0 ||
      !candidate.allowedActions.some((action) => access.actions.has(action))
    )
      return false;
    if (
      candidate.allowedActions.some(
        (action) =>
          access.actions.has(action) &&
          scopeActionStaticallyApplicable(
            action,
            access,
            scope,
            staticSettings,
          ),
      )
    )
      anyApplicable = true;
    for (const action of requiredActions) {
      if (
        access.actions.has(action) &&
        scopeActionStaticallyApplicable(action, access, scope, staticSettings)
      )
        staticallyApplicableActions.add(action);
    }
    if (
      requiredPlaybooks.length > 0 &&
      access.actions.has('dispatch_playbook')
    ) {
      for (const playbook of requiredPlaybooks) {
        if (
          access.playbooks.has(playbook) &&
          playbookAppliesToScope(playbook, scope) &&
          scopeActionStaticallyApplicable(
            'dispatch_playbook',
            access,
            scope,
            staticSettings,
          )
        )
          staticallyApplicablePlaybooks.add(playbook);
      }
    }
    return true;
  });
  if (!scopesOk) return false;
  if (kind !== 'tighten_policy' && candidate.enabled) {
    if (!anyApplicable) return false;
    if (
      !requiredActions.every((action) =>
        staticallyApplicableActions.has(action),
      )
    )
      return false;
    if (
      !requiredPlaybooks.every((playbook) =>
        staticallyApplicablePlaybooks.has(playbook),
      )
    )
      return false;
  }
  const addedSignals =
    kind === 'update_policy' &&
    targetPolicy &&
    candidate.eventKinds.includes('pr_attention')
      ? (candidate.prSignals ?? INBOX_AGENT_PR_SIGNALS).filter(
          (signal) =>
            !matchesScope(targetPolicy, workspaceId, {
              eventKind: 'pr_attention',
              signals: [signal],
            }),
        )
      : [];
  const modeUpgrade =
    kind === 'update_policy' &&
    targetPolicy !== undefined &&
    modeRank(candidate.mode) > modeRank(targetPolicy.mode);
  const enablingDisabledTarget =
    kind === 'update_policy' &&
    targetPolicy !== undefined &&
    !targetPolicy.enabled &&
    candidate.enabled;
  if (!episodes) return true;
  if (episodes.length === 0) {
    if (addedSignals.length > 0 || modeUpgrade || enablingDisabledTarget)
      return false;
    return true;
  }
  if (kind === 'tighten_policy') {
    return episodes.every((episode) => {
      if (episode.workspaceId !== workspaceId) return true;
      if (!matchesScope(candidate, workspaceId, episodeScope(episode)))
        return true;
      return (
        !episodeHasUsableAction(
          settings.policies,
          settings,
          workspaceId,
          episode,
        ) ||
        episodeHasUsableAction(
          candidatePolicies,
          settings,
          workspaceId,
          episode,
        )
      );
    });
  }
  if (!candidate.enabled) return true;
  const evidence = new Set(evidenceEpisodeIds);
  let needsEvidence = modeUpgrade || enablingDisabledTarget;
  let hasUsableEvidence = false;
  let anyEpisodeUsable = false;
  const requiredUsableActions = new Set<InboxAgentAction>();
  const requiredUsablePlaybooks = new Set<InboxAgentPlaybook>();
  const usableAddedSignals = new Set<InboxAgentPrSignal>();
  for (const episode of episodes) {
    if (episode.workspaceId !== workspaceId) continue;
    const vote = evidence.has(episode.id)
      ? preferredEpisodeAction(episode)
      : undefined;
    // A different ownership group may allow the action without having voted for it.
    if (vote && candidate.allowedActions.includes(vote)) needsEvidence = true;
    if (!isReplayActionableEpisode(episode)) continue;
    const scope = episodeScope(episode);
    if (!matchesScope(candidate, workspaceId, scope)) continue;
    const before = episodeHasUsableAction(
      settings.policies,
      settings,
      workspaceId,
      episode,
    );
    const after = episodeHasUsableAction(
      candidatePolicies,
      settings,
      workspaceId,
      episode,
    );
    if (before && !after) return false;
    if (after) {
      anyEpisodeUsable = true;
      if (episode.eventKind === 'pr_attention') {
        const newlyMatched =
          targetPolicy !== undefined &&
          !matchesScope(targetPolicy, workspaceId, scope);
        if (newlyMatched)
          for (const signal of addedSignals)
            if (episode.prSignals.includes(signal))
              usableAddedSignals.add(signal);
      }
    }
    const accessAfter = scopeAccess(
      settings,
      candidatePolicies,
      workspaceId,
      scope,
    );
    if (!accessAfter.conflicted && accessAfter.mode > modeRank('off')) {
      if (
        vote &&
        accessAfter.actions.has(vote) &&
        episodeActionApplicable(vote, accessAfter, episode, settings)
      )
        hasUsableEvidence = true;
      for (const action of requiredActions) {
        if (
          accessAfter.actions.has(action) &&
          episodeActionApplicable(action, accessAfter, episode, settings)
        )
          requiredUsableActions.add(action);
      }
      if (accessAfter.actions.has('dispatch_playbook')) {
        for (const playbook of requiredPlaybooks) {
          if (
            accessAfter.playbooks.has(playbook) &&
            episodePlaybookApplicable(playbook, episode, scope)
          )
            requiredUsablePlaybooks.add(playbook);
        }
      }
    }
  }
  if (!requiredActions.every((action) => requiredUsableActions.has(action)))
    return false;
  if (
    !requiredPlaybooks.every((playbook) =>
      requiredUsablePlaybooks.has(playbook),
    )
  )
    return false;
  if (addedSignals.some((signal) => !usableAddedSignals.has(signal)))
    return false;
  if (needsEvidence && !hasUsableEvidence) return false;
  return anyEpisodeUsable;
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
