/**
 * @vitest-environment jsdom
 */
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { TranscriptRenderModeProvider } from '../../transcriptRenderMode';
import { Markdown } from './Markdown';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

afterEach(() => vi.restoreAllMocks());

function renderMd(content: string, mode: 'live' | 'document' = 'live') {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(
      createElement(
        I18nProvider,
        { language: 'en' },
        createElement(
          TranscriptRenderModeProvider,
          { value: mode },
          createElement(Markdown, { content }),
        ),
      ),
    );
  });
  return {
    container,
    unmount: () => {
      act(() => root.unmount());
      container.remove();
    },
  };
}

it('relays remote images through the same-origin proxy in live chat', () => {
  const { container, unmount } = renderMd('![shot](https://example.com/a.png)');
  const img = container.querySelector('img');
  expect(img).not.toBeNull();
  expect(img?.getAttribute('src')).toBe(
    `/image-proxy?url=${encodeURIComponent('https://example.com/a.png')}`,
  );
  expect(img?.getAttribute('data-markdown-image-src')).toBe(
    'https://example.com/a.png',
  );
  unmount();
});

it('keeps the fallback chip for remote images in document mode', () => {
  const { container, unmount } = renderMd(
    '![shot](https://example.com/a.png)',
    'document',
  );
  expect(container.querySelector('img')).toBeNull();
  expect(container.querySelector('[class*="imageFallback"]')?.textContent).toBe(
    'shot',
  );
  unmount();
});

it('leaves same-origin and data images untouched', () => {
  const { container, unmount } = renderMd('![local](/images/logo.png)');
  expect(container.querySelector('img')?.getAttribute('src')).toBe(
    '/images/logo.png',
  );
  unmount();
});
