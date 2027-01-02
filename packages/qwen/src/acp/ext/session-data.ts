/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  closeSync,
  constants as fsConstants,
  mkdirSync,
  openSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { lstat, open, type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { RequestError, type SessionUpdate } from '@agentclientprotocol/sdk';
import {
  STATUS_SCHEMA_VERSION,
  type ServeSessionStatsStatus,
} from '@qwen-code/acp-protocol/child/families/context-status.js';
import type {
  BridgeSessionTranscriptPageRequest,
  BridgeSessionTurnIndexEntry,
  BridgeSessionTurnIndexPage,
  BridgeSessionTurnIndexPageRequest,
  RewindSnapshotInfo,
  SessionLoadUpdatesResult,
  SessionTranscriptPage,
} from '@qwen-code/acp-protocol/child/families/history.js';
import {
  LOAD_REPLAY_BULK_MODE,
  LOAD_REPLAY_MAX_BYTES,
  LOAD_REPLAY_MAX_UPDATES,
  LOAD_REPLAY_VERSION,
} from '@qwen-code/acp-protocol/child/load-replay.js';
import { META_KEYS } from '@qwen-code/acp-protocol/child/meta-keys.js';
import {
  SERVE_STATUS_EXT_METHODS,
  SESSION_LOAD_UPDATES_METHOD,
} from '@qwen-code/acp-protocol/child/methods.js';
import {
  parseHarnessTranscriptJsonl,
  projectHarnessTranscript,
  resolveActiveHarnessChain,
  type ProjectedChatRecord,
  type ProjectedHarnessTranscript,
  type ProjectedPart,
} from '@qwen-code/acp-protocol/transcript/index.js';
import {
  getDisplayablePromptText,
  isHiddenUserMessageInDefaultHistory,
  isSyntheticPromptText,
  parseCommandPromptText,
  SYNTHETIC_MODEL,
} from '@qwen-code/core';
import {
  asWireRecord,
  protocolEntry,
  type ProtocolHandlerEntry,
} from '../child-protocol.js';
import { normalizeSessionId } from '../session-id.js';
import {
  recordedSkillActivation,
  toolSkillActivation,
} from '../skill-activation.js';
import { inferToolKind } from '../update-meta.js';

const SESSION_ID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export const SESSION_TRANSCRIPT_DEFAULT_LIMIT = 100;
export const SESSION_TRANSCRIPT_MAX_LIMIT = 500;
export const SESSION_TRANSCRIPT_MAX_FILE_BYTES = 256 * 1024 * 1024;
export const SESSION_TRANSCRIPT_MAX_PAGE_BYTES = 4 * 1024 * 1024;
export const SESSION_TRANSCRIPT_MAX_EXPANDED_PAGE_BYTES = 16 * 1024 * 1024;
export const UNPAGED_BULK_LOAD_REPLAY_MAX_BYTES = 64 * 1024 * 1024 - 4 * 1024;
export {
  LOAD_REPLAY_BULK_MODE,
  LOAD_REPLAY_MAX_BYTES,
  LOAD_REPLAY_MAX_UPDATES,
  LOAD_REPLAY_VERSION,
};
export const ACP_TOOL_RESULT_TEXT_JSON_BYTE_BUDGET = 65_536;

const USER_PROMPT_SUBMIT_CONTEXT_OPEN = '<qwen:user-prompt-submit-context>';
const USER_PROMPT_SUBMIT_CONTEXT_CLOSE = '</qwen:user-prompt-submit-context>';

const ACP_TOOL_RESULT_TEXT_TRUNCATION_MARKER =
  '\n[... truncated for ACP transport ...]\n';
const TURN_PREVIEW_MAX_CHARS = 160;
const SKILL_TOOL_NAME = 'Skill';
const MAX_PENDING_TOOL_STARTS = 512;
const MAX_DISK_TRANSCRIPT_CACHE_ENTRIES = 8;
export const MAX_DISK_TRANSCRIPT_CACHE_BYTES = 32 * 1024 * 1024;
const MAX_DIFF_STATS_CONCURRENCY = 4;
const CURSOR_HMAC_KEY_FILENAME = '.transcript-cursor-key';
const CURSOR_HMAC_KEY_BYTES = 32;
const PERMISSION_DENIAL_KINDS = new Set([
  'user-rejected',
  'permission-rule',
  'automode-blocked',
  'automode-unavailable',
  'automode-parsing-error',
]);
const MISSING_TOOL_RESULT_MESSAGE =
  'Tool result missing from saved history; the previous run likely ended ' +
  'before this tool completed.';

export type SessionDataMethod =
  | typeof SERVE_STATUS_EXT_METHODS.sessionTranscript
  | typeof SERVE_STATUS_EXT_METHODS.sessionTurnIndex
  | typeof SERVE_STATUS_EXT_METHODS.sessionRewindSnapshots
  | typeof SERVE_STATUS_EXT_METHODS.sessionStats
  | typeof SESSION_LOAD_UPDATES_METHOD;

export interface SessionDataFileHistoryManager {
  getSnapshots(): ReadonlyArray<{
    messageId: string;
    timestamp: Date;
  }>;
  getDiffStats(messageId: string): Promise<
    | {
        filesChanged: string[];
        insertions: number;
        deletions: number;
      }
    | undefined
  >;
}

export interface SessionRuntimeStatsSnapshot {
  readonly sessionStartTimeMs?: number;
  readonly apiLatencyMsByModel: ReadonlyMap<string, number>;
  readonly apiErrorsByModel: ReadonlyMap<string, number>;
  readonly apiErrorModelById?: ReadonlyMap<string, string>;
  readonly toolDurationMsByName: ReadonlyMap<string, number>;
}

export interface SessionDataHost {
  isLive(sessionId: string): boolean;
  hasActivePrompt(sessionId: string): boolean;
  isTurnRunning?(sessionId: string): boolean;
  persistSessionCheckpoint(sessionId: string): Promise<void>;
  getLiveMessages(sessionId: string): readonly unknown[];
  getSessionWorkspaceCwd(sessionId: string): string | undefined;
  getSessionProjectRoot(sessionId: string): string | undefined;
  getDefaultWorkspaceCwd(): string;
  getSessionTranscriptPath(projectRoot: string, sessionId: string): string;
  getLiveTranscriptPath?(sessionId: string): string | undefined;
  getFileHistoryManager(
    sessionId: string,
  ): SessionDataFileHistoryManager | undefined;
  getSessionRuntimeStats(sessionId: string): SessionRuntimeStatsSnapshot;
  /** Optional HMAC key for deterministic token tests. */
  tokenSecret?: Buffer;
  /**
   * Optional per-session hide-inherited-history policy set by `loadSession`
   * (`LOAD_REPLAY_HIDE_INHERITED_META_KEY`), honored by subsequent
   * `qwen/status/session/transcript` pagination calls.
   */
  shouldHideInheritedHistory?(sessionId: string): boolean;
  /** Optional override for bulk loadUpdates byte ceiling in tests. */
  maxLoadUpdatesBytes?: number;
}

interface ActiveStreamTiming {
  startedAt: number;
  streamStartedAt?: number;
  model?: string;
}

interface SessionRuntimeStatsState {
  sessionStartTimeMs: number;
  activeCommandUuid?: string;
  lastMainModel?: string;
  readonly activeStreams: Map<string, ActiveStreamTiming>;
  readonly recordedApiWindowByStream: Map<string, number>;
  readonly apiLatencyMsByModel: Map<string, number>;
  readonly apiErrorsByModel: Map<string, number>;
  readonly apiErrorModelById: Map<string, string>;
  readonly toolDurationMsByName: Map<string, number>;
  readonly pendingToolStarts: Map<string, { name: string; startedAt: number }>;
}

export interface SessionStatsThreadEvent {
  readonly kind: string;
  readonly state?: string;
  readonly commandUuid?: string;
  readonly message?: unknown;
}

/**
 * Tracks per-session runtime timing and error counters for
 * `qwen/status/session/stats` so concurrent sessions in one ACP child never
 * bleed into each other.
 */
export class SessionRuntimeStatsTracker {
  private readonly bySession = new Map<string, SessionRuntimeStatsState>();

  markOpened(sessionId: string, now = Date.now()): void {
    const key = normalizeSessionId(sessionId);
    this.bySession.set(key, createRuntimeStatsState(now));
  }

  onThreadEvent(
    sessionId: string,
    event: SessionStatsThreadEvent,
    now = Date.now(),
  ): void {
    const state = this.stateFor(sessionId, now);

    if (event.kind === 'commandLifecycle') {
      const commandUuid = nonEmptyString(event.commandUuid);
      if (event.state === 'started') {
        if (commandUuid) state.activeCommandUuid = commandUuid;
        state.activeStreams.set('', {
          startedAt: now,
          model: state.lastMainModel,
        });
        state.recordedApiWindowByStream.set('', 0);
      } else if (
        event.state === 'completed' ||
        event.state === 'cancelled' ||
        event.state === 'discarded'
      ) {
        if (
          commandUuid &&
          state.activeCommandUuid !== undefined &&
          state.activeCommandUuid !== commandUuid
        ) {
          return;
        }
        state.activeCommandUuid = undefined;
        state.activeStreams.delete('');
        state.recordedApiWindowByStream.delete('');
      }
      return;
    }

    if (event.kind !== 'threadMessage') return;

    const msg = isPlainObject(event.message) ? event.message : undefined;
    if (!msg) return;

    const streamKey = nonEmptyString(msg['parent_tool_use_id']) ?? '';

    if (msg['type'] === 'stream_event') {
      const inner = isPlainObject(msg['event']) ? msg['event'] : undefined;
      if (inner?.['type'] === 'message_start') {
        const innerMsg = isPlainObject(inner['message'])
          ? inner['message']
          : undefined;
        const existing = state.activeStreams.get(streamKey);
        const rawModel = nonEmptyString(innerMsg?.['model']);
        const model =
          (rawModel && rawModel !== SYNTHETIC_MODEL ? rawModel : undefined) ??
          existing?.model ??
          (streamKey === '' ? state.lastMainModel : undefined);
        if (streamKey === '' && model) state.lastMainModel = model;
        state.activeStreams.set(streamKey, {
          startedAt: existing?.startedAt ?? now,
          streamStartedAt: now,
          model,
        });
      } else if (inner?.['type'] === 'message_stop') {
        const active = state.activeStreams.get(streamKey);
        if (active) {
          const model =
            active.model ??
            (streamKey === '' ? state.lastMainModel : undefined);
          // Keep the stream entry (releasing its streaming start anchor) so a
          // subsequent `result` event can reconcile `duration_api_ms` against
          // the stream window already booked here.
          state.activeStreams.set(streamKey, {
            startedAt: active.startedAt,
            streamStartedAt: undefined,
            model,
          });
          if (model && model !== SYNTHETIC_MODEL) {
            const apiWindowDelta = Math.max(
              0,
              now - (active.streamStartedAt ?? active.startedAt),
            );
            addMapCount(state.apiLatencyMsByModel, model, apiWindowDelta);
            addMapCount(
              state.recordedApiWindowByStream,
              streamKey,
              apiWindowDelta,
            );
          }
        }
      }
      return;
    }

    if (msg['type'] === 'assistant') {
      const inner = isPlainObject(msg['message']) ? msg['message'] : undefined;
      const active = state.activeStreams.get(streamKey);
      const rawModel = nonEmptyString(inner?.['model']);
      const isSynthetic = rawModel === SYNTHETIC_MODEL;
      const isApiError =
        msg['isApiErrorMessage'] === true ||
        msg['error'] !== undefined ||
        isSynthetic;
      const model =
        (!isSynthetic ? rawModel : undefined) ??
        active?.model ??
        (streamKey === '' ? state.lastMainModel : undefined);
      if (model && model !== SYNTHETIC_MODEL) {
        if (active) active.model = model;
        if (streamKey === '') state.lastMainModel = model;
      }

      if (isApiError && model && model !== SYNTHETIC_MODEL) {
        const errorKey =
          nonEmptyString(inner?.['id']) ?? nonEmptyString(msg['uuid']);
        if (!errorKey || !state.apiErrorModelById.has(errorKey)) {
          if (errorKey) state.apiErrorModelById.set(errorKey, model);
          addMapCount(state.apiErrorsByModel, model, 1);
        }
      }

      const content = inner?.['content'];
      if (Array.isArray(content)) {
        for (const block of content) {
          if (!isPlainObject(block) || block['type'] !== 'tool_use') continue;
          const id = nonEmptyString(block['id']);
          const name = nonEmptyString(block['name']);
          if (id && name && !state.pendingToolStarts.has(id)) {
            if (state.pendingToolStarts.size >= MAX_PENDING_TOOL_STARTS) {
              const oldest = state.pendingToolStarts.keys().next().value;
              if (oldest !== undefined) state.pendingToolStarts.delete(oldest);
            }
            state.pendingToolStarts.set(id, { name, startedAt: now });
          }
        }
      }
      return;
    }

    if (msg['type'] === 'user') {
      const inner = isPlainObject(msg['message']) ? msg['message'] : undefined;
      const content = inner?.['content'];
      if (Array.isArray(content)) {
        for (const block of content) {
          if (!isPlainObject(block) || block['type'] !== 'tool_result') {
            continue;
          }
          const callId = nonEmptyString(block['tool_use_id']);
          if (!callId) continue;
          const pending = state.pendingToolStarts.get(callId);
          if (!pending) continue;
          state.pendingToolStarts.delete(callId);
          addMapCount(
            state.toolDurationMsByName,
            pending.name,
            Math.max(0, now - pending.startedAt),
          );
        }
      }
      return;
    }

    if (msg['type'] === 'result') {
      const durationMs =
        finiteNonNegative(msg['duration_api_ms']) ??
        finiteNonNegative(msg['duration_ms']);
      const active = state.activeStreams.get(streamKey);
      const recorded = state.recordedApiWindowByStream.get(streamKey) ?? 0;
      const model =
        active?.model ?? (streamKey === '' ? state.lastMainModel : undefined);
      if (
        durationMs !== undefined &&
        model &&
        model !== SYNTHETIC_MODEL &&
        active
      ) {
        const delta = Math.max(0, durationMs - recorded);
        if (delta > 0) {
          addMapCount(state.apiLatencyMsByModel, model, delta);
        }
        state.activeStreams.delete(streamKey);
      }
      state.recordedApiWindowByStream.delete(streamKey);
    }
  }

  snapshot(sessionId: string): SessionRuntimeStatsSnapshot {
    const state = this.bySession.get(normalizeSessionId(sessionId));
    if (!state) {
      return {
        apiLatencyMsByModel: new Map(),
        apiErrorsByModel: new Map(),
        apiErrorModelById: new Map(),
        toolDurationMsByName: new Map(),
      };
    }
    return {
      sessionStartTimeMs: state.sessionStartTimeMs,
      apiLatencyMsByModel: new Map(state.apiLatencyMsByModel),
      apiErrorsByModel: new Map(state.apiErrorsByModel),
      apiErrorModelById: new Map(state.apiErrorModelById),
      toolDurationMsByName: new Map(state.toolDurationMsByName),
    };
  }

  clearSession(sessionId: string): void {
    this.bySession.delete(normalizeSessionId(sessionId));
  }

  private stateFor(sessionId: string, now: number): SessionRuntimeStatsState {
    const key = normalizeSessionId(sessionId);
    let state = this.bySession.get(key);
    if (!state) {
      state = createRuntimeStatsState(now);
      this.bySession.set(key, state);
    }
    return state;
  }
}

function createRuntimeStatsState(now: number): SessionRuntimeStatsState {
  return {
    sessionStartTimeMs: now,
    activeStreams: new Map(),
    recordedApiWindowByStream: new Map(),
    apiLatencyMsByModel: new Map(),
    apiErrorsByModel: new Map(),
    apiErrorModelById: new Map(),
    toolDurationMsByName: new Map(),
    pendingToolStarts: new Map(),
  };
}

// ---------------------------------------------------------------------------
// Signed opaque snapshot & cursor tokens
// ---------------------------------------------------------------------------

interface SnapshotTokenPayload {
  readonly v: 1;
  readonly k: 'snapshot';
  readonly s: string;
  readonly g: string;
}

interface CursorTokenPayload {
  readonly v: 1;
  readonly k: 'cursor';
  readonly s: string;
  readonly g: string;
  readonly d: 'forward' | 'backward';
  readonly i: number;
}

type TokenPayload = SnapshotTokenPayload | CursorTokenPayload;

function encodeSignedToken(payload: TokenPayload, secret: Buffer): string {
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString(
    'base64url',
  );
  const sig = createHmac('sha256', secret).update(body).digest('base64url');
  return `${body}.${sig}`;
}

function decodeSignedToken(
  token: string,
  secret: Buffer,
): TokenPayload | undefined {
  const dot = token.indexOf('.');
  if (dot <= 0 || dot !== token.lastIndexOf('.')) return undefined;
  const body = token.slice(0, dot);
  const providedSig = token.slice(dot + 1);
  if (providedSig.length === 0) return undefined;
  const expectedSig = createHmac('sha256', secret)
    .update(body)
    .digest('base64url');
  const a = Buffer.from(providedSig, 'utf8');
  const b = Buffer.from(expectedSig, 'utf8');
  if (a.length !== b.length || !timingSafeEqual(a, b)) return undefined;
  try {
    const parsed: unknown = JSON.parse(
      Buffer.from(body, 'base64url').toString('utf8'),
    );
    if (!isPlainObject(parsed) || parsed['v'] !== 1) return undefined;
    const s = parsed['s'];
    const g = parsed['g'];
    if (typeof s !== 'string' || typeof g !== 'string') return undefined;
    if (parsed['k'] === 'snapshot') {
      return { v: 1, k: 'snapshot', s, g };
    }
    if (parsed['k'] === 'cursor') {
      const d = parsed['d'];
      const i = parsed['i'];
      if (
        (d === 'forward' || d === 'backward') &&
        typeof i === 'number' &&
        Number.isSafeInteger(i) &&
        i >= 0
      ) {
        return { v: 1, k: 'cursor', s, g, d, i };
      }
    }
    return undefined;
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// Shared transcript loading (reuses @qwen-code/acp-protocol projector)
// ---------------------------------------------------------------------------

interface LoadedProjectedTranscript {
  readonly projected: ProjectedHarnessTranscript;
  readonly rawEntries?: readonly unknown[];
  readonly activeRawEntries?: readonly unknown[];
  readonly snapshotSignature: string;
  readonly startTime: string;
  readonly lastUpdated: string;
  readonly source: 'disk' | 'memory';
}

interface ParsedDiskSignature {
  readonly dev: number;
  readonly ino: number;
  readonly size: number;
  readonly mtimeMs: number;
}

function parseDiskSignature(sig: string): ParsedDiskSignature | undefined {
  if (!sig.startsWith('d:')) return undefined;
  const parts = sig.slice(2).split(':');
  if (parts.length !== 4) return undefined;
  const dev = Number(parts[0]);
  const ino = Number(parts[1]);
  const size = Number(parts[2]);
  const mtimeMs = Number(parts[3]);
  if (
    !Number.isFinite(dev) ||
    !Number.isFinite(ino) ||
    !Number.isFinite(size) ||
    !Number.isFinite(mtimeMs)
  ) {
    return undefined;
  }
  return { dev, ino, size, mtimeMs };
}

/**
 * Mirrors legacy SessionTranscriptReader append semantics: pure appends
 * (same dev/ino, size grew) keep issued cursors and snapshots valid, while
 * identity changes, truncation/shrink, or equal-size rewrites invalidate them.
 */
function isSnapshotSignatureCompatible(
  issued: string,
  current: string,
  currentRecords: readonly ProjectedChatRecord[],
): boolean {
  if (issued === current) return true;
  const issDisk = parseDiskSignature(issued);
  const curDisk = parseDiskSignature(current);
  if (issDisk && curDisk) {
    if (curDisk.dev !== issDisk.dev || curDisk.ino !== issDisk.ino) {
      return false;
    }
    if (curDisk.size < issDisk.size) return false;
    if (curDisk.size === issDisk.size && curDisk.mtimeMs !== issDisk.mtimeMs) {
      return false;
    }
    return true;
  }
  if (issued.startsWith('m:') && current.startsWith('m:')) {
    const firstColon = issued.indexOf(':', 2);
    if (firstColon < 0) return false;
    const issCount = Number(issued.slice(2, firstColon));
    const issLastUuid = issued.slice(firstColon + 1);
    if (!Number.isSafeInteger(issCount) || issCount < 0) return false;
    if (currentRecords.length < issCount) return false;
    if (issCount === 0) return true;
    return currentRecords[issCount - 1]?.uuid === issLastUuid;
  }
  return false;
}

function parseRawJsonlEntries(text: string): unknown[] {
  const entries: unknown[] = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      entries.push(JSON.parse(trimmed));
    } catch {
      // Truncated trailing line handled by parseHarnessTranscriptJsonl.
    }
  }
  return entries;
}

const MAX_WORKSPACE_HMAC_KEYS = 64;
const workspaceHmacKeys = new Map<string, Buffer>();

function cacheWorkspaceHmacKey(keyPath: string, key: Buffer): void {
  if (workspaceHmacKeys.has(keyPath)) {
    workspaceHmacKeys.delete(keyPath);
  } else if (workspaceHmacKeys.size >= MAX_WORKSPACE_HMAC_KEYS) {
    const oldestKey = workspaceHmacKeys.keys().next().value;
    if (oldestKey !== undefined) {
      workspaceHmacKeys.delete(oldestKey);
    }
  }
  workspaceHmacKeys.set(keyPath, key);
}

function readWorkspaceHmacKey(keyPath: string): Buffer | undefined {
  try {
    const key = Buffer.from(readFileSync(keyPath, 'utf8').trim(), 'base64url');
    return key.length === CURSOR_HMAC_KEY_BYTES ? key : undefined;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    return undefined;
  }
}

function getExistingWorkspaceHmacKey(dirPath: string): Buffer | undefined {
  const keyPath = path.join(dirPath, CURSOR_HMAC_KEY_FILENAME);
  const cached = workspaceHmacKeys.get(keyPath);
  if (cached) {
    cacheWorkspaceHmacKey(keyPath, cached);
    return cached;
  }
  const existing = readWorkspaceHmacKey(keyPath);
  if (existing) {
    cacheWorkspaceHmacKey(keyPath, existing);
    return existing;
  }
  return undefined;
}

function getOrCreateWorkspaceHmacKey(
  dirPath: string,
  fallbackSecret: Buffer,
): Buffer {
  const existing = getExistingWorkspaceHmacKey(dirPath);
  if (existing) return existing;
  const keyPath = path.join(dirPath, CURSOR_HMAC_KEY_FILENAME);
  const fresh = randomBytes(CURSOR_HMAC_KEY_BYTES);
  try {
    mkdirSync(dirPath, { recursive: true, mode: 0o700 });
    const encoded = `${fresh.toString('base64url')}\n`;
    try {
      const fd = openSync(keyPath, 'wx', 0o600);
      try {
        writeFileSync(fd, encoded, 'utf8');
      } finally {
        closeSync(fd);
      }
      cacheWorkspaceHmacKey(keyPath, fresh);
      return fresh;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        const raced = readWorkspaceHmacKey(keyPath);
        if (raced) {
          cacheWorkspaceHmacKey(keyPath, raced);
          return raced;
        }
        writeFileSync(keyPath, encoded, { encoding: 'utf8', mode: 0o600 });
        cacheWorkspaceHmacKey(keyPath, fresh);
        return fresh;
      }
      return fallbackSecret;
    }
  } catch {
    return fallbackSecret;
  }
}

