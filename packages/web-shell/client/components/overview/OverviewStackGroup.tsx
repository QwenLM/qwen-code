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
import { disambiguateNames } from './SupervisorIdentity';

type DependencyState = 'unknown' | 'blocked' | 'satisfied';

function deliveryLabels(card: SessionCard) {
  const numbers = new Set<number>();
  const repeated = new Set<number>();
  const bindings = [];
  for (const pr of card.prs ?? []) {
    if (!isStackDeliveryPr(pr)) continue;
    const parsed = parseGitHubPrUrl(pr.url);
    if (!parsed || parsed.number !== pr.number) continue;
    if (numbers.has(pr.number)) repeated.add(pr.number);
    numbers.add(pr.number);
    const repo =
      parsed.host === 'github.com'
        ? `${parsed.owner}/${parsed.repo}`
        : parsed.repoSlug;
    bindings.push({ pr, repo });
  }
  return bindings.map(({ pr, repo }) => ({
    pr,
    label: `${repeated.has(pr.number) ? repo : ''}#${pr.number}`,
  }));
}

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
              upstreamPrRef?: Pick<DaemonSessionPrInfo, 'number' | 'url'>;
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
  const names = disambiguateNames(
    members
      .filter((card) => index.get(card.sessionId)?.length === 1)
      .map((card) => [
        card.sessionId,
        card.label || card.sessionId.slice(0, 8),
      ]),
  );
  function displayName(card: SessionCard) {
    return (
      names.get(card.sessionId) || card.label || card.sessionId.slice(0, 8)
    );
  }
  function memberName(
    id: string,
    downstream?: SessionCard,
    ref?: Pick<DaemonSessionPrInfo, 'number' | 'url'>,
  ) {
    const matches = id ? index.get(id) : undefined;
    const member = matches?.length === 1 ? matches[0] : undefined;
    const name = member ? displayName(member) : '—';
    if (!ref || !downstream) return name;
    const visible =
      member &&
      id !== downstream.sessionId &&
      downstream.workspaceCwd &&
      member.workspaceCwd === downstream.workspaceCwd;
    const parsed = typeof ref.url === 'string' && parseGitHubPrUrl(ref.url);
    if (
      !parsed ||
      parsed.number !== ref.number ||
      parsed.url.toLowerCase() !== ref.url.toLowerCase().replace(/\/+$/, '')
    ) {
      return visible ? name : '—';
    }
    return visible ? `${name} #${ref.number}` : `#${ref.number}`;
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
          const name = displayName(card);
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
                {deliveryLabels(card).map(({ pr, label }) =>
                  onOpenPr ? (
                    <Button
                      type="button"
                      variant="outline"
                      className="h-auto min-h-11 min-w-11 max-w-full whitespace-normal tabular-nums wrap-anywhere"
                      key={pr.url}
                      aria-label={`${t('changeOverview.openPr')} ${label}`}
                      onClick={() => onOpenPr(card, pr)}
                    >
                      <bdi>{label}</bdi>
                    </Button>
                  ) : (
                    <span key={pr.url} dir="auto">
                      {label}
                    </span>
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
                      <bdi>
                        {memberName(
                          edge.upstreamSessionId,
                          card,
                          edge.upstreamPrRef,
                        )}
                      </bdi>{' '}
                      · {stateLabels[edge.state]}: {reasonLabel(edge.reason)}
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
