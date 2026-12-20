/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  ArrowUpRightIcon,
  ChevronDownIcon,
  Clock3Icon,
  GitPullRequestIcon,
  PencilIcon,
  RefreshCwIcon,
  XIcon,
} from 'lucide-react';
import { memo, useEffect, useRef, useState } from 'react';
import { useI18n } from '../../i18n';
import type { PrAttentionState } from '../../utils/prAttention';
import type { PrSuggestionKind } from '../../utils/pr-suggestions';
import { Button } from '../ui/button';
import { Dialog, DialogContent, DialogTitle } from '../ui/dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../ui/dropdown-menu';
import { Textarea } from '../ui/textarea';
import type { PrMessages } from './pr-messages';

export interface PrEventSignal {
  readonly kind: 'conflict' | 'ci' | 'changes' | 'review' | 'comment';
  readonly label: string;
  readonly severity: 'actionable' | 'neutral';
}

export interface PrEventStripAction {
  readonly kind: PrSuggestionKind;
  readonly label: string;
  readonly shortLabel: string;
  readonly prompt: string;
}

export interface PrEventStripProps {
  readonly prNumber: number;
  readonly signals: readonly PrEventSignal[];
  readonly actions: readonly PrEventStripAction[];
  readonly messages: PrMessages;
  readonly isStale: boolean;
  readonly observedAt?: string;
  readonly disabled?: boolean;
  readonly stateKey: string;
  readonly onSelect: (label: string, edited?: string) => boolean | void;
  readonly onDismiss: () => void;
  readonly onRefresh?: () => Promise<unknown> | void;
}

const MAX_AUTHOR_CHARS = 24;

function isDisallowedAuthorCodePoint(code: number): boolean {
  return (
    code <= 0x1f ||
    code === 0x7f ||
    (code >= 0x80 && code <= 0x9f) ||
    (code >= 0x200b && code <= 0x200f) ||
    (code >= 0x202a && code <= 0x202e) ||
    (code >= 0x2066 && code <= 0x2069) ||
    code === 0xfeff
  );
}

function formatSafeAuthor(author: string | undefined): string | undefined {
  if (!author) return undefined;
  let stripped = '';
  for (const ch of author.replace(/[\r\n\t]+/g, ' ')) {
    const code = ch.codePointAt(0);
    if (code === undefined || isDisallowedAuthorCodePoint(code)) continue;
    stripped += ch;
  }
  const cleaned = stripped.trim().replace(/^@+/, '');
  if (!cleaned) return undefined;
  const chars = [...cleaned];
  const truncated =
    chars.length > MAX_AUTHOR_CHARS
      ? `${chars.slice(0, MAX_AUTHOR_CHARS - 1).join('')}…`
      : cleaned;
  return `@${truncated}`;
}

export function buildPrEventSignals(
  attention: PrAttentionState,
  messages: PrMessages,
): PrEventSignal[] {
  const signals: PrEventSignal[] = [];
  if (attention.hasConflict) {
    signals.push({
      kind: 'conflict',
      label: messages.signals.conflict,
      severity: 'actionable',
    });
  }
  if (attention.hasFailingCi) {
    const label =
      attention.failingChecksCount > 0
        ? messages.signals.ciFailedCount.replace(
            '{count}',
            String(attention.failingChecksCount),
          )
        : messages.signals.ciFailed;
    signals.push({ kind: 'ci', label, severity: 'actionable' });
  }
  if (attention.reviewDecision === 'changes_requested') {
    signals.push({
      kind: 'changes',
      label: messages.signals.changesRequested,
      severity: 'neutral',
    });
  }
  if (!attention.commentsStale && attention.unresolvedReviewThreadsCount > 0) {
    const count = attention.unresolvedReviewThreadsCount;
    const countText = attention.unresolvedReviewThreadsTruncated
      ? `${count}+`
      : String(count);
    const label =
      count === 1 && !attention.unresolvedReviewThreadsTruncated
        ? messages.signals.unresolvedReviewOne
        : messages.signals.unresolvedReviews.replace('{count}', countText);
    signals.push({ kind: 'review', label, severity: 'neutral' });
  }
  if (!attention.commentsStale && attention.hasNewComment) {
    const author = formatSafeAuthor(attention.latestComment?.author);
    const label = author
      ? `${messages.signals.newComment} · ${author}`
      : messages.signals.newComment;
    signals.push({ kind: 'comment', label, severity: 'neutral' });
  }
  return signals;
}

