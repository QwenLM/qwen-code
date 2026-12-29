import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { DaemonClient, DaemonUpdateStatus } from '@qwen-code/sdk/daemon';
import { ArrowUpCircleIcon, LoaderCircleIcon } from 'lucide-react';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';
import {
  Popover,
  PopoverContent,
  PopoverDescription,
  PopoverTitle,
  PopoverTrigger,
} from '../ui/popover';

interface UpdateControlProps {
  client: Pick<
    DaemonClient,
    'daemonUpdateStatus' | 'prepareDaemonUpdate' | 'restartDaemonForUpdate'
  >;
  collapsed: boolean;
  currentVersion: string;
  onError: (error: unknown, fallback: string) => void;
  onRestarted?: (url: string) => void;
  onDaemonVersionChanged?: (version: string) => void;
  /** Keep background update/restart polling alive when the menu closes. */
  portalContainer?: HTMLElement | null;
  /** Override how long the server may stay unreachable during an update restart. */
  restartUnreachableCapMs?: number;
  /** Increment to trigger an immediate status poll when not restarting. */
  refreshTrigger?: number;
}

function reloadPage(url: string) {
  window.history.replaceState(window.history.state, '', url);
  window.location.reload();
}

// Backstop above the daemon's own staging ceilings. A standalone archive
// download tries OSS and then GitHub sequentially with a five-minute budget
// *each*, the checksum and signature fetches add up to two more minutes, and a
// composite runtime stage can wait up to ten minutes for its cache lock plus
// another two five-minute mirror budgets; managed npm can also retry its
// install once for twenty minutes. One restart can therefore spend about forty
// minutes preparing before activation, plus orderly shutdown. A daemon that
// stays reachable but wedged in `restarting` — a hung activation or process
// replacement — must not leave the control disabled forever with no error, and
// the cap must sit above that whole chain so a slow but progressing update
// never reaches it.
const RESTART_ABSOLUTE_CAP_MS = 60 * 60_000;
const RESTART_UNREACHABLE_CAP_MS = 60_000;
/**
 * Local Managed Agent restarts shut down Java + Harness and may download a new
 * server JAR, take an H2 pre-upgrade backup, and run Flyway migrations before
 * the front door listens again.
 */
export const MANAGED_LOCAL_RESTART_UNREACHABLE_CAP_MS = 180_000;

