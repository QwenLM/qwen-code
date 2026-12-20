/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  forwardRef,
  useEffect,
  useRef,
  useState,
  type ButtonHTMLAttributes,
} from 'react';
import type { ContextCompressionControls } from '../../hooks/useContextUsageControls';
import { useI18n } from '../../i18n';
import { getContextUsageLevel } from '../../utils/contextUsage';
import styles from './ContextUsageRingButton.module.css';

const CONTEXT_RING_RADIUS = 6;
const CONTEXT_RING_CIRCUMFERENCE = 2 * Math.PI * CONTEXT_RING_RADIUS;
const JUST_COMPRESSED_MS = 1500;

export type ContextCompressionResultKind = NonNullable<
  ContextCompressionControls['result']
>['kind'];

export interface ContextUsageRingButtonProps
  extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'children' | 'type'> {
  pct: number;
  known?: boolean;
  compressing?: boolean;
  resultKind?: ContextCompressionResultKind;
}

// The arc is visually capped at 100%; the numeric label keeps reporting
// real overflow.
export const ContextUsageRingButton = forwardRef<
  HTMLButtonElement,
  ContextUsageRingButtonProps
>(function ContextUsageRingButton(
  {
    pct,
    known = false,
    compressing = false,
    resultKind,
    className,
    onClick,
    disabled,
    ...rest
  },
  ref,
) {
  const { t } = useI18n();
  const [justCompressed, setJustCompressed] = useState(false);
  const wasCompressing = useRef(false);

  useEffect(() => {
    const previouslyCompressing = wasCompressing.current;
    wasCompressing.current = compressing;
    if (compressing) {
      setJustCompressed(false);
      return;
    }
    if (
      previouslyCompressing &&
      (resultKind === 'completed' || resultKind === 'compressed')
    ) {
      setJustCompressed(true);
    }
  }, [compressing, resultKind]);

  useEffect(() => {
    if (!justCompressed) return undefined;
    const timer = window.setTimeout(
      () => setJustCompressed(false),
      JUST_COMPRESSED_MS,
    );
    return () => window.clearTimeout(timer);
  }, [justCompressed]);

  const capped = Math.min(known ? pct : 0, 100);
  const level = getContextUsageLevel(known ? pct : 0);
  const valueClass =
    level === 'error'
      ? `${styles.contextRingValue} ${styles.contextRingValueError}`
      : level === 'warning'
        ? `${styles.contextRingValue} ${styles.contextRingValueWarning}`
        : styles.contextRingValue;

  return (
    <button
      {...rest}
      ref={ref}
      type="button"
      className={`${className ?? ''} ${styles.contextUsageBtn}`}
      data-hide-during-mobile-voice
      data-web-shell-context-usage
      data-compressing={compressing ? 'true' : undefined}
      data-just-compressed={justCompressed ? 'true' : undefined}
      aria-busy={compressing ? true : undefined}
      onClick={onClick}
      disabled={disabled}
      aria-label={
        compressing
          ? t('composerCompression.ringCompressingLabel')
          : known
            ? t('status.contextUsed', { pct: pct.toFixed(1) })
            : t('contextUsage.title')
      }
    >
      <span className={styles.toolBtnIcon}>
        <svg
          viewBox="0 0 16 16"
          aria-hidden="true"
          className={compressing ? styles.contextRingSpinner : undefined}
        >
          <circle
            cx="8"
            cy="8"
            r={CONTEXT_RING_RADIUS}
            fill="none"
            strokeWidth="2.5"
            className={styles.contextRingTrack}
          />
          <circle
            cx="8"
            cy="8"
            r={CONTEXT_RING_RADIUS}
            fill="none"
            strokeWidth="2.5"
            strokeLinecap="round"
            strokeDasharray={
              compressing
                ? `${CONTEXT_RING_CIRCUMFERENCE * 0.3} ${CONTEXT_RING_CIRCUMFERENCE}`
                : CONTEXT_RING_CIRCUMFERENCE
            }
            strokeDashoffset={
              compressing ? 0 : CONTEXT_RING_CIRCUMFERENCE * (1 - capped / 100)
            }
            transform="rotate(-90 8 8)"
            className={valueClass}
          />
        </svg>
      </span>
      {compressing ? (
        <span className={styles.contextUsagePercentage} aria-hidden="true">
          {t('composerCompression.ringCompressingShort')}
        </span>
      ) : (
        known && (
          <span
            className={styles.contextUsagePercentage}
            data-level={level}
            aria-hidden="true"
          >
            {pct.toFixed(1)}%
          </span>
        )
      )}
    </button>
  );
});
