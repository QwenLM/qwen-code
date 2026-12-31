/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  DaemonHttpError,
  type DaemonSessionTransferResult,
  type WorkspaceDaemonClient,
} from '@qwen-code/sdk/daemon';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { omittedArtifactReason } from '../../adapters/reported-artifacts';
import { useI18n } from '../../i18n';
import { extractErrorDetail } from '../../utils/errorDetail';
import type { WebShellSidebarSessionActionsOptions } from '../sidebar/session-action-items';
import { Button } from '../ui/button';
import { Spinner } from '../ui/spinner';
import { DialogShell } from './DialogShell';
import { TransferDestination } from './TransferDestination';
import type { PortableProps } from './portable-session';
import {
  matchesTransfer,
  pendingTransfers,
  transferErrorCode,
  updateTransfers,
  type OnTransferStarted,
  type PendingTransfer,
  type TransferAction,
} from './session-transfer';

type Props = Pick<
  PortableProps,
  'client' | 'baseUrl' | 'onClose' | 'onRefresh'
> &
  Pick<WebShellSidebarSessionActionsOptions, 'getTransferredSessionOpener'> & {
    action: TransferAction;
    available: boolean;
    canListFiles?: boolean;
    onTransferStarted?: OnTransferStarted;
  };

export function TransferSessionDialog(props: Props) {
  const { t } = useI18n();
  const { client, action, available, onClose } = props;
  const api = useMemo(
    () => (available ? client.workspaceById?.(action.workspace.id) : undefined),
    [client, action.workspace.id, available],
  );
  const supported =
    api &&
    typeof api.listSessionTransferLinks === 'function' &&
    typeof api.discoverSessionTransferTarget === 'function' &&
    typeof api.moveSessionToDaemon === 'function' &&
    typeof api.getSessionTransferStatus === 'function';
  return (
    <DialogShell
      title={t('portable.transfer')}
      size="sm"
      modalRestoreFocusRef={action.restoreFocusRef}
      onClose={onClose}
    >
      {supported ? (
        <TransferSession {...props} api={api} />
      ) : (
        <p role="alert" className="text-sm text-destructive">
          {t('portable.unavailable')}
        </p>
      )}
    </DialogShell>
  );
}

