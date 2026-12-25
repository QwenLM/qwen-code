/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useState } from 'react';
import { useI18n } from '../../../i18n';
import { Button } from '../../ui/button';
import { managedRequestId } from '../managed-session-storage';
import { JavaManagedAgentHttpError } from '../java-managed-agent-client';
import type { ManagedAgentProvider } from '../managed-agent-provider';
import {
  canOperateWorkspace,
  deriveStatusAlerts,
  formatQuotaMeter,
  formatStatusBytes,
  formatStatusTime,
  formatWorkspaceRole,
  isQuotaPressured,
} from './managed-status-format';
import {
  interpolateStatusMessage,
  useManagedStatusMessages,
} from './managed-status-messages';
import type {
  ManagedStatusChannel,
  ManagedStatusSummary,
  ManagedStatusTab,
  ManagedStatusWorkspace,
} from './managed-status-types';
import {
  managedStatusRetryKey,
  managedStatusRetryScopePrefix,
  pruneManagedStatusRetries,
  type ManagedStatusRetryStore,
} from './managed-status-retry-store';
import styles from './ManagedStatus.module.css';

interface ManagedStatusOverviewTabProps {
  provider: ManagedAgentProvider;
  clientId: string;
  summary: ManagedStatusSummary | undefined;
  pendingRetries: ManagedStatusRetryStore;
  scopeComplete: boolean;
  summaryIsAuthoritative: boolean;
  loading: boolean;
  error: Error | null;
  onRefresh: () => void;
  onNavigateTab: (tab: ManagedStatusTab) => void;
}

function runtimePillClass(
  state: ManagedStatusWorkspace['runtimeState'],
): string {
  if (state === 'READY' || state === 'IDLE') return styles.pillOk;
  if (state === 'RECOVERY_BLOCKED' || state === 'LOST') return styles.pillError;
  return styles.pillWarn;
}

function channelPillClass(state: ManagedStatusChannel['state']): string {
  if (state === 'connected') return styles.pillOk;
  if (state === 'disconnected') return styles.pillError;
  return styles.pillWarn;
}

