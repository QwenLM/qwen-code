/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { isTranscriptArtifactRecord } from '../utils/transcript-records.js';

export { selectActiveSideArtifactRecordUuids } from '../utils/transcript-records.js';

export const SESSION_ARTIFACT_PERSISTENCE_VERSION = 2 as const;
const CONTENT_ID_PATTERN = /^[0-9a-f]{64}-[0-9a-f]{16}$/;
export const WORKSPACE_CONTENT_SHA256_METADATA_KEY = 'qwen.workspace.sha256';
export const WORKSPACE_CONTENT_MTIME_MS_METADATA_KEY = 'qwen.workspace.mtimeMs';
export const WORKSPACE_CONTENT_SIZE_BYTES_METADATA_KEY =
  'qwen.workspace.sizeBytes';
export const PUBLISHED_CONTENT_SHA256_METADATA_KEY = 'qwen.published.sha256';
export const PUBLISHED_SOURCE_WORKSPACE_PATH_METADATA_KEY =
  'qwen.published.sourceWorkspacePath';
export const PUBLISHED_SOURCE_SHA256_METADATA_KEY =
  'qwen.published.sourceSha256';
export const PUBLISHED_SOURCE_ARTIFACT_ID_METADATA_KEY =
  'qwen.published.sourceArtifactId';
export const PUBLISHED_SOURCE_REVISION_METADATA_KEY =
  'qwen.published.sourceRevision';
export const MAX_PERSISTED_ARTIFACTS = 500;
export const MAX_PERSISTED_TURN_ATTRIBUTIONS = 100;
const MAX_PERSISTED_EVENT_CHANGES = 800;
const MAX_PERSISTED_IDS = 500;
const MAX_PERSISTED_MARKER_ARTIFACTS = MAX_PERSISTED_IDS * 2;
const MAX_PERSISTED_ID_CHARS = 200;
const MAX_PERSISTED_TITLE_CHARS = 200;
const MAX_PERSISTED_DESCRIPTION_CHARS = 1000;
const MAX_PERSISTED_PATH_CHARS = 500;
const MAX_PERSISTED_URL_CHARS = 2048;
const MAX_PERSISTED_MIME_CHARS = 120;
const MAX_PERSISTED_FIELD_CHARS = 200;
const MAX_PERSISTED_TIMESTAMP_CHARS = 64;
const SECRET_TOKEN_VALUE_PATTERN =
  /(?:^|\s)(?:bearer\s+\S{8,}|sk-[A-Za-z0-9_-]{12,}|(?:gh[pousr]|github_pat)_[A-Za-z0-9_/-]{12,}|[a-f0-9]{40,}|[A-Za-z0-9+/]{48,}={0,2})(?:$|\s)/i;

export type SessionArtifactRetention = 'ephemeral' | 'restorable' | 'pinned';

export type SessionArtifactRestoreState =
  | 'live'
  | 'restored'
  | 'unverified'
  | 'blocked';

export type SessionArtifactPersistenceWarning =
  | 'persistence_unavailable'
  | 'metadata_only_restore'
  | 'restore_validation_failed'
  | 'sticky_override_active';

export type PersistedSessionArtifactKind =
  | 'file'
  | 'link'
  | 'html'
  | 'image'
  | 'video'
  | 'audio'
  | 'pdf'
  | 'notebook'
  | 'document'
  | 'other';

export type PersistedSessionArtifactStorage =
  | 'workspace'
  | 'external_url'
  | 'managed'
  | 'published';

export type PersistedSessionArtifactSource = 'tool' | 'hook' | 'client';

export type PersistedSessionArtifactStatus =
  | 'available'
  | 'missing'
  | 'changed';

export type SessionArtifactTurnAction =
  | 'created'
  | 'updated'
  | 'referenced'
  | 'removed';

export interface SessionArtifactTurnAttribution {
  turnId: string;
  action: SessionArtifactTurnAction;
  revision: number;
  updatedAt: string;
  toolCallId?: string;
  toolName?: string;
  source?: PersistedSessionArtifactSource;
  hookEventName?: string;
}

export interface SessionArtifactContentRef {
  kind: 'managed_copy';
  contentId: string;
  sha256: string;
  sizeBytes: number;
  createdAt: string;
}

export interface PersistedSessionArtifact {
  id: string;
  kind: PersistedSessionArtifactKind;
  storage: PersistedSessionArtifactStorage;
  source: PersistedSessionArtifactSource;
  status: PersistedSessionArtifactStatus;
  title: string;
  description?: string;
  workspacePath?: string;
  managedId?: string;
  url?: string;
  mimeType?: string;
  sizeBytes?: number;
  metadata?: Record<string, string | number | boolean | null>;
  retention: SessionArtifactRetention;
  clientRetained: boolean;
  createdAt: string;
  updatedAt: string;
  persistedAt?: string;
  expiresAt?: string;
  contentRef?: SessionArtifactContentRef;
  turnId?: string;
  revision?: number;
  turnAttributions?: SessionArtifactTurnAttribution[];
  toolCallId?: string;
  toolName?: string;
  hookEventName?: string;
  clientId?: string;
}

