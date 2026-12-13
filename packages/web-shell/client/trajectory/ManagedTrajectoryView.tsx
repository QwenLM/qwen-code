/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import type {
  ManagedAgentProvider,
  ManagedAgentSessionSummary,
} from '../components/managed/managed-agent-provider';
import {
  createManagedTrajectoryLiveFeed,
  createManagedTrajectoryTranscriptClient,
  managedTrajectoryCapabilities,
  readManagedTrajectoryBootstrap,
} from '../components/managed/managed-trajectory';
import { failureRetryDelayMs } from '../components/managed/use-managed-session';
import { TrajectoryPanel } from '../components/artifacts/TrajectoryPanel';
import { createTrajectoryPageLoader } from './transcriptPageLoader';
import { createTrajectoryLiveStore } from './trajectory-live-store';
import { TrajectoryLiveContext } from './trajectory-live-context';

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
}

/**
 * The daemon trajectory panel, fed by the Managed data layer (S2 contract).
 * Self-contained after the established Managed panel pattern: the host mounts
 * it with the provider, session, and client id; the page loader, live store,
 * bootstrap read, and event feed are owned here. The rendered panel is the
 * same component the daemon entry uses — nothing is forked, and no daemon
 * client or fallback exists on this path.
 *
 * Isolation: loader identity and the live snapshot are scoped to
 * `(provider.storageKey, sessionId)`; every read carries the caller's
 * clientId through the provider's authenticated transport; the feed only
 * ingests frames for the selected session.
 *
 * Data boundaries follow the S2 contract: tool timing comes from executor
 * measurements, never derived; per-request history timing and per-round
 * tokens are not exposed by Managed and stay absent (the panel's existing
 * "not recorded" surfaces), never zero or fabricated.
 */
export function ManagedTrajectoryView({
  provider,
  sessionId,
  clientId,
  session,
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
  const client = useMemo(
    () =>
      createManagedTrajectoryTranscriptClient(
        provider,
        { clientId },
        { toolTiming: capabilities.toolTiming },
      ),
    [provider, clientId, capabilities.toolTiming],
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

  useEffect(() => {
    if (!capabilities.history || !capabilities.live) return;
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
          { toolTiming: toolTimingRef.current },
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
        let resync = false;
        const feed = createManagedTrajectoryLiveFeed(provider, sessionId, {
          request: { clientId, signal: controller.signal },
          lastEventId: bootstrap.lastEventId,
          toolTiming: () => toolTimingRef.current,
          onTurnSettled: () => {
            // An in-flight settlement can land after unmount/session switch.
            if (!disposed) setRefreshRevision((revision) => revision + 1);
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
    provider,
    sessionId,
    clientId,
    store,
    capabilities.history,
    capabilities.live,
  ]);

  if (!capabilities.history) return null;

  return (
    <div style={{ height: '100%', minHeight: 0 }}>
      <TrajectoryLiveContext.Provider value={store}>
        <TrajectoryPanel
          loadPage={loadPage}
          refreshRevision={capabilities.live ? refreshRevision : undefined}
          requestRecordsAvailable={false}
        />
      </TrajectoryLiveContext.Provider>
    </div>
  );
}
