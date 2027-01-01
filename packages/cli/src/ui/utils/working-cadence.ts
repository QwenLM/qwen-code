/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export type WorkingPhase = 'thinking' | 'streaming' | 'tool' | 'waiting';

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
const TOOL_DARK_RAMP = ['#60A5FA', '#818CF8', '#A5B4FC', '#818CF8'] as const;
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
const TOOL_LIGHT_RAMP = ['#0369A1', '#4F46E5', '#6366F1', '#4F46E5'] as const;

export const SHIMMER_FRAME_MS = 42;
export const SETTLE_FRAME_MS = 48;
export const SETTLE_EASE_OUT = [1, 0.65, 0.35, 0.12, 0] as const;

const HEX_COLOR_RE = /^#([0-9a-f]{6})$/i;

/**
 * Enable subtle color-luminance transitions (shimmer & completion settle)
 * only on interactive true-color terminals. Disabled automatically in CI,
 * non-TTY, NO_COLOR, tmux, and Vitest; overridable via QWEN_STREAM_SMOOTH=1|0.
 */
export function shouldUseMotionTransitions(
  env: NodeJS.ProcessEnv = process.env,
  isTTY: boolean = Boolean(process.stdout?.isTTY),
): boolean {
  const override = env['QWEN_STREAM_SMOOTH']?.trim().toLowerCase();
  if (override === '0' || override === 'false' || override === 'off') {
    return false;
  }
  if (override === '1' || override === 'true' || override === 'on') {
    return true;
  }
  if (!isTTY) return false;
  if (env['CI'] || env['NO_COLOR'] || env['VITEST'] || env['TMUX']) {
    return false;
  }
  return true;
}

export function parseHexColor(
  color: string | undefined,
): [number, number, number] | null {
  if (!color) return null;
  const match = HEX_COLOR_RE.exec(color.trim());
  if (!match) return null;
  const num = parseInt(match[1], 16);
  return [(num >> 16) & 0xff, (num >> 8) & 0xff, num & 0xff];
}

function toHexChannel(value: number): string {
  return Math.max(0, Math.min(255, Math.round(value)))
    .toString(16)
    .padStart(2, '0');
}

/**
 * Linearly blend two `#RRGGBB` colors by `t` in `[0, 1]`.
 * Falls back to `toColor` (when t >= 0.5) or `fromColor` if either input is
 * not a 6-digit hex color (e.g. named ANSI colors).
 */
export function blendHexColors(
  fromColor: string | undefined,
  toColor: string | undefined,
  t: number,
): string | undefined {
  const clamped = Math.max(0, Math.min(1, t));
  const from = parseHexColor(fromColor);
  const to = parseHexColor(toColor);
  if (!from || !to) {
    return clamped >= 0.5 ? (toColor ?? fromColor) : (fromColor ?? toColor);
  }
  const r = from[0] + (to[0] - from[0]) * clamped;
  const g = from[1] + (to[1] - from[1]) * clamped;
  const b = from[2] + (to[2] - from[2]) * clamped;
  return `#${toHexChannel(r)}${toHexChannel(g)}${toHexChannel(b)}`;
}

export interface ShimmerSegment {
  text: string;
  color: string | undefined;
}

/**
 * Partition `text` into minimal contiguous color spans representing a soft
 * raised-cosine highlight band gliding across the text. Adjacent code points
 * quantized to the same luminance level are merged to keep React/Ink spans
 * tiny (typically 3-7 spans per line).
 */
export function buildShimmerSegments(
  text: string,
  frameIndex: number,
  options: {
    baseColor?: string;
    peakColor?: string;
    radius?: number;
    pauseFrames?: number;
  },
): ShimmerSegment[] {
  if (!text) return [];
  const chars = Array.from(text);
  const base = parseHexColor(options.baseColor);
  const peak = parseHexColor(options.peakColor);
  if (!base || !peak) {
    return [{ text, color: options.baseColor }];
  }

  const radius = Math.max(2, options.radius ?? 5);
  const pause = Math.max(4, options.pauseFrames ?? 12);
  const span = chars.length + radius * 2 + pause;
  const head = (Math.max(0, frameIndex) % span) - radius;

  const segments: ShimmerSegment[] = [];
  let currentLevel = -1;
  let currentChunk = '';

  for (let i = 0; i < chars.length; i++) {
    const dist = Math.abs(i - head);
    const raw =
      dist >= radius ? 0 : 0.5 * (1 + Math.cos((Math.PI * dist) / radius));
    // Quantize to 5 smooth steps: 0, 0.25, 0.5, 0.75, 1.0
    const level = Math.round(raw * 4) / 4;
    if (level === currentLevel) {
      currentChunk += chars[i];
    } else {
      if (currentChunk) {
        segments.push({
          text: currentChunk,
          color:
            currentLevel === 0
              ? options.baseColor
              : blendHexColors(
                  options.baseColor,
                  options.peakColor,
                  currentLevel,
                ),
        });
      }
      currentLevel = level;
      currentChunk = chars[i];
    }
  }
  if (currentChunk) {
    segments.push({
      text: currentChunk,
      color:
        currentLevel === 0
          ? options.baseColor
          : blendHexColors(options.baseColor, options.peakColor, currentLevel),
    });
  }
  return segments;
}

/**
 * Compute the ease-out color at `step` (0..SETTLE_EASE_OUT.length - 1) as a
 * newly settled tool or summary eases from `flashColor` into `settledColor`.
 */
export function getSettleColor(
  step: number,
  settledColor: string | undefined,
  flashColor: string | undefined,
): string | undefined {
  if (step < 0 || step >= SETTLE_EASE_OUT.length) {
    return settledColor;
  }
  const t = SETTLE_EASE_OUT[step];
  if (t <= 0) return settledColor;
  return blendHexColors(settledColor, flashColor, t);
}

/**
 * Harmonic 4-step breathing luminance color synchronized to the existing
 * spinner frame index (zero extra timers, zero layout shift):
 * - thinking: soft brand violet
 * - streaming: crisp ice-blue
 * - tool: calm indigo-blue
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
  if (phase === 'tool') {
    return isLight ? TOOL_LIGHT_RAMP[step] : TOOL_DARK_RAMP[step];
  }
  return isLight ? THINKING_LIGHT_RAMP[step] : THINKING_DARK_RAMP[step];
}