function resolveProjectRoot(
  sessionId: string,
  requestedCwd: string | undefined,
  host: SessionDataHost,
): string {
  const isLive = host.isLive(sessionId);
  return (
    (isLive ? host.getSessionProjectRoot(sessionId) : undefined) ??
    requestedCwd ??
    (isLive ? host.getSessionWorkspaceCwd(sessionId) : undefined) ??
    host.getDefaultWorkspaceCwd()
  );
}

function resolveTranscriptFilePath(
  sessionId: string,
  requestedCwd: string | undefined,
  host: SessionDataHost,
): string {
  if (host.isLive(sessionId)) {
    const livePath = nonEmptyString(host.getLiveTranscriptPath?.(sessionId));
    if (livePath) return livePath;
  }
  const projectRoot = resolveProjectRoot(sessionId, requestedCwd, host);
  return host.getSessionTranscriptPath(projectRoot, sessionId);
}

function resolveSigningSecret(
  sessionId: string,
  requestedCwd: string | undefined,
  host: SessionDataHost,
  fallbackSecret: Buffer,
  options: { readonly createIfMissing: boolean },
): Buffer {
  if (host.tokenSecret) return host.tokenSecret;
  const transcriptPath = resolveTranscriptFilePath(
    sessionId,
    requestedCwd,
    host,
  );
  const dirPath = path.dirname(transcriptPath);
  if (!options.createIfMissing) {
    return getExistingWorkspaceHmacKey(dirPath) ?? fallbackSecret;
  }
  return getOrCreateWorkspaceHmacKey(dirPath, fallbackSecret);
}

function isSessionBusy(host: SessionDataHost, sessionId: string): boolean {
  return (
    host.hasActivePrompt(sessionId) || host.isTurnRunning?.(sessionId) === true
  );
}

interface CachedDiskTranscriptEntry {
  readonly filePath: string;
  readonly approxBytes: number;
  readonly value: LoadedProjectedTranscript;
}

const diskTranscriptCache = new Map<string, CachedDiskTranscriptEntry>();
let diskTranscriptCacheBytes = 0;

function getCachedDiskTranscript(
  cacheKey: string,
): LoadedProjectedTranscript | undefined {
  const cached = diskTranscriptCache.get(cacheKey);
  if (!cached) return undefined;
  diskTranscriptCache.delete(cacheKey);
  diskTranscriptCache.set(cacheKey, cached);
  return cached.value;
}

function setCachedDiskTranscript(
  cacheKey: string,
  filePath: string,
  approxBytes: number,
  value: LoadedProjectedTranscript,
): void {
  // Evict any older cached snapshot for the same filePath so appending a busy
  // session never keeps multiple generations of the same transcript resident.
  for (const [k, existing] of diskTranscriptCache) {
    if (existing.filePath === filePath || k === cacheKey) {
      diskTranscriptCacheBytes -= existing.approxBytes;
      diskTranscriptCache.delete(k);
    }
  }
  if (approxBytes > MAX_DISK_TRANSCRIPT_CACHE_BYTES) {
    return;
  }
  while (
    diskTranscriptCache.size >= MAX_DISK_TRANSCRIPT_CACHE_ENTRIES ||
    (diskTranscriptCache.size > 0 &&
      diskTranscriptCacheBytes + approxBytes > MAX_DISK_TRANSCRIPT_CACHE_BYTES)
  ) {
    const oldestKey = diskTranscriptCache.keys().next().value;
    if (oldestKey === undefined) break;
    const oldest = diskTranscriptCache.get(oldestKey);
    if (oldest) diskTranscriptCacheBytes -= oldest.approxBytes;
    diskTranscriptCache.delete(oldestKey);
  }
  diskTranscriptCache.set(cacheKey, { filePath, approxBytes, value });
  diskTranscriptCacheBytes += approxBytes;
}

export function clearDiskTranscriptCacheForTest(): void {
  diskTranscriptCache.clear();
  diskTranscriptCacheBytes = 0;
  workspaceHmacKeys.clear();
}

export function getDiskTranscriptCacheBytesForTest(): number {
  return diskTranscriptCacheBytes;
}

export function getDiskTranscriptCacheSizeForTest(): number {
  return diskTranscriptCache.size;
}

function linkInMemoryMessages(
  messages: readonly unknown[],
): Array<Record<string, unknown>> {
  const linked: Array<Record<string, unknown>> = [];
  const seenUuids = new Set<string>();
  let prevUuid: string | null = null;
  for (let i = 0; i < messages.length; i++) {
    const raw = messages[i];
    if (!isPlainObject(raw)) continue;
    const uuid = nonEmptyString(raw['uuid']) ?? `live-${i}`;
    const existingParent = raw['parentUuid'];
    const parentUuid =
      typeof existingParent === 'string' &&
      existingParent.length > 0 &&
      seenUuids.has(existingParent)
        ? existingParent
        : prevUuid;
    linked.push({ ...raw, uuid, parentUuid });
    seenUuids.add(uuid);
    prevUuid = uuid;
  }
  return linked;
}

async function readDiskTranscript(
  sessionId: string,
  filePath: string,
  fallbackCwd: string,
): Promise<LoadedProjectedTranscript | undefined> {
  let handle: FileHandle | undefined;
  try {
    const noFollow = fsConstants.O_NOFOLLOW ?? 0;
    const nonBlock = fsConstants.O_NONBLOCK ?? 0;
    if (noFollow === 0) {
      const linkStats = await lstat(filePath);
      if (linkStats.isSymbolicLink() || !linkStats.isFile()) {
        throw snapshotUnavailableError(sessionId);
      }
    }
    handle = await open(filePath, fsConstants.O_RDONLY | noFollow | nonBlock);
    const fileStats = await handle.stat();
    if (!fileStats.isFile()) {
      throw snapshotUnavailableError(sessionId);
    }
    if (fileStats.size > SESSION_TRANSCRIPT_MAX_FILE_BYTES) {
      throw new RequestError(
        -32011,
        `Transcript for session ${sessionId} exceeds maximum size`,
        {
          errorKind: 'transcript_too_large',
          sessionId,
          snapshotSize: fileStats.size,
          maxBytes: SESSION_TRANSCRIPT_MAX_FILE_BYTES,
        },
      );
    }

    const cacheKey = `${filePath}\0${fileStats.dev}:${fileStats.ino}:${fileStats.size}:${fileStats.mtimeMs}:${sessionId}`;
    const cached = getCachedDiskTranscript(cacheKey);
    if (cached) {
      return cached;
    }

    const text = await handle.readFile('utf8');
    const lastUpdated = new Date(fileStats.mtimeMs).toISOString();
    const projected = parseHarnessTranscriptJsonl(text, {
      fallbackSessionId: sessionId,
      fallbackCwd,
      fallbackTimestampIso: lastUpdated,
    });
    if (
      projected.metadata.sessionId &&
      normalizeSessionId(projected.metadata.sessionId) !== sessionId
    ) {
      throw snapshotUnavailableError(sessionId);
    }
    for (const record of projected.records) {
      if (
        record.sessionId &&
        normalizeSessionId(record.sessionId) !== sessionId
      ) {
        throw snapshotUnavailableError(sessionId);
      }
    }
    const rawEntries = parseRawJsonlEntries(text);
    const rawObjects: Array<Record<string, unknown>> = [];
    for (const entry of rawEntries) {
      if (!isPlainObject(entry)) continue;
      rawObjects.push(entry);
      const entrySessionId = nonEmptyString(entry['sessionId']);
      if (entrySessionId && normalizeSessionId(entrySessionId) !== sessionId) {
        throw snapshotUnavailableError(sessionId);
      }
    }
    const activeRawEntries = resolveActiveHarnessChain(rawObjects);

    const startTime =
      projected.metadata.startTime ??
      projected.records[0]?.timestamp ??
      lastUpdated;
    const snapshotSignature = `d:${fileStats.dev}:${fileStats.ino}:${fileStats.size}:${Math.trunc(fileStats.mtimeMs)}`;
    const loaded: LoadedProjectedTranscript = {
      projected,
      rawEntries,
      activeRawEntries,
      snapshotSignature,
      startTime,
      lastUpdated,
      source: 'disk',
    };
    setCachedDiskTranscript(cacheKey, filePath, fileStats.size * 2, loaded);
    return loaded;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ELOOP') {
      throw snapshotUnavailableError(sessionId);
    }
    if (code !== 'ENOENT') {
      throw error;
    }
    return undefined;
  } finally {
    await handle?.close().catch(() => {});
  }
}

