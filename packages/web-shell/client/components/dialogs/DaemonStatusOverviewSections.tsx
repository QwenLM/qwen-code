/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useState } from 'react';
import { ChevronDownIcon, ChevronRightIcon } from 'lucide-react';
import type { DaemonStatusReport } from '@qwen-code/web-shell/daemon-react-sdk';
import { useI18n } from '../../i18n';
import {
  channelWorkerState,
  formatBytes,
  formatCount,
  formatDurationMs,
  formatMegabytes,
  formatPathTail,
  formatPressureRatio,
} from './daemon-status-format';
import { Card, Row, enumLabel } from './daemon-status-ui';
import {
  ChannelRecoveryAction,
  type ChannelRecoveryFeedback,
} from './daemon-ops/ChannelRecoveryAction';
import {
  WorkspaceRuntimeStopAction,
  type DaemonWorkspaceRuntimeStopClient,
} from './daemon-ops/WorkspaceRuntimeStopAction';
import {
  isChannelWorkerUnhealthy,
  resolveWorkerRecoveryTarget,
  type ChannelRecoveryTarget,
} from './daemon-ops/daemon-ops-model';
import styles from './DaemonStatusDialog.module.css';

const STANDARD_LISTENER_ORDER = [
  'primary',
  'local-control',
  'remote-access',
] as const;

function pressureBadgeClass(level: string, source: string): string {
  if (source === 'unknown') return styles.levelUnavailable;
  if (level === 'critical') return styles.levelError;
  if (level === 'hard' || level === 'soft') return styles.levelWarning;
  return styles.levelOk;
}

function workerBadgeClass(state: string): string {
  if (state === 'running') return styles.levelOk;
  if (state === 'exited' || state === 'failed') return styles.levelError;
  if (state === 'starting' || state === 'restarting') {
    return styles.levelWarning;
  }
  return styles.levelUnavailable;
}

