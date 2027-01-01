/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import { ListTreeIcon } from 'lucide-react';
import {
  selectStackMemberDeliveryPr,
  stackDeliveryUrl,
  type SessionStackInfo,
} from '../sidebar/session-stack';
import styles from '../SessionOverviewPanel.module.css';
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover';
import { type SessionCard } from './overview-model';
import { useExternalLinkOpener } from '../../hooks/useExternalLinkOpener';
import { describeCompactPrStatus, usePrConsoleOpener } from '../SessionPrBadge';
import { SessionPrStateIcon } from '../SessionPrStateIcon';
import { OverviewStackGroup } from './OverviewStackGroup';
import { OverviewRetarget } from './OverviewRetarget';

type Translate = (
  key: string,
  vars?: Record<string, string | number>,
) => string;

interface OverviewStackPopoverState {
  openKeys: ReadonlySet<string>;
  setOpen: (key: string, open: boolean) => void;
}

const OverviewStackPopoverContext =
  createContext<OverviewStackPopoverState | null>(null);

export function OverviewStackPopoverProvider({
  children,
}: {
  children: ReactNode;
}) {
  const [openKeys, setOpenKeys] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const setOpen = useCallback((key: string, open: boolean) => {
    setOpenKeys((previous) => {
      if (previous.has(key) === open) return previous;
      const next = new Set(previous);
      if (open) next.add(key);
      else next.delete(key);
      return next;
    });
  }, []);
  const value = useMemo(() => ({ openKeys, setOpen }), [openKeys, setOpen]);
  return (
    <OverviewStackPopoverContext.Provider value={value}>
      {children}
    </OverviewStackPopoverContext.Provider>
  );
}

function useOverviewStackOpen(key: string): [boolean, (open: boolean) => void] {
  const shared = useContext(OverviewStackPopoverContext);
  const [localOpen, setLocalOpen] = useState(false);
  if (!shared) return [localOpen, setLocalOpen];
  return [shared.openKeys.has(key), (open) => shared.setOpen(key, open)];
}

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
  const popoverKey = JSON.stringify([
    stack.stackMembers
      .map((member) => `${member.workspaceCwd ?? ''}\u0000${member.sessionId}`)
      .sort(),
    currentSessionId,
    Boolean(groupMembers),
  ]);
  const [open, setOpen] = useOverviewStackOpen(popoverKey);
  const visibleCards = useMemo(
    () => groupMembers ?? stack.stackChain.map((id) => cardsById.get(id)),
    [groupMembers, stack.stackChain, cardsById],
  );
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
          title={positionLabel}
          onClick={(event) => event.stopPropagation()}
        >
          <span className={styles.stackBadge}>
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
                const pr = member
                  ? selectStackMemberDeliveryPr(member.prs)
                  : undefined;
                const name = pr
                  ? `#${pr.number}`
                  : member
                    ? member.label || sessionId.slice(0, 8)
                    : '—';
                const prStatus = pr
                  ? describeCompactPrStatus(sessionId, pr, t)
                  : undefined;
                const memberSummary = prStatus?.summary
                  ? `${name} · ${prStatus.summary}`
                  : name;
                const statusBadge = prStatus?.statusLabel ? (
                  <span
                    className={`ms-auto max-w-[55%] shrink-0 truncate font-normal ${prStatus.statusToneClass ?? ''}`}
                    data-web-shell-overview-stack-pr-status=""
                    data-pr-tone={prStatus.statusTone}
                  >
                    {prStatus.statusLabel}
                  </span>
                ) : null;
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
                        className={`flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-sm border-0 bg-transparent px-1 py-1 text-start text-xs text-current hover:bg-muted ${styles.stackMemberButton}`}
                        data-web-shell-overview-stack-member={index + 1}
                        aria-label={t('sessionsOverview.stackMember', {
                          name: memberSummary,
                        })}
                        title={memberSummary}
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
                        <span className="min-w-0 truncate">{name}</span>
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
