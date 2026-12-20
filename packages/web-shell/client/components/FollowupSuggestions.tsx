/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  ArrowUpRightIcon,
  MessageCircleIcon,
  type LucideIcon,
} from 'lucide-react';
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  type ComponentProps,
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

export function FollowupButton({
  icon: Icon = MessageCircleIcon,
  label,
  showSendControls,
  ...props
}: Pick<
  ComponentProps<typeof Button>,
  'disabled' | 'onClick' | 'onMouseDown'
> & {
  icon?: LucideIcon;
  label: string;
  showSendControls?: boolean;
}) {
  return (
    <Button
      type="button"
      variant="ghost"
      {...props}
      title={label}
      className={cn(
        'h-auto min-w-0 max-w-full shrink cursor-pointer gap-1.5 rounded-[20px] border-0 px-3 text-start text-[14px] font-normal leading-[22px] text-[#696d7d] whitespace-normal transition-colors hover:text-(--agent-gray-800) disabled:opacity-55 active:translate-y-0 pointer-coarse:min-h-[44px] dark:text-foreground/70 dark:hover:text-foreground',
        showSendControls
          ? 'py-1 hover:bg-[#f3f4f6] dark:hover:bg-accent'
          : 'py-0 hover:bg-transparent dark:hover:bg-transparent',
      )}
    >
      {!showSendControls && (
        <Icon
          size={16}
          aria-hidden="true"
          className="size-4 text-[#b9bccb] transition-colors group-hover/button:text-[#808598] dark:text-muted-foreground/70 dark:group-hover/button:text-muted-foreground"
        />
      )}
      <span className="line-clamp-2 min-w-0 break-words">{label}</span>
      {showSendControls && (
        <ArrowUpRightIcon
          size={16}
          strokeWidth={1.8}
          aria-hidden="true"
          className="size-4 text-[#b9bccb] transition-colors group-hover/button:text-(--agent-gray-500) rtl:-scale-x-100 dark:text-muted-foreground/70 dark:group-hover/button:text-muted-foreground"
        />
      )}
    </Button>
  );
}

export interface FollowupSuggestionsProps {
  readonly icon?: LucideIcon;
  readonly suggestions:
    | readonly string[]
    | readonly { label: string; prompt: string }[];
  readonly disabled?: boolean;
  readonly showSendControls?: boolean;
  readonly onSelect: (label: string, edited?: string) => boolean | void;
}

export const FollowupSuggestions = memo(function FollowupSuggestions({
  suggestions,
  icon,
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
      className="mt-3 w-full min-w-0"
      data-web-shell-followup-chips
      role="group"
      aria-label={t('chat.followupSuggestions')}
    >
      <ul
        role="list"
        className={cn(
          'm-0 flex list-none flex-col p-0',
          showSendControls ? 'gap-0.5' : 'gap-1.5',
        )}
      >
        {items.map(({ key, text, prompt }) => (
          <li key={key} className="flex min-w-0 items-center">
            <FollowupButton
              icon={icon}
              label={text}
              showSendControls={showSendControls}
              disabled={disabled}
              data-web-shell-followup-chip
              onMouseDown={(event) => event.preventDefault()}
              onClick={(event) => {
                event.stopPropagation();
                select(text);
              }}
            />
            {showSendControls && (
              <FollowupEditor
                key={prompt}
                label={text}
                prompt={prompt}
                disabled={disabled}
                source={prompt}
                onSend={(edited) => select(text, edited)}
              />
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
