/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import type { Request, Response } from 'express';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import {
  WORKTREE_SESSION_FILE,
  readWorktreeSessionMarker,
} from '@qwen-code/qwen-code-core/services/gitWorktreeService.js';
import { SessionOrganizationService } from '@qwen-code/qwen-code-core/services/session-organization-service.js';
import {
  SessionService,
  type SessionArchiveState,
} from '@qwen-code/qwen-code-core/services/sessionService.js';
import type {
  AcpSessionBridge,
  BridgeSessionSummary,
} from '../acp-session-bridge.js';
import { isHiddenCatalogSource } from '@qwen-code/serve/support/runtime/agent-session-source.js';
import { runWithConcurrency } from '../concurrency.js';
import { matchesIfNoneMatch } from './if-none-match.js';
import {
  getPersistedSessionListCacheVersions,
  getSessionListCacheClearEpoch,
  hasActivePersistedSessionsCached,
  isBridgeSessionRetirementFenced,
  isPersistedSessionCursor,
  listLiveWorkspaceSessionsForResponse,
  listWorkspaceSessionsForResponse,
  peekFreshPersistedSessionListVersions,
  type ListWorkspaceSessionsOptions,
  type ListWorkspaceSessionsResult,
} from './session-list.js';

const MAX_FAST_ETAG_ENTRIES = 256;
const UNWATCHED_ETAG_MAX_AGE_MS = 2_000;
const WORKTREE_VALIDATION_CONCURRENCY = 8;
const COARSE_FS_CLOCK_TICK_MS = 50;

interface WorktreeMarkerStamp {
  dev: bigint;
  ino: bigint;
  nlink: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
}

interface ActiveWorktreeCheckTarget {
  kind: 'active';
  path: string;
  sessionId: string;
  markerStamp?: WorktreeMarkerStamp;
}

interface RemovedWorktreeSnapshotPairCheck {
  archivePath: string;
  archiveStamp: WorktreeMarkerStamp;
  metaPath: string;
  metaStamp: WorktreeMarkerStamp;
}

interface RemovedWorktreeCheckTarget {
  kind: 'removed';
  path: string;
  sessionId: string;
  snapshotPair?: RemovedWorktreeSnapshotPairCheck;
}

type WorktreeCheckTarget =
  | ActiveWorktreeCheckTarget
  | RemovedWorktreeCheckTarget;

interface RemovedWorktreeParentCheck {
  dir: string;
  stamp: string;
}

interface FastEtagRecord {
  etag: string;
  persistedContentVersion: number;
  persistedSidecarVersion: number;
  orgStamp: string;
  liveFingerprint: string;
  pageSessionIds: readonly string[];
  worktreeTargets: readonly WorktreeCheckTarget[];
  removedWorktreeParents: readonly RemovedWorktreeParentCheck[];
  otherChatsDir?: string;
  otherChatsDirStamp?: string;
  recordedAt: number;
}

export interface SessionListEtagContext {
  bridge: AcpSessionBridge;
  workspaceCwd: string;
  runtimeBaseDir: string | undefined;
  worktreeRoot: string | undefined;
  usePersisted: boolean;
  liveOnly: boolean;
  mergeLive: boolean;
  allowSidecarWrite: boolean;
  options: ListWorkspaceSessionsOptions;
  signal?: AbortSignal;
}

export interface SessionListEtagCapture {
  cacheKey: string;
  resolvedRuntimeBaseDir: string;
  archiveState: SessionArchiveState;
  orgStampBefore: string | undefined;
  otherChatsDir: string | undefined;
  otherChatsDirStampBefore: string | undefined;
}

const fastEtagEntries = new Map<string, FastEtagRecord>();

export function clearSessionListEtagCache(): void {
  fastEtagEntries.clear();
}

export { matchesIfNoneMatch };

export function computeSessionListBodyEtag(bodyJson: string): string {
  const digest = createHash('sha256')
    .update(bodyJson)
    .digest('hex')
    .slice(0, 24);
  return `W/"sl-${digest}"`;
}

