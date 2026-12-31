/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { useEffect, useRef, useState } from 'react';
import { Text, useIsScreenReaderEnabled } from 'ink';
import { theme } from '../../semantic-colors.js';
import { themeManager } from '../../themes/theme-manager.js';
import {
  buildShimmerSegments,
  getSettleColor,
  SETTLE_EASE_OUT,
  SETTLE_FRAME_MS,
  SHIMMER_FRAME_MS,
  shouldUseMotionTransitions,
} from '../../utils/working-cadence.js';

export interface ShimmerTextProps {
  text: string;
  /** When true, sweeps a soft luminance wave across `text`. */
  active: boolean;
  /**
   * Optional monotonic trigger (e.g. completed step count) to play a single
   * ~200ms completion settle glow even when `active` is false.
   */
  settleKey?: number;
  /** Resting color when `active` is false. */
  color?: string;
  /** Base color of the shimmer trough when `active` is true. */
  shimmerBaseColor?: string;
  /** Peak highlight color of the shimmer crest. */
  shimmerPeakColor?: string;
  /** Peak flash color used during completion settle ease-out. */
  settleFlashColor?: string;
  bold?: boolean;
  wrap?: React.ComponentProps<typeof Text>['wrap'];
}

/**
 * Renders text with a restrained Grok/Linear-style liquid luminance shimmer
 * while active, and a brief ~200ms ease-out settle when transitioning from
 * active -> idle (or when `settleKey` advances). Zero layout shift and zero
 * ongoing timers once settled; automatically static in CI/non-TTY/NO_COLOR/tests.
 */
export const ShimmerText: React.FC<ShimmerTextProps> = ({
  text,
  active,
  settleKey,
  color,
  shimmerBaseColor,
  shimmerPeakColor,
  settleFlashColor,
  bold,
  wrap,
}) => {
  const isScreenReaderEnabled = useIsScreenReaderEnabled();
  const activeTheme = themeManager.getActiveTheme();
  const noColor = activeTheme.name === 'NoColor';
  const isLight = activeTheme.type === 'light';
  const motionEnabled =
    !isScreenReaderEnabled && !noColor && shouldUseMotionTransitions();

  const [shimmerFrame, setShimmerFrame] = useState(0);
  const [settleStep, setSettleStep] = useState(-1);
  const prevActiveRef = useRef(active);
  const prevSettleKeyRef = useRef(settleKey);

  // Trigger a one-shot settle ease-out on live active -> idle transition
  // or when settleKey increments.
  useEffect(() => {
    const wasActive = prevActiveRef.current;
    prevActiveRef.current = active;
    const prevKey = prevSettleKeyRef.current;
    prevSettleKeyRef.current = settleKey;

    if (!motionEnabled) {
      setSettleStep(-1);
      return;
    }

    const transitionedToSettled = wasActive && !active;
    const keyAdvanced =
      !active &&
      settleKey !== undefined &&
      prevKey !== undefined &&
      settleKey > prevKey;

    if (active) {
      setSettleStep(-1);
    } else if (transitionedToSettled || keyAdvanced) {
      setSettleStep(0);
    }
  }, [active, settleKey, motionEnabled]);

  // Shimmer animation timer (runs only while active).
  useEffect(() => {
    if (!active || !motionEnabled) {
      setShimmerFrame(0);
      return;
    }
    const timer = setInterval(() => {
      setShimmerFrame((f) => f + 1);
    }, SHIMMER_FRAME_MS);
    return () => clearInterval(timer);
  }, [active, motionEnabled]);

  // One-shot settle ease-out timer (stops itself cleanly after ~200ms).
  useEffect(() => {
    if (settleStep < 0 || !motionEnabled) return;
    if (settleStep >= SETTLE_EASE_OUT.length - 1) {
      setSettleStep(-1);
      return;
    }
    const timer = setTimeout(() => {
      setSettleStep((s) => s + 1);
    }, SETTLE_FRAME_MS);
    return () => clearTimeout(timer);
  }, [settleStep, motionEnabled]);

  if (active && motionEnabled) {
    const base = shimmerBaseColor ?? theme.text.secondary;
    const peak =
      shimmerPeakColor ??
      (isLight ? theme.text.primary : (theme.text.primary ?? '#F4F4F5'));
    const segments = buildShimmerSegments(text, shimmerFrame, {
      baseColor: base,
      peakColor: peak,
    });
    return (
      <Text bold={bold} wrap={wrap}>
        {segments.map((seg, idx) => (
          <Text key={idx} color={seg.color}>
            {seg.text}
          </Text>
        ))}
      </Text>
    );
  }

  const settledColor =
    settleStep >= 0
      ? getSettleColor(
          settleStep,
          color ?? theme.text.secondary,
          settleFlashColor ?? theme.text.primary,
        )
      : color;

  return (
    <Text color={settledColor} bold={bold} wrap={wrap}>
      {text}
    </Text>
  );
};
