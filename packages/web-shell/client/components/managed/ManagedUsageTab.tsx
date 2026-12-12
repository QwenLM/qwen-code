/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useMemo } from 'react';
import { useI18n } from '../../i18n';
import { TokenUsagePanel } from '../artifacts/TokenUsagePanel';
import type { UsageStatsReader } from '../artifacts/tokenUsageTotals';
import type { ManagedDiagnosticsProvider } from './managed-agent-provider';
import { managedDiagnosticStatsToPanelSnapshot } from './managed-usage-stats';

/** Managed reads are POST side-queries; poll at the diagnostics cadence. */
const MANAGED_POLL_INTERVAL_MS = 5_000;

/**
 * The Managed "Usage & Time" tab: the same panel the Daemon renders, fed by
 * a narrow reader over the session statistics side-query. A foreign-session
 * envelope keeps its own sessionId so the panel's mismatch guard renders
 * unavailable; the reader never borrows another session's data.
 */
export function ManagedUsageTab({
  diagnostics,
  sessionId,
  clientId,
}: {
  diagnostics: ManagedDiagnosticsProvider;
  sessionId: string;
  clientId: string;
}) {
  const { t } = useI18n();
  const reader = useMemo<UsageStatsReader>(
    () => ({
      async getStats() {
        const stats = await diagnostics.getStatistics(sessionId, { clientId });
        if (stats.schemaVersion !== 1) {
          throw new Error('Managed statistics schema version mismatch');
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
      pollIntervalMs={MANAGED_POLL_INTERVAL_MS}
    />
  );
}
