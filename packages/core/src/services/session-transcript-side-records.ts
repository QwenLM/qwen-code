/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import type { ChatRecord } from './chatRecordingService.js';
import {
  restoreGeneratedUiStates,
  type GeneratedUiStateRestore,
} from './generated-ui-state.js';
import {
  restoreSessionSources,
  type SessionSourcesRestoreState,
} from './session-sources.js';
import { openRegularTranscriptFile } from './session-transcript-prefix-hash.js';
import type {
  PersistedPhysicalRecordHint,
  PersistedRecordSegment,
  PersistedTranscriptFileIdentity,
} from './session-transcript-index-cache.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import type { HistoryGap } from '../utils/conversation-chain.js';
import * as jsonl from '../utils/jsonl-utils.js';
import {
  aggregateTranscriptRecordFragments,
  isGeneratedUiStateRecord,
  isTranscriptConversationRecord,
  selectActiveGeneratedUiStateRecordUuids,
  validateTranscriptRecord,
} from '../utils/transcript-records.js';

const debugLogger = createDebugLogger('SESSION_TRANSCRIPT');

const SIDE_RECORD_UNAVAILABLE_CACHE_MAX_ENTRIES = 64;
const SIDE_RECORD_UNAVAILABLE_CACHE_TTL_MS = 5 * 60 * 1000;
const EMPTY_STRING_SET: ReadonlySet<string> = new Set();

export interface CachedPhysicalLine {
  offset: number;
  length: number;
  records: ChatRecord[];
}

export interface SideRecordFirstOwner {
  readonly sessionId: string;
  readonly cwd: string;
}

export interface SideRecordIndexEntry {
  readonly parentUuid: string | null;
  readonly segments: readonly PersistedRecordSegment[];
}

export interface SideRecordIndexView {
  readonly filePath: string;
  readonly firstRecordUuid: string;
  readonly byUuid: ReadonlyMap<string, SideRecordIndexEntry>;
  readonly physicalRecords: readonly PersistedPhysicalRecordHint[];
  readonly runtimeUuids: readonly string[];
  readonly gaps: readonly HistoryGap[];
  readonly sourceReadComplete: boolean;
}

export interface SideRecordReaderDeps {
  readonly sessionId: string;
  readonly filePath: string;
  readonly runtimeBaseDir?: string;
  readonly allowPersistedIndexCache: boolean;
  readonly validateFirstRecord?: (
    record: SideRecordFirstOwner,
  ) => boolean | Promise<boolean>;
  readonly getCachedIndex: (params: {
    filePath: string;
    fileIdentity: PersistedTranscriptFileIdentity;
    snapshotSize: number;
    lastUpdated: string;
    runtimeBaseDir?: string;
    allowPersistedIndexCache?: boolean;
  }) => Promise<SideRecordIndexView>;
  readonly forEachLineInSnapshot: (
    filePath: string,
    snapshotSize: number,
    sessionId: string,
    onLine: (
      line: Buffer,
      offset: number,
      length: number,
    ) => boolean | void | Promise<boolean | void>,
  ) => Promise<void>;
  readonly hasSnapshotSignature: (
    filePath: string,
    fileIdentity: PersistedTranscriptFileIdentity,
    snapshotSize: number,
    lastUpdated: string,
    allowAppend?: boolean,
  ) => Promise<boolean>;
  readonly onSelectedLineRead?: (
    offset: number,
    length: number,
  ) => void | Promise<void>;
  readonly createSnapshotUnavailableError: (sessionId: string) => Error;
  readonly isEmptyTranscriptError: (error: unknown) => boolean;
  readonly isSnapshotUnavailableError: (error: unknown) => boolean;
  readonly isTooLargeError: (
    error: unknown,
  ) => { readonly retryable: boolean } | undefined;
  readonly isPageTooLargeError: (error: unknown) => boolean;
}

interface UnavailableCacheEntry {
  readonly expiresAt: number;
  readonly checkOwner: boolean;
  readonly firstRecordOwner?: SideRecordFirstOwner;
}

type SideRecordCacheKind = 'sources' | 'generatedUi';

const unavailableCaches: Record<
  SideRecordCacheKind,
  Map<string, UnavailableCacheEntry>
