/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { useCallback, useRef, useState } from 'react';
import type {
  GoalContinuationTurn,
  GoalTurnHost,
  GoalTurnPermit,
} from '@qwen-code/qwen-code-core';
import type { HumanPromptInput } from '@qwen-code/qwen-code-core/core/workflow-intent.js';
import type { UserPromptSubmitDecision } from '@qwen-code/qwen-code-core/hooks/user-prompt-submit.js';
import { restorePasteDraft } from '../utils/paste-placeholders.js';
import { isSlashCommand } from '../utils/commandUtils.js';
import type { PeerQueuedDelivery } from '../../peerMessaging/peer-messaging.js';

export interface QueuedGoalTurn extends GoalContinuationTurn {
  kind: 'goal';
  waitForShellId?: string;
  permit: GoalTurnPermit;
  turnKey: string;
}

export interface QueuedUserSubmission {
  kind: 'user';
  goalSteer?: QueuedMessage;
  modelText: string;
  submittedPrompt?: string;
  /** Editable user text; merged pastes can rename its placeholder IDs while
   * submittedPrompt retains the original Hook declaration. */
  displayText?: string;
  humanInput?: HumanPromptInput;
  hasUnknownInput?: boolean;
  pasteExpansions?: ReadonlyMap<string, string>;
  promptHook?: UserPromptSubmitDecision;
  turnKey: string;
  /**
   * Shell intent recorded when the message was submitted. The drain routes
   * on this record instead of the live shell-mode flag, which may have
   * flipped while the entry waited in the queue (#11626). Undefined means
   * the producer recorded no intent; the drain falls back to the live flag.
   */
  shellMode?: boolean;
}

export interface DirectUserAdmission {
  turnKey: string;
  goal?: QueuedGoalTurn;
}

export interface QueuedPeerSubmission {
  kind: 'peer';
  modelText: string;
  displayText: string;
  /**
   * The drain already rendered this entry's notification; set when a
   * failed admission restores it so the retry does not re-render it.
   */
  displayed?: boolean;
  delivery?: PeerQueuedDelivery;
}

export type QueuedSubmission =
  | QueuedUserSubmission
  | QueuedPeerSubmission
  | QueuedGoalTurn;
export type GoalQueueControlMode = 'normal' | 'priority' | 'only';

export interface UseMessageQueueReturn {
  messageQueue: string[];
  pendingSubmissionCount: number;
  addMessage: (
    message: string,
    deferUntilIdle?: boolean,
    submittedPrompt?: string,
    shellMode?: boolean,
    metadata?: {
      displayText?: string;
      humanInput?: HumanPromptInput;
      hasUnknownInput?: boolean;
      pasteExpansions?: ReadonlyMap<string, string>;
    },
  ) => void;
  addPeerMessage: (
    message: string,
    displayText: string,
    delivery?: PeerQueuedDelivery,
  ) => void;
  enqueueGoalTurn: (
    input: Parameters<GoalTurnHost['startGoalTurn']>[0],
  ) => void;
  peekNextUserBatchKey: (goalTurnActive?: boolean) => string | undefined;
  hasPendingGoalSteer: () => boolean;
  hasQueuedUserMessages: () => boolean;
  getWaitingShellId: () => string | undefined;
  getPendingSubmissionCount: () => number;
  getQueuedPeerCount: () => number;
  claimGoalTurn: (origin?: 'user') => QueuedGoalTurn | undefined;
  claimDirectUserAdmission: () => DirectUserAdmission;
  removeGoalTurns: () => string[];
  popNextSubmission: (
    goalControlMode?: GoalQueueControlMode,
  ) => QueuedSubmission | null;
  clearQueue: () => void;
  getQueuedMessagesText: () => string;
  popAllMessages: (
    onRemoved?: (turnKeys: string[]) => void,
  ) => QueuedUserSubmission | null;
  restoreMessages: (
    messages: Array<string | QueuedMessage>,
    submittedPrompt?: string,
    deferUntilIdle?: boolean,
    shellMode?: boolean,
    metadata?: {
      displayText?: string;
      humanInput?: HumanPromptInput;
      hasUnknownInput?: boolean;
      pasteExpansions?: ReadonlyMap<string, string>;
      promptHook?: UserPromptSubmitDecision;
    },
  ) => void;
  restorePeerMessage: (
    message: string,
    displayText: string,
    displayed?: boolean,
    delivery?: PeerQueuedDelivery,
  ) => void;
  drainQueue: (
    includeDeferred?: boolean,
    goalTurnActive?: boolean,
  ) => QueuedMessage[];
}

