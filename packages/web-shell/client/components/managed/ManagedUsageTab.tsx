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
  type ManagedDiagnosticActivityStats,
  type ManagedDiagnosticStats,
  type ManagedDiagnosticsProvider,
} from './managed-agent-provider';
import { managedDiagnosticStatsToPanelSnapshot } from './managed-usage-stats';

/** Managed reads are POST side-queries; poll at the diagnostics cadence. */
const MANAGED_POLL_INTERVAL_MS = 5_000;

/**
 * The Managed "Usage & Time" tab: the same panel the Daemon renders, fed by
 * parallel reads over the session model statistics and optional activity
 * statistics side-queries (with subtree rollup requested). Foreign-session
 * envelopes and unsupported schema versions degrade fail-closed, and missing
 * or failing activity statistics degrade only tool timing without blocking
 * model usage display.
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
        const request = { clientId, includeChildren: true };
        const statsPromise = diagnostics.getStatistics(sessionId, request);
        let activityPromise: Promise<ManagedDiagnosticActivityStats | null>;
        if (typeof diagnostics.getActivityStatistics === 'function') {
          try {
            activityPromise = Promise.resolve(
              diagnostics.getActivityStatistics(sessionId, request),
            )
              .then((value) => value ?? null)
              .catch(() => null);
          } catch {
            activityPromise = Promise.resolve(null);
          }
        } else {
          activityPromise = Promise.resolve(null);
        }

        let stats: ManagedDiagnosticStats;
        try {
          stats = await statsPromise;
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
        const activityStats = await activityPromise;
        return managedDiagnosticStatsToPanelSnapshot(
          stats,
          {
            aggregate: t('tokenUsage.allModels'),
            overflow: t('tokenUsage.otherModels'),
            otherTools: t('tokenUsage.otherTools'),
          },
          {
            activityStats,
            includeChildren: true,
          },
        );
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
