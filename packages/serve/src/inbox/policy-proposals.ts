/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomUUID } from 'node:crypto';
import { closeSync, fstatSync, lstatSync, mkdirSync, readSync } from 'node:fs';
import { dirname } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { atomicWriteFileSync } from '@qwen-code/qwen-code-core/utils/atomicFileWrite.js';
import { openSyncNoFollow } from '@qwen-code/qwen-code-core/utils/no-follow-open.js';
import {
  inboxAgentModeSchema,
  inboxAgentSettingsSchema,
  resolveInboxAgentLearningSettings,
  type InboxAgentAction,
  type InboxAgentLearningSettings,
  type InboxAgentMode,
  type InboxAgentPlaybook,
  type InboxAgentPolicy,
  type InboxAgentSettings,
} from '@qwen-code/settings/config/serve-inbox-agent-schema.js';
import { z } from 'zod';
import {
  InboxAgentSettingsError,
  type InboxAgentSettingsService,
  type SettingsView,
} from './agent-settings.js';
import {
  InboxEpisodeError,
  MAX_INBOX_EPISODE_PAGE_LIMIT,
  inboxEpisodeHumanActionSchema,
  type InboxEpisode,
  type InboxEpisodeHumanAction,
  type InboxEpisodeStore,
} from './episode-store.js';
import {
  ExperienceStoreError,
  MAX_EXPERIENCE_EVIDENCE_IDS,
  type InboxExperienceEntry,
  type InboxExperienceStore,
} from './experience-store.js';
import {
  candidatePolicyActionsAreEffective,
  hasDisableEscalation,
  policyScopeCovers,
} from './policy-proposal-scope.js';
import {
  DEFAULT_INBOX_PROPOSAL_SNOOZE_DAYS,
  InboxProposalError,
  MAX_INBOX_PROPOSAL_SNOOZE_DAYS,
  MAX_PROPOSAL_ENTRIES,
  MIN_CORRECTION_SUPPORT,
  MIN_INBOX_PROPOSAL_SNOOZE_DAYS,
  assertDraftPolicyNoEscalation,
  buildExperienceCandidate,
  buildTightenCandidate,
  cmp,
  correctionRelevantToPolicy,
  effectiveDismissedFingerprints,
  experienceCandidateSupersedesProposal,
  experienceContentMatches,
  experienceEvidenceIds,
  extractPositiveAction,
  findUpdatablePolicies,
  groupEpisodes,
  hasAutoGrant,
  inboxAgentPolicySchema,
  inboxExperienceDraftSchema,
  inboxProposalKindSchema,
  isSingleWs,
  minMode,
  modeRank,
  opaqueId,
  policyId,
  policyNarrowed,
  positiveCutoffForChoice,
  resolveExperienceProposalTarget,
  preserveLiveExperienceEvidence,
  proposalFingerprint,
  replayForCandidate,
  round4,
  sameSet,
  sanitizeProposalText,
  uniqSorted,
  type CandidateDraft,
  type EpisodeGroup,
  type InboxExperienceDraft,
  type InboxProposalKind,
  type NarrowedPolicyHistoryEntry,
} from './policy-proposal-rules.js';
export {
  DEFAULT_INBOX_PROPOSAL_SNOOZE_DAYS,
  InboxProposalError,
  MAX_INBOX_PROPOSAL_SNOOZE_DAYS,
  MAX_PROPOSAL_ENTRIES,
  MAX_PROPOSAL_RATIONALE_CODE_POINTS,
  MIN_CORRECTION_SUPPORT,
  MIN_INBOX_PROPOSAL_SNOOZE_DAYS,
  SUPPORTED_PROPOSAL_BASE_ACTIONS,
  SUPPORTED_PROPOSAL_PLAYBOOKS,
  assertDraftPolicyNoEscalation,
  inboxAgentPolicySchema,
  inboxExperienceDraftSchema,
  inboxProposalKindSchema,
  resolveExperienceProposalTarget,
  sanitizeProposalText,
  type AssertDraftPolicyNoEscalationInput,
  type ExperienceProposalTarget,
  type InboxExperienceDraft,
  type InboxProposalKind,
} from './policy-proposal-rules.js';
import {
  MAX_INBOX_REPLAY_SAMPLES,
  replayInboxPolicies,
  type InboxReplayReport,
} from './policy-replay.js';
const DAY_MS = 86_400_000;
const MAX_PROPOSAL_FILE_BYTES = 16 * 1024 * 1024;
const MAX_EPISODE_PAGES = 200;
const CORRECTION_ACTIONS = new Set<InboxEpisodeHumanAction>([
  'reject',
  'redirect',
  'undo',
]);
const TERMINAL_STATUSES = new Set<InboxProposalStatus>([
  'dismissed',
  'superseded',
  'rolled_back',
]);
const countSchema = z.int().nonnegative();
const rateSchema = z
  .number()
  .refine((v) => Number.isFinite(v) && v >= 0 && v <= 1);
export const inboxProposalStatusSchema = z.enum([
  'pending',
  'accepted',
  'dismissed',
  'snoozed',
  'superseded',
  'rolled_back',
]);
const replaySummarySchema = z.strictObject({
  id: opaqueId.optional(),
  corpusDigest: opaqueId,
  workspaceIds: z.array(opaqueId).optional(),
  sampleCount: countSchema,
  matchedCount: countSchema,
  eligibleCount: countSchema,
  agreementRate: rateSchema,
  exactActionMatchCount: countSchema,
  falsePositiveCount: countSchema,
  conflictCount: countSchema,
  estimatedHumanDelta: z.int(),
  estimatedCallsSaved: z.int(),
  modeShiftCounts: z.strictObject({
    toOff: countSchema,
    toObserve: countSchema,
    toAssist: countSchema,
    toAutomatic: countSchema,
    unchanged: countSchema,
  }),
  samples: z
    .array(
      z.strictObject({
        episodeId: opaqueId,
        eventKind: opaqueId,
        prSignals: z.array(opaqueId),
        baselineMode: inboxAgentModeSchema,
        candidateMode: inboxAgentModeSchema,
        baselineAllowed: z.boolean(),
        candidateAllowed: z.boolean(),
        humanAction: inboxEpisodeHumanActionSchema,
        verdict: z.enum([
          'agree',
          'disagree',
          'false_positive',
          'conflict',
          'unmatched',
        ]),
      }),
    )
    .max(MAX_INBOX_REPLAY_SAMPLES)
    .optional(),
  computedAt: countSchema,
});
export const inboxPolicyProposalSchema = z
  .strictObject({
    id: opaqueId,
    kind: inboxProposalKindSchema,
    workspaceId: opaqueId,
    status: inboxProposalStatusSchema,
    targetPolicyId: policyId.optional(),
    draftPolicy: inboxAgentPolicySchema.optional(),
    draftExperience: inboxExperienceDraftSchema.optional(),
    rationale: z.string(),
    evidenceEpisodeIds: z.array(opaqueId),
    supportCount: countSchema,
    agreementRate: rateSchema,
    contradictionCount: countSchema,
    replaySummary: replaySummarySchema,
    settingsRevision: countSchema,
    snoozeUntil: countSchema.optional(),
    previousPolicy: inboxAgentPolicySchema.nullable().optional(),
    createdAt: countSchema,
    updatedAt: countSchema,
  })
  .refine((p) => p.updatedAt >= p.createdAt)
  .refine((p) => (p.snoozeUntil === undefined) === (p.status !== 'snoozed'))
  .refine((p) =>
    p.kind === 'experience_candidate'
      ? p.draftExperience !== undefined && p.draftPolicy === undefined
      : p.draftPolicy !== undefined && p.draftExperience === undefined,
  )
  .refine(
    (p) =>
      (p.kind !== 'tighten_policy' && p.kind !== 'update_policy') ||
      p.targetPolicyId !== undefined,
  )
  .refine(
    (p) =>
      (p.status !== 'accepted' && p.status !== 'rolled_back') ||
      p.kind === 'experience_candidate' ||
      p.previousPolicy !== undefined,
  )
  .refine(
    (p) => p.status !== 'rolled_back' || p.kind !== 'experience_candidate',
  );