type GoalTarget = Pick<GoalTurnPermit, 'goalId' | 'revision'>;

export interface QueuedMessage {
  goalTarget?: GoalTarget;
  key: string;
  text: string;
  submittedPrompt?: string;
  displayText?: string;
  humanInput?: HumanPromptInput;
  hasUnknownInput?: boolean;
  pasteExpansions?: ReadonlyMap<string, string>;
  promptHook?: UserPromptSubmitDecision;
  deferUntilIdle: boolean;
  /**
   * Shell intent recorded at submit time (see QueuedUserSubmission).
   * Batches are kept intent-homogeneous so one routing decision never
   * misroutes another entry's command or prompt.
   */
  shellMode?: boolean;
  /**
   * A delivered cross-session envelope. Drained alone and submitted on a
   * path that skips user-input preprocessing — the text is peer-authored,
   * so it must not run through `@path`/slash/shell handling.
   */
  peer?: boolean;
  /** Peer-only: its notification was already rendered before a restore. */
  displayed?: boolean;
  /** Peer-only: frame identity used to re-check its recipient at drain. */
  delivery?: PeerQueuedDelivery;
}

export const GOAL_COMMAND_RE = /^\/goal(?:\s|$)/;

function isGoalSteer(
  message: QueuedMessage,
  target: GoalTarget | undefined,
): boolean {
  return (
    target !== undefined &&
    message.goalTarget?.goalId === target.goalId &&
    message.goalTarget.revision === target.revision &&
    !message.deferUntilIdle &&
    !message.peer &&
    !message.shellMode &&
    !isSlashCommand(message.text)
  );
}

function aggregateUserMessages(
  messages: readonly QueuedMessage[],
): QueuedUserSubmission {
  const text = messages.map((message) => message.text).join('\n\n');
  const submittedPrompt = messages.every(
    (message) => message.submittedPrompt !== undefined,
  )
    ? messages.map((message) => message.submittedPrompt!).join('\n\n')
    : undefined;
  let pasteExpansions = new Map<string, string>();
  const displayTexts = messages.map((message) => {
    const display =
      message.displayText ?? message.submittedPrompt ?? message.text;
    if (!message.pasteExpansions?.size) return display;
    const restored = restorePasteDraft(
      display,
      message.pasteExpansions,
      pasteExpansions,
    );
    pasteExpansions = restored.pasteExpansions;
    return restored.text;
  });
  const hasDisplayText =
    messages.some(({ displayText }) => displayText !== undefined) ||
    (submittedPrompt === undefined &&
      messages.some(
        (message) =>
          message.submittedPrompt !== undefined &&
          message.submittedPrompt !== message.text,
      ));
  const humanTexts = messages.flatMap(({ humanInput }) =>
    humanInput === undefined ? [] : [humanInput.text],
  );
  return {
    kind: 'user',
    modelText: text,
    turnKey: messages[0].key,
    ...(submittedPrompt === undefined ? {} : { submittedPrompt }),
    ...(messages.length === 1 && messages[0].promptHook
      ? { promptHook: messages[0].promptHook }
      : {}),
    ...(hasDisplayText ? { displayText: displayTexts.join('\n\n') } : {}),
    ...(pasteExpansions.size > 0 ? { pasteExpansions } : {}),
    ...(humanTexts.length > 0
      ? {
          humanInput: { text: humanTexts.join('\n\n') },
          ...(messages.some(
            (message) =>
              message.hasUnknownInput || message.humanInput === undefined,
          )
            ? { hasUnknownInput: true }
            : {}),
        }
      : {}),
    // Callers keep batches intent-homogeneous, so every member carries the
    // same value; the first represents the batch.
    ...(messages[0].shellMode === undefined
      ? {}
      : { shellMode: messages[0].shellMode }),
  };
}

