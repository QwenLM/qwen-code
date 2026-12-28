/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  ChevronRightIcon,
  CpuIcon,
  GaugeIcon,
  HardDriveIcon,
  MemoryStickIcon,
  TriangleAlertIcon,
} from 'lucide-react';
import type {
  DaemonDiskSpaceSnapshot,
  DaemonFastModelDiagnostic,
  DaemonHostMemorySnapshot,
} from '../../daemon/index.js';
import type { WebShellLanguage } from '../../i18n.js';
import {
  formatDiskStripSummary,
  getDaemonDiskCopy,
} from '../dialogs/daemon-disk-copy';
import {
  formatResourceSummaryLine,
  getDaemonResourceCopy,
} from '../dialogs/daemon-resource-copy';
import {
  buildDaemonResourceHeadroom,
  hasActiveHostMemoryAlert,
  type DaemonLoadAdmissionSnapshot,
  type DaemonResourceHeadroom,
} from './daemon-resource-headroom';
import { DaemonResourcePills } from './DaemonResourcePills';
import { getFastModelCopy } from './fast-model-copy';

export function hasActiveDiskAlert(
  snapshot: DaemonDiskSpaceSnapshot | undefined,
): boolean {
  return Boolean(
    snapshot?.enabled &&
      (snapshot.level === 'warning' || snapshot.level === 'critical'),
  );
}

export function resolveSidebarResourceSummary(input: {
  readonly overloadPaused: boolean;
  readonly diskSpace?: DaemonDiskSpaceSnapshot;
  readonly hostMemory?: DaemonHostMemorySnapshot;
  readonly loadAdmission?: DaemonLoadAdmissionSnapshot;
  readonly fastModelDiagnostic?: DaemonFastModelDiagnostic;
  readonly showResourceStrip?: boolean;
  readonly language: WebShellLanguage;
}): {
  readonly headroom: DaemonResourceHeadroom;
  readonly hasStrips: boolean;
  /** True when a non-overload health strip is shown in the rail. */
  readonly hasRailAlert: boolean;
  /** Exact number of strips rendered in compact rail mode (0–4). */
  readonly railStripCount: number;
  readonly summaryText: string | undefined;
} {
  const headroom = buildDaemonResourceHeadroom({
    loadAdmission: input.loadAdmission,
    hostMemory: input.hostMemory,
    diskSpace: input.diskSpace,
  });
  const diskAlert = hasActiveDiskAlert(input.diskSpace);
  const memoryAlert = hasActiveHostMemoryAlert(input.hostMemory);
  const fastModelAlert = input.fastModelDiagnostic?.state === 'invalid';
  const elevatedOnly =
    !input.overloadPaused &&
    !diskAlert &&
    !memoryAlert &&
    headroom.hasAttention;
  const hasRailAlert =
    diskAlert || memoryAlert || fastModelAlert || elevatedOnly;
  const railStripCount =
    (input.overloadPaused ? 1 : 0) +
    (diskAlert ? 1 : 0) +
    (memoryAlert ? 1 : 0) +
    (fastModelAlert ? 1 : 0) +
    (elevatedOnly ? 1 : 0);
  const hasStrips =
    input.overloadPaused ||
    hasRailAlert ||
    Boolean(input.showResourceStrip && headroom.hasAny);
  return {
    headroom,
    hasStrips,
    hasRailAlert,
    railStripCount,
    summaryText: formatResourceSummaryLine(headroom, input.language),
  };
}

export interface MobileMenuAlertState {
  readonly severity: 'error' | 'warning' | undefined;
  readonly ariaLabel: string;
}

export function resolveMobileMenuAlert(input: {
  readonly baseLabel: string;
  readonly enabled: boolean;
  readonly overloadPaused: boolean;
  readonly hostMemory?: DaemonHostMemorySnapshot;
  readonly diskSpace?: DaemonDiskSpaceSnapshot;
  readonly language: WebShellLanguage;
}): MobileMenuAlertState {
  if (!input.enabled) {
    return { severity: undefined, ariaLabel: input.baseLabel };
  }
  const diskLevel =
    input.diskSpace?.enabled && input.diskSpace.level !== 'ok'
      ? input.diskSpace.level
      : undefined;
  const memoryLevel =
    input.hostMemory?.enabled &&
    input.hostMemory.scope !== 'daemon_tree' &&
    input.hostMemory.level !== 'ok'
      ? input.hostMemory.level
      : undefined;
  const severity: 'error' | 'warning' | undefined =
    diskLevel === 'critical' || memoryLevel === 'critical'
      ? 'error'
      : diskLevel === 'warning' ||
          memoryLevel === 'warning' ||
          input.overloadPaused
        ? 'warning'
        : undefined;
  if (!severity) {
    return { severity: undefined, ariaLabel: input.baseLabel };
  }
  const memoryReason =
    memoryLevel && input.hostMemory
      ? memoryLevel === 'critical'
        ? getDaemonResourceCopy(input.language).memoryAlertCritical(
            Math.round(input.hostMemory.usedRatio * 100),
          )
        : getDaemonResourceCopy(input.language).memoryAlertHigh(
            Math.round(input.hostMemory.usedRatio * 100),
          )
      : undefined;
  if (!input.overloadPaused && !diskLevel && memoryReason) {
    return {
      severity,
      ariaLabel: `${input.baseLabel} — ${memoryReason}`,
    };
  }
  const baseAlertLabel = getDaemonDiskCopy(input.language).mobileAlertLabel({
    baseLabel: input.baseLabel,
    overload: input.overloadPaused,
    diskLevel,
  });
  return {
    severity,
    ariaLabel: memoryReason
      ? `${baseAlertLabel} · ${memoryReason}`
      : baseAlertLabel,
  };
}

