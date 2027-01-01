/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ReactNode } from 'react';
import { GaugeIcon, LayersIcon } from 'lucide-react';
import type { DaemonSessionActions } from '@qwen-code/web-shell/daemon-react-sdk';

export interface RenderSplitPaneUsageActionsOptions {
  sessionId: string;
  sessionActions?: DaemonSessionActions;
  showContextUsage: boolean;
  showTokenUsage: boolean;
  buttonClassName: string;
  contextUsageLabel: string;
  tokenUsageLabel: string;
  onOpenContextUsage: (
    sessionId: string,
    actions: DaemonSessionActions,
  ) => void;
  onOpenTokenUsage: (sessionId: string, actions: DaemonSessionActions) => void;
}

/**
 * Returns a Fragment (not a wrapper component) so `PaneHeaderActions` flattens
 * each button into its own overflow menu item when the pane narrows.
 */
export function renderSplitPaneUsageActions({
  sessionId,
  sessionActions,
  showContextUsage,
  showTokenUsage,
  buttonClassName,
  contextUsageLabel,
  tokenUsageLabel,
  onOpenContextUsage,
  onOpenTokenUsage,
}: RenderSplitPaneUsageActionsOptions): ReactNode {
  if (!showContextUsage && !showTokenUsage) return null;

  return (
    <>
      {showContextUsage && (
        <button
          type="button"
          className={buttonClassName}
          aria-label={contextUsageLabel}
          title={contextUsageLabel}
          disabled={!sessionActions}
          onClick={() =>
            sessionActions && onOpenContextUsage(sessionId, sessionActions)
          }
        >
          <LayersIcon size={16} aria-hidden="true" />
        </button>
      )}
      {showTokenUsage && (
        <button
          type="button"
          className={buttonClassName}
          aria-label={tokenUsageLabel}
          title={tokenUsageLabel}
          disabled={!sessionActions}
          onClick={() =>
            sessionActions && onOpenTokenUsage(sessionId, sessionActions)
          }
        >
          <GaugeIcon size={16} aria-hidden="true" />
        </button>
      )}
    </>
  );
}