export function MemoryPressureCard({
  processMemory,
  runtimeMemory,
  hostMemory,
  memoryLimits,
}: {
  processMemory: DaemonStatusReport['runtime']['process'];
  runtimeMemory?: DaemonStatusReport['runtime']['memory'];
  hostMemory?: DaemonStatusReport['runtime']['hostMemory'];
  memoryLimits?: DaemonStatusReport['limits']['memory'];
}) {
  const { t } = useI18n();
  if (runtimeMemory === undefined && !memoryLimits && !hostMemory?.enabled) {
    return null;
  }

  const pressure = runtimeMemory?.pressure;
  const treePressure = runtimeMemory?.treePressure;
  const children = runtimeMemory?.children;
  const childHeap = children?.heap ?? null;
  const childHeapPolicy = memoryLimits?.childHeap ?? null;

  const renderPressureValue = () => {
    if (!pressure) return null;
    const displayLevel = enumLabel(t, 'daemon.memory.pressure', pressure.level);
    const displaySource = enumLabel(t, 'daemon.memory.source', pressure.source);
    const displayMode = enumLabel(t, 'daemon.memory.mode', pressure.mode);

    return (
      <span className={styles.inlineValueGroup}>
        <span
          className={`${styles.badge} ${pressureBadgeClass(pressure.level, pressure.source)}`}
        >
          {displayLevel}
        </span>
        <span className={styles.mutedMeta}>
          {pressure.source === 'unknown'
            ? `${displaySource} · ${displayMode}`
            : `${formatPressureRatio(pressure.ratio)} · ${displaySource} · ${displayMode}`}
        </span>
      </span>
    );
  };

  const renderTreePressureValue = () => {
    if (!treePressure) return null;
    const displayLevel = enumLabel(
      t,
      'daemon.memory.pressure',
      treePressure.level,
    );
    const displaySource = enumLabel(
      t,
      'daemon.memory.source',
      treePressure.source,
    );
    const availableSource = enumLabel(
      t,
      'daemon.memory.availableSource',
      treePressure.availableMemorySource,
    );
    const breakdown = t('daemon.memory.treeBreakdown', {
      root: formatBytes(treePressure.rootRssBytes),
      children: formatBytes(treePressure.childrenRssBytes),
    });

    return (
      <span className={styles.inlineValueGroup} data-daemon-tree-pressure="">
        <span
          className={`${styles.badge} ${pressureBadgeClass(treePressure.level, treePressure.source)}`}
        >
          {displayLevel}
        </span>
        <span className={styles.mutedMeta}>
          {treePressure.source === 'unknown'
            ? displaySource
            : `${formatPressureRatio(treePressure.ratio)} · ${displaySource}`}
        </span>
        <span title={breakdown}>
          {`${formatBytes(treePressure.treeRssBytes)} (${availableSource})`}
        </span>
        <span className={styles.mutedMeta} data-daemon-tree-breakdown="">
          {`(${breakdown})`}
        </span>
      </span>
    );
  };

  const renderChildrenRss = () => {
    if (!runtimeMemory) return null;
    const active = runtimeMemory.activeAcpChildren;
    if (active === 0 && (!children || children.sampled === 0)) {
      return (
        <span className={styles.mutedMeta}>
          {t('daemon.memory.childrenNone')}
        </span>
      );
    }
    if (!children || children.sampled === 0) {
      return (
        <span className={styles.warningValue}>
          {t('daemon.memory.childrenNotSampled', { active })}
        </span>
      );
    }
    return (
      <span className={styles.inlineValueGroup}>
        <span>{formatBytes(children.rssBytes)}</span>
        <span className={styles.mutedMeta}>
          (
          {t('daemon.memory.sampledCoverage', {
            sampled: children.sampled,
            active,
          })}
          )
        </span>
      </span>
    );
  };

  return (
    <Card title={t('daemon.memory.title')} dataSection="memory">
      {hostMemory?.enabled && hostMemory.sampledAtMs > 0 && (
        <Row
          label={t('daemon.memory.hostMemory')}
          value={
            <span className={styles.inlineValueGroup}>
              {hostMemory.scope !== 'daemon_tree' && (
                <span
                  className={`${styles.badge} ${
                    hostMemory.level === 'critical'
                      ? styles.levelError
                      : hostMemory.level === 'warning'
                        ? styles.levelWarning
                        : styles.levelOk
                  }`}
                >
                  {`${Math.round(hostMemory.usedRatio * 100)}%`}
                </span>
              )}
              <span>
                {`${formatBytes(hostMemory.usedBytes)} / ${formatBytes(hostMemory.totalBytes)}`}
              </span>
              <span className={styles.mutedMeta}>
                {`(${enumLabel(t, 'daemon.memory.hostScope', hostMemory.scope)})`}
              </span>
            </span>
          }
          valueClassName={styles.wrapRowValue}
        />
      )}
      {pressure && (
        <Row
          label={t('daemon.memory.pressure')}
          value={renderPressureValue()}
        />
      )}
      {treePressure && (
        <>
          <Row
            label={t('daemon.memory.treePressure')}
            value={renderTreePressureValue()}
            valueClassName={styles.wrapRowValue}
          />
          {!treePressure.coverageComplete && (
            <div className={styles.subWarning} data-daemon-tree-partial="">
              {t('daemon.memory.treePartialCoverage', {
                sampled: treePressure.childrenSampled,
                active: treePressure.activeAcpChildren,
              })}
            </div>
          )}
        </>
      )}
      <Row
        label={t('daemon.memory.mainProcess')}
        value={`${formatBytes(processMemory.rss)} / ${formatBytes(processMemory.heapUsed)}`}
      />
      {runtimeMemory && (
        <Row
          label={t('daemon.memory.acpChildren')}
          value={renderChildrenRss()}
          valueClassName={styles.wrapRowValue}
        />
      )}
      {runtimeMemory &&
        runtimeMemory.committedAcpChildren !== undefined &&
        runtimeMemory.committedAcpChildren !== null && (
          <Row
            label={t('daemon.memory.committedChildren')}
            value={runtimeMemory.committedAcpChildren}
          />
        )}
      {childHeap && (
        <>
          <Row
            label={t('daemon.memory.childHeapPeak')}
            value={
              <span className={styles.inlineValueGroup}>
                <span>
                  {`${formatBytes(childHeap.peakOldGenerationBytes)} / ${
                    childHeap.majorGcCount > 0 || childHeap.peakLiveSetBytes > 0
                      ? formatBytes(childHeap.peakLiveSetBytes)
                      : t('daemon.memory.noMajorGc')
                  }`}
                </span>
                {/* Only part of the sampled pool may have reported a heap, so a
                    single child's high-water mark must not read as the pool's.
                    The denominator is `sampled`, not `activeAcpChildren`. */}
                {children && childHeap.reported !== children.sampled && (
                  <span className={styles.mutedMeta}>
                    (
                    {t('daemon.memory.heapReportedCoverage', {
                      reported: childHeap.reported,
                      sampled: children.sampled,
                    })}
                    )
                  </span>
                )}
              </span>
            }
            valueClassName={styles.wrapRowValue}
          />
          {/* The backend takes these as two INDEPENDENT maxima (across a paired
              bridge's engines, then across workspaces), so they can come from
              different children. Name both axes as maxima instead of fusing
              them into "count (duration)", which reads as one child's history. */}
          <Row
            label={t('daemon.memory.childMajorGc')}
            value={`${formatCount(childHeap.majorGcCount)} / ${formatDurationMs(Math.round(childHeap.majorGcMs))}`}
            valueClassName={styles.wrapRowValue}
          />
          {childHeap.unclassifiedSpaceNames.length > 0 && (
            <div className={styles.subWarning}>
              {t('daemon.memory.unclassifiedSpaces', {
                spaces: childHeap.unclassifiedSpaceNames.join(', '),
              })}
            </div>
          )}
        </>
      )}
      {memoryLimits && (
        <>
          {memoryLimits.insufficientMemory && (
            <div className={styles.memoryWarning}>
              {t('daemon.memory.insufficientMemory')}
            </div>
          )}
          <Row
            label={t('daemon.memory.budget')}
            value={`${formatMegabytes(memoryLimits.effectiveBudgetMb)} / ${formatMegabytes(memoryLimits.availableMemoryMb)} (${enumLabel(t, 'daemon.memory.budgetSource', memoryLimits.budgetSource)} · ${enumLabel(t, 'daemon.memory.availableSource', memoryLimits.availableMemorySource)})`}
            valueClassName={styles.wrapRowValue}
          />
          {childHeapPolicy && (
            <>
              <Row
                label={t('daemon.memory.childHeapPolicy')}
                value={enumLabel(
                  t,
                  'daemon.memory.childHeapMode',
                  childHeapPolicy.mode,
                )}
              />
              <Row
                label={t('daemon.memory.maxConcurrentChildren')}
                value={
                  childHeapPolicy.maxConcurrentChildren === null
                    ? t('daemon.memory.notModeled')
                    : childHeapPolicy.maxConcurrentChildren
                }
              />
              <Row
                label={t('daemon.memory.perChildCeiling')}
                value={
                  childHeapPolicy.perChildCeilingMb === null
                    ? t('daemon.memory.notModeled')
                    : formatMegabytes(childHeapPolicy.perChildCeilingMb)
                }
              />
              <Row
                label={t('daemon.memory.childRefusals')}
                value={childHeapPolicy.refusals}
                valueClassName={
                  childHeapPolicy.refusals > 0
                    ? `${styles.rowValue} ${styles.warningValue}`
                    : styles.rowValue
                }
              />
            </>
          )}
        </>
      )}
    </Card>
  );
}

