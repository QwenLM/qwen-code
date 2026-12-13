/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  getNavigatorPlatform,
  isDesktopMacPlatform,
  isMobilePlatform,
} from './platform';
import { resolveDefaultFooterItems } from '../components/sidebar/footerDefaults';
import { detectLocalFilesCapability } from '../local-files/capabilities';

function stubNavigator(nav: {
  userAgent?: string;
  platform?: string;
  maxTouchPoints?: number;
  userAgentData?: { platform?: string; mobile?: boolean };
}): void {
  vi.stubGlobal('navigator', {
    userAgent: nav.userAgent ?? '',
    platform: nav.platform ?? '',
    maxTouchPoints: nav.maxTouchPoints ?? 0,
    ...(nav.userAgentData === undefined
      ? {}
      : { userAgentData: nav.userAgentData }),
  });
}

function setDirectoryPicker(value: unknown): void {
  const win = window as unknown as { showDirectoryPicker?: unknown };
  if (value === undefined) {
    delete win.showDirectoryPicker;
  } else {
    win.showDirectoryPicker = value;
  }
}

function setDesktopShell(enabled: boolean): void {
  const win = window as unknown as { __TAURI__?: unknown };
  if (enabled) {
    win.__TAURI__ = { core: { invoke: vi.fn().mockResolvedValue(undefined) } };
  } else {
    delete win.__TAURI__;
  }
}

function setSecureContext(value: boolean | undefined): void {
  const win = window as unknown as { isSecureContext?: boolean };
  if (value === undefined) {
    delete win.isSecureContext;
  } else {
    win.isSecureContext = value;
  }
}

afterEach(() => {
  vi.unstubAllGlobals();
  setDirectoryPicker(undefined);
  setDesktopShell(false);
  setSecureContext(undefined);
});

const MAC_CHROME = {
  userAgent:
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  platform: 'MacIntel',
  maxTouchPoints: 0,
  userAgentData: { platform: 'macOS', mobile: false },
};

const MAC_SAFARI = {
  userAgent:
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15',
  platform: 'MacIntel',
  maxTouchPoints: 0,
};

const IPHONE = {
  userAgent:
    'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
  platform: 'iPhone',
  maxTouchPoints: 5,
};

const IPAD_DESKTOP_MODE = {
  userAgent:
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15',
  platform: 'MacIntel',
  maxTouchPoints: 5,
};

const IPHONE_DESKTOP_SITE = {
  userAgent:
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15',
  platform: 'iPhone',
  maxTouchPoints: 5,
};

const ANDROID_CHROME = {
  userAgent:
    'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36',
  platform: 'Linux armv8l',
  maxTouchPoints: 5,
  userAgentData: { platform: 'Android', mobile: true },
};

const ANDROID_DESKTOP_SITE = {
  userAgent:
    'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  platform: 'Linux armv8l',
  maxTouchPoints: 5,
  userAgentData: { platform: 'Android', mobile: false },
};

const WINDOWS = {
  userAgent:
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  platform: 'Win32',
  maxTouchPoints: 0,
  userAgentData: { platform: 'Windows', mobile: false },
};

const WINDOWS_TOUCH = { ...WINDOWS, maxTouchPoints: 10 };

const LINUX = {
  userAgent:
    'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  platform: 'Linux x86_64',
  maxTouchPoints: 0,
};

const LINUX_WITH_MAC_UA = { ...MAC_SAFARI, platform: 'Linux x86_64' };

const EMPTY_UACH_LINUX_WITH_MAC_UA = {
  ...LINUX_WITH_MAC_UA,
  userAgentData: { platform: '', mobile: false },
};

const EMPTY_UACH_ANDROID = {
  ...ANDROID_DESKTOP_SITE,
  platform: 'Android',
  maxTouchPoints: 0,
  userAgentData: { platform: '', mobile: false },
};

const EMPTY_UACH_IPAD = {
  ...IPAD_DESKTOP_MODE,
  userAgentData: { platform: '', mobile: false },
};

const ARM_WITHOUT_UA_CH = {
  userAgent:
    'Mozilla/5.0 (X11; Linux x86_64; rv:131.0) Gecko/20100101 Firefox/131.0',
  platform: 'Linux armv8l',
  maxTouchPoints: 5,
};