function buildFastEtagCacheKey(
  ctx: SessionListEtagContext,
  resolvedRuntimeBaseDir: string,
  archiveState: SessionArchiveState,
): string {
  const o = ctx.options;
  return JSON.stringify([
    getSessionListCacheClearEpoch(),
    resolvedRuntimeBaseDir,
    ctx.workspaceCwd,
    archiveState,
    ctx.usePersisted ? 1 : 0,
    ctx.liveOnly ? 1 : 0,
    ctx.mergeLive ? 1 : 0,
    ctx.allowSidecarWrite ? 1 : 0,
    ctx.worktreeRoot ?? '',
    o.size ?? '',
    o.cursor ?? '',
    o.view ?? '',
    o.group ?? '',
    o.sortBy ?? '',
    o.parentSessionId ?? '',
    o.sourceType ?? '',
    o.sourceId ?? '',
    o.conversationKind ?? '',
  ]);
}

function hashLiveSessions(
  bridge: AcpSessionBridge,
  rawLiveSessions: readonly BridgeSessionSummary[] | undefined,
  mergeLive: boolean,
  liveOnly: boolean,
  archiveState: SessionArchiveState,
  pageSessionIds?: readonly string[],
): string | undefined {
  if (!liveOnly && (!mergeLive || archiveState === 'archived')) {
    if (!pageSessionIds || pageSessionIds.length === 0) return 'no-live';
    const fenced = pageSessionIds
      .filter((id) => isBridgeSessionRetirementFenced(bridge, id))
      .sort();
    return fenced.length === 0 ? 'no-live' : `fenced:${fenced.join(',')}`;
  }
  if (rawLiveSessions === undefined) return undefined;
  const visible = rawLiveSessions
    .filter((session) => !isHiddenCatalogSource(session.sourceType))
    .sort((a, b) => a.sessionId.localeCompare(b.sessionId));
  const fencedIds = pageSessionIds
    ? pageSessionIds
        .filter((id) => isBridgeSessionRetirementFenced(bridge, id))
        .sort()
    : [];
  const hash = createHash('sha256');
  hash.update(JSON.stringify(visible));
  if (fencedIds.length > 0) {
    hash.update('|f:');
    hash.update(fencedIds.join(','));
  }
  return hash.digest('hex').slice(0, 24);
}

function computeLiveFingerprint(
  bridge: AcpSessionBridge,
  workspaceCwd: string,
  mergeLive: boolean,
  liveOnly: boolean,
  archiveState: SessionArchiveState,
  pageSessionIds?: readonly string[],
): string | undefined {
  if (!liveOnly && (!mergeLive || archiveState === 'archived')) {
    return hashLiveSessions(
      bridge,
      undefined,
      mergeLive,
      liveOnly,
      archiveState,
      pageSessionIds,
    );
  }
  let rawLiveSessions: readonly BridgeSessionSummary[];
  try {
    rawLiveSessions = bridge.listWorkspaceSessions(workspaceCwd);
  } catch {
    return undefined;
  }
  return hashLiveSessions(
    bridge,
    rawLiveSessions,
    mergeLive,
    liveOnly,
    archiveState,
    pageSessionIds,
  );
}

