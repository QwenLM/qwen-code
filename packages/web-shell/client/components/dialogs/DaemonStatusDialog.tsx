import { createDaemonRestRequest } from '../../daemon/rest-request.js';
import { useDaemonAvailability } from '../../daemon/availability-context.js';
import {
  useCallback,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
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
  type DaemonStatusReportSection,
} from '@qwen-code/web-shell/daemon-react-sdk';
import {
  getAllowedDaemonOrigin,
  getDaemonToken,
  isDaemonMixedContent,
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
import { RemoteAccessSettingsCard } from '../RemoteAccessSettingsCard';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import { Label } from '../ui/label';
import { MachineText } from '../ui/machine-text';
import { Popover, PopoverAnchor, PopoverContent } from '../ui/popover';
import {
  SvgLineChart,
  formatTimeSpan,
  useOutsideTapDismiss,
  type ChartInteractionMode,
  type ChartSeries,
} from './SvgLineChart';
import { UsageDashboardTab } from './UsageDashboardTab';
import {
  formatOverloadDiagnosticsText,
  getDaemonOverloadCopy,
  resolveOverloadReasonCopy,
  type DaemonOverloadCopy,
} from './daemon-overload-copy';
import { formatDiskRuntimeValue, getDaemonDiskCopy } from './daemon-disk-copy';
import { DiskSpaceDiagnosticsCard } from './DiskSpaceDiagnosticsCard';
import styles from './DaemonStatusDialog.module.css';
import { TriangleAlertIcon, XIcon } from 'lucide-react';

// The cheap in-memory summary is polled continuously; the expensive detail
// (per-session, workspace diagnostics, auth — the daemon may spawn the ACP
// child and aggregate several diagnostic surfaces to build it) is fetched only
// on open and on an explicit refresh, so parking the dialog open never rehits
// that path. Both surface as one dashboard: the summary/full split is a daemon
// cost boundary, not something the operator should have to think about.
const REFRESH_INTERVAL_MS = 5000;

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
  'rate_limit_hits',
  'channel_worker_exited',
  'channel_worker_partial_connect',
  'channel_restore_failed',
  'daemon_log_degraded',
  'daemon_memory_pressure',
  'daemon_disk_low',
  'daemon_disk_critical',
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

function formatUptime(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const days = Math.floor(totalSeconds / 86400);
  const hours = Math.floor((totalSeconds % 86400) / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (days > 0) return `${days}d ${hours}h ${minutes}m`;
  if (hours > 0) return `${hours}h ${minutes}m ${seconds}s`;
  if (minutes > 0) return `${minutes}m ${seconds}s`;
  return `${seconds}s`;
}

function formatDurationMs(ms: number): string {
  ms = Math.max(0, ms); // clamp clock-skew negatives to a "0ms" contract
  if (ms >= 60_000) return formatUptime(ms);
  if (ms >= 1000) return `${(ms / 1000).toFixed(ms % 1000 === 0 ? 0 : 1)}s`;
  return `${ms}ms`;
}

function formatBytes(bytes: number): string {
  // Adaptive unit: sub-MB windows (idle-pipe keep-alive traffic) would read a
  // misleading "0.0 MB", so drop to KB/B and show a nonzero value. RSS/heap are
  // always ≥ 1 MB, so those charts stay in MB/GB unchanged.
  const kb = bytes / 1024;
  if (kb < 1) return `${Math.round(bytes)} B`;
  const mb = kb / 1024;
  if (mb < 1) return `${kb.toFixed(kb < 10 ? 1 : 0)} KB`;
  return mb >= 1024 ? `${(mb / 1024).toFixed(2)} GB` : `${mb.toFixed(1)} MB`;
}

// Compact counts for chart peaks/current values: thousands collapse to "12.3k"
// so token burn and request counts stay legible in the narrow legend.
function formatCount(value: number): string {
  const n = Math.round(value);
  if (n >= 10_000) {
    return `${(n / 1000).toFixed(n % 1000 === 0 ? 0 : 1)}k`;
  }
  return n.toLocaleString();
}

function formatPercent(value: number): string {
  return `${value.toFixed(value >= 100 || value === 0 ? 0 : 1)}%`;
}

function channelWorkerState(
  worker: DaemonStatusReport['runtime']['channelWorker'],
): string {
  if (worker.exitCode != null) {
    return `${worker.state} (exit ${worker.exitCode})`;
  }
  if (worker.signal) return `${worker.state} (${worker.signal})`;
  return worker.state;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

interface WorkspaceProblemCell {
  label: string;
  status: 'warning' | 'error';
  message?: string;
}

// A section's status is the worst of its individual checks, but the summary
// chips only carry counts — so a "warning preflight" reads as opaque. Pull the
// individual warning/error entries out of the raw section data so the dashboard
// can say *what* is wrong (e.g. "auth: No auth method configured"). Section
// payloads differ but consistently carry status cells under these keys.
const SECTION_CELL_KEYS = [
  'cells',
  'servers',
  'errors',
  'skills',
  'tools',
  'providers',
  'hooks',
  'extensions',
  'budgets',
] as const;

function extractProblemCells(data: unknown): WorkspaceProblemCell[] {
  if (!isRecord(data)) return [];
  const problems: WorkspaceProblemCell[] = [];
  for (const key of SECTION_CELL_KEYS) {
    const arr = data[key];
    if (!Array.isArray(arr)) continue;
    for (const item of arr) {
      if (!isRecord(item)) continue;
      const status = item['status'];
      if (status !== 'warning' && status !== 'error') continue;
      const label = String(
        item['kind'] ?? item['name'] ?? item['serverName'] ?? key,
      );
      const message =
        typeof item['error'] === 'string'
          ? item['error']
          : typeof item['hint'] === 'string'
            ? item['hint']
            : undefined;
      problems.push({ label, status, message });
    }
  }
  return problems;
}

function levelClass(
  level: DaemonStatusReportLevel | 'unavailable',
): string | undefined {
  switch (level) {
    case 'ok':
      return styles.levelOk;
    case 'warning':
      return styles.levelWarning;
    case 'error':
      return styles.levelError;
    default:
      return styles.levelUnavailable;
  }
}

function Row({ label, value }: { label: string; value: ReactNode }) {
  return (
    <div className={styles.row}>
      <span className={styles.rowLabel}>{label}</span>
      <span className={styles.rowValue}>{value}</span>
    </div>
  );
}

const INFO_HINT_CLOSE_DELAY_MS = 120;

// Self-documenting metric: an ⓘ affordance next to a chart title whose click /
// tap toggles a portaled explanation bubble (and desktop mouse hover previews
// it). Portal positioning via `PopoverContent` (`useWebShellPortalRoot()` +
// Floating UI collision shift) prevents right-edge clipping on narrow mobile
// viewports, while keeping the trigger button a sibling of `<h3>` so the
// heading's accessible name stays clean.
function InfoHint({ text }: { text: string }) {
  const [clickOpen, setClickOpen] = useState(false);
  const [hoverOpen, setHoverOpen] = useState(false);
  const open = clickOpen || hoverOpen;
  const contentId = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );

  const cancelHoverClose = useCallback(() => {
    if (closeTimerRef.current !== undefined) {
      clearTimeout(closeTimerRef.current);
      closeTimerRef.current = undefined;
    }
  }, []);

  const scheduleHoverClose = useCallback(() => {
    cancelHoverClose();
    closeTimerRef.current = setTimeout(() => {
      closeTimerRef.current = undefined;
      setHoverOpen(false);
    }, INFO_HINT_CLOSE_DELAY_MS);
  }, [cancelHoverClose]);

  useEffect(() => cancelHoverClose, [cancelHoverClose]);

  const closeAll = useCallback(() => {
    cancelHoverClose();
    setClickOpen(false);
    setHoverOpen(false);
  }, [cancelHoverClose]);

  return (
    <Popover
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) closeAll();
      }}
    >
      <span
        className={styles.infoHint}
        onPointerEnter={(e) => {
          if (e.pointerType === 'touch') return;
          cancelHoverClose();
          setHoverOpen(true);
        }}
        onPointerLeave={(e) => {
          if (e.pointerType === 'touch') return;
          scheduleHoverClose();
        }}
      >
        <PopoverAnchor asChild>
          <button
            ref={triggerRef}
            type="button"
            className={styles.infoHintButton}
            aria-label={text}
            aria-expanded={open}
            aria-controls={open ? contentId : undefined}
            data-info-hint-trigger=""
            onClick={() => {
              cancelHoverClose();
              setClickOpen((prev) => !prev);
              setHoverOpen(false);
            }}
          >
            <span aria-hidden="true">ⓘ</span>
          </button>
        </PopoverAnchor>
      </span>
      <PopoverContent
        id={contentId}
        side="bottom"
        align="start"
        sideOffset={6}
        collisionPadding={8}
        className={styles.infoHintPopover}
        data-info-hint-popover=""
        data-info-hint-hover-only={open && !clickOpen ? '' : undefined}
        onOpenAutoFocus={(e) => e.preventDefault()}
        onCloseAutoFocus={(e) => e.preventDefault()}
        onPointerDownOutside={(e) => {
          // Let the trigger button's own onClick handle toggling closed.
          if (
            e.target instanceof Node &&
            triggerRef.current?.contains(e.target)
          ) {
            e.preventDefault();
          }
        }}
        onFocusOutside={(e) => {
          if (
            e.target instanceof Node &&
            triggerRef.current?.contains(e.target)
          ) {
            e.preventDefault();
          }
        }}
        onPointerEnter={(e) => {
          if (e.pointerType === 'touch') return;
          cancelHoverClose();
        }}
        onPointerLeave={(e) => {
          if (e.pointerType === 'touch') return;
          scheduleHoverClose();
        }}
      >
        {text}
      </PopoverContent>
    </Popover>
  );
}

