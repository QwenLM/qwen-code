/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createContext, useContext, useState, type ReactNode } from 'react';
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from './ui/tooltip';
import tooltipStyles from './TurnSummaryTooltip.module.css';

const TurnTooltipEnabledContext = createContext(false);

export function TurnTooltipProvider({ children }: { children: ReactNode }) {
  return (
    <TooltipProvider
      delayDuration={200}
      skipDelayDuration={300}
      disableHoverableContent
    >
      <TurnTooltipEnabledContext.Provider value={true}>
        {children}
      </TurnTooltipEnabledContext.Provider>
    </TooltipProvider>
  );
}

export function useTurnTooltipEnabled(): boolean {
  return useContext(TurnTooltipEnabledContext);
}

export function TurnSummaryTooltip({
  children,
  executionDetailText,
  metricsDetailText,
  forceOpen = false,
  align = 'start',
}: {
  children: ReactNode;
  executionDetailText: string;
  metricsDetailText: string;
  forceOpen?: boolean;
  align?: 'start' | 'end';
}) {
  const [hoverOpen, setHoverOpen] = useState(false);

  return (
    <Tooltip open={forceOpen || hoverOpen} onOpenChange={setHoverOpen}>
      <TooltipTrigger asChild>{children}</TooltipTrigger>
      <TooltipContent
        side="top"
        align={align}
        sideOffset={6}
        className={`flex-col items-start gap-1 max-w-[min(420px,calc(100vw-2rem))] px-2.5 py-2 ${tooltipStyles.summaryTooltip}`}
        data-turn-summary-tooltip
      >
        {executionDetailText && (
          <span className={tooltipStyles.summaryTooltipPrimary}>
            {executionDetailText}
          </span>
        )}
        {metricsDetailText && (
          <span className={tooltipStyles.summaryTooltipSecondary}>
            {metricsDetailText}
          </span>
        )}
      </TooltipContent>
    </Tooltip>
  );
}
