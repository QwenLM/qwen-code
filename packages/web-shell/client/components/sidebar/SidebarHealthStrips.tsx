/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  ChevronRightIcon,
  HardDriveIcon,
  TriangleAlertIcon,
} from 'lucide-react';
import type { DaemonDiskSpaceSnapshot } from '../../daemon/index.js';
import type { WebShellLanguage } from '../../i18n.js';
import {
  formatDiskStripSummary,
  getDaemonDiskCopy,
} from '../dialogs/daemon-disk-copy';

export function hasActiveDiskAlert(
  snapshot: DaemonDiskSpaceSnapshot | undefined,
): boolean {
  return Boolean(
    snapshot?.enabled &&
      (snapshot.level === 'warning' || snapshot.level === 'critical'),
  );
}

export interface MobileMenuAlertState {
  readonly severity: 'error' | 'warning' | undefined;
  readonly ariaLabel: string;
}

export function resolveMobileMenuAlert(input: {
  readonly baseLabel: string;
  readonly enabled: boolean;
  readonly overloadPaused: boolean;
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
  const severity: 'error' | 'warning' | undefined =
    diskLevel === 'critical'
      ? 'error'
      : diskLevel === 'warning' || input.overloadPaused
        ? 'warning'
        : undefined;
  if (!severity) {
    return { severity: undefined, ariaLabel: input.baseLabel };
  }
  return {
    severity,
    ariaLabel: getDaemonDiskCopy(input.language).mobileAlertLabel({
      baseLabel: input.baseLabel,
      overload: input.overloadPaused,
      diskLevel,
    }),
  };
}

export interface SidebarHealthStripsProps {
  readonly overloadPaused: boolean;
  readonly overloadLabel: string;
  readonly overloadDetail?: string;
  readonly onInspectOverload: () => void;
  readonly diskSpace?: DaemonDiskSpaceSnapshot;
  readonly onInspectDiskSpace: () => void;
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
  diskSpace,
  onInspectDiskSpace,
  language,
  compactRail = false,
  showLabel,
  styles,
}: SidebarHealthStripsProps) {
  const diskSummary = formatDiskStripSummary(diskSpace, language);
  if (!overloadPaused && !diskSummary) return null;

  const overloadAriaLabel = overloadDetail
    ? `${overloadLabel}: ${overloadDetail}`
    : overloadLabel;
  const diskAriaLabel = diskSummary
    ? `${diskSummary.label}: ${diskSummary.detail}`
    : undefined;

  return (
    <>
      {overloadPaused && (
        <button
          type="button"
          className={styles.overloadStrip}
          data-web-shell-overload-strip
          title={compactRail ? overloadAriaLabel : overloadDetail}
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
          title={compactRail ? diskAriaLabel : diskSummary.detail}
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
    </>
  );
}