export function getWebPreviewSnapshotId(
  artifact: Partial<PersistedSessionArtifact>,
): string | undefined {
  const id =
    /^preview-([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/.exec(
      artifact.managedId ?? '',
    )?.[1];
  const sha256 = artifact.metadata?.[PUBLISHED_CONTENT_SHA256_METADATA_KEY];
  if (
    !id ||
    artifact.kind !== 'html' ||
    artifact.storage !== 'published' ||
    artifact.metadata?.['artifactType'] !== 'web_preview_snapshot' ||
    typeof sha256 !== 'string' ||
    !/^[0-9a-f]{64}$/.test(sha256) ||
    (artifact.source !== undefined &&
      (artifact.source !== 'tool' ||
        artifact.toolName?.toLowerCase() !== 'artifact')) ||
    (artifact.toolName !== undefined &&
      artifact.toolName.toLowerCase() !== 'artifact')
  )
    return undefined;
  try {
    const url = new URL(artifact.url ?? '');
    if (
      url.protocol === 'file:' &&
      !url.host &&
      !url.search &&
      !url.hash &&
      url.pathname.endsWith(`/artifacts/snapshots/${id}/index.html`)
    )
      return id;
  } catch {
    return undefined;
  }
  return undefined;
}

export type SessionArtifactPersistedChangeAction =
  | 'created'
  | 'updated'
  | 'removed';

export type SessionArtifactPersistedRemovalReason =
  | 'explicit'
  | 'eviction'
  | 'unpin_to_ephemeral';

export interface SessionArtifactPersistedChange {
  action: SessionArtifactPersistedChangeAction;
  artifactId: string;
  // The producer of a live registration can differ from the card's owner.
  workspaceContentRegisteredBy?: PersistedSessionArtifactSource;
  artifact?: PersistedSessionArtifact;
  reason?: SessionArtifactPersistedRemovalReason;
}

export interface SessionArtifactEventRecordPayload {
  v: typeof SESSION_ARTIFACT_PERSISTENCE_VERSION;
  sessionId: string;
  sequence: number;
  recordedAt: string;
  changes: SessionArtifactPersistedChange[];
  /** Authoritative restorable artifact count after this event, stamped by
   * the store so the summary sidecar can be refreshed without rebuilding the
   * journal. Derived and optional: older records omit it, and a fork remap
   * drops it because the forked session's count is unknown until its own
   * store writes one. */
  artifactCount?: number;
}

export interface SessionArtifactSnapshotRecordPayload {
  v: typeof SESSION_ARTIFACT_PERSISTENCE_VERSION;
  sessionId: string;
  sequence: number;
  recordedAt: string;
  artifacts: PersistedSessionArtifact[];
  tombstonedIds?: string[];
  stickyEphemeralIds?: string[];
  markerArtifacts?: PersistedSessionArtifact[];
}

export interface RebuiltSessionArtifactSnapshot {
  v: typeof SESSION_ARTIFACT_PERSISTENCE_VERSION;
  sessionId: string;
  sequence: number;
  artifacts: PersistedSessionArtifact[];
  tombstonedIds: string[];
  stickyEphemeralIds: string[];
  markerArtifacts?: PersistedSessionArtifact[];
  warnings: string[];
}

export interface SessionArtifactChatRecordLike {
  type?: unknown;
  subtype?: unknown;
  sessionId?: unknown;
  systemPayload?: unknown;
}

export function isSessionArtifactRecord(
  record: SessionArtifactChatRecordLike,
): boolean {
  return isTranscriptArtifactRecord(record);
}

export function stableSessionArtifactId(
  sessionId: string,
  identityKey: string,
): string {
  return createHash('sha256')
    .update(`${sessionId}:${identityKey}`)
    .digest('hex')
    .slice(0, 16);
}

export function sessionArtifactIdentityKey(
  artifact: Pick<
    PersistedSessionArtifact,
    'workspacePath' | 'managedId' | 'url'
  >,
): string | undefined {
  if (artifact.workspacePath) return `workspace:${artifact.workspacePath}`;
  if (artifact.managedId) return `managed:${artifact.managedId}`;
  if (artifact.url) return `url:${artifact.url}`;
  return undefined;
}

export class SessionArtifactSnapshotAccumulator {
  private readonly artifacts = new Map<string, PersistedSessionArtifact>();
  private readonly tombstonedIds = new Set<string>();
  private readonly stickyEphemeralIds = new Set<string>();
  private readonly markerArtifacts = new Map<
    string,
    PersistedSessionArtifact
  >();
  private readonly warnings: string[] = [];
  private sequence = 0;
  private lastSnapshotSequence = 0;
  private sessionId: string | undefined;
  private sawRecord = false;

  constructor(fallbackSessionId?: string) {
    this.sessionId = fallbackSessionId;
  }

  add(record: SessionArtifactChatRecordLike): void {
    if (!isSessionArtifactRecord(record)) return;
    if (record.subtype === 'session_artifact_snapshot') {
      const payload = normalizeSnapshotPayload(
        record.systemPayload,
        this.warnings,
      );
      if (!payload) return;
      this.sawRecord = true;
      this.sessionId = payload.sessionId;
      this.sequence = Math.max(this.sequence, payload.sequence);
      this.lastSnapshotSequence = payload.sequence;
      this.artifacts.clear();
      this.tombstonedIds.clear();
      this.stickyEphemeralIds.clear();
      this.markerArtifacts.clear();
      for (const id of payload.tombstonedIds ?? []) this.tombstonedIds.add(id);
      for (const id of payload.stickyEphemeralIds ?? []) {
        this.stickyEphemeralIds.add(id);
      }
      const markerIds = new Set([
        ...this.tombstonedIds,
        ...this.stickyEphemeralIds,
      ]);
      for (const artifact of payload.markerArtifacts ?? []) {
        if (markerIds.has(artifact.id)) {
          this.markerArtifacts.set(artifact.id, artifact);
        }
      }
      for (const artifact of payload.artifacts) {
        if (artifact.retention === 'ephemeral') continue;
        this.artifacts.set(artifact.id, artifact);
        this.markerArtifacts.delete(artifact.id);
      }
      return;
    }

    const payload = normalizeEventPayload(record.systemPayload, this.warnings);
    if (!payload) return;
    this.sawRecord = true;
    this.sessionId = payload.sessionId;
    if (payload.sequence <= this.lastSnapshotSequence) {
      this.warnings.push(
        `skipped stale event sequence ${payload.sequence} at or before snapshot sequence ${this.lastSnapshotSequence}`,
      );
      return;
    }
    this.sequence = Math.max(this.sequence, payload.sequence);
    for (const change of payload.changes) {
      if (change.action === 'removed') {
        this.artifacts.delete(change.artifactId);
        if (change.reason === 'explicit') {
          this.tombstonedIds.add(change.artifactId);
          this.stickyEphemeralIds.delete(change.artifactId);
          if (change.artifact) {
            this.markerArtifacts.set(change.artifactId, change.artifact);
          }
        }
        if (change.reason === 'eviction') {
          this.stickyEphemeralIds.delete(change.artifactId);
          this.markerArtifacts.delete(change.artifactId);
        }
        if (change.reason === 'unpin_to_ephemeral') {
          this.stickyEphemeralIds.add(change.artifactId);
          if (change.artifact) {
            this.markerArtifacts.set(change.artifactId, change.artifact);
          }
        }
        continue;
      }
      if (!change.artifact || change.artifact.retention === 'ephemeral') {
        continue;
      }
      this.artifacts.set(change.artifact.id, change.artifact);
      this.tombstonedIds.delete(change.artifact.id);
      this.stickyEphemeralIds.delete(change.artifact.id);
      this.markerArtifacts.delete(change.artifact.id);
    }
  }

  finish(): RebuiltSessionArtifactSnapshot | undefined {
    if (!this.sawRecord || !this.sessionId) return undefined;

    return {
      v: SESSION_ARTIFACT_PERSISTENCE_VERSION,
      sessionId: this.sessionId,
      sequence: this.sequence,
      artifacts: Array.from(this.artifacts.values()),
      tombstonedIds: Array.from(this.tombstonedIds),
      stickyEphemeralIds: Array.from(this.stickyEphemeralIds),
      ...(this.markerArtifacts.size > 0
        ? { markerArtifacts: Array.from(this.markerArtifacts.values()) }
        : {}),
      warnings: this.warnings,
    };
  }

  /**
   * Warnings collected even when no readable record produced a snapshot —
   * an all-refused journal still carries its damage warnings here.
   */
  warningList(): readonly string[] {
    return this.warnings;
  }
}

export function rebuildSessionArtifactSnapshot(
  records: readonly SessionArtifactChatRecordLike[],
  fallbackSessionId?: string,
  outWarnings?: string[],
): RebuiltSessionArtifactSnapshot | undefined {
  const accumulator = new SessionArtifactSnapshotAccumulator(fallbackSessionId);
  for (const record of records) accumulator.add(record);
  const snapshot = accumulator.finish();
  if (outWarnings) outWarnings.push(...accumulator.warningList());
  return snapshot;
}

/**
 * Published `file:` locators without a web-preview snapshot. The bridge
 * refuses every one of them on restore — whatever its kind or id — via
 * the URL validation (allowFile is false for them), and excludes them
 * from the payload's restorable count. Shared by the bridge's count and
 * the derived sidecar seed so the two definitions cannot drift: a
 * narrower seed rule would flip the row's count between the seed and the
 * next durable event stamp for the session's life.
 */
export function isNonSnapshotPublishedFileUrl(
  artifact: Partial<PersistedSessionArtifact>,
): boolean {
  if (artifact.storage !== 'published') return false;
  if (getWebPreviewSnapshotId(artifact) !== undefined) return false;
  try {
    return new URL(artifact.url ?? '').protocol === 'file:';
  } catch {
    return false;
  }
}

/**
 * The set a cold open actually restores: non-ephemeral artifacts minus
 * the non-snapshot published file locators the bridge drops on restore.
 * The derived sidecar count must describe this set, not the raw rebuild —
 * otherwise a legacy journal over-counts the row for the session's life.
 * A real published web-preview snapshot stays counted.
 */
export function isRestorablePersistedArtifact(
  artifact: PersistedSessionArtifact,
): boolean {
  return (
    artifact.retention !== 'ephemeral' &&
    !isNonSnapshotPublishedFileUrl(artifact)
  );
}

/**
 * Whether a rebuilt snapshot's warnings disqualify the journal as an
 * authority for derived writes. Per-artifact skips (malformed, oversized
 * metadata, missing id/title) leave the surviving sequence trustworthy;
 * record-level damage (stale sequences, malformed or truncated events,
 * discarded change entries) does not. Shared by the library mutation
 * guard and the load-time sidecar seed so both refuse the same journals.
 */
export function hasDisqualifyingArtifactJournalWarning(
  warnings: readonly string[],
): boolean {
  return warnings.some(
    (warning) =>
      // The per-artifact prefix must not swallow the change-level drop
      // 'skipped malformed artifact change': a discarded change entry is
      // record-level damage (the artifact it would create is missing from
      // the rebuild), unlike the id-interpolated per-artifact skips.
      (!warning.startsWith('skipped malformed artifact ') ||
        warning === 'skipped malformed artifact change') &&
      !warning.startsWith('skipped oversized metadata for artifact ') &&
      warning !== 'skipped artifact without id/title',
  );
}

export function remapSessionArtifactPayloadForFork(
  payload: unknown,
  sourceSessionId: string,
  newSessionId: string,
  remappedArtifactIds = new Map<string, string>(),
): unknown {
  const snapshot = normalizeSnapshotPayload(payload, []);
  if (snapshot) {
    const {
      markerArtifacts: snapshotMarkerArtifacts,
      ...snapshotWithoutMarkers
    } = snapshot;
    const artifacts: PersistedSessionArtifact[] = [];
    const forkSafeSnapshotArtifacts =
      snapshot.artifacts.filter(isForkSafeArtifact);
    for (const artifact of snapshot.artifacts) {
      if (isForkSafeArtifact(artifact)) {
        const identityKey = sessionArtifactIdentityKey(artifact);
        remappedArtifactIds.set(
          artifact.id,
          identityKey
            ? stableSessionArtifactId(newSessionId, identityKey)
            : stableSessionArtifactId(
                newSessionId,
                `fork:${sourceSessionId}:${artifact.id}`,
              ),
        );
      } else {
        seedForkArtifactIdRemap(artifact, newSessionId, remappedArtifactIds);
      }
    }
    for (const artifact of forkSafeSnapshotArtifacts) {
      const remapped = remapSessionArtifactForFork(
        artifact,
        sourceSessionId,
        newSessionId,
        remappedArtifactIds,
      );
      remappedArtifactIds.set(artifact.id, remapped.id);
      artifacts.push(remapped);
    }
    const markerIds = new Set([
      ...(snapshot.tombstonedIds ?? []),
      ...(snapshot.stickyEphemeralIds ?? []),
    ]);
    const markerArtifacts = (snapshotMarkerArtifacts ?? [])
      .filter((artifact) => markerIds.has(artifact.id))
      .map((artifact) => {
        const remapped = remapForkSafeSessionArtifactForFork(
          artifact,
          sourceSessionId,
          newSessionId,
          remappedArtifactIds,
        );
        if (!remapped) {
          seedForkArtifactIdRemap(artifact, newSessionId, remappedArtifactIds);
          return undefined;
        }
        remappedArtifactIds.set(artifact.id, remapped.id);
        return remapped;
      })
      .filter((artifact) => artifact !== undefined);
    return {
      ...snapshotWithoutMarkers,
      sessionId: newSessionId,
      artifacts,
      ...(markerArtifacts.length > 0 ? { markerArtifacts } : {}),
      tombstonedIds: (snapshot.tombstonedIds ?? []).map((artifactId) =>
        remapArtifactIdForFork(
          artifactId,
          sourceSessionId,
          newSessionId,
          remappedArtifactIds,
        ),
      ),
      stickyEphemeralIds: (snapshot.stickyEphemeralIds ?? []).map(
        (artifactId) =>
          remapArtifactIdForFork(
            artifactId,
            sourceSessionId,
            newSessionId,
            remappedArtifactIds,
          ),
      ),
    } satisfies SessionArtifactSnapshotRecordPayload;
  }

  const event = normalizeEventPayload(payload, []);
  if (!event) return payload;
  // The source's restorable count does not survive the fork: fork-unsafe
  // artifacts are dropped and ids are remapped, so the forked session's
  // count is unknown until its own store stamps a fresh one.
  const { artifactCount: _sourceArtifactCount, ...eventWithoutCount } = event;
  return {
    ...eventWithoutCount,
    sessionId: newSessionId,
    changes: event.changes
      .map((change): SessionArtifactPersistedChange | undefined => {
        if (change.artifact) {
          const artifact = remapForkSafeSessionArtifactForFork(
            change.artifact,
            sourceSessionId,
            newSessionId,
            remappedArtifactIds,
          );
          if (!artifact) {
            if (change.action !== 'removed') return undefined;
            seedForkArtifactIdRemap(
              change.artifact,
              newSessionId,
              remappedArtifactIds,
            );
            const { artifact: _unsafeArtifact, ...changeWithoutArtifact } =
              change;
            return {
              ...changeWithoutArtifact,
              artifactId: remapArtifactIdForFork(
                change.artifactId,
                sourceSessionId,
                newSessionId,
                remappedArtifactIds,
              ),
            };
          }
          remappedArtifactIds.set(change.artifactId, artifact.id);
          return {
            ...change,
            artifactId: artifact.id,
            artifact,
          };
        }
        if (change.action === 'removed') {
          return {
            ...change,
            artifactId: remapArtifactIdForFork(
              change.artifactId,
              sourceSessionId,
              newSessionId,
              remappedArtifactIds,
            ),
          };
        }
        return {
          ...change,
          artifactId: remapArtifactIdForFork(
            change.artifactId,
            sourceSessionId,
            newSessionId,
            remappedArtifactIds,
          ),
        };
      })
      .filter((change) => change !== undefined),
  } satisfies SessionArtifactEventRecordPayload;
}

function remapForkSafeSessionArtifactForFork(
  artifact: PersistedSessionArtifact,
  sourceSessionId: string,
  newSessionId: string,
  remappedArtifactIds?: ReadonlyMap<string, string>,
): PersistedSessionArtifact | undefined {
  if (!isForkSafeArtifact(artifact)) return undefined;
  return remapSessionArtifactForFork(
    artifact,
    sourceSessionId,
    newSessionId,
    remappedArtifactIds,
  );
}

function seedForkArtifactIdRemap(
  artifact: PersistedSessionArtifact,
  newSessionId: string,
  remappedArtifactIds: Map<string, string>,
): void {
  const identityKey = forkSafeSessionArtifactIdentityKey(artifact);
  if (!identityKey) return;
  remappedArtifactIds.set(
    artifact.id,
    stableSessionArtifactId(newSessionId, identityKey),
  );
}

function forkSafeSessionArtifactIdentityKey(
  artifact: Pick<
    PersistedSessionArtifact,
    'workspacePath' | 'managedId' | 'url'
  >,
): string | undefined {
  if (artifact.workspacePath) return `workspace:${artifact.workspacePath}`;
  if (artifact.managedId) return `managed:${artifact.managedId}`;
  if (artifact.url && !hasRestoreUnsafeUrl(artifact.url)) {
    return `url:${artifact.url}`;
  }
  return undefined;
}

function remapArtifactIdForFork(
  artifactId: string,
  sourceSessionId: string,
  newSessionId: string,
  remappedArtifactIds: ReadonlyMap<string, string>,
): string {
  return (
    remappedArtifactIds.get(artifactId) ??
    stableSessionArtifactId(
      newSessionId,
      `fork:${sourceSessionId}:${artifactId}`,
    )
  );
}

function remapSessionArtifactForFork(
  artifact: PersistedSessionArtifact,
  sourceSessionId: string,
  newSessionId: string,
  remappedArtifactIds?: ReadonlyMap<string, string>,
): PersistedSessionArtifact {
  const sourceTurnPrefix = `${sourceSessionId}########`;
  const remapTurnId = (turnId: string): string =>
    turnId.startsWith(sourceTurnPrefix)
      ? `${newSessionId}########${turnId.slice(sourceTurnPrefix.length)}`
      : turnId;
  const identityKey = sessionArtifactIdentityKey(artifact);
  const id = identityKey
    ? stableSessionArtifactId(newSessionId, identityKey)
    : stableSessionArtifactId(
        newSessionId,
        `fork:${sourceSessionId}:${artifact.id}`,
      );
  const metadata = remapArtifactMetadataForFork(
    artifact.metadata,
    remappedArtifactIds,
  );
  const next: PersistedSessionArtifact = {
    ...artifact,
    id,
    retention:
      artifact.retention === 'pinned' ? 'restorable' : artifact.retention,
    ...(artifact.turnId ? { turnId: remapTurnId(artifact.turnId) } : {}),
    ...(artifact.turnAttributions
      ? {
          turnAttributions: artifact.turnAttributions.map((entry) => ({
            ...entry,
            turnId: remapTurnId(entry.turnId),
          })),
        }
      : {}),
  };
  if (metadata) {
    next.metadata = metadata;
  } else {
    delete next.metadata;
  }
  delete next.contentRef;
  delete next.expiresAt;
  delete next.clientId;
  return next;
}

function remapArtifactMetadataForFork(
  metadata: Record<string, string | number | boolean | null> | undefined,
  remappedArtifactIds?: ReadonlyMap<string, string>,
): Record<string, string | number | boolean | null> | undefined {
  if (!metadata) return undefined;
  const hasSourceLink = Object.keys(metadata).some(
    isPublishedSourceLinkMetadataKey,
  );
  if (!hasSourceLink) {
    return metadata;
  }
  const oldSourceArtifactId =
    metadata[PUBLISHED_SOURCE_ARTIFACT_ID_METADATA_KEY];
  const mappedSourceId =
    typeof oldSourceArtifactId === 'string' && oldSourceArtifactId
      ? remappedArtifactIds?.get(oldSourceArtifactId)
      : undefined;
  if (mappedSourceId) {
    return {
      ...metadata,
      [PUBLISHED_SOURCE_ARTIFACT_ID_METADATA_KEY]: mappedSourceId,
    };
  }
  const stripped = Object.fromEntries(
    Object.entries(metadata).filter(
      ([key]) => !isPublishedSourceLinkMetadataKey(key),
    ),
  );
  return Object.keys(stripped).length > 0 ? stripped : undefined;
}

function isForkSafeArtifact(artifact: PersistedSessionArtifact): boolean {
  if (artifact.metadata && hasRestoreUnsafeMetadata(artifact.metadata)) {
    return false;
  }
  if (
    artifact.url &&
    hasRestoreUnsafeUrl(artifact.url) &&
    !getWebPreviewSnapshotId(artifact)
  ) {
    return false;
  }
  return true;
}

function hasRestoreUnsafeMetadata(
  metadata: Record<string, string | number | boolean | null>,
): boolean {
  for (const [key, value] of Object.entries(metadata)) {
    if (!key || isSecretLikeText(key)) {
      return true;
    }
    if (typeof value === 'number' && !Number.isFinite(value)) {
      return true;
    }
    if (
      typeof value === 'string' &&
      !isReservedWorkspaceMetadataKey(key) &&
      isSecretLikeMetadataValue(value)
    ) {
      return true;
    }
  }
  return false;
}

function hasRestoreUnsafeUrl(value: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return true;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return true;
  }
  if (parsed.username || parsed.password) {
    return true;
  }
  for (const [key, urlValue] of parsed.searchParams) {
    if (isSecretLikeText(key) || isSecretLikeUrlValue(urlValue)) {
      return true;
    }
  }
  for (const segment of parsed.pathname.split('/').filter(Boolean)) {
    let decodedSegment = segment;
    try {
      decodedSegment = decodeURIComponent(segment);
    } catch {
      // Keep scanning the raw segment if URL parsing accepted malformed escape.
    }
    if (isSecretLikeUrlValue(decodedSegment)) {
      return true;
    }
  }
  const fragment = parsed.hash.slice(1);
  return hasSecretLikeUrlFragment(fragment);
}

function hasSecretLikeUrlFragment(fragment: string): boolean {
  if (!fragment) return false;
  const candidates = new Set([fragment]);
  try {
    candidates.add(decodeURIComponent(fragment));
  } catch {
    // Keep scanning the raw fragment if URL parsing accepted malformed escape.
  }
  for (const candidate of candidates) {
    if (isSecretLikeText(candidate) || isSecretLikeUrlValue(candidate)) {
      return true;
    }
    for (const [key, value] of new URLSearchParams(candidate)) {
      if (isSecretLikeText(key) || isSecretLikeUrlValue(value)) {
        return true;
      }
    }
  }
  return false;
}

function isSecretLikeText(value: string): boolean {
  const normalized = value.replace(/([a-z])([A-Z])/g, '$1-$2');
  return /(?:^|[-_.])(token|secret|password|passwd|pwd|cookie|authorization|credential|signature|sig|api[-_]?key|access[-_]?key)(?:$|[-_.=&#])/i.test(
    normalized,
  );
}

function isSecretLikeUrlValue(value: string): boolean {
  return SECRET_TOKEN_VALUE_PATTERN.test(value.trim());
}

function isSecretLikeMetadataValue(value: string): boolean {
  return /^(?:bearer\s+\S{8,}|sk-[A-Za-z0-9_-]{12,}|(?:gh[pousr]|github_pat)_[A-Za-z0-9_/-]{12,})$/i.test(
    value.trim(),
  );
}

export function normalizeSnapshotPayload(
  value: unknown,
  warnings: string[],
): SessionArtifactSnapshotRecordPayload | undefined {
  if (!isRecord(value)) {
    warnings.push('skipped malformed snapshot record');
    return undefined;
  }
  if (value['v'] !== SESSION_ARTIFACT_PERSISTENCE_VERSION) {
    warnings.push(
      `skipped v${String(value['v'])} snapshot record (expected v${SESSION_ARTIFACT_PERSISTENCE_VERSION})`,
    );
    return undefined;
  }
  if (!Array.isArray(value['artifacts'])) {
    warnings.push('skipped snapshot record without artifacts array');
    return undefined;
  }
  const sessionId = getString(value, 'sessionId');
  if (!sessionId) {
    warnings.push('skipped snapshot record without sessionId');
    return undefined;
  }
  const rawArtifacts = value['artifacts'];
  if (rawArtifacts.length > MAX_PERSISTED_ARTIFACTS) {
    warnings.push(
      `snapshot artifact list truncated to ${MAX_PERSISTED_ARTIFACTS}`,
    );
  }
  const rawMarkerArtifacts = Array.isArray(value['markerArtifacts'])
    ? value['markerArtifacts']
    : [];
  if (rawMarkerArtifacts.length > MAX_PERSISTED_MARKER_ARTIFACTS) {
    warnings.push(
      `snapshot marker artifact list truncated to ${MAX_PERSISTED_MARKER_ARTIFACTS}`,
    );
  }
  const artifacts = rawArtifacts
    .slice(0, MAX_PERSISTED_ARTIFACTS)
    .map((artifact) => normalizePersistedArtifact(artifact, warnings))
    .filter((artifact) => artifact !== undefined);
  const markerArtifacts = rawMarkerArtifacts
    .slice(0, MAX_PERSISTED_MARKER_ARTIFACTS)
    .map((artifact) => normalizePersistedArtifact(artifact, warnings))
    .filter((artifact) => artifact !== undefined);
  return {
    v: SESSION_ARTIFACT_PERSISTENCE_VERSION,
    sessionId,
    sequence: getNonNegativeInteger(value, 'sequence') ?? 0,
    recordedAt:
      getString(value, 'recordedAt', MAX_PERSISTED_TIMESTAMP_CHARS) ??
      new Date(0).toISOString(),
    artifacts,
    ...(markerArtifacts.length > 0 ? { markerArtifacts } : {}),
    tombstonedIds: getStringArray(value, 'tombstonedIds', MAX_PERSISTED_IDS),
    stickyEphemeralIds: getStringArray(
      value,
      'stickyEphemeralIds',
      MAX_PERSISTED_IDS,
    ),
  };
}

export function normalizeEventPayload(
  value: unknown,
  warnings: string[],
): SessionArtifactEventRecordPayload | undefined {
  if (!isRecord(value)) {
    warnings.push('skipped malformed event record');
    return undefined;
  }
  if (value['v'] !== SESSION_ARTIFACT_PERSISTENCE_VERSION) {
    warnings.push(
      `skipped v${String(value['v'])} event record (expected v${SESSION_ARTIFACT_PERSISTENCE_VERSION})`,
    );
    return undefined;
  }
  if (!Array.isArray(value['changes'])) {
    warnings.push('skipped event record without changes array');
    return undefined;
  }
  const sessionId = getString(value, 'sessionId', MAX_PERSISTED_ID_CHARS);
  if (!sessionId) {
    warnings.push('skipped event record without sessionId');
    return undefined;
  }
  const rawChanges = value['changes'];
  if (rawChanges.length > MAX_PERSISTED_EVENT_CHANGES) {
    warnings.push(
      `event change list truncated to ${MAX_PERSISTED_EVENT_CHANGES}`,
    );
  }
  // Derived summary hint: preserve silently when valid, drop when not. A
  // malformed count must never invalidate the authoritative journal record.
  const artifactCount = getNonNegativeInteger(value, 'artifactCount');
  return {
    v: SESSION_ARTIFACT_PERSISTENCE_VERSION,
    sessionId,
    sequence: getNonNegativeInteger(value, 'sequence') ?? 0,
    recordedAt:
      getString(value, 'recordedAt', MAX_PERSISTED_TIMESTAMP_CHARS) ??
      new Date(0).toISOString(),
    changes: rawChanges
      .slice(0, MAX_PERSISTED_EVENT_CHANGES)
      .map((change) => normalizePersistedChange(change, warnings))
      .filter((change) => change !== undefined),
    ...(artifactCount !== undefined ? { artifactCount } : {}),
  };
}

function normalizePersistedChange(
  value: unknown,
  warnings: string[],
): SessionArtifactPersistedChange | undefined {
  if (!isRecord(value)) {
    warnings.push('skipped malformed artifact change');
    return undefined;
  }
  const action = value['action'];
  if (action !== 'created' && action !== 'updated' && action !== 'removed') {
    warnings.push('skipped artifact change with invalid action');
    return undefined;
  }
  const artifact = normalizePersistedArtifact(value['artifact'], warnings);
  const artifactId =
    getString(value, 'artifactId', MAX_PERSISTED_ID_CHARS) ?? artifact?.id;
  if (!artifactId) {
    warnings.push('skipped artifact change without artifactId');
    return undefined;
  }
  const reason = value['reason'];
  const registeredBy = normalizeLiteral<PersistedSessionArtifactSource>(
    value['workspaceContentRegisteredBy'],
    ['tool', 'hook', 'client'],
  );
  return {
    action,
    artifactId,
    ...(action !== 'removed' && registeredBy
      ? { workspaceContentRegisteredBy: registeredBy }
      : {}),
    ...(artifact ? { artifact } : {}),
    ...(reason === 'explicit' ||
    reason === 'eviction' ||
    reason === 'unpin_to_ephemeral'
      ? { reason }
      : {}),
  };
}

function normalizePersistedArtifact(
  value: unknown,
  warnings: string[],
): PersistedSessionArtifact | undefined {
  if (!isRecord(value)) return undefined;
  const id = getString(value, 'id', MAX_PERSISTED_ID_CHARS);
  const title = getString(value, 'title', MAX_PERSISTED_TITLE_CHARS);
  if (!id || !title) {
    warnings.push('skipped artifact without id/title');
    return undefined;
  }

  const kind = normalizeLiteral<PersistedSessionArtifactKind>(value['kind'], [
    'file',
    'link',
    'html',
    'image',
    'video',
    'audio',
    'pdf',
    'notebook',
    'document',
    'other',
  ]);
  const storage = normalizeLiteral<PersistedSessionArtifactStorage>(
    value['storage'],
    ['workspace', 'external_url', 'managed', 'published'],
  );
  const source = normalizeLiteral<PersistedSessionArtifactSource>(
    value['source'],
    ['tool', 'hook', 'client'],
  );
  const status =
    normalizeLiteral<PersistedSessionArtifactStatus>(value['status'], [
      'available',
      'missing',
      'changed',
    ]) ?? 'missing';
  const retention =
    normalizeLiteral<SessionArtifactRetention>(value['retention'], [
      'ephemeral',
      'restorable',
      'pinned',
    ]) ?? 'restorable';
  if (!kind || !storage || !source) {
    warnings.push(`skipped malformed artifact ${id}`);
    return undefined;
  }

  const metadata = normalizeMetadata(value['metadata'], warnings, id);
  const description = getString(
    value,
    'description',
    MAX_PERSISTED_DESCRIPTION_CHARS,
  );
  const workspacePath = getString(
    value,
    'workspacePath',
    MAX_PERSISTED_PATH_CHARS,
  );
  const managedId = getString(value, 'managedId', MAX_PERSISTED_FIELD_CHARS);
  const url = getString(value, 'url', MAX_PERSISTED_URL_CHARS);
  const mimeType = getString(value, 'mimeType', MAX_PERSISTED_MIME_CHARS);
  const sizeBytes = getNonNegativeInteger(value, 'sizeBytes');
  const persistedAt = getString(
    value,
    'persistedAt',
    MAX_PERSISTED_TIMESTAMP_CHARS,
  );
  const expiresAt = getString(
    value,
    'expiresAt',
    MAX_PERSISTED_TIMESTAMP_CHARS,
  );
  const contentRef = normalizeContentRef(value['contentRef']);
  const turnId = getSafeIdString(value, 'turnId', MAX_PERSISTED_FIELD_CHARS);
  const revision = getPositiveInteger(value, 'revision');
  const turnAttributions = normalizePersistedTurnAttributions(
    value['turnAttributions'],
  );
  const toolCallId = getString(value, 'toolCallId', MAX_PERSISTED_FIELD_CHARS);
  const toolName = getString(value, 'toolName', MAX_PERSISTED_FIELD_CHARS);
  const hookEventName = getString(
    value,
    'hookEventName',
    MAX_PERSISTED_FIELD_CHARS,
  );
  const clientId = getString(value, 'clientId', MAX_PERSISTED_FIELD_CHARS);
  return {
    id,
    kind,
    storage,
    source,
    status,
    title,
    ...(description ? { description } : {}),
    ...(workspacePath ? { workspacePath } : {}),
    ...(managedId ? { managedId } : {}),
    ...(url ? { url } : {}),
    ...(mimeType ? { mimeType } : {}),
    ...(sizeBytes !== undefined ? { sizeBytes } : {}),
    ...(metadata ? { metadata } : {}),
    retention,
    clientRetained: value['clientRetained'] === true,
    createdAt:
      getString(value, 'createdAt', MAX_PERSISTED_TIMESTAMP_CHARS) ??
      new Date(0).toISOString(),
    updatedAt:
      getString(value, 'updatedAt', MAX_PERSISTED_TIMESTAMP_CHARS) ??
      new Date(0).toISOString(),
    ...(persistedAt ? { persistedAt } : {}),
    ...(expiresAt ? { expiresAt } : {}),
    ...(contentRef ? { contentRef } : {}),
    ...(turnId ? { turnId } : {}),
    ...(revision !== undefined ? { revision } : {}),
    ...(turnAttributions ? { turnAttributions } : {}),
    ...(toolCallId ? { toolCallId } : {}),
    ...(toolName ? { toolName } : {}),
    ...(hookEventName ? { hookEventName } : {}),
    ...(clientId ? { clientId } : {}),
  };
}

function normalizeContentRef(
  value: unknown,
): SessionArtifactContentRef | undefined {
  if (!isRecord(value) || value['kind'] !== 'managed_copy') return undefined;
  const contentId = getString(value, 'contentId', MAX_PERSISTED_FIELD_CHARS);
  const sha256 = getString(value, 'sha256', 64);
  const sizeBytes = getNonNegativeInteger(value, 'sizeBytes');
  const createdAt = getString(
    value,
    'createdAt',
    MAX_PERSISTED_TIMESTAMP_CHARS,
  );
  if (
    !contentId ||
    !CONTENT_ID_PATTERN.test(contentId) ||
    !sha256 ||
    !/^[0-9a-f]{64}$/.test(sha256) ||
    sizeBytes === undefined ||
    !createdAt
  ) {
    return undefined;
  }
  return { kind: 'managed_copy', contentId, sha256, sizeBytes, createdAt };
}

function normalizeMetadata(
  value: unknown,
  warnings: string[],
  artifactId: string,
): Record<string, string | number | boolean | null> | undefined {
  if (!isRecord(value)) return undefined;
  const normalized: Record<string, string | number | boolean | null> = {};
  for (const [key, item] of Object.entries(value)) {
    if (isPrototypeMetadataKey(key)) continue;
    if (key.length > 120) continue;
    if (hasControlCharacter(key) || hasUnsafeDisplayPayload(key)) continue;
    if (
      item === null ||
      typeof item === 'string' ||
      typeof item === 'number' ||
      typeof item === 'boolean'
    ) {
      if (
        (isAdoptableContentFingerprintKey(key) &&
          !isContentFingerprintMetadataEntry(key, item)) ||
        (isPublishedSourceLinkMetadataKey(key) &&
          !isPublishedSourceLinkMetadataEntry(key, item))
      ) {
        continue;
      }
      if (
        typeof item === 'string' &&
        (hasControlCharacter(item) || hasUnsafeDisplayPayload(item))
      ) {
        continue;
      }
      normalized[key] = item;
    }
  }
  if (Object.keys(normalized).length === 0) return undefined;
  if (metadataBudgetBytes(normalized) > 4096) {
    warnings.push(`skipped oversized metadata for artifact ${artifactId}`);
    return undefined;
  }
  return normalized;
}

export function isPrototypeMetadataKey(key: string): boolean {
  return key === '__proto__' || key === 'constructor' || key === 'prototype';
}

export function isReservedWorkspaceMetadataKey(key: string): boolean {
  return (
    key === WORKSPACE_CONTENT_SHA256_METADATA_KEY ||
    key === WORKSPACE_CONTENT_MTIME_MS_METADATA_KEY ||
    key === WORKSPACE_CONTENT_SIZE_BYTES_METADATA_KEY
  );
}

export function isAdoptableContentFingerprintKey(key: string): boolean {
  return (
    isReservedWorkspaceMetadataKey(key) ||
    key === PUBLISHED_CONTENT_SHA256_METADATA_KEY
  );
}

export function isStoreOwnedPublishedSourceMetadataKey(key: string): boolean {
  return (
    key === PUBLISHED_SOURCE_ARTIFACT_ID_METADATA_KEY ||
    key === PUBLISHED_SOURCE_REVISION_METADATA_KEY
  );
}

export function isPublisherSuppliedSourceMetadataKey(key: string): boolean {
  return (
    key === PUBLISHED_SOURCE_WORKSPACE_PATH_METADATA_KEY ||
    key === PUBLISHED_SOURCE_SHA256_METADATA_KEY
  );
}

export function isPublishedSourceLinkMetadataKey(key: string): boolean {
  return (
    isStoreOwnedPublishedSourceMetadataKey(key) ||
    isPublisherSuppliedSourceMetadataKey(key)
  );
}

export function isValidPublishedSourceWorkspacePath(value: string): boolean {
  if (
    !value ||
    value.length > MAX_PERSISTED_PATH_CHARS ||
    hasControlCharacter(value) ||
    hasUnsafeDisplayPayload(value) ||
    value.startsWith('/') ||
    value.endsWith('/') ||
    value.includes('\\') ||
    /^[A-Za-z]:/.test(value)
  ) {
    return false;
  }
  return !value
    .split('/')
    .some((segment) => segment === '' || segment === '.' || segment === '..');
}

export function isPublishedSourceLinkMetadataEntry(
  key: string,
  value: string | number | boolean | null,
): boolean {
  if (key === PUBLISHED_SOURCE_WORKSPACE_PATH_METADATA_KEY) {
    return (
      typeof value === 'string' && isValidPublishedSourceWorkspacePath(value)
    );
  }
  if (key === PUBLISHED_SOURCE_SHA256_METADATA_KEY) {
    return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
  }
  if (key === PUBLISHED_SOURCE_ARTIFACT_ID_METADATA_KEY) {
    return (
      typeof value === 'string' &&
      value.trim().length > 0 &&
      value.length <= MAX_PERSISTED_ID_CHARS &&
      !hasControlCharacter(value) &&
      !hasUnsafeDisplayPayload(value)
    );
  }
  if (key === PUBLISHED_SOURCE_REVISION_METADATA_KEY) {
    return (
      typeof value === 'number' && Number.isSafeInteger(value) && value >= 1
    );
  }
  return false;
}

function hasControlCharacter(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (
      code <= 0x1f ||
      code === 0x7f ||
      (code >= 0x200b && code <= 0x200f) ||
      code === 0x2028 ||
      code === 0x2029 ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069) ||
      code === 0xfeff
    ) {
      return true;
    }
  }
  return false;
}

