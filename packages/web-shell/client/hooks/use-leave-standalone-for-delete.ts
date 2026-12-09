/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useRef, type RefObject } from 'react';
import type {
  useConnection,
  DaemonProductSessionContext,
} from '@qwen-code/web-shell/daemon-react-sdk';
import type { SessionGitIntent } from '../components/GitModePopover';
import type { useI18n } from '../i18n';

export type SessionActionsWithCreate = {
  createSession: (options?: {
    workspaceCwd?: string;
    getCurrentWorkspaceCwd?: () => string | undefined;
    sessionContext?: DaemonProductSessionContext;
    approvalMode?: string;
    sourceType?: string;
    worktree?: { slug?: string };
    branch?: { name: string };
  }) => Promise<{
    sessionId: string;
    worktree?: { slug: string; path: string; branch: string };
    branch?: { name: string; baseBranch: string };
  }>;
  attachSession: () => Promise<void>;
  clearSession: (options?: {
    dropSessionContext?: boolean;
    requireDetachSessionId?: string;
  }) => Promise<void>;
  releaseSession: (sessionId: string) => Promise<void>;
};

export type NewSessionIntent =
  | { kind: 'global' }
  /**
   * Stay in the current context. From a Live chat that means a fresh Live
   * conversation, unless `leaveLive` sends the new chat to the trusted
   * primary workspace the way a cold draft starts (or to a standalone draft
   * when there is no trusted primary, or to a plain cwd-less draft when the
   * daemon offers neither). Leaving also drops the connection's live session
   * context, so the resulting draft does not inherit Live on its first
   * prompt.
   */
  | { kind: 'inherit'; leaveLive?: boolean }
  | { kind: 'workspace'; cwd: string };

/** Options for clearing the current chat before starting a new session. */
export type CreateNewSessionOptions = {
  /** Preserve the current full-page view and/or active panel while clearing. */
  keepView?: boolean;
  keepPanel?: boolean;
  // A directory recovery reset clears local state; a later prompt
  // still observes fresh-child admission independently.
  allowRecoveryReset?: boolean;
  /**
   * Git mode the new workspace draft starts with. Set here, in the same
   * synchronous step that resets the previous intent, so the first
   * prompt sees it even while the clear is still in flight.
   */
  gitIntent?: SessionGitIntent;
  carryManualTitle?: string;
  requireDetachSessionId?: string;
};

export function useLeaveStandaloneForDelete({
  connectionRef,
  currentSessionRunning,
  createNewSession,
  pushToast,
  t,
}: {
  connectionRef: RefObject<ReturnType<typeof useConnection>>;
  currentSessionRunning: boolean;
  createNewSession: (
    intent: NewSessionIntent,
    options: { requireDetachSessionId: string },
  ) => Promise<boolean>;
  pushToast: (tone: 'warning', message: string) => void;
  t: ReturnType<typeof useI18n>['t'];
}) {
  const currentSessionRunningRef = useRef(currentSessionRunning);
  currentSessionRunningRef.current = currentSessionRunning;
  return useCallback(
    (sessionId: string) => {
      const current = connectionRef.current;
      // A retry can outlive a successful leave. An unsettled connection must
      // not certify that this tab no longer holds the candidate attachment.
      if (
        current.sessionId !== sessionId &&
        current.status === 'connected' &&
        !current.error &&
        !current.loadingTranscript &&
        !current.catchingUp &&
        (!current.sessionId || current.clientId)
      ) {
        return Promise.resolve(true);
      }
      if (
        current.sessionId !== sessionId ||
        current.sessionContext?.kind !== 'standalone'
      ) {
        pushToast('warning', t('sidebar.standaloneDeleteCancelled'));
        return Promise.resolve(false);
      }
      if (currentSessionRunningRef.current) {
        pushToast('warning', t('sidebar.currentDeleteDisabled'));
        return Promise.resolve(false);
      }
      return createNewSession(
        { kind: 'global' },
        { requireDetachSessionId: sessionId },
      );
    },
    [connectionRef, createNewSession, pushToast, t],
  );
}
