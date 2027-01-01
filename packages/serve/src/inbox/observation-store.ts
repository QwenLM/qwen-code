/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  readSync,
  realpathSync,
  unlinkSync,
  type Stats,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { Storage } from '@qwen-code/qwen-code-core/storage';
import { atomicWriteFileSync } from '@qwen-code/qwen-code-core/utils/atomicFileWrite.js';
import { isInboxHttpModelId } from '@qwen-code/qwen-code-core/utils/inbox-http-model-id.js';
import { openSyncNoFollow } from '@qwen-code/qwen-code-core/utils/no-follow-open.js';
import {
  INBOX_AGENT_PR_SIGNALS,
  inboxAgentActionSchema,
  inboxAgentPlaybookSchema,
  inboxAgentPrSignalSchema,
  type InboxAgentAction,
  type InboxAgentLearningSettings,
  type InboxAgentPlaybook,
  type InboxAgentPrSignal,
} from '@qwen-code/settings/config/serve-inbox-agent-schema.js';
import { z } from 'zod';
import {
  sanitizeInboxDecisionUsage,
  type InboxDecisionUsageMetadata,
} from './conversation-model.js';

export const DEFAULT_INBOX_OBSERVATION_PAGE_LIMIT = 25;
export const MAX_INBOX_OBSERVATION_PAGE_LIMIT = 100;
export const MAX_INBOX_OBSERVATION_CURSOR_LENGTH = 4096;

const DAY_MS = 86_400_000;
const MAX_OBSERVATION_FILE_BYTES = 8 * 1024 * 1024;
const MAX_DATE_TIMESTAMP_MS = 8_640_000_000_000_000;
const CURSOR_PREFIX = 'v1:';
const HAS_CONTROL_CHAR_RE = /\p{Cc}/u;

const opaqueId = z
  .string()
  .min(1)
  .max(512)
  .refine(
    (value) => value === value.trim() && !HAS_CONTROL_CHAR_RE.test(value),
  );

const safeModelId = z
  .string()
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/)
  .refine((value) => !value.includes('://') && !isInboxHttpModelId(value));

const nonNegativeCount = z.int().nonnegative();
const timestampMs = nonNegativeCount.max(MAX_DATE_TIMESTAMP_MS);

const storedUsageSchema = z
  .strictObject({
    configuredModel: safeModelId.optional(),
    responseModel: safeModelId.optional(),
    inputTokens: nonNegativeCount.optional(),
    outputTokens: nonNegativeCount.optional(),
    cacheReadTokens: nonNegativeCount.optional(),
    cacheCreationTokens: nonNegativeCount.optional(),
  })
  .refine((usage) => Object.keys(usage).length > 0)
  .refine((usage) => {
    if (usage.inputTokens === undefined) {
      return (
        usage.cacheReadTokens === undefined &&
        usage.cacheCreationTokens === undefined
      );
    }
    const read = usage.cacheReadTokens ?? 0;
    const creation = usage.cacheCreationTokens ?? 0;
    return read <= usage.inputTokens && creation <= usage.inputTokens - read;
  });

const prSignalListSchema = z
  .array(inboxAgentPrSignalSchema)
  .max(INBOX_AGENT_PR_SIGNALS.length)
  .refine((values) => new Set(values).size === values.length);

export const inboxObservationRecordSchema = z
  .strictObject({
    id: z.uuid(),
    workspaceId: opaqueId,
    caseId: z.uuid(),
    caseRevision: nonNegativeCount,
    action: inboxAgentActionSchema,
    playbookId: inboxAgentPlaybookSchema.optional(),
    prSignals: prSignalListSchema,
    usage: storedUsageSchema.optional(),
    recordedAt: timestampMs,
  })
  .refine(
    (row) => (row.action === 'dispatch_playbook') === Boolean(row.playbookId),
  );

export type InboxObservationRecord = z.infer<
  typeof inboxObservationRecordSchema
>;

export type InboxObservation = Omit<InboxObservationRecord, 'id'>;

export interface InboxObservationInput {
  workspaceId: string;
  caseId: string;
  caseRevision: number;
  action: InboxAgentAction;
  playbookId?: InboxAgentPlaybook;
  prSignals: readonly string[];
  usage?: InboxDecisionUsageMetadata;
}

