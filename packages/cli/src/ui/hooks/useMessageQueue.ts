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
  permit: GoalTurnPermit;
  turnKey: string;
}

export interface QueuedUserSubmission {
  kind: 'user';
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

/**
 * A peer envelope taken by the mid-turn drain. Same payload as the idle
 * submission: attribution and the recipient re-check need both fields, which
 * the raw `string[]` steer channel cannot carry. An alias, not a
 * re-declaration: it pins the type relationship between the two shapes, but
 * the conversions between them are hand-written projections (the idle pop,
 * `drainPeerEntries`, `restorePeerEntries`), so a newly added field still has
 * to be carried across each conversion explicitly — an optional field can
 * silently drop even though this type says otherwise.
 */
export type QueuedPeerSteer = Omit<QueuedPeerSubmission, 'kind'>;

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
  hasQueuedUserMessages: () => boolean;
  getPendingSubmissionCount: () => number;
  getQueuedPeerCount: () => number;
  claimGoalTurn: () => QueuedGoalTurn | undefined;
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
  /**
   * Takes leading peer envelopes that the sender marked "now" for a mid-turn
   * drain, bypassing the raw-text steer channel. Stops at the first user
   * entry, so typed input is never overtaken; among peers, "next" waits and
   * the idle drain remains its route.
   */
  drainPeerEntries: (limit: number) => QueuedPeerSteer[];
  /**
   * The delivery of the envelope this boundary's peer pop would take, so the
   * caller that owns the recipient check can judge deliverability without
   * popping, and the once-per-window pause notice can ask whether anything
   * takeable waits. Undefined when nothing is takeable; a defined return is
   * exactly when the scan finds a takeable envelope.
   */
  firstMidTurnTakeablePeerDelivery: () => PeerQueuedDelivery | undefined;
  /** Puts a mid-turn batch back, still peer, at the head of the queue. */
  restorePeerEntries: (entries: QueuedPeerSteer[]) => void;
  drainQueue: (
    includeDeferred?: boolean,
    goalTurnActive?: boolean,
    peerMidTurnActive?: boolean,
  ) => QueuedMessage[];
}

export interface QueuedMessage {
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

/**
 * What the boundary's raw-string steer drain takes when it is asked for
 * nothing deferred and no Goal turn owns the session — the shape both boundary
 * call sites use. Peer entries carry `deferUntilIdle`, so they never leave by
 * here. The barrier consults this so it cannot drift from the drain whose
 * removals it has to predict.
 */
function isMidTurnSteerDrainable(message: QueuedMessage): boolean {
  return !isSlashCommand(message.text) && !message.deferUntilIdle;
}

/**
 * The single mid-turn eligibility rule: which queued envelope, if any, a
 * tool-round boundary could actually deliver. `drainPeerEntries` takes a "now"
 * only from the leading run of peer entries, so the question is what that run
 * looks like once this boundary's own steer drain has run — those removals are
 * what promote an envelope to the head, and deciding against the queue as it
 * stands now would call an envelope undeliverable merely because the user's
 * text happens to sit in front of it. Scan past entries `willDrain` takes; an
 * entry it leaves behind is a wall the pop breaks on, so nothing past it is
 * this boundary's to deliver and no barrier is owed. A "next" inside the run
 * is skipped by the pop too, so the scan passes over it.
 */
function firstMidTurnTakeablePeerIndex(
  queue: readonly QueuedMessage[],
  willDrain: (message: QueuedMessage) => boolean,
): number {
  for (let index = 0; index < queue.length; index++) {
    const entry = queue[index];
    if (entry.peer) {
      if (entry.delivery?.priority === 'now') return index;
      continue;
    }
    if (!willDrain(entry)) return -1;
  }
  return -1;
}

export function useMessageQueue(): UseMessageQueueReturn {
  const [queuedMessages, setQueuedMessages] = useState<QueuedMessage[]>([]);
  const [queuedGoalTurns, setQueuedGoalTurns] = useState<QueuedGoalTurn[]>([]);
  const queueRef = useRef<QueuedMessage[]>([]);
  const goalQueueRef = useRef<QueuedGoalTurn[]>([]);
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
      queueRef.current = [
        ...queueRef.current,
        {
          key: nextMessageKey(),
          text,
          deferUntilIdle,
          submittedPrompt,
          ...metadata,
          ...(shellMode === undefined ? {} : { shellMode }),
        },
      ];
      setQueuedMessages(queueRef.current);
    },
    [nextMessageKey],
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
  const hasQueuedUserMessages = useCallback(
    () => queueRef.current.length > 0,
    [],
  );
  const getPendingSubmissionCount = useCallback(
    () => queueRef.current.length + goalQueueRef.current.length,
    [],
  );

