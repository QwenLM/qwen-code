/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { useI18n } from '../../i18n';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import { Textarea } from '../ui/textarea';
import {
  formatWorkerVersionLabel,
  normalizeWorkerDisplayVersion,
} from './compute-nodes/personal-worker-workspace-meta';
import { compareSemver } from '../client-version-mismatch';

interface WorkerStatus {
  paired: boolean;
  running: boolean;
  enabled: boolean;
  serverUrl?: string;
  gatewayState?:
    | 'connecting'
    | 'online'
    | 'reconnecting'
    | 'offline'
    | 'unknown';
  lastGatewayAckAt?: number;
  allowedRoots?: string[];
  allowShell?: boolean;
  cliVersion?: string;
  runningVersion?: string;
}

type PairDraft = Pick<WorkerStatus, 'serverUrl' | 'allowedRoots'>;
const path = '/managed/local/worker';
const ackLifetimeMs = 45_000;
const requestTimeoutMs = 60_000;

function gatewayLabel(
  { running, gatewayState, lastGatewayAckAt }: WorkerStatus,
  t: ReturnType<typeof useI18n>['t'],
) {
  if (gatewayState === 'offline')
    return t('managedLocalOps.worker.gatewayOffline');
  if (running && gatewayState === 'connecting')
    return t('managedLocalOps.worker.connecting');
  if (running && gatewayState === 'reconnecting')
    return t('managedLocalOps.worker.reconnecting');
  if (
    running &&
    gatewayState === 'online' &&
    typeof lastGatewayAckAt === 'number'
  ) {
    const age = Date.now() - lastGatewayAckAt;
    if (age >= 0 && age < ackLifetimeMs)
      return t('managedLocalOps.worker.gatewayOnline');
  }
  return t('managedLocalOps.worker.gatewayUnverified');
}

