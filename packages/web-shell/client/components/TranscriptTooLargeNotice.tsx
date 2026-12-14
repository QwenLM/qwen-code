/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertCircleIcon,
  ArchiveIcon,
  CheckIcon,
  CopyIcon,
  RefreshCwIcon,
} from 'lucide-react';
import { useI18n } from '../i18n';
import { useOptionalDaemonActions } from '../daemon/session/DaemonSessionProvider';
import type { DaemonConnectionState } from '../daemon/session/types';
import { useOptionalDaemonWorkspace } from '../daemon/workspace/DaemonWorkspaceProvider';
import { supportsSessionTranscriptCompact } from '../daemon/chat-capabilities';
import {
  compactAndReloadSession,
  formatTranscriptBytes,
} from '../daemon/session/transcript-too-large';
import { Alert, AlertDescription, AlertTitle } from './ui/alert';
import { Button } from './ui/button';
import { Spinner } from './ui/spinner';

type RecoveryPhase =
  | 'idle'
  | 'compacting'
  | 'compacted'
  | 'already_compact'
  | 'busy'
  | 'not_found'
  | 'error';

const COMPACT_FEEDBACK_HOLD_MS = 900;

/**
 * Recovery card for a terminal `413 transcript_too_large`. Renders only while
 * the connection carries structured transcript-too-large state; a successful
 * load/switch clears that state and unmounts the card. The connection is passed
 * in by the mounting surface; actions and workspace are read from optional
 * contexts so the card degrades gracefully outside a live session provider.
 */
