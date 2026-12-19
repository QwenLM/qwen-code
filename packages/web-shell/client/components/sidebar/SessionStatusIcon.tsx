/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import {
  AlertCircleIcon,
  CircleHelpIcon,
  LoaderCircleIcon,
  RotateCwIcon,
  ShieldAlertIcon,
  TerminalIcon,
} from 'lucide-react';
import type { useI18n } from '../../i18n';
import { hasLiveWork } from '../../session-catalog/session-live-work';
import {
  formatRetryShortLabel,
  formatRetryStatusLabel,
} from './retry-status-label';
import styles from './WebShellSidebar.module.css';

type Translate = ReturnType<typeof useI18n>['t'];

export type SidebarSessionStatusKind =
  | 'approval'
  | 'question'
  | 'retrying'
  | 'error'
  | 'running'
  | 'background'
  | 'unread';

export type SessionStatusFilter = 'all' | SidebarSessionStatusKind;

export type SessionStatusFilterCounts = Partial<
  Record<SidebarSessionStatusKind, number>
>;

export const SIDEBAR_STATUS_FILTER_ORDER: readonly SidebarSessionStatusKind[] =
  [
    'approval',
    'question',
    'error',
    'retrying',
    'running',
    'background',
    'unread',
  ];

export function countSidebarSessionStatuses<
  T extends SidebarSessionStatusSource,
>(
  sessions: readonly T[],
  isUnread: (session: T) => boolean,
): SessionStatusFilterCounts {
  const counts: SessionStatusFilterCounts = {};
  for (const session of sessions) {
    const kind = resolveSidebarSessionStatus(session, isUnread(session));
    if (kind) counts[kind] = (counts[kind] ?? 0) + 1;
  }
  return counts;
}

export function matchesSidebarSessionStatusFilter(
  session: SidebarSessionStatusSource,
  completedUnread: boolean,
  filter: SessionStatusFilter,
): boolean {
  if (filter === 'all') return true;
  return resolveSidebarSessionStatus(session, completedUnread) === filter;
}

export function formatSidebarStatusFilterLabel(
  value: SessionStatusFilter,
  t: Translate,
): string {
  switch (value) {
    case 'all':
      return t('sidebar.filterAll');
    case 'approval':
      return t('sidebar.waitingForApproval');
    case 'question':
      return t('sidebar.userInputNeeded');
    case 'error':
      return t('sessionsOverview.status.error');
    case 'retrying':
      return t('sessionsOverview.status.retrying');
    case 'running':
      return t('sidebar.running');
    case 'background':
      return t('sessionsOverview.progress.background');
    case 'unread':
      return t('sidebar.completedUnread');
  }
}

export interface SidebarRowStatusPresentation {
  sessionWorkActive: boolean;
  running: boolean;
  backgroundRunning: boolean;
  needsUserInput: boolean;
  attention: { short: string; full: string } | null;
  busyLabel: string;
  needsContinuation: boolean;
  retryingBadge: { short: string; full: string } | null;
  statusIconKind: SidebarSessionStatusKind | null;
  showUnread: boolean;
  secondaryStatusBadge: {
    kind: 'error' | 'background';
    short: string;
    full: string;
  } | null;
  dotLabel: string | undefined;
}

export function deriveSidebarRowStatus(
  session: DaemonSessionSummary,
  completedUnread: boolean,
  liveStarting: boolean,
  t: Translate,
): SidebarRowStatusPresentation {
  const sessionWorkActive =
    !session.hasActivePrompt && session.activeWorkState === 'active';
  const running = hasLiveWork(session);
  const backgroundRunning =
    !session.hasActivePrompt && Boolean(session.hasRunningBackgroundTasks);
  const concurrentBackground =
    Boolean(session.hasActivePrompt) &&
    Boolean(session.hasRunningBackgroundTasks);
  const needsUserInput =
    !session.isWaitingForPermission &&
    Boolean(session.isWaitingForUserQuestion);
  const attention = session.isWaitingForPermission
    ? {
        full: t('sidebar.waitingForApproval'),
        short: t('sidebar.waitingForApprovalShort'),
      }
    : needsUserInput
      ? {
          full: t('sidebar.userInputNeeded'),
          short: t('sidebar.userInputNeededShort'),
        }
      : null;
  const retryLabel = session.retryStatus
    ? formatRetryStatusLabel(session.retryStatus, t)
    : undefined;
  const retrying =
    Boolean(session.retryStatus) &&
    Boolean(session.hasActivePrompt) &&
    !completedUnread &&
    !attention;
  const busyLabel =
    retrying && retryLabel
      ? retryLabel
      : backgroundRunning
        ? t('background.running')
        : concurrentBackground
          ? `${t('sidebar.running')} · ${t('background.running')}`
          : sessionWorkActive
            ? t('sidebar.activeWork')
            : t('sidebar.running');
  const needsContinuation =
    session.needsContinuation === true &&
    !running &&
    !backgroundRunning &&
    !session.backgroundTurn &&
    !attention;
  const retryingBadge =
    retrying && session.retryStatus && retryLabel
      ? {
          short: formatRetryShortLabel(session.retryStatus, t),
          full: retryLabel,
        }
      : null;
  const statusIconKind = liveStarting
    ? null
    : resolveSidebarSessionStatus(session, completedUnread);
  const showUnread = statusIconKind === 'unread';
  const showError = statusIconKind === 'error';
  const secondaryStatusBadge = showError
    ? {
        kind: 'error' as const,
        short: t('sessionsOverview.status.error'),
        full: t('sessionsOverview.status.error'),
      }
    : backgroundRunning || concurrentBackground
      ? {
          kind: 'background' as const,
          short: t('sessionsOverview.progress.background'),
          full: t('background.running'),
        }
      : null;
  const dotLabel = showUnread
    ? t('sidebar.completedUnread')
    : showError
      ? t('sessionsOverview.status.error')
      : running
        ? busyLabel
        : undefined;
  return {
    sessionWorkActive,
    running,
    backgroundRunning,
    needsUserInput,
    attention,
    busyLabel,
    needsContinuation,
    retryingBadge,
    statusIconKind,
    showUnread,
    secondaryStatusBadge,
    dotLabel,
  };
}

