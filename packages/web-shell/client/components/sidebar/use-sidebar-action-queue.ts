import { useEffect, useMemo, useState } from 'react';
import type { DaemonWorkspaceCapability } from '@qwen-code/sdk/daemon';
import { useI18n } from '../../i18n';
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
};
const priority: Reason[] = [
  'manual',
  'conflict',
  'ci',
  'verification',
  'changes',
  'review',
  'turn',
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
  ...catalog
}: Omit<SessionActionCatalogOptions, 'enabled' | 'scopeKey' | 'workspaces'> & {
  visible: boolean;
  daemonScope: string;
  workspaces: DaemonWorkspaceCapability[];
  autofix: AutofixPrContextValue | null;
  currentIdentity: string | null;
  onSelect: (session: SessionActionItem['session'], current: boolean) => void;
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
  const { entries, loading, partial } = useSessionActionCatalog({
    ...catalog,
    enabled,
    scopeKey: JSON.stringify([
      daemonScope,
      authorized.map((ws) => ws.id).sort(),
    ]),
    workspaces: authorized,
    refreshKey: (catalog.refreshKey ?? 0) + retry,
  });
  const [ackVersion, setAckVersion] = useState(0);
  useEffect(() => {
    if (!enabled) return;
    const update = () => setAckVersion((version) => version + 1);
    const onStorage = (event: StorageEvent) => {
      if (event.key === null || event.key === ACK_STORAGE_KEY) update();
    };
    const unsubscribe = subscribePrAttentionAck(update);
    window.addEventListener(INBOX_ACKS_CHANGED_EVENT, update);
    window.addEventListener('storage', onStorage);
    return () => {
      unsubscribe();
      window.removeEventListener(INBOX_ACKS_CHANGED_EVENT, update);
      window.removeEventListener('storage', onStorage);
    };
  }, [enabled]);
  const rows = useMemo(() => {
    const result = new Map<
      SessionActionQueueRow,
      SessionActionItem['session']
    >();
    if (!enabled) return result;
    // Both acknowledgement stores can change independently of the catalog.
    void ackVersion;
    const labels = new Map(
      disambiguateWorkspaceLabels(
        authorized.map((ws) => ({ cwd: ws.cwd, label: workspaceLabel(ws) })),
      ).map(({ cwd, label }) => [cwd, label]),
    );
    const watchIndex =
      autofix?.loaded && !autofix.error
        ? new Map(
            [...autofix.watchIndex].filter(([, entry]) => {
              const cwd = entry.workspaceCwd;
              return (
                (cwd ? labels.has(cwd) : !catalog.lockedWorkspaceCwd) &&
                isAutofixWatchStateReady(autofix, cwd)
              );
            }),
          )
        : undefined;
    const items = buildSessionActionQueue(
      entries.map(({ session, workspaceCwd }) =>
        workspaceCwd ? session : { ...session, workspaceCwd: '' },
      ),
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
    autofix,
    catalog.lockedWorkspaceCwd,
    currentIdentity,
    t,
    ackVersion,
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
