/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ChatRecord } from './chatRecordingService.js';
import type { RootAgentToolOwnerResolver } from '../agents/agent-transcript.js';
import {
  TELEMETRY_DELETION_FIELDS,
  type TelemetryDeletionIds,
} from '../utils/message-group-deletion.js';
import {
  promptUuidBloomMayContain,
  type PromptUuidBloomState,
} from './session-prompt-time-sidecar.js';
import { filterActiveTelemetrySidecarRecords } from './session-telemetry-sidecar.js';

/**
 * Cap exact `activeUuids` retention in compact turn projections so extremely
 * dense transcripts stay well inside the 32 MiB turn-projection cache ceiling.
 */
export const MAX_PROJECTION_ACTIVE_UUIDS = 100_000;

export type CompactProjectionDeletedTelemetry = Partial<
  Record<keyof TelemetryDeletionIds, ReadonlySet<string>>
>;

export interface CompactProjectionTelemetryFilter {
  /**
   * Exact set of active runtime chain UUIDs when built from a full index
   * (within `MAX_PROJECTION_ACTIVE_UUIDS`) or maintained across JS incremental
   * appends. Enables 100% exact O(1) sidecar hook filtering without hydrating
   * the full `TranscriptIndex`.
   */
  readonly activeUuids?: ReadonlySet<string>;
  /**
   * When `activeUuids` is absent (for example after a Rust collapsed cold/large
   * delta build), `true` guarantees every physical record in the snapshot is on
   * the active runtime chain (no branches, no bypassed re-anchors, no
   * non-conversation records). The bloom is still probabilistic, so a bloom-only
   * hit cannot prove membership: the compact path fails closed to the full
   * index instead of accepting a possibly phantom anchor.
   */
  readonly linearAllPhysicalActive?: boolean;
  /**
   * Current trailing metadata re-anchor UUIDs (parent -> leaf) so JS
   * incremental appends can remove bypassed re-anchors from `activeUuids`.
   */
  readonly anchorUuids?: readonly string[];
  /**
   * Deleted telemetry IDs recorded on the active chain. Empty when built by
   * compact cold scan (which fails closed on any deletion record).
   */
  readonly deletedTelemetry: CompactProjectionDeletedTelemetry;
}

export interface SerializedCompactTelemetryFilter {
  /** Base64-encoded packed active runtime UUIDs. */
  u?: string;
  /** 1 when every physical record in the snapshot is on the active chain. */
  la?: 1;
  /** Trailing metadata re-anchor UUIDs. */
  an?: string[];
  /** Deleted telemetry prompt IDs. */
  dp?: string[];
  /** Deleted telemetry agent launch IDs. */
  dl?: string[];
}

const STANDARD_UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const HEX_BYTE_STRINGS: readonly string[] = Array.from(
  { length: 256 },
  (_, i) => i.toString(16).padStart(2, '0'),
);

function writeVarint(out: number[], value: number): void {
  let n = value;
  while (n >= 0x80) {
    out.push((n & 0x7f) | 0x80);
    n = Math.floor(n / 128);
  }
  out.push(n);
}

function readVarint(buf: Buffer, cursor: { pos: number }): number | undefined {
  let value = 0;
  let multiplier = 1;
  for (let i = 0; i < 8; i += 1) {
    if (cursor.pos >= buf.length) return undefined;
    const byte = buf[cursor.pos++]!;
    value += (byte & 0x7f) * multiplier;
    if (!Number.isSafeInteger(value)) return undefined;
    if ((byte & 0x80) === 0) return value;
    multiplier *= 128;
  }
  return undefined;
}

