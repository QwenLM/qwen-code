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
import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import {
  useDaemonConnection,
  useDaemonPromptSettled,
  useDaemonTranscriptStore,
} from './session/DaemonSessionProvider.js';
import {
  clearSidechannelFollowupGhost,
  clearSidechannelFollowupSuggestion,
  followupGroup,
  getRestoredFollowupSuggestion,
  ignoreSidechannelFollowupSuggestion,
  isIgnoredFollowupTurn,
  rememberGroup,
  NON_FOREGROUND_USER_SOURCES,
  getSidechannelFollowupSuggestion,
  subscribeSidechannelFollowupSuggestion,
} from './followupSidechannel.js';
import {
  parseDaemonBackgroundTurn,
  parseQwenAgentMessageMeta,
  QWEN_AGENT_MESSAGE_META_KEY,
  type DaemonTranscriptBlock,
} from '@qwen-code/sdk/daemon';
import type { DaemonMessage } from '../adapters/messageTypes.js';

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

export const SUGGESTION_DELAY_MS = 300;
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

const NON_FOREGROUND_ASSISTANT_SOURCES = new Set([
  'background_notification',
  'background_notification_turn_started',
  'background_task_completed',
  'vision_bridge_notice',
  'slash_command',
]);

const INSIGHT_MARKERS = [
  '"insight_progress":',
  '"insight_ready":',
  '"insight_error":',
];

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function isAssistantAgentMessageBlock(
  block: DaemonTranscriptBlock,
  meta: Record<string, unknown> | undefined,
): boolean {
  const live = parseQwenAgentMessageMeta(meta?.[QWEN_AGENT_MESSAGE_META_KEY]);
  if (live) return live.kind === 'agent_message';
  const author = asRecord((block as { author?: unknown }).author);
  return (
    typeof author?.['name'] === 'string' && author['name'].trim().length > 0
  );
}

function isRegisteredBackgroundTurnPrompt(
  blocks: readonly DaemonTranscriptBlock[],
  beforeIndex: number,
  promptId: string,
): boolean {
  for (let j = beforeIndex - 1; j >= 0; j--) {
    const prior = blocks[j];
    if ('parentToolCallId' in prior && prior.parentToolCallId) continue;
    const priorMeta = asRecord((prior as { meta?: unknown }).meta);
    if (
      priorMeta?.['source'] === 'background_task_completed' ||
      (prior.kind === 'status' && prior.source === 'background_task_completed')
    ) {
      continue;
    }
    const rawTurn = prior.backgroundTurn ?? priorMeta?.['backgroundTurn'];
    if (!rawTurn) continue;
    if (parseDaemonBackgroundTurn(rawTurn)?.turnId === promptId) return true;
  }
  return false;
}

/**
 * True when the newest foreground user/assistant block is guaranteed to project
 * to a streaming foreground assistant message, which means
 * `hasSettledLiveTurnAnswer` cannot report a settled turn. Mirrors the
 * projection's skip rules (background turns including promptId inheritance,
 * sub-agent `parentToolCallId`, agent messages, slash commands, system notices)
 * and returns `false` on any ambiguous shape so the caller falls back to full
 * projection.
 */
export function hasStreamingForegroundTail(
  blocks: readonly DaemonTranscriptBlock[],
): boolean {
  for (let index = blocks.length - 1; index >= 0; index--) {
    const block = blocks[index];
    if (block.kind !== 'user' && block.kind !== 'assistant') continue;
    const meta = asRecord(block.meta);
    const source =
      typeof meta?.['source'] === 'string' ? meta['source'] : undefined;
    if (block.kind === 'user') {
      if (source && NON_FOREGROUND_USER_SOURCES.has(source)) continue;
      return false;
    }
    if (block.parentToolCallId) continue;
    if (source && NON_FOREGROUND_ASSISTANT_SOURCES.has(source)) continue;
    if (isAssistantAgentMessageBlock(block, meta)) continue;
    if (
      parseDaemonBackgroundTurn(
        block.backgroundTurn ?? meta?.['backgroundTurn'],
      ) ||
      (block.promptId &&
        isRegisteredBackgroundTurnPrompt(blocks, index, block.promptId))
    ) {
      continue;
    }
    if (
      meta?.['contextCompressionNotice'] !== undefined ||
      meta?.['contextCompression'] !== undefined
    ) {
      return false;
    }
    if (block.streaming !== true) return false;
    if (
      block.text.trim().length === 0 ||
      INSIGHT_MARKERS.some((marker) => block.text.includes(marker))
    ) {
      return false;
    }
    return true;
  }
  return false;
}

