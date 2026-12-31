/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, type RefObject } from 'react';
import type {
  StackSyncFollowUpHandler,
  StackSyncSubmitOutcome,
} from './session-pr-stack-context';
import { useStackSyncFollowUp } from './SessionStackSyncCard';

export interface AppStackSyncFollowUpOptions {
  runSendCommand: (command: {
    ok: true;
    sessionId: string;
    message: string;
    workspace?: string;
  }) => Promise<boolean>;
  t: (key: string) => string;
  connectionRef: RefObject<{
    sessionId?: string;
    workspaceCwd?: string;
  }>;
  lastSubmitDeferredRef: { current: boolean };
  handleSubmitRef: RefObject<
    (
      prompt: string,
      images?: undefined,
      files?: undefined,
      commitComposerAccepted?: () => void,
      metadata?: undefined,
      onStackSyncResult?: (outcome: StackSyncSubmitOutcome) => void,
    ) => boolean
  >;
}

export function useAppStackSyncFollowUp({
  runSendCommand,
  t,
  connectionRef,
  lastSubmitDeferredRef,
  handleSubmitRef,
}: AppStackSyncFollowUpOptions): StackSyncFollowUpHandler {
  const getCurrentSession = useCallback(
    () => ({
      sessionId: connectionRef.current.sessionId,
      workspaceCwd: connectionRef.current.workspaceCwd,
    }),
    [connectionRef],
  );
  const submitCurrentSession = useCallback(
    (prompt: string) =>
      new Promise<StackSyncSubmitOutcome>((resolve) => {
        lastSubmitDeferredRef.current = false;
        let settled = false;
        const finish = (outcome: StackSyncSubmitOutcome) => {
          if (settled) return;
          settled = true;
          resolve(outcome);
        };
        // A stack action submits its own text and must not commit the editor draft.
        const returned = handleSubmitRef.current(
          prompt,
          undefined,
          undefined,
          () => undefined,
          undefined,
          finish,
        );
        if (!lastSubmitDeferredRef.current) {
          finish(returned ? 'accepted' : 'refused');
        }
      }),
    [handleSubmitRef, lastSubmitDeferredRef],
  );
  return useStackSyncFollowUp(
    runSendCommand,
    t,
    getCurrentSession,
    submitCurrentSession,
  );
}
