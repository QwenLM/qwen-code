/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useLayoutEffect, useMemo, useRef } from 'react';
import type { Message } from '../adapters/types';
import { isTurnStartMessage } from './artifacts/attach-turn-outputs';

interface HistoricalTurns {
  messageIds: Set<string>;
  promptKeys: Map<string, object>;
  expanded: Set<string>;
  edges: Set<string>;
}

// A page can start partway through a turn. When its prompt arrives later,
// keep the steps that were already on screen, even for an interior turn.
export function splitTurnIds(
  messages: readonly Message[],
  previousIds: ReadonlySet<string>,
) {
  const ids: string[] = [];
  let prompt: string | undefined;
  for (const message of messages) {
    if (isTurnStartMessage(message)) {
      prompt = previousIds.has(message.id) ? undefined : message.id;
    } else if (prompt !== undefined && previousIds.has(message.id)) {
      ids.push(prompt);
      prompt = undefined;
    }
  }
  return ids;
}

// A timeline page can append new rows and evict old ones in the same commit.
// Keep the original fold decision and prompt measurement for retained turns.
// Only the current edges have potentially incomplete metrics.
export function useHistoricalTurns(
  messages: readonly Message[],
  turns?: ReadonlyMap<string, number>,
) {
  const committed = useRef<HistoricalTurns | undefined>(undefined);
  const current = useMemo(() => {
    if (!turns) return undefined;
    const previous = committed.current;
    const promptKeys = new Map<string, object>();
    const expanded = new Set(
      previous ? splitTurnIds(messages, previous.messageIds) : [],
    );
    const edges = new Set<string>();
    for (const [id, index] of turns) {
      const key = previous?.promptKeys.get(id);
      promptKeys.set(id, key ?? {});
      const edge = index === 0 || index === turns.size - 1;
      if (edge) edges.add(id);
      if (key ? previous?.expanded.has(id) : edge) expanded.add(id);
    }
    return {
      messageIds: new Set(messages.map((m) => m.id)),
      promptKeys,
      expanded,
      edges,
    };
  }, [messages, turns]);
  useLayoutEffect(() => {
    committed.current = current;
  }, [current]);
  return current;
}
