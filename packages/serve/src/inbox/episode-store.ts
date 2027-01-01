/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomUUID } from 'node:crypto';
import { closeSync, fstatSync, mkdirSync, readSync } from 'node:fs';
import { dirname } from 'node:path';
import { atomicWriteFileSync } from '@qwen-code/qwen-code-core/utils/atomicFileWrite.js';
import { openSyncNoFollow } from '@qwen-code/qwen-code-core/utils/no-follow-open.js';
import {
  inboxAgentActionSchema,
  inboxAgentEventKindSchema,
  inboxAgentModeSchema,
  inboxAgentPlaybookSchema,
  inboxAgentPrSignalSchema,
  type InboxAgentAction,
  type InboxAgentEventKind,
  type InboxAgentLearningSettings,
  type InboxAgentMode,
  type InboxAgentPlaybook,
  type InboxAgentPrSignal,
} from '@qwen-code/settings/config/serve-inbox-agent-schema.js';
import { z } from 'zod';
import { linkedInboxOutcomeFilter } from './episode-links.js';

export const MAX_INBOX_EPISODE_SUMMARY_CODE_POINTS = 256;
export const MAX_INBOX_EPISODE_CORRELATION_KEY_LENGTH = 4096;
export const DEFAULT_INBOX_EPISODE_PAGE_LIMIT = 25;
export const MAX_INBOX_EPISODE_PAGE_LIMIT = 100;
export const MAX_INBOX_EPISODE_CURSOR_LENGTH = 4096;

const DAY_MS = 86_400_000;
const MAX_EPISODE_FILE_BYTES = 16 * 1024 * 1024;
const CURSOR_PREFIX = 'v1:';
const HAS_CONTROL_CHAR_RE = /\p{Cc}/u;
const STRIP_CONTROL_CHAR_RE = /\p{Cc}/gu;
const STRIP_FORMAT_CHAR_RE = /\p{Cf}/gu;
const WHITESPACE_RE = /\s+/g;
const SENSITIVE_SUMMARY_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}\b/gi,
  /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g,
  /\b(?:sk-[A-Za-z0-9_-]{16,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16})\b/g,
];

const opaqueId = z
  .string()
  .min(1)
  .max(512)
  .refine(
    (value) => value.trim().length > 0 && !HAS_CONTROL_CHAR_RE.test(value),
  );

const correlationKeySchema = z
  .string()
  .min(1)
  .max(MAX_INBOX_EPISODE_CORRELATION_KEY_LENGTH)
  .refine(
    (value) => value.trim().length > 0 && !HAS_CONTROL_CHAR_RE.test(value),
  );

export const inboxEpisodeSourceSchema = z.enum(['live', 'backfill']);
export const inboxEpisodeSessionOwnershipSchema = z.enum([
  'developer',
  'agent_private',
  'none',
  'ambiguous',
]);
export const inboxEpisodeHumanActionSchema = z.enum([
  'accept',
  'reject',
  'redirect',
  'defer',
  'cancel',
  'undo',
  'manual_archive',
  'none',
]);
export const inboxEpisodeTargetKindSchema = z.enum([
  'existing_developer',
  'agent_private',
  'new_session',
  'other',
]);
export const inboxEpisodeOutcomeSchema = z.enum([
  'completed',
  'readonly_diagnosis_ready',
  'reverted',
  'escalated',
  'cancelled',
  'expired',
]);

export type InboxEpisodeSource = z.infer<typeof inboxEpisodeSourceSchema>;
export type InboxEpisodeSessionOwnership = z.infer<
  typeof inboxEpisodeSessionOwnershipSchema
>;
export type InboxEpisodeHumanAction = z.infer<
  typeof inboxEpisodeHumanActionSchema
>;
export type InboxEpisodeTargetKind = z.infer<
  typeof inboxEpisodeTargetKindSchema
>;
export type InboxEpisodeOutcome = z.infer<typeof inboxEpisodeOutcomeSchema>;

