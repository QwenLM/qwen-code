/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { CARE_MODE_MIN_FONT_SCALE } from '../care-mode/care-mode';
import { writeUiPreference } from '../config/desktop-ui-preferences';

export const FONT_SCALE_STORAGE_KEY = 'qwen-code-web-shell-font-scale';

export const FONT_SCALE_PREFERENCES = [
  'system',
  'standard',
  'large',
  'xlarge',
  'xxlarge',
] as const;

export type FontScalePreference = (typeof FONT_SCALE_PREFERENCES)[number];

export const FONT_SCALE_PRESET_ORDER = [
  'standard',
  'large',
  'xlarge',
  'xxlarge',
] as const;

export type FixedFontScalePreference = (typeof FONT_SCALE_PRESET_ORDER)[number];

export const DEFAULT_FONT_SCALE_PREFERENCE: FontScalePreference = 'standard';

export const FONT_SCALE_MIN = 1;
export const FONT_SCALE_MAX = 1.6;
export const DEFAULT_BROWSER_ROOT_FONT_SIZE = 16;
export const TERMINAL_BASE_FONT_SIZE = 13;

export const FIXED_FONT_SCALE_VALUES: Record<FixedFontScalePreference, number> =
  {
    standard: 1,
    large: 1.15,
    xlarge: 1.3,
    xxlarge: 1.5,
  };

export interface TypographyTokens {
  scale: number;
  text3xs: string;
  text2xs: string;
  textXs: string;
  textSm: string;
  textBase: string;
  textMd: string;
  textLg: string;
  textCode: string;
  leadingBody: string;
  leadingScale: string;
}

export const FONT_SCALE_CSS_VAR_NAMES = [
  '--web-shell-font-scale',
  '--web-shell-text-3xs',
  '--web-shell-text-2xs',
  '--web-shell-text-xs',
  '--web-shell-text-sm',
  '--web-shell-text-base',
  '--web-shell-text-md',
  '--web-shell-text-lg',
  '--web-shell-text-code',
  '--web-shell-leading-body',
  '--web-shell-leading-scale',
] as const;

function roundTo(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

function formatPx(value: number): string {
  return `${roundTo(value, 1)}px`;
}

export function isFontScalePreference(
  value: unknown,
): value is FontScalePreference {
  return (
    typeof value === 'string' &&
    (FONT_SCALE_PREFERENCES as readonly string[]).includes(value)
  );
}

export function clampFontScale(scale: number): number {
  if (!Number.isFinite(scale) || scale <= 0) {
    return FONT_SCALE_MIN;
  }
  const clamped = Math.min(FONT_SCALE_MAX, Math.max(FONT_SCALE_MIN, scale));
  return roundTo(clamped, 3);
}

/**
 * Reads the standalone document's root font size without ever mutating `<html>`.
 * Falls back to `1` when the DOM is unavailable or reports an invalid value.
 */
export function readSystemRootFontScale(): number {
  if (typeof document === 'undefined') {
    return FONT_SCALE_MIN;
  }
  const root = document.documentElement;
  if (!root) {
    return FONT_SCALE_MIN;
  }
  const view =
    document.defaultView ?? (typeof window !== 'undefined' ? window : null);
  if (!view?.getComputedStyle) {
    return FONT_SCALE_MIN;
  }
  try {
    const raw = view.getComputedStyle(root).fontSize;
    const parsed = Number.parseFloat(raw);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      return FONT_SCALE_MIN;
    }
    return clampFontScale(parsed / DEFAULT_BROWSER_ROOT_FONT_SIZE);
  } catch {
    return FONT_SCALE_MIN;
  }
}

export function resolveFontScale(
  preference: FontScalePreference,
  options?: { standalone?: boolean; careMode?: boolean },
): number {
  const baseScale =
    preference === 'system'
      ? options?.standalone
        ? readSystemRootFontScale()
        : FONT_SCALE_MIN
      : FIXED_FONT_SCALE_VALUES[preference];
  return options?.careMode
    ? clampFontScale(Math.max(baseScale, CARE_MODE_MIN_FONT_SCALE))
    : baseScale;
}

export function computeTypographyTokens(scale: number): TypographyTokens {
  const s = clampFontScale(scale);
  const delta = s - 1;
  const leading = Math.min(1.8, roundTo(1.6 + delta * 0.36, 2));
  return {
    scale: s,
    text3xs: formatPx(10 * (1 + delta * 1.24)),
    text2xs: formatPx(11 * (1 + delta * 1.18)),
    textXs: formatPx(12 * (1 + delta * 1.12)),
    textSm: formatPx(13 * (1 + delta * 1.05)),
    textBase: formatPx(14 * s),
    textMd: formatPx(15 * (1 + delta * 0.9)),
    textLg: formatPx(16 * (1 + delta * 0.8)),
    textCode: formatPx(13 * (1 + delta * 0.96)),
    leadingBody: String(leading),
    // Multiplier for surfaces whose own baseline leading is not 1.6, so they
    // relax with the scale without moving their standard-preset line box.
    leadingScale: String(roundTo(leading / 1.6, 4)),
  };
}

