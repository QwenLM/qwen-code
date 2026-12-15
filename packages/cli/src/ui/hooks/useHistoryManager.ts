/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { useState, useRef, useCallback, useMemo } from 'react';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import type { HistoryItem, HistoryItemWithoutId } from '../types.js';
import {
  coalesceFindingsHistoryItems,
  isFindingsListDisplay,
} from '../utils/findings-coalescing.js';
import {
  getRealUserPromptText,
  realUserPromptTexts,
} from '../utils/historyUtils.js';
import process from 'node:process';

const debugLogger = createDebugLogger('HISTORY_MANAGER');

// Type for the updater function passed to updateHistoryItem
type HistoryItemUpdater = (
  prevItem: HistoryItem,
) => Partial<HistoryItemWithoutId>;

export const UI_COMPACT_CLEARED_MESSAGE = '[Old tool result content cleared]';
export const UI_COMPACT_CLEARED_IMAGE_MESSAGE =
  '[Old assistant image content cleared]';
const UI_COMPACT_KEEP_RECENT = 20;

export const MAX_HISTORY_TURNS = 200;
export const MAX_HISTORY_ITEMS = 2000;
export const MAX_SESSION_USER_MESSAGES = 500;

function isTurnBoundaryItem(item: HistoryItem): boolean {
  return item.type === 'user' && item.sentToModel !== false;
}

/**
 * Bounds in-memory UI history to the most recent `maxTurns` user turns and at
 * most `maxItems` total items while leaving full history persisted on disk.
 * Returns `items` unchanged (preserving reference identity) when already within
 * bounds.
 */
export function boundHistoryWindow(
  items: HistoryItem[],
  maxTurns: number = MAX_HISTORY_TURNS,
  maxItems: number = MAX_HISTORY_ITEMS,
): HistoryItem[] {
  if (items.length === 0) return items;

  const turnCap = Math.max(1, maxTurns);
  const itemCap = Math.max(1, maxItems);

  let startIndex = 0;
  let turnsSeen = 0;
  let turnWindowStart = -1;

  for (let i = items.length - 1; i >= 0; i--) {
    if (isTurnBoundaryItem(items[i]!)) {
      turnsSeen++;
      if (turnsSeen === turnCap) {
        turnWindowStart = i;
      } else if (turnsSeen > turnCap) {
        startIndex = turnWindowStart;
        break;
      }
    }
  }

  if (items.length - startIndex > itemCap) {
    startIndex = items.length - itemCap;
  }

  return startIndex === 0 ? items : items.slice(startIndex);
}

function capSessionUserMessages(
  messages: readonly string[],
): readonly string[] {
  return messages.length > MAX_SESSION_USER_MESSAGES
    ? messages.slice(messages.length - MAX_SESSION_USER_MESSAGES)
    : messages;
}

/**
 * The recall entries whose history items `boundHistoryWindow` already evicted.
 * Eviction only drops the oldest items, so those entries form a prefix of the
 * maintained list and must be re-attached whenever recall is rebuilt from
 * resident history alone.
 */
function evictedPromptPrefix(
  sessionUserMessages: readonly string[],
  residentHistory: readonly HistoryItem[],
): readonly string[] {
  const residentPrompts = realUserPromptTexts(residentHistory).length;
  return sessionUserMessages.slice(
    0,
    Math.max(0, sessionUserMessages.length - residentPrompts),
  );
}

export interface CompactHistoryResult {
  items: HistoryItem[];
  thoughtRemoved: number;
  toolGroupsCompacted: number;
  assistantImageItemsCompacted: number;
}

