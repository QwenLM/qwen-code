/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from 'react';
import { useI18n } from '../../i18n';
import { DialogShell } from '../dialogs/DialogShell';
import { PrConsoleOpenerContext } from '../SessionPrBadge';
import { SessionDetailsContent } from '../sidebar/SessionDetailsTooltip';
import { ManagedWorktreeStatus } from './ManagedSessionWorktrees';
import type { ManagedAgentSessionSummary } from './managed-agent-provider';
import {
  buildManagedSessionDeepLink,
  buildManagedSessionDetailsModel,
  copyManagedSessionLink,
  formatManagedSessionFolder,
  formatManagedSessionStatusLabel,
} from './managed-session-details';
import { withManagedListAttention } from './managed-sidebar-bridge';
import { useManagedCompletedUnread } from './use-managed-completed-unread';
import type { ManagedSessionPrActions } from './use-managed-github-prs';

export interface ManagedSessionDetailsDialogProps {
  sessionId: string | null;
  sessions: readonly ManagedAgentSessionSummary[];
  archivedSessions: readonly ManagedAgentSessionSummary[];
  openSummary?: ManagedAgentSessionSummary;
  fallbackSession?: ManagedAgentSessionSummary;
  workspaceLabels: ReadonlyMap<string, string>;
  completedUnreadIds: ReadonlySet<string>;
  getRefreshPrsAction?: (
    session: ManagedAgentSessionSummary,
  ) => (() => Promise<void> | void) | undefined;
  restoreFocusRef?: RefObject<HTMLElement | null>;
  onClose: () => void;
}

export function resolveManagedDetailsSession(
  sessionId: string,
  sessions: readonly ManagedAgentSessionSummary[],
  archivedSessions: readonly ManagedAgentSessionSummary[],
  openSummary?: ManagedAgentSessionSummary,
): ManagedAgentSessionSummary | undefined {
  const catalogRow =
    sessions.find((item) => item.sessionId === sessionId) ??
    archivedSessions.find((item) => item.sessionId === sessionId);
  if (openSummary?.sessionId === sessionId) {
    return catalogRow
      ? withManagedListAttention(openSummary, catalogRow)
      : openSummary;
  }
  return catalogRow;
}

const OPEN_TARGET_MISSING_GRACE_MS = 8_000;

interface OpenDetailsTarget {
  sessionId: string;
  scopeToken: object;
  snapshot?: ManagedAgentSessionSummary;
}

// The attention merge returns a fresh object on every render, so the snapshot
// must settle on its values rather than on object identity.
function sameSnapshot(
  left: ManagedAgentSessionSummary,
  right: ManagedAgentSessionSummary,
): boolean {
  const a = left as unknown as Record<string, unknown>;
  const b = right as unknown as Record<string, unknown>;
  for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
    if (a[key] !== b[key]) return false;
  }
  return true;
}

