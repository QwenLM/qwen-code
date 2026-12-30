/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomUUID } from 'node:crypto';
import { closeSync, fstatSync, mkdirSync, readSync, type Stats } from 'node:fs';
import { dirname } from 'node:path';
import { atomicWriteFileSync } from '@qwen-code/qwen-code-core/utils/atomicFileWrite.js';
import { isInboxHttpModelId } from '@qwen-code/qwen-code-core/utils/inbox-http-model-id.js';
import { openSyncNoFollow } from '@qwen-code/qwen-code-core/utils/no-follow-open.js';
import { z } from 'zod';
import {
  inboxModelRoutingAuditSchema,
  type InboxModelRoutingAudit,
} from './model-pool-runtime.js';

export type InboxExecutableActionKind = 'archive_session' | 'dispatch_playbook';
export type InboxExecutionSource = 'manual' | 'autopilot';
export type InboxArchiveAdmissionPhase =
  | 'before_close'
  | 'after_close'
  | 'verify_after_close';
export type InboxArchiveAdmissionAssertion = (
  phase: InboxArchiveAdmissionPhase,
) => void | Promise<void>;
export type InboxArchiveSessionResult =
  | { ok: true; maintenanceError?: string }
  | { ok: false; reason: string };

export interface InboxActionCandidate {
  actionId: string;
  kind: InboxExecutableActionKind;
  workspaceId: string;
  sessionId: string;
  eventId: string;
  eventVersion: string;
  /** Additional sibling events consolidated into this action; all must remain current on execute. */
  mergedEvents?: ReadonlyArray<{ eventId: string; eventVersion: string }>;
  playbookId?: string;
  prSignals?: readonly string[];
  promptText?: string;
  /** Optional PR watch key (from `prWatchKey`) for PR-scoped watch collision checks. */
  watchKey?: string;
  /** Execution provenance; omitted defaults to manual. */
  source?: InboxExecutionSource;
  title: string;
  reason: string;
  issuedAt: number;
}

export type InboxAuditStatus =
  | 'succeeded'
  | 'skipped_stale'
  | 'skipped_busy'
  | 'skipped_watching'
  | 'failed'
  | 'undone';

export interface InboxAuditEntry {
  executionId: string;
  actionId: string;
  kind: InboxExecutableActionKind;
  workspaceId: string;
  sessionId: string;
  eventId: string;
  eventVersion: string;
  mergedEvents?: ReadonlyArray<{ eventId: string; eventVersion: string }>;
  title: string;
  status: InboxAuditStatus;
  detail?: string;
  executedAt: number;
  undoneAt?: number;
  canUndo: boolean;
  source?: InboxExecutionSource;
  modelRouting?: InboxModelRoutingAudit;
}

export interface InboxExecutorDeps<TRuntime = unknown> {
  /** Return trusted runtime strictly matching workspaceId, or undefined. Never fallback to primary. */
  getTrustedRuntime: (workspaceId: string) => TRuntime | undefined;
  /** Per-event optimistic lock: true iff eventId is still active at exact eventVersion. */
  isEventVersionCurrent: (eventId: string, eventVersion: string) => boolean;
  /** Live idle check on the target session inside runtime. */
  isSessionIdle: (
    runtime: TRuntime,
    sessionId: string,
  ) => Promise<boolean> | boolean;
  /**
   * PR watch collision check. Returns:
   * - false: confirmed no active watch
   * - true: active watch present
   * - undefined: watch probe failed -> fail closed (treat as watching!)
   */
  hasActivePrWatch: (
    runtime: TRuntime,
    sessionId: string,
    watchKey?: string,
  ) => Promise<boolean | undefined>;
  /** Archive session with requireIdle semantics; returns ok or error reason. */
  archiveSession: (
    runtime: TRuntime,
    sessionId: string,
    assertAdmission?: InboxArchiveAdmissionAssertion,
  ) => Promise<InboxArchiveSessionResult>;
  /** Unarchive session for undo; returns ok or error reason. */
  unarchiveSession: (
    runtime: TRuntime,
    sessionId: string,
  ) => Promise<{ ok: true } | { ok: false; reason: string }>;
  /** Dispatch canonical prompt to idle session with deterministic idempotencyKey. */
  dispatchPrompt: (
    runtime: TRuntime,
    sessionId: string,
    promptText: string,
    idempotencyKey: string,
  ) => Promise<{ ok: true } | { ok: false; reason: string }>;
  /**
   * Optional session-scoped model switch invoked before `dispatchPrompt` when
   * an explicit `modelServiceId` is passed on `execute()`. Must not persist
   * workspace or global default model settings.
   */
  setSessionModel?: (
    runtime: TRuntime,
    sessionId: string,
    modelServiceId: string,
  ) => Promise<{ ok: true } | { ok: false; reason: string }>;
  /**
   * Optional default repair model pool applicator invoked before
   * `dispatchPrompt` when `execute()` omits `modelServiceId`. Must return
   * `{ ok: true }` (no-op when unconfigured) to proceed, or `{ ok: false, reason }`
   * to fail closed without dispatching.
   */
  applyDefaultRepairModel?: (
    runtime: TRuntime,
    sessionId: string,
  ) => Promise<{ ok: true } | { ok: false; reason: string }>;
  /**
   * Optional model-pool-aware playbook dispatcher invoked when `execute()`
   * omits an explicit `modelServiceId`. Returns `{ mode: 'legacy' }` when no
   * matching model pool is configured so the executor preserves legacy repair
   * routing unchanged.
   */
  dispatchPlaybookWithModelPool?: (input: {
    runtime: TRuntime;
    workspaceId: string;
    sessionId: string;
    prSignals: readonly string[];
    promptText: string;
    idempotencyKey: string;
    signal?: AbortSignal;
  }) => Promise<
    | { mode: 'legacy' }
    | { ok: true; modelRouting: InboxModelRoutingAudit }
    | { ok: false; reason: string; modelRouting?: InboxModelRoutingAudit }
  >;
  /** Optional private audit persistence path (0600 atomic write). */
  auditFilePath?: string;
  /**
   * Optional live revalidation invoked inside the per-target lock right before
   * executing an autopilot candidate. Must re-read current event and session
   * evidence; false or thrown failures skip the target fail-closed.
   */
  revalidateAutopilotCandidate?: (
    target: {
      workspaceId: string;
      sessionId: string;
      eventId: string;
      eventVersion: string;
    },
    signal?: AbortSignal,
  ) => Promise<boolean>;
  now?: () => number;
  candidateTtlMs?: number;
  maxCandidates?: number;
  maxAuditEntries?: number;
  /** Separate cap for undo anti-bounce tombstones, independent of audit history. */
  maxSuppressionEntries?: number;
}

export interface InboxExecuteRequest {
  actionIds: readonly string[];
  confirmed: boolean;
  modelServiceId?: string;
  /** Optional cancellation signal (e.g. autopilot disabled mid-tick). */
  signal?: AbortSignal;
}

export interface InboxActionExecutor {
  registerCandidates(candidates: readonly InboxActionCandidate[]): void;
  execute(request: InboxExecuteRequest): Promise<InboxAuditEntry[]>;
  undo(executionId: string): Promise<InboxAuditEntry>;
  listAudit(): InboxAuditEntry[];
  isAutopilotSuppressed(target: {
    workspaceId: string;
    sessionId: string;
    eventId: string;
    eventVersion: string;
  }): boolean;
}

