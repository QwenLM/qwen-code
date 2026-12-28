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
  refreshSignals: readonly InboxAgentPrSignal[];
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
  if (mode <= modeRank('off')) {
    return {
      mode: modeRank('off'),
      actions: new Set(),
      playbooks: new Set(),
      conflicted: false,
      uncovered: false,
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
  scope: PolicyScope,
  settings: InboxAgentSettings,
  requireDefaultRuntime = false,
): boolean {
  return (
    before.conflicted &&
    !after.conflicted &&
    after.mode > modeRank('off') &&
    accessHasRuntimeAction(after, scope, settings, requireDefaultRuntime)
  );
}

function broadensAccess(
  before: EffectiveAccess,
  after: EffectiveAccess,
  scope: PolicyScope,
  settings: InboxAgentSettings,
  includeConflictResolution = true,
  requireDefaultRuntime = false,
): boolean {
  return (
    after.mode > before.mode ||
    [...after.actions].some(
      (action) =>
        !before.actions.has(action) &&
        scopeActionRuntimeApplicable(
          action,
          after,
          scope,
          settings,
          requireDefaultRuntime,
        ),
    ) ||
    [...after.playbooks].some(
      (playbook) =>
        !before.playbooks.has(playbook) &&
        (scope.eventKind !== 'pr_attention' || refreshActionable(scope)) &&
        after.actions.has('dispatch_playbook') &&
        playbookAppliesToScope(playbook, scope),
    ) ||
    (includeConflictResolution &&
      resolvesConflict(before, after, scope, settings, requireDefaultRuntime))
  );
}

// Only verified archive reviews can plan actions for pr_ready_to_merge.
const READY_REVIEW_ACTIONS = [
  'archive_session',
  'complete_case',
  'defer',
  'escalate_human',
];

function readyArchiveBroadens(
  before: EffectiveAccess,
  after: EffectiveAccess,
  settings: InboxAgentSettings,
): boolean {
  if (settings.session.archive !== 'on_completion') return false;
  if (after.conflicted || after.mode <= modeRank('off')) return false;
  return READY_REVIEW_ACTIONS.some(
    (action) =>
      after.actions.has(action) &&
      (before.conflicted ||
        after.mode > before.mode ||
        !before.actions.has(action)),
  );
}

const PENDING_PR_SIGNALS = INBOX_AGENT_PR_SIGNALS.filter(
  (signal) => signal !== 'mergeReady' && signal !== 'merged',
);
// Matches pr-evidence observation signals[0], the primary signal checked by case-result actionable.
const PRIMARY_PR_SIGNAL_ORDER: readonly InboxAgentPrSignal[] = [
  'failingCi',
  'conflict',
  'behind',
  'changesRequested',
  'unresolvedThreads',
];

function prScopeVariants(
  signals: readonly InboxAgentPrSignal[],
): PolicyScope[] {
  const variants: Array<readonly InboxAgentPrSignal[]> = [];
  const add = (refresh: readonly InboxAgentPrSignal[]) => {
    if (
      !variants.some(
        (variant) =>
          variant.length === refresh.length &&
          variant.every((signal) => refresh.includes(signal)),
      )
    )
      variants.push([...refresh]);
  };
  add(signals);
  add([]);
  const earliest = PRIMARY_PR_SIGNAL_ORDER.find((signal) =>
    signals.includes(signal),
  );
  if (earliest && earliest !== 'behind') {
    add([earliest]);
    if (signals.includes('behind')) {
      const cleared: readonly InboxAgentPrSignal[] = signals.filter(
        (signal) => signal !== 'behind',
      );
      if (cleared.length) add(cleared);
    }
  }
  return variants.map((refreshSignals) => ({
    eventKind: 'pr_attention' as const,
    signals,
    refreshSignals,
  }));
}

function targetScopes(policy: InboxAgentPolicy): PolicyScope[] {
  const scopes: PolicyScope[] = [];
  for (const eventKind of new Set(policy.eventKinds)) {
    if (eventKind !== 'pr_attention') {
      scopes.push({ eventKind, signals: [], refreshSignals: [] });
      continue;
    }
    for (let mask = 1; mask < 1 << PENDING_PR_SIGNALS.length; mask++) {
      scopes.push(
        ...prScopeVariants(
          PENDING_PR_SIGNALS.filter((_, i) => mask & (1 << i)),
        ),
      );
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
  const scopeSignals =
    scope.eventKind === 'pr_attention' ? scope.prSignals : [];
  const access = scopeAccess(settings, settings.policies, workspaceId, {
    eventKind: scope.eventKind,
    signals: scopeSignals,
    refreshSignals: scopeSignals,
  });
  return (
    !access.conflicted &&
    access.mode >= modeRank(mode) &&
    actions.every((action) => access.actions.has(action)) &&
    playbooks.every((playbook) => access.playbooks.has(playbook))
  );
}

const ALWAYS_HUMAN_EVENT_KINDS = new Set<InboxAgentEventKind>([
  'permission_requested',
  'question_asked',
  'pr_ready_to_merge',
  'daemon_issue',
]);
const ACTIONABLE_SIGNALS = new Set([
  'conflict',
  'failingCi',
  'changesRequested',
  'unresolvedThreads',
]);
function refreshActionable(scope: PolicyScope): boolean {
  return (
    scope.eventKind === 'pr_attention' &&
    !!scope.refreshSignals.length &&
    !scope.refreshSignals.includes('behind') &&
    scope.refreshSignals.some((signal) => ACTIONABLE_SIGNALS.has(signal))
  );
}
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
      return (
        scope.refreshSignals.length === 1 &&
        scope.refreshSignals[0] === 'failingCi'
      );
    case 'address_pr_review':
      return (
        scope.refreshSignals.length === 1 &&
        (scope.refreshSignals[0] === 'changesRequested' ||
          scope.refreshSignals[0] === 'unresolvedThreads')
      );
    case 'resolve_pr_conflict':
      return (
        scope.refreshSignals.length === 1 &&
        scope.refreshSignals[0] === 'conflict'
      );
    case 'maintain_pr':
    case INBOX_REPLAY_READONLY_PLAYBOOK_ID:
      return (
        scope.refreshSignals.length > 0 &&
        scope.refreshSignals.every((signal) => ACTIONABLE_SIGNALS.has(signal))
      );
    default:
      return false;
  }
}

function scopeActionApplicable(
  action: string,
  access: EffectiveAccess,
  scope: PolicyScope,
  settings: InboxAgentSettings,
  requireDefaultRuntime = false,
): boolean {
  if (ALWAYS_HUMAN_EVENT_KINDS.has(scope.eventKind)) return false;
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
    case 'complete_case':
      return scope.refreshSignals.length === 0;
    case 'archive_session':
      return (
        session?.archive === 'on_completion' &&
        scope.refreshSignals.length === 0 &&
        (scope.eventKind === 'pr_merged_cleanup' ||
          scope.eventKind === 'turn_completed' ||
          scope.eventKind === 'sub_session_completed' ||
          scope.eventKind === 'pr_attention')
      );
    case 'create_session': {
      const strategy = session?.strategy ?? 'prefer_existing';
      return (
        refreshActionable(scope) &&
        settings.executionModelServiceId === undefined &&
        session?.allowCreate === true &&
        session.useWorktree === false &&
        (requireDefaultRuntime
          ? strategy === 'new_per_case'
          : strategy !== 'existing_only')
      );
    }
    case 'dispatch_playbook':
      return (
        (scope.eventKind !== 'pr_attention' || refreshActionable(scope)) &&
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
  requireDefaultRuntime = false,
): boolean {
  if (ALWAYS_HUMAN_EVENT_KINDS.has(scope.eventKind)) return false;
  switch (action) {
    case 'defer':
    case 'escalate_human':
      return true;
    case 'dismiss_event':
      return (
        scope.eventKind === 'turn_completed' ||
        scope.eventKind === 'sub_session_completed'
      );
    case 'complete_case':
      return scope.refreshSignals.length === 0;
    case 'archive_session':
      return (
        scope.refreshSignals.length === 0 &&
        (scope.eventKind === 'pr_merged_cleanup' ||
          scope.eventKind === 'turn_completed' ||
          scope.eventKind === 'sub_session_completed' ||
          scope.eventKind === 'pr_attention')
      );
    case 'create_session':
      return (
        refreshActionable(scope) &&
        (!settings ||
          (settings.executionModelServiceId === undefined &&
            (requireDefaultRuntime
              ? settings.session.strategy === 'new_per_case'
              : (settings.session.strategy ?? 'prefer_existing') !==
                'existing_only')))
      );
    case 'dispatch_playbook':
      return (
        (scope.eventKind !== 'pr_attention' || refreshActionable(scope)) &&
        [...access.playbooks].some((playbook) =>
          playbookAppliesToScope(playbook, scope),
        )
      );
    default:
      return false;
  }
}

function scopeActionRuntimeApplicable(
  action: string,
  access: EffectiveAccess,
  scope: PolicyScope,
  settings: InboxAgentSettings,
  requireDefaultRuntime = false,
): boolean {
  if (
    scopeActionApplicable(
      action,
      access,
      scope,
      settings,
      requireDefaultRuntime,
    )
  )
    return true;
  if (ALWAYS_HUMAN_EVENT_KINDS.has(scope.eventKind)) return false;
  return action === 'resume_session' && refreshActionable(scope);
}

function accessHasRuntimeAction(
  access: EffectiveAccess,
  scope: PolicyScope,
  settings: InboxAgentSettings,
  requireDefaultRuntime = false,
): boolean {
  if (access.conflicted || access.mode <= modeRank('off')) return false;
  return [...access.actions].some((action) =>
    scopeActionRuntimeApplicable(
      action,
      access,
      scope,
      settings,
      requireDefaultRuntime,
    ),
  );
}

function episodeScope(episode: InboxEpisode): PolicyScope {
  const signals = episode.eventKind === 'pr_attention' ? episode.prSignals : [];
  return {
    eventKind: episode.eventKind,
    signals,
    refreshSignals: signals,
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
  const actionablePr = refreshActionable(scope);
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
          episode.eventKind === 'sub_session_completed' ||
          episode.eventKind === 'pr_attention') &&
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

type SessionContext =
  | 'general'
  | 'archive'
  | 'passive'
  | 'create'
  | 'reuse'
  | 'readonly'
  | 'resume';

function accessContexts(
  item: EffectiveAccess,
  scope: PolicyScope,
  settings: InboxAgentSettings,
  requireDefaultRuntime: boolean,
): Set<SessionContext> {
  const contexts = new Set<SessionContext>();
  if (item.conflicted || item.mode <= modeRank('off')) return contexts;
  if (scope.eventKind === 'pr_ready_to_merge') {
    if (settings.session.archive !== 'on_completion') return contexts;
    for (const action of READY_REVIEW_ACTIONS) {
      if (!item.actions.has(action)) continue;
      if (action !== 'archive_session') contexts.add('general');
      contexts.add('archive');
    }
    return contexts;
  }
  if (!refreshActionable(scope)) {
    for (const action of item.actions) {
      if (
        !scopeActionApplicable(
          action,
          item,
          scope,
          settings,
          requireDefaultRuntime,
        )
      )
        continue;
      if (scope.eventKind !== 'pr_attention') {
        contexts.add('general');
        break;
      }
      // The same PR scope can refresh to pending checks or lose its primary signal.
      if (action === 'defer' || action === 'escalate_human')
        contexts.add('passive');
      if (!scope.refreshSignals.length) {
        if (action !== 'archive_session') contexts.add('general');
        if (settings.session.archive === 'on_completion')
          contexts.add('archive');
      }
    }
    return contexts;
  }
  for (const action of item.actions) {
    if (action === 'resume_session') {
      if (!ALWAYS_HUMAN_EVENT_KINDS.has(scope.eventKind))
        contexts.add('resume');
      continue;
    }
    if (
      !scopeActionApplicable(
        action,
        item,
        scope,
        settings,
        requireDefaultRuntime,
      )
    )
      continue;
    switch (action) {
      case 'defer':
      case 'escalate_human':
        contexts.add('create');
        contexts.add('reuse');
        contexts.add('readonly');
        contexts.add('resume');
        break;
      case 'create_session':
        contexts.add('create');
        break;
      case 'dispatch_playbook':
        contexts.add('reuse');
        // Restricted private sessions cannot substitute a maintenance playbook.
        if (item.playbooks.has(INBOX_REPLAY_READONLY_PLAYBOOK_ID))
          contexts.add('readonly');
        break;
      default:
        break;
    }
  }
  return contexts;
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
  options?: {
    requireMatchedEpisode?: boolean;
    requireDefaultRuntime?: boolean;
    evidenceEpisodeIds?: readonly string[];
  },
): boolean {
  const targetExists =
    targetPolicy !== undefined &&
    settings.policies.some((policy) => policy.id === targetPolicy.id);
  if (kind !== 'create_policy' && !targetExists) return false;
  if (!candidate.enabled || candidate.mode === 'off') return true;
  if (
    candidate.eventKinds.includes('pr_attention') &&
    candidate.prSignals !== undefined &&
    !candidate.prSignals.some(
      (signal) => signal !== 'mergeReady' && signal !== 'merged',
    )
  ) {
    return false;
  }
  const effectiveTarget =
    kind !== 'create_policy' && targetExists ? targetPolicy : undefined;
  const requiredActions =
    required?.actions ??
    (kind === 'create_policy' || !effectiveTarget
      ? candidate.allowedActions
      : candidate.allowedActions.filter(
          (action) => !effectiveTarget.allowedActions.includes(action),
        ));
  const requiredPlaybooks =
    required?.playbooks ??
    (candidate.allowedActions.includes('dispatch_playbook')
      ? kind === 'create_policy' || !effectiveTarget
        ? candidate.allowedPlaybooks
        : candidate.allowedPlaybooks.filter(
            (playbook) => !effectiveTarget.allowedPlaybooks.includes(playbook),
          )
      : []);
  const candidatePolicies =
    kind === 'create_policy' || !effectiveTarget
      ? [...settings.policies, candidate]
      : settings.policies.map((policy) =>
          policy.id === effectiveTarget.id ? candidate : policy,
        );
  const relevantScopes = targetScopes(candidate).filter((scope) =>
    scope.eventKind !== 'pr_attention'
      ? true
      : candidate.prSignals === undefined
        ? true
        : scope.signals.some((signal) => candidate.prSignals!.includes(signal)),
  );
  const staticSettings = episodes !== undefined ? settings : undefined;
  const requireDefaultRuntime = options?.requireDefaultRuntime === true;
  const requireRuntimeApplicability =
    kind === 'tighten_policy' || options?.requireMatchedEpisode === false;
  const actionUsable = (
    action: string,
    access: EffectiveAccess,
    scope: PolicyScope,
  ) =>
    requireRuntimeApplicability
      ? scopeActionApplicable(
          action,
          access,
          scope,
          settings,
          requireDefaultRuntime,
        )
      : scopeActionStaticallyApplicable(
          action,
          access,
          scope,
          staticSettings,
          requireDefaultRuntime,
        );
  const staticallyApplicableActions = new Set<InboxAgentAction>();
  const staticallyApplicablePlaybooks = new Set<InboxAgentPlaybook>();
  const applicableEventKinds = new Set<InboxAgentEventKind>();
  let anyApplicable = false;
  let anyAfterUsable = false;
  let beforeTargetUsable = false;
  if (kind === 'tighten_policy') {
    const target = effectiveTarget ?? candidate;
    for (const scope of targetScopes(target)) {
      if (!matchesScope(target, workspaceId, scope)) continue;
      const before = scopeAccess(
        settings,
        settings.policies,
        workspaceId,
        scope,
      );
      if (
        accessContexts(before, scope, settings, requireDefaultRuntime).size > 0
      ) {
        beforeTargetUsable = true;
        break;
      }
    }
  }
  const scopesOk = relevantScopes.every((scope) => {
    const before = scopeAccess(settings, settings.policies, workspaceId, scope);
    const access = scopeAccess(settings, candidatePolicies, workspaceId, scope);
    const beforeContexts = accessContexts(
      before,
      scope,
      settings,
      requireDefaultRuntime,
    );
    const afterContexts = accessContexts(
      access,
      scope,
      settings,
      requireDefaultRuntime,
    );
    const beforeUsable = beforeContexts.size > 0;
    const preserves = [...beforeContexts].every((context) =>
      afterContexts.has(context),
    );
    if (kind === 'tighten_policy') {
      if (afterContexts.size > 0) anyAfterUsable = true;
      return !beforeUsable || preserves;
    }
    if (!preserves) return false;
    const requiredModeRank = access.uncovered
      ? Math.min(modeRank(candidate.mode), modeRank('assist'))
      : modeRank(candidate.mode);
    if (
      access.conflicted ||
      access.mode < requiredModeRank ||
      !requiredActions.every((action) => access.actions.has(action)) ||
      !requiredPlaybooks.every((playbook) => access.playbooks.has(playbook)) ||
      candidate.allowedActions.length === 0 ||
      !candidate.allowedActions.some((action) => access.actions.has(action))
    )
      return false;
    if (
      candidate.allowedActions.some(
        (action) =>
          access.actions.has(action) && actionUsable(action, access, scope),
      )
    ) {
      anyApplicable = true;
      applicableEventKinds.add(scope.eventKind);
    }
    for (const action of requiredActions) {
      if (
        access.actions.has(action) &&
        scopeActionStaticallyApplicable(
          action,
          access,
          scope,
          staticSettings,
          requireDefaultRuntime,
        )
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
            requireDefaultRuntime,
          )
        )
          staticallyApplicablePlaybooks.add(playbook);
      }
    }
    return true;
  });
  if (!scopesOk) return false;
  if (candidate.enabled) {
    if (kind === 'tighten_policy') {
      if (!anyAfterUsable && beforeTargetUsable) return false;
    } else {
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
      if (
        candidate.eventKinds.some(
          (eventKind) => !applicableEventKinds.has(eventKind),
        )
      )
        return false;
    }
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
              refreshSignals: [signal],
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
  const evidence = new Set(options?.evidenceEpisodeIds ?? []);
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
  if (options?.requireMatchedEpisode === false) return true;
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
  requireDefaultRuntime = false,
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
    if (ALWAYS_HUMAN_EVENT_KINDS.has(scope.eventKind)) {
      return (
        scope.eventKind === 'pr_ready_to_merge' &&
        readyArchiveBroadens(before, after, currentSettings)
      );
    }
    return kind === 'tighten_policy'
      ? broadensAccess(
          before,
          after,
          scope,
          currentSettings,
          !draftMatches,
          requireDefaultRuntime,
        )
      : !draftMatches
        ? broadensAccess(
            before,
            after,
            scope,
            currentSettings,
            true,
            requireDefaultRuntime,
          )
        : resolvesConflict(
            before,
            after,
            scope,
            currentSettings,
            requireDefaultRuntime,
          );
  });
}

export function hasDisableEscalation(
  currentSettings: InboxAgentSettings,
  workspaceId: string,
  policy: InboxAgentPolicy,
  requireDefaultRuntime = false,
): boolean {
  if (!policy.enabled) return false;
  const candidate = currentSettings.policies.map((item) =>
    item.id === policy.id ? { ...item, enabled: false } : item,
  );
  return targetScopes(policy).some((scope) => {
    if (!matchesScope(policy, workspaceId, scope)) return false;
    const before = scopeAccess(
      currentSettings,
      currentSettings.policies,
      workspaceId,
      scope,
    );
    const after = scopeAccess(currentSettings, candidate, workspaceId, scope);
    if (ALWAYS_HUMAN_EVENT_KINDS.has(scope.eventKind)) {
      return (
        scope.eventKind === 'pr_ready_to_merge' &&
        readyArchiveBroadens(before, after, currentSettings)
      );
    }
    return broadensAccess(
      before,
      after,
      scope,
      currentSettings,
      true,
      requireDefaultRuntime,
    );
  });
}
