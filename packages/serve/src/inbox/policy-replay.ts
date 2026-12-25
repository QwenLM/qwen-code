/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import {
  INBOX_AGENT_EVENT_KINDS,
  INBOX_AGENT_PR_SIGNALS,
  type InboxAgentSettings,
} from '@qwen-code/settings/config/serve-inbox-agent-schema.js';
import type { InboxPrSignal } from './cluster.js';
import type { InboxEvent } from './events.js';
import {
  matchInboxPolicies,
  type InboxFact,
  type InboxPolicySettings,
} from './policy.js';

export const INBOX_REPLAY_READONLY_PLAYBOOK_ID = 'diagnose_pr_readonly';

export type InboxReplayMode = InboxPolicySettings['mode'];

export type InboxReplaySessionOwnership =
  | 'developer'
  | 'agent_private'
  | 'none'
  | 'ambiguous';

export type InboxReplayHumanAction =
  | 'accept'
  | 'reject'
  | 'redirect'
  | 'defer'
  | 'cancel'
  | 'undo'
  | 'manual_archive'
  | 'none';

export type InboxReplayTargetKind =
  | 'existing_developer'
  | 'agent_private'
  | 'new_session'
  | 'other';

export type InboxReplayOutcome =
  | 'completed'
  | 'readonly_diagnosis_ready'
  | 'reverted'
  | 'escalated'
  | 'cancelled'
  | 'expired';

export type InboxReplayVerdict =
  | 'agree'
  | 'disagree'
  | 'false_positive'
  | 'conflict'
  | 'unmatched';

export interface InboxReplayEpisode {
  readonly id: string;
  readonly workspaceId: string;
  readonly eventKind: string;
  readonly prSignals: readonly string[];
  readonly sessionOwnership: InboxReplaySessionOwnership;
  readonly hadActiveWatch: boolean;
  readonly proposedAction?: string;
  readonly proposedPlaybook?: string;
  readonly proposedMode?: InboxReplayMode;
  readonly policyIds?: readonly string[];
  readonly humanAction: InboxReplayHumanAction;
  readonly selectedTargetKind?: InboxReplayTargetKind;
  readonly outcome?: InboxReplayOutcome;
  readonly caseId?: string;
  readonly decisionId?: string;
  readonly recordedAt: number;
}

export type InboxReplaySessionSettings = Readonly<
  Partial<
    Pick<
      InboxAgentSettings['session'],
      'strategy' | 'allowCreate' | 'useWorktree' | 'archive'
    >
  >
>;

export interface InboxReplaySettings extends InboxPolicySettings {
  readonly session?: InboxReplaySessionSettings;
  readonly executionModelServiceId?: string;
}

export interface InboxReplayModeShiftCounts {
  readonly toOff: number;
  readonly toObserve: number;
  readonly toAssist: number;
  readonly toAutomatic: number;
  readonly unchanged: number;
}

export interface InboxReplaySample {
  readonly episodeId: string;
  readonly eventKind: string;
  readonly prSignals: readonly string[];
  readonly baselineMode: InboxReplayMode;
  readonly candidateMode: InboxReplayMode;
  readonly baselineAllowed: boolean;
  readonly candidateAllowed: boolean;
  readonly humanAction: InboxReplayHumanAction;
  readonly verdict: InboxReplayVerdict;
}

export interface InboxReplayReport {
  readonly id: string;
  readonly corpusDigest: string;
  readonly workspaceIds: readonly string[];
  readonly sampleCount: number;
  readonly matchedCount: number;
  readonly eligibleCount: number;
  readonly agreementRate: number;
  readonly exactActionMatchCount: number;
  readonly falsePositiveCount: number;
  readonly conflictCount: number;
  readonly estimatedHumanDelta: number;
  readonly estimatedCallsSaved: number;
  readonly modeShiftCounts: InboxReplayModeShiftCounts;
  readonly samples: readonly InboxReplaySample[];
  readonly computedAt: number;
}