export function useManagedSessionDetails(props: {
  sessions: readonly ManagedAgentSessionSummary[];
  searchSessions?: readonly ManagedAgentSessionSummary[];
  /** Every page has loaded; only then can absence mean the session is gone. */
  listsComplete?: boolean;
  archivedSessions: readonly ManagedAgentSessionSummary[];
  openSummary?: ManagedAgentSessionSummary;
  activeSessionId?: string;
  provider?: unknown;
  clientId?: string;
  workspaceLabels: ReadonlyMap<string, string>;
  portalRoot?: Element | null;
  getPrActions: (
    session: ManagedAgentSessionSummary,
  ) => ManagedSessionPrActions;
  wrapOpenDetails?: (
    fn: (trigger: HTMLButtonElement | null) => void,
  ) => (trigger: HTMLButtonElement | null) => void;
}) {
  const {
    sessions,
    searchSessions,
    archivedSessions,
    openSummary,
    activeSessionId,
    provider,
    clientId,
    workspaceLabels,
    portalRoot,
    getPrActions,
    wrapOpenDetails,
  } = props;
  const { t } = useI18n();
  const scopeToken = useMemo(
    () => ({ provider, clientId }),
    [clientId, provider],
  );
  const [openTarget, setOpenTarget] = useState<OpenDetailsTarget | null>(null);
  const restoreFocusRef = useRef<HTMLElement | null>(null);
  const pendingSessionRef = useRef<string | null>(null);

  // Put live `searchSessions` (`sessions`) ahead of `unfilteredSessions` so
  // PR mutations, catalog merges, and active search hits stay authoritative
  // while non-matching sidebar rows remain available during search.
  const mergedSessions = useMemo(() => {
    const primary = searchSessions ?? [];
    if (primary.length === 0) return sessions;
    const seen = new Set(primary.map((item) => item.sessionId));
    const extras = sessions.filter((item) => !seen.has(item.sessionId));
    return extras.length ? [...primary, ...extras] : primary;
  }, [searchSessions, sessions]);

  const completedUnreadIds = useManagedCompletedUnread(
    mergedSessions,
    activeSessionId,
    scopeToken,
  );

  const activeTarget =
    openTarget && openTarget.scopeToken === scopeToken ? openTarget : null;
  const liveSession = activeTarget
    ? resolveManagedDetailsSession(
        activeTarget.sessionId,
        mergedSessions,
        archivedSessions,
        openSummary,
      )
    : undefined;

  // Keep the latest resolved snapshot so transient listRevision remounts of
  // ManagedArchivedSessions do not prematurely close an open Details dialog.
  useEffect(() => {
    if (!activeTarget || !liveSession) return;
    const previous = activeTarget.snapshot;
    if (previous && sameSnapshot(previous, liveSession)) return;
    setOpenTarget((current) =>
      current &&
      current.scopeToken === scopeToken &&
      current.sessionId === activeTarget.sessionId
        ? { ...current, snapshot: liveSession }
        : current,
    );
  }, [activeTarget, liveSession, scopeToken]);

  // Presence must come from the lists: a selected session keeps its last
  // `/sessions/get` summary after a delete elsewhere, so `liveSession` alone
  // would keep a removed session on screen forever.
  const complete = props.listsComplete !== false;
  const presentInLists = activeTarget
    ? mergedSessions.some(
        (item) => item.sessionId === activeTarget.sessionId,
      ) ||
      archivedSessions.some((item) => item.sessionId === activeTarget.sessionId)
    : false;
  const presentRef = useRef(presentInLists);
  presentRef.current = presentInLists;
  useEffect(() => {
    // An incomplete or reloading list cannot prove deletion: a page-2 row
    // disappears from the sidebar until the next "More".
    if (!activeTarget || presentInLists || !complete) return;
    const missingId = activeTarget.sessionId;
    const timer = setTimeout(() => {
      if (!presentRef.current) closeTargetRef.current(missingId);
    }, OPEN_TARGET_MISSING_GRACE_MS);
    return () => clearTimeout(timer);
  }, [activeTarget, complete, presentInLists, scopeToken]);

  const openDetails = useCallback(
    (session: ManagedAgentSessionSummary, trigger?: HTMLElement | null) => {
      restoreFocusRef.current = trigger ?? null;
      pendingSessionRef.current = session.sessionId;
      setOpenTarget({
        sessionId: session.sessionId,
        scopeToken,
        snapshot: session,
      });
    },
    [scopeToken],
  );

  const closeTarget = useCallback((sessionId: string | null) => {
    // The trigger can be removed while the dialog is open (archive, delete, a
    // list remount), which would drop focus to the body. Fall back to the
    // session's row, then to the sidebar list itself.
    const trigger = restoreFocusRef.current;
    if (sessionId && (!trigger || !trigger.isConnected)) {
      restoreFocusRef.current =
        document.querySelector<HTMLElement>(
          `[data-managed-session-id="${sessionId}"]`,
        ) ?? document.querySelector<HTMLElement>('[data-managed-sessions-nav]');
    }
    setOpenTarget(null);
  }, []);
  const closeTargetRef = useRef(closeTarget);
  closeTargetRef.current = closeTarget;

  const closeDetails = useCallback(
    () => closeTarget(pendingSessionRef.current),
    [closeTarget],
  );

  const getRefreshPrsAction = useCallback(
    (session: ManagedAgentSessionSummary) =>
      getPrActions(session).onRefreshPrsAsync,
    [getPrActions],
  );

  const actionProps = (
    session: ManagedAgentSessionSummary,
    sidebar: boolean,
  ) => {
    const open = (el: HTMLButtonElement | null) => openDetails(session, el);
    return {
      workspaceLabels,
      completedUnread: completedUnreadIds.has(session.sessionId),
      onRefreshPrsAsync: getPrActions(session).onRefreshPrsAsync,
      onDetails: sidebar
        ? wrapOpenDetails
          ? wrapOpenDetails(open)
          : open
        : undefined,
      onCopyLink: buildManagedSessionDeepLink(session.sessionId)
        ? (el: HTMLButtonElement | null) =>
            void copyManagedSessionLink(
              session.sessionId,
              t,
              portalRoot ?? (el?.isConnected ? el : undefined),
            )
        : undefined,
    };
  };

  return {
    unread: completedUnreadIds,
    openDetails,
    getRefreshPrsAction,
    actionProps,
    dialog: (
      <ManagedSessionDetailsDialog
        sessions={mergedSessions}
        archivedSessions={archivedSessions}
        openSummary={openSummary}
        fallbackSession={activeTarget?.snapshot}
        workspaceLabels={workspaceLabels}
        getRefreshPrsAction={getRefreshPrsAction}
        completedUnreadIds={completedUnreadIds}
        sessionId={activeTarget?.sessionId ?? null}
        restoreFocusRef={restoreFocusRef}
        onClose={closeDetails}
      />
    ),
  };
}

