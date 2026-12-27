// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, createElement, createRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StandaloneContext } from '../config/standalone';
import {
  DEFAULT_FONT_SCALE_PREFERENCE,
  FONT_SCALE_CSS_VAR_NAMES,
  FONT_SCALE_STORAGE_KEY,
  applyFontScaleToElement,
  canStepFontScale,
  clampFontScale,
  computeTerminalFontSize,
  computeTypographyTokens,
  cycleFontScalePreference,
  formatFontScalePercent,
  getFontScaleCssVars,
  readElementFontScale,
  readStoredFontScalePreference,
  readSystemRootFontScale,
  resolveFontScale,
  stepFontScalePreference,
  writeStoredFontScalePreference,
} from './font-scale';
import { FontScaleProvider } from './font-scale-context';
import { FontScaleRootSync, useFontScale } from './useFontScale';

function parsePx(value: string): number {
  return Number.parseFloat(value);
}

describe('font-scale core calculations', () => {
  beforeEach(() => {
    localStorage.clear();
    document.documentElement.style.fontSize = '';
  });

  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
    document.documentElement.style.fontSize = '';
  });

  it('resolves fixed presets to exact nominal multipliers', () => {
    expect(resolveFontScale('standard')).toBe(1);
    expect(resolveFontScale('large')).toBe(1.15);
    expect(resolveFontScale('xlarge')).toBe(1.3);
    expect(resolveFontScale('xxlarge')).toBe(1.5);
  });

  it('resolves system scale in standalone mode clamped to [1, 1.6] without mutating <html>', () => {
    const styleSpy = vi.spyOn(window, 'getComputedStyle');
    styleSpy.mockReturnValue({
      fontSize: '20px',
    } as CSSStyleDeclaration);
    expect(resolveFontScale('system', { standalone: true })).toBe(1.25);
    expect(document.documentElement.style.fontSize).toBe('');

    styleSpy.mockReturnValue({ fontSize: '12px' } as CSSStyleDeclaration);
    expect(resolveFontScale('system', { standalone: true })).toBe(1);

    styleSpy.mockReturnValue({ fontSize: '32px' } as CSSStyleDeclaration);
    expect(resolveFontScale('system', { standalone: true })).toBe(1.6);

    styleSpy.mockReturnValue({ fontSize: 'invalid' } as CSSStyleDeclaration);
    expect(readSystemRootFontScale()).toBe(1);
  });

  it('safely falls back to 1 for system preference in embedded hosts without reading host <html>', () => {
    const styleSpy = vi.spyOn(window, 'getComputedStyle');
    document.documentElement.style.fontSize = '24px';
    expect(resolveFontScale('system', { standalone: false })).toBe(1);
    expect(resolveFontScale('system')).toBe(1);
    expect(styleSpy).not.toHaveBeenCalled();
    expect(document.documentElement.style.fontSize).toBe('24px');
  });

  it('clamps invalid or out-of-range scales safely', () => {
    expect(clampFontScale(Number.NaN)).toBe(1);
    expect(clampFontScale(-2)).toBe(1);
    expect(clampFontScale(0.5)).toBe(1);
    expect(clampFontScale(1.25)).toBe(1.25);
    expect(clampFontScale(2.5)).toBe(1.6);
  });

  it('preserves baseline pixel dimensions at scale 1.0 and uses non-linear floors above 1.0', () => {
    const baseline = computeTypographyTokens(1);
    expect(baseline).toEqual({
      scale: 1,
      text3xs: '10px',
      text2xs: '11px',
      textXs: '12px',
      textSm: '13px',
      textBase: '14px',
      textMd: '15px',
      textLg: '16px',
      textCode: '13px',
      leadingBody: '1.6',
      leadingScale: '1',
    });

    const xxlarge = computeTypographyTokens(1.5);
    // Small tokens accelerate above pure linear scaling (11 * 1.5 = 16.5).
    expect(parsePx(xxlarge.text3xs)).toBeGreaterThan(15);
    expect(parsePx(xxlarge.text2xs)).toBeGreaterThan(16.5);
    expect(parsePx(xxlarge.textXs)).toBeGreaterThan(18);
    // Base follows the nominal scale exactly.
    expect(xxlarge.textBase).toBe('21px');
    // Larger heading tokens grow more gently than pure linear scaling (16 * 1.5 = 24).
    expect(parsePx(xxlarge.textLg)).toBeLessThan(24);
    expect(Number.parseFloat(xxlarge.leadingBody)).toBeGreaterThanOrEqual(1.75);
    expect(Number.parseFloat(xxlarge.leadingBody)).toBeLessThanOrEqual(1.8);
    // Surfaces with their own baseline leading relax by the same proportion.
    expect(Number.parseFloat(xxlarge.leadingScale)).toBeCloseTo(
      Number.parseFloat(xxlarge.leadingBody) / 1.6,
      4,
    );

    // Strict monotonic ordering holds across all supported scales.
    for (const s of [1, 1.15, 1.3, 1.5, 1.6]) {
      const t = computeTypographyTokens(s);
      expect(parsePx(t.text3xs)).toBeLessThan(parsePx(t.text2xs));
      expect(parsePx(t.text2xs)).toBeLessThan(parsePx(t.textXs));
      expect(parsePx(t.textXs)).toBeLessThan(parsePx(t.textSm));
      expect(parsePx(t.textSm)).toBeLessThan(parsePx(t.textBase));
      expect(parsePx(t.textBase)).toBeLessThan(parsePx(t.textMd));
      expect(parsePx(t.textMd)).toBeLessThan(parsePx(t.textLg));
      // The leading multiplier never moves a standard-preset line box.
      expect(Number.parseFloat(t.leadingScale)).toBeGreaterThanOrEqual(1);
    }
  });

  it('persists preferences to localStorage and degrades cleanly on errors or invalid data', () => {
    expect(readStoredFontScalePreference()).toBe(DEFAULT_FONT_SCALE_PREFERENCE);

    writeStoredFontScalePreference('xlarge');
    expect(localStorage.getItem(FONT_SCALE_STORAGE_KEY)).toBe('xlarge');
    expect(readStoredFontScalePreference()).toBe('xlarge');

    localStorage.setItem(FONT_SCALE_STORAGE_KEY, 'not-a-valid-scale');
    expect(readStoredFontScalePreference()).toBe('standard');

    const throwingStorage = {
      getItem: () => {
        throw new Error('storage blocked');
      },
      setItem: () => {
        throw new Error('quota exceeded');
      },
    };
    expect(readStoredFontScalePreference(throwingStorage)).toBe('standard');
    expect(() =>
      writeStoredFontScalePreference('large', throwingStorage),
    ).not.toThrow();
  });

  it('applies and reads scoped CSS variables and computes terminal font size', () => {
    const el = document.createElement('div');
    document.body.append(el);
    applyFontScaleToElement(el, 'xlarge', 1.3);

    expect(el.getAttribute('data-web-shell-font-scale')).toBe('xlarge');
    const vars = getFontScaleCssVars(1.3);
    for (const name of FONT_SCALE_CSS_VAR_NAMES) {
      expect(el.style.getPropertyValue(name)).toBe(vars[name]);
    }
    expect(readElementFontScale(el)).toBe(1.3);

    expect(computeTerminalFontSize(1)).toBe(13);
    expect(computeTerminalFontSize(1.15)).toBe(15);
    expect(computeTerminalFontSize(1.3)).toBe(17);
    expect(computeTerminalFontSize(1.5)).toBe(20);
    expect(formatFontScalePercent(1.15)).toBe('115%');
    el.remove();
  });

  it('steps and cycles across fixed presets including transitions from system', () => {
    expect(canStepFontScale('standard', -1)).toBe(false);
    expect(canStepFontScale('standard', 1)).toBe(true);
    expect(stepFontScalePreference('standard', 1)).toBe('large');
    expect(stepFontScalePreference('large', 1)).toBe('xlarge');
    expect(stepFontScalePreference('xlarge', 1)).toBe('xxlarge');
    expect(canStepFontScale('xxlarge', 1)).toBe(false);
    expect(stepFontScalePreference('xxlarge', -1)).toBe('xlarge');

    expect(stepFontScalePreference('system', 1, 1.2)).toBe('xlarge');
    expect(stepFontScalePreference('system', -1, 1.2)).toBe('large');
    expect(canStepFontScale('system', -1, 1)).toBe(false);
    expect(canStepFontScale('system', 1, 1.5)).toBe(false);

    expect(cycleFontScalePreference('standard')).toBe('large');
    expect(cycleFontScalePreference('xxlarge')).toBe('standard');
    expect(cycleFontScalePreference('system', 1.2)).toBe('xlarge');
    expect(cycleFontScalePreference('system', 1.55)).toBe('standard');
  });
});

