/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { EditorState } from '@codemirror/state';
import { useCallback, useMemo, useRef, useState } from 'react';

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
 * completion while the draft can still complete it, leaving only alternatives
 * in the list. A non-matching draft keeps the first candidate in the list.
 * Touch lists always keep the complete array.
 */
export function followupPrimaryHiddenFromList(
  suggestions: readonly string[],
  draft: string,
  isTouch: boolean,
): boolean {
  return !isTouch && !!getFollowupCompletion(draft, suggestions[0]);
}

export function followupListForPresentation(
  suggestions: readonly string[],
  draft: string,
  isTouch: boolean,
): readonly string[] {
  return followupPrimaryHiddenFromList(suggestions, draft, isTouch)
    ? suggestions.slice(1)
    : suggestions;
}

export function useFollowupListPresentation(
  suggestions: readonly string[],
  draftRef: { current: string },
  isTouch: boolean,
): {
  suggestions: readonly string[];
  syncDraft: (text: string) => void;
  onFollowupCursorChange: (atEnd: boolean) => void;
} {
  const [atEnd, onFollowupCursorChange] = useState(true);
  const suggestionsRef = useRef(suggestions);
  suggestionsRef.current = suggestions;
  const hiddenRef = useRef(false);
  const [, setRevision] = useState(0);
  const hidden = followupPrimaryHiddenFromList(
    suggestions,
    draftRef.current,
    isTouch,
  );
  hiddenRef.current = hidden;
  const syncDraft = useCallback(
    (text: string) => {
      draftRef.current = text;
      const next = followupPrimaryHiddenFromList(
        suggestionsRef.current,
        text,
        isTouch,
      );
      if (next !== hiddenRef.current) {
        hiddenRef.current = next;
        setRevision((value) => value + 1);
      }
    },
    [draftRef, isTouch],
  );
  const presented = useMemo(
    () => (hidden && atEnd ? suggestions.slice(1) : suggestions),
    [hidden, atEnd, suggestions],
  );
  return {
    suggestions: presented,
    syncDraft,
    onFollowupCursorChange,
  };
}