function Card({
  title,
  help,
  children,
}: {
  title: string;
  help?: string;
  children: ReactNode;
}) {
  return (
    <section className={styles.card}>
      {/* Keep the ⓘ a SIBLING of the heading, not a child: the accessible-name
          algorithm folds a descendant button's `aria-label` (the whole help
          sentence) into the heading name, so a nested hint would make screen
          readers announce "Model API health Each failed attempt = 1 error…"
          in the heading rotor. The flex header preserves the visual inline
          layout. Cards without help keep the bare heading. */}
      {help ? (
        <div className={styles.cardHeader}>
          <h3 className={styles.cardTitle}>{title}</h3>
          <InfoHint text={help} />
        </div>
      ) : (
        <h3 className={styles.cardTitle}>{title}</h3>
      )}
      {children}
    </section>
  );
}

function WorkspaceSectionRow({
  name,
  section,
}: {
  name: string;
  section: DaemonStatusReportSection;
}) {
  const { t } = useI18n();
  const summaryEntries = Object.entries(section.summary ?? {});
  const problemCells = extractProblemCells(section.data);
  return (
    <div className={styles.workspaceRow}>
      <div className={styles.workspaceRowHead}>
        <span className={`${styles.badge} ${levelClass(section.status)}`}>
          {t(`daemon.level.${section.status}`)}
        </span>
        <span className={styles.workspaceName}>{name}</span>
        <span className={styles.workspaceDuration}>
          {formatDurationMs(section.durationMs)}
        </span>
      </div>
      {section.error && (
        <div className={styles.workspaceError}>{section.error.message}</div>
      )}
      {/* Name the individual checks that pushed this section to warning/error,
          so the badge is self-explanatory. */}
      {problemCells.map((cell, index) => (
        <div key={`${cell.label}-${index}`} className={styles.workspaceCell}>
          <span className={`${styles.badge} ${levelClass(cell.status)}`}>
            {t(`daemon.level.${cell.status}`)}
          </span>
          <span className={styles.workspaceCellLabel}>{cell.label}</span>
          {cell.message && (
            <span className={styles.workspaceCellMessage}>{cell.message}</span>
          )}
        </div>
      ))}
      {summaryEntries.length > 0 && (
        <div className={styles.workspaceSummary}>
          {summaryEntries.map(([key, value]) => (
            <span key={key} className={styles.summaryChip}>
              {key}: {value === null ? t('common.na') : String(value)}
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

function FullDetail({ report }: { report: DaemonStatusReport }) {
  const { t } = useI18n();
  const full = report.full;
  if (!full) return null;
  const workspaceEntries = Object.entries(full.workspace).sort(([a], [b]) =>
    a.localeCompare(b),
  );
  return (
    <>
      <Card title={t('daemon.full.sessions.title')}>
        {full.sessions.length === 0 ? (
          <div className={styles.empty}>{t('daemon.full.sessions.empty')}</div>
        ) : (
          full.sessions.map((session) => (
            <div key={session.sessionId} className={styles.sessionRow}>
              <div className={styles.sessionName}>
                {session.displayName || session.sessionId}
              </div>
              <div className={styles.sessionMeta}>
                <span>
                  {t('common.clients', { count: session.clientCount })}
                </span>
                <span>
                  {t('daemon.full.session.pendingPrompts', {
                    count: session.pendingPromptCount,
                  })}
                </span>
                <span>
                  {t('daemon.full.session.pendingPermissions', {
                    count: session.pendingPermissionCount,
                  })}
                </span>
                {session.hasActivePrompt && (
                  <span className={styles.activePrompt}>
                    {t('daemon.full.session.prompting')}
                  </span>
                )}
              </div>
            </div>
          ))
        )}
      </Card>
      <Card title={t('daemon.full.workspace.title')}>
        {workspaceEntries.length === 0 ? (
          <div className={styles.empty}>{t('daemon.full.workspace.empty')}</div>
        ) : (
          workspaceEntries.map(([name, section]) => (
            <WorkspaceSectionRow key={name} name={name} section={section} />
          ))
        )}
      </Card>
      <Card title={t('daemon.full.auth.title')}>
        <Row
          label={t('daemon.full.auth.providers')}
          value={
            full.auth.supportedDeviceFlowProviders.join(', ') ||
            t('daemon.none')
          }
        />
        <Row
          label={t('daemon.full.auth.pending')}
          value={full.auth.pendingDeviceFlowCount}
        />
        <Row
          label={t('daemon.full.acp.title')}
          value={full.acpConnections.length}
        />
      </Card>
    </>
  );
}

interface MetricsChartSelection {
  index: number;
  sourceId: string;
  mode: ChartInteractionMode;
  timestamp?: number;
}

// Bottleneck-analysis dashboard: the daemon samples load, throughput, latency,
// resource pressure, and token burn into one time-bucketed series, so these
// charts share an x-axis. Lining up "N tasks running at once" (concurrency)
// against event-loop lag, queue wait, memory, and API latency shows *where* a
// busy daemon is actually stalling.
function MetricsCharts({ series }: { series: DaemonMetricsSeriesBucket[] }) {
  const { t } = useI18n();
  const [selection, setSelection] = useState<MetricsChartSelection | null>(
    null,
  );
  const syncBarRef = useRef<HTMLDivElement>(null);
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
    if (selection?.mode === 'pin' && resolvedIndex === null) {
      setSelection(null);
    }
  }, [selection, resolvedIndex]);

  // Dismiss a touch-pinned crosshair on an outside tap/click or Escape, while
  // letting the user scroll vertically through all 12 charts without losing the
  // locked timestamp.
  useOutsideTapDismiss(
    isPinned,
    (target) =>
      target instanceof Element &&
      // The timeline bar is part of the comparison UI: treating its Clear
      // button as "outside" would dismiss (and unmount it) in the document
      // capture phase, before its own click handler can hand focus over.
      Boolean(
        target.closest('[data-chart-interactive],[data-metrics-sync-bar]'),
      ),
    () => setSelection(null),
  );

  if (series.length === 0) {
    return (
      <Card title={t('daemon.charts.title')}>
        <div className={styles.empty}>{t('daemon.charts.empty')}</div>
      </Card>
    );
  }
  const col = (pick: (b: DaemonMetricsSeriesBucket) => number): number[] =>
    series.map(pick);
  // Bucket timestamps drive the hover tooltip, x-axis ticks, and sync bar.
  const times = series.map((b) => b.t);
  const firstTime = times[0];
  const lastTime = times[times.length - 1];
  const windowSpan =
    times.length > 1 && firstTime !== undefined && lastTime !== undefined
      ? formatTimeSpan(lastTime - firstTime)
      : '';
  const activeTimestamp =
    resolvedIndex !== null ? series[resolvedIndex]?.t : undefined;

  const handleChartActiveChange = (
    chartId: string,
    index: number | null,
    mode: ChartInteractionMode = 'hover',
  ) => {
    if (index === null) {
      setSelection((prev) => {
        if (!prev) return null;
        if (
          mode === 'hover' &&
          (prev.mode === 'pin' || prev.sourceId !== chartId)
        ) {
          return prev;
        }
        return null;
      });
      return;
    }
    setSelection((prev) => {
      // Keep the previous object when nothing observable changed so a hover
      // sweep does not re-render (and re-path) all 12 charts.
      if (
        prev &&
        prev.index === index &&
        prev.mode === mode &&
        prev.sourceId === chartId
      ) {
        return prev;
      }
      return { index, sourceId: chartId, mode, timestamp: series[index]?.t };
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

  const chart = (
    titleKey: string,
    format: (v: number) => string,
    lines: ChartSeries[],
    helpKey: string,
  ): ReactNode => (
    <Card title={t(titleKey)} help={t(helpKey)}>
      <SvgLineChart
        series={lines}
        timestamps={times}
        format={format}
        ariaLabel={t(titleKey)}
        peakLabel={t('daemon.charts.peak')}
        syncedIndex={resolvedIndex}
        syncedPinned={isPinned}
        showTooltip={selection?.sourceId === titleKey}
        onActiveIndexChange={(idx, mode) =>
          handleChartActiveChange(titleKey, idx, mode)
        }
      />
    </Card>
  );
  return (
    <div className={styles.metricsChartsWrap}>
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
                onClick={() => {
                  setSelection(null);
                  // This button unmounts with the pin, and Chromium resets focus
                  // to <body> only after the activating task finishes, so hand
                  // focus to the surviving bar on the next task.
                  window.setTimeout(() => syncBarRef.current?.focus(), 0);
                }}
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
        className={`${styles.grid} ${styles.chartsGrid}`}
        onPointerLeave={handleGridPointerLeave}
      >
        {chart(
          'daemon.charts.concurrency',
          formatCount,
          [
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
          'daemon.charts.concurrency.help',
        )}
        {chart(
          'daemon.charts.requests',
          formatCount,
          [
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
          'daemon.charts.requests.help',
        )}
        {chart(
          'daemon.charts.apiLatency',
          formatDurationMs,
          [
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
          'daemon.charts.apiLatency.help',
        )}
        {chart(
          'daemon.charts.llmLatency',
          formatDurationMs,
          [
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
          'daemon.charts.llmLatency.help',
        )}
        {/* Model API health: provider-side errors vs. the automatic retries that
          absorb them. `?? 0` guards a report from a daemon predating these
          fields (older daemon, newer web shell) so the chart reads clean zero
          rather than gapping. */}
        {chart(
          'daemon.charts.apiHealth',
          formatCount,
          [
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
          'daemon.charts.apiHealth.help',
        )}
        {chart(
          'daemon.charts.promptLatency',
          formatDurationMs,
          [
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
          'daemon.charts.promptLatency.help',
        )}
        {chart(
          'daemon.charts.eventLoop',
          formatDurationMs,
          [
            {
              label: t('daemon.charts.eventLoopLag'),
              values: col((b) => b.eventLoopLagP99Ms),
              color: 'var(--error-color)',
            },
          ],
          'daemon.charts.eventLoop.help',
        )}
        {chart(
          'daemon.charts.cpu',
          formatPercent,
          [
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
          'daemon.charts.cpu.help',
        )}
        {chart(
          'daemon.charts.memory',
          formatBytes,
          [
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
          'daemon.charts.memory.help',
        )}
        {chart(
          'daemon.charts.pipe',
          formatBytes,
          [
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
          'daemon.charts.pipe.help',
        )}
        {chart(
          'daemon.charts.connections',
          formatCount,
          [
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
          'daemon.charts.connections.help',
        )}
        {chart(
          'daemon.charts.tokens',
          formatCount,
          [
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
          'daemon.charts.tokens.help',
        )}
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
}: {
  onChangeTarget: (daemonOrigin: string, token?: string) => boolean | void;
  onAddConnection?: (daemonOrigin: string, token?: string) => boolean | void;
  connectionsOnly?: boolean;
  initialTab?: DaemonTab;
  tabRequestKey?: number;
  overloadHint?: string;
  overloadHintSource?: 'poll' | 'refusal';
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
  // The strip scrolls horizontally with its scrollbar hidden, so a selected tab
  // outside the viewport is unreachable by mouse and invisible on a
  // programmatic open. Scroll it in without touching focus: the tablist uses a
  // roving tabindex and `selectTabAndFocus` owns focus.
  useEffect(() => {
    const index = DAEMON_TABS.findIndex((tab) => tab.id === activeTab);
    tabRefs.current[index]?.scrollIntoView?.({
      block: 'nearest',
      inline: 'nearest',
    });
  }, [activeTab]);
  const overloadCopy = getDaemonOverloadCopy(language);
  // WAI-ARIA tabs keyboard support: roving tabindex (only the active tab is in
  // the tab order) + Arrow/Home/End moving focus and selection across the
  // tablist, so keyboard-only users can switch tabs without tabbing through all
  // the panel content in between.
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
  // Two independent fetches: the summary drives the always-live top cards and
  // rides the auto-refresh interval; the full report backs the detail sections
  // and is only pulled on open (autoLoad) and on manual refresh.
  const summary = useStatusReport({
    autoLoad: !connectionsOnly,
    detail: 'summary',
  });
  const full = useStatusReport({
    autoLoad: !connectionsOnly,
    detail: 'full',
  });
  const workspaceActions = useWorkspaceActions();
  // `reload` is a stable callback; depend on it (not the hook object, which is
  // a fresh spread each render) so the poll interval is installed once rather
  // than torn down and reinstalled on every data update.
  const summaryReload = summary.reload;
  const fullReload = full.reload;

  // Skip a tick when the tab is backgrounded (matching the sidebar poll) or
  // when the previous poll is still outstanding: useDaemonResource discards
  // stale completions but does not abort, and the client timeout is 30s, so a
  // degraded daemon could otherwise accumulate overlapping calls.
  const summaryPollInFlightRef = useRef(false);
  useEffect(() => {
    if (connectionsOnly) return undefined;
    const timer = window.setInterval(() => {
      if (document.hidden || summaryPollInFlightRef.current) return;
      summaryPollInFlightRef.current = true;
      void summaryReload().finally(() => {
        summaryPollInFlightRef.current = false;
      });
    }, REFRESH_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [connectionsOnly, summaryReload]);

  const refreshAll = useCallback(() => {
    void summaryReload();
    void fullReload();
  }, [summaryReload, fullReload]);

  // Prefer the continuously-refreshed summary for the top cards; fall back to
  // the full report so the dashboard still renders if only that has landed.
  const report = summary.report ?? full.report;
  const fullReport = full.report;
  const loading = summary.loading || full.loading;
  const availability = useDaemonAvailability();
  const unavailable = availability !== 'available';

  // Warm the usage aggregate in the background as soon as the dialog opens so
  // the first click on the Usage tab doesn't pay the cold transcript-replay
  // latency. Fire-and-forget: the daemon route coalesces this with the tab's
  // own load and caches the records, and a prefetch failure is harmless (the
  // tab retries on mount). Range-independent on the server, so `today` is fine.
  useEffect(() => {
    if (connectionsOnly || availability !== 'available') return;
    void workspaceActions
      .loadUsageDashboard({ range: 'today' })
      .catch(() => {});
  }, [connectionsOnly, availability, workspaceActions]);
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
  const connectionCard = (
    <Card title={t('daemon.connection.title')}>
      <Row label={t('daemon.connection.target')} value={workspace.baseUrl} />
      <Row
        label={t('daemon.connection.state')}
        value={
          connectionFailed
            ? t('daemon.connection.status.error')
            : t(CONNECTION_STATUS_KEYS[workspace.status])
        }
      />
      {standalone && savedConnectionList}
      {standalone && (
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
            const timeout = window.setTimeout(() => controller.abort(), 10_000);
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
      )}
    </Card>
  );

  if (connectionsOnly) {
    return (
      <div className={styles.dialog}>
        <RemoteAccessSettingsCard />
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

  const { daemon, runtime, security, limits, capabilities } = report;
  // Pick the fresher overload source between summary and full: compare
  // timestamps first so a failed poll retaining a strictly newer summary
  // payload never gets overridden by an older full report (R2-1 / R3-1).
  const summaryReport = summary.report;
  const summaryTs = summaryReport ? Date.parse(summaryReport.generatedAt) : NaN;
  const fullTs = fullReport ? Date.parse(fullReport.generatedAt) : NaN;
  const summaryStrictlyFresher =
    Number.isFinite(fullTs) && Number.isFinite(summaryTs) && summaryTs > fullTs;
  const fullStrictlyFresher =
    Number.isFinite(fullTs) && Number.isFinite(summaryTs) && fullTs > summaryTs;
  const fullFresherThanSummary =
    fullReport !== undefined &&
    (!summaryReport ||
      fullStrictlyFresher ||
      (!summaryStrictlyFresher && Boolean(summary.error)));
  const overloadReport = fullFresherThanSummary ? fullReport : report;
  const liveLoadAdmission = overloadReport.runtime.loadAdmission;
  const liveDiskSpace = overloadReport.runtime.diskSpace;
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
    overloadReport === rollupReport ||
    (Number.isFinite(summaryTs) &&
      Number.isFinite(rollupTs) &&
      (summaryStrictlyFresher || (!summary.error && summaryTs >= rollupTs)));
  const hadStaleOverloadIssue =
    liveLoadAdmission?.overloaded === false &&
    overloadSourceAtLeastAsFreshAsRollup &&
    rollupReport.issues.some((issue) => issue.code === 'system_overloaded');
  const hadStaleDiskIssue =
    liveDiskSpace?.enabled === true &&
    liveDiskSpace.level === 'ok' &&
    overloadSourceAtLeastAsFreshAsRollup &&
    rollupReport.issues.some((issue) => isDiskIssueCode(issue.code));
  // Suppress the duplicate raw English `system_overloaded` and `daemon_disk_*`
  // rows whenever either recovery made them stale or their localized diagnostic
  // cards already account for them directly above (R2-13). When the fresher
  // summary report (`overloadReport !== rollupReport`) reports live runtime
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
    if (
      (hadStaleDiskIssue || showDiskSpaceCard) &&
      isDiskIssueCode(issue.code)
    ) {
      return false;
    }
    return true;
  });
  const displayedIssues = (() => {
    // An empty fresher summary means every runtime issue resolved, so the
    // replacement still has to run — returning the rollup rows here would
    // resurrect the stale counts (R9-1).
    if (overloadReport === rollupReport) {
      return baseDisplayedIssues;
    }
    return [
      ...baseDisplayedIssues.filter(
        (issue) => !SUMMARY_REDERIVED_ISSUE_CODES.has(issue.code),
      ),
      ...overloadReport.issues.filter(
        (issue) =>
          issue.code !== 'system_overloaded' &&
          !(showDiskSpaceCard && isDiskIssueCode(issue.code)),
      ),
    ];
  })();
  const liveDiskCritical = Boolean(
    liveDiskSpace?.enabled && liveDiskSpace.level === 'critical',
  );
  // Combine full-report status with live overload/hint/disk transitions and any
  // live issues reported by the fresher summary so the toolbar badge never
  // contradicts the diagnostics cards, issues list, or runtime rows.
  const effectiveStatus: DaemonStatusReportLevel =
    overloadReport !== rollupReport
      ? liveDiskCritical ||
        displayedIssues.some((issue) => issue.severity === 'error') ||
        overloadReport.status === 'error'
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
  const acp = runtime.transport.acp;
  const rateRejected = Object.values(
    runtime.rateLimit.rejectedSinceStart,
  ).reduce((sum, count) => sum + count, 0);
  const limitValue = (value: number | null) =>
    value === null ? t('daemon.limits.unlimited') : value;

  return (
    <div className={styles.dialog}>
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
            onClick={refreshAll}
            disabled={loading}
          >
            {t('daemon.refresh')}
          </button>
        </div>
      </div>

      {showOverloadCard && (
        <OverloadDiagnosticsCard
          report={overloadReport}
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
        />
      )}

      {displayedIssues.length > 0 && (
        <Card title={t('daemon.issues.title')}>
          {displayedIssues.map((issue, index) => (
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
              <span className={styles.issueMessage}>{issue.message}</span>
            </div>
          ))}
        </Card>
      )}

      <div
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
          className={styles.grid}
        >
          {connectionCard}
          <Card title={t('daemon.overview.title')}>
            {daemon.qwenCodeVersion && (
              <Row
                label={t('daemon.overview.version')}
                value={daemon.qwenCodeVersion}
              />
            )}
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

          <Card title={t('daemon.runtime.title')}>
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
            {/* Activity counters (daemons predating this omit the sub-object). */}
            {runtime.activity && (
              <>
                <Row
                  label={t('daemon.runtime.activePrompts')}
                  value={runtime.activity.activePrompts}
                />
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
            {/* Surface why a channel worker is unhealthy instead of leaving the
              operator with a bare "down" — these fields are already fetched. */}
            {runtime.channelWorker.enabled && (
              <>
                <Row
                  label={t('daemon.runtime.channelWorker')}
                  value={channelWorkerState(runtime.channelWorker)}
                />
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
              </>
            )}
            <Row
              label={t('daemon.runtime.memory')}
              value={`${formatBytes(runtime.process.rss)} / ${formatBytes(
                runtime.process.heapUsed,
              )}`}
            />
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
              </>
            ) : (
              <div className={styles.empty}>
                {t('daemon.transport.acpDisabled')}
              </div>
            )}
            <Row
              label={t('daemon.transport.rateLimitRejected')}
              value={
                runtime.rateLimit.enabled ? rateRejected : t('common.disabled')
              }
            />
          </Card>

          <Card title={t('daemon.security.title')}>
            <Row
              label={t('daemon.security.token')}
              value={
                security.tokenConfigured
                  ? t('daemon.security.configured')
                  : t('daemon.security.notConfigured')
              }
            />
            <Row
              label={t('daemon.security.requireAuth')}
              value={
                security.requireAuth
                  ? t('common.enabled')
                  : t('common.disabled')
              }
            />
            <Row
              label={t('daemon.security.loopback')}
              value={
                security.loopbackBind
                  ? t('common.enabled')
                  : t('common.disabled')
              }
            />
            <Row
              label={t('daemon.security.allowOrigin')}
              value={security.allowOriginMode}
            />
            <Row
              label={t('daemon.security.shell')}
              value={
                security.sessionShellCommandEnabled
                  ? t('common.enabled')
                  : t('common.disabled')
              }
            />
          </Card>

          <Card title={t('daemon.limits.title')}>
            <Row
              label={t('daemon.limits.maxSessions')}
              value={limitValue(limits.maxSessions)}
            />
            <Row
              label={t('daemon.limits.maxPendingPrompts')}
              value={limitValue(limits.maxPendingPromptsPerSession)}
            />
            <Row
              label={t('daemon.limits.maxConnections')}
              value={limitValue(limits.listenerMaxConnections)}
            />
            <Row
              label={t('daemon.limits.eventRing')}
              value={limits.eventRingSize}
            />
            <Row
              label={t('daemon.limits.promptDeadline')}
              value={
                limits.promptDeadlineMs === null
                  ? t('daemon.limits.unlimited')
                  : formatDurationMs(limits.promptDeadlineMs)
              }
            />
            <Row
              label={t('daemon.limits.sessionIdle')}
              value={formatDurationMs(limits.sessionIdleTimeoutMs)}
            />
          </Card>

          <Card
            title={
              capabilities.features.length
                ? t('daemon.capabilities.titleCount', {
                    count: capabilities.features.length,
                  })
                : t('daemon.capabilities.title')
            }
          >
            {capabilities.features.length === 0 ? (
              <span className={styles.empty}>{t('daemon.none')}</span>
            ) : (
              <div className={styles.featureChips}>
                {[...capabilities.features].sort().map((feature) => (
                  <span key={feature} className={styles.featureChip}>
                    {feature}
                  </span>
                ))}
              </div>
            )}
          </Card>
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
            <UsageDashboardTab />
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
          className={styles.metricsPanel}
        >
          {/* Same arbitrated source as the badge and the overload card: a
              stale summary must not leave this table showing its older
              hotspots when a newer full report exists (or the summary
              errored without being strictly newer), and a cached full must
              not shadow a fresher summary poll (#19110 A1). */}
          {!showOverloadCard &&
            (overloadReport.runtime.metrics?.slowRoutes?.length ?? 0) > 0 && (
              <Card title={overloadCopy.slowRoutesTitle}>
                <SlowRoutesTable
                  routes={overloadReport.runtime.metrics!.slowRoutes!}
                  copy={overloadCopy}
                />
              </Card>
            )}
          <MetricsCharts series={report.runtime.metrics?.series ?? []} />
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
            {fullReport?.full ? (
              <FullDetail report={fullReport} />
            ) : full.loading ? (
              <div className={styles.empty}>{t('daemon.details.loading')}</div>
            ) : full.error ? (
              <div className={styles.empty}>
                {t('daemon.details.failed')}: {full.error.message}
              </div>
            ) : (
              // Fetch resolved but the daemon omitted the `full` section — don't
              // hang on the loading placeholder forever.
              <div className={styles.empty}>{t('daemon.details.failed')}</div>
            )}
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
}: {
  onChangeTarget?: (daemonOrigin: string, token?: string) => boolean | void;
  initialTab?: DaemonTab;
  tabRequestKey?: number;
  overloadHint?: string;
  overloadHintSource?: 'poll' | 'refusal';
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
      />
    </ErrorBoundary>
  );
}

export function DaemonConnectionsSettings({
  onChangeTarget = navigateToDaemon,
  onAddConnection = startRemoteConnectionAdd,
}: {
  onChangeTarget?: (daemonOrigin: string, token?: string) => boolean | void;
  onAddConnection?: (daemonOrigin: string, token?: string) => boolean | void;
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
      />
    </ErrorBoundary>
  );
}
