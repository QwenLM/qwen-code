import { createDaemonRestRequest } from '../../daemon/rest-request.js';
import { useDaemonAvailability } from '../../daemon/availability-context.js';
import {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
} from 'react';
import { StandaloneContext } from '../../config/standalone';
import {
  useStatusReport,
  useWorkspace,
  useWorkspaceActions,
  type DaemonMetricsSeriesBucket,
  type DaemonSlowRouteSummary,
  type DaemonStatusReport,
  type DaemonStatusReportLevel,
  type DaemonStatusReportSession,
} from '@qwen-code/web-shell/daemon-react-sdk';
import type { DaemonClient } from '@qwen-code/sdk/daemon';
import { getSessionCatalogStore } from '../../session-catalog/session-catalog-store.js';
import {
  ChannelRecoveryAction,
  type ChannelRecoveryFeedback,
} from './daemon-ops/ChannelRecoveryAction';
import opsStyles from './daemon-ops/DaemonOps.module.css';
import {
  cancelDiagnosticsSession,
  formatActionError,
  releaseDiagnosticsSession,
  restartWorkspaceChannels,
  type DaemonOpsClient,
} from './daemon-ops/daemon-ops-actions';
import {
  isChannelWorkerUnhealthy,
  resolveRecoverableChannelIssue,
  resolveRestartTargetChannels,
  type ChannelRecoveryTarget,
  type DiagnosticsSessionFilter,
} from './daemon-ops/daemon-ops-model';
import {
  DAEMON_METRICS_GROUPS,
  countDaemonMetricsGroupCharts,
  isDaemonMetricsChartVisible,
  type DaemonMetricsChartId,
  type DaemonMetricsGroupId,
} from './daemon-metrics-groups';
import {
  OAUTH_SECURITY_ISSUE_CODES,
  isOAuthSecurityIssueCode,
  resolveDaemonIssueNavigation,
  type DaemonIssueNavigationTarget,
} from './daemon-issue-navigation';
import {
  DaemonUpdateStatusRow,
  type DaemonUpdateStatusClient,
} from './DaemonUpdateStatusRow';
import {
  getAllowedDaemonOrigin,
  getDaemonToken,
  isDaemonMixedContent,
  isPageOriginDaemon,
  navigateToDaemon,
} from '../../config/daemon';
import {
  forgetRemoteConnection,
  formatOriginHost,
  readRemoteConnections,
  rememberRemoteConnection,
  startRemoteConnectionAdd,
} from '../../config/remote-connections';
import { useI18n } from '../../i18n';
import { useCopiedFlash } from '../../hooks/useCopiedFlash';
import {
  warnClipboardWriteFailure,
  writeClipboardText,
} from '../../utils/clipboard';
import { ErrorBoundary } from '../ErrorBoundary';
import { DaemonConnectionHelp } from '../DaemonConnectionHelp';
import { OAuthSessionCard } from '../OAuthSessionCard';
import { RemoteAccessSettingsCard } from '../RemoteAccessSettingsCard';
import { RemoteComputeNodesCard } from '../managed/compute-nodes/RemoteComputeNodesCard';
import { usePersonalWorkerCatalog } from '../managed/compute-nodes/PersonalWorkerCatalogProvider';
import { ManagedLocalOpsCard } from '../managed/ManagedLocalOpsCard';
import { DaemonAuditPanel } from './DaemonAuditPanel';
import {
  combineDaemonStatusWithManagedOps,
  deriveManagedLocalOpsIssues,
  useManagedLocalOps,
  type ManagedLocalOpsSyncUpdate,
} from '../managed/managed-local-ops-diagnostics';
import { hasManagedAppMarker } from '../../utils/managed-app-marker';
import { isPlaceholderVersion } from '../client-version-mismatch';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import { Label } from '../ui/label';
import { MachineText } from '../ui/machine-text';
import {
  SvgLineChart,
  formatTimeSpan,
  useOutsideTapDismiss,
  type ChartInteractionMode,
  type ChartSeries,
} from './SvgLineChart';
import {
  USAGE_DASHBOARD_HEATMAP_DAYS,
  UsageDashboardTab,
} from './UsageDashboardTab';
import {
  formatOverloadDiagnosticsText,
  getDaemonOverloadCopy,
  resolveOverloadReasonCopy,
  type DaemonOverloadCopy,
} from './daemon-overload-copy';
import { formatDiskRuntimeValue, getDaemonDiskCopy } from './daemon-disk-copy';
import { DiskSpaceDiagnosticsCard } from './DiskSpaceDiagnosticsCard';
import {
  DaemonCleanupSection,
  type DaemonCleanupClient,
} from './DaemonCleanupSection';
import {
  DaemonLogsViewerCard,
  type DaemonLogsClient,
} from './DaemonLogsViewerCard';
import {
  DaemonModelPerformanceSection,
  type DaemonModelPerformanceClient,
} from './DaemonModelPerformanceSection';
import { formatDaemonDiagnosticsSummary } from './daemon-status-export';
import {
  DAEMON_HEALTH_POLL_INTERVAL_MS,
  type DaemonHealthSyncUpdate,
} from '../../daemon/workspace/hooks/useDaemonHealthSummary.js';
import {
  channelWorkerState,
  isFullReportFresher,
  formatBytes,
  formatCount,
  formatDurationMs,
  formatPercent,
  formatUptime,
} from './daemon-status-format';
import {
  AcpPreAttachSummary,
  ChannelQuarantineDetails,
  ChannelWorkersCard,
  MemoryPressureCard,
  NativeScannerRow,
  StaticConfigCollapsibleSection,
  StreamOccupancyBreakdown,
  WorkspacesCard,
} from './DaemonStatusOverviewSections';
import {
  DaemonStatusDiagnosticsDetail,
  LogsAndStartupCard,
} from './DaemonStatusDiagnosticsDetail';
import {
  DaemonStatusWorkspaceDiagnosticsSwitch,
  resolveDiagnosticsWorkspaceId,
} from './DaemonStatusAcpDiagnostics';
import { DaemonPerfSummaryCard } from './DaemonPerfSummaryCard';
import type { DaemonWorkspaceRuntimeStopClient } from './daemon-ops/WorkspaceRuntimeStopAction';
import { Card, Row, levelClass } from './daemon-status-ui';
import styles from './DaemonStatusDialog.module.css';
import { TriangleAlertIcon, XIcon } from 'lucide-react';

// The cheap in-memory summary is polled continuously; the expensive detail
// (per-session, workspace diagnostics, auth — the daemon may spawn the ACP
// child and aggregate several diagnostic surfaces to build it) is fetched only
// on open and on an explicit refresh, so parking the dialog open never rehits
// that path. Both surface as one dashboard: the summary/full split is a daemon
// cost boundary, not something the operator should have to think about.
// The cadence comes from the App health poller because the suspension
// handshake guarantees exactly one of the two pollers is live at a time;
// letting them drift would regress that contract without a test failing.

// Issue codes every report re-derives, including `detail=summary` (the daemon's
// `pushRuntimeIssues` plus its daemon-level checks). A fresher summary therefore
// replaces these rollup rows outright rather than being merged into them:
// matching by message duplicates counter-bearing issues ("2 permission
// request(s)…" beside "1 …"), and matching by code+section collapses the
// per-workspace rows, whose only distinction lives in the message. Codes absent
// here are full-only (`pushFullIssues`) or unknown to this client, and are kept.
const SUMMARY_REDERIVED_ISSUE_CODES: ReadonlySet<string> = new Set([
  // The bootstrap status handler answers both details during the cold window
  // and always emits one of these, so a later poll must replace or clear them
  // instead of keeping the cached copy beside its own (R10-1).
  'daemon_runtime_starting',
  'daemon_runtime_failed',
  'session_capacity_high',
  'total_session_capacity_high',
  'connection_capacity_high',
  'pending_permissions',
  'acp_channel_down',
  'acp_channel_quarantined',
  'rate_limit_hits',
  ...OAUTH_SECURITY_ISSUE_CODES,
  'channel_worker_exited',
  'channel_worker_partial_connect',
  'channel_restore_failed',
  'daemon_log_degraded',
  'daemon_memory_pressure',
  'daemon_host_memory_high',
  'daemon_host_memory_critical',
  'daemon_disk_low',
  'daemon_disk_critical',
  'daemon_fd_high',
  'daemon_fd_critical',
  'daemon_inotify_high',
  'daemon_inotify_critical',
  'daemon_process_tree_memory_high',
  'daemon_process_tree_memory_critical',
  'daemon_acp_rpc_timeouts_high',
  'native_scanner_unavailable',
]);

// The dashboard splits into tabs once it carries live charts: monitoring
// (charts you watch), configuration (static cards you glance at), and
// diagnostics (sessions/workspace you open when something is wrong) are
// different intents — and 6 cards + 7 charts + diagnostics overflow one 70vh
// scroll. Status badge / refresh / issues stay global above the tabs.
export type DaemonTab = 'overview' | 'usage' | 'metrics' | 'diagnostics';
const DAEMON_TABS: ReadonlyArray<{ id: DaemonTab; labelKey: string }> = [
  { id: 'overview', labelKey: 'daemon.tab.overview' },
  { id: 'usage', labelKey: 'daemon.tab.usage' },
  { id: 'metrics', labelKey: 'daemon.tab.metrics' },
  { id: 'diagnostics', labelKey: 'daemon.tab.diagnostics' },
];
const CONNECTION_STATUS_KEYS = {
  idle: 'daemon.connection.status.idle',
  connecting: 'daemon.connection.status.connecting',
  connected: 'daemon.connection.status.connected',
  error: 'daemon.connection.status.error',
} as const;

// Bottleneck-analysis dashboard: the daemon samples load, throughput, latency,
// resource pressure, and token burn into one time-bucketed series, so these
// charts share an x-axis. Lining up "N tasks running at once" (concurrency)
// against event-loop lag, queue wait, memory, and API latency shows *where* a
// busy daemon is actually stalling.
interface MetricsChartSelection {
  index: number;
  sourceId: DaemonMetricsChartId;
  mode: ChartInteractionMode;
  timestamp?: number;
}

interface MetricsChartSpec {
  id: DaemonMetricsChartId;
  titleKey: string;
  helpKey: string;
  format: (v: number) => string;
  lines: ChartSeries[];
}