function formatUuid16(buf: Buffer, o: number): string {
  return (
    HEX_BYTE_STRINGS[buf[o]!]! +
    HEX_BYTE_STRINGS[buf[o + 1]!]! +
    HEX_BYTE_STRINGS[buf[o + 2]!]! +
    HEX_BYTE_STRINGS[buf[o + 3]!]! +
    '-' +
    HEX_BYTE_STRINGS[buf[o + 4]!]! +
    HEX_BYTE_STRINGS[buf[o + 5]!]! +
    '-' +
    HEX_BYTE_STRINGS[buf[o + 6]!]! +
    HEX_BYTE_STRINGS[buf[o + 7]!]! +
    '-' +
    HEX_BYTE_STRINGS[buf[o + 8]!]! +
    HEX_BYTE_STRINGS[buf[o + 9]!]! +
    '-' +
    HEX_BYTE_STRINGS[buf[o + 10]!]! +
    HEX_BYTE_STRINGS[buf[o + 11]!]! +
    HEX_BYTE_STRINGS[buf[o + 12]!]! +
    HEX_BYTE_STRINGS[buf[o + 13]!]! +
    HEX_BYTE_STRINGS[buf[o + 14]!]! +
    HEX_BYTE_STRINGS[buf[o + 15]!]!
  );
}

export function packUuidSet(uuids: ReadonlySet<string>): string {
  const chunks: Buffer[] = [];
  const header: number[] = [];
  writeVarint(header, uuids.size);
  chunks.push(Buffer.from(header));

  for (const uuid of uuids) {
    if (STANDARD_UUID_RE.test(uuid)) {
      const entry = Buffer.allocUnsafe(17);
      entry[0] = 0;
      const hex =
        uuid.slice(0, 8) +
        uuid.slice(9, 13) +
        uuid.slice(14, 18) +
        uuid.slice(19, 23) +
        uuid.slice(24, 36);
      entry.write(hex, 1, 16, 'hex');
      chunks.push(entry);
    } else {
      const utf8 = Buffer.from(uuid, 'utf8');
      const prefix: number[] = [1];
      writeVarint(prefix, utf8.length);
      chunks.push(Buffer.from(prefix), utf8);
    }
  }
  return Buffer.concat(chunks).toString('base64');
}

export function unpackUuidSet(b64: string): Set<string> | undefined {
  if (b64.length === 0 || b64.length % 4 !== 0) return undefined;
  const buf = Buffer.from(b64, 'base64');
  if (buf.toString('base64') !== b64) return undefined;
  const cursor = { pos: 0 };
  const count = readVarint(buf, cursor);
  if (count === undefined || count > MAX_PROJECTION_ACTIVE_UUIDS) {
    return undefined;
  }
  const result = new Set<string>();
  for (let i = 0; i < count; i += 1) {
    if (cursor.pos >= buf.length) return undefined;
    const tag = buf[cursor.pos++]!;
    if (tag === 0) {
      if (cursor.pos + 16 > buf.length) return undefined;
      result.add(formatUuid16(buf, cursor.pos));
      cursor.pos += 16;
    } else if (tag === 1) {
      const len = readVarint(buf, cursor);
      if (len === undefined || len === 0 || cursor.pos + len > buf.length) {
        return undefined;
      }
      result.add(buf.subarray(cursor.pos, cursor.pos + len).toString('utf8'));
      cursor.pos += len;
    } else {
      return undefined;
    }
  }
  if (cursor.pos !== buf.length) return undefined;
  return result;
}

export function cloneDeletedTelemetrySets(
  source?: Partial<Record<keyof TelemetryDeletionIds, ReadonlySet<string>>>,
): CompactProjectionDeletedTelemetry {
  const result: Partial<
    Record<keyof TelemetryDeletionIds, ReadonlySet<string>>
  > = {};
  if (!source) return result;
  for (const field of TELEMETRY_DELETION_FIELDS) {
    const ids = source[field];
    if (ids && ids.size > 0) {
      result[field] = new Set(ids);
    }
  }
  return result;
}

