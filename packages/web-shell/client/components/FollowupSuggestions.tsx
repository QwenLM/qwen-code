/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { ArrowUpRightIcon } from 'lucide-react';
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
import { Button } from './ui/button';

export interface FollowupSuggestionsProps {
  readonly suggestions: readonly string[];
  readonly disabled?: boolean;
  readonly onSelect: (text: string) => void;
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
  onSelect,
}: FollowupSuggestionsProps) {
  const { t } = useI18n();
  const firingRef = useRef(false);

  useEffect(() => {
    firingRef.current = false;
  }, [suggestions]);

  const items = useMemo(() => {
    const seen = new Set<string>();
    const out: Array<{ key: string; text: string }> = [];
    for (const text of suggestions) {
      const key = followupKey(text);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      out.push({ key, text });
    }
    return out;
  }, [suggestions]);

  if (items.length === 0) return null;

  return (
    <div
      className="mt-3 w-full min-w-0"
      data-web-shell-followup-chips
      role="group"
      aria-label={t('chat.followupSuggestions')}
    >
      <ul role="list" className="m-0 flex list-none flex-col gap-0.5 p-0">
        {items.map(({ key, text }) => (
          <li key={key} className="flex min-w-0">
            <Button
              type="button"
              variant="ghost"
              disabled={disabled}
              title={text}
              data-web-shell-followup-chip
              className="h-auto max-w-full cursor-pointer gap-1.5 rounded-[20px] border-0 px-3 py-1 text-start text-[14px] font-normal leading-[22px] text-[#696d7d] whitespace-normal transition-colors hover:bg-[#f3f4f6] hover:text-(--agent-gray-800) disabled:opacity-55 active:translate-y-0 pointer-coarse:min-h-[44px] dark:text-foreground/70 dark:hover:bg-accent dark:hover:text-foreground"
              onMouseDown={(event) => event.preventDefault()}
              onClick={(event) => {
                event.stopPropagation();
                if (disabled || firingRef.current) return;
                firingRef.current = true;
                try {
                  onSelect(text);
                } finally {
                  queueMicrotask(() => {
                    firingRef.current = false;
                  });
                }
              }}
            >
              <span className="line-clamp-2 min-w-0 break-words">{text}</span>
              <ArrowUpRightIcon
                size={16}
                strokeWidth={1.8}
                aria-hidden="true"
                className="size-4 text-[#b9bccb] transition-colors group-hover/button:text-(--agent-gray-500) rtl:-scale-x-100 dark:text-muted-foreground/70 dark:group-hover/button:text-muted-foreground"
              />
            </Button>
          </li>
        ))}
      </ul>
    </div>
  );
});

export interface UseFollowupTranscriptTailOptions {
  readonly leadingTail?: ReactNode;
  readonly leadingTailKey?: string;
  readonly suggestions: readonly string[] | undefined;
  readonly hidden?: boolean;
  readonly disabled?: boolean;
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
  editorRef,
  onCommitFollowup,
}: UseFollowupTranscriptTailOptions): {
  tailContent: ReactNode | undefined;
  tailKey: string;
} {
  const hasFollowups = !hidden && (suggestions?.length ?? 0) > 0;
  const onSelect = useCallback(
    (text: string) => {
      const fromKeyboardFocus = Boolean(
        typeof document !== 'undefined' &&
          document.activeElement?.closest?.('[data-web-shell-followup-chip]'),
      );
      const submitted = editorRef.current?.selectFollowupChip(
        text,
        onCommitFollowup,
      );
      if (fromKeyboardFocus && submitted !== false) editorRef.current?.focus();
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
          disabled={effectiveDisabled}
          onSelect={onSelect}
        />
      </>
    );
  }, [leadingTail, hasFollowups, suggestions, effectiveDisabled, onSelect]);
  return { tailContent, tailKey: leadingTailKey };
}
