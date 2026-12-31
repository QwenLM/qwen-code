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
  /** Parent visibility probe so menu triggers can omit an empty update section. */
  onVisibilityChange?: (visible: boolean) => void;
}

function reloadPage(url: string) {
  window.history.replaceState(window.history.state, '', url);
  window.location.reload();
}

// Backstop above the daemon's own staging ceilings. Those are larger than a
// single timeout constant suggests: a standalone archive download tries OSS
// and then GitHub sequentially with a five-minute budget *each*, and the
// checksum and signature fetches add up to two more minutes, so one restage
// can spend about twelve minutes downloading and verifying before activation;
// the managed npm child is capped at ten. A daemon that stays reachable but
// wedged in `restarting` — a hung activation or process replacement — must not
// leave the control disabled forever with no error, and the cap must stay far
// enough above that real chain that a slow but progressing update never
// reaches it.
const RESTART_ABSOLUTE_CAP_MS = 20 * 60_000;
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
  onVisibilityChange,
}: UpdateControlProps) {
  const { t } = useI18n();
  const [status, setStatus] = useState<DaemonUpdateStatus | null>(null);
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
  const restartRequested = useRef(false);
  // Polling starts when the click sets `restarting`, before the restart POST
  // resolves, so the first poll can still observe the pre-click state. Only
  // an acknowledged restart makes a settled state meaningful.
  const restartAcknowledged = useRef(false);
  const triggerCheckRef = useRef<(() => void) | null>(null);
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
  const onVisibilityChangeRef = useRef(onVisibilityChange);
  onVisibilityChangeRef.current = onVisibilityChange;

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
    setRestarting(null);
    setGaveUp(false);
    restartRequested.current = false;
    restartAcknowledged.current = false;
    lastNotifiedDaemonVersion.current = undefined;
    return () => {
      clientGeneration.current += 1;
    };
  }, [client]);

  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    let inFlight = false;
    let pendingTrigger = false;
    // The daemon answers while it re-resolves and stages the current latest,
    // which can outlast any fixed deadline measured from the click. Time how
    // long it has been unreachable instead — a daemon that died and never came
    // back is the failure this timeout exists to detect.
    let unreachableSince: number | undefined;
    const check = async () => {
      if (inFlight) {
        pendingTrigger = true;
        return;
      }
      inFlight = true;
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
          let next = await client.daemonUpdateStatus();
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
            next = await client.prepareDaemonUpdate();
            if (cancelled) {
              scheduleNext = false;
              return;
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
          if (
            next.state !== 'restarting' &&
            next.state !== 'installing' &&
            next.state !== 'error'
          ) {
            setGaveUp(false);
          }
          if (next.state === 'installing' || restarting !== null) delay = 2000;
        } catch (error) {
          failure = error;
          unreachableSince ??= Date.now();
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
        void check();
        return;
      }
      clearTimeout(timer);
      timer = setTimeout(() => void check(), delay);
    };
    triggerCheckRef.current = () => {
      clearTimeout(timer);
      void check();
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
      restartAcknowledged.current = false;
      setRestarting(null);
      setGaveUp(true);
      onError(error, t('update.failed'));
    }
  };

  const manualInstructions =
    restarting === null &&
    status?.state === 'available' &&
    !status.canInstall &&
    status.instructions?.length
      ? status.instructions
      : undefined;
  const visible =
    status?.state === 'ready' ||
    restarting !== null ||
    Boolean(manualInstructions) ||
    (gaveUp &&
      status?.state !== 'available' &&
      status?.state !== 'installing' &&
      status?.state !== 'up-to-date' &&
      status?.state !== 'unavailable');
  useEffect(() => {
    onVisibilityChangeRef.current?.(visible);
  }, [visible]);
  useEffect(
    () => () => {
      onVisibilityChangeRef.current?.(false);
    },
    [],
  );
  if (!visible) return null;
  const label = t(restarting !== null ? 'update.restarting' : 'update.button');
  const Icon = restarting !== null ? LoaderCircleIcon : ArrowUpCircleIcon;
  const title =
    restarting !== null
      ? label
      : t(manualInstructions ? 'update.manualTitle' : 'update.readyTitle', {
          version: status?.latestVersion || '',
        });
  const button = (
    <Button
      type="button"
      variant="secondary"
      className={collapsed ? 'size-8 p-0' : 'h-6 gap-1 px-2 text-xs'}
      title={title}
      aria-label={label}
      disabled={restarting !== null}
      data-web-shell-update
      onClick={manualInstructions ? undefined : () => void restart()}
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
  const control = manualInstructions ? (
    <Popover>
      <PopoverTrigger asChild>{button}</PopoverTrigger>
      <PopoverContent
        side="top"
        align="start"
        className="w-80"
        data-web-shell-update-manual
      >
        <PopoverTitle>{title}</PopoverTitle>
        <PopoverDescription>{t('update.manualHint')}</PopoverDescription>
        <pre className="overflow-x-auto rounded-md bg-muted p-2 font-mono text-xs whitespace-pre-wrap">
          {manualInstructions.join('\n')}
        </pre>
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