async function loadProjectedTranscript(
  sessionId: string,
  requestedCwd: string | undefined,
  host: SessionDataHost,
  options: { readonly flushLive: boolean },
): Promise<LoadedProjectedTranscript | undefined> {
  const isLive = host.isLive(sessionId);
  if (isLive && options.flushLive) {
    try {
      await host.persistSessionCheckpoint(sessionId);
    } catch {
      // Best-effort checkpoint flush; fall through to disk or in-memory read.
    }
  }

  const projectRoot = resolveProjectRoot(sessionId, requestedCwd, host);
  const fallbackCwd =
    (isLive ? host.getSessionWorkspaceCwd(sessionId) : undefined) ??
    requestedCwd ??
    projectRoot;
  const filePath = resolveTranscriptFilePath(sessionId, requestedCwd, host);

  const diskLoaded = await readDiskTranscript(sessionId, filePath, fallbackCwd);
  if (diskLoaded) {
    return diskLoaded;
  }

  if (isLive) {
    const liveMessages = host.getLiveMessages(sessionId);
    const nowIso = new Date().toISOString();
    const projected = projectHarnessTranscript(
      linkInMemoryMessages(liveMessages),
      {
        fallbackSessionId: sessionId,
        fallbackCwd,
        fallbackTimestampIso: nowIso,
      },
    );
    const startTime =
      projected.metadata.startTime ?? projected.records[0]?.timestamp ?? nowIso;
    const lastRecordTs = projected.records.at(-1)?.timestamp ?? startTime;
    const lastUuid = projected.records.at(-1)?.uuid ?? 'empty';
    return {
      projected,
      rawEntries: liveMessages,
      snapshotSignature: `m:${projected.records.length}:${lastUuid}`,
      startTime,
      lastUpdated: lastRecordTs,
      source: 'memory',
    };
  }

  return undefined;
}

// ---------------------------------------------------------------------------
// ProjectedChatRecord[] -> ACP SessionUpdate[] conversion
// ---------------------------------------------------------------------------

function toEpochMs(timestamp: string | undefined): number | undefined {
  if (!timestamp) return undefined;
  const ms = Date.parse(timestamp);
  return Number.isFinite(ms) ? ms : undefined;
}

function jsonCharByteLength(cp: number): number {
  if (cp === 0x22 || cp === 0x5c) return 2; // " or \
  if (cp === 0x08 || cp === 0x09 || cp === 0x0a || cp === 0x0c || cp === 0x0d) {
    return 2; // \b \t \n \f \r
  }
  if (cp < 0x20) return 6; // \u00xx
  if (cp <= 0x7f) return 1;
  if (cp <= 0x7ff) return 2;
  if (cp >= 0xd800 && cp <= 0xdfff) return 6; // lone surrogate: \udxxx
  if (cp <= 0xffff) return 3;
  return 4;
}

function boundToolResultDisplayText(
  text: string,
  maxBytes = ACP_TOOL_RESULT_TEXT_JSON_BYTE_BUDGET,
): string {
  if (Buffer.byteLength(JSON.stringify(text), 'utf8') <= maxBytes) return text;
  const markerJsonPayloadBytes =
    Buffer.byteLength(
      JSON.stringify(ACP_TOOL_RESULT_TEXT_TRUNCATION_MARKER),
      'utf8',
    ) - 2;
  // Reserve 2 bytes for surrounding JSON string quotes plus the marker payload.
  const budget = Math.max(0, maxBytes - 2 - markerJsonPayloadBytes);
  let bytes = 0;
  let cut = 0;
  while (cut < text.length) {
    const cp = text.codePointAt(cut)!;
    const charLen = cp > 0xffff ? 2 : 1;
    const jsonLen = jsonCharByteLength(cp);
    if (bytes + jsonLen > budget) break;
    bytes += jsonLen;
    cut += charLen;
  }
  return `${text.slice(0, cut)}${ACP_TOOL_RESULT_TEXT_TRUNCATION_MARKER}`;
}

function allocateUniqueToolCallId(
  candidate: string,
  usedCallIds: Set<string>,
): string {
  if (!usedCallIds.has(candidate)) {
    usedCallIds.add(candidate);
    return candidate;
  }
  let suffix = 2;
  while (usedCallIds.has(`${candidate}:${suffix}`)) {
    suffix += 1;
  }
  const allocated = `${candidate}:${suffix}`;
  usedCallIds.add(allocated);
  return allocated;
}

export interface PrecomputedToolCallIds {
  readonly callIdsByRecord: ReadonlyMap<
    ProjectedChatRecord,
    ReadonlyMap<number, string>
  >;
  readonly resultCallIdByRecord: ReadonlyMap<ProjectedChatRecord, string>;
}

/**
 * Precomputes stable, transcript-wide unique `toolCallId` allocations across
 * all records so paginated slices never re-issue an ID emitted on an earlier
 * page when a provider reuses raw call IDs (e.g. `call_0`).
 */
function boundToolInputValue(
  value: unknown,
  perStringMaxBytes: number,
): unknown {
  if (typeof value === 'string') {
    return boundToolResultDisplayText(value, perStringMaxBytes);
  }
  if (Array.isArray(value)) {
    return value.map((item) => boundToolInputValue(item, perStringMaxBytes));
  }
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      defineOwnProp(out, k, boundToolInputValue(v, perStringMaxBytes));
    }
    return out;
  }
  return value;
}

function boundToolInput(
  rawInput: Record<string, unknown>,
  maxBytes = ACP_TOOL_RESULT_TEXT_JSON_BYTE_BUDGET,
): Record<string, unknown> {
  let serialized: string;
  try {
    serialized = JSON.stringify(rawInput);
  } catch {
    return { _truncated: true };
  }
  if (Buffer.byteLength(serialized, 'utf8') <= maxBytes) {
    return rawInput;
  }
  const bounded = boundToolInputValue(
    rawInput,
    Math.min(maxBytes, 16_384),
  ) as Record<string, unknown>;
  if (Buffer.byteLength(JSON.stringify(bounded), 'utf8') <= maxBytes) {
    return bounded;
  }
  const previewBudget = Math.max(256, maxBytes - 64);
  return {
    _truncated: true,
    preview: boundToolResultDisplayText(serialized, previewBudget),
  };
}

export function allocateToolCallIdsForRecords(
  records: readonly ProjectedChatRecord[],
): PrecomputedToolCallIds {
  const usedCallIds = new Set<string>();
  const activeAllocatedByRawId = new Map<
    string,
    Array<{ readonly allocated: string; readonly record: ProjectedChatRecord }>
  >();
  const unmatchedByRecord = new Map<
    ProjectedChatRecord,
    Map<string, string[]>
  >();
  const recordByUuid = new Map<string, ProjectedChatRecord>();
  const callIdsByRecord = new Map<ProjectedChatRecord, Map<number, string>>();
  const resultCallIdByRecord = new Map<ProjectedChatRecord, string>();

  for (const record of records) {
    if (record.uuid) {
      recordByUuid.set(record.uuid, record);
    }

    if (record.type === 'assistant') {
      const parts = record.message?.parts ?? [];
      let byPart: Map<number, string> | undefined;
      let unmatchedForRecord: Map<string, string[]> | undefined;
      for (let partIdx = 0; partIdx < parts.length; partIdx++) {
        const part = parts[partIdx]!;
        if (!part.functionCall) continue;
        const rawCallId = part.functionCall.id;
        const candidate =
          rawCallId ?? `${record.uuid}:${part.functionCall.name}:${partIdx}`;
        const allocated = allocateUniqueToolCallId(candidate, usedCallIds);
        if (rawCallId) {
          const queue = activeAllocatedByRawId.get(rawCallId);
          const entry = { allocated, record };
          if (queue) queue.push(entry);
          else activeAllocatedByRawId.set(rawCallId, [entry]);

          if (!unmatchedForRecord) {
            unmatchedForRecord = new Map();
            unmatchedByRecord.set(record, unmatchedForRecord);
          }
          const recQueue = unmatchedForRecord.get(rawCallId);
          if (recQueue) recQueue.push(allocated);
          else unmatchedForRecord.set(rawCallId, [allocated]);
        }
        if (!byPart) {
          byPart = new Map();
          callIdsByRecord.set(record, byPart);
        }
        byPart.set(partIdx, allocated);
      }
      continue;
    }

    if (record.type === 'tool_result') {
      const fnResp = record.message?.parts.find(
        (p) => p.functionResponse !== undefined,
      )?.functionResponse;
      const rawCallId = record.toolCallResult?.callId ?? fnResp?.id;
      if (!rawCallId) continue;

      let allocated: string | undefined;
      let curUuid = record.parentUuid;
      const visited = new Set<string>();
      while (typeof curUuid === 'string' && !visited.has(curUuid)) {
        visited.add(curUuid);
        const ancestor = recordByUuid.get(curUuid);
        if (!ancestor) break;
        const ancestorQueue = unmatchedByRecord.get(ancestor)?.get(rawCallId);
        if (ancestorQueue && ancestorQueue.length > 0) {
          allocated = ancestorQueue.shift()!;
          const globalQueue = activeAllocatedByRawId.get(rawCallId);
          if (globalQueue) {
            const idx = globalQueue.findIndex(
              (item) => item.allocated === allocated,
            );
            if (idx >= 0) globalQueue.splice(idx, 1);
            if (globalQueue.length === 0) {
              activeAllocatedByRawId.delete(rawCallId);
            }
          }
          break;
        }
        curUuid = ancestor.parentUuid;
      }

      if (allocated === undefined) {
        const queue = activeAllocatedByRawId.get(rawCallId);
        const entry = queue?.shift();
        if (queue && queue.length === 0) {
          activeAllocatedByRawId.delete(rawCallId);
        }
        if (entry) {
          allocated = entry.allocated;
          const recQueue = unmatchedByRecord.get(entry.record)?.get(rawCallId);
          if (recQueue) {
            const idx = recQueue.indexOf(allocated);
            if (idx >= 0) recQueue.splice(idx, 1);
          }
        } else {
          allocated = allocateUniqueToolCallId(rawCallId, usedCallIds);
        }
      }

      resultCallIdByRecord.set(record, allocated);
    }
  }

  return { callIdsByRecord, resultCallIdByRecord };
}

function buildUpdateEnvelope(
  update: Record<string, unknown>,
  record: ProjectedChatRecord,
  extraMeta?: Record<string, unknown>,
): SessionUpdate {
  const timestamp = toEpochMs(record.timestamp);
  const meta: Record<string, unknown> = {
    ...(extraMeta ?? {}),
    ...(timestamp !== undefined ? { timestamp } : {}),
    [META_KEYS.recordId]: record.uuid,
    [META_KEYS.transcript]: { sourceRecordIds: [record.uuid] },
  };
  return {
    ...update,
    ...(timestamp !== undefined ? { timestamp } : {}),
    _meta: meta,
  } as unknown as SessionUpdate;
}

function isUserPromptSubmitContextPartText(text: string): boolean {
  const trimmed = text.trim();
  const prefix = `${USER_PROMPT_SUBMIT_CONTEXT_OPEN}\n`;
  const suffix = `\n${USER_PROMPT_SUBMIT_CONTEXT_CLOSE}`;
  if (!trimmed.startsWith(prefix) || !trimmed.endsWith(suffix)) {
    return false;
  }
  const body = trimmed.slice(prefix.length, -suffix.length);
  return (
    !body.includes(USER_PROMPT_SUBMIT_CONTEXT_OPEN) &&
    !body.includes(USER_PROMPT_SUBMIT_CONTEXT_CLOSE)
  );
}

const COMMAND_ENVELOPE_TAGS = new Set([
  'command-message',
  'command-name',
  'command-args',
  'skill-format',
]);

export function isCommandXmlEnvelope(text: string): boolean {
  let remaining = text.trim();
  if (!remaining.startsWith('<')) return false;
  let hasCommandName = false;
  while (remaining.length > 0) {
    const open = remaining.match(/^<([a-z][\w-]*)>/);
    const tag = open?.[1];
    if (!tag || !COMMAND_ENVELOPE_TAGS.has(tag)) return false;
    const closeTag = `</${tag}>`;
    const closeIdx = remaining.indexOf(closeTag, open[0].length);
    if (closeIdx < 0) return false;
    if (tag === 'command-name') hasCommandName = true;
    remaining = remaining.slice(closeIdx + closeTag.length).trim();
  }
  return hasCommandName;
}

function projectUserPartsForDisplay(
  record: ProjectedChatRecord,
): readonly ProjectedPart[] {
  const parts = record.message?.parts ?? [];
  const hasFinalHookContextPart =
    parts.length > 1 &&
    typeof parts[parts.length - 1]?.text === 'string' &&
    isUserPromptSubmitContextPartText(parts[parts.length - 1]!.text!);
  const payload = isPlainObject(record.systemPayload)
    ? record.systemPayload
    : undefined;
  const isUserPromptPayload =
    payload !== undefined &&
    (typeof payload['hookContext'] === 'string' || hasFinalHookContextPart);
  const displayText =
    isUserPromptPayload && typeof payload['displayText'] === 'string'
      ? payload['displayText']
      : undefined;
  if (displayText !== undefined) {
    const nonTextParts = parts.filter((part) => typeof part.text !== 'string');
    return displayText.length > 0
      ? [{ text: displayText }, ...nonTextParts]
      : nonTextParts;
  }
  const baseParts = hasFinalHookContextPart ? parts.slice(0, -1) : parts;
  let changed = false;
  const unwrapped = baseParts.map((part) => {
    if (
      !part.thought &&
      typeof part.text === 'string' &&
      isCommandXmlEnvelope(part.text)
    ) {
      const display = parseCommandPromptText(part.text);
      if (display && display !== part.text) {
        changed = true;
        return { ...part, text: display };
      }
    }
    return part;
  });
  return changed ? unwrapped : baseParts;
}

function extractToolFilePath(
  args: Readonly<Record<string, unknown>>,
): string | undefined {
  return (
    nonEmptyString(args['file_path']) ??
    nonEmptyString(args['filePath']) ??
    nonEmptyString(args['path'])
  );
}

function buildFallbackEditDiffContent(
  toolName: string,
  args: Readonly<Record<string, unknown>>,
): Record<string, unknown> | undefined {
  if (toolName.toLowerCase() !== 'edit') return undefined;
  const filePath = extractToolFilePath(args);
  const oldText =
    typeof args['old_string'] === 'string'
      ? args['old_string']
      : typeof args['oldText'] === 'string'
        ? args['oldText']
        : undefined;
  const newText =
    typeof args['new_string'] === 'string'
      ? args['new_string']
      : typeof args['newText'] === 'string'
        ? args['newText']
        : undefined;
  if (!filePath || (oldText === undefined && newText === undefined)) {
    return undefined;
  }
  return {
    type: 'diff',
    path: filePath,
    oldText: oldText !== undefined ? boundToolResultDisplayText(oldText) : '',
    newText: newText !== undefined ? boundToolResultDisplayText(newText) : '',
  };
}

/**
 * Pure projection from shared `@qwen-code/acp-protocol` `ProjectedChatRecord[]`
 * into wire-compatible ACP `SessionUpdate[]` for `qwen/status/session/transcript`
 * and `qwen/session/loadUpdates`.
 */
