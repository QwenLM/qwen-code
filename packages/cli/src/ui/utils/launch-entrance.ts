/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export const ENTRANCE_FRAME_MS = 28;
export const ENTRANCE_STEPS = 11;

let entrancePlayed = false;

/**
 * Gates the one-shot ~300ms launch specular sweep so it runs only once per
 * interactive TTY session and silently degrades to the final settled frame in
 * CI, tests, non-TTY pipes, and NO_COLOR environments.
 */
export function shouldPlayLaunchEntrance(options?: {
  screenReader?: boolean;
  noColor?: boolean;
}): boolean {
  if (entrancePlayed) return false;
  if (options?.screenReader || options?.noColor) return false;
  if (process.env['NO_COLOR'] !== undefined) return false;
  if (process.env['CI']) return false;
  if (process.env['VITEST'] || process.env['NODE_ENV'] === 'test') return false;
  if (!process.stdout?.isTTY) return false;
  return true;
}

export function markLaunchEntrancePlayed(): void {
  entrancePlayed = true;
}

/** Test-only reset for deterministic unit testing. */
export function resetLaunchEntranceForTest(): void {
  entrancePlayed = false;
}

function hexToRgb(hex: string): [number, number, number] {
  const clean = hex.startsWith('#') ? hex.slice(1) : hex;
  const n = Number.parseInt(clean, 16);
  return [(n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff];
}

function rgbToHex(r: number, g: number, b: number): string {
  const clamp = (v: number) =>
    Math.max(0, Math.min(255, Math.round(v)))
      .toString(16)
      .padStart(2, '0');
  return `#${clamp(r)}${clamp(g)}${clamp(b)}`;
}

function blendRgb(
  a: readonly [number, number, number],
  b: readonly [number, number, number],
  t: number,
): [number, number, number] {
  const k = Math.max(0, Math.min(1, t));
  return [
    a[0] + (b[0] - a[0]) * k,
    a[1] + (b[1] - a[1]) * k,
    a[2] + (b[2] - a[2]) * k,
  ];
}

function sampleStops(
  stops: ReadonlyArray<[number, number, number]>,
  t: number,
): [number, number, number] {
  if (stops.length === 1) return stops[0]!;
  const clamped = Math.max(0, Math.min(1, t));
  const scaled = clamped * (stops.length - 1);
  const idx = Math.min(stops.length - 2, Math.floor(scaled));
  return blendRgb(stops[idx]!, stops[idx + 1]!, scaled - idx);
}

/**
 * Computes per-character hex colors for one row of the QWEN ASCII wordmark
 * during the diagonal specular light sweep (`0 <= progress < 1`).
 * Returns `null` once settled (`progress >= 1`) so callers drop straight back
 * to the standard static gradient logo.
 */
export function computeSpecularLogoRowColors(
  baseStops: readonly string[],
  lineLength: number,
  rowIndex: number,
  progress: number,
  isLight = false,
): string[] | null {
  if (progress >= 1 || baseStops.length === 0 || lineLength <= 0) {
    return null;
  }
  const rgbStops = baseStops.map(hexToRgb);
  const peakRgb: [number, number, number] = isLight
    ? [233, 213, 255] // crisp light lavender highlight
    : [245, 243, 255]; // crisp metallic lavender-white sheen
  const preWakeRgb: [number, number, number] = isLight
    ? [188, 178, 214]
    : [76, 70, 100];

  const front = progress * (lineLength + 14) - 5;
  const rowFront = front - rowIndex * 1.4;
  const denom = Math.max(1, lineLength - 1);
  const colors: string[] = [];

  for (let ci = 0; ci < lineLength; ci++) {
    const base = sampleStops(rgbStops, ci / denom);
    const delta = ci - rowFront;
    let rgb = base;

    if (delta > 3.5) {
      // Slightly muted before the light wave reaches this column.
      const muteAmount = Math.min(1, (delta - 3.5) / 6) * 0.42;
      rgb = blendRgb(base, preWakeRgb, muteAmount);
    }

    const absD = Math.abs(delta);
    if (absD < 6) {
      const sheen = Math.exp(-(absD * absD) / 6.5) * 0.72;
      rgb = blendRgb(rgb, peakRgb, sheen);
    }

    colors.push(rgbToHex(rgb[0], rgb[1], rgb[2]));
  }
  return colors;
}

/**
 * Eased horizontal draw-in for the metadata hairline rule, preserving total
 * column width with trailing spaces so the header never shifts layout.
 */
export function computeHairlineReveal(
  totalWidth: number,
  progress: number,
): { drawn: number; trail: number } {
  if (totalWidth <= 0) return { drawn: 0, trail: 0 };
  if (progress >= 1) return { drawn: totalWidth, trail: 0 };
  const clamped = Math.max(0, progress);
  const eased = 1 - Math.pow(1 - clamped, 3);
  const drawn = Math.max(
    1,
    Math.min(totalWidth, Math.round(totalWidth * eased)),
  );
  return { drawn, trail: totalWidth - drawn };
}