export function UpdateControl({
  client,
  collapsed,
  currentVersion,
  onError,
  onRestarted = reloadPage,
  onDaemonVersionChanged,
  portalContainer,
  restartUnreachableCapMs = RESTART_UNREACHABLE_CAP_MS,
  refreshTrigger = 0,
}: UpdateControlProps) {
  const { t } = useI18n();
  const [status, setStatus] = useState<DaemonUpdateStatus | null>(null);
  const [adopting, setAdopting] = useState(false);
  const [restarting, setRestarting] = useState<{
    startedAt: number;
    version: string;
    url: string;
  } | null>(null);
  // Giving up must not take the entry with it. A wedged daemon keeps reporting
  // `restarting`, which the render gate below does not display, so without this
  // the user would get one error notification and then no update affordance at
  // all. The flag keeps a retryable entry on screen until the daemon offers a
  // displayable state again or the user clicks.
  const [gaveUp, setGaveUp] = useState(false);
  const [autoPreparePaused, setAutoPreparePaused] = useState(false);
  const restartRequested = useRef(false);
  // Polling starts when the click sets `restarting`, before the restart POST
  // resolves, so the first poll can still observe the pre-click state. Only
  // an acknowledged restart makes a settled state meaningful.
  const restartAcknowledged = useRef(false);
  const prepareErrorPendingRef = useRef(false);
  const autoPreparePausedRef = useRef<string | undefined>(undefined);
  const lastStateRef = useRef<string | undefined>(undefined);
  const observedVersionRef = useRef<string | undefined>(
    currentVersion || undefined,
  );
  const gaveUpRef = useRef(gaveUp);
  gaveUpRef.current = gaveUp;
  const clickedRestartUrlRef = useRef<string | null>(null);
  const triggerCheckRef = useRef<((refresh?: boolean) => void) | null>(null);
  const lastRefreshTriggerRef = useRef(refreshTrigger);
  const restartUnreachableCapMsRef = useRef(restartUnreachableCapMs);
  restartUnreachableCapMsRef.current = restartUnreachableCapMs;
  const clientGeneration = useRef(0);
  const currentVersionRef = useRef(currentVersion);
  currentVersionRef.current = currentVersion;
  const lastNotifiedDaemonVersion = useRef<string | undefined>(undefined);
  const callbacks = useRef({
    onError,
    onRestarted,
    onDaemonVersionChanged,
    t,
  });
  callbacks.current = { onError, onRestarted, onDaemonVersionChanged, t };

  useEffect(() => {
    if (
      currentVersion &&
      lastNotifiedDaemonVersion.current === currentVersion
    ) {
      lastNotifiedDaemonVersion.current = undefined;
    }
  }, [currentVersion]);

  useEffect(() => {
    setStatus(null);
    setAdopting(false);
    setRestarting(null);
    setGaveUp(false);
    setAutoPreparePaused(false);
    restartRequested.current = false;
    restartAcknowledged.current = false;
    prepareErrorPendingRef.current = false;
    autoPreparePausedRef.current = undefined;
    lastStateRef.current = undefined;
    observedVersionRef.current = currentVersionRef.current || undefined;
    lastNotifiedDaemonVersion.current = undefined;
    clickedRestartUrlRef.current = null;
    return () => {
      clientGeneration.current += 1;
    };
  }, [client]);

  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    let inFlight = false;
    let pendingTrigger = false;
    let pendingRefresh = false;
    // The daemon answers while it re-resolves and stages the current latest,
    // which can outlast any fixed deadline measured from the click. Time how
    // long it has been unreachable instead — a daemon that died and never came
    // back is the failure this timeout exists to detect.
    let unreachableSince: number | undefined;
    const check = async (refresh = false) => {
      if (inFlight) {
        pendingTrigger = true;
        pendingRefresh ||= refresh;
        return;
      }
      inFlight = true;
      const retrying = refresh;
      const previousState = lastStateRef.current;
      let delay = restarting !== null ? 2000 : 60_000;
      let failure: unknown;
      let scheduleNext = true;
      try {
        // Sample before the request, not after: this poll may have been started
        // while the restart was still unacknowledged and deliver its pre-restart
        // snapshot afterwards. Reading the ref after the await would treat that
        // stale snapshot as a daemon that settled after restarting.
        const acknowledged = restartAcknowledged.current;
        try {
          let next = await client.daemonUpdateStatus(refresh);
          if (cancelled) {
            scheduleNext = false;
            return;
          }
          unreachableSince = undefined;
          if (restarting !== null) {
            if (
              next.currentVersion &&
              next.currentVersion !== restarting.version
            ) {
              scheduleNext = false;
              callbacks.current.onRestarted(restarting.url);
              return;
            }
            if (next.state === 'error') {
              restartRequested.current = false;
              lastStateRef.current = next.state;
              setStatus(next);
              autoPreparePausedRef.current = next.latestVersion ?? '';
              setAutoPreparePaused(true);
              setRestarting(null);
              setGaveUp(true);
              scheduleNext = false;
              callbacks.current.onError(
                new Error(next.message),
                callbacks.current.t('update.failed'),
              );
              return;
            }
            if (acknowledged && next.state !== 'restarting') {
              // The daemon settled without changing version, so the process
              // replacement did not land on the new build. Nothing further will
              // arrive; waiting for a version change would hang the control.
              restartRequested.current = false;
              restartAcknowledged.current = false;
              lastStateRef.current = next.state;
              // Publish the settled state: leaving the last `restarting` status
              // in place would hide the control entirely instead of handing the
              // user back whatever the daemon now offers.
              setStatus(next);
              setGaveUp(false);
              setRestarting(null);
              scheduleNext = false;
              callbacks.current.onError(
                new Error(callbacks.current.t('update.failed')),
                callbacks.current.t('update.failed'),
              );
              return;
            }
          } else if (next.state === 'available' && next.canInstall) {
            const version = next.latestVersion ?? '';
            const retryingVersion =
              retrying && autoPreparePausedRef.current === version;
            if (
              retryingVersion ||
              autoPreparePausedRef.current === undefined ||
              autoPreparePausedRef.current !== version
            ) {
              if (!retryingVersion) {
                autoPreparePausedRef.current = undefined;
                setAutoPreparePaused(false);
              }
              try {
                next = await client.prepareDaemonUpdate();
                if (cancelled) {
                  scheduleNext = false;
                  return;
                }
                if (next.state === 'error') {
                  autoPreparePausedRef.current = version;
                  setAutoPreparePaused(true);
                } else {
                  autoPreparePausedRef.current = undefined;
                  setAutoPreparePaused(false);
                }
              } catch (error) {
                if (cancelled) {
                  scheduleNext = false;
                  return;
                }
                autoPreparePausedRef.current = version;
                setAutoPreparePaused(true);
                callbacks.current.onError(
                  error,
                  callbacks.current.t('update.failed'),
                );
              }
            }
          }
          if (restarting === null) {
            if (next.state === 'installing') {
              prepareErrorPendingRef.current = true;
              autoPreparePausedRef.current = undefined;
              setAutoPreparePaused(false);
            } else if (next.state === 'error') {
              const shouldReport =
                prepareErrorPendingRef.current ||
                retrying ||
                (next.latestVersion !== undefined && previousState !== 'error');
              if (shouldReport) {
                prepareErrorPendingRef.current = false;
                autoPreparePausedRef.current = next.latestVersion ?? '';
                setAutoPreparePaused(true);
                callbacks.current.onError(
                  new Error(
                    next.message || callbacks.current.t('update.failed'),
                  ),
                  callbacks.current.t('update.failed'),
                );
              }
            } else {
              prepareErrorPendingRef.current = false;
              if (
                next.state === 'ready' ||
                next.state === 'up-to-date' ||
                next.state === 'unavailable'
              ) {
                autoPreparePausedRef.current = undefined;
                setAutoPreparePaused(false);
              }
            }
            lastStateRef.current = next.state;
            if (next.state !== 'error' && next.state !== 'restarting') {
              setGaveUp(false);
            }
            if (next.currentVersion) {
              if (
                observedVersionRef.current &&
                next.currentVersion !== observedVersionRef.current &&
                gaveUpRef.current
              ) {
                observedVersionRef.current = next.currentVersion;
                scheduleNext = false;
                callbacks.current.onRestarted(
                  clickedRestartUrlRef.current ?? window.location.href,
                );
                return;
              }
              observedVersionRef.current = next.currentVersion;
            }
          }
          if (
            restarting === null &&
            next.currentVersion &&
            currentVersionRef.current &&
            next.currentVersion !== currentVersionRef.current &&
            lastNotifiedDaemonVersion.current !== next.currentVersion
          ) {
            lastNotifiedDaemonVersion.current = next.currentVersion;
            callbacks.current.onDaemonVersionChanged?.(next.currentVersion);
          }
          setStatus(next);
          if (next.state === 'installing' || restarting !== null) delay = 2000;
        } catch (error) {
          failure = error;
          unreachableSince ??= Date.now();
          if (retrying) {
            callbacks.current.onError(
              error,
              callbacks.current.t('update.failed'),
            );
          }
        }
        if (cancelled) {
          scheduleNext = false;
          return;
        }
        if (
          restarting !== null &&
          ((unreachableSince !== undefined &&
            Date.now() - unreachableSince >=
              restartUnreachableCapMsRef.current) ||
            Date.now() - restarting.startedAt >= RESTART_ABSOLUTE_CAP_MS)
        ) {
          restartRequested.current = false;
          setRestarting(null);
          // Keep a retryable entry: the daemon may still be reporting
          // `restarting`, which the render gate does not display on its own.
          setGaveUp(true);
          scheduleNext = false;
          callbacks.current.onError(
            failure ?? new Error(callbacks.current.t('update.failed')),
            callbacks.current.t('update.failed'),
          );
          return;
        }
      } finally {
        inFlight = false;
      }
      if (!scheduleNext || cancelled) return;
      if (pendingTrigger) {
        pendingTrigger = false;
        const refreshPending = pendingRefresh;
        pendingRefresh = false;
        void check(refreshPending);
        return;
      }
      clearTimeout(timer);
      timer = setTimeout(() => void check(), delay);
    };
    triggerCheckRef.current = (refresh) => {
      clearTimeout(timer);
      void check(refresh);
    };
    void check();
    return () => {
      cancelled = true;
      triggerCheckRef.current = null;
      clearTimeout(timer);
    };
  }, [client, restarting]);

  useEffect(() => {
    if (refreshTrigger === lastRefreshTriggerRef.current) return;
    lastRefreshTriggerRef.current = refreshTrigger;
    if (restarting === null) {
      triggerCheckRef.current?.();
    }
  }, [refreshTrigger, restarting]);

  const restart = async () => {
    if (restartRequested.current) return;
    restartRequested.current = true;
    restartAcknowledged.current = false;
    setGaveUp(false);
    const generation = clientGeneration.current;
    clickedRestartUrlRef.current = window.location.href;
    setRestarting({
      startedAt: Date.now(),
      version: status?.currentVersion || currentVersion,
      url: window.location.href,
    });
    try {
      await client.restartDaemonForUpdate();
      if (generation !== clientGeneration.current) return;
      restartAcknowledged.current = true;
    } catch (error) {
      if (generation !== clientGeneration.current) return;
      restartRequested.current = false;
      setRestarting(null);
      onError(error, t('update.failed'));
    }
  };

  const adoptRuntime = async () => {
    const generation = clientGeneration.current;
    setAdopting(true);
    try {
      const next = await client.prepareDaemonUpdate({ adoptRuntime: true });
      if (generation !== clientGeneration.current) return;
      if (next.state === 'error') throw new Error(next.message);
      setStatus(next);
      if (next.state === 'installing') {
        prepareErrorPendingRef.current = true;
        triggerCheckRef.current?.();
      }
    } catch (error) {
      if (generation === clientGeneration.current)
        onError(error, t('update.failed'));
    } finally {
      if (generation === clientGeneration.current) setAdopting(false);
    }
  };

  const manual =
    restarting === null &&
    status?.state === 'available' &&
    status.canInstall === false;
  const canAdopt = manual && status.canAdoptRuntime === true;
  const showOptions = manual && (canAdopt || !!status.instructions?.length);
  const canRetry =
    autoPreparePaused &&
    (status?.state === 'error' ||
      (status?.state === 'available' && status.canInstall === true));
  const retryGaveUp = gaveUp && status?.state !== 'ready';
  if (
    status?.state !== 'ready' &&
    restarting === null &&
    !showOptions &&
    !gaveUp &&
    !canRetry
  )
    return null;
  const label = t(restarting !== null ? 'update.restarting' : 'update.button');
  const Icon = restarting !== null ? LoaderCircleIcon : ArrowUpCircleIcon;
  const title =
    restarting !== null
      ? label
      : canRetry || retryGaveUp
        ? t('update.retryTitle', { version: status?.latestVersion || '' })
        : t(
            canAdopt
              ? 'update.adoptTitle'
              : showOptions
                ? 'update.manualTitle'
                : 'update.readyTitle',
            {
              version: status?.latestVersion || '',
            },
          );
  const button = (
    <Button
      type="button"
      variant="secondary"
      className={collapsed ? 'size-8 p-0' : 'h-6 gap-1 px-2 text-xs'}
      title={title}
      aria-label={label}
      disabled={restarting !== null}
      data-web-shell-update
      onClick={
        showOptions
          ? undefined
          : canRetry || retryGaveUp
            ? () => {
                triggerCheckRef.current?.(true);
              }
            : () => void restart()
      }
    >
      <Icon
        size={14}
        strokeWidth={1.5}
        className={restarting !== null ? 'animate-spin' : undefined}
        aria-hidden="true"
      />
      {!collapsed && label}
    </Button>
  );
  const control = showOptions ? (
    <Popover>
      <PopoverTrigger asChild>{button}</PopoverTrigger>
      <PopoverContent
        side="top"
        align="start"
        className="w-80"
        data-web-shell-update-manual
      >
        <PopoverTitle>{title}</PopoverTitle>
        <PopoverDescription>
          {t(canAdopt ? 'update.adoptHint' : 'update.manualHint')}
        </PopoverDescription>
        {canAdopt && (
          <Button
            type="button"
            disabled={adopting}
            onClick={() => void adoptRuntime()}
          >
            {t('update.adoptButton')}
          </Button>
        )}
        {!!status.instructions?.length && (
          <pre className="overflow-x-auto rounded-md bg-muted p-2 font-mono text-xs whitespace-pre-wrap">
            {status.instructions.join('\n')}
          </pre>
        )}
      </PopoverContent>
    </Popover>
  ) : (
    button
  );
  return portalContainer === undefined
    ? control
    : portalContainer
      ? createPortal(control, portalContainer)
      : null;
}