export function projectRecordsToSessionUpdates(
  records: readonly ProjectedChatRecord[],
  options: {
    readonly finalizeDangling: boolean;
    readonly resolvedCallIds?: ReadonlySet<string>;
    readonly precomputedCallIds?: PrecomputedToolCallIds;
    readonly initialHasConversationContent?: boolean;
    readonly skipOrphanToolResults?: boolean;
    readonly skipOrphanCallIds?: ReadonlySet<string>;
  },
): SessionUpdate[] {
  const updates: SessionUpdate[] = [];
  const precomputed =
    options.precomputedCallIds ?? allocateToolCallIdsForRecords(records);
  const pendingTools = new Map<
    string,
    {
      readonly toolName: string;
      readonly record: ProjectedChatRecord;
      readonly rawArgs: Record<string, unknown>;
    }
  >();
  let hasConversationContent = options.initialHasConversationContent === true;

  for (const record of records) {
    if (record.type === 'user') {
      const parts = projectUserPartsForDisplay(record);
      const promptId = record.daemonPromptId ?? record.uuid;
      const userExtra: Record<string, unknown> = {
        promptId,
        ...recordedSkillActivation(record.systemPayload),
      };

      for (const part of parts) {
        if (typeof part.text === 'string' && part.text.length > 0) {
          updates.push(
            buildUpdateEnvelope(
              {
                sessionUpdate: 'user_message_chunk',
                messageId: promptId,
                content: { type: 'text', text: part.text },
              },
              record,
              userExtra,
            ),
          );
          hasConversationContent = true;
        } else if (
          part.inlineData &&
          part.inlineData.mimeType.startsWith('image/')
        ) {
          updates.push(
            buildUpdateEnvelope(
              {
                sessionUpdate: 'user_message_chunk',
                messageId: promptId,
                content: {
                  type: 'image',
                  data: part.inlineData.data,
                  mimeType: part.inlineData.mimeType,
                },
              },
              record,
              userExtra,
            ),
          );
          hasConversationContent = true;
        }
      }
      continue;
    }

    if (record.type === 'assistant') {
      const parts = record.message?.parts ?? [];
      const recordCallIds = precomputed.callIdsByRecord.get(record);
      for (let partIdx = 0; partIdx < parts.length; partIdx++) {
        const part = parts[partIdx]!;
        if (part.thought && typeof part.text === 'string' && part.text.length) {
          updates.push(
            buildUpdateEnvelope(
              {
                sessionUpdate: 'agent_thought_chunk',
                messageId: record.uuid,
                content: { type: 'text', text: part.text },
              },
              record,
            ),
          );
          hasConversationContent = true;
        } else if (
          !part.thought &&
          typeof part.text === 'string' &&
          part.text.length > 0
        ) {
          updates.push(
            buildUpdateEnvelope(
              {
                sessionUpdate: 'agent_message_chunk',
                messageId: record.uuid,
                content: { type: 'text', text: part.text },
              },
              record,
            ),
          );
          hasConversationContent = true;
        } else if (part.functionCall) {
          const rawCallId = part.functionCall.id;
          const callId =
            recordCallIds?.get(partIdx) ??
            rawCallId ??
            `${record.uuid}:${part.functionCall.name}:${partIdx}`;
          const toolName = part.functionCall.name;
          const rawArgs = part.functionCall.args ?? {};
          const filePath = extractToolFilePath(rawArgs);
          pendingTools.set(callId, {
            toolName,
            record,
            rawArgs,
          });
          updates.push(
            buildUpdateEnvelope(
              {
                sessionUpdate: 'tool_call',
                toolCallId: callId,
                status: 'pending',
                title: toolName,
                content: [],
                locations: filePath ? [{ path: filePath }] : [],
                kind: inferToolKind(toolName),
                rawInput: boundToolInput(rawArgs),
              },
              record,
              {
                toolName,
                ...toolSkillActivation(toolName, rawArgs),
              },
            ),
          );
          hasConversationContent = true;
        }
      }

      if (record.usageMetadata) {
        const u = record.usageMetadata;
        const usage: Record<string, number> = {
          inputTokens: u.promptTokenCount ?? 0,
          outputTokens: u.candidatesTokenCount ?? 0,
          totalTokens:
            u.totalTokenCount ??
            (u.promptTokenCount ?? 0) + (u.candidatesTokenCount ?? 0),
          ...(u.cachedContentTokenCount !== undefined
            ? { cachedReadTokens: u.cachedContentTokenCount }
            : {}),
        };
        updates.push(
          buildUpdateEnvelope(
            {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: '' },
            },
            record,
            { usage },
          ),
        );
      }
      continue;
    }

    if (record.type === 'tool_result') {
      const fnResp = record.message?.parts.find(
        (p) => p.functionResponse !== undefined,
      )?.functionResponse;
      const rawCallId = record.toolCallResult?.callId ?? fnResp?.id;
      const callId = precomputed.resultCallIdByRecord.get(record) ?? rawCallId;
      if (!callId) continue;
      const pending = pendingTools.get(callId);
      if (
        !pending &&
        (options.skipOrphanToolResults ||
          options.skipOrphanCallIds?.has(callId))
      ) {
        continue;
      }
      const toolName = pending?.toolName ?? fnResp?.name ?? 'tool';
      pendingTools.delete(callId);

      const isError = record.toolCallResult?.status === 'error';
      const rawDisplayText =
        record.toolCallResult?.resultDisplay ??
        record.toolCallResult?.error?.message ??
        '';
      const displayText = rawDisplayText
        ? boundToolResultDisplayText(rawDisplayText)
        : '';
      const rawFileDiff = !isError
        ? record.toolCallResult?.fileDiff
        : undefined;
      const boundedFileDiff = rawFileDiff
        ? boundToolResultDisplayText(rawFileDiff)
        : undefined;
      const resultFilePath =
        record.toolCallResult?.filePath ??
        (pending ? extractToolFilePath(pending.rawArgs) : undefined);
      const fallbackEditDiff =
        !isError && !boundedFileDiff && pending
          ? buildFallbackEditDiffContent(toolName, pending.rawArgs)
          : undefined;
      const contentBlocks: Array<Record<string, unknown>> = [];
      if (fallbackEditDiff) {
        contentBlocks.push(fallbackEditDiff);
      }
      if (displayText) {
        contentBlocks.push({
          type: 'content',
          content: { type: 'text', text: displayText },
        });
      }
      const rawOutput = boundedFileDiff
        ? {
            ...(resultFilePath ? { fileName: resultFilePath } : {}),
            fileDiff: boundedFileDiff,
            ...(displayText ? { returnDisplay: displayText } : {}),
          }
        : displayText || undefined;
      updates.push(
        buildUpdateEnvelope(
          {
            sessionUpdate: 'tool_call_update',
            toolCallId: callId,
            status: isError ? 'failed' : 'completed',
            content: contentBlocks,
            ...(rawOutput !== undefined ? { rawOutput } : {}),
          },
          record,
          { toolName },
        ),
      );
      hasConversationContent = true;
      continue;
    }

    if (record.type === 'system') {
      const payload = isPlainObject(record.systemPayload)
        ? record.systemPayload
        : undefined;
      if (record.subtype === 'chat_compression') {
        const info = isPlainObject(payload?.['info'])
          ? payload['info']
          : undefined;
        const originalTokenCount = info?.['originalTokenCount'];
        const newTokenCount = info?.['newTokenCount'];
        if (
          info?.['compressionStatus'] === 1 &&
          typeof originalTokenCount === 'number' &&
          Number.isInteger(originalTokenCount) &&
          originalTokenCount >= 0 &&
          typeof newTokenCount === 'number' &&
          Number.isInteger(newTokenCount) &&
          newTokenCount >= 0
        ) {
          const originalTokenCountIsEstimated =
            info['originalTokenCountIsEstimated'] === true;
          const newTokenCountIsEstimated =
            info['newTokenCountIsEstimated'] === true;
          const warning = nonEmptyString(info['warning']);
          const fromText = `${originalTokenCountIsEstimated ? '~' : ''}${originalTokenCount}`;
          const toText = `${newTokenCountIsEstimated ? '~' : ''}${newTokenCount}`;
          updates.push(
            buildUpdateEnvelope(
              {
                sessionUpdate: 'agent_message_chunk',
                content: {
                  type: 'text',
                  text:
                    `Context compressed (${fromText} -> ${toText}).` +
                    (warning ? `  \n⚠️ ${warning}` : ''),
                },
              },
              record,
              {
                [META_KEYS.discreteMessage]: true,
                source: 'chat_compression',
                contextCompression: {
                  phase: 'done',
                  originalTokenCount,
                  newTokenCount,
                  originalTokenCountIsEstimated,
                  newTokenCountIsEstimated,
                  ...(warning ? { warning } : {}),
                },
              },
            ),
          );
          hasConversationContent = true;
        }
        continue;
      }

      if (record.subtype === 'session_model' && hasConversationContent) {
        const modelId = nonEmptyString(payload?.['modelId'])?.trim();
        if (!modelId) continue;
        const previousModelId = nonEmptyString(
          payload?.['previousModelId'],
        )?.trim();
        const previousReasoningEffort = nonEmptyString(
          payload?.['previousReasoningEffort'],
        )?.trim();
        const nextReasoningEffort = nonEmptyString(
          payload?.['nextReasoningEffort'],
        )?.trim();

        if (previousModelId && previousModelId !== modelId) {
          updates.push(
            buildUpdateEnvelope(
              {
                sessionUpdate: 'agent_message_chunk',
                content: {
                  type: 'text',
                  text: `Model switched: ${modelId}`,
                },
              },
              record,
              {
                [META_KEYS.discreteMessage]: true,
                source: 'model_change',
                modelChange: {
                  previousModelId,
                  modelId,
                },
              },
            ),
          );
        }

        if (
          nextReasoningEffort &&
          nextReasoningEffort !== previousReasoningEffort
        ) {
          updates.push(
            buildUpdateEnvelope(
              {
                sessionUpdate: 'agent_message_chunk',
                content: {
                  type: 'text',
                  text: previousReasoningEffort
                    ? `Thinking Effort: ${previousReasoningEffort} → ${nextReasoningEffort}`
                    : `Thinking Effort: ${nextReasoningEffort}`,
                },
              },
              record,
              {
                [META_KEYS.discreteMessage]: true,
                source: 'reasoning_effort_change',
                reasoningEffortChange: {
                  ...(previousReasoningEffort
                    ? { previous: previousReasoningEffort }
                    : {}),
                  next: nextReasoningEffort,
                },
              },
            ),
          );
        }
      }
    }
  }

  if (options.finalizeDangling) {
    for (const [callId, pending] of pendingTools) {
      if (options.resolvedCallIds?.has(callId)) {
        continue;
      }
      updates.push(
        buildUpdateEnvelope(
          {
            sessionUpdate: 'tool_call_update',
            toolCallId: callId,
            status: 'failed',
            content: [
              {
                type: 'content',
                content: { type: 'text', text: MISSING_TOOL_RESULT_MESSAGE },
              },
            ],
          },
          pending.record,
          { toolName: pending.toolName },
        ),
      );
    }
  }

  return updates;
}

// ---------------------------------------------------------------------------
// 1. qwen/status/session/transcript
// ---------------------------------------------------------------------------

interface ParsedTranscriptParams {
  readonly sessionId: string;
  readonly cursor?: string;
  readonly atRecordId?: string;
  readonly snapshot?: string;
  readonly beforeRecordId?: string;
  readonly direction?: 'backward';
  readonly limit?: number;
  readonly flushOnly: boolean;
  readonly hideInheritedHistory?: boolean;
  readonly cwd?: string;
}

export function parseSessionTranscriptParams(
  params: Record<string, unknown>,
): ParsedTranscriptParams {
  const rawSessionId = params['sessionId'];
  if (typeof rawSessionId !== 'string' || !SESSION_ID_RE.test(rawSessionId)) {
    throw RequestError.invalidParams(undefined, 'Invalid or missing sessionId');
  }
  const sessionId = normalizeSessionId(rawSessionId);

  const cursor = params['cursor'];
  if (cursor !== undefined && typeof cursor !== 'string') {
    throw invalidCursorError('Invalid transcript cursor');
  }
  const atRecordId = params['atRecordId'];
  if (
    atRecordId !== undefined &&
    (typeof atRecordId !== 'string' || atRecordId.length === 0)
  ) {
    throw invalidTurnAnchorError('Invalid transcript turn anchor');
  }
  const snapshot = params['snapshot'];
  if (
    snapshot !== undefined &&
    (typeof snapshot !== 'string' || snapshot.length === 0)
  ) {
    throw invalidCursorError('Invalid transcript snapshot');
  }
  const beforeRecordId = params['beforeRecordId'];
  if (
    beforeRecordId !== undefined &&
    (typeof beforeRecordId !== 'string' || beforeRecordId.length === 0)
  ) {
    throw invalidTurnAnchorError('Invalid transcript record boundary');
  }
  if (
    cursor !== undefined &&
    (beforeRecordId !== undefined ||
      atRecordId !== undefined ||
      snapshot !== undefined)
  ) {
    throw RequestError.invalidParams(
      undefined,
      'Transcript cursor and record boundary are mutually exclusive',
    );
  }
  const direction = params['direction'];
  if (direction !== undefined && direction !== 'backward') {
    throw RequestError.invalidParams(undefined, 'Invalid transcript direction');
  }
  if (cursor !== undefined && direction !== undefined) {
    throw RequestError.invalidParams(
      undefined,
      'Transcript cursor and direction are mutually exclusive',
    );
  }
  if (beforeRecordId !== undefined && direction !== undefined) {
    throw RequestError.invalidParams(
      undefined,
      'Transcript record boundary and direction are mutually exclusive',
    );
  }
  if (
    atRecordId !== undefined &&
    (beforeRecordId !== undefined ||
      direction !== undefined ||
      snapshot === undefined)
  ) {
    throw RequestError.invalidParams(
      undefined,
      'Transcript turn anchor requires its snapshot and no other anchor',
    );
  }
  if (
    snapshot !== undefined &&
    atRecordId === undefined &&
    beforeRecordId === undefined
  ) {
    throw RequestError.invalidParams(
      undefined,
      'Transcript snapshot requires a record anchor',
    );
  }
  const limit = params['limit'];
  if (
    limit !== undefined &&
    (!Number.isSafeInteger(limit) ||
      (limit as number) < 1 ||
      (limit as number) > SESSION_TRANSCRIPT_MAX_LIMIT)
  ) {
    throw new RequestError(-32602, 'Invalid transcript limit', {
      errorKind: 'invalid_transcript_limit',
    });
  }
  const flushOnly = params['flushOnly'];
  if (flushOnly !== undefined && typeof flushOnly !== 'boolean') {
    throw RequestError.invalidParams(
      undefined,
      'Invalid transcript flushOnly flag',
    );
  }
  const hideInheritedHistory = params['hideInheritedHistory'];
  if (
    hideInheritedHistory !== undefined &&
    typeof hideInheritedHistory !== 'boolean'
  ) {
    throw RequestError.invalidParams(
      undefined,
      'Invalid transcript hideInheritedHistory flag',
    );
  }
  const cwd =
    typeof params['cwd'] === 'string' && params['cwd'].trim().length > 0
      ? params['cwd'].trim()
      : undefined;

  return {
    sessionId,
    ...(typeof cursor === 'string' ? { cursor } : {}),
    ...(typeof atRecordId === 'string' ? { atRecordId } : {}),
    ...(typeof snapshot === 'string' ? { snapshot } : {}),
    ...(typeof beforeRecordId === 'string' ? { beforeRecordId } : {}),
    ...(direction === 'backward' ? { direction } : {}),
    ...(typeof limit === 'number' ? { limit } : {}),
    flushOnly: flushOnly === true,
    ...(typeof hideInheritedHistory === 'boolean'
      ? { hideInheritedHistory }
      : {}),
    ...(cwd !== undefined ? { cwd } : {}),
  };
}

function selectForwardSlice(
  records: readonly ProjectedChatRecord[],
  startIndex: number,
  limit: number,
  maxBytes: number,
): { readonly start: number; readonly end: number } {
  const maxEnd = Math.min(records.length, startIndex + limit);
  let end = startIndex;
  let bytes = 0;
  while (end < maxEnd) {
    const recBytes = Buffer.byteLength(JSON.stringify(records[end]), 'utf8');
    if (end > startIndex && bytes + recBytes > maxBytes) break;
    bytes += recBytes;
    end += 1;
  }
  return { start: startIndex, end };
}

