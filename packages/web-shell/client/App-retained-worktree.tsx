/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  isDaemonTurnError,
  type DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import {
  useCallback,
  useRef,
  type CSSProperties,
  type MutableRefObject,
} from 'react';
import { createPortal } from 'react-dom';
import {
  useActions,
  useConnection,
  useWorkspace,
} from '@qwen-code/web-shell/daemon-react-sdk';
import { RetainedHistory } from './components/RetainedHistory';
import { isSystemOverloadedError } from './daemon/session/httpErrors.js';
import { formatWorktreeRestoreFailure } from './daemon/session/worktree-restore-error.js';
import { OVERLOAD_REFUSAL_TTL_MS } from './daemon/workspace/hooks/useDaemonOverloadPause.js';
import {
  retainedWorktreeHint,
  useRetainedWorktree,
  type RetainedWorktreeFailureStage,
} from './hooks/use-retained-worktree.js';
import type { UseComposerCoreOptions } from './hooks/useComposerCore.js';
import { useI18n } from './i18n';
import { restoreLabels } from './hooks/worktree-restore-labels.js';
import type { WebShellLanguage } from './i18n-language.js';
import { useWebShellPortalRoot } from './portalRoot';
import { isAbortError } from './utils/errorDetail';
import styles from './App.module.css';

type TranslateFn = ReturnType<typeof useI18n>['t'];

type RetainedSubmit = UseComposerCoreOptions['onSubmit'];
type RetainedWorktreeControl = NonNullable<
  ReturnType<typeof useAppRetainedWorktree>
>;
type ToastFn = (tone: 'info' | 'warning' | 'error', message: string) => void;
type OverloadSetter = (
  value: { message: string; expiresAt: number } | null,
) => void;

function isAlreadyDispatched(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { _alreadyDispatched?: unknown })._alreadyDispatched === true
  );
}

export function reportRetainedRestoreFailure(
  error: unknown,
  t: TranslateFn,
  setOverloadRefusal: OverloadSetter,
  pushToast: ToastFn,
  stage: RetainedWorktreeFailureStage,
): void {
  if (
    isAbortError(error) ||
    isDaemonTurnError(error) ||
    isAlreadyDispatched(error)
  ) {
    return;
  }
  if (stage === 'send') {
    pushToast('error', t('chat.failedToSend'));
    return;
  }
  if (stage === 'open') {
    pushToast('error', t('worktreeRestore.openFailed'));
    return;
  }
  const message = formatWorktreeRestoreFailure(t, error);
  const overloaded = isSystemOverloadedError(error);
  if (overloaded) {
    setOverloadRefusal({
      message,
      expiresAt: Date.now() + OVERLOAD_REFUSAL_TTL_MS,
    });
  }
  pushToast(overloaded ? 'warning' : 'error', message);
}

export function useOverviewOpen(
  t: TranslateFn,
  pushToast: ToastFn,
  reportError: (error: unknown, fallback: string) => void,
) {
  return useCallback(
    (opening: Promise<void>, onRestoreAccepted: (() => void) | undefined) => {
      if (onRestoreAccepted) {
        return opening.catch((error: unknown) => {
          if (
            !isAbortError(error) &&
            !isDaemonTurnError(error) &&
            !isAlreadyDispatched(error)
          ) {
            pushToast('error', t('worktreeRestore.openFailed'));
          }
        });
      }
      void opening.catch((error: unknown) => {
        reportError(error, 'Failed to open session');
      });
      return undefined;
    },
    [pushToast, reportError, t],
  );
}

export function useRetainedSubmitRef() {
  return useRef<RetainedSubmit | undefined>(undefined);
}

