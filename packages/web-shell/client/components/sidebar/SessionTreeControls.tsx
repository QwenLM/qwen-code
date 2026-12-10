/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { Fragment, useCallback, useMemo, useRef, type ReactNode } from 'react';
import type { DaemonClient, DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import { ChevronDownIcon, ChevronRightIcon } from 'lucide-react';
import { useI18n } from '../../i18n';
import { peekSessionCatalogSummary } from '../../session-catalog/session-catalog-store';
import {
  countSessionTreeRoots,
  sliceSessionTreeRows,
  type SessionTreeChildStatus,
  type SessionTreeRenderOptions,
  type SessionTreeRow,
} from './sessionTree';
import { useSessionTree, type SessionTreeControllers } from './useSessionTree';

type Translate = ReturnType<typeof useI18n>['t'];

export function sessionTreeChildStatusLabel(
  status: SessionTreeChildStatus,
  t: Translate,
): string | undefined {
  switch (status) {
    case 'approval':
      return t('sidebar.waitingForApproval');
    case 'input':
      return t('sidebar.userInputNeeded');
    case 'error':
      return t('sidebar.subSessionStatusError');
    case 'running':
      return t('sidebar.running');
    case 'unread':
      return t('sidebar.completedUnread');
    default:
      return undefined;
  }
}

export interface SessionTreeToggleButtonProps {
  tree: SessionTreeRenderOptions | undefined;
  className: string;
}

export function SessionTreeToggleButton({
  tree,
  className,
}: SessionTreeToggleButtonProps) {
  const { t } = useI18n();
  if (!tree || tree.childCount <= 0) return null;
  const collapsedStatus = !tree.expanded ? tree.childStatus : null;
  const statusText = sessionTreeChildStatusLabel(collapsedStatus, t);
  const countLabel = t('sidebar.subSessions', { count: tree.childCount });
  const accessibleLabel = statusText
    ? `${countLabel} · ${statusText}`
    : countLabel;
  return (
    <button
      type="button"
      className={className}
      aria-expanded={tree.expanded}
      aria-label={accessibleLabel}
      title={accessibleLabel}
      onClick={(event) => {
        event.stopPropagation();
        tree.onToggle();
      }}
      onDoubleClick={(event) => event.stopPropagation()}
      // Enter/Space on this button must not reach the row's own keydown, which
      // opens the session: one keypress would both toggle the tree and
      // navigate away.
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.stopPropagation();
        }
      }}
    >
      {tree.expanded ? (
        <ChevronDownIcon size={12} strokeWidth={1.75} aria-hidden="true" />
      ) : (
        <ChevronRightIcon
          size={12}
          strokeWidth={1.75}
          className="rtl:-scale-x-100"
          aria-hidden="true"
        />
      )}
    </button>
  );
}

export interface SessionTreeCountBadgeProps {
  tree: SessionTreeRenderOptions | undefined;
  className: string;
  dotClassName: string;
}

export function SessionTreeCountBadge({
  tree,
  className,
  dotClassName,
}: SessionTreeCountBadgeProps) {
  if (!tree || tree.childCount <= 0) return null;
  const collapsedStatus = !tree.expanded ? tree.childStatus : null;
  return (
    <span
      className={className}
      data-web-shell-session-tree-count=""
      data-child-status={collapsedStatus ?? undefined}
      aria-hidden="true"
    >
      {collapsedStatus ? <span className={dotClassName} /> : null}
      <span>{tree.childCount}</span>
    </span>
  );
}

export interface ResolvedParentSession {
  sessionId: string;
  workspaceCwd?: string;
  label: string;
  artifactCount?: number;
}

/**
 * Resolves a child session's parent display name and owning workspace from
 * already-loaded session lists or the shared catalog cache without issuing a
 * network request.
 */
export function resolveParentSessionInfo(options: {
  parentSessionId: string | undefined;
  workspaceCwd: string | undefined;
  client: DaemonClient | undefined;
  t: Translate;
  knownSessions?: readonly DaemonSessionSummary[];
}): ResolvedParentSession | undefined {
  const { parentSessionId, workspaceCwd, client, t, knownSessions } = options;
  if (!parentSessionId) return undefined;
  const fallbackLabel = t('sidebar.parentSession');
  const fromSameWorkspace = knownSessions?.find(
    (candidate) =>
      candidate.sessionId === parentSessionId &&
      (!workspaceCwd ||
        !candidate.workspaceCwd ||
        candidate.workspaceCwd === workspaceCwd),
  );
  const fromCache =
    fromSameWorkspace ??
    (client
      ? peekSessionCatalogSummary(client, parentSessionId, workspaceCwd)
      : undefined) ??
    knownSessions?.find((candidate) => candidate.sessionId === parentSessionId);
  const label = fromCache?.displayName?.trim() || fallbackLabel;
  return {
    sessionId: parentSessionId,
    workspaceCwd: fromCache?.workspaceCwd || workspaceCwd,
    label,
    artifactCount: fromCache?.artifactCount,
  };
}

