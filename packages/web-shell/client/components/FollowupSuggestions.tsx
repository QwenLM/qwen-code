/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  type ReactNode,
  type RefObject,
} from 'react';
import { useI18n } from '../i18n';
import { followupKey } from '../daemon/useDaemonFollowupSuggestion';
import type { EditorHandle } from '../hooks/useComposerCore';
import {
  FollowupSuggestionList,
  type FollowupSuggestionListEntry,
} from './FollowupSuggestionList';

export interface FollowupSuggestionsProps {
  readonly suggestions:
    | readonly string[]
    | readonly { label: string; prompt: string }[];
  readonly disabled?: boolean;
  readonly onDismiss?: () => void;
  readonly groupSource?: readonly string[];
  readonly onSelect: (label: string, edited?: string) => boolean | void;
}

/**
 * Clickable follow-up prompt list rendered directly beneath the latest
 * completed assistant turn (inside the transcript tail). Clicking an option
 * submits it immediately while leaving any unsent composer draft intact; the
 * list clears as soon as a follow-up is clicked or a new turn begins.
 */
export const FollowupSuggestions = memo(function FollowupSuggestions({
  suggestions,
  disabled = false,
  groupSource,
  onDismiss,
  onSelect,
}: FollowupSuggestionsProps) {
  const { t } = useI18n();
  const firingRef = useRef(false);

  useEffect(() => {
    firingRef.current = false;
  }, [suggestions]);

  const items = useMemo(() => {
    const seen = new Set<string>();
    const out: FollowupSuggestionListEntry[] = [];
    for (const item of suggestions) {
      const text = typeof item === 'string' ? item : item.label;
      const key = followupKey(text);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      const prompt = typeof item === 'string' ? item : item.prompt;
      out.push({
        key,
        text,
        prompt,
        editorSource:
          typeof item === 'string' ? (groupSource ?? suggestions) : prompt,
      });
    }
    return out;
  }, [suggestions, groupSource]);

  function select(label: string, edited?: string) {
    if (disabled || firingRef.current) return false;
    firingRef.current = true;
    try {
      return (
        (edited === undefined ? onSelect(label) : onSelect(label, edited)) !==
        false
      );
    } finally {
      queueMicrotask(() => {
        firingRef.current = false;
      });
    }
  }

  if (items.length === 0) return null;

  return (
    <div
      className="mt-3 w-full min-w-0"
      data-web-shell-followup-chips
      role="group"
      aria-label={t('chat.followupSuggestions')}
    >
      <FollowupSuggestionList
        items={items}
        source={groupSource ?? suggestions}
        collapsible={typeof suggestions[0] === 'string'}
        disabled={disabled}
        onDismiss={onDismiss}
        onSelect={select}
      />
    </div>
  );
});

export interface UseFollowupTranscriptTailOptions {
  readonly leadingTail?: ReactNode;
  readonly leadingTailKey?: string;
  readonly suggestions: readonly string[] | undefined;
  readonly hidden?: boolean;
  readonly disabled?: boolean;
  readonly onDismiss?: () => void;
  readonly groupSource?: readonly string[];
  readonly editorRef: RefObject<EditorHandle | null>;
  readonly onCommitFollowup: () => void;
}

/**
 * Builds the transcript `tailContent` / `tailKey` pair that renders the
 * follow-up list beneath the latest turn (after any leading tail such as live
 * agent runs). The result is memoized so unrelated host re-renders do not
 * invalidate the transcript list.
 */
export function useFollowupTranscriptTail({
  leadingTail,
  leadingTailKey = 'followup-suggestions',
  suggestions,
  hidden = false,
  disabled = false,
  groupSource,
  onDismiss,
  editorRef,
  onCommitFollowup,
}: UseFollowupTranscriptTailOptions): {
  tailContent: ReactNode | undefined;
  tailKey: string;
} {
  const hasFollowups = !hidden && (suggestions?.length ?? 0) > 0;
  const onSelect = useCallback(
    (text: string, edited?: string) => {
      const fromKeyboardFocus = Boolean(
        typeof document !== 'undefined' &&
          document.activeElement?.closest?.('[data-web-shell-followup-chip]'),
      );
      const submitted = editorRef.current?.selectFollowupChip(
        edited ?? text,
        onCommitFollowup,
      );
      if (fromKeyboardFocus && submitted) editorRef.current?.focus();
      return submitted ?? false;
    },
    [editorRef, onCommitFollowup],
  );
  const effectiveDisabled = hasFollowups && disabled;
  const tailContent = useMemo(() => {
    if (!hasFollowups) return leadingTail ?? undefined;
    return (
      <>
        {leadingTail}
        <FollowupSuggestions
          suggestions={suggestions ?? []}
          groupSource={groupSource}
          disabled={effectiveDisabled}
          onDismiss={onDismiss}
          onSelect={onSelect}
        />
      </>
    );
  }, [
    leadingTail,
    hasFollowups,
    groupSource,
    suggestions,
    effectiveDisabled,
    onSelect,
    onDismiss,
  ]);
  return { tailContent, tailKey: leadingTailKey };
}
