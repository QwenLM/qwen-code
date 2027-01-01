/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import type { DaemonClient, DaemonUpdateStatus } from '@qwen-code/sdk/daemon';
import { useI18n } from '../../i18n';
import styles from './DaemonUpdateStatusRow.module.css';

export type DaemonUpdateStatusClient = Partial<
  Pick<DaemonClient, 'daemonUpdateStatus' | 'prepareDaemonUpdate'>
>;

interface DaemonUpdateStatusRowProps {
  client?: DaemonUpdateStatusClient;
  currentVersion?: string;
}

type UpdateRowPhase = 'checking' | 'ready' | 'unavailable';

interface UpdateRowState {
  phase: UpdateRowPhase;
  status: DaemonUpdateStatus | null;
  checkFailed: boolean;
}

const INITIAL_STATE: UpdateRowState = {
  phase: 'checking',
  status: null,
  checkFailed: false,
};

function statusVersion(
  status: DaemonUpdateStatus | null,
  fallback?: string,
): string {
  return status?.latestVersion || status?.currentVersion || fallback || '';
}

function isUnsupportedState(status: DaemonUpdateStatus | null): boolean {
  return status?.state === 'unavailable' || status?.state === 'error';
}

// One-shot update status row for the Overview Daemon card. It queries the
// daemon update status once on mount (and on an explicit refresh click) with
// no background polling, leaving the sidebar UpdateControl's own restart flow
// as the single place that replaces the daemon process.
export function DaemonUpdateStatusRow({
  client,
  currentVersion,
}: DaemonUpdateStatusRowProps) {
  if (
    !client ||
    typeof client.daemonUpdateStatus !== 'function' ||
    typeof client.prepareDaemonUpdate !== 'function'
  ) {
    return null;
  }
  return (
    <DaemonUpdateStatusRowInner
      client={client as Required<DaemonUpdateStatusClient>}
      currentVersion={currentVersion}
    />
  );
}

