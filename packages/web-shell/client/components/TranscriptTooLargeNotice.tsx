/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertCircleIcon,
  ArchiveIcon,
  DownloadIcon,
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
import { triggerBlobDownload } from './artifacts/artifact-download-utils';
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
// Lossless compaction on the daemon has to rewrite a transcript that is over
// the 1 GiB read ceiling, which can exceed the REST bridge's 30 s default.
const COMPACT_REQUEST_TIMEOUT_MS = 120_000;

/**
 * Recovery card for a terminal `413 transcript_too_large`. Renders only while
 * the connection carries structured transcript-too-large state; a fulfilled
 * load or a switch to another session clears it and unmounts the card, while a
 * failed reopen of the same session keeps this card as its error surface. The
 * connection is passed in by the mounting surface; actions and workspace are
 * read from optional contexts so the card degrades gracefully outside a live
 * session provider.
 */
export function TranscriptTooLargeNotice({
  connection,
  readOnly = false,
}: {
  connection: DaemonConnectionState;
  /** A read-only pane must not offer an action that rewrites the transcript. */
  readOnly?: boolean;
}) {
  const { t } = useI18n();
  const actions = useOptionalDaemonActions();
  const workspace = useOptionalDaemonWorkspace();
  const info = connection.transcriptTooLarge;

  const [phase, setPhase] = useState<RecoveryPhase>('idle');
  const [failureKind, setFailureKind] = useState<'compact' | 'reopen'>(
    'compact',
  );
  const [feedback, setFeedback] = useState<{ before: string; after: string }>();
  const [errorMessage, setErrorMessage] = useState<string>();
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState<string>();

  const sessionId = info?.sessionId;
  // A standalone/Live session has no workspace cwd by contract, and passing
  // one alongside its sessionContext makes resolveProviderSessionContext
  // throw. Only borrow the provider cwd for a genuinely workspace-scoped
  // session.
  const nonWorkspaceContext =
    connection.standaloneSession !== undefined ||
    (connection.sessionContext !== undefined &&
      connection.sessionContext.kind !== 'workspace');
  const workspaceCwd = nonWorkspaceContext
    ? undefined
    : (connection.workspaceCwd ?? workspace?.workspaceCwd);
  const baseUrl = workspace?.baseUrl;
  const compactSupported = supportsSessionTranscriptCompact(
    connection.capabilities,
  );
  // Compaction is only offered for deterministic oversized snapshots: a
  // retryable (memory-pressure) or replay-dimension failure is not something
  // lossless compaction resolves, a missing sessionId cannot be targeted, and a
  // read-only pane has no business mutating the persisted transcript at all.
  const offerCompact =
    !readOnly &&
    compactSupported &&
    info?.retryable !== true &&
    info?.dimension !== 'replay' &&
    Boolean(sessionId) &&
    Boolean(baseUrl);

  const fail = useCallback((error: unknown, kind: 'compact' | 'reopen') => {
    setErrorMessage(error instanceof Error ? error.message : String(error));
    setFailureKind(kind);
    setPhase('error');
  }, []);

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
  // unmount so switching away mid-hold cannot stray-reload the old session; the
  // waiter is resolved as well so the compact flow settles instead of hanging.
  const holdTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  const holdResolveRef = useRef<(() => void) | undefined>(undefined);
  const aliveRef = useRef(true);
  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      if (holdTimerRef.current !== undefined) {
        clearTimeout(holdTimerRef.current);
        holdTimerRef.current = undefined;
      }
      holdResolveRef.current?.();
      holdResolveRef.current = undefined;
    };
  }, []);
  const reloadAfterFeedback = useCallback(async () => {
    await new Promise<void>((resolve) => {
      holdResolveRef.current = resolve;
      holdTimerRef.current = setTimeout(() => {
        holdTimerRef.current = undefined;
        holdResolveRef.current = undefined;
        resolve();
      }, COMPACT_FEEDBACK_HOLD_MS);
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
    let feedbackShown = false;
    const controller = new AbortController();
    const timeout = setTimeout(
      () => controller.abort(),
      COMPACT_REQUEST_TIMEOUT_MS,
    );
    try {
      const outcome = await compactAndReloadSession({
        baseUrl,
        token: workspace?.token,
        client: workspace?.client,
        sessionId,
        workspaceCwd,
        signal: controller.signal,
        onCompacted: (data) => {
          feedbackShown = true;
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
          // This surface never requests a dry run; if a daemon answers with
          // one, re-enable the action instead of parking the card in
          // "compacting".
          setPhase('idle');
        }
        // 'compacted' already advanced the phase via onCompacted and reloaded.
      } else if (outcome.kind === 'busy') {
        setPhase('busy');
      } else if (outcome.kind === 'not_found') {
        setPhase('not_found');
      } else {
        fail(outcome.message, 'compact');
      }
    } catch (error) {
      fail(error, feedbackShown ? 'reopen' : 'compact');
    } finally {
      clearTimeout(timeout);
    }
  }, [
    sessionId,
    baseUrl,
    phase,
    workspace,
    workspaceCwd,
    reloadAfterFeedback,
    fail,
  ]);

  const handleReopen = useCallback(() => {
    void reload().catch((error: unknown) => fail(error, 'reopen'));
  }, [reload, fail]);

  const exportAction = workspace?.actions?.exportSession;
  const isStandalone =
    connection.standaloneSession !== undefined ||
    connection.sessionContext?.kind === 'standalone';
  const usesWorkspaceExport = Boolean(
    workspaceCwd && workspaceCwd !== workspace?.workspaceCwd,
  );
  const canExport = Boolean(
    sessionId &&
      workspace &&
      (isStandalone
        ? typeof workspace.client?.exportStandaloneSession === 'function'
        : usesWorkspaceExport
          ? typeof workspace.client?.workspaceByCwd === 'function'
          : typeof exportAction === 'function'),
  );
  const handleExport = useCallback(async () => {
    if (!sessionId || !workspace || exporting) return;
    setExporting(true);
    setExportError(undefined);
    try {
      const result = isStandalone
        ? await workspace.client.exportStandaloneSession(sessionId, {
            format: 'html',
          })
        : usesWorkspaceExport && workspaceCwd
          ? await workspace.client
              .workspaceByCwd(workspaceCwd)
              .exportSession(sessionId, { format: 'html' })
          : exportAction
            ? await exportAction(sessionId, 'html')
            : undefined;
      if (!result) return;
      const blob = new Blob([result.content], {
        type: result.mimeType || 'text/html',
      });
      triggerBlobDownload(blob, result.filename);
    } catch (error) {
      setExportError(error instanceof Error ? error.message : String(error));
    } finally {
      setExporting(false);
    }
  }, [
    sessionId,
    workspace,
    exporting,
    isStandalone,
    usesWorkspaceExport,
    workspaceCwd,
    exportAction,
  ]);

  if (!info) return null;

  const axisMeasured =
    info.dimension !== undefined && info.dimension !== 'snapshot';
  const sizeBytes = axisMeasured
    ? (info.measuredBytes ?? info.snapshotSize)
    : info.snapshotSize;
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
  const downloadButton = canExport ? (
    <Button
      type="button"
      variant="outline"
      className="h-11 min-h-11 px-4"
      disabled={exporting}
      onClick={() => void handleExport()}
      data-testid="transcript-too-large-download"
    >
      {exporting ? <Spinner /> : <DownloadIcon aria-hidden="true" />}
      <span>
        {exporting
          ? t('transcriptTooLarge.downloading')
          : t('transcriptTooLarge.download')}
      </span>
    </Button>
  ) : null;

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
              {t(
                axisMeasured
                  ? 'transcriptTooLarge.measuredSizeCaption'
                  : 'transcriptTooLarge.sizeCaption',
              )}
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
            {t(
              failureKind === 'reopen'
                ? 'transcriptTooLarge.reopenFailed'
                : 'transcriptTooLarge.failed',
              { reason: errorMessage ?? '' },
            )}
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
                      : phase === 'busy' ||
                          (phase === 'error' && failureKind === 'compact')
                        ? t('transcriptTooLarge.retry')
                        : t('transcriptTooLarge.compact')}
                  </span>
                </Button>
              )}
            {/* Nothing reclaimable is left, so reopening lands on the same 413
                forever; the export is the only way off this card. */}
            {phase === 'already_compact' && downloadButton}
            <Button
              type="button"
              variant="outline"
              className="h-11 min-h-11 px-4"
              disabled={busy || !sessionId}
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
              <span>{t('transcriptTooLarge.upgradeHint')}</span>
            )}
            <span className="flex flex-col gap-2 sm:flex-row sm:flex-wrap">
              {downloadButton}
              <Button
                type="button"
                className="h-11 min-h-11 px-4"
                disabled={!sessionId}
                onClick={handleReopen}
                data-testid="transcript-too-large-reopen"
              >
                <RefreshCwIcon aria-hidden="true" />
                <span>{t('transcriptTooLarge.reopen')}</span>
              </Button>
            </span>
          </span>
        )}
        {exportError && (
          <span data-testid="transcript-too-large-export-error">
            {t('transcriptTooLarge.downloadFailed', {
              reason: exportError,
            })}
          </span>
        )}
      </AlertDescription>
    </Alert>
  );
}
