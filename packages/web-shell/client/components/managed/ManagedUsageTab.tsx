/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useMemo } from 'react';
import { useI18n } from '../../i18n';
import { TokenUsagePanel } from '../artifacts/TokenUsagePanel';
import type { UsageStatsReader } from '../artifacts/tokenUsageTotals';
import { ManagedComponentTimingsSection } from './ManagedComponentTimingsSection';
import {
  MANAGED_DIAGNOSTICS_IDENTITY_MISMATCH,
  type ManagedDiagnosticActivityStats,
  type ManagedDiagnosticStats,
  type ManagedDiagnosticsProvider,
} from './managed-agent-provider';
import { managedDiagnosticStatsToPanelSnapshot } from './managed-usage-stats';
import { mergeManagedTimelineIntoPanelSnapshot } from './managed-usage-timeline';
import type { ManagedTurnTimelineSnapshot } from './managed-usage-timeline-types';

/** Managed reads are POST side-queries; poll at the diagnostics cadence. */
const MANAGED_POLL_INTERVAL_MS = 5_000;

/**
 * The Managed "Usage & Time" tab: the same panel the Daemon renders, fed by
 * parallel reads over the session model statistics, optional activity
 * statistics (with subtree rollup), and optional turn timeline side-queries.
 * Foreign-session envelopes and unsupported schema versions degrade
 * fail-closed, and missing or failing optional side-queries degrade only their
 * respective sections without blocking model usage display. When the deployment
 * advertises `componentTimings`, a collapsed dogfooding section is mounted in
 * the panel footer.
 */
export function ManagedUsageTab({
  diagnostics,
  sessionId,
  clientId,
  currentModel,
  active = true,
  componentTimingsEnabled = false,
}: {
  diagnostics: ManagedDiagnosticsProvider;
  sessionId: string;
  clientId: string;
  currentModel?: string;
  /** False while the keep-alive tab is hidden behind another tab; pauses polling. */
  active?: boolean;
  /** True only when the server advertises capabilities.componentTimings === true. */
  componentTimingsEnabled?: boolean;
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
        let timelinePromise: Promise<ManagedTurnTimelineSnapshot | null>;
        if (typeof diagnostics.getTurnTimeline === 'function') {
          try {
            timelinePromise = Promise.resolve(
              diagnostics.getTurnTimeline(sessionId, { clientId }),
            )
              .then((value) => value ?? null)
              .catch(() => null);
          } catch {
            timelinePromise = Promise.resolve(null);
          }
        } else {
          timelinePromise = Promise.resolve(null);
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
        const [activityStats, timeline] = await Promise.all([
          activityPromise,
          timelinePromise,
        ]);
        const panelSnapshot = managedDiagnosticStatsToPanelSnapshot(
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
        return mergeManagedTimelineIntoPanelSnapshot(panelSnapshot, timeline, {
          setupOrQueue: t('tokenUsage.timelineSetupQueue'),
          approvalWait: t('tokenUsage.timelineApprovalWait'),
          modelHook: t('tokenUsage.timelineModelHook'),
          modelCompression: t('tokenUsage.timelineModelCompression'),
          childAgent: t('tokenUsage.timelineChildAgent'),
          workflow: t('tokenUsage.timelineWorkflow'),
        });
      },
    }),
    [diagnostics, sessionId, clientId, t],
  );
  const componentTimingsFooter =
    componentTimingsEnabled === true &&
    typeof diagnostics.getComponentTimings === 'function' ? (
      <ManagedComponentTimingsSection
        enabled
        sessionId={sessionId}
        clientId={clientId}
        reader={diagnostics.getComponentTimings}
        active={active}
      />
    ) : undefined;
  return (
    <TokenUsagePanel
      sessionActions={reader}
      sessionId={sessionId}
      currentModel={currentModel}
      pollIntervalMs={MANAGED_POLL_INTERVAL_MS}
      active={active}
      footer={componentTimingsFooter}
    />
  );
}
