/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  STANDALONE_SESSIONS_CAPABILITY,
  type DaemonClient,
  type DaemonStandaloneSessionSummary,
} from '@qwen-code/sdk/daemon';
import {
  isDaemonUnavailableError,
  type DaemonAvailability,
} from '../../daemon/availability.js';
import { rememberSessionDisplayNames } from '../../session-catalog/session-catalog-store';
import { hasLiveWork } from '../../session-catalog/session-live-work';

// The standalone route accepts up to 100 entries per page; 50 matches the
// sidebar's standalone walk so both views fetch the same page shape.
const STANDALONE_SESSIONS_PAGE_SIZE = 50;

export interface UseStandaloneOverviewSessionsOptions {
  readonly workspaceCwd: string | undefined;
  readonly features: readonly string[] | undefined;
  readonly available: boolean;
  readonly availability: DaemonAvailability | undefined;
  readonly client: DaemonClient;
  readonly activePollMs: number;
  readonly idlePollMs: number;
}

export interface StandaloneOverviewSessionsResult {
  readonly standaloneSessions: DaemonStandaloneSessionSummary[];
  readonly standaloneStale: boolean;
  readonly reloadStandalone: () => Promise<void>;
}

/**
 * Standalone (no-workspace) sessions never appear in any workspace catalog,
 * so without this the overview would miss every conversation the user has
 * outside a workspace. Gated on the capability: daemons without the route
 * must not get the request at all. A host-locked shell (workspaceCwd set)
 * is confined to that workspace, so the process-global standalone catalog
 * stays hidden there too — the same !workspaceCwd scope the other-workspace
 * fold honours.
 */
export function useStandaloneOverviewSessions({
  workspaceCwd,
  features,
  available,
  availability,
  client,
  activePollMs,
  idlePollMs,
}: UseStandaloneOverviewSessionsOptions): StandaloneOverviewSessionsResult {
  const standaloneSessionsSupported =
    !workspaceCwd &&
    features?.includes(STANDALONE_SESSIONS_CAPABILITY) === true;
  const [standaloneSessions, setStandaloneSessions] = useState<
    DaemonStandaloneSessionSummary[]
  >([]);
  const [standaloneStale, setStandaloneStale] = useState(false);
  const standaloneHasDataRef = useRef(false);
  // A re-run or unmount supersedes an in-flight walk: its pages must not
  // land after the effect they belonged to is gone.
  const standalonePollGenerationRef = useRef(0);
  const standaloneWalkGenerationRef = useRef<number | null>(null);
  // One full paginated walk, shared by the poll interval and post-mutation
  // refreshes. A partial walk would hide the tail of the list for a whole
  // poll interval, and an in-flight walk is never overlapped within the same
  // generation, so a stale page set cannot overwrite a newer one.
  const reloadStandalone = useCallback(async () => {
    if (!standaloneSessionsSupported) {
      standaloneHasDataRef.current = false;
      setStandaloneSessions((prev) => (prev.length === 0 ? prev : []));
      setStandaloneStale(false);
      return;
    }
    if (
      !available ||
      (availability && availability.getSnapshot() !== 'available')
    ) {
      return;
    }
    const generation = standalonePollGenerationRef.current;
    if (standaloneWalkGenerationRef.current === generation) return;
    standaloneWalkGenerationRef.current = generation;
    const collected: DaemonStandaloneSessionSummary[] = [];
    let cursor: string | undefined;
    try {
      do {
        const page = await client.listStandaloneSessionsPage({
          archiveState: 'active',
          pageSize: STANDALONE_SESSIONS_PAGE_SIZE,
          ...(cursor ? { cursor } : {}),
        });
        if (standalonePollGenerationRef.current !== generation) return;
        collected.push(...page.sessions);
        cursor = page.nextCursor;
      } while (cursor);
      if (standalonePollGenerationRef.current === generation) {
        rememberSessionDisplayNames(client, collected);
        standaloneHasDataRef.current = collected.length > 0;
        setStandaloneSessions(collected);
        setStandaloneStale(false);
      }
    } catch (error) {
      if (
        standalonePollGenerationRef.current === generation &&
        !isDaemonUnavailableError(error) &&
        (!availability || availability.getSnapshot() === 'available')
      ) {
        console.warn(
          '[web-shell] overview standalone sessions list failed:',
          error,
        );
        if (standaloneHasDataRef.current) setStandaloneStale(true);
      }
    } finally {
      if (standaloneWalkGenerationRef.current === generation) {
        standaloneWalkGenerationRef.current = null;
      }
    }
  }, [availability, available, client, standaloneSessionsSupported]);
  useEffect(() => {
    if (!standaloneSessionsSupported) {
      standalonePollGenerationRef.current += 1;
      standaloneHasDataRef.current = false;
      setStandaloneSessions([]);
      setStandaloneStale(false);
      return;
    }
    if (!available) return;
    standalonePollGenerationRef.current += 1;
    void reloadStandalone();
    return () => {
      standalonePollGenerationRef.current += 1;
    };
  }, [available, reloadStandalone, standaloneSessionsSupported]);
  const hasActiveStandaloneSessions = useMemo(
    () =>
      standaloneSessions.some(
        (entry) =>
          entry.isWaitingForPermission === true ||
          entry.isWaitingForUserQuestion === true ||
          hasLiveWork(entry),
      ),
    [standaloneSessions],
  );
  const standalonePollMs = hasActiveStandaloneSessions
    ? activePollMs
    : idlePollMs;
  useEffect(() => {
    if (!standaloneSessionsSupported || !available) return;
    // Live-state does not cover standalone sessions, so this poll is their
    // refresh path: fast while a standalone session is active or waiting for
    // input, slower while idle, paused while hidden, and woken immediately on
    // visibility return.
    const timer = window.setInterval(() => {
      if (document.hidden) return;
      void reloadStandalone();
    }, standalonePollMs);
    const onVisibilityChange = () => {
      if (document.hidden) return;
      void reloadStandalone();
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [
    available,
    reloadStandalone,
    standalonePollMs,
    standaloneSessionsSupported,
  ]);
  return {
    standaloneSessions,
    standaloneStale,
    reloadStandalone,
  };
}
