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
import { statusMessages } from './messages';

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
  showReplyDismiss = true,
) {
  const [handled, setHandled] = useState(new Map<string, string>());
  const [dismissedReply, setDismissedReply] = useState(
    new Map<string, string>(),
  );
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
      attention.failingChecks,
      attention.reviewDecision,
      attention.unresolvedReviewThreadsCount,
      attention.latestComment?.id,
    ]);
    const last = handled.get(owner);
    if (key === last) continue;
    const actions = kinds
      .filter((kind) => kind !== 'analyze' || last !== `analysis:${key}`)
      .map((kind, index) => {
        const shortLabel = text.labels[kind];
        const fullLabel = `PR #${target.number}: ${shortLabel}`;
        return {
          kind,
          shortLabel,
          fullLabel,
          badge: index === 0 ? `#${target.number}` : undefined,
          prompt: prPrompt(text, kind, target.url),
        };
      });
    const replyDismissed = dismissedReply.get(owner) === key;
    const renderReply = () => (
      <FollowupSuggestions
        key={owner + key}
        layout="rail"
        disabled={options.preparing}
        suggestions={actions.map((item) => ({
          label: item.shortLabel,
          prompt: item.prompt,
          badge: item.badge,
          ariaLabel: item.fullLabel,
        }))}
        icon={GitPullRequestIcon}
        onDismiss={
          showReplyDismiss
            ? () =>
                setDismissedReply((previous) =>
                  new Map(previous).set(owner, key),
                )
            : undefined
        }
        dismissLabel={statusMessages[language].dismiss}
        onSelect={(label) => {
          const action = actions.find((item) => item.shortLabel === label);
          if (!action || Date.now() >= expires) return false;
          return options.fill(action.prompt);
        }}
      />
    );
    const renderDetails = () => (
      <FollowupSuggestions
        key={owner + key}
        disabled={options.preparing}
        suggestions={actions.map((item) => ({
          label: item.fullLabel,
          prompt: item.prompt,
        }))}
        icon={GitPullRequestIcon}
        showSendControls
        onSelect={(label, edited) => {
          const action = actions.find((item) => item.fullLabel === label);
          if (!action || Date.now() >= expires) return false;
          return submit(edited ?? action.prompt, () => {
            const value = action.kind === 'analyze' ? `analysis:${key}` : key;
            setHandled((previous) => new Map(previous).set(owner, value));
            clear();
          });
        }}
      />
    );
    return {
      expires,
      tail: replyDismissed ? undefined : renderReply(),
      details: renderDetails(),
    };
  }
}
