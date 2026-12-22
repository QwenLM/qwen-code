/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  ManagedAgentProvider,
  ManagedAgentSessionSummary,
  ManagedDiagnosticStats,
} from '../components/managed/managed-agent-provider';
import {
  createManagedTrajectoryLiveFeed,
  createManagedTrajectoryTranscriptClient,
  managedTrajectoryCapabilities,
  readManagedTrajectoryBootstrap,
} from '../components/managed/managed-trajectory';
import { managedStatsSummarySupplement } from '../components/managed/managed-trajectory-stats';
import {
  managedToolDetailsLoader,
  type ManagedToolDetailsTarget,
} from '../components/managed/managed-tool-details';
import { failureRetryDelayMs } from '../components/managed/use-managed-session';
import {
  ToolDetailsContext,
  type ToolDetailsLoader,
} from '../components/messages/tools/ToolDetailsContext';
import { useI18n } from '../i18n';
import { TrajectoryPanel } from '../components/artifacts/TrajectoryPanel';
import type { TraceUrlBuilder } from '../components/artifacts/tool-phase-detail';
import { createTrajectoryPageLoader } from './transcriptPageLoader';
import type { TrajectoryNavigation } from './trajectory-links';
import type { ManagedTrajectoryNavigation } from './use-managed-trajectory-navigation';
import { createTrajectoryLiveStore } from './trajectory-live-store';
import { TrajectoryLiveContext } from './trajectory-live-context';

const PROJECTION_RETRY_ATTEMPTS = 15;
const MAX_CHILD_TOOL_TARGETS = 2000;
const PROJECTION_RETRY_DELAY_MS = 200;

function waitForProjectionRetry(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, PROJECTION_RETRY_DELAY_MS);
    signal.addEventListener('abort', finish, { once: true });
  });
}

export interface ManagedTrajectoryViewProps {
  provider: ManagedAgentProvider;
  sessionId: string;
  clientId: string;
  /**
   * The selected session's capability declarations; gates timing reads. The
   * shared right-panel host passes them once loaded; while absent (loading)
   * the diagnostics gate falls back to the provider's diagnostics surface,
   * and every read stays server-authorized.
   */
  session?: Pick<ManagedAgentSessionSummary, 'capabilities'>;
  /**
   * False while hidden inside a keep-alive tab or after switching away from
   * Managed mode; disconnects the live SSE feed and pauses auto-refreshes.
   */
  active?: boolean;
  /** Bidirectional chat <-> trajectory navigation bridge for this session. */
  navigation?: ManagedTrajectoryNavigation;
  /** Optional host callback mapping a validated W3C traceId to an http(s) URL. */
  buildTraceUrl?: TraceUrlBuilder;
}

