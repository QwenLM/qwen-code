/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import { useRef, type CSSProperties, type MutableRefObject } from 'react';
import {
  useActions,
  useConnection,
  useWorkspace,
} from '@qwen-code/web-shell/daemon-react-sdk';
import { RetainedHistory } from './components/RetainedHistory';
import {
  retainedWorktreeHint,
  useRetainedWorktree,
} from './hooks/use-retained-worktree.js';
import type { UseComposerCoreOptions } from './hooks/useComposerCore.js';
import { useI18n } from './i18n';
import type { WebShellLanguage } from './i18n-language.js';
import styles from './App.module.css';

type RetainedSubmit = UseComposerCoreOptions['onSubmit'];
type RetainedWorktreeControl = NonNullable<
  ReturnType<typeof useAppRetainedWorktree>
>;

export function useRetainedSubmitRef() {
  return useRef<RetainedSubmit | undefined>(undefined);
}

export function useAppRetainedWorktree(
  sessionOpenInvocationRef: MutableRefObject<number>,
  navigationRevision: number | undefined,
  navigationRef: MutableRefObject<{ historyRevision?: number } | undefined>,
  onFailure: (error: unknown) => void,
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
    onFailure,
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
  if (!retainedWorktree) return null;
  return (
    <div
      className={styles.composerActionTip}
      role="status"
      data-testid="retained-worktree"
    >
      <span className={styles.composerActionTipText}>
        {retainedWorktree.canRestore
          ? retainedWorktreeHint[language]
          : t('sessionsOverview.restoreWorktreeUnavailable')}
      </span>
      {retainedWorktree.canRestore && (
        <button
          type="button"
          className={`${styles.composerActionTipButton} ${styles.composerActionTipButtonPrimary}`}
          disabled={retainedWorktree.busy}
          onClick={() => void retainedWorktree.restore()}
        >
          {t(
            retainedWorktree.busy
              ? 'sessionsOverview.restoringWorktree'
              : 'sessionsOverview.restoreWorktree',
          )}
        </button>
      )}
    </div>
  );
}
