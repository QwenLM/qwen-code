/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { ArrowUpRightIcon, X } from 'lucide-react';
import {
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import type { EditorHandle } from '../../hooks/useComposerCore';
import type { WebShellLanguage } from '../../i18n-language';
import { cn } from '@/lib/utils';
import { prAttentionSummary, prMessages, prPrompt } from './pr-messages';
import {
  findWatchForPr,
  isWatchActivePhase,
  parseAutofixPrInput,
} from '../../utils/autofixPrWatches';
import {
  derivePrAttention,
  ensurePrAttentionBaseline,
  getPrAttentionAckVersion,
  subscribePrAttentionAck,
} from '../../utils/prAttention';
import {
  prSuggestions,
  type PrSuggestionKind,
} from '../../utils/pr-suggestions';
import {
  isAutofixWatchStateReady,
  type AutofixPrContextValue,
} from '../autofixPr/AutofixPrContext';
import { FollowupEditor } from '../FollowupEditor';
import { openableSessionPrs } from '../SessionPrBadge';
import { Button } from '../ui/button';
import { statusLifetime } from './actions';

export interface PrSuggestionOptions {
  watch: AutofixPrContextValue | null;
  compact: boolean;
  preparing?: boolean;
  fill: (prompt: string) => boolean;
  submit: EditorHandle['selectFollowupChip'];
  clear: () => void;
}

export interface PrSuggestionsResult {
  expires: number;
  tail: ReactNode;
  details: ReactNode;
}

export interface PrSuggestionsState {
  active: PrSuggestionsResult | undefined;
  suppressedPrNumbers: ReadonlySet<number>;
}

interface PrSuggestionAction {
  readonly kind: PrSuggestionKind;
  readonly label: string;
  readonly prompt: string;
}

interface PrSuggestionsBarProps {
  readonly prNumber: number;
  readonly summary: string;
  readonly dismissLabel: string;
  readonly actions: readonly PrSuggestionAction[];
  readonly disabled?: boolean;
  readonly variant: 'tail' | 'details';
  readonly onSelect: (kind: PrSuggestionKind, edited?: string) => boolean;
  readonly onDismiss?: () => void;
}

const EMPTY_SUPPRESSED: ReadonlySet<number> = new Set();

function PrSuggestionsBar({
  prNumber,
  summary,
  dismissLabel,
  actions,
  disabled = false,
  variant,
  onSelect,
  onDismiss,
}: PrSuggestionsBarProps) {
  const firingRef = useRef(false);

  useEffect(() => {
    firingRef.current = false;
  }, [actions]);

  function handleSelect(kind: PrSuggestionKind, edited?: string) {
    if (disabled || firingRef.current) return false;
    firingRef.current = true;
    try {
      return onSelect(kind, edited);
    } finally {
      queueMicrotask(() => {
        firingRef.current = false;
      });
    }
  }

  if (actions.length === 0) return null;

  const isDetails = variant === 'details';
  const groupLabel = summary
    ? `PR #${prNumber} · ${summary}`
    : `PR #${prNumber}`;

  return (
    <div
      className={
        isDetails
          ? 'mt-2 flex w-full min-w-0 flex-col'
          : 'mt-2.5 grid w-full min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2 gap-y-1.5 sm:flex sm:flex-wrap sm:items-center sm:py-1'
      }
      data-web-shell-followup-chips=""
      data-web-shell-pr-suggestions=""
      role="group"
      aria-label={groupLabel}
    >
      {!isDetails ? (
        <div
          data-web-shell-pr-suggestions-header=""
          className="col-start-1 row-start-1 flex min-w-0 items-center gap-1.5 text-xs leading-5 text-muted-foreground sm:shrink-0"
        >
          <span className="shrink-0 font-medium text-foreground">
            PR #{prNumber}
          </span>
          {summary ? (
            <>
              <span
                aria-hidden="true"
                className="shrink-0 text-muted-foreground/60"
              >
                ·
              </span>
              <span className="min-w-0 truncate" title={summary}>
                {summary}
              </span>
            </>
          ) : null}
        </div>
      ) : null}
      <ul
        role="list"
        className={
          isDetails
            ? 'm-0 flex min-w-0 list-none flex-wrap items-center gap-1.5 p-0'
            : 'col-span-2 row-start-2 mx-0 -my-0.5 flex min-h-7 min-w-0 shrink-0 list-none flex-nowrap items-center gap-1.5 overflow-x-auto px-0 py-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden sm:my-0 sm:min-h-0 sm:flex-wrap sm:overflow-visible sm:py-0 pointer-coarse:min-h-[44px]'
        }
      >
        {actions.map((action) => (
          <li
            key={action.kind}
            className={cn(
              'inline-flex shrink-0 items-stretch rounded-full border border-border bg-background text-xs text-foreground transition-colors hover:border-foreground/25 dark:border-input dark:bg-input/25 dark:hover:border-foreground/30',
              isDetails && 'max-w-full shrink',
              isDetails &&
                '[&_[data-web-shell-followup-edit]]:h-auto [&_[data-web-shell-followup-edit]]:w-7 [&_[data-web-shell-followup-edit]]:self-stretch',
              isDetails &&
                '[&_[data-web-shell-followup-edit]]:rounded-s-none [&_[data-web-shell-followup-edit]]:rounded-e-full',
              isDetails &&
                '[&_[data-web-shell-followup-edit]]:border-y-0 [&_[data-web-shell-followup-edit]]:border-e-0 [&_[data-web-shell-followup-edit]]:border-s [&_[data-web-shell-followup-edit]]:border-border/80',
              isDetails &&
                '[&_[data-web-shell-followup-edit]]:px-0 [&_[data-web-shell-followup-edit]]:text-muted-foreground',
              isDetails &&
                '[&_[data-web-shell-followup-edit]]:hover:bg-muted [&_[data-web-shell-followup-edit]]:hover:text-foreground',
              isDetails &&
                '[&_[data-web-shell-followup-edit]]:active:translate-y-0',
              isDetails && '[&_[data-web-shell-followup-edit]_svg]:size-3.5',
              isDetails &&
                '[&_[data-web-shell-followup-edit]]:pointer-coarse:min-h-[44px] [&_[data-web-shell-followup-edit]]:pointer-coarse:w-[44px]',
            )}
          >
            <Button
              type="button"
              variant="ghost"
              disabled={disabled}
              title={action.label}
              data-web-shell-followup-chip=""
              className={cn(
                'h-auto min-h-7 cursor-pointer gap-1 border-0 py-1 text-start text-xs font-normal leading-tight text-foreground hover:bg-muted hover:text-foreground active:translate-y-0 disabled:opacity-55 pointer-coarse:min-h-[44px]',
                isDetails
                  ? 'min-w-0 shrink rounded-s-full rounded-e-none ps-2.5 pe-2 whitespace-normal break-words'
                  : 'rounded-full px-2.5 whitespace-nowrap',
              )}
              onMouseDown={(event) => event.preventDefault()}
              onClick={(event) => {
                event.stopPropagation();
                handleSelect(action.kind);
              }}
            >
              <span>{action.label}</span>
              {isDetails ? (
                <ArrowUpRightIcon
                  size={14}
                  strokeWidth={1.8}
                  aria-hidden="true"
                  className="size-3.5 shrink-0 text-muted-foreground/70 transition-colors group-hover/button:text-foreground rtl:-scale-x-100"
                />
              ) : null}
            </Button>
            {isDetails ? (
              <FollowupEditor
                key={action.prompt}
                label={action.label}
                prompt={action.prompt}
                disabled={disabled}
                source={action.prompt}
                onSend={(edited) => handleSelect(action.kind, edited)}
              />
            ) : null}
          </li>
        ))}
      </ul>
      {!isDetails && onDismiss ? (
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          disabled={disabled}
          data-web-shell-pr-suggestions-dismiss=""
          aria-label={dismissLabel}
          title={dismissLabel}
          className="col-start-2 row-start-1 size-6 shrink-0 justify-self-end rounded-full text-muted-foreground hover:text-foreground sm:ms-auto pointer-coarse:size-[44px] pointer-coarse:-my-2.5 pointer-coarse:-me-2.5 pointer-coarse:p-2.5 pointer-coarse:bg-clip-content"
          onMouseDown={(event) => event.preventDefault()}
          onClick={(event) => {
            event.stopPropagation();
            onDismiss();
          }}
        >
          <X className="size-3.5" aria-hidden="true" />
        </Button>
      ) : null}
    </div>
  );
}

export function usePrSuggestionsState(
  session: DaemonSessionSummary | undefined,
  language: WebShellLanguage,
  options: PrSuggestionOptions | undefined,
): PrSuggestionsState {
  const [handled, setHandled] = useState(new Map<string, string>());
  useSyncExternalStore(
    subscribePrAttentionAck,
    getPrAttentionAckVersion,
    getPrAttentionAckVersion,
  );
  const eligible =
    !!options &&
    !!session &&
    !session.isArchived &&
    !session.hasActivePrompt &&
    !session.prsUnreadable;
  useEffect(() => {
    if (!eligible) return;
    for (const pr of openableSessionPrs(session.prs ?? [])) {
      if (pr.state === 'open') ensurePrAttentionBaseline(session.sessionId, pr);
    }
  }, [eligible, session?.sessionId, session?.prs]);
  if (!eligible) {
    return { active: undefined, suppressedPrNumbers: EMPTY_SUPPRESSED };
  }
  const { watch, submit, clear } = options;
  const text = prMessages[language];
  if (watch && !isAutofixWatchStateReady(watch, session.workspaceCwd)) {
    return { active: undefined, suppressedPrNumbers: EMPTY_SUPPRESSED };
  }
  const now = Date.now();
  const prs = openableSessionPrs(session.prs ?? []).reverse();
  const suppressedPrNumbers = new Set<number>();
  for (const pr of prs) {
    if (
      pr.state !== 'open' ||
      !pr.activity?.headSha?.trim() ||
      pr.source === 'review' ||
      pr.role === 'review' ||
      pr.role === 'verify'
    )
      continue;
    const target = parseAutofixPrInput(pr.url);
    if (
      target?.kind !== 'url' ||
      target.number !== pr.number ||
      prs.some((other) => other.number === pr.number && other.url !== pr.url)
    )
      continue;
    const observed = Date.parse(pr.activity.observedAt);
    const expires = observed + statusLifetime;
    if (!(observed <= now && now < expires)) continue;
    const entry = watch && findWatchForPr(watch.watchIndex, target.url);
    if (
      entry?.phase === 'merged' ||
      entry?.phase === 'closed' ||
      entry?.phase === 'idle'
    )
      continue;
    const attention = derivePrAttention(session.sessionId, pr);
    const kinds = prSuggestions(
      attention,
      !!entry && isWatchActivePhase(entry.phase),
    );
    if (!kinds.length) continue;
    const owner = JSON.stringify([
      session.workspaceCwd,
      session.sessionId,
      target.url,
    ]);
    const key = JSON.stringify([
      attention.headSha,
      kinds,
      attention.hasConflict,
      attention.hasFailingCi,
      attention.failingChecksCount,
      attention.failingChecks,
      attention.reviewDecision,
      attention.unresolvedReviewThreadsCount,
      attention.latestComment?.id,
    ]);
    const last = handled.get(owner);
    if (key === last) {
      suppressedPrNumbers.add(pr.number);
      continue;
    }
    const actions: PrSuggestionAction[] = kinds
      .filter((kind) => kind !== 'analyze' || last !== `analysis:${key}`)
      .map((kind) => ({
        kind,
        label: text.labels[kind],
        prompt: prPrompt(text, kind, target.url),
      }));
    const summary = prAttentionSummary(text, attention);
    const select = (
      variant: 'tail' | 'details',
      kind: PrSuggestionKind,
      edited?: string,
    ) => {
      const action = actions.find((item) => item.kind === kind);
      if (!action || Date.now() >= expires) return false;
      if (variant === 'tail') return options.fill(action.prompt);
      return submit(edited ?? action.prompt, () => {
        const value = action.kind === 'analyze' ? `analysis:${key}` : key;
        setHandled((previous) => new Map(previous).set(owner, value));
        clear();
      });
    };
    const dismiss = () => {
      if (options.preparing) return;
      setHandled((previous) => new Map(previous).set(owner, key));
    };
    const render = (variant: 'tail' | 'details') => (
      <PrSuggestionsBar
        key={owner + key}
        prNumber={target.number}
        summary={summary}
        dismissLabel={text.dismiss}
        actions={actions}
        disabled={options.preparing}
        variant={variant}
        onSelect={(kind, edited) => select(variant, kind, edited)}
        onDismiss={variant === 'tail' ? dismiss : undefined}
      />
    );
    return {
      active: {
        expires,
        tail: render('tail'),
        details: render('details'),
      },
      suppressedPrNumbers,
    };
  }
  return {
    active: undefined,
    suppressedPrNumbers:
      suppressedPrNumbers.size > 0 ? suppressedPrNumbers : EMPTY_SUPPRESSED,
  };
}

export function usePrSuggestions(
  session: DaemonSessionSummary | undefined,
  language: WebShellLanguage,
  options: PrSuggestionOptions | undefined,
): PrSuggestionsResult | undefined {
  return usePrSuggestionsState(session, language, options).active;
}