function collectOrphanToolResultCallIds(
  records: readonly ProjectedChatRecord[],
  start: number,
  end: number,
): Set<string> {
  const ownedCalls = new Set<string>();
  const orphanResults = new Set<string>();
  for (let i = start; i < end; i++) {
    const rec = records[i];
    if (!rec) continue;
    if (rec.type === 'assistant') {
      for (const part of rec.message?.parts ?? []) {
        if (part.functionCall?.id) ownedCalls.add(part.functionCall.id);
      }
    } else if (rec.type === 'tool_result') {
      const fnResp = rec.message?.parts.find(
        (p) => p.functionResponse !== undefined,
      )?.functionResponse;
      const callId = rec.toolCallResult?.callId ?? fnResp?.id;
      if (callId && !ownedCalls.has(callId)) {
        orphanResults.add(callId);
      }
    }
  }
  return orphanResults;
}

function recordOwnsCallIds(
  record: ProjectedChatRecord,
  callIds: ReadonlySet<string>,
): boolean {
  if (record.type !== 'assistant') return false;
  for (const part of record.message?.parts ?? []) {
    if (part.functionCall?.id && callIds.has(part.functionCall.id)) {
      return true;
    }
  }
  return false;
}

function selectBackwardSlice(
  records: readonly ProjectedChatRecord[],
  endExclusive: number,
  limit: number,
  maxBytes: number,
): { readonly start: number; readonly end: number } {
  const minStart = Math.max(0, endExclusive - limit);
  let start = endExclusive;
  let bytes = 0;
  while (start > minStart) {
    const candidate = start - 1;
    const recBytes = Buffer.byteLength(
      JSON.stringify(records[candidate]),
      'utf8',
    );
    if (start < endExclusive && bytes + recBytes > maxBytes) break;
    bytes += recBytes;
    start = candidate;
  }

  // If the slice begins with an orphaned tool_result, extend downward (within a
  // bounded window and byte budget matching legacy SessionTranscriptReader) to
  // pull in the owning assistant record so tool_call and tool_call_update stay
  // paired on one page.
  const orphanCallIds = collectOrphanToolResultCallIds(
    records,
    start,
    endExclusive,
  );
  if (orphanCallIds.size > 0 && start > 0) {
    const remainingOrphans = new Set(orphanCallIds);
    const pairFloor = Math.max(0, start - limit);
    let extraBytes = 0;
    let ownerIndex: number | undefined;
    for (let candidate = start - 1; candidate >= pairFloor; candidate--) {
      const rec = records[candidate];
      if (!rec) break;
      const matched = recordOwnsCallIds(rec, remainingOrphans);
      if (matched) {
        for (const part of rec.message?.parts ?? []) {
          if (part.functionCall?.id) {
            remainingOrphans.delete(part.functionCall.id);
          }
        }
        ownerIndex = candidate;
        if (remainingOrphans.size === 0) break;
      }
      // Mirror legacy budget: records between the owner and the original start
      // count against maxBytes, while the owner itself is exempt.
      const recBytes = Buffer.byteLength(JSON.stringify(rec), 'utf8');
      if (extraBytes + recBytes > maxBytes) {
        ownerIndex = undefined;
        break;
      }
      extraBytes += recBytes;
    }
    if (ownerIndex !== undefined && remainingOrphans.size === 0) {
      start = ownerIndex;
    } else {
      // Owner could not be reached within the pairing window or byte budget
      // (or was filtered out): leave leading orphan tool_results for the older
      // page without collapsing the slice to empty.
      let advancedStart = start;
      while (advancedStart < endExclusive) {
        const rec = records[advancedStart];
        if (!rec || rec.type !== 'tool_result') break;
        const fnResp = rec.message?.parts.find(
          (p) => p.functionResponse !== undefined,
        )?.functionResponse;
        const callId = rec.toolCallResult?.callId ?? fnResp?.id;
        if (!callId || !orphanCallIds.has(callId)) break;
        advancedStart += 1;
      }
      if (advancedStart < endExclusive) {
        start = advancedStart;
      }
    }
  }

  return { start, end: endExclusive };
}

export async function handleSessionTranscript(
  rawParams: BridgeSessionTranscriptPageRequest & { cwd?: string },
  host: SessionDataHost,
  secret: Buffer,
): Promise<SessionTranscriptPage> {
  const parsed = parseSessionTranscriptParams(asWireRecord(rawParams));
  const { sessionId } = parsed;

  if (parsed.flushOnly) {
    if (host.isLive(sessionId)) {
      await host.persistSessionCheckpoint(sessionId);
    }
    return { v: STATUS_SCHEMA_VERSION, sessionId, events: [], hasMore: false };
  }

  let decodedCursor: CursorTokenPayload | undefined;
  let decodedSnapshot: SnapshotTokenPayload | undefined;
  if (parsed.cursor !== undefined || parsed.snapshot !== undefined) {
    const verifySecret = resolveSigningSecret(
      sessionId,
      parsed.cwd,
      host,
      secret,
      { createIfMissing: false },
    );
    if (parsed.cursor !== undefined) {
      const token = decodeSignedToken(parsed.cursor, verifySecret);
      if (!token || token.k !== 'cursor' || token.s !== sessionId) {
        throw invalidCursorError('Invalid transcript cursor');
      }
      decodedCursor = token;
    }
    if (parsed.snapshot !== undefined) {
      const token = decodeSignedToken(parsed.snapshot, verifySecret);
      if (!token || token.k !== 'snapshot' || token.s !== sessionId) {
        throw invalidCursorError('Invalid transcript snapshot');
      }
      decodedSnapshot = token;
    }
  }

  const busyBeforeRead = isSessionBusy(host, sessionId);
  const loaded = await loadProjectedTranscript(sessionId, parsed.cwd, host, {
    flushLive:
      parsed.direction === 'backward' ||
      (parsed.beforeRecordId !== undefined && parsed.snapshot === undefined) ||
      (parsed.atRecordId !== undefined &&
        decodedSnapshot !== undefined &&
        !decodedSnapshot.g.startsWith('m:')),
  });
  if (!loaded) {
    if (parsed.cursor !== undefined || parsed.snapshot !== undefined) {
      throw snapshotUnavailableError(sessionId);
    }
    throw RequestError.resourceNotFound(`session:${sessionId}`);
  }

  if (
    decodedCursor &&
    !isSnapshotSignatureCompatible(
      decodedCursor.g,
      loaded.snapshotSignature,
      loaded.projected.records,
    )
  ) {
    throw snapshotUnavailableError(sessionId);
  }
  if (
    decodedSnapshot &&
    !isSnapshotSignatureCompatible(
      decodedSnapshot.g,
      loaded.snapshotSignature,
      loaded.projected.records,
    )
  ) {
    throw snapshotUnavailableError(sessionId);
  }

  const hideInheritedHistory =
    parsed.hideInheritedHistory ??
    host.shouldHideInheritedHistory?.(sessionId) === true;
  const allRecords = loaded.projected.records;
  const records = hideInheritedHistory
    ? allRecords.filter((record) => record.forkedFrom === undefined)
    : allRecords;
  const limit = parsed.limit ?? SESSION_TRANSCRIPT_DEFAULT_LIMIT;

  let slice: { readonly start: number; readonly end: number };
  let nextDirection: 'forward' | 'backward' = 'forward';
  let targetRecordId: string | undefined;
  let hasOlder: boolean | undefined;

  if (decodedCursor) {
    if (decodedCursor.i > records.length) {
      throw snapshotUnavailableError(sessionId);
    }
    if (decodedCursor.d === 'backward') {
      slice = selectBackwardSlice(
        records,
        decodedCursor.i,
        limit,
        SESSION_TRANSCRIPT_MAX_PAGE_BYTES,
      );
      nextDirection = 'backward';
    } else {
      slice = selectForwardSlice(
        records,
        decodedCursor.i,
        limit,
        SESSION_TRANSCRIPT_MAX_PAGE_BYTES,
      );
      nextDirection = 'forward';
    }
  } else if (parsed.atRecordId !== undefined) {
    let anchorIndex = records.findIndex(
      (record) => record.uuid === parsed.atRecordId,
    );
    let resolvedTargetRecordId = parsed.atRecordId;
    if (anchorIndex < 0 && hideInheritedHistory) {
      const rawAnchorIndex = allRecords.findIndex(
        (record) => record.uuid === parsed.atRecordId,
      );
      if (rawAnchorIndex < 0) {
        throw invalidTurnAnchorError(
          `Transcript anchor not found: ${parsed.atRecordId}`,
        );
      }
      anchorIndex = 0;
      for (let i = 0; i < rawAnchorIndex; i += 1) {
        if (allRecords[i]?.forkedFrom === undefined) {
          anchorIndex += 1;
        }
      }
      resolvedTargetRecordId = records[anchorIndex]?.uuid ?? parsed.atRecordId;
    } else if (anchorIndex < 0) {
      throw invalidTurnAnchorError(
        `Transcript anchor not found: ${parsed.atRecordId}`,
      );
    }
    slice = selectForwardSlice(
      records,
      anchorIndex,
      limit,
      SESSION_TRANSCRIPT_MAX_PAGE_BYTES,
    );
    nextDirection = 'forward';
    targetRecordId = resolvedTargetRecordId;
    hasOlder = anchorIndex > 0;
  } else if (parsed.beforeRecordId !== undefined) {
    let anchorIndex = records.findIndex(
      (record) => record.uuid === parsed.beforeRecordId,
    );
    if (anchorIndex < 0 && hideInheritedHistory) {
      const rawAnchorIndex = allRecords.findIndex(
        (record) => record.uuid === parsed.beforeRecordId,
      );
      if (rawAnchorIndex < 0) {
        throw invalidTurnAnchorError(
          `Transcript boundary not found: ${parsed.beforeRecordId}`,
        );
      }
      anchorIndex = 0;
      for (let i = 0; i < rawAnchorIndex; i += 1) {
        if (allRecords[i]?.forkedFrom === undefined) {
          anchorIndex += 1;
        }
      }
    } else if (anchorIndex < 0) {
      throw invalidTurnAnchorError(
        `Transcript boundary not found: ${parsed.beforeRecordId}`,
      );
    }
    slice = selectBackwardSlice(
      records,
      anchorIndex,
      limit,
      SESSION_TRANSCRIPT_MAX_PAGE_BYTES,
    );
    nextDirection = 'backward';
  } else if (parsed.direction === 'backward') {
    slice = selectBackwardSlice(
      records,
      records.length,
      limit,
      SESSION_TRANSCRIPT_MAX_PAGE_BYTES,
    );
    nextDirection = 'backward';
  } else {
    slice = selectForwardSlice(
      records,
      0,
      limit,
      SESSION_TRANSCRIPT_MAX_PAGE_BYTES,
    );
    nextDirection = 'forward';
  }

  const precomputedCallIds = allocateToolCallIdsForRecords(records);
  const pageRecords = records.slice(slice.start, slice.end);
  const rawHasMore =
    nextDirection === 'backward' ? slice.start > 0 : slice.end < records.length;
  const hasMore = loaded.projected.complete ? rawHasMore : false;
  const finalizeDangling =
    loaded.projected.complete &&
    !busyBeforeRead &&
    !isSessionBusy(host, sessionId);

  const resolvedCallIds =
    finalizeDangling && slice.end < records.length
      ? collectResolvedToolCallIds(records, slice.end, precomputedCallIds)
      : undefined;

  const initialHasConversationContent =
    slice.start > 0 &&
    records
      .slice(0, slice.start)
      .some(
        (record) =>
          record.type === 'user' ||
          record.type === 'assistant' ||
          record.type === 'tool_result' ||
          (record.type === 'system' && record.subtype === 'chat_compression'),
      );

  const unownedOrphanCallIds = new Set<string>();
  const pageOwnedCallIds = new Set<string>();
  for (let i = slice.start; i < slice.end; i += 1) {
    const rec = records[i];
    if (!rec) continue;
    if (rec.type === 'assistant') {
      const ids = precomputedCallIds.callIdsByRecord.get(rec);
      if (ids) {
        for (const id of ids.values()) {
          if (id) pageOwnedCallIds.add(id);
        }
      }
    } else if (rec.type === 'tool_result') {
      const fnResp = rec.message?.parts.find(
        (p) => p.functionResponse !== undefined,
      )?.functionResponse;
      const callId =
        precomputedCallIds.resultCallIdByRecord.get(rec) ??
        rec.toolCallResult?.callId ??
        fnResp?.id;
      if (callId && !pageOwnedCallIds.has(callId)) {
        unownedOrphanCallIds.add(callId);
      }
    }
  }
  if (unownedOrphanCallIds.size > 0 && slice.start > 0) {
    for (let i = 0; i < slice.start; i += 1) {
      const rec = records[i];
      if (!rec || rec.type !== 'assistant') continue;
      const ids = precomputedCallIds.callIdsByRecord.get(rec);
      if (ids) {
        for (const id of ids.values()) {
          if (id) unownedOrphanCallIds.delete(id);
        }
      }
      if (unownedOrphanCallIds.size === 0) break;
    }
  }

  const updates = projectRecordsToSessionUpdates(pageRecords, {
    finalizeDangling,
    precomputedCallIds,
    initialHasConversationContent,
    ...(unownedOrphanCallIds.size > 0
      ? { skipOrphanCallIds: unownedOrphanCallIds }
      : {}),
    ...(resolvedCallIds ? { resolvedCallIds } : {}),
  });

  const events = updates.map((update) => ({
    v: STATUS_SCHEMA_VERSION,
    type: 'session_update' as const,
    data: update,
  }));
  const pageBytes = Buffer.byteLength(JSON.stringify(events), 'utf8');
  if (pageBytes > SESSION_TRANSCRIPT_MAX_EXPANDED_PAGE_BYTES) {
    throw new RequestError(
      -32012,
      `Transcript page for session ${sessionId} exceeds maximum size`,
      {
        errorKind: 'transcript_page_too_large',
        sessionId,
        pageBytes,
        maxBytes: SESSION_TRANSCRIPT_MAX_EXPANDED_PAGE_BYTES,
      },
    );
  }

  const nextCursor = hasMore
    ? encodeSignedToken(
        {
          v: 1,
          k: 'cursor',
          s: sessionId,
          g: loaded.snapshotSignature,
          d: nextDirection,
          i: nextDirection === 'backward' ? slice.start : slice.end,
        },
        resolveSigningSecret(sessionId, parsed.cwd, host, secret, {
          createIfMissing: true,
        }),
      )
    : undefined;

  return {
    v: STATUS_SCHEMA_VERSION,
    sessionId,
    events,
    ...(nextCursor !== undefined ? { nextCursor } : {}),
    hasMore,
    startTime: loaded.startTime,
    lastUpdated: loaded.lastUpdated,
    ...(loaded.projected.complete
      ? {}
      : {
          partial: true as const,
          replayError: 'Transcript file ended unexpectedly',
        }),
    ...(targetRecordId !== undefined ? { targetRecordId } : {}),
    ...(hasOlder !== undefined ? { hasOlder } : {}),
  };
}

// ---------------------------------------------------------------------------
// 2. qwen/status/session/turn_index
// ---------------------------------------------------------------------------

export type SessionTurnIndexEntry = BridgeSessionTurnIndexEntry;

function compactPreviewText(text: string, maxCodePoints: number): string {
  const compacted = text.replace(/\s+/gu, ' ').trim();
  let index = 0;
  let count = 0;
  let cut = 0;
  while (index < compacted.length) {
    if (count === maxCodePoints - 1) cut = index;
    index += compacted.codePointAt(index)! > 0xffff ? 2 : 1;
    count += 1;
    if (count > maxCodePoints) break;
  }
  if (count <= maxCodePoints) return compacted;
  return `${compacted.slice(0, cut)}…`;
}

function summarizeParts(
  parts: readonly ProjectedPart[] | undefined,
  options: { readonly unwrapUserPrompt?: boolean } = {},
): string {
  if (!parts) return '';
  const texts: string[] = [];
  for (const part of parts) {
    if (!part.thought && typeof part.text === 'string') {
      const normalized = options.unwrapUserPrompt
        ? getDisplayablePromptText(part.text)
        : part.text.trim();
      if (normalized) texts.push(normalized);
    }
  }
  const joined = texts.join(' ');
  return compactPreviewText(joined, TURN_PREVIEW_MAX_CHARS);
}

