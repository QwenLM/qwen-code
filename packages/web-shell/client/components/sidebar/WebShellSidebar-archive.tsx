/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useState } from 'react';
import type {
  DaemonArchiveSessionsResult,
  DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import { DialogShell } from '../dialogs/DialogShell';
import type { SessionPrWorkspaceScope } from './session-pr-refresh';
import styles from './WebShellSidebar.module.css';

type ArchiveMessageKey =
  | 'common.cancel'
  | 'sidebar.archive'
  | 'sidebar.archiveBusy'
  | 'sidebar.archiveConfirmDescription'
  | 'sidebar.archiveFailed';

type ArchiveTranslator = (
  key: ArchiveMessageKey,
  values?: Record<string, string | number>,
) => string;

interface ScopedArchiveClient {
  workspaceByCwd: (cwd: string) => {
    archiveSessionsData: (
      sessionIds: string[],
      options?: { requireIdle?: boolean },
    ) => Promise<DaemonArchiveSessionsResult>;
  };
}

/**
 * An archive sent with `requireIdle` is refused by the daemon when the
 * session started or resumed work after the client's last poll. That refusal
 * is the guarantee working as intended, so it gets a real message instead of
 * the raw daemon string.
 *
 * The refusal surfaces as the `error` string of a `DaemonArchiveSessionsResult`
 * entry, which for workspace and bulk paths is `SessionBusyError`'s message
 * (`... has active or unconfirmed work`, or `... is busy (prompt running)`).
 * We match the daemon's actual busy prose rather than the `session_busy` error
 * code used on the message-deletion contract.
 */
export function sessionBusyMessage(
  error: unknown,
  t: (key: 'sidebar.archiveBusy') => string,
): Error {
  const message = error instanceof Error ? error.message : String(error);
  const busy =
    message.includes('has active or unconfirmed work') ||
    message.includes('is busy');
  return busy ? new Error(t('sidebar.archiveBusy')) : new Error(message);
}

export async function runWorkspaceSessionArchive(params: {
  session: DaemonSessionSummary;
  scope: SessionPrWorkspaceScope;
  attachedSessionId: string | undefined;
  hasArchiveIdleGuard: boolean;
  client: ScopedArchiveClient;
  archiveSession: (
    sessionId: string,
    options?: { requireIdle?: boolean },
  ) => Promise<boolean>;
  primaryWorkspaceCwd: string | undefined;
  bumpWorkspaceReload: () => void;
  refreshWorkspace: (cwd: string) => void;
  setSessionBusy: (
    sessionId: string,
    busy: boolean,
    workspaceCwd?: string,
  ) => void;
  onSessionsDeleted?: (
    sessionIds: string[],
    meta?: { attachedSessionId?: string },
  ) => void;
  onError: (error: unknown, fallback: string) => void;
  t: ArchiveTranslator;
}): Promise<void> {
  const {
    session,
    scope,
    attachedSessionId,
    hasArchiveIdleGuard,
    client,
    archiveSession,
    primaryWorkspaceCwd,
    bumpWorkspaceReload,
    refreshWorkspace,
    setSessionBusy,
    onSessionsDeleted,
    onError,
    t,
  } = params;
  const sessionId = session.sessionId;
  // Pre-flight `session_archive_idle_guard` before sending `requireIdle`
  // (as required by the protocol).
  const archiveOptions = hasArchiveIdleGuard
    ? { requireIdle: true }
    : undefined;
  try {
    if (scope.kind === 'locked' || scope.kind === 'restricted') {
      const result = await client
        .workspaceByCwd(scope.cwd)
        .archiveSessionsData([sessionId], archiveOptions);
      // A `notFound` result means the session was already gone, not that it
      // was archived under this request. Land the attached tab first whenever
      // the daemon actually archived (or already archived) the session, even
      // if a post-archive step also reported an error.
      const didArchive =
        result.archived.includes(sessionId) ||
        result.alreadyArchived.includes(sessionId);
      if (didArchive && attachedSessionId !== undefined) {
        onSessionsDeleted?.([sessionId], { attachedSessionId });
      }
      const itemError = result.errors.find(
        (entry) => entry.sessionId === sessionId,
      );
      if (itemError) {
        onError(
          sessionBusyMessage(itemError.error, t),
          t('sidebar.archiveFailed'),
        );
      }
    } else if (scope.kind === 'primary') {
      // `archiveSession` resolves `true` only when the session was actually
      // archived or already archived; it throws on a per-session error.
      const didArchive = await archiveSession(sessionId, archiveOptions);
      if (didArchive && attachedSessionId !== undefined) {
        onSessionsDeleted?.([sessionId], { attachedSessionId });
      } else if (!didArchive && attachedSessionId !== undefined) {
        const message = t('sidebar.archiveFailed');
        onError(new Error(message), message);
      }
    }
  } catch (err) {
    onError(sessionBusyMessage(err, t), t('sidebar.archiveFailed'));
  } finally {
    bumpWorkspaceReload();
    const workspaceCwd = session.workspaceCwd ?? primaryWorkspaceCwd;
    if (scope.kind !== 'primary' && workspaceCwd) {
      refreshWorkspace(workspaceCwd);
    }
    setSessionBusy(sessionId, false, session.workspaceCwd);
  }
}

export function useCurrentSessionArchive(params: {
  canArchiveSession: (session: DaemonSessionSummary) => boolean;
  isCurrentSession: (session: DaemonSessionSummary) => boolean;
  getIdentityForSession: (session: DaemonSessionSummary) => string;
  isBusy: (identity: string) => boolean;
  resolveSessionWorkspaceScope: (
    session: DaemonSessionSummary,
  ) => SessionPrWorkspaceScope;
  hasArchiveIdleGuard: boolean;
  client: ScopedArchiveClient;
  archiveSession: (
    sessionId: string,
    options?: { requireIdle?: boolean },
  ) => Promise<boolean>;
  primaryWorkspaceCwd: string | undefined;
  bumpWorkspaceReload: () => void;
  refreshWorkspace: (cwd: string) => void;
  setSessionBusy: (
    sessionId: string,
    busy: boolean,
    workspaceCwd?: string,
  ) => void;
  onSessionsDeleted?: (
    sessionIds: string[],
    meta?: { attachedSessionId?: string },
  ) => void;
  onError: (error: unknown, fallback: string) => void;
  t: ArchiveTranslator;
}) {
  const {
    canArchiveSession,
    isCurrentSession,
    getIdentityForSession,
    isBusy,
    resolveSessionWorkspaceScope,
    hasArchiveIdleGuard,
    client,
    archiveSession,
    primaryWorkspaceCwd,
    bumpWorkspaceReload,
    refreshWorkspace,
    setSessionBusy,
    onSessionsDeleted,
    onError,
    t,
  } = params;
  const [candidate, setCandidate] = useState<DaemonSessionSummary | null>(null);

  const runArchive = useCallback(
    (session: DaemonSessionSummary) => {
      if (!canArchiveSession(session)) return;
      if (isBusy(getIdentityForSession(session))) return;
      // Capture attachment before requesting because the daemon's terminal
      // `session_closed` frame clears `connection.sessionId` before the archive
      // resolves (#12619, #15480).
      const attachedSessionId = isCurrentSession(session)
        ? session.sessionId
        : undefined;
      const scope = resolveSessionWorkspaceScope(session);
      setSessionBusy(session.sessionId, true, session.workspaceCwd);
      void runWorkspaceSessionArchive({
        session,
        scope,
        attachedSessionId,
        hasArchiveIdleGuard,
        client,
        archiveSession,
        primaryWorkspaceCwd,
        bumpWorkspaceReload,
        refreshWorkspace,
        setSessionBusy,
        onSessionsDeleted,
        onError,
        t,
      });
    },
    [
      archiveSession,
      bumpWorkspaceReload,
      canArchiveSession,
      client,
      getIdentityForSession,
      hasArchiveIdleGuard,
      isBusy,
      isCurrentSession,
      onError,
      onSessionsDeleted,
      primaryWorkspaceCwd,
      refreshWorkspace,
      resolveSessionWorkspaceScope,
      setSessionBusy,
      t,
    ],
  );

  const handleArchive = useCallback(
    (session: DaemonSessionSummary) => {
      if (!canArchiveSession(session)) return;
      if (isCurrentSession(session)) {
        setCandidate(session);
        return;
      }
      runArchive(session);
    },
    [canArchiveSession, isCurrentSession, runArchive],
  );

  const confirm = useCallback(() => {
    if (!candidate) return;
    const session = candidate;
    setCandidate(null);
    runArchive(session);
  }, [candidate, runArchive]);

  const cancel = useCallback(() => setCandidate(null), []);

  return { candidate, handleArchive, confirm, cancel };
}

export function ArchiveSessionConfirmDialog({
  candidateLabel,
  t,
  onCancel,
  onConfirm,
}: {
  candidateLabel: string;
  t: ArchiveTranslator;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  return (
    <DialogShell title={t('sidebar.archive')} size="sm" onClose={onCancel}>
      <div className={styles.confirmContent}>
        <p className={styles.confirmDescription}>
          {t('sidebar.archiveConfirmDescription', { name: candidateLabel })}
        </p>
        <div className={styles.confirmActions}>
          <button
            className={styles.secondaryButton}
            type="button"
            onClick={onCancel}
          >
            {t('common.cancel')}
          </button>
          <button
            className={styles.secondaryButton}
            type="button"
            onClick={onConfirm}
          >
            {t('sidebar.archive')}
          </button>
        </div>
      </div>
    </DialogShell>
  );
}