export interface InboxObservationTokenTotals {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
}

export interface InboxObservationModelSummary
  extends InboxObservationTokenTotals {
  configuredModel?: string;
  responseModel?: string;
  callCount: number;
}

export interface InboxObservationSummary {
  totalCount: number;
  withUsageCount: number;
  byAction: Partial<Record<InboxAgentAction, number>>;
  byPrSignal: Partial<Record<InboxAgentPrSignal, number>>;
  byModel: InboxObservationModelSummary[];
  tokens: InboxObservationTokenTotals;
}

export interface InboxObservationQueryOptions {
  workspaceId?: string;
  cursor?: string;
  limit?: number;
}

export interface InboxObservationPage {
  items: InboxObservationRecord[];
  snapshotId: string;
  nextCursor?: string;
  summary: InboxObservationSummary;
}

export interface InboxObservationScope {
  active: boolean;
  learning: InboxAgentLearningSettings;
  allowedWorkspaceIds: ReadonlySet<string>;
}

export interface InboxObservationStoreDeps {
  file: string;
  readScope: () => InboxObservationScope;
  now?: () => number;
}

const snapshotSchema = z.strictObject({
  version: z.literal(1),
  observations: z.array(inboxObservationRecordSchema),
});

const cleanupIdsSchema = z
  .array(z.uuid())
  .min(1)
  .refine((ids) => new Set(ids).size === ids.length);

const cursorPayloadSchema = z.tuple([timestampMs, z.uuid()]);

export class InboxObservationError extends Error {
  constructor(
    readonly status: 400 | 403 | 503,
    message: string,
  ) {
    super(message);
    this.name = 'InboxObservationError';
  }
}

export function resolveInboxObservationsFilePath(
  auditFilePath: string,
): string {
  if (auditFilePath.endsWith('.audit.json')) {
    return `${auditFilePath.slice(0, -'.audit.json'.length)}.observations.json`;
  }
  return `${auditFilePath}.observations.json`;
}

function parsePrSignals(values?: readonly string[]): InboxAgentPrSignal[] {
  return [
    ...new Set(
      (values ?? []).flatMap((value) => {
        const parsed = inboxAgentPrSignalSchema.safeParse(value).data;
        return parsed ? [parsed] : [];
      }),
    ),
  ];
}

function encodeCursor(
  row: Pick<InboxObservationRecord, 'recordedAt' | 'id'>,
): string {
  const encoded = Buffer.from(
    JSON.stringify([row.recordedAt, row.id]),
    'utf8',
  ).toString('base64url');
  return `${CURSOR_PREFIX}${encoded}`;
}

function decodeCursor(cursor: string): { recordedAt: number; id: string } {
  if (
    cursor.length > MAX_INBOX_OBSERVATION_CURSOR_LENGTH ||
    !cursor.startsWith(CURSOR_PREFIX)
  ) {
    throw new InboxObservationError(400, 'Invalid observation cursor');
  }
  const body = cursor.slice(CURSOR_PREFIX.length);
  if (!body || !/^[A-Za-z0-9_-]+$/.test(body)) {
    throw new InboxObservationError(400, 'Invalid observation cursor');
  }
  try {
    const decoded = Buffer.from(body, 'base64url');
    if (decoded.toString('base64url') !== body) {
      throw new InboxObservationError(400, 'Invalid observation cursor');
    }
    const parsed = cursorPayloadSchema.safeParse(
      JSON.parse(decoded.toString('utf8')),
    );
    if (!parsed.success) {
      throw new InboxObservationError(400, 'Invalid observation cursor');
    }
    return { recordedAt: parsed.data[0], id: parsed.data[1] };
  } catch (error) {
    if (error instanceof InboxObservationError) throw error;
    throw new InboxObservationError(400, 'Invalid observation cursor');
  }
}

function assertSafeRegularFile(stat: Stats): void {
  if (
    !stat.isFile() ||
    stat.nlink !== 1 ||
    (process.platform !== 'win32' &&
      (Boolean(stat.mode & 0o077) || stat.uid !== process.getuid?.()))
  ) {
    throw new InboxObservationError(503, 'Unsafe inbox observation store');
  }
}