export function useMessageQueue(
  getActiveGoalTarget?: () => GoalTarget | undefined,
  shouldHoldShellWait?: (id: string) => boolean,
): UseMessageQueueReturn {
  const [queuedMessages, setQueuedMessages] = useState<QueuedMessage[]>([]);
  const [queuedGoalTurns, setQueuedGoalTurns] = useState<QueuedGoalTurn[]>([]);
  const queueRef = useRef<QueuedMessage[]>([]);
  const goalQueueRef = useRef<QueuedGoalTurn[]>([]);
  // A user can claim the reserved turn and then interrupt it before the
  // worker has a chance to request the wait again.
  const userShellWait = useRef<string | undefined>(undefined);
  const nextMessageKey = useCallback(() => `message-queue:${randomUUID()}`, []);

  const addMessage = useCallback(
    (
      message: string,
      deferUntilIdle = false,
      submittedPrompt?: string,
      shellMode?: boolean,
      metadata?: {
        displayText?: string;
        humanInput?: HumanPromptInput;
        hasUnknownInput?: boolean;
        pasteExpansions?: ReadonlyMap<string, string>;
      },
    ) => {
      const text = message.trim();
      if (!text) return;
      // A queued /goal set or edit can take effect before this Enter is delivered.
      const goalTarget = getActiveGoalTarget?.();
      queueRef.current = [
        ...queueRef.current,
        {
          key: nextMessageKey(),
          text,
          ...(goalTarget ? { goalTarget } : {}),
          deferUntilIdle,
          submittedPrompt,
          ...metadata,
          ...(shellMode === undefined ? {} : { shellMode }),
        },
      ];
      setQueuedMessages(queueRef.current);
    },
    [getActiveGoalTarget, nextMessageKey],
  );

  const addPeerMessage = useCallback(
    (message: string, displayText: string, delivery?: PeerQueuedDelivery) => {
      const text = message.trim();
      if (!text) return;
      queueRef.current = [
        ...queueRef.current,
        {
          key: nextMessageKey(),
          text,
          // Deferred exactly like the typed-input-deferred path: the
          // mid-turn steer drain would send a peer envelope as user input.
          deferUntilIdle: true,
          submittedPrompt: displayText,
          peer: true,
          ...(delivery !== undefined ? { delivery } : {}),
        },
      ];
      setQueuedMessages(queueRef.current);
    },
    [nextMessageKey],
  );

  const enqueueGoalTurn = useCallback(
    (input: Parameters<GoalTurnHost['startGoalTurn']>[0]) => {
      if (
        goalQueueRef.current.some(
          ({ permit }) => permit.turnId === input.permit.turnId,
        )
      ) {
        return;
      }
      userShellWait.current = undefined;
      const { permit, ...continuation } = input;
      const entry: QueuedGoalTurn = {
        kind: 'goal',
        permit: { ...permit },
        turnKey: `goal-runtime:${permit.turnId}`,
        ...continuation,
      };
      goalQueueRef.current = [...goalQueueRef.current, entry];
      setQueuedGoalTurns(goalQueueRef.current);
    },
    [],
  );

  const peekNextUserBatchKey = useCallback(
    (goalTurnActive = false) =>
      goalTurnActive
        ? undefined
        : queueRef.current.find(({ text }) => !isSlashCommand(text))?.key,
    [],
  );
  const hasPendingGoalSteer = useCallback(() => {
    const target = getActiveGoalTarget?.();
    return queueRef.current.some((message) => isGoalSteer(message, target));
  }, [getActiveGoalTarget]);
  const hasQueuedUserMessages = useCallback(() => {
    const next = goalQueueRef.current[0];
    if (!next?.waitForShellId) return queueRef.current.length > 0;
    // Ctrl+Q and other deferred input cannot take the reserved turn.
    return queueRef.current.some(
      (message) =>
        GOAL_COMMAND_RE.test(message.text) || isGoalSteer(message, next.permit),
    );
  }, []);
  const getPendingSubmissionCount = useCallback(
    () => queueRef.current.length + goalQueueRef.current.length,
    [],
  );

  const getQueuedPeerCount = useCallback(
    () => queueRef.current.filter(({ peer }) => Boolean(peer)).length,
    [],
  );

  const claimGoalTurn = useCallback(
    (origin?: 'user'): QueuedGoalTurn | undefined => {
      const [goal, ...remainingGoals] = goalQueueRef.current;
      if (goal) {
        userShellWait.current =
          origin === 'user' ? goal.waitForShellId : undefined;
        goalQueueRef.current = remainingGoals;
        setQueuedGoalTurns(remainingGoals);
      }
      return goal;
    },
    [],
  );

  const claimDirectUserAdmission = useCallback((): DirectUserAdmission => {
    const goal = claimGoalTurn('user');
    return {
      turnKey: nextMessageKey(),
      ...(goal ? { goal } : {}),
    };
  }, [claimGoalTurn, nextMessageKey]);

  const removeGoalTurns = useCallback((): string[] => {
    userShellWait.current = undefined;
    const keys = goalQueueRef.current.map(({ turnKey }) => turnKey);
    if (keys.length === 0) return [];
    goalQueueRef.current = [];
    setQueuedGoalTurns([]);
    return keys;
  }, []);

  const claimAutomaticTurn = useCallback(() => {
    const waiting = goalQueueRef.current[0]?.waitForShellId;
    if (waiting && (shouldHoldShellWait?.(waiting) ?? true)) return null;
    return claimGoalTurn() ?? null;
  }, [claimGoalTurn, shouldHoldShellWait]);

  const popNextSubmission = useCallback(
    (
      goalControlMode: GoalQueueControlMode = 'normal',
    ): QueuedSubmission | null => {
      // Goal controls bypass ordinary input so queued text cannot prevent
      // clearing or replacing the Goal that is holding that input.
      if (goalControlMode !== 'normal') {
        const goalCommandIndex = queueRef.current.findIndex(({ text }) =>
          GOAL_COMMAND_RE.test(text),
        );
        if (goalCommandIndex >= 0) {
          const goalCommand = queueRef.current[goalCommandIndex];
          queueRef.current = [
            ...queueRef.current.slice(0, goalCommandIndex),
            ...queueRef.current.slice(goalCommandIndex + 1),
          ];
          setQueuedMessages(queueRef.current);
          return aggregateUserMessages([goalCommand]);
        }
        if (goalControlMode === 'priority') {
          const next = goalQueueRef.current[0];
          if (!next || next.windDown) return claimGoalTurn() ?? null;
          // Enter can arrive after the last tool boundary. Leave the permit
          // queued until the user submission has passed preprocessing.
          const steer = queueRef.current.find((message) =>
            isGoalSteer(message, next.permit),
          );
          if (!steer) return claimAutomaticTurn();
          queueRef.current = queueRef.current.filter(
            (entry) => entry !== steer,
          );
          setQueuedMessages(queueRef.current);
          return { ...aggregateUserMessages([steer]), goalSteer: steer };
        }
        if (goalControlMode === 'only') return null;
      }

      const head = queueRef.current[0];
      if (head?.peer) {
        queueRef.current = queueRef.current.slice(1);
        setQueuedMessages(queueRef.current);
        return {
          kind: 'peer',
          modelText: head.text,
          displayText: head.submittedPrompt ?? head.text,
          ...(head.displayed ? { displayed: true } : {}),
          ...(head.delivery !== undefined ? { delivery: head.delivery } : {}),
        };
      }

      const plainMessages = queueRef.current.filter(
        ({ text, peer }) => !isSlashCommand(text) && !peer,
      );
      if (plainMessages.length > 0) {
        // One routing decision per batch: the batch is the contiguous run of
        // entries from the head that share the first plain entry's recorded
        // shell intent, so a shell command and a model prompt never merge
        // into a blob the drain can only route one way (#11626). Stopping at
        // the first difference keeps submission order too — a later entry
        // with the head's intent never overtakes an earlier entry queued
        // with a different one.
        const headIntent = plainMessages[0].shellMode;
        const batch: QueuedMessage[] = [];
        for (const message of plainMessages) {
          if (message.shellMode !== headIntent) break;
          if (batch.length > 0 && message.promptHook) break;
          batch.push(message);
          if (message.promptHook) break;
        }
        const batchKeys = new Set(batch.map(({ key }) => key));
        queueRef.current = queueRef.current.filter(
          ({ key }) => !batchKeys.has(key),
        );
        setQueuedMessages(queueRef.current);
        return aggregateUserMessages(batch);
      }

      const [userHead, ...userRest] = queueRef.current;
      if (userHead) {
        queueRef.current = userRest;
        setQueuedMessages(userRest);
        return aggregateUserMessages([userHead]);
      }

      return claimAutomaticTurn();
    },
    [claimAutomaticTurn, claimGoalTurn],
  );

  const clearQueue = useCallback(() => {
    queueRef.current = [];
    setQueuedMessages([]);
  }, []);

  const getQueuedMessagesText = useCallback(() => {
    if (queuedMessages.length === 0) return '';
    return queuedMessages
      .map(({ text, displayText }) => displayText ?? text)
      .join('\n\n');
  }, [queuedMessages]);

  const popAllMessages = useCallback(
    (onRemoved?: (turnKeys: string[]) => void): QueuedUserSubmission | null => {
      const current = queueRef.current;
      if (current.length === 0) return null;
      // Peer entries stay queued: this pop restores user text into the
      // editable buffer, and a peer-authored envelope re-submitted from
      // there would run through UserQuery preprocessing (`@path`/slash/
      // shell) with its attribution lost. They drain on their own path
      // once the session is idle again.
      const popped = current.filter(({ peer }) => !peer);
      if (popped.length === 0) return null;
      queueRef.current = current.filter(({ peer }) => Boolean(peer));
      setQueuedMessages(queueRef.current);
      onRemoved?.(popped.map(({ key }) => key));
      return aggregateUserMessages(popped);
    },
    [],
  );

  const restoreMessages = useCallback(
    (
      messages: Array<string | QueuedMessage>,
      submittedPrompt?: string,
      deferUntilIdle = false,
      shellMode?: boolean,
      metadata?: {
        displayText?: string;
        humanInput?: HumanPromptInput;
        hasUnknownInput?: boolean;
        pasteExpansions?: ReadonlyMap<string, string>;
        promptHook?: UserPromptSubmitDecision;
      },
    ) => {
      const restored = messages.flatMap((message): QueuedMessage[] => {
        if (typeof message !== 'string') return [message];
        const text = message.trim();
        if (!text) return [];
        return [
          {
            key: nextMessageKey(),
            text,
            ...(messages.length === 1 && submittedPrompt !== undefined
              ? { submittedPrompt }
              : {}),
            deferUntilIdle,
            ...(messages.length === 1 ? metadata : {}),
            ...(shellMode === undefined ? {} : { shellMode }),
          },
        ];
      });
      if (restored.length === 0) return;
      queueRef.current = [...restored, ...queueRef.current];
      setQueuedMessages(queueRef.current);
    },
    [nextMessageKey],
  );

  const restorePeerMessage = useCallback(
    (
      message: string,
      displayText: string,
      displayed = false,
      delivery?: PeerQueuedDelivery,
    ) => {
      const text = message.trim();
      if (!text) return;
      queueRef.current = [
        {
          key: nextMessageKey(),
          text,
          deferUntilIdle: true,
          submittedPrompt: displayText,
          peer: true,
          ...(displayed ? { displayed: true } : {}),
          ...(delivery !== undefined ? { delivery } : {}),
        },
        ...queueRef.current,
      ];
      setQueuedMessages(queueRef.current);
    },
    [nextMessageKey],
  );

  const drainQueue = useCallback(
    (includeDeferred = false, goalTurnActive = false): QueuedMessage[] => {
      const current = queueRef.current;
      if (current.length === 0) return [];
      const target = goalTurnActive ? getActiveGoalTarget?.() : undefined;
      const hasGoalControl =
        goalTurnActive &&
        current.some(
          (message) =>
            GOAL_COMMAND_RE.test(message.text) &&
            (includeDeferred || !message.deferUntilIdle),
        );
      const shouldDrain = (message: QueuedMessage) => {
        if (!includeDeferred && message.deferUntilIdle) return false;
        if (!goalTurnActive) return !isSlashCommand(message.text);
        return hasGoalControl
          ? GOAL_COMMAND_RE.test(message.text)
          : isGoalSteer(message, target);
      };
      const drained = current.filter(shouldDrain);
      if (drained.length === 0) return [];
      const rest = current.filter((message) => !shouldDrain(message));
      queueRef.current = rest;
      setQueuedMessages(rest);
      return drained;
    },
    [getActiveGoalTarget],
  );

  return {
    messageQueue: queuedMessages.map(
      ({ text, displayText }) => displayText ?? text,
    ),
    pendingSubmissionCount: queuedMessages.length + queuedGoalTurns.length,
    addMessage,
    addPeerMessage,
    enqueueGoalTurn,
    peekNextUserBatchKey,
    hasPendingGoalSteer,
    hasQueuedUserMessages,
    getWaitingShellId: () =>
      goalQueueRef.current[0]?.waitForShellId ?? userShellWait.current,
    getPendingSubmissionCount,
    getQueuedPeerCount,
    claimGoalTurn,
    claimDirectUserAdmission,
    removeGoalTurns,
    popNextSubmission,
    clearQueue,
    getQueuedMessagesText,
    popAllMessages,
    restoreMessages,
    restorePeerMessage,
    drainQueue,
  };
}