async function readOrgStamp(
  workspaceCwd: string,
  resolvedRuntimeBaseDir: string,
  view: ListWorkspaceSessionsOptions['view'],
  signal?: AbortSignal,
): Promise<string> {
  if (view !== 'organized') return 'none';
  signal?.throwIfAborted();
  const storePath = Storage.runWithResolvedRuntimeBaseDir(
    resolvedRuntimeBaseDir,
    () => new SessionOrganizationService(workspaceCwd).getStorePath(),
  );
  try {
    const st = await fsPromises.stat(storePath);
    signal?.throwIfAborted();
    return `${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
  } catch (error) {
    signal?.throwIfAborted();
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'enoent';
    return `err:${Date.now()}`;
  }
}

async function readRegularFileStamp(
  filePath: string,
  signal?: AbortSignal,
): Promise<WorktreeMarkerStamp | undefined> {
  signal?.throwIfAborted();
  try {
    const st = await fsPromises.lstat(filePath, { bigint: true });
    signal?.throwIfAborted();
    if (!st.isFile()) return undefined;
    return {
      dev: st.dev,
      ino: st.ino,
      nlink: st.nlink,
      size: st.size,
      mtimeNs: st.mtimeNs,
      ctimeNs: st.ctimeNs,
    };
  } catch {
    signal?.throwIfAborted();
    return undefined;
  }
}

function markerStampsEqual(
  a: WorktreeMarkerStamp,
  b: WorktreeMarkerStamp,
): boolean {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.nlink === b.nlink &&
    a.size === b.size &&
    a.mtimeNs === b.mtimeNs &&
    a.ctimeNs === b.ctimeNs
  );
}

function isMarkerStampSettled(
  stamp: WorktreeMarkerStamp,
  nowMs: number,
): boolean {
  const latestMs = Math.max(
    Number(stamp.mtimeNs / 1_000_000n),
    Number(stamp.ctimeNs / 1_000_000n),
  );
  return nowMs - latestMs >= COARSE_FS_CLOCK_TICK_MS;
}

async function isPathAbsent(
  targetPath: string,
  signal?: AbortSignal,
): Promise<boolean> {
  signal?.throwIfAborted();
  try {
    await fsPromises.lstat(targetPath);
    signal?.throwIfAborted();
    return false;
  } catch (error) {
    signal?.throwIfAborted();
    return (error as NodeJS.ErrnoException).code === 'ENOENT';
  }
}

async function resolveExistingPathRealpath(
  targetPath: string,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const resolved = path.resolve(targetPath);
  const trailing: string[] = [];
  let current = resolved;
  for (;;) {
    signal?.throwIfAborted();
    try {
      const real = await fsPromises.realpath(current);
      signal?.throwIfAborted();
      return trailing.length === 0
        ? real
        : path.join(real, ...trailing.reverse());
    } catch (error) {
      signal?.throwIfAborted();
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        return undefined;
      }
      const parent = path.dirname(current);
      if (parent === current) return undefined;
      trailing.push(path.basename(current));
      current = parent;
    }
  }
}

async function readDirectoryLstatStamp(
  dirPath: string,
  signal?: AbortSignal,
): Promise<string | undefined> {
  signal?.throwIfAborted();
  try {
    const st = await fsPromises.lstat(dirPath, { bigint: true });
    signal?.throwIfAborted();
    if (!st.isDirectory()) return undefined;
    const real = await fsPromises.realpath(dirPath);
    signal?.throwIfAborted();
    return `${st.dev}:${st.ino}:${st.mode}:${real}`;
  } catch (error) {
    signal?.throwIfAborted();
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      const real = await resolveExistingPathRealpath(dirPath, signal);
      return real !== undefined ? `enoent:${real}` : undefined;
    }
    return undefined;
  }
}

async function readOptionalDirStamp(
  dirPath: string,
  signal?: AbortSignal,
): Promise<string | undefined> {
  signal?.throwIfAborted();
  try {
    const st = await fsPromises.lstat(dirPath, { bigint: true });
    signal?.throwIfAborted();
    if (!st.isDirectory()) return undefined;
    return `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
  } catch (error) {
    signal?.throwIfAborted();
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'enoent';
    return undefined;
  }
}

async function activeWorktreeTargetStillMatches(
  target: ActiveWorktreeCheckTarget,
  signal?: AbortSignal,
): Promise<boolean> {
  signal?.throwIfAborted();
  const markerPath = path.join(target.path, WORKTREE_SESSION_FILE);
  const savedStamp = target.markerStamp;
  if (savedStamp !== undefined) {
    const current = await readRegularFileStamp(markerPath, signal);
    if (current !== undefined && markerStampsEqual(current, savedStamp)) {
      return true;
    }
    target.markerStamp = undefined;
  }
  const preStat = await readRegularFileStamp(markerPath, signal);
  const ownerSessionId = await readWorktreeSessionMarker(target.path);
  signal?.throwIfAborted();
  if (ownerSessionId !== target.sessionId) {
    return false;
  }
  if (preStat !== undefined) {
    const postStat = await readRegularFileStamp(markerPath, signal);
    if (
      postStat !== undefined &&
      markerStampsEqual(preStat, postStat) &&
      isMarkerStampSettled(postStat, Date.now())
    ) {
      target.markerStamp = postStat;
    }
  }
  return true;
}

