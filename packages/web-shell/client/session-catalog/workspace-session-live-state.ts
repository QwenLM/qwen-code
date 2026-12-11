import {
  useDaemonAvailability,
  useDaemonAvailabilityController,
} from '../daemon/availability-context.js';
import { isDaemonUnavailableError } from '../daemon/availability.js';
import { useEffect, useMemo, useRef, useState } from 'react';
import type {
  DaemonClient,
  DaemonSessionCatalogVersion,
  DaemonSessionGroupCatalog,
  DaemonSessionLiveState,
  DaemonSessionLiveStateBatchError,
  DaemonSessionLiveStateBatchSnapshot,
  DaemonWorkspaceSessionLiveState,
} from '@qwen-code/sdk/daemon';
import {
  getSessionCatalogStore,
  type StagedWorkspaceSessionCatalog,
} from './session-catalog-store';
import { resolveSessionLiveStatePollInterval } from './session-live-state-poll-interval';

export { SESSION_LIVE_STATE_POLL_MS } from './session-live-state-poll-interval';
export const SESSION_LIVE_STATE_ERROR_RETRY_MS = 30_000;
export const SESSION_LIVE_STATE_BATCH_MAX_WORKSPACES = 20;
/**
 * Consecutive live-state request failures before the retained snapshot is
 * dropped as no longer current. Failures are spaced by
 * `SESSION_LIVE_STATE_ERROR_RETRY_MS`, so this is a ~minute of a channel that
 * cannot answer — long enough to ride out a daemon restart, short enough that
 * a pane held loading by this authority is released while the turn is still
 * interesting (#9487).
 */
export const SESSION_LIVE_STATE_STALE_AFTER_FAILURES = 3;
export const SESSION_LIVE_STATE_RECONCILE_COOLDOWN_MS = 10_000;

interface WorkspacePollState {
  workspaceCwd: string;
  acceptedVersion?: DaemonSessionCatalogVersion;
  lastLiveSessionsDigest?: string;
  inFlight: boolean;
  liveRetryAt: number;
  reconcileRetryAt: number;
  lastReconcileAt: number;
  fallbackAttempted: boolean;
  interactiveRefreshRequested: boolean;
  reconcileRequested: boolean;
  invalidationRequested: boolean;
  invalidationReconcileAt: number;
}

interface WorkspaceSessionLiveStateOptions {
  enabled: boolean;
  batchEnabled?: boolean;
  pollIntervalMs?: number;
  workspaceCwds: readonly string[];
  groupWorkspaceCwds: readonly string[];
  onCatalogVersionChange?: (workspaceCwd: string) => void;
}

interface ActivePollContext {
  state: WorkspacePollState;
  bypassRetry: boolean;
  pendingActivity: ReadonlyMap<string, number> | undefined;
}

interface LiveStateSnapshotWithStart extends DaemonWorkspaceSessionLiveState {
  requestStartedAt: number;
}

function isBatchUnsupportedError(error: unknown): boolean {
  const status = (error as { status?: unknown } | null)?.status;
  return status === 404 || status === 405 || status === 501;
}

function versionsEqual(
  left: DaemonSessionCatalogVersion | undefined,
  right: DaemonSessionCatalogVersion | undefined,
): boolean {
  return (
    left?.generation === right?.generation && left?.revision === right?.revision
  );
}

// Canonical digest of UI-visible volatile live-state fields (omitting
// `clientCount`, which does not affect sidebar status, sorting, or archive
// guards) so consumers like RecentSessions wake promptly on running/permission/
// error/activity changes that do not advance `catalogVersion`.
function liveSessionsDigest(
  sessions: readonly DaemonSessionLiveState[],
): string {
  return JSON.stringify(
    [...sessions]
      .sort((a, b) => a.sessionId.localeCompare(b.sessionId))
      .map((s) => [
        s.sessionId,
        s.hasActivePrompt,
        s.activeWorkState ?? null,
        s.hasRunningBackgroundTasks ?? false,
        s.backgroundTurn ?? null,
        s.isWaitingForPermission,
        s.isWaitingForUserQuestion,
        s.hasTurnError ?? false,
        s.updatedAt ?? null,
        s.recencyAt ?? null,
      ]),
  );
}

