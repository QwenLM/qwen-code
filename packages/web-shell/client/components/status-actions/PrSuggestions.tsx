/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { GitPullRequestIcon } from 'lucide-react';
import {
  useEffect,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import type {
  DaemonSessionPrInfo,
  DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import type { EditorHandle } from '../../hooks/useComposerCore';
import type { WebShellLanguage } from '../../i18n-language';
import { prMessages, prPrompt } from './pr-messages';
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
import { prSuggestions } from '../../utils/pr-suggestions';
import {
  isAutofixWatchStateReady,
  type AutofixPrContextValue,
} from '../autofixPr/AutofixPrContext';
import { FollowupSuggestions } from '../FollowupSuggestions';
import { openableSessionPrs } from '../SessionPrBadge';
import { statusLifetime } from './actions';
import {
  buildPrEventSignals,
  PrEventStrip,
  type PrEventStripAction,
} from './PrEventStrip';

export interface PrSuggestionOptions {
  watch: AutofixPrContextValue | null;
  preparing?: boolean;
  fill?: (prompt: string) => boolean;
  submit: EditorHandle['selectFollowupChip'];
  clear: () => void;
  onRefreshPr?: (
    pr: DaemonSessionPrInfo,
  ) => Promise<DaemonSessionPrInfo | void> | void;
}

export interface PrSuggestionsResult {
  readonly expires: number;
  readonly tail?: ReactNode;
  readonly details?: ReactNode;
  readonly suppressedPrNumbers: ReadonlySet<number>;
}

export function usePrSuggestions(
  session: DaemonSessionSummary | undefined,
  language: WebShellLanguage,
  options: PrSuggestionOptions | undefined,
): PrSuggestionsResult | undefined {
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
  if (!eligible) return;
  const { watch, submit, clear, onRefreshPr } = options;
  const text = prMessages[language];
  if (watch && !isAutofixWatchStateReady(watch, session.workspaceCwd)) return;
  const now = Date.now();
  const prs = openableSessionPrs(session.prs ?? []).reverse();
  const suppressedPrNumbers = new Set<number>();
  let staleFallback:
    | { prNumber: number; result: PrSuggestionsResult }
    | undefined;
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
    if (!Number.isFinite(observed)) continue;
    const staleAt = observed + statusLifetime;
    const isStale = now >= staleAt;
    const entry = watch && findWatchForPr(watch.watchIndex, target.url);
    if (entry?.phase === 'merged' || entry?.phase === 'closed') {
      suppressedPrNumbers.add(pr.number);
      continue;
    }
    if (entry?.phase === 'idle') {
      continue;
    }
    const watched = !!entry && isWatchActivePhase(entry.phase);
    if (watched) {
      suppressedPrNumbers.add(pr.number);
      continue;
    }
    const attention = derivePrAttention(session.sessionId, pr);
    const kinds = prSuggestions(attention, false);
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
    const actions: PrEventStripAction[] = kinds
      .filter((kind) => kind !== 'analyze' || last !== `analysis:${key}`)
      .map((kind) => ({
        kind,
        label: `PR #${target.number}: ${text.labels[kind]}`,
        shortLabel: text.labels[kind],
        prompt: prPrompt(text, kind, target.url),
      }));
    if (!actions.length) continue;
    const stateKey = owner + key;
    const select = (label: string, edited?: string) => {
      const action = actions.find((item) => item.label === label);
      if (!action) return false;
      return submit(edited ?? action.prompt, () => {
        const value = action.kind === 'analyze' ? `analysis:${key}` : key;
        setHandled((previous) => new Map(previous).set(owner, value));
        clear();
      });
    };
    const dismiss = () => {
      setHandled((previous) => new Map(previous).set(owner, key));
    };
    const signals = buildPrEventSignals(attention, text);
    const candidate: PrSuggestionsResult = {
      expires: isStale ? Infinity : staleAt,
      suppressedPrNumbers,
      tail: (
        <PrEventStrip
          key={owner}
          prNumber={target.number}
          signals={signals}
          actions={actions}
          messages={text}
          isStale={isStale}
          observedAt={pr.activity.observedAt}
          disabled={options.preparing}
          stateKey={stateKey}
          onSelect={select}
          onDismiss={dismiss}
          onRefresh={onRefreshPr ? () => onRefreshPr(pr) : undefined}
        />
      ),
      details: (
        <FollowupSuggestions
          key={stateKey}
          disabled={options.preparing}
          suggestions={actions}
          icon={GitPullRequestIcon}
          showSendControls
          onSelect={select}
        />
      ),
    };
    if (isStale) {
      if (!staleFallback) {
        staleFallback = { prNumber: pr.number, result: candidate };
      }
      continue;
    }
    suppressedPrNumbers.add(pr.number);
    return candidate;
  }
  if (staleFallback) {
    suppressedPrNumbers.add(staleFallback.prNumber);
    return staleFallback.result;
  }
  if (suppressedPrNumbers.size > 0) {
    return {
      expires: Infinity,
      suppressedPrNumbers,
    };
  }
}