export function ManagedSessionDetailsDialog({
  sessionId,
  sessions,
  archivedSessions,
  openSummary,
  fallbackSession,
  workspaceLabels,
  completedUnreadIds,
  getRefreshPrsAction,
  restoreFocusRef,
  onClose,
}: ManagedSessionDetailsDialogProps) {
  const { t } = useI18n();
  const liveSession = sessionId
    ? resolveManagedDetailsSession(
        sessionId,
        sessions,
        archivedSessions,
        openSummary,
      )
    : undefined;
  const session =
    liveSession ??
    (fallbackSession?.sessionId === sessionId ? fallbackSession : undefined);

  useEffect(() => {
    if (
      sessionId &&
      (!session || session.lifecycleStatus?.toLowerCase() === 'deleted')
    ) {
      onClose();
    }
  }, [onClose, session, sessionId]);

  if (
    !sessionId ||
    !session ||
    session.lifecycleStatus?.toLowerCase() === 'deleted'
  ) {
    return null;
  }

  const label = session.title || session.sessionId;
  const workspaceName = session.workspace?.workspaceId
    ? workspaceLabels.get(session.workspace.workspaceId)
    : undefined;
  const folder = formatManagedSessionFolder(session, workspaceName, t);
  const statusLabel = formatManagedSessionStatusLabel(session, t);
  const model = buildManagedSessionDetailsModel({
    session,
    label,
    folder,
    completedUnread: completedUnreadIds.has(session.sessionId),
    statusLabel,
    onRefreshPrs: getRefreshPrsAction?.(session),
  });

  return (
    <DialogShell
      title={model.label}
      size="md"
      modalRestoreFocusRef={restoreFocusRef}
      onClose={onClose}
    >
      <PrConsoleOpenerContext.Provider value={undefined}>
        <div data-web-shell-session-details-dialog="">
          <SessionDetailsContent
            session={model.session}
            label={model.label}
            time={model.time}
            completedUnread={model.completedUnread}
            statusLabel={model.statusLabel}
            childSessionCount={model.childSessionCount}
            disablePrActions
            onRefreshPr={model.onRefreshPr}
            details={
              session.worktree ? (
                <ManagedWorktreeStatus worktree={session.worktree} />
              ) : undefined
            }
            variant="sheet"
            resetSignal
            onActionTriggered={onClose}
          />
        </div>
      </PrConsoleOpenerContext.Provider>
    </DialogShell>
  );
}
