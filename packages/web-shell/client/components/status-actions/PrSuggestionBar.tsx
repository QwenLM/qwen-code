/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  ChevronDownIcon,
  ClockIcon,
  EyeIcon,
  GitPullRequestIcon,
  LoaderCircleIcon,
  XIcon,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import {
  WEB_SHELL_LANGUAGES,
  type WebShellLanguage,
} from '../../i18n-language';
import type { PrSuggestionKind } from '../../utils/pr-suggestions';
import { cn } from '../../lib/utils';
import { Button } from '../ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '../ui/dropdown-menu';
import {
  formatPrConflictBarSummary,
  prConflictResolvingLabel,
  type PrConflictBarSummary,
} from './pr-conflict-bar-state';
import { prMessages, type PrMessages } from './pr-messages';

export interface PrSuggestionBarAction {
  readonly kind: PrSuggestionKind;
  readonly label: string;
  readonly shortLabel: string;
  readonly prompt: string;
}

export interface PrSuggestionBarProps {
  readonly prNumber: number;
  readonly reasonSummary: string;
  readonly stale: boolean;
  readonly disabled?: boolean;
  readonly text: PrMessages;
  readonly language?: WebShellLanguage;
  readonly conflictSummary?: PrConflictBarSummary;
  readonly resolvingConflict?: boolean;
  readonly actions: readonly PrSuggestionBarAction[];
  readonly onFill: (action: PrSuggestionBarAction) => boolean;
  readonly onInspect?: (button: HTMLButtonElement) => void;
  readonly onWatch?: () => Promise<string | undefined>;
  readonly watchBusy?: boolean;
  readonly watchError?: string | null;
  readonly watchLabel?: string;
  readonly watchDisabledReason?: string | null;
  readonly onDismiss: () => void;
}

function inferLanguageFromMessages(
  text: PrMessages,
): WebShellLanguage | undefined {
  for (const candidate of WEB_SHELL_LANGUAGES) {
    if (prMessages[candidate] === text) return candidate;
  }
  return undefined;
}

