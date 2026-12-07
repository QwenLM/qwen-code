/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  ArrowUpRightIcon,
  CornerDownRightIcon,
  SparklesIcon,
} from 'lucide-react';
import {
  memo,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  type ReactNode,
  type RefObject,
} from 'react';
import { useI18n } from '../i18n';
import type { EditorHandle } from '../hooks/useComposerCore';
import { Button } from './ui/button';

function followupKey(text: string): string {
  return text.normalize('NFC').trim().replace(/\s+/g, ' ');
}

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
  const headingId = useId();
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
      className="mt-3 mb-2 w-full min-w-0"
      data-web-shell-followup-chips
      role="group"
      aria-labelledby={headingId}
    >
      <div className="mb-1.5 flex items-center gap-1.5 px-1 text-xs font-medium text-muted-foreground">
        <SparklesIcon
          size={12}
          strokeWidth={1.75}
          aria-hidden="true"
          className="size-3 shrink-0 opacity-80"
        />
        <span id={headingId}>{t('chat.followupSuggestions')}</span>
      </div>
      <ul
        role="list"
        className="m-0 flex list-none flex-col divide-y divide-border/50 p-0"
      >
        {items.map(({ key, text }) => (
          <li key={key} className="min-w-0 py-0.5">
            <Button
              type="button"
              variant="ghost"
              disabled={disabled}
              title={text}
              data-web-shell-followup-chip
              className="h-auto min-h-[40px] w-full cursor-pointer items-center justify-between gap-2.5 rounded-lg px-2.5 py-2 text-start text-[13.5px] font-normal leading-snug text-foreground/90 whitespace-normal transition-colors hover:bg-accent/65 hover:text-foreground dark:hover:bg-accent/65 disabled:opacity-55 active:translate-y-0 pointer-coarse:min-h-[44px]"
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
              <span className="flex min-w-0 flex-1 items-start gap-2">
                <CornerDownRightIcon
                  size={14}
                  strokeWidth={1.6}
                  aria-hidden="true"
                  className="mt-0.5 size-3.5 shrink-0 text-muted-foreground/70 transition-colors group-hover/button:text-foreground/80 rtl:-scale-x-100"
                />
                <span className="line-clamp-2 min-w-0 flex-1 break-words">
                  {text}
                </span>
              </span>
              <ArrowUpRightIcon
                size={14}
                strokeWidth={1.6}
                aria-hidden="true"
                className="size-3.5 shrink-0 text-muted-foreground/50 transition-transform duration-150 group-hover/button:translate-x-0.5 group-hover/button:-translate-y-0.5 group-hover/button:text-foreground/80 rtl:-scale-x-100 rtl:group-hover/button:-translate-x-0.5"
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
  leadingTailKey = 'leading',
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
      editorRef.current?.selectFollowupChip(text, onCommitFollowup);
      if (fromKeyboardFocus) editorRef.current?.focus();
    },
    [editorRef, onCommitFollowup],
  );
  const tailContent = useMemo(() => {
    if (!leadingTail && !hasFollowups) return undefined;
    return (
      <>
        {leadingTail}
        {hasFollowups ? (
          <FollowupSuggestions
            suggestions={suggestions ?? []}
            disabled={disabled}
            onSelect={onSelect}
          />
        ) : null}
      </>
    );
  }, [leadingTail, hasFollowups, suggestions, disabled, onSelect]);
  let tailKey = leadingTailKey;
  if (hasFollowups) {
    tailKey = leadingTail
      ? `${leadingTailKey}:followup-suggestions`
      : 'followup-suggestions';
  }
  return { tailContent, tailKey };
}
