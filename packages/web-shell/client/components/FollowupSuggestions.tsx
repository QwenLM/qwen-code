/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { ArrowUpRightIcon, MessageCircleIcon } from 'lucide-react';
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  type ReactNode,
  type RefObject,
} from 'react';
import { flushSync } from 'react-dom';
import { useI18n } from '../i18n';
import { cn } from '../lib/utils';
import { followupKey } from '../daemon/useDaemonFollowupSuggestion';
import type { EditorHandle } from '../hooks/useComposerCore';
import { Button } from './ui/button';
import { FollowupEditor } from './FollowupEditor';

export interface FollowupSuggestionsProps {
  readonly suggestions:
    | readonly string[]
    | readonly { label: string; prompt: string }[];
  readonly disabled?: boolean;
  readonly showSendControls?: boolean;
  readonly onSelect: (label: string, edited?: string) => boolean | void;
}

export const FollowupSuggestions = memo(function FollowupSuggestions({
  suggestions,
  disabled = false,
  showSendControls = false,
  onSelect,
}: FollowupSuggestionsProps) {
  const { t } = useI18n();
  const firingRef = useRef(false);

  useEffect(() => {
    firingRef.current = false;
  }, [suggestions]);

  const items = useMemo(() => {
    const seen = new Set<string>();
    const out: Array<{ key: string; text: string; prompt: string }> = [];
    for (const item of suggestions) {
      const text = typeof item === 'string' ? item : item.label;
      const key = followupKey(text);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      out.push({
        key,
        text,
        prompt: typeof item === 'string' ? item : item.prompt,
      });
    }
    return out;
  }, [suggestions]);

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
      className="mt-2 w-full min-w-0"
      data-web-shell-followup-chips
      role="group"
      aria-label={t('chat.followupSuggestions')}
    >
      <ul
        role="list"
        className="m-0 flex list-none flex-col gap-1.5 p-0 pointer-coarse:gap-2"
      >
        {items.map(({ key, text, prompt }) => (
          <li
            key={key}
            data-web-shell-followup-row
            className={`flex w-full min-w-0 items-stretch rounded-lg border border-border/70 bg-muted/35 transition-colors dark:bg-muted/25${disabled ? '' : ' hover:border-border'}`}
          >
            <Button
              type="button"
              variant="ghost"
              disabled={disabled}
              title={text}
              data-web-shell-followup-chip
              className={cn(
                "relative isolate h-auto min-h-8 min-w-0 flex-1 shrink cursor-pointer gap-2 border-0 bg-transparent py-1.5 text-start text-sm font-normal leading-[1.43] text-foreground/80 whitespace-normal transition-colors before:pointer-events-none before:absolute before:inset-0 before:-z-10 before:content-[''] before:transition-colors hover:bg-transparent hover:text-foreground hover:before:bg-muted/80 active:not-aria-[haspopup]:translate-y-0 active:before:bg-muted focus-visible:border-transparent focus-visible:ring-0 focus-visible:before:ring-2 focus-visible:before:ring-ring/50 focus-visible:before:ring-inset disabled:opacity-55 pointer-coarse:-my-[5px] pointer-coarse:min-h-[44px] pointer-coarse:py-[11px] pointer-coarse:before:inset-y-[5px] dark:hover:bg-transparent dark:hover:before:bg-muted/60",
                showSendControls
                  ? 'justify-between rounded-none rounded-s-[calc(var(--radius-lg)-1px)] ps-3 pe-2 before:rounded-s-[calc(var(--radius-lg)-1px)]'
                  : 'justify-start rounded-[calc(var(--radius-lg)-1px)] px-3 before:rounded-[calc(var(--radius-lg)-1px)]',
              )}
              onMouseDown={(event) => event.preventDefault()}
              onClick={(event) => {
                event.stopPropagation();
                select(text);
              }}
            >
              {!showSendControls && (
                <MessageCircleIcon
                  size={16}
                  aria-hidden="true"
                  className="size-4 shrink-0 text-muted-foreground/75 transition-colors group-hover/button:text-foreground"
                />
              )}
              <span className="line-clamp-2 min-w-0 break-words">{text}</span>
              {showSendControls && (
                <ArrowUpRightIcon
                  size={16}
                  strokeWidth={1.8}
                  aria-hidden="true"
                  className="size-4 shrink-0 text-muted-foreground/75 transition-colors group-hover/button:text-foreground rtl:-scale-x-100"
                />
              )}
            </Button>
            {showSendControls && (
              <>
                <span
                  aria-hidden="true"
                  className="my-1.5 w-px shrink-0 bg-border/70"
                />
                <FollowupEditor
                  key={prompt}
                  label={text}
                  prompt={prompt}
                  disabled={disabled}
                  source={prompt}
                  attached
                  onSend={(edited) => select(text, edited)}
                />
              </>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
});

export function useFillFollowup(
  editorRef: RefObject<EditorHandle | null>,
  expand?: () => void,
) {
  return useCallback(
    (text: string) => {
      const editor = editorRef.current;
      if (!editor || editor.isShellMode()) return false;
      const draft = editor.getText();
      // The submit path also treats command prefixes in prompt mode specially.
      if (/^\s*[!/]/.test(draft)) return false;
      // The hidden textarea must be visible before insertText focuses it.
      if (expand) flushSync(expand);
      if (draft === text || draft.endsWith('\n' + text)) {
        editor.focus();
        return true;
      }
      const prefix = draft && !draft.endsWith('\n') ? '\n' : '';
      editor.insertText(prefix + text, { position: 'end' });
      return true;
    },
    [editorRef, expand],
  );
}

export interface UseFollowupTranscriptTailOptions {
  readonly leadingTail?: ReactNode;
  readonly leadingTailKey?: string;
  readonly suggestions: readonly string[] | undefined;
  readonly hidden?: boolean;
  readonly disabled?: boolean;
  readonly onFill: (text: string) => boolean;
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
  onFill,
  onCommitFollowup,
}: UseFollowupTranscriptTailOptions): {
  tailContent: ReactNode | undefined;
  tailKey: string;
} {
  const hasFollowups = !hidden && (suggestions?.length ?? 0) > 0;
  const effectiveDisabled = hasFollowups && disabled;
  const tailContent = useMemo(() => {
    if (!hasFollowups) return leadingTail ?? undefined;
    return (
      <>
        {leadingTail}
        <FollowupSuggestions
          suggestions={suggestions ?? []}
          disabled={effectiveDisabled}
          onSelect={(text) => {
            if (onFill(text)) onCommitFollowup();
          }}
        />
      </>
    );
  }, [
    leadingTail,
    hasFollowups,
    suggestions,
    effectiveDisabled,
    onFill,
    onCommitFollowup,
  ]);
  return { tailContent, tailKey: leadingTailKey };
}
