/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useSyncExternalStore } from 'react';
import {
  useDaemonConnection,
  useDaemonPromptSettled,
  useDaemonTranscriptStore,
} from './session/DaemonSessionProvider.js';
import {
  clearSidechannelFollowupGhost,
  clearSidechannelFollowupSuggestion,
  getSidechannelFollowupSuggestion,
  subscribeSidechannelFollowupSuggestion,
} from './followupSidechannel.js';
import type { DaemonMessage } from '../adapters/messageTypes.js';
import type { DaemonPromptSettledEvent } from './session/types.js';

const MAX_FOLLOWUP_SUGGESTIONS = 3;
const EMPTY_FOLLOWUP_SUGGESTIONS: string[] = [];

export function followupKey(text: string): string {
  return text.normalize('NFC').trim().replace(/\s+/g, ' ');
}

function normalizeFollowupSuggestions(items: readonly string[]): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  for (const raw of items) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const key = followupKey(trimmed);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    result.push(trimmed);
    if (result.length >= MAX_FOLLOWUP_SUGGESTIONS) break;
  }
  return result.length > 0 ? result : EMPTY_FOLLOWUP_SUGGESTIONS;
}

const SUGGESTION_DELAY_MS = 300;
const ACCEPT_DEBOUNCE_MS = 100;

export interface FollowupState {
  suggestion: string | null;
  isVisible: boolean;
  shownAt: number;
}

const INITIAL_FOLLOWUP_STATE: Readonly<FollowupState> = Object.freeze({
  suggestion: null,
  isVisible: false,
  shownAt: 0,
});

/**
 * Background turns are skipped by `hasSettledLiveTurnAnswer`, so the raw-block
 * short-circuit must skip them too or a streaming background agent would mask a
 * settled main-turn answer.
 */
function isBackgroundBlock(block: {
  background?: boolean;
  meta?: Record<string, unknown>;
}): boolean {
  if (block.background === true) return true;
  const source = block.meta?.['source'];
  return (
    source === 'background_notification' ||
    source === 'background_notification_turn_started' ||
    source === 'background_task_completed'
  );
}

/**
 * True when the newest foreground user/assistant block is a streaming answer,
 * which means the projection cannot report a settled turn. Used to skip an
 * O(transcript) re-projection on every streamed chunk.
 */
export function hasStreamingForegroundTail(
  blocks: readonly {
    kind: string;
    streaming?: boolean;
    background?: boolean;
    meta?: Record<string, unknown>;
  }[],
): boolean {
  for (let index = blocks.length - 1; index >= 0; index--) {
    const block = blocks[index];
    if (block.kind !== 'user' && block.kind !== 'assistant') continue;
    if (isBackgroundBlock(block)) continue;
    return block.kind === 'assistant' && block.streaming === true;
  }
  return false;
}

function hasSettledLiveTurnAnswer(
  list: readonly DaemonMessage[],
  promptId: string,
): boolean {
  for (let index = list.length - 1; index >= 0; index--) {
    const message = list[index];
    if (message.backgroundTurn) continue;
    if (message.role === 'user') return false;
    if (
      message.role !== 'assistant' ||
      message.parentToolCallId ||
      message.agentMessage ||
      message.source === 'slash_command'
    )
      continue;
    return message.promptId === promptId && !message.isStreaming;
  }
  return false;
}

export interface UseDaemonFollowupSuggestionOptions {
  enabled?: boolean;
  messages?: readonly DaemonMessage[];
  getMessages?: () => readonly DaemonMessage[];
  onAccept?: (suggestion: string) => void;
  onOutcome?: (params: {
    outcome: 'accepted' | 'ignored';
    accept_method?: 'tab' | 'enter' | 'right';
    time_ms: number;
    suggestion_length: number;
  }) => void;
}

interface DaemonFollowupController {
  setSuggestion: (text: string | null) => void;
  accept: (
    method?: 'tab' | 'enter' | 'right',
    options?: { skipOnAccept?: boolean },
  ) => void;
  dismiss: () => void;
  clear: () => void;
  cleanup: () => void;
}

