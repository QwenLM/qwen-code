/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  ArrowUpRightIcon,
  ChevronDownIcon,
  PencilIcon,
  SendIcon,
  XIcon,
} from 'lucide-react';
import {
  memo,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from 'react';
import { useI18n } from '../i18n';
import { followupKey } from '../daemon/useDaemonFollowupSuggestion';
import type { EditorHandle } from '../hooks/useComposerCore';
import { followupListMessages } from './followup-list-messages';
import { fillComposerSuggestion } from './followup-suggestion-fill';
import { Button } from './ui/button';
import { FollowupEditor } from './FollowupEditor';

export interface FollowupSuggestionsProps {
  readonly suggestions:
    | readonly string[]
    | readonly { label: string; prompt: string }[];
  readonly disabled?: boolean;
  readonly editorRef?: RefObject<EditorHandle | null>;
  readonly expand?: () => void;
  readonly onCommitFollowup?: () => void;
  readonly onSelect: (label: string, edited?: string) => boolean | void;
}

const control =
  'h-auto min-h-[44px] min-w-[44px] max-w-full shrink cursor-pointer whitespace-normal break-words text-sm leading-normal';

export const FollowupSuggestions = memo(function FollowupSuggestions({
  suggestions,
  disabled = false,
  editorRef,
  expand,
  onCommitFollowup,
  onSelect,
}: FollowupSuggestionsProps) {
  const { t, language } = useI18n();
  const labels = followupListMessages[language];
  const listId = useId();
  const [open, setOpen] = useState(true);
  const [full, setFull] = useState(false);
  const [notice, setNotice] = useState<'kept' | 'shell'>();
  const firingRef = useRef(false);
  const lastSend = useRef(-Infinity);
  const groupRef = useRef<HTMLDivElement>(null);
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
  const listKey = useMemo(
    () => items.map((item) => `${item.key}\u0001${item.prompt}`).join('\u0000'),
    [items],
  );

  useEffect(() => {
    setNotice(undefined);
  }, [listKey]);

  if (items.length === 0) return null;

  function select(label: string, edited?: string): boolean {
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

  function fill(text: string) {
    const editor = editorRef?.current;
    if (!editor || firingRef.current) return;
    const outcome = fillComposerSuggestion(editor, text, { expand });
    if (outcome === 'shell') return setNotice('shell');
    if (outcome === 'draft') return setNotice('kept');
    setNotice(undefined);
    if (outcome === 'filled') {
      firingRef.current = true;
      try {
        onCommitFollowup?.();
      } finally {
        queueMicrotask(() => {
          firingRef.current = false;
        });
      }
    }
  }

  function send(label: string, edited?: string): boolean {
    const now = performance.now();
    if (disabled || firingRef.current || now - lastSend.current < 500)
      return false;
    firingRef.current = true;
    try {
      const focused = Boolean(
        groupRef.current?.contains(document.activeElement),
      );
      const accepted =
        edited === undefined ? onSelect(label) : onSelect(label, edited);
      if (accepted === false) return false;
      if (accepted === true) {
        lastSend.current = now;
        setNotice(undefined);
        if (focused) editorRef?.current?.focus();
      }
      return true;
    } finally {
      queueMicrotask(() => {
        firingRef.current = false;
      });
    }
  }

  if (!editorRef) {
    return (
      <div
        className="mt-3 w-full min-w-0"
        data-web-shell-followup-chips
        role="group"
        aria-label={t('chat.followupSuggestions')}
      >
        <ul role="list" className="m-0 flex list-none flex-col gap-0.5 p-0">
          {items.map(({ key, text, prompt }) => (
            <li key={key} className="flex min-w-0 items-center">
              <Button
                type="button"
                variant="ghost"
                disabled={disabled}
                title={text}
                data-web-shell-followup-chip
                className="h-auto min-w-0 shrink cursor-pointer gap-1.5 rounded-[20px] border-0 px-3 py-1 text-start text-[14px] font-normal leading-[22px] text-[#696d7d] whitespace-normal transition-colors hover:bg-[#f3f4f6] hover:text-(--agent-gray-800) disabled:opacity-55 active:translate-y-0 pointer-coarse:min-h-[44px] dark:text-foreground/70 dark:hover:bg-accent dark:hover:text-foreground"
                onMouseDown={(event) => event.preventDefault()}
                onClick={(event) => {
                  event.stopPropagation();
                  select(text);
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
              <FollowupEditor
                key={prompt}
                label={text}
                prompt={prompt}
                disabled={disabled}
                source={
                  typeof suggestions[0] === 'string' ? suggestions : prompt
                }
                onSend={(edited) => select(text, edited)}
              />
            </li>
          ))}
        </ul>
      </div>
    );
  }

  return (
    <div
      ref={groupRef}
      className="mt-3 w-full min-w-0 text-foreground"
      data-web-shell-followup-chips
      role="group"
      aria-label={t('chat.followupSuggestions')}
      onClick={(event) => event.stopPropagation()}
    >
      <div className="flex flex-wrap items-center gap-1">
        <Button
          type="button"
          variant="ghost"
          className={control}
          disabled={disabled}
          aria-expanded={open}
          aria-controls={listId}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => {
            setOpen(!open);
            setNotice(undefined);
          }}
        >
          <ChevronDownIcon
            aria-hidden="true"
            className={open ? '' : '-rotate-90 rtl:rotate-90'}
          />
          {t('chat.followupSuggestions')}
        </Button>
        {open && (
          <Button
            type="button"
            variant="ghost"
            className={control}
            disabled={disabled}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => setFull(!full)}
          >
            {full ? labels.brief : labels.full}
          </Button>
        )}
        <Button
          type="button"
          variant="ghost"
          className="ms-auto size-[44px] cursor-pointer"
          disabled={disabled}
          title={labels.dismiss}
          aria-label={labels.dismiss}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => {
            const wasFocusedInList = Boolean(
              groupRef.current?.contains(document.activeElement),
            );
            onCommitFollowup?.();
            if (wasFocusedInList) editorRef?.current?.focus();
          }}
        >
          <XIcon aria-hidden="true" />
        </Button>
      </div>
      {open && (
        <p role="status" className="px-2 text-sm">
          {notice ? labels[notice] : ''}
        </p>
      )}
      <ul
        id={listId}
        role="list"
        className={open ? 'm-0 flex list-none flex-col gap-1 p-0' : 'hidden'}
      >
        {open &&
          items.map(({ key, text, prompt }) => (
            <li key={key} className="flex min-w-0 items-start gap-1">
              <Button
                type="button"
                variant="ghost"
                disabled={disabled}
                title={labels.fill}
                aria-label={`${labels.fill}: ${text}`}
                data-web-shell-followup-fill
                className={`${control} flex-1 justify-start text-start font-normal`}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => fill(prompt)}
              >
                <PencilIcon aria-hidden="true" />
                <span
                  className={`min-w-0 whitespace-pre-wrap [overflow-wrap:anywhere] ${full ? '' : 'line-clamp-2'}`}
                >
                  {text}
                </span>
              </Button>
              <FollowupEditor
                key={prompt}
                label={text}
                prompt={prompt}
                disabled={disabled}
                source={
                  typeof suggestions[0] === 'string' ? suggestions : prompt
                }
                onSend={(edited) => send(text, edited)}
              />
              <Button
                type="button"
                variant="secondary"
                disabled={disabled}
                title={labels.send}
                aria-label={`${labels.send}: ${text}`}
                data-web-shell-followup-chip
                className="size-[44px] cursor-pointer"
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => send(text, prompt === text ? undefined : prompt)}
              >
                <span className="sr-only">{text}</span>
                <SendIcon aria-hidden="true" className="rtl:-scale-x-100" />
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
  readonly expand?: () => void;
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
  expand,
  onCommitFollowup,
}: UseFollowupTranscriptTailOptions): {
  tailContent: ReactNode | undefined;
  tailKey: string;
} {
  const hasFollowups = !hidden && (suggestions?.length ?? 0) > 0;
  const onSelect = useCallback(
    (text: string, edited?: string) =>
      editorRef.current?.selectFollowupChip(edited ?? text, onCommitFollowup) ??
      false,
    [editorRef, onCommitFollowup],
  );
  const effectiveDisabled = hasFollowups && disabled;
  const tailContent = useMemo(() => {
    if (!hasFollowups) return leadingTail ?? undefined;
    return (
      <>
        {leadingTail}
        <FollowupSuggestions
          key={JSON.stringify(suggestions)}
          suggestions={suggestions ?? []}
          editorRef={editorRef}
          expand={expand}
          onCommitFollowup={onCommitFollowup}
          disabled={effectiveDisabled}
          onSelect={onSelect}
        />
      </>
    );
  }, [
    leadingTail,
    hasFollowups,
    suggestions,
    effectiveDisabled,
    onSelect,
    editorRef,
    expand,
    onCommitFollowup,
  ]);
  return { tailContent, tailKey: leadingTailKey };
}
