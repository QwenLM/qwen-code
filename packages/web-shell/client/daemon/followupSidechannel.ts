/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonFollowupSuggestionData } from '@qwen-code/sdk/daemon';

const listeners = new Set<() => void>();
const suggestionsBySession = new Map<string, DaemonFollowupSuggestionData>();
const rankedByTurn = new Map<string, DaemonFollowupSuggestionData>();

function remember(
  cache: Map<string, DaemonFollowupSuggestionData>,
  key: string,
  suggestion: DaemonFollowupSuggestionData,
): void {
  cache.delete(key);
  cache.set(key, suggestion);
  if (cache.size > 64) cache.delete(cache.keys().next().value!);
}

export function getSidechannelFollowupSuggestion(
  sessionId: string | undefined,
  daemonPromptId?: string,
): DaemonFollowupSuggestionData | undefined {
  if (!sessionId) return undefined;
  return daemonPromptId
    ? rankedByTurn.get(JSON.stringify([sessionId, daemonPromptId]))
    : suggestionsBySession.get(sessionId);
}

export function subscribeSidechannelFollowupSuggestion(
  listener: () => void,
): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function publishSidechannelFollowupSuggestion(
  suggestion: DaemonFollowupSuggestionData,
  replayed = false,
): void {
  if (replayed && !suggestion.suggestion) return;
  const snapshot = {
    ...suggestion,
    ...(suggestion.suggestions
      ? { suggestions: [...suggestion.suggestions] }
      : {}),
  };
  const { sessionId, daemonPromptId, suggestions } = snapshot;
  remember(suggestionsBySession, sessionId, snapshot);
  if (!replayed && daemonPromptId && suggestions?.length) {
    remember(
      rankedByTurn,
      JSON.stringify([sessionId, daemonPromptId]),
      snapshot,
    );
  }
  notifySidechannelFollowupListeners();
}

export function clearSidechannelFollowupGhost(sessionId: string): void {
  if (suggestionsBySession.delete(sessionId))
    notifySidechannelFollowupListeners();
}

export function clearSidechannelFollowupSuggestion(sessionId?: string): void {
  let changed = false;
  if (sessionId === undefined) {
    if (suggestionsBySession.size > 0) {
      suggestionsBySession.clear();
      changed = true;
    }
    if (rankedByTurn.size > 0) {
      rankedByTurn.clear();
      changed = true;
    }
  } else {
    if (suggestionsBySession.delete(sessionId)) changed = true;
    for (const [key, suggestion] of rankedByTurn) {
      if (suggestion.sessionId === sessionId) {
        rankedByTurn.delete(key);
        changed = true;
      }
    }
  }
  if (changed) notifySidechannelFollowupListeners();
}

function notifySidechannelFollowupListeners(): void {
  for (const listener of listeners) {
    listener();
  }
}

export function parseSidechannelFollowupSuggestion(
  event: unknown,
): DaemonFollowupSuggestionData | undefined {
  if (!event || typeof event !== 'object') return undefined;
  const record = event as Record<string, unknown>;
  if (record['type'] !== 'followup_suggestion') return undefined;
  const data = record['data'];
  if (!data || typeof data !== 'object') return undefined;
  const dataRecord = data as Record<string, unknown>;
  const sessionId = dataRecord['sessionId'];
  const suggestion = dataRecord['suggestion'];
  const promptId = dataRecord['promptId'];
  const daemonPromptId = dataRecord['daemonPromptId'];
  const list = dataRecord['suggestions'];
  // `suggestion` is empty when the daemon pushed a chip list only, so an event
  // carries a hint when either the ghost text or the list is non-empty.
  const suggestions = Array.isArray(list)
    ? list
        .filter((item): item is string => typeof item === 'string' && !!item)
        .slice(0, 3)
    : [];
  if (
    typeof sessionId !== 'string' ||
    typeof promptId !== 'string' ||
    (typeof suggestion !== 'string' && suggestions.length === 0) ||
    (typeof suggestion === 'string' &&
      suggestion.length === 0 &&
      suggestions.length === 0)
  ) {
    return undefined;
  }
  return {
    sessionId,
    suggestion: typeof suggestion === 'string' ? suggestion : '',
    ...(suggestions.length > 0 ? { suggestions } : {}),
    promptId,
    ...(typeof daemonPromptId === 'string' && daemonPromptId
      ? { daemonPromptId }
      : {}),
  };
}
