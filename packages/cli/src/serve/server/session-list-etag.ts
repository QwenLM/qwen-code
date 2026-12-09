/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import fsPromises from 'node:fs/promises';
import type { Request, Response } from 'express';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { readWorktreeSessionMarker } from '@qwen-code/qwen-code-core/services/gitWorktreeService.js';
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

interface WorktreeCheckTarget {
  path: string;
  sessionId: string;
}

interface FastEtagRecord {
  etag: string;
  persistedContentVersion: number;
  persistedSidecarVersion: number;
  orgStamp: string;
  liveFingerprint: string;
  pageSessionIds: readonly string[];
  worktreeTargets: readonly WorktreeCheckTarget[];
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

async function worktreeTargetsStillMatch(
  targets: readonly WorktreeCheckTarget[],
  signal?: AbortSignal,
): Promise<boolean> {
  for (const target of targets) {
    signal?.throwIfAborted();
    const ownerSessionId = await readWorktreeSessionMarker(target.path);
    signal?.throwIfAborted();
    if (ownerSessionId !== target.sessionId) {
      return false;
    }
  }
  return true;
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

  if (
    record.worktreeTargets.length > 0 &&
    !(await worktreeTargetsStillMatch(record.worktreeTargets, ctx.signal))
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
  return {
    cacheKey,
    resolvedRuntimeBaseDir,
    archiveState,
    orgStampBefore,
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
  for (const session of result.sessions) {
    // Removed worktrees derive canRestore from snapshot files outside
    // chats/, so skip fast-path ETag memoization for pages containing them.
    if (session.worktree?.worktreeRemoved !== undefined) {
      return;
    }
    if (session.worktree?.path) {
      worktreeTargets.push({
        path: session.worktree.path,
        sessionId: session.sessionId,
      });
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
  if (matchesIfNoneMatch(ifNoneMatch, etag)) {
    res.status(304).end();
    return;
  }
  res.status(200).type('application/json').send(bodyJson);
}