export const inboxEpisodeSchema = z.strictObject({
  id: opaqueId,
  source: inboxEpisodeSourceSchema,
  workspaceId: opaqueId,
  correlationKey: correlationKeySchema,
  eventKind: inboxAgentEventKindSchema,
  prSignals: z.array(inboxAgentPrSignalSchema),
  sessionOwnership: inboxEpisodeSessionOwnershipSchema,
  hadActiveWatch: z.boolean(),
  proposedAction: inboxAgentActionSchema.optional(),
  proposedPlaybook: inboxAgentPlaybookSchema.optional(),
  proposedMode: inboxAgentModeSchema.optional(),
  policyIds: z.array(opaqueId),
  humanAction: inboxEpisodeHumanActionSchema,
  hasHumanDecision: z.literal(true).optional(),
  verifiedDeveloperRedirect: z.literal(true).optional(),
  selectedTargetKind: inboxEpisodeTargetKindSchema.optional(),
  outcome: inboxEpisodeOutcomeSchema,
  caseId: opaqueId.optional(),
  decisionId: opaqueId.optional(),
  summary: z
    .string()
    .max(MAX_INBOX_EPISODE_SUMMARY_CODE_POINTS * 4)
    .refine(
      (value) =>
        !HAS_CONTROL_CHAR_RE.test(value) &&
        Array.from(value).length <= MAX_INBOX_EPISODE_SUMMARY_CODE_POINTS,
    ),
  recordedAt: z.int().nonnegative(),
});

export type InboxEpisode = z.infer<typeof inboxEpisodeSchema>;

export interface InboxEpisodeInput {
  id?: string;
  source: InboxEpisodeSource;
  workspaceId: string;
  correlationKey: string;
  eventKind: InboxAgentEventKind;
  prSignals?: readonly InboxAgentPrSignal[];
  sessionOwnership: InboxEpisodeSessionOwnership;
  hadActiveWatch: boolean;
  proposedAction?: InboxAgentAction;
  proposedPlaybook?: InboxAgentPlaybook;
  proposedMode?: InboxAgentMode;
  policyIds?: readonly string[];
  humanAction: InboxEpisodeHumanAction;
  hasHumanDecision?: true;
  selectedTargetKind?: InboxEpisodeTargetKind;
  outcome: InboxEpisodeOutcome;
  caseId?: string;
  decisionId?: string;
  summary: string;
  recordedAt: number;
}

const snapshotSchema = z.strictObject({
  version: z.literal(1),
  episodes: z.array(inboxEpisodeSchema),
});

const cursorPayloadSchema = z.tuple([z.int().nonnegative(), opaqueId]);

export class InboxEpisodeError extends Error {
  constructor(
    readonly status: 400 | 403 | 503,
    message: string,
  ) {
    super(message);
    this.name = 'InboxEpisodeError';
  }
}

export function resolveInboxEpisodesFilePath(auditFilePath: string): string {
  if (auditFilePath.endsWith('.audit.json')) {
    return `${auditFilePath.slice(0, -'.audit.json'.length)}.episodes.json`;
  }
  return `${auditFilePath}.episodes.json`;
}

export function sanitizeInboxEpisodeSummary(raw: string | undefined): string {
  if (typeof raw !== 'string') return '';
  let text = raw
    .replace(STRIP_FORMAT_CHAR_RE, '')
    .replace(STRIP_CONTROL_CHAR_RE, ' ')
    .replace(WHITESPACE_RE, ' ')
    .trim();
  for (const pattern of SENSITIVE_SUMMARY_PATTERNS) {
    text = text.replace(pattern, '[REDACTED]');
  }
  text = text.replace(WHITESPACE_RE, ' ').trim();
  const codePoints = Array.from(text);
  if (codePoints.length <= MAX_INBOX_EPISODE_SUMMARY_CODE_POINTS) {
    return text;
  }
  return `${codePoints
    .slice(0, MAX_INBOX_EPISODE_SUMMARY_CODE_POINTS - 1)
    .join('')}…`;
}

export function inboxEpisodeUndoCorrelationKey(
  workspaceId: string,
  executionId: string,
): string {
  return JSON.stringify([workspaceId, 'undo', executionId]);
}

function isUndoCorrelationKey(
  workspaceId: string,
  correlationKey: string,
): boolean {
  try {
    const parsed: unknown = JSON.parse(correlationKey);
    return (
      Array.isArray(parsed) &&
      parsed.length === 3 &&
      parsed[0] === workspaceId &&
      parsed[1] === 'undo' &&
      typeof parsed[2] === 'string' &&
      parsed[2].length > 0
    );
  } catch {
    return false;
  }
}