export interface ReplayInboxPoliciesInput {
  readonly baselineSettings: InboxReplaySettings;
  readonly candidateSettings: InboxReplaySettings;
  readonly episodes: readonly InboxReplayEpisode[];
  readonly authorizedWorkspaceIds: readonly string[];
  readonly workspaceIds?: readonly string[];
  readonly sinceDays?: number;
  readonly now?: number;
  readonly maxSamples?: number;
}

export const MAX_INBOX_REPLAY_SAMPLES = 50;
const DAY_MS = 86_400_000;

const KNOWN_EVENT_KINDS = new Set<string>(INBOX_AGENT_EVENT_KINDS);

const HARD_BLOCKER_EVENT_KINDS = new Set([
  'permission_requested',
  'question_asked',
  'pr_ready_to_merge',
  'daemon_issue',
]);

const KNOWN_PR_SIGNALS = new Set<string>(INBOX_AGENT_PR_SIGNALS);

const ACTIONABLE_PR_SIGNALS = new Set([
  'conflict',
  'failingCi',
  'changesRequested',
  'unresolvedThreads',
]);

const NEGATIVE_HUMAN_ACTIONS = new Set<InboxReplayHumanAction>([
  'reject',
  'cancel',
  'undo',
  'none',
]);

const PASSIVE_ACTIONS = new Set(['defer', 'escalate_human']);

const EXECUTION_ACTIONS = new Set([
  'dismiss_event',
  'complete_case',
  'archive_session',
  'create_session',
  'dispatch_playbook',
]);

const VERDICT_SAMPLE_PRIORITY: Record<InboxReplayVerdict, number> = {
  false_positive: 0,
  conflict: 1,
  disagree: 2,
  agree: 3,
  unmatched: 4,
};

interface FrozenEpisode {
  readonly id: string;
  readonly workspaceId: string;
  readonly eventKind: string;
  readonly prSignals: readonly string[];
  readonly sessionOwnership: InboxReplaySessionOwnership;
  readonly hadActiveWatch: boolean;
  readonly proposedAction: string | null;
  readonly proposedPlaybook: string | null;
  readonly proposedMode: InboxReplayMode | null;
  readonly humanAction: InboxReplayHumanAction;
  readonly selectedTargetKind: InboxReplayTargetKind | null;
  readonly outcome: InboxReplayOutcome | null;
  readonly recordedAt: number;
}

interface AllowedAction {
  readonly action: string;
  readonly playbookId?: string;
}

interface PolicyEvaluation {
  readonly matched: boolean;
  readonly conflict: boolean;
  readonly mode: InboxReplayMode;
  readonly admitsExecution: boolean;
  readonly hasEligibleAction: boolean;
  readonly allowedExecutionActions: readonly AllowedAction[];
  readonly allowedPassiveActions: readonly string[];
}

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareRecordedAt(a: number, b: number): number {
  const aFinite = Number.isFinite(a);
  const bFinite = Number.isFinite(b);
  if (aFinite && bFinite) return a - b;
  if (aFinite !== bFinite) return aFinite ? -1 : 1;
  return 0;
}

function isKnownPrSignal(value: string): value is InboxPrSignal {
  return KNOWN_PR_SIGNALS.has(value);
}

export function isReplayActionableEpisode(episode: {
  eventKind: string;
  prSignals: readonly string[];
  hadActiveWatch: boolean;
}): boolean {
  return (
    KNOWN_EVENT_KINDS.has(episode.eventKind) &&
    !HARD_BLOCKER_EVENT_KINDS.has(episode.eventKind) &&
    !episode.hadActiveWatch &&
    !(episode.eventKind === 'pr_attention' && !episode.prSignals.length) &&
    episode.prSignals.every(isKnownPrSignal)
  );
}

export function isReadonlyDiagnosisEpisode(episode: {
  eventKind: string;
  prSignals: readonly string[];
  sessionOwnership: InboxReplaySessionOwnership;
  proposedAction?: string | null;
}): boolean {
  return (
    episode.eventKind === 'pr_attention' &&
    episode.sessionOwnership === 'agent_private' &&
    episode.proposedAction !== 'resume_session' &&
    episode.prSignals.length > 0 &&
    episode.prSignals.every((signal) => ACTIONABLE_PR_SIGNALS.has(signal))
  );
}

