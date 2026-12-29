/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonInboxKnowledgePreviewRequest,
  DaemonInboxKnowledgePreviewResponse,
  DaemonInboxKnowledgeSaveRequest,
  DaemonInboxKnowledgeSaveResponse,
  DaemonInboxKnowledgeListRequest,
  DaemonInboxKnowledgeListResponse,
  DaemonInboxKnowledgeRevokeRequest,
  DaemonInboxKnowledgeRevokeResponse,
} from './inbox-knowledge-client.js';
import type {
  DaemonInboxSkillInstallRequest,
  DaemonInboxSkillInstallResponse,
  DaemonInboxSkillsListResponse,
  DaemonInboxSkillsQuery,
  DaemonInboxSkillUninstallRequest,
  DaemonInboxSkillUninstallResponse,
} from './inbox-learning-skills.js';
import {
  validators as schedulerValidators,
  type DaemonInboxAgentPolicy,
  type DaemonInboxAgentSettings,
  type DaemonInboxAgentSettingsView,
  type DaemonInboxDecision,
} from './inbox-scheduler.js';
import {
  array,
  choice,
  object,
  optional,
  parse as parseResponse,
  type Check,
} from './inbox-validators.js';

export type DaemonInboxAgentMode = DaemonInboxAgentSettings['mode'];
export type DaemonInboxEpisodeSource = 'live' | 'backfill';
export type DaemonInboxSessionOwnership =
  | 'developer'
  | 'agent_private'
  | 'none'
  | 'ambiguous';
export type DaemonInboxHumanAction =
  | 'accept'
  | 'reject'
  | 'redirect'
  | 'defer'
  | 'cancel'
  | 'undo'
  | 'manual_archive'
  | 'none';
export type DaemonInboxSelectedTargetKind =
  | 'existing_developer'
  | 'agent_private'
  | 'new_session'
  | 'other';
export type DaemonInboxEpisodeOutcome =
  | 'completed'
  | 'readonly_diagnosis_ready'
  | 'reverted'
  | 'escalated'
  | 'cancelled'
  | 'expired';

export interface DaemonInboxEpisode {
  id: string;
  source: DaemonInboxEpisodeSource;
  workspaceId: string;
  correlationKey: string;
  eventKind: string;
  prSignals: string[];
  sessionOwnership: DaemonInboxSessionOwnership;
  hadActiveWatch: boolean;
  proposedAction?: DaemonInboxDecision['action'];
  proposedPlaybook?: string;
  proposedMode?: DaemonInboxAgentMode;
  policyIds: string[];
  humanAction: DaemonInboxHumanAction;
  selectedTargetKind?: DaemonInboxSelectedTargetKind;
  outcome: DaemonInboxEpisodeOutcome;
  caseId?: string;
  decisionId?: string;
  summary: string;
  recordedAt: number;
}

export interface DaemonInboxEpisodesQuery {
  workspaceId?: string;
  eventKind?: string;
  cursor?: string;
  limit?: number;
}

export interface DaemonInboxEpisodePage {
  items: DaemonInboxEpisode[];
  nextCursor?: string;
}

export type DaemonInboxObservationPrSignal =
  | 'conflict'
  | 'failingCi'
  | 'changesRequested'
  | 'unresolvedThreads'
  | 'behind'
  | 'mergeReady'
  | 'merged';

export type DaemonInboxObservationPlaybook =
  | 'maintain_pr'
  | 'diagnose_pr_readonly'
  | 'resolve_pr_conflict'
  | 'investigate_pr_ci'
  | 'address_pr_review'
  | 'post_merge_worktree_cleanup'
  | 'retry_transient_error'
  | 'summarize_sub_session';

export interface DaemonInboxObservationUsage {
  configuredModel?: string;
  responseModel?: string;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
}

export interface DaemonInboxObservation {
  id: string;
  workspaceId: string;
  caseId: string;
  caseRevision: number;
  action: DaemonInboxDecision['action'];
  playbookId?: DaemonInboxObservationPlaybook;
  prSignals: DaemonInboxObservationPrSignal[];
  usage?: DaemonInboxObservationUsage;
  recordedAt: number;
}