export function ManagedTrajectoryView({
  provider,
  sessionId,
  clientId,
  session,
  active = true,
  navigation,
  buildTraceUrl,
}: ManagedTrajectoryViewProps) {
  const capabilities = useMemo(
    () =>
      managedTrajectoryCapabilities(
        provider,
        session ?? {
          capabilities: {
            canSend: false,
            canCancel: false,
            diagnostics: provider.diagnostics !== undefined,
          },
        },
      ),
    [provider, session],
  );
  const store = useMemo(() => createTrajectoryLiveStore(), []);
  const [statsSummary, setStatsSummary] = useState(() =>
    managedStatsSummarySupplement(undefined),
  );
  const currentSessionIdRef = useRef(sessionId);
  currentSessionIdRef.current = sessionId;
  useEffect(() => {
    setStatsSummary(managedStatsSummarySupplement(undefined));
  }, [provider, sessionId]);
  const handleStatsRead = useCallback(
    (stats: ManagedDiagnosticStats | undefined) => {
      if (stats && stats.sessionId !== currentSessionIdRef.current) return;
      setStatsSummary(managedStatsSummarySupplement(stats));
    },
    [],
  );
  const childToolTargets = useMemo(
    () => ({
      provider,
      sessionId,
      byKey: new Map<string, ManagedToolDetailsTarget>(),
    }),
    [provider, sessionId],
  );
  const handleChildToolTargets = useCallback(
    (targets: ReadonlyMap<string, ManagedToolDetailsTarget>) => {
      const { byKey } = childToolTargets;
      for (const [key, target] of targets) {
        byKey.delete(key);
        byKey.set(key, target);
      }
      while (byKey.size > MAX_CHILD_TOOL_TARGETS) {
        const oldest = byKey.keys().next().value;
        if (oldest === undefined) break;
        byKey.delete(oldest);
      }
    },
    [childToolTargets],
  );
  const turnTimingsEnabled =
    (session
      ? session.capabilities.diagnostics === true
      : provider.diagnostics !== undefined) &&
    typeof provider.diagnostics?.listTurnTimings === 'function';
  const client = useMemo(
    () =>
      createManagedTrajectoryTranscriptClient(
        provider,
        { clientId },
        {
          toolTiming: capabilities.toolTiming,
          modelStats: capabilities.modelStats,
          turnTimings: turnTimingsEnabled,
          onStatsRead: handleStatsRead,
          onChildToolTargets: handleChildToolTargets,
        },
      ),
    [
      provider,
      clientId,
      capabilities.toolTiming,
      capabilities.modelStats,
      turnTimingsEnabled,
      handleStatsRead,
      handleChildToolTargets,
    ],
  );
  const loadPage = useMemo(
    () => createTrajectoryPageLoader(client, sessionId, provider.storageKey),
    [client, sessionId, provider.storageKey],
  );
  const [refreshRevision, setRefreshRevision] = useState(0);
  // A capability summary arriving after mount must not tear down the live
  // feed (R1-6); timing reads consult the latest declaration instead.
  const toolTimingRef = useRef(capabilities.toolTiming);
  toolTimingRef.current = capabilities.toolTiming;
  const modelStatsRef = useRef(capabilities.modelStats);
  modelStatsRef.current = capabilities.modelStats;
  const turnTimingsRef = useRef(turnTimingsEnabled);
  turnTimingsRef.current = turnTimingsEnabled;
  const [prevActive, setPrevActive] = useState(active);
  if (active !== prevActive) {
    setPrevActive(active);
    if (!prevActive && active) {
      setRefreshRevision((revision) => revision + 1);
    }
  }
  const wasActiveRef = useRef(active);
  const navigationRef = useRef(navigation);
  navigationRef.current = navigation;

  useEffect(() => {
    const previouslyActive = wasActiveRef.current;
    wasActiveRef.current = active;
    if (
      previouslyActive &&
      !active &&
      navigationRef.current?.sessionId === currentSessionIdRef.current &&
      navigationRef.current.target !== undefined
    ) {
      navigationRef.current.consume();
    }
  }, [active]);

  useEffect(() => {
    if (!active || !capabilities.history || !capabilities.live) return;
    const controller = new AbortController();
    let disposed = false;
    let owner: object = {};
    let failures = 0;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    const scope = provider.storageKey;
    const epoch = `managed:${scope}:${sessionId}`;

    const scheduleRetry = () => {
      retryTimer = setTimeout(() => {
        failures += 1;
        void start();
      }, failureRetryDelayMs(failures));
    };

    const start = async () => {
      try {
        // The bootstrap read pins the coverage sequence the live stream
        // resumes after; the window hook reads its own latest page through
        // the same client.
        const bootstrap = await readManagedTrajectoryBootstrap(
          provider,
          sessionId,
          { clientId, signal: controller.signal },
          {
            toolTiming: toolTimingRef.current,
            modelStats: modelStatsRef.current,
            turnTimings: turnTimingsRef.current,
            subagents: false,
            onStatsRead: handleStatsRead,
          },
        );
        if (disposed) return;
        owner = {};
        store.begin(owner, {
          sessionId,
          scope,
          epoch,
          lastEventId: bootstrap.lastEventId,
          events: bootstrap.page.events,
          incomplete: false,
        });
        let pendingProjectionSequence: number | undefined;
        let projectionWaitActive = false;
        const bumpRefreshRevision = () => {
          if (!disposed && !controller.signal.aborted) {
            setRefreshRevision((revision) => revision + 1);
          }
        };
        const refreshWhenProjected = (sequence: number) => {
          if (
            pendingProjectionSequence === undefined ||
            sequence > pendingProjectionSequence
          ) {
            pendingProjectionSequence = sequence;
          }
          if (projectionWaitActive) return;
          projectionWaitActive = true;
          void (async () => {
            let probesSinceRefresh = 0;
            let roundStartSequence: number | undefined =
              pendingProjectionSequence;
            try {
              while (
                pendingProjectionSequence !== undefined &&
                !disposed &&
                !controller.signal.aborted
              ) {
                const targetSequence: number = pendingProjectionSequence;
                probesSinceRefresh += 1;
                let covered = -1;
                try {
                  const transcript = await provider.getTranscript(sessionId, {
                    clientId,
                    signal: controller.signal,
                    limit: 1,
                  });
                  covered = transcript.lastEventId;
                } catch {
                  if (pendingProjectionSequence === targetSequence) break;
                  if (probesSinceRefresh >= PROJECTION_RETRY_ATTEMPTS) {
                    probesSinceRefresh = 0;
                    bumpRefreshRevision();
                    roundStartSequence = pendingProjectionSequence;
                  }
                  continue;
                }
                if (covered >= pendingProjectionSequence) break;
                if (probesSinceRefresh >= PROJECTION_RETRY_ATTEMPTS) {
                  probesSinceRefresh = 0;
                  if (pendingProjectionSequence === roundStartSequence) break;
                  bumpRefreshRevision();
                  roundStartSequence = pendingProjectionSequence;
                  continue;
                }
                await waitForProjectionRetry(controller.signal);
              }
            } finally {
              pendingProjectionSequence = undefined;
              projectionWaitActive = false;
              bumpRefreshRevision();
            }
          })();
        };
        let resync = false;
        const feed = createManagedTrajectoryLiveFeed(provider, sessionId, {
          request: { clientId, signal: controller.signal },
          lastEventId: bootstrap.lastEventId,
          toolTiming: () => toolTimingRef.current,
          onTurnSettled: (info) => {
            // An in-flight settlement can land after unmount/session switch.
            if (disposed) return;
            if (info?.resetLiveOverlays) {
              // Reset running overlays that settled without an immediate
              // activity measurement so the row does not stay stuck as running.
              store.begin(owner, {
                sessionId,
                scope,
                epoch,
                lastEventId: bootstrap.lastEventId,
                events: [],
                incomplete: false,
              });
              store.ingest(owner, { v: 1, type: 'replay_complete', data: {} });
            }
            if (info?.eventId !== undefined) {
              refreshWhenProjected(info.eventId);
            } else {
              setRefreshRevision((revision) => revision + 1);
            }
          },
        });
        for await (const frame of feed) {
          if (disposed) break;
          if (frame.type === 'state_resync_required') resync = true;
          // Defense in depth: the provider subscribes per session, but a
          // frame for any other session must never enter this snapshot.
          const frameSession = (frame.data as { sessionId?: unknown } | null)
            ?.sessionId;
          if (
            frame.type === 'session_update' &&
            frameSession !== undefined &&
            frameSession !== sessionId
          ) {
            continue;
          }
          store.ingest(owner, frame);
        }
        if (disposed) return;
        if (resync) {
          // Server reconciliation retracted items: reload the window and
          // re-bootstrap after a short delay so a persistent resync state
          // cannot spin.
          setRefreshRevision((revision) => revision + 1);
          failures = 0;
          scheduleRetry();
        } else {
          store.invalidate(owner, 'stream_closed');
          failures = 0;
          scheduleRetry();
        }
      } catch {
        if (disposed || controller.signal.aborted) return;
        store.invalidate(owner, 'stream_error');
        scheduleRetry();
      }
    };
    void start();

    return () => {
      disposed = true;
      controller.abort();
      if (retryTimer !== undefined) clearTimeout(retryTimer);
      store.clear();
    };
  }, [
    active,
    provider,
    sessionId,
    clientId,
    store,
    capabilities.history,
    capabilities.live,
    handleStatsRead,
  ]);

  const panelNavigation = useMemo<TrajectoryNavigation | undefined>(() => {
    if (!navigation || navigation.sessionId !== sessionId) return undefined;
    return {
      sessionId,
      loader: loadPage,
      target: active ? navigation.target : undefined,
      consume: navigation.consume,
      locate: navigation.locate,
    };
  }, [navigation, sessionId, loadPage, active]);

  const { t } = useI18n();
  const truncatedLabel = t('managed.truncated');
  const toolDetailsReader = provider.toolDetails;
  const toolDetailsLoader = useMemo<ToolDetailsLoader | undefined>(() => {
    if (!toolDetailsReader) return undefined;
    return managedToolDetailsLoader(
      toolDetailsReader,
      sessionId,
      clientId,
      truncatedLabel,
      {
        stripTurnPrefix: false,
        resolveTarget: (id) => childToolTargets.byKey.get(id),
      },
    );
  }, [
    toolDetailsReader,
    sessionId,
    clientId,
    truncatedLabel,
    childToolTargets,
  ]);

  if (!capabilities.history) return null;

  return (
    <div style={{ height: '100%', minHeight: 0 }}>
      <ToolDetailsContext.Provider
        value={active ? toolDetailsLoader : undefined}
      >
        <TrajectoryLiveContext.Provider value={store}>
          <TrajectoryPanel
            loadPage={loadPage}
            navigation={panelNavigation}
            refreshRevision={
              active && capabilities.live ? refreshRevision : undefined
            }
            requestRecordsAvailable={statsSummary.requestRecordsAvailable}
            summarySupplement={statsSummary.supplement}
            buildTraceUrl={buildTraceUrl}
          />
        </TrajectoryLiveContext.Provider>
      </ToolDetailsContext.Provider>
    </div>
  );
}
