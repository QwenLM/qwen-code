/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { GitPullRequestIcon } from 'lucide-react';
import { useEffect, useState, useSyncExternalStore } from 'react';
import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import type { EditorHandle } from '../../hooks/useComposerCore';
import type { WebShellLanguage } from '../../i18n-language';
import { formatPrReasonSummary, prMessages, prPrompt } from './pr-messages';
import {
  canonicalKey,
  findWatchForPr,
  isWatchActivePhase,
  normalizePrUrlKey,
  parseAutofixPrInput,
  resolveSessionAutofixPrAction,
} from '../../utils/autofixPrWatches';
import {
  derivePrAttention,
  ensurePrAttentionBaseline,
  getPrAttentionAckVersion,
  subscribePrAttentionAck,
} from '../../utils/prAttention';
import { derivePrSuggestionPlan } from '../../utils/pr-suggestions';
import {
  getAutofixWatchListForWorkspace,
  isAutofixWatchStateReady,
  type AutofixPrContextValue,
} from '../autofixPr/AutofixPrContext';
import { FollowupSuggestions } from '../FollowupSuggestions';
import { openableSessionPrs } from '../SessionPrBadge';
import { statusLifetime } from './actions';
import {
  dismissPrSuggestion,
  getPrSuggestionDismissVersion,
  isPrSuggestionDismissed,
  subscribePrSuggestionDismiss,
} from './pr-suggestion-dismiss';
import { PrSuggestionBar, type PrSuggestionBarAction } from './PrSuggestionBar';

export interface PrSuggestionOptions {
  watch: AutofixPrContextValue | null;
  preparing?: boolean;
  fill: (prompt: string) => boolean;
  submit: EditorHandle['selectFollowupChip'];
  clear: () => void;
}

