/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { useEffect, useState } from 'react';
import { Text, useIsScreenReaderEnabled } from 'ink';
import InkSpinner from 'ink-spinner';
import type { SpinnerName } from 'cli-spinners';
import { useStreamingContext } from '../contexts/StreamingContext.js';
import { StreamingState } from '../types.js';
import {
  SCREEN_READER_LOADING,
  SCREEN_READER_RESPONDING,
} from '../textConstants.js';
import { SPINNER_FRAMES, SPINNER_INTERVAL_MS } from '../constants.js';
import { theme } from '../semantic-colors.js';
import { themeManager } from '../themes/theme-manager.js';
import {
  getWorkingPulseColor,
  type WorkingPhase,
} from '../utils/working-cadence.js';

const TMUX_SPINNER_INTERVAL_MS = 750;
const TMUX_SPINNER_FRAMES = ['. ', '..'];

interface RespondingSpinnerProps {
  /**
   * Optional string to display when not in Responding state.
   * If not provided and not Responding, renders null.
   */
  nonRespondingDisplay?: string;
  spinnerType?: SpinnerName;
  /** Phase-aware subtle luminance cadence ('thinking' | 'streaming' | 'waiting'). */
  phase?: WorkingPhase;
}

export const RespondingSpinner: React.FC<RespondingSpinnerProps> = ({
  nonRespondingDisplay,
  spinnerType = 'dots',
  phase,
}) => {
  const streamingState = useStreamingContext();
  const isScreenReaderEnabled = useIsScreenReaderEnabled();
  if (streamingState === StreamingState.Responding) {
    return (
      <Spinner
        spinnerType={spinnerType}
        altText={SCREEN_READER_RESPONDING}
        phase={phase}
      />
    );
  } else if (nonRespondingDisplay) {
    const activeTheme = themeManager.getActiveTheme();
    const waitingColor =
      phase === 'waiting'
        ? getWorkingPulseColor(0, 'waiting', {
            isLight: activeTheme.type === 'light',
            noColor: activeTheme.name === 'NoColor',
          })
        : undefined;
    return isScreenReaderEnabled ? (
      <Text>{SCREEN_READER_LOADING}</Text>
    ) : (
      <Text color={waitingColor ?? theme.text.primary}>
        {nonRespondingDisplay}
      </Text>
    );
  }
  return null;
};

interface SpinnerProps {
  spinnerType?: SpinnerName;
  altText?: string;
  phase?: WorkingPhase;
}

export const Spinner: React.FC<SpinnerProps> = ({
  spinnerType = 'dots',
  altText,
  phase,
}) => {
  const isScreenReaderEnabled = useIsScreenReaderEnabled();
  const isTmux = Boolean(process.env['TMUX']);
  const usePhasePulse = Boolean(phase) && spinnerType === 'dots' && !isTmux;
  const [frameIndex, setFrameIndex] = useState(0);

  useEffect(() => {
    if (isScreenReaderEnabled || (!isTmux && !usePhasePulse)) {
      return;
    }

    const interval = setInterval(
      () => {
        setFrameIndex((index) => index + 1);
      },
      isTmux ? TMUX_SPINNER_INTERVAL_MS : SPINNER_INTERVAL_MS,
    );

    return () => clearInterval(interval);
  }, [isScreenReaderEnabled, isTmux, usePhasePulse]);

  if (isScreenReaderEnabled) {
    return <Text>{altText}</Text>;
  }

  const activeTheme = themeManager.getActiveTheme();
  const pulseColor = phase
    ? getWorkingPulseColor(frameIndex, phase, {
        isLight: activeTheme.type === 'light',
        noColor: activeTheme.name === 'NoColor',
      })
    : undefined;

  if (isTmux) {
    // Note: must NOT wrap in <Box> here — Spinner is rendered inside a
    // <Text> in Footer.tsx (`<Text>...<Spinner /> {msg}</Text>`), and
    // Ink forbids <Box> nested inside <Text>. The 2-char fixed-width frames
    // already give us stable layout without an explicit width container.
    return (
      <Text color={pulseColor ?? theme.text.secondary}>
        {TMUX_SPINNER_FRAMES[frameIndex % TMUX_SPINNER_FRAMES.length]}
      </Text>
    );
  }

  if (usePhasePulse) {
    return (
      <Text color={pulseColor ?? theme.text.secondary}>
        {SPINNER_FRAMES[frameIndex % SPINNER_FRAMES.length]}
      </Text>
    );
  }

  return (
    <Text color={theme.text.secondary}>
      <InkSpinner type={spinnerType} />
    </Text>
  );
};