function clearStoreFollowupSuggestion(
  store: ReturnType<typeof useDaemonTranscriptStore>,
): void {
  const maybeStore = store as typeof store & {
    clearFollowupSuggestion?: () => void;
  };
  maybeStore.clearFollowupSuggestion?.();
}

function createDaemonFollowupController(options: {
  enabled?: boolean;
  onStateChange: (state: FollowupState) => void;
  getOnAccept: () => ((suggestion: string) => void) | undefined;
  getOnOutcome: () => UseDaemonFollowupSuggestionOptions['onOutcome'];
}): DaemonFollowupController {
  const { enabled = true, onStateChange, getOnAccept, getOnOutcome } = options;
  let currentState: FollowupState = INITIAL_FOLLOWUP_STATE;
  let timeoutId: ReturnType<typeof setTimeout> | null = null;
  let accepting = false;
  let acceptTimeoutId: ReturnType<typeof setTimeout> | null = null;

  function applyState(next: FollowupState): void {
    currentState = next;
    onStateChange(next);
  }

  function clearTimers(): void {
    if (timeoutId) {
      clearTimeout(timeoutId);
      timeoutId = null;
    }
    if (acceptTimeoutId) {
      clearTimeout(acceptTimeoutId);
      acceptTimeoutId = null;
    }
  }

  const setSuggestion = (text: string | null): void => {
    if (timeoutId) {
      clearTimeout(timeoutId);
      timeoutId = null;
    }
    if (!text) {
      applyState(INITIAL_FOLLOWUP_STATE);
      return;
    }
    if (!enabled) return;
    timeoutId = setTimeout(() => {
      applyState({ suggestion: text, isVisible: true, shownAt: Date.now() });
    }, SUGGESTION_DELAY_MS);
  };

  const accept = (
    method?: 'tab' | 'enter' | 'right',
    options?: { skipOnAccept?: boolean },
  ): void => {
    if (accepting) return;
    if (timeoutId) {
      clearTimeout(timeoutId);
      timeoutId = null;
    }
    accepting = true;

    const text = currentState.suggestion;
    const { shownAt } = currentState;
    if (!text) {
      accepting = false;
      return;
    }

    try {
      getOnOutcome()?.({
        outcome: 'accepted',
        accept_method: method,
        time_ms: shownAt > 0 ? Date.now() - shownAt : 0,
        suggestion_length: text.length,
      });
    } catch (error: unknown) {
      console.error('[followup] onOutcome callback threw:', error);
    }

    applyState(INITIAL_FOLLOWUP_STATE);

    queueMicrotask(() => {
      try {
        if (!options?.skipOnAccept) {
          getOnAccept()?.(text);
        }
      } catch (error: unknown) {
        console.error('[followup] onAccept callback threw:', error);
      } finally {
        if (acceptTimeoutId) {
          clearTimeout(acceptTimeoutId);
        }
        acceptTimeoutId = setTimeout(() => {
          accepting = false;
        }, ACCEPT_DEBOUNCE_MS);
      }
    });
  };

  const dismiss = (): void => {
    if (timeoutId) {
      clearTimeout(timeoutId);
      timeoutId = null;
    }
    if (!currentState.isVisible && !currentState.suggestion) return;
    if (currentState.isVisible && currentState.suggestion) {
      try {
        getOnOutcome()?.({
          outcome: 'ignored',
          time_ms:
            currentState.shownAt > 0 ? Date.now() - currentState.shownAt : 0,
          suggestion_length: currentState.suggestion.length,
        });
      } catch (error: unknown) {
        console.error('[followup] onOutcome callback threw:', error);
      }
    }
    applyState(INITIAL_FOLLOWUP_STATE);
  };

  const clear = (): void => {
    clearTimers();
    accepting = false;
    applyState(INITIAL_FOLLOWUP_STATE);
  };

  const cleanup = (): void => {
    clearTimers();
    accepting = false;
  };

  return { setSuggestion, accept, dismiss, clear, cleanup };
}

