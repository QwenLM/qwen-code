/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { runOutsideAgentContext } from '@qwen-code/qwen-code-core/agents/runtime/agent-context.js';
import { SendMessageType } from '@qwen-code/qwen-code-core/core/client.js';
import { MessageType, type HistoryItemWithoutId } from './types.js';
import type { UseMessageQueueReturn } from './hooks/useMessageQueue.js';
import type { useLlmStream } from './hooks/use-llm-stream.js';

export function submitQueuedSubmission({
  submission,
  submitQuery,
  enqueueGoalTurn,
  restoreMessages,
  restorePeerMessage,
  addHistoryItem,
  onAdmissionFailed,
}: {
  submission: NonNullable<
    ReturnType<UseMessageQueueReturn['popNextSubmission']>
  >;
  submitQuery: ReturnType<typeof useLlmStream>['submitQuery'];
  enqueueGoalTurn: UseMessageQueueReturn['enqueueGoalTurn'];
  restoreMessages: UseMessageQueueReturn['restoreMessages'];
  restorePeerMessage: UseMessageQueueReturn['restorePeerMessage'];
  addHistoryItem: (item: HistoryItemWithoutId, timestamp: number) => number;
  onAdmissionFailed: () => void;
}): Promise<void> {
  // A background subagent's ALS frame can still be on the stack when React
  // flushes the drain effect. Keep submission and its UI updates on the main
  // session instead of resolving chat and tool policy from the subagent.
  return runOutsideAgentContext(() => {
    if (submission.kind === 'goal') {
      return submitQuery(
        submission.continuationContext,
        SendMessageType.Goal,
        undefined,
        {
          goal: submission,
          onAdmissionFailed: () => {
            enqueueGoalTurn(submission);
            onAdmissionFailed();
          },
        },
      );
    }
    if (submission.kind === 'peer') {
      // Peer envelopes skip user-input preprocessing (slash/shell/@): the text
      // is peer-authored, so submit them on the Teammate send type, whose early
      // return exists for exactly this hazard. That path suppresses the user
      // bubble, so render the one-line projection in its place — once: a failed
      // admission restores the entry and retries, and re-rendering would stack
      // an identical notification per retry while the model receives one
      // message.
      if (!submission.displayed) {
        addHistoryItem(
          { type: MessageType.NOTIFICATION, text: submission.displayText },
          Date.now(),
        );
      }
      return submitQuery(
        submission.modelText,
        SendMessageType.Teammate,
        undefined,
        {
          // Every other Teammate submitter passes the projection: the record
          // stores it, and /resume falls back to the raw parts (the full
          // envelope) without it.
          notificationDisplayText: submission.displayText,
          onAdmissionFailed: () => {
            restorePeerMessage(
              submission.modelText,
              submission.displayText,
              true,
              submission.delivery,
            );
            onAdmissionFailed();
          },
          onDeliveryFailed: () => {
            restorePeerMessage(
              submission.modelText,
              submission.displayText,
              true,
              submission.delivery,
            );
            onAdmissionFailed();
          },
        },
      );
    }
    return submitQuery(
      submission.modelText,
      SendMessageType.UserQuery,
      undefined,
      {
        userAdmission: { turnKey: submission.turnKey },
        displayText: submission.displayText,
        humanInput: submission.humanInput,
        ...(submission.promptHook ? { promptHook: submission.promptHook } : {}),
        ...(submission.hasUnknownInput ? { hasUnknownInput: true } : {}),
        ...(submission.pasteExpansions?.size
          ? { pasteExpansions: submission.pasteExpansions }
          : {}),
        ...(submission.submittedPrompt === undefined
          ? {}
          : { submittedPrompt: submission.submittedPrompt }),
        // Route on the intent recorded at submit time, not the live shell-mode
        // flag (#11626).
        ...(submission.shellMode === undefined
          ? {}
          : { shellMode: submission.shellMode }),
        onAdmissionFailed: () => {
          // Deferred until idle, the same recovery the direct /btw path uses:
          // admission failed because a turn is active.
          restoreMessages(
            [submission.modelText],
            submission.submittedPrompt,
            true,
            submission.shellMode,
            ...(submission.displayText !== undefined ||
            submission.humanInput !== undefined ||
            submission.promptHook !== undefined ||
            submission.pasteExpansions?.size
              ? ([
                  {
                    displayText: submission.displayText,
                    humanInput: submission.humanInput,
                    promptHook: submission.promptHook,
                    ...(submission.hasUnknownInput
                      ? { hasUnknownInput: true }
                      : {}),
                    ...(submission.pasteExpansions?.size
                      ? { pasteExpansions: submission.pasteExpansions }
                      : {}),
                  },
                ] as const)
              : ([] as const)),
          );
          onAdmissionFailed();
        },
      },
    );
  });
}
