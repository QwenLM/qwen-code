import type { ReactNode } from 'react';

export function TurnTooltipProvider({ children }: { children: ReactNode }) {
  return children;
}

export function useTurnTooltipEnabled(): boolean {
  return false;
}

export function TurnSummaryTooltip({
  children,
}: {
  children: ReactNode;
  executionDetailText: string;
  metricsDetailText: string;
}) {
  return children;
}