export interface DaemonInboxObservationTokenTotals {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
}

export interface DaemonInboxObservationModelSummary
  extends DaemonInboxObservationTokenTotals {
  configuredModel?: string;
  responseModel?: string;
  callCount: number;
}

export interface DaemonInboxObservationSummary {
  totalCount: number;
  withUsageCount: number;
  byAction: Partial<Record<DaemonInboxDecision['action'], number>>;
  byPrSignal: Partial<Record<DaemonInboxObservationPrSignal, number>>;
  byModel: DaemonInboxObservationModelSummary[];
  tokens: DaemonInboxObservationTokenTotals;
}

export interface DaemonInboxObservationsQuery {
  workspaceId?: string;
  cursor?: string;
  limit?: number;
}

export interface DaemonInboxObservationPage {
  items: DaemonInboxObservation[];
  snapshotId?: string;
  nextCursor?: string;
  summary: DaemonInboxObservationSummary;
}

export interface DaemonInboxBackfillRequest {
  workspaceIds: string[];
  sinceDays: number;
  maxSessions: number;
}

export interface DaemonInboxBackfillResult {
  scannedSessions: number;
  addedEpisodes: number;
  skippedDuplicates: number;
}

export interface DaemonInboxClearEpisodesRequest {
  workspaceId?: string;
}

export interface DaemonInboxClearEpisodesResult {
  deletedCount: number;
}

export type DaemonInboxExperienceStatus = 'active' | 'stale' | 'disabled';

export interface DaemonInboxExperienceEntry {
  id: string;
  workspaceId: string;
  eventKinds: string[];
  prSignals?: string[];
  title: string;
  guidance: string;
  evidenceEpisodeIds: string[];
  status: DaemonInboxExperienceStatus;
  createdAt: number;
  updatedAt: number;
}

export interface DaemonInboxExperienceQuery {
  workspaceId?: string;
  status?: DaemonInboxExperienceStatus;
}

export interface DaemonInboxExperienceList {
  items: DaemonInboxExperienceEntry[];
}

export interface DaemonInboxExperienceUpsertRequest {
  id?: string;
  workspaceId: string;
  eventKinds: string[];
  prSignals?: string[];
  title: string;
  guidance: string;
  evidenceEpisodeIds?: string[];
  status?: DaemonInboxExperienceStatus;
}

export interface DaemonInboxExperienceDeleteResult {
  deleted: true;
}

export type DaemonInboxReplayVerdict =
  | 'agree'
  | 'disagree'
  | 'false_positive'
  | 'conflict'
  | 'unmatched';

export interface DaemonInboxReplayModeShiftCounts {
  toOff: number;
  toObserve: number;
  toAssist: number;
  toAutomatic: number;
  unchanged: number;
}

export interface DaemonInboxReplaySample {
  episodeId: string;
  eventKind: string;
  prSignals: string[];
  baselineMode: DaemonInboxAgentMode;
  candidateMode: DaemonInboxAgentMode;
  baselineAllowed: boolean;
  candidateAllowed: boolean;
  humanAction: DaemonInboxHumanAction;
  verdict: DaemonInboxReplayVerdict;
}

export interface DaemonInboxReplaySummary {
  id?: string;
  corpusDigest: string;
  workspaceIds?: string[];
  sampleCount: number;
  matchedCount: number;
  eligibleCount: number;
  agreementRate: number;
  exactActionMatchCount: number;
  falsePositiveCount: number;
  conflictCount: number;
  estimatedHumanDelta: number;
  estimatedCallsSaved: number;
  modeShiftCounts: DaemonInboxReplayModeShiftCounts;
  samples?: DaemonInboxReplaySample[];
  computedAt: number;
}

export interface DaemonInboxReplayReport extends DaemonInboxReplaySummary {
  id: string;
  workspaceIds: string[];
  samples: DaemonInboxReplaySample[];
}

