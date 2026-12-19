/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useMemo, useState } from 'react';
import { useI18n } from '../../../i18n';
import { Button } from '../../ui/button';
import { managedRequestId } from '../managed-session-storage';
import type { ManagedAgentProvider } from '../managed-agent-provider';
import type { ManagedUserMessageCommand } from '../use-managed-user-messages';
import { canOperateWorkspace, formatStatusTime } from './managed-status-format';
import {
  interpolateStatusMessage,
  useManagedStatusMessages,
} from './managed-status-messages';
import type {
  ManagedStatusIncidentItem,
  ManagedStatusProvider,
  ManagedStatusSessionFilter,
  ManagedStatusSessionItem,
} from './managed-status-types';
import { useManagedStatusDiagnostics } from './use-managed-status';
import styles from './ManagedStatus.module.css';

interface ManagedStatusDiagnosticsTabProps {
  provider: ManagedAgentProvider;
  statusProvider: ManagedStatusProvider;
  clientId: string;
  workspaceId?: string;
  active: boolean;
  onSelectSession?: (sessionId: string) => void;
  onIncidentsChange?: (items: readonly ManagedStatusIncidentItem[]) => void;
}

const FILTERS: readonly ManagedStatusSessionFilter[] = [
  'all',
  'approval',
  'recovery',
  'retry',
  'queued',
];

const PAUSE_QUEUE_COMMAND = {
  action: 'pause',
} as unknown as ManagedUserMessageCommand;

function canMutateSession(session: ManagedStatusSessionItem): boolean {
  if (!session.canMutate) return false;
  if (session.role === 'READER') {
    // READER can never mutate another actor's session; only explicit own sessions
    // explicitly authorized by the backend are eligible.
    return session.isOwnSession === true;
  }
  return canOperateWorkspace(session.role);
}

