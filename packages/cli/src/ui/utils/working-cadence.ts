/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export type WorkingPhase = 'thinking' | 'streaming' | 'waiting';

const THINKING_DARK_RAMP = [
  '#6D5BD0',
  '#8B7CF6',
  '#C4B5FD',
  '#8B7CF6',
] as const;
const STREAMING_DARK_RAMP = [
  '#38BDF8',
  '#7CC4FA',
  '#BAE6FD',
  '#7CC4FA',
] as const;
const THINKING_LIGHT_RAMP = [
  '#5B21B6',
  '#6D28D9',
  '#8B5CF6',
  '#6D28D9',
] as const;
const STREAMING_LIGHT_RAMP = [
  '#0369A1',
  '#0284C7',
  '#0EA5E9',
  '#0284C7',
] as const;

/**
 * Harmonic 4-step breathing luminance color synchronized to the existing
 * spinner frame index (zero extra timers, zero layout shift):
 * - thinking: soft brand violet
 * - streaming: crisp ice-blue
 * - waiting: steady warm amber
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
  const step = Math.floor(Math.max(0, frameIndex) / 2) % 4;
  if (phase === 'streaming') {
    return isLight ? STREAMING_LIGHT_RAMP[step] : STREAMING_DARK_RAMP[step];
  }
  return isLight ? THINKING_LIGHT_RAMP[step] : THINKING_DARK_RAMP[step];
}