export const PrEventStrip = memo(function PrEventStrip({
  prNumber,
  signals,
  actions,
  messages,
  isStale,
  observedAt,
  disabled = false,
  stateKey,
  onSelect,
  onDismiss,
  onRefresh,
}: PrEventStripProps) {
  const { t } = useI18n();
  const firingRef = useRef(false);
  const refreshingRef = useRef(false);
  const mountedRef = useRef(true);
  const moreRef = useRef<HTMLButtonElement>(null);
  const openingEditRef = useRef(false);
  const [refreshing, setRefreshing] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [edit, setEdit] = useState<
    { stateKey: string; label: string; text: string } | undefined
  >();

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    firingRef.current = false;
    setMenuOpen(false);
  }, [stateKey]);

  const activeEdit = edit && edit.stateKey === stateKey ? edit : undefined;
  if (edit && edit.stateKey !== stateKey) setEdit(undefined);

  const primaryAction = actions[0];
  if (!primaryAction) return null;
  const secondaryActions = actions.slice(1);

  function triggerSelect(label: string, edited?: string): boolean {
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

  function handleRefresh() {
    if (!onRefresh || disabled || refreshingRef.current) return;
    refreshingRef.current = true;
    setRefreshing(true);
    let pending: Promise<unknown>;
    try {
      pending = Promise.resolve(onRefresh());
    } catch (error) {
      pending = Promise.reject(error);
    }
    void pending
      .catch(() => {
        // Refresh errors clear loading so the user can retry without noise.
      })
      .finally(() => {
        refreshingRef.current = false;
        if (mountedRef.current) setRefreshing(false);
      });
  }

  return (
    <div
      data-web-shell-pr-event-strip=""
      data-stale={isStale ? 'true' : undefined}
      role="region"
      aria-label={`${messages.stripLabel} · PR #${prNumber}`}
      className="mt-3 flex w-full min-w-0 flex-wrap items-center justify-between gap-x-2 gap-y-1.5 rounded-xl border border-border/70 bg-muted/40 px-2.5 py-1.5 text-xs"
    >
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
        <span
          data-web-shell-pr-event-number=""
          className="inline-flex shrink-0 items-center gap-1 font-medium text-foreground tabular-nums"
        >
          <GitPullRequestIcon
            aria-hidden="true"
            className="size-3.5 text-muted-foreground"
          />
          {`PR #${prNumber}`}
        </span>
        {signals.map((signal) => (
          <span
            key={signal.kind}
            data-web-shell-pr-event-signal={signal.kind}
            title={signal.label}
            className={
              signal.severity === 'actionable'
                ? 'max-w-full truncate rounded-full border border-destructive/25 bg-destructive/8 px-2 py-0.5 text-[11px] leading-4 text-destructive'
                : 'max-w-full truncate rounded-full border border-border/80 bg-background/80 px-2 py-0.5 text-[11px] leading-4 text-foreground/85'
            }
          >
            {signal.label}
          </span>
        ))}
        {isStale && (
          <span
            data-web-shell-pr-event-stale=""
            title={observedAt}
            className="inline-flex shrink-0 items-center gap-1 text-[11px] text-muted-foreground"
          >
            <Clock3Icon aria-hidden="true" className="size-3" />
            {messages.stale}
          </span>
        )}
      </div>

      <div className="flex shrink-0 items-center gap-1">
        {isStale && onRefresh && (
          <Button
            type="button"
            variant="ghost"
            size="xs"
            disabled={disabled || refreshing}
            data-web-shell-pr-event-refresh=""
            aria-label={refreshing ? messages.refreshing : messages.refresh}
            title={refreshing ? messages.refreshing : messages.refresh}
            className="h-7 gap-1 px-2 text-xs text-muted-foreground hover:text-foreground pointer-coarse:min-h-[44px]"
            onMouseDown={(event) => event.preventDefault()}
            onClick={(event) => {
              event.stopPropagation();
              handleRefresh();
            }}
          >
            <RefreshCwIcon
              aria-hidden="true"
              className={refreshing ? 'size-3 animate-spin' : 'size-3'}
            />
            <span>{messages.refresh}</span>
          </Button>
        )}

        <Button
          type="button"
          variant="secondary"
          size="xs"
          disabled={disabled}
          data-web-shell-pr-event-primary=""
          data-web-shell-pr-event-action={primaryAction.kind}
          title={primaryAction.label}
          aria-label={primaryAction.label}
          className="h-7 gap-1 px-2.5 text-xs font-medium pointer-coarse:min-h-[44px]"
          onMouseDown={(event) => event.preventDefault()}
          onClick={(event) => {
            event.stopPropagation();
            triggerSelect(primaryAction.label);
          }}
        >
          <span className="max-w-[200px] truncate">
            {primaryAction.shortLabel}
          </span>
          <ArrowUpRightIcon
            aria-hidden="true"
            className="size-3.5 opacity-70 rtl:-scale-x-100"
          />
        </Button>

        <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
          <DropdownMenuTrigger asChild>
            <Button
              ref={moreRef}
              type="button"
              variant="ghost"
              size="icon-xs"
              disabled={disabled}
              data-web-shell-pr-event-more=""
              aria-label={messages.moreActions}
              title={messages.moreActions}
              className="size-7 text-muted-foreground hover:text-foreground pointer-coarse:size-[44px]"
              onMouseDown={(event) => event.preventDefault()}
              onClick={(event) => event.stopPropagation()}
            >
              <ChevronDownIcon aria-hidden="true" className="size-3.5" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent
            align="end"
            className="w-auto min-w-48"
            onCloseAutoFocus={(event) => {
              if (openingEditRef.current) {
                openingEditRef.current = false;
                event.preventDefault();
              }
            }}
            onClick={(event) => event.stopPropagation()}
          >
            {secondaryActions.length > 0 && (
              <>
                {secondaryActions.map((action) => (
                  <DropdownMenuItem
                    key={action.kind}
                    disabled={disabled}
                    data-web-shell-pr-event-menu-action={action.kind}
                    onSelect={() => {
                      triggerSelect(action.label);
                    }}
                  >
                    {action.shortLabel}
                  </DropdownMenuItem>
                ))}
                <DropdownMenuSeparator />
              </>
            )}
            <DropdownMenuItem
              disabled={disabled}
              data-web-shell-pr-event-edit=""
              onSelect={() => {
                openingEditRef.current = true;
                setEdit({
                  stateKey,
                  label: primaryAction.label,
                  text: primaryAction.prompt,
                });
              }}
            >
              <PencilIcon aria-hidden="true" />
              {messages.previewAndEdit}
            </DropdownMenuItem>
            <DropdownMenuItem
              data-web-shell-pr-event-dismiss=""
              onSelect={() => {
                setMenuOpen(false);
                onDismiss();
              }}
            >
              <XIcon aria-hidden="true" />
              {messages.dismiss}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>

      <Dialog
        open={!!activeEdit}
        onOpenChange={(open) => {
          if (!open) setEdit(undefined);
        }}
      >
        {activeEdit && (
          <DialogContent
            className="sm:max-w-lg"
            aria-describedby={undefined}
            onCloseAutoFocus={(event) => {
              event.preventDefault();
              moreRef.current?.focus();
            }}
            onClick={(event) => event.stopPropagation()}
          >
            <DialogTitle className="pe-8">
              {messages.previewAndEdit}
            </DialogTitle>
            <Textarea
              aria-label={messages.previewAndEdit}
              className="max-h-[40dvh] min-h-32 resize-none overflow-y-auto"
              readOnly={disabled}
              value={activeEdit.text}
              onChange={(event) =>
                setEdit({
                  stateKey,
                  label: activeEdit.label,
                  text: event.target.value,
                })
              }
            />
            <Button
              type="button"
              className="justify-self-end pointer-coarse:min-h-[44px]"
              disabled={disabled || !activeEdit.text.trim()}
              onClick={() => {
                if (
                  activeEdit.text.trim() &&
                  triggerSelect(activeEdit.label, activeEdit.text)
                ) {
                  setEdit(undefined);
                }
              }}
            >
              {t('userMessage.editSubmit')}
            </Button>
          </DialogContent>
        )}
      </Dialog>
    </div>
  );
});