function canonicalJson(value: unknown): string {
  if (value === undefined) return 'null';
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entryValue]) => entryValue !== undefined)
    .sort(([a], [b]) => compareCodeUnits(a, b));
  return `{${entries
    .map(
      ([key, entryValue]) =>
        `${JSON.stringify(key)}:${canonicalJson(entryValue)}`,
    )
    .join(',')}}`;
}

function sha256Hex(payload: string): string {
  return createHash('sha256').update(payload).digest('hex');
}

function freezeEpisode(episode: InboxReplayEpisode): FrozenEpisode {
  const prSignals = [...new Set(episode.prSignals)].sort(compareCodeUnits);
  return {
    id: episode.id,
    workspaceId: episode.workspaceId,
    eventKind: episode.eventKind,
    prSignals,
    sessionOwnership: episode.sessionOwnership,
    hadActiveWatch: episode.hadActiveWatch,
    proposedAction: episode.proposedAction ?? null,
    proposedPlaybook: episode.proposedPlaybook ?? null,
    proposedMode: episode.proposedMode ?? null,
    humanAction: episode.humanAction,
    selectedTargetKind: episode.selectedTargetKind ?? null,
    outcome: episode.outcome ?? null,
    recordedAt: episode.recordedAt,
  };
}

function buildReplayFacts(episode: FrozenEpisode): InboxFact[] {
  const event: InboxEvent = {
    id: episode.id,
    version: 'replay',
    kind: episode.eventKind,
    workspaceId: episode.workspaceId,
    sessionId: 'replay-session',
    summary: '',
    occurredAt: episode.recordedAt,
  };
  if (event.kind !== 'pr_attention' || !episode.prSignals.length) {
    return [{ event }];
  }
  // currentPr requires exactly one matching evidence row per fact. Keep
  // unknown signals as uncovered facts so the matcher still caps the mode.
  return episode.prSignals.map((signal): InboxFact => {
    if (!isKnownPrSignal(signal)) return { event };
    return {
      event,
      evidence: {
        workspaceId: episode.workspaceId,
        sessionId: 'replay-session',
        state: 'idle',
        watching: episode.hadActiveWatch,
        prs: [
          {
            eventId: event.id,
            version: event.version,
            status: 'pending',
            signal,
          },
        ],
      },
    };
  });
}