export function compactHistoryItems(prev: HistoryItem[]): CompactHistoryResult {
  if (prev.length === 0) {
    return {
      items: prev,
      thoughtRemoved: 0,
      toolGroupsCompacted: 0,
      assistantImageItemsCompacted: 0,
    };
  }

  let thoughtRemoved = 0;
  let toolGroupsCompacted = 0;
  let assistantImageItemsCompacted = 0;

  let totalThoughts = 0;
  let totalToolGroupsWithOutput = 0;
  let totalAssistantItemsWithImages = 0;
  for (const item of prev) {
    if (
      item.type === 'gemini_thought' ||
      item.type === 'gemini_thought_content'
    ) {
      totalThoughts++;
    } else if (
      (item.type === 'gemini' || item.type === 'gemini_content') &&
      (item.images?.length || item.omittedImageCount)
    ) {
      totalAssistantItemsWithImages++;
    } else if (
      item.type === 'tool_group' &&
      item.tools.some(
        (t) =>
          (t.resultDisplay != null &&
            t.resultDisplay !== UI_COMPACT_CLEARED_MESSAGE) ||
          t.detailedDisplay != null ||
          Boolean(t.images?.length || t.omittedImageCount),
      )
    ) {
      totalToolGroupsWithOutput++;
    }
  }
  const thoughtsToDrop = Math.max(0, totalThoughts - UI_COMPACT_KEEP_RECENT);
  const toolGroupsToCompact = Math.max(
    0,
    totalToolGroupsWithOutput - UI_COMPACT_KEEP_RECENT,
  );
  const assistantImageItemsToCompact = Math.max(
    0,
    totalAssistantItemsWithImages - UI_COMPACT_KEEP_RECENT,
  );

  if (
    thoughtsToDrop === 0 &&
    toolGroupsToCompact === 0 &&
    assistantImageItemsToCompact === 0
  ) {
    return {
      items: prev,
      thoughtRemoved: 0,
      toolGroupsCompacted: 0,
      assistantImageItemsCompacted: 0,
    };
  }

  let thoughtsDropped = 0;
  let toolGroupsSeen = 0;
  let assistantImageItemsSeen = 0;

  const next = prev
    .filter((item) => {
      if (
        item.type === 'gemini_thought' ||
        item.type === 'gemini_thought_content'
      ) {
        if (thoughtsDropped < thoughtsToDrop) {
          thoughtsDropped++;
          thoughtRemoved++;
          return false;
        }
      }
      return true;
    })
    .map((item) => {
      if (
        (item.type === 'gemini' || item.type === 'gemini_content') &&
        (item.images?.length || item.omittedImageCount)
      ) {
        assistantImageItemsSeen++;
        if (assistantImageItemsSeen <= assistantImageItemsToCompact) {
          assistantImageItemsCompacted++;
          return {
            ...item,
            text: item.text
              ? `${item.text}\n\n${UI_COMPACT_CLEARED_IMAGE_MESSAGE}`
              : UI_COMPACT_CLEARED_IMAGE_MESSAGE,
            images: undefined,
            omittedImageCount: undefined,
          };
        }
      }
      if (item.type !== 'tool_group') return item;
      // Check for any non-null resultDisplay (covers string, FileDiff,
      // AnsiOutputDisplay, AgentResultDisplay, etc.), a lingering
      // `detailedDisplay`, or image payloads. Every retained output form
      // must participate in the same keep-recent limit.
      const hasOldOutput = item.tools.some(
        (t) =>
          (t.resultDisplay != null &&
            t.resultDisplay !== UI_COMPACT_CLEARED_MESSAGE) ||
          t.detailedDisplay != null ||
          Boolean(t.images?.length || t.omittedImageCount),
      );
      if (!hasOldOutput) return item;
      toolGroupsSeen++;
      if (toolGroupsSeen > toolGroupsToCompact) return item;
      toolGroupsCompacted++;
      return {
        ...item,
        tools: item.tools.map((t) => {
          if (
            (t.resultDisplay != null &&
              t.resultDisplay !== UI_COMPACT_CLEARED_MESSAGE) ||
            t.detailedDisplay != null ||
            t.images?.length ||
            t.omittedImageCount
          ) {
            // Also drop `detailedDisplay` (the raw functionResponse text
            // kept for the Ctrl+O full-detail transcript): clearing only
            // `resultDisplay` would let a post-compaction transcript reopen
            // re-surface the supposedly cleared read/search/list output,
            // defeating the memory/privacy compaction. The `detailedDisplay`
            // and `images` arms keep the guard robust when a tool carries
            // raw detail or media without a `resultDisplay`.
            return {
              ...t,
              resultDisplay: UI_COMPACT_CLEARED_MESSAGE,
              detailedDisplay: undefined,
              supersededFindingsDisplay: undefined,
              images: undefined,
              omittedImageCount: undefined,
            };
          }
          return t;
        }),
      };
    });

  return {
    items:
      thoughtRemoved > 0 ||
      toolGroupsCompacted > 0 ||
      assistantImageItemsCompacted > 0
        ? next
        : prev,
    thoughtRemoved,
    toolGroupsCompacted,
    assistantImageItemsCompacted,
  };
}

/**
 * Returns a bounded, compacted UI history snapshot suitable for checkpoint
 * serialization so checkpoints never serialize unbounded history or stale
 * heavy tool/media payloads.
 */
export function prepareHistoryForCheckpoint(
  history: HistoryItem[],
): HistoryItem[] {
  return compactHistoryItems(boundHistoryWindow(history)).items;
}