export function buildParentSessionDetails(options: {
  session: DaemonSessionSummary;
  workspaceCwd: string | undefined;
  client: DaemonClient | undefined;
  t: Translate;
  knownSessions?: readonly DaemonSessionSummary[];
  readOnly: boolean;
  canOpenWorkspace: (workspaceCwd: string) => boolean;
  onOpenSession: (
    sessionId: string,
    workspaceCwd: string | undefined,
    artifactCount?: number,
  ) => void;
}): { label: string; onOpen?: () => void } | undefined {
  const parentInfo = resolveParentSessionInfo({
    parentSessionId: options.session.parentSessionId,
    workspaceCwd: options.workspaceCwd,
    client: options.client,
    t: options.t,
    knownSessions: options.knownSessions,
  });
  if (!parentInfo) return undefined;
  const openable =
    !options.readOnly &&
    Boolean(parentInfo.workspaceCwd) &&
    options.canOpenWorkspace(parentInfo.workspaceCwd!);
  return {
    label: parentInfo.label,
    onOpen: openable
      ? () =>
          options.onOpenSession(
            parentInfo.sessionId,
            parentInfo.workspaceCwd,
            parentInfo.artifactCount,
          )
      : undefined,
  };
}

export function resolveHeaderParentSession(options: {
  enabled: boolean;
  sessionId: string | undefined;
  sessionContextKind: string | undefined;
  currentSessionSummary: DaemonSessionSummary | undefined;
  workspaceCwd: string | undefined;
  client: DaemonClient | undefined;
  lockedWorkspaceCwd: string | undefined;
  ordinaryWorkspaces: ReadonlyArray<{ cwd: string; trusted: boolean }>;
  t: Translate;
  onOpen: (
    sessionId: string,
    workspaceCwd: string | undefined,
    artifactCount?: number,
  ) => void;
}): { label: string; onOpen: () => void } | undefined {
  if (
    !options.enabled ||
    !options.sessionId ||
    options.sessionContextKind === 'standalone' ||
    options.sessionContextKind === 'live'
  ) {
    return undefined;
  }
  // Guard against stale summary from the previous session before layout reset.
  const matchingSummary =
    options.currentSessionSummary?.sessionId === options.sessionId
      ? options.currentSessionSummary
      : undefined;
  const cachedCurrent = options.client
    ? peekSessionCatalogSummary(
        options.client,
        options.sessionId,
        options.workspaceCwd,
      )
    : undefined;
  const parentSessionId =
    matchingSummary?.parentSessionId ?? cachedCurrent?.parentSessionId;
  const parentInfo = resolveParentSessionInfo({
    parentSessionId,
    workspaceCwd: matchingSummary?.workspaceCwd ?? options.workspaceCwd,
    client: options.client,
    t: options.t,
  });
  if (!parentInfo) return undefined;
  if (
    options.lockedWorkspaceCwd &&
    parentInfo.workspaceCwd &&
    parentInfo.workspaceCwd !== options.lockedWorkspaceCwd
  ) {
    return undefined;
  }
  const targetWorkspace = parentInfo.workspaceCwd
    ? options.ordinaryWorkspaces.find(
        (entry) => entry.cwd === parentInfo.workspaceCwd,
      )
    : undefined;
  // A known workspace must be trusted; an unadvertised cwd is only navigable
  // when it is the workspace this session already runs in.
  if (
    targetWorkspace
      ? !targetWorkspace.trusted
      : parentInfo.workspaceCwd !== options.workspaceCwd
  ) {
    return undefined;
  }
  return {
    label: parentInfo.label,
    onOpen: () =>
      options.onOpen(
        parentInfo.sessionId,
        parentInfo.workspaceCwd,
        parentInfo.artifactCount,
      ),
  };
}

/**
 * Parent navigation must agree across the chat header and the details
 * surfaces: only a known, trusted workspace is navigable, and a locked sidebar
 * may not link out to another workspace. An `unknown` scope means the cwd is
 * absent from the advertised catalog, so it is only navigable when it is the
 * workspace the session already runs in (the catalog-less primary case).
 */
export function canOpenParentWorkspace(options: {
  kind: string;
  targetCwd: string | undefined;
  lockedWorkspaceCwd: string | undefined;
  currentWorkspaceCwd: string | undefined;
}): boolean {
  const { kind, targetCwd, lockedWorkspaceCwd, currentWorkspaceCwd } = options;
  if (!targetCwd) return false;
  if (lockedWorkspaceCwd && targetCwd !== lockedWorkspaceCwd) return false;
  if (kind === 'unknown') return targetCwd === currentWorkspaceCwd;
  return kind === 'primary' || kind === 'locked' || kind === 'restricted';
}

