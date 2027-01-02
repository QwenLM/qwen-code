/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  INBOX_AGENT_MODES,
  INBOX_AGENT_PLAYBOOK_IDS,
  INBOX_AGENT_PR_SIGNALS,
  inboxAgentActionSchema,
  inboxAgentEventKindSchema,
  inboxAgentModeSchema,
  inboxAgentPlaybookSchema,
  inboxAgentPrSignalSchema,
  inboxAgentSettingsSchema,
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
import type { InboxEpisode } from './episode-store.js';
import {
  MAX_EXPERIENCE_EVIDENCE_IDS,
  MAX_EXPERIENCE_GUIDANCE_BYTES,
  MAX_EXPERIENCE_TITLE_BYTES,
  inboxExperienceStatusSchema,
  type InboxExperienceEntry,
} from './experience-store.js';
import {
  candidatePolicyActionsAreEffective,
  hasEffectiveAccessEscalation,
  policyScopeCovers,
} from './policy-proposal-scope.js';
import {
  INBOX_REPLAY_READONLY_PLAYBOOK_ID,
  isReadonlyDiagnosisEpisode,
  isReplayActionableEpisode,
  replayInboxPolicies,
  type InboxReplayReport,
} from './policy-replay.js';
export const DEFAULT_INBOX_PROPOSAL_SNOOZE_DAYS = 7;
export const MIN_INBOX_PROPOSAL_SNOOZE_DAYS = 1;
export const MAX_INBOX_PROPOSAL_SNOOZE_DAYS = 30;
export const MIN_CORRECTION_SUPPORT = 2;
export const MAX_PROPOSAL_RATIONALE_CODE_POINTS = 512;
export const MAX_PROPOSAL_ENTRIES = 2000;
export const SUPPORTED_PROPOSAL_BASE_ACTIONS: readonly InboxAgentAction[] = [
  'defer',
  'escalate_human',
  'dismiss_event',
  'archive_session',
];
export const SUPPORTED_PROPOSAL_PLAYBOOKS: readonly InboxAgentPlaybook[] =
  INBOX_AGENT_PLAYBOOK_IDS.filter(
    (id: string) => id === INBOX_REPLAY_READONLY_PLAYBOOK_ID,
  );
const HAS_CC_RE = /\p{Cc}/u;
const STRIP_CC_RE = /[\p{Cc}\p{Cf}]/gu;
const WS_RE = /\s+/g;
const SENSITIVE_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}\b/gi,
  /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g,
  /\b(?:sk-[A-Za-z0-9_-]{16,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16})\b/g,
];
export const BASE_ACTIONS = new Set(SUPPORTED_PROPOSAL_BASE_ACTIONS);
export const ALLOWED_PLAYBOOKS = new Set(SUPPORTED_PROPOSAL_PLAYBOOKS);
export const opaqueId = z
  .string()
  .min(1)
  .max(512)
  .refine((v) => v === v.trim() && !HAS_CC_RE.test(v));
export const policyId = z
  .string()
  .min(1)
  .max(512)
  .refine((v) => v.trim().length > 0 && !HAS_CC_RE.test(v));
const boundedText = (maxBytes: number) =>
  z
    .string()
    .min(1)
    .refine(
      (v) =>
        v === v.trim() &&
        !HAS_CC_RE.test(v) &&
        Buffer.byteLength(v, 'utf8') <= maxBytes,
    );
export const inboxProposalKindSchema = z.enum([
  'create_policy',
  'tighten_policy',
  'update_policy',
  'experience_candidate',
]);
export type InboxProposalKind = z.infer<typeof inboxProposalKindSchema>;
export const inboxAgentPolicySchema = z
  .strictObject({
    id: policyId,
    name: policyId,
    enabled: z.boolean(),
    workspaceIds: z.array(policyId).min(1),
    eventKinds: z.array(inboxAgentEventKindSchema).min(1),
    prSignals: z.array(inboxAgentPrSignalSchema).min(1).optional(),
    instructions: z.string(),
    mode: inboxAgentModeSchema,
    allowedActions: z.array(inboxAgentActionSchema),
    allowedPlaybooks: z.array(inboxAgentPlaybookSchema),
  })
  .refine((p) => !p.prSignals || p.eventKinds.includes('pr_attention'));