export function extractTurnIndexEntries(
  records: readonly ProjectedChatRecord[],
): SessionTurnIndexEntry[] {
  const turns: Array<{
    turnId: string;
    promptId?: string;
    timestamp?: string;
    label: string;
    detail?: string;
  }> = [];

  for (const record of records) {
    if (record.type === 'user') {
      const parts = projectUserPartsForDisplay(record);
      const hasImage = parts.some(
        (part) =>
          part.inlineData !== undefined &&
          part.inlineData.mimeType.startsWith('image/'),
      );
      const rawTexts = parts
        .filter((part) => !part.thought && typeof part.text === 'string')
        .map((part) => part.text!.trim())
        .filter((t) => t.length > 0);
      if (
        !hasImage &&
        rawTexts.length > 0 &&
        isSyntheticPromptText(rawTexts.join('\n'))
      ) {
        continue;
      }
      const text = summarizeParts(parts, { unwrapUserPrompt: true });
      if (!text && !hasImage) {
        continue;
      }
      const label = text || '[Image]';
      const promptId = record.daemonPromptId ?? record.uuid;
      turns.push({
        turnId: record.uuid,
        ...(promptId ? { promptId } : {}),
        ...(record.timestamp ? { timestamp: record.timestamp } : {}),
        label,
      });
      continue;
    }

    if (record.type === 'assistant' && turns.length > 0) {
      const detail = summarizeParts(record.message?.parts);
      if (detail) {
        turns[turns.length - 1]!.detail = detail;
      }
    }
  }

  return turns.map((turn, ordinal) => ({
    ordinal,
    turnId: turn.turnId,
    kind: 'prompt' as const,
    ...(turn.promptId ? { promptId: turn.promptId } : {}),
    ...(turn.timestamp ? { timestamp: turn.timestamp } : {}),
    label: turn.label,
    ...(turn.detail ? { detail: turn.detail } : {}),
  }));
}

export async function handleSessionTurnIndex(
  rawParams: BridgeSessionTurnIndexPageRequest & { cwd?: string },
  host: SessionDataHost,
  secret: Buffer,
): Promise<BridgeSessionTurnIndexPage> {
  const params = asWireRecord(rawParams);
  const rawSessionId = params['sessionId'];
  if (typeof rawSessionId !== 'string' || !SESSION_ID_RE.test(rawSessionId)) {
    throw RequestError.invalidParams(undefined, 'Invalid or missing sessionId');
  }
  const sessionId = normalizeSessionId(rawSessionId);

  const rawSnapshot = params['snapshot'];
  if (
    rawSnapshot !== undefined &&
    (typeof rawSnapshot !== 'string' || rawSnapshot.length === 0)
  ) {
    throw invalidCursorError('Invalid transcript snapshot');
  }
  const rawStart = params['start'];
  if (
    rawStart !== undefined &&
    (!Number.isSafeInteger(rawStart) ||
      (rawStart as number) < 0 ||
      rawSnapshot === undefined)
  ) {
    throw RequestError.invalidParams(
      undefined,
      'Invalid transcript turn index start',
    );
  }
  const rawLimit = params['limit'];
  if (
    rawLimit !== undefined &&
    (!Number.isSafeInteger(rawLimit) ||
      (rawLimit as number) < 1 ||
      (rawLimit as number) > SESSION_TRANSCRIPT_MAX_LIMIT)
  ) {
    throw new RequestError(-32602, 'Invalid transcript limit', {
      errorKind: 'invalid_transcript_limit',
    });
  }
  const cwd =
    typeof params['cwd'] === 'string' && params['cwd'].trim().length > 0
      ? params['cwd'].trim()
      : undefined;

  let decodedSnapshot: SnapshotTokenPayload | undefined;
  if (rawSnapshot !== undefined) {
    const verifySecret = resolveSigningSecret(sessionId, cwd, host, secret, {
      createIfMissing: false,
    });
    const token = decodeSignedToken(rawSnapshot, verifySecret);
    if (!token || token.k !== 'snapshot' || token.s !== sessionId) {
      throw invalidCursorError('Invalid transcript snapshot');
    }
    decodedSnapshot = token;
  }

  const loaded = await loadProjectedTranscript(sessionId, cwd, host, {
    flushLive: rawSnapshot === undefined,
  });
  if (!loaded) {
    if (rawSnapshot !== undefined) {
      throw snapshotUnavailableError(sessionId);
    }
    throw RequestError.resourceNotFound(`session:${sessionId}`);
  }

  if (
    decodedSnapshot &&
    !isSnapshotSignatureCompatible(
      decodedSnapshot.g,
      loaded.snapshotSignature,
      loaded.projected.records,
    )
  ) {
    throw snapshotUnavailableError(sessionId);
  }

  const hideInheritedHistory =
    host.shouldHideInheritedHistory?.(sessionId) === true;
  const visibleRecords = hideInheritedHistory
    ? loaded.projected.records.filter(
        (record) => record.forkedFrom === undefined,
      )
    : loaded.projected.records;
  const allTurns = extractTurnIndexEntries(visibleRecords);
  const limit =
    typeof rawLimit === 'number' ? rawLimit : SESSION_TRANSCRIPT_DEFAULT_LIMIT;
  // Match legacy SessionTranscriptReader.readTurnIndexPage: omitting `start`
  // returns the trailing window of newest turns.
  const start =
    typeof rawStart === 'number'
      ? rawStart
      : Math.max(0, allTurns.length - Math.min(limit, allTurns.length));
  if (start > allTurns.length) {
    throw invalidCursorError('Invalid transcript turn index start');
  }
  const turns = allTurns.slice(start, start + limit);
  const snapshot =
    rawSnapshot ??
    encodeSignedToken(
      {
        v: 1,
        k: 'snapshot',
        s: sessionId,
        g: loaded.snapshotSignature,
      },
      resolveSigningSecret(sessionId, cwd, host, secret, {
        createIfMissing: true,
      }),
    );

  return {
    v: STATUS_SCHEMA_VERSION,
    sessionId,
    snapshot,
    totalTurns: allTurns.length,
    start,
    turns,
    startTime: loaded.startTime,
    lastUpdated: loaded.lastUpdated,
  };
}

// ---------------------------------------------------------------------------
// 3. qwen/status/session/rewind_snapshots
// ---------------------------------------------------------------------------

function extractLiveUserPromptIndices(
  messages: readonly unknown[],
): Map<string, number> {
  const indexByMessageId = new Map<string, number>();
  let turnIndex = 0;
  for (const raw of messages) {
    if (!isHumanUserPromptMessage(raw)) continue;
    const uuid = nonEmptyString(raw['uuid']);
    if (uuid && !indexByMessageId.has(uuid)) {
      indexByMessageId.set(uuid, turnIndex);
    }
    turnIndex += 1;
  }
  return indexByMessageId;
}

export async function handleSessionRewindSnapshots(
  rawParams: { sessionId: string },
  host: SessionDataHost,
): Promise<{ snapshots: RewindSnapshotInfo[] }> {
  const params = asWireRecord(rawParams);
  const rawSessionId = params['sessionId'];
  if (typeof rawSessionId !== 'string' || !SESSION_ID_RE.test(rawSessionId)) {
    throw RequestError.invalidParams(undefined, 'Invalid or missing sessionId');
  }
  const sessionId = normalizeSessionId(rawSessionId);
  if (!host.isLive(sessionId)) {
    throw RequestError.invalidParams(
      undefined,
      `Session not found for id: ${sessionId}`,
    );
  }

  const fileHistory = host.getFileHistoryManager(sessionId);
  if (!fileHistory) {
    return { snapshots: [] };
  }

  const rawSnapshots = fileHistory.getSnapshots();
  if (rawSnapshots.length === 0) {
    return { snapshots: [] };
  }

  const loaded = await loadProjectedTranscript(sessionId, undefined, host, {
    flushLive: false,
  });
  const userTurnIndexById = new Map<string, number>();
  if (loaded) {
    for (const turn of extractTurnIndexEntries(loaded.projected.records)) {
      const key = turn.promptId ?? turn.turnId;
      if (key && !userTurnIndexById.has(key)) {
        userTurnIndexById.set(key, turn.ordinal);
      }
    }
  }
  if (userTurnIndexById.size === 0) {
    for (const [id, ordinal] of extractLiveUserPromptIndices(
      host.getLiveMessages(sessionId),
    )) {
      userTurnIndexById.set(id, ordinal);
    }
  }

  // Deduplicate by messageId keeping the latest snapshot (matches
  // FileHistoryManager.getDiffStats's `findLast` semantics) while preserving
  // chronological order.
  const latestByMessageId = new Map<
    string,
    { readonly messageId: string; readonly timestamp: Date }
  >();
  for (const snapshot of rawSnapshots) {
    if (!snapshot.messageId) continue;
    if (
      userTurnIndexById.size > 0 &&
      !userTurnIndexById.has(snapshot.messageId)
    ) {
      continue;
    }
    latestByMessageId.set(snapshot.messageId, snapshot);
  }

  const ordered = [...latestByMessageId.values()];
  const snapshots = await mapWithConcurrency(
    ordered,
    MAX_DIFF_STATS_CONCURRENCY,
    async (snapshot, idx) => {
      const stats = await fileHistory.getDiffStats(snapshot.messageId);
      const turnIndex = userTurnIndexById.get(snapshot.messageId) ?? idx;
      const timestamp =
        snapshot.timestamp instanceof Date &&
        Number.isFinite(snapshot.timestamp.getTime())
          ? snapshot.timestamp.toISOString()
          : new Date(0).toISOString();
      return {
        promptId: snapshot.messageId,
        daemonPromptId: snapshot.messageId,
        turnIndex,
        timestamp,
        diffStats: {
          filesChanged: stats?.filesChanged?.length ?? 0,
          insertions: stats?.insertions ?? 0,
          deletions: stats?.deletions ?? 0,
        },
      };
    },
  );

  return { snapshots };
}

// ---------------------------------------------------------------------------
// 4. qwen/status/session/stats
// ---------------------------------------------------------------------------

interface MutableModelStats {
  api: {
    totalRequests: number;
    totalErrors: number;
    totalLatencyMs: number;
  };
  tokens: {
    prompt: number;
    candidates: number;
    total: number;
    cached: number;
    thoughts: number;
  };
}

interface MutableToolStats {
  count: number;
  success: number;
  fail: number;
  durationMs: number;
  decisions: {
    accept: number;
    reject: number;
    modify: number;
    auto_accept: number;
  };
}

interface MutableSkillStats {
  count: number;
  success: number;
  fail: number;
}

function defineOwnProp<T>(
  record: Record<string, T>,
  key: string,
  value: T,
): void {
  Object.defineProperty(record, key, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  });
}

function getOrCreateOwn<T>(
  record: Record<string, T>,
  key: string,
  factory: () => T,
): T {
  if (!Object.hasOwn(record, key)) {
    defineOwnProp(record, key, factory());
  }
  return record[key]!;
}

function countContentLines(content: string): number {
  if (content.length === 0) return 0;
  const lineCount = content.split('\n').length;
  return content.endsWith('\n') ? lineCount - 1 : lineCount;
}

function countFileDiffLines(value: unknown): {
  added: number;
  removed: number;
} {
  let added = 0;
  let removed = 0;
  const items = Array.isArray(value) ? value : [value];
  for (const item of items) {
    if (!isPlainObject(item)) continue;
    const patch = item['structuredPatch'];
    if (Array.isArray(patch) && patch.length > 0) {
      for (const hunk of patch) {
        if (!isPlainObject(hunk) || !Array.isArray(hunk['lines'])) continue;
        for (const line of hunk['lines']) {
          if (typeof line !== 'string') continue;
          if (line.startsWith('+')) {
            added += 1;
          } else if (line.startsWith('-')) {
            removed += 1;
          }
        }
      }
      continue;
    }

    // Write tool create results carry type:'create', structuredPatch:[],
    // originalFile:null|'', and the full content string.
    if (
      item['type'] === 'create' &&
      typeof item['content'] === 'string' &&
      (item['originalFile'] === null ||
        item['originalFile'] === undefined ||
        item['originalFile'] === '')
    ) {
      added += countContentLines(item['content']);
      continue;
    }

    // Compact persisted file-edit results carry { success, additions, deletions }
    // without structuredPatch after reload from disk.
    if (
      !Array.isArray(patch) &&
      item['success'] === true &&
      (item['additions'] !== undefined || item['deletions'] !== undefined)
    ) {
      added += finiteNonNegative(item['additions']) ?? 0;
      removed += finiteNonNegative(item['deletions']) ?? 0;
    }
  }
  return { added, removed };
}

