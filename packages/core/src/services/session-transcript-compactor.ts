/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import type * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { createDebugLogger } from '../utils/debugLogger.js';
import { openNoFollow } from '../utils/no-follow-open.js';
import type { AttributionSnapshot } from './commitAttribution.js';
import {
  acquireSessionArchiveWriteLock,
  assertSessionArchiveGeneration,
  readSessionArchiveGeneration,
} from './session-archive-write-fence.js';
import {
  sessionAttributionSidecarPath,
  writeSessionAttributionSidecarAsync,
} from './session-attribution-sidecar.js';
import {
  readSessionTelemetrySidecarRecords,
  sessionTelemetrySidecarPath,
  writeSessionTelemetrySidecarRecords,
} from './session-telemetry-sidecar.js';
import {
  SESSION_TRANSCRIPT_MAX_INDEX_BYTES,
  SessionTranscriptTooLargeError,
} from './session-transcript-limits.js';
import {
  SessionWriterLease,
  type SessionWriterProcessKind,
} from './session-writer-lease.js';

const debugLogger = createDebugLogger('SESSION_TRANSCRIPT_COMPACTOR');

/**
 * The tail window the Legacy picker (`sessionService`) and the Rust catalog
 * scanner read for `custom_title` / `session_source`. A re-anchor duplicate is
 * only reclaimable while its newest anchor stays fully inside this window.
 */
const METADATA_TAIL_WINDOW_BYTES = 64 * 1024;
const READ_CHUNK_BYTES = 64 * 1024;
/** Temp files older than this belong to a crashed process and are reaped. */
const COMPACT_TEMP_STALE_MS = 10 * 60 * 1000;
const COMPACT_TEMP_PATTERN =
  /^\.compact-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tmp$/i;
