/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonSessionPrInfo } from '@qwen-code/sdk/daemon';
import { Button } from '../ui/button';
import { parseGitHubPrUrl } from '../pr-panel/pr-link';
import {
  getSessionIdentity,
  indexSessionCardsBySessionId,
  isStackDeliveryPr,
  type SessionCard,
} from './overview-model';

type DependencyState = 'unknown' | 'blocked' | 'satisfied';

export function OverviewStackGroup({
  title,
  members,
  upstreamLabel,
  downstreamLabel,
  dependencies,
  stateLabels,
  reasonLabel,
  onOpenSession,
  onOpenPr,
  t,
}: {
  title: string;
  members: readonly SessionCard[];
  upstreamLabel: string;
  downstreamLabel: string;
  onOpenSession?: (card: SessionCard) => void;
  onOpenPr?: (card: SessionCard, pr: DaemonSessionPrInfo) => void;
  t: (key: string, vars?: Record<string, string | number>) => string;
} & (
  | { dependencies?: undefined; stateLabels?: never; reasonLabel?: never }
  | {
      dependencies: (card: SessionCard) =>
        | {
            state: DependencyState;
            edges: readonly {
              upstreamSessionId: string;
              state: DependencyState;
              reason: string;
            }[];
          }
        | undefined;
      stateLabels: Record<DependencyState, string>;
      reasonLabel: (reason: string) => string;
    }
)) {
  if (!members.length) return null;
  const index = indexSessionCardsBySessionId(members);
  function memberName(id: string) {
    const matches = index.get(id);
    return matches?.length === 1 ? matches[0]?.label || id.slice(0, 8) : '—';
  }
  function relations(label: string, ids: readonly string[] | undefined) {
    if (!ids?.length) return null;
    return (
      <p>
        <span className="text-muted-foreground">{label}: </span>
        {ids.map((id, i) => (
          <span key={`${id}:${i}`}>
            {i > 0 && ' · '}
            <bdi>{memberName(id)}</bdi>
          </span>
        ))}
      </p>
    );
  }

  return (
    <section
      aria-label={title}
      className="min-w-0 rounded-lg border border-border text-sm text-foreground wrap-anywhere"
    >
      <h3 className="bg-muted px-3 py-2 font-medium">
        {title} ·{' '}
        {t('sessionsOverview.stackGroupCount', { count: members.length })}
      </h3>
      <ul className="divide-y divide-border">
        {members.map((card) => {
          const summary = dependencies?.(card);
          const name = card.label || card.sessionId.slice(0, 8);
          return (
            <li key={getSessionIdentity(card)} className="space-y-1 p-3">
              <div className="flex flex-wrap items-center gap-2">
                {onOpenSession ? (
                  <Button
                    type="button"
                    variant="link"
                    className="h-auto min-h-11 min-w-11 max-w-full px-1 text-start whitespace-normal"
                    aria-label={t('sessionsOverview.stackMember', { name })}
                    onClick={() => onOpenSession(card)}
                  >
                    <bdi>{name}</bdi>
                  </Button>
                ) : (
                  <bdi className="font-medium">{name}</bdi>
                )}
                {card.prs
                  ?.filter(
                    (pr) =>
                      isStackDeliveryPr(pr) &&
                      parseGitHubPrUrl(pr.url)?.number === pr.number,
                  )
                  .map((pr) =>
                    onOpenPr ? (
                      <Button
                        type="button"
                        variant="outline"
                        className="min-h-11 min-w-11 tabular-nums"
                        key={pr.url}
                        aria-label={`${t('supervisor.openPr')} #${pr.number}`}
                        onClick={() => onOpenPr(card, pr)}
                      >
                        #{pr.number}
                      </Button>
                    ) : (
                      <span key={pr.url}>#{pr.number}</span>
                    ),
                  )}
              </div>
              {summary && stateLabels && reasonLabel ? (
                <>
                  <p className="font-medium">
                    {upstreamLabel}: {stateLabels[summary.state]}
                  </p>
                  {summary.edges.map((edge, i) => (
                    <p key={`${edge.upstreamSessionId}:${i}`}>
                      <bdi>{memberName(edge.upstreamSessionId)}</bdi> ·{' '}
                      {stateLabels[edge.state]}: {reasonLabel(edge.reason)}
                    </p>
                  ))}
                </>
              ) : (
                relations(upstreamLabel, card.stack?.upstreamSessionIds)
              )}
              {relations(downstreamLabel, card.stack?.downstreamSessionIds)}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
