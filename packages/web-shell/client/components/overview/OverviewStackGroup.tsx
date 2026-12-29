/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonSessionPrInfo } from '@qwen-code/sdk/daemon';
import { parseGitHubPrUrl } from '../pr-panel/pr-link';
import { Button } from '../ui/button';
import { supervisorNames } from './SupervisorIdentity';
import {
  getSessionIdentity,
  indexSessionCardsBySessionId,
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
  onOpenSession?: (card: SessionCard) => void;
  onOpenPr?: (card: SessionCard, pr: DaemonSessionPrInfo) => void;
  t: (key: string, vars?: Record<string, string | number>) => string;
}) {
  if (!members.length) return null;
  const index = indexSessionCardsBySessionId(members);
  const names = supervisorNames(
    new Map(members.map((card) => [getSessionIdentity(card), card])),
  );
  function memberName(id: string) {
    const matches = index.get(id);
    return matches?.length === 1
      ? names.get(getSessionIdentity(matches[0]!))
      : '—';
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
          const summary = dependencies(card);
          const identity = getSessionIdentity(card);
          const name = names.get(identity)!;
          const deliveries = card.prs?.filter(
            (pr) =>
              pr.source !== 'review' &&
              pr.role !== 'review' &&
              pr.role !== 'verify',
          );
          return (
            <li key={identity} className="space-y-1 p-3">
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
                {deliveries?.map((pr) => {
                  const repeated = deliveries.some(
                    (other) => other !== pr && other.number === pr.number,
                  );
                  const repo = repeated
                    ? parseGitHubPrUrl(pr.url)?.repoSlug
                    : '';
                  const label = `${repo ?? ''}#${pr.number}`;
                  return onOpenPr ? (
                    <Button
                      type="button"
                      variant="outline"
                      className="h-auto min-h-11 min-w-11 max-w-full whitespace-normal tabular-nums"
                      key={pr.url}
                      aria-label={t('sessionsOverview.openStackPr', {
                        name: label,
                      })}
                      onClick={() => onOpenPr(card, pr)}
                    >
                      <bdi dir="ltr">{label}</bdi>
                    </Button>
                  ) : (
                    <bdi key={pr.url} dir="ltr">
                      {label}
                    </bdi>
                  );
                })}
              </div>
              {summary ? (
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
