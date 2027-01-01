/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  ArrowUpRightIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  MessageCircleIcon,
  X,
  type LucideIcon,
} from 'lucide-react';
import { useState, useSyncExternalStore, type ComponentProps } from 'react';
import { useI18n } from '../i18n';
import type { WebShellLanguage } from '../i18n-language';
import { cn } from '../lib/utils';
import { Button } from './ui/button';
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from './ui/tooltip';
import { FollowupEditor } from './FollowupEditor';

const COARSE_POINTER_QUERY = '(pointer: coarse)';
const dismissClassName =
  'rounded-full text-muted-foreground opacity-0 disabled:opacity-0 pointer-coarse:size-[44px] pointer-coarse:opacity-100 pointer-coarse:disabled:opacity-50';

const labels: Record<
  WebShellLanguage,
  { expand: (count: number) => string; collapse: string; dismissAll: string }
> = {
  en: {
    expand: (count) => `Show ${count} more suggestion${count === 1 ? '' : 's'}`,
    collapse: 'Show fewer suggestions',
    dismissAll: 'Dismiss all suggestions',
  },
  'zh-CN': {
    expand: (count) => `展开其余 ${count} 条建议`,
    collapse: '收起建议',
    dismissAll: '关闭全部建议',
  },
  'zh-TW': {
    expand: (count) => `展開其餘 ${count} 條建議`,
    collapse: '收起建議',
    dismissAll: '關閉全部建議',
  },
  ru: {
    expand: (count) => `Показать ещё ${count}`,
    collapse: 'Свернуть',
    dismissAll: 'Скрыть все предложения',
  },
  ar: {
    expand: (count) => `إظهار ${count} إضافية`,
    collapse: 'إظهار أقل',
    dismissAll: 'إخفاء كل الاقتراحات',
  },
  ja: {
    expand: (count) => `${count} 件の追加提案を表示`,
    collapse: '候補の表示を減らす',
    dismissAll: 'すべての提案を閉じる',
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

export function FollowupButton({
  icon: Icon = MessageCircleIcon,
  label,
  showSendControls,
  truncate = false,
  ...props
}: Pick<
  ComponentProps<typeof Button>,
  'disabled' | 'onClick' | 'onMouseDown'
> & {
  icon?: LucideIcon;
  label: string;
  showSendControls?: boolean;
  truncate?: boolean;
}) {
  return (
    <TooltipProvider>
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            {...props}
            className={cn(
              'h-auto min-w-0 max-w-full shrink cursor-pointer gap-1.5 rounded-[20px] border-0 text-start text-[14px] font-normal leading-[22px] text-[#696d7d] whitespace-normal transition-colors hover:text-(--agent-gray-800) disabled:opacity-55 active:translate-y-0 pointer-coarse:min-h-[44px] dark:text-foreground/70 dark:hover:text-foreground',
              showSendControls
                ? 'px-3 py-1 hover:bg-[#f3f4f6] dark:hover:bg-accent'
                : 'px-0 py-0 hover:bg-transparent dark:hover:bg-transparent',
            )}
          >
            {!showSendControls && (
              <Icon
                size={16}
                aria-hidden="true"
                className="size-4 text-[#b9bccb] transition-colors group-hover/button:text-[#808598] dark:text-muted-foreground/70 dark:group-hover/button:text-muted-foreground"
              />
            )}
            <span
              className={
                truncate
                  ? 'min-w-0 truncate'
                  : 'line-clamp-2 min-w-0 break-words'
              }
            >
              {label}
            </span>
            {showSendControls && (
              <ArrowUpRightIcon
                size={16}
                strokeWidth={1.8}
                aria-hidden="true"
                className="size-4 text-[#b9bccb] transition-colors group-hover/button:text-(--agent-gray-500) rtl:-scale-x-100 dark:text-muted-foreground/70 dark:group-hover/button:text-muted-foreground"
              />
            )}
          </Button>
        </TooltipTrigger>
        <TooltipContent
          side="top"
          align="start"
          sideOffset={4}
          className="wrap-anywhere"
        >
          {label}
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}

export interface FollowupSuggestionListEntry {
  readonly key: string;
  readonly text: string;
  readonly prompt: string;
  readonly editorSource: string | readonly unknown[];
}

export interface FollowupSuggestionListProps {
  readonly icon?: LucideIcon;
  readonly items: readonly FollowupSuggestionListEntry[];
  readonly source: unknown;
  readonly collapsible: boolean;
  readonly showSendControls?: boolean;
  readonly disabled: boolean;
  readonly onDismiss?: () => void;
  readonly onDismissItem?: (text: string) => void;
  readonly onSelect: (label: string, edited?: string) => boolean;
}

export function FollowupSuggestionList({
  icon,
  items,
  source,
  collapsible,
  showSendControls = false,
  disabled,
  onSelect,
  onDismiss,
  onDismissItem,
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
  const dismissItem = !canCollapse || expanded ? onDismissItem : undefined;
  const dismissLabel = t('composerMobile.dismissFollowup');
  const groupLabel = onDismissItem ? copy.dismissAll : dismissLabel;
  const dismissButton = onDismiss && (
    <Button
      type="button"
      variant="ghost"
      size="icon-sm"
      disabled={disabled}
      data-web-shell-followup-dismiss
      aria-label={groupLabel}
      title={groupLabel}
      className={cn(
        dismissClassName,
        'group-hover/followups:opacity-100 group-focus-within/followups:opacity-100',
        dismissItem ? 'border-border bg-muted' : 'ms-auto',
      )}
      onMouseDown={(event) => event.preventDefault()}
      onClick={(event) => {
        event.stopPropagation();
        onDismiss();
      }}
    >
      <X aria-hidden="true" />
    </Button>
  );

  return (
    <ul
      role="list"
      className={cn(
        'group/followups relative m-0 flex list-none flex-col p-0',
        dismissItem && onDismiss && '-mt-3 pt-8 pointer-coarse:pt-11',
        showSendControls ? 'gap-0.5' : 'gap-1.5',
      )}
    >
      {dismissItem && dismissButton && (
        <li role="none" className="absolute end-0 top-0">
          {dismissButton}
        </li>
      )}
      {visibleItems.map(({ key, text, prompt, editorSource }, index) => (
        <li
          key={key}
          className={cn(
            'group/option flex min-w-0 items-center',
            !showSendControls && 'gap-1',
            onDismiss &&
              'rounded-lg hover:bg-muted focus-within:bg-muted pointer-fine:me-4 pointer-fine:pe-1.5',
            onDismiss && !showSendControls && '-ms-2 ps-2',
          )}
        >
          <FollowupButton
            icon={icon}
            label={text}
            showSendControls={showSendControls}
            truncate={canCollapse && !expanded}
            disabled={disabled}
            data-web-shell-followup-chip
            onMouseDown={(event) => event.preventDefault()}
            onClick={(event) => {
              event.stopPropagation();
              onSelect(text);
            }}
          />
          {showSendControls && (
            <FollowupEditor
              key={prompt}
              label={text}
              prompt={prompt}
              disabled={disabled}
              source={editorSource}
              onSend={(edited) => onSelect(text, edited)}
            />
          )}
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
          {dismissItem && (
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              disabled={disabled}
              data-web-shell-followup-dismiss-item
              aria-label={`${dismissLabel} ${text}`}
              title={dismissLabel}
              className={cn(
                dismissClassName,
                'ms-auto group-hover/option:opacity-100 group-focus-within/option:opacity-100',
              )}
              onMouseDown={(event) => event.preventDefault()}
              onClick={(event) => {
                event.stopPropagation();
                dismissItem(text);
              }}
            >
              <X aria-hidden="true" />
            </Button>
          )}
          {index === 0 && !dismissItem && dismissButton}
        </li>
      ))}
    </ul>
  );
}