function TransferSession({
  api,
  action,
  baseUrl,
  onClose,
  onRefresh,
  onTransferStarted,
  getTransferredSessionOpener,
  canListFiles,
}: Props & { api: WorkspaceDaemonClient }) {
  const { t } = useI18n();
  const { workspace, session } = action;
  const [pending] = useState(
    () =>
      action.pending ??
      pendingTransfers(baseUrl, workspace.id).find(
        (item) => item.sessionId === session?.sessionId,
      ),
  );
  const [request, setRequest] = useState(pending);
  const [titles, setTitles] = useState<Map<string, string>>();
  const [destination, setDestination] = useState<string>();
  const [result, setResult] = useState<DaemonSessionTransferResult>();
  const [error, setError] = useState<{ key: string } | { detail: string }>();
  const [busy, setBusy] = useState<'move' | 'check'>();
  const active = useRef<AbortController | undefined>(undefined);
  const onTransferStartedRef = useRef(onTransferStarted);
  onTransferStartedRef.current = onTransferStarted;

  const run = useCallback(
    async (
      item: PendingTransfer,
      mode: 'submit' | 'check' | 'retry' | 'resume',
    ) => {
      if (active.current && !active.current.signal.aborted) return;
      const controller = new AbortController();
      const { signal } = controller;
      active.current = controller;
      setBusy(mode === 'check' ? 'check' : 'move');
      setError(undefined);
      let finish: ReturnType<OnTransferStarted>;
      let completed = false;
      const cancel = () => finish?.(false);
      signal.addEventListener('abort', cancel, { once: true });
      try {
        const { sessionId, ...options } = item;
        if (mode === 'retry') {
          // After a receiver restart a fresh upload requires its new generation.
          // Cleanup and recovery of a parked source can proceed without discovery.
          const target = await api.discoverSessionTransferTarget(
            item.linkName,
            signal,
          );
          if (signal.aborted) return;
          const ws = target.workspaces.find(
            (w) => w.workspaceId === item.targetWorkspaceId,
          );
          if (target.receiverId !== item.receiverId || !ws) {
            setError({ key: 'portable.target_changed' });
            return;
          }
          options.targetWorkspaceGeneration = ws.workspaceGeneration;
          setDestination(ws.workspaceCwd);
        }
        finish = onTransferStartedRef.current?.(sessionId, workspace.cwd);
        const receipt =
          mode === 'check'
            ? await api.getSessionTransferStatus(item.operationId, signal)
            : await api.moveSessionToDaemon(sessionId, {
                ...options,
                workspaceGeneration: workspace.workspaceGeneration,
                signal,
              });
        if (signal.aborted) return;
        if (
          receipt.sourceWorkspaceId !== workspace.id ||
          !matchesTransfer(item, receipt)
        ) {
          setResult(undefined);
          setError({ key: 'portable.mismatch' });
          return;
        }
        completed = receipt.status === 'completed';
        setResult(receipt);
      } catch (err) {
        if (signal.aborted) return;
        const code = transferErrorCode(err);
        // A refusal may also happen after delivery. Return to the chooser
        // only if the sender confirms it has no record of this fresh attempt.
        if (
          mode === 'submit' &&
          err instanceof DaemonHttpError &&
          err.status < 500 &&
          code &&
          code !== 'operation_in_progress'
        ) {
          try {
            await api.getSessionTransferStatus(item.operationId, signal);
          } catch (lookup) {
            if (
              !signal.aborted &&
              transferErrorCode(lookup) === 'operation_not_found'
            ) {
              updateTransfers(baseUrl, workspace.id, {
                finished: item.operationId,
              });
              setRequest(undefined);
            }
          }
          if (signal.aborted) return;
        }
        if (code === 'operation_in_progress')
          setError({ key: 'portable.moveBusy' });
        else if (code === 'operation_not_found')
          setError({ key: 'portable.moveNotFound' });
        else if (err instanceof DaemonHttpError)
          setError({ detail: extractErrorDetail(err) });
        else setError({ key: 'portable.moveUnknown' });
      } finally {
        signal.removeEventListener('abort', cancel);
        if (!signal.aborted) {
          active.current = undefined;
          setBusy(undefined);
          finish?.(completed);
        }
      }
    },
    [api, workspace, baseUrl],
  );

  useEffect(() => {
    if (pending) void run(pending, 'check');
    return () => active.current?.abort();
  }, [pending, run]);

  const refreshed = useRef(false);
  const completed = result?.status === 'completed';
  useEffect(() => {
    if (!completed || !result || refreshed.current) return;
    updateTransfers(baseUrl, workspace.id, { finished: result.operationId });
    refreshed.current = true;
    onRefresh(workspace.cwd);
  }, [completed, result, baseUrl, onRefresh, workspace]);

  const opener =
    completed &&
    result &&
    getTransferredSessionOpener?.({
      linkName: result.linkName,
      receiverId: result.receiverId,
      workspaceId: result.workspaceId,
      sessionId: result.sessionId,
    });
  const forget = () => {
    if (request)
      updateTransfers(baseUrl, workspace.id, { finished: request.operationId });
    onClose();
  };
  return (
    <div
      className="flex flex-col gap-3 text-sm [overflow-wrap:anywhere]"
      aria-busy={Boolean(busy)}
    >
      <div>
        <p className="text-xs text-muted-foreground">
          {t('portable.source')} · <bdi>{workspace.cwd}</bdi>
        </p>
        {session && (!request || session.displayName) && (
          <p className="line-clamp-2 font-medium">
            <bdi>{session.displayName || session.sessionId}</bdi>
          </p>
        )}
      </div>
      {error && (
        <p role="alert" className="text-destructive">
          {'key' in error ? t(error.key) : error.detail}
        </p>
      )}
      {!request && session && (
        <TransferDestination
          api={api}
          canListFiles={canListFiles}
          sessionId={session.sessionId}
          onClose={onClose}
          onMove={(item, cwd, labels) => {
            setTitles(labels);
            updateTransfers(baseUrl, workspace.id, item);
            setRequest(item);
            setDestination(cwd);
            void run(item, 'submit');
          }}
        />
      )}
      {request && (
        <>
          <div className="rounded-lg bg-muted px-3 py-2">
            <p className="font-medium">
              <bdi>{request.linkName}</bdi> ·{' '}
              <bdi>{destination ?? request.targetWorkspaceId}</bdi>
            </p>
            <p className="select-text text-xs text-muted-foreground">
              <bdi>{request.sessionId}</bdi>
            </p>
            <p className="mt-1 text-xs">
              {t(
                request.includeArtifacts
                  ? 'portable.historyAndFiles'
                  : 'portable.historyOnly',
              )}
            </p>
          </div>
          {busy ? (
            <p role="status" className="flex items-center gap-2">
              <Spinner />
              {t(busy === 'move' ? 'portable.moving' : 'common.loading')}
            </p>
          ) : (
            !error &&
            result && (
              <div role="status" className="space-y-2">
                <p className="font-medium">
                  {t(
                    result.status === 'failed'
                      ? 'portable.moveFailed'
                      : `portable.${result.status}`,
                  )}
                </p>
                <TransferFiles result={result} titles={titles} />
              </div>
            )
          )}
          {!busy && !completed && (
            <details className="text-xs text-muted-foreground">
              <summary className="cursor-pointer">
                {t('portable.stopTracking')}
              </summary>
              <p className="my-2">{t('portable.stopHint')}</p>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={forget}
              >
                {t('portable.stopTracking')}
              </Button>
            </details>
          )}
          <div className="flex flex-wrap justify-end gap-2">
            <Button type="button" variant="outline" onClick={onClose}>
              {t('common.close')}
            </Button>
            {!completed && !busy && (
              <>
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => void run(request, 'check')}
                >
                  {t('portable.check')}
                </Button>
                {result && !error && (
                  <Button
                    type="button"
                    onClick={() =>
                      void run(
                        request,
                        result.status === 'awaiting_confirmation' ||
                          result.status === 'failed'
                          ? 'retry'
                          : 'resume',
                      )
                    }
                  >
                    {t('portable.retryMove')}
                  </Button>
                )}
              </>
            )}
            {opener && (
              <Button
                type="button"
                onClick={() => {
                  onClose();
                  opener();
                }}
              >
                {t('portable.open')}
              </Button>
            )}
          </div>
        </>
      )}
    </div>
  );
}