async function removedWorktreeTargetStillMatches(
  target: RemovedWorktreeCheckTarget,
  signal?: AbortSignal,
): Promise<boolean> {
  if (!(await isPathAbsent(target.path, signal))) {
    return false;
  }
  const pair = target.snapshotPair;
  if (pair === undefined) {
    return true;
  }
  const [curArchive, curMeta] = await Promise.all([
    readRegularFileStamp(pair.archivePath, signal),
    readRegularFileStamp(pair.metaPath, signal),
  ]);
  return (
    curArchive !== undefined &&
    curMeta !== undefined &&
    markerStampsEqual(curArchive, pair.archiveStamp) &&
    markerStampsEqual(curMeta, pair.metaStamp)
  );
}

async function worktreeTargetsStillMatch(
  targets: readonly WorktreeCheckTarget[],
  removedParents: readonly RemovedWorktreeParentCheck[],
  signal?: AbortSignal,
): Promise<boolean> {
  const checks: Array<() => Promise<boolean>> = [];
  for (const parent of removedParents) {
    checks.push(
      async () =>
        (await readDirectoryLstatStamp(parent.dir, signal)) === parent.stamp,
    );
  }
  for (const target of targets) {
    if (target.kind === 'removed') {
      checks.push(() => removedWorktreeTargetStillMatches(target, signal));
    } else {
      checks.push(() => activeWorktreeTargetStillMatches(target, signal));
    }
  }
  if (checks.length === 0) return true;
  let failed = false;
  await runWithConcurrency(
    checks,
    WORKTREE_VALIDATION_CONCURRENCY,
    async (check) => {
      const ok = await check();
      if (!ok) failed = true;
    },
    { signal, shouldStop: () => failed },
  );
  signal?.throwIfAborted();
  return !failed;
}

function getChatsDirForContext(
  workspaceCwd: string,
  resolvedRuntimeBaseDir: string,
  archiveState: SessionArchiveState,
  worktreeRoot: string | undefined,
): string {
  return Storage.runWithResolvedRuntimeBaseDir(resolvedRuntimeBaseDir, () =>
    new SessionService(workspaceCwd, {
      ...(worktreeRoot !== undefined ? { worktreeRoot } : {}),
    }).getChatsDirForArchiveState(archiveState),
  );
}

interface FastEtagCheckResult {
  etag?: string;
  orgStamp?: string;
}

async function checkFastSessionListNotModified(
  ifNoneMatch: string | undefined,
  ctx: SessionListEtagContext,
): Promise<FastEtagCheckResult> {
  if (!ifNoneMatch) return {};
  if (!ctx.usePersisted) return {};

  const archiveState = ctx.options.archiveState ?? 'active';
  const resolvedRuntimeBaseDir = new Storage(
    ctx.workspaceCwd,
    ctx.runtimeBaseDir,
  ).getRuntimeBaseDir();
  const cacheKey = buildFastEtagCacheKey(
    ctx,
    resolvedRuntimeBaseDir,
    archiveState,
  );
  const record = fastEtagEntries.get(cacheKey);
  if (!record || !matchesIfNoneMatch(ifNoneMatch, record.etag)) {
    return {};
  }

  // Check synchronous in-memory live state first so live-session misses avoid
  // unnecessary org-store and chats-directory stat syscalls.
  const liveFingerprint = computeLiveFingerprint(
    ctx.bridge,
    ctx.workspaceCwd,
    ctx.mergeLive,
    ctx.liveOnly,
    archiveState,
    record.pageSessionIds,
  );
  if (
    liveFingerprint === undefined ||
    liveFingerprint !== record.liveFingerprint
  ) {
    return {};
  }

  // Check org store before peeking chats/ so organized-view misses skip
  // chats/ stat in tryFast and reuse this orgStamp during capture.
  const orgStamp = await readOrgStamp(
    ctx.workspaceCwd,
    resolvedRuntimeBaseDir,
    ctx.options.view,
    ctx.signal,
  );
  if (orgStamp !== record.orgStamp) {
    return { orgStamp };
  }

  const chatsDir = getChatsDirForContext(
    ctx.workspaceCwd,
    resolvedRuntimeBaseDir,
    archiveState,
    ctx.worktreeRoot,
  );
  const fresh = await peekFreshPersistedSessionListVersions(
    {
      runtimeBaseDir: resolvedRuntimeBaseDir,
      workspaceCwd: ctx.workspaceCwd,
      archiveState,
    },
    chatsDir,
    ctx.signal,
  );
  ctx.signal?.throwIfAborted();
  if (
    !fresh ||
    fresh.contentVersion !== record.persistedContentVersion ||
    fresh.sidecarVersion !== record.persistedSidecarVersion
  ) {
    return { orgStamp };
  }
  if (
    !fresh.hasHealthyWatcher &&
    Date.now() - record.recordedAt >= UNWATCHED_ETAG_MAX_AGE_MS
  ) {
    return { orgStamp };
  }

  if (record.otherChatsDir !== undefined) {
    const otherStamp = await readOptionalDirStamp(
      record.otherChatsDir,
      ctx.signal,
    );
    if (otherStamp === undefined || otherStamp !== record.otherChatsDirStamp) {
      return { orgStamp };
    }
  }

  if (
    (record.worktreeTargets.length > 0 ||
      record.removedWorktreeParents.length > 0) &&
    !(await worktreeTargetsStillMatch(
      record.worktreeTargets,
      record.removedWorktreeParents,
      ctx.signal,
    ))
  ) {
    return { orgStamp };
  }

  // Refresh LRU recency.
  fastEtagEntries.delete(cacheKey);
  fastEtagEntries.set(cacheKey, record);
  return { etag: record.etag, orgStamp };
}

