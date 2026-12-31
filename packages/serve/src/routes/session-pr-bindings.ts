/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { lstat, stat } from 'node:fs/promises';
import { dirname, join, sep } from 'node:path';
import type { Application, Request, Response } from 'express';
import { sanitizeLogText } from '@qwen-code/channel-base/sanitize';
import {
  formatDroppedSessionPrSnapshots,
  isSessionPrRole,
  readSessionPrsDetailed,
  removeSessionPr,
  SESSION_PR_LIST_LIMIT,
  SESSION_PR_URL_MAX_LENGTH,
  toSessionPrInfo,
  upsertSessionPr,
  type DroppedSessionPrSnapshot,
  type SessionPr,
  type SessionPrRole,
  type SessionPrUnbindTarget,
} from '@qwen-code/qwen-code-core/services/session-pr-service.js';
import type { DaemonLogger } from '../daemon-logger.js';
import { collectActivePrWatches, prWatchKey } from './session-pr-watches.js';
import {
  resolveTrustedRuntime,
  sendWorkspaceRuntimeUnavailable,
} from '../workspace-route-runtime.js';
import { readVerifyLinks, safePrLink } from './pr-links.js';
import { applyReadHeaders } from './workspace-file-read.js';
import type { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import { InvalidSessionMetadataError } from '@qwen-code/acp-bridge/bridgeErrors';
import type { BridgeSessionSummary } from '@qwen-code/acp-bridge/bridgeTypes';
import { isHiddenCatalogSource } from '../support/runtime/agent-session-source.js';
import { laterActivityTimestamp } from '../server/activity-timestamp.js';
import type { SendBridgeError } from '../server/error-response.js';
import { safeBody } from '../server/request-helpers.js';
import { createWorkspaceRuntimeSessionService } from '../workspace-runtime-storage.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';

/**
 * Process-global, read-only reverse lookup: every active session that has a
 * PR sidecar, across the workspaces that can serve sessions. Channel workers
 * use it to route GitHub events into the session that follows a PR instead
 * of a channel-owned session. Same ownership class as
 * `POST /sessions/backfill-prs`.
 *
 * The scan reads the `<chatsDir>/<sessionId>.pr.json` sidecars directly —
 * one `readdir` per workspace, the same enumeration the PR refresh timer
 * uses — instead of paginating the activity-ordered session list. A
 * directory listing is a snapshot, so the answer is complete unless
 * something could not be read: a registry entry without a runtime, a chats
 * directory that cannot be listed, a sidecar or transcript that cannot be
 * read, or a live session list that cannot be fetched. `partial` therefore
 * means an I/O failure, never "more sessions than one page". Bindings the
 * bridge holds in memory but that have not reached a sidecar yet (the window
 * between the bridge update and the sidecar write, or a failed write) are
 * merged in from the live session list.
 */

export interface SessionPrBindingEntry {
  number: number;
  url: string;
  state?: 'open' | 'merged' | 'closed';
  role?: 'review' | 'verify' | 'fix';
  activity?: SessionPr['activity'];
  /**
   * Whether the session holds an active watch on this PR, derived at scan
   * time. Absent when watch detection failed for the workspace (fail-open:
   * the channel treats unknown as eligible).
   */
  watching?: boolean;
}

export interface SessionPrBindingSummary {
  sessionId: string;
  workspaceCwd: string;
  sourceType?: string;
  updatedAt?: string;
  prs: SessionPrBindingEntry[];
}

export interface SessionPrBindingsRouteDeps {
  workspaceRegistry: WorkspaceRegistry;
  sendBridgeError: SendBridgeError;
  daemonLog?: DaemonLogger;
}

const MAX_WARNED_DROPPED_SESSIONS = 4096;
const warnedDroppedByLogger = new WeakMap<DaemonLogger, Map<string, string>>();
const MAX_WARNED_WATCH_UNAVAILABLE_WORKSPACES = 4096;
const warnedWatchUnavailableWorkspaces = new Set<string>();
const MAX_BINDING_SCAN_CACHE_ENTRIES = 8192;
const BINDING_SCAN_RACY_WINDOW_MS = 50;
const MAX_WARNED_SCAN_FAILURE_WORKSPACES = 4096;
export const SCAN_FAILURE_WARN_COOLDOWN_MS = 15 * 60_000;

type CachedTranscriptSnapshot =
  | { kind: 'item'; sourceType?: string; mtimeIso: string }
  | { kind: 'absent' }
  | { kind: 'empty_file' }
  | { kind: 'unreadable'; structural: boolean }
  | { kind: 'error'; cause: string };

type CachedSidecarSnapshot =
  | { status: 'absent' }
  | { status: 'invalid' }
  | { status: 'error'; cause: string }
  | {
      status: 'ok';
      prs: readonly SessionPr[];
      droppedSnapshots?: readonly DroppedSessionPrSnapshot[];
    };

interface CachedBindingSessionEntry {
  transcriptStamp?: string;
  transcriptSeq?: number;
  runtimeStamp?: string;
  runtimeSeq?: number;
  belongsToProject?: boolean;
  transcript?: CachedTranscriptSnapshot;
  archivedStamp?: string;
  archivedExists?: boolean;
  sidecarStamp?: string;
  sidecar?: CachedSidecarSnapshot;
}

interface ScanFailureWarningState {
  signature: string;
  lastWarnedAt: number;
  suppressedCount: number;
}

const bindingScanCache = new Map<string, CachedBindingSessionEntry>();
const warnedScanFailuresByWorkspace = new Map<
  string,
  ScanFailureWarningState
>();
let bindingCacheSeq = 0;

function nextBindingCacheSeq(): number {
  bindingCacheSeq += 1;
  return bindingCacheSeq;
}

interface FileFingerprint {
  stamp: string;
  racy: boolean;
  absent: boolean;
  symlink: boolean;
  regularFile: boolean;
}

function statKindTag(st: {
  isFile(): boolean;
  isDirectory(): boolean;
}): string {
  if (st.isFile()) return 'f';
  if (st.isDirectory()) return 'd';
  return 'o';
}

function formatStatStamp(st: {
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
  mode: bigint;
}): string {
  return `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}:${st.mode}`;
}

function isStatRacy(
  st: { mtimeNs: bigint; ctimeNs: bigint },
  nowMs: number,
): boolean {
  const mtimeMs = Number(st.mtimeNs / 1_000_000n);
  const ctimeMs = Number(st.ctimeNs / 1_000_000n);
  return (
    Math.abs(nowMs - mtimeMs) < BINDING_SCAN_RACY_WINDOW_MS ||
    Math.abs(nowMs - ctimeMs) < BINDING_SCAN_RACY_WINDOW_MS
  );
}

async function probeFileFingerprint(
  filePath: string,
): Promise<FileFingerprint> {
  let lst: Awaited<ReturnType<typeof lstat>>;
  try {
    lst = await lstat(filePath, { bigint: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return {
        stamp: 'absent',
        racy: false,
        absent: true,
        symlink: false,
        regularFile: false,
      };
    }
    throw err;
  }
  const linkRacy = isStatRacy(lst, Date.now());
  if (lst.isSymbolicLink()) {
    const linkStamp = formatStatStamp(lst);
    try {
      const target = await stat(filePath, { bigint: true });
      return {
        stamp: `l:${linkStamp}|${statKindTag(target)}:${formatStatStamp(target)}`,
        racy: linkRacy || isStatRacy(target, Date.now()),
        absent: false,
        symlink: true,
        regularFile: target.isFile(),
      };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') {
        return {
          stamp: `l:${linkStamp}|dangling`,
          racy: linkRacy,
          absent: false,
          symlink: true,
          regularFile: false,
        };
      }
      return {
        stamp: `l:${linkStamp}|err:${code ?? 'ERR'}`,
        racy: linkRacy,
        absent: false,
        symlink: true,
        regularFile: false,
      };
    }
  }
  return {
    stamp: `${statKindTag(lst)}:${formatStatStamp(lst)}`,
    racy: linkRacy,
    absent: false,
    symlink: false,
    regularFile: lst.isFile(),
  };
}

function getOrCreateBindingCacheEntry(key: string): CachedBindingSessionEntry {
  const existing = bindingScanCache.get(key);
  if (existing) {
    bindingScanCache.delete(key);
    bindingScanCache.set(key, existing);
    return existing;
  }
  const created: CachedBindingSessionEntry = {};
  bindingScanCache.set(key, created);
  while (bindingScanCache.size > MAX_BINDING_SCAN_CACHE_ENTRIES) {
    const oldest = bindingScanCache.keys().next().value;
    if (oldest === undefined) break;
    bindingScanCache.delete(oldest);
  }
  return created;
}

function emitScanFailuresWarningIfDue(
  workspaceCwd: string,
  examined: number,
  failures: ReadonlyArray<{ sessionId: string; cause: string }>,
  nowMs: number,
): void {
  if (failures.length === 0) {
    warnedScanFailuresByWorkspace.delete(workspaceCwd);
    return;
  }
  const signature = [...failures]
    .sort((a, b) => a.sessionId.localeCompare(b.sessionId))
    .map((f) => `${f.sessionId}\u0000${f.cause}`)
    .join('\n');
  const prev = warnedScanFailuresByWorkspace.get(workspaceCwd);
  if (
    prev &&
    prev.signature === signature &&
    nowMs - prev.lastWarnedAt < SCAN_FAILURE_WARN_COOLDOWN_MS
  ) {
    prev.suppressedCount += 1;
    return;
  }
  const suppressedNote =
    prev && prev.signature === signature && prev.suppressedCount > 0
      ? ` (${prev.suppressedCount} suppressed repeats)`
      : '';
  warnedScanFailuresByWorkspace.delete(workspaceCwd);
  warnedScanFailuresByWorkspace.set(workspaceCwd, {
    signature,
    lastWarnedAt: nowMs,
    suppressedCount: 0,
  });
  while (
    warnedScanFailuresByWorkspace.size > MAX_WARNED_SCAN_FAILURE_WORKSPACES
  ) {
    const oldest = warnedScanFailuresByWorkspace.keys().next().value;
    if (oldest === undefined) break;
    warnedScanFailuresByWorkspace.delete(oldest);
  }
  const first = failures[0]!;
  process.stderr.write(
    `[serve] PR bindings scan: ${failures.length} of ${examined} sessions could not be read in workspace ${workspaceCwd}, answer partial (first: ${sanitizeLogText(first.sessionId, 64)}: ${sanitizeLogText(first.cause, 200)})${suppressedNote}\n`,
  );
}

export function resetBindingsScanCacheForTesting(): void {
  bindingScanCache.clear();
  warnedScanFailuresByWorkspace.clear();
  bindingCacheSeq = 0;
}

function warnWatchDetectionUnavailableOnce(workspaceCwd: string): void {
  if (warnedWatchUnavailableWorkspaces.has(workspaceCwd)) return;
  if (
    warnedWatchUnavailableWorkspaces.size >=
    MAX_WARNED_WATCH_UNAVAILABLE_WORKSPACES
  ) {
    const oldest = warnedWatchUnavailableWorkspaces.values().next().value;
    if (oldest !== undefined) warnedWatchUnavailableWorkspaces.delete(oldest);
  }
  warnedWatchUnavailableWorkspaces.add(workspaceCwd);
  process.stderr.write(
    `[serve] PR bindings scan: watch detection unavailable in workspace ${workspaceCwd}, entries carry no watching flag (fail-open)\n`,
  );
}

export function resetWatchDetectionUnavailableWarningsForTesting(): void {
  warnedWatchUnavailableWorkspaces.clear();
}

/**
 * Emit a structured `daemonLog.warn` once per session per dropped-field shape,
 * so an unchanged sidecar (e.g. a foreign merged binding this PR keeps on
 * disk, or a source/activity-only drop) does not repeat identical WARN lines
 * across status polls, bindings scans and 5-minute refresh sweeps.
 *
 * A clean read re-arms the session: the next corruption warns again, and a
 * different dropped shape warns immediately because it is new information.
 * Scoped per logger via `WeakMap` and bounded so a long-running daemon cannot
 * grow this map without limit.
 */
export function warnDroppedSessionPrSnapshots(
  daemonLog: DaemonLogger | undefined,
  sessionId: string,
  droppedSnapshots: readonly DroppedSessionPrSnapshot[] | undefined,
  /**
   * Dedupe identity of the file that was read, `${archiveState}:${sessionId}`.
   * A session owns two sidecars and the sweep reads both, so keying on the
   * session alone lets a clean half re-arm the corrupt half every sweep; every
   * reader of the same file must pass the same identity or each surface warns
   * once for it.
   */
  dedupeKey: string = `active:${sessionId}`,
  /**
   * Which half was read. A session owns two sidecars, so without this the two
   * lines are byte-identical and the operator cannot tell which file to open.
   * Only the archived half is labelled; active keeps the original record shape.
   */
  archiveState?: 'active' | 'archived',
): void {
  if (!daemonLog) return;
  if (!droppedSnapshots?.length) {
    warnedDroppedByLogger.get(daemonLog)?.delete(dedupeKey);
    return;
  }
  const dropped = formatDroppedSessionPrSnapshots(droppedSnapshots);
  let seen = warnedDroppedByLogger.get(daemonLog);
  if (!seen) {
    seen = new Map<string, string>();
    warnedDroppedByLogger.set(daemonLog, seen);
  }
  if (seen.get(dedupeKey) === dropped) return;
  if (seen.size >= MAX_WARNED_DROPPED_SESSIONS && !seen.has(dedupeKey)) {
    const oldest = seen.keys().next().value;
    if (oldest !== undefined) seen.delete(oldest);
  }
  seen.set(dedupeKey, dropped);
  daemonLog.warn('session PR sidecar dropped malformed field', {
    sessionId,
    dropped,
    ...(archiveState === 'archived' ? { archiveState } : {}),
  });
}

function validTimestamp(value: string | undefined): string | undefined {
  return value !== undefined && !Number.isNaN(Date.parse(value))
    ? value
    : undefined;
}

type Attribution =
  | { kind: 'ok'; sourceType?: string; updatedAt?: string }
  /** Machine-owned task session: never a delivery target. */
  | { kind: 'hidden' }
  /** The transcript is archived; the active sidecar is a leftover. */
  | { kind: 'archived' }
  /** The transcript exists but could not be read: attribution unknown. */
  | { kind: 'unreadable' };

/**
 * Attribution comes from the persisted record, refined by the live session
 * when there is one. A session with neither has a binding written before
 * its first transcript flush (kept, unattributed) unless the transcript is
 * present but unreadable, or lives in the archive.
 */
async function readTranscriptSnapshot(
  sessionService: SessionService,
  sessionId: string,
  transcriptPath: string,
  transcriptProbe: FileFingerprint,
): Promise<CachedTranscriptSnapshot> {
  if (transcriptProbe.absent) return { kind: 'absent' };
  let item: Awaited<ReturnType<SessionService['getSessionListItem']>>;
  try {
    item = await sessionService.getSessionListItem(sessionId, 'active');
  } catch (err) {
    return {
      kind: 'error',
      cause: err instanceof Error ? err.message : String(err),
    };
  }
  if (item !== undefined) {
    return {
      kind: 'item',
      ...(item.sourceType !== undefined ? { sourceType: item.sourceType } : {}),
      mtimeIso: new Date(item.mtime).toISOString(),
    };
  }
  let stats: Awaited<ReturnType<typeof stat>> | undefined;
  try {
    stats = await stat(transcriptPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return { kind: 'absent' };
    }
    return {
      kind: 'error',
      cause: err instanceof Error ? err.message : String(err),
    };
  }
  // getSessionListItem swallows read errors into "no records"; a non-empty
  // (or non-file) transcript that produced none is unreadable, live or not.
  if (!stats.isFile() || stats.size > 0) {
    // A symlink or non-regular file is a persistent structural condition and
    // may be negative-cached; a regular file that yielded no records can be a
    // transient read failure and must be retried on the next scan.
    return {
      kind: 'unreadable',
      structural: transcriptProbe.symlink || !transcriptProbe.regularFile,
    };
  }
  return { kind: 'empty_file' };
}

/**
 * Attribution comes from the persisted record (cached by transcript
 * fingerprint), refined by the live session when there is one. A session with
 * neither has a binding written before its first transcript flush (kept,
 * unattributed) unless the transcript is present but unreadable, or lives in
 * the archive.
 */
async function resolveAttribution(
  sessionService: SessionService,
  sessionId: string,
  prPath: string,
  liveSummary: BridgeSessionSummary | undefined,
  cacheEntry: CachedBindingSessionEntry,
  transcriptProbe: FileFingerprint,
  transcriptSeq: number,
): Promise<Attribution> {
  const transcriptCacheCurrent = (): boolean =>
    !transcriptProbe.racy &&
    cacheEntry.transcriptSeq === transcriptSeq &&
    cacheEntry.transcriptStamp === transcriptProbe.stamp;
  let snapshot: CachedTranscriptSnapshot;
  if (transcriptCacheCurrent() && cacheEntry.transcript !== undefined) {
    snapshot = cacheEntry.transcript;
  } else {
    const transcriptPath = join(dirname(prPath), `${sessionId}.jsonl`);
    snapshot = await readTranscriptSnapshot(
      sessionService,
      sessionId,
      transcriptPath,
      transcriptProbe,
    );
    const cacheable =
      snapshot.kind !== 'error' &&
      !(snapshot.kind === 'unreadable' && !snapshot.structural);
    if (transcriptCacheCurrent() && cacheable) {
      cacheEntry.transcript = snapshot;
    } else if (cacheEntry.transcriptSeq === transcriptSeq) {
      cacheEntry.transcript = undefined;
    }
  }

  // Ownership first, from whichever record states it: a machine-owned
  // session is skipped before any read failure can degrade the answer.
  const persistedSourceType =
    snapshot.kind === 'item' ? snapshot.sourceType : undefined;
  const sourceType = persistedSourceType ?? liveSummary?.sourceType;
  if (isHiddenCatalogSource(sourceType)) return { kind: 'hidden' };

  if (snapshot.kind === 'error') {
    throw new Error(snapshot.cause);
  }
  if (snapshot.kind === 'unreadable') {
    return { kind: 'unreadable' };
  }
  if (snapshot.kind === 'absent' && liveSummary === undefined) {
    const archivedPath = join(
      dirname(
        sessionService.getPrSessionPathForArchiveState(sessionId, 'archived'),
      ),
      `${sessionId}.jsonl`,
    );
    const archivedProbe = await probeFileFingerprint(archivedPath);
    const transcriptStillCurrent =
      cacheEntry.transcriptSeq === transcriptSeq &&
      cacheEntry.transcriptStamp === transcriptProbe.stamp;
    let archivedExists: boolean;
    if (archivedProbe.absent) {
      archivedExists = false;
      if (transcriptStillCurrent) {
        cacheEntry.archivedStamp = archivedProbe.stamp;
        cacheEntry.archivedExists = false;
      }
    } else if (
      !archivedProbe.racy &&
      cacheEntry.archivedStamp === archivedProbe.stamp &&
      cacheEntry.archivedExists !== undefined
    ) {
      archivedExists = cacheEntry.archivedExists;
    } else {
      archivedExists =
        (await sessionService.getSessionListItem(sessionId, 'archived')) !==
        undefined;
      if (
        !transcriptProbe.racy &&
        cacheEntry.transcriptSeq === transcriptSeq &&
        cacheEntry.transcriptStamp === transcriptProbe.stamp &&
        !archivedProbe.racy
      ) {
        cacheEntry.archivedStamp = archivedProbe.stamp;
        cacheEntry.archivedExists = archivedExists;
      } else if (cacheEntry.transcriptSeq === transcriptSeq) {
        cacheEntry.archivedStamp = undefined;
        cacheEntry.archivedExists = undefined;
      }
    }
    if (archivedExists) return { kind: 'archived' };
  }

  // The shared recency rule: the later valid value wins, an unparseable live
  // value never displaces the persisted one, and the comparison is
  // chronological, not lexicographic. The live createdAt stands in for
  // activity only when there is no persisted record (a binding before the
  // first transcript flush): the bridge stamps a fresh createdAt on restore
  // too, so for a persisted session it would turn a mere restore into
  // activity and hand the PR's events to an idle follower.
  const persistedMtimeIso =
    snapshot.kind === 'item' ? snapshot.mtimeIso : undefined;
  const liveActivity =
    validTimestamp(liveSummary?.updatedAt) ??
    (persistedMtimeIso === undefined
      ? validTimestamp(liveSummary?.createdAt)
      : undefined);
  const updatedAt = laterActivityTimestamp(liveActivity, persistedMtimeIso);
  return {
    kind: 'ok',
    ...(sourceType !== undefined ? { sourceType } : {}),
    ...(updatedAt !== undefined ? { updatedAt } : {}),
  };
}

/**
 * Appends one row per readable sidecar of the workspace, merges in the
 * bindings the bridge holds in memory, and returns true when anything could
 * not be read (a sidecar, a transcript, or the live session list), so the
 * caller flags the answer partial; such bindings are UNKNOWN, not absent.
 * Shared in-process by the bindings route and the daemon PR-watch refresh.
 */
export async function scanWorkspaceBindings(
  runtime: WorkspaceRuntime,
  out: SessionPrBindingSummary[],
  daemonLog?: DaemonLogger,
  view: 'delivery' | 'links' = 'delivery',
): Promise<boolean> {
  const projectPrs = (prs: readonly SessionPrBindingEntry[]) =>
    prs.map((pr) => ({
      number: pr.number,
      url: pr.url,
      ...(pr.state !== undefined ? { state: pr.state } : {}),
      ...(pr.role !== undefined ? { role: pr.role } : {}),
      ...(view === 'links' && pr.activity ? { activity: pr.activity } : {}),
    }));
  const nowMs = Date.now();
  const sessionService = createWorkspaceRuntimeSessionService(runtime);
  const sessionIds = sessionService.listSessionIdsWithPrSidecar('active');
  // The live list is the only source for a binding that has not reached a
  // sidecar, so a failed read makes the answer incomplete.
  let live = new Map<string, BridgeSessionSummary>();
  let liveReadFailed = false;
  try {
    live = new Map(
      runtime.bridge
        .listWorkspaceSessions(runtime.workspaceCwd)
        .map((summary) => [summary.sessionId, summary]),
    );
  } catch (err) {
    liveReadFailed = true;
    process.stderr.write(
      `[serve] PR bindings scan: live session list unavailable in workspace ${runtime.workspaceCwd}, live-only bindings may be missing from this answer (partial): ${sanitizeLogText(
        err instanceof Error ? err.message : String(err),
        200,
      )}\n`,
    );
  }
  const rows = new Map<string, SessionPrBindingSummary>();
  const failures: Array<{ sessionId: string; cause: string }> = [];
  const seenCacheKeys = new Set<string>();
  let examined = sessionIds.length;
  // Sessions whose persisted bindings are UNKNOWN this scan. The merge below
  // must not re-list them from the bridge's live subset: a listed row makes
  // the session look enumerated, and the adapter would drop the row it was
  // retaining with the persisted PR numbers.
  const unknown = new Set<string>();

  const prepareSessionCacheEntry = async (
    sessionId: string,
    prPath: string,
  ): Promise<{
    cacheEntry: CachedBindingSessionEntry;
    transcriptProbe: FileFingerprint;
    transcriptSeq: number;
    runtimeProbe: FileFingerprint;
    runtimeSeq: number;
  }> => {
    const cacheKey = `${runtime.workspaceCwd}\u0000${prPath}`;
    seenCacheKeys.add(cacheKey);
    const cacheEntry = getOrCreateBindingCacheEntry(cacheKey);
    const transcriptPath = join(dirname(prPath), `${sessionId}.jsonl`);
    const transcriptProbe = await probeFileFingerprint(transcriptPath);
    if (
      transcriptProbe.racy ||
      cacheEntry.transcriptStamp !== transcriptProbe.stamp
    ) {
      cacheEntry.transcriptStamp = transcriptProbe.racy
        ? undefined
        : transcriptProbe.stamp;
      cacheEntry.transcriptSeq = nextBindingCacheSeq();
      cacheEntry.belongsToProject = undefined;
      cacheEntry.transcript = undefined;
      cacheEntry.archivedStamp = undefined;
      cacheEntry.archivedExists = undefined;
    }
    if (cacheEntry.transcriptSeq === undefined) {
      cacheEntry.transcriptSeq = nextBindingCacheSeq();
    }
    // Session ownership can also be established by the runtime-status sidecar
    // (workDir), independently of the transcript. Invalidate the cached
    // ownership verdict whenever that file appears, disappears, or changes.
    const runtimeStatusPath = join(
      dirname(prPath),
      `${sessionId}.runtime.json`,
    );
    const runtimeProbe = await probeFileFingerprint(runtimeStatusPath);
    if (runtimeProbe.racy || cacheEntry.runtimeStamp !== runtimeProbe.stamp) {
      cacheEntry.runtimeStamp = runtimeProbe.racy
        ? undefined
        : runtimeProbe.stamp;
      cacheEntry.runtimeSeq = nextBindingCacheSeq();
      cacheEntry.belongsToProject = undefined;
    }
    if (cacheEntry.runtimeSeq === undefined) {
      cacheEntry.runtimeSeq = nextBindingCacheSeq();
    }
    return {
      cacheEntry,
      transcriptProbe,
      transcriptSeq: cacheEntry.transcriptSeq,
      runtimeProbe,
      runtimeSeq: cacheEntry.runtimeSeq,
    };
  };

  for (const sessionId of sessionIds) {
    try {
      const prPath = sessionService.getPrSessionPathForArchiveState(
        sessionId,
        'active',
      );
      const {
        cacheEntry,
        transcriptProbe,
        transcriptSeq,
        runtimeProbe,
        runtimeSeq,
      } = await prepareSessionCacheEntry(sessionId, prPath);
      // The sidecar enumeration also sees sessions of other projects whose
      // sanitized cwds collide onto this chats dir.
      const belongsCacheCurrent = (): boolean =>
        !transcriptProbe.racy &&
        cacheEntry.transcriptSeq === transcriptSeq &&
        cacheEntry.transcriptStamp === transcriptProbe.stamp &&
        !runtimeProbe.racy &&
        cacheEntry.runtimeSeq === runtimeSeq &&
        cacheEntry.runtimeStamp === runtimeProbe.stamp;
      let belongs: boolean;
      if (belongsCacheCurrent() && cacheEntry.belongsToProject !== undefined) {
        belongs = cacheEntry.belongsToProject;
      } else if (transcriptProbe.absent) {
        belongs = true;
        if (belongsCacheCurrent()) {
          cacheEntry.belongsToProject = true;
        }
      } else {
        belongs = await sessionService.sessionPrSidecarBelongsToCurrentProject(
          sessionId,
          'active',
        );
        // With a runtime-status sidecar present, a transient read error is
        // indistinguishable from a confirmed mismatch (both return false).
        // Cache positive verdicts, and negative verdicts only when there is no
        // sidecar whose read could have failed; retry the rest next scan.
        if (belongsCacheCurrent() && (belongs || runtimeProbe.absent)) {
          cacheEntry.belongsToProject = belongs;
        }
      }
      if (!belongs) continue;

      // Non-targets are decided before the sidecar is read, so a
      // machine-owned session's corrupt or unreadable sidecar cannot make
      // the answer partial — and an empty sidecar of such a session is no
      // tombstone.
      const attribution = await resolveAttribution(
        sessionService,
        sessionId,
        prPath,
        live.get(sessionId),
        cacheEntry,
        transcriptProbe,
        transcriptSeq,
      );
      if (attribution.kind === 'hidden' || attribution.kind === 'archived') {
        continue;
      }
      if (attribution.kind === 'unreadable') {
        unknown.add(sessionId);
        failures.push({ sessionId, cause: 'transcript could not be read' });
        continue;
      }

      const prProbe = await probeFileFingerprint(prPath);
      if (prProbe.absent) {
        // Absent: unbound or archived between the listing and the read.
        cacheEntry.sidecarStamp = prProbe.stamp;
        cacheEntry.sidecar = { status: 'absent' };
        continue;
      }
      let sidecar: CachedSidecarSnapshot;
      if (
        !prProbe.racy &&
        cacheEntry.sidecarStamp === prProbe.stamp &&
        cacheEntry.sidecar !== undefined
      ) {
        sidecar = cacheEntry.sidecar;
      } else {
        try {
          const detailed = await readSessionPrsDetailed(prPath);
          if (detailed.status === 'absent') {
            sidecar = { status: 'absent' };
          } else if (detailed.status === 'invalid') {
            sidecar = { status: 'invalid' };
          } else {
            sidecar = {
              status: 'ok',
              prs: detailed.prs,
              ...(detailed.droppedSnapshots !== undefined
                ? { droppedSnapshots: detailed.droppedSnapshots }
                : {}),
            };
          }
        } catch (err) {
          sidecar = {
            status: 'error',
            cause: err instanceof Error ? err.message : String(err),
          };
        }
        // A transient read failure must not be pinned to the file fingerprint:
        // retry it on the next scan instead of hiding the binding indefinitely.
        if (!prProbe.racy && sidecar.status !== 'error') {
          cacheEntry.sidecarStamp = prProbe.stamp;
          cacheEntry.sidecar = sidecar;
        } else {
          cacheEntry.sidecarStamp = undefined;
          cacheEntry.sidecar = undefined;
        }
      }

      if (sidecar.status === 'absent') continue;
      if (sidecar.status === 'invalid') {
        unknown.add(sessionId);
        failures.push({
          sessionId,
          cause: 'sidecar is invalid JSON or failed the shape check',
        });
        continue;
      }
      if (sidecar.status === 'error') {
        unknown.add(sessionId);
        failures.push({ sessionId, cause: sidecar.cause });
        continue;
      }
      warnDroppedSessionPrSnapshots(
        daemonLog,
        sessionId,
        sidecar.droppedSnapshots,
        `active:${sessionId}`,
      );
      if (sidecar.prs.length === 0) {
        // Tombstone: "scanned, no bindings" (an observed unbind) must stay
        // distinguishable from "not enumerated" for callers that retain
        // state across answers. It names no delivery target, so it carries
        // no attribution.
        rows.set(sessionId, {
          sessionId,
          workspaceCwd: runtime.workspaceCwd,
          prs: [],
        });
        continue;
      }
      rows.set(sessionId, {
        sessionId,
        workspaceCwd: runtime.workspaceCwd,
        ...(attribution.sourceType !== undefined
          ? { sourceType: attribution.sourceType }
          : {}),
        ...(attribution.updatedAt !== undefined
          ? { updatedAt: attribution.updatedAt }
          : {}),
        prs: projectPrs(sidecar.prs),
      });
    } catch (err) {
      unknown.add(sessionId);
      failures.push({
        sessionId,
        cause: err instanceof Error ? err.message : String(err),
      });
    }
  }
  // Bindings the bridge holds but no sidecar has yet (the metadata route
  // updates the bridge before persisting the sidecar; the write can fail)
  // are still bindings: a session without a row gets one from the live
  // summary, and a non-empty row gains the PR numbers it lacks under the
  // same cap rule as the session list's merge — only while the persisted
  // list is below SESSION_PR_LIST_LIMIT, then trimmed to the newest. An
  // empty row is an observed unbind and stays a tombstone.
  for (const [sessionId, summary] of live) {
    if (unknown.has(sessionId) || !summary.prs?.length) continue;
    const row = rows.get(sessionId);
    if (row !== undefined) {
      if (row.prs.length === 0 || row.prs.length >= SESSION_PR_LIST_LIMIT) {
        continue;
      }
      // Keyed by PR number alone, like the session list's merge: the sidecar
      // writers replace an entry by number when it is re-bound to another
      // repository, so a bridge-held entry whose number the sidecar already
      // carries is either the same PR or the one that rebind replaced (the
      // bridge keeps the stale entry) — never a second binding to append.
      const known = new Set(row.prs.map((pr) => pr.number));
      row.prs.push(
        ...projectPrs(summary.prs.filter((pr) => !known.has(pr.number))),
      );
      row.prs = row.prs.slice(-SESSION_PR_LIST_LIMIT);
      continue;
    }
    examined += 1;
    try {
      const prPath = sessionService.getPrSessionPathForArchiveState(
        sessionId,
        'active',
      );
      const { cacheEntry, transcriptProbe, transcriptSeq } =
        await prepareSessionCacheEntry(sessionId, prPath);
      // Same attribution as a sidecar row: the persisted record decides
      // ownership first (a restored agent task session carries no
      // sourceType on its bridge entry), and an unreadable transcript makes
      // the session unknown.
      const attribution = await resolveAttribution(
        sessionService,
        sessionId,
        prPath,
        summary,
        cacheEntry,
        transcriptProbe,
        transcriptSeq,
      );
      if (attribution.kind === 'hidden' || attribution.kind === 'archived') {
        continue;
      }
      if (attribution.kind === 'unreadable') {
        failures.push({ sessionId, cause: 'transcript could not be read' });
        continue;
      }
      rows.set(sessionId, {
        sessionId,
        workspaceCwd: runtime.workspaceCwd,
        ...(attribution.sourceType !== undefined
          ? { sourceType: attribution.sourceType }
          : {}),
        ...(attribution.updatedAt !== undefined
          ? { updatedAt: attribution.updatedAt }
          : {}),
        prs: projectPrs(summary.prs).slice(-SESSION_PR_LIST_LIMIT),
      });
    } catch (err) {
      failures.push({
        sessionId,
        cause: err instanceof Error ? err.message : String(err),
      });
    }
  }
  if (!liveReadFailed) {
    const activeChatsDir = sessionService.getChatsDirForArchiveState('active');
    const dirWithSep = activeChatsDir.endsWith(sep)
      ? activeChatsDir
      : `${activeChatsDir}${sep}`;
    const activeChatsPrefix = `${runtime.workspaceCwd}\u0000${dirWithSep}`;
    for (const key of Array.from(bindingScanCache.keys())) {
      if (key.startsWith(activeChatsPrefix) && !seenCacheKeys.has(key)) {
        bindingScanCache.delete(key);
      }
    }
  }
  if (view === 'links') {
    out.push(...rows.values());
    return liveReadFailed || failures.length > 0;
  }
  // Watch detection is a per-workspace scan of the artifacts the watch
  // flows write (autofix-pr state files, verify-pr --watch cron tasks). A
  // failure leaves `watching` absent — unknown, not false — so the channel
  // keeps delivering as before the gate existed; it does not make the
  // snapshot partial, whose retention semantics are about binding absence.
  if (rows.size === 0) {
    warnedWatchUnavailableWorkspaces.delete(runtime.workspaceCwd);
  } else {
    const watches = await collectActivePrWatches(runtime.workspaceCwd);
    if (watches === undefined) {
      warnWatchDetectionUnavailableOnce(runtime.workspaceCwd);
    } else {
      warnedWatchUnavailableWorkspaces.delete(runtime.workspaceCwd);
      for (const row of rows.values()) {
        const sessionWatches = watches.get(row.sessionId);
        for (const pr of row.prs) {
          const key = prWatchKey(pr.url, pr.number);
          if (key === undefined) continue;
          pr.watching = sessionWatches?.has(key) ?? false;
        }
      }
    }
  }
  out.push(...rows.values());
  emitScanFailuresWarningIfDue(runtime.workspaceCwd, examined, failures, nowMs);
  return liveReadFailed || failures.length > 0;
}

/**
 * Hydrate persisted PR bindings into a live bridge entry for
 * `GET /session/:id/status`. Returns `true` when the sidecar is unreadable
 * (`invalid` or unexpected I/O error) so callers can set `prsUnreadable`, and
 * emits a structured `daemonLog.warn` whenever malformed non-routing fields
 * (`state` / `source` / `activity` / `issues`) were dropped on read —
 * observable in the daemon log even when `QWEN_DEBUG_LOG_FILE` is unset.
 */
export async function hydrateSessionPrsForStatus(
  sidecarPath: string,
  sessionId: string,
  bridge: {
    seedSessionPrs?: (sessionId: string, prs: SessionPr[]) => void;
    reconcileSessionPrs?: (sessionId: string, prs: SessionPr[]) => void;
  },
  daemonLog?: DaemonLogger,
): Promise<boolean> {
  try {
    const sidecar = await readSessionPrsDetailed(sidecarPath);
    if (sidecar.status === 'ok') {
      if (bridge.reconcileSessionPrs) {
        bridge.reconcileSessionPrs(sessionId, sidecar.prs);
      } else if (sidecar.prs.length > 0) {
        bridge.seedSessionPrs?.(sessionId, sidecar.prs);
      }
      warnDroppedSessionPrSnapshots(
        daemonLog,
        sessionId,
        sidecar.droppedSnapshots,
        `active:${sessionId}`,
      );
      return false;
    }
    return sidecar.status === 'invalid';
  } catch {
    return true;
  }
}

export function registerSessionPrBindingsRoutes(
  app: Application,
  deps: SessionPrBindingsRouteDeps,
): void {
  app.get('/workspaces/:workspace/pr-links', async (req, res) => {
    applyReadHeaders(res);
    const runtime = resolveTrustedRuntime(deps.workspaceRegistry, req, res);
    if (!runtime) return;
    const bindings: SessionPrBindingSummary[] = [];
    const [partial, verify] = await Promise.all([
      scanWorkspaceBindings(runtime, bindings, deps.daemonLog, 'links').catch(
        () => true,
      ),
      readVerifyLinks(runtime).catch(() => ({ links: [], partial: true })),
    ]);
    try {
      const entry = deps.workspaceRegistry.getEntryByWorkspaceId(
        runtime.workspaceId,
      );
      if (
        entry?.state !== 'active' ||
        entry.current?.runtime !== runtime ||
        entry.current.guard.closed
      ) {
        sendWorkspaceRuntimeUnavailable(res);
        return;
      }
      const links = [...verify.links];
      let incomplete = partial || verify.partial;
      let bindingsPartial = partial;
      for (const { sessionId, prs } of bindings) {
        for (const pr of prs) {
          const link = safePrLink(sessionId, pr);
          if (link) links.push(link);
          else {
            incomplete = true;
            bindingsPartial = true;
          }
        }
      }
      res.json({ links, partial: incomplete, bindingsPartial });
    } catch (err) {
      deps.sendBridgeError(res, err, {
        route: 'GET /workspaces/:workspace/pr-links',
      });
    }
  });

  app.get('/sessions/pr-bindings', async (_req, res) => {
    const route = 'GET /sessions/pr-bindings';
    try {
      const bindings: SessionPrBindingSummary[] = [];
      let partial = false;
      for (const entry of deps.workspaceRegistry.listAllEntries()) {
        const runtime = entry.current?.runtime;
        if (!runtime) {
          // Without a runtime the workspace's session storage cannot be
          // located; its bindings are unknown, not absent. listAllEntries()
          // already excludes removed entries (legitimate absence).
          process.stderr.write(
            `[serve] PR bindings scan: workspace ${entry.workspaceCwd} has no runtime (state ${entry.state}), answer partial\n`,
          );
          partial = true;
          continue;
        }
        // Untrusted non-primary workspaces cannot create or restore
        // sessions, so they hold no deliverable binding. Primary is exempt
        // from the trust gate and still serves bound sessions, so it is
        // scanned like a trusted workspace. The entry state does not gate a
        // read-only file scan: a draining or transitioning workspace still
        // serves its sessions.
        if (!runtime.trusted && !runtime.primary) continue;
        try {
          if (await scanWorkspaceBindings(runtime, bindings, deps.daemonLog)) {
            partial = true;
          }
        } catch (err) {
          // One unreadable workspace must not hide the others' bindings.
          process.stderr.write(
            `[serve] PR bindings scan failed for workspace ${runtime.workspaceCwd}, answer partial: ${sanitizeLogText(
              err instanceof Error ? err.message : String(err),
              200,
            )}\n`,
          );
          partial = true;
        }
      }
      res.status(200).json({ bindings, partial });
    } catch (err) {
      deps.sendBridgeError(res, err, { route });
    }
  });
}

// Mirrors the bridge's displayName control-character rule (ESLint forbids
// control-char regexes).
function hasControlCharacter(value: string): boolean {
  return Array.from(value).some((character) => {
    const code = character.charCodeAt(0);
    return code <= 31 || code === 127;
  });
}

// Tri-state: absent → undefined (skip); invalid → null (400 already sent);
// valid → the PR binding to apply.
export function parseSessionPrBody(
  req: Request,
  res: Response,
):
  | {
      number: number;
      url: string;
      state?: 'open' | 'merged' | 'closed';
      role?: SessionPrRole | null;
    }
  | null
  | undefined {
  const raw: unknown = safeBody(req)['pr'];
  if (raw === undefined) return undefined;
  const candidate = raw as Record<string, unknown> | null;
  const number = candidate?.['number'];
  const url = candidate?.['url'];
  const state = candidate?.['state'];
  const role = candidate?.['role'];
  if (
    candidate === null ||
    typeof candidate !== 'object' ||
    typeof number !== 'number' ||
    !Number.isInteger(number) ||
    number <= 0 ||
    typeof url !== 'string' ||
    url.length > SESSION_PR_URL_MAX_LENGTH ||
    !/^https?:\/\//i.test(url) ||
    // The url lands in the bridge's stderr audit line — control
    // characters would let a caller forge log lines.
    hasControlCharacter(url) ||
    (state !== undefined &&
      state !== 'open' &&
      state !== 'merged' &&
      state !== 'closed') ||
    // null is the explicit clear; an omitted role preserves the known one.
    (role !== undefined && role !== null && !isSessionPrRole(role))
  ) {
    res.status(400).json({
      error: `\`pr\` must be an object with a positive integer \`number\` and an http(s) \`url\` of at most ${SESSION_PR_URL_MAX_LENGTH} characters, without control characters, an optional \`state\` that is one of \`open\`, \`merged\`, or \`closed\`, and an optional \`role\` that is one of \`review\`, \`verify\`, \`fix\`, or null to clear`,
      code: 'invalid_metadata',
      field: 'pr',
    });
    return null;
  }
  return {
    number,
    url,
    ...(state ? { state } : {}),
    ...(role !== undefined ? { role: role as SessionPrRole | null } : {}),
  };
}

export interface ParsedSessionPrMetadata {
  pr?: {
    number: number;
    url: string;
    state?: 'open' | 'merged' | 'closed';
    role?: SessionPrRole | null;
  };
  bridgePr?: {
    number: number;
    url: string;
    state?: 'open' | 'merged' | 'closed';
    role?: SessionPrRole;
  };
  unbindPr?: SessionPrUnbindTarget;
}

export function parseSessionUnbindPrBody(
  req: Request,
  res: Response,
): SessionPrUnbindTarget | null | undefined {
  const raw: unknown = safeBody(req)['unbindPr'];
  if (raw === undefined) return undefined;
  const candidate = raw as Record<string, unknown> | null;
  const number = candidate?.['number'];
  const url = candidate?.['url'];
  if (
    candidate === null ||
    typeof candidate !== 'object' ||
    Array.isArray(candidate) ||
    typeof number !== 'number' ||
    !Number.isInteger(number) ||
    number <= 0 ||
    (url !== undefined &&
      (typeof url !== 'string' ||
        url.length > SESSION_PR_URL_MAX_LENGTH ||
        !/^https?:\/\//i.test(url) ||
        hasControlCharacter(url)))
  ) {
    res.status(400).json({
      error: `\`unbindPr\` must be an object with a positive integer \`number\` and an optional http(s) \`url\` of at most ${SESSION_PR_URL_MAX_LENGTH} characters, without control characters`,
      code: 'invalid_metadata',
      field: 'unbindPr',
    });
    return null;
  }
  return {
    number,
    ...(url !== undefined ? { url } : {}),
  };
}

export function parseSessionPrMetadataBody(
  req: Request,
  res: Response,
): ParsedSessionPrMetadata | null {
  const pr = parseSessionPrBody(req, res);
  if (pr === null) return null;
  const unbindPr = parseSessionUnbindPrBody(req, res);
  if (unbindPr === null) return null;
  if (pr !== undefined && unbindPr !== undefined) {
    res.status(400).json({
      error: '`unbindPr` cannot be combined with `pr`',
      code: 'invalid_metadata',
      field: 'unbindPr',
    });
    return null;
  }
  const bridgePr =
    pr === undefined
      ? undefined
      : {
          number: pr.number,
          url: pr.url,
          ...(pr.state ? { state: pr.state } : {}),
          ...(pr.role != null ? { role: pr.role } : {}),
        };
  return { pr, bridgePr, unbindPr };
}

export interface PersistedSessionPrMutation {
  prs: Array<ReturnType<typeof toSessionPrInfo>>;
  removed?: boolean;
  removedPr?: ReturnType<typeof toSessionPrInfo>;
}

const UNREADABLE_PR_SIDECAR_MESSAGE =
  'cannot unbind PR: session PR bindings file is unreadable';

/**
 * Read-only pre-check for `unbindPr` mutations so a corrupt sidecar rejects
 * consistently before any live bridge state is mutated, preserving the
 * bridge-first write constraint (no disk writes occur before bridge validation).
 */
export async function assertSessionPrSidecarReadableForUnbind(
  filePath: string,
): Promise<void> {
  const detailed = await readSessionPrsDetailed(filePath);
  if (detailed.status === 'invalid') {
    throw new InvalidSessionMetadataError(
      'unbindPr',
      UNREADABLE_PR_SIDECAR_MESSAGE,
    );
  }
}

export async function assertAcpSessionPrSidecarReadableForUnbind(
  filePath: string,
  metadata: Record<string, unknown>,
): Promise<void> {
  const unbindPr = metadata['unbindPr'];
  if (
    unbindPr !== null &&
    typeof unbindPr === 'object' &&
    !Array.isArray(unbindPr) &&
    typeof (unbindPr as Record<string, unknown>)['number'] === 'number'
  ) {
    await assertSessionPrSidecarReadableForUnbind(filePath);
  }
}

export async function persistSessionPrMetadataMutation(
  filePath: string,
  parsed: Pick<ParsedSessionPrMetadata, 'pr' | 'unbindPr'>,
  options?: { fallbackEmptyOnAbsent?: boolean },
): Promise<PersistedSessionPrMutation | undefined> {
  if (parsed.pr) {
    return {
      prs: (
        await upsertSessionPr(filePath, { ...parsed.pr, source: 'create' })
      ).map(toSessionPrInfo),
    };
  }
  if (parsed.unbindPr) {
    const result = await removeSessionPr(filePath, parsed.unbindPr);
    if (result.status === 'invalid') {
      throw new InvalidSessionMetadataError(
        'unbindPr',
        UNREADABLE_PR_SIDECAR_MESSAGE,
      );
    }
    if (result.status === 'ok') {
      return {
        prs: result.prs.map(toSessionPrInfo),
        removed: result.removed,
        ...(result.removedPr
          ? { removedPr: toSessionPrInfo(result.removedPr) }
          : {}),
      };
    }
    if (result.status === 'absent' && options?.fallbackEmptyOnAbsent) {
      return { prs: [], removed: false };
    }
    return undefined;
  }
  return undefined;
}

export function reconcileLiveSessionPrs(
  bridge: {
    setSessionPrs?: (
      sessionId: string,
      prs: Array<ReturnType<typeof toSessionPrInfo>>,
      options?: { forceNotify?: boolean },
    ) => void;
  },
  sessionId: string,
  persisted: PersistedSessionPrMutation,
  liveRemoved: boolean,
): void {
  // If an out-of-band disk binding (e.g. from `gh pr create` or CLI `/pr`) was
  // removed while this session's live `entry.prs` did not remove it, force a
  // catalog bump and metadata broadcast even when a concurrent rename or
  // unrelated session already advanced the global catalog revision.
  const forceNotify = persisted.removed === true && !liveRemoved;
  if (forceNotify) {
    bridge.setSessionPrs?.(sessionId, persisted.prs, { forceNotify: true });
  } else {
    bridge.setSessionPrs?.(sessionId, persisted.prs);
  }
}

export async function persistAcpSessionPrMetadata(
  prFilePath: string,
  bridge: {
    setSessionPrs?: (
      sessionId: string,
      prs: Array<ReturnType<typeof toSessionPrInfo>>,
      options?: { forceNotify?: boolean },
    ) => void;
  },
  sessionId: string,
  metadata: Record<string, unknown>,
  liveRemoved: boolean,
): Promise<
  | {
      prs: Array<ReturnType<typeof toSessionPrInfo>>;
      unboundPr?: ReturnType<typeof toSessionPrInfo>;
    }
  | undefined
> {
  const boundPr = metadata['pr'];
  if (
    boundPr !== null &&
    typeof boundPr === 'object' &&
    !Array.isArray(boundPr) &&
    typeof (boundPr as Record<string, unknown>)['number'] === 'number' &&
    typeof (boundPr as Record<string, unknown>)['url'] === 'string'
  ) {
    const rec = boundPr as Record<string, unknown>;
    const state = rec['state'];
    const role = rec['role'];
    const persisted = await persistSessionPrMetadataMutation(prFilePath, {
      pr: {
        number: rec['number'] as number,
        url: rec['url'] as string,
        ...(state === 'open' || state === 'merged' || state === 'closed'
          ? { state }
          : {}),
        ...(isSessionPrRole(role) ? { role } : {}),
      },
    });
    if (persisted !== undefined) {
      reconcileLiveSessionPrs(bridge, sessionId, persisted, liveRemoved);
      return { prs: persisted.prs };
    }
    return undefined;
  }
  const unbindPr = metadata['unbindPr'];
  if (
    unbindPr !== null &&
    typeof unbindPr === 'object' &&
    !Array.isArray(unbindPr) &&
    typeof (unbindPr as Record<string, unknown>)['number'] === 'number'
  ) {
    const rec = unbindPr as Record<string, unknown>;
    const unbindUrl = rec['url'];
    const persisted = await persistSessionPrMetadataMutation(prFilePath, {
      unbindPr: {
        number: rec['number'] as number,
        ...(typeof unbindUrl === 'string' ? { url: unbindUrl } : {}),
      },
    });
    if (persisted !== undefined) {
      reconcileLiveSessionPrs(bridge, sessionId, persisted, liveRemoved);
      return {
        prs: persisted.prs,
        ...(persisted.removedPr ? { unboundPr: persisted.removedPr } : {}),
      };
    }
  }
  return undefined;
}
