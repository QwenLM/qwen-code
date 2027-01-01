// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, createRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { I18nProvider, type WebShellLanguage } from '../i18n';
import { SIMPLIFIED_ONLY_GLYPHS } from '../test/zh-tw-glyphs';
import { FONT_SCALE_STORAGE_KEY } from './font-scale';
import { FontScaleProvider } from './font-scale-context';
import { FontSizeSettingsControl } from './FontSizeSettingsControl';
import {
  FONT_SCALE_MESSAGES_AR,
  FONT_SCALE_MESSAGES_EN,
  FONT_SCALE_MESSAGES_JA,
  FONT_SCALE_MESSAGES_RU,
  FONT_SCALE_MESSAGES_ZH,
  FONT_SCALE_MESSAGES_ZH_TW,
} from './font-scale-messages';
import * as fontScaleTranscriptStub from './font-scale-messages.transcript-stub';

describe('FontSizeSettingsControl', () => {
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

  function renderControl(options?: {
    language?: WebShellLanguage;
    standalone?: boolean;
  }) {
    const ref = createRef<HTMLDivElement>();
    act(() => {
      root.render(
        <I18nProvider language={options?.language ?? 'en'}>
          <FontScaleProvider standalone={options?.standalone ?? true}>
            <FontSizeSettingsControl ref={ref} />
          </FontScaleProvider>
        </I18nProvider>,
      );
    });
    return ref;
  }

  it('switches font-scale presets, persists selection, and updates the live preview bubble', () => {
    const ref = renderControl();
    expect(ref.current).toBeInstanceOf(HTMLDivElement);

    const standardBtn = host.querySelector<HTMLButtonElement>(
      '[data-web-shell-font-scale-option="standard"]',
    )!;
    const xlargeBtn = host.querySelector<HTMLButtonElement>(
      '[data-web-shell-font-scale-option="xlarge"]',
    )!;
    const preview = host.querySelector<HTMLElement>(
      '[data-web-shell-font-scale-preview]',
    )!;

    expect(standardBtn.getAttribute('aria-checked')).toBe('true');
    expect(preview.style.getPropertyValue('--web-shell-text-base')).toBe(
      '14px',
    );
    expect(preview.style.getPropertyValue('--web-shell-leading-body')).toBe(
      '1.6',
    );
    expect(
      host.querySelector('[data-web-shell-font-scale-preview-percent]')
        ?.textContent,
    ).toBe('100%');

    act(() => {
      xlargeBtn.click();
    });

    expect(xlargeBtn.getAttribute('aria-checked')).toBe('true');
    expect(localStorage.getItem(FONT_SCALE_STORAGE_KEY)).toBe('xlarge');
    expect(preview.getAttribute('data-web-shell-font-scale')).toBe('xlarge');
    expect(preview.style.getPropertyValue('--web-shell-text-base')).toBe(
      '18.2px',
    );
    expect(preview.style.getPropertyValue('--web-shell-leading-body')).toBe(
      '1.71',
    );
    expect(
      host.querySelector('[data-web-shell-font-scale-preview-percent]')
        ?.textContent,
    ).toBe('130%');
  });

  it('shows embedded hint when System is selected in embedded mode and omits it in standalone mode', () => {
    renderControl({ standalone: false });
    const systemBtn = host.querySelector<HTMLButtonElement>(
      '[data-web-shell-font-scale-option="system"]',
    )!;
    act(() => {
      systemBtn.click();
    });
    // Read the resolved percentage off the selected option, not the hint copy:
    // the hint's static sentence always contains "100%".
    expect(systemBtn.getAttribute('aria-checked')).toBe('true');
    expect(systemBtn.textContent).toContain('100%');
    expect(
      host.querySelector('[data-web-shell-font-scale-embedded-hint]'),
    ).not.toBeNull();

    renderControl({ standalone: true });
    expect(
      host.querySelector('[data-web-shell-font-scale-embedded-hint]'),
    ).toBeNull();
  });

  it('supports keyboard arrow navigation across radio options', () => {
    renderControl();
    const standardBtn = host.querySelector<HTMLButtonElement>(
      '[data-web-shell-font-scale-option="standard"]',
    )!;
    standardBtn.focus();
    act(() => {
      standardBtn.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }),
      );
    });
    const largeBtn = host.querySelector<HTMLButtonElement>(
      '[data-web-shell-font-scale-option="large"]',
    )!;
    expect(largeBtn.getAttribute('aria-checked')).toBe('true');
    expect(document.activeElement).toBe(largeBtn);
  });

  it('mirrors arrow keys in RTL and ignores modified navigation chords', () => {
    renderControl({ language: 'ar' });
    const standardBtn = host.querySelector<HTMLButtonElement>(
      '[data-web-shell-font-scale-option="standard"]',
    )!;
    standardBtn.focus();
    act(() => {
      standardBtn.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }),
      );
    });
    const largeBtn = host.querySelector<HTMLButtonElement>(
      '[data-web-shell-font-scale-option="large"]',
    )!;
    expect(largeBtn.getAttribute('aria-checked')).toBe('true');
    expect(document.activeElement).toBe(largeBtn);
    expect(localStorage.getItem(FONT_SCALE_STORAGE_KEY)).toBe('large');

    act(() => {
      largeBtn.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'ArrowRight',
          altKey: true,
          bubbles: true,
        }),
      );
    });
    expect(largeBtn.getAttribute('aria-checked')).toBe('true');
    expect(standardBtn.getAttribute('aria-checked')).toBe('false');
    expect(localStorage.getItem(FONT_SCALE_STORAGE_KEY)).toBe('large');
  });

  it('renders complete localized Simplified Chinese copy for controls and preview', () => {
    renderControl({ language: 'zh-CN' });
    expect(host.textContent).toContain('字号大小');
    expect(host.textContent).toContain('跟随系统');
    expect(host.textContent).toContain('标准');
    expect(host.textContent).toContain('大号');
    expect(host.textContent).toContain('特大');
    expect(host.textContent).toContain('超大');
    expect(host.textContent).toContain('实时预览');
    expect(host.textContent).toContain('清晰易读的对话标题');
  });
});