/**
 * Checks whether a conditional `GET .../sessions` request with `If-None-Match`
 * can be answered immediately with `304 Not Modified` without scanning or
 * rebuilding the session list.
 */
export async function tryFastSessionListNotModified(
  ifNoneMatch: string | undefined,
  ctx: SessionListEtagContext,
): Promise<string | undefined> {
  return (await checkFastSessionListNotModified(ifNoneMatch, ctx)).etag;
}

export async function captureSessionListEtagBefore(
  ctx: SessionListEtagContext,
  prefetchedOrgStamp?: string,
): Promise<SessionListEtagCapture> {
  const archiveState = ctx.options.archiveState ?? 'active';
  const resolvedRuntimeBaseDir = new Storage(
    ctx.workspaceCwd,
    ctx.runtimeBaseDir,
  ).getRuntimeBaseDir();
  const cacheKey = buildFastEtagCacheKey(
    ctx,
    resolvedRuntimeBaseDir,
    archiveState,
  );
  const orgStampBefore = ctx.usePersisted
    ? (prefetchedOrgStamp ??
      (await readOrgStamp(
        ctx.workspaceCwd,
        resolvedRuntimeBaseDir,
        ctx.options.view,
        ctx.signal,
      )))
    : 'none';
  const otherChatsDir =
    ctx.usePersisted && archiveState === 'active'
      ? getChatsDirForContext(
          ctx.workspaceCwd,
          resolvedRuntimeBaseDir,
          'archived',
          ctx.worktreeRoot,
        )
      : undefined;
  const otherChatsDirStampBefore =
    otherChatsDir !== undefined
      ? await readOptionalDirStamp(otherChatsDir, ctx.signal)
      : undefined;
  return {
    cacheKey,
    resolvedRuntimeBaseDir,
    archiveState,
    orgStampBefore,
    otherChatsDir,
    otherChatsDirStampBefore,
  };
}

