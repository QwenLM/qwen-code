/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import { useI18n } from '../../../i18n';
import { Button } from '../../ui/button';
import { managedRequestId } from '../managed-session-storage';
import type { ManagedAgentProvider } from '../managed-agent-provider';
import {
  canOperateWorkspace,
  formatStatusTime,
  formatWorkspaceRole,
} from './managed-status-format';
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

interface CancelTarget {
  sessionId: string;
  turnId: string;
}

function canMutateSession(session: ManagedStatusSessionItem): boolean {
  return session.canMutate && canOperateWorkspace(session.role);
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
  const [selectedTargets, setSelectedTargets] = useState<
    ReadonlyMap<string, string>
  >(() => new Map());
  const [confirmSingle, setConfirmSingle] = useState<CancelTarget | null>(null);
  const [confirmBatchTargets, setConfirmBatchTargets] = useState<
    readonly CancelTarget[] | null
  >(null);
  const [busyIds, setBusyIds] = useState<ReadonlySet<string>>(() => new Set());
  const [batchCancelling, setBatchCancelling] = useState(false);
  const batchCancelInFlightRef = useRef(false);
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

  // Drop selections and confirmations whose session turn changed or vanished.
  useEffect(() => {
    const liveTurnById = new Map<string, string>();
    for (const session of sessionItems) {
      if (canMutateSession(session) && session.activeTurnId) {
        liveTurnById.set(session.sessionId, session.activeTurnId);
      }
    }
    setSelectedTargets((prev) => {
      let changed = false;
      const next = new Map<string, string>();
      for (const [sessionId, turnId] of prev) {
        if (liveTurnById.get(sessionId) === turnId) {
          next.set(sessionId, turnId);
        } else {
          changed = true;
        }
      }
      return changed ? next : prev;
    });
    setConfirmSingle((prev) =>
      prev !== null && liveTurnById.get(prev.sessionId) === prev.turnId
        ? prev
        : null,
    );
    setConfirmBatchTargets((prev) =>
      prev !== null &&
      prev.every(
        (target) => liveTurnById.get(target.sessionId) === target.turnId,
      )
        ? prev
        : null,
    );
  }, [sessionItems]);

  const filterLabels: Record<ManagedStatusSessionFilter, string> = {
    all: msg.diagFilterAll,
    approval: msg.diagFilterApproval,
    recovery: msg.diagFilterRecovery,
    retry: msg.diagFilterRetry,
    queued: msg.diagFilterQueued,
  };

  const toggleSelected = (session: ManagedStatusSessionItem) => {
    if (!session.activeTurnId) return;
    setSelectedTargets((prev) => {
      const next = new Map(prev);
      if (next.has(session.sessionId)) next.delete(session.sessionId);
      else next.set(session.sessionId, session.activeTurnId!);
      return next;
    });
    setConfirmBatchTargets(null);
  };

  const targetStillLive = (target: CancelTarget): boolean =>
    sessionItems.some(
      (session) =>
        session.sessionId === target.sessionId &&
        session.activeTurnId === target.turnId &&
        canMutateSession(session),
    );

  const runCancelSingle = async (target: CancelTarget) => {
    if (!targetStillLive(target)) {
      setConfirmSingle(null);
      return;
    }
    setBusyIds((prev) => new Set(prev).add(target.sessionId));
    setActionError(null);
    try {
      await provider.cancel(target.sessionId, target.turnId, {
        clientId,
        idempotencyKey: managedRequestId(),
      });
      setConfirmSingle(null);
      await reload();
    } catch (err: unknown) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyIds((prev) => {
        const next = new Set(prev);
        next.delete(target.sessionId);
        return next;
      });
    }
  };

  const runBatchCancel = async () => {
    if (batchCancelInFlightRef.current) return;
    const snapshot = confirmBatchTargets;
    if (!snapshot || snapshot.length === 0) return;
    if (!snapshot.every(targetStillLive)) {
      setConfirmBatchTargets(null);
      return;
    }
    const targets = snapshot;
    batchCancelInFlightRef.current = true;
    setBatchCancelling(true);
    setActionError(null);
    setBusyIds((prev) => {
      const next = new Set(prev);
      for (const t of targets) next.add(t.sessionId);
      return next;
    });
    try {
      const results = await Promise.allSettled(
        targets.map((t) =>
          provider.cancel(t.sessionId, t.turnId, {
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
      setConfirmBatchTargets(null);
      setSelectedTargets(new Map());
      await reload();
    } finally {
      batchCancelInFlightRef.current = false;
      setBatchCancelling(false);
      setBusyIds((prev) => {
        const next = new Set(prev);
        for (const t of targets) next.delete(t.sessionId);
        return next;
      });
    }
  };

  const runResumeQueue = async (session: ManagedStatusSessionItem) => {
    if (!provider.userMessages || !canMutateSession(session)) return;
    setBusyIds((prev) => new Set(prev).add(session.sessionId));
    setActionError(null);
    try {
      await provider.userMessages.command(
        session.sessionId,
        { action: 'resume' },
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
            {selectedTargets.size > 0 &&
              (confirmBatchTargets !== null ? (
                <div className={styles.confirmGroup} data-batch-cancel-confirm>
                  <span>
                    {interpolateStatusMessage(msg.diagConfirmBatchCancel, {
                      count: confirmBatchTargets.length,
                    })}
                  </span>
                  <Button
                    type="button"
                    variant="destructive"
                    size="sm"
                    disabled={batchCancelling}
                    onClick={() => void runBatchCancel()}
                  >
                    {msg.diagConfirmYes}
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => setConfirmBatchTargets(null)}
                  >
                    {msg.diagConfirmNo}
                  </Button>
                </div>
              ) : (
                <Button
                  type="button"
                  variant="destructive"
                  size="sm"
                  onClick={() =>
                    setConfirmBatchTargets(
                      Array.from(selectedTargets, ([sessionId, turnId]) => ({
                        sessionId,
                        turnId,
                      })),
                    )
                  }
                >
                  {interpolateStatusMessage(msg.diagBatchCancel, {
                    count: selectedTargets.size,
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
              const canResumeQueue =
                mutable &&
                Boolean(provider.userMessages) &&
                session.queuePaused === true;
              const isBusy = busyIds.has(session.sessionId);
              const isConfirming =
                confirmSingle?.sessionId === session.sessionId &&
                confirmSingle.turnId === session.activeTurnId;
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
                          checked={selectedTargets.has(session.sessionId)}
                          aria-label={interpolateStatusMessage(
                            msg.diagSelectSession,
                            { title: session.title },
                          )}
                          onChange={() => toggleSelected(session)}
                        />
                      )}
                      <strong>{session.title || session.sessionId}</strong>
                      <span className={styles.pill}>
                        {session.workspaceName ?? session.workspaceId}
                      </span>
                      <span className={styles.pill}>
                        {formatWorkspaceRole(session.role, msg)}
                      </span>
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

                      {canResumeQueue && (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={isBusy}
                          onClick={() => void runResumeQueue(session)}
                        >
                          {msg.diagResumeQueue}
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
                              onClick={() =>
                                void runCancelSingle(confirmSingle!)
                              }
                            >
                              {msg.diagConfirmYes}
                            </Button>
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              onClick={() => setConfirmSingle(null)}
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
                              setConfirmSingle({
                                sessionId: session.sessionId,
                                turnId: session.activeTurnId!,
                              })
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
