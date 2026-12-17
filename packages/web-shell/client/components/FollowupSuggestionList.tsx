/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  ArrowUpRightIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  X,
} from 'lucide-react';
import { useState, useSyncExternalStore } from 'react';
import { useI18n } from '../i18n';
import type { WebShellLanguage } from '../i18n-language';
import { Button } from './ui/button';
import { FollowupEditor } from './FollowupEditor';

const COARSE_POINTER_QUERY = '(pointer: coarse)';

const labels: Record<
  WebShellLanguage,
  { expand: (count: number) => string; collapse: string }
> = {
  en: {
    expand: (count) => `Show ${count} more suggestion${count === 1 ? '' : 's'}`,
    collapse: 'Show fewer suggestions',
  },
  'zh-CN': {
    expand: (count) => `展开其余 ${count} 条建议`,
    collapse: '收起建议',
  },
  'zh-TW': {
    expand: (count) => `展開其餘 ${count} 條建議`,
    collapse: '收起建議',
  },
  ru: {
    expand: (count) => `Показать ещё ${count}`,
    collapse: 'Свернуть',
  },
  ar: {
    expand: (count) => `إظهار ${count} إضافية`,
    collapse: 'إظهار أقل',
  },
};

function subscribeCoarsePointer(onChange: () => void): () => void {
  if (
    typeof window === 'undefined' ||
    typeof window.matchMedia !== 'function'
  ) {
    return () => {};
  }
  const media = window.matchMedia(COARSE_POINTER_QUERY);
  media.addEventListener?.('change', onChange);
  return () => media.removeEventListener?.('change', onChange);
}

function getCoarsePointer(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia(COARSE_POINTER_QUERY).matches
  );
}

export interface FollowupSuggestionListEntry {
  readonly key: string;
  readonly text: string;
  readonly prompt: string;
  readonly editorSource: string | readonly unknown[];
}

export interface FollowupSuggestionListProps {
  readonly items: readonly FollowupSuggestionListEntry[];
  readonly source: unknown;
  readonly collapsible: boolean;
  readonly disabled: boolean;
  readonly onDismiss?: () => void;
  readonly onSelect: (label: string, edited?: string) => boolean;
}

export function FollowupSuggestionList({
  items,
  source,
  collapsible,
  disabled,
  onSelect,
  onDismiss,
}: FollowupSuggestionListProps) {
  const { language, t } = useI18n();
  const copy = labels[language];
  const coarsePointer = useSyncExternalStore(
    subscribeCoarsePointer,
    getCoarsePointer,
    () => false,
  );
  const [expandedSource, setExpandedSource] = useState<unknown>(null);
  const canCollapse = collapsible && coarsePointer && items.length > 1;
  const expanded = canCollapse && expandedSource === source;
  const visibleItems = canCollapse && !expanded ? items.slice(0, 1) : items;
  const remaining = items.length - 1;
  const toggleLabel = expanded ? copy.collapse : copy.expand(remaining);

  return (
    <ul role="list" className="m-0 flex list-none flex-col gap-0.5 p-0">
      {visibleItems.map(({ key, text, prompt, editorSource }, index) => (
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
              onSelect(text);
            }}
          >
            <span
              className={
                canCollapse && !expanded
                  ? 'min-w-0 truncate'
                  : 'line-clamp-2 min-w-0 break-words'
              }
            >
              {text}
            </span>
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
            source={editorSource}
            onOpen={
              collapsible && !coarsePointer
                ? () => setExpandedSource(source)
                : undefined
            }
            onSend={(edited) => onSelect(text, edited)}
          />
          {canCollapse && index === 0 && (
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              disabled={disabled}
              data-web-shell-followup-expand
              aria-expanded={expanded}
              aria-label={toggleLabel}
              title={toggleLabel}
              className="gap-0.5 rounded-full text-muted-foreground hover:text-foreground pointer-coarse:size-[44px]"
              onMouseDown={(event) => event.preventDefault()}
              onClick={(event) => {
                event.stopPropagation();
                setExpandedSource(expanded ? null : source);
              }}
            >
              {expanded ? (
                <ChevronUpIcon aria-hidden="true" />
              ) : (
                <>
                  <ChevronDownIcon aria-hidden="true" />
                  <span aria-hidden="true" className="text-xs tabular-nums">
                    {remaining}
                  </span>
                </>
              )}
            </Button>
          )}
          {index === 0 && onDismiss && (
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              disabled={disabled}
              data-web-shell-followup-dismiss
              aria-label={t('composerMobile.dismissFollowup')}
              title={t('composerMobile.dismissFollowup')}
              className="rounded-full text-muted-foreground pointer-coarse:size-[44px]"
              onMouseDown={(event) => event.preventDefault()}
              onClick={(event) => {
                event.stopPropagation();
                onDismiss();
              }}
            >
              <X aria-hidden="true" />
            </Button>
          )}
        </li>
      ))}
    </ul>
  );
}
