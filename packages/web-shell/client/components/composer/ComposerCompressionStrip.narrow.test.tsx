// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { DaemonSessionContextUsageStatus } from '@qwen-code/sdk/daemon';
import postcss from 'postcss';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ContextCompressionControls } from '../../hooks/useContextUsageControls';
import { I18nProvider, type WebShellLanguage } from '../../i18n';
import { WebShellCustomizationProvider } from '../../customization';
import {
  ComposerCompressionStrip,
  type ComposerCompressionStripProps,
} from './ComposerCompressionStrip';
import { COMPOSER_COMPRESSION_NARROW_QUERY } from './composer-compression-strip-policy';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const mocks = vi.hoisted(() => ({
  streamingState: 'idle' as string,
}));
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useStreamingState: () => mocks.streamingState,
  useTranscriptBlocks: () => [],
}));

const { StreamingStatus } = await import('../StreamingStatus');

const mounted: Array<{ root: Root; container: HTMLElement }> = [];
const originalMatchMedia = window.matchMedia;

function setNarrowViewport(narrow: boolean) {
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: vi.fn((query: string) => ({
      matches: narrow && query === COMPOSER_COMPRESSION_NARROW_QUERY,
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })),
  });
}

function controls(
  overrides: Partial<ContextCompressionControls> = {},
): ContextCompressionControls {
  return {
    canCompress: true,
    compressing: false,
    compress: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

function usage(
  sessionId: string,
  totalTokens: number,
  contextWindowSize = 100_000,
): DaemonSessionContextUsageStatus {
  return {
    sessionId,
    usage: {
      totalTokens,
      contextWindowSize,
      percentage: (totalTokens / contextWindowSize) * 100,
    },
    observedAt: 1,
  };
}

afterEach(() => {
  for (const { root, container } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
  mocks.streamingState = 'idle';
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: originalMatchMedia,
  });
});

function mountStrip(
  initial: ComposerCompressionStripProps,
  language: WebShellLanguage = 'en',
) {
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  const render = (props: ComposerCompressionStripProps) => {
    act(() => {
      root.render(
        <I18nProvider language={language}>
          <ComposerCompressionStrip {...props} />
        </I18nProvider>,
      );
    });
  };
  render(initial);
  mounted.push({ root, container });
  return {
    render,
    strip: () =>
      container.querySelector<HTMLElement>(
        '[data-web-shell-composer-compression]',
      ),
  };
}

describe('narrow-viewport compression strip and streaming status reuse', () => {
  it('omits high-watermark and compressing rows on narrow viewports while preserving compact result comparison', () => {
    setNarrowViewport(true);
    const view = mountStrip({
      controls: controls(),
      tokenCount: 84_200,
      contextWindow: 100_000,
      sessionId: 's-narrow',
    });
    expect(view.strip()).toBeNull();

    view.render({
      controls: controls({ compressing: true }),
      tokenCount: 84_200,
      contextWindow: 100_000,
      sessionId: 's-narrow',
    });
    expect(view.strip()).toBeNull();

    view.render({
      controls: controls({
        compressing: false,
        result: { kind: 'completed', usage: usage('s-narrow', 20_000) },
      }),
      tokenCount: 20_000,
      contextWindow: 100_000,
      sessionId: 's-narrow',
    });
    expect(view.strip()?.dataset['state']).toBe('result');
    expect(view.strip()?.dataset['compact']).toBe('true');
    expect(view.strip()?.textContent).toContain(
      'Compressed 84.2% → 20.0% (-64.2k)',
    );

    view.render({
      controls: controls({ result: { kind: 'failed' } }),
      tokenCount: 84_200,
      contextWindow: 100_000,
      sessionId: 's-narrow',
    });
    expect(view.strip()?.dataset['compact']).toBe('true');
    expect(view.strip()?.textContent).toContain('Compression failed');
    expect(view.strip()?.textContent).toContain('Retry');

    view.render({
      controls: controls({ result: { kind: 'refreshFailed' } }),
      tokenCount: 84_200,
      contextWindow: 100_000,
      sessionId: 's-narrow',
      onOpenContextUsage: vi.fn(),
    });
    expect(view.strip()?.textContent).toContain('Compressed; refresh failed');
    expect(view.strip()?.textContent).toContain('View');
    expect(view.strip()?.textContent).not.toContain('View details');
  });

  it('reuses StreamingStatus as a single compressing line on narrow viewports, including idle backend paths', () => {
    setNarrowViewport(true);
    mocks.streamingState = 'idle';
    const onCancelCompress = vi.fn();
    const onReturnFocus = vi.fn();
    const onTurnCancel = vi.fn();
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    act(() => {
      root.render(
        <I18nProvider language="en">
          <WebShellCustomizationProvider value={{}}>
            <StreamingStatus
              onCancel={onTurnCancel}
              compression={{
                controls: controls({
                  canCompress: false,
                  compressing: true,
                  canCancel: true,
                }),
                onCancelCompress,
                onReturnFocus,
              }}
            />
          </WebShellCustomizationProvider>
        </I18nProvider>,
      );
    });
    mounted.push({ root, container });

    const status = container.querySelector<HTMLElement>(
      '[data-web-shell-streaming-status]',
    );
    expect(status?.dataset['compressionStatus']).toBe('compressing');
    expect(status?.textContent).toContain('Compressing…');
    const cancelBtn = status?.querySelector<HTMLButtonElement>(
      '[data-web-shell-streaming-cancel]',
    );
    expect(cancelBtn?.textContent).toBe('Cancel');
    act(() => cancelBtn?.click());
    expect(onCancelCompress).toHaveBeenCalledTimes(1);
    expect(onReturnFocus).toHaveBeenCalledTimes(1);
    expect(onTurnCancel).not.toHaveBeenCalled();

    act(() => {
      root.render(
        <I18nProvider language="en">
          <WebShellCustomizationProvider value={{}}>
            <StreamingStatus
              onCancel={onTurnCancel}
              compression={{
                controls: controls({
                  canCompress: false,
                  compressing: true,
                  canCancel: false,
                }),
                onCancelCompress,
              }}
            />
          </WebShellCustomizationProvider>
        </I18nProvider>,
      );
    });
    expect(
      container.querySelector('[data-web-shell-streaming-cancel]'),
    ).toBeNull();
  });

  it('leaves wide viewports untouched when compression runs outside a streaming turn', () => {
    setNarrowViewport(false);
    mocks.streamingState = 'idle';
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    act(() => {
      root.render(
        <I18nProvider language="en">
          <WebShellCustomizationProvider value={{}}>
            <StreamingStatus
              compression={{
                controls: controls({ canCompress: false, compressing: true }),
              }}
            />
          </WebShellCustomizationProvider>
        </I18nProvider>,
      );
    });
    mounted.push({ root, container });
    expect(
      container.querySelector('[data-web-shell-streaming-status]'),
    ).toBeNull();
  });

  it('keeps frameless compact rules in ComposerStatusStack and ComposerCompressionStrip stylesheets', () => {
    const stackCss = postcss.parse(
      readFileSync(
        resolve(__dirname, '../ComposerStatusStack.module.css'),
        'utf8',
      ),
    );
    let hasFramelessStack = false;
    stackCss.walkRules((rule) => {
      if (rule.selector.includes("[data-compact='true']")) {
        const decls = new Map<string, string>();
        rule.walkDecls((d) => decls.set(d.prop, d.value));
        if (
          decls.get('border') === '0' &&
          decls.get('background') === 'transparent'
        ) {
          hasFramelessStack = true;
        }
      }
    });
    expect(hasFramelessStack).toBe(true);

    const stripCss = postcss.parse(
      readFileSync(
        resolve(__dirname, 'ComposerCompressionStrip.module.css'),
        'utf8',
      ),
    );
    let compactHeight: string | undefined;
    stripCss.walkRules((rule) => {
      if (rule.selector.trim() === ".root[data-compact='true']") {
        rule.walkDecls('min-height', (d) => {
          compactHeight = d.value;
        });
      }
    });
    expect(compactHeight).toBe('24px');
  });
});