const MOBILE_HINT_ONLY = {
  userAgent: LINUX.userAgent,
  platform: '',
  userAgentData: { mobile: true },
};

describe('isMobilePlatform', () => {
  it.each([
    { name: 'iPhone', nav: IPHONE, expected: true },
    {
      name: 'iPhone with desktop-site Safari UA',
      nav: IPHONE_DESKTOP_SITE,
      expected: true,
    },
    { name: 'iPadOS desktop mode', nav: IPAD_DESKTOP_MODE, expected: true },
    { name: 'Android Chrome', nav: ANDROID_CHROME, expected: true },
    {
      name: 'Android desktop site without a mobile UA flag',
      nav: ANDROID_DESKTOP_SITE,
      expected: true,
    },
    {
      name: 'Ambiguous ARM input without UA-CH',
      nav: ARM_WITHOUT_UA_CH,
      expected: false,
    },
    {
      name: 'One touch point on ambiguous ARM input',
      nav: { ...ARM_WITHOUT_UA_CH, maxTouchPoints: 1 },
      expected: false,
    },
    { name: 'Only a mobile UA-CH flag', nav: MOBILE_HINT_ONLY, expected: true },
    { name: 'macOS Safari', nav: MAC_SAFARI, expected: false },
    {
      name: 'macOS Safari with a single touch point',
      nav: { ...MAC_SAFARI, maxTouchPoints: 1 },
      expected: false,
    },
    {
      name: 'macOS Safari with a blank platform',
      nav: { ...MAC_SAFARI, platform: '' },
      expected: false,
    },
    {
      name: 'Macintosh UA with blank platform and a single touch point',
      nav: { ...MAC_SAFARI, platform: '', maxTouchPoints: 1 },
      expected: false,
    },
    {
      name: 'Macintosh UA with blank platform and two touch points',
      nav: { ...MAC_SAFARI, platform: '', maxTouchPoints: 2 },
      expected: true,
    },
    {
      name: 'Macintosh UA with blank platform and multi-touch',
      nav: { ...MAC_SAFARI, platform: '', maxTouchPoints: 5 },
      expected: true,
    },
    { name: 'macOS Chrome', nav: MAC_CHROME, expected: false },
    { name: 'Windows', nav: WINDOWS, expected: false },
    { name: 'Windows touch laptop', nav: WINDOWS_TOUCH, expected: false },
    { name: 'Linux', nav: LINUX, expected: false },
    {
      name: 'UA-only iPhone with blank platform',
      nav: {
        userAgent: IPHONE.userAgent,
        platform: '',
        maxTouchPoints: 0,
      },
      expected: true,
    },
    {
      name: 'UA-only Android with blank platform',
      nav: {
        userAgent: ANDROID_CHROME.userAgent,
        platform: '',
        maxTouchPoints: 0,
      },
      expected: true,
    },
    {
      name: 'Non-Macintosh UA with blank platform and multi-touch',
      nav: {
        userAgent: LINUX.userAgent,
        platform: '',
        maxTouchPoints: 5,
      },
      expected: false,
    },
    {
      name: 'Macintosh UA with an explicit Linux platform',
      nav: LINUX_WITH_MAC_UA,
      expected: false,
    },
  ])('$name → $expected', ({ nav, expected }) => {
    stubNavigator(nav);
    expect(isMobilePlatform()).toBe(expected);
  });

  it('does not let Mac-like touch signals override an explicit Linux platform', () => {
    stubNavigator({ ...LINUX_WITH_MAC_UA, maxTouchPoints: 5 });
    expect(isMobilePlatform()).toBe(false);
    expect(
      resolveDefaultFooterItems(['localFiles', 'desktopRelay', 'collapse']),
    ).toEqual(['localFiles', 'collapse']);
  });

  it('falls back to an explicit Android platform when UA-CH platform is empty', () => {
    stubNavigator(EMPTY_UACH_ANDROID);
    expect(isMobilePlatform()).toBe(true);
    expect(
      resolveDefaultFooterItems(['localFiles', 'desktopRelay', 'collapse']),
    ).toEqual(['collapse']);
  });

  it('retains desktop-mode iPad behavior when UA-CH platform is empty', () => {
    stubNavigator(EMPTY_UACH_IPAD);
    expect(isMobilePlatform()).toBe(true);
  });

  it('is false when navigator is absent', () => {
    vi.stubGlobal('navigator', undefined);
    expect(isMobilePlatform()).toBe(false);
  });
});