export function usePrSuggestions(
  session: DaemonSessionSummary | undefined,
  language: WebShellLanguage,
  options: PrSuggestionOptions | undefined,
  onInspect?: (button: HTMLButtonElement) => void,
) {
  const [handled, setHandled] = useState(new Map<string, string>());
  useSyncExternalStore(
    subscribePrAttentionAck,
    getPrAttentionAckVersion,
    getPrAttentionAckVersion,
  );
  useSyncExternalStore(
    subscribePrSuggestionDismiss,
    getPrSuggestionDismissVersion,
    getPrSuggestionDismissVersion,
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
  const { watch, submit, clear } = options;
  const text = prMessages[language];
  if (watch && !isAutofixWatchStateReady(watch, session.workspaceCwd)) return;
  const now = Date.now();
  const prs = openableSessionPrs(session.prs ?? []).reverse();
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
    if (!Number.isFinite(observed) || observed > now) continue;
    const staleAt = observed + statusLifetime;
    const stale = now >= staleAt;
    const entry = watch && findWatchForPr(watch.watchIndex, target.url);
    if (
      entry?.phase === 'merged' ||
      entry?.phase === 'closed' ||
      entry?.phase === 'idle'
    )
      continue;
    const prKey = normalizePrUrlKey(target.url);
    const watchInFlight = Boolean(
      watch &&
        prKey &&
        (watch.locallyStartedPrKeys?.has(canonicalKey(prKey)) ||
          watch.fleet?.pendingPrKeys.has(prKey) ||
          watch.fleet?.admittedPrKeys.has(prKey) ||
          watch.fleet?.queuedPrKeys.has(prKey) ||
          watch.fleet?.snapshot?.items.some(
            (item) => item.prKey === prKey && item.state === 'queued',
          )),
    );
    const watched = Boolean(
      (entry && isWatchActivePhase(entry.phase)) || watchInFlight,
    );
    const attention = derivePrAttention(session.sessionId, pr);
    const { kinds, reasons } = derivePrSuggestionPlan(attention, watched);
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
      attention.hasFailingVerification,
      attention.verificationMatchesHead
        ? attention.verification?.status
        : undefined,
      attention.verificationMatchesHead
        ? attention.verification?.reason
        : undefined,
      attention.isBehind,
      attention.hasNewComment ? attention.latestComment?.id : undefined,
    ]);
    const last = handled.get(owner);
    if (key === last) continue;
    const activeKinds = kinds.filter(
      (kind) => kind !== 'analyze' || last !== `analysis:${key}`,
    );
    if (!activeKinds.length) continue;

    const barActions: PrSuggestionBarAction[] = activeKinds.map((kind) => ({
      kind,
      label: text.labels[kind],
      shortLabel: text.shortLabels[kind],
      prompt: prPrompt(text, kind, target.url, attention),
    }));
    const detailActions = activeKinds.map((kind) => ({
      kind,
      label: `PR #${target.number}: ${text.labels[kind]}`,
      prompt: prPrompt(text, kind, target.url, attention),
    }));

    const hasFixableAction = activeKinds.some(
      (kind) => kind !== 'analyze' && kind !== 'comment' && kind !== 'behind',
    );
    const watchDecision =
      hasFixableAction && watch
        ? resolveSessionAutofixPrAction({
            prUrl: target.url,
            prState: pr.state,
            sessionId: session.sessionId,
            sessionWorkspaceCwd: session.workspaceCwd,
            sessionUnavailable: session.isArchived === true,
            watchIndex: watch.watchIndex,
            sessionWatchList: getAutofixWatchListForWorkspace(
              watch,
              session.workspaceCwd,
            ),
            watchStateReady: isAutofixWatchStateReady(
              watch,
              session.workspaceCwd,
            ),
            canStartInWorkspace: watch.canStartInWorkspace(
              session.workspaceCwd,
            ),
            fleetPaused: watch.fleet?.snapshot?.paused === true,
            resolveNativeWatchOwnerCwd: watch.resolveNativeWatchOwnerCwd,
          })
        : null;

    const onWatch =
      watch &&
      watchDecision &&
      (watchDecision.kind === 'start' || watchDecision.kind === 'resume')
        ? async (): Promise<string | undefined> => {
            if (
              watch.fleet &&
              (watchDecision.kind === 'start' || watch.fleet.preferences.strict)
            ) {
              const outcome = await watch.fleet.startWatchNonPreemptive({
                prUrl: target.url,
                prNumber: target.number,
                sessionId: session.sessionId,
                workspaceCwd: session.workspaceCwd,
                fallbackPrompt: watchDecision.prompt,
              });
              if (outcome.ok) {
                if (prKey && !outcome.alreadyInFlight) {
                  watch.markLocallyStarted?.(prKey);
                }
                return undefined;
              }
              return outcome.error ?? text.bar.watchFailed;
            }
            try {
              await watch.startInSession({
                prompt: watchDecision.prompt,
                sessionId: session.sessionId,
                workspaceCwd: session.workspaceCwd,
                surfaceFailure: true,
              });
              if (prKey) watch.markLocallyStarted?.(prKey);
              return undefined;
            } catch (error: unknown) {
              return error instanceof Error && error.message
                ? error.message
                : text.bar.watchFailed;
            }
          }
        : undefined;

    const barDismissed = isPrSuggestionDismissed(owner, key);
    const reasonSummary = formatPrReasonSummary(text, reasons);

    return {
      prNumber: target.number,
      staleAt: stale ? undefined : staleAt,
      bar: barDismissed ? undefined : (
        <PrSuggestionBar
          key={owner + key}
          prNumber={target.number}
          reasonSummary={reasonSummary}
          stale={stale}
          disabled={options.preparing}
          text={text}
          actions={barActions}
          onFill={(action) => options.fill(action.prompt)}
          onInspect={onInspect}
          onWatch={onWatch}
          onDismiss={() => dismissPrSuggestion(owner, key)}
        />
      ),
      details: (
        <FollowupSuggestions
          key={owner + key}
          disabled={options.preparing}
          suggestions={detailActions}
          icon={GitPullRequestIcon}
          showSendControls
          onSelect={(label, edited) => {
            const action = detailActions.find((item) => item.label === label);
            if (!action) return false;
            return submit(edited ?? action.prompt, () => {
              const value = action.kind === 'analyze' ? `analysis:${key}` : key;
              setHandled((previous) => new Map(previous).set(owner, value));
              clear();
            });
          }}
        />
      ),
    };
  }
}