function evaluateEpisode(
  settings: InboxReplaySettings,
  episode: FrozenEpisode,
  facts: readonly InboxFact[],
): PolicyEvaluation {
  const match = matchInboxPolicies(settings, facts);
  const matched = !!match && match.policyIds.length > 0;
  const mode = matched ? match.mode : 'off';
  const conflict = matched && match.instructions.length > 1;
  if (
    !match ||
    conflict ||
    mode === 'off' ||
    !isReplayActionableEpisode(episode)
  ) {
    return {
      matched,
      conflict,
      mode,
      admitsExecution: false,
      hasEligibleAction: false,
      allowedExecutionActions: [],
      allowedPassiveActions: [],
    };
  }

  const strategy = settings.session?.strategy ?? 'prefer_existing';
  const allowCreate = settings.session?.allowCreate === true;
  const useWorktree = settings.session?.useWorktree ?? true;
  const archive = settings.session?.archive ?? 'never';

  const allowedPassiveActions: string[] = [];
  if (match.allows('defer')) allowedPassiveActions.push('defer');
  if (match.allows('escalate_human'))
    allowedPassiveActions.push('escalate_human');

  const allowedExecutionActions: AllowedAction[] = [];
  if (
    match.allows('dismiss_event') &&
    (episode.eventKind === 'turn_completed' ||
      episode.eventKind === 'sub_session_completed')
  ) {
    allowedExecutionActions.push({ action: 'dismiss_event' });
  }
  if (match.allows('complete_case') && episode.outcome === 'completed') {
    allowedExecutionActions.push({ action: 'complete_case' });
  }
  if (
    match.allows('archive_session') &&
    archive === 'on_completion' &&
    episode.sessionOwnership === 'agent_private' &&
    (episode.eventKind === 'pr_merged_cleanup' ||
      episode.outcome === 'completed')
  ) {
    allowedExecutionActions.push({ action: 'archive_session' });
  }

  const actionablePr =
    episode.eventKind === 'pr_attention' &&
    !episode.prSignals.includes('behind') &&
    episode.prSignals.some((signal) => ACTIONABLE_PR_SIGNALS.has(signal));

  if (
    actionablePr &&
    match.allows('create_session') &&
    settings.executionModelServiceId === undefined &&
    allowCreate &&
    useWorktree === false &&
    strategy !== 'existing_only' &&
    (episode.sessionOwnership === 'none' ||
      (strategy === 'new_per_case' && episode.sessionOwnership === 'developer'))
  ) {
    allowedExecutionActions.push({ action: 'create_session' });
  }
  if (
    isReadonlyDiagnosisEpisode(episode) &&
    match.allows('dispatch_playbook', INBOX_REPLAY_READONLY_PLAYBOOK_ID)
  ) {
    allowedExecutionActions.push({
      action: 'dispatch_playbook',
      playbookId: INBOX_REPLAY_READONLY_PLAYBOOK_ID,
    });
  }

  const hasEligibleAction =
    allowedExecutionActions.length > 0 || allowedPassiveActions.length > 0;
  const admitsExecution =
    (mode === 'assist' || mode === 'automatic') &&
    allowedExecutionActions.length > 0;

  return {
    matched: true,
    conflict: false,
    mode,
    admitsExecution,
    hasEligibleAction,
    allowedExecutionActions,
    allowedPassiveActions,
  };
}

function hasExecutionAction(
  evaluation: PolicyEvaluation,
  action: string,
  playbookId?: string,
): boolean {
  return evaluation.allowedExecutionActions.some(
    (entry) =>
      entry.action === action &&
      (action !== 'dispatch_playbook' || entry.playbookId === playbookId),
  );
}

function classifyOutcome(
  episode: FrozenEpisode,
  candidate: PolicyEvaluation,
): { verdict: InboxReplayVerdict; exactActionMatch: boolean } {
  if (!candidate.matched) {
    return { verdict: 'unmatched', exactActionMatch: false };
  }
  if (candidate.conflict) {
    return { verdict: 'conflict', exactActionMatch: false };
  }
  if (NEGATIVE_HUMAN_ACTIONS.has(episode.humanAction)) {
    return candidate.admitsExecution
      ? { verdict: 'false_positive', exactActionMatch: false }
      : { verdict: 'agree', exactActionMatch: false };
  }

  const interactiveOrAuto =
    candidate.mode === 'assist' || candidate.mode === 'automatic';

  if (episode.humanAction === 'accept') {
    if (!episode.proposedAction) {
      return {
        verdict: candidate.admitsExecution ? 'agree' : 'disagree',
        exactActionMatch: false,
      };
    }
    if (EXECUTION_ACTIONS.has(episode.proposedAction)) {
      const matchedAction =
        candidate.admitsExecution &&
        hasExecutionAction(
          candidate,
          episode.proposedAction,
          episode.proposedPlaybook ?? undefined,
        );
      return {
        verdict: matchedAction ? 'agree' : 'disagree',
        exactActionMatch: matchedAction,
      };
    }
    if (PASSIVE_ACTIONS.has(episode.proposedAction)) {
      const matchedPassive =
        interactiveOrAuto &&
        candidate.allowedPassiveActions.includes(episode.proposedAction);
      return {
        verdict: matchedPassive ? 'agree' : 'disagree',
        exactActionMatch: matchedPassive,
      };
    }
    return { verdict: 'disagree', exactActionMatch: false };
  }

  if (episode.humanAction === 'manual_archive') {
    const matchedArchive =
      candidate.admitsExecution &&
      hasExecutionAction(candidate, 'archive_session');
    return {
      verdict: matchedArchive ? 'agree' : 'disagree',
      exactActionMatch: matchedArchive,
    };
  }

  if (episode.humanAction === 'defer') {
    if (candidate.admitsExecution) {
      return { verdict: 'disagree', exactActionMatch: false };
    }
    const matchedDefer =
      interactiveOrAuto && candidate.allowedPassiveActions.includes('defer');
    return {
      verdict: matchedDefer ? 'agree' : 'disagree',
      exactActionMatch: matchedDefer,
    };
  }

  // humanAction === 'redirect'
  if (
    episode.selectedTargetKind === 'new_session' &&
    candidate.admitsExecution &&
    hasExecutionAction(candidate, 'create_session')
  ) {
    return { verdict: 'agree', exactActionMatch: true };
  }
  return {
    verdict: candidate.admitsExecution ? 'disagree' : 'agree',
    exactActionMatch: false,
  };
}