export function TranscriptTooLargeNotice({
  connection,
}: {
  connection: DaemonConnectionState;
}) {
  const { t } = useI18n();
  const actions = useOptionalDaemonActions();
  const workspace = useOptionalDaemonWorkspace();
  const info = connection.transcriptTooLarge;

  const [phase, setPhase] = useState<RecoveryPhase>('idle');
  const [feedback, setFeedback] = useState<{ before: string; after: string }>();
  const [errorMessage, setErrorMessage] = useState<string>();
  const [copied, setCopied] = useState(false);

  const sessionId = info?.sessionId;
  const workspaceCwd = connection.workspaceCwd ?? workspace?.workspaceCwd;
  const baseUrl = workspace?.baseUrl;
  const compactSupported = supportsSessionTranscriptCompact(
    connection.capabilities,
  );
  // Compaction is only offered for deterministic oversized snapshots: a
  // retryable (memory-pressure) or replay-dimension failure is not something
  // lossless compaction resolves, and a missing sessionId cannot be targeted.
  const offerCompact =
    compactSupported &&
    info?.retryable !== true &&
    info?.dimension !== 'replay' &&
    Boolean(sessionId) &&
    Boolean(baseUrl);

  const reload = useCallback(() => {
    if (!sessionId || !actions) return Promise.resolve();
    return actions.loadSession(sessionId, {
      workspaceCwd,
      sessionContext: connection.sessionContext,
    });
  }, [actions, sessionId, workspaceCwd, connection.sessionContext]);

  // Hold the before/after feedback on screen briefly so the result is readable
  // before the reopen clears this card; an immediate reload would unmount it
  // before the user ever sees the compaction outcome. The timer is cancelled on
  // unmount so switching away mid-hold cannot stray-reload the old session.
  const holdTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  const aliveRef = useRef(true);
  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      if (holdTimerRef.current !== undefined) {
        clearTimeout(holdTimerRef.current);
      }
    };
  }, []);
  const reloadAfterFeedback = useCallback(async () => {
    await new Promise<void>((resolve) => {
      holdTimerRef.current = setTimeout(resolve, COMPACT_FEEDBACK_HOLD_MS);
    });
    // A compact request can resolve after the card unmounts (session switch
    // mid-flight); do not stray-reload the session the user already left.
    if (!aliveRef.current) return;
    return reload();
  }, [reload]);

  const handleCompact = useCallback(async () => {
    if (!sessionId || !baseUrl || phase === 'compacting') return;
    setPhase('compacting');
    setErrorMessage(undefined);
    const outcome = await compactAndReloadSession({
      baseUrl,
      token: workspace?.token,
      client: workspace?.client,
      sessionId,
      workspaceCwd,
      onCompacted: (data) => {
        setFeedback({
          before: formatTranscriptBytes(data.beforeBytes),
          after: formatTranscriptBytes(data.afterBytes),
        });
        setPhase('compacted');
      },
      reload: reloadAfterFeedback,
    });
    if (outcome.kind === 'success') {
      if (outcome.data.status === 'already_compact') {
        setPhase('already_compact');
      } else if (outcome.data.status === 'dry_run') {
        // This surface never requests a dry run; if a daemon answers with one,
        // re-enable the action instead of parking the card in "compacting".
        setPhase('idle');
      }
      // 'compacted' already advanced the phase via onCompacted and reloaded.
    } else if (outcome.kind === 'busy') {
      setPhase('busy');
    } else if (outcome.kind === 'not_found') {
      setPhase('not_found');
    } else {
      setErrorMessage(outcome.message);
      setPhase('error');
    }
  }, [sessionId, baseUrl, phase, workspace, workspaceCwd, reloadAfterFeedback]);

  const handleReopen = useCallback(() => {
    void reload();
  }, [reload]);

  const offlineCommand = sessionId ? `qwen sessions compact ${sessionId}` : '';

  const handleCopy = useCallback(async () => {
    if (!offlineCommand) return;
    try {
      await navigator.clipboard.writeText(offlineCommand);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  }, [offlineCommand]);

  if (!info) return null;

  const sizeBytes = info.snapshotSize ?? info.measuredBytes;
  const hasFigure = sizeBytes !== undefined || info.maxBytes !== undefined;
  const figure =
    sizeBytes !== undefined && info.maxBytes !== undefined
      ? `${formatTranscriptBytes(sizeBytes)} / ${formatTranscriptBytes(info.maxBytes)}`
      : sizeBytes !== undefined
        ? formatTranscriptBytes(sizeBytes)
        : info.maxBytes !== undefined
          ? formatTranscriptBytes(info.maxBytes)
          : '';

  const busy = phase === 'compacting';

  return (
    <Alert
      variant="destructive"
      className="mx-auto my-4 w-full max-w-xl text-start"
      data-testid="transcript-too-large-notice"
    >
      <AlertCircleIcon aria-hidden="true" />
      <AlertTitle>{t('transcriptTooLarge.title')}</AlertTitle>
      <AlertDescription className="flex flex-col gap-3">
        <span>{t('transcriptTooLarge.description')}</span>
        {hasFigure && (
          <span className="flex flex-col gap-0.5">
            <span className="text-xs text-muted-foreground">
              {t('transcriptTooLarge.sizeCaption')}
            </span>
            <span
              className="font-mono text-base font-semibold text-foreground"
              data-testid="transcript-too-large-size"
            >
              {figure}
            </span>
          </span>
        )}

        {phase === 'compacted' && feedback && (
          <span
            className="text-sm text-foreground"
            data-testid="transcript-too-large-compacted"
          >
            {t('transcriptTooLarge.compacted', {
              before: feedback.before,
              after: feedback.after,
            })}
          </span>
        )}
        {phase === 'already_compact' && (
          <span data-testid="transcript-too-large-already-compact">
            {t('transcriptTooLarge.alreadyCompact')}
          </span>
        )}
        {phase === 'busy' && (
          <span data-testid="transcript-too-large-busy">
            {t('transcriptTooLarge.busy')}
          </span>
        )}
        {phase === 'not_found' && (
          <span data-testid="transcript-too-large-not-found">
            {t('transcriptTooLarge.notFound')}
          </span>
        )}
        {phase === 'error' && (
          <span data-testid="transcript-too-large-error">
            {t('transcriptTooLarge.failed', { reason: errorMessage ?? '' })}
          </span>
        )}
        {(info.retryable === true || info.dimension === 'replay') &&
          phase === 'idle' && (
            <span data-testid="transcript-too-large-transient">
              {t('transcriptTooLarge.transientHint')}
            </span>
          )}

        {offerCompact ? (
          <span className="flex flex-col gap-2 sm:flex-row sm:flex-wrap">
            {phase !== 'already_compact' &&
              phase !== 'compacted' &&
              phase !== 'not_found' && (
                <Button
                  type="button"
                  className="h-11 min-h-11 px-4"
                  disabled={busy}
                  onClick={() => void handleCompact()}
                  data-testid="transcript-too-large-compact"
                >
                  {busy ? <Spinner /> : <ArchiveIcon aria-hidden="true" />}
                  <span>
                    {busy
                      ? t('transcriptTooLarge.compacting')
                      : phase === 'busy' || phase === 'error'
                        ? t('transcriptTooLarge.retry')
                        : t('transcriptTooLarge.compact')}
                  </span>
                </Button>
              )}
            <Button
              type="button"
              variant="outline"
              className="h-11 min-h-11 px-4"
              disabled={busy}
              onClick={handleReopen}
              data-testid="transcript-too-large-reopen"
            >
              <RefreshCwIcon aria-hidden="true" />
              <span>{t('transcriptTooLarge.reopen')}</span>
            </Button>
          </span>
        ) : (
          <span className="flex flex-col gap-2">
            {!compactSupported && (
              <span className="flex flex-col gap-1.5">
                <span>{t('transcriptTooLarge.upgradeHint')}</span>
                {offlineCommand && (
                  <span className="flex flex-col gap-1.5 sm:flex-row sm:items-center">
                    <code
                      className="break-all rounded bg-muted px-2 py-1 font-mono text-xs text-foreground"
                      data-testid="transcript-too-large-command"
                    >
                      {offlineCommand}
                    </code>
                    <Button
                      type="button"
                      variant="outline"
                      className="h-11 min-h-11 px-4"
                      onClick={() => void handleCopy()}
                      data-testid="transcript-too-large-copy"
                    >
                      {copied ? (
                        <CheckIcon aria-hidden="true" />
                      ) : (
                        <CopyIcon aria-hidden="true" />
                      )}
                      <span>
                        {copied
                          ? t('transcriptTooLarge.copied')
                          : t('transcriptTooLarge.copyCommand')}
                      </span>
                    </Button>
                  </span>
                )}
              </span>
            )}
            <Button
              type="button"
              className="h-11 min-h-11 px-4"
              onClick={handleReopen}
              data-testid="transcript-too-large-reopen"
            >
              <RefreshCwIcon aria-hidden="true" />
              <span>{t('transcriptTooLarge.reopen')}</span>
            </Button>
          </span>
        )}
      </AlertDescription>
    </Alert>
  );
}
