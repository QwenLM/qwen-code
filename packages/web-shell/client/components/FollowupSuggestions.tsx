/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  ArrowUpRightIcon,
  MessageCircleIcon,
  X,
  type LucideIcon,
} from 'lucide-react';
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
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

export type FollowupSuggestionItem =
  | string
  | {
      readonly label: string;
      readonly prompt: string;
      readonly badge?: string;
      readonly ariaLabel?: string;
    };

export interface FollowupSuggestionsProps {
  readonly icon?: LucideIcon;
  readonly suggestions: readonly FollowupSuggestionItem[];
  readonly disabled?: boolean;
  readonly showSendControls?: boolean;
  readonly layout?: 'list' | 'rail';
  readonly onDismiss?: () => void;
  readonly dismissLabel?: string;
  readonly onSelect: (label: string, edited?: string) => boolean | void;
}

export const FollowupSuggestions = memo(function FollowupSuggestions({
  suggestions,
  icon,
  disabled = false,
  showSendControls = false,
  layout = 'list',
  onDismiss,
  dismissLabel,
  onSelect,
}: FollowupSuggestionsProps) {
  const { t } = useI18n();
  const firingRef = useRef(false);
  const railRef = useRef<HTMLDivElement>(null);
  const [railFade, setRailFade] = useState({ left: false, right: false });

  useEffect(() => {
    firingRef.current = false;
  }, [suggestions]);

  const items = useMemo(() => {
    const seen = new Set<string>();
    const out: Array<{
      key: string;
      text: string;
      prompt: string;
      badge?: string;
      ariaLabel?: string;
    }> = [];
    for (const item of suggestions) {
      const text = typeof item === 'string' ? item : item.label;
      const key = followupKey(text);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      out.push({
        key,
        text,
        prompt: typeof item === 'string' ? item : item.prompt,
        badge: typeof item === 'string' ? undefined : item.badge,
        ariaLabel: typeof item === 'string' ? undefined : item.ariaLabel,
      });
    }
    return out;
  }, [suggestions]);

  const updateRailFade = useCallback(() => {
    const el = railRef.current;
    if (!el || layout !== 'rail') return;
    const maxScroll = Math.max(0, el.scrollWidth - el.clientWidth);
    let left = false;
    let right = false;
    if (maxScroll > 1) {
      const rtl = getComputedStyle(el).direction === 'rtl';
      if (rtl) {
        const offset = Math.abs(el.scrollLeft);
        right = offset > 1;
        left = offset < maxScroll - 1;
      } else {
        left = el.scrollLeft > 1;
        right = el.scrollLeft < maxScroll - 1;
      }
    }
    setRailFade((prev) =>
      prev.left === left && prev.right === right ? prev : { left, right },
    );
  }, [layout]);

  useLayoutEffect(() => {
    if (layout !== 'rail') return;
    updateRailFade();
    const el = railRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(updateRailFade);
    observer.observe(el);
    if (el.firstElementChild) observer.observe(el.firstElementChild);
    return () => observer.disconnect();
  }, [layout, items, updateRailFade]);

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

  if (layout === 'rail') {
    const Icon = icon ?? MessageCircleIcon;
    const railMask =
      railFade.left && railFade.right
        ? 'linear-gradient(to right, transparent, #000 18px, #000 calc(100% - 18px), transparent)'
        : railFade.right
          ? 'linear-gradient(to right, #000 calc(100% - 20px), transparent)'
          : railFade.left
            ? 'linear-gradient(to right, transparent, #000 20px)'
            : undefined;
    const railMaskStyle = railMask
      ? { maskImage: railMask, WebkitMaskImage: railMask }
      : undefined;

    return (
      <div
        className="mt-2 flex w-full min-w-0 max-w-full items-center gap-1 self-stretch pointer-coarse:mt-1"
        data-web-shell-followup-chips
        data-web-shell-followup-layout="rail"
        role="group"
        aria-label={t('chat.followupSuggestions')}
      >
        <div
          ref={railRef}
          data-web-shell-followup-rail
          onScroll={updateRailFade}
          style={railMaskStyle}
          className="-m-0.5 flex min-w-0 flex-1 overflow-x-auto overscroll-x-contain p-0.5 [scrollbar-width:none]! [&::-webkit-scrollbar]:hidden"
        >
          <ul
            role="list"
            className="m-0 flex list-none flex-nowrap items-center gap-1.5 p-0"
          >
            {items.map(({ key, text, badge, ariaLabel }, index) => (
              <li key={key} className="flex shrink-0 items-center">
                <Button
                  type="button"
                  variant="ghost"
                  disabled={disabled}
                  title={ariaLabel ?? text}
                  aria-label={ariaLabel}
                  data-web-shell-followup-chip
                  className="h-auto shrink-0 cursor-pointer rounded-full border-0 bg-transparent p-0 text-start whitespace-nowrap hover:bg-transparent focus-visible:border-transparent focus-visible:ring-0 disabled:opacity-55 active:translate-y-0 pointer-coarse:min-h-[44px] pointer-coarse:py-1 dark:hover:bg-transparent"
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={(event) => {
                    event.stopPropagation();
                    select(text);
                  }}
                >
                  <span
                    className={cn(
                      'inline-flex min-h-8 items-center gap-1.5 rounded-full border px-2.5 py-1.5 text-[13px] font-normal leading-[18px] transition-colors pointer-coarse:min-h-9 group-focus-visible/button:border-ring group-focus-visible/button:ring-2 group-focus-visible/button:ring-ring/50',
                      index === 0
                        ? 'border-foreground/20 bg-secondary/75 text-foreground group-hover/button:bg-secondary dark:border-white/20 dark:bg-white/[0.09] dark:group-hover/button:bg-white/[0.14]'
                        : 'border-border bg-background/80 text-foreground/85 group-hover/button:bg-accent group-hover/button:text-foreground dark:border-white/12 dark:bg-white/[0.04] dark:group-hover/button:bg-white/[0.09]',
                    )}
                  >
                    {index === 0 && (
                      <Icon
                        size={14}
                        aria-hidden="true"
                        className="size-3.5 shrink-0 text-muted-foreground transition-colors group-hover/button:text-foreground/80"
                      />
                    )}
                    {badge && (
                      <span className="text-[12px] font-medium text-muted-foreground">
                        {badge}{' '}
                      </span>
                    )}
                    <span>{text}</span>
                  </span>
                </Button>
              </li>
            ))}
          </ul>
        </div>
        {onDismiss && dismissLabel && (
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            data-web-shell-followup-dismiss
            aria-label={dismissLabel}
            title={dismissLabel}
            className="size-7 shrink-0 rounded-full text-muted-foreground/75 hover:bg-accent hover:text-foreground pointer-coarse:-me-1.5 pointer-coarse:size-[44px]"
            onMouseDown={(event) => event.preventDefault()}
            onClick={(event) => {
              event.stopPropagation();
              onDismiss();
            }}
          >
            <X className="size-3.5" aria-hidden="true" />
          </Button>
        )}
      </div>
    );
  }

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