function DaemonUpdateStatusRowInner({
  client,
  currentVersion,
}: {
  client: Required<DaemonUpdateStatusClient>;
  currentVersion?: string;
}) {
  const { t } = useI18n();
  const mountedRef = useRef(true);
  const generationRef = useRef(0);
  const inFlightRef = useRef(false);
  const trackingPrepareRef = useRef(false);
  const startedClientRef = useRef<Required<DaemonUpdateStatusClient> | null>(
    null,
  );
  const [state, setState] = useState<UpdateRowState>(INITIAL_STATE);
  const [preparing, setPreparing] = useState(false);
  const [prepareFailed, setPrepareFailed] = useState(false);
  const [pollTick, setPollTick] = useState(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const runCheck = useCallback(
    async (refresh = false, silent = false) => {
      if (inFlightRef.current) return;
      inFlightRef.current = true;
      const generation = generationRef.current;
      if (!silent) {
        setState((prev) => ({
          ...prev,
          phase: 'checking',
          checkFailed: false,
        }));
      }
      try {
        const next = await client.daemonUpdateStatus(refresh);
        if (!mountedRef.current || generationRef.current !== generation) {
          return;
        }
        if (next.state === 'error') {
          if (trackingPrepareRef.current) setPrepareFailed(true);
          trackingPrepareRef.current = false;
        } else if (next.state !== 'installing') {
          trackingPrepareRef.current = false;
          setPrepareFailed(false);
        }
        setState({
          phase: isUnsupportedState(next) ? 'unavailable' : 'ready',
          status: next,
          checkFailed: false,
        });
      } catch {
        if (!mountedRef.current || generationRef.current !== generation) {
          return;
        }
        setState((prev) =>
          silent && prev.status?.state === 'installing'
            ? prev
            : { phase: 'unavailable', status: null, checkFailed: true },
        );
      } finally {
        if (generationRef.current === generation) {
          inFlightRef.current = false;
        }
      }
    },
    [client],
  );

  useEffect(() => {
    // Guard so StrictMode's mount replay does not issue a duplicate check.
    if (startedClientRef.current === client) return;
    startedClientRef.current = client;
    generationRef.current += 1;
    inFlightRef.current = false;
    trackingPrepareRef.current = false;
    setPreparing(false);
    setPrepareFailed(false);
    setState(INITIAL_STATE);
    void runCheck(false);
  }, [client, runCheck]);

  useEffect(() => {
    if (state.status?.state !== 'installing') return;
    const timer = setTimeout(() => {
      void runCheck(false, true).finally(() => {
        if (mountedRef.current) setPollTick((value) => value + 1);
      });
    }, 2000);
    return () => clearTimeout(timer);
  }, [state.status?.state, pollTick, runCheck]);

  const prepareUpdate = useCallback(async () => {
    if (inFlightRef.current) return;
    inFlightRef.current = true;
    const generation = generationRef.current;
    trackingPrepareRef.current = true;
    setPreparing(true);
    setPrepareFailed(false);
    try {
      const next = await client.prepareDaemonUpdate(
        state.status?.canAdoptRuntime === true
          ? { adoptRuntime: true }
          : undefined,
      );
      if (!mountedRef.current || generationRef.current !== generation) return;
      if (next.state === 'error') {
        setPrepareFailed(true);
        trackingPrepareRef.current = false;
      } else if (next.state !== 'installing') {
        trackingPrepareRef.current = false;
      }
      setState({
        phase: isUnsupportedState(next) ? 'unavailable' : 'ready',
        status: next,
        checkFailed: false,
      });
    } catch {
      if (!mountedRef.current || generationRef.current !== generation) return;
      trackingPrepareRef.current = false;
      setPrepareFailed(true);
    } finally {
      if (generationRef.current === generation) {
        inFlightRef.current = false;
        if (mountedRef.current) setPreparing(false);
      }
    }
  }, [client, state.status?.canAdoptRuntime]);

  const { phase, status, checkFailed } = state;
  const version = statusVersion(status, currentVersion);
  const statusState = status?.state;

  let value: string;
  let muted = false;
  let canPrepare = false;
  if (phase === 'checking') {
    value = t('daemon.update.checking');
    muted = true;
  } else if (phase === 'unavailable') {
    value = t(
      checkFailed ? 'daemon.update.checkFailed' : 'daemon.update.unavailable',
    );
    muted = true;
  } else if (statusState === 'up-to-date') {
    value = t('daemon.update.upToDate', { version });
  } else if (statusState === 'available') {
    if (status?.canInstall) {
      value = t('daemon.update.available', { version });
      canPrepare = true;
    } else if (status?.canAdoptRuntime) {
      value = `${t('update.adoptTitle', { version })} — ${t('update.adoptHint')}`;
      canPrepare = true;
    } else {
      value = t('daemon.update.manual', { version });
    }
  } else if (statusState === 'installing') {
    value = t('daemon.update.installing', { version });
  } else if (statusState === 'ready') {
    value = t('daemon.update.ready', { version });
  } else if (statusState === 'restarting') {
    value = t('daemon.update.restarting');
  } else {
    value = t('daemon.update.unavailable');
    muted = true;
  }

  return (
    <div
      className={styles.updateStatusRow}
      data-daemon-update-status={statusState ?? phase}
    >
      <span className={styles.updateStatusLabel}>
        {t('daemon.update.label')}
      </span>
      <span
        className={
          muted
            ? `${styles.updateStatusValue} ${styles.updateStatusValueMuted}`
            : styles.updateStatusValue
        }
      >
        {value}
      </span>
      {prepareFailed && (
        <span
          className={styles.updateStatusValue}
          role="alert"
          data-daemon-update-error=""
        >
          {t('update.failed')}
        </span>
      )}
      <span className={styles.updateStatusActions}>
        {canPrepare && (
          <button
            type="button"
            className={styles.updateStatusAction}
            disabled={preparing || phase === 'checking'}
            data-daemon-update-prepare=""
            title={status?.canAdoptRuntime ? t('update.adoptHint') : undefined}
            onClick={() => void prepareUpdate()}
          >
            {preparing
              ? t('daemon.update.preparing')
              : status?.canAdoptRuntime
                ? t('update.adoptButton')
                : t('daemon.update.prepare')}
          </button>
        )}
        <button
          type="button"
          className={styles.updateStatusAction}
          disabled={phase === 'checking' || preparing}
          data-daemon-update-check=""
          onClick={() => void runCheck(true)}
        >
          {t('daemon.update.check')}
        </button>
      </span>
    </div>
  );
}