function assertSafePrivateDirIfExists(dir: string): void {
  let stat: Stats;
  try {
    stat = lstatSync(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return;
    }
    throw new InboxObservationError(
      503,
      'Unsafe or unreadable observation store',
    );
  }
  if (
    stat.isSymbolicLink() ||
    !stat.isDirectory() ||
    (process.platform !== 'win32' &&
      (Boolean(stat.mode & 0o077) || stat.uid !== process.getuid?.()))
  ) {
    throw new InboxObservationError(503, 'Unsafe inbox observation store');
  }
}

function canonicalSnapshotPath(file: string): string {
  const resolved = resolve(file);
  const tail: string[] = [basename(resolved)];
  let current = dirname(resolved);
  let canonical = resolved;
  for (;;) {
    try {
      canonical = join(realpathSync(current), ...tail);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        break;
      }
      const parent = dirname(current);
      if (parent === current) break;
      tail.unshift(basename(current));
      current = parent;
    }
  }
  return process.platform === 'win32' ? canonical.toLowerCase() : canonical;
}

function readPrivateFile<T>(file: string, schema: z.ZodType<T>): T | undefined {
  let fd: number | undefined;
  try {
    fd = openSyncNoFollow(file, { nonBlocking: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return undefined;
    }
    throw new InboxObservationError(
      503,
      'Unsafe or unreadable observation store',
    );
  }
  try {
    const stat = fstatSync(fd);
    assertSafeRegularFile(stat);
    if (stat.size > MAX_OBSERVATION_FILE_BYTES) {
      throw new InboxObservationError(503, 'Unsafe inbox observation store');
    }
    if (stat.size === 0) {
      throw new InboxObservationError(503, 'Corrupt inbox observation store');
    }
    const bytes = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < stat.size) {
      const read = readSync(fd, bytes, offset, stat.size - offset, offset);
      if (read === 0) break;
      offset += read;
    }
    if (offset !== stat.size) {
      throw new InboxObservationError(
        503,
        'Incomplete read of observation store',
      );
    }
    const parsed = schema.safeParse(JSON.parse(bytes.toString('utf8')));
    if (!parsed.success) {
      throw new InboxObservationError(503, 'Corrupt inbox observation store');
    }
    return parsed.data;
  } catch (error) {
    if (error instanceof InboxObservationError) throw error;
    throw new InboxObservationError(503, 'Corrupt inbox observation store');
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function writePrivateFile(file: string, payload: string): void {
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    atomicWriteFileSync(file, payload, {
      mode: 0o600,
      forceMode: true,
      noFollow: true,
    });
  } catch {
    throw new InboxObservationError(503, 'Unable to persist observation store');
  }
}

function removeSnapshotFile(file: string): void {
  let fd: number | undefined;
  try {
    fd = openSyncNoFollow(file, { nonBlocking: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return;
    }
    throw new InboxObservationError(
      503,
      'Unsafe or unwritable observation store',
    );
  }
  try {
    assertSafeRegularFile(fstatSync(fd));
  } finally {
    closeSync(fd);
  }
  try {
    unlinkSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return;
    }
    throw new InboxObservationError(503, 'Unable to clear observation store');
  }
}

interface StoredRow {
  seq: number;
  observation: InboxObservationRecord;
}

function compareEvictionOrder(a: StoredRow, b: StoredRow): number {
  const byTime = a.observation.recordedAt - b.observation.recordedAt;
  return byTime !== 0 ? byTime : a.seq - b.seq;
}

function applyFileSizeCap(candidate: StoredRow[]): StoredRow[] {
  if (candidate.length === 0) return candidate;
  const payload = JSON.stringify({
    version: 1,
    observations: candidate.map((row) => row.observation),
  });
  if (Buffer.byteLength(payload, 'utf8') <= MAX_OBSERVATION_FILE_BYTES) {
    return candidate;
  }
  const ordered = [...candidate].sort(compareEvictionOrder);
  const rowBytes = new Map<StoredRow, number>();
  const envelopeBytes =
    Buffer.byteLength('{"version":1,"observations":[', 'utf8') +
    Buffer.byteLength(']}', 'utf8');
  let totalBytes = envelopeBytes + candidate.length - 1;
  for (const row of candidate) {
    const bytes = Buffer.byteLength(JSON.stringify(row.observation), 'utf8');
    if (envelopeBytes + bytes > MAX_OBSERVATION_FILE_BYTES) {
      throw new InboxObservationError(
        503,
        'Inbox observation store is too large',
      );
    }
    rowBytes.set(row, bytes);
    totalBytes += bytes;
  }
  const evicted = new Set<StoredRow>();
  let index = 0;
  while (
    totalBytes > MAX_OBSERVATION_FILE_BYTES &&
    ordered.length - index > 1
  ) {
    const victim = ordered[index++]!;
    evicted.add(victim);
    totalBytes -= (rowBytes.get(victim) ?? 0) + 1;
  }
  if (totalBytes > MAX_OBSERVATION_FILE_BYTES) {
    throw new InboxObservationError(
      503,
      'Inbox observation store is too large',
    );
  }
  return candidate.filter((row) => !evicted.has(row));
}

function safeAdd(a: number, b: number): number {
  const sum = a + b;
  if (!Number.isSafeInteger(sum)) {
    throw new InboxObservationError(503, 'Observation token total overflow');
  }
  return sum;
}

function summarizeObservations(
  observations: readonly InboxObservationRecord[],
): InboxObservationSummary {
  const byAction: Partial<Record<InboxAgentAction, number>> = {};
  const byPrSignal: Partial<Record<InboxAgentPrSignal, number>> = {};
  const byModelMap = new Map<string, InboxObservationModelSummary>();
  const tokens: InboxObservationTokenTotals = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
  };
  let withUsageCount = 0;

  for (const obs of observations) {
    byAction[obs.action] = (byAction[obs.action] ?? 0) + 1;
    for (const signal of obs.prSignals) {
      byPrSignal[signal] = (byPrSignal[signal] ?? 0) + 1;
    }
    if (!obs.usage) continue;
    withUsageCount += 1;
    const inputTokens = obs.usage.inputTokens ?? 0;
    const outputTokens = obs.usage.outputTokens ?? 0;
    const cacheReadTokens = obs.usage.cacheReadTokens ?? 0;
    const cacheCreationTokens = obs.usage.cacheCreationTokens ?? 0;
    tokens.inputTokens = safeAdd(tokens.inputTokens, inputTokens);
    tokens.outputTokens = safeAdd(tokens.outputTokens, outputTokens);
    tokens.cacheReadTokens = safeAdd(tokens.cacheReadTokens, cacheReadTokens);
    tokens.cacheCreationTokens = safeAdd(
      tokens.cacheCreationTokens,
      cacheCreationTokens,
    );
    const key = JSON.stringify([
      obs.usage.configuredModel ?? null,
      obs.usage.responseModel ?? null,
    ]);
    const existing = byModelMap.get(key);
    if (existing) {
      existing.callCount += 1;
      existing.inputTokens = safeAdd(existing.inputTokens, inputTokens);
      existing.outputTokens = safeAdd(existing.outputTokens, outputTokens);
      existing.cacheReadTokens = safeAdd(
        existing.cacheReadTokens,
        cacheReadTokens,
      );
      existing.cacheCreationTokens = safeAdd(
        existing.cacheCreationTokens,
        cacheCreationTokens,
      );
    } else {
      byModelMap.set(key, {
        ...(obs.usage.configuredModel !== undefined
          ? { configuredModel: obs.usage.configuredModel }
          : {}),
        ...(obs.usage.responseModel !== undefined
          ? { responseModel: obs.usage.responseModel }
          : {}),
        callCount: 1,
        inputTokens,
        outputTokens,
        cacheReadTokens,
        cacheCreationTokens,
      });
    }
  }

  const byModel = [...byModelMap.values()].sort((a, b) => {
    if (b.callCount !== a.callCount) return b.callCount - a.callCount;
    const totalA = BigInt(a.inputTokens) + BigInt(a.outputTokens);
    const totalB = BigInt(b.inputTokens) + BigInt(b.outputTokens);
    if (totalB !== totalA) return totalB > totalA ? 1 : -1;
    const cfgA = a.configuredModel ?? '';
    const cfgB = b.configuredModel ?? '';
    if (cfgA !== cfgB) return cfgA < cfgB ? -1 : 1;
    const resA = a.responseModel ?? '';
    const resB = b.responseModel ?? '';
    return resA < resB ? -1 : resA > resB ? 1 : 0;
  });

  return {
    totalCount: observations.length,
    withUsageCount,
    byAction,
    byPrSignal,
    byModel,
    tokens,
  };
}