export function toTelemetryDeletionIds(
  source: CompactProjectionDeletedTelemetry,
): TelemetryDeletionIds {
  const result: TelemetryDeletionIds = {};
  for (const field of TELEMETRY_DELETION_FIELDS) {
    const ids = source[field];
    if (ids && ids.size > 0) {
      result[field] = [...ids];
    }
  }
  return result;
}

export function serializeCompactTelemetryFilter(
  filter: CompactProjectionTelemetryFilter,
): SerializedCompactTelemetryFilter {
  const out: SerializedCompactTelemetryFilter = {};
  if (
    filter.activeUuids &&
    filter.activeUuids.size <= MAX_PROJECTION_ACTIVE_UUIDS
  ) {
    out.u = packUuidSet(filter.activeUuids);
  }
  if (filter.linearAllPhysicalActive) {
    out.la = 1;
  }
  if (filter.anchorUuids && filter.anchorUuids.length > 0) {
    out.an = [...filter.anchorUuids];
  }
  const dp = filter.deletedTelemetry.deletedTelemetryPromptIds;
  if (dp && dp.size > 0) {
    out.dp = [...dp];
  }
  const dl = filter.deletedTelemetry.deletedTelemetryAgentLaunchIds;
  if (dl && dl.size > 0) {
    out.dl = [...dl];
  }
  return out;
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.length > 0;
}

export function parseCompactTelemetryFilter(
  raw: unknown,
): CompactProjectionTelemetryFilter | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return undefined;
  }
  const obj = raw as Record<string, unknown>;
  let activeUuids: Set<string> | undefined;
  if (obj['u'] !== undefined) {
    if (typeof obj['u'] !== 'string') return undefined;
    activeUuids = unpackUuidSet(obj['u']);
    if (!activeUuids) return undefined;
  }
  const rawLa = obj['la'];
  if (rawLa !== undefined && rawLa !== 1) return undefined;
  let anchorUuids: string[] | undefined;
  if (obj['an'] !== undefined) {
    if (!Array.isArray(obj['an']) || !obj['an'].every(isNonEmptyString)) {
      return undefined;
    }
    anchorUuids = [...obj['an']];
  }
  const deletedTelemetry: Partial<
    Record<keyof TelemetryDeletionIds, ReadonlySet<string>>
  > = {};
  if (obj['dp'] !== undefined) {
    if (!Array.isArray(obj['dp']) || !obj['dp'].every(isNonEmptyString)) {
      return undefined;
    }
    if (obj['dp'].length > 0) {
      deletedTelemetry.deletedTelemetryPromptIds = new Set(obj['dp']);
    }
  }
  if (obj['dl'] !== undefined) {
    if (!Array.isArray(obj['dl']) || !obj['dl'].every(isNonEmptyString)) {
      return undefined;
    }
    if (obj['dl'].length > 0) {
      deletedTelemetry.deletedTelemetryAgentLaunchIds = new Set(obj['dl']);
    }
  }
  return {
    ...(activeUuids ? { activeUuids } : {}),
    ...(rawLa === 1 ? { linearAllPhysicalActive: true } : {}),
    ...(anchorUuids && anchorUuids.length > 0 ? { anchorUuids } : {}),
    deletedTelemetry,
  };
}

export function estimateCompactTelemetryFilterBytes(
  filter: CompactProjectionTelemetryFilter | undefined,
): number {
  if (!filter) return 0;
  let bytes = 64;
  if (filter.activeUuids) {
    bytes += filter.activeUuids.size * 96;
  }
  if (filter.anchorUuids) {
    bytes += filter.anchorUuids.length * 80;
  }
  for (const field of TELEMETRY_DELETION_FIELDS) {
    const ids = filter.deletedTelemetry[field];
    if (ids) {
      bytes += ids.size * 96;
    }
  }
  return bytes;
}

