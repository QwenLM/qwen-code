import { useEffect, useMemo, useState } from 'react';
import type {
  DaemonSessionLiveState,
  DaemonSessionSummary,
  DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';
import { autofixPrWatchesKey } from '../../hooks/useAutofixPrWatches';
import { useI18n } from '../../i18n';
import { indexAutofixPrWatches } from '../../utils/autofixPrWatches';
import { getSessionCatalogStore } from '../../session-catalog/session-catalog-store';
import { isAbsolutePath } from './WorkspaceSection';
import {
  derivePrAttention,
  subscribePrAttentionAck,
} from '../../utils/prAttention';
import {
  disambiguateWorkspaceLabels,
  workspaceLabel,
} from '../../utils/workspace';
import {
  type AutofixPrContextValue,
  isAutofixWatchStateReady,
} from '../autofixPr/AutofixPrContext';
import {
  ACK_STORAGE_KEY,
  INBOX_ACKS_CHANGED_EVENT,
  readInboxAckMap,
} from '../event-inbox/event-inbox-model';
import {
  type SessionActionQueueProps,
  type SessionActionQueueRow,
  useSessionActionView,
} from './SessionActionQueue';
import {
  buildSessionActionQueue,
  type SessionActionItem,
  type SessionActionReason,
} from './session-action-queue';
import {
  type SessionActionCatalogOptions,
  useSessionActionCatalog,
} from './use-session-action-catalog';

type Reason = SessionActionQueueRow['reasons'][number];
const categories: Partial<Record<SessionActionReason, Reason>> = {
  permission: 'manual',
  question: 'manual',
  needsHuman: 'manual',
  conflict: 'conflict',
  ci: 'ci',
  verify: 'verification',
  changes: 'changes',
  threads: 'review',
  comment: 'review',
  turnError: 'turn',
  fixing: 'fixing',
  pendingCi: 'pendingCi',
  pendingReview: 'pendingReview',
  pendingVerify: 'pendingVerify',
};
const priority: Reason[] = [
  'manual',
  'conflict',
  'ci',
  'verification',
  'changes',
  'review',
  'turn',
  'fixing',
  'pendingCi',
  'pendingReview',
  'pendingVerify',
];
const states = {
  actionable: 'todo',
  processing: 'running',
  waiting: 'waiting',
} as const;

export function useSidebarActionQueue({
  visible,
  daemonScope,
  workspaces,
  autofix,
  currentIdentity,
  onSelect,
  onStandaloneSessions,
  ...catalog
}: Omit<SessionActionCatalogOptions, 'enabled' | 'scopeKey' | 'workspaces'> & {
  visible: boolean;
  daemonScope: string;
  workspaces: DaemonWorkspaceCapability[];
  autofix: AutofixPrContextValue | null;
  currentIdentity: string | null;
  onSelect: (session: SessionActionItem['session'], current: boolean) => void;
  onStandaloneSessions?: (
    sessions: readonly DaemonSessionSummary[] | null,
  ) => void;
}): Omit<SessionActionQueueProps, 'children'> | undefined {
  const { t } = useI18n();
  const view = useSessionActionView(daemonScope);
  const [retry, setRetry] = useState(0);
  const authorized = useMemo(
    () =>
      workspaces.filter(
        (ws) =>
          ws.kind !== 'live' &&
          ws.trusted === true &&
          isAbsolutePath(ws.cwd) &&
          (!catalog.lockedWorkspaceCwd ||
            ws.cwd === catalog.lockedWorkspaceCwd),
      ),
    [workspaces, catalog.lockedWorkspaceCwd],
  );
  const available =
    visible && (authorized.length > 0 || catalog.includeStandalone);
  const enabled = available && view.enabled;
  if (!available && view.open) view.setOpen(false);
  const scopeKey = JSON.stringify([
    daemonScope,
    authorized.map((ws) => ws.id).sort(),
  ]);
  const { entries, loading, partial } = useSessionActionCatalog({
    ...catalog,
    enabled,
    scopeKey,
    workspaces: authorized,
    refreshKey: (catalog.refreshKey ?? 0) + retry,
  });
  const standaloneReport = useMemo(() => {
    if (!enabled || !catalog.includeStandalone || catalog.lockedWorkspaceCwd)
      return null;
    const standaloneRows = entries
      .filter(({ workspaceCwd }) => !workspaceCwd)
      .map(({ session }) => session);
    if (loading && standaloneRows.length === 0) return undefined;
    return standaloneRows;
  }, [
    enabled,
    catalog.includeStandalone,
    catalog.lockedWorkspaceCwd,
    entries,
    loading,
  ]);
  useEffect(() => {
    if (!onStandaloneSessions || standaloneReport === undefined) return;
    onStandaloneSessions(standaloneReport);
  }, [onStandaloneSessions, standaloneReport]);
  useEffect(() => () => onStandaloneSessions?.(null), [onStandaloneSessions]);
  const store = getSessionCatalogStore(catalog.client);
  const [version, setVersion] = useState(0);
  useEffect(() => {
    if (!enabled) return;
    const update = () => setVersion((value) => value + 1);
    const liveSubscriptions = authorized.map(({ cwd }) =>
      store.subscribeLiveSessions(cwd, update),
    );
    const onStorage = (event: StorageEvent) => {
      if (event.key === null || event.key === ACK_STORAGE_KEY) update();
    };
    const unsubscribe = subscribePrAttentionAck(update);
    window.addEventListener(INBOX_ACKS_CHANGED_EVENT, update);
    window.addEventListener('storage', onStorage);
    return () => {
      unsubscribe();
      for (const stop of liveSubscriptions) stop();
      window.removeEventListener(INBOX_ACKS_CHANGED_EVENT, update);
      window.removeEventListener('storage', onStorage);
    };
  }, [enabled, authorized, store]);
  // A missing live row clears waits, not errors. Keep that distinction when
  // the live feed later drops its snapshot, without retaining old summaries.
  const turnStates = useMemo(
    () =>
      new WeakMap<
        SessionActionItem['session'],
        DaemonSessionLiveState | undefined
      >(),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- discard even reused summaries on authorization or view changes
    [store, scopeKey, enabled, catalog.lockedWorkspaceCwd],
  );
  useEffect(() => {
    if (!enabled) return;
    for (const { session, workspaceCwd } of entries) {
      if (!workspaceCwd) continue;
      const snapshot = store.getWorkspaceLiveSessions(workspaceCwd);
      if (!snapshot) continue;
      const live = snapshot.get(session.sessionId);
      if (live?.hasTurnError !== undefined || !turnStates.has(session))
        turnStates.set(session, live);
    }
  }, [enabled, entries, store, turnStates, version]);
  const watchIndex = useMemo(() => {
    if (!enabled || !autofix?.loaded) return undefined;
    // A stale clone can win the shared PR index or mark its head mismatched.
    const cwdByKey = new Map<string, string>();
    for (const { id, primary, cwd } of authorized) {
      if (isAutofixWatchStateReady(autofix, cwd))
        cwdByKey.set(autofixPrWatchesKey(primary ? undefined : id), cwd);
    }
    return indexAutofixPrWatches(
      new Map([...autofix.lists].filter(([key]) => cwdByKey.has(key))),
      cwdByKey,
    );
  }, [enabled, autofix, authorized]);
  const rows = useMemo(() => {
    const result = new Map<
      SessionActionQueueRow,
      SessionActionItem['session']
    >();
    if (!enabled) return result;
    // Live waits and acknowledgements change independently of the paged scan.
    void version;
    const labels = new Map(
      disambiguateWorkspaceLabels(
        authorized.map((ws) => ({ cwd: ws.cwd, label: workspaceLabel(ws) })),
      ).map(({ cwd, label }) => [cwd, label]),
    );
    const items = buildSessionActionQueue(
      entries.map(({ session, workspaceCwd }) => {
        if (!workspaceCwd) return { ...session, workspaceCwd: '' };
        const snapshot = store.getWorkspaceLiveSessions(workspaceCwd);
        const live = snapshot?.get(session.sessionId);
        if (!snapshot && !turnStates.has(session)) return session;
        const isWaitingForPermission = live?.isWaitingForPermission ?? false;
        const isWaitingForUserQuestion =
          live?.isWaitingForUserQuestion ?? false;
        const hasActivePrompt = live?.hasActivePrompt ?? false;
        const activeWorkState = live?.activeWorkState;
        const turn =
          live?.hasTurnError !== undefined ? live : turnStates.get(session);
        const hasTurnError = turn?.hasTurnError ?? session.hasTurnError;
        // Advance the Inbox error fingerprint only for newer live activity.
        const activity = live?.updatedAt ?? turn?.updatedAt;
        const updatedAt =
          activity &&
          Date.parse(activity) >
            (Date.parse(session.updatedAt ?? session.createdAt ?? '') || 0)
            ? activity
            : session.updatedAt;
        if (
          Boolean(session.isWaitingForPermission) === isWaitingForPermission &&
          Boolean(session.isWaitingForUserQuestion) ===
            isWaitingForUserQuestion &&
          session.hasActivePrompt === hasActivePrompt &&
          session.activeWorkState === activeWorkState &&
          session.hasTurnError === hasTurnError &&
          session.updatedAt === updatedAt
        )
          return session;
        return {
          ...session,
          isWaitingForPermission,
          isWaitingForUserQuestion,
          hasActivePrompt,
          activeWorkState,
          hasTurnError,
          updatedAt,
        };
      }),
      {
        watchIndex,
        inboxAcks: readInboxAckMap(),
        isNewComment: (id, pr) => derivePrAttention(id, pr).hasNewComment,
      },
    );
    // The catalog provides one summary object per (owner, sessionId).
    const groups = new Map<SessionActionItem['session'], SessionActionItem[]>();
    for (const item of items) {
      const group = groups.get(item.session);
      if (group) group.push(item);
      else groups.set(item.session, [item]);
    }
    for (const [session, group] of groups) {
      const { workspaceCwd, sessionId } = session;
      const state = group.some((item) => item.state === 'actionable')
        ? 'actionable'
        : group.some((item) => item.state === 'processing')
          ? 'processing'
          : 'waiting';
      const matching = group.filter((item) => item.state === state);
      const reasons = priority.filter((reason) =>
        matching.some((item) =>
          item.reasons.some((key) => categories[key] === reason),
        ),
      );
      result.set(
        {
          sessionId,
          workspaceCwd,
          workspaceLabel:
            labels.get(workspaceCwd) ?? t('sidebar.noWorkspaceSessions'),
          title: session.displayName?.trim() || t('sidebar.untitledSession'),
          state: states[state],
          reasons,
          manualReasons: reasons.includes('manual')
            ? (['permission', 'question', 'needsHuman'] as const).filter(
                (key) => matching.some((item) => item.reasons.includes(key)),
              )
            : undefined,
          primaryPriority: reasons[0]
            ? priority.indexOf(reasons[0])
            : priority.length,
          pullRequests: matching.flatMap(({ prKey }) =>
            prKey ? [prKey.replace(/^github\.com\//, '')] : [],
          ),
          current:
            currentIdentity ===
            (workspaceCwd
              ? `${workspaceCwd}\0${sessionId}`
              : JSON.stringify(['standalone', sessionId])),
        },
        session,
      );
    }
    return result;
  }, [
    enabled,
    authorized,
    entries,
    watchIndex,
    currentIdentity,
    t,
    store,
    turnStates,
    version,
  ]);
  if (!available) return undefined;
  return {
    view,
    rows: [...rows.keys()],
    coverage: loading
      ? 'loading'
      : partial
        ? entries.length
          ? 'partial'
          : 'error'
        : 'complete',
    onRetry: () => setRetry((value) => value + 1),
    onSelect: (row) => {
      const session = rows.get(row);
      if (session) onSelect(session, Boolean(row.current));
    },
  };
}
