/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { CornerDownRightIcon } from 'lucide-react';
import { useI18n } from '../../i18n';
import { canonicalPrUrl, canonicalSessionPrUrl } from '../../utils/pr-command';
import {
  getWorkspaceScopeKey,
  openSessionContext,
  type SessionCard,
} from '../overview/overview-model';
import { Button } from '../ui/button';
import type { EventInboxPanelProps } from './EventInboxPanel';

function prKey(pr: { url: string; number: number }) {
  const parsed = canonicalPrUrl(pr.url);
  return parsed && parsed.number === pr.number
    ? canonicalSessionPrUrl(parsed.url)
    : undefined;
}

export function indexInboxRelations(
  cards: readonly SessionCard[],
  trusted: ReadonlySet<string>,
) {
  const byId = new Map<string, SessionCard[]>();
  const bindings = new Map<string, Set<string>>();
  for (const card of cards) {
    const matches = byId.get(card.sessionId) ?? [];
    matches.push(card);
    byId.set(card.sessionId, matches);
    for (const pr of card.prs ?? []) {
      const key = prKey(pr);
      if (!key) continue;
      const ids = bindings.get(key) ?? new Set<string>();
      ids.add(`${getWorkspaceScopeKey(card)}\0${card.sessionId}`);
      bindings.set(key, ids);
    }
  }
  return {
    parent(card: SessionCard) {
      if (!card.parentSessionId || card.parentSessionId === card.sessionId)
        return;
      const candidates = (byId.get(card.parentSessionId) ?? []).filter(
        (p) =>
          (p.sourceType === 'standalone') ===
          (card.sourceType === 'standalone'),
      );
      const local = candidates.filter(
        (p) => getWorkspaceScopeKey(p) === getWorkspaceScopeKey(card),
      );
      const matches = local.length ? local : candidates;
      const parent = matches.length === 1 ? matches[0] : undefined;
      return parent &&
        (parent.sourceType === 'standalone' || trusted.has(parent.workspaceCwd))
        ? parent
        : undefined;
    },
    counts(card: SessionCard) {
      const result = new Map<string, number>();
      for (const pr of card.prs ?? []) {
        const key = prKey(pr);
        if (!key) continue;
        const count = bindings.get(key)?.size ?? 0;
        if (count > 1) result.set(key, count);
      }
      return result;
    },
    canRetry(card: SessionCard) {
      const matches = byId.get(card.sessionId);
      const current = matches?.[0];
      return (
        matches?.length === 1 &&
        !!current &&
        current.status === 'error' &&
        current.updatedAt === card.updatedAt &&
        !current.hasActivePrompt &&
        !current.pendingPromptCount &&
        !current.hasRunningBackgroundTasks &&
        getWorkspaceScopeKey(current) === getWorkspaceScopeKey(card) &&
        (current.sourceType === 'standalone' ||
          trusted.has(current.workspaceCwd))
      );
    },
  };
}

export type InboxRelations = ReturnType<typeof indexInboxRelations>;

export function InboxParent({
  card,
  relations,
  open,
}: {
  card: SessionCard;
  relations: InboxRelations;
  open: EventInboxPanelProps['onOpenSession'];
}) {
  const { t } = useI18n();
  if (!card.parentSessionId) return null;
  const parent = relations.parent(card);
  const label = t('eventInbox.parentSession', {
    name: parent?.label ?? card.parentSessionId,
  });
  return (
    <Button
      type="button"
      variant="ghost"
      size="xs"
      className="min-w-0 max-w-full"
      data-testid="inbox-parent"
      title={label}
      disabled={!parent}
      onClick={(event) => {
        event.stopPropagation();
        if (parent)
          open(
            parent.sessionId,
            parent.sourceType === 'standalone'
              ? undefined
              : parent.workspaceCwd,
            openSessionContext(parent),
          );
      }}
    >
      <CornerDownRightIcon size={11} aria-hidden="true" />
      <span className="truncate">{label}</span>
    </Button>
  );
}

export function InboxPrCounts({
  card,
  relations,
}: {
  card: SessionCard;
  relations: InboxRelations;
}) {
  const { t } = useI18n();
  return [...relations.counts(card)].map(([url, total]) => (
    <span
      key={url}
      title={url}
      data-testid="inbox-pr-count"
      className="whitespace-nowrap text-xs text-muted-foreground"
    >
      {(card.prs?.length ?? 0) > 1 ? `#${url.split('/').pop()} · ` : ''}
      {t('sessionsOverview.sessionCount', { total })}
    </span>
  ));
}