export async function recordSessionListResponseEtag(
  ctx: SessionListEtagContext,
  capture: SessionListEtagCapture,
  result: ListWorkspaceSessionsResult,
  etag: string,
  observedLiveSessions: readonly BridgeSessionSummary[] | undefined,
  observedCatalogVersions:
    | { contentVersion: number; sidecarVersion: number }
    | undefined,
): Promise<void> {
  if (result.liveMergeFailed || result.truncated || !ctx.usePersisted) return;
  if (observedCatalogVersions === undefined) return;

  const pageSessionIds = result.sessions.map((s) => s.sessionId);
  const liveFingerprintWithFence = hashLiveSessions(
    ctx.bridge,
    observedLiveSessions,
    ctx.mergeLive,
    ctx.liveOnly,
    capture.archiveState,
    pageSessionIds,
  );
  if (liveFingerprintWithFence === undefined) return;

  const orgStamp = await readOrgStamp(
    ctx.workspaceCwd,
    capture.resolvedRuntimeBaseDir,
    ctx.options.view,
    ctx.signal,
  );
  if (orgStamp !== capture.orgStampBefore) return;

  const worktreeTargets: WorktreeCheckTarget[] = [];
  const removedSessions: Array<{
    sessionId: string;
    path: string;
    archiveKey: string;
    canRestore: boolean;
    target: RemovedWorktreeCheckTarget;
  }> = [];
  for (const session of result.sessions) {
    const wt = session.worktree;
    if (!wt) continue;
    if (wt.worktreeRemoved !== undefined) {
      if (!wt.path) {
        fastEtagEntries.delete(capture.cacheKey);
        return;
      }
      const target: RemovedWorktreeCheckTarget = {
        kind: 'removed',
        path: wt.path,
        sessionId: session.sessionId,
      };
      removedSessions.push({
        sessionId: session.sessionId,
        path: wt.path,
        archiveKey: wt.worktreeRemoved.archiveKey,
        canRestore: wt.canRestore === true,
        target,
      });
      worktreeTargets.push(target);
    } else if (wt.path) {
      worktreeTargets.push({
        kind: 'active',
        path: wt.path,
        sessionId: session.sessionId,
      });
    }
  }

  const removedWorktreeParents: RemovedWorktreeParentCheck[] = [];
  let otherChatsDir: string | undefined;
  let otherChatsDirStamp: string | undefined;
  if (removedSessions.length > 0) {
    const chatsDir = getChatsDirForContext(
      ctx.workspaceCwd,
      capture.resolvedRuntimeBaseDir,
      capture.archiveState,
      ctx.worktreeRoot,
    );
    if (capture.archiveState === 'active') {
      if (
        capture.otherChatsDir === undefined ||
        capture.otherChatsDirStampBefore === undefined
      ) {
        fastEtagEntries.delete(capture.cacheKey);
        return;
      }
      const afterOtherStamp = await readOptionalDirStamp(
        capture.otherChatsDir,
        ctx.signal,
      );
      if (
        afterOtherStamp === undefined ||
        afterOtherStamp !== capture.otherChatsDirStampBefore
      ) {
        fastEtagEntries.delete(capture.cacheKey);
        return;
      }
      otherChatsDir = capture.otherChatsDir;
      otherChatsDirStamp = afterOtherStamp;
    }

    const uniqueParentDirs = [
      ...new Set(removedSessions.map((entry) => path.dirname(entry.path))),
    ];
    let removedValid = true;
    await runWithConcurrency(
      uniqueParentDirs,
      WORKTREE_VALIDATION_CONCURRENCY,
      async (dir) => {
        const stamp = await readDirectoryLstatStamp(dir, ctx.signal);
        if (stamp === undefined) {
          removedValid = false;
          return;
        }
        removedWorktreeParents.push({ dir, stamp });
      },
      { signal: ctx.signal, shouldStop: () => !removedValid },
    );
    if (!removedValid) {
      fastEtagEntries.delete(capture.cacheKey);
      return;
    }

    await runWithConcurrency(
      removedSessions,
      WORKTREE_VALIDATION_CONCURRENCY,
      async (entry) => {
        if (!(await isPathAbsent(entry.path, ctx.signal))) {
          removedValid = false;
          return;
        }
        // If active canRestore relies on an interrupted snapshot move in
        // chats/archive rather than a complete owned pair inside chats/, or if
        // a same-key snapshot file already exists in chats/archive (where an
        // in-place repair would not change directory mtime), skip memoization.
        if (capture.archiveState === 'active') {
          if (
            !entry.archiveKey.endsWith('.tar.gz') ||
            entry.archiveKey.includes('/') ||
            entry.archiveKey.includes('\\') ||
            entry.archiveKey.includes('..') ||
            entry.archiveKey.includes('\0')
          ) {
            removedValid = false;
            return;
          }
          const metaKey = `${entry.archiveKey.slice(0, -'.tar.gz'.length)}.json`;
          const archivePath = path.join(chatsDir, entry.archiveKey);
          const metaPath = path.join(chatsDir, metaKey);
          if (entry.canRestore) {
            const [archiveInChats, metaInChats] = await Promise.all([
              readRegularFileStamp(archivePath, ctx.signal),
              readRegularFileStamp(metaPath, ctx.signal),
            ]);
            if (
              archiveInChats === undefined ||
              metaInChats === undefined ||
              archiveInChats.nlink !== 1n ||
              metaInChats.nlink !== 1n
            ) {
              removedValid = false;
            } else {
              entry.target.snapshotPair = {
                archivePath,
                archiveStamp: archiveInChats,
                metaPath,
                metaStamp: metaInChats,
              };
            }
          } else {
            // Skip memoization if both pair files still exist in chats/ (a
            // transient read failure or temporary fence could have forced
            // canRestore=false without mutating disk) or if either pair member
            // sits in chats/archive (where an in-place repair would not change
            // directory mtime).
            const [archiveAbsentInChats, metaAbsentInChats] = await Promise.all(
              [
                isPathAbsent(archivePath, ctx.signal),
                isPathAbsent(metaPath, ctx.signal),
              ],
            );
            if (!archiveAbsentInChats && !metaAbsentInChats) {
              removedValid = false;
            } else if (otherChatsDir !== undefined) {
              const [archiveAbsent, metaAbsent] = await Promise.all([
                isPathAbsent(
                  path.join(otherChatsDir, entry.archiveKey),
                  ctx.signal,
                ),
                isPathAbsent(path.join(otherChatsDir, metaKey), ctx.signal),
              ]);
              if (!archiveAbsent || !metaAbsent) {
                removedValid = false;
              }
            }
          }
        }
      },
      { signal: ctx.signal, shouldStop: () => !removedValid },
    );
    if (!removedValid) {
      fastEtagEntries.delete(capture.cacheKey);
      return;
    }
  }

  // Check versions synchronously right before writing fastEtagEntries so no
  // await sits between version validation and cache insertion.
  const versions = getPersistedSessionListCacheVersions({
    runtimeBaseDir: capture.resolvedRuntimeBaseDir,
    workspaceCwd: ctx.workspaceCwd,
    archiveState: capture.archiveState,
  });
  if (
    !versions ||
    versions.contentVersion !== observedCatalogVersions.contentVersion ||
    versions.sidecarVersion !== observedCatalogVersions.sidecarVersion
  ) {
    return;
  }

  if (
    fastEtagEntries.size >= MAX_FAST_ETAG_ENTRIES &&
    !fastEtagEntries.has(capture.cacheKey)
  ) {
    const oldest = fastEtagEntries.keys().next().value;
    if (oldest !== undefined) fastEtagEntries.delete(oldest);
  }
  fastEtagEntries.set(capture.cacheKey, {
    etag,
    persistedContentVersion: versions.contentVersion,
    persistedSidecarVersion: versions.sidecarVersion,
    orgStamp,
    liveFingerprint: liveFingerprintWithFence,
    pageSessionIds,
    worktreeTargets,
    removedWorktreeParents,
    ...(otherChatsDir !== undefined
      ? { otherChatsDir, otherChatsDirStamp }
      : {}),
    recordedAt: Date.now(),
  });
}