  const getQueuedPeerCount = useCallback(
    () => queueRef.current.filter(({ peer }) => Boolean(peer)).length,
    [],
  );

  const claimGoalTurn = useCallback((): QueuedGoalTurn | undefined => {
    const [goal, ...remainingGoals] = goalQueueRef.current;
    if (goal) {
      goalQueueRef.current = remainingGoals;
      setQueuedGoalTurns(remainingGoals);
    }
    return goal;
  }, []);

  const claimDirectUserAdmission = useCallback((): DirectUserAdmission => {
    const goal = claimGoalTurn();
    return {
      turnKey: nextMessageKey(),
      ...(goal ? { goal } : {}),
    };
  }, [claimGoalTurn, nextMessageKey]);

  const removeGoalTurns = useCallback((): string[] => {
    const keys = goalQueueRef.current.map(({ turnKey }) => turnKey);
    if (keys.length === 0) return [];
    goalQueueRef.current = [];
    setQueuedGoalTurns([]);
    return keys;
  }, []);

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
          return claimGoalTurn() ?? null;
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

      // A peer envelope is a barrier for user batching: filtering the whole
      // queue let an entry typed after it overtake. Only entries ahead of the
      // first waiting envelope may batch; the envelope keeps its place.
      const firstPeerIndex = queueRef.current.findIndex(({ peer }) =>
        Boolean(peer),
      );
      const aheadOfPeer =
        firstPeerIndex === -1
          ? queueRef.current
          : queueRef.current.slice(0, firstPeerIndex);
      const plainMessages = aheadOfPeer.filter(
        ({ text }) => !isSlashCommand(text),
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

      return claimGoalTurn() ?? null;
    },
    [claimGoalTurn],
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

  // Restores and mid-turn drains share one entry shape. A restore that lost
  // `peer` would re-enter the queue as ordinary user text and take the
  // `@path`/slash/shell preprocessing path with its attribution gone.
  const restorePeerEntries = useCallback(
    (entries: QueuedPeerSteer[]) => {
      if (entries.length === 0) return;
      queueRef.current = [
        ...entries.map(
          (entry): QueuedMessage => ({
            key: nextMessageKey(),
            text: entry.modelText,
            // The tag keeps the envelope off the raw-text user channel;
            // `drainPeerEntries` ignores it, so a restored `now` envelope is
            // eligible again at a later boundary.
            deferUntilIdle: true,
            submittedPrompt: entry.displayText,
            peer: true,
            ...(entry.displayed ? { displayed: true } : {}),
            ...(entry.delivery !== undefined
              ? { delivery: entry.delivery }
              : {}),
          }),
        ),
        ...queueRef.current,
      ];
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
      restorePeerEntries([
        {
          modelText: text,
          displayText,
          ...(displayed ? { displayed: true } : {}),
          ...(delivery !== undefined ? { delivery } : {}),
        },
      ]);
    },
    [restorePeerEntries],
  );

