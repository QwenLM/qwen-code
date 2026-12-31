/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useRef, useState } from 'react';
import { Loader2Icon, SquareIcon } from 'lucide-react';
import {
  DaemonHttpError,
  type DaemonRuntimeStopOption,
  type DaemonRuntimeStopOptions,
  type DaemonRuntimeStopRequest,
  type DaemonWorkspaceRuntimeStopResult,
} from '@qwen-code/sdk/daemon';
import { isRecord } from '../../../daemon/session/httpErrors';
import { useI18n } from '../../../i18n';
import { enumLabel } from '../daemon-status-ui';
import { formatActionError } from './daemon-ops-actions';
import styles from './WorkspaceRuntimeStopAction.module.css';

export interface DaemonWorkspaceRuntimeStopClient {
  runtimeStopOptions?: () => Promise<DaemonRuntimeStopOptions>;
  workspaceById?: (workspaceId: string) => {
    stopRuntime?: (
      confirmation: DaemonRuntimeStopRequest,
    ) => Promise<DaemonWorkspaceRuntimeStopResult>;
  };
}

export interface WorkspaceRuntimeStopActionProps {
  workspaceId: string;
  primary: boolean;
  trusted: boolean;
  client?: DaemonWorkspaceRuntimeStopClient;
  onStopped?: () => void;
}

type StopPhase =
  | { kind: 'idle' }
  | { kind: 'checking' }
  | { kind: 'ready'; candidate: DaemonRuntimeStopOption }
  | { kind: 'stopping'; candidate: DaemonRuntimeStopOption }
  | { kind: 'notFound' }
  | { kind: 'conflict'; message: string }
  | { kind: 'error'; message: string };

type StopNotice = { tone: 'ok'; text: string } | { tone: 'warn'; text: string };

const CONFLICT_ERROR_CODES = new Set([
  'workspace_runtime_stop_stale',
  'workspace_runtime_stop_blocked',
  'invalid_runtime_stop_confirmation',
]);

const TERMINAL_INCOMPLETE_ERROR_CODES = new Set([
  'workspace_runtime_stop_incomplete',
  'workspace_runtime_stop_in_progress',
  'workspace_runtime_stop_failed',
]);

function isUnsupportedStopError(
  error: unknown,
  code: string | undefined,
): boolean {
  if (code === 'workspace_runtime_stop_not_supported') return true;
  if (!(error instanceof DaemonHttpError)) return false;
  if (error.status === 501) return true;
  // Daemons predating the runtime-stop routes reply HTTP 404 without a
  // workspace-not-found code; distinguish route absence from missing workspace.
  return error.status === 404 && code !== 'workspace_not_found';
}

function extractHttpErrorCode(error: unknown): string | undefined {
  if (error instanceof DaemonHttpError && isRecord(error.body)) {
    const code = error.body['code'];
    return typeof code === 'string' ? code : undefined;
  }
  return undefined;
}