describe('FontScaleProvider & DOM synchronization', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    localStorage.clear();
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    localStorage.clear();
    vi.restoreAllMocks();
  });

  it('syncs attribute and CSS vars to both root and portal-root (including ShadowRoot host) and follows storage events', () => {
    const shellRootRef = createRef<HTMLDivElement>();
    const shadowHost = document.createElement('div');
    const shadow = shadowHost.attachShadow({ mode: 'open' });
    const portalRoot = document.createElement('div');
    portalRoot.setAttribute('data-web-shell-portal-root', '');
    shadow.append(portalRoot);
    document.body.append(shadowHost);

    let ctx!: ReturnType<typeof useFontScale>;
    function Probe() {
      ctx = useFontScale();
      return createElement(
        'div',
        null,
        createElement('div', { ref: shellRootRef, 'data-web-shell-root': '' }),
        createElement(FontScaleRootSync, {
          rootRef: shellRootRef,
          portalRoot,
        }),
      );
    }

    act(() => {
      root.render(
        createElement(
          StandaloneContext.Provider,
          { value: true },
          createElement(FontScaleProvider, null, createElement(Probe)),
        ),
      );
    });

    expect(ctx.preference).toBe('standard');
    expect(ctx.standalone).toBe(true);
    expect(
      shellRootRef.current?.getAttribute('data-web-shell-font-scale'),
    ).toBe('standard');
    expect(portalRoot.getAttribute('data-web-shell-font-scale')).toBe(
      'standard',
    );
    expect(portalRoot.style.getPropertyValue('--web-shell-text-base')).toBe(
      '14px',
    );

    act(() => {
      ctx.setPreference('xxlarge');
    });

    expect(
      shellRootRef.current?.getAttribute('data-web-shell-font-scale'),
    ).toBe('xxlarge');
    expect(
      shellRootRef.current?.style.getPropertyValue('--web-shell-text-base'),
    ).toBe('21px');
    expect(portalRoot.getAttribute('data-web-shell-font-scale')).toBe(
      'xxlarge',
    );
    expect(portalRoot.style.getPropertyValue('--web-shell-text-base')).toBe(
      '21px',
    );
    expect(shadowHost.style.getPropertyValue('--web-shell-text-base')).toBe(
      '21px',
    );

    // Cross-tab storage sync updates both root and portal-root.
    localStorage.setItem(FONT_SCALE_STORAGE_KEY, 'large');
    act(() => {
      window.dispatchEvent(
        new StorageEvent('storage', {
          key: FONT_SCALE_STORAGE_KEY,
          newValue: 'large',
        }),
      );
    });
    expect(ctx.preference).toBe('large');
    expect(portalRoot.style.getPropertyValue('--web-shell-text-base')).toBe(
      '16.1px',
    );

    // Clearing localStorage (key === null) resets back to standard.
    localStorage.clear();
    act(() => {
      window.dispatchEvent(new StorageEvent('storage', { key: null }));
    });
    expect(ctx.preference).toBe('standard');
    expect(portalRoot.style.getPropertyValue('--web-shell-text-base')).toBe(
      '14px',
    );

    shadowHost.remove();
  });

  it('does not write to a shadow host when portalRoot is the shell root itself', () => {
    const shadowHost = document.createElement('div');
    const shadow = shadowHost.attachShadow({ mode: 'open' });
    const shared = document.createElement('div');
    shared.setAttribute('data-web-shell-root', '');
    shared.setAttribute('data-web-shell-portal-root', '');
    shadow.append(shared);
    document.body.append(shadowHost);
    const shellRootRef = createRef<HTMLDivElement>();
    shellRootRef.current = shared;

    try {
      act(() => {
        root.render(
          createElement(
            FontScaleProvider,
            { standalone: true },
            createElement(FontScaleRootSync, {
              rootRef: shellRootRef,
              portalRoot: shared,
            }),
          ),
        );
      });
      expect(shared.getAttribute('data-web-shell-font-scale')).toBe('standard');
      expect(shared.style.getPropertyValue('--web-shell-text-base')).toBe(
        '14px',
      );
      expect(shadowHost.hasAttribute('data-web-shell-font-scale')).toBe(false);
      expect(shadowHost.style.getPropertyValue('--web-shell-text-base')).toBe(
        '',
      );
    } finally {
      shadowHost.remove();
    }
  });

  it('synchronizes sibling providers cleanly across consecutive step() calls without updater side effects', () => {
    const consoleErrorSpy = vi
      .spyOn(console, 'error')
      .mockImplementation(() => {});
    let ctxA!: ReturnType<typeof useFontScale>;
    let ctxB!: ReturnType<typeof useFontScale>;
    function ProbeA() {
      ctxA = useFontScale();
      return null;
    }
    function ProbeB() {
      ctxB = useFontScale();
      return null;
    }

    act(() => {
      root.render(
        createElement(
          'div',
          null,
          createElement(
            FontScaleProvider,
            { standalone: true },
            createElement(ProbeA),
          ),
          createElement(
            FontScaleProvider,
            { standalone: true },
            createElement(ProbeB),
          ),
        ),
      );
    });

    act(() => {
      ctxA.step(1);
      ctxA.step(1);
    });

    expect(ctxA.preference).toBe('xlarge');
    expect(ctxB.preference).toBe('xlarge');
    expect(consoleErrorSpy).not.toHaveBeenCalled();
  });

  it('keeps the in-memory preference when the storage write is discarded', () => {
    const descriptor = Object.getOwnPropertyDescriptor(window, 'localStorage');
    Object.defineProperty(window, 'localStorage', {
      configurable: true,
      get() {
        throw new Error('storage blocked');
      },
    });
    try {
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
      expect(ctx.preference).toBe('standard');

      act(() => {
        ctx.step(1);
      });

      expect(ctx.preference).toBe('large');
      expect(ctx.scale).toBeCloseTo(1.15, 5);
    } finally {
      if (descriptor) {
        Object.defineProperty(window, 'localStorage', descriptor);
      }
    }
  });

  it('re-reads the browser root size for the system preset when the root font size changes, and tears the probe down', () => {
    const observed: Element[] = [];
    let fire: (() => void) | undefined;
    let disconnected = 0;
    class FakeResizeObserver {
      constructor(cb: () => void) {
        fire = cb;
      }
      observe(el: Element) {
        observed.push(el);
      }
      disconnect() {
        disconnected += 1;
      }
      unobserve() {}
    }
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);
    document.documentElement.style.fontSize = '16px';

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
    act(() => {
      ctx.setPreference('system');
    });

    const probe = document.querySelector('[data-web-shell-font-scale-probe]');
    expect(probe).not.toBeNull();
    expect(observed).toContain(probe);
    expect(ctx.scale).toBe(1);

    // A browser default-font-size change resizes the 1rem probe without any
    // resize/focus event; the observer must pick it up.
    document.documentElement.style.fontSize = '20px';
    act(() => {
      fire?.();
    });
    expect(ctx.scale).toBe(1.25);
    expect(document.documentElement.style.fontSize).toBe('20px');

    act(() => {
      root.unmount();
    });
    root = createRoot(host);
    expect(disconnected).toBeGreaterThan(0);
    expect(
      document.querySelector('[data-web-shell-font-scale-probe]'),
    ).toBeNull();
    document.documentElement.style.fontSize = '';
    vi.unstubAllGlobals();
  });
});