  // Mid-turn selection follows two rules about who may be overtaken: an
  // envelope never overtakes user input queued ahead of it (the scan stops at
  // the first non-peer entry), and among peers the sender's stated urgency
  // decides — the scan skips a "next" to take a later "now", so peers run in
  // urgency order rather than arrival order and a skipped "next" waits its
  // turn. A restored entry re-enters at the head (see `restorePeerEntries`),
  // so a budget-deferred "now" also sits ahead of peers queued before it.
  // The caller decides what taken means.
  const drainPeerEntries = useCallback((limit: number): QueuedPeerSteer[] => {
    const current = queueRef.current;
    const taken: QueuedMessage[] = [];
    for (const entry of current) {
      if (!entry.peer) break;
      if (entry.delivery?.priority !== 'now') continue;
      if (taken.length >= limit) break;
      taken.push(entry);
    }
    if (taken.length === 0) return [];
    const takenEntries = new Set(taken);
    const rest = current.filter((entry) => !takenEntries.has(entry));
    queueRef.current = rest;
    setQueuedMessages(rest);
    return taken.map(
      ({ text, submittedPrompt, displayed, delivery }): QueuedPeerSteer => ({
        modelText: text,
        displayText: submittedPrompt ?? text,
        ...(displayed ? { displayed: true } : {}),
        ...(delivery !== undefined ? { delivery } : {}),
      }),
    );
  }, []);

  const firstMidTurnTakeablePeerDelivery = useCallback(():
    | PeerQueuedDelivery
    | undefined => {
    const index = firstMidTurnTakeablePeerIndex(
      queueRef.current,
      isMidTurnSteerDrainable,
    );
    return index === -1 ? undefined : queueRef.current[index].delivery;
  }, []);

  const drainQueue = useCallback(
    (
      includeDeferred = false,
      goalTurnActive = false,
      peerMidTurnActive = false,
    ): QueuedMessage[] => {
      const current = queueRef.current;
      if (current.length === 0) return [];
      // Peer text never leaves by this raw-string channel: it would lose its
      // attribution and reach user preprocessing (`addPeerMessage`). The
      // exclusion is structural — not a `deferUntilIdle` consequence — so no
      // `includeDeferred` caller can steer an envelope as raw text.
      const shouldDrain = (message: QueuedMessage) =>
        !message.peer &&
        (goalTurnActive
          ? GOAL_COMMAND_RE.test(message.text)
          : !isSlashCommand(message.text)) &&
        (includeDeferred || !message.deferUntilIdle);
      // Same barrier as `popNextSubmission`'s idle path, narrowed to the
      // envelope this boundary is about to deliver. The no-overtake guarantee
      // — text queued behind it never overtakes it into a submission — is a
      // claim about the boundaries that pop peers: the tool-round boundary is
      // the only caller passing `peerMidTurnActive`, and it pops what it just
      // barriered right after. A drain that pops no peer envelope (the
      // continuation steer) passes `false` and holds nothing. An envelope the
      // boundary cannot take — the opt-in is off, the sender asked for "next",
      // the window is spent — is not a barrier, because holding the user's own
      // input for the rest of the turn to keep the place of a delivery that
      // will not happen is the freeze this narrowing exists to prevent. Peer
      // text is excluded from this raw-string channel by `shouldDrain` itself,
      // so even `includeDeferred` cannot steer an envelope as raw text. Goal
      // commands keep their barrier-free priority, as they do there.
      const barrierIndex = peerMidTurnActive
        ? firstMidTurnTakeablePeerIndex(current, shouldDrain)
        : -1;
      const scan =
        goalTurnActive || barrierIndex === -1
          ? current
          : current.slice(0, barrierIndex);
      const drained = scan.filter(shouldDrain);
      if (drained.length === 0) return [];
      // Identity-based, not predicate-based: drainable entries left behind
      // the barrier by `scan` must stay in the queue.
      const drainedEntries = new Set(drained);
      const rest = current.filter((message) => !drainedEntries.has(message));
      queueRef.current = rest;
      setQueuedMessages(rest);
      return drained;
    },
    [],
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
    hasQueuedUserMessages,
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
    drainPeerEntries,
    firstMidTurnTakeablePeerDelivery,
    restorePeerEntries,
    drainQueue,
  };
}