function hasUnsafeDisplayPayload(value: string): boolean {
  return (
    /<\s*\/?[a-z!]|&(?:#[0-9]+|#x[0-9a-f]+|[a-z][a-z0-9]+);|javascript\s*:|data\s*:\s*(?:text\/(?:html|javascript)|application\/javascript|image\/svg\+xml)/i.test(
      value,
    ) || /(?:^|[\s"'`<])on[a-z][a-z0-9-]*\s*=/i.test(value)
  );
}

export function metadataBudgetBytes(
  metadata: Record<string, string | number | boolean | null>,
  budget: 'user' | 'persisted' = 'persisted',
): number {
  if (budget === 'user') {
    return Buffer.byteLength(JSON.stringify(metadata), 'utf8');
  }
  const userMetadata = Object.fromEntries(
    Object.entries(metadata).filter(
      ([key, value]) =>
        !isContentFingerprintMetadataEntry(key, value) &&
        !isPublishedSourceLinkMetadataEntry(key, value),
    ),
  );
  return Buffer.byteLength(JSON.stringify(userMetadata), 'utf8');
}

export function isWorkspaceContentMetadataEntry(
  key: string,
  value: string | number | boolean | null,
): boolean {
  if (key === WORKSPACE_CONTENT_SHA256_METADATA_KEY) {
    return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
  }
  if (key === WORKSPACE_CONTENT_MTIME_MS_METADATA_KEY) {
    return typeof value === 'number' && Number.isFinite(value);
  }
  if (key === WORKSPACE_CONTENT_SIZE_BYTES_METADATA_KEY) {
    return typeof value === 'number' && Number.isInteger(value) && value >= 0;
  }
  return false;
}

export function isContentFingerprintMetadataEntry(
  key: string,
  value: string | number | boolean | null,
): boolean {
  if (isWorkspaceContentMetadataEntry(key, value)) {
    return true;
  }
  return (
    key === PUBLISHED_CONTENT_SHA256_METADATA_KEY &&
    typeof value === 'string' &&
    /^[0-9a-f]{64}$/.test(value)
  );
}

function normalizeLiteral<T extends string>(
  value: unknown,
  allowed: readonly T[],
): T | undefined {
  return typeof value === 'string' && allowed.includes(value as T)
    ? (value as T)
    : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function getString(
  record: Record<string, unknown>,
  key: string,
  maxLength = MAX_PERSISTED_FIELD_CHARS,
): string | undefined {
  const value = record[key];
  if (typeof value !== 'string' || value.length > maxLength) {
    return undefined;
  }
  return value;
}

function getStringArray(
  record: Record<string, unknown>,
  key: string,
  maxItems = MAX_PERSISTED_IDS,
  maxLength = MAX_PERSISTED_ID_CHARS,
): string[] | undefined {
  const value = record[key];
  if (!Array.isArray(value)) return undefined;
  const items = value
    .filter(
      (item): item is string =>
        typeof item === 'string' && item.length <= maxLength,
    )
    .slice(-maxItems);
  return items.length > 0 ? items : undefined;
}

function normalizePersistedTurnAttributions(
  value: unknown,
): SessionArtifactTurnAttribution[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const byTurn = new Map<string, SessionArtifactTurnAttribution>();
  for (const raw of value) {
    if (!isRecord(raw)) continue;
    const turnId = getSafeIdString(raw, 'turnId', MAX_PERSISTED_FIELD_CHARS);
    const action = normalizeLiteral<SessionArtifactTurnAction>(raw['action'], [
      'created',
      'updated',
      'referenced',
      'removed',
    ]);
    const revision = getPositiveInteger(raw, 'revision');
    const updatedAt = getString(
      raw,
      'updatedAt',
      MAX_PERSISTED_TIMESTAMP_CHARS,
    );
    if (!turnId || !action || revision === undefined || !updatedAt) continue;
    const toolCallId = getSafeIdString(
      raw,
      'toolCallId',
      MAX_PERSISTED_FIELD_CHARS,
    );
    const toolName = getSafeIdString(
      raw,
      'toolName',
      MAX_PERSISTED_FIELD_CHARS,
    );
    const source = normalizeLiteral<PersistedSessionArtifactSource>(
      raw['source'],
      ['tool', 'hook', 'client'],
    );
    const hookEventName = getSafeIdString(
      raw,
      'hookEventName',
      MAX_PERSISTED_FIELD_CHARS,
    );
    byTurn.set(turnId, {
      turnId,
      action,
      revision,
      updatedAt,
      ...(toolCallId ? { toolCallId } : {}),
      ...(toolName ? { toolName } : {}),
      ...(source ? { source } : {}),
      ...(hookEventName ? { hookEventName } : {}),
    });
  }
  const entries = Array.from(byTurn.values());
  if (entries.length === 0) return undefined;
  if (entries.length <= MAX_PERSISTED_TURN_ATTRIBUTIONS) return entries;
  const created = entries.find((entry) => entry.action === 'created');
  const tail = entries.slice(-MAX_PERSISTED_TURN_ATTRIBUTIONS);
  if (created && !tail.some((entry) => entry.turnId === created.turnId)) {
    return [created, ...tail.slice(1)];
  }
  return tail;
}

function getSafeIdString(
  record: Record<string, unknown>,
  key: string,
  maxLength = MAX_PERSISTED_FIELD_CHARS,
): string | undefined {
  const value = getString(record, key, maxLength)?.trim();
  if (!value || hasControlCharacter(value)) {
    return undefined;
  }
  return value;
}

function getPositiveInteger(
  record: Record<string, unknown>,
  key: string,
): number | undefined {
  const value = record[key];
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1
    ? value
    : undefined;
}

function getNonNegativeInteger(
  record: Record<string, unknown>,
  key: string,
): number | undefined {
  const value = record[key];
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
}
