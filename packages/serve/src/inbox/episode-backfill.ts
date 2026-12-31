/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import {
  closeSync,
  fstatSync,
  lstatSync,
  realpathSync,
  readSync,
  statSync,
} from 'node:fs';
import { dirname, sep } from 'node:path';
import {
  cwdSidecarMatchesProject,
  readSessionCwdSidecar,
  sessionCwdSidecarPath,
} from '@qwen-code/qwen-code-core/services/session-cwd-sidecar.js';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import { parsePullRequestViewUrlParts } from '@qwen-code/qwen-code-core/utils/github-prs.js';
import { openSyncNoFollow } from '@qwen-code/qwen-code-core/utils/no-follow-open.js';
import { getProjectHash } from '@qwen-code/qwen-code-core/utils/paths.js';
import {
  inboxAgentActionSchema,
  inboxAgentPlaybookSchema,
  inboxAgentPrSignalSchema,
  type InboxAgentAction,
  type InboxAgentEventKind,
  type InboxAgentLearningSettings,
  type InboxAgentPlaybook,
  type InboxAgentPrSignal,
} from '@qwen-code/settings/config/serve-inbox-agent-schema.js';
import { z } from 'zod';
import type { WorkspaceRuntimeProvenance } from '../managed-scratch-workspace.js';
import { isInternalWorkspaceRuntime } from '../workspace-runtime-visibility.js';
import {
  computeInboxEpisodeDedupKey,
  inboxEpisodeUndoCorrelationKey,
  InboxEpisodeError,
  MAX_INBOX_EPISODE_CORRELATION_KEY_LENGTH,
  sanitizeInboxEpisodeSummary,
  type InboxEpisodeHumanAction,
  type InboxEpisodeInput,
  type InboxEpisodeOutcome,
  type InboxEpisodeSessionOwnership,
  type InboxEpisodeStore,
} from './episode-store.js';
import { DEFAULT_INBOX_AUDIT_FILE_BYTES } from './executor.js';

export const MIN_BACKFILL_SINCE_DAYS = 1;
export const MAX_BACKFILL_SINCE_DAYS = 90;
export const MIN_BACKFILL_MAX_SESSIONS = 1;
export const MAX_BACKFILL_MAX_SESSIONS = 200;

const DAY_MS = 86_400_000;
const MAX_FUTURE_RECORDED_AT_SKEW_MS = 5 * 60_000;
const MAX_WORKSPACES_PER_REQUEST = 64;
const MAX_SIDECAR_FILE_BYTES = 1024 * 1024;
// Matches SESSION_PR_URL_MAX_LENGTH in core's session-pr-service.
const MAX_SIDECAR_PR_URL_LENGTH = 2048;
const MAX_CASE_FILE_BYTES = 16 * 1024 * 1024;
const SAFE_SESSION_ID_RE = /^(?!\.\.?$)[\w.-]{1,160}$/;
const HAS_CONTROL_CHAR_RE = /\p{Cc}/u;

const opaqueId = z
  .string()
  .min(1)
  .max(512)
  .refine(
    (value) => value.trim().length > 0 && !HAS_CONTROL_CHAR_RE.test(value),
  );

export const inboxEpisodeBackfillRequestSchema = z
  .strictObject({
    workspaceIds: z.array(opaqueId).min(1).max(MAX_WORKSPACES_PER_REQUEST),
    sinceDays: z
      .int()
      .min(MIN_BACKFILL_SINCE_DAYS)
      .max(MAX_BACKFILL_SINCE_DAYS),
    maxSessions: z
      .int()
      .min(MIN_BACKFILL_MAX_SESSIONS)
      .max(MAX_BACKFILL_MAX_SESSIONS),
  })
  .refine(
    (value) => new Set(value.workspaceIds).size === value.workspaceIds.length,
    'Duplicate workspaceIds are not allowed',
  );

export type InboxEpisodeBackfillRequest = z.infer<
  typeof inboxEpisodeBackfillRequestSchema
>;

export interface InboxEpisodeBackfillResult {
  scannedSessions: number;
  addedEpisodes: number;
  skippedDuplicates: number;
}

export interface BackfillTrustedRuntime {
  readonly workspaceId: string;
  readonly workspaceCwd: string;
  readonly trusted: boolean;
  readonly sessionRuntimeBaseDir?: string;
  readonly provenance?: WorkspaceRuntimeProvenance;
  readonly generationGuard?: { readonly closed?: boolean };
}

export interface BackfillWorkspaceDirectory {
  readonly workspaceId: string;
  readonly workspaceCwd: string;
  readonly sessionRuntimeBaseDir?: string;
}

export interface InboxEpisodeBackfillDeps {
  store: Pick<InboxEpisodeStore, 'appendBatch'>;
  learning: () => InboxAgentLearningSettings;
  isWorkspaceAuthorized: (workspaceId: string) => boolean;
  resolveTrustedRuntime: (
    workspaceId: string,
  ) => BackfillTrustedRuntime | undefined;
  resolveWorkspaceRepoUrl?: (
    runtime: BackfillTrustedRuntime,
  ) => Promise<string | undefined> | string | undefined;
  listWorkspaceDirectories?: () => readonly BackfillWorkspaceDirectory[];
  auditFilePath?: string;
  caseFilePath?: string;
  now?: () => number;
}

