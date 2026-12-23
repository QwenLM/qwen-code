/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useMemo, useState } from 'react';
import type {
  DaemonClient,
  DaemonSessionSummary,
  DaemonStatusReportIssue,
} from '@qwen-code/sdk/daemon';
import { getSessionCatalogStore } from '../../session-catalog/session-catalog-store.js';
import { getSessionIdentity } from '../overview/overview-model.js';
import {
  ACK_STORAGE_KEY,
  INBOX_ACKS_CHANGED_EVENT,
  daemonIssueInboxKey,
  isEventAcked,
  makeEventInboxId,
  readInboxAckMap,
  sessionErrorInboxKey,
  type EventInboxAckMap,
} from './event-inbox-model.js';
import {
  INBOX_SNOOZES_CHANGED_EVENT,
  MAX_SNOOZE_TIMER_DELAY_MS,
  SNOOZE_STORAGE_KEY,
  getNextSnoozeWakeAt,
  isEventSnoozed,
  pruneExpiredStoredSnoozes,
  readInboxSnoozeMap,
  type EventInboxSnoozeMap,
} from './event-inbox-snooze.js';

const EMPTY_DAEMON_ISSUES: readonly DaemonStatusReportIssue[] = [];
const EMPTY_STANDALONE_SESSIONS: readonly DaemonSessionSummary[] = [];
const EMPTY_SNOOZE_MAP: Readonly<EventInboxSnoozeMap> = {};

export function selectEventInboxWorkspaceCwds(
  workspaces: readonly { kind?: string; trusted: boolean; cwd: string }[],
  isAbsolute: (cwd: string) => boolean,
): string[] {
  return workspaces
    .filter(
      (entry) =>
        entry.kind !== 'live' && entry.trusted && isAbsolute(entry.cwd),
    )
    .map((entry) => entry.cwd);
}

export function resolveInboxDecisionScope(
  workspaces: readonly { id: string; trusted: boolean }[] | undefined,
): string | undefined {
  return JSON.stringify(
    workspaces
      ?.filter((entry) => entry.trusted)
      .map((entry) => entry.id)
      .sort(),
  );
}

export interface EventInboxAttentionSession {
  sessionId: string;
  workspaceCwd: string;
  isWaitingForPermission: boolean;
  isWaitingForUserQuestion: boolean;
  hasTurnError?: boolean;
  parentSessionId?: string;
  updatedAt?: string;
}

/**
 * Counts only actionable/blocking inbox signals that the sidebar badge should
 * advertise: sessions waiting on the user, unacknowledged turn errors and
 * daemon issues, and PR watches needing human decisions. Completed turns,
 * merge-ready PRs, and ambient running activity stay out of the badge.
 */
export function deriveEventInboxAttentionCount(
  input: Parameters<typeof deriveEventInboxAttention>[0],
): number {
  return deriveEventInboxAttention(input).count;
}

