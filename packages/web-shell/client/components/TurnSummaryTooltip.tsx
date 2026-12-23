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
  text,
  forceOpen = false,
}: {
  children: ReactNode;
  text: string;
  forceOpen?: boolean;
}) {
  const [hoverOpen, setHoverOpen] = useState(false);

  return (
    <Tooltip open={forceOpen || hoverOpen} onOpenChange={setHoverOpen}>
      <TooltipTrigger asChild>{children}</TooltipTrigger>
      <TooltipContent
        side="top"
        align="center"
        sideOffset={6}
        className={`max-w-[calc(100vw-2rem)] px-2.5 py-1.5 ${tooltipStyles.summaryTooltip}`}
        data-turn-summary-tooltip
      >
        <span className={tooltipStyles.summaryTooltipText}>{text}</span>
      </TooltipContent>
    </Tooltip>
  );
}