export const inboxExperienceDraftSchema = z
  .strictObject({
    workspaceId: opaqueId.optional(),
    eventKinds: z.array(inboxAgentEventKindSchema).min(1),
    prSignals: z.array(inboxAgentPrSignalSchema).min(1).optional(),
    title: boundedText(MAX_EXPERIENCE_TITLE_BYTES),
    guidance: boundedText(MAX_EXPERIENCE_GUIDANCE_BYTES),
    evidenceEpisodeIds: z
      .array(opaqueId)
      .min(1)
      .max(MAX_EXPERIENCE_EVIDENCE_IDS)
      .optional(),
    status: inboxExperienceStatusSchema.optional(),
  })
  .refine((e) => !e.prSignals || e.eventKinds.includes('pr_attention'));
export type InboxExperienceDraft = z.infer<typeof inboxExperienceDraftSchema>;
export class InboxProposalError extends Error {
  constructor(
    readonly status: 400 | 403 | 404 | 409 | 503,
    message: string,
  ) {
    super(message);
    this.name = 'InboxProposalError';
  }
}
export function sanitizeProposalText(
  raw: string | undefined,
  maxCodePoints = MAX_PROPOSAL_RATIONALE_CODE_POINTS,
): string {
  if (typeof raw !== 'string') return '';
  let text = raw.replace(STRIP_CC_RE, ' ').replace(WS_RE, ' ').trim();
  for (const re of SENSITIVE_PATTERNS) text = text.replace(re, '[REDACTED]');
  text = text.replace(WS_RE, ' ').trim();
  const cps = Array.from(text);
  return cps.length <= maxCodePoints
    ? text
    : `${cps.slice(0, Math.max(1, maxCodePoints - 1)).join('')}…`;
}
export function truncateUtf8Bytes(raw: string, maxBytes: number): string {
  const cleaned = sanitizeProposalText(raw, maxBytes);
  if (Buffer.byteLength(cleaned, 'utf8') <= maxBytes) return cleaned;
  const ellipsisBytes = Buffer.byteLength('…', 'utf8');
  let out = '';
  let bytes = 0;
  for (const ch of cleaned) {
    const n = Buffer.byteLength(ch, 'utf8');
    if (bytes + n + ellipsisBytes > maxBytes) break;
    out += ch;
    bytes += n;
  }
  return `${out.trimEnd()}…`;
}
export const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
export const modeRank = (m: InboxAgentMode) => INBOX_AGENT_MODES.indexOf(m);
export const minMode = (a: InboxAgentMode, b: InboxAgentMode) =>
  modeRank(a) <= modeRank(b) ? a : b;
export const round4 = (v: number) => Number(v.toFixed(4));
export const uniqSorted = <T extends string>(xs: readonly T[]) =>
  [...new Set(xs)].sort(cmp);
export const sameSet = (a: readonly string[], b: readonly string[]) =>
  isDeepStrictEqual(new Set(a), new Set(b));