export function useParentSessionDetails(options: {
  client: DaemonClient | undefined;
  knownSessions: readonly DaemonSessionSummary[];
  resolveWorkspaceScope: (session: DaemonSessionSummary) => { kind: string };
  lockedWorkspaceCwd: string | undefined;
  onOpenSession: (
    sessionId: string,
    workspaceCwd: string | undefined,
    artifactCount?: number,
  ) => void;
}) {
  const { t } = useI18n();
  const {
    client,
    knownSessions,
    resolveWorkspaceScope,
    lockedWorkspaceCwd,
    onOpenSession,
  } = options;
  return useCallback(
    (s: DaemonSessionSummary, cwd: string | undefined, readOnly: boolean) =>
      buildParentSessionDetails({
        session: s,
        workspaceCwd: cwd,
        client,
        t,
        knownSessions,
        readOnly,
        canOpenWorkspace: (targetCwd) =>
          canOpenParentWorkspace({
            kind: resolveWorkspaceScope({ ...s, workspaceCwd: targetCwd }).kind,
            targetCwd,
            lockedWorkspaceCwd,
            currentWorkspaceCwd: cwd,
          }),
        onOpenSession,
      }),
    [
      client,
      knownSessions,
      lockedWorkspaceCwd,
      onOpenSession,
      resolveWorkspaceScope,
      t,
    ],
  );
}

/**
 * Sidebar session-tree wiring: the expansion controller plus the per-workspace
 * active session id, so every list surface scopes auto-expansion to the
 * workspace that actually owns the open session.
 */
export function useSidebarSessionTree(options: {
  storageId: string;
  sessions: readonly DaemonSessionSummary[];
  connection: { sessionId?: string; workspaceCwd?: string };
  primaryWorkspaceCwd: string | undefined;
  isSessionUnread: (session: DaemonSessionSummary) => boolean;
}) {
  const {
    storageId,
    sessions,
    connection,
    primaryWorkspaceCwd,
    isSessionUnread,
  } = options;
  const tree = useSessionTree(storageId, sessions, false, {
    activeSessionId: resolveWorkspaceActiveSessionId(
      connection,
      primaryWorkspaceCwd,
      true,
    ),
    isSessionUnread,
  });
  const activeSessionIdFor = useCallback(
    (cwd: string | undefined) =>
      resolveWorkspaceActiveSessionId(connection, cwd),
    [connection],
  );
  return { tree, activeSessionIdFor };
}

/** Chat-header parent breadcrumb, resolved from already-cached catalog pages. */
export function useHeaderParentSession(options: {
  enabled: boolean;
  connection: {
    sessionId?: string;
    workspaceCwd?: string;
    sessionContext?: { kind?: string } | null;
  };
  currentSessionSummary: DaemonSessionSummary | undefined;
  client: DaemonClient | undefined;
  lockedWorkspaceCwd: string | undefined;
  ordinaryWorkspaces: ReadonlyArray<{ cwd: string; trusted: boolean }>;
  onOpen: (
    sessionId: string,
    workspaceCwd: string | undefined,
    artifactCount?: number,
  ) => void;
}) {
  const { t } = useI18n();
  const {
    enabled,
    connection,
    currentSessionSummary,
    client,
    lockedWorkspaceCwd,
    ordinaryWorkspaces,
    onOpen,
  } = options;
  // Callers pass an inline closure. Keeping it out of the memo deps avoids
  // re-walking every cached catalog page on each parent render (streaming
  // re-renders the app many times per second).
  const onOpenRef = useRef(onOpen);
  onOpenRef.current = onOpen;
  return useMemo(
    () =>
      resolveHeaderParentSession({
        enabled,
        sessionId: connection.sessionId,
        sessionContextKind: connection.sessionContext?.kind,
        currentSessionSummary,
        workspaceCwd: connection.workspaceCwd,
        client,
        lockedWorkspaceCwd,
        ordinaryWorkspaces,
        t,
        onOpen: (sessionId, workspaceCwd, artifactCount) =>
          onOpenRef.current(sessionId, workspaceCwd, artifactCount),
      }),
    [
      client,
      connection.sessionContext?.kind,
      connection.sessionId,
      connection.workspaceCwd,
      currentSessionSummary,
      enabled,
      lockedWorkspaceCwd,
      ordinaryWorkspaces,
      t,
    ],
  );
}

export function resolveWorkspaceActiveSessionId(
  connection: { sessionId?: string; workspaceCwd?: string },
  cwd: string | undefined,
  allowUnscoped = false,
): string | undefined {
  return (cwd && cwd === connection.workspaceCwd) ||
    (allowUnscoped && !connection.workspaceCwd)
    ? connection.sessionId
    : undefined;
}

export function buildSessionTreeSection<Extra = undefined>(
  sessionTree: SessionTreeControllers,
  sessions: readonly DaemonSessionSummary[],
  renderRow: (
    row: SessionTreeRow,
    tree: SessionTreeRenderOptions,
    extra?: Extra,
  ) => ReactNode,
) {
  const rows = sessionTree.buildRows(sessions);
  const rootCount = countSessionTreeRoots(rows);
  const renderNodes = (
    limit?: number,
    getExtra?: (row: SessionTreeRow) => Extra,
  ) =>
    (limit === undefined ? rows : sliceSessionTreeRows(rows, limit)).map(
      (row) => (
        <Fragment key={row.session.sessionId}>
          {renderRow(row, sessionTree.renderOptions(row), getExtra?.(row))}
        </Fragment>
      ),
    );
  return { rows, rootCount, renderNodes };
}