export class InboxExecutionError extends Error {
  readonly status: number;

  constructor(message: string, status: number = 400) {
    super(message);
    this.name = 'InboxExecutionError';
    this.status = status;
  }
}

type StoredCandidate =
  | (Omit<InboxActionCandidate, 'kind' | 'promptText'> & {
      kind: 'archive_session';
    })
  | (Omit<InboxActionCandidate, 'kind' | 'promptText'> & {
      kind: 'dispatch_playbook';
      promptText: string;
    });

const DEFAULT_CANDIDATE_TTL_MS = 30 * 60 * 1000;
const DEFAULT_MAX_CANDIDATES = 500;
const DEFAULT_MAX_AUDIT_ENTRIES = 200;
const DEFAULT_MAX_SUPPRESSION_ENTRIES = 200;
const MAX_BATCH_ACTIONS = 100;
const MAX_ID_LENGTH = 256;
const MAX_TITLE_LENGTH = 200;
const MAX_REASON_LENGTH = 400;
const MAX_DETAIL_LENGTH = 200;
const MAX_AUDIT_FILE_BYTES = 1024 * 1024;
const AUDIT_ENTRY_BYTE_ALLOWANCE = 8 * 1024;

function computeMaxAuditFileBytes(
  maxAuditEntries: number,
  maxSuppressionEntries: number,
): number {
  // Normal entries, pending duplicates retained in entries, confirmed undo
  // tombstones and pending undo intents are each bounded by these limits.
  return Math.max(
    MAX_AUDIT_FILE_BYTES,
    (maxAuditEntries + maxSuppressionEntries * 3) * AUDIT_ENTRY_BYTE_ALLOWANCE,
  );
}

export const DEFAULT_INBOX_AUDIT_FILE_BYTES = computeMaxAuditFileBytes(
  DEFAULT_MAX_AUDIT_ENTRIES,
  DEFAULT_MAX_SUPPRESSION_ENTRIES,
);

const auditEntrySchema = z
  .strictObject({
    executionId: z.string().min(1).max(MAX_ID_LENGTH),
    actionId: z.string().min(1).max(MAX_ID_LENGTH),
    kind: z.enum(['archive_session', 'dispatch_playbook']),
    workspaceId: z.string().max(MAX_ID_LENGTH),
    sessionId: z.string().max(MAX_ID_LENGTH),
    eventId: z.string().max(MAX_ID_LENGTH),
    eventVersion: z.string().max(MAX_ID_LENGTH),
    mergedEvents: z
      .array(
        z.strictObject({
          eventId: z.string().min(1).max(MAX_ID_LENGTH),
          eventVersion: z.string().min(1).max(MAX_ID_LENGTH),
        }),
      )
      .max(16)
      .optional(),
    title: z.string().max(MAX_TITLE_LENGTH),
    status: z.enum([
      'succeeded',
      'skipped_stale',
      'skipped_busy',
      'skipped_watching',
      'failed',
      'undone',
    ]),
    detail: z.string().max(MAX_DETAIL_LENGTH).optional(),
    executedAt: z.number().finite().nonnegative(),
    undoneAt: z.number().finite().nonnegative().optional(),
    canUndo: z.boolean(),
    source: z.enum(['manual', 'autopilot']).optional(),
    modelRouting: inboxModelRoutingAuditSchema.optional(),
  })
  .refine(
    (entry) =>
      !entry.canUndo ||
      (entry.kind === 'archive_session' &&
        entry.status === 'succeeded' &&
        entry.workspaceId.trim().length > 0 &&
        entry.sessionId.trim().length > 0 &&
        !entry.workspaceId.includes('\0') &&
        !entry.sessionId.includes('\0')),
  );

const auditSnapshotSchema = z.strictObject({
  version: z.literal(1),
  entries: z.array(auditEntrySchema),
  suppressions: z.array(auditEntrySchema).optional(),
  lifts: z.array(z.string().max(MAX_ID_LENGTH * 2 + 1)).optional(),
  pending: z.array(auditEntrySchema).optional(),
});

function isValidId(value: unknown, disallowNul = false): value is string {
  return (
    typeof value === 'string' &&
    value.trim().length > 0 &&
    value.length <= MAX_ID_LENGTH &&
    (!disallowNul || !value.includes('\0'))
  );
}

function normalizeOptionalModelServiceId(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (
    typeof value !== 'string' ||
    value.length > MAX_ID_LENGTH * 2 ||
    /\p{Cc}/u.test(value)
  ) {
    throw new InboxExecutionError('Invalid modelServiceId', 400);
  }
  const trimmed = value.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > MAX_ID_LENGTH ||
    isInboxHttpModelId(trimmed)
  ) {
    throw new InboxExecutionError('Invalid modelServiceId', 400);
  }
  return trimmed;
}

function makeTargetKey(workspaceId: string, sessionId: string): string {
  return `${workspaceId}\0${sessionId}`;
}

function sanitizeSingleLine(raw: string, maxLength: number): string {
  const cleaned = raw
    .replace(/\p{Cc}+/gu, ' ')
    .replace(/ {2,}/g, ' ')
    .trim();
  if (cleaned.length <= maxLength) return cleaned;
  return `${cleaned.slice(0, maxLength - 1)}…`;
}

function sanitizeDetail(raw: string | undefined, fallback: string): string {
  if (typeof raw !== 'string') return fallback;
  let firstLine = '';
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (/^at\s+/.test(trimmed)) break;
    firstLine = trimmed;
    break;
  }
  return sanitizeSingleLine(firstLine, MAX_DETAIL_LENGTH) || fallback;
}

function auditCapacityProbeDetail(): string {
  // Worst-case JSON payload per UTF-16 code unit is a 6-byte escape.
  return '\ud800'.repeat(MAX_DETAIL_LENGTH);
}