function TransferFiles({
  result,
  titles,
}: {
  result: DaemonSessionTransferResult;
  titles?: Map<string, string>;
}) {
  const { t } = useI18n();
  if (!result.artifacts.length) return null;
  return (
    <ul
      tabIndex={0}
      className="max-h-[32dvh] space-y-2 overflow-y-auto text-xs text-muted-foreground"
    >
      {result.artifacts.map(({ artifactId, status, source, reason }) => (
        <li key={artifactId}>
          <p className="select-text">
            {titles?.get(artifactId) && (
              <>
                <bdi className="font-medium text-foreground">
                  {titles.get(artifactId)}
                </bdi>{' '}
                ·{' '}
              </>
            )}
            <bdi
              className={
                titles?.get(artifactId) ? undefined : 'text-foreground'
              }
            >
              {artifactId}
            </bdi>
          </p>
          {status === 'restored'
            ? t('portable.restoredFile')
            : status === 'pending'
              ? t('portable.fileWaiting')
              : status === 'unverified'
                ? t('portable.fileUnverified')
                : status === 'failed'
                  ? t('portable.failed')
                  : t(`portable.${omittedArtifactReason(status)}`)}
          {' · '}
          {t(
            source === 'pending'
              ? 'portable.filePending'
              : `portable.${source}`,
          )}
          {reason && (
            <>
              {' '}
              ·{' '}
              {reason === 'ownership_unverified' ||
              reason === 'file_changed' ||
              reason === 'cleanup_unconfirmed' ||
              reason === 'recovery_bundle_unavailable'
                ? t(`portable.${reason}`)
                : reason}
            </>
          )}
        </li>
      ))}
    </ul>
  );
}