export function deriveEventInboxAttention({
  sessions,
  daemonIssues = [],
  prWatchNeedsHumanCount = 0,
  ackMap,
  snoozeMap = EMPTY_SNOOZE_MAP,
  now = Date.now(),
}: {
  sessions: readonly EventInboxAttentionSession[];
  daemonIssues?: readonly DaemonStatusReportIssue[];
  prWatchNeedsHumanCount?: number;
  ackMap: EventInboxAckMap;
  snoozeMap?: Readonly<EventInboxSnoozeMap>;
  now?: number;
}) {
  const eventIds = new Set<string>();
  const counted = new Set<string>();
  for (const session of sessions) {
    const identity = getSessionIdentity(session);
    if (counted.has(identity)) continue;
    if (session.isWaitingForPermission || session.isWaitingForUserQuestion) {
      counted.add(identity);
      const eventId = makeEventInboxId(
        identity,
        session.isWaitingForPermission
          ? 'permission_requested'
          : 'question_asked',
      );
      if (!isEventSnoozed(eventId, snoozeMap, now)) {
        eventIds.add(eventId);
      }
      continue;
    }
    if (!session.hasTurnError) continue;
    counted.add(identity);
    const { id, fingerprint } = sessionErrorInboxKey(
      identity,
      session.parentSessionId,
      session.updatedAt,
    );
    if (
      !isEventAcked({ id, ackable: true, fingerprint }, ackMap) &&
      !isEventSnoozed(id, snoozeMap, now, fingerprint)
    ) {
      eventIds.add(id);
    }
  }
  const countedIssues = new Set<string>();
  for (const issue of daemonIssues) {
    const { id, fingerprint } = daemonIssueInboxKey(issue);
    if (countedIssues.has(id)) continue;
    countedIssues.add(id);
    if (
      !isEventAcked({ id, ackable: true, fingerprint }, ackMap) &&
      !isEventSnoozed(id, snoozeMap, now, fingerprint)
    ) {
      eventIds.add(id);
    }
  }
  const prWatchCount = Math.max(0, Math.trunc(prWatchNeedsHumanCount));
  return { eventIds, prWatchCount, count: eventIds.size + prWatchCount };
}

function attentionSession(
  summary: DaemonSessionSummary,
  fallbackWorkspaceCwd: string,
): EventInboxAttentionSession {
  return {
    sessionId: summary.sessionId,
    // An explicitly empty cwd is the standalone identity (`\0<sessionId>`);
    // only an absent cwd falls back to the workspace scope.
    workspaceCwd: summary.workspaceCwd ?? fallbackWorkspaceCwd,
    isWaitingForPermission: summary.isWaitingForPermission === true,
    isWaitingForUserQuestion: summary.isWaitingForUserQuestion === true,
    hasTurnError: summary.hasTurnError === true,
    parentSessionId: summary.parentSessionId,
    updatedAt: summary.updatedAt || summary.createdAt,
  };
}

export function useEventInboxAttentionCount(
  input: Parameters<typeof useEventInboxAttention>[0],
): number {
  return useEventInboxAttention(input).count;
}