function validateCandidate(candidate: InboxActionCandidate): StoredCandidate {
  if (!candidate || typeof candidate !== 'object') {
    throw new InboxExecutionError('Invalid action candidate', 400);
  }
  if (
    candidate.kind !== 'archive_session' &&
    candidate.kind !== 'dispatch_playbook'
  ) {
    throw new InboxExecutionError('Invalid action candidate kind', 400);
  }
  if (
    !isValidId(candidate.actionId) ||
    !isValidId(candidate.workspaceId, true) ||
    !isValidId(candidate.sessionId, true) ||
    !isValidId(candidate.eventId) ||
    !isValidId(candidate.eventVersion)
  ) {
    throw new InboxExecutionError('Invalid action candidate identifiers', 400);
  }
  if (
    typeof candidate.issuedAt !== 'number' ||
    !Number.isFinite(candidate.issuedAt) ||
    candidate.issuedAt < 0 ||
    typeof candidate.title !== 'string' ||
    typeof candidate.reason !== 'string' ||
    (candidate.playbookId !== undefined &&
      (typeof candidate.playbookId !== 'string' ||
        candidate.playbookId.length > MAX_ID_LENGTH)) ||
    (candidate.watchKey !== undefined &&
      !isValidId(candidate.watchKey, true)) ||
    (candidate.source !== undefined &&
      candidate.source !== 'manual' &&
      candidate.source !== 'autopilot')
  ) {
    throw new InboxExecutionError('Invalid action candidate metadata', 400);
  }

  let mergedEvents:
    | Array<{ eventId: string; eventVersion: string }>
    | undefined;
  if (candidate.mergedEvents !== undefined) {
    if (
      !Array.isArray(candidate.mergedEvents) ||
      candidate.mergedEvents.length > 16
    ) {
      throw new InboxExecutionError('Invalid action candidate metadata', 400);
    }
    mergedEvents = candidate.mergedEvents.map((ref) => {
      if (
        !ref ||
        typeof ref !== 'object' ||
        !isValidId(ref.eventId) ||
        !isValidId(ref.eventVersion)
      ) {
        throw new InboxExecutionError('Invalid action candidate metadata', 400);
      }
      return { eventId: ref.eventId, eventVersion: ref.eventVersion };
    });
  }

  const base = {
    actionId: candidate.actionId,
    workspaceId: candidate.workspaceId,
    sessionId: candidate.sessionId,
    eventId: candidate.eventId,
    eventVersion: candidate.eventVersion,
    ...(mergedEvents && mergedEvents.length > 0 ? { mergedEvents } : {}),
    ...(candidate.prSignals?.length
      ? { prSignals: [...candidate.prSignals] }
      : {}),
    ...(candidate.playbookId !== undefined
      ? { playbookId: candidate.playbookId }
      : {}),
    ...(candidate.source !== undefined ? { source: candidate.source } : {}),
    title:
      sanitizeSingleLine(candidate.title, MAX_TITLE_LENGTH) || candidate.kind,
    reason: sanitizeSingleLine(candidate.reason, MAX_REASON_LENGTH),
    issuedAt: candidate.issuedAt,
  };

  if (candidate.kind === 'dispatch_playbook') {
    if (
      typeof candidate.promptText !== 'string' ||
      candidate.promptText.trim().length === 0
    ) {
      throw new InboxExecutionError(
        'dispatch_playbook requires non-empty promptText',
        400,
      );
    }
    return {
      ...base,
      kind: 'dispatch_playbook',
      promptText: candidate.promptText,
      ...(candidate.watchKey !== undefined
        ? { watchKey: candidate.watchKey }
        : {}),
    };
  }
  return { ...base, kind: 'archive_session' };
}

function computeIdempotencyKey(candidate: StoredCandidate): string {
  const mergedRefs = (candidate.mergedEvents ?? [])
    .map((ref) => `${ref.eventId}@${ref.eventVersion}`)
    .sort();
  const digest = createHash('sha256')
    .update(
      JSON.stringify([
        candidate.workspaceId,
        candidate.sessionId,
        candidate.eventId,
        candidate.eventVersion,
        candidate.playbookId ?? '',
        candidate.kind === 'dispatch_playbook' ? candidate.promptText : '',
        ...(mergedRefs.length > 0 ? [mergedRefs] : []),
      ]),
    )
    .digest('hex');
  return `inbox:${digest}`;
}

function restoreAuditFromFd(
  fd: number,
  size: number,
  maxAuditEntries: number,
  maxSuppressionEntries: number,
):
  | {
      entries: InboxAuditEntry[];
      suppressions: InboxAuditEntry[];
      lifts: string[];
      pending: InboxAuditEntry[];
    }
  | undefined {
  const bytes = Buffer.alloc(size);
  let offset = 0;
  while (offset < size) {
    const n = readSync(fd, bytes, offset, size - offset, offset);
    if (n === 0) break;
    offset += n;
  }
  if (offset !== size) return undefined;
  const parsed = auditSnapshotSchema.safeParse(
    JSON.parse(bytes.toString('utf8')),
  );
  if (!parsed.success) return undefined;
  const pendingIds = new Set(
    (parsed.data.pending ?? []).map((entry) => entry.executionId),
  );
  const seen = new Set<string>();
  const seenArchiveTargets = new Set<string>();
  const restored: InboxAuditEntry[] = [];
  for (const entry of parsed.data.entries) {
    if (seen.has(entry.executionId)) continue;
    seen.add(entry.executionId);
    if (
      entry.kind === 'archive_session' &&
      (entry.status === 'succeeded' || entry.status === 'undone')
    ) {
      const key = makeTargetKey(entry.workspaceId, entry.sessionId);
      if (seenArchiveTargets.has(key)) {
        entry.canUndo = false;
      } else {
        seenArchiveTargets.add(key);
      }
    }
    restored.push(entry);
  }
  let normalCount = 0;
  for (const entry of restored) {
    if (!pendingIds.has(entry.executionId)) normalCount++;
  }
  for (
    let i = restored.length - 1;
    i >= 0 && normalCount > maxAuditEntries;
    i--
  ) {
    if (!pendingIds.has(restored[i].executionId)) {
      restored.splice(i, 1);
      normalCount--;
    }
  }
  const suppressionSource =
    parsed.data.suppressions ??
    parsed.data.entries.filter((entry) => entry.status === 'undone');
  const seenSuppression = new Set<string>();
  const suppressions: InboxAuditEntry[] = [];
  for (const entry of suppressionSource) {
    if (seenSuppression.has(entry.executionId)) continue;
    seenSuppression.add(entry.executionId);
    suppressions.push({ ...entry, canUndo: false });
    if (suppressions.length >= maxSuppressionEntries) break;
  }
  const suppressionTargets = new Set(
    suppressions.map((entry) =>
      makeTargetKey(entry.workspaceId, entry.sessionId),
    ),
  );
  const lifts = (parsed.data.lifts ?? []).filter((key) =>
    suppressionTargets.has(key),
  );
  const seenPending = new Set<string>();
  const pending: InboxAuditEntry[] = [];
  for (const entry of parsed.data.pending ?? []) {
    if (seenPending.has(entry.executionId)) continue;
    seenPending.add(entry.executionId);
    pending.push({ ...entry });
    if (pending.length >= maxSuppressionEntries) break;
  }
  return { entries: restored, suppressions, lifts, pending };
}

function isReadableAuditStat(stat: Stats, maxAuditFileBytes: number): boolean {
  return (
    stat.isFile() &&
    stat.size > 0 &&
    stat.size <= maxAuditFileBytes &&
    (process.platform === 'win32' ||
      ((stat.mode & 0o077) === 0 && stat.uid === process.getuid?.()))
  );
}

