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
  type InboxAgentEventKind,
  type InboxAgentLearningSettings,
  type InboxAgentMode,
  type InboxAgentPlaybook,
  type InboxAgentPolicy,
  type InboxAgentPrSignal,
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
  MAX_EXPERIENCE_GUIDANCE_BYTES,
  MAX_EXPERIENCE_TITLE_BYTES,
  type InboxExperienceEntry,
  type InboxExperienceStore,
} from './experience-store.js';
import {
  candidatePolicyActionsAreEffective,
  hasDisableEscalation,
  policyScopeCovers,
} from './policy-proposal-scope.js';
import {
  ALLOWED_PLAYBOOKS,
  DEFAULT_INBOX_PROPOSAL_SNOOZE_DAYS,
  InboxProposalError,
  MAX_INBOX_PROPOSAL_SNOOZE_DAYS,
  MAX_PROPOSAL_ENTRIES,
  MIN_CORRECTION_SUPPORT,
  MIN_INBOX_PROPOSAL_SNOOZE_DAYS,
  assertDraftPolicyNoEscalation,
  cmp,
  hasAutoGrant,
  inboxAgentPolicySchema,
  inboxExperienceDraftSchema,
  inboxProposalKindSchema,
  isActionSupported,
  isSingleWs,
  minMode,
  modeRank,
  opaqueId,
  policyId,
  round4,
  sameSet,
  sanitizeProposalText,
  truncateUtf8Bytes,
  uniqSorted,
  type InboxExperienceDraft,
  type InboxProposalKind,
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
  sanitizeProposalText,
  type AssertDraftPolicyNoEscalationInput,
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
const HARD_BLOCKERS = new Set<InboxAgentEventKind>([
  'permission_requested',
  'question_asked',
  'pr_ready_to_merge',
  'daemon_issue',
]);
const PASSIVE_ACTIONS = new Set<InboxAgentAction>(['defer', 'escalate_human']);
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

function proposalFingerprint(
  p: Pick<
    InboxPolicyProposal,
    | 'kind'
    | 'workspaceId'
    | 'targetPolicyId'
    | 'draftPolicy'
    | 'draftExperience'
  >,
): string {
  const dp = p.draftPolicy;
  const de = p.draftExperience;
  const payload =
    p.kind === 'experience_candidate'
      ? [
          p.kind,
          p.workspaceId,
          p.targetPolicyId ?? null,
          de ? uniqSorted(de.eventKinds) : [],
          de?.prSignals ? uniqSorted(de.prSignals) : null,
          de?.title ?? '',
        ]
      : [
          p.kind,
          p.workspaceId,
          p.targetPolicyId ?? null,
          dp?.enabled ?? true,
          dp ? uniqSorted(dp.workspaceIds) : [],
          dp ? uniqSorted(dp.eventKinds) : [],
          dp?.prSignals ? uniqSorted(dp.prSignals) : null,
          dp?.mode ?? 'off',
          dp ? uniqSorted(dp.allowedActions) : [],
          dp ? uniqSorted(dp.allowedPlaybooks) : [],
        ];
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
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

interface EpisodeGroup {
  key: string;
  workspaceId: string;
  eventKind: InboxAgentEventKind;
  prSignals: InboxAgentPrSignal[];
  sessionOwnership: InboxEpisode['sessionOwnership'];
  episodes: InboxEpisode[];
}

function groupEpisodes(episodes: readonly InboxEpisode[]): EpisodeGroup[] {
  const map = new Map<string, EpisodeGroup>();
  for (const ep of episodes) {
    const prSignals = uniqSorted(ep.prSignals);
    const key = JSON.stringify([
      ep.workspaceId,
      ep.eventKind,
      prSignals,
      ep.sessionOwnership,
    ]);
    const g = map.get(key) ?? {
      key,
      workspaceId: ep.workspaceId,
      eventKind: ep.eventKind,
      prSignals,
      sessionOwnership: ep.sessionOwnership,
      episodes: [],
    };
    g.episodes.push(ep);
    map.set(key, g);
  }
  const groups = [...map.values()].sort((a, b) => cmp(a.key, b.key));
  for (const g of groups) {
    g.episodes.sort((a, b) => a.recordedAt - b.recordedAt || cmp(a.id, b.id));
  }
  return groups;
}

interface CandidateDraft {
  kind: InboxProposalKind;
  workspaceId: string;
  targetPolicyId?: string;
  draftPolicy?: InboxAgentPolicy;
  draftExperience?: InboxExperienceDraft;
  deterministicRationale: string;
  evidenceEpisodeIds: string[];
  supportCount: number;
  agreementRate: number;
  contradictionCount: number;
  positiveGroup?: Pick<EpisodeGroup, 'eventKind' | 'prSignals'>;
}

function experienceEvidenceIds(
  draft: InboxExperienceDraft,
  fallback: readonly string[],
): string[] {
  return uniqSorted(draft.evidenceEpisodeIds ?? fallback);
}
function experienceContentMatches(
  entry: InboxExperienceEntry,
  draft: InboxExperienceDraft,
  workspaceId: string,
): boolean {
  return (
    entry.workspaceId === workspaceId &&
    sameSet(entry.eventKinds, draft.eventKinds) &&
    ((entry.prSignals === undefined && draft.prSignals === undefined) ||
      (entry.prSignals !== undefined &&
        draft.prSignals !== undefined &&
        sameSet(entry.prSignals, draft.prSignals))) &&
    entry.title === draft.title &&
    entry.guidance === draft.guidance
  );
}
export type ExperienceProposalTarget =
  | {
      action: 'noop';
      entry: InboxExperienceEntry;
      evidenceEpisodeIds: string[];
    }
  | {
      action: 'update';
      entry: InboxExperienceEntry;
      evidenceEpisodeIds: string[];
    }
  | { action: 'create'; evidenceEpisodeIds: string[] };
export function resolveExperienceProposalTarget(
  entries: readonly InboxExperienceEntry[],
  draft: InboxExperienceDraft,
  workspaceId: string,
  fallbackEvidenceIds: readonly string[],
): ExperienceProposalTarget {
  const evidenceEpisodeIds = experienceEvidenceIds(draft, fallbackEvidenceIds);
  const matches = entries.filter((entry) =>
    experienceContentMatches(entry, draft, workspaceId),
  );
  const exact = matches.find((entry) =>
    sameSet(entry.evidenceEpisodeIds, evidenceEpisodeIds),
  );
  if (exact) {
    return { action: 'noop', entry: exact, evidenceEpisodeIds };
  }
  const content = matches[0];
  if (content) {
    return { action: 'update', entry: content, evidenceEpisodeIds };
  }
  return { action: 'create', evidenceEpisodeIds };
}
function buildExperienceCandidate(
  g: EpisodeGroup,
  corrections: readonly InboxEpisode[],
  contradictionCount: number,
  rationale: string,
  targetPolicy?: InboxAgentPolicy,
): CandidateDraft {
  const sig =
    g.eventKind === 'pr_attention' && g.prSignals.length > 0
      ? ` (${g.prSignals.join(', ')})`
      : '';
  const pol = targetPolicy ? ` on policy ${targetPolicy.name}` : '';
  const counts = new Map<string, number>();
  for (const ep of corrections) {
    counts.set(ep.humanAction, (counts.get(ep.humanAction) ?? 0) + 1);
  }
  const breakdown = [...counts.entries()]
    .sort(([a], [b]) => cmp(a, b))
    .map(([act, n]) => `${n} ${act}`)
    .join(', ');
  const evidenceEpisodeIds = corrections
    .map((ep) => ep.id)
    .slice(0, MAX_EXPERIENCE_EVIDENCE_IDS);
  const supportCount = corrections.length;
  return {
    kind: 'experience_candidate',
    workspaceId: g.workspaceId,
    draftExperience: {
      workspaceId: g.workspaceId,
      eventKinds: [g.eventKind],
      ...(g.eventKind === 'pr_attention' && g.prSignals.length > 0
        ? { prSignals: [...g.prSignals] }
        : {}),
      title: truncateUtf8Bytes(
        `Avoid repeated corrections for ${g.eventKind}${sig}`,
        MAX_EXPERIENCE_TITLE_BYTES,
      ),
      guidance: truncateUtf8Bytes(
        `Operator repeatedly corrected ${g.eventKind}${sig} (${g.sessionOwnership} session)${pol}: ${breakdown} across ${supportCount} episodes. Escalate or defer instead of repeating rejected actions.`,
        MAX_EXPERIENCE_GUIDANCE_BYTES,
      ),
      evidenceEpisodeIds,
      status: 'active',
    },
    deterministicRationale: sanitizeProposalText(rationale),
    evidenceEpisodeIds,
    supportCount,
    agreementRate: round4(supportCount / (supportCount + contradictionCount)),
    contradictionCount,
  };
}

function buildTightenCandidate(
  g: EpisodeGroup,
  policy: InboxAgentPolicy,
  corrections: readonly InboxEpisode[],
  contradictionCount: number,
  settings: InboxAgentSettings,
  isWorkspaceVisible: (workspaceId: string) => boolean,
): CandidateDraft {
  const supportCount = corrections.length;
  const evidenceEpisodeIds = corrections
    .map((ep) => ep.id)
    .slice(0, MAX_EXPERIENCE_EVIDENCE_IDS);
  const agreementRate = round4(
    supportCount / (supportCount + contradictionCount),
  );
  const tighten = (
    draftPolicy: InboxAgentPolicy,
    rationale: string,
  ): CandidateDraft => ({
    kind: 'tighten_policy',
    workspaceId: g.workspaceId,
    targetPolicyId: policy.id,
    draftPolicy,
    deterministicRationale: sanitizeProposalText(rationale),
    evidenceEpisodeIds,
    supportCount,
    agreementRate,
    contradictionCount,
  });
  if (!isSingleWs(policy, g.workspaceId)) {
    return buildExperienceCandidate(
      g,
      corrections,
      contradictionCount,
      `Detected ${supportCount} operator corrections against shared policy ${policy.name} for ${g.eventKind}; proposing workspace-scoped experience guidance without altering other workspaces.`,
      policy,
    );
  }
  const playbooks = uniqSorted(policy.allowedPlaybooks);
  const actions = uniqSorted(policy.allowedActions);
  const clampedMode = minMode(
    policy.mode === 'automatic' &&
      !hasAutoGrant(settings, g.workspaceId, {
        ...policy,
        allowedActions: actions,
        allowedPlaybooks: playbooks,
      })
      ? 'assist'
      : policy.mode,
    settings.mode,
  );
  const baseDraft = (): InboxAgentPolicy => ({
    ...structuredClone(policy),
    workspaceIds: [g.workspaceId],
    mode: clampedMode,
    allowedActions: actions,
    allowedPlaybooks: playbooks,
  });
  const tryTighten = (
    draftPolicy: InboxAgentPolicy,
    rationale: string,
  ): CandidateDraft | undefined => {
    try {
      assertDraftPolicyNoEscalation({
        kind: 'tighten_policy',
        workspaceId: g.workspaceId,
        draftPolicy,
        currentSettings: settings,
        isWorkspaceVisible,
        targetPolicy: policy,
      });
      return tighten(draftPolicy, rationale);
    } catch {
      return undefined;
    }
  };
  // Lever 1: narrow explicit multi-signal prSignals.
  if (
    g.eventKind === 'pr_attention' &&
    g.prSignals.length > 0 &&
    (policy.prSignals?.length ?? 0) > 1
  ) {
    const remaining = uniqSorted(
      policy.prSignals!.filter((s) => !g.prSignals.includes(s)),
    );
    if (remaining.length > 0 && remaining.length < policy.prSignals!.length) {
      const candidate = tryTighten(
        { ...baseDraft(), prSignals: remaining },
        `Tighten policy ${policy.name}: remove PR signal(s) ${g.prSignals.join(', ')} after ${supportCount} operator corrections.`,
      );
      if (candidate) return candidate;
    }
  }
  // Lever 2: remove misfiring actions/playbooks when another supported action remains.
  const rejAct = new Set(
    corrections
      .map((ep) => ep.proposedAction)
      .filter((a): a is InboxAgentAction =>
        Boolean(a && !PASSIVE_ACTIONS.has(a)),
      ),
  );
  const rejPb = new Set(
    corrections
      .map((ep) => ep.proposedPlaybook)
      .filter((pb): pb is InboxAgentPlaybook => Boolean(pb)),
  );
  const keptPbs = playbooks.filter((pb) => !rejPb.has(pb));
  const keptActs = actions.filter(
    (a) =>
      !rejAct.has(a) &&
      !(
        a === 'dispatch_playbook' &&
        playbooks.length > 0 &&
        keptPbs.length === 0
      ),
  );
  if (
    keptActs.length > 0 &&
    (keptActs.length < actions.length || keptPbs.length < playbooks.length)
  ) {
    const candidate = tryTighten(
      {
        ...baseDraft(),
        allowedActions: keptActs,
        allowedPlaybooks: keptActs.includes('dispatch_playbook') ? keptPbs : [],
      },
      `Tighten policy ${policy.name}: remove rejected action(s) after ${supportCount} operator corrections on ${g.eventKind}.`,
    );
    if (candidate) return candidate;
  }
  // Lever 3: downgrade mode (or align down to clampedMode when global mode is lower).
  const hasReject = corrections.some((ep) => ep.humanAction === 'reject');
  const nextMode: InboxAgentMode | undefined =
    modeRank(clampedMode) < modeRank(policy.mode)
      ? clampedMode
      : clampedMode === 'automatic'
        ? hasReject
          ? 'observe'
          : 'assist'
        : clampedMode === 'assist'
          ? 'observe'
          : undefined;
  if (nextMode !== undefined) {
    const candidate = tryTighten(
      { ...baseDraft(), mode: nextMode },
      `Tighten policy ${policy.name}: lower mode from ${policy.mode} to ${nextMode} after ${supportCount} operator corrections on ${g.eventKind}.`,
    );
    if (candidate) return candidate;
  }
  return buildExperienceCandidate(
    g,
    corrections,
    contradictionCount,
    `Policy ${policy.name} is already at ${policy.mode}; proposing experience guidance from ${supportCount} operator corrections on ${g.eventKind}.`,
    policy,
  );
}

const ACTIONABLE_PR_SIGNALS = new Set<InboxAgentPrSignal>([
  'conflict',
  'failingCi',
  'changesRequested',
  'unresolvedThreads',
]);
function actionApplicableToEpisode(
  ep: InboxEpisode,
  settings: InboxAgentSettings,
  action: InboxAgentAction,
): boolean {
  const strategy = settings.session?.strategy ?? 'prefer_existing';
  const actionablePr =
    ep.eventKind === 'pr_attention' &&
    !ep.prSignals.includes('behind') &&
    ep.prSignals.some((signal) => ACTIONABLE_PR_SIGNALS.has(signal));
  switch (action) {
    case 'dismiss_event':
      return (
        ep.eventKind === 'turn_completed' ||
        ep.eventKind === 'sub_session_completed'
      );
    case 'archive_session':
      return (
        settings.session.archive === 'on_completion' &&
        ep.sessionOwnership === 'agent_private' &&
        (ep.eventKind === 'pr_merged_cleanup' || ep.outcome === 'completed')
      );
    case 'create_session':
      return (
        actionablePr &&
        settings.session.allowCreate &&
        settings.session.useWorktree === false &&
        strategy !== 'existing_only' &&
        (ep.sessionOwnership === 'none' ||
          (strategy === 'new_per_case' && ep.sessionOwnership === 'developer'))
      );
    case 'dispatch_playbook':
      return actionablePr && ep.sessionOwnership === 'agent_private';
    default:
      return true;
  }
}
function extractPositiveAction(
  ep: InboxEpisode,
  settings: InboxAgentSettings,
): { action: InboxAgentAction; playbook?: InboxAgentPlaybook } | undefined {
  let action: InboxAgentAction | undefined;
  let playbook: InboxAgentPlaybook | undefined;
  if (ep.humanAction === 'accept') {
    action = ep.proposedAction;
    if (action === 'dispatch_playbook') playbook = ep.proposedPlaybook;
  } else if (ep.humanAction === 'manual_archive') {
    action = 'archive_session';
  } else if (ep.humanAction === 'defer') {
    action = 'defer';
  } else if (
    ep.humanAction === 'redirect' &&
    ep.selectedTargetKind === 'new_session'
  ) {
    action = 'create_session';
  }
  if (
    !action ||
    !isActionSupported(action, settings, playbook ? [playbook] : []) ||
    !actionApplicableToEpisode(ep, settings, action)
  )
    return undefined;
  if (HARD_BLOCKERS.has(ep.eventKind) && !PASSIVE_ACTIONS.has(action))
    return undefined;
  return { action, playbook };
}

function findUpdatablePolicies(
  settings: InboxAgentSettings,
  g: EpisodeGroup,
  mode: InboxAgentMode,
  actions: readonly InboxAgentAction[],
  playbooks: readonly InboxAgentPlaybook[],
): InboxAgentPolicy[] {
  return settings.policies
    .filter((p) => {
      if (
        !p.enabled ||
        !isSingleWs(p, g.workspaceId) ||
        p.eventKinds.length !== 1 ||
        p.eventKinds[0] !== g.eventKind ||
        p.allowedActions.some(
          (a) => !isActionSupported(a, settings, p.allowedPlaybooks),
        ) ||
        p.allowedPlaybooks.some((pb) => !ALLOWED_PLAYBOOKS.has(pb))
      ) {
        return false;
      }
      if (g.eventKind !== 'pr_attention') return true;
      const sameSignals =
        g.prSignals.length > 0
          ? p.prSignals !== undefined && sameSet(p.prSignals, g.prSignals)
          : p.prSignals === undefined;
      if (sameSignals) return true;
      // Only extend prSignals when mode/actions/playbooks already match to avoid cross-signal bleed.
      return (
        g.prSignals.length > 0 &&
        p.prSignals !== undefined &&
        p.mode === mode &&
        sameSet(p.allowedActions, actions) &&
        sameSet(p.allowedPlaybooks, playbooks)
      );
    })
    .sort((a, b) => cmp(a.id, b.id));
}

function buildPositiveCandidate(
  g: EpisodeGroup,
  settings: InboxAgentSettings,
  learning: InboxAgentLearningSettings,
  existingPolicyIds: Set<string>,
  plannedSettings: InboxAgentSettings,
): CandidateDraft | undefined {
  if (g.eventKind === 'pr_attention' && g.prSignals.length === 0)
    return undefined;
  const votes = new Map<
    string,
    {
      action: InboxAgentAction;
      playbook?: InboxAgentPlaybook;
      episodes: InboxEpisode[];
    }
  >();
  for (const ep of g.episodes) {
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
  const total = g.episodes.length;
  const contradictionCount = total - supportCount;
  if (
    supportCount < learning.minPatternSupport ||
    supportCount / total < learning.minAgreementRate
  ) {
    return undefined;
  }
  const agreementRate = round4(supportCount / total);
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
    )
  )
    return undefined;
  existingPolicyIds.add(id);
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

function replayForCandidate(
  settings: InboxAgentSettings,
  c: Pick<
    CandidateDraft,
    'kind' | 'workspaceId' | 'targetPolicyId' | 'draftPolicy'
  >,
  episodes: readonly InboxEpisode[],
  nowMs: number,
): InboxReplayReport {
  const candidateSettings =
    c.kind === 'experience_candidate' || !c.draftPolicy
      ? settings
      : c.kind === 'create_policy'
        ? { ...settings, policies: [...settings.policies, c.draftPolicy] }
        : {
            ...settings,
            policies: settings.policies.map((p) =>
              p.id === c.targetPolicyId ? c.draftPolicy! : p,
            ),
          };
  return replayInboxPolicies({
    baselineSettings: settings,
    candidateSettings,
    episodes,
    authorizedWorkspaceIds: [c.workspaceId],
    workspaceIds: [c.workspaceId],
    now: nowMs,
  });
}

function correctionRelevantToPolicy(
  ep: InboxEpisode,
  policy: InboxAgentPolicy,
): boolean {
  const action = ep.proposedAction;
  if (!action) return true;
  if (!policy.allowedActions.includes(action)) return false;
  if (
    action === 'dispatch_playbook' &&
    ep.proposedPlaybook &&
    !policy.allowedPlaybooks.includes(ep.proposedPlaybook)
  )
    return false;
  return true;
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
) {
  const out: Array<{
    draft: CandidateDraft;
    replayReport: InboxReplayReport;
    workspaceEpisodes: readonly InboxEpisode[];
  }> = [];
  const enabledPolicies = settings.policies
    .filter((p) => p.enabled && p.workspaceIds.includes(ws))
    .sort((a, b) => cmp(a.id, b.id));
  const push = (draft: CandidateDraft) =>
    out.push({
      draft,
      replayReport: replayForCandidate(settings, draft, episodes, nowMs),
      workspaceEpisodes: episodes,
    });
  const plannedSettings: InboxAgentSettings = {
    ...settings,
    policies: structuredClone([...plannedPolicies]),
  };
  for (const g of groupEpisodes(episodes)) {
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
        push(
          buildTightenCandidate(
            g,
            pol,
            polCorr,
            pos,
            settings,
            isWorkspaceVisible,
          ),
        );
        emitted = true;
      }
      if (!emitted) {
        const fallbackCorrections = corrections.filter(
          (ep) =>
            ep.policyIds.length === 0 ||
            ep.policyIds.every((pid) => !consumedByPolicy.get(pid)?.has(ep.id)),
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
      existingPolicyIds,
      plannedSettings,
    );
    if (posDraft) {
      push(posDraft);
      if (posDraft.draftPolicy) {
        if (posDraft.kind === 'create_policy') {
          plannedSettings.policies.push(structuredClone(posDraft.draftPolicy));
        } else if (posDraft.kind === 'update_policy') {
          plannedSettings.policies = plannedSettings.policies.map((policy) =>
            policy.id === posDraft.draftPolicy!.id
              ? structuredClone(posDraft.draftPolicy!)
              : policy,
          );
        }
      }
    }
  }
  return out;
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
      const view = readSettings(false)!;
      const learning = resolveInboxAgentLearningSettings(view.settings);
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
      const consumedByPolicy = new Map<string, Set<string>>();
      for (const proposal of rows.values()) {
        if (
          proposal.targetPolicyId &&
          (proposal.kind === 'tighten_policy' ||
            proposal.kind === 'update_policy') &&
          (proposal.status === 'accepted' || proposal.status === 'rolled_back')
        ) {
          const consumed =
            consumedByPolicy.get(proposal.targetPolicyId) ?? new Set<string>();
          for (const id of proposal.evidenceEpisodeIds) consumed.add(id);
          consumedByPolicy.set(proposal.targetPolicyId, consumed);
        }
      }
      const existingIds = new Set(view.settings.policies.map((p) => p.id));
      const plannedPolicies = structuredClone(view.settings.policies);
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
      const nowMs = getNow();
      const candidates = scopedWorkspaces.flatMap((ws) =>
        collectWorkspaceCandidates(
          ws,
          view.settings,
          learning,
          loadEpisodes(ws),
          existingIds,
          nowMs,
          deps.isWorkspaceVisible,
          consumedByPolicy,
          plannedPolicies,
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
      const existingActiveFps = new Set(
        [...rows.values()]
          .filter(
            (p) =>
              p.status === 'pending' ||
              p.status === 'snoozed' ||
              p.status === 'dismissed',
          )
          .map(proposalFingerprint),
      );
      const batchFps = new Set<string>();
      const changed = commitView.revision !== view.revision;
      const commitNow = getNow();
      const next = new Map(rows);
      const created: InboxPolicyProposal[] = [];
      let skippedExisting = 0;
      const liveEpisodesByWorkspace = new Map<
        string,
        readonly InboxEpisode[]
      >();
      for (const [i, candidate] of candidates.entries()) {
        const { draft, workspaceEpisodes } = candidate;
        let { replayReport } = candidate;
        let targetSnapshot: InboxAgentPolicy | undefined;
        const liveEpisodes =
          liveEpisodesByWorkspace.get(draft.workspaceId) ??
          loadEpisodes(draft.workspaceId);
        liveEpisodesByWorkspace.set(draft.workspaceId, liveEpisodes);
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
              view.settings.policies.find((p) => p.id === draft.targetPolicyId),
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
          const evidence = experienceEvidenceIds(de, draft.evidenceEpisodeIds);
          const duplicate = deps.experienceStore
            .listForWorkspace(draft.workspaceId)
            .some(
              (entry) =>
                experienceContentMatches(entry, de, draft.workspaceId) &&
                sameSet(entry.evidenceEpisodeIds, evidence),
            );
          if (duplicate) {
            skippedExisting++;
            continue;
          }
        }
        const fp = proposalFingerprint(draft);
        if (batchFps.has(fp)) {
          continue;
        }
        batchFps.add(fp);
        if (existingActiveFps.has(fp)) {
          skippedExisting++;
          continue;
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
      if (created.length > 0) {
        persist(next);
        rows = next;
      }
      return { created, skippedExisting };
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
        let createdId: string | undefined;
        let previousEntry: InboxExperienceEntry | undefined;
        try {
          const saved = deps.experienceStore.upsert({
            ...de,
            ...(contentEntry ? { id: contentEntry.id } : {}),
            workspaceId: existing.workspaceId,
            evidenceEpisodeIds: target.evidenceEpisodeIds,
            status: de.status ?? 'active',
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
            else if (previousEntry) deps.experienceStore.upsert(previousEntry);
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
      assertDraftPolicyNoEscalation({
        kind: existing.kind,
        workspaceId: existing.workspaceId,
        draftPolicy: candidate,
        currentSettings: cfg,
        isWorkspaceVisible: deps.isWorkspaceVisible,
        targetPolicy: previousPolicy ?? undefined,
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
        episodes: loadEpisodes(existing.workspaceId),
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