export async function resolveUsePersistedForSessionList(params: {
  readOnlySecondary: boolean;
  liveOnly: boolean;
  isPrimary: boolean;
  workspaceCwd: string;
  runtimeBaseDir: string | undefined;
  worktreeRoot: string | undefined;
  options: ListWorkspaceSessionsOptions;
  signal: AbortSignal;
}): Promise<boolean> {
  const { options, signal } = params;
  const hasPersistedFilter =
    options.view === 'organized' ||
    options.sortBy === 'lastUserPromptAt' ||
    options.sortBy === 'recencyAt' ||
    options.archiveState === 'archived' ||
    options.parentSessionId !== undefined ||
    options.sourceType !== undefined;
  let usePersisted = params.readOnlySecondary;
  if (!usePersisted && !params.liveOnly) {
    if (params.isPrimary || hasPersistedFilter) {
      usePersisted = true;
    } else if (options.cursor !== undefined && options.cursor !== '') {
      usePersisted = isPersistedSessionCursor(options.cursor);
    } else {
      try {
        usePersisted = await hasActivePersistedSessionsCached(
          params.workspaceCwd,
          {
            runtimeBaseDir: params.runtimeBaseDir,
            worktreeRoot: params.worktreeRoot,
            signal,
          },
        );
      } catch {
        signal.throwIfAborted();
        usePersisted = false;
      }
    }
  }
  if (
    !usePersisted &&
    (options.view !== undefined ||
      options.archiveState === 'archived' ||
      options.parentSessionId !== undefined ||
      options.sourceType !== undefined)
  ) {
    throw new Error('session list live path received persisted-only options');
  }
  return usePersisted;
}