export function ManagedStatusOverviewTab({
  provider,
  clientId,
  summary,
  pendingRetries,
  scopeComplete,
  summaryIsAuthoritative,
  loading,
  error,
  onRefresh,
  onNavigateTab,
}: ManagedStatusOverviewTabProps) {
  const { language } = useI18n();
  const msg = useManagedStatusMessages();
  const [recheckingWorkspaceId, setRecheckingWorkspaceId] = useState<
    string | null
  >(null);
  const [retryingChannelId, setRetryingChannelId] = useState<string | null>(
    null,
  );
  const [feedback, setFeedback] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const retryScopePrefix = managedStatusRetryScopePrefix(
    clientId,
    summary?.tenantId ?? '',
    summary?.actorId ?? '',
  );

  useEffect(() => {
    if (!summary || !summaryIsAuthoritative) return;
    pruneManagedStatusRetries(
      pendingRetries,
      retryScopePrefix,
      summary.channels,
      scopeComplete,
    );
  }, [
    pendingRetries,
    retryScopePrefix,
    scopeComplete,
    summary,
    summaryIsAuthoritative,
  ]);

  if (!summary && loading) {
    return <div className={styles.stateText}>{msg.loading}</div>;
  }

  if (!summary && error) {
    const workspaceNotFound =
      error instanceof JavaManagedAgentHttpError &&
      error.status === 404 &&
      error.code === 'workspace_not_found';
    return (
      <div className={styles.stateText}>
        <div>
          {workspaceNotFound
            ? msg.workspaceNotFound
            : `${msg.failedToLoad}: ${error.message}`}
        </div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="mt-2"
          onClick={onRefresh}
        >
          {msg.retry}
        </Button>
      </div>
    );
  }

  if (!summary) {
    return <div className={styles.stateText}>{msg.unavailableValue}</div>;
  }

  const alerts = deriveStatusAlerts(summary, error, msg);
  const hasErrorAlert = alerts.some((a) => a.level === 'error');

  const handleRecheckRecovery = async (ws: ManagedStatusWorkspace) => {
    if (
      !provider.recovery ||
      !ws.recoverySessionId ||
      !ws.recoveryTurnId ||
      recheckingWorkspaceId
    ) {
      return;
    }
    setRecheckingWorkspaceId(ws.workspaceId);
    setActionError(null);
    setFeedback(null);
    try {
      await provider.recovery.recheck(ws.recoverySessionId, ws.recoveryTurnId, {
        clientId,
      });
      setFeedback(`${ws.displayName}: ${msg.overviewRecheckDone}`);
      onRefresh();
    } catch (err: unknown) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setRecheckingWorkspaceId(null);
    }
  };

  const handleRetryChannel = async (ch: ManagedStatusChannel) => {
    if (!provider.status || retryingChannelId) return;
    setRetryingChannelId(ch.channelId);
    setActionError(null);
    setFeedback(null);
    const retryKey = managedStatusRetryKey(retryScopePrefix, ch.channelId);
    const pending = pendingRetries.get(retryKey);
    const retryRequest = pending?.request ?? {
      channelId: ch.channelId,
      ...(ch.failedDeliveryIds?.length
        ? { deliveryIds: [...ch.failedDeliveryIds] }
        : {}),
    };
    const idempotencyKey = pending?.idempotencyKey ?? managedRequestId();
    if (!pending) {
      pendingRetries.set(retryKey, {
        idempotencyKey,
        request: retryRequest,
      });
    }
    try {
      const result = await provider.status.retryChannelDeliveries(
        retryRequest,
        {
          clientId,
          idempotencyKey,
        },
      );
      pendingRetries.delete(retryKey);
      setFeedback(
        `${ch.displayName}: ${interpolateStatusMessage(msg.overviewRetryDone, {
          accepted: result.acceptedCount,
          skipped: result.skippedCount,
        })}`,
      );
      onRefresh();
    } catch (err: unknown) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setRetryingChannelId(null);
    }
  };

  const connectivityLabel =
    summary.connectivity.status === 'connected'
      ? msg.statusConnected
      : summary.connectivity.status === 'degraded'
        ? msg.statusDegraded
        : msg.statusDisconnected;

  return (
    <div className={styles.list}>
      {alerts.length > 0 && (
        <section
          className={`${styles.alertBox} ${hasErrorAlert ? styles.alertBoxError : ''}`}
          role="region"
          aria-label={msg.overviewAlertsTitle}
          data-managed-status-alerts
        >
          <h4 className={styles.cardTitle}>{msg.overviewAlertsTitle}</h4>
          {alerts.map((alert) => (
            <div key={alert.id} className={styles.alertItem}>
              <span>{alert.message}</span>
              {alert.targetTab !== 'overview' && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => onNavigateTab(alert.targetTab)}
                >
                  {msg.alertOpenAction}
                </Button>
              )}
            </div>
          ))}
        </section>
      )}

      {feedback && (
        <div role="status" className={styles.noticeBanner}>
          {feedback}
        </div>
      )}
      {actionError && (
        <div
          role="alert"
          className={`${styles.alertBox} ${styles.alertBoxError}`}
        >
          {actionError}
        </div>
      )}

      <div className={styles.grid}>
        <section className={styles.card} aria-label={msg.overviewServiceCard}>
          <h4 className={styles.cardTitle}>{msg.overviewServiceCard}</h4>
          <div className={styles.row}>
            <span className={styles.rowLabel}>{msg.overviewControlPlane}</span>
            <span className={styles.rowValue}>
              <span
                className={`${styles.pill} ${
                  summary.connectivity.status === 'connected'
                    ? styles.pillOk
                    : summary.connectivity.status === 'degraded'
                      ? styles.pillWarn
                      : styles.pillError
                }`}
              >
                {connectivityLabel}
              </span>
            </span>
          </div>
          <div className={styles.row}>
            <span className={styles.rowLabel}>{msg.overviewTenantId}</span>
            <span className={styles.rowValue}>{summary.tenantId}</span>
          </div>
          {summary.actorId && (
            <div className={styles.row}>
              <span className={styles.rowLabel}>{msg.overviewActorId}</span>
              <span className={styles.rowValue}>{summary.actorId}</span>
            </div>
          )}
          <div className={styles.row}>
            <span className={styles.rowLabel}>{msg.overviewServerVersion}</span>
            <span className={styles.rowValue}>{summary.serverVersion}</span>
          </div>
          <div className={styles.row}>
            <span className={styles.rowLabel}>
              {msg.overviewContractGeneration}
            </span>
            <span className={styles.rowValue}>
              {String(summary.contractGeneration)}
            </span>
          </div>
          <div className={styles.row}>
            <span className={styles.rowLabel}>{msg.overviewActiveStreams}</span>
            <span className={styles.rowValue}>
              {summary.connectivity.activeSseStreams !== undefined &&
              summary.connectivity.activeAcpStreams !== undefined
                ? `${summary.connectivity.activeSseStreams} / ${summary.connectivity.activeAcpStreams}`
                : '—'}
            </span>
          </div>
          <div className={styles.row}>
            <span className={styles.rowLabel}>{msg.overviewClientFiles}</span>
            <span className={styles.rowValue}>
              {summary.connectivity.activeClientFilesBindings}
              {summary.connectivity.nearestClientFilesExpiryAt ? (
                <span>
                  ({msg.overviewNearestExpiry}{' '}
                  {formatStatusTime(
                    summary.connectivity.nearestClientFilesExpiryAt,
                    language,
                  )}
                  )
                </span>
              ) : null}
            </span>
          </div>
        </section>

        <section className={styles.card} aria-label={msg.overviewQuotaCard}>
          <h4 className={styles.cardTitle}>{msg.overviewQuotaCard}</h4>
          <div className={styles.row}>
            <span className={styles.rowLabel}>{msg.overviewActiveTurns}</span>
            <span
              className={`${styles.rowValue} ${isQuotaPressured(summary.quotas.activeTurns) ? styles.pillWarn : ''}`}
            >
              {formatQuotaMeter(
                summary.quotas.activeTurns,
                msg.overviewUnlimited,
              )}
            </span>
          </div>
          <div className={styles.row}>
            <span className={styles.rowLabel}>
              {msg.overviewActiveRuntimes}
            </span>
            <span
              className={`${styles.rowValue} ${isQuotaPressured(summary.quotas.activeRuntimes) ? styles.pillWarn : ''}`}
            >
              {formatQuotaMeter(
                summary.quotas.activeRuntimes,
                msg.overviewUnlimited,
              )}
            </span>
          </div>
          <div className={styles.row}>
            <span className={styles.rowLabel}>{msg.overviewOutputCapture}</span>
            <span className={styles.rowValue}>
              {formatQuotaMeter(
                summary.quotas.outputCaptureBytes,
                msg.overviewUnlimited,
                formatStatusBytes,
              )}
              {summary.quotas.outputCaptureBytes.held !== undefined && (
                <span>
                  ({msg.overviewOutputHeld}{' '}
                  {formatStatusBytes(summary.quotas.outputCaptureBytes.held)})
                </span>
              )}
            </span>
          </div>
          <div className={styles.row}>
            <span className={styles.rowLabel}>
              {msg.overviewExtensionBytes}
            </span>
            <span className={styles.rowValue}>
              {summary.quotas.extensionPackageBytes
                ? formatQuotaMeter(
                    summary.quotas.extensionPackageBytes,
                    msg.overviewUnlimited,
                    formatStatusBytes,
                  )
                : '—'}
            </span>
          </div>
          <div className={styles.row}>
            <span className={styles.rowLabel}>
              {msg.overviewActiveWorktrees}
            </span>
            <span className={styles.rowValue}>
              {summary.quotas.activeWorktrees
                ? formatQuotaMeter(
                    summary.quotas.activeWorktrees,
                    msg.overviewUnlimited,
                  )
                : '—'}
            </span>
          </div>
          <div className={styles.row}>
            <span className={styles.rowLabel}>{msg.overviewRateLimit1h}</span>
            <span className={styles.rowValue}>
              {summary.quotas.rateLimitRejections1h ?? '—'}
              {summary.quotas.quotaRejections1h !== undefined
                ? ` / ${summary.quotas.quotaRejections1h}`
                : ''}
            </span>
          </div>
        </section>

        <section
          className={`${styles.card} ${styles.cardFull}`}
          aria-label={msg.overviewWorkspacesCard}
        >
          <h4 className={styles.cardTitle}>{msg.overviewWorkspacesCard}</h4>
          {summary.workspaces.length === 0 ? (
            <div className={styles.stateText}>{msg.overviewNoWorkspaces}</div>
          ) : (
            <div className={styles.list}>
              {summary.workspaces.map((ws) => {
                const canRecheck =
                  canOperateWorkspace(ws.role) &&
                  (ws.canRecheckRecovery ??
                    ws.runtimeState === 'RECOVERY_BLOCKED') &&
                  Boolean(
                    provider.recovery &&
                      ws.recoverySessionId &&
                      ws.recoveryTurnId,
                  );
                return (
                  <div
                    key={ws.workspaceId}
                    className={styles.itemRow}
                    data-managed-status-workspace={ws.workspaceId}
                  >
                    <div className={styles.itemHead}>
                      <div className={styles.actionsRow}>
                        <strong>{ws.displayName}</strong>
                        <span className={styles.pill}>
                          {formatWorkspaceRole(ws.role, msg)}
                        </span>
                        <span
                          className={`${styles.pill} ${runtimePillClass(ws.runtimeState)}`}
                        >
                          {ws.runtimeState}
                        </span>
                        <span className={styles.pill}>{ws.storageState}</span>
                      </div>
                      {canRecheck && (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={recheckingWorkspaceId === ws.workspaceId}
                          onClick={() => void handleRecheckRecovery(ws)}
                        >
                          {recheckingWorkspaceId === ws.workspaceId
                            ? msg.overviewRechecking
                            : msg.overviewRecheckRecovery}
                        </Button>
                      )}
                    </div>
                    <div className={styles.itemMeta}>
                      {ws.isolationLevel && (
                        <span>
                          {msg.overviewIsolation}: {ws.isolationLevel}
                        </span>
                      )}
                      {ws.logicalNodeName && (
                        <span>
                          {msg.overviewLogicalNode}: {ws.logicalNodeName}
                        </span>
                      )}
                      <span>
                        {msg.overviewActiveSessions}: {ws.activeSessions}
                      </span>
                      <span>
                        {msg.overviewRunningTurns}: {ws.runningTurns}
                      </span>
                      <span>
                        {msg.overviewQueuedMessages}: {ws.queuedMessages}
                      </span>
                      {ws.lastHealthAt ? (
                        <span>
                          {msg.overviewLastHealth}:{' '}
                          {formatStatusTime(ws.lastHealthAt, language)}
                        </span>
                      ) : null}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>

        <section
          className={`${styles.card} ${styles.cardFull}`}
          aria-label={msg.overviewChannelsCard}
        >
          <h4 className={styles.cardTitle}>{msg.overviewChannelsCard}</h4>
          {summary.channels.length === 0 ? (
            <div className={styles.itemMeta}>{msg.overviewNoChannels}</div>
          ) : (
            <div className={styles.list}>
              {summary.channels.map((ch) => {
                const effectiveRole =
                  ch.role ??
                  summary.workspaces.find(
                    (ws) => ws.workspaceId === ch.workspaceId,
                  )?.role;
                const roleAllowed = effectiveRole
                  ? canOperateWorkspace(effectiveRole)
                  : ch.canRetryDeliveries === true;
                const canRetry =
                  ch.failedDeliveries > 0 &&
                  roleAllowed &&
                  (ch.canRetryDeliveries ?? true);
                return (
                  <div
                    key={ch.channelId}
                    className={styles.itemRow}
                    data-managed-status-channel={ch.channelId}
                  >
                    <div className={styles.itemHead}>
                      <div className={styles.actionsRow}>
                        <strong>{ch.displayName}</strong>
                        <span className={styles.pill}>{ch.kind}</span>
                        <span
                          className={`${styles.pill} ${channelPillClass(ch.state)}`}
                        >
                          {ch.state}
                        </span>
                      </div>
                      {canRetry && (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={retryingChannelId === ch.channelId}
                          onClick={() => void handleRetryChannel(ch)}
                        >
                          {retryingChannelId === ch.channelId
                            ? msg.overviewRetrying
                            : msg.overviewRetryDeliveries}
                        </Button>
                      )}
                    </div>
                    <div className={styles.itemMeta}>
                      <span>
                        {msg.overviewPendingDeliveries}: {ch.pendingDeliveries}
                      </span>
                      <span>
                        {msg.overviewFailedDeliveries}: {ch.failedDeliveries}
                      </span>
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          <div className={styles.grid}>
            <div className={styles.itemRow}>
              <h5 className={styles.cardTitle}>{msg.overviewSchedulesTitle}</h5>
              <div className={styles.row}>
                <span className={styles.rowLabel}>
                  {msg.overviewSchedulesEnabled} /{' '}
                  {msg.overviewSchedulesBlocked}
                </span>
                <span className={styles.rowValue}>
                  {summary.schedulesSummary.enabledCount} /{' '}
                  {summary.schedulesSummary.blockedCount}
                </span>
              </div>
              <div className={styles.row}>
                <span className={styles.rowLabel}>
                  {msg.overviewSchedules24h}
                </span>
                <span className={styles.rowValue}>
                  {summary.schedulesSummary.succeeded24h ?? '—'} /{' '}
                  {summary.schedulesSummary.failed24h} /{' '}
                  {summary.schedulesSummary.missed24h ?? '—'}
                </span>
              </div>
              <div className={styles.row}>
                <span className={styles.rowLabel}>
                  {msg.overviewGateFailures}
                </span>
                <span className={styles.rowValue}>
                  {summary.schedulesSummary.gateFailures24h ?? '—'}
                </span>
              </div>
            </div>

            <div className={styles.itemRow}>
              <h5 className={styles.cardTitle}>{msg.overviewPrWatchTitle}</h5>
              <div className={styles.row}>
                <span className={styles.rowLabel}>
                  {msg.overviewPrWatchActive}
                </span>
                <span className={styles.rowValue}>
                  {summary.prWatchSummary.activeBindings ?? '—'}
                </span>
              </div>
            </div>
          </div>
        </section>
      </div>
    </div>
  );
}
