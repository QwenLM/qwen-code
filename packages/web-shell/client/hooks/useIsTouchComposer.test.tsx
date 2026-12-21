// @vitest-environment jsdom
/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  TOUCH_COMPOSER_QUERY,
  isCoarsePointerDevice,
  isIosBrowser,
  useIsTouchComposer,
} from './useIsTouchComposer';
import { isIosMobileDevice } from '../utils/iosBrowser';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const originalMatchMedia = window.matchMedia;
const originalMaxTouchPoints = Object.getOwnPropertyDescriptor(
  Navigator.prototype,
  'maxTouchPoints',
);
let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  window.matchMedia = originalMatchMedia;
  if (originalMaxTouchPoints) {
    Object.defineProperty(
      Navigator.prototype,
      'maxTouchPoints',
      originalMaxTouchPoints,
    );
  } else {
    delete (navigator as unknown as Record<string, unknown>)['maxTouchPoints'];
  }
  window.history.replaceState({}, '', '/');
});

function installMatchMedia(matchesByQuery: Record<string, boolean>) {
  const listeners: Array<{
    query: string;
    cb: (event: MediaQueryListEvent) => void;
  }> = [];
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: matchesByQuery[query] ?? false,
    media: query,
    onchange: null,
    addEventListener: (
      _type: string,
      cb: (event: MediaQueryListEvent) => void,
    ) => listeners.push({ query, cb }),
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => true,
  })) as unknown as typeof window.matchMedia;
  return {
    fire(query: string, matches: boolean) {
      matchesByQuery[query] = matches;
      act(() => {
        listeners
          .filter((l) => l.query === query)
          .forEach((l) => l.cb({ matches } as MediaQueryListEvent));
      });
    },
    listenerCount: () => listeners.length,
  };
}

function setMaxTouchPoints(value: number) {
  Object.defineProperty(navigator, 'maxTouchPoints', {
    value,
    configurable: true,
  });
}

function renderHook(): { value: () => boolean } {
  let latest = false;
  function Probe() {
    latest = useIsTouchComposer();
    return null;
  }
  container = document.createElement('div');
  document.body.appendChild(container);
  act(() => {
    root = createRoot(container!);
    root.render(<Probe />);
  });
  return { value: () => latest };
}

describe('useIsTouchComposer', () => {
  it('returns true when the coarse-pointer query matches and touch points exist', () => {
    installMatchMedia({ [TOUCH_COMPOSER_QUERY]: true });
    setMaxTouchPoints(5);
    expect(renderHook().value()).toBe(true);
  });

  it('activates on coarse-pointer devices even without reported touch points', () => {
    // Playwright's stock WebKit iPhone profiles match the media query but
    // report maxTouchPoints === 0, and some TV browsers do the same. The
    // media query alone decides: the textarea is a safe fallback wherever
    // the primary pointer is coarse and cannot hover.
    installMatchMedia({ [TOUCH_COMPOSER_QUERY]: true });
    setMaxTouchPoints(0);
    expect(renderHook().value()).toBe(true);
  });

  it('returns false on hover-capable touch devices (touch laptops)', () => {
    // (hover: none) and (pointer: coarse) does not match a laptop with a
    // touchscreen plus trackpad, even though maxTouchPoints > 0.
    installMatchMedia({ [TOUCH_COMPOSER_QUERY]: false });
    setMaxTouchPoints(10);
    expect(renderHook().value()).toBe(false);
  });

  it('returns false when matchMedia is unavailable (SSR / jsdom default)', () => {
    (window as unknown as Record<string, unknown>)['matchMedia'] = undefined;
    setMaxTouchPoints(5);
    expect(renderHook().value()).toBe(false);
  });

  it('honors ?composer=textarea as a force-on override', () => {
    installMatchMedia({ [TOUCH_COMPOSER_QUERY]: false });
    setMaxTouchPoints(0);
    window.history.replaceState({}, '', '/?composer=textarea');
    expect(renderHook().value()).toBe(true);
  });

  it('honors ?composer=codemirror as a force-off escape hatch on touch devices', () => {
    installMatchMedia({ [TOUCH_COMPOSER_QUERY]: true });
    setMaxTouchPoints(5);
    window.history.replaceState({}, '', '/?composer=codemirror');
    expect(renderHook().value()).toBe(false);
  });

  it('freezes the choice at mount and ignores later media changes', () => {
    // Swapping editor backends mid-session would drop composer state, so the
    // hook intentionally does not subscribe to media query changes.
    const media = installMatchMedia({ [TOUCH_COMPOSER_QUERY]: false });
    setMaxTouchPoints(0);
    const probe = renderHook();
    expect(probe.value()).toBe(false);
    media.fire(TOUCH_COMPOSER_QUERY, true);
    expect(probe.value()).toBe(false);
    expect(media.listenerCount()).toBe(0);
  });
});

describe('isCoarsePointerDevice', () => {
  it('detects the device truth regardless of the URL override', () => {
    // Focus gating keys off the physical device: even when the user forces
    // the CodeMirror path via ?composer=codemirror, programmatic focus must
    // stay suppressed on touch devices.
    installMatchMedia({ [TOUCH_COMPOSER_QUERY]: true });
    setMaxTouchPoints(5);
    window.history.replaceState({}, '', '/?composer=codemirror');
    expect(isCoarsePointerDevice()).toBe(true);
  });

  it('returns false on fine-pointer devices', () => {
    installMatchMedia({ [TOUCH_COMPOSER_QUERY]: false });
    setMaxTouchPoints(0);
    expect(isCoarsePointerDevice()).toBe(false);
  });
});