function MetricsCharts({
  series,
  requestedGroup,
}: {
  series: DaemonMetricsSeriesBucket[];
  requestedGroup?: { group: DaemonMetricsGroupId; key: number };
}) {
  const { t } = useI18n();
  const [group, setGroup] = useState<DaemonMetricsGroupId>(
    requestedGroup?.group ?? 'all',
  );
  const lastRequestedGroupKeyRef = useRef(requestedGroup?.key);
  useEffect(() => {
    if (!requestedGroup) return;
    if (lastRequestedGroupKeyRef.current === requestedGroup.key) return;
    lastRequestedGroupKeyRef.current = requestedGroup.key;
    setGroup(requestedGroup.group);
  }, [requestedGroup]);
  const [selection, setSelection] = useState<MetricsChartSelection | null>(
    null,
  );
  const syncBarRef = useRef<HTMLDivElement>(null);
  const barHadFocusRef = useRef(false);
  const focusTimerRef = useRef<number | null>(null);
  const resolvedIndex = (() => {
    if (!selection || series.length === 0) return null;
    if (selection.mode === 'pin' && selection.timestamp !== undefined) {
      if (
        selection.index < series.length &&
        series[selection.index]?.t === selection.timestamp
      ) {
        return selection.index;
      }
      const matched = series.findIndex((b) => b.t === selection.timestamp);
      return matched >= 0 ? matched : null;
    }
    return Math.min(selection.index, series.length - 1);
  })();
  const isPinned = selection?.mode === 'pin' && resolvedIndex !== null;

  useEffect(() => {
    return () => {
      if (focusTimerRef.current !== null) {
        window.clearTimeout(focusTimerRef.current);
        focusTimerRef.current = null;
      }
    };
  }, []);

  const clearSelection = useCallback(() => {
    const activeEl = document.activeElement;
    // Track focus via `barHadFocusRef` as well as `document.activeElement` so
    // rolling-poll eviction — which unmounts Clear during render before the
    // cleanup effect runs — still hands keyboard focus to the surviving bar.
    const restoreToBar =
      barHadFocusRef.current ||
      Boolean(
        activeEl instanceof Node && syncBarRef.current?.contains(activeEl),
      );
    barHadFocusRef.current = false;
    setSelection(null);
    if (restoreToBar) {
      // The Clear button unmounts with the pin, and Chromium resets focus to
      // <body> only after the activating task finishes, so hand focus to the
      // surviving bar on the next task whenever focus lived inside the bar
      // (Clear click, Escape, or eviction) without stealing focus on an
      // outside tap.
      if (focusTimerRef.current !== null) {
        window.clearTimeout(focusTimerRef.current);
      }
      focusTimerRef.current = window.setTimeout(() => {
        focusTimerRef.current = null;
        syncBarRef.current?.focus();
      }, 0);
    }
  }, []);

  useEffect(() => {
    if (selection && resolvedIndex === null) {
      clearSelection();
    }
  }, [selection, resolvedIndex, clearSelection]);

  // Dismiss a touch-pinned crosshair on an outside tap/click or Escape, while
  // letting the user scroll vertically through all 12 charts without losing the
  // locked timestamp.
  useOutsideTapDismiss(
    isPinned,
    (target) =>
      target instanceof Element &&
      // Keep the comparison bar, group chips, and chart help triggers/popovers
      // inside the interactive surface so tapping Clear, a group filter, or a
      // chart's ⓘ info popover does not drop the pinned crosshair before its
      // click runs.
      Boolean(
        target.closest(
          '[data-chart-interactive],[data-metrics-sync-bar],[data-metrics-group-bar],[data-info-hint-trigger],[data-info-hint-popover]',
        ),
      ),
    clearSelection,
  );

  // Memoize per-chart series arrays and bucket timestamps on `[series, t]` so
  // bucket-crossing hover sweeps keep stable identities and hit SvgLineChart's
  // path and timeRange memos across all 12 charts instead of rebuilding ~26
  // SVG paths on every crossing.
  const { times, firstTime, lastTime, windowSpan, charts } = useMemo(() => {
    if (series.length === 0) {
      return {
        times: [] as number[],
        firstTime: undefined as number | undefined,
        lastTime: undefined as number | undefined,
        windowSpan: '',
        charts: [] as MetricsChartSpec[],
      };
    }
    const col = (pick: (b: DaemonMetricsSeriesBucket) => number): number[] =>
      series.map(pick);
    // Bucket timestamps drive the hover tooltip, x-axis ticks, and sync bar.
    const nextTimes = series.map((b) => b.t);
    const nextFirst = nextTimes[0];
    const nextLast = nextTimes[nextTimes.length - 1];
    const nextSpan =
      nextTimes.length > 1 && nextFirst !== undefined && nextLast !== undefined
        ? formatTimeSpan(nextLast - nextFirst)
        : '';
    return {
      times: nextTimes,
      firstTime: nextFirst,
      lastTime: nextLast,
      windowSpan: nextSpan,
      charts: [
        {
          id: 'concurrency',
          titleKey: 'daemon.charts.concurrency',
          helpKey: 'daemon.charts.concurrency.help',
          format: formatCount,
          lines: [
            {
              label: t('daemon.charts.activePrompts'),
              values: col((b) => b.activePrompts),
              color: 'var(--primary)',
            },
            {
              label: t('daemon.charts.queuedPrompts'),
              values: col((b) => b.queuedPrompts),
              color: 'var(--warning-color)',
            },
            {
              label: t('daemon.charts.activeSessions'),
              values: col((b) => b.activeSessions),
              color: 'var(--muted-foreground)',
            },
          ],
        },
        {
          id: 'requests',
          titleKey: 'daemon.charts.requests',
          helpKey: 'daemon.charts.requests.help',
          format: formatCount,
          lines: [
            {
              label: t('daemon.charts.reqTotal'),
              values: col((b) => b.requests),
              color: 'var(--success-color)',
            },
            {
              label: t('daemon.charts.reqErrors'),
              values: col((b) => b.errors),
              color: 'var(--error-color)',
            },
            {
              label: t('daemon.charts.reqRejected'),
              values: col((b) => b.rateLimitRejected),
              color: 'var(--warning-color)',
            },
          ],
        },
        {
          id: 'apiLatency',
          titleKey: 'daemon.charts.apiLatency',
          helpKey: 'daemon.charts.apiLatency.help',
          format: formatDurationMs,
          lines: [
            {
              label: 'p50',
              values: col((b) => b.latencyP50Ms),
              color: 'var(--agent-blue-400)',
            },
            {
              label: 'p95',
              values: col((b) => b.latencyP95Ms),
              color: 'var(--warning-color)',
            },
          ],
        },
        {
          id: 'llmLatency',
          titleKey: 'daemon.charts.llmLatency',
          helpKey: 'daemon.charts.llmLatency.help',
          format: formatDurationMs,
          lines: [
            {
              label: 'p50',
              values: col((b) => b.llmApiP50Ms),
              color: 'var(--agent-blue-400)',
            },
            {
              label: 'p95',
              values: col((b) => b.llmApiP95Ms),
              color: 'var(--primary)',
            },
          ],
        },
        // Model API health: provider-side errors vs. the automatic retries that
        // absorb them. `?? 0` guards a report from a daemon predating these
        // fields (older daemon, newer web shell) so the chart reads clean zero
        // rather than gapping.
        {
          id: 'apiHealth',
          titleKey: 'daemon.charts.apiHealth',
          helpKey: 'daemon.charts.apiHealth.help',
          format: formatCount,
          lines: [
            {
              label: t('daemon.charts.apiErrors'),
              values: col((b) => b.llmApiErrors ?? 0),
              color: 'var(--error-color)',
            },
            {
              label: t('daemon.charts.apiRetries'),
              values: col((b) => b.llmApiRetries ?? 0),
              color: 'var(--warning-color)',
            },
          ],
        },
        {
          id: 'promptLatency',
          titleKey: 'daemon.charts.promptLatency',
          helpKey: 'daemon.charts.promptLatency.help',
          format: formatDurationMs,
          lines: [
            {
              label: t('daemon.charts.queueWait'),
              values: col((b) => b.promptQueueWaitP95Ms),
              color: 'var(--warning-color)',
            },
            {
              label: t('daemon.charts.promptDuration'),
              values: col((b) => b.promptDurationP95Ms),
              color: 'var(--primary)',
            },
          ],
        },
        {
          id: 'eventLoop',
          titleKey: 'daemon.charts.eventLoop',
          helpKey: 'daemon.charts.eventLoop.help',
          format: formatDurationMs,
          lines: [
            {
              label: t('daemon.charts.eventLoopLag'),
              values: col((b) => b.eventLoopLagP99Ms),
              color: 'var(--error-color)',
            },
          ],
        },
        {
          id: 'cpu',
          titleKey: 'daemon.charts.cpu',
          helpKey: 'daemon.charts.cpu.help',
          format: formatPercent,
          lines: [
            {
              label: t('daemon.charts.cpuDaemon'),
              values: col((b) => b.cpuPercent),
              color: 'var(--muted-foreground)',
            },
            {
              label: t('daemon.charts.cpuChild'),
              values: col((b) => b.childCpuPercent),
              color: 'var(--primary)',
            },
          ],
        },
        {
          id: 'memory',
          titleKey: 'daemon.charts.memory',
          helpKey: 'daemon.charts.memory.help',
          format: formatBytes,
          lines: [
            {
              label: t('daemon.charts.rssDaemon'),
              values: col((b) => b.rssBytes),
              color: 'var(--muted-foreground)',
            },
            {
              label: t('daemon.charts.heap'),
              values: col((b) => b.heapUsedBytes),
              color: 'var(--agent-blue-400)',
            },
            {
              label: t('daemon.charts.rssChild'),
              values: col((b) => b.childRssBytes),
              color: 'var(--primary)',
            },
          ],
        },
        {
          id: 'pipe',
          titleKey: 'daemon.charts.pipe',
          helpKey: 'daemon.charts.pipe.help',
          format: formatBytes,
          lines: [
            {
              label: t('daemon.charts.pipeIn'),
              values: col((b) => b.pipeInBytes),
              color: 'var(--agent-blue-400)',
            },
            {
              label: t('daemon.charts.pipeOut'),
              values: col((b) => b.pipeOutBytes),
              color: 'var(--success-color)',
            },
          ],
        },
        {
          id: 'connections',
          titleKey: 'daemon.charts.connections',
          helpKey: 'daemon.charts.connections.help',
          format: formatCount,
          lines: [
            {
              label: 'SSE',
              values: col((b) => b.sseConnections),
              color: 'var(--primary)',
            },
            {
              label: 'WS',
              values: col((b) => b.wsConnections),
              color: 'var(--agent-blue-400)',
            },
            {
              label: 'ACP',
              values: col((b) => b.acpConnections),
              color: 'var(--muted-foreground)',
            },
          ],
        },
        {
          id: 'tokens',
          titleKey: 'daemon.charts.tokens',
          helpKey: 'daemon.charts.tokens.help',
          format: formatCount,
          lines: [
            {
              label: t('daemon.charts.tokensIn'),
              values: col((b) => b.tokensIn),
              color: 'var(--agent-blue-400)',
            },
            {
              label: t('daemon.charts.tokensOut'),
              values: col((b) => b.tokensOut),
              color: 'var(--success-color)',
            },
          ],
        },
      ] as MetricsChartSpec[],
    };
  }, [series, t]);

  const visibleCharts = useMemo(
    () => charts.filter((c) => isDaemonMetricsChartVisible(group, c.id)),
    [charts, group],
  );
  const visibleChartIds = useMemo(
    () => new Set(visibleCharts.map((c) => c.id)),
    [visibleCharts],
  );

  useEffect(() => {
    if (!selection) return;
    if (visibleChartIds.has(selection.sourceId)) return;
    clearSelection();
  }, [selection, visibleChartIds, clearSelection]);

  if (series.length === 0) {
    return (
      <Card title={t('daemon.charts.title')}>
        <div className={styles.empty}>{t('daemon.charts.empty')}</div>
      </Card>
    );
  }
  const activeTimestamp =
    resolvedIndex !== null ? series[resolvedIndex]?.t : undefined;

  const handleChartActiveChange = (
    chartId: DaemonMetricsChartId,
    index: number | null,
    mode: ChartInteractionMode = 'hover',
  ) => {
    if (index === null) {
      if (mode === 'pin') {
        clearSelection();
        return;
      }
      setSelection((prev) => {
        if (!prev) return null;
        if (prev.mode === 'pin' || prev.sourceId !== chartId) {
          return prev;
        }
        return null;
      });
      return;
    }
    const nextTimestamp = series[index]?.t;
    setSelection((prev) => {
      // Keep the previous object when nothing observable changed so a hover
      // sweep does not re-render (and re-path) all 12 charts, while comparing
      // bucket timestamps so a rolling poll shifting the pinned bucket never
      // swallows a tap on the new bucket now occupying `prev.index`.
      if (
        prev &&
        prev.index === index &&
        prev.mode === mode &&
        prev.sourceId === chartId &&
        prev.timestamp === nextTimestamp
      ) {
        return prev;
      }
      return { index, sourceId: chartId, mode, timestamp: nextTimestamp };
    });
  };

  // Leaving the whole grid ends a hover comparison; a touch pin survives so the
  // user can keep scrolling the locked timestamp across charts.
  const handleGridPointerLeave = (e: PointerEvent<HTMLDivElement>): void => {
    // Moving between charts keeps the pointer inside the grid: the browser
    // reports the next chart as `relatedTarget`, so only a real exit clears.
    const next = e.relatedTarget;
    if (next instanceof Node && e.currentTarget.contains(next)) return;
    setSelection((prev) => (prev && prev.mode !== 'pin' ? null : prev));
  };

  return (
    <div
      className={styles.metricsChartsWrap}
      onPointerLeave={handleGridPointerLeave}
    >
      <div
        ref={syncBarRef}
        tabIndex={-1}
        className={`${styles.metricsSyncBar} ${
          resolvedIndex !== null ? styles.metricsSyncBarActive : ''
        }`}
        role="region"
        aria-label={t('daemon.charts.syncBarLabel')}
        data-metrics-sync-bar=""
        data-chart-sticky-header=""
        data-sync-mode={
          isPinned ? 'pinned' : resolvedIndex !== null ? 'comparing' : 'live'
        }
        onFocusCapture={() => {
          barHadFocusRef.current = true;
        }}
        onBlurCapture={(e) => {
          if (
            !(
              e.relatedTarget instanceof Node &&
              e.currentTarget.contains(e.relatedTarget)
            )
          ) {
            barHadFocusRef.current = false;
          }
        }}
      >
        {resolvedIndex !== null && activeTimestamp !== undefined ? (
          <>
            <span className={styles.metricsSyncBadge}>
              {isPinned
                ? t('daemon.charts.syncPinned')
                : t('daemon.charts.syncComparing')}
            </span>
            <span className={styles.metricsSyncTime}>
              {new Date(activeTimestamp).toLocaleTimeString()}
            </span>
            {isPinned && (
              <button
                type="button"
                className={styles.metricsSyncClear}
                data-metrics-sync-clear=""
                onClick={clearSelection}
              >
                {t('daemon.charts.syncClear')}
              </button>
            )}
          </>
        ) : (
          <>
            <span className={styles.metricsSyncLiveBadge}>
              {t('daemon.charts.syncLive')}
            </span>
            {firstTime !== undefined && lastTime !== undefined && (
              <span className={styles.metricsSyncRange}>
                {times.length > 1
                  ? `${new Date(firstTime).toLocaleTimeString()} – ${new Date(
                      lastTime,
                    ).toLocaleTimeString()}${windowSpan ? ` (${windowSpan})` : ''}`
                  : new Date(firstTime).toLocaleTimeString()}
              </span>
            )}
            <span className={styles.metricsSyncHint}>
              {t('daemon.charts.syncHint')}
            </span>
          </>
        )}
      </div>
      <div
        className={styles.metricsGroupBar}
        role="group"
        aria-label={t('daemon.charts.groupLabel')}
        data-metrics-group-bar=""
      >
        {DAEMON_METRICS_GROUPS.map((g) => {
          const active = group === g.id;
          return (
            <button
              key={g.id}
              type="button"
              className={`${styles.metricsGroupChip} ${
                active ? styles.metricsGroupChipActive : ''
              }`}
              aria-pressed={active}
              data-metrics-group={g.id}
              onClick={() => setGroup(g.id)}
            >
              <span>{t(g.labelKey)}</span>
              <span className={styles.metricsGroupCount}>
                {countDaemonMetricsGroupCharts(g.id)}
              </span>
            </button>
          );
        })}
      </div>
      <div className={`${styles.grid} ${styles.chartsGrid}`}>
        {visibleCharts.map((c) => (
          <Card key={c.id} title={t(c.titleKey)} help={t(c.helpKey)}>
            <SvgLineChart
              series={c.lines}
              timestamps={times}
              format={c.format}
              ariaLabel={t(c.titleKey)}
              peakLabel={t('daemon.charts.peak')}
              syncedIndex={resolvedIndex}
              syncedPinned={isPinned}
              showTooltip={selection?.sourceId === c.id}
              onActiveIndexChange={(idx, mode) =>
                handleChartActiveChange(c.id, idx, mode)
              }
            />
          </Card>
        ))}
      </div>
    </div>
  );
}

