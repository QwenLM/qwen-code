/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ReactNode } from 'react';
import type { DaemonStatusReportLevel } from '@qwen-code/web-shell/daemon-react-sdk';
import styles from './DaemonStatusDialog.module.css';

// One level→badge map for the whole dialog: the Overview rollup and the
// Diagnostics section/cell badges must never drift into two colours for the
// same report level.
export function levelClass(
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

// Self-documenting metric: an ⓘ affordance next to a chart title whose hover /
// focus reveals a plain-language explanation (what it measures, its unit, and
// what's normal). The button's `aria-label` carries the text to assistive tech,
// so the visual bubble is `aria-hidden` to avoid a double read.
export function InfoHint({ text }: { text: string }) {
  return (
    <span className={styles.infoHint}>
      <button type="button" className={styles.infoHintButton} aria-label={text}>
        <span aria-hidden="true">ⓘ</span>
      </button>
      <span aria-hidden="true" className={styles.infoHintTip}>
        {text}
      </span>
    </span>
  );
}

export function Card({
  title,
  help,
  className,
  children,
}: {
  title: string;
  help?: string;
  className?: string;
  children: ReactNode;
}) {
  return (
    <section
      className={className ? `${styles.card} ${className}` : styles.card}
    >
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

export function Row({
  label,
  value,
  valueClassName,
}: {
  label: string;
  value: ReactNode;
  valueClassName?: string;
}) {
  return (
    <div className={styles.row}>
      <span className={styles.rowLabel}>{label}</span>
      <span className={valueClassName ?? styles.rowValue}>{value}</span>
    </div>
  );
}

/**
 * Translate a backend enum token, falling back to the raw token when the
 * catalog has no entry — a daemon newer than this build must still show its
 * value rather than an untranslated message key.
 */
export function enumLabel(
  t: (key: string) => string,
  prefix: string,
  raw: string,
): string {
  const key = `${prefix}.${raw}`;
  const label = t(key);
  return label === key ? raw : label;
}
