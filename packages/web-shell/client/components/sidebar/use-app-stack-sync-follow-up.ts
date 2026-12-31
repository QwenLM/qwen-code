/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, type RefObject } from 'react';
import type { StackSyncFollowUpHandler } from './session-pr-stack-context';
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
  handleSubmitRef: RefObject<(prompt: string) => boolean>;
  prepareSubmitRef: RefObject<unknown>;
  onSubmitBeforeRef: RefObject<unknown>;
  createSessionPromiseRef: RefObject<unknown>;
}

export function useAppStackSyncFollowUp({
  runSendCommand,
  t,
  connectionRef,
  handleSubmitRef,
  prepareSubmitRef,
  onSubmitBeforeRef,
  createSessionPromiseRef,
}: AppStackSyncFollowUpOptions): StackSyncFollowUpHandler {
  const getCurrentSession = useCallback(
    () => ({
      sessionId: connectionRef.current.sessionId,
      workspaceCwd: connectionRef.current.workspaceCwd,
    }),
    [connectionRef],
  );
  const submitCurrentSession = useCallback(
    (prompt: string) => {
      if (handleSubmitRef.current(prompt)) return true;
      // Deferred hosts (prepareSubmit/onSubmitBefore) keep the prompt in flight
      // after handleSubmit returns false; only a synchronous rejection is final.
      return (
        Boolean(prepareSubmitRef.current || onSubmitBeforeRef.current) ||
        createSessionPromiseRef.current !== null
      );
    },
    [
      createSessionPromiseRef,
      handleSubmitRef,
      onSubmitBeforeRef,
      prepareSubmitRef,
    ],
  );
  return useStackSyncFollowUp(
    runSendCommand,
    t,
    getCurrentSession,
    submitCurrentSession,
  );
}