> = {
  sources: new Map(),
  generatedUi: new Map(),
};

const unavailableCacheHits: Record<SideRecordCacheKind, number> = {
  sources: 0,
  generatedUi: 0,
};

export function clearSideRecordUnavailableCache(): void {
  unavailableCaches.sources.clear();
  unavailableCaches.generatedUi.clear();
  unavailableCacheHits.sources = 0;
  unavailableCacheHits.generatedUi = 0;
}

export function getSideRecordUnavailableCacheStatsForTest(): {
  readonly sourcesSize: number;
  readonly generatedUiSize: number;
  readonly sourcesHits: number;
  readonly generatedUiHits: number;
} {
  return {
    sourcesSize: unavailableCaches.sources.size,
    generatedUiSize: unavailableCaches.generatedUi.size,
    sourcesHits: unavailableCacheHits.sources,
    generatedUiHits: unavailableCacheHits.generatedUi,
  };
}

export function makeTranscriptSnapshotCacheKey(
  filePath: string,
  fileIdentity: PersistedTranscriptFileIdentity,
  snapshotSize: number,
  lastUpdated: string,
): string {
  // `lastUpdated` (file mtime) is part of the key so an in-place rewrite that
  // preserves the inode AND byte length (e.g. `rsync --inplace`, a redaction
  // pass) still invalidates the cached index instead of serving a stale one
  // whose byte offsets now point at different records.
  return `${filePath}:${fileIdentity.dev}:${fileIdentity.ino}:${snapshotSize}:${lastUpdated}`;
}

function getUnavailableCacheEntry(
  kind: SideRecordCacheKind,
  key: string,
  needsOwner: boolean,
): UnavailableCacheEntry | undefined {
  const cache = unavailableCaches[kind];
  const entry = cache.get(key);
  if (!entry) return undefined;
  if (entry.expiresAt <= Date.now()) {
    cache.delete(key);
    return undefined;
  }
  if (entry.checkOwner && needsOwner && !entry.firstRecordOwner) {
    return undefined;
  }
  cache.delete(key);
  cache.set(key, entry);
  unavailableCacheHits[kind] += 1;
  return entry;
}

