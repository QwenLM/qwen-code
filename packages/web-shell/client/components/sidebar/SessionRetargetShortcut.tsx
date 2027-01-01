/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useMemo } from 'react';
import { GitCompareArrowsIcon } from 'lucide-react';
import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import { useI18n } from '../../i18n';
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
  TooltipProvider,
} from '../ui/tooltip';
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
  const pending = useMemo(
    () =>
      pendingRetarget(
        pinnedSessions.length ? [...sessions, ...pinnedSessions] : sessions,
        session,
      ),
    [sessions, pinnedSessions, session],
  );
  if (!pending) return null;
  const { upstreamPr, targetPr, from, to } = pending;
  const heading = t('sidebar.stackSync.retarget');
  const transition = `#${upstreamPr.number} · #${targetPr.number} ${from} → ${to}`;
  const label = `${heading} \u2066${transition}\u2069`;
  return (
    <TooltipProvider>
      <Tooltip>
        <TooltipTrigger asChild>
          <button
            type="button"
            data-testid="session-retarget-shortcut"
            aria-label={label}
            className="inline-flex size-6 shrink-0 items-center justify-center rounded text-[var(--warning-color,#b45309)] hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:size-9 max-sm:size-9"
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