function restoreAudit(
  filePath: string,
  maxAuditEntries: number,
  maxSuppressionEntries: number,
  maxAuditFileBytes: number,
): {
  entries: InboxAuditEntry[];
  suppressions: InboxAuditEntry[];
  lifts: string[];
  pending: InboxAuditEntry[];
} {
  const empty = {
    entries: [] as InboxAuditEntry[],
    suppressions: [] as InboxAuditEntry[],
    lifts: [] as string[],
    pending: [] as InboxAuditEntry[],
  };
  let fd: number | undefined;
  try {
    fd = openSyncNoFollow(filePath, { nonBlocking: true });
    const stat = fstatSync(fd);
    if (!isReadableAuditStat(stat, maxAuditFileBytes)) return empty;
    return (
      restoreAuditFromFd(
        fd,
        stat.size,
        maxAuditEntries,
        maxSuppressionEntries,
      ) ?? empty
    );
  } catch {
    return empty;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function makeAuditEntry(
  candidate: StoredCandidate,
  status: InboxAuditStatus,
  executedAt: number,
  detail?: string,
  modelRouting?: InboxModelRoutingAudit,
): InboxAuditEntry {
  return {
    executionId: randomUUID(),
    actionId: candidate.actionId,
    kind: candidate.kind,
    workspaceId: candidate.workspaceId,
    sessionId: candidate.sessionId,
    eventId: candidate.eventId,
    eventVersion: candidate.eventVersion,
    ...(candidate.mergedEvents && candidate.mergedEvents.length > 0
      ? {
          mergedEvents: candidate.mergedEvents.map((ref) => ({
            eventId: ref.eventId,
            eventVersion: ref.eventVersion,
          })),
        }
      : {}),
    title: candidate.title,
    status,
    ...(detail !== undefined ? { detail } : {}),
    executedAt,
    canUndo: candidate.kind === 'archive_session' && status === 'succeeded',
    ...(candidate.source !== undefined ? { source: candidate.source } : {}),
    ...(modelRouting !== undefined
      ? { modelRouting: structuredClone(modelRouting) }
      : {}),
  };
}

export interface InboxAgentExecutor extends InboxActionExecutor {
  archiveProof(actionId: string): InboxAuditEntry | undefined;
  onUndo?: (listener: (entry: InboxAuditEntry) => void) => () => void;
  withTargetLock(
    workspaceId: string,
    sessionId: string,
    decisionId: string,
    run: (
      archive: (
        candidate: InboxActionCandidate,
        reserve: () => boolean,
        assertCurrent: InboxArchiveAdmissionAssertion,
      ) => Promise<InboxAuditEntry | undefined>,
    ) => Promise<void>,
  ): Promise<boolean>;
}

export function createInboxActionExecutor<TRuntime = unknown>(
  deps: InboxExecutorDeps<TRuntime>,
): InboxAgentExecutor {
  const now = deps.now ?? Date.now;
  const candidateTtlMs =
    typeof deps.candidateTtlMs === 'number' &&
    Number.isFinite(deps.candidateTtlMs) &&
    deps.candidateTtlMs >= 0
      ? deps.candidateTtlMs
      : DEFAULT_CANDIDATE_TTL_MS;
  const maxCandidates =
    typeof deps.maxCandidates === 'number' &&
    Number.isFinite(deps.maxCandidates) &&
    deps.maxCandidates >= 1
      ? Math.floor(deps.maxCandidates)
      : DEFAULT_MAX_CANDIDATES;
  const maxAuditEntries =
    typeof deps.maxAuditEntries === 'number' &&
    Number.isFinite(deps.maxAuditEntries) &&
    deps.maxAuditEntries >= 1
      ? Math.floor(deps.maxAuditEntries)
      : DEFAULT_MAX_AUDIT_ENTRIES;
  const maxSuppressionEntries =
    typeof deps.maxSuppressionEntries === 'number' &&
    Number.isFinite(deps.maxSuppressionEntries) &&
    deps.maxSuppressionEntries >= 1
      ? Math.floor(deps.maxSuppressionEntries)
      : DEFAULT_MAX_SUPPRESSION_ENTRIES;
  const maxAuditFileBytes = computeMaxAuditFileBytes(
    maxAuditEntries,
    maxSuppressionEntries,
  );
  const auditFilePath = deps.auditFilePath;

  const candidateMap = new Map<string, StoredCandidate>();
  const inFlightTargets = new Set<string>();
  const activeDecisions = new Set<string>();
  const inFlightUndos = new Set<string>();
  const inFlightArchiveReservations: InboxAuditEntry[] = [];
  const undoListeners = new Set<(entry: InboxAuditEntry) => void>();
  const restoredAudit = auditFilePath
    ? restoreAudit(
        auditFilePath,
        maxAuditEntries,
        maxSuppressionEntries,
        maxAuditFileBytes,
      )
    : {
        entries: [] as InboxAuditEntry[],
        suppressions: [] as InboxAuditEntry[],
        lifts: [] as string[],
        pending: [] as InboxAuditEntry[],
      };
  const auditEntries: InboxAuditEntry[] = restoredAudit.entries;
  const suppressionEntries: InboxAuditEntry[] = restoredAudit.suppressions;
  const liftedSessions = new Set<string>(restoredAudit.lifts);
  const pendingUndos: InboxAuditEntry[] = restoredAudit.pending;

  interface SuppressionIndex {
    pendingTargets: Set<string>;
    undoneEventVersions: Set<string>;
    latestArchiveStatusByTarget: Map<string, 'succeeded' | 'undone'>;
  }

  let suppressionIndex: SuppressionIndex | undefined;

  function invalidateSuppressionIndex(): void {
    suppressionIndex = undefined;
  }

  function getSuppressionIndex(): SuppressionIndex {
    if (suppressionIndex) return suppressionIndex;
    const pendingTargets = new Set<string>();
    for (const pending of pendingUndos) {
      if (pending.kind === 'archive_session') {
        pendingTargets.add(
          makeTargetKey(pending.workspaceId, pending.sessionId),
        );
      }
    }
    const undoneEventVersions = new Set<string>();
    const latestArchiveByTarget = new Map<
      string,
      { status: 'succeeded' | 'undone'; executedAt: number }
    >();
    const scan = (entries: readonly InboxAuditEntry[]) => {
      for (const entry of entries) {
        if (entry.kind !== 'archive_session') continue;
        if (entry.status === 'undone') {
          undoneEventVersions.add(`${entry.eventId}\0${entry.eventVersion}`);
          for (const ref of entry.mergedEvents ?? []) {
            undoneEventVersions.add(`${ref.eventId}\0${ref.eventVersion}`);
          }
        }
        if (entry.status === 'succeeded' || entry.status === 'undone') {
          const key = makeTargetKey(entry.workspaceId, entry.sessionId);
          const prev = latestArchiveByTarget.get(key);
          if (!prev || entry.executedAt > prev.executedAt) {
            latestArchiveByTarget.set(key, {
              status: entry.status,
              executedAt: entry.executedAt,
            });
          }
        }
      }
    };
    scan(auditEntries);
    scan(suppressionEntries);
    const latestArchiveStatusByTarget = new Map<
      string,
      'succeeded' | 'undone'
    >();
    for (const [key, value] of latestArchiveByTarget) {
      latestArchiveStatusByTarget.set(key, value.status);
    }
    suppressionIndex = {
      pendingTargets,
      undoneEventVersions,
      latestArchiveStatusByTarget,
    };
    return suppressionIndex;
  }

  function pruneLifts(): void {
    const suppressionTargets = new Set(
      suppressionEntries.map((entry) =>
        makeTargetKey(entry.workspaceId, entry.sessionId),
      ),
    );
    for (const key of liftedSessions) {
      if (!suppressionTargets.has(key)) liftedSessions.delete(key);
    }
  }

  let proofCache:
    | {
        dev: number;
        ino: number;
        mtimeMs: number;
        size: number;
        entries: InboxAuditEntry[];
        suppressions: InboxAuditEntry[];
      }
    | undefined;

  function serializeAuditSnapshot(entries: readonly InboxAuditEntry[]): string {
    return JSON.stringify({
      version: 1,
      entries,
      suppressions: suppressionEntries,
      lifts: [...liftedSessions],
      pending: pendingUndos,
    });
  }

  function fitAuditSnapshot(
    entries: readonly InboxAuditEntry[],
    reserved: readonly InboxAuditEntry[] = [],
    allowEvictUndoable = true,
  ): { entries: InboxAuditEntry[]; serialized: string } {
    const sizeOf = (list: readonly InboxAuditEntry[]) =>
      Buffer.byteLength(
        JSON.stringify({
          version: 1,
          entries: reserved.length > 0 ? [...list, ...reserved] : list,
          suppressions: suppressionEntries,
          lifts: [...liftedSessions],
          pending: pendingUndos,
        }),
        'utf8',
      );
    const pendingIds = new Set(pendingUndos.map((p) => p.executionId));
    const trimmed = [...entries];
    let size = sizeOf(trimmed);
    if (size <= maxAuditFileBytes) {
      return { entries: trimmed, serialized: serializeAuditSnapshot(trimmed) };
    }
    // Evict oldest completed entries first; writes may also evict oldest
    // non-pending undoable entries when needed, while capacity prechecks
    // refuse to plan on evicting undoable entries.
    const passes = allowEvictUndoable ? 2 : 1;
    for (let evictUndoable = 0; evictUndoable < passes; evictUndoable++) {
      for (let i = trimmed.length - 1; i >= 0; i--) {
        const entry = trimmed[i]!;
        if (pendingIds.has(entry.executionId)) continue;
        if (evictUndoable === 0 && entry.canUndo) continue;
        trimmed.splice(i, 1);
        size = sizeOf(trimmed);
        if (size <= maxAuditFileBytes) {
          return {
            entries: trimmed,
            serialized: serializeAuditSnapshot(trimmed),
          };
        }
      }
    }
    throw new Error('Audit snapshot exceeds capacity');
  }

  function checkArchiveAuditCapacity(
    candidate: StoredCandidate,
  ): InboxAuditEntry {
    const probe = makeAuditEntry(
      candidate,
      'succeeded',
      now(),
      auditCapacityProbeDetail(),
    );
    const pendingIds = new Set(pendingUndos.map((p) => p.executionId));
    const demoted = auditEntries.map((existing) =>
      existing.canUndo &&
      existing.kind === 'archive_session' &&
      existing.workspaceId === probe.workspaceId &&
      existing.sessionId === probe.sessionId
        ? { ...existing, canUndo: false }
        : existing,
    );
    const reservedCount = inFlightArchiveReservations.length + 1;
    let normalCount = 0;
    for (const entry of demoted) {
      if (!pendingIds.has(entry.executionId)) normalCount++;
    }
    for (
      let i = demoted.length - 1;
      i >= 0 && normalCount + reservedCount > maxAuditEntries;
      i--
    ) {
      if (!pendingIds.has(demoted[i]!.executionId)) {
        demoted.splice(i, 1);
        normalCount--;
      }
    }
    // Reserve one worst-case entry of headroom for a concurrent cross-target
    // undo pending/suppression copy that starts while archiveSession is awaited.
    fitAuditSnapshot(
      demoted,
      [
        ...inFlightArchiveReservations,
        probe,
        { ...probe, executionId: randomUUID() },
      ],
      false,
    );
    return probe;
  }

  function releaseArchiveAuditCapacity(probe: InboxAuditEntry): void {
    const index = inFlightArchiveReservations.indexOf(probe);
    if (index >= 0) inFlightArchiveReservations.splice(index, 1);
  }

  function writeAuditSnapshot(): void {
    if (!auditFilePath) return;
    const planned = fitAuditSnapshot(auditEntries, inFlightArchiveReservations);
    mkdirSync(dirname(auditFilePath), { recursive: true, mode: 0o700 });
    atomicWriteFileSync(auditFilePath, planned.serialized, {
      mode: 0o600,
      forceMode: true,
      noFollow: true,
    });
    if (planned.entries.length !== auditEntries.length) {
      auditEntries.splice(0, auditEntries.length, ...planned.entries);
      invalidateSuppressionIndex();
    }
    proofCache = undefined;
  }

  function persistAudit(): void {
    try {
      writeAuditSnapshot();
    } catch {
      // Persistence failures must not lose in-memory audit results or abort sibling actions.
    }
  }

  function addPending(entry: InboxAuditEntry): void {
    pendingUndos.unshift({ ...entry });
    invalidateSuppressionIndex();
  }

  function removePending(executionId: string): void {
    const index = pendingUndos.findIndex(
      (entry) => entry.executionId === executionId,
    );
    if (index >= 0) {
      pendingUndos.splice(index, 1);
      invalidateSuppressionIndex();
    }
  }

  function removeSuppression(executionId: string): void {
    const index = suppressionEntries.findIndex(
      (entry) => entry.executionId === executionId,
    );
    if (index >= 0) {
      suppressionEntries.splice(index, 1);
      invalidateSuppressionIndex();
    }
  }

  function removePendingForTarget(
    workspaceId: string,
    sessionId: string,
  ): void {
    let removed = false;
    for (let i = pendingUndos.length - 1; i >= 0; i--) {
      const pending = pendingUndos[i];
      if (
        pending.workspaceId === workspaceId &&
        pending.sessionId === sessionId
      ) {
        pendingUndos.splice(i, 1);
        removed = true;
      }
    }
    if (removed) invalidateSuppressionIndex();
  }

  function trimAuditHistory(): void {
    // Pending undos are counted separately from the normal history cap so a
    // full set of pending intents can never evict the newest archive.
    const pendingIds = new Set(pendingUndos.map((p) => p.executionId));
    let normalCount = 0;
    for (const entry of auditEntries) {
      if (!pendingIds.has(entry.executionId)) normalCount++;
    }
    for (
      let i = auditEntries.length - 1;
      i >= 0 && normalCount > maxAuditEntries;
      i--
    ) {
      if (!pendingIds.has(auditEntries[i].executionId)) {
        auditEntries.splice(i, 1);
        normalCount--;
      }
    }
  }

  function commitConfirmedUndo(entry: InboxAuditEntry): void {
    const targetKey = makeTargetKey(entry.workspaceId, entry.sessionId);
    const prevLifts = [...liftedSessions];
    entry.status = 'undone';
    entry.canUndo = false;
    entry.undoneAt = now();
    removePending(entry.executionId);
    suppressionEntries.unshift({ ...entry, canUndo: false });
    const trimmedSuppressions =
      suppressionEntries.length > maxSuppressionEntries
        ? suppressionEntries.splice(maxSuppressionEntries)
        : [];
    liftedSessions.delete(targetKey);
    pruneLifts();
    invalidateSuppressionIndex();
    try {
      writeAuditSnapshot();
    } catch {
      // Durable commit failed: revert to a retryable pending state so the
      // session stays protected and Undo can be retried after restart.
      entry.status = 'succeeded';
      entry.canUndo = true;
      delete entry.undoneAt;
      removeSuppression(entry.executionId);
      if (trimmedSuppressions.length > 0) {
        suppressionEntries.push(...trimmedSuppressions);
      }
      addPending(entry);
      liftedSessions.clear();
      for (const key of prevLifts) liftedSessions.add(key);
      invalidateSuppressionIndex();
      throw new InboxExecutionError('Failed to persist undo', 502);
    }
    for (const listener of undoListeners) {
      try {
        listener(structuredClone(entry));
      } catch {
        // A failed observer cannot undo a durable commit.
      }
    }
  }

  function recordAudit(
    entry: InboxAuditEntry,
    strict = false,
  ): InboxAuditEntry {
    if (entry.kind === 'archive_session' && entry.status === 'succeeded') {
      for (const existing of auditEntries) {
        if (
          existing.canUndo &&
          existing.kind === 'archive_session' &&
          existing.workspaceId === entry.workspaceId &&
          existing.sessionId === entry.sessionId
        ) {
          existing.canUndo = false;
        }
      }
      // In-memory backstop: executeOne already durably confirms and clears a
      // superseded pending before archiving; this keeps memory consistent if
      // a pending ever reaches recordAudit by another path.
      removePendingForTarget(entry.workspaceId, entry.sessionId);
      const key = makeTargetKey(entry.workspaceId, entry.sessionId);
      if (
        suppressionEntries.some(
          (tombstone) =>
            makeTargetKey(tombstone.workspaceId, tombstone.sessionId) === key,
        )
      ) {
        liftedSessions.add(key);
      }
    }
    auditEntries.unshift(entry);
    trimAuditHistory();
    pruneLifts();
    invalidateSuppressionIndex();
    if (strict) writeAuditSnapshot();
    else persistAudit();
    return { ...entry };
  }

  function pruneCandidates(currentTime: number): void {
    for (const [id, candidate] of candidateMap) {
      if (currentTime - candidate.issuedAt >= candidateTtlMs) {
        candidateMap.delete(id);
      }
    }
    const excess = candidateMap.size - maxCandidates;
    if (excess <= 0) return;
    let newestIssuedAt = -Infinity;
    for (const candidate of candidateMap.values()) {
      if (candidate.issuedAt > newestIssuedAt) {
        newestIssuedAt = candidate.issuedAt;
      }
    }
    const older = [...candidateMap.entries()]
      .filter(([, candidate]) => candidate.issuedAt < newestIssuedAt)
      .sort((a, b) => a[1].issuedAt - b[1].issuedAt);
    const deleteOlder = Math.min(excess, older.length);
    for (let i = 0; i < deleteOlder; i++) {
      candidateMap.delete(older[i][0]);
    }
    const hardCap = Math.max(maxCandidates * 4, 2000);
    const hardExcess = candidateMap.size - hardCap;
    if (hardExcess <= 0) return;
    const allOrdered = [...candidateMap.entries()].sort(
      (a, b) => a[1].issuedAt - b[1].issuedAt,
    );
    for (let i = 0; i < hardExcess; i++) {
      candidateMap.delete(allOrdered[i][0]);
    }
  }

  function isAutopilotSuppressed(target: {
    workspaceId: string;
    sessionId: string;
    eventId: string;
    eventVersion: string;
  }): boolean {
    const index = getSuppressionIndex();
    const targetKey = makeTargetKey(target.workspaceId, target.sessionId);
    if (index.pendingTargets.has(targetKey)) {
      return true;
    }
    if (
      index.undoneEventVersions.has(`${target.eventId}\0${target.eventVersion}`)
    ) {
      return true;
    }
    if (liftedSessions.has(targetKey)) {
      return false;
    }
    return index.latestArchiveStatusByTarget.get(targetKey) === 'undone';
  }

  async function executeOne(
    actionId: string,
    modelServiceId?: string,
    signal?: AbortSignal,
  ): Promise<InboxAuditEntry> {
    const candidate = candidateMap.get(actionId);
    if (candidate) {
      candidateMap.delete(actionId);
    }
    const checkedAt = now();
    if (!candidate || checkedAt - candidate.issuedAt >= candidateTtlMs) {
      return recordAudit({
        executionId: randomUUID(),
        actionId,
        kind: candidate?.kind ?? 'archive_session',
        workspaceId: candidate?.workspaceId ?? '',
        sessionId: candidate?.sessionId ?? '',
        eventId: candidate?.eventId ?? '',
        eventVersion: candidate?.eventVersion ?? '',
        title: candidate?.title ?? 'Unknown action',
        status: 'skipped_stale',
        detail: 'Action expired or already executed',
        executedAt: checkedAt,
        canUndo: false,
        ...(candidate?.source !== undefined
          ? { source: candidate.source }
          : {}),
      });
    }

    const finish = (
      status: InboxAuditStatus,
      detail?: string,
      modelRouting?: InboxModelRoutingAudit,
    ) =>
      recordAudit(
        makeAuditEntry(candidate, status, now(), detail, modelRouting),
      );

    if (signal?.aborted) {
      return finish('skipped_stale', 'Execution cancelled');
    }

    const targetKey = makeTargetKey(candidate.workspaceId, candidate.sessionId);
    if (inFlightTargets.has(targetKey)) {
      return finish(
        'skipped_busy',
        'Target session has an execution in progress',
      );
    }

    inFlightTargets.add(targetKey);
    try {
      if (
        candidate.source === 'autopilot' &&
        [candidate, ...(candidate.mergedEvents ?? [])].some((r) =>
          isAutopilotSuppressed({
            workspaceId: candidate.workspaceId,
            sessionId: candidate.sessionId,
            eventId: r.eventId,
            eventVersion: r.eventVersion,
          }),
        )
      ) {
        return finish(
          'skipped_stale',
          'Session was previously undone by operator',
        );
      }

      let runtime: TRuntime | undefined;
      try {
        runtime = deps.getTrustedRuntime(candidate.workspaceId);
      } catch {
        runtime = undefined;
      }
      if (runtime === undefined) {
        return finish('failed', 'Workspace unavailable or untrusted');
      }

      let current = true;
      try {
        const refs = [
          { eventId: candidate.eventId, eventVersion: candidate.eventVersion },
          ...(candidate.mergedEvents ?? []),
        ];
        for (const ref of refs) {
          if (
            deps.isEventVersionCurrent(ref.eventId, ref.eventVersion) !== true
          ) {
            current = false;
            break;
          }
        }
      } catch {
        current = false;
      }
      if (!current) {
        return finish('skipped_stale', 'Event changed since planning');
      }

      let idle: boolean;
      try {
        idle =
          (await deps.isSessionIdle(runtime, candidate.sessionId)) === true;
      } catch {
        return finish('failed', 'Failed to verify session state');
      }
      if (!idle) {
        return finish('skipped_busy', 'Session is no longer idle');
      }

      if (candidate.kind === 'dispatch_playbook') {
        let watching: boolean | undefined;
        try {
          watching = await deps.hasActivePrWatch(
            runtime,
            candidate.sessionId,
            candidate.watchKey,
          );
        } catch {
          watching = undefined;
        }
        if (watching !== false) {
          return finish(
            'skipped_watching',
            watching === true
              ? 'Active PR watch owns this session'
              : 'PR watch status unavailable',
          );
        }

        if (modelServiceId !== undefined) {
          if (!deps.setSessionModel) {
            return finish('failed', 'Session model switching is unavailable');
          }
          let switchOutcome: { ok: true } | { ok: false; reason: string };
          try {
            switchOutcome = await deps.setSessionModel(
              runtime,
              candidate.sessionId,
              modelServiceId,
            );
          } catch {
            return finish('failed', 'Failed to switch session model');
          }
          if (!switchOutcome.ok) {
            return finish(
              'failed',
              sanitizeDetail(
                switchOutcome.reason,
                'Failed to switch session model',
              ),
            );
          }
        } else if (
          !deps.dispatchPlaybookWithModelPool &&
          deps.applyDefaultRepairModel
        ) {
          let poolOutcome: { ok: true } | { ok: false; reason: string };
          try {
            poolOutcome = await deps.applyDefaultRepairModel(
              runtime,
              candidate.sessionId,
            );
          } catch {
            return finish('failed', 'Failed to apply repair model');
          }
          if (!poolOutcome.ok) {
            return finish(
              'failed',
              sanitizeDetail(
                poolOutcome.reason,
                'Failed to apply repair model',
              ),
            );
          }
        }
      }

      if (
        candidate.source === 'autopilot' &&
        deps.revalidateAutopilotCandidate
      ) {
        let stillEligible = false;
        try {
          stillEligible =
            (await deps.revalidateAutopilotCandidate(
              {
                workspaceId: candidate.workspaceId,
                sessionId: candidate.sessionId,
                eventId: candidate.eventId,
                eventVersion: candidate.eventVersion,
              },
              signal,
            )) === true;
        } catch {
          stillEligible = false;
        }
        if (!stillEligible || signal?.aborted) {
          return finish(
            'skipped_stale',
            signal?.aborted
              ? 'Execution cancelled'
              : 'Target session is no longer eligible for auto-archive',
          );
        }
      }

      if (signal?.aborted) {
        return finish('skipped_stale', 'Execution cancelled');
      }

      if (candidate.kind === 'archive_session') {
        const pending = pendingUndos.find(
          (p) =>
            p.kind === 'archive_session' &&
            p.workspaceId === candidate.workspaceId &&
            p.sessionId === candidate.sessionId,
        );
        if (pending) {
          // A newer archive must not leave the superseded undo retryable
          // after restart: complete and durably confirm the prior recovery
          // first. If that cannot be persisted, fail this archive and keep
          // the pending intent retryable.
          let recovered: { ok: true } | { ok: false; reason: string };
          try {
            recovered = await deps.unarchiveSession(
              runtime,
              candidate.sessionId,
            );
          } catch {
            recovered = { ok: false, reason: 'Failed to unarchive session' };
          }
          if (!recovered.ok) {
            return finish(
              'failed',
              sanitizeDetail(
                recovered.reason,
                'Failed to supersede pending undo',
              ),
            );
          }
          const prior = auditEntries.find(
            (e) => e.executionId === pending.executionId,
          );
          if (prior) {
            try {
              commitConfirmedUndo(prior);
            } catch {
              return finish('failed', 'Failed to persist undo supersession');
            }
          } else {
            removePending(pending.executionId);
            try {
              writeAuditSnapshot();
            } catch {
              addPending(pending);
              return finish('failed', 'Failed to persist undo supersession');
            }
          }
        }
      }

      const fallbackError =
        candidate.kind === 'dispatch_playbook'
          ? 'Failed to dispatch playbook prompt'
          : 'Failed to archive session';
      if (
        candidate.kind === 'dispatch_playbook' &&
        modelServiceId === undefined &&
        deps.dispatchPlaybookWithModelPool
      ) {
        let poolDispatch:
          | { mode: 'legacy' }
          | { ok: true; modelRouting: InboxModelRoutingAudit }
          | {
              ok: false;
              reason: string;
              modelRouting?: InboxModelRoutingAudit;
            };
        try {
          poolDispatch = await deps.dispatchPlaybookWithModelPool({
            runtime,
            workspaceId: candidate.workspaceId,
            sessionId: candidate.sessionId,
            prSignals: candidate.prSignals ?? [],
            promptText: candidate.promptText,
            idempotencyKey: computeIdempotencyKey(candidate),
            signal,
          });
        } catch {
          return finish('failed', fallbackError);
        }
        if (!('mode' in poolDispatch)) {
          if (poolDispatch.ok) {
            return finish('succeeded', undefined, poolDispatch.modelRouting);
          }
          return finish(
            'failed',
            sanitizeDetail(poolDispatch.reason, fallbackError),
            poolDispatch.modelRouting,
          );
        }
        if (deps.applyDefaultRepairModel) {
          let legacyOutcome: { ok: true } | { ok: false; reason: string };
          try {
            legacyOutcome = await deps.applyDefaultRepairModel(
              runtime,
              candidate.sessionId,
            );
          } catch {
            return finish('failed', 'Failed to apply repair model');
          }
          if (!legacyOutcome.ok) {
            return finish(
              'failed',
              sanitizeDetail(
                legacyOutcome.reason,
                'Failed to apply repair model',
              ),
            );
          }
        }
      }

      let outcome: InboxArchiveSessionResult;
      try {
        outcome =
          candidate.kind === 'dispatch_playbook'
            ? await deps.dispatchPrompt(
                runtime,
                candidate.sessionId,
                candidate.promptText,
                computeIdempotencyKey(candidate),
              )
            : await deps.archiveSession(runtime, candidate.sessionId);
      } catch {
        return finish('failed', fallbackError);
      }

      if (outcome.ok)
        return finish(
          'succeeded',
          outcome.maintenanceError
            ? sanitizeDetail(
                outcome.maintenanceError,
                'Archive maintenance failed',
              )
            : undefined,
        );
      return finish('failed', sanitizeDetail(outcome.reason, fallbackError));
    } finally {
      inFlightTargets.delete(targetKey);
    }
  }

  return {
    onUndo(listener: (entry: InboxAuditEntry) => void): () => void {
      undoListeners.add(listener);
      return () => {
        undoListeners.delete(listener);
      };
    },
    archiveProof(actionId) {
      if (!auditFilePath) return;
      let fd: number | undefined;
      let entries: InboxAuditEntry[];
      let suppressions: InboxAuditEntry[];
      try {
        fd = openSyncNoFollow(auditFilePath, { nonBlocking: true });
        const stat = fstatSync(fd);
        if (!isReadableAuditStat(stat, maxAuditFileBytes)) {
          proofCache = undefined;
          return;
        }
        if (
          proofCache &&
          proofCache.dev === stat.dev &&
          proofCache.ino === stat.ino &&
          proofCache.mtimeMs === stat.mtimeMs &&
          proofCache.size === stat.size
        ) {
          entries = proofCache.entries;
          suppressions = proofCache.suppressions;
        } else {
          const parsed = restoreAuditFromFd(
            fd,
            stat.size,
            maxAuditEntries,
            maxSuppressionEntries,
          );
          if (!parsed) {
            proofCache = undefined;
            return;
          }
          proofCache = {
            dev: stat.dev,
            ino: stat.ino,
            mtimeMs: stat.mtimeMs,
            size: stat.size,
            entries: parsed.entries,
            suppressions: parsed.suppressions,
          };
          entries = parsed.entries;
          suppressions = parsed.suppressions;
        }
      } catch {
        proofCache = undefined;
        return;
      } finally {
        if (fd !== undefined) closeSync(fd);
      }
      const match = [...entries, ...suppressions].find(
        (e) =>
          e.actionId === actionId &&
          e.kind === 'archive_session' &&
          e.source === 'autopilot' &&
          (e.status === 'succeeded' ||
            e.status === 'undone' ||
            e.status === 'failed'),
      );
      return match ? { ...match } : undefined;
    },
    async withTargetLock(workspaceId, sessionId, decisionId, run) {
      const key = makeTargetKey(workspaceId, sessionId);
      // A concurrent duplicate for this decision is already running its
      // callback under the target lock; report acquisition without rerunning it.
      if (inFlightTargets.has(key)) return activeDecisions.has(decisionId);
      inFlightTargets.add(key);
      activeDecisions.add(decisionId);
      try {
        await run(async (input, reserve, assertCurrent) => {
          const candidate = validateCandidate(input);
          if (
            !auditFilePath ||
            candidate.kind !== 'archive_session' ||
            candidate.workspaceId !== workspaceId ||
            candidate.sessionId !== sessionId ||
            candidate.source !== 'autopilot' ||
            [candidate, ...(candidate.mergedEvents ?? [])].some((r) =>
              isAutopilotSuppressed({
                workspaceId,
                sessionId,
                eventId: r.eventId,
                eventVersion: r.eventVersion,
              }),
            ) ||
            pendingUndos.some(
              (p) => p.workspaceId === workspaceId && p.sessionId === sessionId,
            )
          )
            return;
          const runtime = deps.getTrustedRuntime(workspaceId);
          if (
            runtime === undefined ||
            (await deps.isSessionIdle(runtime, sessionId)) !== true ||
            (await deps.hasActivePrWatch(runtime, sessionId)) !== false ||
            deps.getTrustedRuntime(workspaceId) !== runtime ||
            ![candidate, ...(candidate.mergedEvents ?? [])].every(
              (r) =>
                deps.isEventVersionCurrent(r.eventId, r.eventVersion) === true,
            )
          )
            return;
          const reservation = checkArchiveAuditCapacity(candidate);
          try {
            writeAuditSnapshot();
            if (reserve() !== true) return;
            inFlightArchiveReservations.push(reservation);
            const result = await deps.archiveSession(
              runtime,
              sessionId,
              assertCurrent,
            );
            releaseArchiveAuditCapacity(reservation);
            return recordAudit(
              makeAuditEntry(
                candidate,
                result.ok ? 'succeeded' : 'failed',
                now(),
                result.ok && result.maintenanceError
                  ? sanitizeDetail(
                      result.maintenanceError,
                      'Archive maintenance failed',
                    )
                  : undefined,
              ),
              true,
            );
          } finally {
            releaseArchiveAuditCapacity(reservation);
          }
        });
        return true;
      } finally {
        activeDecisions.delete(decisionId);
        inFlightTargets.delete(key);
      }
    },
    registerCandidates(candidates: readonly InboxActionCandidate[]): void {
      if (!Array.isArray(candidates)) {
        throw new InboxExecutionError('Candidates must be an array', 400);
      }
      const validated = candidates.map(validateCandidate);
      const currentTime = now();
      pruneCandidates(currentTime);
      for (const candidate of validated) {
        if (currentTime - candidate.issuedAt >= candidateTtlMs) {
          candidateMap.delete(candidate.actionId);
          continue;
        }
        candidateMap.delete(candidate.actionId);
        candidateMap.set(candidate.actionId, candidate);
      }
      pruneCandidates(currentTime);
    },

    async execute({
      actionIds,
      confirmed,
      modelServiceId,
      signal,
    }: InboxExecuteRequest): Promise<InboxAuditEntry[]> {
      if (confirmed !== true) {
        throw new InboxExecutionError(
          'Explicit user confirmation is required',
          400,
        );
      }
      if (!Array.isArray(actionIds) || actionIds.length === 0) {
        throw new InboxExecutionError('At least one actionId is required', 400);
      }
      if (actionIds.length > MAX_BATCH_ACTIONS) {
        throw new InboxExecutionError(
          `At most ${MAX_BATCH_ACTIONS} actions may be executed per request`,
          400,
        );
      }
      const normalizedModelServiceId =
        normalizeOptionalModelServiceId(modelServiceId);
      const uniqueActionIds: string[] = [];
      const seen = new Set<string>();
      for (const actionId of actionIds) {
        if (!isValidId(actionId)) {
          throw new InboxExecutionError('Invalid actionId', 400);
        }
        if (!seen.has(actionId)) {
          seen.add(actionId);
          uniqueActionIds.push(actionId);
        }
      }
      return Promise.all(
        uniqueActionIds.map((actionId) =>
          executeOne(actionId, normalizedModelServiceId, signal),
        ),
      );
    },

    async undo(executionId: string): Promise<InboxAuditEntry> {
      if (!isValidId(executionId)) {
        throw new InboxExecutionError('Invalid executionId', 400);
      }
      const entry = auditEntries.find(
        (candidate) => candidate.executionId === executionId,
      );
      if (!entry) {
        throw new InboxExecutionError('Execution not found', 404);
      }
      if (entry.kind !== 'archive_session') {
        throw new InboxExecutionError(
          'Only archive_session actions can be undone',
          400,
        );
      }
      if (inFlightUndos.has(executionId)) {
        throw new InboxExecutionError(
          'Undo is already in progress for this execution',
          409,
        );
      }
      if (entry.status === 'undone') {
        throw new InboxExecutionError('Execution has already been undone', 409);
      }
      if (entry.status !== 'succeeded' || !entry.canUndo) {
        throw new InboxExecutionError('Execution cannot be undone', 409);
      }
      const alreadyPending = pendingUndos.some(
        (pending) => pending.executionId === executionId,
      );
      const targetKey = makeTargetKey(entry.workspaceId, entry.sessionId);
      if (inFlightTargets.has(targetKey)) {
        throw new InboxExecutionError(
          'Target session has an operation in progress',
          409,
        );
      }

      inFlightUndos.add(executionId);
      inFlightTargets.add(targetKey);
      try {
        let runtime: TRuntime | undefined;
        try {
          runtime = deps.getTrustedRuntime(entry.workspaceId);
        } catch {
          runtime = undefined;
        }
        if (runtime === undefined) {
          throw new InboxExecutionError(
            'Workspace unavailable or untrusted',
            403,
          );
        }

        // Record a pending undo (kept separate from confirmed tombstones) and
        // persist it BEFORE touching the session. Pending blocks autopilot and
        // survives restart, but the entry stays `succeeded` so Undo is retryable
        // and no confirmed protection record is evicted until recovery succeeds.
        if (!alreadyPending) {
          if (pendingUndos.length >= maxSuppressionEntries) {
            throw new InboxExecutionError(
              'Too many pending undo intents; retry later',
              503,
            );
          }
          addPending(entry);
          try {
            writeAuditSnapshot();
          } catch {
            removePending(executionId);
            throw new InboxExecutionError('Failed to persist undo', 502);
          }
        }

        let outcome: { ok: true } | { ok: false; reason: string };
        let unarchiveThrew = false;
        try {
          outcome = await deps.unarchiveSession(runtime, entry.sessionId);
        } catch {
          unarchiveThrew = true;
          outcome = { ok: false, reason: 'Failed to unarchive session' };
        }
        if (!outcome.ok) {
          // Recovery failed: withdraw only the pending intent this call
          // created. A pre-existing pending (retry after restart or after a
          // failed commit) survives so protection is never lost on a
          // transient conflict; confirmed tombstones and lifts stay untouched.
          if (!alreadyPending) {
            removePending(executionId);
            try {
              writeAuditSnapshot();
            } catch {
              // Disk still carries the pending intent; keep memory consistent
              // so suppression never lapses inside this process.
              addPending(entry);
            }
          }
          throw new InboxExecutionError(
            sanitizeDetail(outcome.reason, 'Failed to unarchive session'),
            unarchiveThrew ? 502 : 409,
          );
        }

        commitConfirmedUndo(entry);
        return { ...entry };
      } finally {
        inFlightTargets.delete(targetKey);
        inFlightUndos.delete(executionId);
      }
    },

    listAudit(): InboxAuditEntry[] {
      return auditEntries.map((entry) => ({
        ...entry,
        ...(entry.modelRouting !== undefined
          ? { modelRouting: structuredClone(entry.modelRouting) }
          : {}),
      }));
    },

    isAutopilotSuppressed,
  };
}