export function getFontScaleCssVars(scale: number): Record<string, string> {
  const tokens = computeTypographyTokens(scale);
  return {
    '--web-shell-font-scale': String(tokens.scale),
    '--web-shell-text-3xs': tokens.text3xs,
    '--web-shell-text-2xs': tokens.text2xs,
    '--web-shell-text-xs': tokens.textXs,
    '--web-shell-text-sm': tokens.textSm,
    '--web-shell-text-base': tokens.textBase,
    '--web-shell-text-md': tokens.textMd,
    '--web-shell-text-lg': tokens.textLg,
    '--web-shell-text-code': tokens.textCode,
    '--web-shell-leading-body': tokens.leadingBody,
    '--web-shell-leading-scale': tokens.leadingScale,
  };
}

export function applyFontScaleToElement(
  element: HTMLElement | null | undefined,
  preference: FontScalePreference,
  scale: number,
): void {
  if (!element) return;
  element.setAttribute('data-web-shell-font-scale', preference);
  const vars = getFontScaleCssVars(scale);
  for (const name of FONT_SCALE_CSS_VAR_NAMES) {
    const value = vars[name];
    if (value !== undefined) {
      element.style.setProperty(name, value);
    }
  }
  notifyFontScaleDomApplied();
}

export function computeTerminalFontSize(
  scale: number,
  baseFontSize = TERMINAL_BASE_FONT_SIZE,
): number {
  const safeBase =
    Number.isFinite(baseFontSize) && baseFontSize > 0
      ? baseFontSize
      : TERMINAL_BASE_FONT_SIZE;
  return Math.max(10, Math.round(safeBase * clampFontScale(scale)));
}

export function readElementFontScale(
  element: HTMLElement | null | undefined,
): number {
  if (!element) return FONT_SCALE_MIN;
  const view =
    element.ownerDocument?.defaultView ??
    (typeof window !== 'undefined' ? window : null);

  let current: HTMLElement | null = element;
  while (current) {
    const inlineRaw = current.style
      .getPropertyValue('--web-shell-font-scale')
      .trim();
    if (inlineRaw) {
      return clampFontScale(Number.parseFloat(inlineRaw));
    }
    if (view?.getComputedStyle) {
      try {
        const computedRaw = view
          .getComputedStyle(current)
          .getPropertyValue('--web-shell-font-scale')
          .trim();
        if (computedRaw) {
          return clampFontScale(Number.parseFloat(computedRaw));
        }
      } catch {
        // Ignore detached or cross-realm computed style errors.
      }
    }
    if (current.parentElement) {
      current = current.parentElement;
    } else {
      const rootNode = current.getRootNode?.();
      current =
        typeof ShadowRoot !== 'undefined' &&
        rootNode instanceof ShadowRoot &&
        rootNode.host instanceof HTMLElement
          ? rootNode.host
          : null;
    }
  }
  return FONT_SCALE_MIN;
}

function getDefaultStorage(): Storage | null {
  try {
    if (typeof window === 'undefined' || !window.localStorage) {
      return null;
    }
    return window.localStorage;
  } catch {
    return null;
  }
}

export function readStoredFontScalePreference(
  storage?: Pick<Storage, 'getItem'> | null,
): FontScalePreference {
  const target = storage !== undefined ? storage : getDefaultStorage();
  if (!target) return DEFAULT_FONT_SCALE_PREFERENCE;
  try {
    const raw = target.getItem(FONT_SCALE_STORAGE_KEY);
    return isFontScalePreference(raw) ? raw : DEFAULT_FONT_SCALE_PREFERENCE;
  } catch {
    return DEFAULT_FONT_SCALE_PREFERENCE;
  }
}

export function writeStoredFontScalePreference(
  preference: FontScalePreference,
  storage?: Pick<Storage, 'setItem'> | null,
): void {
  const target = storage !== undefined ? storage : getDefaultStorage();
  if (!target) return;
  try {
    if (storage === undefined)
      writeUiPreference(FONT_SCALE_STORAGE_KEY, preference);
    else target.setItem(FONT_SCALE_STORAGE_KEY, preference);
  } catch {
    // Storage may be unavailable or full in private browsing modes.
  }
}

const SCALE_EPSILON = 0.001;

function effectiveScaleFor(
  current: FontScalePreference,
  resolvedScale: number | undefined,
  floor: number,
): number {
  return clampFontScale(
    Math.max(
      resolvedScale ??
        (current === 'system'
          ? FONT_SCALE_MIN
          : FIXED_FONT_SCALE_VALUES[current]),
      floor,
    ),
  );
}

