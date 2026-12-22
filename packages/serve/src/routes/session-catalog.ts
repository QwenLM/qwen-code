/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Application } from 'express';
import { z } from 'zod';
import { parseSessionSource } from '@qwen-code/acp-bridge';
import { SessionOrganizationError } from '@qwen-code/qwen-code-core/services/session-organization-service.js';
import { runWithoutDebugLogSession } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import {
  addDaemonRequestAttribute,
  hashDaemonWorkspace,
  withDaemonSpan,
} from '@qwen-code/qwen-code-core/telemetry/daemon-tracing.js';
import type {
  SessionArchiveState,
  SessionGroupCatalog,
} from '@qwen-code/qwen-code-core';
import type {
  AcpSessionBridge,
  BridgeSessionCatalogVersion,
  BridgeSessionSummary,
} from '../acp-session-bridge.js';
import {
  getPersistedSessionListCacheVersions,
  getSessionListCacheClearEpoch,
  InvalidCursorError,
  invalidateWorkspaceSessionListCache,
  listWorkspaceSessionsForResponse,
  reconcileWorkspaceSessionListCache,
  type ListWorkspaceSessionsResult,
  type PersistedRowSidecarSnapshot,
  type VerifiedPendingTaskState,
} from '../server/session-list.js';
import { createSessionOrganizationService } from '../session-organization-helpers.js';
import type { WorkspaceRegistry } from '../workspace-registry.js';
import {
  captureWorkspaceEntryCurrency,
  failedBatchMember,
  isGenerationClosedError,
  MAX_CATALOG_BATCH_WORKSPACES,
  MAX_MEMBER_BYTES,
  MAX_SELECTOR_CHARS,
  resolveWorkspaceEntryBySelector,
} from '../workspace-route-runtime.js';
import { runWithWorkspaceRuntimeStorage } from '../workspace-runtime-storage.js';
import { resolveRuntimeWorktreeRootSetting } from '../server/worktree-root.js';
import { projectListSummary } from '../server/session-list-live-fingerprint.js';
import {
  captureSessionListEtagBefore,
  checkFastSessionListNotModified,
  computeSessionListBodyEtag,
  getReusablePersistedListOptions,
  matchesIfNoneMatch,
  recordSessionListResponseEtag,
  type SessionListEtagContext,
} from '../server/session-list-etag.js';

const READ_CONCURRENCY = 4;

export const SESSION_CATALOG_SORT_KEYS = [
  'updatedAt',
  'lastUserPromptAt',
  'recencyAt',
  'createdAt',
  'archivedAt',
  'alphabetical',
] as const;

const catalogRequestSchema = z
  .object({
    workspaces: z.union([
      z.literal('all'),
      z
        .array(
          z
            .object({
              workspace: z.string().min(1).max(MAX_SELECTOR_CHARS),
              cursor: z.string().max(16384).optional(),
              etag: z.string().max(256).optional(),
            })
            .strict(),
        )
        .min(1)
        .max(MAX_CATALOG_BATCH_WORKSPACES),
    ]),
    options: z
      .object({
        sortBy: z.enum(SESSION_CATALOG_SORT_KEYS).optional(),
        groupByParent: z.boolean().optional(),
        size: z.number().int().min(1).max(100).optional(),
        archiveState: z.enum(['active', 'archived']).optional(),
        view: z.literal('organized').optional(),
        group: z.string().min(1).max(256).optional(),
        parentSessionId: z.string().min(1).max(256).optional(),
        sourceType: z.string().optional(),
        sourceId: z.string().optional(),
      })
      .strict()
      .optional(),
    includeGroups: z.boolean().optional(),
  })
  .strict();

interface CatalogMemberIdentity {
  workspace: string;
  workspaceId?: string;
  cwd?: string;
}

type CatalogMember = CatalogMemberIdentity &
  (
    | (ListWorkspaceSessionsResult & {
        groups?: SessionGroupCatalog;
        etag?: string;
      })
    | { ok: true; status: 304; notModified: true; etag: string }
    | { error: { code: string; message: string; status: number } }
  );

export interface SessionListCacheInvalidationTarget {
  bridge: Pick<AcpSessionBridge, 'markSessionCatalogChanged'>;
  sessionRuntimeBaseDir: string;
  workspaceCwd: string;
}

