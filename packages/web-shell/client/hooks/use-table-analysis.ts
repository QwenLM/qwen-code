/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useRef } from 'react';
import { TableAnalysisPanel } from '../components/table-analysis/TableAnalysisPanel';

export function useTableAnalysis({
  enabled,
  dock,
  drawer,
  fullscreen,
}: {
  enabled: boolean;
  dock: HTMLElement | null;
  drawer: boolean;
  fullscreen: boolean;
}) {
  const dismiss = useRef<(() => void) | undefined>(undefined);
  return {
    chat:
      enabled && dock
        ? {
            destination: drawer ? ('drawer' as const) : dock,
            dismiss,
            Panel: TableAnalysisPanel,
          }
        : undefined,
    preview:
      enabled && !fullscreen
        ? {
            destination: 'preview' as const,
            dismiss,
            Panel: TableAnalysisPanel,
          }
        : undefined,
  };
}