function SlowRoutesTable({
  routes,
  copy,
}: {
  routes: readonly DaemonSlowRouteSummary[];
  copy: DaemonOverloadCopy;
}) {
  return (
    <div className={styles.slowRoutesWrap}>
      <table className={styles.slowRoutesTable}>
        <thead>
          <tr>
            <th className={styles.slowRoutesRouteHeader}>
              {copy.slowRoutesColRoute}
            </th>
            <th className={styles.slowRoutesNum}>{copy.slowRoutesColCount}</th>
            <th className={styles.slowRoutesNum}>{copy.slowRoutesColSlow}</th>
            <th className={styles.slowRoutesNum}>{copy.slowRoutesColMax}</th>
            <th className={styles.slowRoutesNum}>{copy.slowRoutesColAvg}</th>
          </tr>
        </thead>
        <tbody>
          {routes.map((row) => (
            <tr key={row.route}>
              <td className={styles.slowRoutesRoute} title={row.route}>
                <MachineText>
                  <code>{row.route}</code>
                </MachineText>
              </td>
              <td className={styles.slowRoutesNum}>{row.count}</td>
              <td className={styles.slowRoutesNum}>{row.slowCount}</td>
              <td className={styles.slowRoutesNum}>{row.maxMs} ms</td>
              <td className={styles.slowRoutesNum}>{row.avgMs} ms</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function OverloadDiagnosticsCard({
  report,
  overloadHint,
  overloadHintSource,
  activeTab,
  onSelectTab,
  copy,
}: {
  report: DaemonStatusReport;
  overloadHint?: string;
  overloadHintSource?: 'poll' | 'refusal';
  activeTab: DaemonTab;
  onSelectTab: (tab: DaemonTab) => void;
  copy: DaemonOverloadCopy;
}) {
  const [copied, flashCopied] = useCopiedFlash();

  const la = report.runtime.loadAdmission;
  const liveOverloaded = la?.overloaded === true;
  const thresholds = la?.thresholds;
  const isRefusalCooldown =
    !liveOverloaded && la !== undefined && overloadHintSource !== 'poll';
  const reasonCopy = resolveOverloadReasonCopy(
    copy,
    liveOverloaded ? la.reason : null,
    {
      liveOverloaded: la ? liveOverloaded : undefined,
      hintSource: overloadHintSource,
    },
  );
  const badgeText = liveOverloaded
    ? copy.stateOverloaded
    : isRefusalCooldown
      ? copy.stateRecovering
      : copy.statePaused;
  const hintLabel =
    overloadHintSource === 'poll' ? copy.pollHintLabel : copy.reactiveHintLabel;
  const slowRoutes = report.runtime.metrics?.slowRoutes;
  const sustainSeconds = thresholds
    ? Math.round(
        (thresholds.sustainSamples * thresholds.sampleIntervalMs) / 1000,
      )
    : 0;
  const sampledLabel =
    la && la.sampledAtMs > 0
      ? new Date(la.sampledAtMs).toLocaleTimeString()
      : '—';
  const activeSessions = report.runtime.sessions.active;
  const activePrompts = report.runtime.activity?.activePrompts ?? 0;
  const queuedPrompts = report.runtime.activity?.queuedPrompts ?? 0;

  const handleCopy = () => {
    const text = formatOverloadDiagnosticsText({ report, overloadHint });
    void writeClipboardText(text).then(flashCopied, warnClipboardWriteFailure);
  };

  return (
    <section
      className={`${styles.card} ${styles.overloadCard}`}
      data-web-shell-overload-diagnostics
    >
      <div className={styles.overloadHeader}>
        <div className={styles.overloadHeading}>
          <TriangleAlertIcon
            size={15}
            strokeWidth={1.75}
            className={styles.overloadIcon}
            aria-hidden="true"
          />
          <h3 className={styles.overloadTitle}>{copy.cardTitle}</h3>
          <span className={`${styles.badge} ${styles.levelWarning}`}>
            {badgeText}
          </span>
        </div>
        <div className={styles.overloadActions}>
          {activeTab !== 'metrics' && (
            <button
              type="button"
              className={styles.refreshButton}
              onClick={() => onSelectTab('metrics')}
            >
              {copy.viewMetricsButton}
            </button>
          )}
          <button
            type="button"
            className={styles.refreshButton}
            onClick={handleCopy}
          >
            {copied ? copy.copiedButton : copy.copyButton}
          </button>
        </div>
      </div>

      <div className={styles.overloadReasonTitle}>{reasonCopy.title}</div>
      <p className={styles.overloadDescription}>{reasonCopy.explanation}</p>
      <p className={styles.overloadImpact}>{copy.impactNote}</p>

      {la && (
        <div className={styles.overloadMetricsGrid}>
          <div
            className={styles.overloadMetric}
            data-overload-metric="load-ratio"
          >
            <span className={styles.rowLabel}>{copy.loadRatioLabel}</span>
            <strong className={styles.overloadMetricValue}>
              {la.loadRatio.toFixed(2)}
            </strong>
            <span className={styles.overloadThreshold}>
              {thresholds ? (
                <>
                  {copy.triggerRecover(
                    `≥ ${thresholds.loadRatioEnter.toFixed(1)} (p99 ≥ ${thresholds.loadCorroborationEnterMs} ms)`,
                    `< ${thresholds.loadRatioExit.toFixed(1)} ${copy.orWord} p99 < ${thresholds.loadCorroborationExitMs} ms`,
                  )}{' '}
                  ·{' '}
                  {copy.sustainSuffix(
                    thresholds.sustainSamples,
                    sustainSeconds,
                  )}
                </>
              ) : (
                copy.thresholdsUnavailable
              )}
            </span>
          </div>
          <div
            className={styles.overloadMetric}
            data-overload-metric="event-loop-lag"
          >
            <span className={styles.rowLabel}>{copy.eventLoopLagLabel}</span>
            <strong className={styles.overloadMetricValue}>
              {Math.round(la.eventLoopLagP99Ms)} ms
            </strong>
            <span className={styles.overloadThreshold}>
              {thresholds ? (
                <>
                  {copy.triggerRecover(
                    `≥ ${thresholds.eventLoopLagEnterMs} ms`,
                    `< ${thresholds.eventLoopLagExitMs} ms`,
                  )}{' '}
                  ·{' '}
                  {copy.sustainSuffix(
                    thresholds.sustainSamples,
                    sustainSeconds,
                  )}
                </>
              ) : (
                copy.thresholdsUnavailable
              )}
            </span>
          </div>
          <div className={styles.overloadMetric}>
            <span className={styles.rowLabel}>{copy.activityLabel}</span>
            <strong className={styles.overloadMetricValue}>
              {activeSessions} / {activePrompts} / {queuedPrompts}
            </strong>
            <span className={styles.overloadThreshold}>
              {copy.sampledAtLabel}: {sampledLabel}
            </span>
          </div>
        </div>
      )}

      {overloadHint && !liveOverloaded && (
        <div className={styles.overloadHintRow}>
          <span className={styles.rowLabel}>{hintLabel}:</span>{' '}
          <span>{overloadHint}</span>
        </div>
      )}

      <div className={styles.overloadSlowSection}>
        <div className={styles.overloadSubTitle}>{copy.slowRoutesTitle}</div>
        {slowRoutes === undefined ? (
          <div className={styles.overloadEmpty}>
            {copy.slowRoutesUnavailable}
          </div>
        ) : slowRoutes.length > 0 ? (
          <SlowRoutesTable routes={slowRoutes} copy={copy} />
        ) : (
          <div className={styles.overloadEmpty}>{copy.slowRoutesEmpty}</div>
        )}
      </div>

      <p className={styles.overloadTip}>{reasonCopy.tip}</p>
    </section>
  );
}

function DaemonStatusDialogInner({
  onChangeTarget,
  onAddConnection = onChangeTarget,
  connectionsOnly = false,
  initialTab = 'overview',
  tabRequestKey = 0,
  overloadHint,
  overloadHintSource,
  onSummarySync,
  onManagedLocalOpsSync,
  onPollingActiveChange,
  onOpenDaemonSettings,
  onOpenSession,
  onOpenWorktrees,
  currentSessionId,
  usageWorkspaceCwd,
  managedLocalOpsEnabled = hasManagedAppMarker(),
}: {
  onChangeTarget: (daemonOrigin: string, token?: string) => boolean | void;
  onAddConnection?: (daemonOrigin: string, token?: string) => boolean | void;
  connectionsOnly?: boolean;
  initialTab?: DaemonTab;
  tabRequestKey?: number;
  overloadHint?: string;
  overloadHintSource?: 'poll' | 'refusal';
  onSummarySync?: (update: DaemonHealthSyncUpdate) => void;
  onManagedLocalOpsSync?: (update: ManagedLocalOpsSyncUpdate) => void;
  onPollingActiveChange?: (active: boolean) => void;
  onOpenDaemonSettings?: () => void;
  onOpenSession?: (sessionId: string, workspaceCwd?: string) => void;
  onOpenWorktrees?: () => void;
  currentSessionId?: string;
  usageWorkspaceCwd?: string;
  managedLocalOpsEnabled?: boolean;
}) {
  const { t, language, isRtl } = useI18n();
  const workspace = useWorkspace();
  // Switching targets navigates the page, which only the standalone shell
  // owns; embedders keep a read-only view of the connection.
  const standalone = useContext(StandaloneContext);
  const [connectionAddress, setConnectionAddress] = useState(
    connectionsOnly ? '' : workspace.baseUrl,
  );
  const [connectionToken, setConnectionToken] = useState('');
  const [connectionError, setConnectionError] = useState('');
  const [connectBusy, setConnectBusy] = useState(false);
  const [connectionExpanded, setConnectionExpanded] = useState(connectionsOnly);
  const [savedConnections, setSavedConnections] = useState(
    readRemoteConnections,
  );
  // The same-target probe outlives this component unless it is retired: the
  // parent mounts the dialog only while the panel is open, so a response
  // landing after the operator closed it — or after they edited the address —
  // would switch targets and reload the page out from under a session they had
  // already returned to. Same contract as the boot gate's retireProbe.
  const probeControllerRef = useRef<AbortController | null>(null);
  const probeTimerRef = useRef<number | null>(null);
  const retireConnectionProbe = useCallback(() => {
    probeControllerRef.current?.abort();
    probeControllerRef.current = null;
    // Clear the 10 s abort timer too: an abort alone leaves it armed, and a
    // fetch stub or transport that ignores the signal would keep it alive for
    // the full window after the operator has gone.
    if (probeTimerRef.current !== null) {
      window.clearTimeout(probeTimerRef.current);
      probeTimerRef.current = null;
    }
    setConnectBusy(false);
  }, []);
  useEffect(() => {
    return retireConnectionProbe;
  }, [retireConnectionProbe]);
  const [activeTab, setActiveTab] = useState<DaemonTab>(initialTab);
  const lastTabRequestKeyRef = useRef(tabRequestKey);
  useEffect(() => {
    if (lastTabRequestKeyRef.current !== tabRequestKey) {
      lastTabRequestKeyRef.current = tabRequestKey;
      setActiveTab(initialTab);
    }
  }, [initialTab, tabRequestKey]);
  const dialogRef = useRef<HTMLDivElement>(null);
  const navigationKeyRef = useRef(0);
  const [sessionFilterRequest, setSessionFilterRequest] = useState<{
    filter: DiagnosticsSessionFilter;
    key: number;
  }>();
  const [metricsGroupRequest, setMetricsGroupRequest] = useState<{
    group: DaemonMetricsGroupId;
    key: number;
  }>();
  const [pendingSectionScroll, setPendingSectionScroll] = useState<{
    tab: DaemonTab;
    section: string;
  } | null>(null);
  const overloadCopy = getDaemonOverloadCopy(language);
  // WAI-ARIA tabs keyboard support: roving tabindex (only the active tab is in
  // the tab order) + Arrow/Home/End moving focus and selection across the
  // tablist, so keyboard-only users can switch tabs without tabbing through all
  // the panel content in between.
  const tabListRef = useRef<HTMLDivElement>(null);
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const handleTabKeyDown = (
    e: KeyboardEvent<HTMLButtonElement>,
    index: number,
  ): void => {
    let next: number;
    if (
      e.key === (isRtl ? 'ArrowLeft' : 'ArrowRight') ||
      e.key === 'ArrowDown'
    ) {
      next = (index + 1) % DAEMON_TABS.length;
    } else if (
      e.key === (isRtl ? 'ArrowRight' : 'ArrowLeft') ||
      e.key === 'ArrowUp'
    ) {
      next = (index - 1 + DAEMON_TABS.length) % DAEMON_TABS.length;
    } else if (e.key === 'Home') {
      next = 0;
    } else if (e.key === 'End') {
      next = DAEMON_TABS.length - 1;
    } else {
      return;
    }
    e.preventDefault();
    setActiveTab(DAEMON_TABS[next].id);
    tabRefs.current[next]?.focus();
  };
  const [diagnosticsWorkspaceId, setDiagnosticsWorkspaceId] = useState<
    string | undefined
  >(undefined);
  // Two independent fetches: the summary drives the always-live top cards and
  // rides the auto-refresh interval; the full report backs the detail sections
  // and is only pulled on open (autoLoad) and on manual refresh.
  const summary = useStatusReport({
    autoLoad: !connectionsOnly,
    detail: 'summary',
    incrementalMetrics: true,
  });
  const requestDiagnosticsWorkspaceId = resolveDiagnosticsWorkspaceId(
    diagnosticsWorkspaceId,
    summary.report?.workspaces,
  );
  const full = useStatusReport({
    autoLoad: !connectionsOnly,
    detail: 'full',
    ...(requestDiagnosticsWorkspaceId !== undefined
      ? { workspaceId: requestDiagnosticsWorkspaceId }
      : {}),
  });
  const workspaceActions = useWorkspaceActions();
  // `reload` is a stable callback; depend on it (not the hook object, which is
  // a fresh spread each render) so the poll interval is installed once rather
  // than torn down and reinstalled on every data update.
  const summaryReload = summary.reload;
  const fullReload = full.reload;

  const [autoRefreshPaused, setAutoRefreshPaused] = useState(false);
  const [diagnosticsCopied, flashDiagnosticsCopied] = useCopiedFlash();

  const [managedOpsRefreshKey, setManagedOpsRefreshKey] = useState(0);
  const [managedOpsPollKey, setManagedOpsPollKey] = useState(0);
  const managedOpsClient = (workspace as { client?: DaemonClient }).client;
  const managedOpsRequester = useMemo(
    () =>
      createDaemonRestRequest(
        workspace.baseUrl,
        workspace.token || getDaemonToken(),
        managedOpsClient,
      ),
    [workspace.baseUrl, workspace.token, managedOpsClient],
  );
  const managedOpsActive = !connectionsOnly && Boolean(managedLocalOpsEnabled);
  const personalWorkerCatalog = usePersonalWorkerCatalog();
  const managedOps = useManagedLocalOps({
    enabled: managedOpsActive,
    requester: managedOpsRequester,
    refreshKey: managedOpsRefreshKey,
    pollKey: managedOpsPollKey,
    onSync: onManagedLocalOpsSync,
  });

  // Skip a tick when auto-refresh is paused, when the tab is backgrounded
  // (matching the sidebar poll), or when the previous poll is still
  // outstanding: useDaemonResource discards stale completions but does not
  // abort, and the client timeout is 30s, so a degraded daemon could otherwise
  // accumulate overlapping calls.
  const summaryPollInFlightRef = useRef(false);
  useEffect(() => {
    if (connectionsOnly || autoRefreshPaused) return undefined;
    const timer = window.setInterval(() => {
      if (document.hidden || summaryPollInFlightRef.current) return;
      summaryPollInFlightRef.current = true;
      if (managedOpsActive) setManagedOpsPollKey((count) => count + 1);
      void summaryReload().finally(() => {
        summaryPollInFlightRef.current = false;
      });
    }, DAEMON_HEALTH_POLL_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [connectionsOnly, autoRefreshPaused, summaryReload, managedOpsActive]);

  const toggleAutoRefresh = useCallback(() => {
    if (autoRefreshPaused) {
      setAutoRefreshPaused(false);
      if (!document.hidden && !summaryPollInFlightRef.current) {
        summaryPollInFlightRef.current = true;
        if (managedOpsActive) setManagedOpsPollKey((count) => count + 1);
        void summaryReload().finally(() => {
          summaryPollInFlightRef.current = false;
        });
      }
    } else {
      setAutoRefreshPaused(true);
    }
  }, [autoRefreshPaused, summaryReload, managedOpsActive]);

  const onSummarySyncRef = useRef(onSummarySync);
  onSummarySyncRef.current = onSummarySync;
  useEffect(() => {
    if (connectionsOnly) return;
    if (summary.report === undefined && summary.error === undefined) return;
    onSummarySyncRef.current?.({
      report: summary.report,
      error: summary.error,
    });
  }, [connectionsOnly, summary.report, summary.error]);

  // Report whether this dialog's own 5 s summary poller is actively running.
  // Cleanup runs both on pause and when ErrorBoundary unmounts the inner tree,
  // so App resumes its lightweight background poll instead of leaving zero
  // pollers active while the status pane stays open.
  const onPollingActiveChangeRef = useRef(onPollingActiveChange);
  onPollingActiveChangeRef.current = onPollingActiveChange;
  useEffect(() => {
    if (connectionsOnly) return;
    const active = !autoRefreshPaused;
    onPollingActiveChangeRef.current?.(active);
    if (!active) return;
    return () => {
      onPollingActiveChangeRef.current?.(false);
    };
  }, [connectionsOnly, autoRefreshPaused]);

  const refreshAll = useCallback(() => {
    void summaryReload();
    void fullReload();
    setManagedOpsRefreshKey((count) => count + 1);
  }, [summaryReload, fullReload]);

  const opsClient = (workspace as { client?: DaemonOpsClient }).client;
  const updateStatusClient = connectionsOnly
    ? undefined
    : (workspace as { client?: DaemonUpdateStatusClient }).client;
  const cleanupClient = (workspace as { client?: DaemonCleanupClient }).client;
  const logsClient = (workspace as { client?: DaemonLogsClient }).client;
  const modelPerfClient = (
    workspace as { client?: DaemonModelPerformanceClient }
  ).client;
  const runtimeStopClient = (
    workspace as { client?: DaemonWorkspaceRuntimeStopClient }
  ).client;
  const mountedRef = useRef(true);
  useEffect(() => {
    // Reset on mount: StrictMode replays mount→unmount→mount and the ref
    // survives the replay, so without this the flag sticks at false and every
    // channel restart result is dropped.
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const [channelRecoveryState, setChannelRecoveryState] = useState<
    Record<string, ChannelRecoveryFeedback>
  >({});
  const channelBusyRef = useRef<Map<string, symbol>>(new Map());
  const [oauthAckBusyCode, setOAuthAckBusyCode] = useState<string | null>(null);
  const [oauthAckErrorCode, setOAuthAckErrorCode] = useState<string | null>(
    null,
  );
  const oauthAckRequestIdRef = useRef(0);
  const prevBaseUrlRef = useRef(workspace.baseUrl);
  useEffect(() => {
    if (prevBaseUrlRef.current === workspace.baseUrl) return;
    prevBaseUrlRef.current = workspace.baseUrl;
    channelBusyRef.current.clear();
    oauthAckRequestIdRef.current += 1;
    setOAuthAckBusyCode(null);
    setOAuthAckErrorCode(null);
    setDiagnosticsWorkspaceId(undefined);
    setChannelRecoveryState((prev) =>
      Object.keys(prev).length === 0 ? prev : {},
    );
  }, [workspace.baseUrl]);

  const handleAcknowledgeOAuthIssue = useCallback(
    async (code: string) => {
      if (oauthAckBusyCode !== null) return;
      const requestId = ++oauthAckRequestIdRef.current;
      const targetBaseUrl = workspace.baseUrl;
      setOAuthAckBusyCode(code);
      setOAuthAckErrorCode((prev) => (prev === code ? null : prev));
      try {
        const response = await createDaemonRestRequest(
          targetBaseUrl,
          workspace.token,
          (workspace as { client?: DaemonClient }).client,
        )('/auth/oauth/alerts/ack', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ code }),
        });
        if (
          !mountedRef.current ||
          requestId !== oauthAckRequestIdRef.current ||
          prevBaseUrlRef.current !== targetBaseUrl
        ) {
          return;
        }
        if (!response.ok) {
          throw new Error(`HTTP ${response.status}`);
        }
        refreshAll();
      } catch {
        if (
          !mountedRef.current ||
          requestId !== oauthAckRequestIdRef.current ||
          prevBaseUrlRef.current !== targetBaseUrl
        ) {
          return;
        }
        setOAuthAckErrorCode(code);
      } finally {
        if (
          mountedRef.current &&
          requestId === oauthAckRequestIdRef.current &&
          prevBaseUrlRef.current === targetBaseUrl
        ) {
          setOAuthAckBusyCode((prev) => (prev === code ? null : prev));
        }
      }
    },
    [oauthAckBusyCode, workspace, refreshAll],
  );

  const handleCancelSession = useMemo(() => {
    if (!opsClient || typeof opsClient.cancel !== 'function') return undefined;
    return async (session: DaemonStatusReportSession) => {
      await cancelDiagnosticsSession(opsClient, session);
      refreshAll();
    };
  }, [opsClient, refreshAll]);

  const handleReleaseSession = useMemo(() => {
    if (!opsClient || typeof opsClient.closeSession !== 'function') {
      return undefined;
    }
    return async (session: DaemonStatusReportSession) => {
      await releaseDiagnosticsSession(opsClient, session, {
        invalidateWorkspace: (cwd) => {
          getSessionCatalogStore(opsClient as DaemonClient).invalidateWorkspace(
            cwd,
          );
        },
      });
      refreshAll();
    };
  }, [opsClient, refreshAll]);

  const handleRestartChannelTarget = useMemo(() => {
    if (!opsClient || typeof opsClient.workspaceByCwd !== 'function') {
      return undefined;
    }
    return (target: ChannelRecoveryTarget) => {
      if (channelBusyRef.current.has(target.key)) return;
      const requestToken = Symbol(target.key);
      channelBusyRef.current.set(target.key, requestToken);
      const isCurrentRequest = () =>
        mountedRef.current &&
        channelBusyRef.current.get(target.key) === requestToken;
      setChannelRecoveryState((prev) => ({
        ...prev,
        [target.key]: { status: 'busy' },
      }));
      void restartWorkspaceChannels(opsClient, target)
        .then((outcome) => {
          if (!isCurrentRequest()) return;
          if (outcome.noneConfigured) {
            setChannelRecoveryState((prev) => ({
              ...prev,
              [target.key]: {
                status: 'empty',
                message: t('daemonOps.channel.noneConfigured'),
              },
            }));
            return;
          }
          if (outcome.failed.length === 0) {
            setChannelRecoveryState((prev) => ({
              ...prev,
              [target.key]: {
                status: 'ok',
                message: t('daemonOps.channel.restarted', {
                  channels: outcome.succeeded.join(', '),
                }),
              },
            }));
            refreshAll();
            return;
          }
          if (outcome.succeeded.length > 0) {
            setChannelRecoveryState((prev) => ({
              ...prev,
              [target.key]: {
                status: 'partial',
                message: t('daemonOps.channel.partialFailure', {
                  ok: outcome.succeeded.length,
                  failed: outcome.failed
                    .map((item) => `${item.channel} (${item.error})`)
                    .join(', '),
                }),
              },
            }));
            refreshAll();
            return;
          }
          setChannelRecoveryState((prev) => ({
            ...prev,
            [target.key]: {
              status: 'error',
              message: t('daemonOps.channel.failed', {
                error: outcome.failed
                  .map((item) => `${item.channel}: ${item.error}`)
                  .join('; '),
              }),
            },
          }));
        })
        .catch((err: unknown) => {
          if (!isCurrentRequest()) return;
          setChannelRecoveryState((prev) => ({
            ...prev,
            [target.key]: {
              status: 'error',
              message: t('daemonOps.channel.failed', {
                error: formatActionError(err),
              }),
            },
          }));
        })
        .finally(() => {
          if (channelBusyRef.current.get(target.key) === requestToken) {
            channelBusyRef.current.delete(target.key);
          }
        });
    };
  }, [opsClient, refreshAll, t]);

  // Prefer the continuously-refreshed summary for the top cards; fall back to
  // the full report so the dashboard still renders if only that has landed.
  const report = summary.report ?? full.report;
  const fullReport = full.report;
  const diagnosticsWorkspaces = report?.workspaces;
  const activeDiagnosticsWorkspaceId = resolveDiagnosticsWorkspaceId(
    diagnosticsWorkspaceId,
    diagnosticsWorkspaces,
  );
  useEffect(() => {
    if (!diagnosticsWorkspaceId || !diagnosticsWorkspaces) return;
    if (activeDiagnosticsWorkspaceId === undefined) {
      setDiagnosticsWorkspaceId(undefined);
    }
  }, [
    diagnosticsWorkspaceId,
    diagnosticsWorkspaces,
    activeDiagnosticsWorkspaceId,
  ]);
  const fullTargetMatchesSelection =
    activeDiagnosticsWorkspaceId === undefined
      ? fullReport?.full?.workspaceTarget === undefined
      : fullReport?.full?.workspaceTarget?.id === activeDiagnosticsWorkspaceId;
  const diagnosticsWorkspaceSwitch =
    report && diagnosticsWorkspaces && diagnosticsWorkspaces.length > 1 ? (
      <DaemonStatusWorkspaceDiagnosticsSwitch
        workspaces={diagnosticsWorkspaces}
        selectedWorkspaceId={activeDiagnosticsWorkspaceId}
        onSelectWorkspace={(workspaceId) =>
          setDiagnosticsWorkspaceId(workspaceId)
        }
        loading={full.loading}
        error={full.error}
        workspaceTarget={
          fullTargetMatchesSelection
            ? fullReport?.full?.workspaceTarget
            : undefined
        }
        fullLoaded={fullReport?.full !== undefined}
      />
    ) : undefined;
  const fullDiagnosticsReady =
    Boolean(fullReport?.full) && fullTargetMatchesSelection;
  const fullDiagnosticsLoading = full.loading;
  useEffect(() => {
    if (!pendingSectionScroll) return;
    const finishNavigation = () => {
      setPendingSectionScroll(null);
      // Drop the consumed filter/group request so a remount after manual
      // changes starts from the user's choice instead of replaying the jump.
      setSessionFilterRequest(undefined);
      setMetricsGroupRequest(undefined);
    };
    if (pendingSectionScroll.tab !== activeTab) {
      finishNavigation();
      return;
    }
    if (
      pendingSectionScroll.tab === 'diagnostics' &&
      pendingSectionScroll.section !== 'logs' &&
      !fullDiagnosticsReady &&
      fullDiagnosticsLoading
    ) {
      return;
    }
    const root = dialogRef.current;
    if (!root) {
      finishNavigation();
      return;
    }
    const target = root.querySelector<HTMLElement>(
      `[data-daemon-section="${pendingSectionScroll.section}"]`,
    );
    if (!target) {
      finishNavigation();
      return;
    }
    if (typeof target.scrollIntoView === 'function') {
      target.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
    finishNavigation();
  }, [
    activeTab,
    fullDiagnosticsLoading,
    fullDiagnosticsReady,
    pendingSectionScroll,
  ]);
  const loading = summary.loading || full.loading;
  const availability = useDaemonAvailability();
  const unavailable = availability !== 'available';
  const usageHostScope =
    standalone && !managedOpsActive && usageWorkspaceCwd
      ? JSON.stringify([workspace.baseUrl, usageWorkspaceCwd])
      : undefined;
  const usageAuthorityLost = availability === 'auth-required';
  const usageConnected = !unavailable && workspace.status === 'connected';
  const usageWorkspaces =
    usageConnected && usageHostScope
      ? workspace.capabilities?.workspaces?.filter(
          (item) => item.cwd === usageWorkspaceCwd && !item.kind && !item.ssh,
        )
      : undefined;
  const usageWorkspace =
    usageWorkspaces?.length === 1 ? usageWorkspaces[0] : undefined;
  const usageHostRef = useRef<
    | {
        scope: string;
        workspace: NonNullable<typeof usageWorkspace>;
      }
    | undefined
  >(undefined);
  useEffect(() => {
    const retained = usageHostRef.current;
    if (
      !usageHostScope ||
      usageAuthorityLost ||
      (retained && retained.scope !== usageHostScope) ||
      (usageConnected && !usageWorkspace)
    ) {
      usageHostRef.current = undefined;
    }
    if (usageConnected && usageWorkspace && usageHostScope) {
      usageHostRef.current = {
        scope: usageHostScope,
        workspace: usageWorkspace,
      };
    }
  }, [usageConnected, usageAuthorityLost, usageHostScope, usageWorkspace]);
  const retainedUsageHost = usageHostRef.current;
  const analysisUsageWorkspace = usageConnected
    ? usageWorkspace
    : !usageAuthorityLost &&
        usageHostScope &&
        retainedUsageHost?.scope === usageHostScope
      ? retainedUsageHost.workspace
      : undefined;

  // Pick the fresher overload source between summary and full: compare
  // timestamps first so a failed poll retaining a strictly newer summary
  // payload never gets overridden by an older full report (R2-1 / R3-1).
  const summaryReport = summary.report;
  const summaryTs = summaryReport ? Date.parse(summaryReport.generatedAt) : NaN;
  const fullTs = fullReport ? Date.parse(fullReport.generatedAt) : NaN;
  const summaryStrictlyFresher =
    Number.isFinite(fullTs) && Number.isFinite(summaryTs) && summaryTs > fullTs;
  const fullFresherThanSummary =
    fullReport !== undefined &&
    (!summaryReport ||
      isFullReportFresher(summaryTs, fullTs, Boolean(summary.error)));
  const overloadReport =
    fullFresherThanSummary && fullTargetMatchesSelection ? fullReport : report;
  const liveLoadAdmission = overloadReport?.runtime.loadAdmission;

  // The strip scrolls horizontally with its scrollbar hidden, so a selected tab
  // outside the viewport is unreachable by mouse and invisible on a
  // programmatic open (whose first commit renders the loading state before the
  // tablist mounts) or after a narrow resize. Adjust only `strip.scrollLeft`
  // (never `scrollIntoView`, which would jump the panel's vertical scroller
  // back to the top when resizing down among the charts) and never call
  // `focus()` (roving-tabindex focus belongs to `selectTabAndFocus`).
  const hasTablist = !connectionsOnly && Boolean(report);
  const scrollActiveTabIntoView = useCallback((tab: DaemonTab) => {
    const strip = tabListRef.current;
    const index = DAEMON_TABS.findIndex((item) => item.id === tab);
    const button = tabRefs.current[index];
    if (!strip || !button || strip.scrollWidth <= strip.clientWidth) return;
    const sr = strip.getBoundingClientRect();
    const br = button.getBoundingClientRect();
    if (br.left < sr.left) {
      strip.scrollLeft += br.left - sr.left;
    } else if (br.right > sr.right) {
      strip.scrollLeft += br.right - sr.right;
    }
  }, []);
  useEffect(() => {
    if (!hasTablist) return;
    scrollActiveTabIntoView(activeTab);
    const strip = tabListRef.current;
    if (!strip || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => scrollActiveTabIntoView(activeTab));
    ro.observe(strip);
    return () => ro.disconnect();
  }, [activeTab, hasTablist, scrollActiveTabIntoView]);

  // Warm the usage aggregate in the background when opening onto Overview on a
  // healthy/non-overloaded daemon so the first click on the Usage tab avoids
  // cold transcript-replay latency. Skip when overloaded, opening directly to
  // Metrics, or when the daemon summary is already in an error state so opening
  // diagnostics never adds transcript scan load to a struggling daemon; the
  // Usage tab still loads on demand when clicked.
  const usagePrefetchDecidedTargetRef = useRef<string | null>(null);
  useEffect(() => {
    if (connectionsOnly || availability !== 'available') return;
    if (usagePrefetchDecidedTargetRef.current === workspace.baseUrl) return;
    if (overloadHint || initialTab === 'metrics') {
      usagePrefetchDecidedTargetRef.current = workspace.baseUrl;
      return;
    }
    if (!report) return;
    usagePrefetchDecidedTargetRef.current = workspace.baseUrl;
    if (liveLoadAdmission?.overloaded === true || report.status === 'error') {
      return;
    }
    void workspaceActions
      .loadUsageDashboard({
        range: 'today',
        heatmapDays: USAGE_DASHBOARD_HEATMAP_DAYS,
      })
      .catch(() => {});
  }, [
    connectionsOnly,
    availability,
    workspace.baseUrl,
    workspaceActions,
    overloadHint,
    initialTab,
    report,
    liveLoadAdmission?.overloaded,
  ]);
  const error = unavailable
    ? new Error(
        t(
          availability === 'auth-required'
            ? 'daemon.connection.authRequired'
            : 'daemon.connection.unavailable',
        ),
      )
    : (summary.error ?? full.error);

  // Rendered on the dashboard and on the load-failure screen alike: an
  // unreachable daemon, a rejected token or a still-booting runtime is exactly
  // when the operator needs to re-enter a token or pick another target. While
  // reachable, only a failing summary with cached data marks the dashboard
  // link as errored; without a report, any load error does.
  const connectionFailed =
    unavailable ||
    (connectionsOnly
      ? workspace.status === 'error'
      : report
        ? Boolean(summary.error && summary.report)
        : Boolean(error));
  // Latch, never derive: a force-open condition (outage, failed poll, typed
  // error) opens the switcher and it STAYS open when the condition clears.
  // Deriving visibility from `connectionFailed` alone unmounted the form on the
  // recovery edge mid-entry, dropping focus and leaving an armed probe whose
  // late response could still navigate. Only Hide closes it.
  const forceConnectionOpen =
    connectionsOnly || connectionFailed || Boolean(connectionError);
  useEffect(() => {
    if (forceConnectionOpen) setConnectionExpanded(true);
  }, [forceConnectionOpen]);
  const savedConnectionList = savedConnections.length > 0 && (
    <div
      role="group"
      aria-label={t('daemon.connection.saved')}
      className="mt-3 flex flex-col gap-2"
    >
      <Label className="text-[13px] font-normal text-muted-foreground">
        {t('daemon.connection.saved')}
      </Label>
      {savedConnections.map((origin) => (
        <div key={origin} className="flex min-w-0 gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="min-w-0 flex-1 justify-start truncate"
            title={origin}
            onClick={() => onChangeTarget(origin, getDaemonToken(origin))}
          >
            {formatOriginHost(origin)}
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            title={t('daemon.connection.forget', { address: origin })}
            aria-label={t('daemon.connection.forget', { address: origin })}
            onClick={() => setSavedConnections(forgetRemoteConnection(origin))}
          >
            <XIcon aria-hidden="true" />
          </Button>
        </div>
      ))}
    </div>
  );
  const showConnectionControls = forceConnectionOpen || connectionExpanded;
  const connectionCard = (
    <Card
      title={t('daemon.connection.title')}
      // One stable DOM slot, promoted visually with CSS `order` while failed.
      // Rendering it in two mutually exclusive slots remounted every unkeyed
      // sibling on a poll flip, so focus, typed input, card expansion and
      // scroll were all lost. Scoped to the Overview grid: `.dialog` is also a
      // flex column, so an unscoped `order` would hoist this card above the
      // remote-access settings on the Connections page.
      className={
        !connectionsOnly && connectionFailed
          ? styles.connectionCardFirst
          : undefined
      }
    >
      <Row label={t('daemon.connection.target')} value={workspace.baseUrl} />
      <Row
        label={t('daemon.connection.state')}
        value={
          connectionFailed
            ? t('daemon.connection.status.error')
            : t(CONNECTION_STATUS_KEYS[workspace.status])
        }
      />
      {standalone && !connectionsOnly && !connectionFailed && (
        <div className={styles.connectionToggleRow}>
          <Button
            type="button"
            variant="outline"
            size="sm"
            aria-expanded={showConnectionControls}
            aria-controls={
              showConnectionControls ? 'daemon-connection-controls' : undefined
            }
            data-daemon-connection-toggle=""
            onClick={() => {
              if (showConnectionControls) {
                retireConnectionProbe();
                setConnectionError('');
                setConnectionExpanded(false);
              } else {
                setConnectionExpanded(true);
              }
            }}
          >
            {showConnectionControls
              ? t('daemon.connection.hide')
              : t('daemon.connection.change')}
          </Button>
        </div>
      )}
      {standalone && showConnectionControls && (
        <div id="daemon-connection-controls">
          {savedConnectionList}
          <form
            className="mt-3 flex flex-col gap-2"
            noValidate
            onSubmit={(event) => {
              event.preventDefault();
              const daemonOrigin = getAllowedDaemonOrigin(
                connectionAddress.trim(),
              );
              if (!daemonOrigin) {
                setConnectionError(t('daemon.connection.invalid'));
                return;
              }
              if (isDaemonMixedContent(daemonOrigin)) {
                retireConnectionProbe();
                setConnectionError(t('daemon.connection.mixedContent'));
                return;
              }
              const token =
                connectionToken.trim() || getDaemonToken(daemonOrigin);
              // A changed target keeps the write-then-navigate switch
              // (the boot gate probes there; a not-yet-allowed origin
              // would be CSP-blocked from here anyway). On the current
              // target the typed token would overwrite the stored
              // credential before the page reloads, so probe it first —
              // a non-success response must not destroy the working token.
              if (daemonOrigin !== workspace.baseUrl) {
                const switched = onAddConnection(daemonOrigin, token);
                // A switch the credential cannot ride along on is refused rather
                // than landing the shell on the new target unauthenticated.
                setConnectionError(
                  switched === false
                    ? t('daemon.connection.switchUnavailable')
                    : '',
                );
                return;
              }
              setConnectBusy(true);
              const controller = new AbortController();
              probeControllerRef.current = controller;
              const timeout = window.setTimeout(
                () => controller.abort(),
                10_000,
              );
              probeTimerRef.current = timeout;
              // Retiring nulls the ref synchronously, so this check runs
              // before the microtask callbacks below can act on a submit
              // the operator has already abandoned. The 10s self-abort
              // leaves the ref pointing at this controller, so it still
              // reports "the daemon did not answer".
              const owned = (): boolean =>
                probeControllerRef.current === controller;
              void createDaemonRestRequest(
                daemonOrigin,
                token,
                undefined,
                true,
              )('/capabilities', {
                headers: token ? { Authorization: `Bearer ${token}` } : {},
                signal: controller.signal,
              })
                .then((response) => {
                  if (!owned()) return;
                  if (!response.ok) {
                    setConnectionError(
                      response.status === 401
                        ? t('daemon.connection.authFailed')
                        : response.status === 403
                          ? t('daemon.connection.policyBlocked')
                          : t('daemon.connection.notReady'),
                    );
                    return;
                  }
                  rememberRemoteConnection(daemonOrigin);
                  setSavedConnections(readRemoteConnections());
                  if (connectionsOnly) {
                    setConnectionAddress('');
                    setConnectionToken('');
                    setConnectionError('');
                    return;
                  }
                  const changed = onChangeTarget(daemonOrigin, token);
                  setConnectionError(
                    changed === false
                      ? t('daemon.connection.reloadUnavailable')
                      : '',
                  );
                })
                .catch(() => {
                  if (!owned()) return;
                  // Fetch hides CORS failures behind the same error as network
                  // failures. Preserve the credential and offer both checks.
                  setConnectionError(t('daemon.connection.unreachable'));
                })
                .finally(() => {
                  window.clearTimeout(timeout);
                  // Only release the ref if it still names this attempt: a
                  // newer probe may already own it.
                  if (probeTimerRef.current === timeout) {
                    probeTimerRef.current = null;
                  }
                  if (!owned()) return;
                  probeControllerRef.current = null;
                  setConnectBusy(false);
                });
            }}
          >
            <Label
              htmlFor="daemon-connection-address"
              className="text-[13px] font-normal text-muted-foreground"
            >
              {t('daemon.connection.address')}
            </Label>
            <Input
              id="daemon-connection-address"
              type="url"
              inputMode="url"
              autoComplete="url"
              aria-invalid={connectionError ? true : undefined}
              aria-describedby={
                connectionError ? 'daemon-connection-address-error' : undefined
              }
              value={connectionAddress}
              onChange={(event) => {
                // Editing the address abandons the submit that armed the
                // probe: a late response must not switch to (and reload
                // onto) a target the operator has already typed over.
                retireConnectionProbe();
                setConnectionAddress(event.target.value);
                setConnectionToken('');
                setConnectionError('');
              }}
            />
            {connectionError && (
              <p
                id="daemon-connection-address-error"
                role="alert"
                className="text-xs text-destructive"
              >
                {connectionError}
              </p>
            )}
            <Label
              htmlFor="daemon-connection-token"
              className="text-[13px] font-normal text-muted-foreground"
            >
              {t('daemon.connection.token')}
            </Label>
            <Input
              id="daemon-connection-token"
              type="password"
              autoComplete="off"
              value={connectionToken}
              onChange={(event) => setConnectionToken(event.target.value)}
            />
            <Button
              type="submit"
              variant="outline"
              size="sm"
              className="mt-1 w-full"
              disabled={connectBusy}
            >
              {connectBusy
                ? t(
                    connectionsOnly
                      ? 'daemon.connection.status.adding'
                      : 'daemon.connection.status.connecting',
                  )
                : t(
                    connectionsOnly
                      ? 'daemon.connection.add'
                      : 'daemon.connection.connect',
                  )}
            </Button>
            <DaemonConnectionHelp
              language={language}
              expanded={Boolean(connectionError)}
            />
          </form>
        </div>
      )}
      {onOpenDaemonSettings && (
        <div className="mt-3 border-t border-border pt-3">
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="w-full max-md:min-h-10"
            onClick={onOpenDaemonSettings}
          >
            {t('settings.localControl.openInSettings')}
          </Button>
        </div>
      )}
    </Card>
  );

  if (connectionsOnly) {
    return (
      <div className={styles.dialog}>
        <RemoteAccessSettingsCard />
        <OAuthSessionCard />
        {connectionCard}
      </div>
    );
  }

  if (!report) {
    return (
      <div className={styles.dialog}>
        <div className={styles.empty}>
          {error
            ? `${t('daemon.loadFailed')}: ${error.message}`
            : t('daemon.loading')}
        </div>
        {error && <div className={styles.grid}>{connectionCard}</div>}
      </div>
    );
  }

  // The daemon only appends workspace/preflight/MCP issues (and rolls them into
  // `status`) for detail=full, so the summary can read "ok" with an empty issue
  // list while a loaded full report is failing. Drive the badge and issue list
  // off the full report whenever it is available; keep the live counters on the
  // summary. The rollup then refreshes on open/manual rather than every 5s,
  // which only ever over-reports (safe) between full fetches.
  const rollupReport = fullReport ?? report;

  const selectTabAndFocus = (tab: DaemonTab): void => {
    setActiveTab(tab);
    const idx = DAEMON_TABS.findIndex((item) => item.id === tab);
    if (idx >= 0) {
      tabRefs.current[idx]?.focus();
    }
  };

  const navigateToSection = (target: DaemonIssueNavigationTarget): void => {
    const key = (navigationKeyRef.current += 1);
    if (target.tab === 'metrics') {
      setMetricsGroupRequest({ group: target.metricsGroup, key });
    } else if (target.tab === 'diagnostics' && target.sessionFilter) {
      setSessionFilterRequest({ filter: target.sessionFilter, key });
    }
    selectTabAndFocus(target.tab);
    setPendingSectionScroll({
      tab: target.tab,
      section: target.section,
    });
  };

  const { daemon, runtime, security, limits, capabilities } = report;
  const backgroundSessions = runtime.activity?.runningBackgroundTaskSessions;
  const backgroundOnly = runtime.activity?.backgroundOnlySessions;
  const canInspectBackgroundSessions =
    runtime.activity?.hasInspectableBackgroundSessions ??
    fullReport?.full?.sessions.some(
      (session) => session.hasRunningBackgroundTasks,
    ) ??
    false;
  const backgroundCount = backgroundOnly
    ? `${backgroundSessions} (${t('daemon.runtime.backgroundOnlyCount', { count: backgroundOnly })})`
    : backgroundSessions;
  const resolvedOverloadReport = overloadReport ?? report;
  const { canAcknowledgeOAuthAlerts } = resolvedOverloadReport.security;
  const liveDiskSpace = resolvedOverloadReport.runtime.diskSpace;
  const liveCleanup = resolvedOverloadReport.runtime.cleanup;
  const freshDaemon = resolvedOverloadReport.daemon;
  const logsDaemon =
    freshDaemon.logHealth !== undefined ||
    freshDaemon.logMode !== undefined ||
    freshDaemon.startup !== undefined
      ? freshDaemon
      : (fullReport?.daemon ?? freshDaemon);
  const diskCopy = getDaemonDiskCopy(language);
  const showOverloadCard =
    liveLoadAdmission?.overloaded === true || Boolean(overloadHint);
  const showDiskSpaceCard = Boolean(
    liveDiskSpace?.enabled &&
      (liveDiskSpace.level === 'warning' || liveDiskSpace.level === 'critical'),
  );
  const isDiskIssueCode = (code: string) =>
    code === 'daemon_disk_low' || code === 'daemon_disk_critical';
  const rollupTs = Date.parse(rollupReport.generatedAt);
  const overloadSourceAtLeastAsFreshAsRollup =
    resolvedOverloadReport === rollupReport ||
    (Number.isFinite(summaryTs) &&
      Number.isFinite(rollupTs) &&
      (summaryStrictlyFresher || (!summary.error && summaryTs >= rollupTs)));
  const liveLoadUnsampled =
    liveLoadAdmission?.enabled === true && liveLoadAdmission.sampledAtMs === 0;
  // "Complete" must mean THIS tick, not "a sample once completed": the sentinel
  // stays at the last complete tick forever, so a later carried tick would
  // otherwise read as re-verification. Older daemons omit the attempt clock.
  const diskSentinelComplete =
    liveDiskSpace?.enabled === true &&
    liveDiskSpace.sampledAtMs > 0 &&
    (liveDiskSpace.tickSampledAtMs === undefined ||
      liveDiskSpace.tickSampledAtMs === liveDiskSpace.sampledAtMs);
  // The aggregate sentinel also needs every *target* to resolve, so one path
  // that can never resolve (EACCES/ELOOP/ESTALE) would freeze it forever and
  // strand a cached alert even after the alerting device was re-read healthy.
  // A tick that freshly stamped every mount is re-verification too; a carried
  // mount must still fail this, which is what keeps the R1-8 hole closed.
  const diskTickFresh =
    liveDiskSpace?.enabled === true &&
    liveDiskSpace.tickSampledAtMs !== undefined &&
    liveDiskSpace.tickSampledAtMs > 0 &&
    liveDiskSpace.mounts.length > 0 &&
    liveDiskSpace.mounts.every(
      (mount) =>
        mount.sampledAtMs === liveDiskSpace.tickSampledAtMs &&
        (mount.freeInodes === null ||
          mount.inodesSampledAtMs === liveDiskSpace.tickSampledAtMs),
    );
  const diskSampleComplete = diskSentinelComplete || diskTickFresh;
  const liveDiskUnsampled =
    liveDiskSpace?.enabled === true && !diskSampleComplete;
  const liveDiskSeverity =
    liveDiskSpace?.enabled !== true
      ? 0
      : liveDiskSpace.level === 'critical'
        ? 2
        : liveDiskSpace.level === 'warning'
          ? 1
          : 0;
  const diskIssueSeverity = (severity: string) =>
    severity === 'error' ? 2 : 1;
  const hadStaleOverloadIssue =
    liveLoadAdmission?.overloaded === false &&
    // Same rule as disk below: a monitor that has not completed its first tick
    // yet reports overloaded=false with sampledAtMs 0, which proves nothing
    // about recovery after a daemon restart. Opted-out daemons still clear.
    (liveLoadAdmission.enabled === false ||
      liveLoadAdmission.sampledAtMs > 0) &&
    overloadSourceAtLeastAsFreshAsRollup &&
    rollupReport.issues.some((issue) => issue.code === 'system_overloaded');
  const hadStaleDiskIssue =
    liveDiskSpace?.enabled === true &&
    liveDiskSpace.level === 'ok' &&
    // An incomplete tick reports level ok from carried readings, which is not
    // recovery evidence: retain the cached full-report disk rows until a
    // complete sample says healthy.
    diskSampleComplete &&
    overloadSourceAtLeastAsFreshAsRollup &&
    rollupReport.issues.some((issue) => isDiskIssueCode(issue.code));
  // A complete sample re-derives every disk row, so the live card accounts for
  // all of them. An incomplete one only read some devices: it may displace a
  // cached row it is at least as severe as, never a critical alert it did not
  // re-verify.
  const diskRowAccountedFor = (issue: { code: string; severity: string }) =>
    isDiskIssueCode(issue.code) &&
    (hadStaleDiskIssue ||
      (showDiskSpaceCard &&
        (diskSampleComplete ||
          liveDiskSeverity >= diskIssueSeverity(issue.severity))));
  // Suppress the duplicate raw English `system_overloaded` and `daemon_disk_*`
  // rows whenever either recovery made them stale or their localized diagnostic
  // cards already account for them directly above (R2-13). When the fresher
  // summary report (`resolvedOverloadReport !== rollupReport`) reports live runtime
  // issues (e.g. `acp_channel_down`, `pending_permissions`), take its rows in
  // place of the rollup's re-derived ones while preserving full-only issues
  // from `rollupReport` so recovery never produces a false OK all-clear.
  const baseDisplayedIssues = rollupReport.issues.filter((issue) => {
    if (
      (hadStaleOverloadIssue || showOverloadCard) &&
      issue.code === 'system_overloaded'
    ) {
      return false;
    }
    if (diskRowAccountedFor(issue)) {
      return false;
    }
    return true;
  });
  const isHostMemoryIssueCode = (code: string) =>
    code === 'daemon_host_memory_high' ||
    code === 'daemon_host_memory_critical';
  const summaryIssueKeys = new Set(
    resolvedOverloadReport.issues.map(
      (issue) => `${issue.code}\0${issue.section ?? ''}`,
    ),
  );
  const liveHostMemory = resolvedOverloadReport.runtime.hostMemory;
  // A host-memory snapshot re-verifies an alert only when the monitor sampled
  // host/cgroup memory: bootstrap restarts publish enabled-but-unsampled
  // snapshots (`sampledAtMs: 0`), and transient Linux read failures fall back
  // to `daemon_tree` (which never raises host alerts). Neither proves recovery,
  // so a cached full-report host-memory row must stay visible until a real
  // host/cgroup sample says healthy.
  const hostMemoryRevalidated =
    liveHostMemory?.enabled === true &&
    liveHostMemory.sampledAtMs > 0 &&
    liveHostMemory.scope !== 'daemon_tree';
  const retainsCachedHostMemoryIssue = (issue: {
    code: string;
    section?: string;
  }) =>
    isHostMemoryIssueCode(issue.code) &&
    !hostMemoryRevalidated &&
    !summaryIssueKeys.has(`${issue.code}\0${issue.section ?? ''}`);
  const displayedIssues = (() => {
    // An empty fresher summary means every runtime issue resolved, so the
    // replacement still has to run — returning the rollup rows here would
    // resurrect the stale counts (R9-1).
    if (resolvedOverloadReport === rollupReport) {
      return baseDisplayedIssues;
    }
    return [
      ...baseDisplayedIssues.filter((issue) => {
        if (!SUMMARY_REDERIVED_ISSUE_CODES.has(issue.code)) return true;
        // A fresh summary before the first disk sample is not evidence that
        // recovery happened, so unlike other runtime rows these disk rows
        // must stay visible alongside the stale full report.
        if (liveDiskUnsampled && isDiskIssueCode(issue.code)) return true;
        return retainsCachedHostMemoryIssue(issue);
      }),
      ...resolvedOverloadReport.issues.filter(
        (issue) =>
          issue.code !== 'system_overloaded' &&
          !(showDiskSpaceCard && isDiskIssueCode(issue.code)),
      ),
    ];
  })();
  // Preserve active overload/disk issues in the clipboard export (which omits
  // the interactive diagnostic cards) while stripping genuinely stale recovered
  // issues and deduplicating summary-rederived rows (plus a forward-compat
  // `code + section` guard for any future unknown summary issue code).
  const exportIssues = (() => {
    // No stale strip on the rollup path: the daemon pushes
    // `system_overloaded` / `daemon_disk_*` into the SAME snapshot that carries
    // their live `overloaded` / disk-level readings, so a single report cannot
    // be simultaneously recovered and still flag those issues. Only the
    // replaced-rollup path below has genuinely stale rows to drop.
    if (resolvedOverloadReport === rollupReport) {
      return rollupReport.issues;
    }
    // One predicate for both halves below, so the retained row and the dropped
    // duplicate can never drift apart.
    const retainsCachedDiskIssue = (issue: {
      code: string;
      severity: string;
      section?: string;
    }) =>
      isDiskIssueCode(issue.code) &&
      !summaryIssueKeys.has(`${issue.code}\0${issue.section ?? ''}`) &&
      liveDiskUnsampled &&
      liveDiskSeverity < diskIssueSeverity(issue.severity);
    const retainedCachedDiskRow = rollupReport.issues.some(
      retainsCachedDiskIssue,
    );
    return [
      // `system_overloaded` is not summary-rederived, so it needs its own drop;
      // the disk codes are already in SUMMARY_REDERIVED_ISSUE_CODES. A cached
      // full-report disk row survives an incomplete tick that is less severe
      // than it, because nothing re-verified that alert.
      ...rollupReport.issues.filter((issue) => {
        if (summaryIssueKeys.has(`${issue.code}\0${issue.section ?? ''}`)) {
          return false;
        }
        if (issue.code === 'system_overloaded') {
          return liveLoadUnsampled;
        }
        if (SUMMARY_REDERIVED_ISSUE_CODES.has(issue.code)) {
          return (
            retainsCachedDiskIssue(issue) || retainsCachedHostMemoryIssue(issue)
          );
        }
        return true;
      }),
      // The retained cached row already speaks for that filesystem: appending
      // the summary's weaker disk row would make one paste contradict itself,
      // which the on-screen list avoids by dropping it behind the card.
      ...resolvedOverloadReport.issues.filter(
        (issue) => !(retainedCachedDiskRow && isDiskIssueCode(issue.code)),
      ),
    ];
  })();
  const managedLocalIssues = managedOpsActive
    ? deriveManagedLocalOpsIssues(
        managedOps.status,
        managedOps.error,
        managedOps.hidden,
      )
    : [];
  const allDisplayedIssues =
    managedLocalIssues.length > 0
      ? [...displayedIssues, ...managedLocalIssues]
      : displayedIssues;
  const allExportIssues =
    managedLocalIssues.length > 0
      ? [...exportIssues, ...managedLocalIssues]
      : exportIssues;
  const liveDiskCritical = Boolean(
    liveDiskSpace?.enabled && liveDiskSpace.level === 'critical',
  );
  // Combine full-report status with live overload/hint/disk transitions and any
  // live issues reported by the fresher summary so the toolbar badge never
  // contradicts the diagnostics cards, issues list, or runtime rows.
  const baseEffectiveStatus: DaemonStatusReportLevel =
    resolvedOverloadReport !== rollupReport
      ? liveDiskCritical ||
        displayedIssues.some((issue) => issue.severity === 'error') ||
        resolvedOverloadReport.status === 'error'
        ? 'error'
        : showOverloadCard ||
            showDiskSpaceCard ||
            displayedIssues.some((issue) => issue.severity === 'warning')
          ? 'warning'
          : 'ok'
      : liveDiskCritical ||
          displayedIssues.some((issue) => issue.severity === 'error') ||
          (rollupReport.status === 'error' && !hadStaleDiskIssue)
        ? 'error'
        : showOverloadCard ||
            showDiskSpaceCard ||
            displayedIssues.some((issue) => issue.severity === 'warning')
          ? 'warning'
          : (hadStaleOverloadIssue || hadStaleDiskIssue) &&
              displayedIssues.length === 0
            ? 'ok'
            : rollupReport.status;
  const effectiveStatus: DaemonStatusReportLevel = managedOpsActive
    ? combineDaemonStatusWithManagedOps(
        baseEffectiveStatus,
        managedOps.status,
        managedOps.error,
        managedOps.hidden,
        managedLocalIssues,
      )
    : baseEffectiveStatus;
  const acp = runtime.transport.acp;
  const rateRejected = Object.values(
    runtime.rateLimit.rejectedSinceStart,
  ).reduce((sum, count) => sum + count, 0);
  const limitValue = (value: number | null) =>
    value === null ? t('daemon.limits.unlimited') : value;

  return (
    <div ref={dialogRef} className={styles.dialog}>
      <div className={styles.toolbar}>
        <span
          role="status"
          aria-label={`${t('daemon.title')}: ${t(
            `daemon.level.${effectiveStatus}`,
          )}`}
          className={`${styles.badge} ${levelClass(effectiveStatus)}`}
        >
          {t(`daemon.level.${effectiveStatus}`)}
        </span>
        <span className={styles.updatedAt}>
          {t('daemon.updatedAt', {
            time: new Date(report.generatedAt).toLocaleTimeString(),
          })}
        </span>
        {autoRefreshPaused && (
          <span
            className={styles.pausedNotice}
            data-daemon-auto-refresh-paused="true"
          >
            {t('daemon.autoRefreshPaused')}
          </span>
        )}
        {/* While reachable, flag only when the summary owning the visible
            counters/timestamp is the failing, stale source: it errored AND
            still has (now-stale) data on screen. When the summary never loaded
            and the cards are rendering from the full fallback, or when only the
            full fetch failed (surfaced in the diagnostics section), the banner
            would misrepresent an otherwise-usable dashboard. */}
        {(unavailable || (summary.error && summary.report)) && (
          <span className={styles.refreshError}>
            {unavailable ? error?.message : t('daemon.loadFailed')}
          </span>
        )}
        <div className={styles.toolbarActions}>
          <button
            type="button"
            className={styles.refreshButton}
            data-daemon-copy-diagnostics="true"
            onClick={() => {
              const text = formatDaemonDiagnosticsSummary({
                report,
                fullReport: fullTargetMatchesSelection ? fullReport : undefined,
                effectiveStatus,
                issues: allExportIssues,
                overloadHint,
                summaryErrored: Boolean(summary.error),
                managedLocalOps:
                  managedOpsActive && !managedOps.hidden
                    ? managedOps.status
                    : undefined,
                managedLocalOpsError:
                  managedOpsActive && !managedOps.hidden
                    ? managedOps.error
                    : undefined,
              });
              void writeClipboardText(text).then(
                flashDiagnosticsCopied,
                warnClipboardWriteFailure,
              );
            }}
          >
            {diagnosticsCopied
              ? t('daemon.diagnosticsCopied')
              : t('daemon.copyDiagnostics')}
          </button>
          <button
            type="button"
            className={`${styles.refreshButton} ${
              autoRefreshPaused ? styles.refreshButtonActive : ''
            }`}
            aria-pressed={autoRefreshPaused}
            data-daemon-toggle-auto-refresh="true"
            onClick={toggleAutoRefresh}
          >
            {autoRefreshPaused
              ? t('daemon.resumeRefresh')
              : t('daemon.pauseRefresh')}
          </button>
          <button
            type="button"
            className={styles.refreshButton}
            onClick={refreshAll}
            disabled={loading}
          >
            {t('daemon.refresh')}
          </button>
        </div>
      </div>

      {showOverloadCard && (
        <OverloadDiagnosticsCard
          report={resolvedOverloadReport}
          overloadHint={overloadHint}
          overloadHintSource={overloadHintSource}
          activeTab={activeTab}
          onSelectTab={selectTabAndFocus}
          copy={overloadCopy}
        />
      )}

      {showDiskSpaceCard && liveDiskSpace && (
        <DiskSpaceDiagnosticsCard
          diskSpace={liveDiskSpace}
          language={language}
          copy={diskCopy}
          cleanup={liveCleanup ?? runtime.cleanup}
          onOpenWorktrees={onOpenWorktrees}
        />
      )}

      {allDisplayedIssues.length > 0 && (
        <Card title={t('daemon.issues.title')}>
          {allDisplayedIssues.map((issue, index) => {
            const recoveryTarget = handleRestartChannelTarget
              ? resolveRecoverableChannelIssue(issue, resolvedOverloadReport)
              : null;
            const issueNavigation = resolveDaemonIssueNavigation(issue);
            const isOAuthAlert = isOAuthSecurityIssueCode(issue.code);
            return (
              <div key={`${issue.code}-${index}`} className={styles.issueRow}>
                <span
                  className={`${styles.badge} ${
                    issue.severity === 'error'
                      ? styles.levelError
                      : styles.levelWarning
                  }`}
                >
                  {issue.severity === 'error'
                    ? t('daemon.level.error')
                    : t('daemon.level.warning')}
                </span>
                <div className={opsStyles.issueBody}>
                  <span className={styles.issueMessage}>{issue.message}</span>
                  {recoveryTarget && handleRestartChannelTarget && (
                    <ChannelRecoveryAction
                      target={recoveryTarget}
                      variant="retry"
                      feedback={channelRecoveryState[recoveryTarget.key]}
                      onTrigger={handleRestartChannelTarget}
                    />
                  )}
                  {(issueNavigation || isOAuthAlert) && (
                    <div className={styles.issueActions}>
                      {issueNavigation && (
                        <button
                          type="button"
                          className={styles.issueNavAction}
                          data-daemon-issue-nav={issue.code}
                          onClick={() =>
                            navigateToSection(issueNavigation.target)
                          }
                        >
                          {t(issueNavigation.actionKey)}
                        </button>
                      )}
                      {isOAuthAlert && canAcknowledgeOAuthAlerts && (
                        <button
                          type="button"
                          className={styles.issueNavAction}
                          data-daemon-oauth-ack={issue.code}
                          disabled={oauthAckBusyCode !== null}
                          onClick={() =>
                            void handleAcknowledgeOAuthIssue(issue.code)
                          }
                        >
                          {oauthAckBusyCode === issue.code
                            ? t('oauthSession.acknowledging')
                            : t('oauthSession.acknowledgeAlert')}
                        </button>
                      )}
                    </div>
                  )}
                  {isOAuthAlert && canAcknowledgeOAuthAlerts === false && (
                    <span className="text-xs text-muted-foreground">
                      {t('oauthSession.ackRequiresPrimary')}
                    </span>
                  )}
                  {isOAuthAlert && oauthAckErrorCode === issue.code && (
                    <span role="alert" className={styles.issueActionError}>
                      {t('oauthSession.ackFailed')}
                    </span>
                  )}
                </div>
              </div>
            );
          })}
        </Card>
      )}

      <div
        ref={tabListRef}
        className={styles.tabs}
        role="tablist"
        aria-label={t('daemon.title')}
      >
        {DAEMON_TABS.map((tab, index) => (
          <button
            key={tab.id}
            ref={(el) => {
              tabRefs.current[index] = el;
            }}
            type="button"
            role="tab"
            id={`daemon-tab-${tab.id}`}
            aria-selected={tab.id === activeTab}
            aria-controls={`daemon-tabpanel-${tab.id}`}
            tabIndex={tab.id === activeTab ? 0 : -1}
            className={`${styles.tab} ${
              tab.id === activeTab ? styles.tabActive : ''
            }`}
            onClick={() => setActiveTab(tab.id)}
            onKeyDown={(e) => handleTabKeyDown(e, index)}
          >
            {t(tab.labelKey)}
          </button>
        ))}
      </div>

      {activeTab === 'overview' && (
        <div
          role="tabpanel"
          id="daemon-tabpanel-overview"
          aria-labelledby="daemon-tab-overview"
          tabIndex={0}
          className={styles.overviewPanel}
        >
          <div className={styles.grid}>
            <Card title={t('daemon.runtime.title')} dataSection="runtime">
              {/* The counters below read as plausible zeros while the daemon
                runtime is still coming up or has failed; call that out so they
                are not mistaken for a healthy idle daemon. */}
              {runtime.error ? (
                <div className={styles.workspaceError}>
                  {t('daemon.runtime.startFailed')}: {runtime.error}
                </div>
              ) : runtime.loading ? (
                <div className={styles.empty}>
                  {t('daemon.runtime.startingUp')}
                </div>
              ) : null}
              <Row
                label={t('daemon.runtime.activeSessions')}
                value={runtime.sessions.active}
              />
              {runtime.sessions.admissionInFlight !== undefined &&
                runtime.sessions.admissionInFlight > 0 && (
                  <Row
                    label={t('daemon.runtime.admissionInFlight')}
                    value={runtime.sessions.admissionInFlight}
                  />
                )}
              {/* Activity counters (daemons predating this omit the sub-object). */}
              {runtime.activity && (
                <>
                  <Row
                    label={t('daemon.runtime.activePrompts')}
                    value={runtime.activity.activePrompts}
                  />
                  {backgroundSessions !== undefined && (
                    <Row
                      label={t('daemon.runtime.backgroundTaskSessions')}
                      valueClassName={styles.wrapRowValue}
                      value={
                        <span data-testid="daemon-runtime-background-tasks">
                          {backgroundSessions > 0 &&
                          fullTargetMatchesSelection &&
                          canInspectBackgroundSessions ? (
                            <Button
                              type="button"
                              variant="link"
                              size="xs"
                              className="h-auto min-h-11 min-w-11 px-0 whitespace-normal sm:min-h-7"
                              data-testid="daemon-runtime-background-tasks-jump"
                              aria-label={`${t('daemon.issue.action.sessions')}: ${t('daemon.runtime.backgroundTaskSessions')} ${backgroundCount}`}
                              onClick={() => {
                                if (!full.loading) {
                                  void fullReload();
                                }
                                navigateToSection({
                                  tab: 'diagnostics',
                                  section: 'sessions',
                                  sessionFilter: 'background',
                                });
                              }}
                            >
                              {backgroundCount}
                            </Button>
                          ) : (
                            backgroundCount
                          )}
                        </span>
                      }
                    />
                  )}
                  <Row
                    label={t('daemon.runtime.idle')}
                    value={
                      runtime.activity.idleSinceMs === null
                        ? t('daemon.runtime.noActivity')
                        : formatDurationMs(runtime.activity.idleSinceMs)
                    }
                  />
                </>
              )}
              <Row
                label={t('daemon.runtime.pendingPermissions')}
                value={runtime.permissions.pending}
              />
              <Row
                label={t('daemon.runtime.permissionPolicy')}
                value={runtime.permissions.policy}
              />
              <Row
                label={t('daemon.runtime.channel')}
                value={
                  runtime.channel.live
                    ? t('daemon.runtime.channelLive')
                    : t('daemon.runtime.channelDown')
                }
              />
              <ChannelQuarantineDetails channel={runtime.channel} />
              {/* Surface why a channel worker is unhealthy instead of leaving the
                operator with a bare "down" — these fields are already fetched.
                When multi-workspace channelWorkers are reported, render them in
                their own per-workspace card instead of duplicating primary only. */}
              {!(runtime.channelWorkers && runtime.channelWorkers.length > 0) &&
                runtime.channelWorker.enabled && (
                  <>
                    <Row
                      label={t('daemon.runtime.channelWorker')}
                      value={channelWorkerState(runtime.channelWorker)}
                    />
                    {runtime.channelWorker.channels.length > 0 && (
                      <div className={styles.row}>
                        <span className={styles.rowLabel}>
                          {t('daemon.runtime.channelWorkerChannels')}
                        </span>
                        <span className={styles.wrapRowValue}>
                          {runtime.channelWorker.channels.join(', ')}
                        </span>
                      </div>
                    )}
                    {runtime.channelWorker.error && (
                      <div className={styles.workspaceError}>
                        {runtime.channelWorker.error}
                      </div>
                    )}
                    {(runtime.channelWorker.restartCount ?? 0) > 0 && (
                      <Row
                        label={t('daemon.runtime.channelWorkerRestarts')}
                        value={runtime.channelWorker.restartCount}
                      />
                    )}
                    {handleRestartChannelTarget &&
                      daemon.workspaceCwd &&
                      isChannelWorkerUnhealthy(runtime.channelWorker) && (
                        <ChannelRecoveryAction
                          target={{
                            key: `runtime-worker:${daemon.workspaceCwd}`,
                            workspaceCwd: daemon.workspaceCwd,
                            channelNames: resolveRestartTargetChannels(
                              runtime.channelWorker,
                            ),
                          }}
                          variant="retry"
                          feedback={
                            channelRecoveryState[
                              `runtime-worker:${daemon.workspaceCwd}`
                            ]
                          }
                          onTrigger={handleRestartChannelTarget}
                        />
                      )}
                  </>
                )}
              <NativeScannerRow nativeScanner={runtime.nativeScanner} />
              {runtime.memory === undefined && !limits.memory && (
                <Row
                  label={t('daemon.runtime.memory')}
                  value={`${formatBytes(runtime.process.rss)} / ${formatBytes(
                    runtime.process.heapUsed,
                  )}`}
                />
              )}
              {liveLoadAdmission && (
                <Row
                  label={overloadCopy.runtimeRowLabel}
                  value={
                    !liveLoadAdmission.enabled
                      ? overloadCopy.stateDisabled
                      : liveLoadAdmission.overloaded
                        ? `${overloadCopy.stateOverloaded}${liveLoadAdmission.reason ? ` (${liveLoadAdmission.reason})` : ''}`
                        : showOverloadCard
                          ? `${overloadHintSource === 'poll' ? overloadCopy.statePaused : overloadCopy.stateRecovering} (${liveLoadAdmission.loadRatio.toFixed(2)} · ${Math.round(liveLoadAdmission.eventLoopLagP99Ms)} ms)`
                          : liveLoadAdmission.sampledAtMs === 0
                            ? overloadCopy.stateSampling
                            : `${overloadCopy.stateHealthy} (${liveLoadAdmission.loadRatio.toFixed(2)} · ${Math.round(liveLoadAdmission.eventLoopLagP99Ms)} ms)`
                  }
                />
              )}
              {liveDiskSpace && (
                <Row
                  label={diskCopy.runtimeLabel}
                  value={formatDiskRuntimeValue(liveDiskSpace, language)}
                />
              )}
            </Card>

            <DaemonCleanupSection
              cleanup={liveCleanup ?? runtime.cleanup}
              client={cleanupClient}
              onCleanupComplete={refreshAll}
              onOpenWorktrees={onOpenWorktrees}
            />

            <MemoryPressureCard
              processMemory={
                resolvedOverloadReport.runtime.process ?? runtime.process
              }
              runtimeMemory={
                resolvedOverloadReport.runtime.memory ?? runtime.memory
              }
              hostMemory={
                resolvedOverloadReport.runtime.hostMemory ?? runtime.hostMemory
              }
              memoryLimits={limits.memory}
            />

            <Card title={t('daemon.transport.title')}>
              <Row
                label={t('daemon.transport.restSse')}
                value={runtime.transport.restSseActive}
              />
              {/* The admission cap pairs with the aggregate stream occupancy
                  (every surface, issue #17554), not with the REST-only counter
                  above. Daemons predating the cap omit the field entirely;
                  daemons with the cap but no occupancy breakdown show the cap
                  alone. */}
              {limits.maxSseConnections !== undefined && (
                <Row
                  label={t('daemon.transport.sseAdmission')}
                  value={
                    runtime.transport.streamOccupancy
                      ? `${runtime.transport.streamOccupancy.total} / ${limitValue(limits.maxSseConnections)}`
                      : limitValue(limits.maxSseConnections)
                  }
                />
              )}
              <StreamOccupancyBreakdown
                streamOccupancy={runtime.transport.streamOccupancy}
                perListenerCaps={limits.maxSseConnectionsPerListener}
              />
              {acp.enabled ? (
                <>
                  <Row
                    label={t('daemon.transport.acpConnections')}
                    value={acp.connections}
                  />
                  <Row
                    label={t('daemon.transport.acpStreams')}
                    value={`${acp.sessionStreams} / ${acp.sseStreams} / ${acp.wsStreams}`}
                  />
                  <Row
                    label={t('daemon.transport.pendingRequests')}
                    value={acp.pendingClientRequests}
                  />
                  {acp.preAttach && (
                    <AcpPreAttachSummary preAttach={acp.preAttach} />
                  )}
                </>
              ) : (
                <div className={styles.empty}>
                  {t('daemon.transport.acpDisabled')}
                </div>
              )}
              <Row
                label={t('daemon.transport.rateLimitRejected')}
                value={
                  runtime.rateLimit.enabled
                    ? rateRejected
                    : t('common.disabled')
                }
              />
            </Card>

            <Card title={t('daemon.overview.title')}>
              {daemon.qwenCodeVersion && (
                <Row
                  label={t('daemon.overview.version')}
                  value={daemon.qwenCodeVersion}
                />
              )}
              <DaemonUpdateStatusRow
                client={updateStatusClient}
                currentVersion={daemon.qwenCodeVersion}
              />
              <Row label={t('daemon.overview.pid')} value={daemon.pid} />
              <Row label={t('daemon.overview.mode')} value={daemon.mode} />
              <Row
                label={t('daemon.overview.uptime')}
                value={formatUptime(daemon.uptimeMs)}
              />
              {/* The workspace path is long; give it its own full-width row and
                keep it to a single line — front-truncated so the meaningful tail
                (…/parent/workspace) stays visible, full path on hover. */}
              <div className={styles.pathRow}>
                <span className={styles.rowLabel}>
                  {t('daemon.overview.workspace')}
                </span>
                <span
                  className={styles.pathValue}
                  title={daemon.workspaceCwd}
                  // Front-truncate (ellipsis at the start) via CSS `direction:rtl`
                  // so the meaningful tail stays visible; `bdi` keeps the path's
                  // own characters in logical order despite the rtl context.
                >
                  <bdi>{daemon.workspaceCwd}</bdi>
                </span>
              </div>
            </Card>

            <WorkspacesCard
              workspaces={report.workspaces}
              runtimeStopClient={runtimeStopClient}
              onRuntimeStopped={refreshAll}
            />

            <ChannelWorkersCard
              workers={runtime.channelWorkers}
              channelRecoveryState={channelRecoveryState}
              onRestartChannelTarget={handleRestartChannelTarget}
            />

            {security.oauthEnabled === true && (
              <OAuthSessionCard showAlerts={false} />
            )}

            {connectionCard}
          </div>

          {managedLocalOpsEnabled && (
            <>
              <ErrorBoundary
                label="managed-local-ops"
                fallback={
                  <div className={styles.empty}>
                    {t('managedLocalOps.loadFailed')}
                  </div>
                }
              >
                <ManagedLocalOpsCard controller={managedOps} />
              </ErrorBoundary>
              <ErrorBoundary
                label="remote-compute-nodes"
                fallback={
                  <div className={styles.empty}>
                    {t('managedLocalOps.loadFailed')}
                  </div>
                }
              >
                <RemoteComputeNodesCard
                  request={managedOpsRequester}
                  gatewayOrigin={workspace.baseUrl}
                  refreshKey={managedOpsRefreshKey}
                  pollingPaused={autoRefreshPaused}
                  expectedClientVersion={[
                    managedOps.status?.runtime?.hostCliVersion,
                    managedOps.status?.runtime?.cliVersion,
                    daemon.qwenCodeVersion,
                  ].find((candidate) => !isPlaceholderVersion(candidate))}
                  onWorkspaceCreated={
                    isPageOriginDaemon(workspace.baseUrl)
                      ? personalWorkerCatalog.notifyWorkspaceBound
                      : undefined
                  }
                />
              </ErrorBoundary>
            </>
          )}

          <DaemonAuditPanel key={`${workspace.baseUrl}:${daemon.pid}`} />

          <StaticConfigCollapsibleSection
            security={security}
            limits={limits}
            capabilities={capabilities}
          />
        </div>
      )}

      {/* Aggregate token-usage dashboard (today's totals + 6-month heatmap).
          Mounts only when active so the heavy aggregate loads on demand; a
          crash in the payload is contained here, not the whole dialog. */}
      {activeTab === 'usage' && (
        <div
          role="tabpanel"
          id="daemon-tabpanel-usage"
          aria-labelledby="daemon-tab-usage"
          tabIndex={0}
        >
          <ErrorBoundary
            label="daemon-usage"
            fallback={
              <div className={styles.empty}>{t('daemon.usage.failed')}</div>
            }
          >
            <UsageDashboardTab
              key={workspace.baseUrl}
              analysisHost={
                analysisUsageWorkspace?.trusted &&
                typeof analysisUsageWorkspace.id === 'string' &&
                /^[a-zA-Z0-9_-]+$/.test(analysisUsageWorkspace.id) &&
                analysisUsageWorkspace.workspaceGeneration &&
                analysisUsageWorkspace.generatedUiAvailable !== false &&
                !analysisUsageWorkspace.kind &&
                !analysisUsageWorkspace.ssh
                  ? {
                      workspace: analysisUsageWorkspace,
                      baseUrl: workspace.baseUrl,
                      request: managedOpsRequester,
                    }
                  : undefined
              }
            />
          </ErrorBoundary>
        </div>
      )}

      {/* Time-series charts for bottleneck analysis. Driven by the
          continuously-refreshed summary report so the curves advance on every
          poll; the daemon retains the history, so it survives dialog close. */}
      {activeTab === 'metrics' && (
        <div
          role="tabpanel"
          id="daemon-tabpanel-metrics"
          aria-labelledby="daemon-tab-metrics"
          tabIndex={0}
          data-daemon-section="metrics"
          className={styles.metricsPanel}
        >
          {/* Same arbitrated source as the badge and the overload card: a
              stale summary must not leave this table showing its older
              hotspots when a newer full report exists (or the summary
              errored without being strictly newer), and a cached full must
              not shadow a fresher summary poll (#19110 A1). */}
          {!showOverloadCard &&
            (resolvedOverloadReport.runtime.metrics?.slowRoutes?.length ?? 0) >
              0 && (
              <Card title={overloadCopy.slowRoutesTitle}>
                <SlowRoutesTable
                  routes={resolvedOverloadReport.runtime.metrics!.slowRoutes!}
                  copy={overloadCopy}
                />
              </Card>
            )}
          <DaemonPerfSummaryCard
            perf={resolvedOverloadReport.runtime.perf ?? report.runtime.perf}
          />
          <DaemonModelPerformanceSection client={modelPerfClient} />
          <MetricsCharts
            series={report.runtime.metrics?.series ?? []}
            requestedGroup={metricsGroupRequest}
          />
        </div>
      )}

      {/* Contain a crash in the detail sections (e.g. a partial detail=full
          payload) to this region so the healthy summary cards above stay live,
          rather than letting the outer boundary replace the whole dialog. */}
      {activeTab === 'diagnostics' && (
        <div
          role="tabpanel"
          id="daemon-tabpanel-diagnostics"
          aria-labelledby="daemon-tab-diagnostics"
          tabIndex={0}
        >
          <ErrorBoundary
            label="daemon-status-detail"
            fallback={
              <div className={styles.empty}>{t('daemon.details.failed')}</div>
            }
          >
            <div className={styles.diagnosticsPanel}>
              {/* Outside the full-only gate on purpose: `logHealth`/`logMode`
                  ship in the summary, and a degraded daemon is exactly when the
                  detail=full fetch times out. Gating this card on `full` left
                  the operator at "Failed to load diagnostics" after the summary
                  issue told them to inspect full status. Full-only rows keep
                  their own undefined guards. */}
              <div
                className={styles.diagnosticsSection}
                data-daemon-section="logs"
              >
                <LogsAndStartupCard
                  daemon={logsDaemon}
                  detailDaemon={fullReport?.daemon}
                />
                <DaemonLogsViewerCard client={logsClient} />
              </div>
              {fullReport?.full && fullTargetMatchesSelection ? (
                <DaemonStatusDiagnosticsDetail
                  report={fullReport}
                  workspaceSwitch={diagnosticsWorkspaceSwitch}
                  currentSessionId={currentSessionId}
                  onOpenSession={onOpenSession}
                  onCancelSession={handleCancelSession}
                  onReleaseSession={handleReleaseSession}
                  requestedSessionFilter={sessionFilterRequest}
                />
              ) : diagnosticsWorkspaceSwitch ? (
                <Card
                  title={t('daemon.full.workspace.title')}
                  dataSection="workspace"
                >
                  {diagnosticsWorkspaceSwitch}
                </Card>
              ) : full.loading ? (
                <div className={styles.empty}>
                  {t('daemon.details.loading')}
                </div>
              ) : full.error ? (
                <div className={styles.empty}>
                  {t('daemon.details.failed')}: {full.error.message}
                </div>
              ) : (
                // Fetch resolved but the daemon omitted the `full` section —
                // don't hang on the loading placeholder forever.
                <div className={styles.empty}>{t('daemon.details.failed')}</div>
              )}
            </div>
          </ErrorBoundary>
        </div>
      )}
    </div>
  );
}

// A malformed or partial daemon response — most likely exactly when the daemon
// is sick and this dashboard is most needed — must not white-screen the whole
// web shell. Contain any render throw to the dialog; the function-form fallback
// surfaces the actual render error (distinct from a network failure). Because
// the parent only mounts the dialog while open, closing and re-opening remounts
// the boundary, so a transient bad payload recovers on the next open.
export function DaemonStatusDialog({
  onChangeTarget = navigateToDaemon,
  initialTab,
  tabRequestKey,
  overloadHint,
  overloadHintSource,
  onSummarySync,
  onManagedLocalOpsSync,
  onPollingActiveChange,
  onOpenDaemonSettings,
  onOpenSession,
  onOpenWorktrees,
  currentSessionId,
  usageWorkspaceCwd,
  managedLocalOpsEnabled,
}: {
  onChangeTarget?: (daemonOrigin: string, token?: string) => boolean | void;
  initialTab?: DaemonTab;
  tabRequestKey?: number;
  overloadHint?: string;
  overloadHintSource?: 'poll' | 'refusal';
  onSummarySync?: (update: DaemonHealthSyncUpdate) => void;
  onManagedLocalOpsSync?: (update: ManagedLocalOpsSyncUpdate) => void;
  onPollingActiveChange?: (active: boolean) => void;
  onOpenDaemonSettings?: () => void;
  onOpenSession?: (sessionId: string, workspaceCwd?: string) => void;
  onOpenWorktrees?: () => void;
  currentSessionId?: string;
  usageWorkspaceCwd?: string;
  managedLocalOpsEnabled?: boolean;
} = {}) {
  const { t } = useI18n();
  return (
    <ErrorBoundary
      label="daemon-status"
      fallback={(error) => (
        <div className={styles.dialog}>
          <div className={styles.empty}>
            {t('daemon.loadFailed')}: {error.message}
          </div>
        </div>
      )}
    >
      <DaemonStatusDialogInner
        onChangeTarget={onChangeTarget}
        initialTab={initialTab}
        tabRequestKey={tabRequestKey}
        overloadHint={overloadHint}
        overloadHintSource={overloadHintSource}
        onSummarySync={onSummarySync}
        onManagedLocalOpsSync={onManagedLocalOpsSync}
        onPollingActiveChange={onPollingActiveChange}
        onOpenDaemonSettings={onOpenDaemonSettings}
        onOpenSession={onOpenSession}
        onOpenWorktrees={onOpenWorktrees}
        currentSessionId={currentSessionId}
        usageWorkspaceCwd={usageWorkspaceCwd}
        managedLocalOpsEnabled={managedLocalOpsEnabled}
      />
    </ErrorBoundary>
  );
}

export function DaemonConnectionsSettings({
  onChangeTarget = navigateToDaemon,
  onAddConnection = startRemoteConnectionAdd,
  onOpenDaemonSettings,
}: {
  onChangeTarget?: (daemonOrigin: string, token?: string) => boolean | void;
  onAddConnection?: (daemonOrigin: string, token?: string) => boolean | void;
  onOpenDaemonSettings?: () => void;
} = {}) {
  const { t } = useI18n();
  return (
    <ErrorBoundary
      label="daemon-connections"
      fallback={(error) => (
        <div className={styles.empty}>
          {t('daemon.loadFailed')}: {error.message}
        </div>
      )}
    >
      <DaemonStatusDialogInner
        connectionsOnly
        onChangeTarget={onChangeTarget}
        onAddConnection={onAddConnection}
        onOpenDaemonSettings={onOpenDaemonSettings}
      />
    </ErrorBoundary>
  );
}