export function PrSuggestionBar({
  prNumber,
  reasonSummary,
  stale,
  disabled = false,
  text,
  language,
  conflictSummary,
  resolvingConflict = false,
  actions,
  onFill,
  onInspect,
  onWatch,
  watchBusy = false,
  watchError,
  watchLabel,
  watchDisabledReason,
  onDismiss,
}: PrSuggestionBarProps) {
  const [startingWatch, setStartingWatch] = useState(false);
  const [localWatchError, setLocalWatchError] = useState<string | null>(null);
  const aliveRef = useRef(true);
  const startingWatchRef = useRef(false);
  const pendingMenuActionRef = useRef<PrSuggestionBarAction | null>(null);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  useEffect(() => {
    setLocalWatchError(null);
  }, [prNumber, reasonSummary]);

  const effectiveLanguage = language ?? inferLanguageFromMessages(text) ?? 'en';
  const formattedConflictSummary = formatPrConflictBarSummary(
    conflictSummary,
    effectiveLanguage,
  );
  const resolvingLabel = prConflictResolvingLabel(effectiveLanguage);

  const analyzeAction = actions.find((action) => action.kind === 'analyze');
  const deepAction = actions.find((action) => action.kind === 'deep');
  const primaryAction = actions.find(
    (action) => action.kind !== 'analyze' && action.kind !== 'deep',
  );

  const isSplitFix = Boolean(primaryAction && deepAction);
  const primaryActionDisabled = disabled || resolvingConflict;
  const isWatchBusy = watchBusy || startingWatch;
  const isWatchUnavailable = Boolean(watchDisabledReason);
  const watchDisabled = disabled || isWatchBusy || isWatchUnavailable;
  const displayedWatchError =
    watchError !== undefined ? watchError : localWatchError;
  const effectiveWatchLabel = watchLabel ?? text.bar.watch;
  const hasWatchControl = Boolean(onWatch || isWatchUnavailable);
  const watchTitle = isWatchUnavailable
    ? (watchDisabledReason ?? effectiveWatchLabel)
    : isWatchBusy
      ? text.bar.startingWatch
      : `PR #${prNumber}: ${effectiveWatchLabel}`;

  const handleFillAction = (action: PrSuggestionBarAction) => {
    if (disabled) return;
    if (resolvingConflict && action.kind !== 'analyze') return;
    onFill(action);
  };

  const handleWatch = () => {
    if (!onWatch || watchDisabled || startingWatchRef.current) return;
    startingWatchRef.current = true;
    setStartingWatch(true);
    setLocalWatchError(null);
    void onWatch()
      .then((error) => {
        if (!aliveRef.current) return;
        if (error) setLocalWatchError(error);
      })
      .catch(() => {
        if (aliveRef.current) setLocalWatchError(text.bar.watchFailed);
      })
      .finally(() => {
        startingWatchRef.current = false;
        if (aliveRef.current) setStartingWatch(false);
      });
  };

  const fullSummary = formattedConflictSummary
    ? `${reasonSummary} · ${formattedConflictSummary}`
    : reasonSummary;
  const summaryTitle = stale
    ? `${fullSummary} · ${text.bar.staleHint}`
    : `${fullSummary} · ${text.bar.inspectPr}`;

  const summaryContent = (
    <>
      <GitPullRequestIcon
        className="size-3.5 shrink-0 text-muted-foreground"
        aria-hidden="true"
      />
      <span
        data-web-shell-pr-suggestion-number=""
        className="shrink-0 font-medium text-foreground"
      >
        #{prNumber}
      </span>
      <span aria-hidden="true" className="shrink-0 opacity-50">
        ·
      </span>
      <span data-web-shell-pr-suggestion-reason="" className="min-w-0 truncate">
        {reasonSummary}
      </span>
      {formattedConflictSummary && (
        <>
          <span aria-hidden="true" className="shrink-0 opacity-50">
            ·
          </span>
          <span
            data-web-shell-pr-suggestion-conflict-summary=""
            className="min-w-0 truncate tabular-nums text-muted-foreground/85"
          >
            {formattedConflictSummary}
          </span>
        </>
      )}
      {resolvingConflict && !primaryAction && (
        <>
          <span aria-hidden="true" className="shrink-0 opacity-50">
            ·
          </span>
          <span
            role="status"
            data-web-shell-pr-suggestion-resolving=""
            className="inline-flex shrink-0 items-center gap-1 text-muted-foreground"
          >
            <LoaderCircleIcon
              className="size-3 shrink-0 animate-spin"
              aria-hidden="true"
            />
            <span>{resolvingLabel}</span>
          </span>
        </>
      )}
      {stale && (
        <ClockIcon className="size-3 shrink-0 opacity-65" aria-hidden="true" />
      )}
    </>
  );

  const primaryButtonLabel = resolvingConflict
    ? resolvingLabel
    : primaryAction?.label;

  const primaryButtonContent = resolvingConflict ? (
    <>
      <LoaderCircleIcon
        className="size-3 shrink-0 animate-spin"
        aria-hidden="true"
      />
      <span>{resolvingLabel}</span>
    </>
  ) : (
    primaryAction?.shortLabel
  );

  return (
    <div
      role="group"
      aria-label={`PR #${prNumber}: ${fullSummary}`}
      aria-busy={resolvingConflict ? 'true' : undefined}
      data-web-shell-pr-suggestion-bar=""
      data-pr-number={prNumber}
      data-stale={stale ? 'true' : undefined}
      data-resolving-conflict={resolvingConflict ? 'true' : undefined}
      className={cn(
        'mb-1.5 flex min-w-0 flex-wrap items-center justify-between gap-x-2 gap-y-1 rounded-lg border border-border/70 bg-muted/35 px-2.5 py-1 text-xs text-muted-foreground transition-colors',
        stale && 'border-dashed opacity-85',
      )}
    >
      {onInspect ? (
        <button
          type="button"
          data-web-shell-pr-suggestion-summary=""
          className="flex min-w-[min(100%,11rem)] flex-1 cursor-pointer items-center gap-1.5 overflow-hidden rounded-md border-0 bg-transparent px-0.5 py-0.5 text-start text-xs text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 pointer-coarse:min-h-[44px]"
          aria-label={`PR #${prNumber}: ${fullSummary} — ${text.bar.inspectPr}`}
          title={summaryTitle}
          onMouseDown={(event) => event.preventDefault()}
          onClick={(event) => {
            event.stopPropagation();
            onInspect(event.currentTarget);
          }}
        >
          {summaryContent}
        </button>
      ) : (
        <div
          data-web-shell-pr-suggestion-summary=""
          title={stale ? text.bar.staleHint : fullSummary}
          className="flex min-w-[min(100%,11rem)] flex-1 items-center gap-1.5 overflow-hidden py-0.5"
        >
          {summaryContent}
        </div>
      )}

      <div className="ms-auto flex max-w-full shrink-0 flex-wrap items-center justify-end gap-1">
        {analyzeAction && (
          <Button
            type="button"
            variant="ghost"
            size="xs"
            disabled={disabled}
            title={analyzeAction.label}
            aria-label={`PR #${prNumber}: ${analyzeAction.label}`}
            data-web-shell-pr-suggestion-action={analyzeAction.kind}
            className="font-normal text-muted-foreground hover:text-foreground pointer-coarse:min-h-[44px]"
            onMouseDown={(event) => event.preventDefault()}
            onClick={(event) => {
              event.stopPropagation();
              handleFillAction(analyzeAction);
            }}
          >
            {analyzeAction.shortLabel}
          </Button>
        )}

        {isSplitFix && primaryAction && deepAction ? (
          <div className="inline-flex items-center">
            <Button
              type="button"
              variant="outline"
              size="xs"
              disabled={primaryActionDisabled}
              title={primaryButtonLabel}
              aria-label={`PR #${prNumber}: ${primaryButtonLabel}`}
              data-web-shell-pr-suggestion-action={primaryAction.kind}
              data-web-shell-pr-suggestion-resolving={
                resolvingConflict ? '' : undefined
              }
              className="rounded-e-none border-e-0 font-medium text-foreground pointer-coarse:min-h-[44px]"
              onMouseDown={(event) => event.preventDefault()}
              onClick={(event) => {
                event.stopPropagation();
                handleFillAction(primaryAction);
              }}
            >
              {primaryButtonContent}
            </Button>
            <DropdownMenu modal={false}>
              <DropdownMenuTrigger asChild>
                <Button
                  type="button"
                  variant="outline"
                  size="icon-xs"
                  disabled={primaryActionDisabled}
                  title={text.bar.moreOptions}
                  aria-label={text.bar.moreOptions}
                  data-web-shell-pr-suggestion-more=""
                  className="rounded-s-none text-muted-foreground hover:text-foreground pointer-coarse:min-h-[44px] pointer-coarse:w-[36px]"
                  onClick={(event) => event.stopPropagation()}
                >
                  <ChevronDownIcon className="size-3" aria-hidden="true" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent
                align="end"
                className="w-auto min-w-48"
                onCloseAutoFocus={(event) => {
                  const pending = pendingMenuActionRef.current;
                  if (pending) {
                    pendingMenuActionRef.current = null;
                    event.preventDefault();
                    handleFillAction(pending);
                  }
                }}
              >
                <DropdownMenuItem
                  data-web-shell-pr-suggestion-menu-action={primaryAction.kind}
                  onSelect={() => {
                    pendingMenuActionRef.current = primaryAction;
                  }}
                >
                  {primaryAction.label}
                </DropdownMenuItem>
                <DropdownMenuItem
                  data-web-shell-pr-suggestion-menu-action={deepAction.kind}
                  onSelect={() => {
                    pendingMenuActionRef.current = deepAction;
                  }}
                >
                  {deepAction.label}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        ) : primaryAction ? (
          <Button
            type="button"
            variant="outline"
            size="xs"
            disabled={primaryActionDisabled}
            title={primaryButtonLabel}
            aria-label={`PR #${prNumber}: ${primaryButtonLabel}`}
            data-web-shell-pr-suggestion-action={primaryAction.kind}
            data-web-shell-pr-suggestion-resolving={
              resolvingConflict ? '' : undefined
            }
            className="font-medium text-foreground pointer-coarse:min-h-[44px]"
            onMouseDown={(event) => event.preventDefault()}
            onClick={(event) => {
              event.stopPropagation();
              handleFillAction(primaryAction);
            }}
          >
            {primaryButtonContent}
          </Button>
        ) : null}

        {hasWatchControl && (
          <Button
            type="button"
            variant="ghost"
            size="xs"
            disabled={watchDisabled}
            title={watchTitle}
            aria-label={`PR #${prNumber}: ${effectiveWatchLabel}`}
            data-web-shell-pr-suggestion-watch=""
            data-watch-unavailable={isWatchUnavailable ? 'true' : undefined}
            className="font-normal text-muted-foreground hover:text-foreground pointer-coarse:min-h-[44px]"
            onMouseDown={(event) => event.preventDefault()}
            onClick={(event) => {
              event.stopPropagation();
              handleWatch();
            }}
          >
            <EyeIcon className="size-3" aria-hidden="true" />
            <span>
              {isWatchBusy ? text.bar.startingWatch : effectiveWatchLabel}
            </span>
          </Button>
        )}

        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label={text.bar.dismiss}
          title={text.bar.dismiss}
          data-web-shell-pr-suggestion-dismiss=""
          className="text-muted-foreground/75 hover:text-foreground pointer-coarse:size-[44px]"
          onMouseDown={(event) => event.preventDefault()}
          onClick={(event) => {
            event.stopPropagation();
            onDismiss();
          }}
        >
          <XIcon className="size-3.5" aria-hidden="true" />
        </Button>
      </div>

      {displayedWatchError && (
        <span
          role="alert"
          data-web-shell-pr-suggestion-watch-error=""
          className="w-full text-xs text-destructive"
        >
          {displayedWatchError}
        </span>
      )}

      {isWatchUnavailable && (
        <span
          role="status"
          data-web-shell-pr-suggestion-watch-unavailable=""
          className="w-full text-xs text-muted-foreground"
        >
          {watchDisabledReason}
        </span>
      )}
    </div>
  );
}