export function computeInboxEpisodeDedupKey(
  episode: Pick<
    InboxEpisode,
    | 'source'
    | 'workspaceId'
    | 'correlationKey'
    | 'recordedAt'
    | 'caseId'
    | 'decisionId'
    | 'humanAction'
    | 'outcome'
  >,
): string {
  if (isUndoCorrelationKey(episode.workspaceId, episode.correlationKey)) {
    // Live capture and backfill share one stable identity per undo execution.
    return createHash('sha256')
      .update(
        JSON.stringify(['undo', episode.workspaceId, episode.correlationKey]),
      )
      .digest('hex');
  }
  if (episode.caseId && episode.decisionId) {
    // The journal and the live recorder timestamp the same choice independently.
    return createHash('sha256')
      .update(
        JSON.stringify([
          'decision',
          episode.workspaceId,
          episode.correlationKey,
          episode.caseId,
          episode.decisionId,
          episode.humanAction,
          episode.humanAction === 'none' ? episode.outcome : undefined,
        ]),
      )
      .digest('hex');
  }
  return createHash('sha256')
    .update(
      JSON.stringify([
        episode.source,
        episode.workspaceId,
        episode.correlationKey,
        episode.recordedAt,
      ]),
    )
    .digest('hex');
}

function encodeCursor(
  episode: Pick<InboxEpisode, 'recordedAt' | 'id'>,
): string {
  const encoded = Buffer.from(
    JSON.stringify([episode.recordedAt, episode.id]),
    'utf8',
  ).toString('base64url');
  return `${CURSOR_PREFIX}${encoded}`;
}

function decodeCursor(cursor: string): { recordedAt: number; id: string } {
  if (!cursor.startsWith(CURSOR_PREFIX)) {
    throw new InboxEpisodeError(400, 'Invalid episode cursor');
  }
  const body = cursor.slice(CURSOR_PREFIX.length);
  if (!body || !/^[A-Za-z0-9_-]+$/.test(body)) {
    throw new InboxEpisodeError(400, 'Invalid episode cursor');
  }
  try {
    const parsed = cursorPayloadSchema.safeParse(
      JSON.parse(Buffer.from(body, 'base64url').toString('utf8')),
    );
    if (!parsed.success) {
      throw new InboxEpisodeError(400, 'Invalid episode cursor');
    }
    return { recordedAt: parsed.data[0], id: parsed.data[1] };
  } catch (error) {
    if (error instanceof InboxEpisodeError) throw error;
    throw new InboxEpisodeError(400, 'Invalid episode cursor');
  }
}

function normalizeEpisode(input: InboxEpisodeInput): InboxEpisode {
  const prSignals = [...new Set(input.prSignals ?? [])].sort();
  const policyIds = [...new Set(input.policyIds ?? [])];
  const candidate: Record<string, unknown> = {
    id: input.id ?? randomUUID(),
    source: input.source,
    workspaceId: input.workspaceId,
    correlationKey: input.correlationKey,
    eventKind: input.eventKind,
    prSignals,
    sessionOwnership: input.sessionOwnership,
    hadActiveWatch: input.hadActiveWatch,
    policyIds,
    humanAction: input.humanAction,
    outcome: input.outcome,
    summary: sanitizeInboxEpisodeSummary(input.summary),
    recordedAt: input.recordedAt,
  };
  if (input.proposedAction !== undefined) {
    candidate['proposedAction'] = input.proposedAction;
  }
  if (input.hasHumanDecision) candidate['hasHumanDecision'] = true;
  if (input.proposedPlaybook !== undefined) {
    candidate['proposedPlaybook'] = input.proposedPlaybook;
  }
  if (input.proposedMode !== undefined) {
    candidate['proposedMode'] = input.proposedMode;
  }
  if (input.selectedTargetKind !== undefined) {
    candidate['selectedTargetKind'] = input.selectedTargetKind;
  }
  // Older ledgers labelled every live redirect as a developer session.
  if (
    input.source === 'live' &&
    input.humanAction === 'redirect' &&
    input.selectedTargetKind === 'existing_developer'
  ) {
    candidate['verifiedDeveloperRedirect'] = true;
  }
  if (input.caseId !== undefined) {
    candidate['caseId'] = input.caseId;
  }
  if (input.decisionId !== undefined) {
    candidate['decisionId'] = input.decisionId;
  }
  const parsed = inboxEpisodeSchema.safeParse(candidate);
  if (!parsed.success) {
    throw new InboxEpisodeError(400, 'Invalid inbox episode');
  }
  return parsed.data;
}