function answerDigest(
  list: readonly DaemonMessage[],
  promptId: string,
  history: boolean,
): string | undefined {
  let answer: string | undefined;
  for (let index = list.length - 1; index >= 0; index--) {
    const message = list[index];
    if (message.backgroundTurn) continue;
    if (message.role === 'user') {
      if (message.source && NON_FOREGROUND_USER_SOURCES.has(message.source))
        continue;
      return answer && message.promptId === promptId ? answer : undefined;
    }
    if (
      message.role !== 'assistant' ||
      message.parentToolCallId ||
      message.agentMessage ||
      (message.source && NON_FOREGROUND_ASSISTANT_SOURCES.has(message.source))
    )
      continue;
    if (message.isStreaming || !message.content.trim()) return undefined;
    if (message.promptId && message.promptId !== promptId) return undefined;
    if (answer) continue;
    if (!message.promptId && !history) return undefined;
    answer = bytesToHex(sha256(message.content));
    if (message.promptId) return answer;
  }
  return undefined;
}

export function hasSettledLiveTurnAnswer(
  list: readonly DaemonMessage[],
  promptId: string,
): boolean {
  return !!answerDigest(list, promptId, false);
}

export interface UseDaemonFollowupSuggestionOptions {
  enabled?: boolean;
  /** Touch surfaces keep multi-option groups as a list only, without a ghost. */
  isTouch?: boolean;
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
  dismiss: (hasGroup: boolean) => boolean;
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
    applyState(INITIAL_FOLLOWUP_STATE);
    if (!text || !enabled) return;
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

