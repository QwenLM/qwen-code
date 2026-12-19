/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { EditorState } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';
import { useCallback, useMemo, useRef, useState } from 'react';

export function visibleFollowupGhost(view: Pick<EditorView, 'contentDOM'>) {
  const hint = view.contentDOM.querySelector('.cm-followup-ghost');
  return hint?.checkVisibility?.({ checkVisibilityCSS: true }) === false
    ? null
    : hint?.textContent;
}

export function followupCursorAtEnd({ doc, selection }: EditorState): boolean {
  return (
    selection.ranges.length === 1 &&
    selection.main.empty &&
    selection.main.head === doc.length
  );
}

export function getFollowupCompletion(
  text: string,
  suggestion: string | null | undefined,
): string | null {
  return suggestion &&
    suggestion.length > text.length &&
    suggestion.startsWith(text)
    ? suggestion
    : null;
}

/**
 * Desktop multi-option groups show the first candidate as inline ghost
 * completion while the ghost is actually rendered for that primary suggestion
 * and the draft can still complete it, leaving only alternatives in the list.
 * A pending/disabled ghost or a non-matching draft keeps the first candidate
 * in the list. Touch lists always keep the complete array.
 */
export function followupPrimaryHiddenFromList(
  suggestions: readonly string[],
  draft: string,
  isTouch: boolean,
  inlineSuggestion: string | null,
): boolean {
  const primary = suggestions[0];
  return (
    !isTouch &&
    !!primary &&
    inlineSuggestion === primary &&
    !!getFollowupCompletion(draft, primary)
  );
}

export function followupListForPresentation(
  suggestions: readonly string[],
  draft: string,
  isTouch: boolean,
  inlineSuggestion: string | null,
): readonly string[] {
  return followupPrimaryHiddenFromList(
    suggestions,
    draft,
    isTouch,
    inlineSuggestion,
  )
    ? suggestions.slice(1)
    : suggestions;
}

export function useFollowupListPresentation(
  suggestions: readonly string[],
  draftRef: { current: string },
  isTouch: boolean,
  inlineSuggestion: string | null,
  watchEmpty = false,
): {
  suggestions: readonly string[];
  primaryHidden: boolean;
  syncDraft: (text: string) => void;
  onFollowupCursorChange: (atEnd: boolean) => void;
  composerProps: {
    hasFollowupGroup: boolean;
    onFollowupCursorChange: (atEnd: boolean) => void;
  };
} {
  const [atEnd, onFollowupCursorChange] = useState(true);
  const suggestionsRef = useRef(suggestions);
  suggestionsRef.current = suggestions;
  const inlineSuggestionRef = useRef(inlineSuggestion);
  inlineSuggestionRef.current = inlineSuggestion;
  const watchEmptyRef = useRef(watchEmpty);
  watchEmptyRef.current = watchEmpty;
  const hiddenRef = useRef(false);
  const emptyRef = useRef(true);
  const [, setRevision] = useState(0);
  const hidden = followupPrimaryHiddenFromList(
    suggestions,
    draftRef.current,
    isTouch,
    inlineSuggestion,
  );
  hiddenRef.current = hidden;
  emptyRef.current = draftRef.current === '';
  const syncDraft = useCallback(
    (text: string) => {
      draftRef.current = text;
      const next = followupPrimaryHiddenFromList(
        suggestionsRef.current,
        text,
        isTouch,
        inlineSuggestionRef.current,
      );
      const isEmpty = text === '';
      const hiddenChanged = next !== hiddenRef.current;
      const emptyChanged =
        watchEmptyRef.current && isEmpty !== emptyRef.current;
      hiddenRef.current = next;
      emptyRef.current = isEmpty;
      if (hiddenChanged || emptyChanged) {
        setRevision((value) => value + 1);
      }
    },
    [draftRef, isTouch],
  );
  const primaryHidden = hidden && atEnd;
  const presented = useMemo(
    () => (primaryHidden ? suggestions.slice(1) : suggestions),
    [primaryHidden, suggestions],
  );
  const hasFollowupGroup = suggestions.length > 0;
  const composerProps = useMemo(
    () => ({ hasFollowupGroup, onFollowupCursorChange }),
    [hasFollowupGroup],
  );
  return {
    suggestions: presented,
    primaryHidden,
    syncDraft,
    onFollowupCursorChange,
    composerProps,
  };
}
