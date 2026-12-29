/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  DaemonClient,
  DaemonRestartRecoveryContinueResult,
  DaemonRestartRecoveryDismissResult,
  DaemonRestartRecoveryItem,
} from '@qwen-code/sdk/daemon';
import { useI18n } from '../i18n';
import { formatTimestamp } from './MessageTimestamp';
import { Button } from './ui/button';

const BATCH_SIZE = 10;
const WORKSPACE_BATCH_SIZE = 20;

type RestartRecoveryClient = Pick<
  DaemonClient,
  'getRestartRecoveries' | 'continueRestartRecoveries'
> &
  Partial<Pick<DaemonClient, 'dismissRestartRecoveries'>>;

interface RestartRecoveryRow extends DaemonRestartRecoveryItem {
  /** Absolute workspace path used for the continuation request. */
  workspace: string;
  needsToolConfirmation?: boolean;
  /** The turn may have been cancelled intentionally; confirm it in chat. */
  needsConversation?: boolean;
  errorCode?: string;
  errorAction?: 'continue' | 'dismiss';
}

export interface RestartRecoveryPanelProps {
  client: RestartRecoveryClient;
  available: boolean;
  /** `restart_recovery` capability; false keeps older daemons untouched. */
  supported?: boolean;
  /**
   * `restart_recovery_dismiss` capability; enables persistent dismiss actions
   * via `POST /sessions/recovery/dismiss`.
   */
  dismissSupported?: boolean;
  inbox?: boolean;
  workspaceCwds: readonly string[];
  workspaceLabels?: ReadonlyMap<string, string>;
}

function rowKey(row: { workspace: string; sessionId: string }): string {
  return JSON.stringify([row.workspace, row.sessionId]);
}

function rowFromResult(
  entry:
    | DaemonRestartRecoveryContinueResult
    | DaemonRestartRecoveryDismissResult,
): {
  workspace: string;
  sessionId: string;
} {
  return { workspace: entry.workspace, sessionId: entry.sessionId };
}

/**
 * Lists sessions whose last prompt was interrupted by a daemon restart and
 * continues or dismisses them without opening each conversation. The list is
 * fetched once when the daemon becomes available; action results are applied
 * per row.
 */