function wouldInvokePlanner(evaluation: PolicyEvaluation): boolean {
  return (
    evaluation.matched &&
    !evaluation.conflict &&
    evaluation.mode !== 'off' &&
    evaluation.hasEligibleAction
  );
}

function needsHumanIntervention(evaluation: PolicyEvaluation): boolean {
  return !(evaluation.mode === 'automatic' && evaluation.admitsExecution);
}

function resolveScopedWorkspaces(
  authorizedWorkspaceIds: readonly string[],
  requestedWorkspaceIds?: readonly string[],
): string[] {
  const authorized = new Set(authorizedWorkspaceIds);
  if (requestedWorkspaceIds) {
    return [
      ...new Set(requestedWorkspaceIds.filter((id) => authorized.has(id))),
    ].sort(compareCodeUnits);
  }
  return [...authorized].sort(compareCodeUnits);
}

export function collapseInboxOutcomeEpisodes<
  T extends {
    readonly workspaceId: string;
    readonly humanAction: InboxReplayHumanAction;
    readonly caseId?: string;
    readonly decisionId?: string;
  },
>(episodes: readonly T[]): T[] {
  // Outcome milestones stay stored; learning counts the linked human choice once.
  const humanDecisionKeys = new Set<string>();
  for (const episode of episodes) {
    if (
      episode.humanAction === 'none' ||
      !episode.caseId ||
      !episode.decisionId
    )
      continue;
    humanDecisionKeys.add(
      JSON.stringify([episode.workspaceId, episode.caseId, episode.decisionId]),
    );
  }
  if (humanDecisionKeys.size === 0) return [...episodes];
  return episodes.filter((episode) => {
    if (
      episode.humanAction !== 'none' ||
      !episode.caseId ||
      !episode.decisionId
    )
      return true;
    return !humanDecisionKeys.has(
      JSON.stringify([episode.workspaceId, episode.caseId, episode.decisionId]),
    );
  });
}

function freezeCorpus(
  episodes: readonly InboxReplayEpisode[],
): FrozenEpisode[] {
  return episodes
    .map(freezeEpisode)
    .sort(
      (a, b) =>
        compareRecordedAt(a.recordedAt, b.recordedAt) ||
        compareCodeUnits(a.id, b.id) ||
        compareCodeUnits(a.workspaceId, b.workspaceId) ||
        compareCodeUnits(canonicalJson(a), canonicalJson(b)),
    );
}

export function computeInboxReplayCorpusDigest(
  episodes: readonly InboxReplayEpisode[],
): string {
  return sha256Hex(canonicalJson(freezeCorpus(episodes)));
}

