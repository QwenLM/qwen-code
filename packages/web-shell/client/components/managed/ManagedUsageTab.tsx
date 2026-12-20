/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useMemo } from 'react';
import { useI18n } from '../../i18n';
import { TokenUsagePanel } from '../artifacts/TokenUsagePanel';
import type { UsageStatsReader } from '../artifacts/tokenUsageTotals';
import {
  MANAGED_DIAGNOSTICS_IDENTITY_MISMATCH,
  type ManagedDiagnosticStats,
  type ManagedDiagnosticsProvider,
} from './managed-agent-provider';
import { managedDiagnosticStatsToPanelSnapshot } from './managed-usage-stats';

/** Managed reads are POST side-queries; poll at the diagnostics cadence. */
const MANAGED_POLL_INTERVAL_MS = 5_000;

/**
 * The Managed "Usage & Time" tab: the same panel the Daemon renders, fed by
 * a narrow reader over the session statistics side-query. Foreign-session
 * envelopes and unsupported schema versions — whether rejected by the provider
 * guard or returned directly — degrade to an unavailable snapshot so the reader
 * never borrows another session's data or surfaces a raw mismatch alert.
 */
export function ManagedUsageTab({
  diagnostics,
  sessionId,
  clientId,
  currentModel,
  active = true,
}: {
  diagnostics: ManagedDiagnosticsProvider;
  sessionId: string;
  clientId: string;
  currentModel?: string;
  /** False while the keep-alive tab is hidden behind another tab; pauses polling. */
  active?: boolean;
}) {
  const { t } = useI18n();
  const reader = useMemo<UsageStatsReader>(
    () => ({
      async getStats() {
        let stats: ManagedDiagnosticStats;
        try {
          stats = await diagnostics.getStatistics(sessionId, { clientId });
        } catch (error) {
          if (
            error instanceof Error &&
            error.message === MANAGED_DIAGNOSTICS_IDENTITY_MISMATCH
          ) {
            return { sessionId, promptCount: 0, models: {}, unavailable: true };
          }
          throw error;
        }
        if (stats.schemaVersion !== 1 || stats.sessionId !== sessionId) {
          return { sessionId, promptCount: 0, models: {}, unavailable: true };
        }
        return managedDiagnosticStatsToPanelSnapshot(stats, {
          aggregate: t('tokenUsage.allModels'),
          overflow: t('tokenUsage.otherModels'),
        });
      },
    }),
    [diagnostics, sessionId, clientId, t],
  );
  return (
    <TokenUsagePanel
      sessionActions={reader}
      sessionId={sessionId}
      currentModel={currentModel}
      pollIntervalMs={MANAGED_POLL_INTERVAL_MS}
      active={active}
    />
  );
}