type SubmitFollowup = (
  text: string,
  commitAccepted: () => void,
) => boolean | void;

export interface UseDaemonFollowupSuggestionReturn {
  /**
   * Current follow-up suggestion display state — pass directly to
   * `<ChatEditor followupState={...} />`. Reflects the controller's
   * post-debounce visible state, not the raw daemon push.
   */
  followupState: FollowupState;
  /**
   * Accept the visible suggestion. Wire to
   * `<ChatEditor onAcceptFollowup={...} />`.
   * Calls the underlying controller's accept (which invokes the
   * consumer-provided `onAccept` from options) AND clears the daemon
   * store's `lastFollowupSuggestion` so the same suggestion does not
   * re-push into the controller on the next render.
   */
  onAcceptFollowup: (
    method?: 'tab' | 'enter' | 'right',
    options?: { skipOnAccept?: boolean },
  ) => void;
  /**
   * Dismiss the visible suggestion. Wire to
   * `<ChatEditor onDismissFollowup={...} />`.
   * Same store-clear semantics as `onAcceptFollowup`.
   */
  onDismissFollowup: () => void;
  /** Ranked candidates for the current live answer. */
  followupSuggestions: string[];
  /**
   * Submit one of `followupSuggestions` through the host. `submit` runs the
   * text-only prompt through the host's own submit route (busy and routing
   * guards included) and keeps the user's draft and attachments. The group is
   * consumed once the prompt is admitted; a late click after the turn moved on
   * is ignored.
   */
  onFireFollowup: (text: string, submit: SubmitFollowup) => void;
  /**
   * Explicit invalidation hook. Adapters call this just before invoking
   * `actions.sendPrompt(...)` so the prior turn's ghost-text disappears
   * synchronously — no wire round-trip needed (the daemon does not
   * emit a "suggestion cleared" event on prompt boundaries; clients
   * self-invalidate).
   */
  clear: () => void;
}

/**
 * Wire the daemon's server-pushed `followup_suggestion` event into the
 * Web Shell's composer. Consumers:
 *
 *   1. Render `<ChatEditor followupState={...} onAcceptFollowup={...}
 *      onDismissFollowup={...} />` with the three values returned here.
 *      `ChatEditor` declares exactly these three props, typed from this
 *      interface; `ChatPane` and `App` are the two in-tree hosts that call
 *      this hook and thread them down.
 *   2. Call `clear()` from the hook just before `actions.sendPrompt(...)`
 *      so the prior turn's ghost-text disappears immediately.
 *
 * The hook subscribes to daemon follow-up sidechannels and drives a
 * daemon-local accept/dismiss controller. The controller is the source
 * of truth for what the input renders; the store/sidechannel is the
 * source of truth for what the daemon last sent for this session.
 *
 * Wiring `onAccept` and `onOutcome` propagates straight to the
 * daemon-local controller.
 *
 * Must be called within a `<DaemonSessionProvider>` — throws via
 * `useDaemonTranscriptStore` otherwise.
 */