const prActivitySchema = z.object({
  observedAt: z.string().optional(),
  commentsObservedAt: z.string().optional(),
  isDraft: z.boolean().optional(),
  mergeable: z.enum(['mergeable', 'conflicting', 'unknown']).optional(),
  mergeStateStatus: z.string().optional(),
  checks: z.enum(['none', 'passing', 'failing', 'pending']).optional(),
  reviewDecision: z
    .enum(['approved', 'changes_requested', 'review_required'])
    .optional(),
  unresolvedReviewThreads: z.number().int().nonnegative().optional(),
});

const sidecarPrSchema = z.object({
  number: z.number().int().positive(),
  url: z
    .string()
    .min(1)
    .max(MAX_SIDECAR_PR_URL_LENGTH)
    .refine(
      (value) => value.trim().length > 0 && !HAS_CONTROL_CHAR_RE.test(value),
    ),
  createdAt: z.string().optional(),
  state: z.enum(['open', 'merged', 'closed']).optional(),
  source: z.string().optional(),
  role: z.string().optional(),
  activity: prActivitySchema.optional(),
});

const auditEntrySchema = z.object({
  executionId: opaqueId,
  kind: z.enum(['archive_session', 'dispatch_playbook']),
  workspaceId: opaqueId,
  sessionId: opaqueId,
  eventId: opaqueId,
  title: z.string(),
  status: z.enum([
    'succeeded',
    'skipped_stale',
    'skipped_busy',
    'skipped_watching',
    'failed',
    'undone',
  ]),
  executedAt: z.number().finite().nonnegative(),
  undoneAt: z.number().finite().nonnegative().optional(),
  source: z.enum(['manual', 'autopilot']).optional(),
});

const auditIdentitySchema = z.object({
  workspaceId: opaqueId,
  executionId: opaqueId,
});

const auditSnapshotSchema = z.object({
  version: z.literal(1),
  entries: z.array(z.unknown()),
  suppressions: z.array(z.unknown()).optional(),
  pending: z.array(z.unknown()).optional(),
});

const correlationKeySchema = z
  .string()
  .min(1)
  .max(MAX_INBOX_EPISODE_CORRELATION_KEY_LENGTH)
  .refine(
    (value) => value.trim().length > 0 && !HAS_CONTROL_CHAR_RE.test(value),
  );

const caseJournalEntrySchema = z.object({
  evidence: z
    .object({
      signals: z.array(z.string()).optional(),
    })
    .optional(),
  proposedMode: z.enum(['assist', 'automatic']).optional(),
  case: z.object({
    id: opaqueId,
    correlationKey: correlationKeySchema,
    workspaceId: opaqueId,
    sessionId: opaqueId.optional(),
    policyIds: z.array(opaqueId),
    state: z.string(),
    title: z.string(),
    updatedAt: z.number().int().nonnegative(),
    decision: z
      .object({
        id: opaqueId,
        action: z.string(),
        playbookId: z.string().optional(),
      })
      .optional(),
  }),
  history: z
    .array(
      z.object({
        at: z.number().int().nonnegative(),
        state: z.string(),
        reason: z.string(),
        decisionId: opaqueId.optional(),
      }),
    )
    .optional(),
  feedback: z.array(
    z.object({
      caseId: opaqueId,
      decisionId: opaqueId,
      feedback: z.string(),
      outcome: z.string(),
      at: z.number().int().nonnegative(),
    }),
  ),
  intents: z
    .array(
      z.object({
        decisionId: opaqueId,
        action: z.string(),
        target: opaqueId.optional(),
        playbookId: z.string().optional(),
        signals: z.array(z.string()).optional(),
        policyIds: z.array(opaqueId).optional(),
        proposedMode: z.enum(['assist', 'automatic']).optional(),
        title: z.string().optional(),
        receipt: z
          .object({ id: opaqueId, sessionId: opaqueId.optional() })
          .optional(),
      }),
    )
    .optional(),
});

