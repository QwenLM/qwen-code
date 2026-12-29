// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, createRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { I18nProvider, type WebShellLanguage } from '../i18n';
import { FONT_SCALE_STORAGE_KEY } from './font-scale';
import { FontScaleProvider } from './font-scale-context';
import { FontSizeQuickSwitcher } from './FontSizeQuickSwitcher';

describe('FontSizeQuickSwitcher', () => {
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
  });

  function renderSwitcher(options?: {
    compact?: boolean;
    showLabel?: boolean;
    language?: WebShellLanguage;
    buttonClassName?: string;
  }) {
    const ref = createRef<HTMLDivElement>();
    act(() => {
      root.render(
        <I18nProvider language={options?.language ?? 'en'}>
          <FontScaleProvider standalone>
            <FontSizeQuickSwitcher
              ref={ref}
              compact={options?.compact}
              showLabel={options?.showLabel}
              buttonClassName={options?.buttonClassName}
            />
          </FontScaleProvider>
        </I18nProvider>,
      );
    });
    return ref;
  }

  it('steps through standard -> large -> xlarge -> xxlarge and enforces boundary disablement', () => {
    const ref = renderSwitcher({ showLabel: true });
    expect(ref.current).toBeInstanceOf(HTMLDivElement);
    expect(host.textContent).toContain('Text size');

    const dec = host.querySelector<HTMLButtonElement>(
      '[data-web-shell-font-scale-decrease]',
    )!;
    const inc = host.querySelector<HTMLButtonElement>(
      '[data-web-shell-font-scale-increase]',
    )!;
    const val = host.querySelector<HTMLElement>(
      '[data-web-shell-font-scale-value]',
    )!;

    expect(dec.disabled).toBe(true);
    expect(inc.disabled).toBe(false);
    expect(val.textContent).toBe('100%');

    act(() => inc.click());
    expect(val.textContent).toBe('115%');
    expect(dec.disabled).toBe(false);
    expect(localStorage.getItem(FONT_SCALE_STORAGE_KEY)).toBe('large');

    act(() => inc.click());
    expect(val.textContent).toBe('130%');
    expect(localStorage.getItem(FONT_SCALE_STORAGE_KEY)).toBe('xlarge');

    act(() => inc.click());
    expect(val.textContent).toBe('150%');
    expect(inc.disabled).toBe(true);
    expect(localStorage.getItem(FONT_SCALE_STORAGE_KEY)).toBe('xxlarge');

    act(() => dec.click());
    expect(val.textContent).toBe('130%');
    expect(inc.disabled).toBe(false);
  });

  it('cycles presets in compact mode and updates aria-label with current and next preset', () => {
    renderSwitcher({ compact: true, language: 'zh-CN' });
    const btn = host.querySelector<HTMLButtonElement>(
      '[data-web-shell-font-scale-switcher="compact"] button',
    )!;
    expect(btn.textContent).toBe('Aa');
    expect(btn.getAttribute('aria-label')).toContain('标准');
    expect(btn.getAttribute('aria-label')).toContain('100%');
    expect(btn.getAttribute('aria-label')).toContain('大号');

    act(() => btn.click());
    expect(localStorage.getItem(FONT_SCALE_STORAGE_KEY)).toBe('large');
    expect(btn.getAttribute('aria-label')).toContain('115%');

    act(() => btn.click());
    act(() => btn.click());
    expect(localStorage.getItem(FONT_SCALE_STORAGE_KEY)).toBe('xxlarge');
    act(() => btn.click());
    expect(localStorage.getItem(FONT_SCALE_STORAGE_KEY)).toBe('standard');
  });

  it('keeps the coarse-pointer touch floor on the compact button and appends a supplied buttonClassName', () => {
    renderSwitcher({ compact: true });
    const btn = host.querySelector<HTMLButtonElement>(
      '[data-web-shell-font-scale-switcher="compact"] button',
    )!;
    expect(btn.className).toContain(
      '[@media(hover:none)_and_(pointer:coarse)]:min-h-9',
    );
    expect(btn.className).toContain(
      '[@media(hover:none)_and_(pointer:coarse)]:min-w-9',
    );

    renderSwitcher({ compact: true, buttonClassName: 'collapseButton_hash' });
    const skinned = host.querySelector<HTMLButtonElement>(
      '[data-web-shell-font-scale-switcher="compact"] button',
    )!;
    expect(skinned.className).toContain('collapseButton_hash');
    expect(skinned.className).toContain(
      '[@media(hover:none)_and_(pointer:coarse)]:min-h-9',
    );
    expect(skinned.className).toContain(
      '[@media(hover:none)_and_(pointer:coarse)]:min-w-9',
    );
  });

  it('renders a borderless aligned menu row when menuRow is set', () => {
    act(() => {
      root.render(
        <I18nProvider language="en">
          <FontScaleProvider standalone>
            <FontSizeQuickSwitcher showLabel menuRow />
          </FontScaleProvider>
        </I18nProvider>,
      );
    });
    const group = host.querySelector<HTMLElement>(
      '[data-web-shell-font-scale-switcher="full"]',
    )!;
    expect(group.className).not.toContain('border-sidebar-border/70');
    expect(group.querySelector('svg')).not.toBeNull();
    expect(group.textContent).toContain('Text size');
    expect(
      group.querySelector('[data-web-shell-font-scale-value]')?.textContent,
    ).toBe('100%');
  });
});
