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
import { groupInboxCases } from './inbox-case-groups.js';
import {
  clearResolvedCaseWakes,
  partitionSnoozedCases,
  useCaseWakeMap,
  type CaseWakeContext,
  type CaseWakeSessionStatus,
} from './inbox-case-wake.js';
import { useInboxDecisionSnapshot } from './use-inbox-decision-snapshot.js';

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
}: {
  sessions: readonly EventInboxAttentionSession[];
  daemonIssues?: readonly DaemonStatusReportIssue[];
  prWatchNeedsHumanCount?: number;
  ackMap: EventInboxAckMap;
}) {
  const eventIds = new Set<string>();
  const counted = new Set<string>();
  for (const session of sessions) {
    const identity = getSessionIdentity(session);
    if (counted.has(identity)) continue;
    if (session.isWaitingForPermission || session.isWaitingForUserQuestion) {
      counted.add(identity);
      eventIds.add(
        makeEventInboxId(
          identity,
          session.isWaitingForPermission
            ? 'permission_requested'
            : 'question_asked',
        ),
      );
      continue;
    }
    if (!session.hasTurnError) continue;
    counted.add(identity);
    const { id, fingerprint } = sessionErrorInboxKey(
      identity,
      session.parentSessionId,
      session.updatedAt,
    );
    if (!isEventAcked({ id, ackable: true, fingerprint }, ackMap))
      eventIds.add(id);
  }
  const countedIssues = new Set<string>();
  for (const issue of daemonIssues) {
    const { id, fingerprint } = daemonIssueInboxKey(issue);
    if (countedIssues.has(id)) continue;
    countedIssues.add(id);
    if (!isEventAcked({ id, ackable: true, fingerprint }, ackMap))
      eventIds.add(id);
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

export interface EventInboxAttentionInput {
  client: DaemonClient;
  enabled: boolean;
  workspaceCwds: readonly string[];
  sessions: readonly DaemonSessionSummary[];
  /** Standalone summaries already fetched by the sidebar's standalone/Recent
   * lists; reusing them adds no fetch or poll of its own. */
  standaloneSessions?: readonly DaemonSessionSummary[];
  daemonIssues: readonly DaemonStatusReportIssue[];
  prWatchNeedsHumanCount: number;
}

interface InboxCatalogStoreState {
  store: ReturnType<typeof getSessionCatalogStore>;
  cwds: string[];
  version: number;
}

function useInboxCatalogStoreState({
  client,
  enabled,
  workspaceCwds,
}: Pick<
  EventInboxAttentionInput,
  'client' | 'enabled' | 'workspaceCwds'
>): InboxCatalogStoreState {
  const store = useMemo(() => getSessionCatalogStore(client), [client]);
  const workspaceKey = useMemo(
    () => JSON.stringify(workspaceCwds),
    [workspaceCwds],
  );
  const cwds = useMemo(
    () => JSON.parse(workspaceKey) as string[],
    [workspaceKey],
  );
  const [version, setVersion] = useState(0);
  useEffect(() => {
    if (!enabled) return;
    const bump = () => setVersion((value) => value + 1);
    const unsubscribers = [
      store.subscribeCatalog(bump),
      ...cwds.map((cwd) => store.subscribeLiveSessions(cwd, bump)),
    ];
    return () => {
      for (const unsubscribe of unsubscribers) unsubscribe();
    };
  }, [enabled, store, cwds]);
  return { store, cwds, version };
}

function useInboxAttentionDerived(
  {
    enabled,
    sessions,
    standaloneSessions = EMPTY_STANDALONE_SESSIONS,
    daemonIssues,
    prWatchNeedsHumanCount,
  }: EventInboxAttentionInput,
  { store, cwds, version: catalogVersion }: InboxCatalogStoreState,
) {
  const stableDaemonIssues =
    daemonIssues.length > 0 ? daemonIssues : EMPTY_DAEMON_ISSUES;
  const [ackVersion, setAckVersion] = useState(0);

  useEffect(() => {
    if (!enabled) return;
    const bump = () => setAckVersion((value) => value + 1);
    const onAckChange = () => bump();
    const onStorage = (event: StorageEvent) => {
      if (event.key !== null && event.key !== ACK_STORAGE_KEY) return;
      bump();
    };
    window.addEventListener(INBOX_ACKS_CHANGED_EVENT, onAckChange);
    window.addEventListener('storage', onStorage);
    return () => {
      window.removeEventListener(INBOX_ACKS_CHANGED_EVENT, onAckChange);
      window.removeEventListener('storage', onStorage);
    };
  }, [enabled]);

  return useMemo(() => {
    void catalogVersion;
    void ackVersion;
    if (!enabled)
      return deriveEventInboxAttention({ sessions: [], ackMap: {} });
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
    return deriveEventInboxAttention({
      sessions: [...byIdentity.values()],
      daemonIssues: stableDaemonIssues,
      prWatchNeedsHumanCount,
      ackMap: readInboxAckMap(),
    });
  }, [
    enabled,
    store,
    catalogVersion,
    ackVersion,
    cwds,
    sessions,
    standaloneSessions,
    stableDaemonIssues,
    prWatchNeedsHumanCount,
  ]);
}

export function useEventInboxAttentionCount(
  input: EventInboxAttentionInput,
): number {
  return useEventInboxAttention(input).count;
}

export function useEventInboxAttention(input: EventInboxAttentionInput) {
  const catalog = useInboxCatalogStoreState(input);
  return useInboxAttentionDerived(input, catalog);
}

export interface CaseWakeWorkspaceRef {
  id: string;
  cwd: string;
  trusted: boolean;
  primary?: boolean;
}

export interface CaseWakeSessionInfo {
  sessionId: string;
  workspaceCwd?: string;
  hasActivePrompt?: boolean;
  activeWorkState?: 'active' | 'idle' | 'unknown' | 'unsupported';
  hasRunningBackgroundTasks?: boolean;
  isWaitingForPermission?: boolean;
  isWaitingForUserQuestion?: boolean;
}

function isSessionBusyFlag(session: CaseWakeSessionInfo): boolean {
  return (
    session.hasActivePrompt === true ||
    session.activeWorkState === 'active' ||
    session.hasRunningBackgroundTasks === true ||
    session.isWaitingForPermission === true ||
    session.isWaitingForUserQuestion === true
  );
}

/**
 * Resolves live session busy/idle/missing status scoped strictly to trusted
 * workspace IDs so S7 `session_idle` reminders wake accurately across sidebar
 * badges and the Event Inbox workbench without cross-workspace leakage.
 */
export function buildCaseWakeContext({
  workspaces,
  sessions,
  store,
  workspaceCwds = [],
}: {
  workspaces?: readonly CaseWakeWorkspaceRef[];
  sessions: readonly CaseWakeSessionInfo[];
  store?: ReturnType<typeof getSessionCatalogStore>;
  workspaceCwds?: readonly string[];
}): CaseWakeContext {
  const cwdByWorkspaceId = new Map<string, string>();
  let fallbackCwd = workspaceCwds[0] ?? '';
  for (const entry of workspaces ?? []) {
    if (!entry.trusted) continue;
    cwdByWorkspaceId.set(entry.id, entry.cwd);
    if (entry.primary && entry.cwd) fallbackCwd = entry.cwd;
  }
  const statusByKey = new Map<string, CaseWakeSessionStatus>();
  const record = (cwd: string, session: CaseWakeSessionInfo) => {
    if (!cwd || !session.sessionId) return;
    statusByKey.set(
      JSON.stringify([cwd, session.sessionId]),
      isSessionBusyFlag(session) ? 'busy' : 'idle',
    );
  };
  for (const summary of sessions) {
    record(summary.workspaceCwd ?? fallbackCwd, summary);
  }
  if (store) {
    const storeCwds = new Set<string>(workspaceCwds);
    for (const cwd of cwdByWorkspaceId.values()) {
      if (cwd) storeCwds.add(cwd);
    }
    for (const cwd of storeCwds) {
      for (const summary of store.peekWorkspaceSessions(cwd)) {
        record(summary.workspaceCwd ?? cwd, summary);
      }
      for (const live of store.getLiveSessions(cwd)) {
        const key = JSON.stringify([cwd, live.sessionId]);
        statusByKey.set(key, isSessionBusyFlag(live) ? 'busy' : 'idle');
      }
    }
  }
  return {
    getSessionStatus: (workspaceId: string, sessionId: string) => {
      const targetCwd = cwdByWorkspaceId.get(workspaceId);
      if (!targetCwd) return 'unknown';
      const status = statusByKey.get(JSON.stringify([targetCwd, sessionId]));
      if (status) return status;
      if (store?.hasLiveSessions(targetCwd)) return 'missing';
      return 'unknown';
    },
  };
}

function useWakeContextFromCatalog({
  workspaces,
  sessions,
  catalog,
}: {
  workspaces?: readonly CaseWakeWorkspaceRef[];
  sessions: readonly CaseWakeSessionInfo[];
  catalog: InboxCatalogStoreState;
}): CaseWakeContext {
  return useMemo(() => {
    void catalog.version;
    return buildCaseWakeContext({
      workspaces,
      sessions,
      store: catalog.store,
      workspaceCwds: catalog.cwds,
    });
  }, [workspaces, sessions, catalog.store, catalog.cwds, catalog.version]);
}

export function useCaseWakeContext({
  client,
  enabled,
  workspaces,
  workspaceCwds,
  sessions,
}: {
  client: DaemonClient;
  enabled: boolean;
  workspaces?: readonly CaseWakeWorkspaceRef[];
  workspaceCwds: readonly string[];
  sessions: readonly CaseWakeSessionInfo[];
}): CaseWakeContext {
  const catalog = useInboxCatalogStoreState({
    client,
    enabled,
    workspaceCwds,
  });
  return useWakeContextFromCatalog({ workspaces, sessions, catalog });
}

export function useEventInboxAttentionWithWakeContext(
  input: EventInboxAttentionInput & {
    workspaces?: readonly CaseWakeWorkspaceRef[];
  },
): {
  attention: ReturnType<typeof deriveEventInboxAttention>;
  wakeContext: CaseWakeContext;
} {
  const catalog = useInboxCatalogStoreState(input);
  const attention = useInboxAttentionDerived(input, catalog);
  const wakeContext = useWakeContextFromCatalog({
    workspaces: input.workspaces,
    sessions: input.sessions,
    catalog,
  });
  return { attention, wakeContext };
}

export function useEventInboxBadgeAttentionCount({
  client,
  enabled,
  workspaces,
  workspaceCwds,
  sessions,
  standaloneSessions = EMPTY_STANDALONE_SESSIONS,
  daemonIssues,
  prWatchNeedsHumanCount,
}: {
  client: DaemonClient;
  enabled: boolean;
  workspaces?: readonly CaseWakeWorkspaceRef[];
  workspaceCwds: readonly string[];
  sessions: readonly DaemonSessionSummary[];
  standaloneSessions?: readonly DaemonSessionSummary[];
  daemonIssues: readonly DaemonStatusReportIssue[];
  prWatchNeedsHumanCount: number;
}): number {
  const decisions = useInboxDecisionSnapshot(
    client,
    enabled ? resolveInboxDecisionScope(workspaces) : undefined,
  );
  const { attention: manual, wakeContext } =
    useEventInboxAttentionWithWakeContext({
      client,
      enabled,
      workspaces,
      workspaceCwds,
      sessions,
      standaloneSessions,
      daemonIssues,
      prWatchNeedsHumanCount,
    });
  const wakeMap = useCaseWakeMap(enabled && decisions.available);
  const partitioned = useMemo(() => {
    if (!enabled || !decisions.available) return undefined;
    return partitionSnoozedCases(decisions.cases, wakeMap, wakeContext);
  }, [enabled, decisions.available, decisions.cases, wakeMap, wakeContext]);

  useEffect(() => {
    if (partitioned?.resolvedWakes.length) {
      clearResolvedCaseWakes(partitioned.resolvedWakes);
    }
  }, [partitioned]);

  return useMemo(() => {
    if (!enabled) return 0;
    if (!partitioned) return manual.count;
    return groupInboxCases(partitioned.active).length + manual.count;
  }, [enabled, partitioned, manual.count]);
}
