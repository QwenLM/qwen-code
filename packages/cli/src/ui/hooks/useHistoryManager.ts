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

export interface UseHistoryManagerReturn {
  history: HistoryItem[];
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
  const [{ history, sessionId }, setTranscript] = useState(() => ({
    history: [] as HistoryItem[],
    sessionId: initialSessionId,
  }));
  const setHistory = useCallback(
    (update: (items: HistoryItem[]) => HistoryItem[]) => {
      setTranscript((previous) => {
        const history = update(previous.history);
        return history === previous.history
          ? previous
          : { ...previous, history };
      });
    },
    [],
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
      setTranscript((previous) => ({
        history: newHistory,
        sessionId: sessionId ?? previous.sessionId,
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

      setHistory((prevHistory) => {
        if (prevHistory.length > 0) {
          const lastItem = prevHistory[prevHistory.length - 1];
          // Prevent adding duplicate consecutive user messages
          if (
            lastItem.type === 'user' &&
            newItem.type === 'user' &&
            lastItem.text === newItem.text &&
            lastItem.recallText === newItem.recallText
          ) {
            return prevHistory; // Don't add the duplicate
          }
        }

        const newHistory = [...prevHistory, newItem];
        if (debugLogger.isEnabled()) {
          const textSize = newItem.text?.length ?? 0;
          debugLogger.debug(
            `[ADD_ITEM] type=${newItem.type}, ` +
              `textSize=${textSize}, ` +
              `historyLength=${newHistory.length}`,
          );
        }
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
          return coalesceFindingsHistoryItems(newHistory);
        }
        return newHistory;
      });
      return id; // Return the generated ID (even if not added, to keep signature)
    },
    [getNextMessageId, setHistory],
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
      setHistory((prevHistory) => {
        let updated = false;
        const nextHistory = prevHistory.map((item) => {
          if (item.id === id) {
            updated = true;
            // Apply updates based on whether it's an object or a function
            const newUpdates =
              typeof updates === 'function' ? updates(item) : updates;
            return { ...item, ...newUpdates } as HistoryItem;
          }
          return item;
        });
        if (!updated) {
          debugLogger.debug(
            `Skipped history update; item ${id} was not found.`,
          );
          return prevHistory;
        }
        return nextHistory;
      });
    },
    [setHistory],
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
    }));
    messageIdCounterRef.current = 0;
    lastMessageIdRef.current = 0;
  }, []);

  // Truncates history to exclude the item with the given ID and everything after it.
  const truncateToItem = useCallback(
    (itemId: number) => {
      setHistory((prev) => {
        const index = prev.findIndex((h) => h.id === itemId);
        return index === -1 ? prev : prev.slice(0, index);
      });
    },
    [setHistory],
  );

  const compactOldItems = useCallback(() => {
    setHistory((prev) => {
      if (prev.length === 0) return prev;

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
      const thoughtsToDrop = Math.max(
        0,
        totalThoughts - UI_COMPACT_KEEP_RECENT,
      );
      const toolGroupsToCompact = Math.max(
        0,
        totalToolGroupsWithOutput - UI_COMPACT_KEEP_RECENT,
      );
      const assistantImageItemsToCompact = Math.max(
        0,
        totalAssistantItemsWithImages - UI_COMPACT_KEEP_RECENT,
      );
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

      if (
        thoughtRemoved > 0 ||
        toolGroupsCompacted > 0 ||
        assistantImageItemsCompacted > 0
      ) {
        if (debugLogger.isEnabled()) {
          debugLogger.debug(
            `[COMPACT_UI_HISTORY] removed ${thoughtRemoved} thought item(s), ` +
              `compacted ${assistantImageItemsCompacted} assistant image item(s), ` +
              `compacted ${toolGroupsCompacted} tool group(s), ` +
              `historyLength ${prev.length} -> ${next.length}, ` +
              `memory=${(process.memoryUsage().heapUsed / 1024 / 1024).toFixed(1)}MB`,
          );
        }
      }
      return thoughtRemoved > 0 ||
        toolGroupsCompacted > 0 ||
        assistantImageItemsCompacted > 0
        ? next
        : prev;
    });
  }, [setHistory]);

  return useMemo(
    () => ({
      history,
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