export function ManagedLocalWorkerCard({
  request,
}: {
  request: (path: string, init?: RequestInit) => Promise<Response>;
}) {
  const { t } = useI18n();
  const [status, setStatus] = useState<WorkerStatus>();
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState<string>();
  const [draft, setDraft] = useState<PairDraft>();
  const sharingNotice = t('managedLocalOps.worker.sharingNotice');

  const run = useCallback(
    async (
      action?: 'pair' | 'start' | 'stop' | 'disconnect',
      body = {},
      {
        signal,
        rePair,
        poll,
      }: { signal?: AbortSignal; rePair?: PairDraft; poll?: boolean } = {},
    ) => {
      if (!poll) {
        setBusy(true);
        setError(undefined);
      }
      const requestController = new AbortController();
      const abortFromCaller = () => requestController.abort();
      if (signal?.aborted) requestController.abort();
      else signal?.addEventListener('abort', abortFromCaller, { once: true });
      const requestTimer = window.setTimeout(
        () => requestController.abort(),
        requestTimeoutMs,
      );
      try {
        const response = await request(action ? `${path}/${action}` : path, {
          mode: 'same-origin',
          cache: 'no-store',
          redirect: 'error',
          signal: requestController.signal,
          ...(action
            ? {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body),
              }
            : { method: 'GET' }),
        });
        if (!action && response.status === 404) {
          if (!signal?.aborted) setStatus(undefined);
          return;
        }
        if (!response.ok) {
          if (action === 'pair' && response.status === 400) {
            const failure = await response.json().catch(() => null);
            if (failure?.error === 'invalid_worker_pairing') {
              setError(t('managedLocalOps.worker.invalidPairing'));
              return;
            }
          }
          throw new Error();
        }
        const next: WorkerStatus = await response.json();
        if (
          typeof next.paired !== 'boolean' ||
          typeof next.running !== 'boolean' ||
          typeof next.enabled !== 'boolean'
        )
          throw new Error();
        if (!signal?.aborted) {
          if (
            next.lastGatewayAckAt !== undefined &&
            next.lastGatewayAckAt > Date.now()
          )
            delete next.lastGatewayAckAt;
          setStatus(next);
          if (action === 'disconnect' || next.paired)
            setDraft(next.paired ? undefined : rePair);
        }
      } catch {
        if (signal?.aborted) return;
        setStatus(
          (current) => current && { ...current, gatewayState: 'unknown' },
        );
        if (!poll)
          setError(
            action === 'pair'
              ? t('managedLocalOps.worker.pairFailed')
              : t('managedLocalOps.worker.requestFailed'),
          );
      } finally {
        window.clearTimeout(requestTimer);
        signal?.removeEventListener('abort', abortFromCaller);
        if (!poll && !signal?.aborted) setBusy(false);
      }
    },
    [request, t],
  );

  useEffect(() => {
    const controller = new AbortController();
    void run(undefined, {}, { signal: controller.signal });
    return () => controller.abort();
  }, [run]);

  useEffect(() => {
    if (busy || !status?.running) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void run(undefined, {}, { signal: controller.signal, poll: true });
    }, 5_000);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [busy, run, status]);

  useEffect(() => {
    const ack = status?.lastGatewayAckAt;
    if (
      !status?.running ||
      status.gatewayState !== 'online' ||
      typeof ack !== 'number'
    )
      return;
    const remaining = ack + ackLifetimeMs - Date.now();
    if (remaining > ackLifetimeMs) return;
    const timer = window.setTimeout(
      () => {
        setStatus((current) =>
          current === status
            ? { ...current, gatewayState: 'unknown' }
            : current,
        );
      },
      Math.max(0, remaining),
    );
    return () => window.clearTimeout(timer);
  }, [status]);

  function pair(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    const allowedRoots = String(data.get('roots'))
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);
    const token = String(data.get('token')).trim();
    if (!token) {
      setError(t('managedLocalOps.worker.tokenRequired'));
      return;
    }
    if (
      allowedRoots.length > 32 ||
      !allowedRoots.length ||
      allowedRoots.some((root) => !/^(?:\/|[a-z]:[\\/]|\\\\)/i.test(root))
    ) {
      setError(t('managedLocalOps.worker.rootsInvalid'));
      return;
    }
    form.querySelector<HTMLInputElement>('[name="token"]')!.value = '';
    void run('pair', {
      serverUrl: String(data.get('serverUrl')).trim(),
      token,
      allowedRoots,
      allowShell: data.has('shell'),
    });
  }

  if (!status && !busy && !error) return null;
  const title = t('managedLocalOps.worker.title');
  const cliVersion = normalizeWorkerDisplayVersion(status?.cliVersion);
  const runningVersion = normalizeWorkerDisplayVersion(status?.runningVersion);
  const displayVersion = status?.running
    ? (runningVersion ?? cliVersion)
    : cliVersion;
  const displayLabel = formatWorkerVersionLabel(displayVersion);
  // Compare semantics, not raw strings, so `0.36.0+build` vs `0.36.0` (or a
  // leading `v`) does not demand a restart that can never clear the hint.
  const versionsDiffer =
    runningVersion && cliVersion
      ? runningVersion !== cliVersion
        ? compareSemver(runningVersion, cliVersion) !== 0
        : false
      : false;
  const restartTargetLabel =
    status?.running && versionsDiffer
      ? formatWorkerVersionLabel(cliVersion)
      : undefined;
  return (
    <section
      aria-label={title}
      aria-busy={busy}
      className="grid min-w-0 gap-2 rounded-lg border border-border p-3 text-sm [overflow-wrap:anywhere]"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <strong>{title}</strong>
          {displayVersion && displayLabel && (
            <Badge
              variant="outline"
              title={displayLabel}
              className="h-auto min-h-5 max-w-full whitespace-normal font-mono tabular-nums [overflow-wrap:anywhere]"
              data-managed-local-worker-version={displayVersion}
            >
              <bdi dir="ltr">{displayLabel}</bdi>
            </Badge>
          )}
        </div>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={busy}
          onClick={() => void run()}
        >
          {busy ? t('managedLocalOps.loading') : t('managedLocalOps.refresh')}
        </Button>
      </div>
      {error && (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      )}
      {status?.paired ? (
        <>
          <p>{status.serverUrl}</p>
          <p role="status">
            {status.running
              ? t('managedLocalOps.worker.processRunning')
              : t('managedLocalOps.worker.processStopped')}{' '}
            ·{' '}
            {status.enabled
              ? t('managedLocalOps.worker.autoStartOn')
              : t('managedLocalOps.worker.autoStartOff')}{' '}
            · {gatewayLabel(status, t)}
            {status.enabled && !status.running && (
              <span className="block">
                {t('managedLocalOps.worker.exitedHint')}
              </span>
            )}
            {restartTargetLabel && (
              <span
                className="block text-[var(--warning-color)]"
                data-managed-local-worker-restart-required="true"
              >
                {t('managedLocalOps.worker.restartToApplyVersion', {
                  version: restartTargetLabel,
                })}
              </span>
            )}
          </p>
          <p>{t('managedLocalOps.worker.allowedRoots')}: </p>
          <ul className="grid min-w-0 gap-1">
            {status.allowedRoots?.map((root) => (
              <li key={root}>
                <code>{root}</code>
              </li>
            ))}
          </ul>
          <p>
            {t('managedLocalOps.worker.shell')}:{' '}
            {status.allowShell
              ? t('managedLocalOps.worker.shellAllowed')
              : t('managedLocalOps.worker.shellDenied')}
          </p>
          <p>{sharingNotice}</p>
          <p className="text-muted-foreground">
            {t('managedLocalOps.worker.lifecycleNote')}
          </p>
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              disabled={busy || status.running}
              onClick={() => void run('start')}
            >
              {t('managedLocalOps.worker.start')}
            </Button>
            <Button
              type="button"
              variant="outline"
              disabled={busy || (!status.running && !status.enabled)}
              onClick={() => void run('stop')}
            >
              {t('managedLocalOps.worker.stop')}
            </Button>
            <Button
              type="button"
              variant="destructive"
              disabled={busy}
              onClick={() => {
                if (
                  window.confirm(t('managedLocalOps.worker.disconnectConfirm'))
                )
                  void run('disconnect');
              }}
            >
              {t('managedLocalOps.worker.disconnect')}
            </Button>
            <Button
              type="button"
              variant="outline"
              disabled={busy}
              onClick={() => {
                if (
                  window.confirm(t('managedLocalOps.worker.pairAgainConfirm'))
                ) {
                  const { serverUrl, allowedRoots } = status;
                  void run(
                    'disconnect',
                    {},
                    { rePair: { serverUrl, allowedRoots } },
                  );
                }
              }}
            >
              {t('managedLocalOps.worker.pairAgain')}
            </Button>
          </div>
        </>
      ) : (
        (status || error) && (
          <details open={draft ? true : undefined}>
            <summary className="cursor-pointer">
              {t('managedLocalOps.worker.pairSummary')}
            </summary>
            <form onSubmit={pair} autoComplete="off">
              <fieldset disabled={busy} className="mt-2 grid min-w-0 gap-2">
                <p>{t('managedLocalOps.worker.pairNotice')}</p>
                <p>{sharingNotice}</p>
                <label>
                  {t('managedLocalOps.worker.gatewayUrl')}
                  <Input
                    required
                    type="url"
                    name="serverUrl"
                    defaultValue={draft?.serverUrl}
                  />
                </label>
                <label>
                  {t('managedLocalOps.worker.enrollmentToken')}
                  <Input
                    required
                    type="password"
                    autoComplete="new-password"
                    name="token"
                  />
                </label>
                <label>
                  {t('managedLocalOps.worker.allowedDirs')}
                  <Textarea
                    required
                    name="roots"
                    defaultValue={draft?.allowedRoots?.join('\n')}
                  />
                  <span className="text-muted-foreground">
                    {t('managedLocalOps.worker.allowedDirsHint')}
                  </span>
                </label>
                <label>
                  <input type="checkbox" name="shell" />{' '}
                  {t('managedLocalOps.worker.allowShell')}
                </label>
                <Button type="submit" className="justify-self-start">
                  {t('managedLocalOps.worker.pair')}
                </Button>
              </fieldset>
            </form>
          </details>
        )
      )}
    </section>
  );
}