function floorPresetFor(floor: number): FixedFontScalePreference {
  return (
    FONT_SCALE_PRESET_ORDER.find(
      (preset) => FIXED_FONT_SCALE_VALUES[preset] >= floor - SCALE_EPSILON,
    ) ?? FONT_SCALE_PRESET_ORDER[0]
  );
}

export function stepFontScalePreference(
  current: FontScalePreference,
  direction: -1 | 1,
  resolvedScale?: number,
  minScale = FONT_SCALE_MIN,
): FixedFontScalePreference {
  const floor = clampFontScale(minScale);
  if (current !== 'system' && floor <= FONT_SCALE_MIN + SCALE_EPSILON) {
    const idx = FONT_SCALE_PRESET_ORDER.indexOf(current);
    const nextIdx = Math.min(
      FONT_SCALE_PRESET_ORDER.length - 1,
      Math.max(0, idx + direction),
    );
    return FONT_SCALE_PRESET_ORDER[nextIdx]!;
  }
  const effectiveScale = effectiveScaleFor(current, resolvedScale, floor);
  if (direction > 0) {
    const next = FONT_SCALE_PRESET_ORDER.find(
      (preset) =>
        FIXED_FONT_SCALE_VALUES[preset] > effectiveScale + SCALE_EPSILON,
    );
    return next ?? FONT_SCALE_PRESET_ORDER[FONT_SCALE_PRESET_ORDER.length - 1]!;
  }
  for (let i = FONT_SCALE_PRESET_ORDER.length - 1; i >= 0; i -= 1) {
    const preset = FONT_SCALE_PRESET_ORDER[i]!;
    if (
      FIXED_FONT_SCALE_VALUES[preset] < effectiveScale - SCALE_EPSILON &&
      FIXED_FONT_SCALE_VALUES[preset] >= floor - SCALE_EPSILON
    ) {
      return preset;
    }
  }
  return floorPresetFor(floor);
}

export function canStepFontScale(
  current: FontScalePreference,
  direction: -1 | 1,
  resolvedScale?: number,
  minScale = FONT_SCALE_MIN,
): boolean {
  const floor = clampFontScale(minScale);
  if (current !== 'system' && floor <= FONT_SCALE_MIN + SCALE_EPSILON) {
    const idx = FONT_SCALE_PRESET_ORDER.indexOf(current);
    return direction < 0 ? idx > 0 : idx < FONT_SCALE_PRESET_ORDER.length - 1;
  }
  const effectiveScale = effectiveScaleFor(current, resolvedScale, floor);
  if (direction > 0) {
    return (
      effectiveScale <
      FIXED_FONT_SCALE_VALUES[
        FONT_SCALE_PRESET_ORDER[FONT_SCALE_PRESET_ORDER.length - 1]!
      ] -
        SCALE_EPSILON
    );
  }
  return effectiveScale > floor + SCALE_EPSILON;
}

export function cycleFontScalePreference(
  current: FontScalePreference,
  resolvedScale?: number,
  minScale = FONT_SCALE_MIN,
): FixedFontScalePreference {
  const floor = clampFontScale(minScale);
  if (current !== 'system' && floor <= FONT_SCALE_MIN + SCALE_EPSILON) {
    const idx = FONT_SCALE_PRESET_ORDER.indexOf(current);
    return FONT_SCALE_PRESET_ORDER[(idx + 1) % FONT_SCALE_PRESET_ORDER.length]!;
  }
  const effectiveScale = effectiveScaleFor(current, resolvedScale, floor);
  const next = FONT_SCALE_PRESET_ORDER.find(
    (preset) =>
      FIXED_FONT_SCALE_VALUES[preset] > effectiveScale + SCALE_EPSILON,
  );
  if (next) {
    return next;
  }
  return floorPresetFor(floor);
}

export function formatFontScalePercent(scale: number): string {
  return `${Math.round(clampFontScale(scale) * 100)}%`;
}

type FontScaleStoreListener = (preference: FontScalePreference) => void;

const storeListeners = new Set<FontScaleStoreListener>();

export function subscribeFontScaleStore(
  listener: FontScaleStoreListener,
): () => void {
  storeListeners.add(listener);
  return () => {
    storeListeners.delete(listener);
  };
}

/**
 * Announces an in-memory preference change. The new preference travels with
 * the notification so same-page providers never depend on a storage write that
 * may have been swallowed (blocked/partitioned storage).
 */
export function notifyFontScaleStore(preference: FontScalePreference): void {
  for (const listener of storeListeners) {
    listener(preference);
  }
}

type DomAppliedListener = () => void;

const domAppliedListeners = new Set<DomAppliedListener>();

export function subscribeFontScaleDomApplied(
  listener: DomAppliedListener,
): () => void {
  domAppliedListeners.add(listener);
  return () => {
    domAppliedListeners.delete(listener);
  };
}

function notifyFontScaleDomApplied(): void {
  for (const listener of domAppliedListeners) {
    listener();
  }
}