export function invalidateSessionLists(
  runtime: SessionListCacheInvalidationTarget,
  archiveStates: readonly SessionArchiveState[],
  reconcile?: { sessionIds?: readonly string[] },
): void {
  const scope = {
    runtimeBaseDir: runtime.sessionRuntimeBaseDir,
    workspaceCwd: runtime.workspaceCwd,
    archiveStates,
  };
  if (reconcile !== undefined) {
    reconcileWorkspaceSessionListCache({ ...scope, ...reconcile });
    return;
  }
  invalidateWorkspaceSessionListCache(scope);
}

// Combined operation for catalog mutations whose conservative
// finally-semantics match (delete/archive/unarchive/close): invalidate or
// reconcile the persisted cache scopes, then advance the runtime bridge's
// catalog revision so a newly exposed version never precedes the cache update.
export function invalidateSessionListsAndMarkCatalog(
  runtime: SessionListCacheInvalidationTarget,
  archiveStates: readonly SessionArchiveState[],
  reconcile?: { sessionIds?: readonly string[] },
): void {
  invalidateSessionLists(runtime, archiveStates, reconcile);
  runtime.bridge.markSessionCatalogChanged?.();
}

export async function runWithSessionListInvalidation<T>(
  runtime: SessionListCacheInvalidationTarget,
  archiveStates: readonly SessionArchiveState[],
  mutation: () => Promise<T>,
  reconcile?: { sessionIds?: readonly string[] },
): Promise<T> {
  try {
    return await mutation();
  } finally {
    invalidateSessionListsAndMarkCatalog(runtime, archiveStates, reconcile);
  }
}

export function createRuntimeSessionListCacheControls(
  target: SessionListCacheInvalidationTarget,
) {
  return {
    reconcileActiveSession: (sessionId: string): void => {
      invalidateSessionLists(target, ['active'], { sessionIds: [sessionId] });
    },
    reconcileOrgLists: (): void => {
      invalidateSessionListsAndMarkCatalog(target, ['active', 'archived'], {});
    },
    runWithInvalidation: <T>(
      archiveStates: readonly SessionArchiveState[],
      mutation: () => Promise<T>,
    ): Promise<T> =>
      runWithSessionListInvalidation(target, archiveStates, mutation),
  };
}

export interface LiveStateCatalogReconcileTarget {
  bridge: AcpSessionBridge;
  sessionRuntimeBaseDir: string;
  workspaceCwd: string;
}

function liveSessionReconcileSignature(session: BridgeSessionSummary): string {
  return JSON.stringify([
    session.updatedAt ?? null,
    session.recencyAt ?? null,
    session.lastUserPromptAt ?? null,
    session.displayName ?? null,
    session.titleSource ?? null,
    session.parentSessionId ?? null,
    session.sourceType ?? null,
    session.sourceId ?? null,
    session.scheduledTaskPending === true,
    session.isArchived === true,
    session.archivedAt ?? null,
    session.worktree ?? null,
    session.dependsOnSessionIds ?? null,
    session.prs ?? null,
    session.artifactCount ?? null,
    session.artifactCountPending === true,
    session.goal ?? null,
    session.needsContinuation === true,
    session.hasTurnError === true,
    session.branch ?? null,
    session.baseCommit ?? null,
    session.isPinned === true,
    session.pinnedAt ?? null,
    session.groupId ?? null,
    session.color ?? null,
  ]);
}

/**
 * Tracks the last catalog version and per-session metadata exposed per bridge
 * by the live-state routes. First exposure and bridge generation switches
 * reconcile both `active` and `archived` scopes; subsequent same-generation
 * polls mark only sessions whose membership or persisted-catalog metadata
 * changed dirty, or fall back to directory-level reconciliation when the
 * catalog revision advanced with no live-summary delta (persisted-only writes).
 * The returned commit callback records the exposed version only after response
 * preparation and runtime-open checks pass, so a throwing request safely
 * re-reconciles on the next poll instead of skipping an unexposed version.
 */