function readExistingSnapshot(file: string): InboxEpisode[] {
  let fd: number | undefined;
  try {
    fd = openSyncNoFollow(file, { nonBlocking: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return [];
    }
    throw new InboxEpisodeError(503, 'Unsafe or unreadable episode store');
  }
  try {
    const stat = fstatSync(fd);
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      stat.size > MAX_EPISODE_FILE_BYTES ||
      (process.platform !== 'win32' &&
        (Boolean(stat.mode & 0o077) || stat.uid !== process.getuid?.()))
    ) {
      throw new InboxEpisodeError(503, 'Unsafe inbox episode store');
    }
    if (stat.size === 0) {
      throw new InboxEpisodeError(503, 'Corrupt inbox episode store');
    }
    const bytes = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < stat.size) {
      const read = readSync(fd, bytes, offset, stat.size - offset, offset);
      if (read === 0) break;
      offset += read;
    }
    if (offset !== stat.size) {
      throw new InboxEpisodeError(503, 'Incomplete read of episode store');
    }
    const parsed = snapshotSchema.safeParse(JSON.parse(bytes.toString('utf8')));
    if (!parsed.success) {
      throw new InboxEpisodeError(503, 'Corrupt inbox episode store');
    }
    const seenIds = new Set<string>();
    const mergedKeys = new Set<string>();
    const byKey = new Map<string, InboxEpisode>();
    for (const ep of parsed.data.episodes) {
      const dedup = computeInboxEpisodeDedupKey(ep);
      const previous = byKey.get(dedup);
      if (
        seenIds.has(ep.id) ||
        previous?.source === ep.source ||
        mergedKeys.has(dedup)
      ) {
        throw new InboxEpisodeError(503, 'Duplicate episode in store');
      }
      seenIds.add(ep.id);
      // Older ledgers may contain both copies. Keep the original session and policy context.
      if (previous) mergedKeys.add(dedup);
      const preferred = previous?.source === 'live' ? previous : ep;
      if (ep.hasHumanDecision || previous?.hasHumanDecision)
        preferred.hasHumanDecision = true;
      byKey.set(dedup, preferred);
    }
    return [...byKey.values()];
  } catch (error) {
    if (error instanceof InboxEpisodeError) throw error;
    throw new InboxEpisodeError(503, 'Corrupt inbox episode store');
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

interface StoredRow {
  seq: number;
  dedupKey: string;
  episode: InboxEpisode;
}

// Keep a milestone inspectable after eviction without turning it into negative feedback.
function linkOutcomes(
  rows: StoredRow[],
  markedKeys?: ReadonlySet<string>,
): StoredRow[] {
  if (
    !rows.some(
      ({ episode: ep }) =>
        ep.humanAction === 'none' && ep.decisionId && !ep.hasHumanDecision,
    )
  )
    return rows;
  const linked = linkedInboxOutcomeFilter(rows.map((row) => row.episode));
  return rows.map((row) =>
    !row.episode.hasHumanDecision &&
    (linked(row.episode) || markedKeys?.has(row.dedupKey))
      ? { ...row, episode: { ...row.episode, hasHumanDecision: true } }
      : row,
  );
}

export interface InboxEpisodeListOptions {
  workspaceId?: string;
  eventKind?: InboxAgentEventKind;
  cursor?: string;
  limit?: number | 'all';
}

export interface InboxEpisodeListResult {
  items: InboxEpisode[];
  nextCursor?: string;
}

export interface InboxEpisodeAppendBatchResult {
  addedEpisodes: number;
  skippedDuplicates: number;
  episodes: InboxEpisode[];
}

export interface InboxEpisodeAppendBatchOptions {
  replaceAttributableIds?: readonly string[];
}

export interface InboxEpisodeStoreDeps {
  file: string;
  visible: (workspaceId: string) => boolean;
  learning: () => InboxAgentLearningSettings;
  now?: () => number;
}

export function createInboxEpisodeStore(deps: InboxEpisodeStoreDeps) {
  const now = deps.now ?? Date.now;
  let nextSeq = 0;
  let rows = linkOutcomes(
    readExistingSnapshot(deps.file).map((episode) => ({
      seq: nextSeq++,
      dedupKey: computeInboxEpisodeDedupKey(episode),
      episode,
    })),
  );

  function persist(nextRows: StoredRow[]): void {
    const payload = JSON.stringify({
      version: 1,
      episodes: nextRows.map((row) => row.episode),
    });
    if (Buffer.byteLength(payload, 'utf8') > MAX_EPISODE_FILE_BYTES) {
      throw new InboxEpisodeError(503, 'Inbox episode store is too large');
    }
    mkdirSync(dirname(deps.file), { recursive: true, mode: 0o700 });
    atomicWriteFileSync(deps.file, payload, {
      mode: 0o600,
      forceMode: true,
      noFollow: true,
    });
  }

  function compareEvictionOrder(a: StoredRow, b: StoredRow): number {
    const byTime = a.episode.recordedAt - b.episode.recordedAt;
    if (byTime !== 0) return byTime;
    if (a.episode.source !== b.episode.source) {
      return a.episode.source === 'backfill' ? -1 : 1;
    }
    if (a.episode.source === 'live') return a.seq - b.seq;
    return a.dedupKey < b.dedupKey ? -1 : a.dedupKey > b.dedupKey ? 1 : 0;
  }

  function applyRetentionAndCap(
    candidate: StoredRow[],
    nowMs: number,
  ): { kept: StoredRow[]; evicted: number } {
    const { retentionDays, maxEpisodes } = deps.learning();
    const cutoff = nowMs - retentionDays * DAY_MS;
    const withinWindow = candidate.filter(
      (row) => row.episode.recordedAt >= cutoff,
    );
    let kept = withinWindow;
    if (withinWindow.length > maxEpisodes) {
      const dropCount = withinWindow.length - maxEpisodes;
      const oldest = [...withinWindow]
        .sort(compareEvictionOrder)
        .slice(0, dropCount);
      const dropIds = new Set(oldest.map((row) => row.episode.id));
      kept = withinWindow.filter((row) => !dropIds.has(row.episode.id));
    }
    return { kept, evicted: candidate.length - kept.length };
  }

  function applyFileSizeCap(candidate: StoredRow[]): StoredRow[] {
    if (candidate.length === 0) return candidate;
    const payload = JSON.stringify({
      version: 1,
      episodes: candidate.map((row) => row.episode),
    });
    if (Buffer.byteLength(payload, 'utf8') <= MAX_EPISODE_FILE_BYTES) {
      return candidate;
    }
    const ordered = [...candidate].sort(compareEvictionOrder);
    const rowBytes = new Map<StoredRow, number>();
    const envelopeBytes =
      Buffer.byteLength('{"version":1,"episodes":[', 'utf8') +
      Buffer.byteLength(']}', 'utf8');
    let totalBytes = envelopeBytes + candidate.length - 1;
    for (const row of candidate) {
      const bytes = Buffer.byteLength(JSON.stringify(row.episode), 'utf8');
      if (envelopeBytes + bytes > MAX_EPISODE_FILE_BYTES) {
        throw new InboxEpisodeError(503, 'Inbox episode store is too large');
      }
      rowBytes.set(row, bytes);
      totalBytes += bytes;
    }
    const evictedRows = new Set<StoredRow>();
    let index = 0;
    while (totalBytes > MAX_EPISODE_FILE_BYTES && ordered.length - index > 1) {
      const victim = ordered[index++]!;
      evictedRows.add(victim);
      totalBytes -= (rowBytes.get(victim) ?? 0) + 1;
    }
    if (totalBytes > MAX_EPISODE_FILE_BYTES) {
      throw new InboxEpisodeError(503, 'Inbox episode store is too large');
    }
    return candidate.filter((row) => !evictedRows.has(row));
  }

  function appendBatch(
    inputs: readonly InboxEpisodeInput[],
    options: InboxEpisodeAppendBatchOptions = {},
  ): InboxEpisodeAppendBatchResult {
    const nowMs = now();
    const replaceIds = new Set(options.replaceAttributableIds ?? []);
    const { kept: baseRows } = applyRetentionAndCap(rows, nowMs);
    const byKey = new Map(baseRows.map((row) => [row.dedupKey, row]));
    const existingById = new Map(baseRows.map((row) => [row.episode.id, row]));
    const nextRows = [...baseRows];
    const stagedNewIds = new Set<string>();
    let skippedDuplicates = 0;
    let seqCursor = nextSeq;
    const markedKeys = new Set<string>();
    const singleEnvelopeBytes =
      Buffer.byteLength('{"version":1,"episodes":[', 'utf8') +
      Buffer.byteLength(']}', 'utf8');

    for (const input of inputs) {
      const normalized = normalizeEpisode(input);
      if (
        singleEnvelopeBytes +
          Buffer.byteLength(JSON.stringify(normalized), 'utf8') >
        MAX_EPISODE_FILE_BYTES
      ) {
        throw new InboxEpisodeError(503, 'Inbox episode store is too large');
      }
      const dedupKey = computeInboxEpisodeDedupKey(normalized);
      const matching = byKey.get(dedupKey);
      const existing = existingById.get(normalized.id) ?? matching;
      if (existing) {
        if (
          existing === matching &&
          normalized.humanAction === 'none' &&
          (normalized.hasHumanDecision || existing.episode.hasHumanDecision)
        ) {
          markedKeys.add(dedupKey);
        }
        const enrichUndo =
          replaceIds.has(normalized.id) &&
          existing.episode.id === normalized.id &&
          normalized.caseId !== undefined &&
          existing.episode.caseId === undefined;
        const preferLive =
          matching === existing &&
          normalized.source === 'live' &&
          existing.episode.source === 'backfill' &&
          normalized.decisionId !== undefined &&
          normalized.humanAction !== 'undo';
        if (
          (!enrichUndo && !preferLive) ||
          (matching && matching !== existing)
        ) {
          skippedDuplicates++;
          continue;
        }
        const index = nextRows.indexOf(existing);
        if (index >= 0) nextRows.splice(index, 1);
        byKey.delete(existing.dedupKey);
        existingById.delete(existing.episode.id);
      }
      const row = {
        seq: seqCursor++,
        dedupKey,
        episode: normalized,
      };
      byKey.set(dedupKey, row);
      existingById.set(normalized.id, row);
      stagedNewIds.add(normalized.id);
      nextRows.push(row);
    }

    const { kept: afterCapRows } = applyRetentionAndCap(
      linkOutcomes(nextRows, markedKeys),
      nowMs,
    );
    const finalRows = applyFileSizeCap(afterCapRows);
    const addedRows = finalRows.filter((row) =>
      stagedNewIds.has(row.episode.id),
    );
    const changed =
      finalRows.length !== rows.length ||
      finalRows.some((row, i) => row !== rows[i]);
    if (changed) {
      persist(finalRows);
      rows = finalRows;
      nextSeq = seqCursor;
    }
    return {
      addedEpisodes: addedRows.length,
      skippedDuplicates,
      episodes: addedRows.map((row) => structuredClone(row.episode)),
    };
  }

  function createVisibilityCache() {
    const seen = new Map<string, boolean>();
    return (id: string) => {
      let allowed = seen.get(id);
      if (allowed === undefined) {
        allowed = deps.visible(id);
        seen.set(id, allowed);
      }
      return allowed;
    };
  }

  return {
    append(input: InboxEpisodeInput): {
      added: boolean;
      episode?: InboxEpisode;
    } {
      const result = appendBatch([input]);
      return {
        added: result.addedEpisodes === 1,
        ...(result.episodes[0] ? { episode: result.episodes[0] } : {}),
      };
    },
    appendBatch,
    prune(): { evictedCount: number } {
      const { kept, evicted } = applyRetentionAndCap(rows, now());
      if (evicted > 0) {
        persist(kept);
        rows = kept;
      }
      return { evictedCount: evicted };
    },
    list(options: InboxEpisodeListOptions = {}): InboxEpisodeListResult {
      const {
        workspaceId,
        eventKind,
        cursor,
        limit = DEFAULT_INBOX_EPISODE_PAGE_LIMIT,
      } = options;
      if (
        workspaceId !== undefined &&
        !opaqueId.safeParse(workspaceId).success
      ) {
        throw new InboxEpisodeError(400, 'Invalid workspaceId');
      }
      if (
        eventKind !== undefined &&
        !inboxAgentEventKindSchema.safeParse(eventKind).success
      ) {
        throw new InboxEpisodeError(400, 'Invalid eventKind');
      }
      if (
        limit === 'all'
          ? workspaceId === undefined || cursor !== undefined
          : !Number.isInteger(limit) ||
            limit < 1 ||
            limit > MAX_INBOX_EPISODE_PAGE_LIMIT
      ) {
        throw new InboxEpisodeError(400, 'Invalid limit');
      }
      if (workspaceId !== undefined && !deps.visible(workspaceId)) {
        throw new InboxEpisodeError(403, 'Workspace not authorized');
      }
      const decodedCursor =
        cursor !== undefined ? decodeCursor(cursor) : undefined;
      const { retentionDays } = deps.learning();
      const cutoff = now() - retentionDays * DAY_MS;
      const isVisible = createVisibilityCache();
      const visibleEpisodes = rows
        .map((row) => row.episode)
        .filter(
          (ep) =>
            ep.recordedAt >= cutoff &&
            (workspaceId === undefined
              ? isVisible(ep.workspaceId)
              : ep.workspaceId === workspaceId) &&
            (eventKind === undefined || ep.eventKind === eventKind),
        )
        .sort((a, b) =>
          b.recordedAt !== a.recordedAt
            ? b.recordedAt - a.recordedAt
            : a.id < b.id
              ? 1
              : a.id > b.id
                ? -1
                : 0,
        );
      const afterCursor = decodedCursor
        ? visibleEpisodes.filter(
            (ep) =>
              ep.recordedAt < decodedCursor.recordedAt ||
              (ep.recordedAt === decodedCursor.recordedAt &&
                ep.id < decodedCursor.id),
          )
        : visibleEpisodes;
      const page = limit === 'all' ? afterCursor : afterCursor.slice(0, limit);
      const hasMore = afterCursor.length > page.length;
      return {
        items: page.map((ep) => structuredClone(ep)),
        ...(hasMore && page.length > 0
          ? { nextCursor: encodeCursor(page.at(-1)!) }
          : {}),
      };
    },
    listVisible(): InboxEpisode[] {
      const { retentionDays } = deps.learning();
      const cutoff = now() - retentionDays * DAY_MS;
      const isVisible = createVisibilityCache();
      return rows
        .filter(
          (row) =>
            row.episode.recordedAt >= cutoff &&
            isVisible(row.episode.workspaceId),
        )
        .map((row) => structuredClone(row.episode));
    },
    clear(workspaceId?: string): { deletedCount: number } {
      if (
        workspaceId !== undefined &&
        !opaqueId.safeParse(workspaceId).success
      ) {
        throw new InboxEpisodeError(400, 'Invalid workspaceId');
      }
      const kept =
        workspaceId === undefined
          ? []
          : rows.filter((row) => row.episode.workspaceId !== workspaceId);
      const deletedCount = rows.length - kept.length;
      if (deletedCount > 0) {
        persist(kept);
        rows = kept;
      }
      return { deletedCount };
    },
    size(): number {
      return rows.length;
    },
  };
}

export type InboxEpisodeStore = ReturnType<typeof createInboxEpisodeStore>;

export interface CaseDecisionCaptureEvent {
  workspaceId: string;
  correlationKey: string;
  eventKind: InboxAgentEventKind;
  prSignals?: readonly InboxAgentPrSignal[];
  sessionOwnership: InboxEpisodeSessionOwnership;
  hadActiveWatch: boolean;
  proposedAction?: InboxAgentAction;
  proposedPlaybook?: InboxAgentPlaybook;
  proposedMode?: InboxAgentMode;
  policyIds?: readonly string[];
  choice: 'accept' | 'reject' | 'redirect' | 'defer' | 'cancel';
  selectedTargetKind?: InboxEpisodeTargetKind;
  caseId: string;
  decisionId: string;
  summary: string;
  recordedAt?: number;
}

export interface ExecutorActionCaptureEvent {
  workspaceId: string;
  correlationKey: string;
  eventKind: InboxAgentEventKind;
  prSignals?: readonly InboxAgentPrSignal[];
  sessionOwnership?: InboxEpisodeSessionOwnership;
  hadActiveWatch?: boolean;
  kind: 'undo' | 'manual_archive';
  proposedAction?: InboxAgentAction;
  proposedPlaybook?: InboxAgentPlaybook;
  policyIds?: readonly string[];
  caseId?: string;
  decisionId?: string;
  summary: string;
  recordedAt?: number;
}

export interface CaseOutcomeCaptureEvent {
  workspaceId: string;
  correlationKey: string;
  eventKind: InboxAgentEventKind;
  prSignals?: readonly InboxAgentPrSignal[];
  sessionOwnership: InboxEpisodeSessionOwnership;
  hadActiveWatch: boolean;
  proposedAction?: InboxAgentAction;
  proposedPlaybook?: InboxAgentPlaybook;
  proposedMode?: InboxAgentMode;
  policyIds?: readonly string[];
  humanAction?: InboxEpisodeHumanAction;
  hasHumanDecision?: boolean;
  selectedTargetKind?: InboxEpisodeTargetKind;
  outcome: InboxEpisodeOutcome;
  caseId: string;
  decisionId?: string;
  summary: string;
  recordedAt?: number;
}

export interface InboxEpisodeRecorderDeps {
  store: Pick<InboxEpisodeStore, 'append'>;
  learning: () => InboxAgentLearningSettings;
  visible: (workspaceId: string) => boolean;
  now?: () => number;
  onError?: (error: unknown) => void;
}

function decisionOutcome(
  choice: CaseDecisionCaptureEvent['choice'],
): InboxEpisodeOutcome {
  switch (choice) {
    case 'accept':
      return 'completed';
    case 'cancel':
      return 'cancelled';
    case 'reject':
    case 'redirect':
    case 'defer':
      return 'escalated';
    default: {
      const exhaustive: never = choice;
      return exhaustive;
    }
  }
}

export function createInboxEpisodeRecorder(deps: InboxEpisodeRecorderDeps) {
  const now = deps.now ?? Date.now;

  function recordLive(
    input: Omit<InboxEpisodeInput, 'source'>,
  ): InboxEpisode | undefined {
    try {
      if (!deps.learning().enabled) return undefined;
      if (!deps.visible(input.workspaceId)) return undefined;
      const result = deps.store.append({
        ...input,
        source: 'live',
      });
      return result.episode;
    } catch (error) {
      deps.onError?.(error);
      return undefined;
    }
  }

  return {
    recordLive,
    recordCaseDecision(
      event: CaseDecisionCaptureEvent,
    ): InboxEpisode | undefined {
      return recordLive({
        workspaceId: event.workspaceId,
        correlationKey: event.correlationKey,
        eventKind: event.eventKind,
        prSignals: event.prSignals,
        sessionOwnership: event.sessionOwnership,
        hadActiveWatch: event.hadActiveWatch,
        proposedAction: event.proposedAction,
        proposedPlaybook: event.proposedPlaybook,
        proposedMode: event.proposedMode,
        policyIds: event.policyIds,
        humanAction: event.choice,
        selectedTargetKind: event.selectedTargetKind,
        outcome: decisionOutcome(event.choice),
        caseId: event.caseId,
        decisionId: event.decisionId,
        summary: event.summary,
        recordedAt: event.recordedAt ?? now(),
      });
    },
    recordExecutorAction(
      event: ExecutorActionCaptureEvent,
    ): InboxEpisode | undefined {
      return recordLive({
        workspaceId: event.workspaceId,
        correlationKey: event.correlationKey,
        eventKind: event.eventKind,
        prSignals: event.prSignals,
        sessionOwnership: event.sessionOwnership ?? 'developer',
        hadActiveWatch: event.hadActiveWatch ?? false,
        proposedAction:
          event.proposedAction ??
          (event.kind === 'manual_archive' ? 'archive_session' : undefined),
        proposedPlaybook: event.proposedPlaybook,
        policyIds: event.policyIds,
        humanAction: event.kind,
        outcome: event.kind === 'undo' ? 'reverted' : 'completed',
        caseId: event.caseId,
        decisionId: event.decisionId,
        summary: event.summary,
        recordedAt: event.recordedAt ?? now(),
      });
    },
    recordCaseOutcome(
      event: CaseOutcomeCaptureEvent,
    ): InboxEpisode | undefined {
      return recordLive({
        workspaceId: event.workspaceId,
        correlationKey: event.correlationKey,
        eventKind: event.eventKind,
        prSignals: event.prSignals,
        sessionOwnership: event.sessionOwnership,
        hadActiveWatch: event.hadActiveWatch,
        proposedAction: event.proposedAction,
        proposedPlaybook: event.proposedPlaybook,
        proposedMode: event.proposedMode,
        policyIds: event.policyIds,
        humanAction: event.humanAction ?? 'none',
        hasHumanDecision: event.hasHumanDecision || undefined,
        selectedTargetKind: event.selectedTargetKind,
        outcome: event.outcome,
        caseId: event.caseId,
        decisionId: event.decisionId,
        summary: event.summary,
        recordedAt: event.recordedAt ?? now(),
      });
    },
  };
}

export type InboxEpisodeRecorder = ReturnType<
  typeof createInboxEpisodeRecorder
>;
