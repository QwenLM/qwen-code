/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonSessionPrInfo,
  DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import type { useI18n } from '../../i18n';
import { writeClipboardText } from '../../utils/clipboard';
import { buildManagedSessionLink } from './managed-session-storage';
import { formatDateTime } from '../../utils/formatDateTime';
import { inferStandaloneBasePath } from '../../utils/sessionPath';
import { requestToast } from '../ToastHost';
import { managedSessionStateLabel } from './ManagedSessionLifecycleStatus';
import type { ManagedAgentSessionSummary } from './managed-agent-provider';
import {
  isManagedSessionRunning,
  managedSessionDisplayLifecycleState,
} from './managed-agent-provider';

export type ManagedTranslator = ReturnType<typeof useI18n>['t'];

export interface ManagedSessionDetailsModel {
  session: DaemonSessionSummary;
  label: string;
  time: string;
  completedUnread: boolean;
  statusLabel?: string;
  childSessionCount?: number;
  onRefreshPr?: (
    pr: DaemonSessionPrInfo,
  ) => Promise<DaemonSessionPrInfo | void>;
}

export interface BuildManagedSessionDetailsParams {
  session: ManagedAgentSessionSummary;
  label: string;
  folder?: string;
  completedUnread?: boolean;
  statusLabel?: string;
  onRefreshPrs?: () => Promise<void> | void;
}

const ALLOWED_MANAGED_PROVIDERS = new Set(['java']);

export function formatManagedSessionStatusLabel(
  session: ManagedAgentSessionSummary,
  t: ManagedTranslator,
): string {
  return managedSessionStateLabel(session, undefined, t);
}

export function formatManagedSessionFolder(
  session: ManagedAgentSessionSummary,
  workspaceLabel: string | undefined,
  t: ManagedTranslator,
): string {
  return session.workspace
    ? `${workspaceLabel || session.workspace.workspaceId}${session.workspace.cwdRelative === '.' ? '' : ` / ${session.workspace.cwdRelative}`}`
    : t('sidebar.noWorkspace');
}

function toIsoTimestamp(value?: number): string | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return undefined;
  }
  return new Date(value).toISOString();
}

export function buildManagedSessionDetailsModel({
  session,
  label,
  folder,
  completedUnread = false,
  statusLabel,
  onRefreshPrs,
}: BuildManagedSessionDetailsParams): ManagedSessionDetailsModel {
  const lifecycleDisplay = managedSessionDisplayLifecycleState(session);
  const activeLifecycle = lifecycleDisplay === undefined;
  const running = activeLifecycle && isManagedSessionRunning(session.phase);
  const archived = lifecycleDisplay === 'archived';
  const createdAt = toIsoTimestamp(session.createdAt);
  const updatedAt = toIsoTimestamp(session.updatedAt || session.createdAt);
  const lastTurnIso = toIsoTimestamp(session.lastTurnStartedAt);
  const retryStatus = running ? session.retryStatus : undefined;
  const hasTurnError = activeLifecycle && session.phase === 'failed';
  const hasRunningBackgroundTasks =
    activeLifecycle && session.hasRunningBackgroundTasks === true
      ? true
      : undefined;
  const effectiveCompletedUnread =
    activeLifecycle && Boolean(completedUnread) && !running;
  // Local counts admitted-but-unfinished prompts, so the running turn is part
  // of the number, not only the queued tail.
  const pendingPromptCount =
    (session.queuedMessageCount ?? 0) + (running ? 1 : 0);

  const summary: DaemonSessionSummary = {
    sessionId: session.sessionId,
    workspaceCwd: folder ?? '',
    hasActivePrompt: running,
    ...(createdAt ? { createdAt } : {}),
    ...(updatedAt ? { updatedAt } : {}),
    ...(lastTurnIso
      ? { recencyAt: lastTurnIso, lastUserPromptAt: lastTurnIso }
      : {}),
    ...(archived ? { isArchived: true, archivedAt: updatedAt } : {}),
    ...(session.prs && session.prs.length > 0 ? { prs: session.prs } : {}),
    ...(activeLifecycle && session.pendingApproval
      ? { isWaitingForPermission: true }
      : {}),
    ...(activeLifecycle && session.pendingQuestion
      ? { isWaitingForUserQuestion: true }
      : {}),
    ...(hasTurnError ? { hasTurnError: true } : {}),
    ...(retryStatus ? { retryStatus } : {}),
    ...(activeLifecycle && pendingPromptCount > 0
      ? { pendingPromptCount }
      : {}),
    ...(hasRunningBackgroundTasks ? { hasRunningBackgroundTasks: true } : {}),
  };

  // Delegate status text to SessionDetailsContent when active-lifecycle
  // approval, user-input, retry, or background-only states apply; preserve
  // Managed lifecycle/phase labels otherwise (so non-active rows keep
  // Archived/Closed/Closing/Deleting and idle rows never fall back to "0 clients").
  const deferToSharedStatus =
    activeLifecycle &&
    (Boolean(session.pendingApproval) ||
      Boolean(session.pendingQuestion) ||
      Boolean(retryStatus) ||
      (!running && hasRunningBackgroundTasks === true));

  const onRefreshPr =
    onRefreshPrs && session.prs && session.prs.length > 0
      ? async (_pr: DaemonSessionPrInfo) => {
          await onRefreshPrs();
        }
      : undefined;

  return {
    session: summary,
    label,
    time: updatedAt ? formatDateTime(updatedAt) : '',
    completedUnread: effectiveCompletedUnread,
    ...(deferToSharedStatus ? {} : { statusLabel }),
    ...(session.childSessionCount && session.childSessionCount > 0
      ? { childSessionCount: session.childSessionCount }
      : {}),
    ...(onRefreshPr ? { onRefreshPr } : {}),
  };
}

export function buildManagedSessionDeepLink(
  sessionId: string,
  href: string | undefined = typeof window !== 'undefined'
    ? window.location.href
    : undefined,
): string | undefined {
  const trimmed = sessionId.trim();
  if (!trimmed || !href) return undefined;
  try {
    const page = new URL(href);
    if (
      (page.protocol !== 'http:' && page.protocol !== 'https:') ||
      page.origin === 'null' ||
      page.searchParams.has('daemon')
    ) {
      return undefined;
    }
    const basePath = inferStandaloneBasePath(page.pathname);
    // Reuse the shared builder for base-path handling, id validation and
    // encoding; this helper only adds the Managed-specific rules.
    const link = buildManagedSessionLink(page, trimmed, basePath);
    if (!link) return undefined;
    const url = new URL(link);
    const managedProvider = page.searchParams.get('managedProvider');
    if (managedProvider && ALLOWED_MANAGED_PROVIDERS.has(managedProvider)) {
      url.searchParams.set('managedProvider', managedProvider);
    }
    // Deterministic order regardless of which builder set which parameter.
    url.searchParams.sort();
    return url.toString();
  } catch {
    return undefined;
  }
}

export async function copyManagedSessionLink(
  sessionId: string,
  t: ManagedTranslator,
  scope?: Element | null,
): Promise<boolean> {
  const link = buildManagedSessionDeepLink(sessionId);
  const target = scope && scope.isConnected ? scope : undefined;
  if (!link) {
    requestToast('error', t('sidebar.sessionLinkCopyFailed'), target);
    return false;
  }
  try {
    await writeClipboardText(link);
    requestToast('success', t('sidebar.sessionLinkCopied'), target);
    return true;
  } catch {
    requestToast('error', t('sidebar.sessionLinkCopyFailed'), target);
    return false;
  }
}
