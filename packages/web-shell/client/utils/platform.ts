/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Platform reads for gating the browser-local bridges (Local files, Use this
 * computer). Keyed on the OS/browser, never on viewport width or pointer media
 * queries, so a narrow desktop window or a touch-screen Windows laptop keeps
 * desktop behavior.
 */

interface NavigatorUAData {
  platform?: string;
  mobile?: boolean;
}

function currentNavigator(): Navigator | undefined {
  return typeof navigator === 'undefined' ? undefined : navigator;
}

function uaData(nav: Navigator | undefined): NavigatorUAData | undefined {
  return (nav as (Navigator & { userAgentData?: NavigatorUAData }) | undefined)
    ?.userAgentData;
}

function platformString(nav: Navigator | undefined): string {
  return uaData(nav)?.platform || nav?.platform || '';
}

/**
 * Resolves the browser's platform hint, falling back from an empty UA-CH
 * `userAgentData.platform` to legacy `navigator.platform`.
 */
export function getNavigatorPlatform(): string {
  return platformString(currentNavigator());
}

/** True on iOS/iPadOS (including desktop-mode iPad/iPhone) and Android. */
export function isMobilePlatform(): boolean {
  const nav = currentNavigator();
  if (nav === undefined) return false;
  const ua = nav.userAgent ?? '';
  if (/iPhone|iPad|iPod/.test(ua) || /Android/.test(ua)) return true;
  if (uaData(nav)?.mobile === true) return true;
  const platform = platformString(nav);
  if (/iPhone|iPad|iPod|Android/i.test(platform)) return true;
  // Desktop-site Safari/Chrome can present a desktop UA while retaining touch
  // evidence. Only mac-like evidence can use this branch without classifying
  // an ordinary Windows touch-screen laptop as a phone.
  return (
    (!platform || /mac/i.test(platform)) &&
    /Macintosh|Mac OS X/.test(ua) &&
    (nav.maxTouchPoints ?? 0) > 1
  );
}

/**
 * True only on a macOS desktop. The desktop relay installer is darwin-only
 * (`node-repl-mcp desktop-relay install`), so this is the one platform where
 * "Use this computer" can ever succeed.
 */
export function isDesktopMacPlatform(): boolean {
  if (isMobilePlatform()) return false;
  const nav = currentNavigator();
  if (nav === undefined) return false;
  const platform = platformString(nav);
  if (platform) return /mac/i.test(platform);
  return /Macintosh|Mac OS X/.test(nav.userAgent ?? '');
}