export async function sendSessionListWithEtag(
  req: Request,
  res: Response,
  ctx: SessionListEtagContext,
  runPersisted: <T>(fn: () => Promise<T>) => Promise<T>,
): Promise<void> {
  const ifNoneMatch = req.header('if-none-match');
  const fastCheck = await checkFastSessionListNotModified(ifNoneMatch, ctx);
  ctx.signal?.throwIfAborted();
  if (res.destroyed) return;
  if (fastCheck.etag !== undefined) {
    res.setHeader('ETag', fastCheck.etag);
    res.setHeader('Cache-Control', 'private, no-cache');
    res.status(304).end();
    return;
  }

  const capture = await captureSessionListEtagBefore(ctx, fastCheck.orgStamp);
  ctx.signal?.throwIfAborted();
  let observedLiveSessions: readonly BridgeSessionSummary[] | undefined;
  let observedCatalogVersions:
    | { contentVersion: number; sidecarVersion: number }
    | undefined;
  const onLiveSessionsObserved = (
    sessions: readonly BridgeSessionSummary[],
  ) => {
    observedLiveSessions = sessions;
  };
  const onCatalogVersionsObserved = (
    versions: { contentVersion: number; sidecarVersion: number } | undefined,
  ) => {
    observedCatalogVersions = versions;
  };
  const result = ctx.usePersisted
    ? await runPersisted(() =>
        listWorkspaceSessionsForResponse(
          ctx.bridge,
          ctx.workspaceCwd,
          ctx.options,
          {
            mergeLive: ctx.mergeLive,
            allowSidecarWrite: ctx.allowSidecarWrite,
            runtimeBaseDir: ctx.runtimeBaseDir,
            worktreeRoot: ctx.worktreeRoot,
            signal: ctx.signal,
            onLiveSessionsObserved,
            onCatalogVersionsObserved,
          },
        ),
      )
    : await listLiveWorkspaceSessionsForResponse(
        ctx.bridge,
        ctx.workspaceCwd,
        ctx.options,
        {
          runtimeBaseDir: ctx.runtimeBaseDir,
          signal: ctx.signal,
          onLiveSessionsObserved,
        },
      );
  ctx.signal?.throwIfAborted();
  if (res.destroyed) return;

  const payload = {
    sessions: result.sessions,
    ...(result.nextCursor != null ? { nextCursor: result.nextCursor } : {}),
    ...(result.liveMergeFailed ? { liveMergeFailed: true } : {}),
    ...(result.truncated ? { truncated: true } : {}),
  };
  const bodyJson = JSON.stringify(payload);
  const etag = computeSessionListBodyEtag(bodyJson);
  await recordSessionListResponseEtag(
    ctx,
    capture,
    result,
    etag,
    observedLiveSessions,
    observedCatalogVersions,
  );
  ctx.signal?.throwIfAborted();
  if (res.destroyed) return;

  res.setHeader('ETag', etag);
  res.setHeader('Cache-Control', 'private, no-cache');
  if (matchesIfNoneMatch(ifNoneMatch, etag)) {
    res.status(304).end();
    return;
  }
  res.status(200).type('application/json').send(bodyJson);
}
