/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export type WorkingPhase = 'thinking' | 'streaming' | 'waiting';

const THINKING_DARK_RAMP = [
  '#71717A',
  '#8B7CF6',
  '#A5B4FC',
  '#8B7CF6',
] as const;
const STREAMING_DARK_RAMP = [
  '#7CC4FA',
  '#82AAFF',
  '#A5B4FC',
  '#82AAFF',
] as const;
const THINKING_LIGHT_RAMP = [
  '#71717A',
  '#6351D4',
  '#4F46E5',
  '#6351D4',
] as const;
const STREAMING_LIGHT_RAMP = [
  '#0E7490',
  '#1D4ED8',
  '#3B4FC4',
  '#1D4ED8',
] as const;

/**
 * Harmonic 4-step breathing luminance color synchronized to the existing
 * spinner frame index (zero extra timers, zero layout shift).
 */
export function getWorkingPulseColor(
  frameIndex: number,
  phase: WorkingPhase,
  options?: { isLight?: boolean; noColor?: boolean },
): string | undefined {
  if (options?.noColor) return undefined;
  const isLight = Boolean(options?.isLight);
  if (phase === 'waiting') {
    return isLight ? '#A16207' : '#C9A24B';
  }
  // Advance one luminance stop every 2 spinner ticks for a calm instrument cadence.
  const step = Math.floor(Math.max(0, frameIndex) / 2) % 4;
  if (phase === 'streaming') {
    return isLight ? STREAMING_LIGHT_RAMP[step] : STREAMING_DARK_RAMP[step];
  }
  return isLight ? THINKING_LIGHT_RAMP[step] : THINKING_DARK_RAMP[step];
}
