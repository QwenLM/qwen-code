/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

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
  forceOpen?: boolean;
  align?: 'start' | 'end';
}) {
  return children;
}