export function buildCompactTelemetryFilterFromIndex(params: {
  runtimeUuids: readonly string[];
  physicalRecordCount: number;
  byUuidSize: number;
  hasGaps: boolean;
  anchorUuids: readonly string[];
  deletedTelemetry?: Partial<
    Record<keyof TelemetryDeletionIds, ReadonlySet<string>>
  >;
}): CompactProjectionTelemetryFilter {
  const linearAllPhysicalActive =
    !params.hasGaps &&
    params.runtimeUuids.length === params.physicalRecordCount &&
    params.runtimeUuids.length === params.byUuidSize;
  return {
    ...(params.runtimeUuids.length <= MAX_PROJECTION_ACTIVE_UUIDS
      ? { activeUuids: new Set(params.runtimeUuids) }
      : {}),
    ...(linearAllPhysicalActive ? { linearAllPhysicalActive: true } : {}),
    ...(params.anchorUuids.length > 0
      ? { anchorUuids: [...params.anchorUuids] }
      : {}),
    deletedTelemetry: cloneDeletedTelemetrySets(params.deletedTelemetry),
  };
}

export interface DeltaTelemetryFilterTracker {
  onNonConversation(): void;
  onReanchor(uuid: string, fromBaseLeaf: boolean): void;
  onConversation(uuid: string, fromBaseLeaf: boolean): void;
  onCollapsed(): void;
  finalize(params: {
    hasValidAnchor: boolean;
    replayLength: number;
    physicalRecordCount: number;
  }): CompactProjectionTelemetryFilter | undefined;
}

export function createDeltaTelemetryFilterTracker(
  baseFilter: CompactProjectionTelemetryFilter | undefined,
  isCold: boolean,
): DeltaTelemetryFilterTracker {
  const canAttach = isCold || baseFilter !== undefined;
  let activeUuids: Set<string> | undefined = baseFilter?.activeUuids
    ? new Set<string>(baseFilter.activeUuids)
    : isCold
      ? new Set<string>()
      : undefined;
  let anchorUuids: string[] = [...(baseFilter?.anchorUuids ?? [])];
  let linearAllPhysicalActive = isCold
    ? true
    : baseFilter?.linearAllPhysicalActive === true;
  const deletedTelemetry = cloneDeletedTelemetrySets(
    baseFilter?.deletedTelemetry,
  );
  let usedCollapsed = false;

  const trackActive = (uuid: string): void => {
    if (!activeUuids) return;
    activeUuids.add(uuid);
    if (activeUuids.size > MAX_PROJECTION_ACTIVE_UUIDS) {
      activeUuids = undefined;
    }
  };
  const dropBypassedAnchors = (): void => {
    if (anchorUuids.length === 0) return;
    if (activeUuids) {
      for (const id of anchorUuids) activeUuids.delete(id);
    }
    anchorUuids = [];
    linearAllPhysicalActive = false;
  };

  return {
    onNonConversation() {
      linearAllPhysicalActive = false;
    },
    onReanchor(uuid, fromBaseLeaf) {
      if (fromBaseLeaf) {
        dropBypassedAnchors();
        anchorUuids = [uuid];
      } else {
        anchorUuids.push(uuid);
      }
      trackActive(uuid);
    },
    onConversation(uuid, fromBaseLeaf) {
      if (fromBaseLeaf) {
        dropBypassedAnchors();
      } else {
        anchorUuids = [];
      }
      trackActive(uuid);
    },
    onCollapsed() {
      usedCollapsed = true;
      activeUuids = undefined;
      anchorUuids = [];
    },
    finalize({ hasValidAnchor, replayLength, physicalRecordCount }) {
      if (!canAttach) return undefined;
      const isLinear =
        (!usedCollapsed
          ? linearAllPhysicalActive
          : isCold || baseFilter?.linearAllPhysicalActive === true) &&
        replayLength === physicalRecordCount;
      return {
        ...(activeUuids ? { activeUuids } : {}),
        ...(isLinear ? { linearAllPhysicalActive: true } : {}),
        ...(hasValidAnchor && anchorUuids.length > 0 ? { anchorUuids } : {}),
        deletedTelemetry,
      };
    },
  };
}

