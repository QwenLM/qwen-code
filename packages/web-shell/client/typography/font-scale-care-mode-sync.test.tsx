// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { FitAddon } from '@xterm/addon-fit';
import type { Terminal } from '@xterm/xterm';
import { act, createElement, createRef, type CSSProperties } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CARE_MODE_MIN_FONT_SCALE,
  CARE_MODE_STORAGE_KEY,
  writeCareMode,
} from '../care-mode/care-mode';
import { TerminalSurface } from '../components/terminal/terminal-surface';
import { I18nProvider } from '../i18n';
import { WebShellThemeId } from '../themeContext';
import {
  FONT_SCALE_STORAGE_KEY,
  canStepFontScale,
  cycleFontScalePreference,
  readStoredFontScalePreference,
  resolveFontScale,
  stepFontScalePreference,
  writeStoredFontScalePreference,
} from './font-scale';
import { FontScaleProvider } from './font-scale-context';
import { FontSizeQuickSwitcher } from './FontSizeQuickSwitcher';
import { FontScaleRootSync, useFontScale } from './useFontScale';

class FakeResizeObserver {
  observe = vi.fn();
  disconnect = vi.fn();
  unobserve = vi.fn();
}

describe('Care Mode and FontScaleProvider synchronization', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    window.localStorage.removeItem(CARE_MODE_STORAGE_KEY);
    window.localStorage.removeItem(FONT_SCALE_STORAGE_KEY);
    document.documentElement.style.fontSize = '';
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    host.remove();
    window.localStorage.removeItem(CARE_MODE_STORAGE_KEY);
    window.localStorage.removeItem(FONT_SCALE_STORAGE_KEY);
    document.documentElement.style.fontSize = '';
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('enforces CARE_MODE_MIN_FONT_SCALE (1.3) in resolveFontScale while honoring larger presets and system scales', () => {
    expect(CARE_MODE_MIN_FONT_SCALE).toBe(1.3);
    expect(resolveFontScale('standard', { careMode: true })).toBe(1.3);
    expect(resolveFontScale('large', { careMode: true })).toBe(1.3);
    expect(resolveFontScale('xlarge', { careMode: true })).toBe(1.3);
    expect(resolveFontScale('xxlarge', { careMode: true })).toBe(1.5);

    const styleSpy = vi.spyOn(window, 'getComputedStyle');
    styleSpy.mockReturnValue({ fontSize: '16px' } as CSSStyleDeclaration);
    expect(
      resolveFontScale('system', { standalone: true, careMode: true }),
    ).toBe(1.3);

    styleSpy.mockReturnValue({ fontSize: '24px' } as CSSStyleDeclaration);
    expect(
      resolveFontScale('system', { standalone: true, careMode: true }),
    ).toBe(1.5);

    styleSpy.mockReturnValue({ fontSize: '25.6px' } as CSSStyleDeclaration);
    expect(
      resolveFontScale('system', { standalone: true, careMode: true }),
    ).toBe(1.6);
  });

  it('steps and cycles cleanly above the Care Mode 1.3 floor without dead clicks', () => {
    const floor = CARE_MODE_MIN_FONT_SCALE;

    // From standard (floored at 1.3), A+ jumps directly to xxlarge (1.5) instead of large (1.15).
    expect(canStepFontScale('standard', 1, 1.3, floor)).toBe(true);
    expect(canStepFontScale('standard', -1, 1.3, floor)).toBe(false);
    expect(stepFontScalePreference('standard', 1, 1.3, floor)).toBe('xxlarge');

    // From large or xlarge (both effective 1.3), A+ jumps to xxlarge and A- is disabled.
    expect(stepFontScalePreference('large', 1, 1.3, floor)).toBe('xxlarge');
    expect(canStepFontScale('large', -1, 1.3, floor)).toBe(false);
    expect(stepFontScalePreference('xlarge', 1, 1.3, floor)).toBe('xxlarge');
    expect(canStepFontScale('xlarge', -1, 1.3, floor)).toBe(false);

    // From xxlarge (1.5), A- steps down to xlarge (1.3) and A+ is disabled.
    expect(canStepFontScale('xxlarge', 1, 1.5, floor)).toBe(false);
    expect(canStepFontScale('xxlarge', -1, 1.5, floor)).toBe(true);
    expect(stepFontScalePreference('xxlarge', -1, 1.5, floor)).toBe('xlarge');

    // From system scales above the floor.
    expect(canStepFontScale('system', -1, 1.4, floor)).toBe(true);
    expect(canStepFontScale('system', 1, 1.4, floor)).toBe(true);
    expect(stepFontScalePreference('system', -1, 1.4, floor)).toBe('xlarge');
    expect(stepFontScalePreference('system', 1, 1.4, floor)).toBe('xxlarge');
    expect(stepFontScalePreference('system', -1, 1.6, floor)).toBe('xxlarge');

    // Compact cycle oscillates cleanly between 1.3 (xlarge) and 1.5 (xxlarge).
    expect(cycleFontScalePreference('standard', 1.3, floor)).toBe('xxlarge');
    expect(cycleFontScalePreference('xxlarge', 1.5, floor)).toBe('xlarge');

    // Pure helpers must still apply the Care Mode floor when the caller has
    // not resolved the current scale yet (resolvedScale omitted).
    expect(stepFontScalePreference('standard', 1, undefined, floor)).toBe(
      'xxlarge',
    );
    expect(stepFontScalePreference('large', 1, undefined, floor)).toBe(
      'xxlarge',
    );
    expect(stepFontScalePreference('system', 1, undefined, floor)).toBe(
      'xxlarge',
    );
    expect(cycleFontScalePreference('standard', undefined, floor)).toBe(
      'xxlarge',
    );
    expect(cycleFontScalePreference('system', undefined, floor)).toBe(
      'xxlarge',
    );
  });

  it('lifts root, portal, and ShadowRoot host vars when Care Mode toggles without overwriting stored preference', () => {
    writeStoredFontScalePreference('large');
    const rootRef = createRef<HTMLDivElement>();
    const portalHost = document.createElement('div');
    const shadow = portalHost.attachShadow({ mode: 'open' });
    const shadowPortal = document.createElement('div');
    shadowPortal.setAttribute('data-web-shell-portal-root', '');
    shadow.appendChild(shadowPortal);
    document.body.appendChild(portalHost);

    let ctx!: ReturnType<typeof useFontScale>;
    function Probe() {
      ctx = useFontScale();
      return createElement(
        'div',
        { ref: rootRef, 'data-web-shell-root': '' },
        createElement(FontScaleRootSync, {
          rootRef,
          portalRoot: shadowPortal,
        }),
      );
    }

    try {
      act(() => {
        root.render(
          createElement(
            FontScaleProvider,
            { standalone: true },
            createElement(Probe),
          ),
        );
      });

      expect(ctx.preference).toBe('large');
      expect(ctx.scale).toBe(1.15);
      expect(ctx.careModeActive).toBe(false);
      expect(
        rootRef.current!.style.getPropertyValue('--web-shell-font-scale'),
      ).toBe('1.15');

      // Enable Care Mode via storage/event channel: effective scale lifts to 1.3,
      // while the stored preference stays 'large'.
      act(() => {
        writeCareMode(true);
      });
      expect(ctx.careModeActive).toBe(true);
      expect(ctx.preference).toBe('large');
      expect(ctx.scale).toBe(1.3);
      expect(readStoredFontScalePreference()).toBe('large');
      expect(ctx.canDecrease).toBe(false);
      expect(ctx.canIncrease).toBe(true);
      for (const el of [rootRef.current!, shadowPortal, portalHost]) {
        expect(el.getAttribute('data-web-shell-font-scale')).toBe('large');
        expect(el.style.getPropertyValue('--web-shell-font-scale')).toBe('1.3');
        expect(el.style.getPropertyValue('--web-shell-text-base')).toBe(
          '18.2px',
        );
      }

      // Calling step(-1) while disabled at the Care Mode floor must be a no-op
      // and must not overwrite the stored preference.
      act(() => {
        ctx.step(-1);
      });
      expect(ctx.preference).toBe('large');
      expect(readStoredFontScalePreference()).toBe('large');

      // Turn Care Mode back off: seamlessly restores user's 'large' (1.15).
      act(() => {
        writeCareMode(false);
      });
      expect(ctx.careModeActive).toBe(false);
      expect(ctx.preference).toBe('large');
      expect(ctx.scale).toBe(1.15);
      expect(
        rootRef.current!.style.getPropertyValue('--web-shell-font-scale'),
      ).toBe('1.15');
      expect(shadowPortal.style.getPropertyValue('--web-shell-text-base')).toBe(
        '16.1px',
      );
    } finally {
      portalHost.remove();
    }
  });

  it('honors controlled careModeEnabled prop override including inside a nested FontScaleProvider', () => {
    let innerCtx!: ReturnType<typeof useFontScale>;
    function Probe() {
      innerCtx = useFontScale();
      return null;
    }

    act(() => {
      root.render(
        createElement(
          FontScaleProvider,
          { standalone: true },
          createElement(
            FontScaleProvider,
            { standalone: true, careModeEnabled: true },
            createElement(Probe),
          ),
        ),
      );
    });

    expect(innerCtx.careModeActive).toBe(true);
    expect(innerCtx.preference).toBe('standard');
    expect(innerCtx.scale).toBe(1.3);
    expect(innerCtx.canDecrease).toBe(false);
    expect(innerCtx.canIncrease).toBe(true);

    // Clicking A+ advances directly to xxlarge (1.5).
    act(() => {
      innerCtx.step(1);
    });
    expect(innerCtx.preference).toBe('xxlarge');
    expect(innerCtx.scale).toBe(1.5);
    expect(innerCtx.canIncrease).toBe(false);
    expect(innerCtx.canDecrease).toBe(true);

    // Clicking A- steps back to xlarge (1.3) and locks at the floor.
    act(() => {
      innerCtx.step(-1);
    });
    expect(innerCtx.preference).toBe('xlarge');
    expect(innerCtx.scale).toBe(1.3);
    expect(innerCtx.canDecrease).toBe(false);
    expect(innerCtx.canIncrease).toBe(true);

    // Explicit false override disables the Care Mode floor even if storage is true.
    act(() => {
      writeCareMode(true);
      root.render(
        createElement(
          FontScaleProvider,
          { standalone: true },
          createElement(
            FontScaleProvider,
            { standalone: true, careModeEnabled: false },
            createElement(Probe),
          ),
        ),
      );
    });
    expect(innerCtx.careModeActive).toBe(false);
    expect(innerCtx.scale).toBe(1.3);
    expect(innerCtx.canDecrease).toBe(true);
  });

  it('keeps FontSizeQuickSwitcher A-/A+ and compact cycle aligned with Care Mode floor', () => {
    writeCareMode(true);
    act(() => {
      root.render(
        createElement(
          I18nProvider,
          { language: 'en' },
          createElement(
            FontScaleProvider,
            { standalone: true },
            createElement(FontSizeQuickSwitcher, null),
            createElement(FontSizeQuickSwitcher, { compact: true }),
          ),
        ),
      );
    });

    const decreaseBtn = host.querySelector<HTMLButtonElement>(
      '[data-web-shell-font-scale-decrease]',
    )!;
    const increaseBtn = host.querySelector<HTMLButtonElement>(
      '[data-web-shell-font-scale-increase]',
    )!;
    const valueEl = host.querySelector<HTMLElement>(
      '[data-web-shell-font-scale-value]',
    )!;
    const compactBtn = host.querySelector<HTMLButtonElement>(
      '[data-web-shell-font-scale-switcher="compact"] button',
    )!;

    expect(valueEl.textContent).toBe('130%');
    expect(decreaseBtn.disabled).toBe(true);
    expect(increaseBtn.disabled).toBe(false);
    expect(compactBtn.getAttribute('aria-label')).toContain('130%');
    expect(compactBtn.getAttribute('aria-label')).toContain('Largest');

    act(() => {
      increaseBtn.click();
    });
    expect(valueEl.textContent).toBe('150%');
    expect(increaseBtn.disabled).toBe(true);
    expect(decreaseBtn.disabled).toBe(false);
    expect(compactBtn.getAttribute('aria-label')).toContain('150%');
    expect(compactBtn.getAttribute('aria-label')).toContain('Extra');

    // Compact cycle from 150% returns to xlarge (130%), matching its label.
    act(() => {
      compactBtn.click();
    });
    expect(valueEl.textContent).toBe('130%');
    expect(decreaseBtn.disabled).toBe(true);
    expect(increaseBtn.disabled).toBe(false);
  });

  it('propagates Care Mode font scale toggles to xterm TerminalSurface and triggers fit + resize', () => {
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);
    let fitCalls = 0;
    const sentFrames: string[] = [];
    const createdTerminals: Array<{
      options: { fontSize: number; theme?: unknown };
      cols: number;
      rows: number;
      dispose: ReturnType<typeof vi.fn>;
    }> = [];

    class FakeFitAddon {
      fit() {
        fitCalls += 1;
      }
    }
    class FakeTerminal {
      options: { fontSize: number; theme?: unknown };
      cols = 80;
      rows = 24;
      parser = { registerCsiHandler: vi.fn() };
      dispose = vi.fn();
      constructor(opts: { fontSize: number; theme?: unknown }) {
        this.options = { ...opts };
        createdTerminals.push(this);
      }
      loadAddon() {}
      open() {}
      onData() {
        return { dispose: vi.fn() };
      }
      resize(cols: number, rows: number) {
        this.cols = cols;
        this.rows = rows;
      }
      write(_data: string, cb?: () => void) {
        cb?.();
      }
      writeln() {}
      focus() {}
      blur() {}
      refresh() {}
    }

    const rootRef = createRef<HTMLDivElement>();
    const terminalContainerRef = createRef<HTMLDivElement>();
    function ShellHost() {
      return createElement(
        'div',
        { ref: rootRef, 'data-web-shell-root': '' },
        createElement('div', { ref: terminalContainerRef }),
        createElement(FontScaleRootSync, { rootRef, portalRoot: null }),
      );
    }

    act(() => {
      root.render(
        createElement(
          FontScaleProvider,
          { standalone: true },
          createElement(ShellHost),
        ),
      );
    });

    const fakeSocket = {
      readyState: WebSocket.OPEN,
      send: (payload: string) => sentFrames.push(payload),
      close: vi.fn(),
    } as unknown as WebSocket;

    const surface = new TerminalSurface({
      runtime: {
        Terminal: FakeTerminal as unknown as typeof Terminal,
        FitAddon: FakeFitAddon as unknown as typeof FitAddon,
      },
      container: terminalContainerRef.current!,
      theme: WebShellThemeId.Dark,
      translate: () => (key) => key,
      getSocket: () => fakeSocket,
      sendInput: vi.fn(),
    });

    try {
      expect(createdTerminals).toHaveLength(1);
      expect(createdTerminals[0]!.options.fontSize).toBe(13);

      // Turning on Care Mode lifts root --web-shell-font-scale to 1.3 and
      // automatically resizes xterm to round(13 * 1.3) = 17px.
      act(() => {
        writeCareMode(true);
      });
      expect(createdTerminals[0]!.options.fontSize).toBe(17);
      expect(fitCalls).toBe(1);
      expect(sentFrames).toHaveLength(1);
      expect(sentFrames[0]).toContain('"type":"resize"');

      // Turning off Care Mode restores xterm to 13px and re-fits.
      act(() => {
        writeCareMode(false);
      });
      expect(createdTerminals[0]!.options.fontSize).toBe(13);
      expect(fitCalls).toBe(2);
      expect(sentFrames).toHaveLength(2);
    } finally {
      surface.dispose();
    }
  });

  it('keeps the Care Mode floor when cycling from xxlarge and after toggling Care Mode off', () => {
    writeStoredFontScalePreference('xxlarge');
    let ctx!: ReturnType<typeof useFontScale>;
    function Probe() {
      ctx = useFontScale();
      return null;
    }

    act(() => {
      root.render(
        createElement(
          FontScaleProvider,
          { standalone: true },
          createElement(Probe),
        ),
      );
    });
    expect(ctx.preference).toBe('xxlarge');
    expect(ctx.scale).toBe(1.5);

    act(() => {
      writeCareMode(true);
    });
    expect(ctx.careModeActive).toBe(true);

    act(() => {
      ctx.cycle();
    });
    // With the Care Mode floor, cycling past xxlarge lands on xlarge (1.3),
    // not standard (1.0); turning Care Mode off keeps the 1.3 preference.
    expect(ctx.preference).toBe('xlarge');
    expect(ctx.scale).toBe(1.3);

    act(() => {
      writeCareMode(false);
    });
    expect(ctx.careModeActive).toBe(false);
    expect(ctx.preference).toBe('xlarge');
    expect(ctx.scale).toBe(1.3);
    expect(readStoredFontScalePreference()).toBe('xlarge');
  });

  it('repairs a stale inline --web-shell-font-scale when the root attribute matches preference', () => {
    writeCareMode(true);
    const rootRef = createRef<HTMLDivElement>();
    function Probe() {
      return createElement(
        'div',
        {
          ref: rootRef,
          'data-web-shell-root': '',
          'data-web-shell-font-scale': 'standard',
          style: { '--web-shell-font-scale': '1.15' } as CSSProperties,
        },
        createElement(FontScaleRootSync, { rootRef, portalRoot: null }),
      );
    }

    act(() => {
      root.render(
        createElement(
          FontScaleProvider,
          { standalone: true },
          createElement(Probe),
        ),
      );
    });
    expect(rootRef.current!.getAttribute('data-web-shell-font-scale')).toBe(
      'standard',
    );
    expect(
      rootRef.current!.style.getPropertyValue('--web-shell-font-scale'),
    ).toBe('1.3');
    expect(
      rootRef.current!.style.getPropertyValue('--web-shell-text-base'),
    ).toBe('18.2px');
  });
});