export function useEventInboxAttention({
  client,
  enabled,
  workspaceCwds,
  sessions,
  standaloneSessions = EMPTY_STANDALONE_SESSIONS,
  daemonIssues,
  prWatchNeedsHumanCount,
}: {
  client: DaemonClient;
  enabled: boolean;
  workspaceCwds: readonly string[];
  sessions: readonly DaemonSessionSummary[];
  /** Standalone summaries already fetched by the sidebar's standalone/Recent
   * lists; reusing them adds no fetch or poll of its own. */
  standaloneSessions?: readonly DaemonSessionSummary[];
  daemonIssues: readonly DaemonStatusReportIssue[];
  prWatchNeedsHumanCount: number;
}) {
  const store = useMemo(() => getSessionCatalogStore(client), [client]);
  const workspaceKey = useMemo(
    () => JSON.stringify(workspaceCwds),
    [workspaceCwds],
  );
  const cwds = useMemo(
    () => JSON.parse(workspaceKey) as string[],
    [workspaceKey],
  );
  const stableDaemonIssues =
    daemonIssues.length > 0 ? daemonIssues : EMPTY_DAEMON_ISSUES;
  const [version, setVersion] = useState(0);

  useEffect(() => {
    if (!enabled) return;
    const bump = () => setVersion((value) => value + 1);
    const unsubscribers = [
      store.subscribeCatalog(bump),
      ...cwds.map((cwd) => store.subscribeLiveSessions(cwd, bump)),
    ];
    const onAckChange = () => bump();
    const onSnoozeChange = () => bump();
    const onStorage = (event: StorageEvent) => {
      if (
        event.key !== null &&
        event.key !== ACK_STORAGE_KEY &&
        event.key !== SNOOZE_STORAGE_KEY
      ) {
        return;
      }
      bump();
    };
    window.addEventListener(INBOX_ACKS_CHANGED_EVENT, onAckChange);
    window.addEventListener(INBOX_SNOOZES_CHANGED_EVENT, onSnoozeChange);
    window.addEventListener('storage', onStorage);
    return () => {
      for (const unsubscribe of unsubscribers) unsubscribe();
      window.removeEventListener(INBOX_ACKS_CHANGED_EVENT, onAckChange);
      window.removeEventListener(INBOX_SNOOZES_CHANGED_EVENT, onSnoozeChange);
      window.removeEventListener('storage', onStorage);
    };
  }, [enabled, store, cwds]);

  const derived = useMemo(() => {
    if (!enabled) {
      return {
        version,
        attention: deriveEventInboxAttention({ sessions: [], ackMap: {} }),
        nextWakeAt: null as number | null,
      };
    }
    const now = Date.now();
    const snoozeMap = readInboxSnoozeMap(now);
    const byIdentity = new Map<string, EventInboxAttentionSession>();
    for (const cwd of cwds) {
      for (const summary of store.peekWorkspaceSessions(cwd)) {
        const item = attentionSession(summary, cwd);
        byIdentity.set(getSessionIdentity(item), item);
      }
    }
    for (const summary of sessions) {
      const item = attentionSession(summary, cwds[0] ?? '');
      byIdentity.set(getSessionIdentity(item), item);
    }
    // Standalone rows mirror the inbox normalization (`workspaceCwd: ''`), so
    // their identity and turn-error ack key match the inbox's `\0<sessionId>`.
    for (const summary of standaloneSessions) {
      const item = attentionSession({ ...summary, workspaceCwd: '' }, '');
      byIdentity.set(getSessionIdentity(item), item);
    }
    // Live state only refreshes sessions the inbox can render from loaded
    // catalog pages; live-only rows would point the badge at an empty inbox.
    for (const cwd of cwds) {
      for (const live of store.getLiveSessions(cwd)) {
        const identity = getSessionIdentity({
          sessionId: live.sessionId,
          workspaceCwd: cwd,
        });
        const known = byIdentity.get(identity);
        if (!known) continue;
        byIdentity.set(identity, {
          ...known,
          isWaitingForPermission: live.isWaitingForPermission === true,
          isWaitingForUserQuestion: live.isWaitingForUserQuestion === true,
          hasTurnError: live.hasTurnError ?? known.hasTurnError,
          updatedAt: known.updatedAt ?? live.updatedAt,
        });
      }
    }
    return {
      version,
      attention: deriveEventInboxAttention({
        sessions: [...byIdentity.values()],
        daemonIssues: stableDaemonIssues,
        prWatchNeedsHumanCount,
        ackMap: readInboxAckMap(),
        snoozeMap,
        now,
      }),
      nextWakeAt: getNextSnoozeWakeAt(snoozeMap, now),
    };
  }, [
    enabled,
    store,
    version,
    cwds,
    sessions,
    standaloneSessions,
    stableDaemonIssues,
    prWatchNeedsHumanCount,
  ]);

  useEffect(() => {
    if (!enabled || derived.nextWakeAt === null) return;
    const wakeAt = derived.nextWakeAt;
    const wakeCheck = () => {
      const now = Date.now();
      if (now >= wakeAt) {
        pruneExpiredStoredSnoozes(now);
      }
      setVersion((value) => value + 1);
    };
    const remaining = wakeAt - Date.now();
    const delay =
      remaining <= 0
        ? 0
        : Math.min(Math.max(remaining, 10), MAX_SNOOZE_TIMER_DELAY_MS);
    const timer = window.setTimeout(wakeCheck, delay);
    const onVisibility = () => {
      if (document.visibilityState === 'visible' && Date.now() >= wakeAt) {
        wakeCheck();
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [enabled, derived.nextWakeAt, version]);

  return derived.attention;
}