export interface DaemonInboxReplayRequest {
  settings: DaemonInboxAgentSettings;
  workspaceIds?: string[];
  sinceDays?: number;
}

export type DaemonInboxProposalKind =
  | 'create_policy'
  | 'tighten_policy'
  | 'update_policy'
  | 'experience_candidate';

export type DaemonInboxProposalStatus =
  | 'pending'
  | 'accepted'
  | 'dismissed'
  | 'snoozed'
  | 'superseded'
  | 'rolled_back';

export interface DaemonInboxExperienceDraft {
  workspaceId?: string;
  eventKinds: string[];
  prSignals?: string[];
  title: string;
  guidance: string;
  evidenceEpisodeIds?: string[];
  status?: DaemonInboxExperienceStatus;
}

export interface DaemonInboxPolicyProposal {
  id: string;
  kind: DaemonInboxProposalKind;
  workspaceId: string;
  status: DaemonInboxProposalStatus;
  targetPolicyId?: string;
  draftPolicy?: DaemonInboxAgentPolicy;
  draftExperience?: DaemonInboxExperienceDraft;
  rationale: string;
  evidenceEpisodeIds: string[];
  supportCount: number;
  agreementRate: number;
  contradictionCount: number;
  replaySummary: DaemonInboxReplaySummary;
  settingsRevision: number;
  snoozeUntil?: number;
  previousPolicy?: DaemonInboxAgentPolicy | null;
  createdAt: number;
  updatedAt: number;
}

export interface DaemonInboxProposalsQuery {
  workspaceId?: string;
  status?: DaemonInboxProposalStatus;
}

export interface DaemonInboxProposalList {
  items: DaemonInboxPolicyProposal[];
}

export interface DaemonInboxMineProposalsRequest {
  workspaceIds?: string[];
}

export interface DaemonInboxMineProposalsResult {
  created: DaemonInboxPolicyProposal[];
  skippedExisting: number;
}

export type DaemonInboxProposalDecideRequest =
  | {
      settingsRevision: number;
      choice: 'accept';
      expectedReplayId: string;
      editedPolicy?: DaemonInboxAgentPolicy;
      snoozeDays?: never;
    }
  | {
      settingsRevision: number;
      choice: 'dismiss';
      editedPolicy?: never;
      snoozeDays?: never;
    }
  | {
      settingsRevision: number;
      choice: 'snooze';
      snoozeDays?: number;
      editedPolicy?: never;
    };

export interface DaemonInboxProposalDecideResult {
  proposal: DaemonInboxPolicyProposal;
  settingsView?: DaemonInboxAgentSettingsView;
}

export interface DaemonInboxProposalRollbackRequest {
  settingsRevision: number;
}

export interface DaemonInboxProposalRollbackResult {
  proposal: DaemonInboxPolicyProposal;
  settingsView: DaemonInboxAgentSettingsView;
}

export type DaemonInboxManageOperation =
  | 'patch_mode'
  | 'upsert_policy'
  | 'disable_policy'
  | 'rollback_policy'
  | 'update_experience'
  | 'apply_proposal'
  | 'dismiss_proposal';

export interface DaemonInboxManageCitations {
  caseIds: string[];
  episodeIds: string[];
  policyIds: string[];
}

export interface DaemonInboxManagementProposal {
  id: string;
  settingsRevision: number;
  operation: DaemonInboxManageOperation;
  summary: string;
  diffPreview: string;
  replayReport?: DaemonInboxReplayReport;
  expiresAt: number;
}

export interface DaemonInboxManageRequest {
  message: string;
  conversationId?: string;
  workspaceId?: string;
}

export interface DaemonInboxManageAnswerResponse {
  kind: 'answer';
  answer: string;
  citations: DaemonInboxManageCitations;
}

export interface DaemonInboxManageProposalResponse {
  kind: 'proposal';
  proposal: DaemonInboxManagementProposal;
}