function setUnavailableCacheEntry(
  kind: SideRecordCacheKind,
  key: string,
  checkOwner: boolean,
  firstRecordOwner?: SideRecordFirstOwner,
): void {
  const cache = unavailableCaches[kind];
  const now = Date.now();
  for (const [k, existing] of cache) {
    if (existing.expiresAt <= now) cache.delete(k);
  }
  cache.delete(key);
  while (cache.size >= SIDE_RECORD_UNAVAILABLE_CACHE_MAX_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
  cache.set(key, {
    expiresAt: now + SIDE_RECORD_UNAVAILABLE_CACHE_TTL_MS,
    checkOwner,
    ...(firstRecordOwner ? { firstRecordOwner } : {}),
  });
}

function isFileNotFoundError(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';
}

export async function readSegmentRecords(
  handle: fsp.FileHandle,
  filePath: string,
  segment: PersistedRecordSegment,
  uuid: string,
  lineCache: { value?: CachedPhysicalLine },
  createSnapshotUnavailableError: (sessionId: string) => Error,
  onSelectedLineRead?: (offset: number, length: number) => void | Promise<void>,
): Promise<ChatRecord[]> {
  if (segment.length === 0) return [];
  let records: ChatRecord[];
  if (
    lineCache.value?.offset === segment.offset &&
    lineCache.value.length === segment.length
  ) {
    records = lineCache.value.records;
  } else {
    await onSelectedLineRead?.(segment.offset, segment.length);
    const buffer = Buffer.alloc(segment.length);
    await handle.read(buffer, 0, segment.length, segment.offset);
    const line = buffer.toString('utf8').trim();
    if (line.length === 0) return [];
    records = jsonl
      .parseLineTolerant<unknown>(line, filePath)
      .flatMap((value): ChatRecord[] => {
        const record = validateTranscriptRecord(value).record;
        return record ? [record as unknown as ChatRecord] : [];
      });
    lineCache.value = {
      offset: segment.offset,
      length: segment.length,
      records,
    };
  }
  const anomalySessionId = path.basename(filePath, '.jsonl');
  const record = records[segment.fragmentIndex];
  if (!record) {
    debugLogger.warn(
      `segment read anomaly: no fragment session=${anomalySessionId} ` +
        `uuid=${uuid} offset=${segment.offset} fragment=${segment.fragmentIndex}`,
    );
    throw createSnapshotUnavailableError(anomalySessionId);
  }
  if (record.uuid !== uuid) {
    debugLogger.warn(
      `segment read anomaly: uuid mismatch session=${anomalySessionId} ` +
        `expected=${uuid} actual=${record.uuid} offset=${segment.offset}`,
    );
    throw createSnapshotUnavailableError(anomalySessionId);
  }
  if (record.sessionId !== anomalySessionId) {
    debugLogger.warn(
      `segment read anomaly: session mismatch session=${anomalySessionId} ` +
        `recordSession=${record.sessionId} uuid=${uuid} offset=${segment.offset}`,
    );
    throw createSnapshotUnavailableError(anomalySessionId);
  }
  return [record];
}

export async function forEachAggregatedRecordFromSegments(
  filePath: string,
  items: ReadonlyArray<{
    uuid: string;
    segments: readonly PersistedRecordSegment[];
  }>,
  onRecord: (record: ChatRecord) => void | Promise<void>,
  createSnapshotUnavailableError: (sessionId: string) => Error,
  afterUnit: (bytes: number, signal?: AbortSignal) => Promise<void>,
  onSelectedLineRead?: (offset: number, length: number) => void | Promise<void>,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  const handle = await openRegularTranscriptFile(filePath, signal);
  if (!handle) {
    throw createSnapshotUnavailableError(path.basename(filePath, '.jsonl'));
  }
  const lineCache: { value?: CachedPhysicalLine } = {};
  try {
    for (const item of items) {
      signal?.throwIfAborted();
      const physicalRecords: ChatRecord[] = [];
      for (const segment of item.segments) {
        physicalRecords.push(
          ...(await readSegmentRecords(
            handle,
            filePath,
            segment,
            item.uuid,
            lineCache,
            createSnapshotUnavailableError,
            onSelectedLineRead,
          )),
        );
      }
      if (physicalRecords.length > 0) {
        await onRecord(aggregateTranscriptRecordFragments(physicalRecords));
      }
      await afterUnit(
        item.segments.reduce((total, segment) => total + segment.length, 0),
        signal,
      );
    }
  } finally {
    await handle.close().catch(() => {});
  }
}

function findPhysicalSegment(
  index: SideRecordIndexView,
  uuid: string,
  sequence: number,
): PersistedRecordSegment | undefined {
  const entry = index.byUuid.get(uuid);
  if (!entry || entry.segments.length === 0) return undefined;
  if (entry.segments.length === 1 && entry.segments[0]!.sequence === sequence) {
    return entry.segments[0]!;
  }
  return entry.segments.find((segment) => segment.sequence === sequence);
}

function hasBrokenActiveChain(index: SideRecordIndexView): boolean {
  if (index.gaps.length > 0) return true;
  if (index.runtimeUuids.length === 0) return true;
  // With gaps.length === 0, walkTranscriptUuidChain only terminates with a
  // truthy parentUuid on the root node when visited.has(parentUuid) broke a cycle.
  const rootEntry = index.byUuid.get(index.runtimeUuids[0]!);
  if (rootEntry?.parentUuid) return true;

  const activeSet = new Set(index.runtimeUuids);
  const seenParentByUuid = new Map<string, string | null>();
  for (const record of index.physicalRecords) {
    if (!isTranscriptConversationRecord(record)) continue;
    if (!activeSet.has(record.uuid)) continue;
    const prev = seenParentByUuid.get(record.uuid);
    if (prev === undefined) {
      seenParentByUuid.set(record.uuid, record.parentUuid);
    } else if (prev !== record.parentUuid) {
      return true;
    }
  }
  return false;
}

async function isSnapshotStillExact(
  deps: SideRecordReaderDeps,
  fileIdentity: PersistedTranscriptFileIdentity,
  snapshotSize: number,
  lastUpdated: string,
): Promise<boolean> {
  try {
    const lst = await fsp.lstat(deps.filePath);
    if (!lst.isFile()) return false;
    return await deps.hasSnapshotSignature(
      deps.filePath,
      fileIdentity,
      snapshotSize,
      lastUpdated,
      false,
    );
  } catch {
    return false;
  }
}

async function readFirstRecordOwnerFromHead(
  deps: SideRecordReaderDeps,
  snapshotSize: number,
): Promise<SideRecordFirstOwner | undefined> {
  let owner: SideRecordFirstOwner | undefined;
  try {
    await deps.forEachLineInSnapshot(
      deps.filePath,
      snapshotSize,
      deps.sessionId,
      (line) => {
        const text = line.toString('utf8').trim();
        if (text.length === 0) return;
        const parsed = jsonl.parseLineTolerantWithIntegrity<unknown>(
          text,
          deps.filePath,
        );
        if (!parsed.complete) return false;
        const first = parsed.records[0];
        if (!first) return false;
        const validated = validateTranscriptRecord(first).record;
        if (!validated) return false;
        const cwd = (first as Record<string, unknown>)['cwd'];
        if (typeof cwd === 'string') {
          owner = { sessionId: validated.sessionId, cwd };
        }
        return false;
      },
    );
  } catch (error) {
    if (
      !isFileNotFoundError(error) &&
      !deps.isSnapshotUnavailableError(error) &&
      !deps.isPageTooLargeError(error)
    ) {
      debugLogger.warn(
        `unexpected error reading first record owner session=${deps.sessionId} path=${deps.filePath}:`,
        error,
      );
    }
    return undefined;
  }
  return owner;
}

async function assertWorkspaceOwner(
  deps: SideRecordReaderDeps,
  owner: SideRecordFirstOwner | undefined,
  mismatchMessage: string,
): Promise<void> {
  if (
    owner &&
    deps.validateFirstRecord &&
    !(await deps.validateFirstRecord(owner))
  ) {
    throw new Error(mismatchMessage);
  }
}

async function readTargetedSegments(
  deps: SideRecordReaderDeps,
  targets: ReadonlyArray<{
    readonly uuid: string;
    readonly segment: PersistedRecordSegment;
  }>,
): Promise<ChatRecord[] | 'retry'> {
  if (targets.length === 0) return [];
  let handle: fsp.FileHandle | undefined;
  try {
    handle = await openRegularTranscriptFile(deps.filePath);
  } catch (error) {
    if (
      !isFileNotFoundError(error) &&
      !deps.isSnapshotUnavailableError(error)
    ) {
      debugLogger.warn(
        `unexpected error opening transcript for side-record read session=${deps.sessionId} path=${deps.filePath}:`,
        error,
      );
    }
    return 'retry';
  }
  if (!handle) return 'retry';
  const lineCache: { value?: CachedPhysicalLine } = {};
  const results: ChatRecord[] = [];
  try {
    for (const target of targets) {
      const records = await readSegmentRecords(
        handle,
        deps.filePath,
        target.segment,
        target.uuid,
        lineCache,
        deps.createSnapshotUnavailableError,
        deps.onSelectedLineRead,
      );
      if (records.length === 0) return 'retry';
      results.push(records[0]!);
    }
    return results;
  } catch (error) {
    if (
      !isFileNotFoundError(error) &&
      !deps.isSnapshotUnavailableError(error)
    ) {
      debugLogger.warn(
        `unexpected error reading targeted side-record segment session=${deps.sessionId} path=${deps.filePath}:`,
        error,
      );
    }
    return 'retry';
  } finally {
    await handle.close().catch(() => {});
  }
}

type IndexedReadOutcome =
  | { readonly status: 'retry' }
  | { readonly status: 'unavailable' }
  | {
      readonly status: 'ok';
      readonly firstRecordOwner?: SideRecordFirstOwner;
      readonly records: readonly ChatRecord[];
    };

async function readIndexedSideRecords(
  deps: SideRecordReaderDeps,
  index: SideRecordIndexView,
  extraTargets: ReadonlyArray<{
    readonly uuid: string;
    readonly segment: PersistedRecordSegment;
  }>,
  isExact: () => Promise<boolean>,
  workspaceMismatchMessage: string,
): Promise<IndexedReadOutcome> {
  const targets: Array<{ uuid: string; segment: PersistedRecordSegment }> = [];
  let firstTargetIdx = -1;
  const extraIndices: number[] = [];

  if (deps.validateFirstRecord) {
    const firstSeg =
      findPhysicalSegment(index, index.firstRecordUuid, 0) ??
      index.byUuid.get(index.firstRecordUuid)?.segments[0];
    if (!firstSeg) return { status: 'unavailable' };
    firstTargetIdx = targets.length;
    targets.push({ uuid: index.firstRecordUuid, segment: firstSeg });
  }

  for (const target of extraTargets) {
    if (
      firstTargetIdx >= 0 &&
      targets[firstTargetIdx]!.uuid === target.uuid &&
      targets[firstTargetIdx]!.segment === target.segment
    ) {
      extraIndices.push(firstTargetIdx);
    } else {
      extraIndices.push(targets.length);
      targets.push({ uuid: target.uuid, segment: target.segment });
    }
  }

  const readRecords = await readTargetedSegments(deps, targets);
  if (readRecords === 'retry') {
    return (await isExact()) ? { status: 'unavailable' } : { status: 'retry' };
  }
  if (!(await isExact())) return { status: 'retry' };

  const firstRecord =
    firstTargetIdx >= 0 ? readRecords[firstTargetIdx] : undefined;
  if (
    deps.validateFirstRecord &&
    (!firstRecord || typeof firstRecord.cwd !== 'string')
  ) {
    return { status: 'unavailable' };
  }
  const firstRecordOwner: SideRecordFirstOwner | undefined =
    firstRecord && typeof firstRecord.cwd === 'string'
      ? { sessionId: firstRecord.sessionId, cwd: firstRecord.cwd }
      : undefined;
  await assertWorkspaceOwner(deps, firstRecordOwner, workspaceMismatchMessage);

  return {
    status: 'ok',
    firstRecordOwner,
    records: extraIndices.map((idx) => readRecords[idx]!),
  };
}

type SnapshotStepResult<T> =
  | { readonly kind: 'done'; readonly value: T }
  | { readonly kind: 'retry' };

interface SideRecordSnapshotCallbacks<T> {
  readonly kind: SideRecordCacheKind;
  readonly workspaceMismatchMessage: string;
  readonly emptyResult: () => T;
  readonly unavailableResult: () => T;
  readonly readMetadataOnly: (ctx: {
    readonly snapshotSize: number;
    readonly cacheKey: string;
    readonly isExact: () => Promise<boolean>;
  }) => Promise<SnapshotStepResult<T>>;
  readonly readFromIndex: (ctx: {
    readonly index: SideRecordIndexView;
    readonly cacheKey: string;
    readonly isExact: () => Promise<boolean>;
  }) => Promise<SnapshotStepResult<T>>;
}

async function readSideRecordSnapshot<T>(
  deps: SideRecordReaderDeps,
  callbacks: SideRecordSnapshotCallbacks<T>,
): Promise<T> {
  for (let attempt = 0; attempt < 2; attempt++) {
    let stats: fs.Stats;
    try {
      stats = await fsp.lstat(deps.filePath);
    } catch (error) {
      if (isFileNotFoundError(error)) return callbacks.emptyResult();
      return callbacks.unavailableResult();
    }
    if (!stats.isFile()) return callbacks.unavailableResult();
    if (stats.size === 0) return callbacks.emptyResult();

    const fileIdentity: PersistedTranscriptFileIdentity = {
      dev: stats.dev,
      ino: stats.ino,
    };
    const lastUpdated = new Date(stats.mtimeMs).toISOString();
    const cacheKey = makeTranscriptSnapshotCacheKey(
      deps.filePath,
      fileIdentity,
      stats.size,
      lastUpdated,
    );
    const isExact = () =>
      isSnapshotStillExact(deps, fileIdentity, stats.size, lastUpdated);

    const cached = getUnavailableCacheEntry(
      callbacks.kind,
      cacheKey,
      deps.validateFirstRecord !== undefined,
    );
    if (cached) {
      if (cached.checkOwner) {
        await assertWorkspaceOwner(
          deps,
          cached.firstRecordOwner,
          callbacks.workspaceMismatchMessage,
        );
      }
      return callbacks.unavailableResult();
    }

    let index: SideRecordIndexView | undefined;
    let emptyTranscript = false;
    try {
      index = await deps.getCachedIndex({
        filePath: deps.filePath,
        fileIdentity,
        snapshotSize: stats.size,
        lastUpdated,
        runtimeBaseDir: deps.runtimeBaseDir,
        allowPersistedIndexCache: deps.allowPersistedIndexCache,
      });
    } catch (error) {
      if (deps.isEmptyTranscriptError(error)) {
        emptyTranscript = true;
      } else {
        const tooLarge = deps.isTooLargeError(error);
        if (tooLarge || deps.isPageTooLargeError(error)) {
          if (!tooLarge?.retryable && (await isExact())) {
            setUnavailableCacheEntry(callbacks.kind, cacheKey, false);
          }
          return callbacks.unavailableResult();
        }
        if (deps.isSnapshotUnavailableError(error)) {
          if (!(await isExact())) {
            if (attempt === 0) continue;
            return callbacks.unavailableResult();
          }
          const headOwner = await readFirstRecordOwnerFromHead(
            deps,
            stats.size,
          );
          await assertWorkspaceOwner(
            deps,
            headOwner,
            callbacks.workspaceMismatchMessage,
          );
          setUnavailableCacheEntry(
            callbacks.kind,
            cacheKey,
            headOwner !== undefined,
            headOwner,
          );
          return callbacks.unavailableResult();
        }
        debugLogger.warn(
          `unexpected error indexing transcript for side-record read session=${deps.sessionId} path=${deps.filePath}:`,
          error,
        );
        return callbacks.unavailableResult();
      }
    }

    if (emptyTranscript || !index) {
      const outcome = await callbacks.readMetadataOnly({
        snapshotSize: stats.size,
        cacheKey,
        isExact,
      });
      if (outcome.kind === 'retry' && attempt === 0) continue;
      return outcome.kind === 'done'
        ? outcome.value
        : callbacks.unavailableResult();
    }

    if (!index.sourceReadComplete) {
      if (await isExact()) {
        setUnavailableCacheEntry(callbacks.kind, cacheKey, false);
      }
      return callbacks.unavailableResult();
    }

    const outcome = await callbacks.readFromIndex({
      index,
      cacheKey,
      isExact,
    });
    if (outcome.kind === 'retry' && attempt === 0) continue;
    return outcome.kind === 'done'
      ? outcome.value
      : callbacks.unavailableResult();
  }

  return callbacks.unavailableResult();
}

async function streamMetadataOnlyLines(
  deps: SideRecordReaderDeps,
  kind: SideRecordCacheKind,
  snapshotSize: number,
  cacheKey: string,
  isExact: () => Promise<boolean>,
  onValidatedRecord: (
    validated: NonNullable<
      ReturnType<typeof validateTranscriptRecord>['record']
    >,
    raw: ChatRecord,
  ) => void,
): Promise<
  | { readonly status: 'retry' }
  | { readonly status: 'unavailable' }
  | {
      readonly status: 'ok';
      readonly hasRecords: boolean;
      readonly firstRecordOwner?: SideRecordFirstOwner;
      readonly sessionIdMismatch: boolean;
    }
> {
  let complete = true;
  let hasRecords = false;
  let firstRecordOwner: SideRecordFirstOwner | undefined;
  let sessionIdMismatch = false;
  try {
    await deps.forEachLineInSnapshot(
      deps.filePath,
      snapshotSize,
      deps.sessionId,
      (line) => {
        const text = line.toString('utf8').trim();
        if (text.length === 0) return;
        const parsed = jsonl.parseLineTolerantWithIntegrity<unknown>(
          text,
          deps.filePath,
        );
        if (!parsed.complete) {
          complete = false;
          return false;
        }
        for (const value of parsed.records) {
          const validated = validateTranscriptRecord(value).record;
          if (!validated) {
            complete = false;
            return false;
          }
          const record = value as ChatRecord;
          if (!hasRecords) {
            hasRecords = true;
            if (typeof record.cwd === 'string') {
              firstRecordOwner = {
                sessionId: validated.sessionId,
                cwd: record.cwd,
              };
            }
          }
          if (validated.sessionId !== deps.sessionId) {
            sessionIdMismatch = true;
          }
          onValidatedRecord(validated, record);
        }
        return true;
      },
    );
  } catch (error) {
    if (deps.isSnapshotUnavailableError(error)) {
      if (!(await isExact())) return { status: 'retry' };
      return { status: 'unavailable' };
    }
    if (deps.isPageTooLargeError(error)) {
      if (await isExact()) {
        setUnavailableCacheEntry(kind, cacheKey, false);
      }
      return { status: 'unavailable' };
    }
    if (!isFileNotFoundError(error)) {
      debugLogger.warn(
        `unexpected error streaming metadata-only transcript session=${deps.sessionId} path=${deps.filePath}:`,
        error,
      );
    }
    return { status: 'unavailable' };
  }

  if (!(await isExact())) return { status: 'retry' };
  if (!complete) {
    setUnavailableCacheEntry(kind, cacheKey, false);
    return { status: 'unavailable' };
  }
  return { status: 'ok', hasRecords, firstRecordOwner, sessionIdMismatch };
}

const SOURCES_WORKSPACE_MISMATCH = 'Source session workspace does not match';
const GENERATED_UI_WORKSPACE_MISMATCH = 'Session workspace does not match';

export function readSessionSourcesFromTranscript(
  deps: SideRecordReaderDeps,
): Promise<SessionSourcesRestoreState> {
  return readSideRecordSnapshot<SessionSourcesRestoreState>(deps, {
    kind: 'sources',
    workspaceMismatchMessage: SOURCES_WORKSPACE_MISMATCH,
    emptyResult: () => ({}),
    unavailableResult: () => ({ sourcesUnavailable: true }),
    readMetadataOnly: async ({ snapshotSize, cacheKey, isExact }) => {
      let latestSourcesRecord: ChatRecord | undefined;
      const streamed = await streamMetadataOnlyLines(
        deps,
        'sources',
        snapshotSize,
        cacheKey,
        isExact,
        (validated, record) => {
          if (
            validated.type === 'system' &&
            validated.subtype === 'session_sources_snapshot'
          ) {
            latestSourcesRecord = record;
          }
        },
      );
      if (streamed.status === 'retry') return { kind: 'retry' };
      if (streamed.status === 'unavailable') {
        return { kind: 'done', value: { sourcesUnavailable: true } };
      }
      if (
        streamed.hasRecords &&
        deps.validateFirstRecord &&
        !streamed.firstRecordOwner
      ) {
        return { kind: 'done', value: { sourcesUnavailable: true } };
      }
      await assertWorkspaceOwner(
        deps,
        streamed.firstRecordOwner,
        SOURCES_WORKSPACE_MISMATCH,
      );
      if (streamed.sessionIdMismatch) {
        setUnavailableCacheEntry(
          'sources',
          cacheKey,
          true,
          streamed.firstRecordOwner,
        );
        return { kind: 'done', value: { sourcesUnavailable: true } };
      }
      if (!latestSourcesRecord) return { kind: 'done', value: {} };
      const restored = restoreSessionSources(
        [latestSourcesRecord],
        deps.sessionId,
      );
      if (restored.sourcesUnavailable) {
        setUnavailableCacheEntry(
          'sources',
          cacheKey,
          true,
          streamed.firstRecordOwner,
        );
      }
      return { kind: 'done', value: restored };
    },
    readFromIndex: async ({ index, cacheKey, isExact }) => {
      const extraTargets: Array<{
        uuid: string;
        segment: PersistedRecordSegment;
      }> = [];
      for (let i = index.physicalRecords.length - 1; i >= 0; i--) {
        const rec = index.physicalRecords[i]!;
        if (
          rec.type === 'system' &&
          rec.subtype === 'session_sources_snapshot'
        ) {
          const sourcesSeg = findPhysicalSegment(index, rec.uuid, i);
          if (!sourcesSeg) {
            return { kind: 'done', value: { sourcesUnavailable: true } };
          }
          extraTargets.push({ uuid: rec.uuid, segment: sourcesSeg });
          break;
        }
      }

      const loaded = await readIndexedSideRecords(
        deps,
        index,
        extraTargets,
        isExact,
        SOURCES_WORKSPACE_MISMATCH,
      );
      if (loaded.status === 'retry') return { kind: 'retry' };
      if (loaded.status === 'unavailable') {
        return { kind: 'done', value: { sourcesUnavailable: true } };
      }
      if (loaded.records.length === 0) return { kind: 'done', value: {} };
      const restored = restoreSessionSources(
        [loaded.records[0]!],
        deps.sessionId,
      );
      if (restored.sourcesUnavailable) {
        setUnavailableCacheEntry(
          'sources',
          cacheKey,
          true,
          loaded.firstRecordOwner,
        );
      }
      return { kind: 'done', value: restored };
    },
  });
}

export function readGeneratedUiStatesFromTranscript(
  deps: SideRecordReaderDeps,
): Promise<GeneratedUiStateRestore> {
  return readSideRecordSnapshot<GeneratedUiStateRestore>(deps, {
    kind: 'generatedUi',
    workspaceMismatchMessage: GENERATED_UI_WORKSPACE_MISMATCH,
    emptyResult: () => ({ states: new Map(), maxRevision: 0 }),
    unavailableResult: () => ({ unavailable: true }),
    readMetadataOnly: async ({ snapshotSize, cacheKey, isExact }) => {
      let maxRevision = 0;
      const streamed = await streamMetadataOnlyLines(
        deps,
        'generatedUi',
        snapshotSize,
        cacheKey,
        isExact,
        (validated, record) => {
          if (isGeneratedUiStateRecord(validated)) {
            const res = restoreGeneratedUiStates(
              [record],
              [],
              EMPTY_STRING_SET,
            );
            maxRevision = Math.max(maxRevision, res.maxRevision);
          }
        },
      );
      if (streamed.status === 'retry') return { kind: 'retry' };
      if (streamed.status === 'unavailable') {
        return { kind: 'done', value: { unavailable: true } };
      }
      if (
        streamed.hasRecords &&
        deps.validateFirstRecord &&
        !streamed.firstRecordOwner
      ) {
        return { kind: 'done', value: { unavailable: true } };
      }
      await assertWorkspaceOwner(
        deps,
        streamed.firstRecordOwner,
        GENERATED_UI_WORKSPACE_MISMATCH,
      );
      if (streamed.sessionIdMismatch) {
        setUnavailableCacheEntry(
          'generatedUi',
          cacheKey,
          true,
          streamed.firstRecordOwner,
        );
        return { kind: 'done', value: { unavailable: true } };
      }
      return { kind: 'done', value: { states: new Map(), maxRevision } };
    },
    readFromIndex: async ({ index, cacheKey, isExact }) => {
      const brokenChain = hasBrokenActiveChain(index);
      const extraTargets: Array<{
        uuid: string;
        segment: PersistedRecordSegment;
      }> = [];
      if (!brokenChain) {
        for (let seq = 0; seq < index.physicalRecords.length; seq++) {
          const rec = index.physicalRecords[seq]!;
          if (!isGeneratedUiStateRecord(rec)) continue;
          const seg = findPhysicalSegment(index, rec.uuid, seq);
          if (!seg) return { kind: 'done', value: { unavailable: true } };
          extraTargets.push({ uuid: rec.uuid, segment: seg });
        }
      }

      const loaded = await readIndexedSideRecords(
        deps,
        index,
        extraTargets,
        isExact,
        GENERATED_UI_WORKSPACE_MISMATCH,
      );
      if (loaded.status === 'retry') return { kind: 'retry' };
      if (loaded.status === 'unavailable') {
        return { kind: 'done', value: { unavailable: true } };
      }
      if (brokenChain) {
        setUnavailableCacheEntry(
          'generatedUi',
          cacheKey,
          true,
          loaded.firstRecordOwner,
        );
        return { kind: 'done', value: { unavailable: true } };
      }
      if (loaded.records.length === 0) {
        return { kind: 'done', value: { states: new Map(), maxRevision: 0 } };
      }

      const selectedUuids = new Set(
        selectActiveGeneratedUiStateRecordUuids(
          index.physicalRecords,
          index.runtimeUuids,
        ),
      );
      return {
        kind: 'done',
        value: restoreGeneratedUiStates(
          loaded.records,
          index.runtimeUuids,
          selectedUuids,
        ),
      };
    },
  });
}