export function createLiveStateCatalogReconciler(): (
  target: LiveStateCatalogReconcileTarget,
  catalogVersion: BridgeSessionCatalogVersion,
  liveSessions: readonly BridgeSessionSummary[],
) => () => void {
  const lastExposedByBridge = new WeakMap<
    AcpSessionBridge,
    {
      version: BridgeSessionCatalogVersion;
      signatures: ReadonlyMap<string, string>;
      archivedIds: ReadonlySet<string>;
    }
  >();
  return (target, catalogVersion, liveSessions) => {
    const lastExposed = lastExposedByBridge.get(target.bridge);
    const currentSignatures = new Map<string, string>();
    const currentArchivedIds = new Set<string>();
    for (const session of liveSessions) {
      currentSignatures.set(
        session.sessionId,
        liveSessionReconcileSignature(session),
      );
      if (session.isArchived === true) {
        currentArchivedIds.add(session.sessionId);
      }
    }
    const isFirstOrGenerationChange =
      lastExposed === undefined ||
      lastExposed.version.generation !== catalogVersion.generation;
    const versionChanged =
      lastExposed !== undefined &&
      (lastExposed.version.generation !== catalogVersion.generation ||
        lastExposed.version.revision !== catalogVersion.revision);
    const changedLiveIds = new Set<string>();
    const archivedChangedIds = new Set<string>();
    if (isFirstOrGenerationChange) {
      for (const sessionId of currentSignatures.keys()) {
        changedLiveIds.add(sessionId);
        if (currentArchivedIds.has(sessionId)) {
          archivedChangedIds.add(sessionId);
        }
      }
      if (lastExposed !== undefined) {
        for (const sessionId of lastExposed.signatures.keys()) {
          if (!currentSignatures.has(sessionId)) {
            changedLiveIds.add(sessionId);
            archivedChangedIds.add(sessionId);
          }
        }
      }
    } else {
      for (const [sessionId, signature] of currentSignatures) {
        const previous = lastExposed.signatures.get(sessionId);
        if (previous === undefined || previous !== signature) {
          changedLiveIds.add(sessionId);
        }
        const wasArchived = lastExposed.archivedIds.has(sessionId);
        const isArchived = currentArchivedIds.has(sessionId);
        if (wasArchived !== isArchived) {
          archivedChangedIds.add(sessionId);
        }
      }
      for (const sessionId of lastExposed.signatures.keys()) {
        if (!currentSignatures.has(sessionId)) {
          changedLiveIds.add(sessionId);
          archivedChangedIds.add(sessionId);
        }
      }
    }
    if (isFirstOrGenerationChange) {
      // First exposure or bridge generation switch must reconcile both active
      // and archived scopes (even when there are no live sessions or revision
      // is unchanged) so cold persisted writes landing before any live-state
      // call are never missed.
      reconcileWorkspaceSessionListCache({
        runtimeBaseDir: target.sessionRuntimeBaseDir,
        workspaceCwd: target.workspaceCwd,
        archiveStates: ['active'],
        sessionIds: [...changedLiveIds],
      });
      reconcileWorkspaceSessionListCache({
        runtimeBaseDir: target.sessionRuntimeBaseDir,
        workspaceCwd: target.workspaceCwd,
        archiveStates: ['archived'],
      });
    } else if (
      changedLiveIds.size === 0 &&
      archivedChangedIds.size === 0 &&
      versionChanged
    ) {
      // Catalog revision advanced without any live session summary delta (for
      // example a persisted-only archive, deletion, or PR backfill via
      // markSessionCatalogChanged): reconcile both scopes at directory level.
      // Volatile fields (clientCount, hasActivePrompt) never advance revision
      // on AcpSessionBridge, so a revision bump always signals a real catalog
      // write even if volatile state also flipped in the same poll window.
      reconcileWorkspaceSessionListCache({
        runtimeBaseDir: target.sessionRuntimeBaseDir,
        workspaceCwd: target.workspaceCwd,
        archiveStates: ['active'],
        sessionIds: [],
      });
      reconcileWorkspaceSessionListCache({
        runtimeBaseDir: target.sessionRuntimeBaseDir,
        workspaceCwd: target.workspaceCwd,
        archiveStates: ['archived'],
      });
    } else {
      if (changedLiveIds.size > 0) {
        reconcileWorkspaceSessionListCache({
          runtimeBaseDir: target.sessionRuntimeBaseDir,
          workspaceCwd: target.workspaceCwd,
          archiveStates: ['active'],
          sessionIds: [...changedLiveIds],
        });
      }
      if (archivedChangedIds.size > 0) {
        reconcileWorkspaceSessionListCache({
          runtimeBaseDir: target.sessionRuntimeBaseDir,
          workspaceCwd: target.workspaceCwd,
          archiveStates: ['archived'],
          sessionIds: [...archivedChangedIds],
        });
      }
    }
    return () => {
      lastExposedByBridge.set(target.bridge, {
        version: catalogVersion,
        signatures: currentSignatures,
        archivedIds: currentArchivedIds,
      });
    };
  };
}