  const dismiss = (hasGroup: boolean): boolean => {
    // A list can already be visible while its ghost is still debouncing.
    if (!hasGroup && !currentState.isVisible) return false;
    if (timeoutId) {
      clearTimeout(timeoutId);
      timeoutId = null;
    }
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
    return true;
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
   * Explicitly ignore the model suggestion group (ghost and list). Wire to
   * `<ChatEditor onDismissFollowup={...} />`. Clears the cached group so a
   * same-tab restore cannot revive it; never touches the draft or attachments.
   */
  onDismissFollowup: () => void;
  onDismissFollowupItem: (text: string) => void;
  /** Stable across individual dismissals within the same turn. */
  followupGroupKey?: string;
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
  const {
    enabled = true,
    isTouch = false,
    messages,
    getMessages,
    onAccept,
    onOutcome,
  } = opts;
  const store = useDaemonTranscriptStore();
  const {
    sessionId,
    catchingUp,
    loadingTranscript,
    followupScope,
    localPrompt,
    status,
  } = useDaemonConnection();
  const owner = sessionId && (followupScope ?? sessionId);
  const [state, setState] = useState<FollowupState>(INITIAL_FOLLOWUP_STATE);
  const [settlement, setLiveTurn] = useState<{
    owner: string;
    promptId: string;
  }>();
  const pending = settlement?.owner === owner ? settlement : undefined;
  const saved = useSyncExternalStore(
    subscribeSidechannelFollowupSuggestion,
    () => followupGroup(owner),
    () => undefined,
  );
  const restored = useSyncExternalStore(
    subscribeSidechannelFollowupSuggestion,
    () => getRestoredFollowupSuggestion(owner),
    () => undefined,
  );
  const restoredTurn = useMemo(
    () =>
      owner && restored?.daemonPromptId && restored.suggestions?.length
        ? { owner, promptId: restored.daemonPromptId }
        : undefined,
    [owner, restored],
  );
  const liveTurn = pending ?? saved ?? restoredTurn;
  const liveTurnRef = useRef<typeof liveTurn>(undefined);
  const firingRef = useRef(false);
  const getMessagesRef = useRef(getMessages);
  getMessagesRef.current = getMessages;
  useDaemonPromptSettled(
    messages || getMessages
      ? (event) => {
          if (!owner || event.sessionId !== sessionId || !event.promptId)
            return;
          if (
            event.outcome !== 'completed' ||
            event.stopReason !== 'end_turn'
          ) {
            if (
              followupGroup(owner)?.promptId === event.promptId ||
              getRestoredFollowupSuggestion(owner)?.daemonPromptId ===
                event.promptId
            )
              clearSidechannelFollowupSuggestion(owner);
            setLiveTurn((current) =>
              current?.promptId === event.promptId ? undefined : current,
            );
            return;
          }
          if (event.replay || followupGroup(owner)?.promptId === event.promptId)
            return;
          if (
            (saved || pending || restoredTurn) &&
            !hasSettledLiveTurnAnswer(
              getMessagesRef.current?.() ?? messages ?? [],
              event.promptId,
            )
          )
            return;
          setLiveTurn({ owner, promptId: event.promptId });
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
    () => getSidechannelFollowupSuggestion(owner),
    () => undefined,
  );
  const getRankedSuggestion = () =>
    pending
      ? getSidechannelFollowupSuggestion(owner, pending.promptId)
      : (saved ?? restored);
  const rankedSuggestion = useSyncExternalStore(
    subscribeSidechannelFollowupSuggestion,
    getRankedSuggestion,
    getRankedSuggestion,
  );
  const activeFollowupSuggestion =
    sidechannelFollowupSuggestion?.sessionId === sessionId
      ? sidechannelFollowupSuggestion
      : owner &&
          lastFollowupSuggestion &&
          isIgnoredFollowupTurn(
            owner,
            lastFollowupSuggestion.daemonPromptId ??
              lastFollowupSuggestion.promptId,
          )
        ? undefined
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
  const groupPrimaryRef = useRef<string | undefined>(undefined);
  const ignoreIdsRef = useRef<readonly (string | undefined)[]>([]);
  const previousSessionIdRef = useRef(owner);
  useLayoutEffect(() => {
    const previousSessionId = previousSessionIdRef.current;
    previousSessionIdRef.current = owner;
    if (previousSessionId === owner) return;
    controller.clear();
    if (previousSessionId) clearSidechannelFollowupGhost(previousSessionId);
    liveTurnRef.current = undefined;
    setLiveTurn(undefined);
    lastPushedPromptIdRef.current = undefined;
  }, [controller, owner]);

  const clear = useCallback(() => {
    // Clear local controller state immediately (no debounce) — the
    // user is about to type, so a 300ms-delayed display would be
    // jarring.
    controller.clear();
    // Drop the store's cached suggestion so the effect doesn't re-push
    // it. Also so that a reconnecting peer client doesn't see a stale
    // suggestion in the SDK reducer's sidechannel.
    clearStoreFollowupSuggestion(store);
    if (owner) clearSidechannelFollowupSuggestion(owner);
    liveTurnRef.current = undefined;
    setLiveTurn(undefined);
    lastPushedPromptIdRef.current = undefined;
  }, [controller, owner, store]);

  const onAcceptFollowup = useCallback(
    (
      method?: 'tab' | 'enter' | 'right',
      options?: { skipOnAccept?: boolean },
    ) => {
      controller.accept(method, options);
      if (groupPrimaryRef.current) {
        controller.setSuggestion(groupPrimaryRef.current);
        return;
      }
      // Same invalidation rationale as `clear` — once the suggestion is
      // consumed, the store should not redeliver it.
      clearStoreFollowupSuggestion(store);
      if (owner) clearSidechannelFollowupGhost(owner);
      lastPushedPromptIdRef.current = undefined;
    },
    [controller, owner, store],
  );

  const onDismissFollowup = useCallback(() => {
    if (!controller.dismiss(!!liveTurnRef.current)) return;
    clearStoreFollowupSuggestion(store);
    if (owner) ignoreSidechannelFollowupSuggestion(owner, ignoreIdsRef.current);
    liveTurnRef.current = undefined;
    setLiveTurn(undefined);
    lastPushedPromptIdRef.current = undefined;
  }, [controller, owner, store]);

  const canEvaluateFollowup = Boolean(
    enabled &&
      rankedSuggestion?.suggestions?.length &&
      liveTurn &&
      owner &&
      (!status || status === 'connected') &&
      !localPrompt &&
      !catchingUp &&
      !loadingTranscript,
  );

  // Subscribe to a primitive digest so unrelated store updates do not render.
  const subscribeStore = useCallback(
    (listener: () => void) =>
      typeof store.subscribe === 'function'
        ? store.subscribe(listener)
        : () => {},
    [store],
  );
  const answer = useSyncExternalStore(
    subscribeStore,
    () => {
      if (!canEvaluateFollowup || !liveTurn) return undefined;
      const blocks = store.getSnapshot?.().blocks;
      if (!messages && blocks && hasStreamingForegroundTail(blocks))
        return undefined;
      return answerDigest(
        messages ?? getMessagesRef.current?.() ?? [],
        liveTurn.promptId,
        !pending,
      );
    },
    () => undefined,
  );
  const followupSuggestions = useMemo(() => {
    const raw = rankedSuggestion?.suggestions;
    const verified = pending
      ? true
      : saved
        ? answer === saved.answer
        : Boolean(restoredTurn);
    return answer && raw && verified
      ? normalizeFollowupSuggestions(raw)
      : EMPTY_FOLLOWUP_SUGGESTIONS;
  }, [answer, pending, rankedSuggestion, restoredTurn, saved]);
  const groupPrimary =
    followupSuggestions.length > 0 && !isTouch
      ? followupSuggestions[0]
      : undefined;
  const singleSuggestion =
    followupSuggestions.length === 0
      ? (activeFollowupSuggestion?.suggestion ?? null)
      : null;
  const ghostSuggestion = groupPrimary ?? singleSuggestion;
  const singleTurnId =
    activeFollowupSuggestion?.daemonPromptId ??
    activeFollowupSuggestion?.promptId;
  const followupGroupKey = liveTurn
    ? JSON.stringify([owner, liveTurn.promptId])
    : undefined;
  const ghostKey = groupPrimary
    ? `group:${followupGroupKey}:${groupPrimary}`
    : followupSuggestions.length > 0
      ? undefined
      : singleTurnId;
  // The latest frame can already belong to the next turn while the verified
  // group is still visible. Ignore only the IDs of the displayed suggestion.
  const ignoreIds = followupSuggestions.length
    ? [
        liveTurn?.promptId,
        activeFollowupSuggestion?.daemonPromptId === liveTurn?.promptId
          ? activeFollowupSuggestion?.promptId
          : undefined,
      ]
    : [singleTurnId, activeFollowupSuggestion?.promptId];

  useLayoutEffect(() => {
    groupPrimaryRef.current = groupPrimary;
    ignoreIdsRef.current = ignoreIds;
  });

  useLayoutEffect(() => {
    if (ghostKey === lastPushedPromptIdRef.current) return;
    lastPushedPromptIdRef.current = ghostKey;
    setSuggestion(ghostSuggestion);
  }, [ghostKey, ghostSuggestion, setSuggestion]);

  useLayoutEffect(() => {
    liveTurnRef.current = followupSuggestions.length ? liveTurn : undefined;
    if (owner && pending && answer && followupSuggestions.length) {
      if (followupGroup(owner)?.promptId !== pending.promptId) {
        rememberGroup(owner, pending.promptId, answer, followupSuggestions);
      }
      setLiveTurn(undefined);
    }
    return () => {
      liveTurnRef.current = undefined;
    };
  }, [owner, pending, answer, followupSuggestions, liveTurn]);

  const onDismissFollowupItem = useCallback(
    (text: string) => {
      if (
        !owner ||
        !liveTurn ||
        liveTurnRef.current !== liveTurn ||
        !answer ||
        !followupSuggestions.includes(text)
      )
        return;
      const remaining = followupSuggestions.filter((item) => item !== text);
      if (!remaining.length) {
        onDismissFollowup();
        return;
      }
      rememberGroup(owner, liveTurn.promptId, answer, remaining);
    },
    [answer, followupSuggestions, liveTurn, onDismissFollowup, owner],
  );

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
      onDismissFollowupItem,
      followupGroupKey,
      followupSuggestions,
      onFireFollowup,
      clear,
    }),
    [
      state,
      onAcceptFollowup,
      onDismissFollowup,
      onDismissFollowupItem,
      followupGroupKey,
      followupSuggestions,
      onFireFollowup,
      clear,
    ],
  );
}
