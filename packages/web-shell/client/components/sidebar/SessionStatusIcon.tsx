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
import styles from './WebShellSidebar.module.css';

export type SidebarSessionStatusKind =
  | 'approval'
  | 'question'
  | 'retrying'
  | 'error'
  | 'running'
  | 'background'
  | 'unread';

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
