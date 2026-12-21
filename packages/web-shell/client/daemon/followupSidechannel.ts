/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonFollowupSuggestionData,
  DaemonUiEvent,
} from '@qwen-code/sdk/daemon';
import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';

export function followupOwner(
  baseUrl: string | undefined,
  token: string | undefined,
  context: string,
  sessionId: string,
): string {
  return bytesToHex(
    sha256(JSON.stringify([baseUrl, token, context, sessionId])),
  );
}

export const NON_FOREGROUND_USER_SOURCES = new Set([
  'background_notification',
  'background_notification_turn_started',
  'background_task_completed',
  'mid_turn_message_injected',
]);

export function invalidateFollowupOnPrompt(
  owner: string,
  events: readonly DaemonUiEvent[],
) {
  for (const event of events) {
    if (
      event.type !== 'user.text.delta' ||
      event.backgroundTurn ||
      event.parentToolCallId
    )
      continue;
    const source = event.meta?.['source'];
    if (typeof source === 'string' && NON_FOREGROUND_USER_SOURCES.has(source))
      continue;
    const group = followupGroup(owner);
    const restored = restoredByOwner.get(owner);
    const ghost = suggestionsBySession.get(owner);
    if (
      (group && event.promptId !== group.promptId) ||
      (restored && event.promptId !== restored.daemonPromptId) ||
      (ghost &&
        (!ghost.daemonPromptId || event.promptId !== ghost.daemonPromptId))
    )
      clearSidechannelFollowupSuggestion(owner);
  }
}

const STORAGE_KEY = 'qwen:followup:v1';
const TTL = 30 * 60_000;
const MAX_TEXT = 4096;
interface Group {
  promptId: string;
  expires: number;
  answer: string;
  suggestions: string[];
}

function loadGroups() {
  const groups = new Map<string, Group>();
  try {
    // A new tab with an opener can inherit a copy of sessionStorage.
    const navigation = performance.getEntriesByType('navigation')[0] as
      | PerformanceNavigationTiming
      | undefined;
    if (navigation?.type !== 'reload') {
      sessionStorage.removeItem(STORAGE_KEY);
      return groups;
    }
    const rows: unknown = JSON.parse(
      sessionStorage.getItem(STORAGE_KEY) ?? '[]',
    );
    if (Array.isArray(rows))
      for (const row of rows.slice(-64)) {
        if (!Array.isArray(row) || typeof row[0] !== 'string') continue;
        const item = row[1] as Group | undefined;
        if (
          item &&
          typeof item.promptId === 'string' &&
          item.promptId &&
          typeof item.answer === 'string' &&
          typeof item.expires === 'number' &&
          item.expires > Date.now() &&
          item.expires <= Date.now() + TTL &&
          Array.isArray(item.suggestions) &&
          item.suggestions.length <= 3 &&
          item.suggestions.every(
            (s) => typeof s === 'string' && s.length <= MAX_TEXT,
          )
        )
          groups.set(row[0], item);
      }
  } catch {
    /* Storage may be unavailable. */
  }
  return groups;
}

let groups: Map<string, Group> | undefined;
export function followupGroup(owner: string | undefined) {
  if (!owner) return undefined;
  const group = (groups ??= loadGroups()).get(owner);
  return group && group.expires > Date.now() ? group : undefined;
}

function persist() {
  try {
    sessionStorage.removeItem(STORAGE_KEY);
    if (groups?.size)
      sessionStorage.setItem(
        STORAGE_KEY,
        JSON.stringify([...groups].filter(([, g]) => g.expires > Date.now())),
      );
  } catch {
    /* Keep in-memory navigation working. */
  }
}

export function rememberGroup(
  owner: string,
  promptId: string,
  answer: string,
  suggestions: string[],
) {
  if (
    followupGroup(owner)?.promptId === promptId ||
    suggestions.some((s) => s.length > MAX_TEXT)
  )
    return;
  remember(groups!, owner, {
    promptId,
    answer,
    suggestions: [...suggestions],
    expires: Date.now() + TTL,
  });
  persist();
  notifySidechannelFollowupListeners();
}