export function useDaemonFollowupSuggestion(
  opts: UseDaemonFollowupSuggestionOptions = {},
): UseDaemonFollowupSuggestionReturn {
  const { enabled = true, messages, getMessages, onAccept, onOutcome } = opts;
  const store = useDaemonTranscriptStore();
  const { sessionId, catchingUp, loadingTranscript } = useDaemonConnection();
  const [state, setState] = useState<FollowupState>(INITIAL_FOLLOWUP_STATE);
  const [liveTurn, setLiveTurn] = useState<DaemonPromptSettledEvent>();
  const liveTurnRef = useRef<DaemonPromptSettledEvent | undefined>(undefined);
  const firingRef = useRef(false);
  const getMessagesRef = useRef(getMessages);
  getMessagesRef.current = getMessages;
  useDaemonPromptSettled(
    messages || getMessages
      ? (event) => {
          if (event.replay || event.sessionId !== sessionId) return;
          const turn =
            event.outcome === 'completed' && event.stopReason === 'end_turn'
              ? event
              : undefined;
          liveTurnRef.current = turn;
          setLiveTurn(turn);
        }
      : undefined,
  );
  const onAcceptRef = useRef(onAccept);
  onAcceptRef.current = onAccept;
  const onOutcomeRef = useRef(onOutcome);
  onOutcomeRef.current = onOutcome;
  const lastFollowupSuggestion = useSyncExternalStore(
    store.subscribe,
    () => store.getSnapshot().lastFollowupSuggestion,
    () => store.getSnapshot().lastFollowupSuggestion,
  );
  const sidechannelFollowupSuggestion = useSyncExternalStore(
    subscribeSidechannelFollowupSuggestion,
    () => getSidechannelFollowupSuggestion(sessionId),
    () => getSidechannelFollowupSuggestion(sessionId),
  );
  const getRankedSuggestion = () =>
    liveTurn && liveTurn.sessionId === sessionId
      ? getSidechannelFollowupSuggestion(sessionId, liveTurn.promptId)
      : undefined;
  const rankedSuggestion = useSyncExternalStore(
    subscribeSidechannelFollowupSuggestion,
    getRankedSuggestion,
    getRankedSuggestion,
  );
  const activeFollowupSuggestion =
    sidechannelFollowupSuggestion?.sessionId === sessionId
      ? sidechannelFollowupSuggestion
      : lastFollowupSuggestion;

  const controller = useMemo(
    () =>
      createDaemonFollowupController({
        enabled,
        onStateChange: setState,
        getOnAccept: () => onAcceptRef.current,
        getOnOutcome: () => onOutcomeRef.current,
      }),
    [enabled],
  );
  const { setSuggestion } = controller;

  useEffect(() => {
    if (!enabled) {
      controller.clear();
    }
    return () => controller.cleanup();
  }, [controller, enabled]);

  // Push the store's latest suggestion into the controller exactly once
  // per (promptId, suggestion) pair. Tracking the last-pushed promptId
  // is what prevents the effect from re-pushing the same suggestion
  // after the user dismisses it locally — `dismiss` clears the
  // controller's React state, which would otherwise re-trigger this
  // effect on the next render and re-show the suggestion.
  const lastPushedPromptIdRef = useRef<string | undefined>(undefined);
  const previousSessionIdRef = useRef<string | undefined>(sessionId);
  useLayoutEffect(() => {
    const previousSessionId = previousSessionIdRef.current;
    previousSessionIdRef.current = sessionId;
    if (previousSessionId === sessionId) return;
    controller.clear();
    if (previousSessionId) clearSidechannelFollowupGhost(previousSessionId);
    liveTurnRef.current = undefined;
    setLiveTurn(undefined);
    lastPushedPromptIdRef.current = undefined;
  }, [controller, sessionId]);

  useEffect(() => {
    const nextPromptId = activeFollowupSuggestion?.promptId;
    if (nextPromptId === lastPushedPromptIdRef.current) return;
    lastPushedPromptIdRef.current = nextPromptId;
    setSuggestion(activeFollowupSuggestion?.suggestion ?? null);
  }, [activeFollowupSuggestion, setSuggestion]);

  const clear = useCallback(() => {
    // Clear local controller state immediately (no debounce) — the
    // user is about to type, so a 300ms-delayed display would be
    // jarring.
    controller.clear();
    // Drop the store's cached suggestion so the effect doesn't re-push
    // it. Also so that a reconnecting peer client doesn't see a stale
    // suggestion in the SDK reducer's sidechannel.
    clearStoreFollowupSuggestion(store);
    if (sessionId) clearSidechannelFollowupSuggestion(sessionId);
    liveTurnRef.current = undefined;
    setLiveTurn(undefined);
    lastPushedPromptIdRef.current = undefined;
  }, [controller, sessionId, store]);

  const onAcceptFollowup = useCallback(
    (
      method?: 'tab' | 'enter' | 'right',
      options?: { skipOnAccept?: boolean },
    ) => {
      controller.accept(method, options);
      // Same invalidation rationale as `clear` — once the suggestion is
      // consumed, the store should not redeliver it.
      clearStoreFollowupSuggestion(store);
      if (sessionId) clearSidechannelFollowupGhost(sessionId);
      lastPushedPromptIdRef.current = undefined;
    },
    [controller, sessionId, store],
  );

  const onDismissFollowup = useCallback(() => {
    controller.dismiss();
    clearStoreFollowupSuggestion(store);
    if (sessionId) clearSidechannelFollowupGhost(sessionId);
    lastPushedPromptIdRef.current = undefined;
  }, [controller, sessionId, store]);

  const canEvaluateFollowup = Boolean(
    enabled &&
      rankedSuggestion?.suggestions?.length &&
      liveTurn &&
      liveTurn.sessionId === sessionId &&
      !catchingUp &&
      !loadingTranscript,
  );

  // When callers pass `getMessages` instead of reactive `messages`, subscribe
  // only to a single boolean so unrelated transcript updates return `false === false`
  // and trigger zero re-renders.
  const subscribeStore = useCallback(
    (listener: () => void) =>
      typeof store.subscribe === 'function'
        ? store.subscribe(listener)
        : () => {},
    [store],
  );
  const lazyLiveTurnReady = useSyncExternalStore(
    subscribeStore,
    () => {
      if (
        messages ||
        !canEvaluateFollowup ||
        !liveTurn ||
        !getMessagesRef.current
      ) {
        return false;
      }
      // Streaming tail short-circuit: while the newest non-background block is
      // still streaming its answer, the projection cannot report a settled
      // turn. Skipping the projection here keeps a streamed chunk from paying
      // an O(transcript) re-projection on the UI thread.
      const blocks = store.getSnapshot?.().blocks;
      if (blocks && hasStreamingForegroundTail(blocks)) return false;
      return hasSettledLiveTurnAnswer(
        getMessagesRef.current(),
        liveTurn.promptId,
      );
    },
    () => false,
  );

  const followupSuggestions = useMemo(() => {
    const rawSuggestions = rankedSuggestion?.suggestions;
    if (!canEvaluateFollowup || !rawSuggestions?.length || !liveTurn) {
      return EMPTY_FOLLOWUP_SUGGESTIONS;
    }
    const ready = messages
      ? hasSettledLiveTurnAnswer(messages, liveTurn.promptId)
      : lazyLiveTurnReady;
    return ready
      ? normalizeFollowupSuggestions(rawSuggestions)
      : EMPTY_FOLLOWUP_SUGGESTIONS;
  }, [
    canEvaluateFollowup,
    lazyLiveTurnReady,
    liveTurn,
    messages,
    rankedSuggestion,
  ]);

  const onFireFollowup = useCallback(
    (text: string, submit: SubmitFollowup) => {
      if (
        !liveTurn ||
        liveTurnRef.current !== liveTurn ||
        firingRef.current ||
        !followupSuggestions.some(
          (candidate) => followupKey(candidate) === followupKey(text),
        )
      )
        return;
      const commit = () => {
        if (liveTurnRef.current === liveTurn) clear();
      };
      firingRef.current = true;
      try {
        // A refused submit (`false`) leaves the group mounted so the click can
        // be retried once the host is ready.
        if (submit(text, commit) !== false) commit();
      } finally {
        queueMicrotask(() => {
          firingRef.current = false;
        });
      }
    },
    [clear, followupSuggestions, liveTurn],
  );

  return useMemo(
    () => ({
      followupState: state,
      onAcceptFollowup,
      onDismissFollowup,
      followupSuggestions,
      onFireFollowup,
      clear,
    }),
    [
      state,
      onAcceptFollowup,
      onDismissFollowup,
      followupSuggestions,
      onFireFollowup,
      clear,
    ],
  );
}