export function proposalFingerprint(p: {
  kind: InboxProposalKind;
  workspaceId: string;
  targetPolicyId?: string;
  draftPolicy?: InboxAgentPolicy;
  draftExperience?: InboxExperienceDraft;
}): string {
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
          de?.guidance ?? '',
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
export function experienceEvidenceIds(
  draft: InboxExperienceDraft,
  fallback: readonly string[],
): string[] {
  return uniqSorted(draft.evidenceEpisodeIds ?? fallback);
}
export function experienceContentMatches(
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
export interface EpisodeGroup {
  key: string;
  workspaceId: string;
  eventKind: InboxAgentEventKind;
  prSignals: InboxAgentPrSignal[];
  sessionOwnership: InboxEpisode['sessionOwnership'];
  episodes: InboxEpisode[];
}
export interface CandidateDraft {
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
}
function redirectedToDeveloper(
  g: EpisodeGroup,
  corrections: readonly InboxEpisode[],
  contradictionCount: number,
) {
  return (
    g.eventKind === 'pr_attention' &&
    g.prSignals.length > 0 &&
    contradictionCount === 0 &&
    corrections.every(
      (ep) =>
        ep.source === 'live' &&
        ep.caseId &&
        ep.humanAction === 'redirect' &&
        ep.selectedTargetKind === 'existing_developer' &&
        ep.verifiedDeveloperRedirect,
    ) &&
    new Set(corrections.map((ep) => ep.caseId)).size >= MIN_CORRECTION_SUPPORT
  );
}

export function buildExperienceCandidate(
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
  const pol = targetPolicy
    ? ` on policy ${targetPolicy.name} [${targetPolicy.id}]`
    : '';
  const breakdown = [
    ...new Set(
      corrections.map((ep) => {
        const target = ep.proposedAction
          ? `:${ep.proposedAction}${ep.proposedPlaybook ? `/${ep.proposedPlaybook}` : ''}`
          : '';
        return `${ep.humanAction}${target}`;
      }),
    ),
  ]
    .sort(cmp)
    .join(', ');
  const evidenceEpisodeIds = corrections
    .map((ep) => ep.id)
    .slice(0, MAX_EXPERIENCE_EVIDENCE_IDS);
  const supportCount = corrections.length;
  const prefersDeveloper = redirectedToDeveloper(
    g,
    corrections,
    contradictionCount,
  );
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
        prefersDeveloper
          ? `Operator redirected ${g.eventKind}${sig} (${g.sessionOwnership} session)${pol} to existing developer sessions. Check for a unique authorized session linked to the current PR; defer if busy or ambiguous. This preference does not authorize dispatch.`
          : `Operator repeatedly corrected ${g.eventKind}${sig} (${g.sessionOwnership} session)${pol}: ${breakdown}. Escalate or defer instead of repeating rejected actions.`,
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
export interface NarrowedPolicyHistoryEntry {
  workspaceId: string;
  updatedAt: number;
  previousPolicy: InboxAgentPolicy;
  nextPolicy: InboxAgentPolicy;
}
export function policyNarrowed(
  prev: InboxAgentPolicy,
  next: InboxAgentPolicy,
): boolean {
  const signalsNarrowed =
    next.prSignals !== undefined &&
    (prev.prSignals === undefined ||
      prev.prSignals.some((s) => !next.prSignals!.includes(s)));
  return (
    prev.eventKinds.some((k) => !next.eventKinds.includes(k)) ||
    prev.allowedActions.some((a) => !next.allowedActions.includes(a)) ||
    prev.allowedPlaybooks.some((pb) => !next.allowedPlaybooks.includes(pb)) ||
    signalsNarrowed ||
    modeRank(next.mode) < modeRank(prev.mode) ||
    (prev.enabled && !next.enabled)
  );
}
export function positiveCutoffForChoice(
  g: EpisodeGroup,
  action: InboxAgentAction,
  playbook: InboxAgentPlaybook | undefined,
  desiredMode: InboxAgentMode,
  history: readonly NarrowedPolicyHistoryEntry[],
): number | undefined {
  let cutoff: number | undefined;
  for (const entry of history) {
    const prev = entry.previousPolicy;
    const next = entry.nextPolicy;
    if (
      entry.workspaceId !== g.workspaceId ||
      !prev.enabled ||
      !prev.eventKinds.includes(g.eventKind)
    )
      continue;
    if (
      g.eventKind === 'pr_attention' &&
      g.prSignals.length > 0 &&
      prev.prSignals &&
      !g.prSignals.some((s) => prev.prSignals!.includes(s))
    )
      continue;
    const removedEventKinds = prev.eventKinds.filter(
      (kind) => !next.eventKinds.includes(kind),
    );
    const removedActions = prev.allowedActions.filter(
      (a) => !next.allowedActions.includes(a),
    );
    const removedPlaybooks = prev.allowedPlaybooks.filter(
      (pb) => !next.allowedPlaybooks.includes(pb),
    );
    const removedSignals =
      next.prSignals !== undefined
        ? (prev.prSignals ?? [...INBOX_AGENT_PR_SIGNALS]).filter(
            (s) => !next.prSignals!.includes(s),
          )
        : [];
    const actionRestored =
      removedActions.includes(action) ||
      (action === 'dispatch_playbook' &&
        playbook !== undefined &&
        removedPlaybooks.includes(playbook));
    const signalRestored =
      g.eventKind === 'pr_attention' &&
      removedSignals.some((s) => g.prSignals.includes(s));
    const eventKindRestored = removedEventKinds.includes(g.eventKind);
    const modeRestored =
      modeRank(next.mode) < modeRank(prev.mode) &&
      modeRank(desiredMode) > modeRank(next.mode);
    if (
      !actionRestored &&
      !signalRestored &&
      !eventKindRestored &&
      !modeRestored
    )
      continue;
    cutoff = Math.max(cutoff ?? 0, entry.updatedAt);
  }
  return cutoff;
}
export function groupEpisodes(
  episodes: readonly InboxEpisode[],
): EpisodeGroup[] {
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
export const isSingleWs = (p: InboxAgentPolicy, ws: string) =>
  sameSet(p.workspaceIds, [ws]);
export const isActionSupported = (
  a: InboxAgentAction,
  s: InboxAgentSettings,
  playbooks: readonly InboxAgentPlaybook[],
) =>
  (BASE_ACTIONS.has(a) &&
    (a !== 'archive_session' || s.session.archive === 'on_completion')) ||
  (a === 'dispatch_playbook' &&
    playbooks.some((pb) => ALLOWED_PLAYBOOKS.has(pb))) ||
  (a === 'create_session' && s.session.allowCreate && !s.session.useWorktree);
export function hasAutoGrant(
  settings: InboxAgentSettings,
  ws: string,
  draft: Pick<
    InboxAgentPolicy,
    'eventKinds' | 'prSignals' | 'allowedActions' | 'allowedPlaybooks'
  >,
): boolean {
  return draft.eventKinds.every((kind) => {
    const signals = kind === 'pr_attention' ? draft.prSignals : undefined;
    const matching = settings.policies.filter(
      (p) =>
        p.enabled &&
        p.workspaceIds.includes(ws) &&
        p.eventKinds.includes(kind) &&
        (!signals ||
          !p.prSignals ||
          signals.some((s) => p.prSignals?.includes(s))),
    );
    // matchInboxPolicies intersects all matching rules; a signal filter cannot grant a wildcard.
    const covered = signals
      ? signals.every((s) =>
          matching.some((p) => !p.prSignals || p.prSignals.includes(s)),
        )
      : matching.some((p) => kind !== 'pr_attention' || !p.prSignals);
    return (
      covered &&
      matching.every(
        (p) =>
          p.mode === 'automatic' &&
          draft.allowedActions.every((a) => p.allowedActions.includes(a)) &&
          draft.allowedPlaybooks.every(
            (pb) =>
              p.allowedActions.includes('dispatch_playbook') &&
              p.allowedPlaybooks.includes(pb),
          ),
      )
    );
  });
}
export interface AssertDraftPolicyNoEscalationInput {
  kind: Exclude<InboxProposalKind, 'experience_candidate'>;
  workspaceId: string;
  draftPolicy: InboxAgentPolicy;
  currentSettings: InboxAgentSettings;
  isWorkspaceVisible: (workspaceId: string) => boolean;
  targetPolicy?: InboxAgentPolicy;
  retainedPolicy?: Pick<
    InboxAgentPolicy,
    'allowedActions' | 'allowedPlaybooks'
  >;
  requireEffectiveActions?: boolean;
  requireEpisodeMatch?: boolean;
  requireDefaultRuntime?: boolean;
  allowSamePolicy?: boolean;
  episodes?: readonly InboxEpisode[];
  evidenceEpisodeIds?: readonly string[];
}
function deny(cond: boolean, msg: string): void {
  if (cond) throw new InboxProposalError(403, msg);
}
export function assertDraftPolicyNoEscalation(
  input: AssertDraftPolicyNoEscalationInput,
): void {
  const {
    kind,
    workspaceId: ws,
    draftPolicy: d,
    currentSettings: cur,
    isWorkspaceVisible,
    targetPolicy: t,
    retainedPolicy,
    requireEffectiveActions = true,
    requireEpisodeMatch = true,
    requireDefaultRuntime = false,
    allowSamePolicy = false,
    episodes,
    evidenceEpisodeIds,
  } = input;
  deny(
    !isWorkspaceVisible(ws) || !cur.workspaceIds.includes(ws),
    'Workspace not authorized',
  );
  deny(
    !inboxAgentPolicySchema.safeParse(d).success,
    'Draft policy failed schema validation',
  );
  deny(
    d.workspaceIds.length !== 1 || d.workspaceIds[0] !== ws,
    'Draft policy workspaceIds must strictly match the proposal workspace',
  );
  deny(
    requireEffectiveActions &&
      d.enabled &&
      d.mode !== 'off' &&
      d.allowedActions.length === 0,
    'Enabled policy must allow at least one action',
  );
  deny(
    requireEffectiveActions &&
      d.enabled &&
      d.mode !== 'off' &&
      d.eventKinds.includes('pr_attention') &&
      d.prSignals !== undefined &&
      !d.prSignals.some(
        (signal) => signal !== 'mergeReady' && signal !== 'merged',
      ),
    'pr_attention filter must match a pending signal',
  );
  deny(
    modeRank(d.mode) > modeRank(cur.mode),
    'Draft policy mode exceeds global mode',
  );
  deny(
    d.mode === 'automatic' && !hasAutoGrant(cur, ws, d),
    'Draft policy cannot escalate mode above assist without prior automatic grant',
  );
  if (t && kind !== 'create_policy' && !allowSamePolicy) {
    deny(
      policySemanticallyEqual(d, t),
      'Draft policy must change the target policy',
    );
  }
  const retained = kind === 'create_policy' ? undefined : (retainedPolicy ?? t);
  const retainedActions = new Set(retained?.allowedActions ?? []);
  const retainedPlaybooks = new Set(retained?.allowedPlaybooks ?? []);
  const draftInactive = !d.enabled || d.mode === 'off';
  deny(
    requireDefaultRuntime &&
      !draftInactive &&
      d.allowedActions.includes('dispatch_playbook') &&
      d.allowedPlaybooks.includes(INBOX_REPLAY_READONLY_PLAYBOOK_ID) &&
      (cur.session.useWorktree || cur.executionModelServiceId !== undefined),
    'Read-only diagnosis is unavailable with the current session settings',
  );
  for (const a of d.allowedActions) {
    const settingsDependent = a === 'create_session' || a === 'archive_session';
    const createStrategyAllowed =
      a !== 'create_session' ||
      (cur.session.strategy ?? 'prefer_existing') !== 'existing_only' ||
      (episodes === undefined && requireEffectiveActions);
    const createRuntimeAllowed =
      a !== 'create_session' ||
      cur.executionModelServiceId === undefined ||
      (episodes === undefined && requireEffectiveActions);
    const currentlySupported =
      a === 'archive_session'
        ? cur.session.archive === 'on_completion'
        : isActionSupported(a, cur, d.allowedPlaybooks) &&
          createStrategyAllowed &&
          createRuntimeAllowed &&
          (!requireDefaultRuntime ||
            a !== 'create_session' ||
            (cur.session.strategy ?? 'prefer_existing') === 'new_per_case');
    const retainedAllowed =
      retainedActions.has(a) &&
      (draftInactive || !(settingsDependent && !currentlySupported)) &&
      (a !== 'dispatch_playbook' ||
        d.allowedPlaybooks.some(
          (pb) => ALLOWED_PLAYBOOKS.has(pb) || retainedPlaybooks.has(pb),
        ));
    deny(
      !currentlySupported && !retainedAllowed,
      `Draft policy action is not permitted: ${a}`,
    );
  }
  for (const pb of d.allowedPlaybooks) {
    deny(
      !ALLOWED_PLAYBOOKS.has(pb) && !retainedPlaybooks.has(pb),
      `Draft policy playbook is not permitted: ${pb}`,
    );
  }
  if (kind === 'tighten_policy') {
    deny(!t, 'Tighten policy proposal requires an existing target policy');
    deny(
      modeRank(d.mode) > modeRank(t!.mode),
      'Tighten policy cannot raise mode',
    );
    deny(
      d.allowedActions.some((a) => !t!.allowedActions.includes(a)),
      'Tighten policy cannot expand allowedActions',
    );
    deny(
      d.allowedPlaybooks.some((pb) => !t!.allowedPlaybooks.includes(pb)),
      'Tighten policy cannot expand allowedPlaybooks',
    );
    deny(
      d.eventKinds.some((k) => !t!.eventKinds.includes(k)),
      'Tighten policy cannot expand eventKinds',
    );
    deny(
      d.eventKinds.includes('pr_attention') &&
        t!.prSignals !== undefined &&
        (d.prSignals === undefined ||
          d.prSignals.some((s) => !t!.prSignals!.includes(s))),
      'Tighten policy cannot widen prSignals',
    );
  }
  if (
    t &&
    (kind === 'tighten_policy' || kind === 'update_policy') &&
    hasEffectiveAccessEscalation(kind, cur, ws, t, d, requireDefaultRuntime)
  )
    throw new InboxProposalError(403, 'Draft policy cannot broaden access');
  const policies =
    kind === 'create_policy'
      ? [...cur.policies, d]
      : cur.policies.map((p) => (p.id === (t?.id ?? d.id) ? d : p));
  deny(
    !inboxAgentSettingsSchema.safeParse({ ...cur, policies }).success,
    'Draft policy violates Inbox Agent settings constraints',
  );
  if (
    requireEffectiveActions &&
    !candidatePolicyActionsAreEffective(
      kind,
      cur,
      ws,
      d,
      t,
      undefined,
      episodes,
      {
        requireMatchedEpisode: requireEpisodeMatch,
        requireDefaultRuntime,
        evidenceEpisodeIds,
      },
    )
  ) {
    deny(
      true,
      'Draft policy actions are not effective under matching policies',
    );
  }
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
        (ep.eventKind === 'pr_merged_cleanup' ||
          ep.eventKind === 'turn_completed' ||
          ep.eventKind === 'sub_session_completed' ||
          ep.eventKind === 'pr_attention') &&
        (ep.eventKind === 'pr_merged_cleanup' || ep.outcome === 'completed')
      );
    case 'create_session':
      return (
        actionablePr &&
        settings.executionModelServiceId === undefined &&
        settings.session.allowCreate &&
        settings.session.useWorktree === false &&
        strategy !== 'existing_only' &&
        (ep.sessionOwnership === 'none' ||
          (strategy === 'new_per_case' && ep.sessionOwnership === 'developer'))
      );
    case 'dispatch_playbook':
      return isReadonlyDiagnosisEpisode(ep);
    default:
      return true;
  }
}
export function extractPositiveAction(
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
    !isReplayActionableEpisode(ep) ||
    !isActionSupported(action, settings, playbook ? [playbook] : []) ||
    !actionApplicableToEpisode(ep, settings, action)
  )
    return undefined;
  return { action, playbook };
}
const PASSIVE_TIGHTEN_ACTIONS = new Set<InboxAgentAction>([
  'defer',
  'escalate_human',
]);
export function buildTightenCandidate(
  g: EpisodeGroup,
  policy: InboxAgentPolicy,
  corrections: readonly InboxEpisode[],
  contradictionCount: number,
  settings: InboxAgentSettings,
  plannedSettings: InboxAgentSettings,
  isWorkspaceVisible: (workspaceId: string) => boolean,
  episodes: readonly InboxEpisode[],
): CandidateDraft {
  const supportCount = corrections.length;
  const evidenceEpisodeIds = corrections.map((ep) => ep.id);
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
  if (redirectedToDeveloper(g, corrections, contradictionCount)) {
    return buildExperienceCandidate(
      g,
      corrections,
      contradictionCount,
      'Repeated redirects indicate a session preference, not rejection of the policy.',
      policy,
    );
  }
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
  const rawBase = (): InboxAgentPolicy => ({
    ...structuredClone(policy),
    workspaceIds: [g.workspaceId],
    allowedActions: actions,
    allowedPlaybooks: playbooks,
  });
  const withClampedMode = (draft: InboxAgentPolicy): InboxAgentPolicy => ({
    ...draft,
    mode: minMode(
      draft.mode === 'automatic' &&
        !hasAutoGrant(settings, g.workspaceId, draft)
        ? 'assist'
        : draft.mode,
      settings.mode,
    ),
  });
  const baseDraft = () => withClampedMode(rawBase());
  const clampedMode = baseDraft().mode;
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
        episodes,
      });
      const tightenSettings: InboxAgentSettings = {
        ...plannedSettings,
        policies: plannedSettings.policies.some(
          (planned) => planned.id === policy.id,
        )
          ? plannedSettings.policies.map((planned) =>
              planned.id === policy.id ? policy : planned,
            )
          : [...plannedSettings.policies, policy],
      };
      if (
        !candidatePolicyActionsAreEffective(
          'tighten_policy',
          tightenSettings,
          g.workspaceId,
          draftPolicy,
          policy,
          undefined,
          episodes,
        )
      )
        return undefined;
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
        withClampedMode({ ...rawBase(), prSignals: remaining }),
        `Tighten policy ${policy.name}: remove PR signal(s) ${g.prSignals.join(', ')} after ${supportCount} operator corrections.`,
      );
      if (candidate) return candidate;
    }
  }
  // Lever 2: remove misfiring actions/playbooks when another supported action remains.
  const rejAct = new Set(
    corrections
      .filter(
        (ep) =>
          !(ep.proposedAction === 'dispatch_playbook' && ep.proposedPlaybook),
      )
      .map((ep) => ep.proposedAction)
      .filter((a): a is InboxAgentAction =>
        Boolean(a && !PASSIVE_TIGHTEN_ACTIONS.has(a)),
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
      withClampedMode({
        ...rawBase(),
        allowedActions: keptActs,
        allowedPlaybooks: keptActs.includes('dispatch_playbook') ? keptPbs : [],
      }),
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
function policySemanticallyEqual(
  a: InboxAgentPolicy,
  b: InboxAgentPolicy,
): boolean {
  const normalize = (p: InboxAgentPolicy) => ({
    ...p,
    workspaceIds: uniqSorted(p.workspaceIds),
    eventKinds: uniqSorted(p.eventKinds),
    prSignals: p.prSignals ? uniqSorted(p.prSignals) : p.prSignals,
    allowedActions: uniqSorted(p.allowedActions),
    allowedPlaybooks: uniqSorted(p.allowedPlaybooks),
  });
  return isDeepStrictEqual(normalize(a), normalize(b));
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

export function buildPositiveCandidate(
  g: EpisodeGroup,
  settings: InboxAgentSettings,
  learning: InboxAgentLearningSettings,
  existingPolicyIds: Set<string>,
  plannedSettings: InboxAgentSettings,
  narrowedHistory: readonly NarrowedPolicyHistoryEntry[],
  workspaceEpisodes: readonly InboxEpisode[],
  lockedTargetIds: ReadonlySet<string>,
  excludedFps: ReadonlySet<string>,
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
  const plannedCovered = policyScopeCovers(
    plannedSettings,
    g.workspaceId,
    g,
    desiredMode,
    actions,
    playbooks,
  );
  const evidenceEpisodeIds = dom.episodes
    .map((ep) => ep.id)
    .slice(0, MAX_EXPERIENCE_EVIDENCE_IDS);
  const label = dom.playbook ? `${dom.action} (${dom.playbook})` : dom.action;
  const sig =
    g.eventKind === 'pr_attention' && g.prSignals.length > 0
      ? ` [${g.prSignals.join(', ')}]`
      : '';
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
    if (policySemanticallyEqual(draftPolicy, updatable)) continue;
    if (
      plannedCovered &&
      !plannedSettings.policies.some((policy) =>
        policySemanticallyEqual(policy, draftPolicy),
      )
    )
      continue;
    if (
      excludedFps.has(
        proposalFingerprint({
          kind: 'update_policy',
          workspaceId: g.workspaceId,
          targetPolicyId: updatable.id,
          draftPolicy,
        }),
      )
    )
      continue;
    if (
      !candidatePolicyActionsAreEffective(
        'update_policy',
        settings,
        g.workspaceId,
        draftPolicy,
        updatable,
        { actions, playbooks },
        workspaceEpisodes,
        { evidenceEpisodeIds },
      ) ||
      !candidatePolicyActionsAreEffective(
        'update_policy',
        plannedSettings,
        g.workspaceId,
        draftPolicy,
        updatable,
        { actions, playbooks },
        workspaceEpisodes,
        { evidenceEpisodeIds },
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
  if (plannedCovered) {
    if (
      !plannedSettings.policies.some((policy) =>
        policySemanticallyEqual(policy, draftPolicy),
      )
    )
      return undefined;
  }
  if (
    excludedFps.has(
      proposalFingerprint({
        kind: 'create_policy',
        workspaceId: g.workspaceId,
        draftPolicy,
      }),
    )
  )
    return undefined;
  if (
    !candidatePolicyActionsAreEffective(
      'create_policy',
      plannedSettings,
      g.workspaceId,
      draftPolicy,
      undefined,
      undefined,
      workspaceEpisodes,
      { evidenceEpisodeIds },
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
  };
}
export function findUpdatablePolicies(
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
export function correctionRelevantToPolicy(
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
export function replayForCandidate(
  settings: InboxAgentSettings,
  c: Pick<
    CandidateDraft,
    'kind' | 'workspaceId' | 'targetPolicyId' | 'draftPolicy'
  >,
  episodes: readonly InboxEpisode[],
  nowMs: number,
  baselineSettings: InboxAgentSettings = settings,
): InboxReplayReport {
  const candidateSettings =
    c.kind === 'experience_candidate' || !c.draftPolicy
      ? baselineSettings
      : c.kind === 'create_policy'
        ? { ...settings, policies: [...settings.policies, c.draftPolicy] }
        : {
            ...settings,
            policies: settings.policies.map((p) =>
              p.id === c.targetPolicyId ? c.draftPolicy! : p,
            ),
          };
  return replayInboxPolicies({
    baselineSettings,
    candidateSettings,
    episodes,
    authorizedWorkspaceIds: [c.workspaceId],
    workspaceIds: [c.workspaceId],
    now: nowMs,
  });
}
export function effectiveDismissedFingerprints(
  proposals: Iterable<{
    status: string;
    kind: InboxProposalKind;
    workspaceId: string;
    targetPolicyId?: string;
    draftPolicy?: InboxAgentPolicy;
    draftExperience?: InboxExperienceDraft;
    evidenceEpisodeIds: string[];
  }>,
  scopedWorkspaces: readonly string[],
  getEpisodes: (workspaceId: string) => readonly InboxEpisode[],
): Set<string> {
  const fps = new Set<string>();
  for (const proposal of proposals) {
    if (proposal.status !== 'dismissed') continue;
    if (
      proposal.kind === 'experience_candidate' &&
      scopedWorkspaces.includes(proposal.workspaceId)
    ) {
      const ids = proposal.draftExperience
        ? experienceEvidenceIds(
            proposal.draftExperience,
            proposal.evidenceEpisodeIds,
          )
        : proposal.evidenceEpisodeIds;
      const live = new Set(
        getEpisodes(proposal.workspaceId).map((episode) => episode.id),
      );
      if (ids.length === 0 || ids.some((id) => !live.has(id))) continue;
    }
    fps.add(proposalFingerprint(proposal));
  }
  return fps;
}
export function preserveLiveExperienceEvidence(
  draft: InboxExperienceDraft,
  fallback: readonly string[],
  existing: InboxExperienceEntry | undefined,
  liveIds: ReadonlySet<string>,
): string[] {
  const requested = experienceEvidenceIds(draft, fallback).filter((id) =>
    liveIds.has(id),
  );
  if (!existing) return requested.slice(0, MAX_EXPERIENCE_EVIDENCE_IDS);
  const kept = uniqSorted(
    existing.evidenceEpisodeIds
      .filter((id) => liveIds.has(id))
      .slice(0, MAX_EXPERIENCE_EVIDENCE_IDS),
  );
  const seen = new Set(kept);
  for (const id of requested) {
    if (kept.length >= MAX_EXPERIENCE_EVIDENCE_IDS) break;
    if (!seen.has(id)) {
      kept.push(id);
      seen.add(id);
    }
  }
  return uniqSorted(kept);
}
export function experienceCandidateSupersedesProposal(
  candidateDraft: InboxExperienceDraft,
  candidateEvidence: readonly string[],
  liveEntries: readonly InboxExperienceEntry[],
  workspaceId: string,
  oldProposal: {
    draftExperience?: InboxExperienceDraft;
    evidenceEpisodeIds: readonly string[];
  },
  liveIds: ReadonlySet<string>,
): boolean {
  const candidateLive = uniqSorted(
    candidateEvidence.filter((id) => liveIds.has(id)),
  );
  const candidateSet = new Set(candidateLive);
  if (candidateSet.size === 0) return false;
  const matching = liveEntries.filter((entry) =>
    experienceContentMatches(entry, candidateDraft, workspaceId),
  );
  if (matching.length === 0) return false;
  const liveEvidence = (entry: InboxExperienceEntry) =>
    entry.evidenceEpisodeIds.filter((id) => liveIds.has(id));
  const candidateCoversLive = matching.every((entry) =>
    liveEvidence(entry).every((id) => candidateSet.has(id)),
  );
  const oldEvidence = (
    oldProposal.draftExperience
      ? experienceEvidenceIds(
          oldProposal.draftExperience,
          oldProposal.evidenceEpisodeIds,
        )
      : oldProposal.evidenceEpisodeIds
  ).filter((id) => liveIds.has(id));
  const oldSet = new Set(oldEvidence);
  const oldCoversLive = matching.every((entry) =>
    liveEvidence(entry).every((id) => oldSet.has(id)),
  );
  return (
    candidateCoversLive &&
    !oldCoversLive &&
    !sameSet(oldEvidence, candidateLive)
  );
}