describe('isDesktopMacPlatform', () => {
  it.each([
    { name: 'macOS Chrome', nav: MAC_CHROME, expected: true },
    { name: 'macOS Safari', nav: MAC_SAFARI, expected: true },
    {
      name: 'macOS Safari with a single touch point',
      nav: { ...MAC_SAFARI, maxTouchPoints: 1 },
      expected: true,
    },
    {
      name: 'macOS Safari with a blank platform',
      nav: { ...MAC_SAFARI, platform: '' },
      expected: true,
    },
    {
      name: 'Ambiguous ARM input without UA-CH',
      nav: ARM_WITHOUT_UA_CH,
      expected: false,
    },
    { name: 'iPhone', nav: IPHONE, expected: false },
    { name: 'iPadOS desktop mode', nav: IPAD_DESKTOP_MODE, expected: false },
    {
      name: 'iPhone with desktop-site Safari UA',
      nav: IPHONE_DESKTOP_SITE,
      expected: false,
    },
    {
      name: 'Android desktop site without a mobile UA flag',
      nav: ANDROID_DESKTOP_SITE,
      expected: false,
    },
    { name: 'Android Chrome', nav: ANDROID_CHROME, expected: false },
    { name: 'Windows', nav: WINDOWS, expected: false },
    { name: 'Windows touch laptop', nav: WINDOWS_TOUCH, expected: false },
    { name: 'Linux', nav: LINUX, expected: false },
    {
      name: 'Macintosh UA with an explicit Linux platform',
      nav: LINUX_WITH_MAC_UA,
      expected: false,
    },
  ])('$name → $expected', ({ nav, expected }) => {
    stubNavigator(nav);
    expect(isDesktopMacPlatform()).toBe(expected);
  });

  it('uses the explicit Linux platform when UA-CH platform is empty', () => {
    stubNavigator(EMPTY_UACH_LINUX_WITH_MAC_UA);
    expect(isDesktopMacPlatform()).toBe(false);
    expect(
      resolveDefaultFooterItems(['localFiles', 'desktopRelay', 'collapse']),
    ).toEqual(['localFiles', 'collapse']);
  });

  it('is false when navigator is absent', () => {
    vi.stubGlobal('navigator', undefined);
    expect(isDesktopMacPlatform()).toBe(false);
  });

  it('keeps ambiguous ARM touch input in the Local files defaults', () => {
    stubNavigator(ARM_WITHOUT_UA_CH);
    expect(isMobilePlatform()).toBe(false);
    expect(
      resolveDefaultFooterItems(['localFiles', 'desktopRelay', 'collapse']),
    ).toEqual(['localFiles', 'collapse']);
  });

  it('does not classify ambiguous ARM touch input as desktop macOS', () => {
    stubNavigator(ARM_WITHOUT_UA_CH);
    expect(isMobilePlatform()).toBe(false);
    expect(isDesktopMacPlatform()).toBe(false);
    expect(
      resolveDefaultFooterItems(['localFiles', 'desktopRelay', 'collapse']),
    ).toEqual(['localFiles', 'collapse']);
  });
});