const listeners = new Set<() => void>();
const suggestionsBySession = new Map<string, DaemonFollowupSuggestionData>();
const rankedByTurn = new Map<string, DaemonFollowupSuggestionData>();
const restoredByOwner = new Map<string, DaemonFollowupSuggestionData>();

function remember<T>(cache: Map<string, T>, key: string, suggestion: T): void {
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

export function getRestoredFollowupSuggestion(
  owner: string | undefined,
): DaemonFollowupSuggestionData | undefined {
  if (!owner) return undefined;
  return restoredByOwner.get(owner);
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
  sessionId = suggestion.sessionId,
): void {
  if (replayed && !suggestion.suggestion) return;
  const snapshot = {
    ...suggestion,
    ...(suggestion.suggestions
      ? { suggestions: [...suggestion.suggestions] }
      : {}),
  };
  const { daemonPromptId, suggestions } = snapshot;
  if (!replayed) restoredByOwner.delete(sessionId);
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

export function publishRestoredFollowupSuggestion(
  suggestion: DaemonFollowupSuggestionData,
  owner = suggestion.sessionId,
): void {
  if (
    typeof suggestion.sessionId !== 'string' ||
    !suggestion.sessionId ||
    typeof suggestion.promptId !== 'string' ||
    !suggestion.promptId
  )
    return;
  const ghostText =
    typeof suggestion.suggestion === 'string' &&
    suggestion.suggestion.length <= MAX_TEXT
      ? suggestion.suggestion
      : '';
  const list = Array.isArray(suggestion.suggestions)
    ? suggestion.suggestions
        .filter(
          (item): item is string =>
            typeof item === 'string' &&
            item.length > 0 &&
            item.length <= MAX_TEXT,
        )
        .slice(0, 3)
    : [];
  if (!ghostText && list.length === 0) return;
  const daemonPromptId =
    typeof suggestion.daemonPromptId === 'string' && suggestion.daemonPromptId
      ? suggestion.daemonPromptId
      : undefined;
  const snapshot: DaemonFollowupSuggestionData = {
    sessionId: suggestion.sessionId,
    promptId: suggestion.promptId,
    ...(daemonPromptId ? { daemonPromptId } : {}),
    suggestion: ghostText,
    ...(list.length > 0 ? { suggestions: list } : {}),
  };
  const existingGroup = followupGroup(owner);
  if (
    existingGroup &&
    daemonPromptId &&
    existingGroup.promptId !== daemonPromptId
  ) {
    groups!.delete(owner);
    persist();
  }
  if (ghostText) {
    remember(suggestionsBySession, owner, snapshot);
  }
  if (daemonPromptId && list.length > 0) {
    remember(restoredByOwner, owner, snapshot);
  }
  notifySidechannelFollowupListeners();
}

export function clearSidechannelFollowupGhost(sessionId: string): void {
  if (suggestionsBySession.delete(sessionId))
    notifySidechannelFollowupListeners();
}

export function clearSidechannelFollowupSuggestion(sessionId?: string): void {
  groups ??= loadGroups();
  let changed =
    sessionId === undefined ? groups.size > 0 : groups.delete(sessionId);
  if (sessionId === undefined) groups.clear();
  if (changed) persist();
  if (sessionId === undefined) {
    if (suggestionsBySession.size > 0) {
      suggestionsBySession.clear();
      changed = true;
    }
    if (rankedByTurn.size > 0) {
      rankedByTurn.clear();
      changed = true;
    }
    if (restoredByOwner.size > 0) {
      restoredByOwner.clear();
      changed = true;
    }
  } else {
    if (suggestionsBySession.delete(sessionId)) changed = true;
    if (restoredByOwner.delete(sessionId)) changed = true;
    for (const [key, suggestion] of rankedByTurn) {
      if (key === JSON.stringify([sessionId, suggestion.daemonPromptId])) {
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
