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
  readInboxAckMap,
  sessionErrorInboxKey,
  type EventInboxAckMap,
} from './event-inbox-model.js';

const EMPTY_DAEMON_ISSUES: readonly DaemonStatusReportIssue[] = [];
const EMPTY_STANDALONE_SESSIONS: readonly DaemonSessionSummary[] = [];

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
export function deriveEventInboxAttentionCount({
  sessions,
  daemonIssues = [],
  prWatchNeedsHumanCount = 0,
  ackMap,
}: {
  sessions: readonly EventInboxAttentionSession[];
  daemonIssues?: readonly DaemonStatusReportIssue[];
  prWatchNeedsHumanCount?: number;
  ackMap: EventInboxAckMap;
}): number {
  let count = 0;
  const counted = new Set<string>();
  for (const session of sessions) {
    const identity = getSessionIdentity(session);
    if (counted.has(identity)) continue;
    if (session.isWaitingForPermission || session.isWaitingForUserQuestion) {
      counted.add(identity);
      count += 1;
      continue;
    }
    if (!session.hasTurnError) continue;
    counted.add(identity);
    const { id, fingerprint } = sessionErrorInboxKey(
      identity,
      session.parentSessionId,
      session.updatedAt,
    );
    if (!isEventAcked({ id, ackable: true, fingerprint }, ackMap)) count += 1;
  }
  const countedIssues = new Set<string>();
  for (const issue of daemonIssues) {
    const { id, fingerprint } = daemonIssueInboxKey(issue);
    if (countedIssues.has(id)) continue;
    countedIssues.add(id);
    if (!isEventAcked({ id, ackable: true, fingerprint }, ackMap)) count += 1;
  }
  return count + Math.max(0, Math.trunc(prWatchNeedsHumanCount));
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

export function useEventInboxAttentionCount({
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
}): number {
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
    const onStorage = (event: StorageEvent) => {
      if (event.key !== null && event.key !== ACK_STORAGE_KEY) return;
      bump();
    };
    window.addEventListener(INBOX_ACKS_CHANGED_EVENT, onAckChange);
    window.addEventListener('storage', onStorage);
    return () => {
      for (const unsubscribe of unsubscribers) unsubscribe();
      window.removeEventListener(INBOX_ACKS_CHANGED_EVENT, onAckChange);
      window.removeEventListener('storage', onStorage);
    };
  }, [enabled, store, cwds]);

  const derived = useMemo(() => {
    if (!enabled) return { version, count: 0 };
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
      count: deriveEventInboxAttentionCount({
        sessions: [...byIdentity.values()],
        daemonIssues: stableDaemonIssues,
        prWatchNeedsHumanCount,
        ackMap: readInboxAckMap(),
      }),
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
  return derived.count;
}