const proposalSnapshotSchema = z.strictObject({
  version: z.literal(1),
  proposals: z.array(inboxPolicyProposalSchema).max(MAX_PROPOSAL_ENTRIES),
});
export const inboxProposalsFilterSchema = z.strictObject({
  workspaceId: opaqueId.optional(),
  status: inboxProposalStatusSchema.optional(),
});
export const inboxMineProposalsRequestSchema = z.strictObject({
  workspaceIds: z
    .array(opaqueId)
    .min(1)
    .max(200)
    .refine((ids) => new Set(ids).size === ids.length)
    .optional(),
});
export const inboxProposalDecideRequestSchema = z.union([
  z.strictObject({
    settingsRevision: countSchema,
    choice: z.literal('accept'),
    editedPolicy: inboxAgentPolicySchema.optional(),
    expectedReplayId: opaqueId,
  }),
  z.strictObject({
    settingsRevision: countSchema,
    choice: z.literal('dismiss'),
  }),
  z.strictObject({
    settingsRevision: countSchema,
    choice: z.literal('snooze'),
    snoozeDays: z
      .int()
      .min(MIN_INBOX_PROPOSAL_SNOOZE_DAYS)
      .max(MAX_INBOX_PROPOSAL_SNOOZE_DAYS)
      .optional(),
  }),
]);
export const inboxProposalRollbackRequestSchema = z.strictObject({
  settingsRevision: countSchema,
});
export type InboxProposalStatus = z.infer<typeof inboxProposalStatusSchema>;
export type InboxPolicyProposal = z.infer<typeof inboxPolicyProposalSchema>;
export type InboxProposalsFilter = z.input<typeof inboxProposalsFilterSchema>;
export type InboxMineProposalsRequest = z.input<
  typeof inboxMineProposalsRequestSchema
>;
export type InboxProposalDecideRequest = z.input<
  typeof inboxProposalDecideRequestSchema
>;
export type InboxProposalRollbackRequest = z.input<
  typeof inboxProposalRollbackRequestSchema
>;
export interface InboxProposalListResult {
  items: InboxPolicyProposal[];
}
export interface InboxMineProposalsResult {
  created: InboxPolicyProposal[];
  skippedExisting: number;
}
export interface InboxProposalDecideResult {
  proposal: InboxPolicyProposal;
  settingsView?: SettingsView;
}
export interface InboxProposalRollbackResult {
  proposal: InboxPolicyProposal;
  settingsView: SettingsView;
}
export interface InboxProposalRationaleInput {
  readonly kind: InboxProposalKind;
  readonly workspaceId: string;
  readonly targetPolicyId?: string;
  readonly draftPolicy?: Readonly<InboxAgentPolicy>;
  readonly draftExperience?: Readonly<InboxExperienceDraft>;
  readonly deterministicRationale: string;
  readonly supportCount: number;
  readonly agreementRate: number;
  readonly contradictionCount: number;
  readonly replaySummary: Readonly<InboxReplayReport>;
}
export type InboxProposalRationalePolisher = (
  input: InboxProposalRationaleInput,
) => Promise<string | undefined> | string | undefined;
export interface InboxPolicyProposalServiceDeps {
  file: string;
  isWorkspaceVisible: (workspaceId: string) => boolean;
  episodeStore: Pick<InboxEpisodeStore, 'list'>;
  settingsService: Pick<InboxAgentSettingsService, 'current' | 'update'>;
  experienceStore: Pick<InboxExperienceStore, 'upsert' | 'listForWorkspace'> &
    Partial<Pick<InboxExperienceStore, 'delete'>>;
  polishRationale?: InboxProposalRationalePolisher;
  now?: () => number;
}
export function resolveInboxProposalsFilePath(auditFilePath: string): string {
  return auditFilePath.endsWith('.audit.json')
    ? `${auditFilePath.slice(0, -'.audit.json'.length)}.proposals.json`
    : `${auditFilePath}.proposals.json`;
}
function assertPrivateStat(stat: {
  isFile(): boolean;
  nlink: number;
  mode: number;
  uid: number;
}): void {
  const badPerms =
    process.platform !== 'win32' &&
    (Boolean(stat.mode & 0o077) ||
      (process.getuid !== undefined && stat.uid !== process.getuid()));
  if (!stat.isFile() || stat.nlink !== 1 || badPerms) {
    throw new InboxProposalError(503, 'Unsafe inbox proposal store');
  }
}
function assertSafeTargetPath(file: string): void {
  try {
    assertPrivateStat(lstatSync(file));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    if (error instanceof InboxProposalError) throw error;
    throw new InboxProposalError(503, 'Unsafe inbox proposal store');
  }
}

