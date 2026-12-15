/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { type RefObject, useEffect, useRef } from 'react';
import {
  isDaemonTurnError,
  type DaemonSessionContextStatus,
} from '@qwen-code/sdk/daemon';
import type {
  DaemonConnectionState,
  DaemonPromptStatus,
  DaemonSessionActions,
} from './types.js';

export function useAutoContinueInterruptedTurn(
  autoContinueInterruptedTurn: boolean,
  connection: DaemonConnectionState,
  promptStatus: DaemonPromptStatus,
  actions: DaemonSessionActions,
  autoContinueLoadRecoveryRef: RefObject<
    DaemonSessionContextStatus['recovery']
  >,
) {
  const autoContinuedRecoveriesRef = useRef(new WeakSet<object>());
  // Resume a turn a daemon or environment restart interrupted, once per
  // session load, without asking the user to press Continue. Only
  // `interrupted_prompt` qualifies: `interrupted_turn` persists as a dangling
  // tool call whose repair is a decision the design reserves for the user, so
  // it stays with the banner. A turn the user stopped is never resumed either:
  // the daemon reports it as clean, or — when the cancellation reason was not
  // persisted — attaches a `cancellationConfirmationId`. `catchingUp` is part
  // of the guard for the same reason it is in `continueSession`: a load that
  // does not inject a replay arms it alongside the recovery snapshot, and the
  // action would refuse the call we just marked as claimed.
  useEffect(() => {
    if (!autoContinueInterruptedTurn || promptStatus !== 'idle') return;
    const sessionId = connection.sessionId;
    if (sessionId === undefined) return;
    if (connection.status !== 'connected') return;
    const recovery = connection.context?.recovery;
    if (
      connection.context?.sessionId !== sessionId ||
      !recovery ||
      recovery !== autoContinueLoadRecoveryRef.current ||
      recovery.kind !== 'interrupted_prompt' ||
      !recovery.canContinue ||
      recovery.canAutoContinue !== true ||
      recovery.cancellationConfirmationId !== undefined ||
      connection.loadingTranscript ||
      connection.catchingUp
    ) {
      return;
    }
    if (autoContinuedRecoveriesRef.current.has(recovery)) return;
    autoContinuedRecoveriesRef.current.add(recovery);
    void actions.continueSession({ silent: true }).catch((error: unknown) => {
      // A refusal must not forfeit the resume for the whole load: release
      // the claim so the next eligible render retries it. `silent` keeps
      // the user from seeing a `Continue failed` notice for a load they did
      // nothing to trigger; the banner remains the affordance.
      autoContinuedRecoveriesRef.current.delete(recovery);
      if (!isDaemonTurnError(error)) {
        console.warn('Automatic continuation failed', error);
      }
    });
  }, [
    autoContinueInterruptedTurn,
    connection,
    promptStatus,
    actions,
    autoContinueLoadRecoveryRef,
  ]);
}