/**
 * Attempt to filter sidecar `hook_lifecycle` records using only compact
 * projection metadata (0 `loadFullIndex()` calls).
 *
 * Returns `undefined` when the projection lacks sufficient metadata (e.g. a
 * legacy persisted `.v4.proj.json` without `tf`, or a Rust-collapsed
 * projection with bypassed re-anchors/non-conversation records where a sidecar
 * record anchors on an intermediate UUID not directly known to the projection),
 * signaling the caller to fall back safely to `loadFullIndex()`.
 */
export function tryFilterSidecarHooksWithProjection(params: {
  rawSidecar: readonly ChatRecord[];
  sessionId: string;
  telemetryFilter: CompactProjectionTelemetryFilter | undefined;
  leafUuid: string;
  knownActiveTurnUuids: () => ReadonlySet<string>;
  uuidBloom?: PromptUuidBloomState;
  resolveRootAgentToolOwner?: RootAgentToolOwnerResolver;
}): ChatRecord[] | undefined {
  const {
    rawSidecar,
    sessionId,
    telemetryFilter,
    leafUuid,
    knownActiveTurnUuids,
    uuidBloom,
    resolveRootAgentToolOwner,
  } = params;
  if (!telemetryFilter) return undefined;

  const deletedTelemetry = toTelemetryDeletionIds(
    telemetryFilter.deletedTelemetry,
  );

  // Fast exact path: full active runtime UUID set is available.
  if (telemetryFilter.activeUuids) {
    return filterActiveTelemetrySidecarRecords(rawSidecar, {
      sessionId,
      activeUuids: telemetryFilter.activeUuids,
      deletedTelemetry,
      resolveRootAgentToolOwner,
    });
  }

  // Fallback compact path (e.g. Rust compact_cold without full activeUuids):
  // Classify each candidate parentUuid without hydrating the full index.
  if (!uuidBloom) {
    // Without a bloom filter, we can only accept records with parentUuid===null
    // or anchored directly on a known active turn/leaf UUID.
    const known = knownActiveTurnUuids();
    for (const record of rawSidecar) {
      if (record.parentUuid === null) continue;
      if (record.parentUuid === leafUuid || known.has(record.parentUuid)) {
        continue;
      }
      return undefined;
    }
    const active = new Set<string>(known);
    active.add(leafUuid);
    return filterActiveTelemetrySidecarRecords(rawSidecar, {
      sessionId,
      activeUuids: active,
      deletedTelemetry,
      resolveRootAgentToolOwner,
    });
  }

  let known: ReadonlySet<string> | undefined;
  const resolvedActive = new Set<string>();
  for (const record of rawSidecar) {
    const parent = record.parentUuid;
    if (parent === null) continue;
    if (!promptUuidBloomMayContain(uuidBloom, parent)) {
      // Definitely absent from the transcript -> filterActive will drop it.
      continue;
    }
    if (telemetryFilter.linearAllPhysicalActive) {
      // A bloom hit is probabilistic: a false positive would accept a hook
      // anchored on a UUID absent from the transcript. Without exact
      // activeUuids the linear flag cannot prove membership, so fail closed.
      return undefined;
    }
    if (parent === leafUuid) {
      resolvedActive.add(parent);
      continue;
    }
    known ??= knownActiveTurnUuids();
    if (known.has(parent)) {
      resolvedActive.add(parent);
      continue;
    }
    // Ambiguous intermediate UUID on a snapshot that contains bypassed
    // re-anchors or non-conversation records -> fail closed to loadFullIndex.
    return undefined;
  }

  return filterActiveTelemetrySidecarRecords(rawSidecar, {
    sessionId,
    activeUuids: resolvedActive,
    deletedTelemetry,
    resolveRootAgentToolOwner,
  });
}
