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
import { getCronFilePath } from '@qwen-code/qwen-code-core/services/cronTasksFile.js';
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
import {
  clearWorktreeStatCache,
  deleteSharedWorktreeMarkerStamp,
  getSharedWorktreeMarkerStamp,
  runWorktreeStatSingleFlight,
  setSharedWorktreeMarkerStamp,
} from './session-list-worktree-stat-cache.js';
import { runWithConcurrency } from '../concurrency.js';
import {
  captureUnwatchedPageSidecars,
  verifyUnwatchedPageSidecars,
  type UnwatchedTrackedSidecar,
} from './persisted-session-list-unwatched-revalidation.js';
import {
  clearLiveFingerprintCache,
  computeLiveFingerprint,
  hashLiveSessions,
} from './session-list-live-fingerprint.js';
import { matchesIfNoneMatch } from './if-none-match.js';
import {
  getPersistedSessionListCacheVersions,
  getSessionListCacheClearEpoch,
  hasActivePersistedSessionsCached,
  isPersistedSessionCursor,
  listLiveWorkspaceSessionsForResponse,
  listWorkspaceSessionsForResponse,
  peekFreshPersistedSessionListVersions,
  type ListWorkspaceSessionsOptions,
  type ListWorkspaceSessionsResult,
  type PersistedRowSidecarSnapshot,
  type VerifiedPendingTaskState,
  type VerifiedPersistedSidecarsCandidate,
} from './session-list.js';

const MAX_FAST_ETAG_ENTRIES = 256;
const UNWATCHED_ETAG_MAX_AGE_MS = 2_000;
const UNWATCHED_FINGERPRINT_ETAG_MAX_AGE_MS = 300_000;
const WORKTREE_VALIDATION_CONCURRENCY = 32;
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
  dirStamp?: string;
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

interface UnmarkedWorktreeCheckTarget {
  kind: 'unmarked';
  path: string;
  sessionId: string;
}

type WorktreeCheckTarget =
  | ActiveWorktreeCheckTarget
  | RemovedWorktreeCheckTarget
  | UnmarkedWorktreeCheckTarget;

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
  cronTasksFile?: string;
  cronTasksStamp?: string;
  unwatchedSidecarsTracked?: boolean;
  unwatchedSidecarChecks?: readonly UnwatchedTrackedSidecar[];
  persistedRowSidecars?: ReadonlyMap<string, PersistedRowSidecarSnapshot>;
  pendingTaskState?: VerifiedPendingTaskState;
  recordedAt: number;
}

export interface SessionListPersistedReuseObservations {
  persistedRowSidecars?: ReadonlyMap<string, PersistedRowSidecarSnapshot>;
  pendingTaskState?: VerifiedPendingTaskState;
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
  paginateMerged?: boolean;
  includeGroups?: boolean;
  signal?: AbortSignal;
}

export interface SessionListEtagCapture {
  cacheKey: string;
  resolvedRuntimeBaseDir: string;
  archiveState: SessionArchiveState;
  orgStampBefore: string | undefined;
  otherChatsDir: string | undefined;
  otherChatsDirStampBefore: string | undefined;
  cronTasksFile?: string;
  cronTasksStampBefore?: string;
  startedAtMs?: number;
  reusableRecord?: FastEtagRecord;
  reusableAllowWhenUnwatched?: boolean;
}

interface CachedDirectoryResolution {
  pathStamp: string;
  parentStamp: string;
  real: string;
}

const MAX_DIRECTORY_RESOLUTION_CACHE_ENTRIES = 1024;
const fastEtagEntries = new Map<string, FastEtagRecord>();
const directoryResolutionCache = new Map<string, CachedDirectoryResolution>();

export function clearSessionListEtagCache(): void {
  fastEtagEntries.clear();
  directoryResolutionCache.clear();
  clearWorktreeStatCache();
  clearLiveFingerprintCache();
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
    ctx.paginateMerged ? 1 : 0,
    ctx.includeGroups ? 1 : 0,
    ctx.worktreeRoot ?? '',
    o.size ?? '',
    o.cursor ?? '',
    o.view ?? '',
    o.group ?? '',
    o.sortBy ?? '',
    o.groupByParent === true,
    o.parentSessionId ?? '',
    o.sourceType ?? '',
    o.sourceId ?? '',
    o.conversationKind ?? '',
  ]);
}