export function buildSessionStatsFromMessages(params: {
  readonly sessionId: string;
  readonly workspaceCwd: string;
  readonly messages: readonly unknown[];
  readonly runtimeStats: SessionRuntimeStatsSnapshot;
  readonly now?: number;
}): ServeSessionStatsStatus {
  const now = params.now ?? Date.now();
  const messages = params.messages;
  const models: Record<string, MutableModelStats> = {};
  const toolsByName: Record<string, MutableToolStats> = {};
  const skillsByName: Record<string, MutableSkillStats> = {};

  let promptCount = 0;
  let totalToolCalls = 0;
  let totalToolSuccess = 0;
  let totalToolFail = 0;
  let totalSkillCalls = 0;
  let totalSkillSuccess = 0;
  let totalSkillFail = 0;
  let totalLinesAdded = 0;
  let totalLinesRemoved = 0;
  let earliestTimestampMs: number | undefined;

  // Deduplicate per-block assistant messages sharing the same provider response
  // id so multi-block replies (thinking + text + tool_use) count once.
  const assistantUsageByResponseId = new Map<
    string,
    {
      model: string;
      isError: boolean;
      prompt: number;
      candidates: number;
      cached: number;
      thoughts: number;
      total: number;
    }
  >();
  const pendingTools = new Map<
    string,
    { readonly toolName: string; readonly skillName?: string }
  >();

  let fallbackRealModel: string | undefined;
  for (const raw of messages) {
    if (
      !isPlainObject(raw) ||
      raw['type'] !== 'assistant' ||
      raw['isSidechain'] === true
    ) {
      continue;
    }
    const inner = isPlainObject(raw['message']) ? raw['message'] : undefined;
    const candidate = nonEmptyString(inner?.['model']);
    if (candidate && candidate !== SYNTHETIC_MODEL) {
      fallbackRealModel = candidate;
      break;
    }
  }
  if (!fallbackRealModel) {
    for (const model of params.runtimeStats.apiLatencyMsByModel.keys()) {
      if (model !== SYNTHETIC_MODEL) {
        fallbackRealModel = model;
        break;
      }
    }
  }
  if (!fallbackRealModel) {
    for (const model of params.runtimeStats.apiErrorsByModel.keys()) {
      if (model !== SYNTHETIC_MODEL) {
        fallbackRealModel = model;
        break;
      }
    }
  }

  let lastRealModel: string | undefined;
  const persistedErrorIds = new Set<string>();
  const runtimeErrorModelById = params.runtimeStats.apiErrorModelById;

  for (let i = 0; i < messages.length; i++) {
    const raw = messages[i];
    if (!isPlainObject(raw) || raw['isSidechain'] === true) continue;

    const ts = toEpochMs(nonEmptyString(raw['timestamp']));
    if (
      ts !== undefined &&
      (earliestTimestampMs === undefined || ts < earliestTimestampMs)
    ) {
      earliestTimestampMs = ts;
    }

    if (raw['type'] === 'user') {
      const inner = isPlainObject(raw['message']) ? raw['message'] : undefined;
      const content = inner?.['content'];
      if (isHumanUserPromptMessage(raw)) {
        promptCount += 1;
      }

      const patchDelta = countFileDiffLines(raw['toolUseResult']);
      totalLinesAdded += patchDelta.added;
      totalLinesRemoved += patchDelta.removed;

      const rawDenialKind = raw['toolDenialKind'];
      if (Array.isArray(content)) {
        let resultIdx = 0;
        for (const block of content) {
          if (!isPlainObject(block) || block['type'] !== 'tool_result') {
            continue;
          }
          const denialKind = Array.isArray(rawDenialKind)
            ? rawDenialKind[resultIdx]
            : rawDenialKind;
          resultIdx += 1;

          const callId = nonEmptyString(block['tool_use_id']);
          if (!callId) continue;
          const pending = pendingTools.get(callId);
          if (!pending) continue;
          pendingTools.delete(callId);

          const isError = block['is_error'] === true;
          const toolEntry = toolsByName[pending.toolName];
          if (toolEntry) {
            if (isError) {
              totalToolFail += 1;
              toolEntry.fail += 1;
            } else {
              totalToolSuccess += 1;
              toolEntry.success += 1;
            }
            if (
              typeof denialKind === 'string' &&
              PERMISSION_DENIAL_KINDS.has(denialKind)
            ) {
              toolEntry.decisions.reject += 1;
            }
          }
          if (pending.skillName) {
            const skillEntry = skillsByName[pending.skillName];
            if (skillEntry) {
              if (isError) {
                totalSkillFail += 1;
                skillEntry.fail += 1;
              } else {
                totalSkillSuccess += 1;
                skillEntry.success += 1;
              }
            }
          }
        }
      }
      continue;
    }

    if (raw['type'] === 'assistant') {
      const inner = isPlainObject(raw['message']) ? raw['message'] : undefined;
      if (!inner) continue;
      const rawModel = nonEmptyString(inner['model']);
      const isSynthetic = rawModel === SYNTHETIC_MODEL;
      const isApiError =
        raw['isApiErrorMessage'] === true ||
        raw['error'] !== undefined ||
        isSynthetic;
      if (rawModel && !isSynthetic) {
        lastRealModel = rawModel;
      }
      const errorKey = isApiError
        ? (nonEmptyString(inner['id']) ?? nonEmptyString(raw['uuid']))
        : undefined;
      if (errorKey) persistedErrorIds.add(errorKey);
      const runtimeAttributedModel = errorKey
        ? runtimeErrorModelById?.get(errorKey)
        : undefined;
      const model =
        (!isSynthetic ? rawModel : undefined) ??
        runtimeAttributedModel ??
        lastRealModel ??
        fallbackRealModel ??
        (isSynthetic ? undefined : 'unknown');
      const responseKey =
        nonEmptyString(inner['id']) ??
        nonEmptyString(raw['responseGroupId']) ??
        nonEmptyString(raw['uuid']) ??
        `assistant:${i}`;

      const usage = isPlainObject(inner['usage']) ? inner['usage'] : undefined;
      const inputTokens = finiteNonNegative(usage?.['input_tokens']) ?? 0;
      const outputTokens = finiteNonNegative(usage?.['output_tokens']) ?? 0;
      const cachedTokens =
        finiteNonNegative(usage?.['cache_read_input_tokens']) ?? 0;
      const thoughtsTokens = finiteNonNegative(usage?.['thinking_tokens']) ?? 0;
      const totalTokens =
        finiteNonNegative(usage?.['total_tokens']) ??
        inputTokens + outputTokens + thoughtsTokens;

      if (model) {
        const existing = assistantUsageByResponseId.get(responseKey);
        if (!existing) {
          assistantUsageByResponseId.set(responseKey, {
            model,
            isError: isApiError,
            prompt: inputTokens,
            candidates: outputTokens,
            cached: cachedTokens,
            thoughts: thoughtsTokens,
            total: totalTokens,
          });
        } else {
          existing.isError = existing.isError || isApiError;
          existing.prompt = Math.max(existing.prompt, inputTokens);
          existing.candidates = Math.max(existing.candidates, outputTokens);
          existing.cached = Math.max(existing.cached, cachedTokens);
          existing.thoughts = Math.max(existing.thoughts, thoughtsTokens);
          existing.total = Math.max(existing.total, totalTokens);
        }
      }

      const content = inner['content'];
      if (Array.isArray(content)) {
        for (const block of content) {
          if (!isPlainObject(block) || block['type'] !== 'tool_use') continue;
          const callId = nonEmptyString(block['id']);
          const toolName = nonEmptyString(block['name']);
          if (!toolName) continue;

          totalToolCalls += 1;
          const toolEntry = getOrCreateOwn(toolsByName, toolName, () => ({
            count: 0,
            success: 0,
            fail: 0,
            durationMs: 0,
            decisions: { accept: 0, reject: 0, modify: 0, auto_accept: 0 },
          }));
          toolEntry.count += 1;

          let skillName: string | undefined;
          if (toolName === SKILL_TOOL_NAME && isPlainObject(block['input'])) {
            skillName =
              nonEmptyString(block['input']['skill']) ??
              nonEmptyString(block['input']['name']);
            if (skillName) {
              totalSkillCalls += 1;
              const skillEntry = getOrCreateOwn(
                skillsByName,
                skillName,
                () => ({ count: 0, success: 0, fail: 0 }),
              );
              skillEntry.count += 1;
            }
          }

          if (callId) {
            pendingTools.set(callId, {
              toolName,
              ...(skillName ? { skillName } : {}),
            });
          }
        }
      }
    }
  }

  for (const entry of assistantUsageByResponseId.values()) {
    const m = getOrCreateOwn(models, entry.model, () => ({
      api: { totalRequests: 0, totalErrors: 0, totalLatencyMs: 0 },
      tokens: { prompt: 0, candidates: 0, total: 0, cached: 0, thoughts: 0 },
    }));
    m.api.totalRequests += 1;
    if (entry.isError) m.api.totalErrors += 1;
    m.tokens.prompt += entry.prompt;
    m.tokens.candidates += entry.candidates;
    m.tokens.cached += entry.cached;
    m.tokens.thoughts += entry.thoughts;
    m.tokens.total += entry.total;
  }

  for (const [model, latencyMs] of params.runtimeStats.apiLatencyMsByModel) {
    if (model === SYNTHETIC_MODEL || latencyMs <= 0) continue;
    const m = getOrCreateOwn(models, model, () => ({
      api: { totalRequests: 0, totalErrors: 0, totalLatencyMs: 0 },
      tokens: { prompt: 0, candidates: 0, total: 0, cached: 0, thoughts: 0 },
    }));
    m.api.totalLatencyMs += latencyMs;
  }
  if (runtimeErrorModelById && runtimeErrorModelById.size > 0) {
    const idAttributedByModel = new Map<string, number>();
    for (const [errorId, model] of runtimeErrorModelById) {
      if (model === SYNTHETIC_MODEL) continue;
      addMapCount(idAttributedByModel, model, 1);
      if (persistedErrorIds.has(errorId)) continue;
      const m = getOrCreateOwn(models, model, () => ({
        api: { totalRequests: 0, totalErrors: 0, totalLatencyMs: 0 },
        tokens: { prompt: 0, candidates: 0, total: 0, cached: 0, thoughts: 0 },
      }));
      m.api.totalErrors += 1;
      m.api.totalRequests += 1;
    }
    // Also reconcile any keyless runtime errors not tracked in apiErrorModelById.
    for (const [model, errCount] of params.runtimeStats.apiErrorsByModel) {
      if (model === SYNTHETIC_MODEL || errCount <= 0) continue;
      const keyless = errCount - (idAttributedByModel.get(model) ?? 0);
      if (keyless <= 0) continue;
      const m = getOrCreateOwn(models, model, () => ({
        api: { totalRequests: 0, totalErrors: 0, totalLatencyMs: 0 },
        tokens: { prompt: 0, candidates: 0, total: 0, cached: 0, thoughts: 0 },
      }));
      m.api.totalErrors += keyless;
      m.api.totalRequests += keyless;
    }
  } else {
    for (const [model, errCount] of params.runtimeStats.apiErrorsByModel) {
      if (model === SYNTHETIC_MODEL || errCount <= 0) continue;
      if (Object.hasOwn(models, model)) {
        const unpersistedErrors = errCount - models[model]!.api.totalErrors;
        if (unpersistedErrors > 0) {
          models[model]!.api.totalErrors += unpersistedErrors;
          models[model]!.api.totalRequests += unpersistedErrors;
        }
      } else {
        defineOwnProp(models, model, {
          api: {
            totalRequests: errCount,
            totalErrors: errCount,
            totalLatencyMs: 0,
          },
          tokens: {
            prompt: 0,
            candidates: 0,
            total: 0,
            cached: 0,
            thoughts: 0,
          },
        });
      }
    }
  }

  let totalToolDurationMs = 0;
  for (const [toolName, durationMs] of params.runtimeStats
    .toolDurationMsByName) {
    if (durationMs <= 0) continue;
    const toolEntry = getOrCreateOwn(toolsByName, toolName, () => ({
      count: 0,
      success: 0,
      fail: 0,
      durationMs: 0,
      decisions: { accept: 0, reject: 0, modify: 0, auto_accept: 0 },
    }));
    toolEntry.durationMs += durationMs;
    totalToolDurationMs += durationMs;
  }

  const runtimeStart = params.runtimeStats.sessionStartTimeMs;
  const sessionStartTimeMs =
    runtimeStart !== undefined && earliestTimestampMs !== undefined
      ? Math.min(runtimeStart, earliestTimestampMs)
      : (runtimeStart ?? earliestTimestampMs ?? now);

  return {
    v: STATUS_SCHEMA_VERSION,
    sessionId: params.sessionId,
    workspaceCwd: params.workspaceCwd,
    sessionStartTimeMs,
    durationMs: Math.max(0, now - sessionStartTimeMs),
    promptCount,
    models,
    sources: [],
    tools: {
      totalCalls: totalToolCalls,
      totalSuccess: totalToolSuccess,
      totalFail: totalToolFail,
      totalDurationMs: totalToolDurationMs,
      byName: toolsByName,
    },
    files: {
      totalLinesAdded,
      totalLinesRemoved,
    },
    skills: {
      totalCalls: totalSkillCalls,
      totalSuccess: totalSkillSuccess,
      totalFail: totalSkillFail,
      byName: skillsByName,
    },
  };
}

function mergeDiskAndLiveEntry(
  disk: Record<string, unknown>,
  live: Record<string, unknown>,
): Record<string, unknown> {
  const diskMsg = isPlainObject(disk['message']) ? disk['message'] : undefined;
  const liveMsg = isPlainObject(live['message']) ? live['message'] : undefined;
  let mergedMessage: unknown = live['message'] ?? disk['message'];
  if (diskMsg && liveMsg) {
    mergedMessage = {
      ...diskMsg,
      ...liveMsg,
      ...(liveMsg['usage'] !== undefined
        ? { usage: liveMsg['usage'] }
        : diskMsg['usage'] !== undefined
          ? { usage: diskMsg['usage'] }
          : {}),
    };
  }
  return {
    ...disk,
    ...live,
    ...(nonEmptyString(live['timestamp'])
      ? { timestamp: live['timestamp'] }
      : nonEmptyString(disk['timestamp'])
        ? { timestamp: disk['timestamp'] }
        : {}),
    ...(mergedMessage !== undefined ? { message: mergedMessage } : {}),
    ...(live['toolUseResult'] !== undefined
      ? { toolUseResult: live['toolUseResult'] }
      : {}),
  };
}

function mergeDiskAndLiveMessages(
  diskEntries: readonly unknown[] | undefined,
  liveMessages: readonly unknown[],
): readonly unknown[] {
  if (!diskEntries || diskEntries.length === 0) return liveMessages;
  if (liveMessages.length === 0) return diskEntries;
  const liveByUuid = new Map<string, Record<string, unknown>>();
  for (const msg of liveMessages) {
    if (!isPlainObject(msg)) continue;
    const uuid = nonEmptyString(msg['uuid']);
    if (uuid) liveByUuid.set(uuid, msg);
  }
  const mergedUuids = new Set<string>();
  const merged: unknown[] = [];
  for (const entry of diskEntries) {
    if (!isPlainObject(entry)) {
      merged.push(entry);
      continue;
    }
    const uuid = nonEmptyString(entry['uuid']);
    const liveMatch = uuid ? liveByUuid.get(uuid) : undefined;
    if (uuid && liveMatch) {
      merged.push(mergeDiskAndLiveEntry(entry, liveMatch));
      mergedUuids.add(uuid);
    } else {
      merged.push(entry);
      if (uuid) mergedUuids.add(uuid);
    }
  }
  for (const msg of liveMessages) {
    if (!isPlainObject(msg)) continue;
    const uuid = nonEmptyString(msg['uuid']);
    if (uuid && mergedUuids.has(uuid)) continue;
    if (uuid) mergedUuids.add(uuid);
    merged.push(msg);
  }
  return merged;
}

export async function handleSessionStats(
  rawParams: { sessionId: string },
  host: SessionDataHost,
): Promise<ServeSessionStatsStatus> {
  const params = asWireRecord(rawParams);
  const rawSessionId = params['sessionId'];
  if (typeof rawSessionId !== 'string' || !SESSION_ID_RE.test(rawSessionId)) {
    throw RequestError.invalidParams(undefined, 'Invalid or missing sessionId');
  }
  const sessionId = normalizeSessionId(rawSessionId);
  if (!host.isLive(sessionId)) {
    throw RequestError.invalidParams(
      undefined,
      `Session not found: ${sessionId}`,
    );
  }

  const workspaceCwd =
    host.getSessionWorkspaceCwd(sessionId) ?? host.getDefaultWorkspaceCwd();
  const filePath = resolveTranscriptFilePath(sessionId, undefined, host);
  const diskLoaded = await readDiskTranscript(
    sessionId,
    filePath,
    workspaceCwd,
  );
  const messages = mergeDiskAndLiveMessages(
    diskLoaded?.activeRawEntries,
    host.getLiveMessages(sessionId),
  );
  return buildSessionStatsFromMessages({
    sessionId,
    workspaceCwd,
    messages,
    runtimeStats: host.getSessionRuntimeStats(sessionId),
  });
}

export const LOAD_REPLAY_RESPONSE_OVERHEAD_BYTES = 16 * 1024;

export interface LoadReplayPayload {
  readonly v: typeof LOAD_REPLAY_VERSION;
  readonly updates: SessionUpdate[];
  readonly anchorRecordId?: string;
  readonly hasMore?: boolean;
  readonly partial?: true;
  readonly replayError?: string;
}

export async function loadSessionTranscriptRecords(
  sessionId: string,
  cwd: string | undefined,
  host: SessionDataHost,
): Promise<readonly ProjectedChatRecord[] | undefined> {
  const normalizedId = normalizeSessionId(sessionId);
  const loaded = await loadProjectedTranscript(normalizedId, cwd, host, {
    flushLive: true,
  });
  return loaded?.projected.records;
}

export function selectVisibleHistoryRecords(
  records: readonly ProjectedChatRecord[],
  hideInheritedHistory: boolean,
): ProjectedChatRecord[] {
  return hideInheritedHistory
    ? records.filter((record) => record.forkedFrom === undefined)
    : [...records];
}

export function appendRecoveredShellNoticesToReplayPayload<
  TNotice extends { readonly update: SessionUpdate },
>(
  payload: LoadReplayPayload,
  notices: readonly TNotice[],
  options: {
    readonly maxBytes?: number;
    readonly maxUpdates?: number;
  } = {},
): {
  readonly payload: LoadReplayPayload;
  readonly includedNotices: TNotice[];
  readonly overflowNotices: TNotice[];
} {
  if (notices.length === 0) {
    return { payload, includedNotices: [], overflowNotices: [] };
  }
  const maxBytes =
    options.maxBytes ??
    UNPAGED_BULK_LOAD_REPLAY_MAX_BYTES - LOAD_REPLAY_RESPONSE_OVERHEAD_BYTES;
  const maxUpdates = options.maxUpdates ?? LOAD_REPLAY_MAX_UPDATES;
  let updates = [...payload.updates];
  const includedNotices: TNotice[] = [];
  const overflowNotices: TNotice[] = [];
  let bytesExhausted = false;
  for (const notice of notices) {
    if (bytesExhausted || updates.length >= maxUpdates) {
      overflowNotices.push(notice);
      continue;
    }
    const nextUpdates = [...updates, notice.update];
    const nextBytes = Buffer.byteLength(
      JSON.stringify({ ...payload, updates: nextUpdates }),
      'utf8',
    );
    if (nextBytes <= maxBytes) {
      updates = nextUpdates;
      includedNotices.push(notice);
    } else {
      bytesExhausted = true;
      overflowNotices.push(notice);
    }
  }
  return {
    payload: includedNotices.length > 0 ? { ...payload, updates } : payload,
    includedNotices,
    overflowNotices,
  };
}