function groupCatalogsEqual(
  left: DaemonSessionGroupCatalog,
  right: DaemonSessionGroupCatalog,
): boolean {
  if (left.groups.length !== right.groups.length) return false;
  if (left.colorOptions.length !== right.colorOptions.length) return false;
  const rightById = new Map(right.groups.map((group) => [group.id, group]));
  for (const group of left.groups) {
    const other = rightById.get(group.id);
    if (
      !other ||
      other.name !== group.name ||
      other.color !== group.color ||
      other.order !== group.order
    ) {
      return false;
    }
  }
  return left.colorOptions.every(
    (color, index) => color === right.colorOptions[index],
  );
}

const SESSION_LIVE_STATE_RECONCILE_CONCURRENCY = 3;

async function runWithConcurrency<T>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  const workerCount = Math.min(Math.max(1, limit), items.length);
  let nextIndex = 0;
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < items.length) {
        const index = nextIndex;
        nextIndex += 1;
        await worker(items[index]!);
      }
    }),
  );
}

function buildPriorityOrderMap(
  workspaceCwds: readonly string[],
): ReadonlyMap<string, number> {
  const order = new Map<string, number>();
  for (const cwd of workspaceCwds) {
    if (cwd && !order.has(cwd)) {
      order.set(cwd, order.size);
    }
  }
  return order;
}