describe('isIosBrowser', () => {
  it('matches iPhone, iPad, iPod, and Playwright iPhone WebKit user agents', () => {
    expect(
      isIosBrowser({
        userAgent:
          'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
        platform: 'iPhone',
        maxTouchPoints: 5,
      }),
    ).toBe(true);
    expect(
      isIosBrowser({
        userAgent:
          'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/130.0.0.0 Mobile/15E148 Safari/604.1',
        platform: 'iPhone',
        maxTouchPoints: 5,
      }),
    ).toBe(true);
    expect(
      isIosBrowser({
        userAgent:
          'Mozilla/5.0 (iPhone; CPU iPhone OS 15_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.5 Mobile/15E148 Safari/604.1',
        platform: 'Linux x86_64',
        maxTouchPoints: 0,
      }),
    ).toBe(true);
    expect(
      isIosBrowser({
        userAgent:
          'Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
        platform: 'iPad',
        maxTouchPoints: 5,
      }),
    ).toBe(true);
    expect(
      isIosBrowser({
        userAgent:
          'Mozilla/5.0 (iPod touch; CPU iPhone OS 15_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148',
        platform: 'iPod',
        maxTouchPoints: 5,
      }),
    ).toBe(true);
  });

  it('matches desktop-UA iPadOS via Macintosh/MacIntel with multi-touch points', () => {
    expect(
      isIosBrowser({
        userAgent:
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15',
        platform: 'MacIntel',
        maxTouchPoints: 5,
      }),
    ).toBe(true);
    expect(
      isIosBrowser({
        userAgent: 'Mozilla/5.0 Custom',
        platform: 'MacIntel',
        maxTouchPoints: 2,
      }),
    ).toBe(true);
  });

  it('returns false for Android, desktop macOS, desktop Linux, and missing navigator', () => {
    expect(
      isIosBrowser({
        userAgent:
          'Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36',
        platform: 'Linux armv8l',
        maxTouchPoints: 5,
      }),
    ).toBe(false);
    expect(
      isIosBrowser({
        userAgent: 'Mozilla/5.0 (Linux; Android 14; like iPhone) Chrome/130.0',
        platform: 'Linux armv8l',
        maxTouchPoints: 5,
      }),
    ).toBe(false);
    expect(
      isIosBrowser({
        userAgent:
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15',
        platform: 'MacIntel',
        maxTouchPoints: 0,
      }),
    ).toBe(false);
    expect(
      isIosBrowser({
        userAgent:
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15',
        platform: 'MacIntel',
        maxTouchPoints: 1,
      }),
    ).toBe(false);
    expect(isIosBrowser(undefined)).toBe(false);
  });

  it('returns false when no navigator exists at all (SSR / worker)', () => {
    // Passing `undefined` explicitly re-selects the default parameter, so the
    // guard is only reachable by removing the global itself.
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    Object.defineProperty(globalThis, 'navigator', {
      value: undefined,
      configurable: true,
      writable: true,
    });
    try {
      expect(typeof navigator).toBe('undefined');
      expect(isIosBrowser()).toBe(false);
    } finally {
      if (descriptor) {
        Object.defineProperty(globalThis, 'navigator', descriptor);
      } else {
        delete (globalThis as { navigator?: unknown }).navigator;
      }
    }
    expect(isIosBrowser()).toBe(false);
  });
});

describe('isIosMobileDevice', () => {
  const macUa =
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15';
  const iphoneUa =
    'Mozilla/5.0 (iPhone; CPU iPhone OS 15_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.5 Mobile/15E148 Safari/604.1';
  const pixelUa =
    'Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36';
  const androidWithIphoneUa =
    'Mozilla/5.0 (Linux; Android 14; like iPhone) Chrome/130.0';
  it.each<{
    label: string;
    device: { userAgent?: string; hasTouch?: boolean };
    browser: { userAgent: string; platform: string; maxTouchPoints: number };
    expected: boolean;
  }>([
    {
      label: 'iPhone 13 device',
      device: { userAgent: iphoneUa, hasTouch: true },
      browser: { userAgent: iphoneUa, platform: 'iPhone', maxTouchPoints: 5 },
      expected: true,
    },
    {
      label: 'desktop-UA iPadOS (Macintosh UA + touch)',
      device: { userAgent: macUa, hasTouch: true },
      browser: { userAgent: macUa, platform: 'MacIntel', maxTouchPoints: 5 },
      expected: true,
    },
    {
      label: 'Android UA that mentions iPhone',
      device: { userAgent: androidWithIphoneUa, hasTouch: true },
      browser: {
        userAgent: androidWithIphoneUa,
        platform: 'Linux armv8l',
        maxTouchPoints: 5,
      },
      expected: false,
    },
    {
      label: 'Pixel 7 device',
      device: { userAgent: pixelUa, hasTouch: true },
      browser: {
        userAgent: pixelUa,
        platform: 'Linux armv8l',
        maxTouchPoints: 5,
      },
      expected: false,
    },
    {
      label: 'touchless desktop Safari',
      device: { userAgent: macUa, hasTouch: false },
      browser: { userAgent: macUa, platform: 'MacIntel', maxTouchPoints: 0 },
      expected: false,
    },
  ])('agrees with isIosBrowser: $label', ({ device, browser, expected }) => {
    expect(isIosMobileDevice(device)).toBe(expected);
    expect(isIosBrowser(browser)).toBe(expected);
  });
});