export async function buildSessionLoadReplayPayload(
  params: {
    readonly sessionId: string;
    readonly cwd?: string;
    readonly pageSize?: number;
    readonly hideInheritedHistory?: boolean;
    readonly maxBytes?: number;
  },
  host: SessionDataHost,
): Promise<LoadReplayPayload> {
  const sessionId = normalizeSessionId(params.sessionId);
  const busyBeforeRead = isSessionBusy(host, sessionId);
  const loaded = await loadProjectedTranscript(sessionId, params.cwd, host, {
    flushLive: !busyBeforeRead,
  });
  if (!loaded || loaded.projected.records.length === 0) {
    return {
      v: LOAD_REPLAY_VERSION,
      updates: [],
      ...(loaded && !loaded.projected.complete
        ? {
            partial: true as const,
            replayError: 'Transcript file ended unexpectedly',
          }
        : {}),
    };
  }

  const records =
    params.hideInheritedHistory === true
      ? loaded.projected.records.filter(
          (record) => record.forkedFrom === undefined,
        )
      : loaded.projected.records;
  if (records.length === 0) {
    return {
      v: LOAD_REPLAY_VERSION,
      updates: [],
      ...(loaded.projected.complete
        ? {}
        : {
            partial: true as const,
            replayError: 'Transcript file ended unexpectedly',
          }),
    };
  }

  const precomputedCallIds = allocateToolCallIdsForRecords(records);
  const pageLimit =
    typeof params.pageSize === 'number' &&
    Number.isSafeInteger(params.pageSize) &&
    params.pageSize >= 1
      ? Math.min(params.pageSize, SESSION_TRANSCRIPT_MAX_LIMIT)
      : undefined;

  const slice =
    pageLimit !== undefined
      ? selectBackwardSlice(
          records,
          records.length,
          pageLimit,
          SESSION_TRANSCRIPT_MAX_PAGE_BYTES,
        )
      : { start: 0, end: records.length };
  const finalizeDangling =
    loaded.projected.complete &&
    !busyBeforeRead &&
    !isSessionBusy(host, sessionId);
  const defaultMaxBytes =
    host.maxLoadUpdatesBytes !== undefined
      ? host.maxLoadUpdatesBytes
      : UNPAGED_BULK_LOAD_REPLAY_MAX_BYTES -
        LOAD_REPLAY_RESPONSE_OVERHEAD_BYTES;
  const maxBytes =
    params.maxBytes !== undefined ? params.maxBytes : defaultMaxBytes;

  const hasConversationBefore = (recordStart: number): boolean =>
    recordStart > 0 &&
    records
      .slice(0, recordStart)
      .some(
        (record) =>
          record.type === 'user' ||
          record.type === 'assistant' ||
          record.type === 'tool_result' ||
          (record.type === 'system' && record.subtype === 'chat_compression'),
      );

  const buildPayloadForStart = (
    recordStart: number,
  ): {
    readonly start: number;
    readonly payload: LoadReplayPayload;
    readonly bytes: number;
  } => {
    const pageRecords = records.slice(recordStart, slice.end);
    const updates = projectRecordsToSessionUpdates(pageRecords, {
      finalizeDangling,
      precomputedCallIds,
      initialHasConversationContent: hasConversationBefore(recordStart),
      skipOrphanToolResults: true,
    });
    const anchorRecordId = pageRecords[0]?.uuid;
    const hasMore =
      recordStart > 0 &&
      (loaded.projected.complete || recordStart > slice.start);
    const payload: LoadReplayPayload = {
      v: LOAD_REPLAY_VERSION,
      updates,
      ...(anchorRecordId ? { anchorRecordId } : {}),
      ...(hasMore ? { hasMore: true } : {}),
      ...(loaded.projected.complete
        ? {}
        : {
            partial: true as const,
            replayError: 'Transcript file ended unexpectedly',
          }),
    };
    const bytes = Buffer.byteLength(JSON.stringify(payload), 'utf8');
    return { start: recordStart, payload, bytes };
  };

  const fits = (candidate: {
    readonly payload: LoadReplayPayload;
    readonly bytes: number;
  }): boolean =>
    candidate.payload.updates.length <= LOAD_REPLAY_MAX_UPDATES &&
    candidate.bytes <= maxBytes;

  const finalizeStartPairing = (candidate: {
    readonly start: number;
    readonly payload: LoadReplayPayload;
    readonly bytes: number;
  }): LoadReplayPayload => {
    let start = candidate.start;
    const orphanCallIds = collectOrphanToolResultCallIds(
      records,
      start,
      slice.end,
    );
    if (orphanCallIds.size === 0) {
      return candidate.payload;
    }
    if (start > 0) {
      const remainingOrphans = new Set(orphanCallIds);
      let ownerIndex: number | undefined;
      for (let i = start - 1; i >= 0; i -= 1) {
        const rec = records[i];
        if (!rec) break;
        if (recordOwnsCallIds(rec, remainingOrphans)) {
          for (const part of rec.message?.parts ?? []) {
            if (part.functionCall?.id) {
              remainingOrphans.delete(part.functionCall.id);
            }
          }
          ownerIndex = i;
          if (remainingOrphans.size === 0) break;
        }
      }
      if (ownerIndex !== undefined && remainingOrphans.size === 0) {
        const widened = buildPayloadForStart(ownerIndex);
        if (fits(widened)) {
          return widened.payload;
        }
      }
    }
    if (start === 0) {
      return candidate.payload;
    }
    // Owner did not fit (or was filtered out): advance past leading orphan
    // tool_result records so the anchor leaves them for the preceding page,
    // stopping strictly before slice.end so hasMore never drops its anchor.
    while (start < slice.end) {
      const rec = records[start];
      if (!rec || rec.type !== 'tool_result') break;
      const fnResp = rec.message?.parts.find(
        (p) => p.functionResponse !== undefined,
      )?.functionResponse;
      const callId = rec.toolCallResult?.callId ?? fnResp?.id;
      if (!callId || !orphanCallIds.has(callId)) break;
      start += 1;
    }
    if (start === candidate.start || start >= slice.end) {
      return candidate.payload;
    }
    return buildPayloadForStart(start).payload;
  };

  const initial = buildPayloadForStart(slice.start);
  if (fits(initial)) {
    return finalizeStartPairing(initial);
  }

  const throwTooLarge = (observedBytes: number, observedUpdates: number) => {
    throw new RequestError(
      -32012,
      `Load replay for session ${sessionId} exceeds maximum size`,
      {
        errorKind: 'transcript_page_too_large',
        sessionId,
        observed: observedBytes,
        limit: maxBytes,
        observedUpdates,
        maxUpdates: LOAD_REPLAY_MAX_UPDATES,
      },
    );
  };

  if (slice.start >= slice.end - 1) {
    throwTooLarge(initial.bytes, initial.payload.updates.length);
  }

  const lastOnly = buildPayloadForStart(slice.end - 1);
  if (!fits(lastOnly)) {
    throwTooLarge(lastOnly.bytes, lastOnly.payload.updates.length);
  }

  let lo = slice.start + 1;
  let hi = slice.end - 1;
  let best = lastOnly;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    const candidate = buildPayloadForStart(mid);
    if (fits(candidate)) {
      best = candidate;
      hi = mid;
    } else {
      lo = mid + 1;
    }
  }

  return finalizeStartPairing(best);
}

// ---------------------------------------------------------------------------
// 5. qwen/session/loadUpdates
// ---------------------------------------------------------------------------

export async function handleSessionLoadUpdates(
  rawParams: { sessionId: string; cwd?: string },
  host: SessionDataHost,
): Promise<SessionLoadUpdatesResult> {
  const params = asWireRecord(rawParams);
  const rawSessionId = params['sessionId'];
  if (typeof rawSessionId !== 'string' || !SESSION_ID_RE.test(rawSessionId)) {
    throw RequestError.invalidParams(undefined, 'Invalid or missing sessionId');
  }
  const sessionId = normalizeSessionId(rawSessionId);
  const cwd =
    typeof params['cwd'] === 'string' && params['cwd'].trim().length > 0
      ? params['cwd'].trim()
      : undefined;

  const busyBeforeRead = isSessionBusy(host, sessionId);
  const loaded = await loadProjectedTranscript(sessionId, cwd, host, {
    flushLive: true,
  });
  if (!loaded) {
    return { updates: [] };
  }

  const finalizeDangling =
    loaded.projected.complete &&
    !busyBeforeRead &&
    !isSessionBusy(host, sessionId);
  const visibleRecords = selectVisibleHistoryRecords(
    loaded.projected.records,
    host.shouldHideInheritedHistory?.(sessionId) === true,
  );
  const updates =
    visibleRecords.length > 0
      ? projectRecordsToSessionUpdates(visibleRecords, {
          finalizeDangling,
        })
      : [];

  const response: SessionLoadUpdatesResult = {
    updates,
    startTime: loaded.startTime,
    lastUpdated: loaded.lastUpdated,
    ...(loaded.projected.complete
      ? {}
      : {
          partial: true as const,
          replayError: 'Transcript file ended unexpectedly',
        }),
  };
  const maxBytes =
    host.maxLoadUpdatesBytes ?? UNPAGED_BULK_LOAD_REPLAY_MAX_BYTES;
  const responseBytes = Buffer.byteLength(JSON.stringify(response), 'utf8');
  if (responseBytes > maxBytes) {
    throw new RequestError(
      -32012,
      `Load replay for session ${sessionId} exceeds maximum size`,
      {
        errorKind: 'transcript_page_too_large',
        sessionId,
        observed: responseBytes,
        limit: maxBytes,
      },
    );
  }

  return response;
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

/**
 * Creates the Class-E session data ext handlers wired into `QwenAcpServer`.
 * `qwen/status/session/message_groups` is intentionally omitted so it continues
 * returning JSON-RPC `-32601` (Method not found).
 */
export function createSessionDataHandlers(
  host: SessionDataHost,
): readonly [
  ProtocolHandlerEntry<typeof SERVE_STATUS_EXT_METHODS.sessionTranscript>,
  ProtocolHandlerEntry<typeof SERVE_STATUS_EXT_METHODS.sessionTurnIndex>,
  ProtocolHandlerEntry<typeof SERVE_STATUS_EXT_METHODS.sessionRewindSnapshots>,
  ProtocolHandlerEntry<typeof SERVE_STATUS_EXT_METHODS.sessionStats>,
  ProtocolHandlerEntry<typeof SESSION_LOAD_UPDATES_METHOD>,
] {
  const secret = host.tokenSecret ?? randomBytes(32);
  return [
    protocolEntry(SERVE_STATUS_EXT_METHODS.sessionTranscript, (params) =>
      handleSessionTranscript(params, host, secret),
    ),
    protocolEntry(SERVE_STATUS_EXT_METHODS.sessionTurnIndex, (params) =>
      handleSessionTurnIndex(params, host, secret),
    ),
    protocolEntry(SERVE_STATUS_EXT_METHODS.sessionRewindSnapshots, (params) =>
      handleSessionRewindSnapshots(params, host),
    ),
    protocolEntry(SERVE_STATUS_EXT_METHODS.sessionStats, (params) =>
      handleSessionStats(params, host),
    ),
    protocolEntry(SESSION_LOAD_UPDATES_METHOD, (params) =>
      handleSessionLoadUpdates(params, host),
    ),
  ];
}

// ---------------------------------------------------------------------------
// Utilities
// ---------------------------------------------------------------------------

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function finiteNonNegative(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}

function addMapCount(
  map: Map<string, number>,
  key: string,
  delta: number,
): void {
  map.set(key, (map.get(key) ?? 0) + delta);
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const workerCount = Math.min(concurrency, items.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < items.length) {
        const current = nextIndex;
        nextIndex += 1;
        results[current] = await fn(items[current]!, current);
      }
    }),
  );
  return results;
}

function collectResolvedToolCallIds(
  records: readonly ProjectedChatRecord[],
  fromIndex: number,
  precomputed?: PrecomputedToolCallIds,
): Set<string> {
  const resolved = new Set<string>();
  for (let i = fromIndex; i < records.length; i++) {
    const record = records[i];
    if (record?.type !== 'tool_result') continue;
    const fnResp = record.message?.parts.find(
      (p) => p.functionResponse !== undefined,
    )?.functionResponse;
    const callId =
      precomputed?.resultCallIdByRecord.get(record) ??
      record.toolCallResult?.callId ??
      fnResp?.id;
    if (callId) resolved.add(callId);
  }
  return resolved;
}

function isHumanUserPromptMessage(
  raw: unknown,
): raw is Record<string, unknown> {
  if (!isPlainObject(raw) || raw['type'] !== 'user') return false;
  if (
    raw['isCompactSummary'] === true ||
    raw['toolUseResult'] !== undefined ||
    raw['isSidechain'] === true ||
    raw['isVirtual'] === true ||
    nonEmptyString(raw['parent_tool_use_id']) !== undefined ||
    nonEmptyString(raw['agentId']) !== undefined ||
    nonEmptyString(raw['teamName']) !== undefined
  ) {
    return false;
  }
  const origin = isPlainObject(raw['origin']) ? raw['origin'] : undefined;
  if (
    origin &&
    typeof origin['kind'] === 'string' &&
    origin['kind'] !== 'human'
  ) {
    return false;
  }
  const inner = isPlainObject(raw['message']) ? raw['message'] : undefined;
  if (!inner) return false;
  if (
    nonEmptyString(inner['parent_tool_use_id']) !== undefined ||
    nonEmptyString(inner['agentId']) !== undefined ||
    nonEmptyString(inner['teamName']) !== undefined
  ) {
    return false;
  }
  if (
    isHiddenUserMessageInDefaultHistory({
      isMeta: raw['isMeta'] === true,
      isVisibleInTranscriptOnly: raw['isVisibleInTranscriptOnly'] === true,
      message: inner as {
        content: string | Array<{ type: string; text?: string }>;
      },
    } as Parameters<typeof isHiddenUserMessageInDefaultHistory>[0])
  ) {
    return false;
  }
  const content = inner['content'];
  if (typeof content === 'string') {
    return getDisplayablePromptText(content) !== undefined;
  }
  if (!Array.isArray(content)) return false;
  if (
    content.length > 0 &&
    content.every(
      (block) => isPlainObject(block) && block['type'] === 'tool_result',
    )
  ) {
    return false;
  }
  let hasImage = false;
  const rawTexts: string[] = [];
  for (const block of content) {
    if (typeof block === 'string') {
      const trimmed = block.trim();
      if (trimmed.length > 0) rawTexts.push(trimmed);
    } else if (isPlainObject(block)) {
      if (block['type'] === 'text' && typeof block['text'] === 'string') {
        const trimmed = block['text'].trim();
        if (trimmed.length > 0) rawTexts.push(trimmed);
      } else if (block['type'] === 'image' && isPlainObject(block['source'])) {
        hasImage = true;
      }
    }
  }
  if (hasImage) return true;
  if (rawTexts.length === 0) return false;
  if (isSyntheticPromptText(rawTexts.join('\n'))) return false;
  return rawTexts.some((t) => getDisplayablePromptText(t) !== undefined);
}

function invalidCursorError(message: string): RequestError {
  return new RequestError(-32602, message, {
    errorKind: 'invalid_transcript_cursor',
  });
}

function invalidTurnAnchorError(message: string): RequestError {
  return new RequestError(-32602, message, {
    errorKind: 'invalid_turn_anchor',
  });
}

function snapshotUnavailableError(sessionId: string): RequestError {
  return new RequestError(
    -32010,
    `Transcript snapshot is unavailable for session ${sessionId}`,
    {
      errorKind: 'transcript_snapshot_unavailable',
      sessionId,
    },
  );
}
