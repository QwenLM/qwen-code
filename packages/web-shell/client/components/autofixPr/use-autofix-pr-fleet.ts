/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { DaemonClient } from '@qwen-code/sdk/daemon';
import {
  AUTOFIX_PR_WATCHES_BACKGROUND_RELOAD_MS,
  AUTOFIX_PR_WATCHES_RELOAD_MS,
  type AutofixPrWatchesReloadOptions,
} from '../../hooks/useAutofixPrWatches';
import { normalizePrUrlKey, nonEmptyCwd } from '../../utils/autofixPrWatches';
import type {
  AutofixPrBatchStartSummary,
  AutofixPrDirectStartRequest,
  AutofixPrFleetContextValue,
  AutofixPrFleetNotice,
  AutofixPrInSessionRequest,
  AutofixPrStartOutcome,
  AutofixPrStartSessionRequest,
} from './AutofixPrContext';
import {
  DEFAULT_BATCH_START_CONCURRENCY,
  createAutofixPrStartClient,
  executeBatchWatchStarts,
  type AutofixPrStartClient,
} from './autofix-pr-start-client';
import {
  loadWatchFleetPreferences,
  saveWatchFleetPreferences,
  type AutofixPrFleetSnapshot,
  type WatchFleetMode,
  type WatchFleetPreferences,
} from './watch-fleet-model';

export interface UseAutofixPrFleetOptions {
  enabled: boolean;
  activeView: boolean;
  baseUrl?: string;
  token?: string;
  client?: DaemonClient;
  /** Optional injected start/fleet client for tests. */
  startClient?: AutofixPrStartClient;
  workspaces?: ReadonlyArray<{ id: string; cwd: string; primary?: boolean }>;
  fallbackPrimaryCwd?: string;
  reloadWatches: (options?: AutofixPrWatchesReloadOptions) => Promise<void>;
  fallbackStartInSession: (request: AutofixPrInSessionRequest) => Promise<void>;
  fallbackStartInNewSession: (
    request: AutofixPrStartSessionRequest,
  ) => Promise<void>;
}

function isDocumentHidden(): boolean {
  return typeof document !== 'undefined' && document.hidden === true;
}

