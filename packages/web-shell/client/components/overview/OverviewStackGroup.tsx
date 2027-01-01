/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonSessionPrInfo } from '@qwen-code/sdk/daemon';
import { Button } from '../ui/button';
import { parseGitHubPrUrl } from '../pr-panel/pr-link';
import { describeCompactPrStatus } from '../SessionPrBadge';
import { SessionPrStateIcon } from '../SessionPrStateIcon';
import {
  getSessionIdentity,
  indexSessionCardsBySessionId,
  type SessionCard,
} from './overview-model';
import { isDelivery, stackDeliveryUrl } from '../sidebar/session-stack';
import { supervisorNames } from './SupervisorIdentity';

type DependencyState = 'unknown' | 'blocked' | 'satisfied';

function groupDeliveries(members: readonly SessionCard[]) {
  const repositories = new Map<number, Set<string>>();
  const rows = members.map((card) =>
    (card.prs ?? []).flatMap((pr) => {
      if (!isDelivery(pr)) return [];
      const parsed = parseGitHubPrUrl(stackDeliveryUrl(pr));
      if (!parsed || parsed.number !== pr.number) return [];
      const repos = repositories.get(pr.number) ?? new Set<string>();
      repos.add(parsed.repoSlug.toLowerCase());
      repositories.set(pr.number, repos);
      return [{ pr, repo: parsed.repoSlug }];
    }),
  );
  return rows.map((bindings) =>
    bindings.map(({ pr, repo }) => ({
      pr,
      label: `${repositories.get(pr.number)!.size > 1 ? repo : ''}#${pr.number}`,
    })),
  );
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
  const deliveries = groupDeliveries(members);
  const index = indexSessionCardsBySessionId(members);
  const names = supervisorNames(
    new Map(members.map((card) => [getSessionIdentity(card), card])),
  );
  function displayName(card: SessionCard) {
    return names.get(getSessionIdentity(card))!;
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
        {members.map((card, row) => {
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
                {deliveries[row]!.map(({ pr, label }) => {
                  const prStatus = describeCompactPrStatus(
                    card.sessionId,
                    pr,
                    t,
                  );
                  const ariaName = prStatus.summary
                    ? `${label} · ${prStatus.summary}`
                    : label;
                  const statusBadge = prStatus.statusLabel ? (
                    <span
                      className={`text-xs font-normal ${prStatus.statusToneClass ?? ''}`}
                      data-web-shell-overview-stack-pr-status=""
                      data-pr-tone={prStatus.statusTone}
                    >
                      {prStatus.statusLabel}
                    </span>
                  ) : null;
                  return onOpenPr ? (
                    <Button
                      type="button"
                      variant="outline"
                      className="h-auto min-h-11 min-w-11 max-w-full whitespace-normal tabular-nums wrap-anywhere [&_svg]:size-3.5"
                      key={pr.url}
                      aria-label={t('sessionsOverview.openStackPr', {
                        name: ariaName,
                      })}
                      title={ariaName}
                      onClick={() => onOpenPr(card, pr)}
                    >
                      <SessionPrStateIcon
                        state={pr.state}
                        isDraft={prStatus.isDraft}
                      />
                      <bdi dir="ltr">{label}</bdi>
                      {statusBadge}
                    </Button>
                  ) : (
                    <span
                      key={pr.url}
                      className="inline-flex items-center gap-1.5 tabular-nums [&_svg]:size-3.5 [&_svg]:shrink-0"
                      title={ariaName}
                    >
                      <SessionPrStateIcon
                        state={pr.state}
                        isDraft={prStatus.isDraft}
                      />
                      <bdi dir="ltr">{label}</bdi>
                      {statusBadge}
                    </span>
                  );
                })}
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
