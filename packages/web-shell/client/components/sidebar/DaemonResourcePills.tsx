/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { WebShellLanguage } from '../../i18n.js';
import { getDaemonResourceCopy } from '../dialogs/daemon-resource-copy.js';
import type {
  DaemonResourceHeadroom,
  ResourceHeadroomLevel,
} from './daemon-resource-headroom.js';
import styles from './DaemonResourcePills.module.css';

export type DaemonResourceInspectTarget = 'metrics' | 'overview';

export interface DaemonResourcePillsProps {
  readonly headroom: DaemonResourceHeadroom;
  readonly language: WebShellLanguage;
  readonly variant: 'toolbar' | 'sidebar' | 'rail';
  readonly onInspect: (target: DaemonResourceInspectTarget) => void;
  readonly className?: string;
}

function levelClass(level: ResourceHeadroomLevel): string | undefined {
  switch (level) {
    case 'elevated':
      return styles.levelElevated;
    case 'warning':
      return styles.levelWarning;
    case 'critical':
      return styles.levelCritical;
    default:
      return undefined;
  }
}

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, Math.round(value)));
}

function shortRailLabel(label: string): string {
  // Skip the shared Arabic definite article so the initials stay distinct.
  return Array.from(label.trim().replace(/^ال/, ''))[0] ?? label;
}

export function DaemonResourcePills({
  headroom,
  language,
  variant,
  onInspect,
  className,
}: DaemonResourcePillsProps) {
  if (!headroom.hasAny) return null;
  const copy = getDaemonResourceCopy(language);
  const isRail = variant === 'rail';
  const showWaterline = variant === 'sidebar' || isRail;
  const groupClass = [
    variant === 'sidebar'
      ? styles.groupSidebar
      : isRail
        ? styles.groupRail
        : styles.group,
    className,
  ]
    .filter(Boolean)
    .join(' ');

  const loadPct = headroom.load
    ? headroom.load.loadRatio !== null && headroom.load.loadRatioEnter > 0
      ? clampPercent(
          (headroom.load.loadRatio / headroom.load.loadRatioEnter) * 100,
        )
      : headroom.load.eventLoopLagP99Ms !== null &&
          headroom.load.eventLoopLagEnterMs > 0
        ? clampPercent(
            (headroom.load.eventLoopLagP99Ms /
              headroom.load.eventLoopLagEnterMs) *
              100,
          )
        : 0
    : 0;
  const memoryPct = headroom.memory
    ? clampPercent(headroom.memory.usedRatio * 100)
    : 0;
  const diskPct = headroom.disk
    ? clampPercent((1 - headroom.disk.minFreeRatio) * 100)
    : 0;

  return (
    <div
      className={groupClass}
      role="group"
      aria-label={copy.groupLabel}
      data-daemon-resource-pills={variant}
    >
      {headroom.load && (
        <button
          type="button"
          className={[styles.pill, levelClass(headroom.load.level)]
            .filter(Boolean)
            .join(' ')}
          data-daemon-resource-pill="load"
          data-daemon-resource-level={headroom.load.level}
          title={copy.loadTooltip(headroom.load)}
          aria-label={copy.loadTooltip(headroom.load)}
          onClick={() => onInspect('metrics')}
        >
          <span className={styles.pillLabel}>
            {isRail ? shortRailLabel(copy.loadShort) : copy.loadShort}
          </span>
          <span className={styles.pillValue}>{headroom.load.displayValue}</span>
          {showWaterline && (
            <span className={styles.pillBar} aria-hidden="true">
              <span
                className={styles.pillBarFill}
                style={{ width: `${loadPct}%` }}
              />
            </span>
          )}
        </button>
      )}
      {headroom.memory && (
        <button
          type="button"
          className={[styles.pill, levelClass(headroom.memory.level)]
            .filter(Boolean)
            .join(' ')}
          data-daemon-resource-pill="memory"
          data-daemon-resource-level={headroom.memory.level}
          data-daemon-resource-scope={headroom.memory.scope}
          title={copy.memoryTooltip(headroom.memory)}
          aria-label={copy.memoryTooltip(headroom.memory)}
          onClick={() => onInspect('overview')}
        >
          <span className={styles.pillLabel}>
            {isRail ? shortRailLabel(copy.memoryShort) : copy.memoryShort}
          </span>
          <span className={styles.pillValue}>
            {headroom.memory.displayValue}
          </span>
          {showWaterline && (
            <span className={styles.pillBar} aria-hidden="true">
              <span
                className={styles.pillBarFill}
                style={{ width: `${memoryPct}%` }}
              />
            </span>
          )}
        </button>
      )}
      {headroom.disk && (
        <button
          type="button"
          className={[styles.pill, levelClass(headroom.disk.level)]
            .filter(Boolean)
            .join(' ')}
          data-daemon-resource-pill="disk"
          data-daemon-resource-level={headroom.disk.level}
          title={copy.diskTooltip(headroom.disk)}
          aria-label={copy.diskTooltip(headroom.disk)}
          onClick={() => onInspect('overview')}
        >
          <span className={styles.pillLabel}>
            {isRail ? shortRailLabel(copy.diskShort) : copy.diskShort}
          </span>
          <span className={styles.pillValue}>{headroom.disk.displayValue}</span>
          {showWaterline && (
            <span className={styles.pillBar} aria-hidden="true">
              <span
                className={styles.pillBarFill}
                style={{ width: `${diskPct}%` }}
              />
            </span>
          )}
        </button>
      )}
    </div>
  );
}
