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
  focus?(): void;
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
    (editor.getText() !== '' ||
      (options.apply === 'set' && Boolean(editor.hasInput?.())))
  ) {
    return 'draft';
  }
  const expand = () => {
    if (!options.expand) return;
    options.expand();
    const focus = () => editor.focus?.();
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(focus);
    } else if (typeof window !== 'undefined') {
      window.setTimeout(focus, 0);
    }
  };
  if (options.apply === 'set') {
    if (!editor.setText) return 'unavailable';
    expand();
    if (options.replaceDraft) options.onBeforeReplace?.();
    editor.setText(text);
    return 'filled';
  }
  if (!editor.insertText) return 'unavailable';
  expand();
  editor.insertText(text);
  return followupKey(editor.getText()) === followupKey(text)
    ? 'filled'
    : 'failed';
}