export function useWorkspaceSessionLiveState(
  client: DaemonClient,
  {
    enabled,
    batchEnabled = false,
    pollIntervalMs: configuredPollIntervalMs,
    workspaceCwds,
    groupWorkspaceCwds,
    onCatalogVersionChange,
  }: WorkspaceSessionLiveStateOptions,
): ReadonlyMap<string, DaemonSessionGroupCatalog> {
  const available = useDaemonAvailability() === 'available';
  const controller = useDaemonAvailabilityController();
  const availableRef = useRef(available);
  availableRef.current = available;
  const batchEnabledRef = useRef(batchEnabled);
  batchEnabledRef.current = batchEnabled;
  const onCatalogVersionChangeRef = useRef(onCatalogVersionChange);
  onCatalogVersionChangeRef.current = onCatalogVersionChange;
  const preferredOrderRef = useRef<ReadonlyMap<string, number>>(
    buildPriorityOrderMap(workspaceCwds),
  );
  preferredOrderRef.current = buildPriorityOrderMap(workspaceCwds);
  const catalogStore = useMemo(() => getSessionCatalogStore(client), [client]);
  const pollIntervalMs = resolveSessionLiveStatePollInterval(
    configuredPollIntervalMs,
  );
  const pollAllRef = useRef<(() => void) | undefined>(undefined);
  const targetsKey = [...new Set(workspaceCwds)].sort().join('\n');
  const targets = useMemo(
    () => targetsKey.split('\n').filter(Boolean),
    [targetsKey],
  );
  const groupTargetsKey = [...new Set(groupWorkspaceCwds)].sort().join('\n');
  const groupTargets = useMemo(
    () => new Set(groupTargetsKey.split('\n').filter(Boolean)),
    [groupTargetsKey],
  );
  const groupTargetsRef = useRef(groupTargets);
  useEffect(() => {
    groupTargetsRef.current = groupTargets;
  }, [groupTargets]);
  const previousGroupTargetsRef = useRef<ReadonlySet<string> | null>(null);
  const [groupCatalogs, setGroupCatalogs] = useState<
    ReadonlyMap<string, DaemonSessionGroupCatalog>
  >(() => new Map());

  useEffect(() => {
    const activeTargets = new Set(targets);
    setGroupCatalogs((current) => {
      if (!enabled) {
        return current.size === 0 ? current : new Map();
      }
      if (
        [...current.keys()].every(
          (cwd) => activeTargets.has(cwd) && groupTargets.has(cwd),
        )
      ) {
        return current;
      }
      const next = new Map<string, DaemonSessionGroupCatalog>();
      for (const [cwd, catalog] of current) {
        if (activeTargets.has(cwd) && groupTargets.has(cwd)) {
          next.set(cwd, catalog);
        }
      }
      return next;
    });
    // Group-membership growth (e.g. expanding a collapsed workspace or
    // toggling the session source back to Tasks) must fetch groups for newly
    // covered workspaces without re-refreshing already-loaded workspaces.
    if (!enabled) {
      previousGroupTargetsRef.current = null;
      return;
    }
    const previous = previousGroupTargetsRef.current;
    previousGroupTargetsRef.current = groupTargets;
    if (!previous) return;
    for (const cwd of groupTargets) {
      if (activeTargets.has(cwd) && !previous.has(cwd)) {
        catalogStore.requestWorkspaceLiveStateRefresh(cwd);
      }
    }
  }, [catalogStore, enabled, groupTargets, targets]);

  useEffect(() => {
    if (!enabled || targets.length === 0) return;
    let disposed = false;
    const releaseLiveState = targets.map((workspaceCwd) =>
      catalogStore.retainWorkspaceLiveState(workspaceCwd),
    );
    const states = targets.map<WorkspacePollState>((workspaceCwd) => ({
      workspaceCwd,
      inFlight: false,
      liveRetryAt: 0,
      reconcileRetryAt: 0,
      lastReconcileAt: Number.NEGATIVE_INFINITY,
      fallbackAttempted: false,
      interactiveRefreshRequested: false,
      reconcileRequested: false,
      invalidationRequested: false,
      invalidationReconcileAt: Number.NEGATIVE_INFINITY,
    }));

    let activeReconciles = 0;
    const reconcileWaiters: Array<{
      cwd: string;
      resolve: (granted: boolean) => void;
    }> = [];
    const acquireReconcileSlot = async (cwd: string): Promise<boolean> => {
      if (disposed || !availableRef.current) return false;
      if (activeReconciles < SESSION_LIVE_STATE_RECONCILE_CONCURRENCY) {
        activeReconciles += 1;
        return true;
      }
      return await new Promise<boolean>((resolve) => {
        reconcileWaiters.push({ cwd, resolve });
      });
    };
    const releaseReconcileSlot = (): void => {
      if (disposed || !availableRef.current) {
        activeReconciles = Math.max(0, activeReconciles - 1);
        while (reconcileWaiters.length > 0) {
          reconcileWaiters.shift()?.resolve(false);
        }
        return;
      }
      if (reconcileWaiters.length === 0) {
        activeReconciles = Math.max(0, activeReconciles - 1);
        return;
      }
      const priorityOrder = preferredOrderRef.current;
      let bestIndex = 0;
      let bestRank =
        priorityOrder.get(reconcileWaiters[0]!.cwd) ?? Number.MAX_SAFE_INTEGER;
      for (let i = 1; i < reconcileWaiters.length; i += 1) {
        const rank =
          priorityOrder.get(reconcileWaiters[i]!.cwd) ??
          Number.MAX_SAFE_INTEGER;
        if (rank < bestRank) {
          bestRank = rank;
          bestIndex = i;
        }
      }
      const [next] = reconcileWaiters.splice(bestIndex, 1);
      // Transfer the active slot directly to the next waiter so slots can
      // never be over-allocated or stranded across microtasks.
      next?.resolve(true);
    };
    const scheduleReconcile = async (
      state: WorkspacePollState,
      liveA: DaemonWorkspaceSessionLiveState,
      allowTrailing: boolean,
    ): Promise<void> => {
      if (!(await acquireReconcileSlot(state.workspaceCwd))) return;
      try {
        if (disposed || !availableRef.current) return;
        await reconcile(state, liveA, allowTrailing);
      } finally {
        releaseReconcileSlot();
      }
    };

    const publishGroups = (
      workspaceCwd: string,
      catalog: DaemonSessionGroupCatalog | undefined,
    ) => {
      if (!catalog || disposed) return;
      setGroupCatalogs((current) => {
        const previous = current.get(workspaceCwd);
        if (previous && groupCatalogsEqual(previous, catalog)) {
          return current;
        }
        const next = new Map(current);
        next.set(workspaceCwd, catalog);
        return next;
      });
    };

    const readLiveState = async (workspaceCwd: string) => {
      const requestStartedAt = performance.now();
      return {
        ...(await client.getWorkspaceSessionLiveState(workspaceCwd)),
        requestStartedAt,
      };
    };

    const stageCatalogBundle = async (
      state: WorkspacePollState,
    ): Promise<
      [StagedWorkspaceSessionCatalog, DaemonSessionGroupCatalog | undefined]
    > => {
      // Groups and sessions are independent failure domains: a failing
      // groups endpoint must not discard a committable staged catalog.
      const groupRequest = groupTargetsRef.current.has(state.workspaceCwd)
        ? client
            .workspaceByCwd(state.workspaceCwd)
            .listSessionGroups()
            .catch(() => undefined)
        : Promise.resolve(undefined);
      return await Promise.all([
        catalogStore.stageWorkspaceRefresh(state.workspaceCwd),
        groupRequest,
      ]);
    };

    const loadFallbackBundle = async (
      state: WorkspacePollState,
    ): Promise<boolean> => {
      const [stagedCatalog, groups] = await stageCatalogBundle(state);
      if (disposed || !catalogStore.commitWorkspaceRefresh(stagedCatalog)) {
        return false;
      }
      publishGroups(state.workspaceCwd, groups);
      return true;
    };

    const consumeRefreshRequest = (state: WorkspacePollState): void => {
      const request = catalogStore.consumeWorkspaceLiveStateRefreshRequest(
        state.workspaceCwd,
      );
      const interactive = request === 'interactive';
      state.reconcileRequested = state.reconcileRequested || interactive;
      state.invalidationRequested =
        state.invalidationRequested || request === 'invalidated';
    };

    const reconcile = async (
      state: WorkspacePollState,
      liveA: DaemonWorkspaceSessionLiveState,
      allowTrailing: boolean,
    ): Promise<void> => {
      consumeRefreshRequest(state);
      state.lastReconcileAt = Date.now();
      const [stagedCatalog, groups] = await stageCatalogBundle(state);
      if (disposed || !availableRef.current) return;
      const liveB = await readLiveState(state.workspaceCwd);
      if (disposed || !availableRef.current) return;
      catalogStore.applyLiveState(
        state.workspaceCwd,
        liveB.sessions,
        liveB.requestStartedAt,
      );
      if (versionsEqual(liveA.catalogVersion, liveB.catalogVersion)) {
        if (!catalogStore.commitWorkspaceRefresh(stagedCatalog)) {
          if (allowTrailing) {
            await reconcile(state, liveB, false);
            return;
          }
          // A persistently refused commit (e.g. revision bumped mid-staging
          // every time) must clear the request flags — otherwise they keep
          // bypassing the cooldown and the loop re-runs a full reconcile on
          // every 2s tick with no decay.
          state.reconcileRequested = false;
          state.invalidationRequested = false;
          return;
        }
        catalogStore.applyLiveState(
          state.workspaceCwd,
          liveB.sessions,
          liveB.requestStartedAt,
        );
        const previousAcceptedVersion = state.acceptedVersion;
        const previousLiveDigest = state.lastLiveSessionsDigest;
        const nextLiveDigest = liveSessionsDigest(liveB.sessions);
        state.acceptedVersion = liveB.catalogVersion;
        state.lastLiveSessionsDigest = nextLiveDigest;
        state.reconcileRequested = false;
        state.invalidationRequested = false;
        publishGroups(state.workspaceCwd, groups);
        if (
          (previousAcceptedVersion !== undefined &&
            !versionsEqual(previousAcceptedVersion, liveB.catalogVersion)) ||
          (previousLiveDigest !== undefined &&
            previousLiveDigest !== nextLiveDigest)
        ) {
          onCatalogVersionChangeRef.current?.(state.workspaceCwd);
        }
        return;
      }
      if (allowTrailing) await reconcile(state, liveB, false);
      else {
        state.reconcileRequested = false;
        state.invalidationRequested = false;
      }
    };

    let batchDisabled = false;

    const isPollingPaused = (): boolean =>
      disposed ||
      !availableRef.current ||
      (controller !== undefined && controller.getSnapshot() !== 'available') ||
      (typeof document !== 'undefined' && document.hidden);

    const beginPollContext = (
      state: WorkspacePollState,
      now: number,
    ): ActivePollContext | undefined => {
      if (state.inFlight) return undefined;
      const bypassRetry = state.interactiveRefreshRequested;
      if (!bypassRetry && now < state.liveRetryAt) return undefined;
      state.interactiveRefreshRequested = false;
      state.inFlight = true;
      // Contract: only a response from a request started after a completion
      // was recorded may settle it, so the pending set is snapshotted before
      // the request goes out. Completions recorded mid-flight keep their
      // newer sequence and settle on the next tick.
      const pendingActivity = catalogStore.snapshotSessionActivity(
        state.workspaceCwd,
      );
      return { state, bypassRetry, pendingActivity };
    };

    const finishPoll = (state: WorkspacePollState): void => {
      state.inFlight = false;
      if (state.interactiveRefreshRequested) void pollStates([state]);
    };

    const handleLiveStateFailure = async (
      ctx: ActivePollContext,
      error: unknown,
    ): Promise<void> => {
      const { state, bypassRetry } = ctx;
      if (disposed) return;
      if (
        isDaemonUnavailableError(error) ||
        (controller && controller.getSnapshot() !== 'available')
      ) {
        finishPoll(state);
        return;
      }
      state.liveRetryAt = Date.now() + SESSION_LIVE_STATE_ERROR_RETRY_MS;
      // Only backoff-paced failures count. Interactive refreshes bypass
      // `liveRetryAt`, so a user deleting or archiving a few sessions during
      // a 10s daemon restart could otherwise push the streak to the
      // threshold seconds apart — dropping the snapshot inside the very blip
      // the threshold exists to ride out.
      if (
        !bypassRetry &&
        catalogStore.recordLiveStateFailure(state.workspaceCwd) ===
          SESSION_LIVE_STATE_STALE_AFTER_FAILURES
      ) {
        // The channel has stopped answering. Retaining the last snapshot
        // would let a reader keep vouching for a turn nobody can confirm.
        catalogStore.markWorkspaceLiveStateUnavailable(state.workspaceCwd);
      }
      console.warn('[session-live-state] request failed:', error);
      if (!state.acceptedVersion && !state.fallbackAttempted) {
        try {
          // Only a committed fallback latches; a failed or uncommitted
          // attempt stays retryable on the next live-state failure.
          state.fallbackAttempted = await loadFallbackBundle(state);
        } catch (fallbackError) {
          if (
            !disposed &&
            !isDaemonUnavailableError(fallbackError) &&
            (!controller || controller.getSnapshot() === 'available')
          ) {
            console.warn(
              '[session-live-state] initial catalog fallback failed:',
              fallbackError,
            );
          }
        }
      }
      finishPoll(state);
    };

    const handleLiveStateSuccess = async (
      ctx: ActivePollContext,
      live: LiveStateSnapshotWithStart,
    ): Promise<void> => {
      const { state, bypassRetry, pendingActivity } = ctx;
      if (disposed || !availableRef.current) {
        finishPoll(state);
        return;
      }
      const absorbedActivity = catalogStore.applyLiveState(
        state.workspaceCwd,
        live.sessions,
        live.requestStartedAt,
      );
      state.liveRetryAt = 0;
      if (pendingActivity) {
        for (const [sessionId, sequence] of pendingActivity) {
          // applyLiveState reports which sessions absorbed a usable watermark
          // on a loaded active page; anything else (missing row, absent or
          // invalid stamp, row outside the loaded catalog) falls back to the
          // rate-limited full reconcile.
          if (!absorbedActivity.has(sessionId)) {
            state.invalidationRequested = true;
          }
          catalogStore.resolveSessionActivity(
            state.workspaceCwd,
            sessionId,
            sequence,
          );
        }
      }
      consumeRefreshRequest(state);
      const nextLiveDigest = liveSessionsDigest(live.sessions);
      const liveDigestChanged =
        state.lastLiveSessionsDigest !== undefined &&
        state.lastLiveSessionsDigest !== nextLiveDigest;
      const bypassReconcileRetry =
        bypassRetry || state.interactiveRefreshRequested;
      state.interactiveRefreshRequested = false;
      if (
        !state.reconcileRequested &&
        !state.invalidationRequested &&
        versionsEqual(state.acceptedVersion, live.catalogVersion)
      ) {
        state.lastLiveSessionsDigest = nextLiveDigest;
        if (liveDigestChanged) {
          onCatalogVersionChangeRef.current?.(state.workspaceCwd);
        }
        finishPoll(state);
        return;
      }
      // Interactive requests bypass the reconcile cooldown. Lifecycle
      // invalidations get one prompt reconcile per cooldown window — tracked
      // on a separate timestamp so a single local create stays immediate
      // while sustained event churn stays rate-limited.
      if (
        (!bypassReconcileRetry && Date.now() < state.reconcileRetryAt) ||
        (!state.reconcileRequested &&
          (state.invalidationRequested
            ? Date.now() - state.invalidationReconcileAt
            : Date.now() - state.lastReconcileAt) <
            SESSION_LIVE_STATE_RECONCILE_COOLDOWN_MS)
      ) {
        state.lastLiveSessionsDigest = nextLiveDigest;
        if (liveDigestChanged) {
          onCatalogVersionChangeRef.current?.(state.workspaceCwd);
        }
        finishPoll(state);
        return;
      }
      try {
        if (state.invalidationRequested && !state.reconcileRequested) {
          state.invalidationReconcileAt = Date.now();
        }
        await scheduleReconcile(state, live, true);
        state.reconcileRetryAt = 0;
      } catch (error) {
        if (
          !disposed &&
          availableRef.current &&
          !isDaemonUnavailableError(error) &&
          (!controller || controller.getSnapshot() === 'available')
        ) {
          if (liveDigestChanged) {
            state.lastLiveSessionsDigest = nextLiveDigest;
            onCatalogVersionChangeRef.current?.(state.workspaceCwd);
          }
          state.reconcileRetryAt =
            Date.now() + SESSION_LIVE_STATE_ERROR_RETRY_MS;
          console.warn('[session-live-state] reconciliation failed:', error);
        }
      } finally {
        finishPoll(state);
      }
    };

    const pollSingleContext = async (ctx: ActivePollContext): Promise<void> => {
      let live: LiveStateSnapshotWithStart;
      try {
        live = await readLiveState(ctx.state.workspaceCwd);
      } catch (error) {
        await handleLiveStateFailure(ctx, error);
        return;
      }
      await handleLiveStateSuccess(ctx, live);
    };

    const pollBatchChunk = async (
      contexts: readonly ActivePollContext[],
    ): Promise<void> => {
      const requestStartedAt = performance.now();
      let members: ReadonlyArray<
        DaemonSessionLiveStateBatchSnapshot | DaemonSessionLiveStateBatchError
      >;
      try {
        const result = await client.getSessionsLiveState({
          workspaces: contexts.map((ctx) => ctx.state.workspaceCwd),
        });
        members = Array.isArray(result?.workspaces) ? result.workspaces : [];
      } catch (error) {
        if (disposed) return;
        if (isBatchUnsupportedError(error)) {
          batchDisabled = true;
          if (isPollingPaused()) {
            for (const ctx of contexts) finishPoll(ctx.state);
            return;
          }
          await runWithConcurrency(
            contexts,
            SESSION_LIVE_STATE_RECONCILE_CONCURRENCY,
            pollSingleContext,
          );
          return;
        }
        await Promise.all(
          contexts.map((ctx) => handleLiveStateFailure(ctx, error)),
        );
        return;
      }

      if (disposed) return;
      if (!availableRef.current) {
        for (const ctx of contexts) finishPoll(ctx.state);
        return;
      }

      const bySelector = new Map<
        string,
        DaemonSessionLiveStateBatchSnapshot | DaemonSessionLiveStateBatchError
      >();
      const byCwd = new Map<
        string,
        DaemonSessionLiveStateBatchSnapshot | DaemonSessionLiveStateBatchError
      >();
      for (const member of members) {
        if (!member || typeof member !== 'object') continue;
        if (typeof member.workspace === 'string') {
          bySelector.set(member.workspace, member);
        }
        if (typeof member.cwd === 'string' && member.cwd) {
          byCwd.set(member.cwd, member);
        }
      }

      await Promise.all(
        contexts.map((ctx) => {
          const member =
            bySelector.get(ctx.state.workspaceCwd) ??
            byCwd.get(ctx.state.workspaceCwd);
          if (!member) {
            return handleLiveStateFailure(
              ctx,
              new Error('Missing workspace in live-state batch response'),
            );
          }
          if ('error' in member) {
            const errInfo =
              member.error && typeof member.error === 'object'
                ? member.error
                : undefined;
            if (
              errInfo &&
              (errInfo.status === 413 ||
                errInfo.code === 'live_state_response_too_large')
            ) {
              // The batch route caps each member at 512 KiB while the single-
              // workspace GET has no member cap; fall back for just this one.
              return pollSingleContext(ctx);
            }
            const memberError = Object.assign(
              new Error(
                typeof errInfo?.message === 'string'
                  ? errInfo.message
                  : 'Workspace live-state batch member failed',
              ),
              {
                status: errInfo?.status,
                code: errInfo?.code,
              },
            );
            return handleLiveStateFailure(ctx, memberError);
          }
          if (!Array.isArray(member.sessions)) {
            return handleLiveStateFailure(
              ctx,
              new Error('Malformed workspace snapshot in live-state batch'),
            );
          }
          return handleLiveStateSuccess(ctx, {
            v: member.v,
            catalogVersion: member.catalogVersion,
            sessions: member.sessions,
            requestStartedAt,
          });
        }),
      );
    };

    const pollStates = (candidates: readonly WorkspacePollState[]): void => {
      if (isPollingPaused()) return;
      const now = Date.now();
      const contexts: ActivePollContext[] = [];
      for (const state of candidates) {
        const ctx = beginPollContext(state, now);
        if (ctx) contexts.push(ctx);
      }
      if (contexts.length === 0) return;

      const priorityOrder = preferredOrderRef.current;
      if (contexts.length > 1 && priorityOrder.size > 0) {
        contexts.sort(
          (left, right) =>
            (priorityOrder.get(left.state.workspaceCwd) ??
              Number.MAX_SAFE_INTEGER) -
            (priorityOrder.get(right.state.workspaceCwd) ??
              Number.MAX_SAFE_INTEGER),
        );
      }

      const useBatch =
        contexts.length > 1 &&
        batchEnabledRef.current &&
        !batchDisabled &&
        typeof client.getSessionsLiveState === 'function';
      if (!useBatch) {
        void runWithConcurrency(
          contexts,
          SESSION_LIVE_STATE_RECONCILE_CONCURRENCY,
          pollSingleContext,
        );
        return;
      }

      for (
        let i = 0;
        i < contexts.length;
        i += SESSION_LIVE_STATE_BATCH_MAX_WORKSPACES
      ) {
        const chunk = contexts.slice(
          i,
          i + SESSION_LIVE_STATE_BATCH_MAX_WORKSPACES,
        );
        if (chunk.length === 1) {
          void pollSingleContext(chunk[0]!);
        } else {
          void pollBatchChunk(chunk);
        }
      }
    };

    // Interactive refresh requests (explicit refresh(), expiring
    // maxAgeMs subscriptions, group-membership growth) and recorded turn
    // completions wake the loop immediately instead of waiting for the
    // next periodic tick.
    const stopWake = catalogStore.onLiveStateWake(
      (workspaceCwd, bypassRetry) => {
        const state = states.find(
          (candidate) => candidate.workspaceCwd === workspaceCwd,
        );
        if (!state) return;
        if (bypassRetry) state.interactiveRefreshRequested = true;
        pollStates([state]);
      },
    );
    const onVisibilityWake = (): void => {
      if (typeof document !== 'undefined' && document.hidden) return;
      pollStates(states);
    };
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityWake);
    }
    pollAllRef.current = onVisibilityWake;
    pollStates(states);
    return () => {
      disposed = true;
      while (reconcileWaiters.length > 0) {
        reconcileWaiters.shift()?.resolve(false);
      }
      pollAllRef.current = undefined;
      stopWake();
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityWake);
      }
      for (const release of releaseLiveState) release();
    };
  }, [catalogStore, client, controller, enabled, targets]);

  useEffect(() => {
    if (!enabled || targets.length === 0) return;
    if (!available) {
      // Paused polling cannot advance the failure streak, so expire locally.
      const timeout = window.setTimeout(() => {
        for (const cwd of targets)
          catalogStore.markWorkspaceLiveStateUnavailable(cwd);
      }, SESSION_LIVE_STATE_STALE_AFTER_FAILURES * SESSION_LIVE_STATE_ERROR_RETRY_MS);
      return () => window.clearTimeout(timeout);
    }
    pollAllRef.current?.();
    const interval = window.setInterval(
      () => pollAllRef.current?.(),
      pollIntervalMs,
    );
    return () => window.clearInterval(interval);
  }, [available, catalogStore, client, enabled, pollIntervalMs, targets]);

  return groupCatalogs;
}
