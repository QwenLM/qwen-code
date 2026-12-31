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
  lastSubmitDeferredRef: { current: boolean };
  submit: (
    prompt: string,
    onStackSyncResult: (accepted: boolean) => void,
  ) => boolean;
}

export function useAppStackSyncFollowUp({
  runSendCommand,
  t,
  connectionRef,
  lastSubmitDeferredRef,
  submit,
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
      new Promise<boolean>((resolve) => {
        lastSubmitDeferredRef.current = false;
        const accepted = submit(prompt, resolve);
        if (!lastSubmitDeferredRef.current) resolve(accepted);
      }),
    [lastSubmitDeferredRef, submit],
  );
  return useStackSyncFollowUp(
    runSendCommand,
    t,
    getCurrentSession,
    submitCurrentSession,
  );
}
