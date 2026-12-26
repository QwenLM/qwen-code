/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useMemo, useRef } from 'react';
import { useI18n } from '../../i18n';
import { TokenUsagePanel } from '../artifacts/TokenUsagePanel';
import type { UsageStatsReader } from '../artifacts/tokenUsageTotals';
import { ManagedComponentTimingsSection } from './ManagedComponentTimingsSection';
import {
  MANAGED_DIAGNOSTICS_IDENTITY_MISMATCH,
  type ManagedDiagnosticActivityStats,
  type ManagedDiagnosticStats,
  type ManagedDiagnosticsProvider,
  type ManagedSessionModelTelemetry,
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
  running = false,
  revision,
  componentTimingsEnabled = false,
}: {
  diagnostics: ManagedDiagnosticsProvider;
  sessionId: string;
  clientId: string;
  currentModel?: string;
  /** False while the keep-alive tab is hidden behind another tab; pauses polling. */
  active?: boolean;
  /** True while the session currently has an active turn running. */
  running?: boolean;
  /** Session revision token (phase, activeTurnId, compaction/model revisions). */
  revision?: string;
  /** True only when the server advertises capabilities.componentTimings === true. */
  componentTimingsEnabled?: boolean;
}) {
  const { t } = useI18n();
  const runningRef = useRef(running);
  runningRef.current = running;
  const revisionRef = useRef(revision);
  revisionRef.current = revision;
  const reader = useMemo<UsageStatsReader>(() => {
    let cachedTimeline: {
      signature: string;
      revision: string | null;
      snapshot: ManagedTurnTimelineSnapshot | null;
      hasActiveTurn: boolean;
    } | null = null;

    const fetchTimeline = (): Promise<ManagedTurnTimelineSnapshot | null> => {
      if (typeof diagnostics.getTurnTimeline !== 'function') {
        return Promise.resolve(null);
      }
      try {
        return Promise.resolve(
          diagnostics.getTurnTimeline(sessionId, { clientId }),
        )
          .then((value) => value ?? null)
          .catch(() => null);
      } catch {
        return Promise.resolve(null);
      }
    };

    const timelineSignature = (
      stats: ManagedDiagnosticStats,
      activityStats: ManagedDiagnosticActivityStats | null,
      sessionRevision: string | null,
    ): string =>
      JSON.stringify([
        sessionRevision,
        stats.readRevision ?? null,
        stats.sourceSequence ?? null,
        stats.availability,
        stats.statistics?.snapshotRevision ?? null,
        stats.statistics?.observedAt ?? null,
        stats.statistics?.totals?.requests?.total ?? null,
        stats.rollup?.availability ?? null,
        stats.rollup?.childSessionsIncluded ?? null,
        stats.rollup?.statistics?.totals?.requests?.total ?? null,
        activityStats?.readRevision ?? null,
        activityStats?.coveredThroughSequence ?? null,
        activityStats?.availability ?? null,
        activityStats?.statistics?.tools?.requested ?? null,
        activityStats?.rollup?.totalCalls ?? null,
      ]);

    const timelineHasActiveWork = (
      timeline: ManagedTurnTimelineSnapshot,
    ): boolean =>
      (Array.isArray(timeline.turns) &&
        timeline.turns.some((turn) => turn?.completedAt === null)) ||
      (Array.isArray(timeline.coverageReasons) &&
        timeline.coverageReasons.includes('approval_wait_in_progress'));

    return {
      async getStats() {
        const request = { clientId, includeChildren: true };
        const currentRevision = revisionRef.current ?? null;
        const statsPromise = diagnostics.getStatistics(sessionId, request);
        let telemetryPromise: Promise<ManagedSessionModelTelemetry | null>;
        if (typeof diagnostics.getModelTelemetry === 'function') {
          try {
            telemetryPromise = Promise.resolve(
              diagnostics.getModelTelemetry(sessionId, { clientId }),
            )
              .then((value) => value ?? null)
              .catch(() => null);
          } catch {
            telemetryPromise = Promise.resolve(null);
          }
        } else {
          telemetryPromise = Promise.resolve(null);
        }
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

        const shouldPrefetchTimeline =
          cachedTimeline === null ||
          cachedTimeline.snapshot === null ||
          cachedTimeline.hasActiveTurn ||
          runningRef.current ||
          cachedTimeline.revision !== currentRevision;
        const prefetchedTimelinePromise = shouldPrefetchTimeline
          ? fetchTimeline()
          : null;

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
        const [activityStats, modelTelemetry] = await Promise.all([
          activityPromise,
          telemetryPromise,
        ]);
        const latestRevision = revisionRef.current ?? null;
        const signature = timelineSignature(
          stats,
          activityStats,
          latestRevision,
        );

        let timeline: ManagedTurnTimelineSnapshot | null;
        if (prefetchedTimelinePromise !== null) {
          timeline = await prefetchedTimelinePromise;
          const validTimeline =
            timeline &&
            timeline.schemaVersion === 1 &&
            timeline.sessionId === sessionId
              ? timeline
              : null;
          cachedTimeline = {
            signature: timelineSignature(stats, activityStats, currentRevision),
            revision: currentRevision,
            snapshot: validTimeline,
            hasActiveTurn:
              validTimeline !== null && timelineHasActiveWork(validTimeline),
          };
        } else if (
          cachedTimeline !== null &&
          cachedTimeline.signature === signature
        ) {
          timeline = cachedTimeline.snapshot;
        } else {
          const fetchRevision = latestRevision;
          timeline = await fetchTimeline();
          const validTimeline =
            timeline &&
            timeline.schemaVersion === 1 &&
            timeline.sessionId === sessionId
              ? timeline
              : null;
          cachedTimeline = {
            signature: timelineSignature(stats, activityStats, fetchRevision),
            revision: fetchRevision,
            snapshot: validTimeline,
            hasActiveTurn:
              validTimeline !== null && timelineHasActiveWork(validTimeline),
          };
        }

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
            modelTelemetry,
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
    };
  }, [diagnostics, sessionId, clientId, t]);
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
