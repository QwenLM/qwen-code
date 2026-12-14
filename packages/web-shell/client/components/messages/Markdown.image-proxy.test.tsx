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
import {
  TranscriptRenderModeProvider,
  type TranscriptRenderMode,
} from '../../transcriptRenderMode';
import { Markdown } from './Markdown';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

afterEach(() => vi.restoreAllMocks());

function renderMd(content: string, mode: TranscriptRenderMode = 'interactive') {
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

it('relays remote images through the same-origin proxy in interactive chat', () => {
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

it('leaves remote image URLs untouched in readonly transcript mode', () => {
  const { container, unmount } = renderMd(
    '![shot](https://cdn.example.com/a.png)',
    'readonly',
  );
  const img = container.querySelector('img');
  expect(img).not.toBeNull();
  expect(img?.getAttribute('src')).toBe('https://cdn.example.com/a.png');
  unmount();
});

it('does not proxy scheme-only http(s) refs without authority slashes', () => {
  const { container, unmount } = renderMd('![bad](https:foo)');
  const img = container.querySelector('img');
  expect(img?.getAttribute('src') ?? '').not.toContain('/image-proxy');
  unmount();
});

// This suite keeps only what is unique to the proxy rewrite. Document-mode
// chip behavior is pinned more strongly by Markdown.test.ts ('does not put
// remote Markdown image URLs into the DOM'); same-origin rendering by 'still
// renders same-origin asset paths as images'. data: URIs never reach
// MarkdownImage in live mode (react-markdown's urlTransform strips them), so
// the rewrite regex's data: boundary is covered at the isSafeImageSrc unit
// level, not here.
