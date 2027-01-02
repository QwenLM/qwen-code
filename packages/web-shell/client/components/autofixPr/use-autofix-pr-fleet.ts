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
import { isSettingsGuardCancelError } from '../../hooks/use-settings-leave-guard';
import type {
  AutofixPrBatchStartItemResult,
  AutofixPrBatchStartSummary,
  AutofixPrDirectStartRequest,
  AutofixPrFleetAuditRequest,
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
import { canonicalizeAuditPrKey } from './watch-fleet-audit';
import {
  loadWatchFleetPreferences,
  saveWatchFleetPreferences,
  type AutofixPrFleetSnapshot,
  type WatchFleetMode,
  type WatchFleetPreferences,
} from './watch-fleet-model';

export interface UseAutofixPrFleetOptions {
  strictUnavailableMessage?: string;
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
  fallbackStartInSession: (
    request: AutofixPrInSessionRequest,
  ) => Promise<boolean | void>;
  fallbackStartInNewSession: (
    request: AutofixPrStartSessionRequest,
  ) => Promise<void>;
}

function isDocumentHidden(): boolean {
  return typeof document !== 'undefined' && document.hidden === true;
}

export function useAutofixPrFleet({
  strictUnavailableMessage,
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

  const setStrict = useCallback((strict: boolean) => {
    setPreferences((prev) => {
      const next = { ...prev, strict };
      saveWatchFleetPreferences(next);
      return next;
    });
  }, []);
  const strictClient = useRef<AutofixPrStartClient | null>(null);
  const [snapshot, setSnapshot] = useState<AutofixPrFleetSnapshot | null>(null);
  const pausedRef = useRef(false);
  pausedRef.current = snapshot?.paused === true;
  const [fleetApiAvailable, setFleetApiAvailable] = useState(false);
  const [fleetMutationAvailable, setFleetMutationAvailable] = useState(true);
  const [auditMutationAvailable, setAuditMutationAvailable] = useState(() =>
    Boolean(startClient.triggerAudit),
  );
  const [directStartAvailable, setDirectStartAvailable] = useState(() =>
    Boolean(injectedClient || baseUrl),
  );
  const [pendingPrKeys, setPendingPrKeys] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [admittedPrKeys, setAdmittedPrKeys] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [localQueuedPrKeys, setLocalQueuedPrKeys] = useState<
    ReadonlySet<string>
  >(() => new Set());
  const [pendingAuditPrKeys, setPendingAuditPrKeys] = useState<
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
  const admittedRef = useRef<Set<string>>(new Set());
  const pendingAuditRef = useRef<Set<string>>(new Set());
  const busyActionRef = useRef<'pause' | 'resume' | 'batch' | null>(null);
  const fleetUnsupportedRef = useRef(false);
  const startUnsupportedRef = useRef(false);
  const auditUnsupportedRef = useRef(false);
  const legacySerialQueueRef = useRef<Promise<void>>(Promise.resolve());
  const fleetSeqRef = useRef(0);
  const fleetRequestRef = useRef<ReturnType<
    AutofixPrStartClient['getFleet']
  > | null>(null);
  const transportStartClientRef = useRef<AutofixPrStartClient | null>(null);
  const pollTimerRef = useRef(0);

  const updateBusyAction = useCallback(
    (next: 'pause' | 'resume' | 'batch' | null) => {
      busyActionRef.current = next;
      if (aliveRef.current) setBusyAction(next);
    },
    [],
  );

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
  // Skip when only StrictMode re-runs the effect so an in-flight capability
  // probe keeps its single-flight slot.
  useEffect(() => {
    if (transportStartClientRef.current === startClient) return;
    transportStartClientRef.current = startClient;
    strictClient.current = null;
    fleetUnsupportedRef.current = false;
    startUnsupportedRef.current = false;
    auditUnsupportedRef.current = false;
    fleetSeqRef.current += 1;
    fleetRequestRef.current = null;
    admittedRef.current.clear();
    pendingAuditRef.current.clear();
    setAdmittedPrKeys(new Set());
    setPendingAuditPrKeys(new Set());
    setSnapshot(null);
    setFleetApiAvailable(false);
    setFleetMutationAvailable(true);
    setAuditMutationAvailable(Boolean(startClient.triggerAudit));
    setDirectStartAvailable(Boolean(injectedClient || baseUrl));
    setLocalQueuedPrKeys(new Set());
  }, [baseUrl, injectedClient, startClient]);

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

  const runFleetFetch = useCallback(
    async (reuseInFlight: boolean) => {
      if (!enabled || fleetUnsupportedRef.current) return;
      if (
        busyActionRef.current === 'pause' ||
        busyActionRef.current === 'resume'
      ) {
        return;
      }
      const seq = ++fleetSeqRef.current;
      clearPollTimer();
      // Only the mount effect joins an in-flight capability probe so React
      // StrictMode's effect replay issues a single GET. Explicit refreshes
      // (post-action, poll, visibility, manual) invalidate any pre-action GET
      // instead of applying its stale snapshot over newer local state.
      let request = reuseInFlight ? fleetRequestRef.current : null;
      if (!request) {
        const pending = startClient.getFleet();
        fleetRequestRef.current = pending;
        const clear = () => {
          if (fleetRequestRef.current === pending) {
            fleetRequestRef.current = null;
          }
        };
        void pending.then(clear, clear);
        request = pending;
      }
      const res = await request;
      if (!aliveRef.current || seq !== fleetSeqRef.current) return;
      strictClient.current =
        res.supported && res.snapshot?.strictSupported === true
          ? startClient
          : null;
      if (!res.supported) {
        fleetUnsupportedRef.current = true;
        setFleetApiAvailable(false);
        setSnapshot(null);
        setLocalQueuedPrKeys((prev) => (prev.size === 0 ? prev : new Set()));
        return;
      }
      if (res.snapshot) {
        setFleetApiAvailable(true);
        setSnapshot(res.snapshot);
        // The live snapshot is authoritative for queued state (its queued
        // items are unioned into `queuedPrKeys`), so local markers are pruned
        // rather than left behind when a PR is no longer queued or absent.
        setLocalQueuedPrKeys((prev) => (prev.size === 0 ? prev : new Set()));
      }
      scheduleNextFleetPoll();
    },
    [clearPollTimer, enabled, scheduleNextFleetPoll, startClient],
  );

  const reloadFleet = useCallback(() => runFleetFetch(false), [runFleetFetch]);
  reloadFleetRef.current = reloadFleet;

  useEffect(() => {
    if (!enabled) {
      clearPollTimer();
      return;
    }
    if (!fleetUnsupportedRef.current && !isDocumentHidden()) {
      void runFleetFetch(true);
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
  }, [clearPollTimer, enabled, runFleetFetch]);

  const enqueueLegacy = useCallback(async (work: () => Promise<void>) => {
    const run = legacySerialQueueRef.current.then(work, work);
    legacySerialQueueRef.current = run.catch(() => undefined);
    await run;
  }, []);

  const executeSingleStart = useCallback(
    async (
      request: AutofixPrDirectStartRequest,
      options: {
        suppressNotice?: boolean;
        skipRefresh?: boolean;
        fromBatch?: boolean;
        preferences?: WatchFleetPreferences;
        shouldContinue?: () => boolean;
        onGuardCancel?: () => void;
      } = {},
    ): Promise<AutofixPrStartOutcome> => {
      if (pausedRef.current) {
        return {
          ok: false,
          transport: request.sessionId?.trim() ? 'rest' : 'legacy_new_session',
          paused: true,
          error: 'Autofix fleet is paused.',
        };
      }
      const prKey = normalizePrUrlKey(request.prUrl);
      if (prKey && pendingRef.current.has(prKey)) {
        return {
          ok: true,
          transport: 'rest',
          queued: false,
          alreadyInFlight: true,
        };
      }
      if (prKey && admittedRef.current.has(prKey) && !options.fromBatch) {
        return {
          ok: true,
          transport: 'rest',
          queued: false,
          alreadyInFlight: true,
        };
      }

      if (prKey) {
        if (admittedRef.current.delete(prKey) && aliveRef.current) {
          setAdmittedPrKeys(new Set(admittedRef.current));
        }
        pendingRef.current.add(prKey);
        if (aliveRef.current) {
          setPendingPrKeys(new Set(pendingRef.current));
        }
      }

      const {
        mode: watchMode,
        auditOnStart,
        strict,
      } = options.preferences ?? preferencesRef.current;
      const sessionId = request.sessionId?.trim();
      const workspaceSelector = resolveWorkspaceSelector(request);

      try {
        if (
          sessionId &&
          workspaceSelector &&
          !startUnsupportedRef.current &&
          (!strict || strictClient.current === startClient)
        ) {
          const restResult = await startClient.startWatch({
            workspaceSelector,
            sessionId,
            prUrl: request.prUrl,
            prNumber: request.prNumber,
            // Slice 1 `mode` selects workspace placement (`auto` requests
            // `--auto-workspace --watch`); the Ask/Auto preference controls
            // `autonomous` (unattended vs confirm-each-round), not placement.
            mode: 'auto',
            autonomous: watchMode === 'auto',
            auditOnStart,
            ...(strict ? { strict: true } : {}),
          });
          if (restResult.ok) {
            if (
              restResult.queued &&
              prKey &&
              aliveRef.current &&
              !fleetUnsupportedRef.current
            ) {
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
            if (aliveRef.current) setDirectStartAvailable(false);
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

        if (strict) {
          const error = strictUnavailableMessage ?? 'strict_unavailable';
          if (!options.suppressNotice && aliveRef.current)
            setLastNotice({ kind: 'error', message: error });
          return { ok: false, transport: 'rest', error };
        }

        // Graceful fallback to legacy session dispatch (serialized so
        // concurrent clicks never preempt each other via pendingBoundRunRef).
        const degraded = Boolean(sessionId && workspaceSelector);
        if (sessionId) {
          let skipped = false;
          await enqueueLegacy(async () => {
            if (options.shouldContinue && !options.shouldContinue()) {
              skipped = true;
              return;
            }
            try {
              const started = await fallbackStartInSession({
                prompt: request.fallbackPrompt,
                sessionId,
                workspaceCwd: request.workspaceCwd,
                keepView: true,
                surfaceFailure: true,
              });
              if (started === false) {
                skipped = true;
                options.onGuardCancel?.();
              }
            } catch (err) {
              if (isSettingsGuardCancelError(err)) options.onGuardCancel?.();
              throw err;
            }
          });
          if (skipped) {
            return {
              ok: false,
              transport: 'legacy_session',
              cancelled: true,
            };
          }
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

        let skippedNew = false;
        await enqueueLegacy(async () => {
          if (options.shouldContinue && !options.shouldContinue()) {
            skippedNew = true;
            return;
          }
          try {
            await fallbackStartInNewSession({
              prompt: request.fallbackPrompt,
              workspaceCwd: request.workspaceCwd,
              sessionTitle: request.sessionTitle,
              surfaceFailure: true,
            });
          } catch (err) {
            if (isSettingsGuardCancelError(err)) options.onGuardCancel?.();
            throw err;
          }
        });
        if (skippedNew) {
          return {
            ok: false,
            transport: 'legacy_new_session',
            cancelled: true,
          };
        }
        return {
          ok: true,
          transport: 'legacy_new_session',
          degraded: false,
        };
      } catch (err) {
        if (isSettingsGuardCancelError(err)) {
          return {
            ok: false,
            transport: sessionId ? 'legacy_session' : 'legacy_new_session',
            cancelled: true,
          };
        }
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
      strictUnavailableMessage,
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
      const emptySummary: AutofixPrBatchStartSummary = {
        total: 0,
        started: 0,
        queued: 0,
        degradedCount: 0,
        failed: [],
        results: [],
      };
      if (busyActionRef.current !== null || pausedRef.current) {
        return emptySummary;
      }
      const eligible: AutofixPrDirectStartRequest[] = [];
      const seenKeys = new Set<string>();
      for (const target of targets) {
        const key = normalizePrUrlKey(target.prUrl);
        if (
          key &&
          (seenKeys.has(key) ||
            pendingRef.current.has(key) ||
            admittedRef.current.has(key))
        ) {
          continue;
        }
        if (key) seenKeys.add(key);
        eligible.push(target);
      }
      if (eligible.length === 0) {
        return emptySummary;
      }
      for (const target of eligible) {
        const key = normalizePrUrlKey(target.prUrl);
        if (key) admittedRef.current.add(key);
      }
      if (aliveRef.current) {
        setAdmittedPrKeys(new Set(admittedRef.current));
        updateBusyAction('batch');
        setBatchProgress({ completed: 0, total: eligible.length });
      }
      try {
        const batchPreferences = preferencesRef.current;
        let batchCancelled = false;
        const resultByTarget = new Map<
          AutofixPrDirectStartRequest,
          AutofixPrBatchStartItemResult | null
        >();
        const baseSummary = await executeBatchWatchStarts({
          targets: eligible,
          concurrency: DEFAULT_BATCH_START_CONCURRENCY,
          onProgress: (completed, total) => {
            if (aliveRef.current) setBatchProgress({ completed, total });
          },
          startOne: async (target) => {
            const outcome = await executeSingleStart(target, {
              suppressNotice: true,
              skipRefresh: true,
              fromBatch: true,
              preferences: batchPreferences,
              shouldContinue: () => !batchCancelled,
              onGuardCancel: () => {
                batchCancelled = true;
              },
            });
            if (outcome.cancelled) {
              batchCancelled = true;
              resultByTarget.set(target, null);
              return outcome;
            }
            const prKey = normalizePrUrlKey(target.prUrl) ?? target.prUrl;
            resultByTarget.set(
              target,
              outcome.ok && !outcome.alreadyInFlight
                ? {
                    prKey,
                    prNumber: target.prNumber,
                    prUrl: target.prUrl,
                    status: 'started',
                    queued: outcome.queued === true,
                    degraded: outcome.degraded === true,
                  }
                : {
                    prKey,
                    prNumber: target.prNumber,
                    prUrl: target.prUrl,
                    status: 'failed',
                    error: outcome.error ?? 'Already starting',
                  },
            );
            return outcome;
          },
        });
        const summary: AutofixPrBatchStartSummary = {
          ...baseSummary,
          results: eligible.flatMap((target) => {
            const result = resultByTarget.get(target);
            return result ? [result] : [];
          }),
        };
        if (aliveRef.current) {
          if (summary.failed.length > 0) {
            setLastNotice({
              kind: 'batch_partial_failure',
              started: summary.started,
              total: summary.total,
              failed: summary.failed,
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
        if (admittedRef.current.size > 0) {
          admittedRef.current.clear();
          if (aliveRef.current) setAdmittedPrKeys(new Set());
        }
        if (aliveRef.current) {
          updateBusyAction(
            'batch' === busyActionRef.current ? null : busyActionRef.current,
          );
          setBatchProgress(null);
        } else {
          busyActionRef.current = null;
        }
      }
    },
    [executeSingleStart, reloadFleet, reloadWatches, updateBusyAction],
  );

  const pauseFleet = useCallback(async () => {
    if (!fleetApiAvailable || busyActionRef.current !== null) return;
    clearPollTimer();
    fleetSeqRef.current += 1;
    fleetRequestRef.current = null;
    updateBusyAction('pause');
    let reloading = false;
    try {
      const res = await startClient.pauseFleet();
      if (!aliveRef.current) return;
      if (!res.supported) {
        // A missing pause mutation must not latch the fleet read gate: keep
        // the snapshot and polling alive and only hide the control.
        setFleetMutationAvailable(false);
        setLastNotice({ kind: 'control_unsupported' });
        return;
      }
      if (!res.ok) {
        setLastNotice({
          kind: 'error',
          message: res.error ?? 'Failed to pause watches',
        });
        return;
      }
      fleetSeqRef.current += 1;
      fleetRequestRef.current = null;
      if (res.snapshot) {
        setSnapshot({
          ...res.snapshot,
          strictSupported: strictClient.current === startClient,
        });
      } else {
        setSnapshot((prev) => (prev ? { ...prev, paused: true } : prev));
        reloading = true;
      }
      setLastNotice({ kind: 'paused' });
    } finally {
      if (aliveRef.current) {
        updateBusyAction(null);
        if (reloading) {
          void reloadFleet();
        } else {
          scheduleNextFleetPoll();
        }
      } else {
        busyActionRef.current = null;
      }
    }
  }, [
    clearPollTimer,
    fleetApiAvailable,
    reloadFleet,
    scheduleNextFleetPoll,
    startClient,
    updateBusyAction,
  ]);

  const resumeFleet = useCallback(async () => {
    if (!fleetApiAvailable || busyActionRef.current !== null) return;
    clearPollTimer();
    fleetSeqRef.current += 1;
    fleetRequestRef.current = null;
    updateBusyAction('resume');
    let reloading = false;
    try {
      const res = await startClient.resumeFleet();
      if (!aliveRef.current) return;
      if (!res.supported) {
        setFleetMutationAvailable(false);
        setLastNotice({ kind: 'control_unsupported' });
        return;
      }
      if (!res.ok) {
        setLastNotice({
          kind: 'error',
          message: res.error ?? 'Failed to resume watches',
        });
        return;
      }
      fleetSeqRef.current += 1;
      fleetRequestRef.current = null;
      if (res.snapshot) {
        setSnapshot({
          ...res.snapshot,
          strictSupported: strictClient.current === startClient,
        });
      } else {
        setSnapshot((prev) => (prev ? { ...prev, paused: false } : prev));
        reloading = true;
      }
      setLastNotice({ kind: 'resumed' });
    } finally {
      if (aliveRef.current) {
        updateBusyAction(null);
        if (reloading) {
          void reloadFleet();
        } else {
          scheduleNextFleetPoll();
        }
      } else {
        busyActionRef.current = null;
      }
    }
  }, [
    clearPollTimer,
    fleetApiAvailable,
    reloadFleet,
    scheduleNextFleetPoll,
    startClient,
    updateBusyAction,
  ]);

  const triggerAudit = useCallback(
    async (request: AutofixPrFleetAuditRequest) => {
      if (
        !fleetApiAvailable ||
        auditUnsupportedRef.current ||
        !startClient.triggerAudit
      ) {
        return;
      }
      const key = canonicalizeAuditPrKey(request.prKey) ?? request.prKey.trim();
      if (!key || pendingAuditRef.current.has(key)) return;

      const explicitCwd = nonEmptyCwd(request.workspaceCwd);
      const explicitId =
        request.workspaceId?.trim() ||
        (explicitCwd ? workspaceIdByCwd.get(explicitCwd) : undefined);

      pendingAuditRef.current.add(key);
      if (aliveRef.current) {
        setPendingAuditPrKeys(new Set(pendingAuditRef.current));
      }

      const activeClient = startClient;
      try {
        const res = await activeClient.triggerAudit!({
          sessionId: request.sessionId,
          prKey: request.prKey,
          ...(explicitId ? { workspaceId: explicitId } : {}),
          ...(explicitCwd ? { workspaceCwd: explicitCwd } : {}),
          ...(request.force !== undefined ? { force: request.force } : {}),
        });
        if (
          !aliveRef.current ||
          transportStartClientRef.current !== activeClient
        ) {
          return;
        }
        if (!res.supported) {
          auditUnsupportedRef.current = true;
          setAuditMutationAvailable(false);
          return;
        }
        if (!res.ok) {
          setLastNotice({
            kind: 'error',
            message: res.error,
          });
          return;
        }
        setLastNotice({
          kind: 'audit_triggered',
          status: res.response.status,
          prKey: res.response.prKey,
        });
        void reloadFleet();
      } finally {
        if (transportStartClientRef.current === activeClient) {
          pendingAuditRef.current.delete(key);
          if (aliveRef.current) {
            setPendingAuditPrKeys(new Set(pendingAuditRef.current));
          }
        }
      }
    },
    [fleetApiAvailable, reloadFleet, startClient, workspaceIdByCwd],
  );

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
      setStrict,
      snapshot,
      fleetApiAvailable,
      fleetMutationAvailable,
      auditMutationAvailable,
      directStartAvailable,
      pendingPrKeys,
      admittedPrKeys,
      queuedPrKeys,
      pendingAuditPrKeys,
      busyAction,
      batchProgress,
      lastNotice,
      clearNotice,
      startWatchNonPreemptive,
      startBatchWatch,
      pauseFleet,
      resumeFleet,
      reloadFleet,
      triggerAudit,
    }),
    [
      admittedPrKeys,
      auditMutationAvailable,
      batchProgress,
      busyAction,
      clearNotice,
      directStartAvailable,
      fleetApiAvailable,
      fleetMutationAvailable,
      lastNotice,
      pauseFleet,
      pendingAuditPrKeys,
      pendingPrKeys,
      preferences,
      queuedPrKeys,
      reloadFleet,
      resumeFleet,
      setAuditOnStart,
      setStrict,
      setMode,
      snapshot,
      startBatchWatch,
      startWatchNonPreemptive,
      triggerAudit,
    ],
  );
}