export type SidebarSessionStatusSource = Pick<
  DaemonSessionSummary,
  | 'isWaitingForPermission'
  | 'isWaitingForUserQuestion'
  | 'hasActivePrompt'
  | 'hasRunningBackgroundTasks'
  | 'activeWorkState'
  | 'retryStatus'
  | 'hasTurnError'
>;

export function resolveSidebarSessionStatus(
  session: SidebarSessionStatusSource,
  completedUnread: boolean,
): SidebarSessionStatusKind | null {
  if (session.isWaitingForPermission) return 'approval';
  if (session.isWaitingForUserQuestion) return 'question';
  if (!session.hasActivePrompt && session.hasRunningBackgroundTasks) {
    return 'background';
  }
  if (!completedUnread && session.hasActivePrompt && session.retryStatus) {
    return 'retrying';
  }
  if (!completedUnread && session.hasActivePrompt) {
    return 'running';
  }
  if (
    !session.hasActivePrompt &&
    session.activeWorkState !== 'active' &&
    session.hasTurnError
  ) {
    return 'error';
  }
  if (completedUnread) return 'unread';
  if (session.activeWorkState === 'active') return 'running';
  return null;
}

export interface SessionStatusIconProps {
  kind: SidebarSessionStatusKind;
  label?: string;
  title?: string;
  decorative?: boolean;
  /** Emit row-level data-web-shell-session-* hooks (omit in details popovers). */
  rowHooks?: boolean;
  hasActivePrompt?: boolean;
  sessionWorkActive?: boolean;
  backgroundRunning?: boolean;
}

function statusKindClass(kind: SidebarSessionStatusKind): string | undefined {
  switch (kind) {
    case 'approval':
      return styles.sessionApprovalDot;
    case 'question':
      return styles.sessionQuestionDot;
    case 'retrying':
      return styles.sessionStatusDotRetrying;
    case 'error':
      return styles.sessionErrorDot;
    case 'running':
      return styles.sessionStatusDotRunning;
    case 'background':
      return styles.sessionBackgroundRunning;
    case 'unread':
      return undefined;
  }
}

function renderStatusGlyph(kind: SidebarSessionStatusKind) {
  switch (kind) {
    case 'approval':
      return <ShieldAlertIcon aria-hidden="true" />;
    case 'question':
      return <CircleHelpIcon aria-hidden="true" />;
    case 'retrying':
      return <RotateCwIcon aria-hidden="true" />;
    case 'error':
      return <AlertCircleIcon aria-hidden="true" />;
    case 'running':
      return <LoaderCircleIcon aria-hidden="true" />;
    case 'background':
      return <TerminalIcon aria-hidden="true" />;
    case 'unread':
      return null;
  }
}

export function SessionStatusIcon({
  kind,
  label,
  title,
  decorative = false,
  rowHooks = false,
  hasActivePrompt,
  sessionWorkActive,
  backgroundRunning,
}: SessionStatusIconProps) {
  const isShape = kind !== 'unread';
  const isDecorative = decorative || !label;
  const classes = [
    styles.sessionStatusDot,
    isShape && styles.sessionStatusShape,
    statusKindClass(kind),
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <span
      className={classes}
      data-web-shell-session-status-icon={kind}
      data-web-shell-session-completed-unread={
        (rowHooks && kind === 'unread') || undefined
      }
      data-web-shell-session-background-running={
        (rowHooks && (kind === 'background' || backgroundRunning)) || undefined
      }
      data-web-shell-session-retrying={
        (rowHooks && kind === 'retrying') || undefined
      }
      data-web-shell-session-error={(rowHooks && kind === 'error') || undefined}
      data-status={
        rowHooks
          ? kind === 'retrying'
            ? 'retrying'
            : kind === 'error'
              ? 'error'
              : undefined
          : undefined
      }
      data-web-shell-session-running={
        (rowHooks &&
          kind !== 'unread' &&
          kind !== 'retrying' &&
          hasActivePrompt) ||
        undefined
      }
      data-web-shell-session-active-work={
        (rowHooks &&
          kind !== 'unread' &&
          sessionWorkActive &&
          !backgroundRunning) ||
        undefined
      }
      role={isDecorative ? undefined : 'img'}
      aria-label={isDecorative ? undefined : label}
      aria-hidden={isDecorative ? true : undefined}
      title={title ?? (isDecorative ? undefined : label)}
    >
      {renderStatusGlyph(kind)}
    </span>
  );
}