export type DaemonInboxManageResponse =
  | DaemonInboxManageAnswerResponse
  | DaemonInboxManageProposalResponse;

export interface DaemonInboxManageApplyRequest {
  proposalId: string;
  settingsRevision: number;
}

export interface DaemonInboxManageApplyResult {
  applied: true;
  settingsView?: DaemonInboxAgentSettingsView;
  proposal?: DaemonInboxPolicyProposal;
}

export interface DaemonInboxLearningClient {
  listInboxEpisodes(
    query?: DaemonInboxEpisodesQuery,
    signal?: AbortSignal,
  ): Promise<DaemonInboxEpisodePage>;
  listInboxObservations(
    query?: DaemonInboxObservationsQuery,
    signal?: AbortSignal,
  ): Promise<DaemonInboxObservationPage>;
  backfillInboxEpisodes(
    request: DaemonInboxBackfillRequest,
    signal?: AbortSignal,
  ): Promise<DaemonInboxBackfillResult>;
  clearInboxEpisodes(
    request?: DaemonInboxClearEpisodesRequest,
    signal?: AbortSignal,
  ): Promise<DaemonInboxClearEpisodesResult>;
  listInboxExperience(
    query?: DaemonInboxExperienceQuery,
    signal?: AbortSignal,
  ): Promise<DaemonInboxExperienceList>;
  upsertInboxExperience(
    entry: DaemonInboxExperienceUpsertRequest,
    signal?: AbortSignal,
  ): Promise<DaemonInboxExperienceEntry>;
  deleteInboxExperience(
    id: string,
    signal?: AbortSignal,
  ): Promise<DaemonInboxExperienceDeleteResult>;
  listInboxSkills(
    query: DaemonInboxSkillsQuery,
    signal?: AbortSignal,
  ): Promise<DaemonInboxSkillsListResponse>;
  installInboxSkill(
    request: DaemonInboxSkillInstallRequest,
    signal?: AbortSignal,
  ): Promise<DaemonInboxSkillInstallResponse>;
  uninstallInboxSkill(
    request: DaemonInboxSkillUninstallRequest,
    signal?: AbortSignal,
  ): Promise<DaemonInboxSkillUninstallResponse>;
  listInboxProposals(
    query?: DaemonInboxProposalsQuery,
    signal?: AbortSignal,
  ): Promise<DaemonInboxProposalList>;
  mineInboxProposals(
    request?: DaemonInboxMineProposalsRequest,
    signal?: AbortSignal,
  ): Promise<DaemonInboxMineProposalsResult>;
  decideInboxProposal(
    id: string,
    request: DaemonInboxProposalDecideRequest,
    signal?: AbortSignal,
  ): Promise<DaemonInboxProposalDecideResult>;
  rollbackInboxProposal(
    id: string,
    request: DaemonInboxProposalRollbackRequest,
    signal?: AbortSignal,
  ): Promise<DaemonInboxProposalRollbackResult>;
  replayInboxPolicy(
    request: DaemonInboxReplayRequest,
    signal?: AbortSignal,
  ): Promise<DaemonInboxReplayReport>;
  previewInboxKnowledge(
    request: DaemonInboxKnowledgePreviewRequest,
    signal?: AbortSignal,
  ): Promise<DaemonInboxKnowledgePreviewResponse>;
  saveInboxKnowledge(
    request: DaemonInboxKnowledgeSaveRequest,
    signal?: AbortSignal,
  ): Promise<DaemonInboxKnowledgeSaveResponse>;
  listInboxKnowledge(
    request: DaemonInboxKnowledgeListRequest,
    signal?: AbortSignal,
  ): Promise<DaemonInboxKnowledgeListResponse>;
  revokeInboxKnowledge(
    request: DaemonInboxKnowledgeRevokeRequest,
    signal?: AbortSignal,
  ): Promise<DaemonInboxKnowledgeRevokeResponse>;
  askInboxAgentManager(
    request: DaemonInboxManageRequest,
    signal?: AbortSignal,
  ): Promise<DaemonInboxManageResponse>;
  applyInboxAgentProposal(
    request: DaemonInboxManageApplyRequest,
    signal?: AbortSignal,
  ): Promise<DaemonInboxManageApplyResult>;
}