export function ManagedStatusDiagnosticsTab({
  provider,
  statusProvider,
  clientId,
  workspaceId,
  active,
  onSelectSession,
  onIncidentsChange,
}: ManagedStatusDiagnosticsTabProps) {
  const { language } = useI18n();
  const msg = useManagedStatusMessages();
  const [filter, setFilter] = useState<ManagedStatusSessionFilter>('all');
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [confirmSessionId, setConfirmSessionId] = useState<string | null>(null);
  const [confirmBatch, setConfirmBatch] = useState(false);
  const [busyIds, setBusyIds] = useState<ReadonlySet<string>>(() => new Set());
  const [actionError, setActionError] = useState<string | null>(null);

  const { sessions, incidents, loading, error, reload } =
    useManagedStatusDiagnostics({
      statusProvider,
      clientId,
      workspaceId,
      filter,
      active,
    });

  useEffect(() => {
    if (incidents?.items) {
      onIncidentsChange?.(incidents.items);
    }
  }, [incidents, onIncidentsChange]);

  const sessionItems = useMemo(() => sessions?.items ?? [], [sessions]);

  // Drop selections that disappeared from the live list or are no longer cancellable.
  useEffect(() => {
    const eligible = new Set(
      sessionItems
        .filter((s) => canMutateSession(s) && Boolean(s.activeTurnId))
        .map((s) => s.sessionId),
    );
    setSelectedIds((prev) => {
      let changed = false;
      const next = new Set<string>();
      for (const id of prev) {
        if (eligible.has(id)) next.add(id);
        else changed = true;
      }
      return changed ? next : prev;
    });
  }, [sessionItems]);

  const filterLabels: Record<ManagedStatusSessionFilter, string> = {
    all: msg.diagFilterAll,
    approval: msg.diagFilterApproval,
    recovery: msg.diagFilterRecovery,
    retry: msg.diagFilterRetry,
    queued: msg.diagFilterQueued,
  };

  const toggleSelected = (sessionId: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(sessionId)) next.delete(sessionId);
      else next.add(sessionId);
      return next;
    });
    setConfirmBatch(false);
  };

  const runCancelSingle = async (session: ManagedStatusSessionItem) => {
    if (!session.activeTurnId || !canMutateSession(session)) return;
    setBusyIds((prev) => new Set(prev).add(session.sessionId));
    setActionError(null);
    try {
      await provider.cancel(session.sessionId, session.activeTurnId, {
        clientId,
        idempotencyKey: managedRequestId(),
      });
      setConfirmSessionId(null);
      await reload();
    } catch (err: unknown) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyIds((prev) => {
        const next = new Set(prev);
        next.delete(session.sessionId);
        return next;
      });
    }
  };

  const runBatchCancel = async () => {
    const targets = sessionItems.filter(
      (s) =>
        selectedIds.has(s.sessionId) &&
        canMutateSession(s) &&
        Boolean(s.activeTurnId),
    );
    if (targets.length === 0) return;
    setActionError(null);
    setBusyIds((prev) => {
      const next = new Set(prev);
      for (const t of targets) next.add(t.sessionId);
      return next;
    });
    try {
      const results = await Promise.allSettled(
        targets.map((s) =>
          provider.cancel(s.sessionId, s.activeTurnId!, {
            clientId,
            idempotencyKey: managedRequestId(),
          }),
        ),
      );
      const firstRejected = results.find((r) => r.status === 'rejected');
      if (firstRejected && firstRejected.status === 'rejected') {
        const reason = firstRejected.reason;
        setActionError(
          reason instanceof Error ? reason.message : String(reason),
        );
      }
      setConfirmBatch(false);
      setSelectedIds(new Set());
      await reload();
    } finally {
      setBusyIds((prev) => {
        const next = new Set(prev);
        for (const t of targets) next.delete(t.sessionId);
        return next;
      });
    }
  };

  const runQueueCommand = async (
    session: ManagedStatusSessionItem,
    resume: boolean,
  ) => {
    if (!provider.userMessages || !canMutateSession(session)) return;
    setBusyIds((prev) => new Set(prev).add(session.sessionId));
    setActionError(null);
    try {
      await provider.userMessages.command(
        session.sessionId,
        resume ? { action: 'resume' } : PAUSE_QUEUE_COMMAND,
        { idempotencyKey: managedRequestId() },
      );
      await reload();
    } catch (err: unknown) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyIds((prev) => {
        const next = new Set(prev);
        next.delete(session.sessionId);
        return next;
      });
    }
  };

  return (
    <div className={styles.list}>
      <section className={styles.card} aria-label={msg.diagSessionsTitle}>
        <div className={styles.toolbar}>
          <h4 className={styles.cardTitle}>{msg.diagSessionsTitle}</h4>
          <div className={styles.toolbarEnd}>
            {selectedIds.size > 0 &&
              (confirmBatch ? (
                <div className={styles.confirmGroup} data-batch-cancel-confirm>
                  <span>
                    {interpolateStatusMessage(msg.diagConfirmBatchCancel, {
                      count: selectedIds.size,
                    })}
                  </span>
                  <Button
                    type="button"
                    variant="destructive"
                    size="sm"
                    onClick={() => void runBatchCancel()}
                  >
                    {msg.diagConfirmYes}
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => setConfirmBatch(false)}
                  >
                    {msg.diagConfirmNo}
                  </Button>
                </div>
              ) : (
                <Button
                  type="button"
                  variant="destructive"
                  size="sm"
                  onClick={() => setConfirmBatch(true)}
                >
                  {interpolateStatusMessage(msg.diagBatchCancel, {
                    count: selectedIds.size,
                  })}
                </Button>
              ))}
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={loading}
              onClick={() => void reload()}
            >
              {loading ? msg.refreshing : msg.refresh}
            </Button>
          </div>
        </div>

        <div
          className={styles.filterBar}
          role="group"
          aria-label={msg.diagSessionsTitle}
        >
          {FILTERS.map((f) => (
            <button
              key={f}
              type="button"
              className={`${styles.filterChip} ${f === filter ? styles.filterChipActive : ''}`}
              aria-pressed={f === filter}
              onClick={() => setFilter(f)}
            >
              {filterLabels[f]}
            </button>
          ))}
        </div>

        {actionError && (
          <div
            role="alert"
            className={`${styles.alertBox} ${styles.alertBoxError}`}
          >
            {actionError}
          </div>
        )}

        {!sessions && loading && (
          <div className={styles.stateText}>{msg.loading}</div>
        )}

        {!sessions && error && (
          <div className={styles.stateText}>
            <div>
              {msg.failedToLoad}: {error.message}
            </div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="mt-2"
              onClick={() => void reload()}
            >
              {msg.retry}
            </Button>
          </div>
        )}

        {sessions && sessionItems.length === 0 && (
          <div className={styles.stateText}>{msg.diagNoSessions}</div>
        )}

        {sessionItems.length > 0 && (
          <div className={styles.list}>
            {sessionItems.map((session) => {
              const mutable = canMutateSession(session);
              const cancellable =
                mutable && provider.canCancel && Boolean(session.activeTurnId);
              const canQueueControl =
                mutable &&
                Boolean(provider.userMessages) &&
                (session.queuePaused === true || session.queuedCount > 0);
              const isBusy = busyIds.has(session.sessionId);
              const isConfirming = confirmSessionId === session.sessionId;
              return (
                <div
                  key={session.sessionId}
                  className={styles.itemRow}
                  data-managed-status-session={session.sessionId}
                >
                  <div className={styles.itemHead}>
                    <div className={styles.actionsRow}>
                      {cancellable && (
                        <input
                          type="checkbox"
                          checked={selectedIds.has(session.sessionId)}
                          aria-label={interpolateStatusMessage(
                            msg.diagSelectSession,
                            { title: session.title },
                          )}
                          onChange={() => toggleSelected(session.sessionId)}
                        />
                      )}
                      <strong>{session.title || session.sessionId}</strong>
                      <span className={styles.pill}>
                        {session.workspaceName ?? session.workspaceId}
                      </span>
                      <span className={styles.pill}>{session.role}</span>
                      <span className={styles.pill}>{session.phase}</span>
                    </div>

                    <div className={styles.actionsRow}>
                      {onSelectSession && (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          onClick={() => onSelectSession(session.sessionId)}
                        >
                          {msg.diagOpenSession}
                        </Button>
                      )}

                      {canQueueControl && (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={isBusy}
                          onClick={() =>
                            void runQueueCommand(
                              session,
                              session.queuePaused === true,
                            )
                          }
                        >
                          {session.queuePaused
                            ? msg.diagResumeQueue
                            : msg.diagPauseQueue}
                        </Button>
                      )}

                      {cancellable &&
                        (isConfirming ? (
                          <div
                            className={styles.confirmGroup}
                            data-session-cancel-confirm={session.sessionId}
                          >
                            <span>{msg.diagConfirmCancelTurn}</span>
                            <Button
                              type="button"
                              variant="destructive"
                              size="sm"
                              disabled={isBusy}
                              onClick={() => void runCancelSingle(session)}
                            >
                              {msg.diagConfirmYes}
                            </Button>
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              onClick={() => setConfirmSessionId(null)}
                            >
                              {msg.diagConfirmNo}
                            </Button>
                          </div>
                        ) : (
                          <Button
                            type="button"
                            variant="destructive"
                            size="sm"
                            disabled={isBusy}
                            onClick={() =>
                              setConfirmSessionId(session.sessionId)
                            }
                          >
                            {msg.diagCancelTurn}
                          </Button>
                        ))}

                      {!mutable && (
                        <span className={styles.itemMeta}>
                          {msg.diagReadOnlyHint}
                        </span>
                      )}
                    </div>
                  </div>

                  <div className={styles.itemMeta}>
                    <span>{formatStatusTime(session.startedAt, language)}</span>
                    {session.pendingApprovalCount > 0 && (
                      <span className={`${styles.pill} ${styles.pillWarn}`}>
                        {interpolateStatusMessage(msg.diagBadgeApproval, {
                          count: session.pendingApprovalCount,
                        })}
                      </span>
                    )}
                    {session.recoveryBlocked && (
                      <span className={`${styles.pill} ${styles.pillError}`}>
                        {msg.diagBadgeRecovery}
                      </span>
                    )}
                    {session.retryCount > 0 && (
                      <span className={`${styles.pill} ${styles.pillWarn}`}>
                        {interpolateStatusMessage(msg.diagBadgeRetry, {
                          count: session.retryCount,
                        })}
                      </span>
                    )}
                    {session.queuedCount > 0 && (
                      <span className={styles.pill}>
                        {interpolateStatusMessage(msg.diagBadgeQueued, {
                          count: session.queuedCount,
                        })}
                      </span>
                    )}
                    {session.queuePaused && (
                      <span className={`${styles.pill} ${styles.pillWarn}`}>
                        {msg.diagBadgePaused}
                      </span>
                    )}
                    {session.subSessionCount > 0 && (
                      <span className={styles.pill}>
                        {interpolateStatusMessage(msg.diagBadgeSubSessions, {
                          count: session.subSessionCount,
                        })}
                      </span>
                    )}
                    {session.hasActiveTerminal && (
                      <span className={styles.pill}>
                        {msg.diagBadgeTerminal}
                      </span>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      <section className={styles.card} aria-label={msg.diagIncidentsTitle}>
        <h4 className={styles.cardTitle}>{msg.diagIncidentsTitle}</h4>
        {incidents && incidents.items.length === 0 ? (
          <div className={styles.stateText}>{msg.diagNoIncidents}</div>
        ) : (
          <div className={styles.list}>
            {(incidents?.items ?? []).map((item, idx) => (
              <div
                key={
                  item.incidentId ??
                  `${item.kind}-${item.workspaceId}-${item.occurredAt}-${idx}`
                }
                className={styles.itemRow}
                data-managed-status-incident
              >
                <div className={styles.itemHead}>
                  <div className={styles.actionsRow}>
                    <span className={`${styles.pill} ${styles.pillError}`}>
                      {item.kind}
                    </span>
                    <strong>{item.errorCode}</strong>
                    <span className={styles.pill}>
                      {item.workspaceName ?? item.workspaceId}
                    </span>
                  </div>
                  <span className={styles.itemMeta}>
                    {formatStatusTime(item.occurredAt, language)}
                  </span>
                </div>
                <div className={styles.itemMeta}>
                  <span>{item.remediationKey}</span>
                  {item.requestId && (
                    <span>
                      {msg.diagIncidentRequestId}: {item.requestId}
                    </span>
                  )}
                  {item.traceparent && (
                    <span>
                      {msg.diagIncidentTrace}: {item.traceparent}
                    </span>
                  )}
                  {item.sessionId && onSelectSession && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={() => onSelectSession(item.sessionId!)}
                    >
                      {msg.diagOpenSession}
                    </Button>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
