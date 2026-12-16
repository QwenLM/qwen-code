/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { followupKey } from '../daemon/useDaemonFollowupSuggestion';

export type SuggestionFillOutcome =
  | 'filled'
  | 'failed'
  | 'draft'
  | 'shell'
  | 'unavailable';

interface SuggestionComposer {
  getText(): string;
  isShellMode(): boolean;
  hasInput?(): boolean;
  insertText?(text: string): void;
  setText?(text: string): void;
}

export interface FillComposerSuggestionOptions {
  apply?: 'insert' | 'set';
  expand?: () => void;
  replaceDraft?: boolean;
  onBeforeReplace?: () => void;
}

/**
 * Single eligibility rule for suggestion surfaces that fill the composer:
 * refuse in shell mode, preserve an existing draft unless replacement is
 * explicitly requested, and expand a collapsed composer before writing.
 */
export function fillComposerSuggestion(
  editor: SuggestionComposer | null | undefined,
  text: string,
  options: FillComposerSuggestionOptions = {},
): SuggestionFillOutcome {
  if (!editor) return 'unavailable';
  if (editor.isShellMode()) return 'shell';
  if (
    !options.replaceDraft &&
    (editor.getText() !== '' || Boolean(editor.hasInput?.()))
  ) {
    return 'draft';
  }
  if (options.apply === 'set') {
    if (!editor.setText) return 'unavailable';
    options.expand?.();
    if (options.replaceDraft) options.onBeforeReplace?.();
    editor.setText(text);
    return 'filled';
  }
  if (!editor.insertText) return 'unavailable';
  options.expand?.();
  editor.insertText(text);
  return followupKey(editor.getText()) === followupKey(text)
    ? 'filled'
    : 'failed';
}