interface InFlightCatalogBatch {
  controller: AbortController;
  promise: Promise<CatalogMember[]>;
  waiters: number;
}

export function registerSessionCatalogRoutes(
  app: Application,
  workspaceRegistry: WorkspaceRegistry,
): void {
  const inFlightCatalogBatches = new Map<string, InFlightCatalogBatch>();
  app.post('/sessions/catalog', async (req, res) => {
    // Member-level 304 lives inside a 200 envelope, so no HTTP cache may store
    // the batch: a stored envelope would replay stale per-workspace metadata.
    res.setHeader('Cache-Control', 'no-store');
    const parsed = catalogRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        code: 'invalid_session_catalog_request',
        error: 'Invalid session catalog request.',
      });
      return;
    }
    const { options = {}, includeGroups = false } = parsed.data;
    const source = parseSessionSource(options.sourceType, options.sourceId);
    if (
      'error' in source ||
      (options.group !== undefined && options.view !== 'organized') ||
      (options.parentSessionId !== undefined && options.view === 'organized') ||
      (options.sortBy === 'archivedAt' && options.archiveState !== 'archived')
    ) {
      res.status(400).json({
        code: 'invalid_session_catalog_request',
        error:
          'error' in source
            ? source.error
            : options.sortBy === 'archivedAt' &&
                options.archiveState !== 'archived'
              ? '`sortBy="archivedAt"` requires `archiveState="archived"`.'
              : 'Group filters require organized view; parent filters cannot use it.',
      });
      return;
    }
    const selections =
      parsed.data.workspaces === 'all'
        ? workspaceRegistry.listEntries().map((entry) => ({
            workspace: entry.workspaceCwd,
            cursor: undefined,
            etag: undefined,
          }))
        : parsed.data.workspaces;
    if (selections.length > MAX_CATALOG_BATCH_WORKSPACES) {
      res.status(400).json({
        code: 'too_many_workspaces',
        error: `Select at most ${MAX_CATALOG_BATCH_WORKSPACES} workspaces per request.`,
      });
      return;
    }

    const registryKey =
      workspaceRegistry.revision !== undefined
        ? workspaceRegistry.revision
        : workspaceRegistry
            .listEntries()
            .map((entry) => [
              entry.workspaceId,
              entry.workspaceCwd,
              entry.state,
              entry.current?.generationId ?? null,
              entry.current?.runtime.trusted ?? null,
            ]);
    const archiveState = options.archiveState ?? 'active';
    const selectionVersions = selections.map((selection) => {
      const entry = resolveWorkspaceEntryBySelector(
        workspaceRegistry,
        selection.workspace,
      );
      const runtime = entry?.current?.runtime;
      if (!runtime) return null;
      const catalogVersion = runtime.bridge.getSessionCatalogVersion?.();
      const persistedVersion = getPersistedSessionListCacheVersions({
        runtimeBaseDir: runtime.sessionRuntimeBaseDir,
        workspaceCwd: runtime.workspaceCwd,
        archiveState,
      });
      return [
        catalogVersion?.generation ?? null,
        catalogVersion?.revision ?? null,
        persistedVersion?.contentVersion ?? null,
        persistedVersion?.sidecarVersion ?? null,
      ];
    });
    const batchKey = JSON.stringify([
      registryKey,
      getSessionListCacheClearEpoch(),
      selectionVersions,
      selections,
      parsed.data,
    ]);
    if (req.aborted || res.destroyed) return;

    const readMember = async (
      selection: (typeof selections)[number],
      signal: AbortSignal,
    ): Promise<CatalogMember> => {
      const { workspace, cursor } = selection;
      const entry = resolveWorkspaceEntryBySelector(
        workspaceRegistry,
        workspace,
      );
      if (!entry) {
        return failedBatchMember(
          workspace,
          undefined,
          404,
          'workspace_not_found',
          'Workspace is not registered with this daemon.',
        );
      }
      const unavailable = () =>
        failedBatchMember(
          workspace,
          entry,
          503,
          'workspace_runtime_unavailable',
          'Workspace runtime is not active.',
        );
      const { generation, isCurrent } = captureWorkspaceEntryCurrency(
        workspaceRegistry,
        entry,
      );
      if (!generation || !isCurrent()) return unavailable();
      const runtime = generation.runtime;
      if (runtime.primary && !runtime.trusted) {
        return failedBatchMember(
          workspace,
          entry,
          403,
          'untrusted_workspace',
          'Workspace is not trusted.',
        );
      }
      try {
        const notModified = (etag: string): CatalogMember => ({
          workspace,
          workspaceId: runtime.workspaceId,
          cwd: runtime.workspaceCwd,
          ok: true,
          status: 304,
          notModified: true,
          etag,
        });
        const read = () =>
          withDaemonSpan(
            'qwen-code.daemon.session_catalog.member',
            {
              'qwen-code.workspace.hash': hashDaemonWorkspace(
                runtime.workspaceCwd,
              ),
            },
            () =>
              runWithWorkspaceRuntimeStorage(runtime, async () => {
                const worktreeRoot = resolveRuntimeWorktreeRootSetting(runtime);
                const etagContext: SessionListEtagContext = {
                  bridge: runtime.bridge,
                  workspaceCwd: runtime.workspaceCwd,
                  runtimeBaseDir: runtime.sessionRuntimeBaseDir,
                  worktreeRoot,
                  usePersisted: true,
                  liveOnly: false,
                  mergeLive: runtime.trusted,
                  allowSidecarWrite: runtime.trusted,
                  paginateMerged: true,
                  includeGroups,
                  options: { ...options, cursor },
                  signal,
                };
                const conditionalEtag =
                  selection.etag && selection.etag.trim() !== '*'
                    ? selection.etag
                    : undefined;
                const fastCheck = conditionalEtag
                  ? await checkFastSessionListNotModified(
                      conditionalEtag,
                      etagContext,
                    )
                  : {};
                if (fastCheck.etag) return notModified(fastCheck.etag);
                const capture = await captureSessionListEtagBefore(
                  etagContext,
                  fastCheck.orgStamp,
                );
                let observedLiveSessions:
                  | readonly BridgeSessionSummary[]
                  | undefined;
                let observedCatalogVersions:
                  | { contentVersion: number; sidecarVersion: number }
                  | undefined;
                let observedPersistedSidecars:
                  | ReadonlyMap<string, PersistedRowSidecarSnapshot>
                  | undefined;
                let observedPendingTaskState:
                  | VerifiedPendingTaskState
                  | undefined;
                let organizationSnapshotReadFailed = false;
                const reusableListOptions =
                  getReusablePersistedListOptions(capture);
                const page = await listWorkspaceSessionsForResponse(
                  runtime.bridge,
                  runtime.workspaceCwd,
                  { ...options, cursor },
                  {
                    mergeLive: runtime.trusted,
                    allowSidecarWrite: runtime.trusted,
                    paginateMerged: true,
                    includeGroups,
                    runtimeBaseDir: runtime.sessionRuntimeBaseDir,
                    worktreeRoot,
                    signal,
                    onLiveSessionsObserved: (sessions) => {
                      observedLiveSessions = sessions;
                    },
                    onCatalogVersionsObserved: (versions) => {
                      observedCatalogVersions = versions;
                    },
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
                );
                signal.throwIfAborted();
                if (!isCurrent()) return unavailable();
                const groups = includeGroups
                  ? (page.groups ??
                    (await createSessionOrganizationService(
                      runtime.workspaceCwd,
                    ).listGroups()))
                  : undefined;
                signal.throwIfAborted();
                if (!isCurrent()) return unavailable();
                // Hash the selector-independent canonical member so requests
                // addressing the same workspace by id or cwd share one ETag and
                // one fast-cache slot without thrashing each other.
                const canonical = {
                  workspaceId: runtime.workspaceId,
                  cwd: runtime.workspaceCwd,
                  ...page,
                  ...(groups ? { groups } : {}),
                  sessions: page.sessions.map((session) => ({
                    ...projectListSummary(session),
                    workspaceCwd: runtime.workspaceCwd,
                  })),
                };
                const canonicalJson = JSON.stringify(canonical);
                const etag = computeSessionListBodyEtag(canonicalJson);
                const fullBodyBytes =
                  Buffer.byteLength(canonicalJson) +
                  Buffer.byteLength(
                    `"workspace":${JSON.stringify(workspace)},`,
                  ) +
                  Buffer.byteLength(`,"etag":${JSON.stringify(etag)}`);
                if (fullBodyBytes > MAX_MEMBER_BYTES) {
                  return failedBatchMember(
                    workspace,
                    entry,
                    413,
                    'catalog_response_too_large',
                    'Catalog page exceeds 512 KiB; reduce size or omit groups.',
                  );
                }
                if (organizationSnapshotReadFailed) {
                  // Transient organization-store read failure: the member is
                  // degraded at an unchanged stat stamp. Skip the fast-cache
                  // record and conditional 304 so the next request re-reads.
                  return { workspace, ...canonical, etag };
                }
                await recordSessionListResponseEtag(
                  etagContext,
                  capture,
                  page,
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
                if (
                  conditionalEtag &&
                  matchesIfNoneMatch(conditionalEtag, etag)
                ) {
                  return notModified(etag);
                }
                return { workspace, ...canonical, etag };
              }),
          );
        const result = await (runtime.trusted
          ? read()
          : runWithoutDebugLogSession(read));
        if (!isCurrent()) return unavailable();
        return result;
      } catch (error) {
        if (isGenerationClosedError(error) || !isCurrent())
          return unavailable();
        const known =
          error instanceof InvalidCursorError ||
          error instanceof SessionOrganizationError;
        const code =
          error instanceof InvalidCursorError
            ? 'invalid_cursor'
            : error instanceof SessionOrganizationError
              ? error.code
              : 'session_catalog_failed';
        const status =
          code === 'group_not_found'
            ? 404
            : known && code !== 'session_organization_store_unreadable'
              ? 400
              : 500;
        return failedBatchMember(
          workspace,
          entry,
          status,
          code,
          known ? error.message : 'Failed to read workspace session catalog.',
        );
      }
    };

    let batch = inFlightCatalogBatches.get(batchKey);
    if (batch !== undefined) {
      batch.waiters += 1;
    } else {
      const controller = new AbortController();
      const created: InFlightCatalogBatch = {
        controller,
        promise: Promise.resolve([]),
        waiters: 1,
      };
      created.promise = (async () => {
        const workspaces: CatalogMember[] = new Array(selections.length);
        let nextIndex = 0;
        await Promise.all(
          Array.from(
            { length: Math.min(READ_CONCURRENCY, selections.length) },
            async () => {
              while (
                !controller.signal.aborted &&
                nextIndex < selections.length
              ) {
                const index = nextIndex++;
                workspaces[index] = await readMember(
                  selections[index]!,
                  controller.signal,
                );
              }
            },
          ),
        );
        return workspaces;
      })().finally(() => {
        if (inFlightCatalogBatches.get(batchKey) === created) {
          inFlightCatalogBatches.delete(batchKey);
        }
      });
      inFlightCatalogBatches.set(batchKey, created);
      batch = created;
    }

    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      batch.waiters -= 1;
      if (batch.waiters === 0 && !batch.controller.signal.aborted) {
        if (inFlightCatalogBatches.get(batchKey) === batch) {
          inFlightCatalogBatches.delete(batchKey);
        }
        batch.controller.abort();
      }
    };
    const onAbort = () => release();
    const onClose = () => {
      if (!res.writableEnded) release();
    };
    req.once('aborted', onAbort);
    res.once('close', onClose);
    try {
      if (req.aborted || res.destroyed) {
        release();
        return;
      }
      const workspaces = await batch.promise;
      if (released || batch.controller.signal.aborted) return;
      addDaemonRequestAttribute(
        'qwen-code.daemon.session_catalog.members',
        workspaces.length,
      );
      addDaemonRequestAttribute(
        'qwen-code.daemon.session_catalog.truncated',
        workspaces.some(
          (member) => 'truncated' in member && member.truncated === true,
        ),
      );
      res.status(200).json({ workspaces });
    } finally {
      req.off('aborted', onAbort);
      res.off('close', onClose);
    }
  });
}
