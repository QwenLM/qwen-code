/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type { CSSProperties } from 'react';
import type { ReasoningSelection } from '@qwen-code/sdk/daemon';
import type { DaemonReasoningControls } from '@qwen-code/web-shell/daemon-react-sdk';
import { useI18n } from '../i18n';

type Translate = ReturnType<typeof useI18n>['t'];
import styles from './ChatEditor.module.css';
import {
  reasoningPreviewSupports,
  type SelectionResult,
} from './use-composer-effort';

export interface ReasoningStop {
  value: ReasoningSelection;
  supported: boolean;
  active: boolean;
}

export function getReasoningStops(
  reasoning: DaemonReasoningControls,
): ReasoningStop[] {
  const stops: ReasoningStop[] = [];
  if (reasoning.canDisable !== false) {
    stops.push({
      value: 'none',
      supported: reasoningPreviewSupports(reasoning, 'none'),
      active: !reasoning.enabled,
    });
  }
  if (reasoning.efforts.length === 0 || reasoning.enableValue === 'default') {
    stops.push({
      value: 'default',
      supported: reasoningPreviewSupports(reasoning, 'default'),
      active: reasoning.enabled,
    });
  } else {
    for (const effort of reasoning.efforts) {
      stops.push({
        value: effort,
        supported: reasoningPreviewSupports(reasoning, effort),
        active: reasoning.enabled && reasoning.effort === effort,
      });
    }
  }
  return stops;
}

function getReasoningStatusLabel(
  reasoning: DaemonReasoningControls,
  t: Translate,
): string {
  if (!reasoning.enabled) return t('reasoning.thinkingOff');
  if (reasoning.efforts.length === 0 || reasoning.enableValue === 'default') {
    return t('reasoning.thinking');
  }
  if (reasoning.effort !== 'none' && reasoning.effort !== 'default') {
    return t(`reasoning.effort.${reasoning.effort}`);
  }
  return t('reasoning.thinking');
}

export function getReasoningRowLabel(
  reasoning: DaemonReasoningControls,
  t: Translate,
): string {
  if (!reasoning.enabled) return t('reasoning.effort.none');
  if (reasoning.efforts.length === 0 || reasoning.enableValue === 'default') {
    return t('reasoning.thinking');
  }
  if (reasoning.effort !== 'none' && reasoning.effort !== 'default') {
    return t(`reasoning.effort.${reasoning.effort}`);
  }
  return t('reasoning.thinking');
}

function getStopLabel(value: ReasoningSelection, t: Translate): string {
  return t(`reasoning.effort.${value}`);
}

export function ComposerReasoningControls({
  reasoning,
  onSelect,
  busy,
  variant = 'slider',
}: {
  reasoning: DaemonReasoningControls;
  onSelect?: (value: ReasoningSelection) => SelectionResult;
  busy: boolean;
  variant?: 'hover-card' | 'slider';
}) {
  const { t } = useI18n();
  const stops = getReasoningStops(reasoning);
  const select = (value: ReasoningSelection) => {
    if (!busy) void onSelect?.(value);
  };

  if (variant === 'hover-card') {
    const hint = t('reasoning.effort.hint');
    return (
      <div className={styles.hoverCardReasoning} data-web-shell-model-reasoning>
        <div className={styles.hoverCardReasoningHeader}>
          <span>{t('reasoning.effort')}</span>
          <span className={styles.hoverCardHint} title={hint} aria-label={hint}>
            ?
          </span>
        </div>
        <div
          className={styles.hoverCardEffortRow}
          role="group"
          aria-label={t('reasoning.effort')}
        >
          {stops.map((stop) => (
            <button
              key={stop.value}
              type="button"
              className={`${styles.hoverCardEffortOption}${
                stop.active ? ` ${styles.hoverCardEffortOptionActive}` : ''
              }`}
              aria-pressed={stop.active}
              data-web-shell-effort={stop.value}
              disabled={!onSelect || !stop.supported}
              aria-disabled={busy || undefined}
              onClick={() => select(stop.value)}
            >
              <span>{getStopLabel(stop.value, t)}</span>
              <span className={styles.hoverCardEffortDot} aria-hidden="true" />
            </button>
          ))}
        </div>
      </div>
    );
  }

  const rawActiveIndex = stops.findIndex((stop) => stop.active);
  const hasKnownActive = rawActiveIndex >= 0;
  const activeIndex = hasKnownActive ? rawActiveIndex : 0;
  const maxIndex = Math.max(0, stops.length - 1);
  const percent =
    maxIndex === 0
      ? hasKnownActive && reasoning.enabled
        ? 100
        : 0
      : (activeIndex / maxIndex) * 100;
  const fillPercent = !hasKnownActive || !reasoning.enabled ? 0 : percent;
  const thumbPercent = maxIndex === 0 ? 50 : percent;
  const statusLabel = getReasoningStatusLabel(reasoning, t);
  const allUnsupported = stops.every((stop) => !stop.supported);

  return (
    <div className={styles.sliderSection} data-web-shell-model-reasoning>
      <div className={styles.reasoningThinkingRow} data-web-shell-thinking-row>
        <span>{t('reasoning.effort')}</span>
        <span
          className={
            reasoning.enabled
              ? styles.sliderStatusActive
              : styles.sliderStatusMuted
          }
          data-web-shell-effort-status
        >
          {statusLabel}
        </span>
      </div>
      <div
        className={styles.effortSliderWrap}
        data-web-shell-effort-slider
        style={
          {
            '--effort-fill': `${fillPercent}%`,
            '--effort-thumb': `${thumbPercent}%`,
          } as CSSProperties
        }
      >
        <div className={styles.effortSliderTrack} aria-hidden="true">
          <div className={styles.effortSliderFill} />
          {stops.map((stop, index) => {
            const dotPos = maxIndex === 0 ? 50 : (index / maxIndex) * 100;
            const filled =
              hasKnownActive && reasoning.enabled && index <= activeIndex;
            return (
              <span
                key={stop.value}
                className={`${styles.effortSliderDot}${
                  filled ? ` ${styles.effortSliderDotFilled}` : ''
                }`}
                style={{ insetInlineStart: `${dotPos}%` }}
              />
            );
          })}
          <span
            className={`${styles.effortSliderThumb}${
              hasKnownActive && reasoning.enabled
                ? ` ${styles.effortSliderThumbActive}`
                : ''
            }`}
          />
        </div>
        <input
          type="range"
          min={0}
          max={maxIndex}
          step={1}
          value={activeIndex}
          className={styles.effortSliderInput}
          aria-label={t('reasoning.effort')}
          aria-valuetext={statusLabel}
          data-web-shell-effort-range=""
          disabled={!onSelect || allUnsupported}
          aria-disabled={busy || undefined}
          onChange={(event) => {
            const nextStop = stops[Number(event.currentTarget.value)];
            if (nextStop && nextStop.supported) select(nextStop.value);
          }}
        />
      </div>
      <div
        className={styles.effortStops}
        role="group"
        aria-label={t('reasoning.effort')}
      >
        {stops.map((stop) => (
          <button
            key={stop.value}
            type="button"
            className={`${styles.effortStopBtn}${
              stop.active ? ` ${styles.effortStopBtnActive}` : ''
            }`}
            aria-pressed={stop.active}
            data-web-shell-effort={stop.value}
            disabled={!onSelect || !stop.supported}
            aria-disabled={busy || undefined}
            onClick={() => select(stop.value)}
          >
            {getStopLabel(stop.value, t)}
          </button>
        ))}
      </div>
    </div>
  );
}