function stripObservationId(record: InboxObservationRecord): InboxObservation {
  const { id: _id, ...rest } = record;
  return structuredClone(rest);
}

export function createInboxObservationStore(deps: InboxObservationStoreDeps) {
  const now = deps.now ?? Date.now;
  let nextSeq = 0;
  const initial = readPrivateFile(deps.file, snapshotSchema);
  const observations = initial?.observations ?? [];
  if (new Set(observations.map((row) => row.id)).size !== observations.length) {
    throw new InboxObservationError(503, 'Duplicate observation in store');
  }
  // The inbox directory itself may be read-only while the user changes settings.
  const key = createHash('sha256')
    .update(canonicalSnapshotPath(deps.file))
    .digest('hex');
  const cleanupDir = join(
    Storage.getGlobalQwenDir(),
    'inbox-observation-cleanup',
  );
  const cleanupFile = join(cleanupDir, `${key}.json`);
  assertSafePrivateDirIfExists(cleanupDir);
  const pending = new Set(readPrivateFile(cleanupFile, cleanupIdsSchema));
  let savedRemovalCount = pending.size;
  let rows: StoredRow[] = observations
    .filter((row) => !pending.has(row.id))
    .map((observation) => ({ seq: nextSeq++, observation }));

  function readScopeOrThrow(): InboxObservationScope {
    try {
      return deps.readScope();
    } catch (error) {
      if (error instanceof InboxObservationError) throw error;
      throw new InboxObservationError(
        503,
        'Inbox observation scope unavailable',
      );
    }
  }

  function applyScope(
    candidate: StoredRow[],
    scope: InboxObservationScope,
    nowMs: number,
  ): StoredRow[] {
    if (!scope.active) return [];
    const cutoff = nowMs - scope.learning.retentionDays * DAY_MS;
    const withinScope = candidate.filter(
      (row) =>
        scope.allowedWorkspaceIds.has(row.observation.workspaceId) &&
        row.observation.recordedAt >= cutoff,
    );
    if (withinScope.length <= scope.learning.maxEpisodes) {
      return withinScope;
    }
    const dropCount = withinScope.length - scope.learning.maxEpisodes;
    const dropIds = new Set(
      [...withinScope]
        .sort(compareEvictionOrder)
        .slice(0, dropCount)
        .map((row) => row.observation.id),
    );
    return withinScope.filter((row) => !dropIds.has(row.observation.id));
  }

  function persist(nextRows: StoredRow[]): StoredRow[] {
    if (nextRows.length === 0) {
      removeSnapshotFile(deps.file);
      return [];
    }
    const capped = applyFileSizeCap(nextRows);
    const payload = JSON.stringify({
      version: 1,
      observations: capped.map((row) => row.observation),
    });
    writePrivateFile(deps.file, payload);
    return capped;
  }

  function finishCleanup(): void {
    if (!pending.size) return;
    assertSafePrivateDirIfExists(cleanupDir);
    removeSnapshotFile(cleanupFile);
    pending.clear();
    savedRemovalCount = 0;
  }

  function reconcileWithScope(
    scope: InboxObservationScope,
    nowMs: number,
  ): void {
    const previous = rows;
    rows = applyScope(rows, scope, nowMs);
    if (previous.length === rows.length && !pending.size) return;
    try {
      rows = persist(rows);
    } catch (error) {
      const kept = new Set(rows);
      for (const row of previous) {
        if (!kept.has(row)) pending.add(row.observation.id);
      }
      if (pending.size !== savedRemovalCount) {
        assertSafePrivateDirIfExists(cleanupDir);
        writePrivateFile(cleanupFile, JSON.stringify([...pending]));
        savedRemovalCount = pending.size;
      }
      throw error;
    }
    finishCleanup();
  }

  if (observations.length) {
    reconcileWithScope(readScopeOrThrow(), now());
  } else {
    if (initial) removeSnapshotFile(deps.file);
    finishCleanup();
  }

  return {
    record(input: InboxObservationInput): void {
      const scope = readScopeOrThrow();
      const nowMs = now();
      reconcileWithScope(scope, nowMs);
      if (scope.active && scope.allowedWorkspaceIds.has(input.workspaceId)) {
        const sanitizedUsage = sanitizeInboxDecisionUsage(input.usage);
        const parsedUsage = sanitizedUsage
          ? storedUsageSchema.safeParse(sanitizedUsage).data
          : undefined;
        const parsed = inboxObservationRecordSchema.safeParse({
          id: randomUUID(),
          workspaceId: input.workspaceId,
          caseId: input.caseId,
          caseRevision: input.caseRevision,
          action: input.action,
          ...(input.playbookId !== undefined
            ? { playbookId: input.playbookId }
            : {}),
          prSignals: parsePrSignals(input.prSignals),
          ...(parsedUsage ? { usage: parsedUsage } : {}),
          recordedAt: nowMs,
        });
        if (parsed.success) {
          const candidate = applyScope(
            [...rows, { seq: nextSeq, observation: parsed.data }],
            scope,
            nowMs,
          );
          rows = persist(candidate);
          nextSeq++;
        }
      }
    },

    reconcile(): void {
      if (!rows.length && !pending.size) return;
      reconcileWithScope(readScopeOrThrow(), now());
    },

    listForWorkspace(workspaceId: string): InboxObservation[] {
      if (rows.length || pending.size) {
        reconcileWithScope(readScopeOrThrow(), now());
      }
      return rows
        .filter((row) => row.observation.workspaceId === workspaceId)
        .map((row) => stripObservationId(row.observation));
    },

    query(options: InboxObservationQueryOptions = {}): InboxObservationPage {
      const {
        workspaceId,
        cursor,
        limit = DEFAULT_INBOX_OBSERVATION_PAGE_LIMIT,
      } = options;
      if (
        workspaceId !== undefined &&
        !opaqueId.safeParse(workspaceId).success
      ) {
        throw new InboxObservationError(400, 'Invalid workspaceId');
      }
      if (
        !Number.isInteger(limit) ||
        limit < 1 ||
        limit > MAX_INBOX_OBSERVATION_PAGE_LIMIT
      ) {
        throw new InboxObservationError(400, 'Invalid limit');
      }
      const decodedCursor =
        cursor !== undefined ? decodeCursor(cursor) : undefined;

      const scope = readScopeOrThrow();
      reconcileWithScope(scope, now());
      if (
        workspaceId !== undefined &&
        !scope.allowedWorkspaceIds.has(workspaceId)
      ) {
        throw new InboxObservationError(403, 'Workspace not authorized');
      }

      const matching = rows
        .map((row) => row.observation)
        .filter(
          (obs) => workspaceId === undefined || obs.workspaceId === workspaceId,
        );
      const summary = summarizeObservations(matching);
      const ordered = [...matching].sort((a, b) =>
        b.recordedAt !== a.recordedAt
          ? b.recordedAt - a.recordedAt
          : a.id < b.id
            ? 1
            : a.id > b.id
              ? -1
              : 0,
      );
      const afterCursor = decodedCursor
        ? ordered.filter(
            (obs) =>
              obs.recordedAt < decodedCursor.recordedAt ||
              (obs.recordedAt === decodedCursor.recordedAt &&
                obs.id < decodedCursor.id),
          )
        : ordered;
      const page = afterCursor.slice(0, limit);
      const hasMore = afterCursor.length > page.length;
      return {
        items: page.map((obs) => structuredClone(obs)),
        snapshotId: createHash('sha256')
          .update(ordered.map((obs) => obs.id).join(''))
          .digest('hex'),
        ...(hasMore && page.length > 0
          ? { nextCursor: encodeCursor(page.at(-1)!) }
          : {}),
        summary,
      };
    },

    clear(workspaceId?: string): void {
      if (
        workspaceId !== undefined &&
        !opaqueId.safeParse(workspaceId).success
      ) {
        throw new InboxObservationError(400, 'Invalid workspaceId');
      }
      if (workspaceId === undefined) {
        rows = persist([]);
        finishCleanup();
        return;
      }
      reconcileWithScope(readScopeOrThrow(), now());
      const kept = rows.filter(
        (row) => row.observation.workspaceId !== workspaceId,
      );
      if (kept.length !== rows.length) rows = persist(kept);
    },

    size(): number {
      return rows.length;
    },
  };
}

export type InboxObservationStore = ReturnType<
  typeof createInboxObservationStore
>;