export function StreamOccupancyBreakdown({
  streamOccupancy,
  perListenerCaps,
}: {
  streamOccupancy?: DaemonStatusReport['runtime']['transport']['streamOccupancy'];
  perListenerCaps?: DaemonStatusReport['limits']['maxSseConnectionsPerListener'];
}) {
  const { t } = useI18n();
  const [manualExpanded, setManualExpanded] = useState<boolean | null>(null);

  const activeSurfaces = Object.entries(streamOccupancy?.bySurface ?? {})
    .filter(([, count]) => typeof count === 'number' && count > 0)
    .sort(
      ([aKey, aVal], [bKey, bVal]) => bVal - aVal || aKey.localeCompare(bKey),
    );

  const listenerKeys = new Set<string>();
  for (const key of STANDARD_LISTENER_ORDER) {
    if (
      (streamOccupancy?.byListener && key in streamOccupancy.byListener) ||
      (perListenerCaps && key in perListenerCaps)
    ) {
      listenerKeys.add(key);
    }
  }
  for (const key of Object.keys(streamOccupancy?.byListener ?? {}).sort()) {
    listenerKeys.add(key);
  }
  for (const key of Object.keys(perListenerCaps ?? {}).sort()) {
    listenerKeys.add(key);
  }

  const listenerEntries = Array.from(listenerKeys).map((name) => ({
    name,
    count: streamOccupancy?.byListener?.[name],
    cap: perListenerCaps?.[name],
  }));
  const activeListeners = listenerEntries.filter(
    (entry) => (entry.count ?? 0) > 0,
  );
  const hasCaps = listenerEntries.some((entry) => entry.cap !== undefined);

  if (activeSurfaces.length === 0 && activeListeners.length === 0 && !hasCaps) {
    return null;
  }

  const hasActive = activeSurfaces.length > 0 || activeListeners.length > 0;
  const expanded = manualExpanded ?? hasActive;
  const shownListeners = hasActive ? activeListeners : listenerEntries;

  return (
    <div className={styles.subSection}>
      <button
        type="button"
        className={styles.subToggle}
        aria-expanded={expanded}
        aria-controls={expanded ? 'daemon-stream-breakdown' : undefined}
        data-daemon-stream-breakdown-toggle=""
        onClick={() => setManualExpanded(!expanded)}
      >
        {expanded ? (
          <ChevronDownIcon size={13} aria-hidden="true" />
        ) : (
          <ChevronRightIcon size={13} aria-hidden="true" />
        )}
        <span>{t('daemon.transport.streamBreakdown')}</span>
      </button>
      {expanded && (
        <div id="daemon-stream-breakdown" className={styles.breakdownBody}>
          {activeSurfaces.length > 0 && (
            <div className={styles.breakdownGroup}>
              <span className={styles.breakdownLabel}>
                {t('daemon.transport.bySurface')}
              </span>
              <div className={styles.chipRow}>
                {activeSurfaces.map(([surface, count]) => (
                  <span key={surface} className={styles.summaryChip}>
                    <bdi dir="ltr">{`${surface}: ${count}`}</bdi>
                  </span>
                ))}
              </div>
            </div>
          )}
          {shownListeners.length > 0 && (
            <div className={styles.breakdownGroup}>
              <span className={styles.breakdownLabel}>
                {t('daemon.transport.byListener')}
              </span>
              <div className={styles.chipRow}>
                {shownListeners.map(({ name, count, cap }) => {
                  const capText =
                    cap === undefined
                      ? undefined
                      : cap === null
                        ? t('daemon.limits.unlimited')
                        : String(cap);
                  const display =
                    count !== undefined && capText !== undefined
                      ? `${name}: ${count} / ${capText}`
                      : count !== undefined
                        ? `${name}: ${count}`
                        : `${name}: ${capText}`;
                  return (
                    <span key={name} className={styles.summaryChip}>
                      <bdi dir="ltr">{display}</bdi>
                    </span>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export function NativeScannerRow({
  nativeScanner,
}: {
  nativeScanner?: DaemonStatusReport['runtime']['nativeScanner'];
}) {
  const { t } = useI18n();
  if (!nativeScanner) return null;

  let statusText: string;
  let badgeClass: string;
  if (nativeScanner.disabled) {
    statusText = t('daemon.runtime.nativeScannerDisabled');
    badgeClass = styles.levelUnavailable;
  } else if (nativeScanner.available) {
    statusText = t('daemon.runtime.nativeScannerAvailable');
    badgeClass = styles.levelOk;
  } else if (nativeScanner.retired) {
    statusText = t('daemon.runtime.nativeScannerRetired');
    badgeClass = styles.levelWarning;
  } else if (nativeScanner.sessionScanShipped) {
    statusText = t('daemon.runtime.nativeScannerFallback');
    badgeClass = styles.levelWarning;
  } else {
    statusText = t('daemon.runtime.nativeScannerNotShipped');
    badgeClass = styles.levelUnavailable;
  }

  const showDetails = Boolean(
    nativeScanner.expectedPackage || nativeScanner.retiredReason,
  );

  return (
    <>
      <Row
        label={t('daemon.runtime.nativeScanner')}
        value={
          <span className={`${styles.badge} ${badgeClass}`}>{statusText}</span>
        }
        valueClassName={styles.wrapRowValue}
      />
      {showDetails && (
        <div className={styles.scannerDetail}>
          {nativeScanner.expectedPackage && (
            <bdi dir="ltr" className={styles.monoInline}>
              {nativeScanner.expectedPackage}
            </bdi>
          )}
          {nativeScanner.retiredReason && (
            <span className={styles.subWarning}>
              {nativeScanner.retiredReason}
            </span>
          )}
        </div>
      )}
    </>
  );
}

export function WorkspacesCard({
  workspaces,
  runtimeStopClient,
  onRuntimeStopped,
}: {
  workspaces?: DaemonStatusReport['workspaces'];
  runtimeStopClient?: DaemonWorkspaceRuntimeStopClient;
  onRuntimeStopped?: () => void;
}) {
  const { t } = useI18n();
  if (!workspaces || workspaces.length === 0) return null;

  return (
    <Card
      title={t('daemon.workspaces.titleCount', { count: workspaces.length })}
    >
      <ul className={styles.itemList}>
        {workspaces.map((ws) => (
          <li key={ws.id} className={styles.itemRow}>
            <div className={styles.itemHead}>
              <span className={styles.itemName} title={ws.cwd}>
                {ws.displayName || formatPathTail(ws.cwd, 1)}
              </span>
              <span className={styles.badgeGroup}>
                {ws.primary && (
                  <span className={`${styles.badge} ${styles.levelOk}`}>
                    {t('daemon.workspaces.primary')}
                  </span>
                )}
                <span
                  className={`${styles.badge} ${
                    ws.trusted ? styles.levelOk : styles.levelWarning
                  }`}
                >
                  {ws.trusted
                    ? t('daemon.workspaces.trusted')
                    : t('daemon.workspaces.untrusted')}
                </span>
              </span>
            </div>
            <div className={styles.itemPath} title={ws.cwd}>
              <bdi>{ws.cwd}</bdi>
            </div>
            <WorkspaceRuntimeStopAction
              workspaceId={ws.id}
              primary={ws.primary}
              trusted={ws.trusted}
              client={runtimeStopClient}
              onStopped={onRuntimeStopped}
            />
          </li>
        ))}
      </ul>
    </Card>
  );
}

export function ChannelWorkersCard({
  workers,
  channelRecoveryState,
  onRestartChannelTarget,
}: {
  workers?: DaemonStatusReport['runtime']['channelWorkers'];
  channelRecoveryState?: Record<string, ChannelRecoveryFeedback>;
  onRestartChannelTarget?: (target: ChannelRecoveryTarget) => void;
}) {
  const { t } = useI18n();
  if (!workers || workers.length === 0) return null;

  return (
    <Card
      title={t('daemon.channelWorkers.titleCount', { count: workers.length })}
    >
      <ul className={styles.itemList}>
        {workers.map((worker) => {
          const requestedCount = worker.requestedChannels?.length;
          const isPartial =
            requestedCount !== undefined &&
            requestedCount > 0 &&
            worker.channels.length < requestedCount;
          const channelsText = isPartial
            ? `${worker.channels.length}/${requestedCount}${
                worker.channels.length > 0
                  ? ` (${worker.channels.join(', ')})`
                  : ''
              }`
            : worker.channels.length > 0
              ? worker.channels.join(', ')
              : worker.enabled
                ? t('daemon.none')
                : undefined;
          const target = onRestartChannelTarget
            ? resolveWorkerRecoveryTarget(worker)
            : null;
          const unhealthy = isChannelWorkerUnhealthy(worker);

          return (
            <li
              key={`${worker.workspaceId}:${worker.workspaceCwd}`}
              className={styles.itemRow}
            >
              <div className={styles.itemHead}>
                <span className={styles.itemName} title={worker.workspaceCwd}>
                  <bdi dir="ltr">{formatPathTail(worker.workspaceCwd, 2)}</bdi>
                </span>
                <span className={styles.badgeGroup}>
                  {worker.primary && (
                    <span className={`${styles.badge} ${styles.levelOk}`}>
                      {t('daemon.workspaces.primary')}
                    </span>
                  )}
                  <span
                    className={`${styles.badge} ${workerBadgeClass(worker.state)}`}
                  >
                    {channelWorkerState(worker)}
                  </span>
                </span>
              </div>
              {(channelsText !== undefined ||
                (worker.restartCount ?? 0) > 0) && (
                <div className={styles.itemMeta}>
                  {channelsText !== undefined && (
                    <span>
                      {`${t('daemon.runtime.channelWorkerChannels')}: ${channelsText}`}
                    </span>
                  )}
                  {(worker.restartCount ?? 0) > 0 && (
                    <span>
                      {`${t('daemon.runtime.channelWorkerRestarts')}: ${worker.restartCount}`}
                    </span>
                  )}
                </div>
              )}
              {worker.error && (
                <div className={styles.workspaceError}>{worker.error}</div>
              )}
              {target && onRestartChannelTarget && (
                <ChannelRecoveryAction
                  target={target}
                  variant={unhealthy ? 'retry' : 'restart'}
                  feedback={channelRecoveryState?.[target.key]}
                  onTrigger={onRestartChannelTarget}
                />
              )}
            </li>
          );
        })}
      </ul>
    </Card>
  );
}

export function StaticConfigCollapsibleSection({
  security,
  limits,
  capabilities,
}: {
  security: DaemonStatusReport['security'];
  limits: DaemonStatusReport['limits'];
  capabilities: DaemonStatusReport['capabilities'];
}) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);

  const formatLimit = (value: number | null) =>
    value === null ? t('daemon.limits.unlimited') : value;

  const authSummary = security.requireAuth
    ? t('daemon.config.authRequired')
    : security.oauthEnabled
      ? t('daemon.config.oauthEnabled')
      : security.tokenConfigured
        ? t('daemon.config.tokenConfigured')
        : t('daemon.config.authNone');

  return (
    <section className={styles.collapsibleSection}>
      <button
        type="button"
        className={styles.collapsibleHeader}
        aria-expanded={expanded}
        aria-controls={expanded ? 'daemon-config-panel' : undefined}
        data-daemon-config-toggle=""
        onClick={() => setExpanded((prev) => !prev)}
      >
        <span className={styles.collapsibleTitle}>
          {expanded ? (
            <ChevronDownIcon size={14} aria-hidden="true" />
          ) : (
            <ChevronRightIcon size={14} aria-hidden="true" />
          )}
          <span>{t('daemon.config.title')}</span>
        </span>
        <span className={styles.collapsibleSummary}>
          <span className={styles.summaryChip}>{authSummary}</span>
          <span className={styles.summaryChip}>
            {t('daemon.config.featuresCount', {
              count: capabilities.features.length,
            })}
          </span>
        </span>
      </button>
      {expanded && (
        <div id="daemon-config-panel" className={styles.collapsibleBody}>
          <div className={styles.grid}>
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
                value={formatLimit(limits.maxSessions)}
              />
              {limits.maxSessionsPerChild !== undefined && (
                <Row
                  label={t('daemon.limits.maxSessionsPerChild')}
                  value={formatLimit(limits.maxSessionsPerChild)}
                />
              )}
              <Row
                label={t('daemon.limits.maxPendingPrompts')}
                value={formatLimit(limits.maxPendingPromptsPerSession)}
              />
              <Row
                label={t('daemon.limits.maxConnections')}
                value={formatLimit(limits.listenerMaxConnections)}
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
                capabilities.features.length > 0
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
        </div>
      )}
    </section>
  );
}

export function ChannelQuarantineDetails({
  channel,
}: {
  channel: DaemonStatusReport['runtime']['channel'];
}) {
  const { t } = useI18n();
  const quarantined = channel.quarantined ?? [];
  const quarantinedCount = channel.quarantinedCount ?? quarantined.length;
  if (quarantinedCount <= 0 && quarantined.length === 0) return null;
  return (
    <div className={styles.quarantineBlock} data-daemon-quarantine="">
      <Row
        label={t('daemon.runtime.quarantineTitle')}
        value={
          <span className={`${styles.badge} ${styles.levelError}`}>
            {t('daemon.runtime.channelQuarantinedCount', {
              count: quarantinedCount,
            })}
          </span>
        }
        valueClassName={styles.wrapRowValue}
      />
      {quarantined.length > 0 && (
        <ul className={styles.itemList}>
          {quarantined.map((entry, index) => {
            const cwd = entry.workspaceCwd;
            const workspaceLabel = entry.internal
              ? t('daemon.runtime.quarantineInternal')
              : cwd
                ? formatPathTail(cwd)
                : t('daemon.none');
            return (
              <li
                key={`${entry.channelId}-${index}`}
                className={styles.itemRow}
                data-daemon-quarantine-entry=""
              >
                <div className={styles.itemHead}>
                  <span className={styles.itemName} title={cwd}>
                    <bdi dir="ltr">{entry.channelId}</bdi>
                    {workspaceLabel !== t('daemon.none') && (
                      <span className={styles.mutedMeta}>
                        {' · '}
                        {workspaceLabel}
                      </span>
                    )}
                  </span>
                  <span className={styles.badgeGroup}>
                    <span className={`${styles.badge} ${styles.levelError}`}>
                      <bdi dir="ltr">{entry.reason}</bdi>
                    </span>
                    {entry.exitUnverified && (
                      <span
                        className={`${styles.badge} ${styles.levelWarning}`}
                      >
                        {t('daemon.runtime.quarantineExitUnverified')}
                      </span>
                    )}
                  </span>
                </div>
                {cwd && (
                  <div className={styles.itemPath} title={cwd}>
                    <bdi>{cwd}</bdi>
                  </div>
                )}
                <div className={styles.itemMeta}>
                  <span>
                    {t('daemon.runtime.quarantineDeadline')}:{' '}
                    <bdi dir="ltr">
                      {entry.drainDeadlineAt ?? t('daemon.none')}
                    </bdi>
                  </span>
                  {entry.executionEngine && (
                    <span>
                      {t('daemon.runtime.quarantineEngine')}:{' '}
                      <bdi dir="ltr">{entry.executionEngine}</bdi>
                    </span>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

export function AcpPreAttachSummary({
  preAttach,
}: {
  preAttach: NonNullable<
    DaemonStatusReport['runtime']['transport']['acp']['preAttach']
  >;
}) {
  const { t } = useI18n();
  if (
    preAttach.usedFrames <= 0 &&
    preAttach.highWaterFrames <= 0 &&
    preAttach.guardFailures <= 0
  ) {
    return null;
  }
  return (
    <>
      <Row
        label={t('daemon.transport.preAttach')}
        value={
          <span className={styles.inlineValueGroup}>
            <span>
              {`${formatCount(preAttach.usedFrames)} / ${formatCount(preAttach.highWaterFrames)}`}
            </span>
            <span className={styles.mutedMeta}>
              {`${formatBytes(preAttach.usedBytes)} / ${formatBytes(preAttach.highWaterBytes)}`}
            </span>
          </span>
        }
        valueClassName={styles.wrapRowValue}
      />
      {preAttach.guardFailures > 0 && (
        <Row
          label={t('daemon.transport.preAttachGuardFailures')}
          value={formatCount(preAttach.guardFailures)}
          valueClassName={`${styles.rowValue} ${styles.warningValue}`}
        />
      )}
    </>
  );
}
