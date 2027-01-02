/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { GitCompareArrowsIcon } from 'lucide-react';
import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import { useI18n } from '../../i18n';
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
  TooltipProvider,
} from '../ui/tooltip';
import {
  SidebarHoverSuppressionContext,
  dismissPrBadgeTooltips,
  dismissSessionDetailsHover,
  preemptSessionDetailsHover,
  subscribePrBadgeTooltipDismiss,
} from './sidebar-hover-suppression';
import { pendingRetarget } from './session-stack-lifecycle';

export function SessionRetargetShortcut({
  sessions,
  pinnedSessions,
  session,
  onOpen,
}: {
  sessions: readonly DaemonSessionSummary[];
  pinnedSessions: readonly DaemonSessionSummary[];
  session: DaemonSessionSummary;
  onOpen: () => void;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const hoverSuppressed = useContext(SidebarHoverSuppressionContext);
  const dismissSelf = useCallback(() => setOpen(false), []);
  const pending = useMemo(
    () =>
      pendingRetarget(
        pinnedSessions.length ? [...sessions, ...pinnedSessions] : sessions,
        session,
      ),
    [sessions, pinnedSessions, session],
  );
  useEffect(() => {
    if (!pending) {
      setOpen(false);
      return undefined;
    }
    return subscribePrBadgeTooltipDismiss(dismissSelf);
  }, [dismissSelf, pending]);
  if (!pending) return null;
  const { upstreamPr, targetPr, from, to } = pending;
  const heading = t('sidebar.stackSync.retarget');
  const transition = `#${upstreamPr.number} · #${targetPr.number} ${from} → ${to}`;
  const label = `${heading} \u2066${transition}\u2069`;
  return (
    <TooltipProvider>
      <Tooltip
        open={hoverSuppressed ? false : open}
        onOpenChange={(nextOpen) => {
          if (hoverSuppressed) {
            setOpen(false);
            return;
          }
          if (nextOpen) {
            dismissPrBadgeTooltips(dismissSelf);
            preemptSessionDetailsHover();
            dismissSessionDetailsHover();
          }
          setOpen(nextOpen);
        }}
      >
        <TooltipTrigger asChild>
          <button
            type="button"
            data-testid="session-retarget-shortcut"
            data-web-shell-retarget-shortcut=""
            aria-label={label}
            className="pointer-coarse:size-9 max-sm:size-9 inline-flex size-6 shrink-0 items-center justify-center rounded text-[var(--warning-color,#b45309)] hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            onKeyDown={(event) => {
              if (event.key === 'Enter') event.stopPropagation();
            }}
            onClick={(event) => {
              event.stopPropagation();
              onOpen();
            }}
          >
            <GitCompareArrowsIcon className="size-4" aria-hidden="true" />
          </button>
        </TooltipTrigger>
        <TooltipContent className="[overflow-wrap:anywhere]">
          {heading} <bdi dir="ltr">{transition}</bdi>
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}
