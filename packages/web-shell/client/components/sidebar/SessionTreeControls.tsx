/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { Fragment, useCallback, type ReactNode } from 'react';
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
import type { SessionTreeControllers } from './useSessionTree';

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
  if (targetWorkspace && !targetWorkspace.trusted) return undefined;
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

export function useParentSessionDetails(options: {
  client: DaemonClient | undefined;
  knownSessions: readonly DaemonSessionSummary[];
  resolveWorkspaceScope: (session: DaemonSessionSummary) => { kind: string };
  onOpenSession: (
    sessionId: string,
    workspaceCwd: string | undefined,
    artifactCount?: number,
  ) => void;
}) {
  const { t } = useI18n();
  const { client, knownSessions, resolveWorkspaceScope, onOpenSession } =
    options;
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
          resolveWorkspaceScope({ ...s, workspaceCwd: targetCwd }).kind !==
          'untrusted',
        onOpenSession,
      }),
    [client, knownSessions, onOpenSession, resolveWorkspaceScope, t],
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
