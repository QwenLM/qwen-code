/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  SESSION_SUPERVISOR_CATEGORIES,
  type SessionSupervisorItem,
} from '@qwen-code/sdk/daemon';
import { useI18n } from '../../i18n';
import { normalizePrUrlKey } from '../../utils/autofixPrWatches';
import { Button } from '../ui/button';
import type { SessionCard } from './overview-model';
import { SupervisorIdentity } from './SupervisorIdentity';

const priority = [
  ...SESSION_SUPERVISOR_CATEGORIES,
  'stale',
  'uncovered',
] as const;
type Category = (typeof priority)[number];

interface Props {
  workspaceId: string;
  ids: readonly string[];
  cards: ReadonlyMap<string, SessionCard>;
  names: ReadonlyMap<string, string>;
  result: readonly SessionSupervisorItem[];
  snapshot: ReadonlyMap<string, string> | undefined;
  onOpen: (card: SessionCard) => void;
}

function relatedResults({ ids, cards, result, snapshot }: Props) {
  const items = new Map(result.map((item) => [item.sessionId, item]));
  const selected = new Set(ids);
  const rows = [...selected].map((id) => {
    const card = cards.get(id);
    const item = items.get(id);
    const category: Category = !snapshot?.has(id)
      ? 'stale'
      : (item?.category ?? 'uncovered');
    const links = new Set([`session:${id}`]);
    if (card?.parentSessionId && selected.has(card.parentSessionId))
      links.add(`session:${card.parentSessionId}`);
    for (const pr of card?.prs ?? []) {
      const key = normalizePrUrlKey(pr.url);
      if (key?.endsWith(`#${pr.number}`)) links.add(`pr:${key}`);
    }
    return { id, card, item, category, links };
  });

  const groups: (typeof rows)[] = [];
  const remaining = new Set(rows);
  for (const first of remaining) {
    remaining.delete(first);
    const group = [first];
    // Newly discovered members can bridge parent and PR links.
    for (const member of group) {
      for (const row of remaining) {
        if ([...row.links].some((key) => member.links.has(key))) {
          remaining.delete(row);
          group.push(row);
        }
      }
    }
    groups.push(
      group.sort(
        (a, b) => priority.indexOf(a.category) - priority.indexOf(b.category),
      ),
    );
  }
  return groups;
}

export function SupervisorResults(props: Props) {
  const { t } = useI18n();
  const groups = relatedResults(props);
  return priority.map((category) => {
    const matches = groups.filter((group) => group[0]!.category === category);
    if (!matches.length) return null;
    const count = matches
      .flat()
      .filter((row) => row.category === category).length;
    const heading = `${t(`supervisor.${category}`)} (${count})`;
    const content = matches.map((group) => (
      <div
        key={group[0]!.id}
        className={
          group.length > 1
            ? 'min-w-0 rounded-md border bg-muted/30 px-2'
            : 'min-w-0'
        }
      >
        {group.map(({ id, card, item, category: status }) => (
          <div key={id} className="border-b pb-1 last:border-0">
            <SupervisorIdentity
              workspaceId={props.workspaceId}
              sessionId={id}
              version={item?.version}
            >
              <Button
                type="button"
                variant="link"
                className="h-auto min-h-10 max-w-full whitespace-normal px-0 text-start"
                disabled={!card}
                onClick={() => card && props.onOpen(card)}
              >
                <span className="min-w-0">
                  <bdi>{props.names.get(id)}</bdi>
                  {status !== 'stale' && item?.excerpted && (
                    <span className="ms-2 text-xs font-normal text-muted-foreground">
                      {t('supervisor.excerpted')}
                    </span>
                  )}
                </span>
              </Button>
            </SupervisorIdentity>
            {group.length > 1 && (
              <span className="me-2 inline-block rounded bg-muted px-1.5 text-xs font-medium">
                {t(`supervisor.${status}`)}
              </span>
            )}
            {status !== 'stale' && item && (
              <bdi className="text-muted-foreground">
                {item.diagnostic
                  ? t(`supervisor.diagnostic.${item.diagnostic}`)
                  : item.reason}
              </bdi>
            )}
          </div>
        ))}
      </div>
    ));
    if (category === 'completed') {
      return (
        <details
          key={category}
          data-supervisor-group={category}
          className="min-w-0 [overflow-wrap:anywhere]"
        >
          <summary className="cursor-pointer py-2 font-semibold">
            {heading}
          </summary>
          <div className="mt-1 grid min-w-0 gap-1">{content}</div>
        </details>
      );
    }
    return (
      <section
        key={category}
        data-supervisor-group={category}
        className="grid min-w-0 gap-1 [overflow-wrap:anywhere]"
      >
        <h3 className="font-semibold">{heading}</h3>
        {content}
      </section>
    );
  });
}