let maxIndexBytesForTest: number | undefined;
export function getSessionTranscriptMaxIndexBytes(): number {
  return maxIndexBytesForTest ?? SESSION_TRANSCRIPT_MAX_INDEX_BYTES;
}
/** Fail closed rather than buffer an unbounded single line in the daemon. */
const MAX_COMPACT_LINE_BYTES = 64 * 1024 * 1024;
const UUID_TOKEN_PATTERN =
  /[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/g;
const REANCHOR_SUBTYPES = ['custom_title', 'session_source'] as const;

export interface SessionTranscriptCompactionInspection {
  fileBytes: number;
  overIndexCap: boolean;
  attributionSnapshotCount: number;
  attributionSnapshotBytes: number;
  redundantReanchorCount: number;
  redundantReanchorBytes: number;
  estimatedAfterBytes: number;
  canCompact: boolean;
}

export type SessionTranscriptCompactStatus =
  | 'compacted'
  | 'already_compact'
  | 'dry_run'
  | 'busy'
  | 'not_found'
  | 'unsafe';

export interface SessionTranscriptCompactResult {
  status: SessionTranscriptCompactStatus;
  beforeBytes: number;
  afterBytes: number;
  savedBytes: number;
  removedRecords: {
    attributionSnapshots: number;
    redundantReanchors: number;
  };
  rewiredParentUuids: number;
  migratedAttributionSidecar: boolean;
}

export interface CompactSessionTranscriptOptions {
  filePath: string;
  sessionId: string;
  runtimeBaseDir: string;
  dryRun?: boolean;
  backupDir?: string;
  processKind?: SessionWriterProcessKind;
  onWarning?: (message: string) => void;
}

export interface TryAutoCompactOptions {
  filePath: string;
  sessionId: string;
  runtimeBaseDir: string;
  processKind?: SessionWriterProcessKind;
  onWarning?: (message: string) => void;
}

interface RemovedNode {
  uuid: string;
  parentUuid: string | null;
  start: number;
  end: number;
  typeKey: string;
}

interface AnchorTrack {
  groups: Map<string, { bytes: number; nodes: RemovedNode[] }>;
  last: RemovedNode | undefined;
  lastKey: string | undefined;
}

interface CompactionPlan {
  fileBytes: number;
  endsWithNewline: boolean;
  removed: Map<string, RemovedNode>;
  attributionSnapshotCount: number;
  attributionSnapshotBytes: number;
  redundantReanchorCount: number;
  redundantReanchorBytes: number;
  estimatedAfterBytes: number;
  /** Source census minus the records the plan strips. */
  expectedTypeCounts: Map<string, number>;
  parseErrors: number;
  /** Dangling pointers the source already had; the rewrite may not add any. */
  danglingParentUuids: number;
  lastAttributionSnapshot: AttributionSnapshot | undefined;
  mode: number;
  dev: number;
  ino: number;
  mtimeMs: number;
}

function recordTypeKey(record: Record<string, unknown>): string {
  const type = typeof record['type'] === 'string' ? record['type'] : 'unknown';
  const subtype = record['subtype'];
  return typeof subtype === 'string' && subtype.length > 0
    ? `${type}/${subtype}`
    : type;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseRecord(text: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(text);
    return isPlainObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function anchorValueKey(subtype: string, payload: unknown): string | undefined {
  if (!isPlainObject(payload)) return undefined;
  if (subtype === 'custom_title') {
    if (typeof payload['customTitle'] !== 'string') return undefined;
    return JSON.stringify([
      payload['customTitle'],
      payload['titleSource'] ?? null,
    ]);
  }
  if (typeof payload['sourceType'] !== 'string') return undefined;
  return JSON.stringify([payload['sourceType'], payload['sourceId'] ?? null]);
}

/**
 * Byte-exact line framing. The callback receives the line without its
 * terminator plus its terminator-inclusive half-open byte range, so the ranges
 * partition the file and `end - start` is exactly what removing the line saves;
 * the return value reports whether the source ended with a newline so the
 * rewrite can reproduce it.
 */
async function forEachSourceLine(
  filePath: string,
  size: number,
  onLine: (line: Buffer, start: number, end: number) => Promise<void> | void,
): Promise<boolean> {
  const handle = await openNoFollow(filePath, { nonBlocking: true });
  try {
    const scratch = Buffer.allocUnsafe(READ_CHUNK_BYTES);
    let pending: Buffer[] = [];
    let pendingBytes = 0;
    let lineStart = 0;
    let position = 0;
    let lastByteWasNewline = false;
    const flushLine = async (end: number): Promise<void> => {
      const line =
        pending.length === 1
          ? pending[0]!
          : Buffer.concat(pending, pendingBytes);
      pending = [];
      pendingBytes = 0;
      await onLine(line, lineStart, end);
      lineStart = end;
    };
    while (position < size) {
      const { bytesRead } = await handle.read(
        scratch,
        0,
        Math.min(READ_CHUNK_BYTES, size - position),
        position,
      );
      if (bytesRead === 0) break;
      lastByteWasNewline = scratch[bytesRead - 1] === 0x0a;
      let segmentStart = 0;
      for (let i = 0; i < bytesRead; i++) {
        if (scratch[i] !== 0x0a) continue;
        const piece = Buffer.from(scratch.subarray(segmentStart, i));
        pending.push(piece);
        pendingBytes += piece.length;
        if (pendingBytes > MAX_COMPACT_LINE_BYTES) {
          throw new Error('Transcript line exceeds the compaction line budget');
        }
        await flushLine(position + i + 1);
        segmentStart = i + 1;
      }
      if (segmentStart < bytesRead) {
        const piece = Buffer.from(scratch.subarray(segmentStart, bytesRead));
        pending.push(piece);
        pendingBytes += piece.length;
        if (pendingBytes > MAX_COMPACT_LINE_BYTES) {
          throw new Error('Transcript line exceeds the compaction line budget');
        }
      }
      position += bytesRead;
    }
    if (pendingBytes > 0) await flushLine(position);
    return position > 0 && lastByteWasNewline;
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/** Stream the source once and decide what is losslessly reclaimable. */
async function planCompaction(
  filePath: string,
  stats: fs.Stats,
): Promise<CompactionPlan> {
  const removed = new Map<string, RemovedNode>();
  const typeCounts = new Map<string, number>();
  const allUuids = new Set<string>();
  const parentRefs: string[] = [];
  const anchors = new Map<string, AnchorTrack>(
    REANCHOR_SUBTYPES.map((subtype) => [
      subtype,
      { groups: new Map(), last: undefined, lastKey: undefined },
    ]),
  );
  let attributionSnapshotCount = 0;
  let attributionSnapshotBytes = 0;
  let parseErrors = 0;
  let lastAttributionSnapshot: AttributionSnapshot | undefined;

  const endsWithNewline = await forEachSourceLine(
    filePath,
    stats.size,
    (line, start, end) => {
      const text = line.toString('utf8').trim();
      if (text.length === 0) return;
      const record = parseRecord(text);
      if (!record) {
        parseErrors += 1;
        return;
      }
      const typeKey = recordTypeKey(record);
      typeCounts.set(typeKey, (typeCounts.get(typeKey) ?? 0) + 1);
      const uuid = record['uuid'];
      if (typeof uuid === 'string') allUuids.add(uuid);
      const parentUuid =
        typeof record['parentUuid'] === 'string' ? record['parentUuid'] : null;
      if (parentUuid !== null) parentRefs.push(parentUuid);
      if (record['type'] !== 'system' || typeof uuid !== 'string') return;
      const node: RemovedNode = {
        uuid,
        parentUuid,
        start,
        end,
        typeKey,
      };
      const subtype = record['subtype'];
      if (subtype === 'attribution_snapshot') {
        attributionSnapshotCount += 1;
        attributionSnapshotBytes += end - start;
        removed.set(uuid, node);
        const payload = record['systemPayload'];
        const snapshot = isPlainObject(payload)
          ? payload['snapshot']
          : undefined;
        if (
          isPlainObject(snapshot) &&
          snapshot['type'] === 'attribution-snapshot'
        ) {
          lastAttributionSnapshot = snapshot as unknown as AttributionSnapshot;
        }
        return;
      }
      if (typeof subtype !== 'string') return;
      const track = anchors.get(subtype);
      if (!track) return;
      const valueKey = anchorValueKey(subtype, record['systemPayload']);
      if (valueKey === undefined) return;
      let group = track.groups.get(valueKey);
      if (!group) {
        group = { bytes: 0, nodes: [] };
        track.groups.set(valueKey, group);
      }
      group.bytes += end - start;
      group.nodes.push(node);
      track.last = node;
      track.lastKey = valueKey;
    },
  );

  // Strip only duplicates of the newest anchor value, and only while that
  // newest anchor stays inside the readers' tail window after the rewrite.
  let redundantReanchorCount = 0;
  let redundantReanchorBytes = 0;
  const stripped = [...removed.values()];
  for (const subtype of REANCHOR_SUBTYPES) {
    const track = anchors.get(subtype)!;
    const last = track.last;
    const group =
      track.lastKey === undefined ? undefined : track.groups.get(track.lastKey);
    if (!last || !group || group.nodes.length < 2) continue;
    const duplicates = group.nodes.filter((node) => node.uuid !== last.uuid);
    const bytesRemovedAfter = (nodes: readonly RemovedNode[]): number =>
      nodes
        .filter((node) => node.start >= last.end)
        .reduce((sum, node) => sum + (node.end - node.start), 0);
    const distanceFromEof =
      stats.size -
      last.start -
      bytesRemovedAfter(stripped) -
      bytesRemovedAfter(duplicates);
    if (distanceFromEof > METADATA_TAIL_WINDOW_BYTES) continue;
    for (const node of duplicates) {
      removed.set(node.uuid, node);
      stripped.push(node);
      redundantReanchorCount += 1;
      redundantReanchorBytes += node.end - node.start;
    }
  }

  const expectedTypeCounts = new Map(typeCounts);
  for (const node of removed.values()) {
    const left = (expectedTypeCounts.get(node.typeKey) ?? 0) - 1;
    if (left > 0) expectedTypeCounts.set(node.typeKey, left);
    else expectedTypeCounts.delete(node.typeKey);
  }
  return {
    fileBytes: stats.size,
    endsWithNewline,
    removed,
    attributionSnapshotCount,
    attributionSnapshotBytes,
    redundantReanchorCount,
    redundantReanchorBytes,
    estimatedAfterBytes:
      stats.size - attributionSnapshotBytes - redundantReanchorBytes,
    expectedTypeCounts,
    parseErrors,
    danglingParentUuids: parentRefs.filter((parent) => !allUuids.has(parent))
      .length,
    lastAttributionSnapshot,
    mode: stats.mode & 0o777,
    dev: stats.dev,
    ino: stats.ino,
    mtimeMs: stats.mtimeMs,
  };
}

function foldParentUuid(
  parentUuid: string,
  removed: ReadonlyMap<string, RemovedNode>,
): string | null {
  let current: string | null = parentUuid;
  const visited = new Set<string>();
  while (current !== null && removed.has(current)) {
    if (visited.has(current)) return null;
    visited.add(current);
    current = removed.get(current)!.parentUuid;
  }
  return current;
}

/**
 * A removed node may only be referenced through `parentUuid`. Any other
 * occurrence of its uuid in a retained line means the rewrite would break a
 * reference this module does not model, so the whole compaction is refused.
 */
function findForeignReference(
  text: string,
  parentUuid: string | null,
  removed: ReadonlyMap<string, RemovedNode>,
): string | undefined {
  const tokens = text.match(UUID_TOKEN_PATTERN);
  if (!tokens) return undefined;
  const counts = new Map<string, number>();
  for (const token of tokens) {
    if (removed.has(token)) counts.set(token, (counts.get(token) ?? 0) + 1);
  }
  for (const [uuid, count] of counts) {
    if (count !== 1 || parentUuid !== uuid) return uuid;
  }
  return undefined;
}

interface WriteOutcome {
  afterBytes: number;
  rewiredParentUuids: number;
  retainedUuids: Set<string>;
  foreignReference?: string;
}

function isJsonWhitespaceByte(byte: number | undefined): boolean {
  return byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d;
}

/**
 * Replace only the ASCII parentUuid key/value bytes so a rewired line keeps
 * every other byte — including malformed UTF-8 — exactly as written.
 */
function rewriteParentUuidBytes(
  line: Buffer,
  parentUuid: string,
  replacement: string,
): Buffer | undefined {
  const key = Buffer.from('"parentUuid"');
  const value = Buffer.from(`"${parentUuid}"`, 'utf8');
  let searchFrom = 0;
  while (searchFrom < line.length) {
    const keyAt = line.indexOf(key, searchFrom);
    if (keyAt < 0) return undefined;
    let cursor = keyAt + key.length;
    while (isJsonWhitespaceByte(line[cursor])) cursor++;
    if (line[cursor] === 0x3a) {
      cursor++;
      while (isJsonWhitespaceByte(line[cursor])) cursor++;
      if (
        cursor + value.length <= line.length &&
        line.subarray(cursor, cursor + value.length).equals(value)
      ) {
        return Buffer.concat([
          line.subarray(0, keyAt),
          Buffer.from(replacement, 'utf8'),
          line.subarray(cursor + value.length),
        ]);
      }
    }
    searchFrom = keyAt + 1;
  }
  return undefined;
}

async function writeCompactedTranscript(
  filePath: string,
  tempPath: string,
  plan: CompactionPlan,
): Promise<WriteOutcome> {
  const retainedUuids = new Set<string>();
  let rewiredParentUuids = 0;
  let afterBytes = 0;
  let first = true;
  let foreignReference: string | undefined;
  const handle = await fsp.open(tempPath, 'wx', plan.mode);
  try {
    await handle.chmod(plan.mode);
    await forEachSourceLine(filePath, plan.fileBytes, async (line) => {
      if (foreignReference !== undefined) return;
      const text = line.toString('utf8');
      const trimmed = text.trim();
      const record = trimmed.length > 0 ? parseRecord(trimmed) : undefined;
      const uuid = record?.['uuid'];
      if (typeof uuid === 'string' && plan.removed.has(uuid)) return;
      let payload = line;
      if (record && typeof uuid === 'string') {
        const parentUuid =
          typeof record['parentUuid'] === 'string'
            ? record['parentUuid']
            : null;
        const foreign = findForeignReference(text, parentUuid, plan.removed);
        if (foreign !== undefined) {
          foreignReference = foreign;
          return;
        }
        retainedUuids.add(uuid);
        if (parentUuid !== null && plan.removed.has(parentUuid)) {
          const folded = foldParentUuid(parentUuid, plan.removed);
          const rewired = rewriteParentUuidBytes(
            line,
            parentUuid,
            folded === null ? '"parentUuid":null' : `"parentUuid":"${folded}"`,
          );
          if (rewired === undefined) {
            foreignReference = parentUuid;
            return;
          }
          payload = rewired;
          rewiredParentUuids += 1;
        }
      }
      if (!first) {
        await handle.write('\n');
        afterBytes += 1;
      }
      first = false;
      await handle.write(payload);
      afterBytes += payload.length;
    });
    if (foreignReference === undefined && plan.endsWithNewline) {
      await handle.write('\n');
      afterBytes += 1;
    }
    await handle.sync();
  } finally {
    await handle.close().catch(() => undefined);
  }
  return {
    afterBytes,
    rewiredParentUuids,
    retainedUuids,
    ...(foreignReference !== undefined ? { foreignReference } : {}),
  };
}

/** Second streaming pass over the written file: no new parse or chain damage. */
async function verifyCompactedTranscript(
  tempPath: string,
  size: number,
  plan: CompactionPlan,
  retainedUuids: ReadonlySet<string>,
): Promise<string | undefined> {
  const typeCounts = new Map<string, number>();
  let parseErrors = 0;
  let dangling = 0;
  await forEachSourceLine(tempPath, size, (line) => {
    const text = line.toString('utf8').trim();
    if (text.length === 0) return;
    const record = parseRecord(text);
    if (!record) {
      parseErrors += 1;
      return;
    }
    const typeKey = recordTypeKey(record);
    typeCounts.set(typeKey, (typeCounts.get(typeKey) ?? 0) + 1);
    const parentUuid = record['parentUuid'];
    if (typeof parentUuid === 'string' && !retainedUuids.has(parentUuid)) {
      dangling += 1;
    }
  });
  if (parseErrors > plan.parseErrors) {
    return `compaction introduced ${parseErrors - plan.parseErrors} new parse errors`;
  }
  if (dangling > plan.danglingParentUuids) {
    return `compaction added ${dangling - plan.danglingParentUuids} dangling parentUuid references`;
  }
  for (const [key, count] of plan.expectedTypeCounts) {
    if ((typeCounts.get(key) ?? 0) !== count) {
      return `record census mismatch for ${key}: expected ${count}, got ${typeCounts.get(key) ?? 0}`;
    }
  }
  for (const key of typeCounts.keys()) {
    if (!plan.expectedTypeCounts.has(key)) {
      return `unexpected record type after compaction: ${key}`;
    }
  }
  return undefined;
}

function emptyResult(
  status: SessionTranscriptCompactStatus,
  beforeBytes: number,
): SessionTranscriptCompactResult {
  return {
    status,
    beforeBytes,
    afterBytes: beforeBytes,
    savedBytes: 0,
    removedRecords: { attributionSnapshots: 0, redundantReanchors: 0 },
    rewiredParentUuids: 0,
    migratedAttributionSidecar: false,
  };
}

function warn(
  options: { onWarning?: (message: string) => void },
  message: string,
): void {
  debugLogger.warn(message);
  options.onWarning?.(message);
}

function tempTranscriptPath(filePath: string): string {
  return path.join(path.dirname(filePath), `.compact-${randomUUID()}.tmp`);
}

/**
 * Remove scratch transcripts a crashed compaction left behind. Fresh temps
 * belong to a running compaction, so only files older than `staleMs` are
 * reaped. Best-effort; returns how many files were removed.
 */
export async function reapStaleCompactionTemps(
  chatsDir: string,
  staleMs = COMPACT_TEMP_STALE_MS,
): Promise<number> {
  let entries: string[];
  try {
    entries = await fsp.readdir(chatsDir);
  } catch {
    return 0;
  }
  const cutoff = Date.now() - staleMs;
  let removed = 0;
  for (const entry of entries) {
    if (!COMPACT_TEMP_PATTERN.test(entry)) continue;
    const candidate = path.join(chatsDir, entry);
    try {
      const stats = await fsp.lstat(candidate);
      if (!stats.isFile() || stats.mtimeMs > cutoff) continue;
      await fsp.rm(candidate, { force: true });
      removed += 1;
    } catch {
      // Another process may have reaped it first.
    }
  }
  return removed;
}

/**
 * Lossless compaction of one historical transcript. Never touches a session
 * whose writer lease is held: the lease is the exclusive gate, and the legacy
 * archive write lock plus its generation fence additionally serialize the
 * pathname against a legacy recorder.
 */
export async function compactSessionTranscript(
  options: CompactSessionTranscriptOptions,
): Promise<SessionTranscriptCompactResult> {
  const filePath = path.resolve(options.filePath);
  let stats: fs.Stats;
  try {
    stats = await fsp.stat(filePath);
  } catch {
    return emptyResult('not_found', 0);
  }
  if (!stats.isFile()) return emptyResult('not_found', stats.size);

  let lease: SessionWriterLease;
  try {
    lease = await SessionWriterLease.acquire({
      runtimeBaseDir: options.runtimeBaseDir,
      sessionId: options.sessionId,
      transcriptPath: filePath,
      processKind: options.processKind ?? 'daemon',
      reclaimPolicy: 'local',
      takeoverPolicy: 'never',
    });
  } catch (error) {
    // A held or sealed lease means a live writer; an unverifiable lock means
    // ownership cannot be proven. Both refuse the rewrite.
    warn(
      options,
      `transcript compaction skipped for ${options.sessionId}: writer lease unavailable: ${error instanceof Error ? error.message : String(error)}`,
    );
    return emptyResult('busy', stats.size);
  }

  let archiveLock: { assertHeld(): void; release(): Promise<void> } | undefined;
  let archiveGeneration: string | undefined;
  try {
    try {
      archiveLock = await acquireSessionArchiveWriteLock(filePath);
      archiveGeneration = readSessionArchiveGeneration(filePath);
      assertSessionArchiveGeneration(filePath, archiveGeneration);
    } catch (error) {
      warn(
        options,
        `transcript compaction skipped for ${options.sessionId}: archive write fence unavailable: ${error instanceof Error ? error.message : String(error)}`,
      );
      return emptyResult('busy', stats.size);
    }
    await reapStaleCompactionTemps(path.dirname(filePath));
    const plan = await planCompaction(filePath, stats);
    if (plan.removed.size === 0) {
      return emptyResult('already_compact', stats.size);
    }
    if (options.dryRun) {
      const probePath = tempTranscriptPath(filePath);
      let probe: WriteOutcome;
      try {
        probe = await writeCompactedTranscript(filePath, probePath, plan);
      } finally {
        await fsp.rm(probePath, { force: true }).catch(() => undefined);
      }
      if (probe.foreignReference !== undefined) {
        warn(
          options,
          `transcript compaction refused for ${options.sessionId}: removed record ${probe.foreignReference} is referenced outside parentUuid`,
        );
        return emptyResult('unsafe', stats.size);
      }
      return {
        status: 'dry_run',
        beforeBytes: stats.size,
        afterBytes: probe.afterBytes,
        savedBytes: stats.size - probe.afterBytes,
        removedRecords: {
          attributionSnapshots: plan.attributionSnapshotCount,
          redundantReanchors: plan.redundantReanchorCount,
        },
        rewiredParentUuids: probe.rewiredParentUuids,
        migratedAttributionSidecar: false,
      };
    }

    const tempPath = tempTranscriptPath(filePath);
    let written: WriteOutcome;
    let migratedAttributionSidecar = false;
    let createdSidecarPath: string | undefined;
    let renamed = false;
    try {
      written = await writeCompactedTranscript(filePath, tempPath, plan);
      if (written.foreignReference !== undefined) {
        warn(
          options,
          `transcript compaction refused for ${options.sessionId}: removed record ${written.foreignReference} is referenced outside parentUuid`,
        );
        return emptyResult('unsafe', stats.size);
      }
      const failure = await verifyCompactedTranscript(
        tempPath,
        written.afterBytes,
        plan,
        written.retainedUuids,
      );
      if (failure !== undefined) {
        warn(
          options,
          `transcript compaction refused for ${options.sessionId}: ${failure}`,
        );
        return emptyResult('unsafe', stats.size);
      }
      // Migrate only after the rewrite proved safe, so a refused compaction
      // leaves no sidecar behind, and before the replace, so the newest
      // attribution snapshot survives the loss of the inline records. Only
      // that HEAD snapshot moves: a checkpoint fork (`atRecordId`) of a
      // compacted legacy transcript inherits no attribution, the same as a
      // sidecar-era session, which keeps no per-turn inline history.
      if (plan.lastAttributionSnapshot !== undefined) {
        const sidecarPath = sessionAttributionSidecarPath(
          path.dirname(filePath),
          options.sessionId,
        );
        const existing = await fsp
          .lstat(sidecarPath)
          .then((s) => s.isFile())
          .catch(() => false);
        if (!existing) {
          try {
            await writeSessionAttributionSidecarAsync(
              sidecarPath,
              plan.lastAttributionSnapshot,
              { assertCanCommit: () => archiveLock?.assertHeld() },
            );
            const sidecarStats = await fsp
              .lstat(sidecarPath)
              .catch(() => undefined);
            if (!sidecarStats?.isFile()) {
              throw new Error('attribution sidecar was not written');
            }
            migratedAttributionSidecar = true;
            createdSidecarPath = sidecarPath;
          } catch (error) {
            warn(
              options,
              `transcript compaction aborted for ${options.sessionId}: attribution sidecar migration failed: ${error instanceof Error ? error.message : String(error)}`,
            );
            return emptyResult('unsafe', stats.size);
          }
        }
      }
      const current = await fsp.stat(filePath);
      if (
        current.size !== plan.fileBytes ||
        current.mtimeMs !== plan.mtimeMs ||
        current.dev !== plan.dev ||
        current.ino !== plan.ino
      ) {
        warn(
          options,
          `transcript compaction aborted for ${options.sessionId}: the source changed during the rewrite`,
        );
        return emptyResult('unsafe', stats.size);
      }
      archiveLock.assertHeld();
      if (options.backupDir !== undefined) {
        await fsp.mkdir(options.backupDir, { recursive: true });
        await fsp.copyFile(
          filePath,
          path.join(
            options.backupDir,
            `${options.sessionId}.${Date.now()}.jsonl`,
          ),
        );
      }
      try {
        assertSessionArchiveGeneration(filePath, archiveGeneration);
      } catch (error) {
        warn(
          options,
          `transcript compaction aborted for ${options.sessionId}: archive generation changed during the rewrite: ${error instanceof Error ? error.message : String(error)}`,
        );
        return emptyResult('busy', stats.size);
      }
      // Sidecar telemetry anchors on main-transcript UUIDs. Fold any anchor
      // whose record this compaction removes onto the same retained ancestor
      // the main chain was rewired to, before replacing the transcript.
      const telemetrySidecarPath = sessionTelemetrySidecarPath(
        path.dirname(filePath),
        options.sessionId,
      );
      try {
        const rawTelemetry = await readSessionTelemetrySidecarRecords(
          telemetrySidecarPath,
          undefined,
          { throwOnReadError: true },
        );
        let changed = false;
        const updatedTelemetry = rawTelemetry.map((record) => {
          const anchor = record.parentUuid;
          if (anchor === null || !plan.removed.has(anchor)) return record;
          const folded = foldParentUuid(anchor, plan.removed);
          if (folded === anchor) return record;
          if (folded !== null && !written.retainedUuids.has(folded)) {
            return record;
          }
          changed = true;
          return { ...record, parentUuid: folded };
        });
        if (changed) {
          await writeSessionTelemetrySidecarRecords(
            telemetrySidecarPath,
            updatedTelemetry,
          );
        }
      } catch (error) {
        warn(
          options,
          `transcript compaction aborted for ${options.sessionId}: telemetry sidecar rewrite failed: ${error instanceof Error ? error.message : String(error)}`,
        );
        return emptyResult('unsafe', stats.size);
      }
      await fsp.rename(tempPath, filePath);
      renamed = true;
    } finally {
      await fsp.rm(tempPath, { force: true }).catch(() => undefined);
      if (createdSidecarPath !== undefined && !renamed) {
        await fsp
          .rm(createdSidecarPath, { force: true })
          .catch(() => undefined);
      }
    }
    const after = await fsp.stat(filePath);
    return {
      status: 'compacted',
      beforeBytes: stats.size,
      afterBytes: after.size,
      savedBytes: stats.size - after.size,
      removedRecords: {
        attributionSnapshots: plan.attributionSnapshotCount,
        redundantReanchors: plan.redundantReanchorCount,
      },
      rewiredParentUuids: written.rewiredParentUuids,
      migratedAttributionSidecar,
    };
  } catch (error) {
    warn(
      options,
      `transcript compaction failed for ${options.sessionId}: ${error instanceof Error ? error.message : String(error)}`,
    );
    return emptyResult('unsafe', stats.size);
  } finally {
    await archiveLock?.release().catch(() => undefined);
    await lease.release().catch(() => undefined);
  }
}

export async function inspectSessionTranscriptCompaction(
  filePath: string,
): Promise<SessionTranscriptCompactionInspection> {
  const resolved = path.resolve(filePath);
  const stats = await fsp.stat(resolved);
  const plan = await planCompaction(resolved, stats);
  return {
    fileBytes: stats.size,
    overIndexCap: stats.size > getSessionTranscriptMaxIndexBytes(),
    attributionSnapshotCount: plan.attributionSnapshotCount,
    attributionSnapshotBytes: plan.attributionSnapshotBytes,
    redundantReanchorCount: plan.redundantReanchorCount,
    redundantReanchorBytes: plan.redundantReanchorBytes,
    estimatedAfterBytes: plan.estimatedAfterBytes,
    canCompact: plan.removed.size > 0,
  };
}

const autoCompactInFlight = new Map<string, Promise<boolean>>();

/**
 * Read-side self-heal: one lossless compaction per canonical path at a time,
 * and only when the probe proves the result fits under the index cap. Returns
 * false fast for a busy, unreclaimable, or still-oversized transcript so the
 * caller can fall back to a window or rethrow the original 413.
 */
export async function tryAutoCompactOversizedTranscript(
  options: TryAutoCompactOptions,
): Promise<boolean> {
  const key = path.resolve(options.filePath);
  const inFlight = autoCompactInFlight.get(key);
  if (inFlight) return inFlight;
  const task = (async (): Promise<boolean> => {
    try {
      const stats = await fsp.stat(key);
      const cap = getSessionTranscriptMaxIndexBytes();
      if (!stats.isFile() || stats.size <= cap) {
        return false;
      }
      const inspection = await inspectSessionTranscriptCompaction(key);
      if (!inspection.canCompact || inspection.estimatedAfterBytes >= cap) {
        return false;
      }
      const result = await compactSessionTranscript({
        filePath: key,
        sessionId: options.sessionId,
        runtimeBaseDir: options.runtimeBaseDir,
        ...(options.processKind ? { processKind: options.processKind } : {}),
        ...(options.onWarning ? { onWarning: options.onWarning } : {}),
      });
      return result.status === 'compacted';
    } catch (error) {
      warn(
        options,
        `transcript auto-compaction failed for ${options.sessionId}: ${error instanceof Error ? error.message : String(error)}`,
      );
      return false;
    }
  })();
  autoCompactInFlight.set(key, task);
  try {
    return await task;
  } finally {
    autoCompactInFlight.delete(key);
  }
}

/**
 * The index cap guard, kept next to the heal that can satisfy it. Throws the
 * same `snapshot`-dimension 413 the reader has always raised.
 */
export function assertTranscriptSnapshotIndexable(
  sessionId: string,
  snapshotSize: number,
): void {
  const cap = getSessionTranscriptMaxIndexBytes();
  if (snapshotSize <= cap) return;
  debugLogger.warn(
    `index rejected: snapshot too large session=${sessionId} ` +
      `snapshotSize=${snapshotSize} max=${cap}`,
  );
  throw new SessionTranscriptTooLargeError(sessionId, snapshotSize, cap);
}

export interface AutoCompactSnapshotParams {
  filePath: string;
  fileIdentity: { dev: number; ino: number };
  snapshotSize: number;
  lastUpdated: string;
  runtimeBaseDir?: string;
}

async function retryAfterSnapshotHeal<T>(
  filePath: string,
  runtimeBaseDir: string | undefined,
  error: unknown,
  retry: () => Promise<T>,
  readWindow?: () => Promise<T>,
): Promise<T> {
  if (
    !(error instanceof SessionTranscriptTooLargeError) ||
    error.dimension !== 'snapshot' ||
    runtimeBaseDir === undefined
  ) {
    throw error;
  }
  const compacted = await tryAutoCompactOversizedTranscript({
    filePath,
    sessionId: path.basename(filePath, '.jsonl'),
    runtimeBaseDir,
  });
  if (!compacted) {
    if (readWindow) return readWindow();
    throw error;
  }
  return retry();
}

/**
 * Retry a snapshot read exactly once after a successful heal, with the frozen
 * snapshot identity re-taken from the replaced file so the caller's cursor and
 * cache key describe the bytes that now exist.
 */
export async function withTranscriptAutoCompact<
  P extends AutoCompactSnapshotParams,
  T,
>(
  params: P,
  read: (params: P) => Promise<T>,
  readWindow?: (params: P) => Promise<T>,
): Promise<T> {
  try {
    return await read(params);
  } catch (error) {
    return retryAfterSnapshotHeal(
      params.filePath,
      params.runtimeBaseDir,
      error,
      async () => {
        const stats = await fsp.stat(params.filePath);
        return (readWindow ?? read)({
          ...params,
          fileIdentity: { dev: stats.dev, ino: stats.ino },
          snapshotSize: stats.size,
          lastUpdated: new Date(stats.mtimeMs).toISOString(),
        });
      },
      readWindow && (() => readWindow(params)),
    );
  }
}

/** Test seam: drop the single-flight coordination map and cap override. */
export function resetSessionTranscriptAutoCompactForTest(): void {
  autoCompactInFlight.clear();
  maxIndexBytesForTest = undefined;
}

/** Test seam: lower the index cap so heal-decision fixtures stay small. */
export function setSessionTranscriptMaxIndexBytesForTest(
  maxBytes: number | undefined,
): void {
  maxIndexBytesForTest = maxBytes;
}