export interface SidebarHealthStripsProps {
  readonly overloadPaused: boolean;
  readonly overloadLabel: string;
  readonly overloadDetail?: string;
  readonly onInspectOverload: () => void;
  readonly loadAdmission?: DaemonLoadAdmissionSnapshot;
  readonly hostMemory?: DaemonHostMemorySnapshot;
  readonly diskSpace?: DaemonDiskSpaceSnapshot;
  readonly fastModelDiagnostic?: DaemonFastModelDiagnostic;
  readonly onOpenFastModelSettings?: () => void;
  readonly onInspectDiskSpace: () => void;
  readonly showResourceStrip?: boolean;
  readonly language: WebShellLanguage;
  readonly compactRail?: boolean;
  readonly showLabel: boolean;
  readonly styles: {
    readonly overloadStrip?: string;
    readonly overloadStripLabel?: string;
    readonly overloadStripChevron?: string;
    readonly diskStripCritical?: string;
  };
}

export function SidebarHealthStrips({
  overloadPaused,
  overloadLabel,
  overloadDetail,
  onInspectOverload,
  loadAdmission,
  hostMemory,
  diskSpace,
  fastModelDiagnostic,
  onOpenFastModelSettings,
  onInspectDiskSpace,
  showResourceStrip = false,
  language,
  compactRail = false,
  showLabel,
  styles,
}: SidebarHealthStripsProps) {
  const diskSummary = formatDiskStripSummary(diskSpace, language);
  const fastModelIssue =
    fastModelDiagnostic?.state === 'invalid' && onOpenFastModelSettings
      ? fastModelDiagnostic
      : undefined;
  const headroom = buildDaemonResourceHeadroom({
    loadAdmission,
    hostMemory,
    diskSpace,
  });
  const memoryAlertActive = hasActiveHostMemoryAlert(hostMemory);
  const showPinnedStrip =
    showResourceStrip && !compactRail && showLabel && headroom.hasAny;
  const showElevatedStrip =
    !showPinnedStrip &&
    !overloadPaused &&
    !memoryAlertActive &&
    !diskSummary &&
    headroom.hasAttention;

  if (
    !showPinnedStrip &&
    !overloadPaused &&
    !memoryAlertActive &&
    !diskSummary &&
    !fastModelIssue &&
    !showElevatedStrip
  ) {
    return null;
  }

  const resourceCopy = getDaemonResourceCopy(language);
  const fastModelCopy = getFastModelCopy(language);
  const overloadAriaLabel = overloadDetail
    ? `${overloadLabel}: ${overloadDetail}`
    : overloadLabel;
  const diskAriaLabel = diskSummary
    ? `${diskSummary.label}: ${diskSummary.detail}`
    : undefined;
  const fastModelAriaLabel = fastModelIssue
    ? fastModelCopy.issueDetail(fastModelIssue)
    : undefined;

  const memoryReading = headroom.memory;
  const memoryAlertLabel =
    memoryAlertActive && memoryReading
      ? hostMemory!.level === 'critical'
        ? resourceCopy.memoryAlertCritical(memoryReading.usedPercent)
        : resourceCopy.memoryAlertHigh(memoryReading.usedPercent)
      : undefined;
  const memoryAlertDetail =
    memoryAlertActive && memoryReading
      ? resourceCopy.memoryTooltip(memoryReading)
      : undefined;
  const memoryAriaLabel =
    memoryAlertLabel && memoryAlertDetail
      ? `${memoryAlertLabel}: ${memoryAlertDetail}`
      : memoryAlertLabel;

  const elevatedSummary = showElevatedStrip
    ? (formatResourceSummaryLine(headroom, language, true) ??
      formatResourceSummaryLine(headroom, language, false))
    : undefined;
  const elevatedFullLine = showElevatedStrip
    ? formatResourceSummaryLine(headroom, language, false)
    : undefined;
  const elevatedLabel = elevatedSummary
    ? resourceCopy.elevatedStripLabel(elevatedSummary)
    : undefined;
  const elevatedTarget: 'metrics' | 'overview' =
    headroom.load && headroom.load.level !== 'normal' ? 'metrics' : 'overview';

  return (
    <>
      {showPinnedStrip && (
        <DaemonResourcePills
          headroom={headroom}
          language={language}
          variant="sidebar"
          onInspect={(target) =>
            target === 'metrics' ? onInspectOverload() : onInspectDiskSpace()
          }
        />
      )}
      {overloadPaused && (
        <button
          type="button"
          className={styles.overloadStrip}
          data-web-shell-overload-strip
          title={!showLabel ? overloadAriaLabel : overloadDetail}
          aria-label={overloadAriaLabel}
          onClick={onInspectOverload}
        >
          <TriangleAlertIcon size={14} strokeWidth={1.5} aria-hidden="true" />
          {showLabel && (
            <>
              <span className={styles.overloadStripLabel}>{overloadLabel}</span>
              <ChevronRightIcon
                size={12}
                strokeWidth={1.75}
                className={`${styles.overloadStripChevron} rtl:-scale-x-100`}
                aria-hidden="true"
              />
            </>
          )}
        </button>
      )}
      {memoryAlertActive && memoryAlertLabel && (
        <button
          type="button"
          className={
            hostMemory!.level === 'critical'
              ? `${styles.overloadStrip} ${styles.diskStripCritical}`
              : styles.overloadStrip
          }
          data-web-shell-host-memory-strip
          data-level={hostMemory!.level}
          title={!showLabel ? memoryAriaLabel : memoryAlertDetail}
          aria-label={memoryAriaLabel}
          onClick={onInspectDiskSpace}
        >
          <MemoryStickIcon size={14} strokeWidth={1.5} aria-hidden="true" />
          {showLabel && (
            <>
              <span className={styles.overloadStripLabel}>
                {memoryAlertLabel}
              </span>
              <ChevronRightIcon
                size={12}
                strokeWidth={1.75}
                className={`${styles.overloadStripChevron} rtl:-scale-x-100`}
                aria-hidden="true"
              />
            </>
          )}
        </button>
      )}
      {diskSummary && (
        <button
          type="button"
          className={
            diskSummary.level === 'critical'
              ? `${styles.overloadStrip} ${styles.diskStripCritical}`
              : styles.overloadStrip
          }
          data-web-shell-disk-strip
          data-level={diskSummary.level}
          title={!showLabel ? diskAriaLabel : diskSummary.detail}
          aria-label={diskAriaLabel}
          onClick={onInspectDiskSpace}
        >
          <HardDriveIcon size={14} strokeWidth={1.5} aria-hidden="true" />
          {showLabel && (
            <>
              <span className={styles.overloadStripLabel}>
                {diskSummary.label}
              </span>
              <ChevronRightIcon
                size={12}
                strokeWidth={1.75}
                className={`${styles.overloadStripChevron} rtl:-scale-x-100`}
                aria-hidden="true"
              />
            </>
          )}
        </button>
      )}
      {fastModelIssue && fastModelAriaLabel && (
        <button
          type="button"
          className={styles.overloadStrip}
          data-web-shell-fast-model-strip
          data-issue={fastModelIssue.issue ?? 'invalid'}
          title={fastModelAriaLabel}
          aria-label={fastModelAriaLabel}
          onClick={onOpenFastModelSettings}
        >
          <CpuIcon size={14} strokeWidth={1.5} aria-hidden="true" />
          {showLabel && (
            <>
              <span className={styles.overloadStripLabel}>
                {fastModelCopy.stripLabel}
              </span>
              <ChevronRightIcon
                size={12}
                strokeWidth={1.75}
                className={`${styles.overloadStripChevron} rtl:-scale-x-100`}
                aria-hidden="true"
              />
            </>
          )}
        </button>
      )}
      {showElevatedStrip && elevatedLabel && (
        <button
          type="button"
          className={styles.overloadStrip}
          data-web-shell-resource-headroom-strip
          title={!showLabel ? elevatedLabel : elevatedFullLine}
          aria-label={elevatedLabel}
          onClick={() =>
            elevatedTarget === 'metrics'
              ? onInspectOverload()
              : onInspectDiskSpace()
          }
        >
          <GaugeIcon size={14} strokeWidth={1.5} aria-hidden="true" />
          {showLabel && (
            <>
              <span className={styles.overloadStripLabel}>{elevatedLabel}</span>
              <ChevronRightIcon
                size={12}
                strokeWidth={1.75}
                className={`${styles.overloadStripChevron} rtl:-scale-x-100`}
                aria-hidden="true"
              />
            </>
          )}
        </button>
      )}
    </>
  );
}