async function readOrgStamp(
  workspaceCwd: string,
  resolvedRuntimeBaseDir: string,
  view: ListWorkspaceSessionsOptions['view'],
  includeGroups: boolean | undefined,
  signal?: AbortSignal,
): Promise<string> {
  if (view !== 'organized' && includeGroups !== true) return 'none';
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
  return runWorktreeStatSingleFlight(
    `file:${filePath}`,
    signal,
    async (): Promise<WorktreeMarkerStamp | undefined> => {
      try {
        const st = await fsPromises.lstat(filePath, { bigint: true });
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
        return undefined;
      }
    },
  );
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
  return runWorktreeStatSingleFlight(
    `absent:${targetPath}`,
    signal,
    async (): Promise<boolean> => {
      try {
        await fsPromises.lstat(targetPath);
        return false;
      } catch (error) {
        return (error as NodeJS.ErrnoException).code === 'ENOENT';
      }
    },
  );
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

interface DirectoryAncestorStampCache {
  readonly ancestors: Map<string, Promise<string | undefined>>;
  readonly parents: Map<string, Promise<string | undefined>>;
}

function createDirectoryAncestorStampCache(): DirectoryAncestorStampCache {
  return {
    ancestors: new Map(),
    parents: new Map(),
  };
}

async function readSingleDirectoryAncestorStamp(
  ancestorPath: string,
): Promise<string | undefined> {
  return runWorktreeStatSingleFlight(
    `ancestor:${ancestorPath}`,
    undefined,
    async (): Promise<string | undefined> => {
      try {
        const st = await fsPromises.lstat(ancestorPath, { bigint: true });
        if (st.isDirectory()) {
          // Omit mtime/ctime on real directories: creating or removing
          // unrelated siblings in `/tmp` or `<workspace>` changes directory
          // mtime/ctime without changing `realpath(dirPath)`. Replacing the
          // directory with a symlink or different directory changes dev/ino/mode.
          return `dir:${st.dev}:${st.ino}:${st.mode}`;
        }
        if (st.isSymbolicLink()) {
          const target = await fsPromises.readlink(ancestorPath);
          return `lnk:${st.dev}:${st.ino}:${st.mode}:${st.mtimeNs}:${st.ctimeNs}:${target}`;
        }
        return undefined;
      } catch {
        return undefined;
      }
    },
  );
}

async function readDirectoryResolutionParentStamp(
  dirPath: string,
  ancestorCache?: DirectoryAncestorStampCache,
): Promise<string | undefined> {
  const parentDir = path.dirname(path.resolve(dirPath));
  const cachedParent = ancestorCache?.parents.get(parentDir);
  if (cachedParent !== undefined) {
    return cachedParent;
  }
  const compute = async (): Promise<string | undefined> => {
    const ancestors: string[] = [];
    let current = parentDir;
    for (;;) {
      ancestors.push(current);
      const parent = path.dirname(current);
      if (parent === current) break;
      current = parent;
    }
    const stamps = await Promise.all(
      ancestors.map((ancestor) => {
        const cachedAncestor = ancestorCache?.ancestors.get(ancestor);
        if (cachedAncestor !== undefined) {
          return cachedAncestor;
        }
        const probe = readSingleDirectoryAncestorStamp(ancestor);
        if (ancestorCache !== undefined) {
          probe.catch(() => undefined);
          ancestorCache.ancestors.set(ancestor, probe);
        }
        return probe;
      }),
    );
    if (stamps.some((stamp) => stamp === undefined)) {
      return undefined;
    }
    return stamps.join('|');
  };
  const promise = compute();
  if (ancestorCache !== undefined) {
    promise.catch(() => undefined);
    ancestorCache.parents.set(parentDir, promise);
  }
  return promise;
}

async function readDirectoryLstatStamp(
  dirPath: string,
  signal?: AbortSignal,
  ancestorCache?: DirectoryAncestorStampCache,
): Promise<string | undefined> {
  const resolvedKey = path.resolve(dirPath);
  return runWorktreeStatSingleFlight(
    `dir:${resolvedKey}`,
    signal,
    async (): Promise<string | undefined> => {
      try {
        const st = await fsPromises.lstat(dirPath, { bigint: true });
        if (!st.isDirectory()) return undefined;
        const pathStamp = `${st.dev}:${st.ino}:${st.mode}`;
        const parentStamp = await readDirectoryResolutionParentStamp(
          dirPath,
          ancestorCache,
        );
        if (parentStamp !== undefined) {
          const cached = directoryResolutionCache.get(resolvedKey);
          if (
            cached !== undefined &&
            cached.pathStamp === pathStamp &&
            cached.parentStamp === parentStamp
          ) {
            return `${pathStamp}:${cached.real}`;
          }
        }
        signal?.throwIfAborted();
        const real = await fsPromises.realpath(dirPath);
        signal?.throwIfAborted();
        if (parentStamp !== undefined) {
          if (
            directoryResolutionCache.size >=
              MAX_DIRECTORY_RESOLUTION_CACHE_ENTRIES &&
            !directoryResolutionCache.has(resolvedKey)
          ) {
            const oldest = directoryResolutionCache.keys().next().value;
            if (oldest !== undefined) directoryResolutionCache.delete(oldest);
          }
          directoryResolutionCache.set(resolvedKey, {
            pathStamp,
            parentStamp,
            real,
          });
        }
        return `${pathStamp}:${real}`;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          const real = await resolveExistingPathRealpath(dirPath, signal);
          return real !== undefined ? `enoent:${real}` : undefined;
        }
        return undefined;
      }
    },
  );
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

interface CronTasksStampObservation {
  stamp: string;
  settled: boolean;
}

async function readCronTasksStamp(
  filePath: string,
  signal?: AbortSignal,
  referenceNowMs?: number,
): Promise<CronTasksStampObservation | undefined> {
  signal?.throwIfAborted();
  try {
    const st = await fsPromises.lstat(filePath, { bigint: true });
    signal?.throwIfAborted();
    if (!st.isFile()) return undefined;
    const fileStamp: WorktreeMarkerStamp = {
      dev: st.dev,
      ino: st.ino,
      nlink: st.nlink,
      size: st.size,
      mtimeNs: st.mtimeNs,
      ctimeNs: st.ctimeNs,
    };
    return {
      stamp: `file:${st.dev}:${st.ino}:${st.nlink}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`,
      settled:
        referenceNowMs === undefined
          ? true
          : isMarkerStampSettled(fileStamp, referenceNowMs),
    };
  } catch (error) {
    signal?.throwIfAborted();
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      return undefined;
    }
    const parentStamp = await readOptionalDirStamp(
      path.dirname(filePath),
      signal,
    );
    if (parentStamp === undefined) return undefined;
    return { stamp: `enoent:${parentStamp}`, settled: true };
  }
}