export function useAutofixPrFleet({
  enabled,
  activeView,
  baseUrl,
  token,
  client,
  startClient: injectedClient,
  workspaces,
  fallbackPrimaryCwd,
  reloadWatches,
  fallbackStartInSession,
  fallbackStartInNewSession,
}: UseAutofixPrFleetOptions): AutofixPrFleetContextValue {
  const startClient = useMemo(
    () =>
      injectedClient ??
      createAutofixPrStartClient({
        baseUrl,
        token,
        client,
      }),
    [baseUrl, client, injectedClient, token],
  );

  const [preferences, setPreferences] = useState<WatchFleetPreferences>(() =>
    loadWatchFleetPreferences(),
  );
  const preferencesRef = useRef(preferences);
  preferencesRef.current = preferences;

  const setMode = useCallback((mode: WatchFleetMode) => {
    setPreferences((prev) => {
      const next: WatchFleetPreferences = { ...prev, mode };
      saveWatchFleetPreferences(next);
      return next;
    });
  }, []);

  const setAuditOnStart = useCallback((auditOnStart: boolean) => {
    setPreferences((prev) => {
      const next: WatchFleetPreferences = { ...prev, auditOnStart };
      saveWatchFleetPreferences(next);
      return next;
    });
  }, []);

  const [snapshot, setSnapshot] = useState<AutofixPrFleetSnapshot | null>(null);
  const [fleetApiAvailable, setFleetApiAvailable] = useState(false);
  const [pendingPrKeys, setPendingPrKeys] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [localQueuedPrKeys, setLocalQueuedPrKeys] = useState<
    ReadonlySet<string>
  >(() => new Set());
  const [busyAction, setBusyAction] = useState<
    'pause' | 'resume' | 'batch' | null
  >(null);
  const [batchProgress, setBatchProgress] = useState<{
    completed: number;
    total: number;
  } | null>(null);
  const [lastNotice, setLastNotice] = useState<AutofixPrFleetNotice | null>(
    null,
  );

  const aliveRef = useRef(true);
  const pendingRef = useRef<Set<string>>(new Set());
  const fleetUnsupportedRef = useRef(false);
  const startUnsupportedRef = useRef(false);
  const legacySerialQueueRef = useRef<Promise<void>>(Promise.resolve());
  const fleetSeqRef = useRef(0);
  const pollTimerRef = useRef(0);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      if (pollTimerRef.current !== 0) {
        window.clearTimeout(pollTimerRef.current);
        pollTimerRef.current = 0;
      }
    };
  }, []);

  // Reset per-daemon capability probes when the underlying transport changes.
  useEffect(() => {
    fleetUnsupportedRef.current = false;
    startUnsupportedRef.current = false;
    setSnapshot(null);
    setFleetApiAvailable(false);
    setLocalQueuedPrKeys(new Set());
  }, [startClient]);

  const workspaceIdByCwd = useMemo(() => {
    const map = new Map<string, string>();
    for (const ws of workspaces ?? []) {
      const cwd = nonEmptyCwd(ws.cwd);
      if (cwd && ws.id) map.set(cwd, ws.id);
    }
    return map;
  }, [workspaces]);

  const resolveWorkspaceSelector = useCallback(
    (request: AutofixPrDirectStartRequest): string | undefined => {
      if (request.workspaceId?.trim()) return request.workspaceId.trim();
      const cwd =
        nonEmptyCwd(request.workspaceCwd) ?? nonEmptyCwd(fallbackPrimaryCwd);
      if (!cwd) return undefined;
      return workspaceIdByCwd.get(cwd) ?? cwd;
    },
    [fallbackPrimaryCwd, workspaceIdByCwd],
  );

  const clearPollTimer = useCallback(() => {
    if (pollTimerRef.current !== 0) {
      window.clearTimeout(pollTimerRef.current);
      pollTimerRef.current = 0;
    }
  }, []);

  const pollMs = activeView
    ? AUTOFIX_PR_WATCHES_RELOAD_MS
    : AUTOFIX_PR_WATCHES_BACKGROUND_RELOAD_MS;
  const pollMsRef = useRef(pollMs);
  pollMsRef.current = pollMs;

  const reloadFleetRef = useRef<() => Promise<void>>(async () => undefined);

  const scheduleNextFleetPoll = useCallback(() => {
    clearPollTimer();
    if (!enabled || fleetUnsupportedRef.current || isDocumentHidden()) return;
    pollTimerRef.current = window.setTimeout(() => {
      pollTimerRef.current = 0;
      if (!aliveRef.current || !enabled || fleetUnsupportedRef.current) return;
      if (isDocumentHidden()) return;
      void reloadFleetRef.current();
    }, pollMsRef.current);
  }, [clearPollTimer, enabled]);

  const reloadFleet = useCallback(async () => {
    if (!enabled || fleetUnsupportedRef.current) return;
    const seq = ++fleetSeqRef.current;
    clearPollTimer();
    const res = await startClient.getFleet();
    if (!aliveRef.current || seq !== fleetSeqRef.current) return;
    if (!res.supported) {
      fleetUnsupportedRef.current = true;
      setFleetApiAvailable(false);
      setSnapshot(null);
      return;
    }
    if (res.snapshot) {
      setFleetApiAvailable(true);
      setSnapshot(res.snapshot);
      // Clear local queued markers for PRs now present in the live fleet snapshot.
      const snapshotKeys = new Set(
        res.snapshot.items.map((item) => item.prKey),
      );
      if (snapshotKeys.size > 0) {
        setLocalQueuedPrKeys((prev) => {
          let changed = false;
          const next = new Set(prev);
          for (const key of snapshotKeys) {
            if (next.delete(key)) changed = true;
          }
          return changed ? next : prev;
        });
      }
    }
    scheduleNextFleetPoll();
  }, [clearPollTimer, enabled, scheduleNextFleetPoll, startClient]);
  reloadFleetRef.current = reloadFleet;

  useEffect(() => {
    if (!enabled) {
      clearPollTimer();
      return;
    }
    if (!fleetUnsupportedRef.current && !isDocumentHidden()) {
      void reloadFleet();
    }
    const onVisibility = () => {
      if (!enabled || fleetUnsupportedRef.current) return;
      if (isDocumentHidden()) {
        clearPollTimer();
      } else {
        void reloadFleetRef.current();
      }
    };
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibility);
    }
    return () => {
      clearPollTimer();
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibility);
      }
    };
  }, [clearPollTimer, enabled, reloadFleet]);

  const enqueueLegacy = useCallback(async (work: () => Promise<void>) => {
    const run = legacySerialQueueRef.current.then(work, work);
    legacySerialQueueRef.current = run.catch(() => undefined);
    await run;
  }, []);

  const executeSingleStart = useCallback(
    async (
      request: AutofixPrDirectStartRequest,
      options: { suppressNotice?: boolean; skipRefresh?: boolean } = {},
    ): Promise<AutofixPrStartOutcome> => {
      const prKey = normalizePrUrlKey(request.prUrl);
      if (prKey && pendingRef.current.has(prKey)) {
        return { ok: true, transport: 'rest', queued: false };
      }

      if (prKey) {
        pendingRef.current.add(prKey);
        if (aliveRef.current) {
          setPendingPrKeys(new Set(pendingRef.current));
        }
      }

      const { mode, auditOnStart } = preferencesRef.current;
      const sessionId = request.sessionId?.trim();
      const workspaceSelector = resolveWorkspaceSelector(request);

      try {
        if (sessionId && workspaceSelector && !startUnsupportedRef.current) {
          const restResult = await startClient.startWatch({
            workspaceSelector,
            sessionId,
            prUrl: request.prUrl,
            prNumber: request.prNumber,
            mode,
            autonomous: mode === 'auto',
            auditOnStart,
          });
          if (restResult.ok) {
            if (restResult.queued && prKey && aliveRef.current) {
              setLocalQueuedPrKeys((prev) => {
                const next = new Set(prev);
                next.add(prKey);
                return next;
              });
            }
            if (!options.skipRefresh) {
              void reloadWatches({ skipIfHidden: true });
              void reloadFleet();
            }
            return {
              ok: true,
              transport: 'rest',
              queued: restResult.queued,
            };
          }
          if (restResult.unsupported) {
            startUnsupportedRef.current = true;
          } else {
            if (!options.suppressNotice && aliveRef.current) {
              setLastNotice({ kind: 'error', message: restResult.error });
            }
            return {
              ok: false,
              transport: 'rest',
              error: restResult.error,
            };
          }
        }

        // Graceful fallback to legacy session dispatch (serialized so
        // concurrent clicks never preempt each other via pendingBoundRunRef).
        const degraded = Boolean(sessionId && workspaceSelector);
        if (sessionId) {
          await enqueueLegacy(() =>
            fallbackStartInSession({
              prompt: request.fallbackPrompt,
              sessionId,
              workspaceCwd: request.workspaceCwd,
            }),
          );
          if (degraded && !options.suppressNotice && aliveRef.current) {
            setLastNotice({
              kind: 'single_degraded',
              prNumber: request.prNumber,
            });
          }
          return {
            ok: true,
            transport: 'legacy_session',
            degraded,
          };
        }

        await enqueueLegacy(() =>
          fallbackStartInNewSession({
            prompt: request.fallbackPrompt,
            workspaceCwd: request.workspaceCwd,
            sessionTitle: request.sessionTitle,
          }),
        );
        return {
          ok: true,
          transport: 'legacy_new_session',
          degraded: false,
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (!options.suppressNotice && aliveRef.current) {
          setLastNotice({ kind: 'error', message });
        }
        return {
          ok: false,
          transport: sessionId ? 'legacy_session' : 'legacy_new_session',
          error: message,
        };
      } finally {
        if (prKey) {
          pendingRef.current.delete(prKey);
          if (aliveRef.current) {
            setPendingPrKeys(new Set(pendingRef.current));
          }
        }
      }
    },
    [
      enqueueLegacy,
      fallbackStartInNewSession,
      fallbackStartInSession,
      reloadFleet,
      reloadWatches,
      resolveWorkspaceSelector,
      startClient,
    ],
  );

  const startWatchNonPreemptive = useCallback(
    (request: AutofixPrDirectStartRequest) => executeSingleStart(request),
    [executeSingleStart],
  );

  const startBatchWatch = useCallback(
    async (
      targets: ReadonlyArray<AutofixPrDirectStartRequest>,
    ): Promise<AutofixPrBatchStartSummary> => {
      const eligible = targets.filter((target) => {
        const key = normalizePrUrlKey(target.prUrl);
        return !key || !pendingRef.current.has(key);
      });
      if (eligible.length === 0) {
        return {
          total: 0,
          started: 0,
          queued: 0,
          degradedCount: 0,
          failed: [],
        };
      }
      if (aliveRef.current) {
        setBusyAction('batch');
        setBatchProgress({ completed: 0, total: eligible.length });
      }
      try {
        const summary = await executeBatchWatchStarts({
          targets: eligible,
          concurrency: DEFAULT_BATCH_START_CONCURRENCY,
          onProgress: (completed, total) => {
            if (aliveRef.current) setBatchProgress({ completed, total });
          },
          startOne: (target) =>
            executeSingleStart(target, {
              suppressNotice: true,
              skipRefresh: true,
            }),
        });
        if (aliveRef.current) {
          if (summary.failed.length > 0) {
            setLastNotice({
              kind: 'batch_partial_failure',
              started: summary.started,
              total: summary.total,
              failed: summary.failed.length,
            });
          } else if (summary.degradedCount > 0) {
            setLastNotice({
              kind: 'batch_degraded',
              started: summary.started,
              total: summary.total,
            });
          } else if (summary.started > 0) {
            setLastNotice({
              kind: 'batch_started',
              started: summary.started,
              queued: summary.queued,
            });
          }
        }
        void reloadWatches({ skipIfHidden: true });
        void reloadFleet();
        return summary;
      } finally {
        if (aliveRef.current) {
          setBusyAction((prev) => (prev === 'batch' ? null : prev));
          setBatchProgress(null);
        }
      }
    },
    [executeSingleStart, reloadFleet, reloadWatches],
  );

  const pauseFleet = useCallback(async () => {
    if (!fleetApiAvailable || busyAction !== null) return;
    setBusyAction('pause');
    try {
      const res = await startClient.pauseFleet();
      if (!aliveRef.current) return;
      if (!res.supported) {
        fleetUnsupportedRef.current = true;
        setFleetApiAvailable(false);
        setSnapshot(null);
        return;
      }
      if (!res.ok) {
        setLastNotice({
          kind: 'error',
          message: res.error ?? 'Failed to pause watches',
        });
        return;
      }
      if (res.snapshot) {
        setSnapshot(res.snapshot);
      } else {
        setSnapshot((prev) => (prev ? { ...prev, paused: true } : prev));
        void reloadFleet();
      }
      setLastNotice({ kind: 'paused' });
    } finally {
      if (aliveRef.current) {
        setBusyAction((prev) => (prev === 'pause' ? null : prev));
      }
    }
  }, [busyAction, fleetApiAvailable, reloadFleet, startClient]);

  const resumeFleet = useCallback(async () => {
    if (!fleetApiAvailable || busyAction !== null) return;
    setBusyAction('resume');
    try {
      const res = await startClient.resumeFleet();
      if (!aliveRef.current) return;
      if (!res.supported) {
        fleetUnsupportedRef.current = true;
        setFleetApiAvailable(false);
        setSnapshot(null);
        return;
      }
      if (!res.ok) {
        setLastNotice({
          kind: 'error',
          message: res.error ?? 'Failed to resume watches',
        });
        return;
      }
      if (res.snapshot) {
        setSnapshot(res.snapshot);
      } else {
        setSnapshot((prev) => (prev ? { ...prev, paused: false } : prev));
        void reloadFleet();
      }
      setLastNotice({ kind: 'resumed' });
    } finally {
      if (aliveRef.current) {
        setBusyAction((prev) => (prev === 'resume' ? null : prev));
      }
    }
  }, [busyAction, fleetApiAvailable, reloadFleet, startClient]);

  const queuedPrKeys = useMemo<ReadonlySet<string>>(() => {
    const keys = new Set<string>(localQueuedPrKeys);
    for (const item of snapshot?.items ?? []) {
      if (item.state === 'queued') keys.add(item.prKey);
    }
    return keys;
  }, [localQueuedPrKeys, snapshot]);

  const clearNotice = useCallback(() => setLastNotice(null), []);

  return useMemo<AutofixPrFleetContextValue>(
    () => ({
      preferences,
      setMode,
      setAuditOnStart,
      snapshot,
      fleetApiAvailable,
      pendingPrKeys,
      queuedPrKeys,
      busyAction,
      batchProgress,
      lastNotice,
      clearNotice,
      startWatchNonPreemptive,
      startBatchWatch,
      pauseFleet,
      resumeFleet,
      reloadFleet,
    }),
    [
      batchProgress,
      busyAction,
      clearNotice,
      fleetApiAvailable,
      lastNotice,
      pauseFleet,
      pendingPrKeys,
      preferences,
      queuedPrKeys,
      reloadFleet,
      resumeFleet,
      setAuditOnStart,
      setMode,
      snapshot,
      startBatchWatch,
      startWatchNonPreemptive,
    ],
  );
}
