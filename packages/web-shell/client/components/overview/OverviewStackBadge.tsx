/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useState } from 'react';
import { ListTreeIcon } from 'lucide-react';
import type { SessionStackInfo } from '../sidebar/session-stack';
import styles from '../SessionOverviewPanel.module.css';
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover';
import type { SessionCard } from './overview-model';

type Translate = (
  key: string,
  vars?: Record<string, string | number>,
) => string;

function stackMemberLabel(
  card: SessionCard | undefined,
  sessionId: string,
): string {
  const prs = card?.prs;
  if (prs) {
    for (let i = prs.length - 1; i >= 0; i -= 1) {
      const pr = prs[i]!;
      if (pr.source === 'review') continue;
      return `#${pr.number}`;
    }
  }
  return card?.label || sessionId.slice(0, 8);
}

export function OverviewStackBadge({
  stack,
  currentSessionId,
  cardsById,
  onOpenCard,
  t,
}: {
  stack: SessionStackInfo;
  currentSessionId: string;
  cardsById: ReadonlyMap<string, SessionCard>;
  onOpenCard: (card: SessionCard) => void;
  t: Translate;
}) {
  const [open, setOpen] = useState(false);
  const positionLabel = t('sessionsOverview.stackPosition', {
    position: stack.stackPosition,
    count: stack.stackSize,
  });
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          className={styles.stackBadge}
          data-web-shell-overview-stack={`${stack.stackPosition}/${stack.stackSize}`}
          aria-label={positionLabel}
          title={positionLabel}
          onClick={(event) => event.stopPropagation()}
        >
          <ListTreeIcon className="size-3 shrink-0" aria-hidden="true" />
          <span>
            {stack.stackPosition}/{stack.stackSize}
          </span>
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        sideOffset={2}
        className="w-64 gap-1.5 p-2"
        role="dialog"
        aria-label={positionLabel}
        data-web-shell-overview-stack-details
        onClick={(event) => event.stopPropagation()}
      >
        <div className="flex items-center gap-1.5 px-1 text-xs font-medium">
          <ListTreeIcon
            className="size-3.5 shrink-0 text-muted-foreground"
            aria-hidden="true"
          />
          <span>{positionLabel}</span>
        </div>
        <div
          className="flex flex-col gap-0.5"
          data-web-shell-overview-stack-chain
        >
          {stack.stackChain.map((sessionId, index) => {
            const member = cardsById.get(sessionId);
            const current = sessionId === currentSessionId;
            const name = stackMemberLabel(member, sessionId);
            return (
              <div
                key={sessionId}
                className="flex min-w-0 items-center gap-1.5 text-xs"
              >
                <span className="w-4 shrink-0 text-end tabular-nums text-muted-foreground">
                  {index + 1}
                </span>
                {member && !current ? (
                  <button
                    type="button"
                    className="min-w-0 flex-1 cursor-pointer truncate rounded-sm border-0 bg-transparent px-1 py-1 text-start text-xs text-current hover:bg-muted"
                    data-web-shell-overview-stack-member={index + 1}
                    aria-label={t('sessionsOverview.stackMember', { name })}
                    title={name}
                    onClick={(event) => {
                      event.stopPropagation();
                      setOpen(false);
                      onOpenCard(member);
                    }}
                  >
                    {name}
                  </button>
                ) : (
                  <span
                    className={
                      current
                        ? 'min-w-0 flex-1 truncate px-1 py-1 font-medium text-foreground'
                        : 'min-w-0 flex-1 truncate px-1 py-1 text-muted-foreground'
                    }
                    data-web-shell-overview-stack-member={index + 1}
                    data-web-shell-overview-stack-current={
                      current ? '' : undefined
                    }
                    title={name}
                  >
                    {name}
                    {current ? ` (${t('sessionsOverview.stackCurrent')})` : ''}
                  </span>
                )}
              </div>
            );
          })}
        </div>
      </PopoverContent>
    </Popover>
  );
}