export function replayInboxPolicies(
  input: ReplayInboxPoliciesInput,
): InboxReplayReport {
  const computedAt = input.now ?? Date.now();
  const scopedWorkspaces = resolveScopedWorkspaces(
    input.authorizedWorkspaceIds,
    input.workspaceIds,
  );
  const scopedSet = new Set(scopedWorkspaces);
  const cutoffMs =
    input.sinceDays !== undefined
      ? computedAt - input.sinceDays * DAY_MS
      : undefined;

  const frozenEpisodes = freezeCorpus(
    collapseInboxOutcomeEpisodes(
      input.episodes.filter(
        (episode) =>
          scopedSet.has(episode.workspaceId) &&
          (cutoffMs === undefined || episode.recordedAt >= cutoffMs),
      ),
    ),
  );

  const corpusDigest = sha256Hex(canonicalJson(frozenEpisodes));
  const reportId = `replay-${sha256Hex(
    canonicalJson({
      corpusDigest,
      workspaceIds: scopedWorkspaces,
      baselineSettings: input.baselineSettings,
      candidateSettings: input.candidateSettings,
    }),
  ).slice(0, 16)}`;

  let matchedCount = 0;
  let eligibleCount = 0;
  let agreeCount = 0;
  let exactActionMatchCount = 0;
  let falsePositiveCount = 0;
  let conflictCount = 0;
  let baselineHumanCount = 0;
  let candidateHumanCount = 0;
  let baselineModelCalls = 0;
  let toOff = 0;
  let toObserve = 0;
  let toAssist = 0;
  let toAutomatic = 0;
  let unchanged = 0;

  const samples: InboxReplaySample[] = [];

  for (const episode of frozenEpisodes) {
    const facts = buildReplayFacts(episode);
    const baseline = evaluateEpisode(input.baselineSettings, episode, facts);
    const candidate = evaluateEpisode(input.candidateSettings, episode, facts);
    const { verdict, exactActionMatch } = classifyOutcome(episode, candidate);

    if (candidate.matched) matchedCount++;
    if (wouldInvokePlanner(candidate)) eligibleCount++;
    if (verdict === 'agree') agreeCount++;
    if (exactActionMatch) exactActionMatchCount++;
    if (verdict === 'false_positive') falsePositiveCount++;
    if (verdict === 'conflict') conflictCount++;

    if (needsHumanIntervention(baseline)) baselineHumanCount++;
    if (needsHumanIntervention(candidate)) candidateHumanCount++;
    if (wouldInvokePlanner(baseline)) baselineModelCalls++;

    if (candidate.mode === baseline.mode) {
      unchanged++;
    } else if (candidate.mode === 'off') {
      toOff++;
    } else if (candidate.mode === 'observe') {
      toObserve++;
    } else if (candidate.mode === 'assist') {
      toAssist++;
    } else if (candidate.mode === 'automatic') {
      toAutomatic++;
    }

    samples.push({
      episodeId: episode.id,
      eventKind: episode.eventKind,
      prSignals: episode.prSignals,
      baselineMode: baseline.mode,
      candidateMode: candidate.mode,
      baselineAllowed: baseline.admitsExecution,
      candidateAllowed: candidate.admitsExecution,
      humanAction: episode.humanAction,
      verdict,
    });
  }

  const maxSamples =
    typeof input.maxSamples === 'number' && Number.isFinite(input.maxSamples)
      ? Math.max(
          0,
          Math.min(Math.trunc(input.maxSamples), MAX_INBOX_REPLAY_SAMPLES),
        )
      : MAX_INBOX_REPLAY_SAMPLES;
  if (samples.length > maxSamples) {
    samples.sort(
      (a, b) =>
        VERDICT_SAMPLE_PRIORITY[a.verdict] - VERDICT_SAMPLE_PRIORITY[b.verdict],
    );
    samples.length = maxSamples;
  }

  const agreementRate =
    matchedCount === 0 ? 0 : Number((agreeCount / matchedCount).toFixed(4));

  return {
    id: reportId,
    corpusDigest,
    workspaceIds: scopedWorkspaces,
    sampleCount: frozenEpisodes.length,
    matchedCount,
    eligibleCount,
    agreementRate,
    exactActionMatchCount,
    falsePositiveCount,
    conflictCount,
    estimatedHumanDelta: candidateHumanCount - baselineHumanCount,
    estimatedCallsSaved: baselineModelCalls - eligibleCount,
    modeShiftCounts: {
      toOff,
      toObserve,
      toAssist,
      toAutomatic,
      unchanged,
    },
    samples,
    computedAt,
  };
}
