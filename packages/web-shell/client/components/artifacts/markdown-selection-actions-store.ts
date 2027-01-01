/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useSyncExternalStore } from 'react';
import { writeUiPreference } from '../../config/desktop-ui-preferences';

export const MARKDOWN_SELECTION_ACTIONS_STORAGE_KEY =
  'qwen-code-web-shell-markdown-selection-actions';

export const MAX_MARKDOWN_SELECTION_ACTIONS = 12;

export interface MarkdownSelectionAction {
  id: string;
  label: string;
  prefix: string;
}

type TranslateFn = (
  key: string,
  vars?: Record<string, string | number>,
) => string;

export function getDefaultMarkdownSelectionActions(
  t: TranslateFn,
): readonly MarkdownSelectionAction[] {
  return [
    {
      id: 'remove',
      label: t('artifact.selectionActionRemove'),
      prefix: t('artifact.selectionActionRemovePrefix'),
    },
    {
      id: 'go-deeper',
      label: t('artifact.selectionActionGoDeeper'),
      prefix: t('artifact.selectionActionGoDeeperPrefix'),
    },
    {
      id: 'rephrase',
      label: t('artifact.selectionActionRephrase'),
      prefix: t('artifact.selectionActionRephrasePrefix'),
    },
  ];
}

function normalizeActions(
  raw: unknown,
): readonly MarkdownSelectionAction[] | null {
  if (!Array.isArray(raw)) return null;
  const seenIds = new Set<string>();
  const normalized: MarkdownSelectionAction[] = [];
  for (const item of raw) {
    if (normalized.length >= MAX_MARKDOWN_SELECTION_ACTIONS) break;
    if (typeof item !== 'object' || item === null) continue;
    const record = item as Record<string, unknown>;
    const label = typeof record.label === 'string' ? record.label.trim() : '';
    const prefix =
      typeof record.prefix === 'string' && record.prefix.trim().length > 0
        ? record.prefix
        : '';
    if (!label || !prefix) continue;
    let id =
      typeof record.id === 'string' && record.id.trim().length > 0
        ? record.id.trim()
        : `custom-${normalized.length + 1}`;
    while (seenIds.has(id)) {
      id = `${id}-${normalized.length + 1}`;
    }
    seenIds.add(id);
    normalized.push({ id, label, prefix });
  }
  return normalized;
}

function readStoredActions(): readonly MarkdownSelectionAction[] | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(
      MARKDOWN_SELECTION_ACTIONS_STORAGE_KEY,
    );
    if (raw === null) return null;
    return normalizeActions(JSON.parse(raw));
  } catch {
    return null;
  }
}

let cachedCustomActions: readonly MarkdownSelectionAction[] | null = null;
let initialized = false;
const listeners = new Set<() => void>();
let storageListenerAttached = false;

function ensureInitialized() {
  if (!initialized) {
    initialized = true;
    cachedCustomActions = readStoredActions();
  }
  if (!storageListenerAttached && typeof window !== 'undefined') {
    storageListenerAttached = true;
    window.addEventListener('storage', (event) => {
      if (
        event.key !== null &&
        event.key !== MARKDOWN_SELECTION_ACTIONS_STORAGE_KEY
      ) {
        return;
      }
      cachedCustomActions = readStoredActions();
      emitChange();
    });
  }
}

function emitChange() {
  for (const listener of listeners) {
    listener();
  }
}

function subscribe(listener: () => void): () => void {
  ensureInitialized();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot(): readonly MarkdownSelectionAction[] | null {
  ensureInitialized();
  return cachedCustomActions;
}

function getServerSnapshot(): readonly MarkdownSelectionAction[] | null {
  return null;
}

export function useCustomMarkdownSelectionActions():
  | readonly MarkdownSelectionAction[]
  | null {
  return useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
}

export function setMarkdownSelectionActions(
  actions: readonly MarkdownSelectionAction[],
): void {
  ensureInitialized();
  const normalized = normalizeActions(actions) ?? [];
  cachedCustomActions = normalized;
  try {
    writeUiPreference(
      MARKDOWN_SELECTION_ACTIONS_STORAGE_KEY,
      JSON.stringify(normalized),
    );
  } catch {
    // Keep the updated preference in memory when storage is unavailable.
  }
  emitChange();
}

export function resetMarkdownSelectionActions(): void {
  ensureInitialized();
  cachedCustomActions = null;
  try {
    writeUiPreference(MARKDOWN_SELECTION_ACTIONS_STORAGE_KEY, null);
  } catch {
    // Keep reset state in memory when storage is unavailable.
  }
  emitChange();
}

export function refreshMarkdownSelectionActionsFromStorage(): void {
  initialized = true;
  cachedCustomActions = readStoredActions();
  emitChange();
}
