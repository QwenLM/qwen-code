/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Minimal navigator surface the iOS-browser predicate reads, so the same
 * decision can run against a live navigator, an SSR/worker absence, or an
 * emulated Playwright device.
 */
export interface IosBrowserNavigator {
  userAgent?: string | null;
  platform?: string | null;
  maxTouchPoints?: number | null;
}

/**
 * True on iOS / iPadOS WebKit browsers, where the system always attaches a
 * native keyboard-dismissal control (the iOS Form Input Accessory Bar or
 * iPadOS dismiss key) whenever a `<textarea>` is focused.
 */
export function isIosBrowser(
  nav: IosBrowserNavigator | null | undefined = typeof navigator !== 'undefined'
    ? navigator
    : undefined,
): boolean {
  if (!nav) return false;
  const ua = nav.userAgent ?? '';
  if (/\b(?:iPhone|iPad|iPod)\b/i.test(ua) && !/\bAndroid\b/i.test(ua)) {
    return true;
  }
  const platform = nav.platform ?? '';
  const touchPoints = nav.maxTouchPoints ?? 0;
  return (
    touchPoints > 1 && (/\bMacintosh\b/i.test(ua) || platform === 'MacIntel')
  );
}

/**
 * Maps a Playwright project's device emulation onto the iOS-browser predicate
 * so e2e specs branch on the same decision the app makes at runtime.
 * Playwright exposes touch as a boolean and carries no `platform` /
 * `maxTouchPoints`, so a touch-emulating project stands in for the
 * multi-touch iPad that production's desktop-UA branch models.
 */
export function isIosMobileDevice(use: {
  userAgent?: string | null;
  hasTouch?: boolean | null;
}): boolean {
  return isIosBrowser({
    userAgent: use.userAgent,
    maxTouchPoints: use.hasTouch ? 2 : 0,
  });
}