export function RestartRecoveryPanel({
  client,
  available,
  supported = true,
  dismissSupported = false,
  inbox = false,
  workspaceCwds,
  workspaceLabels,
}: RestartRecoveryPanelProps) {
  const { t } = useI18n();
  function interruptionLabel(reason: string) {
    switch (reason) {
      case 'in_flight':
        return t('restartRecovery.inFlight');
      case 'daemon_shutdown':
        return t('restartRecovery.daemonShutdown');
      case 'workspace_removed':
        return t('restartRecovery.workspaceRemoved');
      case 'trust_reconfigured':
        return t('restartRecovery.trustReconfigured');
      case 'interrupted':
        return t('restartRecovery.interrupted');
      default:
        return `${t('restartRecovery.interrupted')} (${reason})`;
    }
  }
  const [rows, setRows] = useState<RestartRecoveryRow[]>([]);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [scanFailures, setScanFailures] = useState<string[]>([]);
  const [scanNonce, setScanNonce] = useState(0);
  const [notice, setNotice] = useState<string | null>(null);
  const [scanTruncated, setScanTruncated] = useState(false);
  const requestEpoch = useRef(0);
  const canDismiss =
    dismissSupported && typeof client.dismissRestartRecoveries === 'function';
  const availabilityRef = useRef({ available, supported, canDismiss });
  availabilityRef.current = { available, supported, canDismiss };

  const workspaceKey = useMemo(
    () => JSON.stringify([...workspaceCwds].sort()),
    [workspaceCwds],
  );
  const requestWorkspaces = useMemo<string[]>(
    () => JSON.parse(workspaceKey),
    [workspaceKey],
  );

  useEffect(() => {
    requestEpoch.current += 1;
    setRows([]);
    setLoadFailed(false);
    setScanFailures([]);
    setNotice(null);
    setScanTruncated(false);
    setBusy(false);
    if (!available || !supported || requestWorkspaces.length === 0) {
      setOpen(false);
      return;
    }
    let cancelled = false;
    void (async () => {
      const next: RestartRecoveryRow[] = [];
      const failed: string[] = [];
      let truncated = false;
      try {
        for (
          let index = 0;
          index < requestWorkspaces.length;
          index += WORKSPACE_BATCH_SIZE
        ) {
          const result = await client.getRestartRecoveries({
            workspaces: requestWorkspaces.slice(
              index,
              index + WORKSPACE_BATCH_SIZE,
            ),
          });
          if (cancelled) return;
          for (const member of result.workspaces) {
            if (!('items' in member)) {
              failed.push(member.workspace);
              continue;
            }
            if (inbox && !requestWorkspaces.includes(member.cwd)) {
              failed.push(member.workspace);
              continue;
            }
            truncated ||= member.truncated;
            for (const item of member.items) {
              next.push({ ...item, workspace: member.cwd });
            }
          }
        }
        next.sort(
          (left, right) =>
            Date.parse(right.lastActivityAt) - Date.parse(left.lastActivityAt),
        );
        setRows(next);
        setScanFailures(failed);
        setScanTruncated(truncated);
        setLoadFailed(failed.length > 0);
      } catch {
        if (!cancelled) setLoadFailed(true);
      }
    })();
    return () => {
      cancelled = true;
      requestEpoch.current += 1;
    };
  }, [available, client, inbox, requestWorkspaces, scanNonce, supported]);

  const confirmTargets = useCallback(
    (label: string, targets: readonly RestartRecoveryRow[]) =>
      !inbox ||
      window.confirm(
        `${label} (${targets.length})\n${targets.length === 1 ? `${targets[0]!.workspace} · ${targets[0]!.sessionId}` : [...new Set(targets.map((row) => row.workspace))].join('\n')}`,
      ),
    [inbox],
  );

  const runBatch = useCallback(
    async (
      pending: readonly RestartRecoveryRow[],
      confirmToolTurn: boolean,
      index = 0,
    ): Promise<boolean> => {
      const targets = pending.slice(index, index + BATCH_SIZE);
      if (targets.length === 0) return true;
      if (
        index === 0 &&
        !confirmTargets(
          t(
            confirmToolTurn
              ? 'restartRecovery.confirmToolTurn'
              : 'restartRecovery.continue',
          ),
          pending,
        )
      )
        return false;
      const epoch = requestEpoch.current;
      if (
        !availabilityRef.current.available ||
        !availabilityRef.current.supported
      ) {
        return false;
      }
      setBusy(true);
      if (index === 0) setNotice(null);
      const isCurrent = () =>
        requestEpoch.current === epoch &&
        availabilityRef.current.available &&
        availabilityRef.current.supported;
      try {
        const result = await client.continueRestartRecoveries({
          sessions: targets.map((row) => ({
            workspace: row.workspace,
            sessionId: row.sessionId,
          })),
          ...(confirmToolTurn ? { confirmToolTurn: true } : {}),
        });
        if (!isCurrent()) return false;
        const notContinuable = result.results.find(
          (entry) => entry.status === 'not_continuable',
        );
        setRows((current) => {
          const next = [...current];
          for (const entry of result.results) {
            const key = rowKey(rowFromResult(entry));
            const index = next.findIndex((row) => rowKey(row) === key);
            if (index < 0) continue;
            const row = next[index]!;
            if (
              entry.status === 'accepted' ||
              entry.status === 'not_continuable'
            ) {
              next.splice(index, 1);
            } else if (
              entry.status === 'confirmation_required' &&
              entry.code === 'cancellation_confirmation'
            ) {
              next[index] = {
                ...row,
                needsConversation: true,
                errorCode: undefined,
                errorAction: undefined,
              };
            } else if (
              entry.status === 'confirmation_required' &&
              entry.code === 'tool_turn'
            ) {
              next[index] = {
                ...row,
                needsToolConfirmation: true,
                errorCode: undefined,
                errorAction: undefined,
              };
            } else {
              next[index] = {
                ...row,
                errorCode: entry.code ?? entry.status,
                errorAction: 'continue',
              };
            }
          }
          return next;
        });
        if (notContinuable) {
          setNotice(
            `${t('restartRecovery.notContinuable')} (${
              notContinuable.code ??
              notContinuable.kind ??
              notContinuable.status
            })`,
          );
        }
        return true;
      } catch {
        if (isCurrent()) setNotice(t('restartRecovery.batchStopped'));
        return false;
      } finally {
        if (isCurrent()) setBusy(false);
      }
    },
    [client, confirmTargets, t],
  );

  const runDismissBatch = useCallback(
    async (
      pending: readonly RestartRecoveryRow[],
      index = 0,
    ): Promise<boolean> => {
      const targets = pending.slice(index, index + BATCH_SIZE);
      if (targets.length === 0) return true;
      if (index === 0 && !confirmTargets(t('restartRecovery.dismiss'), pending))
        return false;
      const dismiss = client.dismissRestartRecoveries;
      const epoch = requestEpoch.current;
      if (
        typeof dismiss !== 'function' ||
        !availabilityRef.current.available ||
        !availabilityRef.current.supported ||
        !availabilityRef.current.canDismiss
      ) {
        return false;
      }
      setBusy(true);
      if (index === 0) setNotice(null);
      // Do not gate settlement on `canDismiss`: `dismissSupported` is not in
      // the reset effect's deps, so flipping it mid-request would otherwise
      // skip `setBusy(false)` and leave `Continue` buttons wedged.
      const isCurrent = () =>
        requestEpoch.current === epoch &&
        availabilityRef.current.available &&
        availabilityRef.current.supported;
      try {
        const result = await dismiss.call(client, {
          sessions: targets.map((row) => ({
            workspace: row.workspace,
            sessionId: row.sessionId,
          })),
        });
        if (!isCurrent()) return false;
        setRows((current) => {
          const next = [...current];
          for (const entry of result.results) {
            const key = rowKey(rowFromResult(entry));
            const index = next.findIndex((row) => rowKey(row) === key);
            if (index < 0) continue;
            const row = next[index]!;
            if (
              entry.status === 'dismissed' ||
              entry.status === 'already_settled'
            ) {
              next.splice(index, 1);
            } else {
              next[index] = {
                ...row,
                errorCode: entry.code ?? entry.status,
                errorAction: 'dismiss',
              };
            }
          }
          return next;
        });
        return true;
      } catch {
        if (isCurrent()) setNotice(t('restartRecovery.dismissBatchStopped'));
        return false;
      } finally {
        if (isCurrent()) setBusy(false);
      }
    },
    [client, confirmTargets, t],
  );

  const continueAll = useCallback(async () => {
    const pending = rows.filter(
      (row) =>
        row.needsToolConfirmation !== true && row.needsConversation !== true,
    );
    for (let index = 0; index < pending.length; index += BATCH_SIZE) {
      const completed = await runBatch(pending, false, index);
      if (!completed) break;
    }
  }, [rows, runBatch]);

  const dismissAll = useCallback(async () => {
    const pending = [...rows];
    for (let index = 0; index < pending.length; index += BATCH_SIZE) {
      const completed = await runDismissBatch(pending, index);
      if (!completed) break;
    }
  }, [rows, runDismissBatch]);

  if (!available || !supported) return null;

  const hideRow = (target: RestartRecoveryRow) => {
    setRows((current) =>
      current.filter((candidate) => rowKey(candidate) !== rowKey(target)),
    );
  };

  if (
    rows.length === 0 &&
    !loadFailed &&
    scanFailures.length === 0 &&
    !scanTruncated &&
    notice === null
  ) {
    return null;
  }

  return (
    <div
      className="mb-2 rounded-lg border border-border bg-muted px-3 py-2 text-sm text-foreground"
      data-testid="restart-recovery-panel"
      data-inbox-recovery={inbox || undefined}
      role="status"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="min-w-0 truncate">
          {scanFailures.length > 0
            ? t('restartRecovery.scanFailedWorkspaces', {
                workspaces: scanFailures.join(', '),
              })
            : loadFailed
              ? t('restartRecovery.loadFailed')
              : rows.length > 0
                ? t('restartRecovery.title', { count: rows.length })
                : scanTruncated
                  ? t('restartRecovery.truncated')
                  : ''}
        </span>
        <div className="flex flex-wrap gap-1">
          {notice !== null &&
            rows.length === 0 &&
            !loadFailed &&
            scanFailures.length === 0 &&
            !scanTruncated && (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={() => setNotice(null)}
              >
                {t('restartRecovery.hide')}
              </Button>
            )}
          {(loadFailed || scanFailures.length > 0 || scanTruncated) && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={busy}
              onClick={() => setScanNonce((value) => value + 1)}
            >
              {t('restartRecovery.retry')}
            </Button>
          )}
          {(loadFailed || scanFailures.length > 0) && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => {
                setLoadFailed(false);
                setScanFailures([]);
              }}
            >
              {t('restartRecovery.hide')}
            </Button>
          )}
          {open && rows.length > 0 && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => void continueAll()}
            >
              {t('restartRecovery.continueAll')}
            </Button>
          )}
          {open && rows.length > 0 && canDismiss && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={busy}
              data-testid="restart-recovery-dismiss-all"
              onClick={() => void dismissAll()}
            >
              {t('restartRecovery.dismissAll')}
            </Button>
          )}
          {rows.length > 0 && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => setOpen((value) => !value)}
            >
              {open ? t('restartRecovery.hide') : t('restartRecovery.review')}
            </Button>
          )}
        </div>
      </div>

      {inbox && open && rows.length > 0 && !canDismiss && (
        <p className="mt-1 text-xs">{t('eventInbox.dismissUnavailable')}</p>
      )}
      {notice && (
        <p className="mt-1 text-xs text-destructive" role="alert">
          {notice}
        </p>
      )}

      {scanTruncated && rows.length > 0 && (
        <p className="mt-1 text-xs text-muted-foreground">
          {t('restartRecovery.truncated')}
        </p>
      )}

      {open && rows.length > 0 && (
        <ul className="mt-2 space-y-2">
          {rows.map((row) => (
            <li
              key={rowKey(row)}
              className="flex flex-col gap-1.5 border-t border-border pt-2 first:border-t-0 first:pt-0"
            >
              <div className="min-w-0">
                <p className="truncate">
                  {workspaceLabels?.get(row.workspace) ?? row.workspace}
                </p>
                <p className="text-xs text-muted-foreground">
                  {row.sessionId.slice(0, 8)} ·{' '}
                  {formatTimestamp(Date.parse(row.lastActivityAt))} ·{' '}
                  {interruptionLabel(row.interruption)}
                </p>
                {row.autoContinueCircuitBroken && (
                  <p
                    className="mt-1 text-xs text-destructive"
                    data-testid="restart-recovery-circuit-broken"
                  >
                    {t('restartRecovery.circuitBroken')}
                  </p>
                )}
                {row.needsToolConfirmation && (
                  <p className="mt-1 text-xs">
                    {t('restartRecovery.toolTurnHint')}
                  </p>
                )}
                {row.needsConversation && (
                  <p className="mt-1 text-xs">
                    {t('restartRecovery.cancellationNeedsConversation')}
                  </p>
                )}
                {row.errorCode && (
                  <p className="mt-1 text-xs text-destructive">
                    {t(
                      row.errorAction === 'dismiss'
                        ? 'restartRecovery.dismissFailed'
                        : 'restartRecovery.failed',
                    )}{' '}
                    ({row.errorCode})
                  </p>
                )}
              </div>
              <div className="flex flex-wrap items-center gap-1">
                {row.needsConversation ? (
                  canDismiss ? (
                    <>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        disabled={busy}
                        data-testid="restart-recovery-row-dismiss"
                        onClick={() => void runDismissBatch([row])}
                      >
                        {t('restartRecovery.dismiss')}
                      </Button>
                      {row.errorAction === 'dismiss' && (
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          data-testid="restart-recovery-row-hide"
                          onClick={() => hideRow(row)}
                        >
                          {t('restartRecovery.hide')}
                        </Button>
                      )}
                    </>
                  ) : (
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      data-testid="restart-recovery-row-hide"
                      onClick={() => hideRow(row)}
                    >
                      {t('restartRecovery.hide')}
                    </Button>
                  )
                ) : (
                  <>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={busy}
                      onClick={() =>
                        void runBatch([row], row.needsToolConfirmation === true)
                      }
                    >
                      {row.needsToolConfirmation
                        ? t('restartRecovery.confirmToolTurn')
                        : t('restartRecovery.continue')}
                    </Button>
                    {canDismiss && (
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        disabled={busy}
                        data-testid="restart-recovery-row-dismiss"
                        onClick={() => void runDismissBatch([row])}
                      >
                        {t('restartRecovery.dismiss')}
                      </Button>
                    )}
                    {row.errorAction === 'dismiss' && (
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        data-testid="restart-recovery-row-hide"
                        onClick={() => hideRow(row)}
                      >
                        {t('restartRecovery.hide')}
                      </Button>
                    )}
                  </>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