describe('font-scale message catalogs & transcript stub contract', () => {
  const locales = [
    ['en', FONT_SCALE_MESSAGES_EN],
    ['zh-CN', FONT_SCALE_MESSAGES_ZH],
    ['zh-TW', FONT_SCALE_MESSAGES_ZH_TW],
    ['ru', FONT_SCALE_MESSAGES_RU],
    ['ar', FONT_SCALE_MESSAGES_AR],
    ['ja', FONT_SCALE_MESSAGES_JA],
  ] as const;

  it('maintains exact per-locale key parity with non-empty values and clean zh-TW glyphs', () => {
    const expectedKeys = Object.keys(FONT_SCALE_MESSAGES_EN).sort();
    expect(expectedKeys.length).toBeGreaterThan(10);

    for (const [locale, catalog] of locales) {
      expect(Object.keys(catalog).sort(), `keys for ${locale}`).toEqual(
        expectedKeys,
      );
      for (const [key, entry] of Object.entries(catalog)) {
        const rendered =
          typeof entry === 'function'
            ? entry({ label: 'Large', percent: '115%', next: 'Extra large' })
            : entry;
        expect(rendered.trim().length, `${locale}:${key}`).toBeGreaterThan(0);
        if (locale === 'zh-TW') {
          expect(
            rendered,
            `zh-TW key ${key} must not contain Simplified-only glyphs`,
          ).not.toMatch(SIMPLIFIED_ONLY_GLYPHS);
        }
      }
    }
  });

  it('keeps the transcript stub empty and registered in vite.lib.config.ts', () => {
    expect(fontScaleTranscriptStub.FONT_SCALE_MESSAGES_EN).toEqual({});
    expect(fontScaleTranscriptStub.FONT_SCALE_MESSAGES_ZH).toEqual({});
    expect(fontScaleTranscriptStub.FONT_SCALE_MESSAGES_ZH_TW).toEqual({});
    expect(fontScaleTranscriptStub.FONT_SCALE_MESSAGES_RU).toEqual({});
    expect(fontScaleTranscriptStub.FONT_SCALE_MESSAGES_AR).toEqual({});
    expect(fontScaleTranscriptStub.FONT_SCALE_MESSAGES_JA).toEqual({});

    const viteLibConfig = readFileSync(
      resolve(import.meta.dirname, '../../vite.lib.config.ts'),
      'utf8',
    );
    expect(viteLibConfig).toContain(
      './client/typography/font-scale-messages.ts',
    );
    expect(viteLibConfig).toContain(
      './client/typography/font-scale-messages.transcript-stub.ts',
    );
  });
});
