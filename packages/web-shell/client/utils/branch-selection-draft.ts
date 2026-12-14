/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export const BRANCH_SELECTION_DRAFT_PREFIX = '\0qwen-branch-draft:1:';

export function loadPersistedBranchSelection(
  storageKey: string,
): string | undefined {
  try {
    const value = localStorage.getItem(storageKey);
    if (!value?.startsWith(BRANCH_SELECTION_DRAFT_PREFIX)) return;
    const saved = JSON.parse(value.slice(BRANCH_SELECTION_DRAFT_PREFIX.length));
    return typeof saved?.text === 'string' ? saved.text : undefined;
  } catch {
    return undefined;
  }
}

export function normalizeBranchSelectionDraft(text: string): string {
  const normalized = text.replace(/\r\n?/g, '\n');
  // A quote that starts like a command must still submit as ordinary text.
  const leading = normalized.trimStart()[0];
  return leading === '/' || leading === '!'
    ? normalized
        .split('\n')
        .map((line) => `> ${line}`)
        .join('\n')
    : normalized;
}
