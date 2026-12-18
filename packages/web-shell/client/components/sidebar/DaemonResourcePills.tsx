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
  readonly variant: 'toolbar' | 'sidebar';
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

export function DaemonResourcePills({
  headroom,
  language,
  variant,
  onInspect,
  className,
}: DaemonResourcePillsProps) {
  if (!headroom.hasAny) return null;
  const copy = getDaemonResourceCopy(language);
  const groupClass = [
    variant === 'sidebar' ? styles.groupSidebar : styles.group,
    className,
  ]
    .filter(Boolean)
    .join(' ');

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
          <span className={styles.pillLabel}>{copy.loadShort}</span>
          <span className={styles.pillValue}>{headroom.load.displayValue}</span>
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
          <span className={styles.pillLabel}>{copy.memoryShort}</span>
          <span className={styles.pillValue}>
            {headroom.memory.displayValue}
          </span>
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
          <span className={styles.pillLabel}>{copy.diskShort}</span>
          <span className={styles.pillValue}>{headroom.disk.displayValue}</span>
        </button>
      )}
    </div>
  );
}