describe('resolveDefaultFooterItems mobile capability gating', () => {
  const ANDROID_CHROME_132 = {
    userAgent:
      'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 Mobile Safari/537.36',
    platform: 'Linux armv8l',
    maxTouchPoints: 5,
    userAgentData: { platform: 'Android', mobile: true },
  };

  it('keeps Local files on Android Chrome 132+ when showDirectoryPicker is available', () => {
    stubNavigator(ANDROID_CHROME_132);
    setDirectoryPicker(vi.fn());
    expect(isMobilePlatform()).toBe(true);
    expect(
      resolveDefaultFooterItems(['localFiles', 'desktopRelay', 'collapse']),
    ).toEqual(['localFiles', 'collapse']);
  });

  it('still hides Local files on mobile when showDirectoryPicker is absent or not a function', () => {
    stubNavigator(ANDROID_CHROME_132);
    expect(
      resolveDefaultFooterItems(['localFiles', 'desktopRelay', 'collapse']),
    ).toEqual(['collapse']);

    setDirectoryPicker('nope');
    expect(
      resolveDefaultFooterItems(['localFiles', 'desktopRelay', 'collapse']),
    ).toEqual(['collapse']);

    stubNavigator(IPHONE);
    setDirectoryPicker(undefined);
    expect(
      resolveDefaultFooterItems(['localFiles', 'desktopRelay', 'collapse']),
    ).toEqual(['collapse']);
  });

  it('still hides both bridges in the desktop shell even when showDirectoryPicker is available', () => {
    stubNavigator(ANDROID_CHROME_132);
    setDirectoryPicker(vi.fn());
    setDesktopShell(true);
    expect(
      resolveDefaultFooterItems(['localFiles', 'desktopRelay', 'collapse']),
    ).toEqual(['collapse']);
  });
});

describe('resolveDefaultFooterItems mobile insecure-context gating', () => {
  const BRIDGES = ['localFiles', 'desktopRelay', 'collapse'] as const;

  it.each([
    { name: 'Android Chrome over plain http', nav: ANDROID_CHROME },
    { name: 'iPhone Safari over plain http', nav: IPHONE },
  ])('keeps Local files on $name so the HTTPS remedy can render', ({ nav }) => {
    stubNavigator(nav);
    setSecureContext(false);
    setDirectoryPicker(undefined);
    expect(isMobilePlatform()).toBe(true);
    expect(resolveDefaultFooterItems(BRIDGES)).toEqual([
      'localFiles',
      'collapse',
    ]);
  });

  // The resolver and the capability probe read the same window, so pin their
  // agreement rather than each side alone: the probe diagnoses the origin
  // before the browser, and a recoverable insecure-context must keep the entry
  // that carries the remedy.
  it('keeps Local files exactly when the probe reports insecure-context on a phone', () => {
    stubNavigator(ANDROID_CHROME);
    setSecureContext(false);
    setDirectoryPicker(undefined);
    const capability = detectLocalFilesCapability(window);
    expect(capability.pickerAvailable).toBe(false);
    expect(capability.blocker).toBe('insecure-context');
    expect(resolveDefaultFooterItems(BRIDGES)).toContain('localFiles');
  });

  it('still hides Local files on a secure mobile origin without a picker', () => {
    stubNavigator(IPHONE);
    setSecureContext(true);
    setDirectoryPicker(undefined);
    expect(detectLocalFilesCapability(window).blocker).toBe(
      'unsupported-browser',
    );
    expect(resolveDefaultFooterItems(BRIDGES)).toEqual(['collapse']);
  });

  it('treats an absent isSecureContext flag as not insecure', () => {
    stubNavigator(IPHONE);
    setSecureContext(undefined);
    setDirectoryPicker(undefined);
    expect(resolveDefaultFooterItems(BRIDGES)).toEqual(['collapse']);
  });

  it('still hides both bridges in the desktop shell over plain http', () => {
    stubNavigator(ANDROID_CHROME);
    setSecureContext(false);
    setDirectoryPicker(vi.fn());
    setDesktopShell(true);
    expect(resolveDefaultFooterItems(BRIDGES)).toEqual(['collapse']);
  });

  it('leaves the non-mobile desktop list unchanged over plain http', () => {
    stubNavigator(LINUX);
    setSecureContext(false);
    setDirectoryPicker(undefined);
    expect(isMobilePlatform()).toBe(false);
    expect(resolveDefaultFooterItems(BRIDGES)).toEqual([
      'localFiles',
      'collapse',
    ]);
  });
});

describe('getNavigatorPlatform', () => {
  it('prefers non-empty UA-CH platform and falls back to navigator.platform when empty or absent', () => {
    stubNavigator(MAC_CHROME);
    expect(getNavigatorPlatform()).toBe('macOS');

    stubNavigator({
      ...WINDOWS,
      userAgentData: { platform: '', mobile: false },
    });
    expect(getNavigatorPlatform()).toBe('Win32');

    vi.stubGlobal('navigator', undefined);
    expect(getNavigatorPlatform()).toBe('');
  });
});