export function useAppRetainedWorktree(
  sessionOpenInvocationRef: MutableRefObject<number>,
  navigationRevision: number | undefined,
  navigationRef: MutableRefObject<{ historyRevision?: number } | undefined>,
  feedback: {
    t: TranslateFn;
    setOverloadRefusal: OverloadSetter;
    pushToast: ToastFn;
  },
  summary: DaemonSessionSummary | undefined,
  submitRef: MutableRefObject<RetainedSubmit | undefined>,
  sessionWriteBlocked: boolean,
) {
  const connection = useConnection();
  const sessionActions = useActions();
  const workspace = useWorkspace();
  const clientRef = useRef(workspace.client);
  clientRef.current = workspace.client;
  const retainedInvocation = sessionOpenInvocationRef.current;
  const control = useRetainedWorktree(
    connection,
    sessionActions,
    () =>
      retainedInvocation === sessionOpenInvocationRef.current &&
      navigationRevision === navigationRef.current?.historyRevision &&
      workspace.client === clientRef.current,
    (error, stage) =>
      reportRetainedRestoreFailure(
        error,
        feedback.t,
        feedback.setOverloadRefusal,
        feedback.pushToast,
        stage,
      ),
    workspace.client,
    (...args) => submitRef.current?.(...args) ?? false,
    sessionWriteBlocked,
    summary,
  );
  if (!control) return undefined;
  return {
    ...control,
    submitBlocked:
      !control.canRestore ||
      control.manualOnly ||
      control.busy ||
      Boolean(connection.loadingTranscript),
  };
}

export function RetainedWorktreeTranscript({
  style,
}: {
  style?: CSSProperties;
}) {
  const connection = useConnection();
  const workspace = useWorkspace();
  if (!connection.retainedWorktree) return null;
  return (
    <div
      style={style}
      className={`${styles.content} ${styles.contentHasMessages}`}
    >
      <RetainedHistory
        client={workspace.client}
        {...connection.retainedWorktree}
      />
    </div>
  );
}

export function RetainedWorktreeBanner({
  retainedWorktree,
  language,
}: {
  retainedWorktree: RetainedWorktreeControl | undefined;
  language: WebShellLanguage;
}) {
  const { t } = useI18n();
  const portalRoot = useWebShellPortalRoot();
  const { busy, canRestore, manualOnly, failureKind, failureMessageKey } =
    retainedWorktree ?? {};
  const retryable =
    failureKind !== 'snapshot-missing' &&
    failureKind !== 'open' &&
    failureKind !== 'permanent';
  const showRetry = Boolean(canRestore && manualOnly && !busy && retryable);
  const restoreLabel = t('sessionsOverview.restoreWorktree');
  const progress = retainedWorktree?.progress;
  const status = busy
    ? !progress
      ? ''
      : progress.stage === 'preparing'
        ? t('sessionsOverview.restoringWorktree')
        : restoreLabels[progress.stage][language]
    : retainedWorktree
      ? failureKind === 'open'
        ? t('worktreeRestore.openFailed')
        : !canRestore || failureKind === 'snapshot-missing'
          ? t('sessionsOverview.restoreWorktreeUnavailable')
          : failureKind === 'permanent'
            ? t(failureMessageKey ?? 'worktreeRestore.unknown')
            : ''
      : '';
  const statusRegion = (
    <span
      className={styles.srOnly}
      aria-live="polite"
      aria-atomic="true"
      data-testid="retained-worktree-status"
      data-web-shell-retained-worktree-status=""
    >
      {showRetry
        ? t('worktreeRestore.retryAvailable', { action: restoreLabel })
        : status}
    </span>
  );
  return (
    <>
      {portalRoot ? createPortal(statusRegion, portalRoot) : null}
      {retainedWorktree && (status || showRetry) && (
        <div
          className={styles.composerActionTip}
          data-testid="retained-worktree"
        >
          <span
            className={styles.composerActionTipText}
            aria-hidden={status && portalRoot ? true : undefined}
          >
            {status || retainedWorktreeHint[language]}
          </span>
          {progress?.stage === 'extracting' &&
            progress.percent !== undefined && (
              <bdi className="shrink-0 tabular-nums" aria-hidden="true">
                {progress.percent}%
              </bdi>
            )}
          {showRetry && (
            <button
              type="button"
              className={`${styles.composerActionTipButton} ${styles.composerActionTipButtonPrimary}`}
              onClick={() => void retainedWorktree.restore()}
            >
              {restoreLabel}
            </button>
          )}
        </div>
      )}
    </>
  );
}
