/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useMemo, useState } from 'react';
import { ListTreeIcon } from 'lucide-react';
import {
  selectStackMemberDeliveryPr,
  stackDeliveryUrl,
  type SessionStackInfo,
} from '../sidebar/session-stack';
import styles from '../SessionOverviewPanel.module.css';
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover';
import { getStackMemberLabel, type SessionCard } from './overview-model';
import {
  stackMemberSummary,
  StackPrStatusLabel,
  useStackPrAttention,
} from '../StackPrStatus';
import { useExternalLinkOpener } from '../../hooks/useExternalLinkOpener';
import { describeCompactPrStatus, usePrConsoleOpener } from '../SessionPrBadge';
import { SessionPrStateIcon } from '../SessionPrStateIcon';
import { OverviewStackGroup } from './OverviewStackGroup';
import { OverviewRetarget } from './OverviewRetarget';

type Translate = (
  key: string,
  vars?: Record<string, string | number>,
) => string;

export function OverviewStackBadge({
  stack,
  groupMembers,
  currentSessionId,
  cardsById,
  onOpenCard,
  t,
}: {
  stack: SessionStackInfo;
  groupMembers?: readonly SessionCard[];
  currentSessionId: string;
  cardsById: ReadonlyMap<string, SessionCard>;
  onOpenCard: (card: SessionCard) => void;
  t: Translate;
}) {
  const [open, setOpen] = useState(false);
  const visibleCards = useMemo(
    () => groupMembers ?? stack.stackChain.map((id) => cardsById.get(id)),
    [groupMembers, stack.stackChain, cardsById],
  );
  useStackPrAttention(open && !groupMembers);
  const openConsole = usePrConsoleOpener();
  const openExternal = useExternalLinkOpener();
  const positionLabel = t('sessionsOverview.stackPosition', {
    position: stack.stackPosition,
    count: stack.stackSize,
  });
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          className={styles.stackBadgeTrigger}
          data-web-shell-overview-stack={`${stack.stackPosition}/${stack.stackSize}`}
          aria-label={positionLabel}
          onClick={(event) => event.stopPropagation()}
        >
          <span
            className={styles.stackBadge}
            aria-hidden="true"
            title={positionLabel}
          >
            <ListTreeIcon className="size-3 shrink-0" aria-hidden="true" />
            <span>
              {stack.stackPosition}/{stack.stackSize}
            </span>
          </span>
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        sideOffset={2}
        collisionPadding={8}
        className={
          groupMembers
            ? 'w-96 max-w-[var(--radix-popover-content-available-width)] max-h-[var(--radix-popover-content-available-height)] overflow-y-auto overscroll-contain p-1'
            : 'w-72 max-w-[var(--radix-popover-content-available-width)] max-h-[var(--radix-popover-content-available-height)] gap-1.5 overflow-y-auto overscroll-contain p-2'
        }
        role="dialog"
        aria-label={positionLabel}
        data-web-shell-overview-stack-details
        onClick={(event) => event.stopPropagation()}
      >
        {groupMembers ? (
          <OverviewStackGroup
            title={positionLabel}
            members={groupMembers}
            upstreamLabel={t('sessionsOverview.stackUpstream')}
            downstreamLabel={t('sessionsOverview.stackDownstream')}
            t={t}
            onOpenSession={(card) => {
              setOpen(false);
              onOpenCard(card);
            }}
            onOpenPr={({ workspaceCwd }, pr) => {
              const { number } = pr;
              const url = stackDeliveryUrl(pr);
              setOpen(false);
              if (
                workspaceCwd &&
                openConsole &&
                openConsole({ workspaceCwd, number, url }) !== false
              )
                return;
              if (!openExternal(undefined, url))
                window.open(url, '_blank', 'noopener,noreferrer');
            }}
          />
        ) : (
          <>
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
                const pr = selectStackMemberDeliveryPr(member?.prs);
                const name = member
                  ? getStackMemberLabel(member, sessionId, pr)
                  : '—';
                const prStatus = pr
                  ? describeCompactPrStatus(sessionId, pr, t)
                  : undefined;
                const memberSummary = stackMemberSummary(name, prStatus);
                const statusBadge = (
                  <StackPrStatusLabel
                    overview
                    status={prStatus}
                    className="ms-auto max-w-[55%] shrink-0 truncate"
                  />
                );
                return (
                  <div
                    key={sessionId}
                    className="flex min-w-0 items-center gap-1.5 text-xs"
                  >
                    <span className="w-4 shrink-0 text-end tabular-nums text-muted-foreground">
                      {member?.stack?.stackPosition ?? index + 1}
                    </span>
                    {member && !current ? (
                      <button
                        type="button"
                        className={`flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-sm border-0 bg-transparent px-1 py-1 text-start text-xs text-current hover:bg-muted ${styles.stackMemberButton}`}
                        data-web-shell-overview-stack-member={index + 1}
                        aria-label={t('sessionsOverview.stackMember', {
                          name: memberSummary,
                        })}
                        onClick={(event) => {
                          event.stopPropagation();
                          setOpen(false);
                          onOpenCard(member);
                        }}
                      >
                        {pr && (
                          <span className={styles.stackMemberPrIcon}>
                            <SessionPrStateIcon
                              state={pr.state}
                              isDraft={prStatus?.isDraft}
                            />
                          </span>
                        )}
                        <span
                          className="min-w-0 truncate"
                          aria-hidden="true"
                          title={memberSummary}
                        >
                          {name}
                        </span>
                        {statusBadge}
                      </button>
                    ) : (
                      <span
                        className={
                          current
                            ? 'flex min-w-0 flex-1 items-center gap-1.5 px-1 py-1 font-medium text-foreground'
                            : 'flex min-w-0 flex-1 items-center gap-1.5 px-1 py-1 text-muted-foreground'
                        }
                        data-web-shell-overview-stack-member={index + 1}
                        data-web-shell-overview-stack-current={
                          current ? '' : undefined
                        }
                        title={memberSummary}
                      >
                        {pr && (
                          <span className={styles.stackMemberPrIcon}>
                            <SessionPrStateIcon
                              state={pr.state}
                              isDraft={prStatus?.isDraft}
                            />
                          </span>
                        )}
                        <span className="min-w-0 truncate">
                          {name}
                          {current
                            ? ` (${t('sessionsOverview.stackCurrent')})`
                            : ''}
                        </span>
                        {statusBadge}
                      </span>
                    )}
                  </div>
                );
              })}
            </div>
          </>
        )}
        {open && (
          <OverviewRetarget
            members={stack.stackMembers}
            visibleCards={visibleCards}
            anchorId={currentSessionId}
          />
        )}
      </PopoverContent>
    </Popover>
  );
}