export interface UseHistoryManagerReturn {
  history: HistoryItem[];
  /** Incrementally maintained real user prompt texts for ↑-arrow recall. */
  sessionUserMessages?: readonly string[];
  /** The session owning the history currently committed in the UI. */
  sessionId?: string;
  addItem: (itemData: HistoryItemWithoutId, baseTimestamp: number) => number; // Returns the generated ID
  updateItem: (
    id: number,
    updates: Partial<HistoryItemWithoutId> | HistoryItemUpdater,
  ) => void;
  clearItems: (sessionId?: string) => void;
  loadHistory: (newHistory: HistoryItem[], sessionId?: string) => void;
  truncateToItem: (itemId: number) => void;
  compactOldItems: () => void;
}

/**
 * Custom hook to manage the chat history state.
 *
 * Encapsulates the history array, message ID generation, adding items,
 * updating items, and clearing the history.
 */
export function useHistory(initialSessionId?: string): UseHistoryManagerReturn {
  const [{ history, sessionId, sessionUserMessages }, setTranscript] = useState(
    () => ({
      history: [] as HistoryItem[],
      sessionId: initialSessionId,
      sessionUserMessages: [] as readonly string[],
    }),
  );
  const messageIdCounterRef = useRef(0);
  const lastMessageIdRef = useRef(0);

  // Generates a unique message ID based on a timestamp and a counter.
  // Callers pass bases captured at different wall-clock times: a turn's items
  // reuse the timestamp taken at submitQuery entry, while notification items
  // are minted mid-turn from onRequestStarted with a fresh Date.now(). When
  // the ms gap between two bases equals the counter delta between the two
  // mints, base + counter repeats — a duplicate React key in the <Static>
  // transcript. Clamp against the last minted id so ids stay strictly
  // increasing no matter which base a caller supplies.
  const getNextMessageId = useCallback((baseTimestamp: number): number => {
    messageIdCounterRef.current += 1;
    const id = Math.max(
      baseTimestamp + messageIdCounterRef.current,
      lastMessageIdRef.current + 1,
    );
    lastMessageIdRef.current = id;
    return id;
  }, []);

  const loadHistory = useCallback(
    (newHistory: HistoryItem[], sessionId?: string) => {
      const bounded = boundHistoryWindow(newHistory);
      // Read the unbounded transcript, not `bounded`: a resumed session may
      // hold more turns than the resident window, and ↑-recall should still
      // offer them.
      const nextUserMessages = capSessionUserMessages(
        realUserPromptTexts(newHistory),
      );
      setTranscript((previous) => ({
        history: bounded,
        sessionId: sessionId ?? previous.sessionId,
        sessionUserMessages: nextUserMessages,
      }));
      // Restored transcripts stamp items with IDs relative to their own load
      // timestamp (base + 1..N, see buildResumedHistoryItems). Advance the ID
      // counter past the highest loaded ID so a subsequent addItem — which
      // computes Date.now() + ++counter — cannot land inside the restored
      // range and duplicate a React key in the <Static> transcript. The next
      // getNextMessageId call increments again, so equality here still yields
      // maxLoadedId + 1 at the earliest.
      let maxLoadedId = 0;
      for (const item of newHistory) {
        if (item.id > maxLoadedId) {
          maxLoadedId = item.id;
        }
      }
      messageIdCounterRef.current = Math.max(
        messageIdCounterRef.current,
        maxLoadedId - Date.now(),
      );
      lastMessageIdRef.current = Math.max(
        lastMessageIdRef.current,
        maxLoadedId,
      );
    },
    [],
  );

  // Adds a new item to the history state with a unique ID.
  const addItem = useCallback(
    (itemData: HistoryItemWithoutId, baseTimestamp: number): number => {
      const id = getNextMessageId(baseTimestamp);
      const newItem: HistoryItem = { ...itemData, id } as HistoryItem;
      const newUserPromptText = getRealUserPromptText(newItem);

      setTranscript((previous) => {
        const prevHistory = previous.history;
        if (prevHistory.length > 0) {
          const lastItem = prevHistory[prevHistory.length - 1];
          // Prevent adding duplicate consecutive user messages
          if (
            lastItem.type === 'user' &&
            newItem.type === 'user' &&
            lastItem.text === newItem.text &&
            lastItem.recallText === newItem.recallText
          ) {
            return previous; // Don't add the duplicate
          }
        }

        let nextHistory: HistoryItem[] = [...prevHistory, newItem];
        // A delivered report_findings list REPLACES the session's earlier
        // one; collapse the superseded displays the moment the new group
        // commits so live history, the Ctrl+O transcript, and every
        // re-render surface show only the latest list.
        if (
          newItem.type === 'tool_group' &&
          newItem.tools.some((tool) =>
            isFindingsListDisplay(tool.resultDisplay),
          )
        ) {
          nextHistory = coalesceFindingsHistoryItems(nextHistory);
        }
        nextHistory = boundHistoryWindow(nextHistory);

        if (debugLogger.isEnabled()) {
          const textSize = newItem.text?.length ?? 0;
          debugLogger.debug(
            `[ADD_ITEM] type=${newItem.type}, ` +
              `textSize=${textSize}, ` +
              `historyLength=${nextHistory.length}`,
          );
        }

        const nextUserMessages =
          newUserPromptText !== undefined
            ? capSessionUserMessages([
                ...previous.sessionUserMessages,
                newUserPromptText,
              ])
            : previous.sessionUserMessages;

        return {
          ...previous,
          history: nextHistory,
          sessionUserMessages: nextUserMessages,
        };
      });
      return id; // Return the generated ID (even if not added, to keep signature)
    },
    [getNextMessageId],
  );

  /**
   * Updates an existing history item identified by its ID.
   * @deprecated Prefer not to update history item directly as we are currently
   * rendering all history items in <Static /> for performance reasons. Only use
   * if ABSOLUTELY NECESSARY
   */
  //
  const updateItem = useCallback(
    (
      id: number,
      updates: Partial<HistoryItemWithoutId> | HistoryItemUpdater,
    ) => {
      setTranscript((previous) => {
        const prevHistory = previous.history;
        let updated = false;
        let userPromptChanged = false;
        const nextHistory = prevHistory.map((item) => {
          if (item.id === id) {
            updated = true;
            // Apply updates based on whether it's an object or a function
            const newUpdates =
              typeof updates === 'function' ? updates(item) : updates;
            const nextItem = { ...item, ...newUpdates } as HistoryItem;
            if (
              getRealUserPromptText(item) !== getRealUserPromptText(nextItem)
            ) {
              userPromptChanged = true;
            }
            return nextItem;
          }
          return item;
        });
        if (!updated) {
          debugLogger.debug(
            `Skipped history update; item ${id} was not found.`,
          );
          return previous;
        }
        return {
          ...previous,
          history: nextHistory,
          sessionUserMessages: userPromptChanged
            ? capSessionUserMessages([
                ...evictedPromptPrefix(
                  previous.sessionUserMessages,
                  prevHistory,
                ),
                ...realUserPromptTexts(nextHistory),
              ])
            : previous.sessionUserMessages,
        };
      });
    },
    [],
  );

  // Clears the entire history state and resets the ID counter.
  const clearItems = useCallback((sessionId?: string) => {
    if (debugLogger.isEnabled()) {
      debugLogger.debug(
        `[CLEAR_HISTORY] Clearing history, memory before=${(process.memoryUsage().heapUsed / 1024 / 1024).toFixed(1)}MB`,
      );
    }
    setTranscript((previous) => ({
      history: [],
      sessionId: sessionId ?? previous.sessionId,
      sessionUserMessages: [],
    }));
    messageIdCounterRef.current = 0;
    lastMessageIdRef.current = 0;
  }, []);

  // Truncates history to exclude the item with the given ID and everything after it.
  const truncateToItem = useCallback((itemId: number) => {
    setTranscript((previous) => {
      const index = previous.history.findIndex((h) => h.id === itemId);
      if (index === -1) return previous;
      const truncated = previous.history.slice(0, index);
      return {
        ...previous,
        history: truncated,
        sessionUserMessages: capSessionUserMessages([
          ...evictedPromptPrefix(
            previous.sessionUserMessages,
            previous.history,
          ),
          ...realUserPromptTexts(truncated),
        ]),
      };
    });
  }, []);

  const compactOldItems = useCallback(() => {
    setTranscript((previous) => {
      const {
        items: next,
        thoughtRemoved,
        toolGroupsCompacted,
        assistantImageItemsCompacted,
      } = compactHistoryItems(previous.history);

      if (next === previous.history) {
        return previous;
      }

      if (debugLogger.isEnabled()) {
        debugLogger.debug(
          `[COMPACT_UI_HISTORY] removed ${thoughtRemoved} thought item(s), ` +
            `compacted ${assistantImageItemsCompacted} assistant image item(s), ` +
            `compacted ${toolGroupsCompacted} tool group(s), ` +
            `historyLength ${previous.history.length} -> ${next.length}, ` +
            `memory=${(process.memoryUsage().heapUsed / 1024 / 1024).toFixed(1)}MB`,
        );
      }

      return {
        ...previous,
        history: next,
      };
    });
  }, []);

  return useMemo(
    () => ({
      history,
      sessionUserMessages,
      sessionId,
      addItem,
      updateItem,
      clearItems,
      loadHistory,
      truncateToItem,
      compactOldItems,
    }),
    [
      history,
      sessionUserMessages,
      sessionId,
      addItem,
      updateItem,
      clearItems,
      loadHistory,
      truncateToItem,
      compactOldItems,
    ],
  );
}