function parse<T>(check: Check<T>) {
  return parseResponse(check, 'Invalid Inbox Learning response');
}

function createLearningValidators() {
  const { isPolicy, isStrictView } = schedulerValidators();
  const text = (v: unknown): v is string => typeof v === 'string';
  const id = (v: unknown): v is string =>
    text(v) && v.length > 0 && !/\p{Cc}/u.test(v);
  const nonemptyText = (v: unknown): v is string => text(v) && v.length > 0;
  const flag = (v: unknown): v is boolean => typeof v === 'boolean';
  const ids = array(id);
  const nonemptyIds = (v: unknown): v is string[] => ids(v) && v.length > 0;
  const count = (v: unknown): v is number =>
    typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
  const timestampMs = (v: unknown): v is number =>
    count(v) && v <= 8_640_000_000_000_000;
  const positiveCount = (v: unknown): v is number => count(v) && v > 0;
  const signedInt = (v: unknown): v is number =>
    typeof v === 'number' && Number.isSafeInteger(v);
  const uuid = (v: unknown): v is string =>
    text(v) &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
  const safeModel = (v: unknown): v is string =>
    text(v) &&
    /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/.test(v) &&
    !v.includes('://') &&
    !v.startsWith('inbox-http:');
  const rate = (v: unknown): v is number =>
    typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1;
  const mode = choice<DaemonInboxAgentMode>(
    'off',
    'observe',
    'assist',
    'automatic',
  );
  const action = choice<DaemonInboxDecision['action']>(
    'defer',
    'escalate_human',
    'dismiss_event',
    'complete_case',
    'dispatch_playbook',
    'resume_session',
    'archive_session',
    'create_session',
  );
  const prSignal = choice<DaemonInboxObservationPrSignal>(
    'conflict',
    'failingCi',
    'changesRequested',
    'unresolvedThreads',
    'behind',
    'mergeReady',
    'merged',
  );
  const playbook = choice<DaemonInboxObservationPlaybook>(
    'maintain_pr',
    'diagnose_pr_readonly',
    'resolve_pr_conflict',
    'investigate_pr_ci',
    'address_pr_review',
    'post_merge_worktree_cleanup',
    'retry_transient_error',
    'summarize_sub_session',
  );
  const humanAction = choice<DaemonInboxHumanAction>(
    'accept',
    'reject',
    'redirect',
    'defer',
    'cancel',
    'undo',
    'manual_archive',
    'none',
  );
  const experienceStatus = choice<DaemonInboxExperienceStatus>(
    'active',
    'stale',
    'disabled',
  );

  const episode = object({
    id,
    source: choice<DaemonInboxEpisodeSource>('live', 'backfill'),
    workspaceId: id,
    correlationKey: id,
    eventKind: id,
    prSignals: ids,
    sessionOwnership: choice<DaemonInboxSessionOwnership>(
      'developer',
      'agent_private',
      'none',
      'ambiguous',
    ),
    hadActiveWatch: flag,
    proposedAction: optional(action),
    proposedPlaybook: optional(id),
    proposedMode: optional(mode),
    policyIds: ids,
    humanAction,
    selectedTargetKind: optional(
      choice<DaemonInboxSelectedTargetKind>(
        'existing_developer',
        'agent_private',
        'new_session',
        'other',
      ),
    ),
    outcome: choice<DaemonInboxEpisodeOutcome>(
      'completed',
      'readonly_diagnosis_ready',
      'reverted',
      'escalated',
      'cancelled',
      'expired',
    ),
    caseId: optional(id),
    decisionId: optional(id),
    summary: text,
    recordedAt: count,
  });

  const experience = object({
    id,
    workspaceId: id,
    eventKinds: nonemptyIds,
    prSignals: optional(ids),
    title: nonemptyText,
    guidance: nonemptyText,
    evidenceEpisodeIds: ids,
    status: experienceStatus,
    createdAt: count,
    updatedAt: count,
  });

  const experienceDraft = object({
    workspaceId: optional(id),
    eventKinds: nonemptyIds,
    prSignals: optional(ids),
    title: nonemptyText,
    guidance: nonemptyText,
    evidenceEpisodeIds: optional(ids),
    status: optional(experienceStatus),
  });

  const modeShiftCounts = object({
    toOff: count,
    toObserve: count,
    toAssist: count,
    toAutomatic: count,
    unchanged: count,
  });

  const replaySample = object({
    episodeId: id,
    eventKind: id,
    prSignals: ids,
    baselineMode: mode,
    candidateMode: mode,
    baselineAllowed: flag,
    candidateAllowed: flag,
    humanAction,
    verdict: choice<DaemonInboxReplayVerdict>(
      'agree',
      'disagree',
      'false_positive',
      'conflict',
      'unmatched',
    ),
  });

  const replaySamples = (v: unknown): v is DaemonInboxReplaySample[] =>
    array(replaySample)(v) && v.length <= 50;

  const replaySummary = object({
    id: optional(id),
    corpusDigest: id,
    workspaceIds: optional(ids),
    sampleCount: count,
    matchedCount: count,
    eligibleCount: count,
    agreementRate: rate,
    exactActionMatchCount: count,
    falsePositiveCount: count,
    conflictCount: count,
    estimatedHumanDelta: signedInt,
    estimatedCallsSaved: signedInt,
    modeShiftCounts,
    samples: optional(replaySamples),
    computedAt: count,
  });

  const replayReport = object({
    id,
    corpusDigest: id,
    workspaceIds: ids,
    sampleCount: count,
    matchedCount: count,
    eligibleCount: count,
    agreementRate: rate,
    exactActionMatchCount: count,
    falsePositiveCount: count,
    conflictCount: count,
    estimatedHumanDelta: signedInt,
    estimatedCallsSaved: signedInt,
    modeShiftCounts,
    samples: replaySamples,
    computedAt: count,
  });

  const proposal = object({
    id,
    kind: choice<DaemonInboxProposalKind>(
      'create_policy',
      'tighten_policy',
      'update_policy',
      'experience_candidate',
    ),
    workspaceId: id,
    status: choice<DaemonInboxProposalStatus>(
      'pending',
      'accepted',
      'dismissed',
      'snoozed',
      'superseded',
      'rolled_back',
    ),
    targetPolicyId: optional(id),
    draftPolicy: optional(isPolicy),
    draftExperience: optional(experienceDraft),
    rationale: text,
    evidenceEpisodeIds: ids,
    supportCount: count,
    agreementRate: rate,
    contradictionCount: count,
    replaySummary,
    settingsRevision: count,
    snoozeUntil: optional(count),
    previousPolicy: optional(
      (v): v is DaemonInboxAgentPolicy | null => v === null || isPolicy(v),
    ),
    createdAt: count,
    updatedAt: count,
  });

  const citations = object({
    caseIds: ids,
    episodeIds: ids,
    policyIds: ids,
  });

  const manageProposal = object({
    id,
    settingsRevision: count,
    operation: choice<DaemonInboxManageOperation>(
      'patch_mode',
      'upsert_policy',
      'disable_policy',
      'rollback_policy',
      'update_experience',
      'apply_proposal',
      'dismiss_proposal',
    ),
    summary: nonemptyText,
    diffPreview: text,
    replayReport: optional(replayReport),
    expiresAt: count,
  });

  const manageAnswer = object({
    kind: choice('answer'),
    answer: text,
    citations,
  });

  const manageProposalReply = object({
    kind: choice('proposal'),
    proposal: manageProposal,
  });

  const decideCheck = (proposalId: string) =>
    object({
      proposal: (v): v is DaemonInboxPolicyProposal =>
        proposal(v) && v.id === proposalId,
      settingsView: optional(isStrictView),
    });

  const validTokenBudget = (tokens: {
    inputTokens?: number;
    cacheReadTokens?: number;
    cacheCreationTokens?: number;
  }): boolean => {
    if (tokens.inputTokens === undefined) {
      return (
        tokens.cacheReadTokens === undefined &&
        tokens.cacheCreationTokens === undefined
      );
    }
    const read = tokens.cacheReadTokens ?? 0;
    const creation = tokens.cacheCreationTokens ?? 0;
    return read <= tokens.inputTokens && creation <= tokens.inputTokens - read;
  };

  const observationUsageShape = object({
    configuredModel: optional(safeModel),
    responseModel: optional(safeModel),
    inputTokens: optional(count),
    outputTokens: optional(count),
    cacheReadTokens: optional(count),
    cacheCreationTokens: optional(count),
  });
  const observationUsage = (v: unknown): v is DaemonInboxObservationUsage =>
    observationUsageShape(v) &&
    Object.keys(v).length > 0 &&
    validTokenBudget(v);

  const uniquePrSignals = (v: unknown): v is DaemonInboxObservationPrSignal[] =>
    array(prSignal)(v) && new Set(v).size === v.length;

  const observationShape = object({
    id: uuid,
    workspaceId: id,
    caseId: uuid,
    caseRevision: count,
    action,
    playbookId: optional(playbook),
    prSignals: uniquePrSignals,
    usage: optional(observationUsage),
    recordedAt: timestampMs,
  });
  const observation = (v: unknown): v is DaemonInboxObservation =>
    observationShape(v) &&
    (v.action === 'dispatch_playbook') === (v.playbookId !== undefined);

  const observationTokenTotalsShape = object({
    inputTokens: count,
    outputTokens: count,
    cacheReadTokens: count,
    cacheCreationTokens: count,
  });
  const observationTokenTotals = (
    v: unknown,
  ): v is DaemonInboxObservationTokenTotals =>
    observationTokenTotalsShape(v) && validTokenBudget(v);

  const observationModelSummaryShape = object({
    configuredModel: optional(safeModel),
    responseModel: optional(safeModel),
    callCount: positiveCount,
    inputTokens: count,
    outputTokens: count,
    cacheReadTokens: count,
    cacheCreationTokens: count,
  });
  const observationModelSummary = (
    v: unknown,
  ): v is DaemonInboxObservationModelSummary =>
    observationModelSummaryShape(v) && validTokenBudget(v);

  const countMap =
    <K extends string>(keyCheck: Check<K>) =>
    (v: unknown): v is Partial<Record<K, number>> => {
      if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
      return Object.entries(v).every(
        ([k, val]) => keyCheck(k) && positiveCount(val),
      );
    };

  const observationSummaryShape = object({
    totalCount: count,
    withUsageCount: count,
    byAction: countMap(action),
    byPrSignal: countMap(prSignal),
    byModel: array(observationModelSummary),
    tokens: observationTokenTotals,
  });
  const observationSummary = (
    v: unknown,
  ): v is DaemonInboxObservationSummary => {
    if (!observationSummaryShape(v)) return false;
    if (v.withUsageCount > v.totalCount) return false;
    let actionTotal = 0;
    for (const val of Object.values(v.byAction)) {
      if (val === undefined) continue;
      actionTotal += val;
      if (!Number.isSafeInteger(actionTotal)) return false;
    }
    if (actionTotal !== v.totalCount) return false;
    for (const val of Object.values(v.byPrSignal)) {
      if (val !== undefined && val > v.totalCount) return false;
    }
    const seenModels = new Set<string>();
    let modelCalls = 0;
    let inSum = 0;
    let outSum = 0;
    let readSum = 0;
    let createSum = 0;
    for (const entry of v.byModel) {
      const key = JSON.stringify([
        entry.configuredModel ?? null,
        entry.responseModel ?? null,
      ]);
      if (seenModels.has(key)) return false;
      seenModels.add(key);
      modelCalls += entry.callCount;
      inSum += entry.inputTokens;
      outSum += entry.outputTokens;
      readSum += entry.cacheReadTokens;
      createSum += entry.cacheCreationTokens;
      if (
        !Number.isSafeInteger(modelCalls) ||
        !Number.isSafeInteger(inSum) ||
        !Number.isSafeInteger(outSum) ||
        !Number.isSafeInteger(readSum) ||
        !Number.isSafeInteger(createSum)
      ) {
        return false;
      }
    }
    return (
      modelCalls === v.withUsageCount &&
      inSum === v.tokens.inputTokens &&
      outSum === v.tokens.outputTokens &&
      readSum === v.tokens.cacheReadTokens &&
      createSum === v.tokens.cacheCreationTokens
    );
  };

  const observationPageShape = object({
    items: array(observation),
    snapshotId: optional(
      (v): v is string => text(v) && /^[0-9a-f]{64}$/.test(v),
    ),
    nextCursor: optional(id),
    summary: observationSummary,
  });

  const observationPageCheck =
    (expectedWorkspaceId?: string) =>
    (v: unknown): v is DaemonInboxObservationPage => {
      if (!observationPageShape(v)) return false;
      if (v.items.length > v.summary.totalCount) return false;
      if (
        v.nextCursor !== undefined &&
        (v.items.length === 0 || v.items.length >= v.summary.totalCount)
      ) {
        return false;
      }
      const seenIds = new Set<string>();
      for (const item of v.items) {
        if (seenIds.has(item.id)) return false;
        seenIds.add(item.id);
        if (
          expectedWorkspaceId !== undefined &&
          item.workspaceId !== expectedWorkspaceId
        ) {
          return false;
        }
      }
      return true;
    };

  const rollbackCheck = (proposalId: string) =>
    object({
      proposal: (v): v is DaemonInboxPolicyProposal =>
        proposal(v) && v.id === proposalId,
      settingsView: isStrictView,
    });

  return {
    episodePage: parse(
      object({
        items: array(episode),
        nextCursor: optional(id),
      }),
    ),
    observationPage: (expectedWorkspaceId?: string) =>
      parse(observationPageCheck(expectedWorkspaceId)),
    backfillResult: parse(
      object({
        scannedSessions: count,
        addedEpisodes: count,
        skippedDuplicates: count,
      }),
    ),
    clearEpisodesResult: parse(object({ deletedCount: count })),
    experienceList: parse(object({ items: array(experience) })),
    experienceEntry: parse(experience),
    experienceDeleteResult: parse(
      object({
        deleted: (v): v is true => v === true,
      }),
    ),
    proposalList: parse(object({ items: array(proposal) })),
    mineProposalsResult: parse(
      object({
        created: array(proposal),
        skippedExisting: count,
      }),
    ),
    decideResult: (proposalId: string) => parse(decideCheck(proposalId)),
    rollbackResult: (proposalId: string) => parse(rollbackCheck(proposalId)),
    replayReport: parse(replayReport),
    manageResponse: parse(
      (v): v is DaemonInboxManageResponse =>
        manageAnswer(v) || manageProposalReply(v),
    ),
    manageApplyResult: parse(
      object({
        applied: (v): v is true => v === true,
        settingsView: optional(isStrictView),
        proposal: optional(proposal),
      }),
    ),
  };
}

type LearningValidators = ReturnType<typeof createLearningValidators>;
let cachedLearning: LearningValidators | undefined;

export function learningValidators(): LearningValidators {
  return (cachedLearning ??= createLearningValidators());
}

export function learningItemPath(
  prefix: string,
  itemId: string,
  label: string,
): string {
  if (!itemId || itemId === '.' || itemId === '..' || /\p{Cc}/u.test(itemId)) {
    throw new Error(`Invalid inbox ${label} ID`);
  }
  return `${prefix}/${encodeURIComponent(itemId)}`;
}