function readExistingSnapshot(file: string): InboxPolicyProposal[] {
  let fd: number | undefined;
  try {
    fd = openSyncNoFollow(file, { nonBlocking: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw new InboxProposalError(503, 'Unsafe or unreadable proposal store');
  }
  try {
    const stat = fstatSync(fd);
    assertPrivateStat(stat);
    if (stat.size === 0 || stat.size > MAX_PROPOSAL_FILE_BYTES) {
      throw new InboxProposalError(503, 'Corrupt inbox proposal store');
    }
    const bytes = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < stat.size) {
      const n = readSync(fd, bytes, offset, stat.size - offset, offset);
      if (n === 0) break;
      offset += n;
    }
    if (offset !== stat.size) {
      throw new InboxProposalError(503, 'Incomplete read of proposal store');
    }
    const parsed = proposalSnapshotSchema.safeParse(
      JSON.parse(bytes.toString('utf8')),
    );
    if (!parsed.success)
      throw new InboxProposalError(503, 'Corrupt inbox proposal store');
    const seen = new Set<string>();
    for (const p of parsed.data.proposals) {
      if (seen.has(p.id))
        throw new InboxProposalError(503, 'Duplicate proposal in store');
      seen.add(p.id);
    }
    return parsed.data.proposals;
  } catch (error) {
    if (error instanceof InboxProposalError) throw error;
    throw new InboxProposalError(503, 'Corrupt inbox proposal store');
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function derivePolicyId(
  parts: unknown[],
  existingIds: ReadonlySet<string>,
): string {
  const base = `learned-${createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 12)}`;
  if (!existingIds.has(base)) return base;
  for (let i = 2; i < 10_000; i++) {
    if (!existingIds.has(`${base}-${i}`)) return `${base}-${i}`;
  }
  return `learned-${randomUUID().slice(0, 12)}`;
}

function buildPositiveCandidate(
  g: EpisodeGroup,
  settings: InboxAgentSettings,
  learning: InboxAgentLearningSettings,
  existingPolicyIds: Set<string>,
  plannedSettings: InboxAgentSettings,
  narrowedHistory: readonly NarrowedPolicyHistoryEntry[],
  workspaceEpisodes: readonly InboxEpisode[],
  lockedTargetIds: ReadonlySet<string>,
): CandidateDraft | undefined {
  if (g.eventKind === 'pr_attention' && g.prSignals.length === 0)
    return undefined;
  const collectVotes = (episodes: readonly InboxEpisode[]) => {
    const votes = new Map<
      string,
      {
        action: InboxAgentAction;
        playbook?: InboxAgentPlaybook;
        episodes: InboxEpisode[];
      }
    >();
    for (const ep of episodes) {
      const ext = extractPositiveAction(ep, settings);
      if (!ext) continue;
      const key = `${ext.action}:${ext.playbook ?? ''}`;
      const b = votes.get(key) ?? { ...ext, episodes: [] };
      b.episodes.push(ep);
      votes.set(key, b);
    }
    const dom = [...votes.values()].sort(
      (a, b) =>
        b.episodes.length - a.episodes.length ||
        cmp(a.action, b.action) ||
        cmp(a.playbook ?? '', b.playbook ?? ''),
    )[0];
    if (!dom) return undefined;
    const supportCount = dom.episodes.length;
    const total = episodes.length;
    const actions: InboxAgentAction[] = [dom.action];
    const playbooks: InboxAgentPlaybook[] =
      dom.action === 'dispatch_playbook' && dom.playbook ? [dom.playbook] : [];
    const desiredMode: InboxAgentMode =
      dom.episodes.every((ep) => ep.proposedMode === 'automatic') &&
      settings.mode === 'automatic' &&
      hasAutoGrant(settings, g.workspaceId, {
        eventKinds: [g.eventKind],
        prSignals: g.prSignals.length ? g.prSignals : undefined,
        allowedActions: actions,
        allowedPlaybooks: playbooks,
      })
        ? 'automatic'
        : minMode('assist', settings.mode);
    return {
      dom,
      actions,
      playbooks,
      desiredMode,
      supportCount,
      total,
      contradictionCount: total - supportCount,
      agreementRate: round4(supportCount / total),
    };
  };
  const choiceKey = (c: {
    dom: { action: InboxAgentAction; playbook?: InboxAgentPlaybook };
    desiredMode: InboxAgentMode;
  }) => `${c.dom.action}:${c.dom.playbook ?? ''}:${c.desiredMode}`;
  let choice = collectVotes(g.episodes);
  if (!choice) return undefined;
  const seenChoices = new Set<string>();
  let stable = false;
  while (!stable) {
    const key = choiceKey(choice);
    if (seenChoices.has(key)) return undefined;
    seenChoices.add(key);
    const cutoff = positiveCutoffForChoice(
      g,
      choice.dom.action,
      choice.dom.playbook,
      choice.desiredMode,
      narrowedHistory,
    );
    const eligibleEpisodes =
      cutoff === undefined
        ? g.episodes
        : g.episodes.filter((ep) => ep.recordedAt > cutoff);
    const next = collectVotes(eligibleEpisodes);
    if (!next) return undefined;
    choice = next;
    if (choiceKey(next) === key) stable = true;
  }
  if (
    choice.supportCount < learning.minPatternSupport ||
    choice.supportCount / choice.total < learning.minAgreementRate
  )
    return undefined;
  const {
    dom,
    actions,
    playbooks,
    desiredMode,
    supportCount,
    total,
    agreementRate,
    contradictionCount,
  } = choice;
  if (
    policyScopeCovers(
      settings,
      g.workspaceId,
      g,
      desiredMode,
      actions,
      playbooks,
    )
  )
    return undefined;
  const evidenceEpisodeIds = dom.episodes
    .map((ep) => ep.id)
    .slice(0, MAX_EXPERIENCE_EVIDENCE_IDS);
  const label = dom.playbook ? `${dom.action} (${dom.playbook})` : dom.action;
  const sig =
    g.eventKind === 'pr_attention' && g.prSignals.length > 0
      ? ` [${g.prSignals.join(', ')}]`
      : '';
  const positiveGroup = { eventKind: g.eventKind, prSignals: g.prSignals };
  for (const updatable of findUpdatablePolicies(
    settings,
    g,
    desiredMode,
    actions,
    playbooks,
  )) {
    if (lockedTargetIds.has(updatable.id)) continue;
    const mergedActions = uniqSorted([...updatable.allowedActions, ...actions]);
    const mergedPbs = uniqSorted([...updatable.allowedPlaybooks, ...playbooks]);
    const mergedSignals =
      g.eventKind === 'pr_attention' &&
      updatable.prSignals !== undefined &&
      g.prSignals.length > 0
        ? uniqSorted([...updatable.prSignals, ...g.prSignals])
        : updatable.prSignals;
    const rawMode =
      modeRank(updatable.mode) >= modeRank(desiredMode)
        ? updatable.mode
        : desiredMode;
    const mode = minMode(
      rawMode === 'automatic' &&
        !hasAutoGrant(settings, g.workspaceId, {
          eventKinds: updatable.eventKinds,
          prSignals: mergedSignals,
          allowedActions: mergedActions,
          allowedPlaybooks: mergedPbs,
        })
        ? 'assist'
        : rawMode,
      settings.mode,
    );
    const draftPolicy: InboxAgentPolicy = {
      ...structuredClone(updatable),
      workspaceIds: [g.workspaceId],
      ...(mergedSignals !== undefined ? { prSignals: mergedSignals } : {}),
      mode,
      allowedActions: mergedActions,
      allowedPlaybooks: mergedPbs,
    };
    if (
      !candidatePolicyActionsAreEffective(
        'update_policy',
        plannedSettings,
        g.workspaceId,
        draftPolicy,
        updatable,
        { actions, playbooks },
        workspaceEpisodes,
      )
    )
      continue;
    return {
      kind: 'update_policy',
      workspaceId: g.workspaceId,
      targetPolicyId: updatable.id,
      draftPolicy,
      deterministicRationale: sanitizeProposalText(
        `Update policy ${updatable.name} to cover ${label} on ${g.eventKind}${sig} (${supportCount}/${total} episodes, ${Math.round(agreementRate * 100)}% agreement).`,
      ),
      evidenceEpisodeIds,
      supportCount,
      agreementRate,
      contradictionCount,
      positiveGroup,
    };
  }
  const id = derivePolicyId(
    [g.workspaceId, g.eventKind, g.prSignals, actions, playbooks],
    existingPolicyIds,
  );
  const draftPolicy: InboxAgentPolicy = {
    id,
    name: sanitizeProposalText(`Learned ${g.eventKind}${sig}: ${label}`, 128),
    enabled: true,
    workspaceIds: [g.workspaceId],
    eventKinds: [g.eventKind],
    ...(g.eventKind === 'pr_attention' && g.prSignals.length > 0
      ? { prSignals: [...g.prSignals] }
      : {}),
    instructions: '',
    mode: desiredMode,
    allowedActions: actions,
    allowedPlaybooks: playbooks,
  };
  if (
    !candidatePolicyActionsAreEffective(
      'create_policy',
      plannedSettings,
      g.workspaceId,
      draftPolicy,
      undefined,
      undefined,
      workspaceEpisodes,
    )
  )
    return undefined;
  return {
    kind: 'create_policy',
    workspaceId: g.workspaceId,
    draftPolicy,
    deterministicRationale: sanitizeProposalText(
      `Create ${desiredMode} policy for ${g.eventKind}${sig} allowing ${label} based on ${supportCount}/${total} consistent episodes (${Math.round(agreementRate * 100)}% agreement).`,
    ),
    evidenceEpisodeIds,
    supportCount,
    agreementRate,
    contradictionCount,
    positiveGroup,
  };
}

function collectWorkspaceCandidates(
  ws: string,
  settings: InboxAgentSettings,
  learning: InboxAgentLearningSettings,
  episodes: readonly InboxEpisode[],
  existingPolicyIds: Set<string>,
  nowMs: number,
  isWorkspaceVisible: (workspaceId: string) => boolean,
  consumedByPolicy: ReadonlyMap<string, ReadonlySet<string>>,
  plannedPolicies: readonly InboxAgentPolicy[] = settings.policies,
  dismissedFps: ReadonlySet<string> = new Set(),
  narrowedHistory: readonly NarrowedPolicyHistoryEntry[] = [],
  lockedTightenIds: ReadonlySet<string> = new Set(),
) {
  type CandidateEntry = {
    draft: CandidateDraft;
    replayReport: InboxReplayReport;
    workspaceEpisodes: readonly InboxEpisode[];
  };
  const groups = groupEpisodes(episodes);
  const enabledPolicies = settings.policies
    .filter((p) => p.enabled && p.workspaceIds.includes(ws))
    .sort((a, b) => cmp(a.id, b.id));
  const baseExistingIds = new Set(existingPolicyIds);
  const excludedFps = new Set<string>();
  // Final revalidation drops must not influence earlier tightening choices.
  for (let pass = 0; pass < 16; pass++) {
    const out: CandidateEntry[] = [];
    const passExistingIds = new Set(baseExistingIds);
    const tightenLocked = new Set(lockedTightenIds);
    const plannedSettings: InboxAgentSettings = {
      ...settings,
      policies: structuredClone([...plannedPolicies]),
    };
    const planPolicyUpdate = (draftPolicy: InboxAgentPolicy) => {
      plannedSettings.policies = plannedSettings.policies.map((policy) =>
        policy.id === draftPolicy.id ? structuredClone(draftPolicy) : policy,
      );
    };
    const push = (draft: CandidateDraft): boolean => {
      if (excludedFps.has(proposalFingerprint(draft))) return false;
      out.push({
        draft,
        replayReport: replayForCandidate(settings, draft, episodes, nowMs),
        workspaceEpisodes: episodes,
      });
      return true;
    };
    for (const g of groups) {
      const corrections = g.episodes
        .filter((ep) => CORRECTION_ACTIONS.has(ep.humanAction))
        .filter(
          (ep) =>
            ep.policyIds.length === 0 ||
            ep.policyIds.some((pid) => !consumedByPolicy.get(pid)?.has(ep.id)),
        );
      let emitted = false;
      if (corrections.length >= MIN_CORRECTION_SUPPORT) {
        for (const pol of enabledPolicies) {
          if (
            !pol.eventKinds.includes(g.eventKind) ||
            (g.eventKind === 'pr_attention' &&
              pol.prSignals &&
              !g.prSignals.some((s) => pol.prSignals?.includes(s)))
          )
            continue;
          const polCorr = corrections.filter(
            (ep) =>
              ep.policyIds.includes(pol.id) &&
              !consumedByPolicy.get(pol.id)?.has(ep.id) &&
              correctionRelevantToPolicy(ep, pol),
          );
          if (polCorr.length < MIN_CORRECTION_SUPPORT) continue;
          const pos = g.episodes.filter(
            (ep) =>
              ep.policyIds.includes(pol.id) &&
              (ep.humanAction === 'accept' ||
                ep.humanAction === 'manual_archive'),
          ).length;
          const tightenDraft = buildTightenCandidate(
            g,
            pol,
            polCorr,
            pos,
            settings,
            plannedSettings,
            isWorkspaceVisible,
            episodes,
          );
          const pushed = push(tightenDraft);
          if (
            pushed &&
            tightenDraft.kind === 'tighten_policy' &&
            tightenDraft.draftPolicy &&
            !dismissedFps.has(proposalFingerprint(tightenDraft))
          ) {
            planPolicyUpdate(tightenDraft.draftPolicy);
            if (tightenDraft.targetPolicyId)
              tightenLocked.add(tightenDraft.targetPolicyId);
          }
          emitted = true;
        }
        if (!emitted) {
          const fallbackCorrections = corrections.filter(
            (ep) =>
              ep.policyIds.length === 0 ||
              ep.policyIds.every(
                (pid) => !consumedByPolicy.get(pid)?.has(ep.id),
              ),
          );
          if (fallbackCorrections.length >= MIN_CORRECTION_SUPPORT) {
            const pos = g.episodes.filter(
              (ep) =>
                ep.humanAction === 'accept' ||
                ep.humanAction === 'manual_archive',
            ).length;
            push(
              buildExperienceCandidate(
                g,
                fallbackCorrections,
                pos,
                `Detected ${fallbackCorrections.length} repeated operator corrections for ${g.eventKind} without a specific enabled policy; proposing workspace experience guidance.`,
              ),
            );
            emitted = true;
          }
        }
      }
      if (emitted) continue;
      const posDraft = buildPositiveCandidate(
        g,
        settings,
        learning,
        passExistingIds,
        plannedSettings,
        narrowedHistory,
        episodes,
        tightenLocked,
      );
      if (posDraft) {
        const pushed = push(posDraft);
        if (
          pushed &&
          posDraft.kind === 'create_policy' &&
          posDraft.draftPolicy
        ) {
          passExistingIds.add(posDraft.draftPolicy.id);
        }
        if (
          pushed &&
          posDraft.draftPolicy &&
          !dismissedFps.has(proposalFingerprint(posDraft))
        ) {
          if (posDraft.kind === 'create_policy') {
            plannedSettings.policies.push(
              structuredClone(posDraft.draftPolicy),
            );
          } else if (posDraft.kind === 'update_policy') {
            planPolicyUpdate(posDraft.draftPolicy);
          }
        }
      }
    }
    const kept: CandidateEntry[] = [];
    const droppedFps = new Set<string>();
    for (const entry of out) {
      const { draft } = entry;
      if (
        !draft.draftPolicy ||
        dismissedFps.has(proposalFingerprint(draft)) ||
        (draft.kind !== 'create_policy' && draft.kind !== 'update_policy')
      ) {
        kept.push(entry);
        continue;
      }
      const target =
        draft.kind === 'update_policy'
          ? settings.policies.find(
              (policy) => policy.id === draft.targetPolicyId,
            )
          : undefined;
      if (
        draft.kind === 'update_policy' &&
        draft.targetPolicyId &&
        tightenLocked.has(draft.targetPolicyId)
      ) {
        droppedFps.add(proposalFingerprint(draft));
        continue;
      }
      if (
        !candidatePolicyActionsAreEffective(
          draft.kind,
          plannedSettings,
          draft.workspaceId,
          draft.draftPolicy,
          target,
          undefined,
          episodes,
        )
      ) {
        droppedFps.add(proposalFingerprint(draft));
        continue;
      }
      kept.push(entry);
    }
    if (droppedFps.size === 0) {
      for (const id of passExistingIds) existingPolicyIds.add(id);
      return kept;
    }
    for (const fp of droppedFps) excludedFps.add(fp);
  }
  return [];
}

const compareProposals = (a: InboxPolicyProposal, b: InboxPolicyProposal) =>
  b.updatedAt - a.updatedAt || b.createdAt - a.createdAt || cmp(a.id, b.id);

function parseOrThrow<T>(schema: z.ZodType<T>, input: unknown, msg: string): T {
  const parsed = schema.safeParse(input);
  if (!parsed.success) throw new InboxProposalError(400, msg);
  return parsed.data;
}

function mapDependencyError(error: unknown): never {
  if (error instanceof InboxProposalError) throw error;
  if (
    error instanceof InboxAgentSettingsError ||
    error instanceof InboxEpisodeError ||
    error instanceof ExperienceStoreError
  ) {
    throw new InboxProposalError(error.status, error.message);
  }
  throw new InboxProposalError(503, 'Inbox learning proposals unavailable');
}

export function createInboxPolicyProposalService(
  deps: InboxPolicyProposalServiceDeps,
) {
  const getNow = deps.now ?? Date.now;
  let rows = new Map<string, InboxPolicyProposal>(
    readExistingSnapshot(deps.file).map((p) => [p.id, p]),
  );
  function persist(next: Map<string, InboxPolicyProposal>): void {
    assertSafeTargetPath(deps.file);
    if (next.size > MAX_PROPOSAL_ENTRIES) {
      const droppable = [...next.values()]
        .filter((p) => TERMINAL_STATUSES.has(p.status))
        .sort((a, b) => a.updatedAt - b.updatedAt || cmp(a.id, b.id));
      for (const p of droppable.slice(0, next.size - MAX_PROPOSAL_ENTRIES))
        next.delete(p.id);
      if (next.size > MAX_PROPOSAL_ENTRIES) {
        throw new InboxProposalError(503, 'Inbox proposal capacity exceeded');
      }
    }
    const payload = JSON.stringify({
      version: 1,
      proposals: [...next.values()],
    });
    if (Buffer.byteLength(payload) > MAX_PROPOSAL_FILE_BYTES) {
      throw new InboxProposalError(503, 'Inbox proposal capacity exceeded');
    }
    try {
      mkdirSync(dirname(deps.file), { recursive: true, mode: 0o700 });
      atomicWriteFileSync(deps.file, payload, {
        mode: 0o600,
        forceMode: true,
        noFollow: true,
      });
    } catch (error) {
      if (error instanceof InboxProposalError) throw error;
      throw new InboxProposalError(503, 'Failed to persist inbox proposals');
    }
  }
  function saveProposal(updated: InboxPolicyProposal): InboxPolicyProposal {
    const next = new Map(rows).set(updated.id, updated);
    persist(next);
    rows = next;
    return structuredClone(updated);
  }
  function readSettings(tolerateAuth: boolean): SettingsView | undefined {
    try {
      return deps.settingsService.current();
    } catch (error) {
      if (
        tolerateAuth &&
        error instanceof InboxAgentSettingsError &&
        error.status === 403
      ) {
        return undefined;
      }
      mapDependencyError(error);
    }
  }
  function isPendingValid(
    p: InboxPolicyProposal,
    view: SettingsView | undefined,
  ): boolean {
    if (!deps.isWorkspaceVisible(p.workspaceId)) return false;
    if (!view) return true;
    const cfg = view.settings;
    if (!cfg.workspaceIds.includes(p.workspaceId)) return false;
    if (p.kind === 'experience_candidate')
      return p.draftExperience !== undefined;
    if (!p.draftPolicy) return false;
    let targetPolicy: InboxAgentPolicy | undefined;
    if (p.kind === 'create_policy') {
      if (cfg.policies.some((pol) => pol.id === p.draftPolicy!.id))
        return false;
    } else {
      targetPolicy = cfg.policies.find((pol) => pol.id === p.targetPolicyId);
      if (
        !targetPolicy ||
        !targetPolicy.enabled ||
        !isSingleWs(targetPolicy, p.workspaceId) ||
        (p.previousPolicy !== undefined &&
          !isDeepStrictEqual(p.previousPolicy, targetPolicy))
      ) {
        return false;
      }
    }
    try {
      assertDraftPolicyNoEscalation({
        kind: p.kind,
        workspaceId: p.workspaceId,
        draftPolicy: p.draftPolicy,
        currentSettings: cfg,
        isWorkspaceVisible: deps.isWorkspaceVisible,
        targetPolicy,
      });
      return true;
    } catch {
      return false;
    }
  }
  function reconcileWithView(view: SettingsView | undefined, mode?: 'preview') {
    const nowMs = getNow();
    let wokenCount = 0;
    let supersededCount = 0;
    const next = new Map(rows);
    for (const [id, proposal] of rows.entries()) {
      let cur = proposal;
      if (
        cur.status === 'snoozed' &&
        cur.snoozeUntil !== undefined &&
        cur.snoozeUntil <= nowMs
      ) {
        const { snoozeUntil: _s, ...rest } = cur;
        cur = {
          ...rest,
          status: 'pending',
          updatedAt: Math.max(cur.updatedAt, nowMs),
        };
        wokenCount++;
      }
      if (
        (cur.status === 'pending' || cur.status === 'snoozed') &&
        !isPendingValid(cur, view)
      ) {
        const { snoozeUntil: _s, ...rest } = cur;
        cur = {
          ...rest,
          status: 'superseded',
          updatedAt: Math.max(cur.updatedAt, nowMs),
        };
        supersededCount++;
      }
      if (cur !== proposal) next.set(id, cur);
    }
    if (mode !== 'preview' && (wokenCount > 0 || supersededCount > 0)) {
      persist(next);
      rows = next;
    }
    return { next, counts: { wokenCount, supersededCount } };
  }
  function requireVisible(rawId: string, mode?: 'preview') {
    const id = parseOrThrow(opaqueId, rawId, 'Invalid proposal id');
    const view = readSettings(true);
    const proposal = reconcileWithView(view, mode).next.get(id);
    if (!proposal || !deps.isWorkspaceVisible(proposal.workspaceId)) {
      throw new InboxProposalError(404, 'Inbox proposal not found');
    }
    return { proposal, view };
  }
  function commitSettingsAndProposal(
    activeView: SettingsView,
    expectedRevision: number,
    nextSettings: InboxAgentSettings,
    buildProposal: (updatedView: SettingsView) => InboxPolicyProposal,
  ) {
    if (expectedRevision !== activeView.revision) {
      throw new InboxProposalError(409, 'Inbox Agent settings changed');
    }
    assertSafeTargetPath(deps.file);
    let updatedView: SettingsView;
    try {
      updatedView = deps.settingsService.update({
        revision: expectedRevision,
        settings: nextSettings,
      });
    } catch (error) {
      mapDependencyError(error);
    }
    try {
      return {
        proposal: saveProposal(buildProposal(updatedView)),
        settingsView: structuredClone(updatedView),
      };
    } catch (persistError) {
      try {
        deps.settingsService.update({
          revision: updatedView.revision,
          settings: activeView.settings,
        });
      } catch {
        // Best-effort compensating revert when proposal persistence fails.
      }
      mapDependencyError(persistError);
    }
  }
  function loadEpisodes(workspaceId: string): InboxEpisode[] {
    const episodes: InboxEpisode[] = [];
    let cursor: string | undefined;
    for (let i = 0; i < MAX_EPISODE_PAGES; i++) {
      let page: ReturnType<Pick<InboxEpisodeStore, 'list'>['list']>;
      try {
        page = deps.episodeStore.list({
          workspaceId,
          limit: MAX_INBOX_EPISODE_PAGE_LIMIT,
          ...(cursor !== undefined ? { cursor } : {}),
        });
      } catch (error) {
        mapDependencyError(error);
      }
      episodes.push(...page.items);
      if (!page.nextCursor) break;
      cursor = page.nextCursor;
    }
    return episodes;
  }
  async function resolveRationale(
    draft: CandidateDraft,
    replayReport: InboxReplayReport,
  ): Promise<string> {
    if (!deps.polishRationale) return draft.deterministicRationale;
    try {
      const polished = await deps.polishRationale(
        structuredClone({
          kind: draft.kind,
          workspaceId: draft.workspaceId,
          targetPolicyId: draft.targetPolicyId,
          draftPolicy: draft.draftPolicy,
          draftExperience: draft.draftExperience,
          deterministicRationale: draft.deterministicRationale,
          supportCount: draft.supportCount,
          agreementRate: draft.agreementRate,
          contradictionCount: draft.contradictionCount,
          replaySummary: replayReport,
        }),
      );
      const cleaned = sanitizeProposalText(polished);
      return cleaned.length > 0 ? cleaned : draft.deterministicRationale;
    } catch {
      return draft.deterministicRationale;
    }
  }
  return {
    reconcile: () => reconcileWithView(readSettings(true)).counts,
    list(filter: unknown = {}, mode?: 'preview'): InboxProposalListResult {
      const { workspaceId, status } = parseOrThrow(
        inboxProposalsFilterSchema,
        filter,
        'Invalid proposal filter',
      );
      if (workspaceId !== undefined && !deps.isWorkspaceVisible(workspaceId)) {
        throw new InboxProposalError(403, 'Workspace not authorized');
      }
      const { next } = reconcileWithView(readSettings(true), mode);
      const items: InboxPolicyProposal[] = [];
      for (const p of next.values()) {
        if (!deps.isWorkspaceVisible(p.workspaceId)) continue;
        if (workspaceId !== undefined && p.workspaceId !== workspaceId)
          continue;
        if (status !== undefined && p.status !== status) continue;
        items.push(structuredClone(p));
      }
      return { items: items.sort(compareProposals) };
    },
    get(rawId: string, mode?: 'preview'): InboxPolicyProposal {
      return structuredClone(requireVisible(rawId, mode).proposal);
    },
    async mine(rawRequest: unknown = {}): Promise<InboxMineProposalsResult> {
      const req = parseOrThrow(
        inboxMineProposalsRequestSchema,
        rawRequest,
        'Invalid mine request',
      );
      let view = readSettings(false)!;
      let learning = resolveInboxAgentLearningSettings(view.settings);
      if (!learning.enabled)
        throw new InboxProposalError(403, 'Inbox learning is disabled');
      const authorizedSet = new Set(
        view.settings.workspaceIds.filter(
          (ws) => view.workspaceIds.includes(ws) && deps.isWorkspaceVisible(ws),
        ),
      );
      if (req.workspaceIds?.some((ws) => !authorizedSet.has(ws))) {
        throw new InboxProposalError(403, 'Workspace not authorized');
      }
      const scopedWorkspaces = uniqSorted(
        req.workspaceIds ?? [...authorizedSet],
      );
      reconcileWithView(view);
      const nowMs = getNow();
      const planningEpisodes = new Map<string, readonly InboxEpisode[]>();
      const episodesFor = (ws: string): readonly InboxEpisode[] => {
        let list = planningEpisodes.get(ws);
        if (!list) {
          list = loadEpisodes(ws);
          planningEpisodes.set(ws, list);
        }
        return list;
      };
      const cleaned = new Map(rows);
      let staleSuperseded = false;
      for (const proposal of rows.values()) {
        if (
          (proposal.status !== 'pending' && proposal.status !== 'snoozed') ||
          !scopedWorkspaces.includes(proposal.workspaceId)
        )
          continue;
        const kind = proposal.kind;
        let stale = false;
        if (kind === 'experience_candidate') {
          const ids = proposal.draftExperience
            ? experienceEvidenceIds(
                proposal.draftExperience,
                proposal.evidenceEpisodeIds,
              )
            : proposal.evidenceEpisodeIds;
          const live = new Set(
            episodesFor(proposal.workspaceId).map((episode) => episode.id),
          );
          stale = ids.length === 0 || ids.some((id) => !live.has(id));
        } else if (proposal.draftPolicy) {
          const episodes = episodesFor(proposal.workspaceId);
          const live = new Set(episodes.map((episode) => episode.id));
          stale =
            proposal.evidenceEpisodeIds.length === 0 ||
            proposal.evidenceEpisodeIds.some((id) => !live.has(id));
          if (!stale) {
            const targetPolicy =
              kind === 'create_policy'
                ? undefined
                : view.settings.policies.find(
                    (policy) => policy.id === proposal.targetPolicyId,
                  );
            if (kind !== 'create_policy' && !targetPolicy) stale = true;
            else {
              try {
                assertDraftPolicyNoEscalation({
                  kind,
                  workspaceId: proposal.workspaceId,
                  draftPolicy: proposal.draftPolicy,
                  currentSettings: view.settings,
                  isWorkspaceVisible: deps.isWorkspaceVisible,
                  targetPolicy,
                  episodes,
                });
              } catch {
                stale = true;
              }
            }
          }
        }
        if (stale) {
          const { snoozeUntil: _s, ...rest } = proposal;
          cleaned.set(proposal.id, {
            ...rest,
            status: 'superseded',
            updatedAt: Math.max(proposal.updatedAt, nowMs),
          });
          staleSuperseded = true;
        }
      }
      if (staleSuperseded) {
        persist(cleaned);
        rows = cleaned;
      }
      const activeSignature = () =>
        [...rows.values()]
          .filter(
            (p) =>
              (p.status === 'pending' || p.status === 'snoozed') &&
              scopedWorkspaces.includes(p.workspaceId),
          )
          .map((p) => `${p.id}:${p.status}:${proposalFingerprint(p)}`)
          .sort()
          .join('\n');
      for (let attempt = 0; attempt < 3; attempt++) {
        planningEpisodes.clear();
        const tightened = new Map(rows);
        let tightenSuperseded = false;
        for (const proposal of rows.values()) {
          if (
            proposal.kind !== 'tighten_policy' ||
            (proposal.status !== 'pending' && proposal.status !== 'snoozed') ||
            !proposal.draftPolicy ||
            !proposal.targetPolicyId ||
            !scopedWorkspaces.includes(proposal.workspaceId)
          )
            continue;
          const target = view.settings.policies.find(
            (policy) => policy.id === proposal.targetPolicyId,
          );
          if (
            !target ||
            !target.enabled ||
            !isSingleWs(target, proposal.workspaceId) ||
            (proposal.previousPolicy !== undefined &&
              !isDeepStrictEqual(proposal.previousPolicy, target))
          ) {
            continue;
          }
          try {
            assertDraftPolicyNoEscalation({
              kind: 'tighten_policy',
              workspaceId: proposal.workspaceId,
              draftPolicy: proposal.draftPolicy,
              currentSettings: view.settings,
              isWorkspaceVisible: deps.isWorkspaceVisible,
              targetPolicy: target,
              episodes: episodesFor(proposal.workspaceId),
            });
          } catch {
            const { snoozeUntil: _s, ...rest } = proposal;
            tightened.set(proposal.id, {
              ...rest,
              status: 'superseded',
              updatedAt: Math.max(proposal.updatedAt, nowMs),
            });
            tightenSuperseded = true;
          }
        }
        if (tightenSuperseded) {
          persist(tightened);
          rows = tightened;
        }
        const planningSignature = activeSignature();
        const consumedByPolicy = new Map<string, Set<string>>();
        const narrowedHistory: NarrowedPolicyHistoryEntry[] = [];
        for (const proposal of rows.values()) {
          if (
            proposal.targetPolicyId &&
            (proposal.kind === 'tighten_policy' ||
              proposal.kind === 'update_policy')
          ) {
            if (
              proposal.status === 'accepted' ||
              proposal.status === 'rolled_back'
            ) {
              const consumed =
                consumedByPolicy.get(proposal.targetPolicyId) ??
                new Set<string>();
              for (const id of proposal.evidenceEpisodeIds) consumed.add(id);
              consumedByPolicy.set(proposal.targetPolicyId, consumed);
            }
            if (
              proposal.status === 'accepted' &&
              proposal.previousPolicy &&
              proposal.draftPolicy &&
              policyNarrowed(proposal.previousPolicy, proposal.draftPolicy)
            ) {
              narrowedHistory.push({
                workspaceId: proposal.workspaceId,
                updatedAt: proposal.updatedAt,
                previousPolicy: proposal.previousPolicy,
                nextPolicy: proposal.draftPolicy,
              });
            }
          }
        }
        const dismissedFps = effectiveDismissedFingerprints(
          rows.values(),
          scopedWorkspaces,
          episodesFor,
        );
        const existingIds = new Set(view.settings.policies.map((p) => p.id));
        const plannedPolicies = structuredClone(view.settings.policies);
        const lockedTightenTargets = new Set(
          [...rows.values()]
            .filter(
              (p) =>
                (p.status === 'pending' || p.status === 'snoozed') &&
                p.kind === 'tighten_policy' &&
                p.targetPolicyId &&
                scopedWorkspaces.includes(p.workspaceId),
            )
            .map((p) => p.targetPolicyId!),
        );
        for (const proposal of [...rows.values()].sort((a, b) =>
          cmp(a.id, b.id),
        )) {
          if (
            (proposal.status === 'pending' || proposal.status === 'snoozed') &&
            proposal.draftPolicy &&
            (proposal.kind === 'create_policy' ||
              proposal.kind === 'update_policy' ||
              proposal.kind === 'tighten_policy')
          ) {
            if (proposal.kind === 'create_policy') {
              plannedPolicies.push(structuredClone(proposal.draftPolicy));
            } else {
              plannedPolicies.splice(
                0,
                plannedPolicies.length,
                ...plannedPolicies.map((policy) =>
                  policy.id === proposal.targetPolicyId
                    ? structuredClone(proposal.draftPolicy!)
                    : policy,
                ),
              );
            }
          }
        }
        const candidates = scopedWorkspaces.flatMap((ws) =>
          collectWorkspaceCandidates(
            ws,
            view.settings,
            learning,
            episodesFor(ws),
            existingIds,
            nowMs,
            deps.isWorkspaceVisible,
            consumedByPolicy,
            plannedPolicies,
            dismissedFps,
            narrowedHistory,
            lockedTightenTargets,
          ),
        );
        const rationales = await Promise.all(
          candidates.map((c) => resolveRationale(c.draft, c.replayReport)),
        );
        // Re-verify live settings after optional async polishing so concurrent changes cannot escalate.
        const commitView = readSettings(false)!;
        const cfg = commitView.settings;
        const liveLearning = resolveInboxAgentLearningSettings(cfg);
        if (!liveLearning.enabled) {
          throw new InboxProposalError(403, 'Inbox learning is disabled');
        }
        if (!isDeepStrictEqual(learning, liveLearning))
          return { created: [], skippedExisting: 0 };
        reconcileWithView(commitView);
        if (activeSignature() !== planningSignature) {
          if (attempt < 2) {
            if (!liveLearning.enabled) {
              throw new InboxProposalError(403, 'Inbox learning is disabled');
            }
            if (!isDeepStrictEqual(learning, liveLearning))
              return { created: [], skippedExisting: 0 };
            view = commitView;
            learning = liveLearning;
            continue;
          }
          return { created: [], skippedExisting: 0 };
        }
        const commitEpisodesByWorkspace = new Map<
          string,
          readonly InboxEpisode[]
        >();
        const commitEpisodesFor = (ws: string): readonly InboxEpisode[] => {
          let list = commitEpisodesByWorkspace.get(ws);
          if (!list) {
            list = loadEpisodes(ws);
            commitEpisodesByWorkspace.set(ws, list);
          }
          return list;
        };
        const liveDismissedFps = effectiveDismissedFingerprints(
          rows.values(),
          scopedWorkspaces,
          commitEpisodesFor,
        );
        const existingActiveFps = new Set(
          [...rows.values()]
            .filter(
              (p) =>
                p.status === 'pending' ||
                p.status === 'snoozed' ||
                (p.status === 'dismissed' &&
                  liveDismissedFps.has(proposalFingerprint(p))),
            )
            .map(proposalFingerprint),
        );
        const batchFps = new Set<string>();
        const changed = commitView.revision !== view.revision;
        const commitNow = getNow();
        const next = new Map(rows);
        const created: InboxPolicyProposal[] = [];
        let skippedExisting = 0;
        let stateChanged = false;
        for (const [i, candidate] of candidates.entries()) {
          const { draft, workspaceEpisodes } = candidate;
          let { replayReport } = candidate;
          const fp = proposalFingerprint(draft);
          let targetSnapshot: InboxAgentPolicy | undefined;
          let liveExperienceEntries:
            | readonly InboxExperienceEntry[]
            | undefined;
          const liveEpisodes = commitEpisodesFor(draft.workspaceId);
          const liveIds = new Set(liveEpisodes.map((episode) => episode.id));
          const requiredEvidence =
            draft.kind === 'experience_candidate'
              ? [
                  ...draft.evidenceEpisodeIds,
                  ...(draft.draftExperience?.evidenceEpisodeIds ?? []),
                ]
              : draft.evidenceEpisodeIds;
          if (
            requiredEvidence.length === 0 ||
            requiredEvidence.some((id) => !liveIds.has(id))
          )
            continue;
          if (draft.kind !== 'experience_candidate') {
            if (!draft.draftPolicy) continue;
            const target = cfg.policies.find(
              (p) => p.id === draft.targetPolicyId,
            );
            targetSnapshot = target;
            if (
              changed &&
              draft.targetPolicyId &&
              !isDeepStrictEqual(
                target,
                view.settings.policies.find(
                  (p) => p.id === draft.targetPolicyId,
                ),
              )
            )
              continue;
            if (
              changed &&
              draft.positiveGroup &&
              policyScopeCovers(
                cfg,
                draft.workspaceId,
                draft.positiveGroup,
                draft.draftPolicy.mode,
                draft.draftPolicy.allowedActions,
                draft.draftPolicy.allowedPlaybooks,
              )
            ) {
              continue;
            }
            try {
              assertDraftPolicyNoEscalation({
                kind: draft.kind,
                workspaceId: draft.workspaceId,
                draftPolicy: draft.draftPolicy,
                currentSettings: cfg,
                isWorkspaceVisible: deps.isWorkspaceVisible,
                targetPolicy: target,
                episodes: liveEpisodes,
              });
            } catch {
              continue;
            }
          } else {
            const de = draft.draftExperience;
            if (!de) continue;
            if (
              !deps.isWorkspaceVisible(draft.workspaceId) ||
              !cfg.workspaceIds.includes(draft.workspaceId)
            ) {
              continue;
            }
            liveExperienceEntries = deps.experienceStore.listForWorkspace(
              draft.workspaceId,
            );
            const contentEntry = liveExperienceEntries.find((entry) =>
              experienceContentMatches(entry, de, draft.workspaceId),
            );
            const evidence = preserveLiveExperienceEvidence(
              de,
              draft.evidenceEpisodeIds,
              contentEntry,
              liveIds,
            );
            draft.draftExperience = { ...de, evidenceEpisodeIds: evidence };
            draft.evidenceEpisodeIds = evidence;
            const adjusted = draft.draftExperience!;
            const duplicate = liveExperienceEntries.some(
              (entry) =>
                experienceContentMatches(entry, adjusted, draft.workspaceId) &&
                sameSet(entry.evidenceEpisodeIds, evidence),
            );
            if (duplicate) {
              if (!liveDismissedFps.has(fp)) {
                const active = [...rows.values()].filter(
                  (p) =>
                    (p.status === 'pending' || p.status === 'snoozed') &&
                    proposalFingerprint(p) === fp,
                );
                const canSupersede =
                  active.length > 0 &&
                  active.every(
                    (old) =>
                      old.kind === 'experience_candidate' &&
                      experienceCandidateSupersedesProposal(
                        adjusted,
                        evidence,
                        liveExperienceEntries!,
                        draft.workspaceId,
                        old,
                        liveIds,
                      ),
                  );
                if (canSupersede) {
                  for (const old of active) {
                    const { snoozeUntil: _s, ...rest } = old;
                    next.set(old.id, {
                      ...rest,
                      status: 'superseded',
                      updatedAt: Math.max(old.updatedAt, commitNow),
                    });
                  }
                  stateChanged = true;
                }
              }
              skippedExisting++;
              continue;
            }
          }
          if (batchFps.has(fp)) {
            continue;
          }
          batchFps.add(fp);
          if (existingActiveFps.has(fp)) {
            if (draft.kind === 'experience_candidate') {
              const experienceDraft = draft.draftExperience!;
              const evidence = experienceEvidenceIds(
                experienceDraft,
                draft.evidenceEpisodeIds,
              );
              const active = [...rows.values()].filter(
                (p) =>
                  (p.status === 'pending' || p.status === 'snoozed') &&
                  proposalFingerprint(p) === fp,
              );
              const entries =
                liveExperienceEntries ??
                deps.experienceStore.listForWorkspace(draft.workspaceId);
              const canSupersede =
                !liveDismissedFps.has(fp) &&
                active.length > 0 &&
                active.every(
                  (old) =>
                    old.kind === 'experience_candidate' &&
                    experienceCandidateSupersedesProposal(
                      experienceDraft,
                      evidence,
                      entries,
                      draft.workspaceId,
                      old,
                      liveIds,
                    ),
                );
              if (canSupersede) {
                for (const old of active) {
                  const { snoozeUntil: _s, ...rest } = old;
                  next.set(old.id, {
                    ...rest,
                    status: 'superseded',
                    updatedAt: Math.max(old.updatedAt, commitNow),
                  });
                }
              } else {
                skippedExisting++;
                continue;
              }
            } else {
              skippedExisting++;
              continue;
            }
          }
          if (changed) {
            replayReport = replayForCandidate(
              cfg,
              draft,
              workspaceEpisodes,
              commitNow,
            );
          }
          const proposal = inboxPolicyProposalSchema.parse({
            id: `prop-${randomUUID()}`,
            kind: draft.kind,
            workspaceId: draft.workspaceId,
            status: 'pending',
            ...(draft.targetPolicyId !== undefined
              ? { targetPolicyId: draft.targetPolicyId }
              : {}),
            ...(draft.draftPolicy !== undefined
              ? { draftPolicy: structuredClone(draft.draftPolicy) }
              : {}),
            ...(draft.draftExperience !== undefined
              ? { draftExperience: structuredClone(draft.draftExperience) }
              : {}),
            ...(targetSnapshot !== undefined
              ? { previousPolicy: structuredClone(targetSnapshot) }
              : {}),
            rationale: rationales[i]!,
            evidenceEpisodeIds: [...draft.evidenceEpisodeIds],
            supportCount: draft.supportCount,
            agreementRate: draft.agreementRate,
            contradictionCount: draft.contradictionCount,
            replaySummary: replayReport,
            settingsRevision: commitView.revision,
            createdAt: commitNow,
            updatedAt: commitNow,
          });
          next.set(proposal.id, proposal);
          created.push(structuredClone(proposal));
        }
        if (created.length > 0 || stateChanged) {
          persist(next);
          rows = next;
        }
        return { created, skippedExisting };
      }
      return { created: [], skippedExisting: 0 };
    },
    decide(rawId: string, rawRequest: unknown): InboxProposalDecideResult {
      const req = parseOrThrow(
        inboxProposalDecideRequestSchema,
        rawRequest,
        'Invalid proposal decision request',
      );
      const { proposal: existing, view } = requireVisible(rawId);
      if (existing.status !== 'pending') {
        throw new InboxProposalError(
          409,
          'Inbox proposal is no longer pending',
        );
      }
      const activeView = view ?? readSettings(false)!;
      const cfg = activeView.settings;
      const nowMs = getNow();
      const { snoozeUntil: _s, ...rest } = existing;
      if (req.choice === 'dismiss' || req.choice === 'snooze') {
        if (req.settingsRevision !== activeView.revision) {
          throw new InboxProposalError(409, 'Inbox Agent settings changed');
        }
        return {
          proposal: saveProposal(
            inboxPolicyProposalSchema.parse(
              req.choice === 'dismiss'
                ? {
                    ...rest,
                    status: 'dismissed',
                    updatedAt: Math.max(existing.updatedAt, nowMs),
                  }
                : {
                    ...rest,
                    status: 'snoozed',
                    snoozeUntil:
                      nowMs +
                      (req.snoozeDays ?? DEFAULT_INBOX_PROPOSAL_SNOOZE_DAYS) *
                        DAY_MS,
                    updatedAt: Math.max(existing.updatedAt, nowMs),
                  },
            ),
          ),
        };
      }
      if (existing.kind === 'experience_candidate') {
        if (req.editedPolicy !== undefined) {
          throw new InboxProposalError(
            400,
            'editedPolicy is not allowed for experience proposals',
          );
        }
        const de = existing.draftExperience;
        if (!de)
          throw new InboxProposalError(503, 'Corrupt experience proposal');
        if (
          !deps.isWorkspaceVisible(existing.workspaceId) ||
          !cfg.workspaceIds.includes(existing.workspaceId)
        ) {
          throw new InboxProposalError(403, 'Workspace not authorized');
        }
        if (req.settingsRevision !== activeView.revision) {
          throw new InboxProposalError(409, 'Inbox Agent settings changed');
        }
        if (req.expectedReplayId !== existing.replaySummary.id) {
          throw new InboxProposalError(
            409,
            'Proposal replay changed; review and confirm again',
          );
        }
        assertSafeTargetPath(deps.file);
        const evidenceIds = experienceEvidenceIds(
          de,
          existing.evidenceEpisodeIds,
        );
        const liveEpisodeIds = new Set(
          loadEpisodes(existing.workspaceId).map((episode) => episode.id),
        );
        if (
          evidenceIds.length === 0 ||
          evidenceIds.some((id) => !liveEpisodeIds.has(id))
        ) {
          throw new InboxProposalError(
            409,
            'Proposal evidence is no longer available',
          );
        }
        const target = resolveExperienceProposalTarget(
          deps.experienceStore.listForWorkspace(existing.workspaceId),
          de,
          existing.workspaceId,
          existing.evidenceEpisodeIds,
        );
        if (target.action === 'noop') {
          return {
            proposal: saveProposal({
              ...rest,
              status: 'accepted',
              settingsRevision: activeView.revision,
              updatedAt: Math.max(existing.updatedAt, nowMs),
            }),
          };
        }
        const contentEntry = target.action === 'update' ? target.entry : null;
        if (
          contentEntry &&
          contentEntry.evidenceEpisodeIds.some(
            (id) => liveEpisodeIds.has(id) && !evidenceIds.includes(id),
          )
        ) {
          throw new InboxProposalError(
            409,
            'Experience entry has newer evidence; refresh and confirm again',
          );
        }
        let createdId: string | undefined;
        let previousEntry: InboxExperienceEntry | undefined;
        try {
          const saved = deps.experienceStore.upsert({
            ...de,
            ...(contentEntry ? { id: contentEntry.id } : {}),
            workspaceId: existing.workspaceId,
            evidenceEpisodeIds: target.evidenceEpisodeIds,
            status: contentEntry
              ? contentEntry.status
              : (de.status ?? 'active'),
          });
          if (contentEntry) previousEntry = contentEntry;
          else createdId = saved.id;
          return {
            proposal: saveProposal({
              ...rest,
              status: 'accepted',
              settingsRevision: activeView.revision,
              updatedAt: Math.max(existing.updatedAt, nowMs),
            }),
          };
        } catch (error) {
          try {
            if (createdId) deps.experienceStore.delete?.(createdId);
            else if (previousEntry)
              deps.experienceStore.upsert({
                id: previousEntry.id,
                workspaceId: previousEntry.workspaceId,
                eventKinds: previousEntry.eventKinds,
                ...(previousEntry.prSignals !== undefined
                  ? { prSignals: previousEntry.prSignals }
                  : {}),
                title: previousEntry.title,
                guidance: previousEntry.guidance,
                evidenceEpisodeIds: previousEntry.evidenceEpisodeIds,
                status: previousEntry.status,
              });
          } catch {
            // Keep the original persistence failure if compensation also fails.
          }
          mapDependencyError(error);
        }
      }
      const candidate = req.editedPolicy ?? existing.draftPolicy;
      if (!candidate)
        throw new InboxProposalError(503, 'Corrupt policy proposal');
      let previousPolicy: InboxAgentPolicy | null = null;
      if (existing.kind === 'create_policy') {
        if (cfg.policies.some((p) => p.id === candidate.id)) {
          throw new InboxProposalError(409, 'Policy id already exists');
        }
      } else {
        if (!existing.targetPolicyId)
          throw new InboxProposalError(503, 'Corrupt policy proposal');
        if (candidate.id !== existing.targetPolicyId) {
          throw new InboxProposalError(
            400,
            'Edited policy id must match targetPolicyId',
          );
        }
        const target = cfg.policies.find(
          (p) => p.id === existing.targetPolicyId,
        );
        if (!target)
          throw new InboxProposalError(409, 'Target policy no longer exists');
        previousPolicy = structuredClone(target);
      }
      const validationEpisodes = loadEpisodes(existing.workspaceId);
      assertDraftPolicyNoEscalation({
        kind: existing.kind,
        workspaceId: existing.workspaceId,
        draftPolicy: candidate,
        currentSettings: cfg,
        isWorkspaceVisible: deps.isWorkspaceVisible,
        targetPolicy: previousPolicy ?? undefined,
        episodes: validationEpisodes,
      });
      const nextSettings: InboxAgentSettings = {
        ...cfg,
        policies:
          existing.kind === 'create_policy'
            ? [...cfg.policies, structuredClone(candidate)]
            : cfg.policies.map((p) =>
                p.id === existing.targetPolicyId
                  ? structuredClone(candidate)
                  : p,
              ),
      };
      if (req.settingsRevision !== activeView.revision) {
        throw new InboxProposalError(409, 'Inbox Agent settings changed');
      }
      const freshReplaySummary = replayInboxPolicies({
        baselineSettings: cfg,
        candidateSettings: nextSettings,
        episodes: validationEpisodes,
        authorizedWorkspaceIds: [existing.workspaceId],
        workspaceIds: [existing.workspaceId],
        now: nowMs,
      });
      if (req.expectedReplayId !== freshReplaySummary.id) {
        if (req.editedPolicy === undefined) {
          saveProposal(
            inboxPolicyProposalSchema.parse({
              ...rest,
              replaySummary: freshReplaySummary,
              settingsRevision: activeView.revision,
              updatedAt: Math.max(existing.updatedAt, nowMs),
            }),
          );
        }
        throw new InboxProposalError(
          409,
          'Proposal replay changed; review and confirm again',
        );
      }
      const liveEpisodeIds = new Set(
        validationEpisodes.map((episode) => episode.id),
      );
      if (
        existing.evidenceEpisodeIds.length === 0 ||
        existing.evidenceEpisodeIds.some((id) => !liveEpisodeIds.has(id))
      ) {
        throw new InboxProposalError(
          409,
          'Proposal evidence is no longer available',
        );
      }
      const replaySummary = freshReplaySummary;
      return commitSettingsAndProposal(
        activeView,
        req.settingsRevision,
        nextSettings,
        (uv) =>
          inboxPolicyProposalSchema.parse({
            ...rest,
            status: 'accepted',
            targetPolicyId: candidate.id,
            draftPolicy: structuredClone(candidate),
            previousPolicy: previousPolicy
              ? structuredClone(previousPolicy)
              : null,
            replaySummary,
            settingsRevision: uv.revision,
            updatedAt: Math.max(existing.updatedAt, nowMs),
          }),
      );
    },
    rollback(rawId: string, rawRequest: unknown): InboxProposalRollbackResult {
      const req = parseOrThrow(
        inboxProposalRollbackRequestSchema,
        rawRequest,
        'Invalid proposal rollback request',
      );
      const { proposal: existing, view } = requireVisible(rawId);
      if (existing.kind === 'experience_candidate') {
        throw new InboxProposalError(
          400,
          'Only policy proposals support rollback',
        );
      }
      if (existing.status !== 'accepted') {
        throw new InboxProposalError(
          409,
          'Only accepted policy proposals can be rolled back',
        );
      }
      const restoreId = existing.targetPolicyId ?? existing.draftPolicy?.id;
      if (!restoreId || existing.previousPolicy === undefined) {
        throw new InboxProposalError(503, 'Corrupt accepted policy proposal');
      }
      const activeView = view ?? readSettings(false)!;
      const cfg = activeView.settings;
      const prev = existing.previousPolicy;
      const live = cfg.policies.find((p) => p.id === restoreId);
      if (!live || !isDeepStrictEqual(live, existing.draftPolicy)) {
        throw new InboxProposalError(409, 'Accepted policy changed or removed');
      }
      if (
        prev !== null &&
        prev.workspaceIds.some(
          (ws) =>
            !deps.isWorkspaceVisible(ws) || !cfg.workspaceIds.includes(ws),
        )
      ) {
        throw new InboxProposalError(
          403,
          'Workspace no longer authorized for rollback',
        );
      }
      if (prev === null) {
        for (const ws of live.workspaceIds) {
          if (hasDisableEscalation(cfg, ws, live)) {
            throw new InboxProposalError(
              403,
              'Disabling policy would broaden effective access',
            );
          }
        }
      } else {
        for (const ws of new Set(prev.workspaceIds)) {
          assertDraftPolicyNoEscalation({
            kind: 'update_policy',
            workspaceId: ws,
            draftPolicy: { ...prev, workspaceIds: [ws] },
            currentSettings: cfg,
            isWorkspaceVisible: deps.isWorkspaceVisible,
            targetPolicy: live,
            retainedPolicy: prev,
            requireEffectiveActions: false,
          });
        }
      }
      const restoredPolicies =
        prev === null
          ? cfg.policies.filter((p) => p.id !== restoreId)
          : cfg.policies.map((p) =>
              p.id === restoreId ? structuredClone(prev) : p,
            );
      const restoredSettings: InboxAgentSettings = {
        ...cfg,
        policies: restoredPolicies,
      };
      if (!inboxAgentSettingsSchema.safeParse(restoredSettings).success) {
        throw new InboxProposalError(
          409,
          'Restored settings failed Inbox Agent schema validation',
        );
      }
      const nowMs = getNow();
      return commitSettingsAndProposal(
        activeView,
        req.settingsRevision,
        restoredSettings,
        (uv) =>
          inboxPolicyProposalSchema.parse({
            ...existing,
            status: 'rolled_back',
            settingsRevision: uv.revision,
            updatedAt: Math.max(existing.updatedAt, nowMs),
          }),
      );
    },
  };
}

export type InboxPolicyProposalService = ReturnType<
  typeof createInboxPolicyProposalService
>;