function readBoundedRegularFile(
  filePath: string,
  maxBytes: number,
  requirePrivateOwner: boolean,
): string | undefined {
  let fd: number | undefined;
  try {
    fd = openSyncNoFollow(filePath, { nonBlocking: true });
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size === 0 || stat.size > maxBytes) {
      return undefined;
    }
    if (
      requirePrivateOwner &&
      (stat.nlink !== 1 ||
        (process.platform !== 'win32' &&
          (Boolean(stat.mode & 0o077) || stat.uid !== process.getuid?.())))
    ) {
      return undefined;
    }
    const bytes = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < stat.size) {
      const n = readSync(fd, bytes, offset, stat.size - offset, offset);
      if (n === 0) break;
      offset += n;
    }
    if (offset !== stat.size) return undefined;
    return bytes.toString('utf8');
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function normalizeRepoCanonicalKey(url: string): string | undefined {
  const parts = parsePullRequestViewUrlParts(url);
  if (parts) {
    return `${parts.host.toLowerCase()}/${parts.owner.toLowerCase()}/${parts.repo.toLowerCase()}`;
  }
  try {
    const parsed = new URL(url);
    const segments = parsed.pathname
      .replace(/^\/+|\/+$/g, '')
      .replace(/\.git$/i, '')
      .split('/');
    if (segments.length >= 2) {
      return `${parsed.host.toLowerCase()}/${segments[0]!.toLowerCase()}/${segments[1]!.toLowerCase()}`;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function parseTimestampMs(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const parsed = Date.parse(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return undefined;
  return Math.floor(parsed);
}

function classifySidecarPr(pr: z.infer<typeof sidecarPrSchema>): {
  eventKind: InboxAgentEventKind;
  prSignals: InboxAgentPrSignal[];
  outcome: InboxEpisodeOutcome;
} | null {
  if (pr.state === 'merged') {
    return {
      eventKind: 'pr_merged_cleanup',
      prSignals: ['merged'],
      outcome: 'completed',
    };
  }
  if (pr.state !== 'open' || !pr.activity) return null;
  const a = pr.activity;
  const signals: InboxAgentPrSignal[] = [];
  if (a.mergeable === 'conflicting') signals.push('conflict');
  if (a.checks === 'failing') signals.push('failingCi');
  if (a.reviewDecision === 'changes_requested') {
    signals.push('changesRequested');
  }
  if ((a.unresolvedReviewThreads ?? 0) > 0) {
    signals.push('unresolvedThreads');
  }
  if (a.mergeStateStatus === 'behind') signals.push('behind');
  if (signals.length > 0) {
    return {
      eventKind: 'pr_attention',
      prSignals: signals,
      outcome: 'escalated',
    };
  }
  const observedAt = parseTimestampMs(a.observedAt);
  const commentsObservedAt = parseTimestampMs(a.commentsObservedAt);
  const fresh =
    observedAt !== undefined &&
    commentsObservedAt !== undefined &&
    commentsObservedAt >= observedAt;
  if (
    fresh &&
    !a.isDraft &&
    a.checks !== 'pending' &&
    a.reviewDecision !== 'review_required' &&
    (a.mergeStateStatus === 'clean' || a.mergeStateStatus === 'has_hooks')
  ) {
    return {
      eventKind: 'pr_ready_to_merge',
      prSignals: ['mergeReady'],
      outcome: 'escalated',
    };
  }
  return null;
}

function mapOwnershipFromPr(
  pr: z.infer<typeof sidecarPrSchema>,
): InboxEpisodeSessionOwnership {
  if (pr.role === 'review' || pr.role === 'verify' || pr.source === 'review') {
    return 'none';
  }
  if (pr.source === 'create' || pr.source === 'worktree') {
    return 'developer';
  }
  return 'none';
}

function parseSidecarPrList(
  raw: string,
): Array<z.infer<typeof sidecarPrSchema>> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  const list = Array.isArray(parsed)
    ? parsed
    : parsed &&
        typeof parsed === 'object' &&
        Array.isArray((parsed as { prs?: unknown }).prs)
      ? (parsed as { prs: unknown[] }).prs
      : undefined;
  if (!list) return [];
  const results: Array<z.infer<typeof sidecarPrSchema>> = [];
  for (const item of list) {
    const valid = sidecarPrSchema.safeParse(item);
    if (valid.success) results.push(valid.data);
  }
  return results;
}

interface SidecarCandidate {
  workspaceId: string;
  runtime: BackfillTrustedRuntime;
  sessionId: string;
  prPath: string;
  chatsDirIdentity: string | undefined;
  fileIdentity: string | undefined;
  mtimeMs: number;
  owned: boolean | undefined;
}

function cwdBelongsToWorkspace(cwd: string, workspaceCwd: string): boolean {
  const workspaceHash = getProjectHash(workspaceCwd);
  if (getProjectHash(cwd) === workspaceHash) return true;
  const marker = `${sep}.qwen${sep}worktrees${sep}`;
  const index = cwd.lastIndexOf(marker);
  return index > 0 && getProjectHash(cwd.slice(0, index)) === workspaceHash;
}

function filesystemIdentity(
  path: string,
  kind: 'directory' | 'file',
): string | undefined {
  try {
    const stat =
      kind === 'directory'
        ? statSync(path, { bigint: true })
        : lstatSync(path, { bigint: true });
    if (kind === 'directory' ? !stat.isDirectory() : !stat.isFile()) {
      return undefined;
    }
    if (stat.dev !== 0n || stat.ino !== 0n) {
      return `inode:${stat.dev}:${stat.ino}`;
    }
    const resolved = realpathSync(path);
    return `path:${process.platform === 'win32' ? resolved.toLowerCase() : resolved}`;
  } catch {
    return undefined;
  }
}

function readSidecarOwnership(
  service: SessionService,
  sessionId: string,
  archiveState: 'active' | 'archived',
  workspaceCwd: string,
): boolean | undefined {
  const sidecar = readSessionCwdSidecar(
    sessionCwdSidecarPath(
      service.getChatsDirForArchiveState(archiveState),
      sessionId,
    ),
  );
  if (!sidecar) return undefined;
  return (
    cwdBelongsToWorkspace(sidecar.cwd, workspaceCwd) ||
    cwdSidecarMatchesProject(
      sidecar,
      sidecar.cwd,
      getProjectHash(workspaceCwd),
      getProjectHash,
    )
  );
}

function collectSidecarCandidates(
  runtime: BackfillTrustedRuntime,
): SidecarCandidate[] {
  if (!runtime.sessionRuntimeBaseDir) return [];
  const service = new SessionService(runtime.workspaceCwd, {
    runtimeBaseDir: runtime.sessionRuntimeBaseDir,
  });
  const bySession = new Map<string, SidecarCandidate>();
  for (const archiveState of ['active', 'archived'] as const) {
    let sessionIds: string[];
    try {
      sessionIds = service.listSessionIdsWithPrSidecar(archiveState);
    } catch {
      continue;
    }
    for (const sessionId of sessionIds) {
      if (!SAFE_SESSION_ID_RE.test(sessionId)) continue;
      const prPath = service.getPrSessionPathForArchiveState(
        sessionId,
        archiveState,
      );
      let stat;
      try {
        stat = lstatSync(prPath);
      } catch {
        continue;
      }
      if (
        stat.isSymbolicLink() ||
        !stat.isFile() ||
        stat.size === 0 ||
        stat.size > MAX_SIDECAR_FILE_BYTES
      ) {
        continue;
      }
      const owned = readSidecarOwnership(
        service,
        sessionId,
        archiveState,
        runtime.workspaceCwd,
      );
      if (owned === false) continue;
      const mtimeMs = Math.floor(stat.mtimeMs);
      const existing = bySession.get(sessionId);
      if (!existing || mtimeMs > existing.mtimeMs) {
        bySession.set(sessionId, {
          workspaceId: runtime.workspaceId,
          runtime,
          sessionId,
          prPath,
          chatsDirIdentity: filesystemIdentity(dirname(prPath), 'directory'),
          fileIdentity: filesystemIdentity(prPath, 'file'),
          mtimeMs,
          owned,
        });
      }
    }
  }
  return [...bySession.values()];
}

function prioritizeDeveloperEvidence(
  candidates: readonly InboxEpisodeInput[],
): InboxEpisodeInput[] {
  const prioritized = [...candidates];
  const firstByKey = new Map<string, number>();
  for (let i = 0; i < prioritized.length; i++) {
    const candidate = prioritized[i]!;
    const key = computeInboxEpisodeDedupKey(candidate);
    const first = firstByKey.get(key);
    if (first === undefined) {
      firstByKey.set(key, i);
      continue;
    }
    if (
      prioritized[first]!.sessionOwnership !== 'developer' &&
      candidate.sessionOwnership === 'developer'
    ) {
      const previous = prioritized[first]!;
      prioritized[first] = candidate;
      prioritized[i] = previous;
    }
  }
  return prioritized;
}

function undoEpisodeId(workspaceId: string, executionId: string): string {
  const digest = createHash('sha256')
    .update(JSON.stringify([workspaceId, executionId]))
    .digest('hex');
  return `backfill-undo-${digest.slice(0, 32)}`;
}

function scanAuditLog(
  auditFilePath: string | undefined,
  authorizedWorkspaceIds: ReadonlySet<string>,
  sinceMs: number,
  untilMs: number,
  consumedUndoKeys: ReadonlySet<string>,
): InboxEpisodeInput[] {
  if (!auditFilePath) return [];
  const raw = readBoundedRegularFile(
    auditFilePath,
    DEFAULT_INBOX_AUDIT_FILE_BYTES,
    true,
  );
  if (!raw) return [];
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(raw);
  } catch {
    return [];
  }
  const snapshot = auditSnapshotSchema.safeParse(parsedJson);
  if (!snapshot.success) return [];
  const episodes: InboxEpisodeInput[] = [];
  const pendingKeys = new Set<string>();
  for (const rawPending of snapshot.data.pending ?? []) {
    const pending = auditIdentitySchema.safeParse(rawPending);
    if (!pending.success) continue;
    pendingKeys.add(
      JSON.stringify([pending.data.workspaceId, pending.data.executionId]),
    );
  }
  const seen = new Set<string>();
  const { entries, suppressions = [] } = snapshot.data;
  for (const [i, rawEntry] of [...suppressions, ...entries].entries()) {
    const parsedEntry = auditEntrySchema.safeParse(rawEntry);
    if (!parsedEntry.success) continue;
    const entry = parsedEntry.data;
    if (i < suppressions.length && entry.status !== 'undone') continue;
    const key = JSON.stringify([entry.workspaceId, entry.executionId]);
    if (i >= suppressions.length && pendingKeys.has(key)) continue;
    if (!authorizedWorkspaceIds.has(entry.workspaceId)) continue;
    if (entry.kind === 'archive_session' && consumedUndoKeys.has(key)) {
      seen.add(key);
      continue;
    }
    if (seen.has(key)) continue;
    seen.add(key);
    const recordedAt = Math.floor(entry.undoneAt ?? entry.executedAt);
    if (recordedAt < sinceMs || recordedAt > untilMs) continue;
    const humanAction: InboxEpisodeHumanAction =
      entry.status === 'undone'
        ? 'undo'
        : entry.status !== 'succeeded'
          ? 'none'
          : entry.source === 'autopilot'
            ? 'none'
            : entry.kind === 'archive_session'
              ? 'manual_archive'
              : 'accept';
    const outcome: InboxEpisodeOutcome =
      entry.status === 'undone'
        ? 'reverted'
        : entry.status === 'succeeded'
          ? 'completed'
          : entry.status === 'skipped_stale'
            ? 'expired'
            : 'cancelled';
    const auditUndoId =
      entry.kind === 'archive_session' && entry.status === 'undone'
        ? undoEpisodeId(entry.workspaceId, entry.executionId)
        : undefined;
    episodes.push({
      ...(auditUndoId ? { id: auditUndoId } : {}),
      source: 'backfill',
      workspaceId: entry.workspaceId,
      correlationKey:
        entry.kind === 'archive_session' && entry.status === 'undone'
          ? inboxEpisodeUndoCorrelationKey(entry.workspaceId, entry.executionId)
          : JSON.stringify([
              entry.workspaceId,
              'audit',
              entry.sessionId,
              entry.eventId,
            ]),
      // Archive receipts do not prove that a PR was merged.
      eventKind:
        entry.kind === 'archive_session' ? 'turn_completed' : 'pr_attention',
      prSignals: [],
      sessionOwnership: 'developer',
      hadActiveWatch: entry.status === 'skipped_watching',
      proposedAction: entry.kind,
      policyIds: [],
      humanAction,
      outcome,
      summary: sanitizeInboxEpisodeSummary(entry.title),
      recordedAt,
    });
  }
  return episodes;
}

function parseOptionalAction(value: unknown): InboxAgentAction | undefined {
  const parsed = inboxAgentActionSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

function parseOptionalPlaybook(value: unknown): InboxAgentPlaybook | undefined {
  const parsed = inboxAgentPlaybookSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

function parsePrSignals(
  raw: readonly string[] | undefined,
): InboxAgentPrSignal[] {
  if (!raw) return [];
  const valid: InboxAgentPrSignal[] = [];
  for (const signal of raw) {
    const parsed = inboxAgentPrSignalSchema.safeParse(signal);
    if (parsed.success) valid.push(parsed.data);
  }
  return valid;
}

function deriveCaseEventKind(
  correlationKey: string,
  prSignals: readonly InboxAgentPrSignal[],
): InboxAgentEventKind | undefined {
  let tuple: unknown;
  try {
    tuple = JSON.parse(correlationKey);
  } catch {
    return undefined;
  }
  if (!Array.isArray(tuple) || tuple[1] !== 'pr') {
    return undefined;
  }
  if (prSignals.includes('merged')) return 'pr_merged_cleanup';
  if (prSignals.length === 1 && prSignals[0] === 'mergeReady') {
    return 'pr_ready_to_merge';
  }
  return 'pr_attention';
}

function mapFeedbackHumanAction(
  feedback: string,
): InboxEpisodeHumanAction | undefined {
  switch (feedback) {
    case 'accept':
    case 'reject':
    case 'redirect':
    case 'defer':
    case 'cancel':
    case 'undo':
      return feedback;
    default:
      return undefined;
  }
}

function mapFeedbackOutcome(
  humanAction: InboxEpisodeHumanAction,
): InboxEpisodeOutcome {
  if (humanAction === 'undo') return 'reverted';
  if (humanAction === 'cancel') return 'cancelled';
  if (humanAction === 'accept') return 'completed';
  return 'escalated';
}

const CONTEXT_OVERWRITE_REASONS = new Set([
  'evidence',
  'review_required',
  'human_review',
  'pr_ready_to_merge',
  'pr_merged_cleanup',
]);

interface CaseJournalScan {
  episodes: InboxEpisodeInput[];
  consumedUndoKeys: Set<string>;
}

function scanCaseJournal(
  caseFilePath: string | undefined,
  authorizedWorkspaceIds: ReadonlySet<string>,
  sinceMs: number,
  untilMs: number,
): CaseJournalScan {
  const consumedUndoKeys = new Set<string>();
  if (!caseFilePath) return { episodes: [], consumedUndoKeys };
  const raw = readBoundedRegularFile(caseFilePath, MAX_CASE_FILE_BYTES, true);
  if (!raw) return { episodes: [], consumedUndoKeys };
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(raw);
  } catch {
    return { episodes: [], consumedUndoKeys };
  }
  if (!Array.isArray(parsedJson)) return { episodes: [], consumedUndoKeys };
  const episodes: InboxEpisodeInput[] = [];
  for (const item of parsedJson) {
    const parsed = caseJournalEntrySchema.safeParse(item);
    if (!parsed.success) continue;
    const row = parsed.data;
    if (!authorizedWorkspaceIds.has(row.case.workspaceId)) continue;
    const currentDecision = row.case.decision;
    const history = row.history ?? [];
    let attributedDecisionId = currentDecision?.id;
    if (!attributedDecisionId) {
      for (let i = history.length - 1; i >= 0; i--) {
        const decisionId = history[i]!.decisionId;
        if (decisionId !== undefined) {
          attributedDecisionId = decisionId;
          break;
        }
      }
      if (!attributedDecisionId) continue;
    }
    const firstDecisionIndex = history.findIndex(
      (entry) => entry.decisionId === attributedDecisionId,
    );
    const feedbackContextOverwritten =
      firstDecisionIndex >= 0 &&
      history
        .slice(firstDecisionIndex)
        .some((entry) => CONTEXT_OVERWRITE_REASONS.has(entry.reason));
    const decisionContext =
      currentDecision?.id === attributedDecisionId
        ? currentDecision
        : undefined;
    const prSignals = parsePrSignals(row.evidence?.signals);
    const eventKind = deriveCaseEventKind(row.case.correlationKey, prSignals);
    if (!eventKind) continue;
    const summary = sanitizeInboxEpisodeSummary(row.case.title);
    const intentsByDecision = new Map(
      (row.intents ?? []).map((intent) => [intent.decisionId, intent]),
    );
    const privateSession = row.intents?.find(
      (intent) => intent.action === 'create_session',
    )?.receipt?.sessionId;
    const humanDecisions = new Set<string>();

    for (const fb of row.feedback) {
      const humanAction = mapFeedbackHumanAction(fb.feedback);
      if (!humanAction || fb.caseId !== row.case.id || fb.at > untilMs)
        continue;
      humanDecisions.add(fb.decisionId);
      if (
        feedbackContextOverwritten ||
        fb.at < sinceMs ||
        fb.decisionId !== attributedDecisionId
      ) {
        continue;
      }
      const intent = intentsByDecision.get(fb.decisionId);
      const proposedAction = parseOptionalAction(
        intent?.action ?? decisionContext?.action,
      );
      const proposedPlaybook = parseOptionalPlaybook(
        intent?.playbookId ?? decisionContext?.playbookId,
      );
      const sessionId =
        intent?.target ??
        intent?.receipt?.sessionId ??
        (decisionContext ? row.case.sessionId : undefined);
      const isPrivate =
        proposedAction !== 'create_session' &&
        !!privateSession &&
        privateSession === sessionId;
      const undoReceiptId =
        humanAction === 'undo' && intent?.action === 'archive_session'
          ? intent.receipt?.id
          : undefined;
      if (undoReceiptId) {
        consumedUndoKeys.add(
          JSON.stringify([row.case.workspaceId, undoReceiptId]),
        );
      }
      episodes.push({
        ...(undoReceiptId
          ? { id: undoEpisodeId(row.case.workspaceId, undoReceiptId) }
          : {}),
        source: 'backfill',
        workspaceId: row.case.workspaceId,
        correlationKey: undoReceiptId
          ? inboxEpisodeUndoCorrelationKey(row.case.workspaceId, undoReceiptId)
          : row.case.correlationKey,
        eventKind,
        prSignals,
        sessionOwnership: isPrivate ? 'agent_private' : 'developer',
        ...(isPrivate && humanAction === 'accept'
          ? { selectedTargetKind: 'agent_private' }
          : {}),
        hadActiveWatch: false,
        ...(proposedAction ? { proposedAction } : {}),
        ...(proposedPlaybook ? { proposedPlaybook } : {}),
        proposedMode: intent?.proposedMode ?? row.proposedMode,
        policyIds:
          intent?.action === 'dispatch_playbook'
            ? (intent.policyIds ?? row.case.policyIds)
            : row.case.policyIds,
        humanAction,
        outcome: mapFeedbackOutcome(humanAction),
        caseId: row.case.id,
        decisionId: fb.decisionId,
        summary,
        recordedAt: Math.floor(fb.at),
      });
    }

    for (const [histIndex, hist] of history.entries()) {
      if (
        hist.at < sinceMs ||
        hist.at > untilMs ||
        hist.reason !== 'readonly_diagnosis_ready' ||
        !hist.decisionId
      ) {
        continue;
      }
      const firstHistDecisionIndex = history.findIndex(
        (entry) => entry.decisionId === hist.decisionId,
      );
      if (
        firstHistDecisionIndex >= 0 &&
        history
          .slice(firstHistDecisionIndex, histIndex + 1)
          .some((entry) => CONTEXT_OVERWRITE_REASONS.has(entry.reason))
      ) {
        continue;
      }
      const histIntent = intentsByDecision.get(hist.decisionId);
      if (!histIntent?.receipt || histIntent.action !== 'dispatch_playbook')
        continue;
      const histPlaybook = parseOptionalPlaybook(
        histIntent.playbookId ??
          (decisionContext?.id === hist.decisionId
            ? decisionContext.playbookId
            : undefined),
      );
      const contextOverwrittenAfter = history
        .slice(histIndex + 1)
        .some((entry) => CONTEXT_OVERWRITE_REASONS.has(entry.reason));
      const ownContext =
        hist.decisionId === attributedDecisionId && !contextOverwrittenAfter;
      const histSignals = histIntent.signals
        ? parsePrSignals(histIntent.signals)
        : ownContext
          ? prSignals
          : [];
      const histEventKind = deriveCaseEventKind(
        row.case.correlationKey,
        histSignals,
      );
      if (!histEventKind) continue;
      episodes.push({
        source: 'backfill',
        workspaceId: row.case.workspaceId,
        correlationKey: row.case.correlationKey,
        eventKind: histEventKind,
        prSignals: histSignals,
        sessionOwnership: 'agent_private',
        hadActiveWatch: false,
        proposedAction: 'dispatch_playbook',
        ...(histPlaybook ? { proposedPlaybook: histPlaybook } : {}),
        proposedMode:
          histIntent.proposedMode ??
          (ownContext ? row.proposedMode : undefined),
        policyIds:
          histIntent.policyIds ?? (ownContext ? row.case.policyIds : []),
        humanAction: 'none',
        ...(humanDecisions.has(hist.decisionId)
          ? { hasHumanDecision: true }
          : {}),
        outcome: 'readonly_diagnosis_ready',
        caseId: row.case.id,
        decisionId: hist.decisionId,
        summary: sanitizeInboxEpisodeSummary(
          histIntent.title ?? (ownContext ? row.case.title : ''),
        ),
        recordedAt: Math.floor(hist.at),
      });
    }
  }
  return { episodes, consumedUndoKeys };
}

function resolveWorkspaceChatsDirIdentities(
  directory: BackfillWorkspaceDirectory,
): string[] | undefined {
  try {
    const service = new SessionService(
      directory.workspaceCwd,
      directory.sessionRuntimeBaseDir
        ? { runtimeBaseDir: directory.sessionRuntimeBaseDir }
        : undefined,
    );
    const activeIdentity = filesystemIdentity(
      service.getChatsDirForArchiveState('active'),
      'directory',
    );
    if (!activeIdentity) return undefined;
    const identities = [activeIdentity];
    const archivedDir = service.getChatsDirForArchiveState('archived');
    try {
      const archivedStat = statSync(archivedDir, { bigint: true });
      if (archivedStat.isDirectory()) {
        const archivedIdentity = filesystemIdentity(archivedDir, 'directory');
        if (!archivedIdentity) return undefined;
        identities.push(archivedIdentity);
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') return undefined;
    }
    return identities;
  } catch {
    return undefined;
  }
}

export function createInboxEpisodeBackfill(deps: InboxEpisodeBackfillDeps) {
  const now = deps.now ?? Date.now;

  function assertLearningEnabled(): void {
    if (!deps.learning().enabled) {
      throw new InboxEpisodeError(403, 'Inbox learning is disabled');
    }
  }

  function resolveAuthorizedRuntime(
    workspaceId: string,
  ): BackfillTrustedRuntime {
    if (!deps.isWorkspaceAuthorized(workspaceId)) {
      throw new InboxEpisodeError(403, 'Workspace not authorized');
    }
    const runtime = deps.resolveTrustedRuntime(workspaceId);
    if (
      !runtime ||
      !runtime.trusted ||
      runtime.workspaceId !== workspaceId ||
      isInternalWorkspaceRuntime(runtime) ||
      runtime.generationGuard?.closed
    ) {
      throw new InboxEpisodeError(403, 'Workspace not authorized');
    }
    return runtime;
  }

  return async function backfill(
    rawRequest: unknown,
  ): Promise<InboxEpisodeBackfillResult> {
    const parsed = inboxEpisodeBackfillRequestSchema.safeParse(rawRequest);
    if (!parsed.success) {
      throw new InboxEpisodeError(400, 'Invalid backfill request');
    }
    assertLearningEnabled();
    const { workspaceIds, sinceDays, maxSessions } = parsed.data;
    const runtimes = new Map<string, BackfillTrustedRuntime>();
    for (const workspaceId of workspaceIds) {
      runtimes.set(workspaceId, resolveAuthorizedRuntime(workspaceId));
    }

    const nowMs = now();
    const sinceMs = nowMs - sinceDays * DAY_MS;
    const untilMs = nowMs + MAX_FUTURE_RECORDED_AT_SKEW_MS;
    const repoKeys = new Map<string, string | undefined>();
    if (deps.resolveWorkspaceRepoUrl) {
      for (const [workspaceId, runtime] of runtimes) {
        assertLearningEnabled();
        const repoUrl = await deps.resolveWorkspaceRepoUrl(runtime);
        repoKeys.set(
          workspaceId,
          repoUrl ? normalizeRepoCanonicalKey(repoUrl) : undefined,
        );
        assertLearningEnabled();
      }
    }

    const registryEntries = deps.listWorkspaceDirectories?.();
    let registryComplete = registryEntries !== undefined;
    const registryChatsDirs = new Map<string, Set<string>>();
    const registryChatsDirByWorkspace = new Map<string, Set<string>>();
    for (const entry of registryEntries ?? []) {
      if (!entry.sessionRuntimeBaseDir) {
        registryComplete = false;
        continue;
      }
      const identities = resolveWorkspaceChatsDirIdentities(entry);
      if (!identities) {
        registryComplete = false;
        continue;
      }
      const workspaceKey = JSON.stringify([
        entry.workspaceId,
        entry.workspaceCwd,
      ]);
      const workspaceIdentities =
        registryChatsDirByWorkspace.get(workspaceKey) ?? new Set<string>();
      for (const identity of identities) {
        const ids = registryChatsDirs.get(identity) ?? new Set<string>();
        ids.add(entry.workspaceId);
        registryChatsDirs.set(identity, ids);
        workspaceIdentities.add(identity);
      }
      registryChatsDirByWorkspace.set(workspaceKey, workspaceIdentities);
    }
    const sharedChatsDirs = new Set(
      [...registryChatsDirs.entries()]
        .filter(([, ids]) => ids.size > 1)
        .map(([chatsDir]) => chatsDir),
    );

    const allSidecars: SidecarCandidate[] = [];
    for (const [workspaceId, runtime] of runtimes) {
      assertLearningEnabled();
      if (resolveAuthorizedRuntime(workspaceId) !== runtime) {
        throw new InboxEpisodeError(403, 'Workspace not authorized');
      }
      allSidecars.push(...collectSidecarCandidates(runtime));
    }
    const sidecarsByPath = new Map<string, number>();
    for (const sidecar of allSidecars) {
      const key = sidecar.fileIdentity ?? `path:${sidecar.prPath}`;
      sidecarsByPath.set(key, (sidecarsByPath.get(key) ?? 0) + 1);
    }
    const eligibleSidecars = allSidecars.filter(
      (sidecar) =>
        sidecar.owned === true ||
        (sidecar.owned === undefined &&
          registryEntries !== undefined &&
          registryComplete &&
          sidecar.chatsDirIdentity !== undefined &&
          sidecar.fileIdentity !== undefined &&
          !sharedChatsDirs.has(sidecar.chatsDirIdentity) &&
          registryChatsDirByWorkspace
            .get(
              JSON.stringify([
                sidecar.workspaceId,
                sidecar.runtime.workspaceCwd,
              ]),
            )
            ?.has(sidecar.chatsDirIdentity) === true &&
          sidecarsByPath.get(sidecar.fileIdentity) === 1),
    );
    eligibleSidecars.sort(
      (a, b) =>
        b.mtimeMs - a.mtimeMs ||
        a.workspaceId.localeCompare(b.workspaceId) ||
        a.sessionId.localeCompare(b.sessionId),
    );
    const selectedSidecars = eligibleSidecars.slice(0, maxSessions);
    const candidates: InboxEpisodeInput[] = [];

    for (const sidecar of selectedSidecars) {
      if (resolveAuthorizedRuntime(sidecar.workspaceId) !== sidecar.runtime) {
        throw new InboxEpisodeError(403, 'Workspace not authorized');
      }
      const raw = readBoundedRegularFile(
        sidecar.prPath,
        MAX_SIDECAR_FILE_BYTES,
        false,
      );
      if (!raw) continue;
      const expectedRepoKey = repoKeys.get(sidecar.workspaceId);
      for (const pr of parseSidecarPrList(raw)) {
        if (pr.source === 'review') continue;
        const prRepoKey = normalizeRepoCanonicalKey(pr.url);
        if (expectedRepoKey && prRepoKey !== expectedRepoKey) continue;
        const classified = classifySidecarPr(pr);
        if (!classified) continue;
        const recordedAt =
          parseTimestampMs(pr.activity?.observedAt) ??
          parseTimestampMs(pr.createdAt) ??
          sidecar.mtimeMs;
        if (recordedAt < sinceMs || recordedAt > untilMs) continue;
        const repoSegment = prRepoKey ?? pr.url;
        const correlationKeyParts: Array<string | number> = [
          sidecar.workspaceId,
          'pr',
          repoSegment,
          pr.number,
        ];
        if (classified.eventKind === 'pr_merged_cleanup') {
          correlationKeyParts.push('merged');
        }
        candidates.push({
          source: 'backfill',
          workspaceId: sidecar.workspaceId,
          correlationKey: JSON.stringify(correlationKeyParts),
          eventKind: classified.eventKind,
          prSignals: classified.prSignals,
          sessionOwnership: mapOwnershipFromPr(pr),
          hadActiveWatch: false,
          policyIds: [],
          humanAction: 'none',
          outcome: classified.outcome,
          summary: sanitizeInboxEpisodeSummary(
            `Backfill PR #${pr.number} (${classified.prSignals.join(', ')})`,
          ),
          recordedAt,
        });
      }
    }

    const authorizedSet = new Set(workspaceIds);
    const caseScan = scanCaseJournal(
      deps.caseFilePath,
      authorizedSet,
      sinceMs,
      untilMs,
    );
    candidates.push(
      ...scanAuditLog(
        deps.auditFilePath,
        authorizedSet,
        sinceMs,
        untilMs,
        caseScan.consumedUndoKeys,
      ),
    );
    candidates.push(...caseScan.episodes);

    assertLearningEnabled();
    for (const [workspaceId, runtime] of runtimes) {
      if (resolveAuthorizedRuntime(workspaceId) !== runtime) {
        throw new InboxEpisodeError(403, 'Workspace not authorized');
      }
    }

    const replaceAttributableIds = [...caseScan.consumedUndoKeys].map((key) => {
      const [workspaceId, executionId] = JSON.parse(key) as [string, string];
      return undoEpisodeId(workspaceId, executionId);
    });
    const { addedEpisodes, skippedDuplicates } = deps.store.appendBatch(
      prioritizeDeveloperEvidence(candidates),
      { replaceAttributableIds },
    );

    return {
      scannedSessions: selectedSidecars.length,
      addedEpisodes,
      skippedDuplicates,
    };
  };
}

export type InboxEpisodeBackfillRunner = ReturnType<
  typeof createInboxEpisodeBackfill
>;