async function activeWorktreeTargetStillMatches(
  target: ActiveWorktreeCheckTarget,
  signal?: AbortSignal,
  ancestorCache?: DirectoryAncestorStampCache,
): Promise<boolean> {
  signal?.throwIfAborted();
  if (target.dirStamp !== undefined) {
    const currentDirStamp = await readDirectoryLstatStamp(
      target.path,
      signal,
      ancestorCache,
    );
    if (currentDirStamp !== target.dirStamp) {
      return false;
    }
  }
  const markerPath = path.join(target.path, WORKTREE_SESSION_FILE);
  const savedStamp =
    target.markerStamp ??
    getSharedWorktreeMarkerStamp(markerPath, target.sessionId);
  if (savedStamp !== undefined) {
    const current = await readRegularFileStamp(markerPath, signal);
    if (current !== undefined && markerStampsEqual(current, savedStamp)) {
      target.markerStamp = savedStamp;
      return true;
    }
    target.markerStamp = undefined;
    deleteSharedWorktreeMarkerStamp(markerPath);
  }
  const preStat = await readRegularFileStamp(markerPath, signal);
  const ownerSessionId = await runWorktreeStatSingleFlight(
    `marker:${target.path}`,
    signal,
    () => readWorktreeSessionMarker(target.path),
  );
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
      setSharedWorktreeMarkerStamp(markerPath, target.sessionId, postStat);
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

async function unmarkedWorktreeTargetStillMatches(
  target: UnmarkedWorktreeCheckTarget,
  signal?: AbortSignal,
): Promise<boolean> {
  const ownerSessionId = await runWorktreeStatSingleFlight(
    `marker:${target.path}`,
    signal,
    () => readWorktreeSessionMarker(target.path),
  );
  signal?.throwIfAborted();
  return ownerSessionId !== target.sessionId;
}

async function worktreeTargetsStillMatch(
  targets: readonly WorktreeCheckTarget[],
  removedParents: readonly RemovedWorktreeParentCheck[],
  signal?: AbortSignal,
): Promise<boolean> {
  const ancestorCache = createDirectoryAncestorStampCache();
  const checks: Array<() => Promise<boolean>> = [];
  for (const parent of removedParents) {
    checks.push(
      async () =>
        (await readDirectoryLstatStamp(parent.dir, signal, ancestorCache)) ===
        parent.stamp,
    );
  }
  for (const target of targets) {
    if (target.kind === 'removed') {
      checks.push(() => removedWorktreeTargetStillMatches(target, signal));
    } else if (target.kind === 'unmarked') {
      checks.push(() => unmarkedWorktreeTargetStillMatches(target, signal));
    } else {
      checks.push(() =>
        activeWorktreeTargetStillMatches(target, signal, ancestorCache),
      );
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

export interface FastEtagCheckResult {
  etag?: string;
  orgStamp?: string;
}

function sameSessionIdSet(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  let sameOrder = true;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) {
      sameOrder = false;
      break;
    }
  }
  if (sameOrder) return true;
  const setA = new Set(a);
  if (setA.size !== b.length) return false;
  for (const id of b) {
    if (!setA.has(id)) return false;
  }
  return true;
}

function worktreeShapeMatchesReusableSidecar(
  session: BridgeSessionSummary,
  reusable: PersistedRowSidecarSnapshot | undefined,
): boolean {
  const actual = session.worktree;
  const expected = reusable?.worktree;
  if (actual === undefined && expected === undefined) return true;
  if (actual === undefined || expected === undefined) return false;
  return (
    actual.path === expected.path &&
    (actual.worktreeRemoved?.archiveKey ?? undefined) ===
      (expected.worktreeRemoved?.archiveKey ?? undefined) &&
    (actual.canRestore === true) === (expected.canRestore === true)
  );
}

async function validateRecordPersistedInvariants(
  record: FastEtagRecord,
  ctx: SessionListEtagContext,
  resolvedRuntimeBaseDir: string,
  archiveState: SessionArchiveState,
): Promise<{ valid: boolean; orgStamp: string }> {
  // Check org store before peeking chats/ so organized-view misses skip
  // chats/ stat in tryFast and reuse this orgStamp during capture.
  const orgStamp = await readOrgStamp(
    ctx.workspaceCwd,
    resolvedRuntimeBaseDir,
    ctx.options.view,
    ctx.includeGroups,
    ctx.signal,
  );
  if (orgStamp !== record.orgStamp) {
    return { valid: false, orgStamp };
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
    record.pageSessionIds,
  );
  ctx.signal?.throwIfAborted();
  if (
    !fresh ||
    fresh.contentVersion !== record.persistedContentVersion ||
    fresh.sidecarVersion !== record.persistedSidecarVersion
  ) {
    return { valid: false, orgStamp };
  }
  const etagAgeMs = Date.now() - record.recordedAt;
  if (etagAgeMs < 0) {
    return { valid: false, orgStamp };
  }
  if (!fresh.hasHealthyWatcher) {
    if (fresh.fingerprintVerified && record.unwatchedSidecarsTracked) {
      if (etagAgeMs >= UNWATCHED_FINGERPRINT_ETAG_MAX_AGE_MS) {
        return { valid: false, orgStamp };
      }
      if (
        record.unwatchedSidecarChecks !== undefined &&
        record.unwatchedSidecarChecks.length > 0 &&
        !(await verifyUnwatchedPageSidecars(
          record.unwatchedSidecarChecks,
          ctx.signal,
        ))
      ) {
        return { valid: false, orgStamp };
      }
    } else if (etagAgeMs >= UNWATCHED_ETAG_MAX_AGE_MS) {
      return { valid: false, orgStamp };
    }
  }

  if (record.otherChatsDir !== undefined) {
    const otherStamp = await readOptionalDirStamp(
      record.otherChatsDir,
      ctx.signal,
    );
    if (otherStamp === undefined || otherStamp !== record.otherChatsDirStamp) {
      return { valid: false, orgStamp };
    }
  }

  if (record.cronTasksFile !== undefined) {
    const cronObserved = await readCronTasksStamp(
      record.cronTasksFile,
      ctx.signal,
    );
    if (
      cronObserved === undefined ||
      cronObserved.stamp !== record.cronTasksStamp
    ) {
      return { valid: false, orgStamp };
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
    return { valid: false, orgStamp };
  }

  return { valid: true, orgStamp };
}

export async function checkFastSessionListNotModified(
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

  const validated = await validateRecordPersistedInvariants(
    record,
    ctx,
    resolvedRuntimeBaseDir,
    archiveState,
  );
  if (!validated.valid) {
    return { orgStamp: validated.orgStamp };
  }

  // Refresh LRU recency.
  fastEtagEntries.delete(cacheKey);
  fastEtagEntries.set(cacheKey, record);
  return { etag: record.etag, orgStamp: validated.orgStamp };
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

export function getReusablePersistedListOptions(
  capture: SessionListEtagCapture,
): {
  prefetchedOrgStamp?: string;
  verifiedPersistedSidecarsCandidate?: VerifiedPersistedSidecarsCandidate;
  verifiedPendingTaskState?: VerifiedPendingTaskState;
} {
  const reusable = capture.reusableRecord;
  return {
    ...(capture.orgStampBefore !== undefined
      ? { prefetchedOrgStamp: capture.orgStampBefore }
      : {}),
    ...(reusable?.persistedRowSidecars !== undefined
      ? {
          verifiedPersistedSidecarsCandidate: {
            expectedVersions: {
              contentVersion: reusable.persistedContentVersion,
              sidecarVersion: reusable.persistedSidecarVersion,
            },
            sidecars: reusable.persistedRowSidecars,
            allowWhenUnwatched: capture.reusableAllowWhenUnwatched === true,
          },
        }
      : {}),
    ...(reusable?.cronTasksFile !== undefined &&
    reusable.pendingTaskState !== undefined
      ? { verifiedPendingTaskState: reusable.pendingTaskState }
      : {}),
  };
}

async function validateReusableRecordForCapture(
  record: FastEtagRecord,
  ctx: SessionListEtagContext,
  resolvedRuntimeBaseDir: string,
  archiveState: SessionArchiveState,
  prefetched: {
    orgStamp: string;
    otherChatsDir: string | undefined;
    otherChatsDirStamp: string | undefined;
    cronTasksFile: string | undefined;
    cronTasksStamp: string | undefined;
  },
): Promise<{ allowWhenUnwatched: boolean } | undefined> {
  if (prefetched.orgStamp !== record.orgStamp) return undefined;
  if (
    record.otherChatsDir !== undefined &&
    (prefetched.otherChatsDir !== record.otherChatsDir ||
      prefetched.otherChatsDirStamp === undefined ||
      prefetched.otherChatsDirStamp !== record.otherChatsDirStamp)
  ) {
    return undefined;
  }
  if (
    record.cronTasksFile !== undefined &&
    (prefetched.cronTasksFile !== record.cronTasksFile ||
      prefetched.cronTasksStamp === undefined ||
      prefetched.cronTasksStamp !== record.cronTasksStamp)
  ) {
    return undefined;
  }

  // Use the synchronous in-memory cache version check here; the upcoming
  // `listAllPersistedSummaries` lookup performs authoritative directory
  // freshness verification and compares its final versions against this record.
  const current = getPersistedSessionListCacheVersions({
    runtimeBaseDir: resolvedRuntimeBaseDir,
    workspaceCwd: ctx.workspaceCwd,
    archiveState,
  });
  if (
    !current ||
    current.contentVersion !== record.persistedContentVersion ||
    current.sidecarVersion !== record.persistedSidecarVersion
  ) {
    return undefined;
  }

  const etagAgeMs = Date.now() - record.recordedAt;
  if (etagAgeMs < 0) return undefined;

  let allowWhenUnwatched = false;
  if (!current.hasHealthyWatcher) {
    if (current.fingerprintBacked === true && record.unwatchedSidecarsTracked) {
      if (etagAgeMs >= UNWATCHED_FINGERPRINT_ETAG_MAX_AGE_MS) {
        return undefined;
      }
      if (
        record.unwatchedSidecarChecks !== undefined &&
        record.unwatchedSidecarChecks.length > 0 &&
        !(await verifyUnwatchedPageSidecars(
          record.unwatchedSidecarChecks,
          ctx.signal,
        ))
      ) {
        return undefined;
      }
      allowWhenUnwatched = true;
    } else if (etagAgeMs < UNWATCHED_ETAG_MAX_AGE_MS) {
      allowWhenUnwatched = true;
    } else {
      return undefined;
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
    return undefined;
  }

  return { allowWhenUnwatched };
}

export async function captureSessionListEtagBefore(
  ctx: SessionListEtagContext,
  prefetchedOrgStamp?: string,
): Promise<SessionListEtagCapture> {
  const startedAtMs = Date.now();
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
        ctx.includeGroups,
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
  const cronTasksFile = ctx.usePersisted
    ? Storage.runWithResolvedRuntimeBaseDir(resolvedRuntimeBaseDir, () =>
        getCronFilePath(ctx.workspaceCwd),
      )
    : undefined;
  const cronTasksStampBefore =
    cronTasksFile !== undefined
      ? (await readCronTasksStamp(cronTasksFile, ctx.signal))?.stamp
      : undefined;
  let reusableRecord: FastEtagRecord | undefined;
  let reusableAllowWhenUnwatched = false;
  if (ctx.usePersisted) {
    const existingRecord = fastEtagEntries.get(cacheKey);
    if (existingRecord?.persistedRowSidecars !== undefined) {
      const validated = await validateReusableRecordForCapture(
        existingRecord,
        ctx,
        resolvedRuntimeBaseDir,
        archiveState,
        {
          orgStamp: orgStampBefore,
          otherChatsDir,
          otherChatsDirStamp: otherChatsDirStampBefore,
          cronTasksFile,
          cronTasksStamp: cronTasksStampBefore,
        },
      );
      if (validated !== undefined) {
        reusableRecord = existingRecord;
        reusableAllowWhenUnwatched = validated.allowWhenUnwatched;
      }
    }
  }
  return {
    cacheKey,
    resolvedRuntimeBaseDir,
    archiveState,
    orgStampBefore,
    otherChatsDir,
    otherChatsDirStampBefore,
    ...(cronTasksFile !== undefined ? { cronTasksFile } : {}),
    ...(cronTasksStampBefore !== undefined ? { cronTasksStampBefore } : {}),
    startedAtMs,
    ...(reusableRecord !== undefined
      ? { reusableRecord, reusableAllowWhenUnwatched }
      : {}),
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
  persistedReuseObservations?: SessionListPersistedReuseObservations,
): Promise<void> {
  if (result.liveMergeFailed || result.truncated || !ctx.usePersisted) return;
  if (observedCatalogVersions === undefined) return;

  const hasScheduledTask = result.sessions.some(
    (session) => session.sourceType === 'scheduled_task',
  );
  let cronTasksFile: string | undefined;
  let cronTasksStamp: string | undefined;
  if (hasScheduledTask) {
    if (
      capture.cronTasksFile === undefined ||
      capture.cronTasksStampBefore === undefined
    ) {
      fastEtagEntries.delete(capture.cacheKey);
      return;
    }
    const nowMs = Date.now();
    const effectiveRefMs =
      capture.startedAtMs !== undefined
        ? Math.min(capture.startedAtMs, nowMs)
        : nowMs;
    const cronAfter = await readCronTasksStamp(
      capture.cronTasksFile,
      ctx.signal,
      effectiveRefMs,
    );
    if (
      cronAfter === undefined ||
      !cronAfter.settled ||
      cronAfter.stamp !== capture.cronTasksStampBefore
    ) {
      fastEtagEntries.delete(capture.cacheKey);
      return;
    }
    cronTasksFile = capture.cronTasksFile;
    cronTasksStamp = cronAfter.stamp;
  }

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
    ctx.includeGroups,
    ctx.signal,
  );
  if (orgStamp !== capture.orgStampBefore) return;

  const reusable = capture.reusableRecord;
  if (
    reusable !== undefined &&
    reusable.persistedRowSidecars !== undefined &&
    reusable.persistedContentVersion ===
      observedCatalogVersions.contentVersion &&
    reusable.persistedSidecarVersion ===
      observedCatalogVersions.sidecarVersion &&
    (!hasScheduledTask || reusable.cronTasksFile !== undefined) &&
    sameSessionIdSet(pageSessionIds, reusable.pageSessionIds) &&
    result.sessions.every((session) =>
      worktreeShapeMatchesReusableSidecar(
        session,
        reusable.persistedRowSidecars!.get(session.sessionId),
      ),
    )
  ) {
    if (reusable.otherChatsDir !== undefined) {
      const afterOtherStamp = await readOptionalDirStamp(
        reusable.otherChatsDir,
        ctx.signal,
      );
      if (
        afterOtherStamp === undefined ||
        afterOtherStamp !== capture.otherChatsDirStampBefore
      ) {
        fastEtagEntries.delete(capture.cacheKey);
        return;
      }
    }
    const versionScope = {
      runtimeBaseDir: capture.resolvedRuntimeBaseDir,
      workspaceCwd: ctx.workspaceCwd,
      archiveState: capture.archiveState,
    };
    const versions = getPersistedSessionListCacheVersions(versionScope);
    if (
      !versions ||
      versions.contentVersion !== observedCatalogVersions.contentVersion ||
      versions.sidecarVersion !== observedCatalogVersions.sidecarVersion
    ) {
      return;
    }
    const nextRecord: FastEtagRecord = {
      ...reusable,
      etag,
      liveFingerprint: liveFingerprintWithFence,
      pageSessionIds,
      ...(cronTasksFile !== undefined && cronTasksStamp !== undefined
        ? { cronTasksFile, cronTasksStamp }
        : {}),
      ...(persistedReuseObservations?.persistedRowSidecars !== undefined
        ? {
            persistedRowSidecars:
              persistedReuseObservations.persistedRowSidecars,
          }
        : {}),
      ...(persistedReuseObservations?.pendingTaskState !== undefined
        ? { pendingTaskState: persistedReuseObservations.pendingTaskState }
        : {}),
      // Preserve the original recordedAt so live-only refreshes cannot extend
      // the unwatched ETag staleness bound indefinitely.
      recordedAt: reusable.recordedAt,
    };
    fastEtagEntries.delete(capture.cacheKey);
    fastEtagEntries.set(capture.cacheKey, nextRecord);
    return;
  }

  const worktreeTargets: WorktreeCheckTarget[] = [];
  const removedSessions: Array<{
    sessionId: string;
    path: string;
    archiveKey: string;
    canRestore: boolean;
    target: RemovedWorktreeCheckTarget;
  }> = [];
  const observedRowSidecars = persistedReuseObservations?.persistedRowSidecars;
  for (const session of result.sessions) {
    const wt = session.worktree;
    if (!wt) {
      const pendingMarkerPath = observedRowSidecars?.get(
        session.sessionId,
      )?.pendingWorktreeMarkerPath;
      if (pendingMarkerPath !== undefined) {
        worktreeTargets.push({
          kind: 'unmarked',
          path: pendingMarkerPath,
          sessionId: session.sessionId,
        });
      }
      continue;
    }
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

  const activeTargets = worktreeTargets.filter(
    (target): target is ActiveWorktreeCheckTarget => target.kind === 'active',
  );
  const ancestorCache =
    activeTargets.length > 0 || removedSessions.length > 0
      ? createDirectoryAncestorStampCache()
      : undefined;
  if (activeTargets.length > 0) {
    let activeDirsValid = true;
    await runWithConcurrency(
      activeTargets,
      WORKTREE_VALIDATION_CONCURRENCY,
      async (target) => {
        const stamp = await readDirectoryLstatStamp(
          target.path,
          ctx.signal,
          ancestorCache,
        );
        if (stamp === undefined) {
          activeDirsValid = false;
          return;
        }
        target.dirStamp = stamp;
      },
      { signal: ctx.signal, shouldStop: () => !activeDirsValid },
    );
    if (!activeDirsValid) {
      fastEtagEntries.delete(capture.cacheKey);
      return;
    }
    // Verify marker ownership now so reuse validation can compare the stored
    // file stamp instead of re-opening every marker on each request.
    let activeMarkersValid = true;
    await runWithConcurrency(
      activeTargets,
      WORKTREE_VALIDATION_CONCURRENCY,
      async (target) => {
        if (
          !(await activeWorktreeTargetStillMatches(
            target,
            ctx.signal,
            ancestorCache,
          ))
        ) {
          activeMarkersValid = false;
        }
      },
      { signal: ctx.signal, shouldStop: () => !activeMarkersValid },
    );
    if (!activeMarkersValid) {
      fastEtagEntries.delete(capture.cacheKey);
      return;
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
        const stamp = await readDirectoryLstatStamp(
          dir,
          ctx.signal,
          ancestorCache,
        );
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

  const versionScope = {
    runtimeBaseDir: capture.resolvedRuntimeBaseDir,
    workspaceCwd: ctx.workspaceCwd,
    archiveState: capture.archiveState,
  };
  const versionsBeforeSidecar =
    getPersistedSessionListCacheVersions(versionScope);
  if (
    !versionsBeforeSidecar ||
    versionsBeforeSidecar.contentVersion !==
      observedCatalogVersions.contentVersion ||
    versionsBeforeSidecar.sidecarVersion !==
      observedCatalogVersions.sidecarVersion
  ) {
    return;
  }

  let unwatchedSidecarChecks: readonly UnwatchedTrackedSidecar[] | undefined;
  if (
    !versionsBeforeSidecar.hasHealthyWatcher &&
    versionsBeforeSidecar.fingerprintBacked === true
  ) {
    const chatsDir = getChatsDirForContext(
      ctx.workspaceCwd,
      capture.resolvedRuntimeBaseDir,
      capture.archiveState,
      ctx.worktreeRoot,
    );
    unwatchedSidecarChecks = await captureUnwatchedPageSidecars(
      chatsDir,
      capture.archiveState,
      pageSessionIds,
      COARSE_FS_CLOCK_TICK_MS,
      ctx.signal,
      capture.startedAtMs,
    );
  }

  // Check versions synchronously right before writing fastEtagEntries so no
  // await sits between version validation and cache insertion.
  const versions = getPersistedSessionListCacheVersions(versionScope);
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
    ...(cronTasksFile !== undefined && cronTasksStamp !== undefined
      ? { cronTasksFile, cronTasksStamp }
      : {}),
    ...(unwatchedSidecarChecks !== undefined
      ? { unwatchedSidecarsTracked: true, unwatchedSidecarChecks }
      : {}),
    ...(persistedReuseObservations?.persistedRowSidecars !== undefined
      ? {
          persistedRowSidecars: persistedReuseObservations.persistedRowSidecars,
        }
      : {}),
    ...(persistedReuseObservations?.pendingTaskState !== undefined
      ? { pendingTaskState: persistedReuseObservations.pendingTaskState }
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
    options.groupByParent ||
    (options.sortBy ?? 'updatedAt') !== 'updatedAt' ||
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
      options.groupByParent ||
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
  let observedPersistedSidecars:
    | ReadonlyMap<string, PersistedRowSidecarSnapshot>
    | undefined;
  let observedPendingTaskState: VerifiedPendingTaskState | undefined;
  let organizationSnapshotReadFailed = false;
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
  const reusableListOptions = getReusablePersistedListOptions(capture);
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
            ...reusableListOptions,
            onPersistedSidecarsObserved: (rows) => {
              observedPersistedSidecars = rows;
            },
            onPendingTaskSessionsObserved: (state) => {
              observedPendingTaskState = state;
            },
            onOrganizationReadFailed: () => {
              organizationSnapshotReadFailed = true;
            },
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

  const bodyJson = sessionListBody(result);
  const etag = computeSessionListBodyEtag(bodyJson);
  if (organizationSnapshotReadFailed) {
    // The organization store read failed transiently; the body is degraded
    // (empty organization) at an unchanged stat stamp. Do not memoize it or
    // answer 304 from it, so the next request re-reads and recovers.
    res.setHeader('Cache-Control', 'private, no-cache');
    res.status(200).type('application/json').send(bodyJson);
    return;
  }
  await recordSessionListResponseEtag(
    ctx,
    capture,
    result,
    etag,
    observedLiveSessions,
    observedCatalogVersions,
    {
      ...(observedPersistedSidecars !== undefined
        ? { persistedRowSidecars: observedPersistedSidecars }
        : {}),
      ...(observedPendingTaskState !== undefined
        ? { pendingTaskState: observedPendingTaskState }
        : {}),
    },
  );
  ctx.signal?.throwIfAborted();
  if (res.destroyed) return;

  sendSessionListBody(res, ifNoneMatch, bodyJson, etag);
}

export function sessionListBody(result: ListWorkspaceSessionsResult) {
  const payload = {
    sessions: result.sessions,
    ...(result.nextCursor != null ? { nextCursor: result.nextCursor } : {}),
    ...(result.liveMergeFailed ? { liveMergeFailed: true } : {}),
    ...(result.truncated ? { truncated: true } : {}),
  };
  return JSON.stringify(payload);
}

export function sendSessionListBody(
  res: Response,
  ifNoneMatch: string | undefined,
  bodyJson: string,
  etag = computeSessionListBodyEtag(bodyJson),
) {
  res.setHeader('ETag', etag);
  res.setHeader('Cache-Control', 'private, no-cache');
  if (matchesIfNoneMatch(ifNoneMatch, etag)) {
    res.status(304).end();
    return;
  }
  res.status(200).type('application/json').send(bodyJson);
}