export function WorkspaceRuntimeStopAction({
  workspaceId,
  primary,
  trusted,
  client,
  onStopped,
}: WorkspaceRuntimeStopActionProps) {
  const { t } = useI18n();
  const [phase, setPhase] = useState<StopPhase>({ kind: 'idle' });
  const [notice, setNotice] = useState<StopNotice | null>(null);

  const mountedRef = useRef(true);
  const inFlightRef = useRef(false);
  const generationRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    generationRef.current += 1;
    inFlightRef.current = false;
    setPhase({ kind: 'idle' });
    setNotice(null);
  }, [workspaceId, client]);

  if (
    primary ||
    !trusted ||
    !workspaceId.trim() ||
    !client ||
    typeof client.runtimeStopOptions !== 'function' ||
    typeof client.workspaceById !== 'function'
  ) {
    return null;
  }

  const runPreflight = () => {
    if (inFlightRef.current) return;
    if (typeof client.runtimeStopOptions !== 'function') return;

    inFlightRef.current = true;
    const gen = ++generationRef.current;
    setNotice(null);
    setPhase({ kind: 'checking' });

    void (async () => {
      try {
        const options = await client.runtimeStopOptions!();
        if (!mountedRef.current || generationRef.current !== gen) return;
        const match = options.workspaces.find(
          (entry) => entry.workspaceId === workspaceId,
        );
        if (!match) {
          setPhase({ kind: 'notFound' });
          return;
        }
        setPhase({ kind: 'ready', candidate: match });
      } catch (error: unknown) {
        if (!mountedRef.current || generationRef.current !== gen) return;
        const code = extractHttpErrorCode(error);
        const unsupported = isUnsupportedStopError(error, code);
        setPhase({
          kind: 'error',
          message: unsupported
            ? t('daemonOps.workspaceStop.unsupported')
            : t('daemonOps.workspaceStop.preflightFailed', {
                error: formatActionError(error),
              }),
        });
      } finally {
        if (generationRef.current === gen) {
          inFlightRef.current = false;
        }
      }
    })();
  };

  const confirmStop = (candidate: DaemonRuntimeStopOption) => {
    if (inFlightRef.current) return;
    if (!candidate.canStop || !candidate.channelId || !candidate.stopToken) {
      return;
    }
    if (typeof client.workspaceById !== 'function') return;

    inFlightRef.current = true;
    const gen = ++generationRef.current;
    setNotice(null);
    setPhase({ kind: 'stopping', candidate });

    const confirmation: DaemonRuntimeStopRequest = {
      confirmInterruptions: true,
      expectedChannelId: candidate.channelId,
      expectedRuntimeEpoch: candidate.runtimeEpoch,
      expectedStopToken: candidate.stopToken,
      expectedSessionIds: candidate.sessions.map((s) => s.sessionId),
    };

    void (async () => {
      try {
        const wsClient = client.workspaceById!(workspaceId);
        if (typeof wsClient.stopRuntime !== 'function') {
          if (!mountedRef.current || generationRef.current !== gen) return;
          setPhase({
            kind: 'error',
            message: t('daemonOps.workspaceStop.unsupported'),
          });
          return;
        }
        const result = await wsClient.stopRuntime(confirmation);
        if (!mountedRef.current || generationRef.current !== gen) return;
        if (result.state === 'stopped') {
          const baseText = t('daemonOps.workspaceStop.stopped', {
            count: result.closedSessionIds.length,
          });
          setNotice({
            tone: 'ok',
            text: result.error ? `${baseText} (${result.error})` : baseText,
          });
          setPhase({ kind: 'idle' });
          onStopped?.();
          return;
        }
        setNotice({
          tone: 'warn',
          text: t('daemonOps.workspaceStop.incomplete', {
            error: result.error ?? result.state,
          }),
        });
        setPhase({ kind: 'idle' });
        if (result.state === 'incomplete' || result.state === 'stopping') {
          onStopped?.();
        }
      } catch (error: unknown) {
        if (!mountedRef.current || generationRef.current !== gen) return;
        const code = extractHttpErrorCode(error);
        const rawMessage = formatActionError(error);
        // Terminal non-2xx outcomes (`incomplete` 409, `in_progress`/`failed` 503)
        // must be checked before the generic HTTP 409 stale-preview branch so
        // partial progress or an active stop is not misreported as a stale preview.
        if (code !== undefined && TERMINAL_INCOMPLETE_ERROR_CODES.has(code)) {
          setPhase({
            kind: 'error',
            message: t('daemonOps.workspaceStop.incomplete', {
              error: rawMessage,
            }),
          });
          if (
            code === 'workspace_runtime_stop_incomplete' ||
            code === 'workspace_runtime_stop_in_progress'
          ) {
            onStopped?.();
          }
          return;
        }
        if (
          (error instanceof DaemonHttpError && error.status === 409) ||
          (code !== undefined && CONFLICT_ERROR_CODES.has(code))
        ) {
          setPhase({
            kind: 'conflict',
            message: t('daemonOps.workspaceStop.staleConflict', {
              error: rawMessage,
            }),
          });
          return;
        }
        if (isUnsupportedStopError(error, code)) {
          setPhase({
            kind: 'error',
            message: t('daemonOps.workspaceStop.unsupported'),
          });
          return;
        }
        setPhase({
          kind: 'error',
          message: t('daemonOps.workspaceStop.failed', { error: rawMessage }),
        });
      } finally {
        if (generationRef.current === gen) {
          inFlightRef.current = false;
        }
      }
    })();
  };

  const dismiss = () => {
    generationRef.current += 1;
    inFlightRef.current = false;
    setPhase({ kind: 'idle' });
  };

  const renderTrigger = (busy: boolean) => (
    <div className={styles.actionRow}>
      <button
        type="button"
        className={`${styles.button} ${styles.buttonDanger}`}
        disabled={busy}
        data-workspace-stop-trigger={workspaceId}
        onClick={runPreflight}
      >
        {busy ? (
          <Loader2Icon size={12} className={styles.spin} aria-hidden="true" />
        ) : (
          <SquareIcon size={11} aria-hidden="true" />
        )}
        <span>
          {busy
            ? t('daemonOps.workspaceStop.checking')
            : t('daemonOps.workspaceStop.trigger')}
        </span>
      </button>
    </div>
  );

  if (phase.kind === 'idle' || phase.kind === 'checking') {
    return (
      <div className={styles.actionWrap}>
        {renderTrigger(phase.kind === 'checking')}
        {notice && (
          <div
            role="status"
            className={
              notice.tone === 'ok' ? styles.feedbackOk : styles.feedbackWarn
            }
          >
            {notice.text}
          </div>
        )}
      </div>
    );
  }

  if (phase.kind === 'ready' || phase.kind === 'stopping') {
    const { candidate } = phase;
    const stopping = phase.kind === 'stopping';
    const canConfirm =
      candidate.canStop &&
      Boolean(candidate.channelId) &&
      Boolean(candidate.stopToken);
    const blockedReasons =
      candidate.blockedReasons.length > 0
        ? candidate.blockedReasons.map((reason) =>
            enumLabel(t, 'capacityChoice.blocked', reason),
          )
        : !canConfirm
          ? [t('capacityChoice.blocked.unsupported')]
          : [];

    return (
      <div className={styles.actionWrap}>
        <div
          role="region"
          className={styles.confirmPanel}
          data-workspace-stop-panel={workspaceId}
        >
          {canConfirm ? (
            <div className={styles.confirmSummary}>
              {t('daemonOps.workspaceStop.confirmSummary', {
                count: candidate.sessions.length,
              })}
            </div>
          ) : (
            <>
              <div className={styles.confirmSummary}>
                {t('daemonOps.workspaceStop.blockedTitle')}
              </div>
              <ul className={styles.blockerList}>
                {blockedReasons.map((reason) => (
                  <li key={reason}>{reason}</li>
                ))}
              </ul>
            </>
          )}

          {candidate.sessions.length > 0 && (
            <ul className={styles.sessionList}>
              {candidate.sessions.map((session) => {
                const tags = [
                  session.hasActivePrompt ? t('capacityChoice.running') : null,
                  session.queuedPrompts > 0
                    ? t('capacityChoice.queued', {
                        count: session.queuedPrompts,
                      })
                    : null,
                  session.isWaitingForPermission ||
                  session.isWaitingForUserQuestion
                    ? t('capacityChoice.waiting')
                    : null,
                  session.hasRunningBackgroundTasks !== false
                    ? t(
                        session.hasRunningBackgroundTasks
                          ? 'capacityChoice.background'
                          : 'capacityChoice.backgroundUnknown',
                      )
                    : null,
                ].filter(Boolean);
                return (
                  <li key={session.sessionId}>
                    <bdi>{session.displayName || session.sessionId}</bdi>
                    {tags.length > 0 ? ` · ${tags.join(' · ')}` : ''}
                  </li>
                );
              })}
            </ul>
          )}

          <div className={styles.actionRow}>
            <button
              type="button"
              className={`${styles.button} ${styles.buttonDanger}`}
              disabled={stopping || !canConfirm}
              data-workspace-stop-confirm={workspaceId}
              onClick={() => confirmStop(candidate)}
            >
              {stopping && (
                <Loader2Icon
                  size={12}
                  className={styles.spin}
                  aria-hidden="true"
                />
              )}
              <span>
                {stopping
                  ? t('daemonOps.workspaceStop.stopping')
                  : t('daemonOps.workspaceStop.confirm')}
              </span>
            </button>
            <button
              type="button"
              className={styles.button}
              disabled={stopping}
              data-workspace-stop-recheck={workspaceId}
              onClick={runPreflight}
            >
              {t('daemonOps.workspaceStop.recheck')}
            </button>
            <button
              type="button"
              className={styles.button}
              disabled={stopping}
              data-workspace-stop-cancel={workspaceId}
              onClick={dismiss}
            >
              {t('daemonOps.workspaceStop.cancel')}
            </button>
          </div>
        </div>
      </div>
    );
  }

  const message =
    phase.kind === 'notFound'
      ? t('daemonOps.workspaceStop.notFound')
      : phase.message;

  return (
    <div className={styles.actionWrap}>
      <div
        role={phase.kind === 'notFound' ? 'status' : 'alert'}
        className={
          phase.kind === 'notFound' ? styles.feedbackWarn : styles.feedbackError
        }
        data-workspace-stop-error={workspaceId}
      >
        {message}
      </div>
      <div className={styles.actionRow}>
        <button
          type="button"
          className={styles.button}
          data-workspace-stop-recheck={workspaceId}
          onClick={runPreflight}
        >
          {t('daemonOps.workspaceStop.recheck')}
        </button>
        <button
          type="button"
          className={styles.button}
          data-workspace-stop-cancel={workspaceId}
          onClick={dismiss}
        >
          {t('daemonOps.workspaceStop.cancel')}
        </button>
      </div>
    </div>
  );
}
